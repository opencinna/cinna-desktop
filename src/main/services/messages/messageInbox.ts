import { writeFile } from 'node:fs/promises'
import { userActivation } from '../../auth/activation'
import { chatScopesFor, visibleChat } from '../../auth/chatScope'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../../auth/scope'
import { agentOverrideRepo, agentRepo, agentSessionRepo } from '../../db/agents'
import { chatRepo } from '../../db/chats'
import { userMessageOriginRepo } from '../../db/userMessages'
import { publishEvent } from '../../host/events'
import { runtimeHost } from '../../host/runtimeHost'
import { createLogger } from '../../logger/logger'
import { cinnaFetch, cinnaFetchBytes, cinnaSend } from '../cinna-http'
import { chatService } from '../chatService'
import { coreEvents } from '../dashboards/remote/coreEvents'
import { draftsSupported, MESSAGES_CHANGED_CHANNEL, MESSAGES_DRAFT_CHANGED_CHANNEL, type MessageDraftChangedPayload, type MessageAgentChoice, type MessagesChangedPayload, type UserMessage } from '../../../shared/messages'
import { canDevelopAgent } from '../../../shared/agentDevelopment'
import { localAgentService } from '../localAgents/localAgentService'
import { messagesSupport } from './messageService'
import { createMessageSync } from './messageSync'
import { createMessageDrafts, MESSAGE_DRAFTS_LIMIT, MESSAGE_DRAFTS_PATH } from './messageDrafts'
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
/** Who this account is on core: the sync's `me`, and Re-send's when the sync has not read it. */
async function readMe(profileId: string): Promise<string> {
  const me = await cinnaFetch<{ id?: unknown }>(profileId, '/api/v1/users/me')
  if (typeof me?.id !== 'string' || !me.id) throw new Error('Cinna did not say who this account is.')
  return me.id
}

export const messageSync = createMessageSync({
  list: (profileId, query) => {
    const params = new URLSearchParams({ box: query.box, limit: String(query.limit) })
    if (query.updatedSince) params.set('updated_since', query.updatedSince)
    if (query.updatedSinceId) params.set('updated_since_id', query.updatedSinceId)
    if (query.skip !== undefined) params.set('skip', String(query.skip))
    return cinnaFetch<unknown>(profileId, `/api/v1/messages/?${params.toString()}`)
  },
  me: readMe,
  supported: (profileId) => messagesSupport.supportedNow(profileId).supported,
  events: coreEvents,
  originChatFor: (profileId, id) => userMessageOriginRepo.originChatFor(profileId, id),
  // Step 2: a message's core session names the chat that drafted it, when that chat is on this computer.
  sessionChatFor: (profileId, coreSessionId) => (draftsSupported(messagesSupport.supportedNow(profileId)) ? sessionChat(profileId, coreSessionId) : null),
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
  warn: (message, data) => logger.warn(message, data),
  // Step 2: pending drafts, only while the profile's core says `messages >= 2`.
  draftsSupported: (profileId) => draftsSupported(messagesSupport.supportedNow(profileId)),
  listDrafts: (profileId) => cinnaFetch<unknown>(profileId, `${MESSAGE_DRAFTS_PATH}?status=pending&limit=${MESSAGE_DRAFTS_LIMIT}`),
  readDraft: (profileId, draftId) => cinnaFetch<unknown>(profileId, `${MESSAGE_DRAFTS_PATH}/${encodeURIComponent(draftId)}`),
  publishDraftChanged: (payload: MessageDraftChangedPayload) => publishEvent(MESSAGES_DRAFT_CHANGED_CHANNEL, payload, 'all')
})

/**
 * Step 2: Send, Edit, a recipient pick or Don't send on a draft a cloud agent
 * or the CLI prepared on core. Each answer reads the pending list again and
 * pushes `messages:draft-changed`.
 */
export const messageDrafts = createMessageDrafts({
  supported: (profileId) => draftsSupported(messagesSupport.supportedNow(profileId)),
  send: (profileId, path, opts) => cinnaSend(profileId, path, opts),
  refreshDrafts: (profileId) => messageSync.refreshDrafts(profileId),
  publishDraftChanged: (payload) => publishEvent(MESSAGES_DRAFT_CHANGED_CHANNEL, payload, 'all'),
  warn: (message, data) => logger.warn(message, data)
})

/**
 * Step 2: the profile's chat bound to this core session — a chat whose A2A row
 * was seeded with it (with this agent, when named) — newest first, or null.
 */
