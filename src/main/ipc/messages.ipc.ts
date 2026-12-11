import { userActivation } from '../auth/activation'
import { getProfileScopeUserId } from '../auth/scope'
import { messageApprovals, messagesSupport, searchMessageRecipients } from '../services/messages/messageService'
import type {
  MessageApprovalAnswer,
  MessageApprovalEdits,
  MessageApprovalSummary,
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
