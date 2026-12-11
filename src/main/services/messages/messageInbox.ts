import { writeFile } from 'node:fs/promises'
import { userActivation } from '../../auth/activation'
import { visibleChat } from '../../auth/chatScope'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../../auth/scope'
import { chatRepo } from '../../db/chats'
import { userMessageOriginRepo } from '../../db/userMessages'
import { publishEvent } from '../../host/events'
import { runtimeHost } from '../../host/runtimeHost'
import { createLogger } from '../../logger/logger'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { cinnaFetch, cinnaFetchBytes, cinnaSend } from '../cinna-http'
import { agentService } from '../agentService'
import { chatService } from '../chatService'
import { coreEvents } from '../dashboards/remote/coreEvents'
import { MESSAGES_CHANGED_CHANNEL, type MessageAgentChoice, type MessagesChangedPayload, type UserMessage } from '../../../shared/messages'
import { messagesSupport } from './messageService'
import { createMessageSync } from './messageSync'
import { createMessageActions } from './messageActions'

const logger = createLogger('messages')

/** How many of an agent's chats Open with agent offers. */
const RECENT_CHATS = 5

type WaitingListener = (profileId: string, messages: UserMessage[]) => void
const waitingListeners = new Set<WaitingListener>()

/**
 * Messages that started waiting for the active profile (not on the first
 * read, never archived or muted ones): the desktop's OS notification listens.
 * Returns the unsubscribe.
 */
export function onUserMessagesWaiting(listener: WaitingListener): () => void {
  waitingListeners.add(listener)
  return () => waitingListeners.delete(listener)
}

/**
 * The production wiring of user messages, part B: the active profile's
 * received and archived messages (`messageSync`), and what the person does
 * with them (`messageActions`). Core service: no Electron; the token only
 * goes to the profile's own API.
 */
export const messageSync = createMessageSync({
  list: (profileId, query) => {
    const params = new URLSearchParams({ box: query.box, limit: String(query.limit) })
    if (query.updatedSince) params.set('updated_since', query.updatedSince)
    if (query.updatedSinceId) params.set('updated_since_id', query.updatedSinceId)
    if (query.skip !== undefined) params.set('skip', String(query.skip))
    return cinnaFetch<unknown>(profileId, `/api/v1/messages/?${params.toString()}`)
  },
  me: async (profileId) => {
    const me = await cinnaFetch<{ id?: unknown }>(profileId, '/api/v1/users/me')
    if (typeof me?.id !== 'string' || !me.id) throw new Error('Cinna did not say who this account is.')
    return me.id
  },
  supported: (profileId) => messagesSupport.supportedNow(profileId).supported,
  events: coreEvents,
  originChatFor: (profileId, id) => userMessageOriginRepo.originChatFor(profileId, id),
  publish: (profileId) => {
    const payload: MessagesChangedPayload = { profileId }
    publishEvent(MESSAGES_CHANGED_CHANNEL, payload, 'all')
  },
  onNewWaiting: (profileId, messages) => {
    for (const listener of waitingListeners) {
      try {
        listener(profileId, messages)
      } catch (error) {
        logger.warn('a new-message listener failed', { error: error instanceof Error ? error.message : String(error) })
      }
    }
  },
  warn: (message, data) => logger.warn(message, data)
})

/** The folder agents on this computer that take files, and their recent chats. */
function folderAgents(profileId: string): MessageAgentChoice[] {
  const agents = agentService
    .listMerged(getSettingsScopeUserId(), profileId)
    .filter((agent) => agent.enabled && agent.source === 'folder' && agent.capabilities.attachments === 'local' && !isVaultAgent(agent.id))
  const chats = chatService.list(profileId).filter((chat) => !chat.deletedAt && !chat.hiddenFromList && chat.agentId)
  return agents
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      chats: chats
        .filter((chat) => chat.agentId === agent.id)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        .slice(0, RECENT_CHATS)
        .map((chat) => ({ id: chat.id, title: chat.title || 'Untitled chat', updatedAt: chat.updatedAt.toISOString() }))
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export const messageActions = createMessageActions({
  supported: (profileId) => messagesSupport.supportedNow(profileId).supported,
  getJson: (profileId, path) => cinnaFetch<unknown>(profileId, path),
  send: (profileId, path, opts) => cinnaSend(profileId, path, opts),
  bytes: (profileId, path, maxBytes) => cinnaFetchBytes(profileId, path, { maxBytes }),
  sync: messageSync,
  agents: folderAgents,
  agentChat: (profileId, chatId, agentId) => {
    const chat = visibleChat(profileId, chatId)
    return !!chat && !chat.deletedAt && chat.agentId === agentId
  },
  createChat: (profileId, agentId) => {
    const chat = chatService.create(profileId)
    // The agent page's composer binds its new chat the same way (`router: 'direct'`, `agentId`).
    chatService.update(profileId, chat.id, { router: 'direct', agentId })
    return chat.id
  },
  ingest: async (profileId, chatId, items) => {
    const { fileService } = await import('../fileService')
    return fileService.ingestSyntheticContent({ userId: profileId, scope: 'local', chatId, items })
  },
  setOpenedMessageId: (profileId, chatId, messageId) => {
    const chat = visibleChat(profileId, chatId)
    if (!chat || !chatRepo.setOpenedMessageId(chat.userId, chatId, messageId)) throw new Error('The chat was not found.')
  },
  createTask: async (profileId, input) => {
    const { taskAuthoringService } = await import('../taskAuthoringService')
    const { taskService } = await import('../taskService')
    const scope = { profileUserId: profileId, settingsUserId: getSettingsScopeUserId() }
    const { create } = taskAuthoringService.prepare(scope, {
      title: input.title,
      description: input.description,
      status: 'new',
      assignee: { kind: 'agent', agentId: input.agentId }
    })
    // Native and on this computer only: the digest is what the outside-content approval trusts.
    const task = taskService.create(profileId, { ...create, deviceLocal: true, outsideDigest: input.outsideDigest })
    return { id: task.id }
  },
  originChatFor: (profileId, id) => userMessageOriginRepo.originChatFor(profileId, id),
  saveAs: async (defaultName, data) => {
    const dialogs = runtimeHost.dialogs
    if (!dialogs) throw new Error('This host has no save dialog.')
    const path = await dialogs.saveFile({ title: 'Save file', defaultName })
    if (!path) return null
    await writeFile(path, data)
    try {
      runtimeHost.shell.showItemInFolder(path)
    } catch {
      // Saved; the reveal is a courtesy.
    }
    return path
  },
  warn: (message, data) => logger.warn(message, data)
})

/**
 * Start or stop following the active profile's messages by whether its core
 * carries them. Called when a profile is ready and whenever the support
 * answer changes.
 */
export function followActiveProfileMessages(): void {
  if (!userActivation.isActivated()) return
  messageSync.follow(getProfileScopeUserId())
}