function sessionChat(profileId: string, coreSessionId: string, agentId?: string): string | null {
  for (const row of agentSessionRepo.listByTaskId(coreSessionId)) {
    if (agentId && row.agentId !== agentId) continue
    const chat = visibleChat(profileId, row.chatId)
    if (chat && !chat.deletedAt && chat.agentId === row.agentId) return chat.id
  }
  return null
}

/** Step 2: the profile's own enabled cloud agents (as `findCloudAgent` reads them) by row id. */
function ownCloudAgents(profileId: string): Array<{ id: string; name: string; description: string | null; remoteTargetId: string }> {
  return agentRepo
    .listRemote(profileId)
    .filter((row) => row.remoteTargetType === 'agent' && !!row.remoteTargetId && canDevelopAgent(row))
    .filter((row) => agentOverrideRepo.get(profileId, row.id)?.enabled ?? row.enabled)
    .map((row) => ({ id: row.id, name: row.name, description: row.description, remoteTargetId: row.remoteTargetId! }))
}

/** Step 2: those cloud agents with their recent chats that continue a core session (the only ones core can open into). */
function cloudAgents(profileId: string): MessageAgentChoice[] {
  const chats = chatService.list(profileId).filter((chat) => !chat.deletedAt && !chat.hiddenFromList && chat.agentId)
  return ownCloudAgents(profileId)
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      ...(agent.description ? { description: agent.description } : {}),
      kind: 'cloud' as const,
      chats: chats
        .filter((chat) => chat.agentId === agent.id)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        .filter((chat) => !!agentSessionRepo.getByChatAndAgent(chat.id, agent.id)?.taskId)
        .slice(0, RECENT_CHATS)
        .map((chat) => ({ id: chat.id, title: chat.title || 'Untitled chat', updatedAt: chat.updatedAt.toISOString() }))
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The folder agents on this computer that take files, and their recent chats. */
function folderAgents(profileId: string): MessageAgentChoice[] {
  // Folder agents only (vault agents are left out by the default list): they take the files as attachments.
  const agents = localAgentService.list(getSettingsScopeUserId()).agents.filter((agent) => agent.enabled)
  const chats = chatService.list(profileId).filter((chat) => !chat.deletedAt && !chat.hiddenFromList && chat.agentId)
  return agents
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      ...(agent.description ? { description: agent.description } : {}),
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
  me: readMe,
  recordOrigin: (profileId, input) => userMessageOriginRepo.record(profileId, input),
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
  delegatedChats: (profileId, messageId) => {
    // Agent names as the turn notice reads them (`turnNotices.ts`): settings scope for folder agents, the profile for its cloud ones.
    const names = new Map<string, string | null>()
    const nameOf = (agentId: string): string | null => {
      if (!names.has(agentId)) {
        names.set(agentId, (agentRepo.getOwned(getSettingsScopeUserId(), agentId) ?? agentRepo.getOwned(profileId, agentId))?.name ?? null)
      }
      return names.get(agentId) ?? null
    }
    return chatRepo.listOpenedFromMessage(chatScopesFor(profileId), messageId).map((chat) => ({
      chatId: chat.id,
      title: chat.title || 'Untitled chat',
      agentId: chat.agentId,
      agentName: chat.agentId ? nameOf(chat.agentId) : null,
      createdAt: chat.createdAt.toISOString()
    }))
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
  stepTwo: (profileId) => draftsSupported(messagesSupport.supportedNow(profileId)),
  cloudAgents,
  cloudAgent: (profileId, agentId) => ownCloudAgents(profileId).find((agent) => agent.id === agentId) ?? null,
  chatSession: (chatId, agentId) => agentSessionRepo.getByChatAndAgent(chatId, agentId)?.taskId ?? null,
  sessionChat,
  createCloudChat: (profileId, agentId, coreSessionId) => {
    // As the dashboard panel's cloud chat (`panelChat.ts` createRemote): bound `direct`, its A2A row
    // seeded with the core session, which the driver sends as `message.taskId` and core resumes.
    const chat = chatService.create(profileId)
    chatService.update(profileId, chat.id, { router: 'direct', agentId })
    agentSessionRepo.upsert({ chatId: chat.id, agentId, contextId: null, taskId: coreSessionId, taskState: null })
    return chat.id
  },
  refreshTasks: async () => {
    const { taskSyncScheduler } = await import('../taskSyncScheduler')
    await taskSyncScheduler.refresh()
  },
  localTaskFor: async (profileId, coreTaskId) => {
    const [{ taskRepo }, { CINNA_ADAPTER_ID }] = await Promise.all([import('../../db/tasks'), import('../../tasks/adapters/cinnaTaskAdapter')])
    const row = taskRepo.getByRemote(profileId, CINNA_ADAPTER_ID, coreTaskId)
    return row && !row.deletedAt ? row.id : null
  },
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
