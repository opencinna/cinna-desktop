import type { AgentStatusSeverity } from '../../../shared/agentStatus'
import { contextBudget } from '../../../shared/aiSpendingLevel'
import type { ChatRunResult } from '../../../shared/chatRunResult'
import type { GaugeAct, GaugeRing, ScreenMessage, WhereDot } from '../../../shared/externalController/protocol'
import { EMPTY_LIVE_SESSIONS, type LiveActivity, type LiveSession, type LiveSessionsSnapshot } from '../../../shared/liveSessions'
import { PLAN_USAGE_KNOWN } from '../../../shared/sessionTelemetry'
import { planWindowView, weeklyWindowFor, type PlanWindowView } from '../../../shared/planUsage'
import { unreadResultIndicator } from '../components/ui/runResultIndicators'

/**
 * The sessions the controller's two screens rotate through (active, finished
 * and not seen yet, and the open one) as they show them: eye 1 is what the
 * shown session does and how much of its limits is used, eye 2 which session
 * that is and how many there are. Pure.
 */

/** At most this many dots fit eye 2. */
export const MAX_DOTS = 12

/** The fields of a chat list row this reads. */
export interface LiveChat {
  id: string
  title: string
  agentId?: string | null
  hiddenFromList?: boolean
  activeRunId?: string | null
  lastRunResult?: ChatRunResult | null
  /** Set for a chat of an Agent Vault. */
  vaultId?: string | null
  updatedAt: Date | string | number
}

/** The fields of an agent this reads. */
export interface LiveAgent {
  id: string
  name: string
  /** Not an agent the user knows by name. */
  conductor?: boolean
  /** Set for a server agent, whose status comes through the server. */
  remoteTargetId?: string | null
}

/** The fields of an (unmuted) agent status this reads. */
export interface LiveAgentStatus {
  agentId: string
  name: string
  severity: AgentStatusSeverity | null
}

/** One session that works or waits, with the names the list gives it. */
export interface ActiveLiveSession {
  chatId: string
  title: string
  agent: string | null
  waiting: boolean
  activity: LiveActivity
  telemetry: LiveSession['telemetry']
}

/** One session of the rotation. */
export interface RotationSession {
  chatId: string
  title: string
  agent: string | null
  /** `idle`: the open chat when it is neither active nor unseen. */
  kind: 'active' | 'unseen' | 'idle'
  waiting: boolean
  /** `status` for an `idle` one: eye 1 shows the agent status. */
  activity: GaugeAct
  /** From the live snapshot; null for the others, whose stored one the view is given. */
  telemetry: LiveSession['telemetry']
}

export interface RotationInput {
  live: LiveSessionsSnapshot | undefined
  chats: readonly LiveChat[] | undefined
  agents: readonly LiveAgent[] | undefined
  /** The chat on the desktop's screen, or null. */
  openChatId: string | null
  /** Chats whose last turn was seen to end on a usage limit, which a run result does not say. */
  limited?: ReadonlySet<string>
  /** Only the active ones: for a controller that draws no `gauge` / `where`. */
  activeOnly?: boolean
}

export interface LiveView {
  /** In rotation order. */
  sessions: RotationSession[]
  /** The one on both screens; null when the rotation is empty. */
  shown: RotationSession | null
  gauge: { rings: GaugeRing[]; act: GaugeAct; sev?: AgentStatusSeverity; title?: string }
  where: { title: string; sub?: string; dots: WhereDot[]; cur: number | null }
}

export interface LiveViewInput extends RotationInput {
  /** Stored telemetry of the rotation's chats that are not active. */
  stored?: ReadonlyMap<string, LiveSession['telemetry']>
  /** Undefined while the list has not been read. */
  statuses: readonly LiveAgentStatus[] | undefined
  /** Part of the list could not be read: the remote agents' rows may be missing. */
  statusesPartial?: boolean
  /** Which session the screens show (the rotation's). */
  shownChatId: string | null
  now: number
}

function titleOf(chat: LiveChat): string {
  return chat.title.trim() || 'New Chat'
}

function agentOf(chat: LiveChat, agents: readonly LiveAgent[]): string | null {
  return (chat.agentId && agents.find((a) => a.id === chat.agentId && !a.conductor)?.name) || null
}

/** The sessions that work or wait and are in the Chats list, oldest first. */
export function activeLiveSessions(
  live: LiveSessionsSnapshot | undefined,
  chats: readonly LiveChat[] | undefined,
  agents: readonly LiveAgent[] | undefined
): ActiveLiveSession[] {
  const byId = new Map((chats ?? []).filter((c) => !c.hiddenFromList).map((c) => [c.id, c]))
  return [...(live ?? EMPTY_LIVE_SESSIONS).sessions]
    .sort((a, b) => a.since - b.since)
    .flatMap((session) => {
      const chat = byId.get(session.chatId)
      // A run that just started may be pushed before the list has its chat.
      if (!chat) return []
      const { chatId, waiting, activity, telemetry } = session
      return [{ chatId, title: titleOf(chat), agent: agentOf(chat, agents ?? []), waiting, activity, telemetry }]
    })
}

