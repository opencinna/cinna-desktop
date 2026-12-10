import { liveRunHub, type LiveRunObserver } from './liveRunHub'
import { sessionActivityHub } from './sessionActivityHub'
import { sessionTelemetryService } from '../agents/telemetry/sessionTelemetryService'
import { chatVaultId } from '../db/chats'
import { chatScopesFor, visibleChat } from '../auth/chatScope'
import { sessionTelemetryRepo } from '../db/sessionTelemetry'
import { taskInputRequestRepo } from '../db/taskInputRequests'
import { taskRepo } from '../db/tasks'
import { syncRepo } from '../db/sync'
import { createLogger } from '../logger/logger'
import { LIVE_SESSION_ENDED_MS, type LiveActivity, type LiveSession, type LiveSessionsSnapshot, type PlanUsage } from '../../shared/liveSessions'
import { mergePlanUsage, readPlanUsageResponse, storedPlanUsage } from '../../shared/planUsage'
import { taskRunsHere } from '../../shared/tasks'
import type { SessionActivitySnapshot } from '../../shared/sessionActivity'
import { PLAN_USAGE_KNOWN, type AuthKind, type SessionTelemetry } from '../../shared/sessionTelemetry'
import type { RunEvent } from '../../shared/runEvents'

const logger = createLogger('live-sessions')

/** Changes are told at most this often. */
const COALESCE_MS = 100
/** The plan usage limits are asked for at most this often per profile. */
export const PLAN_REFRESH_MS = 60_000
/** An ask no turn is parked on can be settled without a run event: look again this often while one is listed. */
const ASK_RECHECK_MS = 15_000
/** Stored telemetry read to seed a profile's plan usage. */
const PLAN_SEED_ROWS = 30

/** Asks the driver for the plan usage limits through a live session `accepts` lets through. */
export type PlanPuller = (accepts: (chatId: string) => boolean) => Promise<unknown | null>

export interface LiveSessionsDeps {
  runs: { observe(observer: LiveRunObserver): () => void }
  subagents: { onChange(listener: (chatId: string, snapshot: SessionActivitySnapshot) => void): () => void }
  telemetry: {
    onChange(listener: (chatId: string, telemetry: SessionTelemetry) => void): () => void
    get(chatId: string): SessionTelemetry | null
  }
  /** The chat is one the profile sees in its list: its own or a shared one, not trashed, not hidden. */
  listed(userId: string, chatId: string): boolean
  /** The profile's open asks that wait for the user, oldest last or in any order. */
  openAsks(userId: string): { chatId: string; since: number }[]
  /** The chat runs in an Agent Vault, whose login may be its own: it neither feeds nor shows the plan usage. */
  inVault(chatId: string): boolean
  /** Recent telemetry of the profile's chats, newest first. */
  recentTelemetry(userId: string): SessionTelemetry[]
  now?: () => number
}

/** One chat's run as it goes. */
interface LiveRun {
  since: number
  activity: LiveActivity
  /** Asks the run is parked on, by request id, each with the root tool call a nested one sits under (null: the run's own). */
  asks: Map<string, string | null>
  /** What the driver said each tool call is. */
  tools: Map<string, LiveActivity>
  /** How it ended, once its end was announced; `null` for a Stop. */
  ending?: 'done' | 'error' | 'limit' | null
}

const TOOL_NAMES: Readonly<Record<string, LiveActivity>> = {
  bash: 'bash', execute: 'bash', exec_command: 'bash', shell: 'bash',
  read: 'read',
  edit: 'edit', multiedit: 'edit', notebookedit: 'edit', write: 'edit',
  grep: 'search', glob: 'search',
  webfetch: 'web', websearch: 'web',
  task: 'agent', agent: 'agent',
  compact: 'compact'
}

/** A tool whose provider says more than its name. */
const PROVIDERS: Readonly<Record<string, LiveActivity>> = { agent: 'agent' }

const toolActivity = (name?: string): LiveActivity => TOOL_NAMES[name?.toLowerCase() ?? ''] ?? 'work'

/** What a run's event says the session is doing; undefined when it says nothing of it. */
function activityOf(run: LiveRun, event: RunEvent): LiveActivity | undefined {
  switch (event.type) {
    case 'child':
      return 'agent'
    case 'tool_use':
      return (event.providerType && PROVIDERS[event.providerType]) ?? run.tools.get(event.id) ?? toolActivity(event.name)
    case 'delta':
      if (event.parentToolId) return 'agent'
      if (event.kind === 'thinking') return 'thinking'
      if (event.kind === 'text') return 'typing'
      if (event.kind === 'tool') {
        if (event.commandInvocation) return 'bash'
        return (event.toolId ? run.tools.get(event.toolId) : undefined) ?? toolActivity(event.toolName)
      }
      return undefined
    default:
      return undefined
  }
}

