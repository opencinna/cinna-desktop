import { chatModeService } from './chatModeService'
import { taskRunnerBridge } from './taskRunnerBridge'
import { nanoid } from 'nanoid'
import { chatRepo, ChatRow, ChatMetaUpdate, MessageRow } from '../db/chats'
import { chatMcpRepo } from '../db/chatMcp'
import { chatOnDemandMcpRepo } from '../db/chatOnDemandMcp'
import { chatOnDemandAgentRepo } from '../db/chatOnDemandAgent'
import { mcpProviderRepo } from '../db/mcpProviders'
import { llmProviderRepo } from '../db/llmProviders'
import { messageRepo } from '../db/messages'
import { agentService } from './agentService'
import { chatConductorService, canConduct, isChatConductor } from './chatConductorService'
import { getSettingsScopeUserId } from '../auth/scope'
import { chatOwnerFor, chatScopesFor, localDataInAllProfiles, visibleChat } from '../auth/chatScope'
import { agentRepo, type AgentRow } from '../db/agents'
import { DEFAULT_USER_ID } from '../../shared/userIds'
import { ChatError, McpError, AgentError } from '../errors'
import { routerOf, type ChatRouter } from '../../shared/chatRouting'
import { createLogger } from '../logger/logger'
import { taskRunnersByChat } from './taskRunnerState'
import { activeChatRunId as activeRunId, chatHardDeleted } from './chatRemoval'
import { sessionActivityHub } from './sessionActivityHub'
import { liveRunHub } from './liveRunHub'
import { liveSessionsService } from './liveSessionsService'
import { sessionTelemetryService } from '../agents/telemetry/sessionTelemetryService'
import { forgetChatSessions, releaseChatSessions } from './chatSessionRelease'
import { userCommandService } from './userCommands'
import { conductorSessionRepo } from '../db/conductorSessions'
import { chatRunResultRepo } from '../db/chatRunResults'
import { turnNotices } from './turnNotices'
import type { ChatRunResult } from '../../shared/chatRunResult'
import type { ChatListSummary } from '../../shared/chatListSummary'
import { CHAT_SEARCH_CHAT_LIMIT, CHAT_SEARCH_MAX_QUERY, CHAT_SEARCH_PER_CHAT, type ChatSearchFilter, type ChatSearchResult } from '../../shared/chatSearch'
import { buildChatListSummaries, buildChatWhos } from './chatListSummary'
import { appSettingsRepo } from '../db/appSettings'
import { localAgentService } from './localAgents/localAgentService'
import { decideGuidedChat } from './localAgents/guidedBuild'
import { isVaultAgent, vaultChatReadiness, VaultAgentRefused } from '../vault/isVaultAgent'
import type { AgentReadiness } from '../../shared/agentDrivers'
import { vaultService } from '../vault/vaultService'

const logger = createLogger('chat')

export interface AddMessageInput {
  role: string
  content: string
  toolCallId?: string
  toolName?: string
  toolInput?: Record<string, unknown>
}

/**
 * Every method takes the **active profile** as `userId` and resolves the chat's
 * owner itself (`auth/chatScope.ts`): a profile can use a chat the default
 * profile owns. Writes to the chat row go to `chat.userId`, the owner; agent
 * lookups keep the profile.
 */
function requireOwnedChat(userId: string, chatId: string): ChatRow {
  const chat = visibleChat(userId, chatId)
  if (!chat) throw new ChatError('not_found', 'Chat not found')
  return chat
}

/** A `chat:search` filter from the renderer, checked; null when it limits nothing. */
function searchFilter(filter: unknown): { agentIds: Set<string>; modeIds: Set<string>; none: boolean } | null {
  if (filter === undefined || filter === null) return null
  if (typeof filter !== 'object' || Array.isArray(filter)) throw new ChatError('invalid_value', 'Invalid search filter.')
  const { agentIds, modeIds, none } = filter as ChatSearchFilter
  const ids = (value: unknown): Set<string> => {
    if (value === undefined) return new Set()
    if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) throw new ChatError('invalid_value', 'Invalid search filter.')
    return new Set(value as string[])
  }
  if (none !== undefined && typeof none !== 'boolean') throw new ChatError('invalid_value', 'Invalid search filter.')
  const out = { agentIds: ids(agentIds), modeIds: ids(modeIds), none: none === true }
  return out.agentIds.size > 0 || out.modeIds.size > 0 || out.none ? out : null
}

/** The owners argument for a list read: a lone owner stays a string. */
function listOwners(userId: string): string | string[] {
  const scopes = chatScopesFor(userId)
  return scopes.length === 1 ? scopes[0] : scopes
}