const UNSEEN_ACTIVITY = { completed: 'done', failed: 'error', needs_input: 'input' } as const

/**
 * The rotation: the active sessions (oldest first), the finished ones not seen
 * yet (latest first), then the open chat when it is neither. At most
 * {@link MAX_DOTS}; the open and the active ones are the last to be cut.
 */
export function rotationSessions(input: RotationInput): RotationSession[] {
  const { chats = [], agents = [], openChatId, limited } = input
  const active = activeLiveSessions(input.live, chats, agents).map((s): RotationSession => ({ ...s, kind: 'active' }))
  if (input.activeOnly) return active.slice(0, MAX_DOTS)
  const ids = new Set(active.map((s) => s.chatId))
  const row = (chat: LiveChat, kind: 'unseen' | 'idle', activity: GaugeAct): RotationSession => ({
    chatId: chat.id,
    title: titleOf(chat),
    agent: agentOf(chat, agents),
    kind,
    waiting: false,
    activity,
    telemetry: null
  })
  const unseen = chats
    .filter((c) => !c.hiddenFromList && !ids.has(c.id) && unreadResultIndicator(c.lastRunResult, !!c.activeRunId) !== null)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .map((c) => {
      const status = c.lastRunResult!.status as keyof typeof UNSEEN_ACTIVITY
      return row(c, 'unseen', status === 'failed' && limited?.has(c.id) ? 'limit' : UNSEEN_ACTIVITY[status])
    })
  const all = [...active, ...unseen]
  // A chat kept out of the list is shown while it is open, unless it runs: nothing says what it does.
  const open = openChatId ? chats.find((c) => c.id === openChatId) : undefined
  if (open && !all.some((s) => s.chatId === open.id) && !(open.hiddenFromList && open.activeRunId)) {
    all.push(row(open, 'idle', 'status'))
  }
  const rank = (s: RotationSession): number => (s.chatId === openChatId ? 0 : s.kind === 'active' ? 1 : 2)
  const kept = new Set([...all].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_DOTS))
  return all.filter((s) => kept.has(s))
}

function contextRing(telemetry: LiveSession['telemetry']): GaugeRing {
  const context = telemetry?.context
  if (!context || !context.sizeAuthoritative || !(context.size > 0)) return { id: 'ctx', v: null }
  const share = (tokens: number): number => Math.max(0, Math.min(100, Math.round((tokens / context.size) * 100)))
  return {
    id: 'ctx',
    v: share(context.used),
    bands: [share(contextBudget('eco', context.size)), share(contextBudget('mid', context.size))]
  }
}

type PlanRing = Extract<GaugeRing, { st: string }>

const PLAN_PERIOD_MS: Record<PlanRing['id'], number> = { week: 7 * 24 * 3_600_000, '5h': 5 * 3_600_000 }

/** A plan window's ring; `p` is how much of its period has gone by (0–100). */
function planRing(id: PlanRing['id'], view: PlanWindowView | null, now: number): PlanRing {
  const v = view?.v ?? null
  const ring: PlanRing = { id, v, st: view?.st ?? 'ok' }
  if (v === null || view?.resetsAt === undefined) return ring
  const length = PLAN_PERIOD_MS[id]
  const gone = now - (view.resetsAt - length)
  return { ...ring, p: Math.round(Math.max(0, Math.min(100, (100 * gone) / length))) }
}

function sessionRings(session: Pick<RotationSession, 'telemetry'>, plan: LiveSessionsSnapshot['plan'], now: number): GaugeRing[] {
  const { telemetry } = session
  // Only a Claude subscription's limits are known; any other login's are not these.
  const own = telemetry && PLAN_USAGE_KNOWN[telemetry.engine] && telemetry.auth === 'subscription' ? plan : null
  const week = own ? weeklyWindowFor(own, telemetry?.model ?? null, now) : null
  const fiveHour = own ? planWindowView(own.fiveHour, now) : null
  return [
    planRing('week', week, now),
    planRing('5h', fiveHour, now),
    contextRing(telemetry)
  ]
}

function idleRings(plan: LiveSessionsSnapshot['plan'], now: number): GaugeRing[] {
  return [
    { ...planRing('week', weeklyWindowFor(plan, null, now), now), dim: true },
    { ...planRing('5h', planWindowView(plan?.fiveHour ?? null, now), now), dim: true }
  ]
}

/**
 * The agent status eye 1 shows: an error anywhere, else a warning, else the
 * open chat's agent. The list has only agents that reported, so no entry is ok,
 * as is a report without a state. Unknown is for what cannot be read: the list,
 * a server agent's row, or a state the agent worded so that nothing knows it.
 */
