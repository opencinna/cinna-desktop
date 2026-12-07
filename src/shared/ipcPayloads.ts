/**
 * Shared payload shape for invoke-based run:start and port-based run:send.
 * The latter uses ipcRenderer.postMessage because it carries a MessagePort,
 * so the payload arrives as a single argument to the handler — keeping it as
 * a named-field object instead of a positional array prevents foot-guns when
 * fields are added later.
 */

import type { MessageAttachment } from './attachments'
import type { DashboardContext } from './dashboards'
import type { CliCommand } from './cliCommands'

/**
 * One user message for run:start or the generic run:send port interface.
 * Main resolves the recipient from chats.router; addressing is the user's
 * explicit gesture in a human-routed chat.
 */
export interface RunSendPayload {
  chatId: string
  content: string
  /**
   * File attachments to ship with this user turn. Persisted on the user message
   * either way; what happens to them next depends on who answers (the Cinna
   * backend's file ids for an agent, provider-native content blocks for the
   * model).
   */
  attachments?: MessageAttachment[]
  /**
   * The agent this message addresses, in a `human`-routed chat — the user's own
   * gesture in the composer, which is the one input main cannot derive from the
   * chat row. Ignored by every other router, and ignored here too if it names
   * an agent the chat is not carrying. Absent means "whoever answered last".
   */
  addressedAgentId?: string | null
  /**
   * What the user sees on the dashboard, from the dashboard panel's composer
   * only (README D7). Wire-only: main validates and caps it, adds the
   * `<dashboard_context>` section when it changed, and never persists it.
   */
  dashboardContext?: DashboardContext | null
  /**
   * The `/` entry the composer offered that this message opens with (plugin or
   * the agent's own `/run:`), for the sent message's command card. Main checks
   * it (`sanitizeSentCommand`) and keeps it for the user row only; it never
   * reaches the engine.
   */
  command?: CliCommand | null
  /**
   * Not typed as a reply (a prompt pressed on a dashboard tile): queue it
   * behind a question the running turn waits on rather than stop the turn.
   */
  keepQuestion?: boolean
}

/**
 * What `run:start` did with a message. A chat with a turn already running
 * either takes it into that turn (`injected`, where the engine supports it) or
 * holds it in main until the turn ends (`queued`).
 */
export type RunStartResult =
  | { kind: 'started'; runId: string }
  /**
   * `saved`: the engine took the message only after the turn's rows were
   * saved, so main saved it as a row of its own — possibly after a view had
   * already refetched the chat, which then has to read it again.
   */
  | { kind: 'injected'; saved?: true }
  | { kind: 'queued'; queuedId: string }

/**
 * One message waiting for the chat's running turn to end. `content` may be
 * empty when the message carries files; `attachments` is present only when it
 * does. A message with files is never handed to the running turn — it waits
 * for the turn to end and is sent as an idle send would send it.
 */
export interface RunQueueItem {
  id: string
  content: string
  createdAt: number
  attachments?: MessageAttachment[]
}

/** A queued message as `run:queue-take` gives it back to the composer. */
export interface RunQueueTakenItem {
  content: string
  attachments?: MessageAttachment[]
}

/**
 * A chat's queue. `held` means the turn ended without finishing (stopped,
 * failed, out of budget): nothing is sent, and the composer takes the items
 * back.
 */
export interface RunQueueView {
  items: RunQueueItem[]
  held: boolean
}

/** Main → renderer: a chat's queue changed. Payload `{ chatId, view }`, `view` being the queue as it now stands. */
export const RUN_QUEUE_CHANGED_CHANNEL = 'run:queue-changed'