/**
 * Who should own a new chat, from the runtime it is being bound to. Anything
 * of the account — a `remote:` agent, a profile-scoped or development agent,
 * an agent that does not resolve — keeps it in the profile; local agents, or
 * no binding at all, make it the computer's (the default profile's), listed
 * in every profile. The chat's own conductor runtime is not a choice the user
 * made and is skipped — but what it will run on is. A chat a local agent
 * answers or conducts never reads a mode or credential, so neither counts; a
 * chat its hidden runtime answers runs on its mode and credential, or on the
 * effective default when it names neither, and any account one keeps it in
 * the profile.
 */
function ownerForBinding(profileUserId: string, chatId: string, next: Pick<ChatRow, 'agentId' | 'modeId' | 'providerId' | 'router'>): string {
  const agentIds = [next.agentId, ...chatOnDemandAgentRepo.listAgentIds(chatId)].filter((id): id is string => !!id)
  let rootIsAgent = false
  let rootConducts = false
  for (const agentId of agentIds) {
    if (agentId.startsWith('remote:')) return profileUserId
    const located = agentService.findAgent(getSettingsScopeUserId(), profileUserId, agentId)
    if (!located) return profileUserId
    if (isChatConductor(located.row)) continue
    // Only machine-local agents (hand-added A2A and folder agents) resolve in
    // the default scope; a development agent is still the profile's.
    if (located.userId !== DEFAULT_USER_ID || located.row.driverConfig?.developmentProfileId) return profileUserId
    if (agentId === next.agentId) {
      rootIsAgent = true
      rootConducts = canConduct(located.row)
    }
  }
  // Only a hidden runtime reads a mode: a coordinator chat whose root cannot
  // conduct, or a `direct` one with no agent. A `human` chat, a `direct` one
  // rooted on an agent and one a local agent conducts talk to agents alone.
  const runsOnMode = next.router === 'coordinator' ? !rootConducts : next.router !== 'human' && !rootIsAgent
  if (!runsOnMode) return DEFAULT_USER_ID
  if (next.modeId) {
    const mode = chatModeService.findMerged(next.modeId)
    if (!mode || mode.managed || mode.userId !== DEFAULT_USER_ID) return profileUserId
  }
  if (next.providerId) {
    const provider = llmProviderRepo.getOwned(DEFAULT_USER_ID, next.providerId)
    if (!provider || provider.managed) return profileUserId
  }
  if (!next.modeId && !next.providerId) {
    const mode = chatModeService.resolveEffectiveDefault()
    if (mode && (mode.managed || mode.userId !== DEFAULT_USER_ID)) return profileUserId
  }
  return DEFAULT_USER_ID
}

/**
 * The agent that conducts a chat turned to AI routing: the first of `ids` that
 * can, never another chat's hidden runtime. None: a hidden runtime is made for
 * the chat from a mode.
 */
function pickConductor(userId: string, chatId: string, ids: readonly (string | null)[]): AgentRow | null {
  for (const id of ids) {
    if (!id) continue
    const located = agentService.findAgent(getSettingsScopeUserId(), userId, id)
    if (!located || !canConduct(located.row)) continue
    if (isChatConductor(located.row) && located.row.driverConfig?.conductorChatId !== chatId) continue
    return located.row
  }
  return null
}

/**
 * Decide a new chat's owner at its runtime binding, before any conductor is
 * made for it (a conductor row lives under the chat owner's id). Only while
 * the chat is empty — once something was said or attached its owner never
 * changes — only with `showLocalDataInAllProfiles` on, and never in the
 * default profile, which owns everything it makes anyway.
 */
function settleNewChatOwner(profileUserId: string, chat: ChatRow, next: Pick<ChatRow, 'agentId' | 'modeId' | 'providerId' | 'router'>): ChatRow {
  if (profileUserId === DEFAULT_USER_ID || chatRepo.hasContent(chat.id) || !localDataInAllProfiles()) return chat
  const owner = ownerForBinding(profileUserId, chat.id, next)
  if (owner === chat.userId) return chat
  const conductors = agentRepo.list(chat.userId)
    .filter((agent) => agent.driverConfig?.conductorChatId === chat.id).map((agent) => agent.id)
  if (!chatRepo.reassignOwner(chat.id, chat.userId, owner, conductors)) throw new ChatError('not_found', 'Chat not found')
  // The view that created the chat is usually watching it already, keyed
  // under the old owner; its first run begins under the new one.
  liveRunHub.moveChat(chat.userId, owner, chat.id)
  logger.info('new chat owner settled', { chatId: chat.id, shared: owner === DEFAULT_USER_ID })
  return { ...chat, userId: owner }
}

/**
 * The bound agent as the guided-build decision needs it: a local folder agent
 * read fresh from its folder, or null for any other agent (or one that no
 * longer resolves).
 */