function idleStatus(
  statuses: readonly LiveAgentStatus[] | undefined,
  agents: readonly LiveAgent[],
  openAgentId: string | null,
  partial: boolean
): { sev: AgentStatusSeverity; title?: string } {
  if (!statuses) return { sev: 'unknown' }
  for (const severity of ['error', 'warning'] as const) {
    const [first] = statuses
      .filter((s) => s.severity === severity)
      .map((s) => ({ own: s.agentId === openAgentId, name: agents.find((a) => a.id === s.agentId)?.name ?? s.name }))
      .sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name))
    if (first) return { sev: severity, title: first.name }
  }
  const own = openAgentId ? statuses.find((s) => s.agentId === openAgentId) : undefined
  // An agent not in the agents list (not loaded yet) may be a server one too.
  const agent = agents.find((a) => a.id === openAgentId)
  if (partial && !own && openAgentId && (!agent || agent.remoteTargetId)) return { sev: 'unknown' }
  return { sev: own?.severity ?? 'ok' }
}

const dotOf = (session: RotationSession): WhereDot =>
  session.kind === 'active' ? (session.waiting ? 'input' : 'run') : session.kind

export function buildLiveView(input: LiveViewInput): LiveView {
  const { chats = [], agents = [], statuses, statusesPartial = false, openChatId, now } = input
  const plan = input.live?.plan ?? null
  const sessions = rotationSessions(input)
  const open = openChatId ? chats.find((c) => c.id === openChatId) : undefined
  const status = (): ReturnType<typeof idleStatus> => idleStatus(statuses, agents, open?.agentId ?? null, statusesPartial)

  if (sessions.length > 0) {
    const index = Math.max(0, sessions.findIndex((s) => s.chatId === input.shownChatId))
    const picked = sessions[index]
    const shown = picked.kind === 'active' ? picked : { ...picked, telemetry: input.stored?.get(picked.chatId) ?? null }
    return {
      sessions,
      shown,
      gauge: { rings: sessionRings(shown, plan, now), act: shown.activity, ...(shown.kind === 'idle' ? status() : {}) },
      where: {
        title: shown.title,
        ...(shown.agent ? { sub: shown.agent } : {}),
        dots: sessions.map(dotOf),
        cur: index
      }
    }
  }
  const agent = open ? agentOf(open, agents) : null
  return {
    sessions,
    shown: null,
    gauge: { rings: idleRings(plan, now), act: 'status', ...status() },
    where: { title: open ? titleOf(open) : '', ...(agent ? { sub: agent } : {}), dots: [], cur: null }
  }
}

// ---------------------------------------------------------------- the screens

const ACTIVITY_WORD: Record<LiveActivity, string> = {
  thinking: 'Thinking',
  typing: 'Typing',
  bash: 'Running command',
  read: 'Reading',
  edit: 'Editing',
  search: 'Searching',
  web: 'Browsing',
  agent: 'Subagent',
  compact: 'Compacting',
  input: 'Needs input',
  limit: 'Limit reached',
  error: 'Error',
  done: 'Done',
  work: 'Working'
}

function stateOf(session: RotationSession): 'running' | 'held' | 'error' {
  if (session.waiting) return 'held'
  return session.activity === 'error' || session.activity === 'limit' ? 'error' : 'running'
}

/** The `status` screens are of active sessions only. */
const activeShown = (view: LiveView): (RotationSession & { activity: LiveActivity }) | null =>
  view.shown?.kind === 'active' ? (view.shown as RotationSession & { activity: LiveActivity }) : null

/** Eye 1; null when a controller that draws no `gauge` keeps the screen it has without live sessions. */
export function liveEye1(view: LiveView, kinds: readonly string[]): ScreenMessage | null {
  const { gauge } = view
  if (kinds.includes('gauge')) return { t: 'scr', eye: 1, kind: 'gauge', ...gauge }
  const shown = activeShown(view)
  if (!shown) return null
  const known = gauge.rings.flatMap((ring) => (ring.v === null ? [] : [ring.v]))
  return {
    t: 'scr',
    eye: 1,
    kind: 'status',
    title: ACTIVITY_WORD[shown.activity],
    ...(known.length > 0 ? { value: Math.max(...known), unit: '%' } : {}),
    state: stateOf(shown)
  }
}

/** Eye 2; null when a controller that draws no `where` keeps the screen it has without live sessions. */
export function liveEye2(view: LiveView, kinds: readonly string[]): ScreenMessage | null {
  const { where, sessions } = view
  if (kinds.includes('where')) return { t: 'scr', eye: 2, kind: 'where', ...where }
  const shown = activeShown(view)
  if (!shown) return null
  return { t: 'scr', eye: 2, kind: 'status', title: shown.title, sub: `${sessions.filter((s) => s.kind === 'active').length} active`, state: stateOf(shown) }
}