/** The asks an event opens or settles, a nested agent's included. */
function trackAsk(asks: Map<string, string | null>, event: RunEvent, via: string | null = null): void {
  if (event.type === 'child') trackAsk(asks, event.event, via ?? event.toolCallId)
  // A `next_message` ask parks nothing: it is read from its stored row, which says when it is answered.
  else if (event.type === 'needs_input' && event.resume === 'reply') asks.set(event.requestId, via)
  else if (event.type === 'input_resolved') asks.delete(event.requestId)
  // The nested agent's tool call is over: nothing under it can still be answered.
  else if ((event.type === 'tool_result' || event.type === 'tool_error') && via === null) {
    for (const [requestId, root] of asks) if (root === event.id) asks.delete(requestId)
  }
}

const touchesAsks = (event: RunEvent): boolean =>
  event.type === 'child' ? touchesAsks(event.event) : ['needs_input', 'input_resolved', 'tool_result', 'tool_error'].includes(event.type)

/**
 * The chat's login. A chat's first turn reports plan limits before its login
 * kind arrives, at the turn's end; only a subscription has such limits, so
 * until then they name it.
 */
function loginOf(telemetry: SessionTelemetry): AuthKind {
  const { kind } = telemetry.auth
  if (kind !== 'unknown' || !PLAN_USAGE_KNOWN[telemetry.engine]) return kind
  return storedPlanUsage(telemetry.rateLimit, telemetry.updatedAt) ? 'subscription' : kind
}

const isSubscription = (telemetry: SessionTelemetry | null): boolean =>
  !!telemetry && PLAN_USAGE_KNOWN[telemetry.engine] && loginOf(telemetry) === 'subscription'

/**
 * Which chats are working right now, or wait for the user, and what each is
 * doing (`shared/liveSessions.ts`). Reads what the app already tells: every
 * run's events, the subagents that outlive one, session telemetry and the
 * open asks. Holds only what those cannot answer later, in memory.
 *
 * Also keeps the plan usage limits of the profile's Claude login: from the
 * rate limit reports its turns carry, and from {@link refreshPlan}, which the
 * renderer asks for while an external controller is connected. Nothing here
 * asks on its own.
 */