function guidedAgentFor(agentId: string | null): { unbuilt: boolean } | null {
  if (!agentId) return null
  try {
    // Refuses any id that is not a folder agent's: that is none.
    return { unbuilt: localAgentService.get(getSettingsScopeUserId(), agentId).unbuilt }
  } catch {
    return null
  }
}

/**
 * `vault_other_chat` when the chat's agent is in a vault but the chat is not
 * (it started before the agent moved in): the composer shows it instead of the
 * agent's own readiness. Null for every other chat.
 */
function chatVaultReadiness(chat: ChatRow): AgentReadiness | null {
  if (!chat.agentId || !isVaultAgent(chat.agentId)) return null
  const row = agentService.findAgent(getSettingsScopeUserId(), chat.userId, chat.agentId)?.row
  return row ? vaultChatReadiness(row, chat.id) : null
}

export const chatService = {
  list(userId: string): (ChatRow & { activeRunId: string | null; taskHeld: boolean; lastRunResult: ChatRunResult | null })[] {
    const owners = listOwners(userId)
    const results = chatRunResultRepo.list(owners)
    return chatRepo.list(owners).map((chat) => ({
      ...chat,
      activeRunId: activeRunId(chat.id),
      taskHeld: taskRunnersByChat.has(chat.id),
      lastRunResult: results.get(chat.id) ?? null
    }))
  },

  /**
   * The sidebar tooltips' data, keyed by chat id. Deliberately not part of
   * `list`: that is polled every second, and this scans the messages table.
   */
  listSummaries(userId: string): Record<string, ChatListSummary> {
    const owners = listOwners(userId)
    return Object.fromEntries(buildChatListSummaries(getSettingsScopeUserId(), userId, chatRepo.list(owners), owners))
  },

  /**
   * All-chats search: exactly the chats `list` returns for the profile, in
   * their user and assistant messages. A blank query finds nothing. `filter`
   * limits it to the chats with the given agents or modes (or with neither).
   */
  search(userId: string, query: unknown, filter?: unknown): ChatSearchResult {
    if (typeof query !== 'string') throw new ChatError('invalid_value', 'Search needs some text.')
    const who = searchFilter(filter)
    const text = query.trim().slice(0, CHAT_SEARCH_MAX_QUERY)
    if (!text) return { groups: [], truncated: false }
    const owners = listOwners(userId)
    // Who a chat is with, exactly as the Chats list groups it: the summaries'
    // own resolution (without their message stats), so a conductor-bound chat
    // counts as its mode, not its runtime.
    let chatIds: string[] | undefined
    if (who) {
      const listed = chatRepo.list(owners)
      const whos = buildChatWhos(getSettingsScopeUserId(), userId, listed, owners)
      chatIds = listed.filter((chat) => {
        const withWho = whos.get(chat.id)
        if (!withWho) return false
        if (withWho.kind === 'agent' && withWho.agentId) return who.agentIds.has(withWho.agentId)
        if (withWho.kind === 'mode') return who.modeIds.has(withWho.modeId ?? withWho.name)
        return who.none
      }).map((chat) => chat.id)
      if (chatIds.length === 0) return { groups: [], truncated: false }
    }
    const rows = chatRepo.searchMessages(owners, text, {
      perChat: CHAT_SEARCH_PER_CHAT,
      chatLimit: CHAT_SEARCH_CHAT_LIMIT,
      chatIds
    })
    return {
      groups: rows.slice(0, CHAT_SEARCH_CHAT_LIMIT).map((row) => ({
        ...row,
        messages: row.messages.map((message) => ({ ...message, role: message.role === 'user' ? 'user' : 'assistant' }))
      })),
      truncated: rows.length > CHAT_SEARCH_CHAT_LIMIT
    }
  },

  markResultRead(userId: string, chatId: string, runId: string): void {
    requireOwnedChat(userId, chatId)
    // Only the chat's current result: a stale view reading an older run must
    // not close the notification for a newer one.
    if (chatRunResultRepo.markRead(chatId, runId)) turnNotices.resultRead(chatId, runId)
  },

  get(userId: string, chatId: string): (ChatRow & { messages: MessageRow[]; activeRunId: string | null; taskHeld: boolean; lastRunResult: ChatRunResult | null; workspace: boolean; vaultReadiness: AgentReadiness | null }) | null {
    const chat = visibleChat(userId, chatId)
    if (!chat) return null
    const messages = chatRepo.listMessages(chatId)
    return {
      ...chat,
      vaultReadiness: chatVaultReadiness(chat),
      messages,
      activeRunId: activeRunId(chatId),
      taskHeld: taskRunnersByChat.has(chatId),
      lastRunResult: chatRunResultRepo.get(chat.userId, chatId),
      workspace: chatConductorService.hasWorkspace(chat)
    }
  },

  /**
   * A new, unbound chat. `originDashboardId` and the placeholder
   * `initialTitle` are set only by main's `dashboards:panel-chat`
   * (Dashboards D3), never from `chat:create`.
   */
  create(userId: string, init?: { originDashboardId?: string | null; initialTitle?: string | null }): ChatRow {
    const chat = chatRepo.create(userId, {
      origin: 'user',
      ...(init?.originDashboardId ? { originDashboardId: init.originDashboardId } : {}),
      ...(init?.initialTitle ? { initialTitle: init.initialTitle } : {})
    })
    logger.info('chat created', { chatId: chat.id, ...(chat.originDashboardId ? { originDashboardId: chat.originDashboardId } : {}) })
    return chat
  },

  /** The latest chat this profile sees that was opened from the dashboard's panel for the agent (Dashboards D3). */
  latestFromDashboard(userId: string, dashboardId: string, agentId: string): ChatRow | null {
    return chatRepo.latestFromDashboard(listOwners(userId), dashboardId, agentId) ?? null
  },

  delete(userId: string, chatId: string): void {
    const { userId: owner } = requireOwnedChat(userId, chatId)
    if (activeRunId(chatId)) throw new ChatError('run_active', 'Interrupt the session before deleting it.')
    const ok = chatRepo.softDelete(owner, chatId)
    if (!ok) throw new ChatError('not_found', 'Chat not found')
    taskRunnerBridge.chatRemoved(userId, chatId)
    // Activity is held per chat in memory; a trashed chat shows none, and
    // nothing its agents say between turns lands in it.
    forgetChatSessions(chatId)
    // A trashed chat runs nothing: the commands run from it are killed, their logs deleted.
    userCommandService.chatRemoved(chatId)
    sessionActivityHub.clear(chatId)
    // Its sessions are forgotten, so their telemetry goes with them.
    sessionTelemetryService.forget(chatId)
    liveSessionsService.forget(chatId)
    logger.info('chat moved to trash', { chatId })
  },

  listTrash(userId: string): ChatRow[] {
    return chatRepo.listTrash(listOwners(userId))
  },

  restore(userId: string, chatId: string): void {
    const ok = chatRepo.restore(chatOwnerFor(userId, chatId), chatId)
    if (!ok) throw new ChatError('not_found', 'Chat not found')
    logger.info('chat restored', { chatId })
  },

  /**
   * Open the folder the chat's runtime works in (`<userData>/chat-conductors/<chatId>`),
   * for a chat this user can see. The path is fixed here; nothing is created.
   */
  openFolder(userId: string, chatId: string): Promise<{ success: true } | { success: false; error: string }> {
    const chat = requireOwnedChat(userId, chatId)
    return chatConductorService.openFolder(chat.id)
  },

  permanentDelete(userId: string, chatId: string): void {
    const owner = chatOwnerFor(userId, chatId)
    const ok = chatRepo.permanentDelete(owner, chatId)
    if (!ok) throw new ChatError('not_found', 'Chat not found')
    chatHardDeleted(userId, chatId, owner)
    logger.info('chat permanently deleted', { chatId })
  },

  emptyTrash(userId: string): void {
    const owners = listOwners(userId)
    const chats = chatRepo.listTrash(owners)
    const removed = chatRepo.emptyTrash(owners)
    for (const chat of chats) chatConductorService.remove(chat.userId, chat.id)
    logger.info('trash emptied', { removed })
  },

  /**
   * `guidedBuild` is a request, never a value: the row is marked guided only
   * when {@link decideGuidedChat} agrees, once, while the chat is still empty
   * and is being bound to its one agent. Decided here rather than at
   * `chat:create`, because the new chat is bound only by this update.
   */
  update(userId: string, chatId: string, request: ChatMetaUpdate & { guidedBuild?: unknown; buildingMode?: unknown }): void {
    // Stripped whatever it holds: the column is main's to write.
    const { guidedBuild: guidedRequested, buildingMode: buildingRequested, ...metaUpdates } = request
    let updates: ChatMetaUpdate = metaUpdates
    let chat = requireOwnedChat(userId, chatId)
    if (taskRunnersByChat.has(chatId) && Object.keys(updates).some((key) => key !== 'title')) {
      throw new ChatError('not_configured', 'Stop the autonomous task before changing its model or routing.')
    }
    if (chat.router === 'coordinator' && updates.router && updates.router !== 'coordinator') throw new ChatError('not_configured', 'AI routing cannot be turned off for this chat.')
    const changesRuntime = updates.modeId !== undefined || updates.providerId !== undefined || updates.modelId !== undefined || updates.agentId !== undefined || updates.router !== undefined
    if (changesRuntime && activeRunId(chatId)) throw new ChatError('run_active', 'Interrupt the session before changing its runtime.')
    if (updates.modeId) {
      const mode = chatModeService.findMerged(updates.modeId)
      if (mode) updates = { ...updates, providerId: mode.providerId, modelId: mode.modelId }
    }
    const binds = updates.agentId !== undefined || updates.modeId !== undefined || updates.router !== undefined
    if (binds) chat = settleNewChatOwner(userId, chat, { ...chat, ...updates })
    // The chat's owner: its conductor runtime is made and looked up under it.
    const owner = chat.userId
    const next = { ...chat, ...updates }
    const bound = next.agentId ? agentService.findAgent(getSettingsScopeUserId(), userId, next.agentId) : null
    if (bound && isChatConductor(bound.row) && bound.row.driverConfig?.conductorChatId !== chatId) throw new ChatError('not_configured', 'This runtime belongs to another chat.')
    if (bound && isChatConductor(bound.row) && (updates.modeId !== undefined || updates.providerId !== undefined || updates.modelId !== undefined)) {
      chatConductorService.ensure(owner, next, true)
      releaseChatSessions(chatId, bound.row.id)
    }
    if (next.router === 'coordinator') {
      // Only the root is tried: a new chat's conductor is the user's pick
      // (the chip's Set as Coordinator), never a later agent promoted for it.
      if (!pickConductor(userId, chatId, [next.agentId])) {
        if (next.agentId) chatOnDemandAgentRepo.add(chatId, next.agentId)
        updates = { ...updates, agentId: chatConductorService.ensure(owner, { ...next, agentId: null }).id }
      }
    } else if (next.router === 'direct' && !next.agentId) {
      updates = { ...updates, agentId: chatConductorService.ensure(owner, next).id }
    }
    // A vault chat stays a direct chat with its one vault agent, and a vault
    // agent only ever answers in a chat of its own that has nothing on the host.
    const bindsVault = !chat.vaultId && !!next.agentId && isVaultAgent(next.agentId)
    if (chat.vaultId && changesRuntime && (next.agentId !== chat.agentId || routerOf(next) !== 'direct')) {
      throw new ChatError('not_configured', 'A chat with an agent in a vault stays with that agent.')
    }
    if (bindsVault && (routerOf(next) !== 'direct' || chatOnDemandAgentRepo.listAgentIds(chatId).length > 0 || chatRepo.hasContent(chatId))) {
      throw new ChatError('not_configured', 'Start a new chat to talk to an agent in a vault.')
    }
    const ok = chatRepo.updateMeta(owner, chatId, updates)
    if (!ok) throw new ChatError('not_found', 'Chat not found')
    if (bindsVault) vaultService.bindChat(getSettingsScopeUserId(), owner, chatId, next.agentId!)
    if (guidedRequested === true) {
      const bound = { ...chat, ...updates }
      const guided = decideGuidedChat({
        requested: true,
        settingOn: appSettingsRepo.get('guidedFirstBuild') === true,
        alreadyGuided: chat.guidedBuild === true,
        hasContent: chatRepo.hasContent(chatId),
        router: routerOf(bound),
        agentId: bound.agentId ?? null,
        attachedAgents: chatOnDemandAgentRepo.listAgentIds(chatId).length,
        agent: guidedAgentFor(bound.agentId ?? null)
      })
      if (guided) {
        chatRepo.setGuidedBuild(owner, chatId)
        logger.info('chat starts a guided first build', { chatId, agentId: bound.agentId })
      }
    }
    // A request too: Start building's chat opens in building mode, while it is empty and bound to one agent.
    if (buildingRequested === true) {
      const bound = { ...chat, ...updates }
      if (bound.agentId && !isVaultAgent(bound.agentId) && !chatRepo.hasContent(chatId)) chatRepo.setBuildingMode(owner, chatId)
    }
    // Who answers here changed: the old sessions are no longer this chat's.
    if (updates.router !== undefined && updates.router !== routerOf(chat) && updates.agentId !== chat.agentId && !(updates.agentId === undefined && next.agentId === chat.agentId)) releaseChatSessions(chatId)
    else if (updates.agentId !== undefined && chat.agentId && updates.agentId !== chat.agentId) releaseChatSessions(chatId, chat.agentId)
  },

  /**
   * Rename from the sidebar. Trimmed; an empty title is refused. Writes the
   * title only, so the chat keeps its place in a list sorted by recency.
   */
  rename(userId: string, chatId: string, title: unknown): void {
    const { userId: owner } = requireOwnedChat(userId, chatId)
    const trimmed = typeof title === 'string' ? title.trim() : ''
    if (!trimmed) throw new ChatError('invalid_value', 'A chat needs a title.')
    if (!chatRepo.rename(owner, chatId, trimmed)) throw new ChatError('not_found', 'Chat not found')
  },

  /**
   * Pin a chat to the top of the sidebar's Pinned block, or take it out.
   * Returns the new rank, null once unpinned.
   */
  setPinned(userId: string, chatId: string, pinned: boolean): number | null {
    const { userId: owner } = requireOwnedChat(userId, chatId)
    if (!pinned) {
      if (!chatRepo.unpin(owner, chatId)) throw new ChatError('not_found', 'Chat not found')
      return null
    }
    // Ranked among every chat of the merged list, so a shared chat and one of
    // the profile's never share a place in Pinned.
    const rank = chatRepo.pin(owner, chatId, listOwners(userId))
    if (rank === null) throw new ChatError('not_found', 'Chat not found')
    return rank
  },

  /**
   * A drop in the sidebar: the rank the renderer computed from the chat's new
   * neighbours. `pinned` places it inside Pinned, and refuses a chat that is
   * not pinned; `chats` places it inside its Chats-list group.
   */
  move(userId: string, chatId: string, target: { list: unknown; rank: unknown }): void {
    const chat = requireOwnedChat(userId, chatId)
    const { list, rank } = target ?? {}
    if (typeof rank !== 'number' || !Number.isFinite(rank)) throw new ChatError('invalid_value', 'A chat moves to a finite rank.')
    if (list === 'pinned') {
      if (chat.pinnedRank === null || !chatRepo.setPinnedRank(chat.userId, chatId, rank)) {
        throw new ChatError('invalid_value', 'Only a pinned chat moves inside Pinned.')
      }
      return
    }
    if (list !== 'chats') throw new ChatError('invalid_value', `Unknown chat list: ${String(list)}`)
    if (!chatRepo.setSortKey(chat.userId, chatId, rank)) throw new ChatError('not_found', 'Chat not found')
  },

  /**
   * Promote a hidden (job-spawned) chat into the main Chats list. No-op if
   * the chat is already visible; errors out if the chat doesn't exist.
   */
  showInList(userId: string, chatId: string): void {
    const { userId: owner } = requireOwnedChat(userId, chatId)
    chatRepo.showInList(owner, chatId)
    logger.info('chat promoted to main list', { chatId })
  },

  addMessage(userId: string, chatId: string, input: AddMessageInput): MessageRow {
    requireOwnedChat(userId, chatId)
    const id = nanoid()
    messageRepo.insertRaw({
      id,
      chatId,
      role: input.role,
      content: input.content,
      toolCallId: input.toolCallId ?? null,
      toolName: input.toolName ?? null,
      toolInput: input.toolInput ?? null
    })
    messageRepo.touchChat(chatId)
    const inserted = messageRepo.getById(id)
    if (!inserted) throw new ChatError('not_found', 'Message not found after insert')
    return inserted
  },

  /**
   * On-demand MCP attachments for a chat: user-engaged MCPs from the in-chat
   * `@-mention` flow. Separate from `chat_mcp_providers` (which reflects the
   * chat mode's baseline set) so removals don't fight the chat mode.
   */
  listOnDemandMcps(userId: string, chatId: string): Array<{ mcpProviderId: string; pendingAnnounce: boolean }> {
    requireOwnedChat(userId, chatId)
    return chatOnDemandMcpRepo
      .list(chatId)
      .map((r) => ({ mcpProviderId: r.mcpProviderId, pendingAnnounce: r.pendingAnnounce }))
  },

  addOnDemandMcp(userId: string, chatId: string, mcpProviderId: string): void {
    requireOwnedChat(userId, chatId)
    const mcp = mcpProviderRepo.getOwned(getSettingsScopeUserId(), mcpProviderId)
    if (!mcp) throw new McpError('not_found', 'MCP provider not found')
    chatOnDemandMcpRepo.add(chatId, mcpProviderId)
    refreshConductor(chatId)
    logger.info('on-demand MCP added', { chatId, mcpProviderId, mcpName: mcp.name })
  },

  removeOnDemandMcp(userId: string, chatId: string, mcpProviderId: string): void {
    requireOwnedChat(userId, chatId)
    chatOnDemandMcpRepo.remove(chatId, mcpProviderId)
    refreshConductor(chatId)
    logger.info('on-demand MCP removed', { chatId, mcpProviderId })
  },

  /**
   * On-demand agent attachments for a chat: user-engaged agents from the
   * in-chat `@-mention` flow. The orchestrator (local LLM) exposes each as an
   * emulated MCP tool. Mirrors the on-demand MCP methods above.
   */
  listOnDemandAgents(
    userId: string,
    chatId: string
  ): Array<{ agentId: string; pendingAnnounce: boolean }> {
    requireOwnedChat(userId, chatId)
    return chatOnDemandAgentRepo
      .list(chatId)
      .map((r) => ({ agentId: r.agentId, pendingAnnounce: r.pendingAnnounce }))
  },

  addOnDemandAgent(userId: string, chatId: string, agentId: string): void {
    const chat = requireOwnedChat(userId, chatId)
    // A vault agent joins no other chat, and no agent joins a vault chat: it would read the transcript (D6).
    if (isVaultAgent(agentId)) throw new VaultAgentRefused('Adding to another chat')
    if (chat.vaultId) throw new VaultAgentRefused('Bringing another agent into its chat')
    // Agents live in two scopes: local in default (settings) scope, remote in
    // the active profile. `findAgent` resolves across both.
    const located = agentService.findAgent(getSettingsScopeUserId(), userId, agentId)
    if (!located) throw new AgentError('not_found', 'Agent not found')
    chatOnDemandAgentRepo.add(chatId, agentId)
    refreshConductor(chatId)
    logger.info('on-demand agent added', { chatId, agentId, agentName: located.row.name })
  },

  /**
   * Move a chat onto a router — who answers a message here.
   *
   * The three transitions the app makes, and what each costs:
   *
   *  - **`direct` → `human`**, when the user brings a second agent into a chat
   *    that already has one. **No model.** This is the whole point of the
   *    router: two agents in one thread used to force the local model into the
   *    middle of them, and a user with no LLM provider configured could not
   *    have two agents talk to them at all. The former root becomes one of the
   *    attached agents, keeping its session.
   *  - **→ `coordinator`**, when the user asks the model to conduct. This is
   *    the one that still needs a model, so it is the only one that can be
   *    refused (`not_configured`).
   *  - **`coordinator` → `human` / `direct`**, when they turn it off again. A
   *    chat with agents lands on `human`; one with none lands back on `direct`,
   *    where the model answers as it always did.
   *
   * Arriving at `direct` with exactly one attached agent binds that agent as
   * the root, which is what `direct` means. Arriving with more is refused
   * rather than silently dropping the rest.
   */
  setRouter(userId: string, chatId: string, router: ChatRouter): void {
    applyRouter(userId, requireOwnedChat(userId, chatId), router)
  },

  /**
   * Make `agentId`, already in the chat as its root or one of its attached
   * agents, the chat's coordinator (the agent chip's "Set as Coordinator").
   *
   *  - **`direct` / `human` → `coordinator`** with this agent bound as root,
   *    rather than the one `setRouter` would pick.
   *  - **`coordinator` → `coordinator`**, another agent: the old root becomes
   *    an attached participant — unless it is the chat's own hidden runtime,
   *    which is only detached, never offered as a participant — and the new
   *    one leaves the attached set to become root.
   *
   * Only the old conductor's sessions are released (its role changed); nobody
   * else's. The messages are the whole error the renderer sees.
   */
  setCoordinator(userId: string, chatId: string, agentId: string): void {
    const chat = requireOwnedChat(userId, chatId)
    if (chat.agentId !== agentId && !chatOnDemandAgentRepo.listAgentIds(chatId).includes(agentId)) {
      throw new ChatError('not_found', 'That agent is not in this chat. Add it to the chat first.')
    }
    const located = agentService.findAgent(getSettingsScopeUserId(), userId, agentId)
    if (!located) throw new AgentError('not_found', 'That agent no longer exists.')
    if (!canConduct(located.row)) throw new ChatError('not_configured', 'Only a local agent can coordinate.')
    applyRouter(userId, chat, 'coordinator', located.row.id)
  },

  removeOnDemandAgent(userId: string, chatId: string, agentId: string): void {
    requireOwnedChat(userId, chatId)
    chatOnDemandAgentRepo.remove(chatId, agentId)
    refreshConductor(chatId)
    releaseChatSessions(chatId, agentId)
    logger.info('on-demand agent removed', { chatId, agentId })
  },

  setMcpProviders(userId: string, chatId: string, mcpProviderIds: string[]): void {
    requireOwnedChat(userId, chatId)
    // MCP providers live in settings scope; chats live in profile scope. The
    // renderer can pass stale IDs (e.g. a chat mode's JSON `mcpProviderIds`
    // array still referencing a provider that was deleted before a cascade
    // could clean it) — drop those before they hit the FK in
    // `chat_mcp_providers` and crash the chat creation flow.
    const validIds = new Set(
      mcpProviderRepo.list(getSettingsScopeUserId()).map((p) => p.id)
    )
    const filtered = mcpProviderIds.filter((id) => validIds.has(id))
    if (filtered.length !== mcpProviderIds.length) {
      const dropped = mcpProviderIds.filter((id) => !validIds.has(id))
      logger.warn('setMcpProviders:dropped-stale-ids', { chatId, dropped })
    }
    chatMcpRepo.replaceForChat(chatId, filtered)
    refreshConductor(chatId)
  },

  getMcpProviders(userId: string, chatId: string): Array<{ chatId: string; mcpProviderId: string }> {
    requireOwnedChat(userId, chatId)
    return chatMcpRepo.list(chatId)
  }
}

