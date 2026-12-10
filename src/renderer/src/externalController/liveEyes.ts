import type { AgentStatusSeverity } from '../../../shared/agentStatus'
import { contextBudget } from '../../../shared/aiSpendingLevel'
import type { ChatRunResult } from '../../../shared/chatRunResult'
import type { GaugeAct, GaugeRing, ScreenMessage, WhereDot } from '../../../shared/externalController/protocol'
import { EMPTY_LIVE_SESSIONS, type LiveActivity, type LiveSession, type LiveSessionsSnapshot } from '../../../shared/liveSessions'
import { PLAN_USAGE_KNOWN } from '../../../shared/sessionTelemetry'
import { planWindowView, weeklyWindowFor } from '../../../shared/planUsage'
import { unreadResultIndicator } from '../components/ui/runResultIndicators'

/**
 * The live sessions as the controller's two screens show them: eye 1 is what
 * the shown session does and how much of its limits is used, eye 2 which
 * session that is and how many there are. Pure.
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
  updatedAt: Date | string | number
}

/** The fields of an agent this reads. */
export interface LiveAgent {
  id: string
  name: string
  /** Not an agent the user knows by name. */
  conductor?: boolean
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

export interface LiveView {
  /** In rotation order. */
  active: ActiveLiveSession[]
  /** The one on both screens; null when none is active. */
  shown: ActiveLiveSession | null
  gauge: { rings: GaugeRing[]; act: GaugeAct; sev?: AgentStatusSeverity; title?: string }
  where: { title: string; sub?: string; dots: WhereDot[]; cur: number | null }
}

export interface LiveViewInput {
  live: LiveSessionsSnapshot | undefined
  chats: readonly LiveChat[] | undefined
  agents: readonly LiveAgent[] | undefined
  statuses: readonly LiveAgentStatus[] | undefined
  /** The chat on the desktop's screen, or null. */
  openChatId: string | null
  /** Which active session the screens show (the rotation's). */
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

function activeRings(session: ActiveLiveSession, plan: LiveSessionsSnapshot['plan'], now: number): GaugeRing[] {
  const { telemetry } = session
  // Only a Claude subscription's limits are known; any other login's are not these.
  const own = telemetry && PLAN_USAGE_KNOWN[telemetry.engine] && telemetry.auth === 'subscription' ? plan : null
  const week = own ? weeklyWindowFor(own, telemetry?.model ?? null, now) : null
  const fiveHour = own ? planWindowView(own.fiveHour, now) : null
  return [
    { id: 'week', v: week?.v ?? null, st: week?.st ?? 'ok' },
    { id: '5h', v: fiveHour?.v ?? null, st: fiveHour?.st ?? 'ok' },
    contextRing(telemetry)
  ]
}

function idleRings(plan: LiveSessionsSnapshot['plan'], now: number): GaugeRing[] {
  const week = weeklyWindowFor(plan, null, now)
  const fiveHour = planWindowView(plan?.fiveHour ?? null, now)
  return [
    { id: 'week', v: week.v, st: week.st, dim: true },
    { id: '5h', v: fiveHour.v, st: fiveHour.st, dim: true }
  ]
}

/** The agent status eye 1 shows: an error anywhere, else a warning, else the open chat's agent. */
function idleStatus(
  statuses: readonly LiveAgentStatus[],
  agents: readonly LiveAgent[],
  openAgentId: string | null
): { sev: AgentStatusSeverity; title?: string } {
  for (const severity of ['error', 'warning'] as const) {
    const [first] = statuses
      .filter((s) => s.severity === severity)
      .map((s) => ({ own: s.agentId === openAgentId, name: agents.find((a) => a.id === s.agentId)?.name ?? s.name }))
      .sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name))
    if (first) return { sev: severity, title: first.name }
  }
  const own = openAgentId ? statuses.find((s) => s.agentId === openAgentId) : undefined
  return { sev: own?.severity ?? 'unknown' }
}

export function buildLiveView(input: LiveViewInput): LiveView {
  const { chats = [], agents = [], statuses = [], openChatId, now } = input
  const plan = input.live?.plan ?? null
  const active = activeLiveSessions(input.live, chats, agents)
  const ids = new Set(active.map((s) => s.chatId))
  const unseen = chats
    .filter((c) => !c.hiddenFromList && !ids.has(c.id) && unreadResultIndicator(c.lastRunResult, !!c.activeRunId) !== null)
    .length
  // Unseen dots look alike, so only how many there are matters, not their order.
  const dots = [
    ...active.map((s): WhereDot => (s.waiting ? 'input' : 'run')),
    ...Array<WhereDot>(unseen).fill('unseen')
  ].slice(0, MAX_DOTS)

  if (active.length > 0) {
    const index = Math.max(0, active.findIndex((s) => s.chatId === input.shownChatId))
    const shown = active[index]
    return {
      active,
      shown,
      gauge: { rings: activeRings(shown, plan, now), act: shown.activity },
      where: {
        title: shown.title,
        ...(shown.agent ? { sub: shown.agent } : {}),
        dots,
        cur: Math.min(index, MAX_DOTS - 1)
      }
    }
  }
  const open = openChatId ? chats.find((c) => c.id === openChatId) : undefined
  const agent = open ? agentOf(open, agents) : null
  return {
    active,
    shown: null,
    gauge: { rings: idleRings(plan, now), act: 'status', ...idleStatus(statuses, agents, open?.agentId ?? null) },
    where: { title: open ? titleOf(open) : '', ...(agent ? { sub: agent } : {}), dots, cur: null }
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

function stateOf(session: ActiveLiveSession): 'running' | 'held' | 'error' {
  if (session.waiting) return 'held'
  return session.activity === 'error' || session.activity === 'limit' ? 'error' : 'running'
}

/** Eye 1; null when a controller that draws no `gauge` keeps the screen it has without live sessions. */
export function liveEye1(view: LiveView, kinds: readonly string[]): ScreenMessage | null {
  const { gauge, shown } = view
  if (kinds.includes('gauge')) return { t: 'scr', eye: 1, kind: 'gauge', ...gauge }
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
  const { where, shown, active } = view
  if (kinds.includes('where')) return { t: 'scr', eye: 2, kind: 'where', ...where }
  if (!shown) return null
  return { t: 'scr', eye: 2, kind: 'status', title: shown.title, sub: `${active.length} active`, state: stateOf(shown) }
}
