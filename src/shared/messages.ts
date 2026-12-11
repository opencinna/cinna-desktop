/**
 * User messages, part A: an agent's `messages_send` on the `cinna` MCP
 * server, held on an approval card until the person sends, edits or cancels
 * (feature D2, D11, D12). Shared between main and the renderer; no runtime
 * imports from main.
 */

import type { MessageAttachment } from './attachments'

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

// ---- Part B: the receiving side --------------------------------------------

/**
 * Main's copy of the profile's messages changed (a sync, an event, an action
 * here): the Inbox and the history read again.
 */
export const MESSAGES_CHANGED_CHANNEL = 'messages:changed'

export interface MessagesChangedPayload {
  profileId: string
}

/** One side of a message, as core names it (`name` is the full name, or the email when there is none). */
export interface UserMessagePerson {
  id: string
  name: string
  email: string
}

export interface UserMessageFileInfo {
  id: string
  name: string
  size: number
  mimeType: string
}

/** A message as main holds it: core's list item (no body), plus what this computer knows about it. */
export interface UserMessage {
  id: string
  threadId: string
  replyTo: string | null
  /** Null once that account was deleted. */
  sender: UserMessagePerson | null
  recipient: UserMessagePerson | null
  title: string
  summary: string
  files: UserMessageFileInfo[]
  /** ISO timestamps, as core sent them. */
  createdAt: string
  updatedAt: string
  /** Always null on a sent message: there are no read receipts. */
  readAt: string | null
  handledAt: string | null
  archived: boolean
  direction: 'received' | 'sent'
  /**
   * The chat on this computer it (a sent message) or what it answers (a
   * received reply) was sent from (`user_message_origins`), so a reply links
   * back to it; null when nothing of it was sent from here.
   */
  originChatId: string | null
}

/** A message with its body (`GET /messages/{id}`, a thread). */
export interface UserMessageFull extends UserMessage {
  body: string
}

/** Someone this user muted (D8). */
export interface UserMessageMute {
  user: UserMessagePerson
  createdAt: string
}

/** Every answer of a message action: done, or a sentence for the card. */
export type MessageActionOutcome<T extends object = object> = ({ ok: true } & T) | { ok: false; message: string }

/** The history view: received handled or archived, and sent; newest first. */
export interface UserMessagesHistory {
  messages: UserMessage[]
  mutes: UserMessageMute[]
  /** Why `box=sent` or the mutes could not be read; what was read is still shown. */
  error: string | null
}

/** A folder agent on this computer a message can be opened with or made a task for. */
export interface MessageAgentChoice {
  id: string
  name: string
  /** Its most recent chats, newest first. */
  chats: Array<{ id: string; title: string; updatedAt: string }>
}

export interface OpenWithAgentInput {
  messageId: string
  agentId: string
  /** One of that agent's chats; absent for a new chat. */
  chatId?: string
}

/** What the renderer puts in the chat's composer. Nothing is sent (V5). */
export interface OpenWithAgentResult {
  chatId: string
  attachments: MessageAttachment[]
  prefill: string
}

export interface MessageReplyInput {
  messageId: string
  text: string
  /** One per opened reply form, reused on every retry of it. */
  clientRef: string
}

/** The longest reply text (characters) that goes as the summary alone; longer text becomes the body. */
export const REPLY_SUMMARY_LIMIT = 500
/** How much of a longer reply is kept as its summary, before the ellipsis. */
export const REPLY_SUMMARY_CUT = 480
/** The longest reply a person may write here (core's body limit is in bytes; this is well inside it). */
export const REPLY_TEXT_MAX = 20_000

/** "Deleted user" for an account that is gone. */
export function personName(person: UserMessagePerson | null): string {
  return person ? person.name || person.email : 'Deleted user'
}

/** Waiting in the Inbox: received, not handled, not archived. */
export function isWaitingMessage(message: Pick<UserMessage, 'direction' | 'handledAt' | 'archived'>): boolean {
  return message.direction === 'received' && !message.handledAt && !message.archived
}