/**
 * The agents a chat answers to: its root and its attached agents. What a
 * router change may release is the difference between two of these.
 */
function chatMembers(rootId: string | null, attached: readonly string[]): Set<string> {
  return new Set([...(rootId ? [rootId] : []), ...attached])
}

/**
 * Move a chat onto `router`, binding `conductorId` as the root when given
 * (`setCoordinator`) — the one code path both `setRouter` and
 * `setCoordinator` take. See `chatService.setRouter` for the transitions.
 */
function applyRouter(userId: string, chat: ChatRow, router: ChatRouter, conductorId?: string): void {
  const chatId = chat.id
  const current = routerOf(chat)
  if (current === router && (!conductorId || chat.agentId === conductorId)) return
  if (taskRunnersByChat.has(chatId)) throw new ChatError('not_configured', 'Stop the autonomous task before changing who coordinates it.')
  // A turn holds the root's session and tool endpoint; swapping who answers
  // under it would cut its tools off mid-call.
  if (activeRunId(chatId)) throw new ChatError('run_active', 'Interrupt the session before changing who answers.')

  if (current === 'coordinator' && router !== 'coordinator') throw new ChatError('not_configured', 'AI routing cannot be turned off for this chat.')

  // A plain chat's root is its own hidden runtime, never an agent the user
  // picked: it cannot become a participant they address. It keeps answering
  // and the arriving agent becomes its tool, whatever the caller assumed.
  const root = chat.agentId ? agentService.findAgent(getSettingsScopeUserId(), userId, chat.agentId) : null
  if (router === 'human' && current === 'direct' && root && isChatConductor(root.row)) router = 'coordinator'

  const attached = chatOnDemandAgentRepo.listAgentIds(chatId)
  let bindRoot: string | null = null
  let detachRoot: string | null = null
  if (router === 'coordinator') {
    if (conductorId) {
      bindRoot = conductorId
    } else {
      const candidate = pickConductor(userId, chatId, [chat.agentId, ...attached])
      bindRoot = candidate ? candidate.id : chatConductorService.ensure(chat.userId, { ...chat, agentId: null }).id
    }
  } else if (router === 'direct') {
    if (attached.length > 1) {
      throw new ChatError(
        'not_configured',
        'A direct chat has one counterparty. Remove the other agents first.'
      )
    }
    bindRoot = attached[0] ?? null
  }
  // The old root stays in the chat as an attached agent when it stops being
  // root — on the way out of `direct`, or when another agent takes over
  // coordinating — except the chat's own hidden runtime, which is no
  // participant anyone can address.
  if (chat.agentId && chat.agentId !== bindRoot && (current === 'direct' || current === 'coordinator')) {
    detachRoot = root && isChatConductor(root.row) ? null : chat.agentId
  }

  chatRepo.setRouter(chat.userId, chatId, router, { detachRoot, bindRoot })
  // A new conductor starts a fresh engine session and has the transcript
  // replayed to it. A digest it saved while answering here as a participant
  // would match its unchanged endpoint and reload that session instead.
  if (router === 'coordinator' && bindRoot && bindRoot !== chat.agentId) conductorSessionRepo.save(chatId, bindRoot, '')

  // Release only what changed. Everyone still in the chat keeps their
  // session — in particular a turn's root moved to the attached set by
  // `direct → human` keeps answering — except the old root when another agent
  // now coordinates: its role changed, and it rejoins as a participant.
  const before = chatMembers(chat.agentId, attached)
  const after = chatMembers(bindRoot, chatOnDemandAgentRepo.listAgentIds(chatId))
  const released = [...before].filter((id) => !after.has(id))
  if (chat.agentId && bindRoot !== chat.agentId && router === 'coordinator' && after.has(chat.agentId)) released.push(chat.agentId)
  for (const agentId of released) releaseChatSessions(chatId, agentId)
  refreshConductor(chatId)
  logger.info('chat router changed', {
    chatId,
    from: current,
    to: router,
    hadRootAgent: !!chat.agentId,
    attached: attached.length,
    conductor: bindRoot,
    released: released.length
  })
}

function refreshConductor(chatId: string): void {
  void import('./conductorBridge').then(({ conductorBridge }) => conductorBridge.refresh(chatId)).catch((error) => logger.warn('Could not refresh chat tools', { chatId, error: String(error) }))
}