export function createLiveSessionsService(deps: LiveSessionsDeps) {
  const now = deps.now ?? Date.now
  const runs = new Map<string, LiveRun>()
  /** Chats whose run just ended, until their hold is over. */
  const ended = new Map<string, { activity: LiveActivity; since: number; timer: ReturnType<typeof setTimeout> }>()
  /** Chats with a subagent running. */
  const agents = new Map<string, number>()
  /** When each chat now listed became active, so a run, its subagents and its asks keep one place. */
  const listedSince = new Map<string, number>()
  const plans = new Map<string, PlanUsage | null>()
  const pulledAt = new Map<string, number>()
  const inFlight = new Set<string>()
  let resets = 0
  const listeners = new Set<() => void>()
  let puller: PlanPuller | undefined
  let pending: ReturnType<typeof setTimeout> | undefined
  let recheck: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined

  const changed = (): void => {
    if (pending || listeners.size === 0) return
    pending = setTimeout(() => {
      pending = undefined
      for (const listener of [...listeners]) {
        try { listener() } catch (error) { logger.warn('a live sessions listener failed', { error: String(error) }) }
      }
    }, COALESCE_MS)
    pending.unref?.()
  }

  const release = (chatId: string): void => {
    const hold = ended.get(chatId)
    if (!hold) return
    clearTimeout(hold.timer)
    ended.delete(chatId)
  }

  const observer: LiveRunObserver = {
    begin(_userId, chatId) {
      const hold = ended.get(chatId)
      release(chatId)
      runs.set(chatId, { since: hold?.since ?? now(), activity: 'thinking', asks: new Map(), tools: new Map() })
      changed()
    },
    event(_userId, chatId, event) {
      const run = runs.get(chatId)
      if (!run) return
      if (touchesAsks(event)) {
        trackAsk(run.asks, event)
        changed()
      }
      if (event.type === 'error' || event.type === 'done') {
        // Nothing it was parked on can be answered any more.
        run.asks.clear()
        // The first ending is the turn's; a later one only closes the stream.
        if (run.ending === undefined) {
          run.ending = event.type === 'error' ? (event.code === 'rate_limit' ? 'limit' : 'error')
            : event.stopReason === 'canceled' ? null : event.stopReason === 'budget' ? 'limit' : 'done'
        }
        if (run.ending) run.activity = run.ending
        changed()
        return
      }
      const activity = activityOf(run, event)
      if (!activity || activity === run.activity) return
      run.activity = activity
      changed()
    },
    close(_userId, chatId) {
      const run = runs.get(chatId)
      if (!run) return
      runs.delete(chatId)
      // A Stop leaves at once: the user did it, and knows.
      if (run.ending !== null) {
        const timer = setTimeout(() => { ended.delete(chatId); changed() }, LIVE_SESSION_ENDED_MS)
        timer.unref?.()
        ended.set(chatId, { activity: run.ending ?? 'done', since: run.since, timer })
      }
      changed()
    }
  }

  const onSubagents = (chatId: string, snapshot: SessionActivitySnapshot): void => {
    const running = snapshot.items.some((item) => item.kind === 'subagent' && item.state === 'running')
    if (running === agents.has(chatId)) return
    if (running) agents.set(chatId, now())
    else agents.delete(chatId)
    changed()
  }

  const planOf = (userId: string): PlanUsage | null => {
    const known = plans.get(userId)
    if (known !== undefined) return known
    let plan: PlanUsage | null = null
    try {
      for (const telemetry of deps.recentTelemetry(userId).filter((each) => isSubscription(each) && !deps.inVault(each.chatId)).reverse()) {
        const reading = storedPlanUsage(telemetry.rateLimit, telemetry.updatedAt)
        if (reading) plan = mergePlanUsage(plan, reading)
      }
    } catch (error) {
      logger.warn('the stored plan usage could not be read', { error: String(error) })
    }
    plans.set(userId, plan)
    return plan
  }

  const onTelemetry = (chatId: string, telemetry: SessionTelemetry): void => {
    const reading = isSubscription(telemetry) && !deps.inVault(chatId) ? storedPlanUsage(telemetry.rateLimit, telemetry.updatedAt) : null
    // A profile nobody read the plan of yet is seeded, this report included, when somebody does.
    if (reading) for (const [userId, plan] of plans) {
      const merged = mergePlanUsage(plan, reading)
      if (JSON.stringify(merged) !== JSON.stringify(plan) && deps.listed(userId, chatId)) plans.set(userId, merged)
    }
    changed()
  }

  const asksOf = (userId: string): Map<string, number> => {
    const asks = new Map<string, number>()
    try {
      for (const { chatId, since } of deps.openAsks(userId)) asks.set(chatId, Math.min(since, asks.get(chatId) ?? since))
    } catch (error) {
      logger.warn('the open asks could not be read', { error: String(error) })
    }
    return asks
  }

  const telemetryOf = (chatId: string): LiveSession['telemetry'] => {
    const telemetry = deps.telemetry.get(chatId)
    return telemetry && {
      engine: telemetry.engine,
      // A vault's login is its own: this profile's plan rings say nothing of it.
      auth: deps.inVault(chatId) ? 'unknown' : loginOf(telemetry),
      model: telemetry.model.resolved ?? telemetry.model.selected ?? null,
      context: { used: telemetry.context.used, size: telemetry.context.size, sizeAuthoritative: telemetry.context.sizeAuthoritative }
    }
  }

  return {
    /** Follow the app's sessions. Once; answers nothing until then. */
    start(): void {
      if (stop) return
      const unsubscribe = [deps.runs.observe(observer), deps.subagents.onChange(onSubagents), deps.telemetry.onChange(onTelemetry)]
      stop = () => { for (const each of unsubscribe) each() }
    },

    /** Stop following and forget everything. */
    dispose(): void {
      stop?.()
      stop = undefined
      this.reset()
      runs.clear()
      agents.clear()
      if (pending) clearTimeout(pending)
      pending = undefined
    },

    /** The profile is being left. What runs goes on being followed; what was held for the profile goes. */
    reset(): void {
      for (const chatId of [...ended.keys()]) release(chatId)
      listedSince.clear()
      plans.clear()
      pulledAt.clear()
      resets += 1
      if (recheck) clearTimeout(recheck)
      recheck = undefined
      changed()
    },

    /** The chat was trashed or deleted. */
    forget(chatId: string): void {
      release(chatId)
      agents.delete(chatId)
      listedSince.delete(chatId)
      changed()
    },

    /** The driver names one of the chat's tool calls, before the run's own events for it. */
    toolActivity(chatId: string, toolId: string, activity: LiveActivity): void {
      const run = runs.get(chatId)
      if (!run || run.ending !== undefined) return
      run.tools.set(toolId, activity)
      if (run.activity === activity) return
      run.activity = activity
      changed()
    },

    installPlanPuller(next: PlanPuller): void {
      puller = next
    },

    /**
     * Ask for the plan usage limits, at most once a minute per profile and
     * only through a chat of a subscription login. A failure changes nothing.
     */
    async refreshPlan(userId: string): Promise<void> {
      const last = pulledAt.get(userId)
      if (!puller || inFlight.has(userId) || (last !== undefined && now() - last < PLAN_REFRESH_MS)) return
      inFlight.add(userId)
      // `reset` clears this: a profile left meanwhile is read afresh when it is back.
      const epoch = resets
      try {
        const raw = await puller((chatId) => {
          const ok = isSubscription(deps.telemetry.get(chatId)) && !deps.inVault(chatId) && deps.listed(userId, chatId)
          // Only a minute in which a session was really asked counts.
          if (ok) pulledAt.set(userId, now())
          return ok
        })
        const reading = readPlanUsageResponse(raw, now())
        if (!reading || epoch !== resets) return
        plans.set(userId, mergePlanUsage(planOf(userId), reading))
        changed()
      } catch (error) {
        logger.warn('the plan usage limits could not be refreshed', { error: error instanceof Error ? error.name : 'error' })
      } finally {
        inFlight.delete(userId)
      }
    },

    snapshot(userId: string): LiveSessionsSnapshot {
      const asks = asksOf(userId)
      const sessions: LiveSession[] = []
      let askWaits = false
      for (const chatId of new Set([...runs.keys(), ...agents.keys(), ...asks.keys(), ...ended.keys()])) {
        if (!deps.listed(userId, chatId)) continue
        const run = runs.get(chatId)
        const hold = ended.get(chatId)
        const waiting = asks.has(chatId) || (run?.asks.size ?? 0) > 0
        const active = waiting || run !== undefined || agents.has(chatId)
        if (waiting && !run) askWaits = true
        sessions.push({
          chatId,
          since: listedSince.get(chatId) ?? run?.since ?? hold?.since ?? agents.get(chatId) ?? asks.get(chatId)!,
          activity: waiting ? 'input' : run ? run.activity : active ? 'agent' : hold!.activity,
          waiting,
          ended: !active,
          telemetry: telemetryOf(chatId)
        })
      }
      listedSince.clear()
      for (const session of sessions) listedSince.set(session.chatId, session.since)
      if (askWaits && !recheck) {
        recheck = setTimeout(() => { recheck = undefined; changed() }, ASK_RECHECK_MS)
        recheck.unref?.()
      }
      sessions.sort((a, b) => a.since - b.since || (a.chatId < b.chatId ? -1 : 1))
      return { sessions, plan: structuredClone(planOf(userId)) }
    },

    /** Told, a moment later, that a snapshot may read differently now. */
    onChange(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}

/**
 * The asks of this profile the user can act on here, on the Inbox's own terms
 * (`inboxService.list`): a parked run's, or one whose task is under way on
 * this device. One already answered and waiting for its queue is not waiting
 * for the user.
 */
function openAsks(userId: string): { chatId: string; since: number }[] {
  const open = taskInputRequestRepo.listOpen(userId).filter(({ row }) => row.queuedAnswer === null)
  if (open.length === 0) return []
  const device = syncRepo.getState(userId)?.deviceId ?? null
  return open.filter(({ row }) => {
    if (row.resume === 'reply' && ['driver', 'handover'].includes(row.deliveryOwner)) return true
    const task = taskRepo.getById(userId, row.taskId)
    return !!task && task.executor === 'desktop' && taskRunsHere({ executor: 'desktop', executorDevice: task.executorDevice }, device) &&
      ['blocked', 'in_progress'].includes(task.status)
  }).map(({ row }) => ({ chatId: row.chatId, since: row.createdAt.getTime() }))
}

export type LiveSessionsService = ReturnType<typeof createLiveSessionsService>

export const liveSessionsService = createLiveSessionsService({
  runs: { observe: (observer) => liveRunHub.observe(observer) },
  subagents: { onChange: (listener) => sessionActivityHub.onChange(listener) },
  telemetry: {
    onChange: (listener) => sessionTelemetryService.onChange(listener),
    get: (chatId) => sessionTelemetryService.get(chatId)
  },
  listed: (userId, chatId) => {
    const chat = visibleChat(userId, chatId)
    return !!chat && !chat.deletedAt && !chat.hiddenFromList
  },
  openAsks,
  inVault: (chatId) => !!chatVaultId(chatId),
  recentTelemetry: (userId) => sessionTelemetryRepo.listRecent(chatScopesFor(userId), PLAN_SEED_ROWS)
})
