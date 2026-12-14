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
  /**
   * Core's `messages` level from discovery (1: step 1; 2: drafts from cloud
   * agents and the CLI). 1 when the answer is only remembered from the last
   * launch; absent when not supported (read as 0).
   */
  level?: number
  instanceName?: string
}

/** Message drafts (step 2) are offered: core advertises `messages >= 2`. Everything about drafts is gated on this. */
export function draftsSupported(support: Pick<MessagesSupport, 'supported' | 'level'> | null | undefined): boolean {
  return !!support && support.supported && (support.level ?? 0) >= 2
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
  /**
   * The same file's absolute path inside the agent folder's realpath, as the
   * send check resolved it: what the agent-file preview and download take
   * (`agent-files:authorize` accepts only absolute paths).
   */
  absPath: string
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

/**
 * An account as text (`ux_rules.md` §13): "Ann Lee <ann@x.com>", or the email
 * alone when there is no name or the name is the email. A name can be changed
 * on the server, so it is never shown without the email.
 */
export function accountLabel(name: string | null | undefined, email: string): string {
  const shown = name?.trim()
  return shown && shown !== email ? `${shown} <${email}>` : email
}

/** A recipient as text: {@link accountLabel}. */
export function recipientLabel(person: Pick<MessageRecipient, 'email' | 'fullName'>): string {
  return accountLabel(person.fullName, person.email)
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

/**
 * An agent a message can be opened with or made a task for: a folder agent on
 * this computer, or (step 2, `kind: 'cloud'`) one of the profile's own cloud
 * agents, whose chats are those bound to one of its core sessions.
 */
export interface MessageAgentChoice {
  id: string
  name: string
  /** The agent's own description, where it has one (the picker shows it). */
  description?: string
  /** Absent: a folder agent on this computer. */
  kind?: 'cloud'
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

/**
 * A chat a received message was delegated to (`chats.opened_message_id`, set
 * by Open with agent), as `messages:delegations` lists them: the profile's
 * listed chats only (not trashed), newest first.
 */
export interface MessageDelegationChat {
  chatId: string
  title: string
  agentId: string | null
  /** The agent's name, or null when the chat has none or its agent is gone. */
  agentName: string | null
  /** ISO 8601. */
  createdAt: string
}

/** A file chip's in-app preview (`messages:read-file-preview`); main decides text or image from the name and type. */
export interface MessageFilePreviewInput {
  messageId: string
  fileId: string
  name: string
  mimeType?: string
}

/** A draft file's in-app preview (`messages:read-draft-file-preview`), as {@link MessageFilePreviewInput} for a draft. */
export interface MessageDraftFilePreviewInput {
  draftId: string
  fileId: string
  name: string
  mimeType?: string
}

/** The previewed file: its text (capped, `truncated` when cut), or an image as a `data:` URL. */
export type MessageFilePreview =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'image'; dataUrl: string; mimeType: string }

export interface MessageReplyInput {
  messageId: string
  text: string
  /** One per opened reply form, reused on every retry of it. */
  clientRef: string
}

/**
 * Re-send a sent message (the Messages history): the original as core holds
 * it, with these edits over it, as a new message. Files can only be removed.
 * A reply keeps its `reply_to` and recipient; `recipientId` is ignored there.
 */
export interface MessageResendInput {
  messageId: string
  /** One per Re-send (edit session), reused on every retry of it. */
  clientRef: string
  recipientId?: string
  title?: string
  summary?: string
  body?: string
  /** Core's ids of the original's files to leave out. */
  removedFileIds?: string[]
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

/** A message's person as text, for plain-text places (a dialog title, a toast, a notification): {@link accountLabel}, or "Deleted user". */
export function personLabel(person: UserMessagePerson | null): string {
  return person ? accountLabel(person.name, person.email) : 'Deleted user'
}

/** Waiting in the Inbox: received, not handled, not archived. */
export function isWaitingMessage(message: Pick<UserMessage, 'direction' | 'handledAt' | 'archived'>): boolean {
  return message.direction === 'received' && !message.handledAt && !message.archived
}

// ---- Step 2: drafts from cloud agents and the CLI ---------------------------

/**
 * A draft changed on core (`user_message_draft_created|updated`) or through
 * an action here: chat cards read it again, and main's follow-up collector
 * reacts to a final status. Pushed to every window and to in-process
 * listeners (`onPublishedEvent`).
 */
export const MESSAGES_DRAFT_CHANGED_CHANNEL = 'messages:draft-changed'

export type MessageDraftStatus = 'pending' | 'sent' | 'declined' | 'expired'

export interface MessageDraftChangedPayload {
  profileId: string
  draftId: string
  /** Core's session (chat) that drafted it; null for the CLI or once the chat is gone. */
  sessionId: string | null
  /** Null when core's event named a status this app does not know. */
  status: MessageDraftStatus | null
}

/** Who the agent's `to` resolved to on core: one person, several (`candidates`), or nobody. */
export type MessageDraftRecipientState = 'resolved' | 'ambiguous' | 'unknown'

/** A message an agent or the CLI prepared on core, waiting for its owner (`GET /messages/drafts` item). */
export interface MessageDraft {
  id: string
  status: MessageDraftStatus
  source: 'agent' | 'cli'
  /** Null for an account CLI draft or a deleted agent. */
  agent: { id: string; name: string } | null
  sessionId: string | null
  /** The local chat bound to `sessionId`, set by main when the Inbox reads drafts; null or absent when there is none. */
  chatId?: string | null
  /** The agent's name at draft time, or "Cinna CLI". */
  sourceLabel: string
  /** The agent's `to`, verbatim. */
  to: string
  recipient: MessageRecipient | null
  recipientState: MessageDraftRecipientState
  replyTo: string | null
  title: string
  /** The title as the agent gave it; never changes when the owner edits `title`. */
  callTitle: string
  summary: string
  files: UserMessageFileInfo[]
  edited: boolean
  /** The message it became, once sent. */
  messageId: string | null
  agentMessageId: string | null
  createdAt: string
  updatedAt: string
  expiresAt: string
}

/** One draft with its body and, while pending, the people matching `to` (`GET /messages/drafts/{id}`). */
export interface MessageDraftDetail extends MessageDraft {
  body: string
  candidates: MessageRecipient[]
}

/** What Send carries besides the draft as core holds it. */
export interface MessageDraftSendEdits {
  recipientId?: string
  title?: string
  summary?: string
  body?: string
  removeFileIds?: string[]
}

export type MessageDraftFailureCode =
  | 'draft_expired'
  | 'draft_not_pending'
  | 'draft_changed'
  | 'recipient_required'
  /** A step-1 send refusal that a retry or an edit may get past. */
  | 'send_failed'
  /** `client_ref_conflict` / `client_ref_used`: sending again cannot help. */
  | 'send_final'
  | 'not_found'
  | 'unreachable'
  | 'reauth'
  | 'unsupported'
  | 'invalid_input'

/**
 * Every answer of a draft action, refusals included, as data. A refusal
 * carries the draft as core holds it now when it was read again
 * (`draft_changed`, `draft_not_pending`, `draft_expired`).
 */
export type MessageDraftOutcome =
  | { ok: true; draft: MessageDraftDetail }
  | { ok: false; code: MessageDraftFailureCode; message: string; draft?: MessageDraftDetail }

/** "Sent to Ann Lee: <title>" and its siblings: a settled draft in one line; null while pending. */
export function draftStatusLine(draft: Pick<MessageDraft, 'status' | 'recipient' | 'title'>): string | null {
  if (draft.status === 'sent') return `Sent to ${draft.recipient ? recipientLabel(draft.recipient) : 'someone'}: ${draft.title}`
  if (draft.status === 'declined') return `Not sent: ${draft.title}`
  if (draft.status === 'expired') return `Expired unsent: ${draft.title}`
  return null
}
