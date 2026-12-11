/**
 * User messages, part A: an agent's `messages_send` on the `cinna` MCP
 * server, held on an approval card until the person sends, edits or cancels
 * (feature D2, D11, D12). Shared between main and the renderer; no runtime
 * imports from main.
 */

/** The `cinna` tool an agent sends a message with (`messages.schema.json`). */
export const MESSAGES_SEND_TOOL = 'messages_send'

/** The provider name its transcript row carries (`tool_call.toolProvider`). */
export const MESSAGES_PROVIDER_NAME = 'Cinna messages'

/** An approval's address: `msg_<toolCallId>`. */
export const MESSAGE_APPROVAL_PREFIX = 'msg_'

/** A pending send opened, changed or settled in this chat. */
export const MESSAGES_APPROVALS_CHANNEL = 'messages:approvals-changed'

/**
 * Main's answer to "can this profile send messages?" changed — pushed so a
 * surface opened afterwards needs no reload or window focus to see it.
 */
export const MESSAGES_SUPPORT_CHANGED_CHANNEL = 'messages:support-changed'

/** Whether the active profile can send messages: a signed-in Cinna account whose core advertises `messages >= 1`. */
export interface MessagesSupport {
  supported: boolean
  instanceName?: string
}

export interface MessagesSupportChangedPayload {
  profileId: string
  support: MessagesSupport
}

/** Core's limits (feature "Limits"); the desktop refuses past them before any card. */
export const MESSAGE_LIMITS = {
  titleChars: 200,
  summaryChars: 500,
  /** UTF-8 bytes. */
  bodyBytes: 200 * 1024,
  files: 20,
  fileBytes: 25 * 1024 * 1024,
  totalBytes: 50 * 1024 * 1024
} as const

/** A person core's user search returned. */
export interface MessageRecipient {
  id: string
  email: string
  fullName: string | null
}

/** One file the message carries: relative to the agent folder, `/`-separated. */
export interface MessageFile {
  path: string
  size: number
}

/** What an agent asks to send, as the approval card shows it. */
export interface MessageApprovalSummary {
  requestId: string
  chatId: string
  toolCallId: string
  agentId: string
  agentName: string
  /** The agent's `to`, as written. */
  to: string
  /** The person it resolves to; null until someone is picked. */
  recipient: MessageRecipient | null
  /** People the search found for `to` when it did not settle on one. */
  candidates: MessageRecipient[]
  /** Why nobody was picked yet ("No one on Cinna matches …"); null when resolved. */
  recipientNote: string | null
  title: string
  summary: string
  /** In full. */
  body: string
  files: MessageFile[]
  /** The opened message this answers, or null. */
  replyTo: string | null
  /** A Send is under way. */
  busy: boolean
  /** Why the last Send did not go through; the card stays open. */
  error: string | null
  instanceName?: string
}

/** Edit's changes: what is sent instead of the agent's version. Files can only be removed. */
export interface MessageApprovalEdits {
  recipient?: MessageRecipient
  title?: string
  summary?: string
  body?: string
  /** The files to keep, a subset of the request's. */
  files?: string[]
}

export interface MessageApprovalAnswerInput {
  requestId: string
  action: 'send' | 'cancel'
  edits?: MessageApprovalEdits
}

export type MessageFailureCode = 'not_found' | 'forbidden' | 'invalid_input' | 'send_failed'

export type MessageApprovalAnswer =
  | { ok: true; status: MessageSendStatus; message: string }
  | { ok: false; code: MessageFailureCode; message: string }

export type MessageSendStatus = 'sent' | 'declined' | 'failed'

/** The result object `messages_send` returns (the schema's `result`). Always `isError: false`. */
export interface MessageSendToolResult {
  status: MessageSendStatus
  message: string
}

export type MessageSearchOutcome =
  | { ok: true; people: MessageRecipient[] }
  | { ok: false; message: string }

/** UTF-8 length, as core counts the body. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

/** "Ann Lee (ann@x.com)", or the email alone when there is no name. */
export function recipientLabel(person: Pick<MessageRecipient, 'email' | 'fullName'>): string {
  const name = person.fullName?.trim()
  return name ? `${name} (${person.email})` : person.email
}

/** The schema result persisted on the tool row, or null for anything else. */
export function parseMessageSendResult(content: unknown): MessageSendToolResult | null {
  let value = content
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object') return null
  const result = value as Partial<MessageSendToolResult>
  return (result.status === 'sent' || result.status === 'declined' || result.status === 'failed') && typeof result.message === 'string'
    ? { status: result.status, message: result.message }
    : null
}
