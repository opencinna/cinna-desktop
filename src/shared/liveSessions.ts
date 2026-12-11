/**
 * Live sessions: which chats are working right now (or wait for the user),
 * what each is doing, and how much of the engine login's plan is used. Main
 * computes it (`liveSessionsService.ts`) for the external controller's
 * screens; the renderer adds names, results and the agent status.
 *
 * Plan usage carries no account identity: which login it is, nobody here knows.
 */
import { storedPlanUsage } from './planUsage'
import { PLAN_USAGE_KNOWN, type AuthKind, type SessionTelemetry, type TelemetryEngine } from './sessionTelemetry'

/**
 * What a session is doing, as the external controller's `act` tokens name it
 * (`status` is the renderer's own, for when no session is active).
 */
export type LiveActivity =
  | 'thinking'
  | 'typing'
  | 'bash'
  | 'read'
  | 'edit'
  | 'search'
  | 'web'
  | 'agent'
  | 'compact'
  | 'input'
  | 'limit'
  | 'error'
  | 'done'
  | 'work'

/** How long a session whose turn just ended stays listed with `done` / `error` / `limit`. */
export const LIVE_SESSION_ENDED_MS = 3_000

export interface LiveSession {
  chatId: string
  /** When it became active; rotation follows this order. */
  since: number
  activity: LiveActivity
  /** An ask of this session is open: a permission, a question. */
  waiting: boolean
  /** Its turn just ended; it leaves the list {@link LIVE_SESSION_ENDED_MS} later. */
  ended: boolean
  /** From the chat's session telemetry; null before any. */
  telemetry: {
    engine: TelemetryEngine
    auth: AuthKind
    /** The model that answered, else the one selected. */
    model: string | null
    context: { used: number; size: number; sizeAuthoritative: boolean }
  } | null
}

export type PlanWindowStatus = 'allowed' | 'allowed_warning' | 'rejected'

/** One window of the plan usage limits, as last reported. */
export interface PlanWindow {
  /** Share of the window used, 0–100; null when only its status is known. */
  used: number | null
  status?: PlanWindowStatus
  /** Epoch ms when the window starts over. */
  resetsAt?: number
  /** Epoch ms of the report. */
  at: number
}

/** A weekly window that counts only some models (`display_name` / `seven_day_opus`). */
export interface PlanModelWindow extends PlanWindow {
  /** Lower case, to be found in a model id or name: `opus`, `sonnet`. */
  model: string
}

/** The plan usage limits of the engine's login (Claude subscriptions only today). */
export interface PlanUsage {
  engine: TelemetryEngine
  fiveHour: PlanWindow | null
  sevenDay: PlanWindow | null
  modelWeekly: PlanModelWindow[]
}

/**
 * The chat's login. A chat's first turn reports plan limits before its login
 * kind arrives, at the turn's end; only a subscription has such limits, so
 * until then they name it.
 */
export function loginOf(telemetry: SessionTelemetry): AuthKind {
  const { kind } = telemetry.auth
  if (kind !== 'unknown' || !PLAN_USAGE_KNOWN[telemetry.engine]) return kind
  return storedPlanUsage(telemetry.rateLimit, telemetry.updatedAt) ? 'subscription' : kind
}

/**
 * A chat's session telemetry as the screens read it. An Agent Vault's login is
 * its own, so such a chat's is `unknown`: the profile's plan rings say nothing
 * of it.
 */
export function liveTelemetryOf(telemetry: SessionTelemetry | null, inVault: boolean): LiveSession['telemetry'] {
  return telemetry && {
    engine: telemetry.engine,
    auth: inVault ? 'unknown' : loginOf(telemetry),
    model: telemetry.model.resolved ?? telemetry.model.selected ?? null,
    context: { used: telemetry.context.used, size: telemetry.context.size, sizeAuthoritative: telemetry.context.sizeAuthoritative }
  }
}

export interface LiveSessionsSnapshot {
  /** Oldest `since` first. Only chats the active profile sees. */
  sessions: LiveSession[]
  /**
   * Chats kept out of the Chats list that work or wait. The screens show none
   * of them; the `attention` cue needs one that is open.
   */
  unlisted?: { chatId: string; waiting: boolean }[]
  plan: PlanUsage | null
}

export const EMPTY_LIVE_SESSIONS: LiveSessionsSnapshot = { sessions: [], plan: null }

/** Main → renderer, only while the experimental external controller API is on: a {@link LiveSessionsSnapshot}. */
export const LIVE_SESSIONS_CHANGED_CHANNEL = 'live-sessions:changed'
