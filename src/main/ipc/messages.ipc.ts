import { userActivation } from '../auth/activation'
import { getProfileScopeUserId } from '../auth/scope'
import { messageApprovals, messagesSupport, searchMessageRecipients } from '../services/messages/messageService'
import { messageActions, messageDrafts, messageSync } from '../services/messages/messageInbox'
import type {
  MessageActionOutcome,
  MessageAgentChoice,
  MessageDelegationChat,
  MessageFilePreview,
  OpenWithAgentResult,
  UserMessageFull,
  UserMessagesHistory,
  MessageApprovalAnswer,
  MessageApprovalEdits,
  MessageApprovalSummary,
  MessageDraftOutcome,
  MessageSearchOutcome,
  MessagesSupport
} from '../../shared/messages'
import { ipcHandle } from './_wrap'

/**
 * User messages, part A: whether the profile can send, the pending sends of
 * agents' `messages_send` and their answers, and core's user search for the
 * card's recipient picker. Thin: activation gate, delegate. Every payload is
 * untrusted — the registry re-checks edits as core would — and every answer,
 * refusals included, is data (`src/shared/messages.ts`). No token crosses.
 */
export function registerMessageHandlers(): void {
  ipcHandle('messages:support', (): Promise<MessagesSupport> => {
    userActivation.requireActivated()
    return messagesSupport.support()
  })

  /** A chat's pending sends, for the transcript card. */
  ipcHandle('messages:approvals', (_event, chatId: unknown): MessageApprovalSummary[] => {
    userActivation.requireActivated()
    return typeof chatId === 'string' ? messageApprovals.list(getProfileScopeUserId(), chatId) : []
  })

  /** One pending send by its Inbox address (`msg_…`), or null once it no longer waits. */
  ipcHandle('messages:approval', (_event, requestId: unknown): MessageApprovalSummary | null => {
    userActivation.requireActivated()
    return typeof requestId === 'string' ? messageApprovals.get(getProfileScopeUserId(), requestId) : null
  })

  /** Send (with Edit's changes) or Cancel. Only the active profile's. */
  ipcHandle('messages:answer-approval', (_event, input?: { requestId?: unknown; action?: unknown; edits?: unknown }): Promise<MessageApprovalAnswer> => {
    userActivation.requireActivated()
    const requestId = typeof input?.requestId === 'string' ? input.requestId : ''
    const action = input?.action === 'send' || input?.action === 'cancel' ? input.action : null
    if (!requestId || !action) return Promise.resolve({ ok: false, code: 'invalid_input', message: 'Choose Send or Cancel.' })
    return messageApprovals.answer(getProfileScopeUserId(), requestId, action, editsOf(input?.edits))
  })

  /** People on the active profile's Cinna for the recipient picker (≥ 2 characters). */
  ipcHandle('messages:search-users', (_event, query: unknown): Promise<MessageSearchOutcome> => {
    userActivation.requireActivated()
    return searchMessageRecipients(getProfileScopeUserId(), query)
  })

  // ---- Part B: received messages. The Inbox lists them through `inbox:list`. ----

  /** A window took focus: one delta of the active profile's messages. */
  ipcHandle('messages:refresh', async (): Promise<void> => {
    userActivation.requireActivated()
    await messageSync.refresh(getProfileScopeUserId())
  })

  /** The folder agents a message can be opened with or made a task for, with their recent chats. */
  ipcHandle('messages:agents', (): MessageAgentChoice[] => {
    userActivation.requireActivated()
    return messageActions.agents(getProfileScopeUserId())
  })

  /** Opening a card marks it read, once. */
  ipcHandle('messages:mark-read', (_event, messageId: unknown): Promise<MessageActionOutcome> => {
    userActivation.requireActivated()
    return messageActions.markRead(getProfileScopeUserId(), messageId)
  })

  ipcHandle('messages:archive', (_event, input?: { messageId?: unknown; archived?: unknown }): Promise<MessageActionOutcome> => {
    userActivation.requireActivated()
    return messageActions.archive(getProfileScopeUserId(), input?.messageId, input?.archived)
  })

  ipcHandle('messages:mute', (_event, input?: { userId?: unknown; muted?: unknown }): Promise<MessageActionOutcome> => {
    userActivation.requireActivated()
    return messageActions.mute(getProfileScopeUserId(), input?.userId, input?.muted !== false)
  })

  ipcHandle('messages:history', (): Promise<UserMessagesHistory> => {
    userActivation.requireActivated()
    return messageActions.history(getProfileScopeUserId())
  })

  ipcHandle('messages:thread', (_event, threadId: unknown): Promise<MessageActionOutcome<{ messages: UserMessageFull[] }>> => {
    userActivation.requireActivated()
    return messageActions.thread(getProfileScopeUserId(), threadId)
  })

  /** The message and its files as attachments of a chat with the agent; nothing is sent. */
  ipcHandle('messages:open-with-agent', (_event, input: unknown): Promise<MessageActionOutcome<OpenWithAgentResult>> => {
    userActivation.requireActivated()
    return messageActions.openWithAgent(getProfileScopeUserId(), input)
  })

  /** The chats a received message was delegated to, newest first (read from this computer). */
  ipcHandle('messages:delegations', (_event, messageId: unknown): MessageActionOutcome<{ chats: MessageDelegationChat[] }> => {
    userActivation.requireActivated()
    return messageActions.delegations(getProfileScopeUserId(), messageId)
  })

  /** A Backlog task for the agent; it waits on the outside-content approval before it runs. */
  ipcHandle('messages:make-task', (_event, input: unknown): Promise<MessageActionOutcome<{ taskId: string | null }>> => {
    userActivation.requireActivated()
    return messageActions.makeTask(getProfileScopeUserId(), input)
  })

  ipcHandle('messages:reply', (_event, input: unknown): Promise<MessageActionOutcome> => {
    userActivation.requireActivated()
    return messageActions.reply(getProfileScopeUserId(), input)
  })

  ipcHandle('messages:resend', (_event, input: unknown): Promise<MessageActionOutcome> => {
    userActivation.requireActivated()
    return messageActions.resend(getProfileScopeUserId(), input)
  })

  ipcHandle('messages:save-file', (_event, input: unknown): Promise<MessageActionOutcome<{ saved: boolean }>> => {
    userActivation.requireActivated()
    return messageActions.saveFile(getProfileScopeUserId(), input)
  })

  /** A file chip's in-app preview: its text, or an image as a `data:` URL; refusals as data. */
  ipcHandle('messages:read-file-preview', (_event, input: unknown): Promise<MessageActionOutcome<MessageFilePreview>> => {
    userActivation.requireActivated()
    return messageActions.readFilePreview(getProfileScopeUserId(), input)
  })

  // ---- Step 2: drafts a cloud agent or the CLI prepared on core (gated on `messages >= 2` in the service). ----

  /** One draft with its body and, while pending, the people matching `to`. */
  ipcHandle('messages:draft', (_event, draftId: unknown): Promise<MessageDraftOutcome> => {
    userActivation.requireActivated()
    return messageDrafts.get(getProfileScopeUserId(), draftId)
  })

  /** The owner picked who receives it; kept on core so every surface sees the pick. */
  ipcHandle('messages:draft-recipient', (_event, input?: { draftId?: unknown; recipientId?: unknown }): Promise<MessageDraftOutcome> => {
    userActivation.requireActivated()
    return messageDrafts.pickRecipient(getProfileScopeUserId(), input?.draftId, input?.recipientId)
  })

  /** Send, with Edit's changes (re-checked field by field in the service). */
  ipcHandle('messages:draft-send', (_event, input?: { draftId?: unknown; edits?: unknown }): Promise<MessageDraftOutcome> => {
    userActivation.requireActivated()
    return messageDrafts.send(getProfileScopeUserId(), input?.draftId, input?.edits)
  })

  /** A draft file's in-app preview: its text, or an image as a `data:` URL; refusals as data. */
  ipcHandle('messages:read-draft-file-preview', (_event, input: unknown): Promise<MessageActionOutcome<MessageFilePreview>> => {
    userActivation.requireActivated()
    return messageActions.readDraftFilePreview(getProfileScopeUserId(), input)
  })

  /** A draft's file, saved where the owner chooses, to be looked at before Send. */
  ipcHandle('messages:save-draft-file', (_event, input: unknown): Promise<MessageActionOutcome<{ saved: boolean }>> => {
    userActivation.requireActivated()
    return messageActions.saveDraftFile(getProfileScopeUserId(), input)
  })

  /** Don't send: nothing leaves. */
  ipcHandle('messages:draft-decline', (_event, draftId: unknown): Promise<MessageDraftOutcome> => {
    userActivation.requireActivated()
    return messageDrafts.decline(getProfileScopeUserId(), draftId)
  })
}

/** Edit's changes, field by field; the registry validates them again. */
function editsOf(value: unknown): MessageApprovalEdits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const edits: MessageApprovalEdits = {}
  const person = raw.recipient as Record<string, unknown> | undefined
  if (person && typeof person === 'object' && typeof person.id === 'string' && typeof person.email === 'string') {
    edits.recipient = { id: person.id, email: person.email, fullName: typeof person.fullName === 'string' ? person.fullName : null }
  }
  if (typeof raw.title === 'string') edits.title = raw.title
  if (typeof raw.summary === 'string') edits.summary = raw.summary
  if (typeof raw.body === 'string') edits.body = raw.body
  if (Array.isArray(raw.files)) edits.files = raw.files.filter((path): path is string => typeof path === 'string')
  return edits
}
