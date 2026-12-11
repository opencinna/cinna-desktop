import { visibleChat } from '../../auth/chatScope'
import { userMessageOriginRepo } from '../../db/userMessages'
import { cinnaSend } from '../cinna-http'
import { validateSession } from '../delegationService'
import { messageApprovals, messagesSupport, searchMessageRecipients } from './messageService'
import { MessageToolProvider, type MessageToolSession } from './messageToolProvider'
import { MESSAGES_PATH, MESSAGE_POST_TIMEOUT_MS } from './messageSend'

/** The multipart POST, abandoned after {@link MESSAGE_POST_TIMEOUT_MS} (a retry reuses its client_ref, which core treats as idempotent). */
export function postMessage(profile: string, body: { data: Buffer; contentType: string }) {
  return cinnaSend(profile, MESSAGES_PATH, { method: 'POST', bytes: body, signal: AbortSignal.timeout(MESSAGE_POST_TIMEOUT_MS) })
}

/**
 * The agent's `messages_send` for a folder agent's own session, or null while
 * the session's profile cannot send messages (V9): the agent is never offered
 * a tool it cannot use.
 */
export function messageToolProviderFor(session: MessageToolSession): MessageToolProvider | null {
  if (!messagesSupport.supportedNow(session.scope.profileUserId).supported) return null
  return new MessageToolProvider(session, {
    validate: (checked) => {
      const { source } = validateSession(checked)
      return { agentName: source.name, agentDir: source.path }
    },
    supportedNow: (profile) => messagesSupport.supportedNow(profile),
    openedMessageId: (checked) => visibleChat(checked.scope.profileUserId, checked.chatId)?.openedMessageId ?? null,
    search: (profile, query) => searchMessageRecipients(profile, query),
    messageSender: async (profile, messageId) => {
      const answer = await cinnaSend(profile, `${MESSAGES_PATH}${encodeURIComponent(messageId)}`, { method: 'GET' })
      if (!answer.ok) return { ok: false, message: `Cinna answered HTTP ${answer.status}.` }
      const sender = (answer.body as { sender?: { id?: unknown; name?: unknown; email?: unknown } | null } | null)?.sender
      if (!sender) return { ok: true, sender: null }
      if (typeof sender.id !== 'string' || typeof sender.email !== 'string') return { ok: false, message: 'Cinna answered with something that is not a message.' }
      return { ok: true, sender: { id: sender.id, email: sender.email, name: typeof sender.name === 'string' ? sender.name : sender.email } }
    },
    post: postMessage,
    recordOrigin: (profile, input) => userMessageOriginRepo.record(profile, input),
    approvals: messageApprovals
  })
}
