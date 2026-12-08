/**
 * Which agents are already working in a session right now — a chat whose turn
 * is running, typed or dispatched. Several sessions on one local agent may run
 * side by side; whether they conflict is the user's call, and the surfaces that
 * start one more only warn (`AgentActiveSessionNotice`).
 *
 * Pure type module plus constants: imported from main, preload and the renderer.
 */
import type { AgentEngine } from './engine'

/** What a turn was started on, or the next one would be: requested with requested, never what a session reports. */
export interface AgentRunModel {
  engine: AgentEngine
  /** The model asked of the engine, a work complexity already resolved; null: the engine's default. */
  model: string | null
  /** How the surfaces name it: "Opus 5.5", "Codex’s default model". */
  name: string
}

/** A turn that cannot start yet: the agent's one process is still busy with other turns. */
export interface AgentSessionWait {
  /** `changed`: the agent's settings moved. `restart`: its process has to be restarted first. */
  reason: 'changed' | 'restart'
  /** The newest running chat of the agent, for Open; null when none this profile sees holds the process (a call inside another chat, say). */
  on: { chatId: string; title: string | null } | null
}

/** One running session: the chat a turn holds now, and the agent answering in it. */
export interface AgentActiveSession {
  agentId: string
  chatId: string
  /** The chat's title; null while it still has none (empty, or the default "New Chat"). */
  title: string | null
  /** Epoch milliseconds the turn took the chat, when main saw it open. */
  startedAt?: number
  /**
   * What the running turn was started on, once its prompt went out (a turn
   * still starting or waiting, and a `/run:` command, have none). `differs`:
   * the agent's next message would run on something else. `plannedAt`: epoch
   * milliseconds its settings were read; a save after that did not reach it.
   */
  runsOn?: AgentRunModel & { differs: boolean; plannedAt: number }
  /** The turn waits for the agent's process, and has for a moment. */
  waiting?: AgentSessionWait
}

/**
 * `agentSessions:active`. The active profile's running sessions, newest first.
 * Returned as data: a thrown `DomainError.code` does not survive the bridge.
 */
export type AgentActiveSessionsResult =
  | { ok: true; sessions: AgentActiveSession[] }
  | { ok: false; code: 'not_activated'; message: string }

/** What a chat's last run used beside what the agent uses now. */
export interface ChatLastRun {
  last: AgentRunModel
  current: AgentRunModel
  /** Another engine or another requested model. An effort alone is no difference. */
  differs: boolean
}

/**
 * `agentSessions:last-run`. `running`: a turn holds the chat now. `lastRun` is
 * null when none is recorded, or the agent is not the chat's own folder or
 * vault agent. Data, never thrown.
 */
export type ChatLastRunResult =
  | { ok: true; running: boolean; lastRun: ChatLastRun | null }
  | { ok: false; code: 'not_activated'; message: string }

/**
 * `agentSessions:background-work`. `stops`: the next message to the agent
 * restarts it and stops work it runs in the background. Only that much leaves
 * main: the work may be in another profile's chat. Data, never thrown.
 */
export type AgentBackgroundWorkResult =
  | { ok: true; stops: boolean }
  | { ok: false; code: 'not_activated'; message: string }

/** Pushed by main whenever a turn or a task runner takes or lets go of a chat, when a turn's prompt goes out or its wait begins or ends, and when an agent starts or stops having background work; the renderer re-reads on it. */
export const AGENT_SESSIONS_CHANGED_CHANNEL = 'agentSessions:changed'
