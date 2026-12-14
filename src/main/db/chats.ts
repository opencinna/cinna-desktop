import { nanoid } from 'nanoid'
import { and, asc, desc, eq, inArray, isNull, isNotNull, max, min, ne, or, sql } from 'drizzle-orm'
import { getDb } from './client'
import { agents, chatFiles, chats, chatOnDemandAgents, messages } from './schema'
import type { MessageRow } from './messages'
import type { ChatRouter } from '../../shared/chatRouting'
import type { ChatOrigin } from '../../shared/chatOrigin'
import { CONTAINS_FOLDED } from './searchFunctions'
import { vaultTranscripts, type ChatTranscript } from '../vault/transcriptStore'

export type ChatRow = typeof chats.$inferSelect
export type { MessageRow }

/** The trigram index needs three characters (code points) to look anything up. */
const SEARCH_INDEX_MIN_CHARS = 3

/** `query` as one FTS5 phrase: an exact (case-folded) substring, operators and `"` taken literally. */
function ftsPhrase(query: string): string {
  return `"${query.replace(/"/g, '""')}"`
}

/** Fields editable via the `chat:update` IPC channel. */
export interface ChatMetaUpdate {
  title?: string
  modelId?: string | null
  providerId?: string | null
  modeId?: string | null
  /** Nullable so a switch to `coordinator` can detach a chat's bound root agent. */
  agentId?: string | null
  /**
   * Who answers in this chat. Written through {@link chatRepo.setRouter} rather
   * than here wherever the caller only means to change the router; accepted here because
   * `chat:update` is one channel and a new chat sets several fields at once.
   */
  router?: ChatRouter
}

/**
 * One owner, or the owners a profile sees (`auth/chatScope.ts`): the list
 * reads take either, so a merged list is one statement with the same ordering.
 */
export type ChatOwners = string | readonly string[]

const ownedBy = (owners: ChatOwners) =>
  typeof owners === 'string' ? eq(chats.userId, owners) : inArray(chats.userId, [...owners])

/** The chats `chatRepo.list` returns, as a condition other tables can join on. */
const listedChats = (owners: ChatOwners) =>
  and(ownedBy(owners), isNull(chats.deletedAt), eq(chats.hiddenFromList, false))

export interface ChatMessageStats {
  chatId: string
  /** Over every row of the chat, so a session ending in tool work lasts until it. */
  firstAt: Date | null
  lastAt: Date | null
  /** `user` and `assistant` rows only. */
  messageCount: number
}

/**
 * `chats.vault_id` per chat id, remembered: it is written once (when the chat
 * is bound to a vault agent, through {@link chatRepo.bindVault}) and never
 * changes, and every message read and write asks it.
 */
const vaultIds = new Map<string, string | null>()

/** The vault a chat's transcript lives in, or null for an ordinary chat (and for no chat at all). */
export function chatVaultId(chatId: string): string | null {
  const known = vaultIds.get(chatId)
  if (known !== undefined) return known
  const row = getDb().select({ vaultId: chats.vaultId }).from(chats).where(eq(chats.id, chatId)).get()
  // An unknown id is not remembered: the chat may be created after this read.
  if (!row) return null
  vaultIds.set(chatId, row.vaultId ?? null)
  return row.vaultId ?? null
}

/**
 * The in-memory transcript of a vault chat for a **read**: null for an
 * ordinary chat, and an empty transcript's worth (`'locked'`) while its vault
 * is locked — also when a turn that outlived the lock still holds the chat
 * (detached): those rows are only for that turn's own writes. SQLite is never
 * read for a vault chat.
 */
export function vaultReadRoute(chatId: string): ChatTranscript | 'locked' | null {
  const vaultId = chatVaultId(chatId)
  if (!vaultId) return null
  return vaultTranscripts.readable(chatId, vaultId) ?? 'locked'
}

/**
 * {@link vaultReadRoute} for the reads of the turn that is writing the chat
 * (where its rows go, which row ends it, the catch-up cursor's id): they see
 * a transcript a lock detached, so the turn can finish. Never for anything
 * that answers the renderer.
 */
export function vaultTurnRoute(chatId: string): ChatTranscript | 'locked' | null {
  const vaultId = chatVaultId(chatId)
  if (!vaultId) return null
  return vaultTranscripts.chat(chatId, vaultId) ?? 'locked'
}

/** The same for a **write**: throws `VaultTranscriptLocked` rather than fall through to SQLite. */
export function vaultWriteRoute(chatId: string): ChatTranscript | null {
  const vaultId = chatVaultId(chatId)
  return vaultId ? vaultTranscripts.requireChat(chatId, vaultId) : null
}

export const chatRepo = {
  getOwned(userId: string, chatId: string): ChatRow | undefined {
    return getDb()
      .select()
      .from(chats)
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .get()
  },

  /**
   * Whether the chat, whichever profile owns it, is in the trash. For
   * main-process housekeeping that must not depend on the active profile;
   * never an answer to the renderer.
   */
  isTrashed(chatId: string): boolean {
    const row = getDb()
      .select({ deletedAt: chats.deletedAt })
      .from(chats)
      .where(eq(chats.id, chatId))
      .get()
    return !!row?.deletedAt
  },

  /**
   * A chat by id, whichever profile owns it. For main-process views that are
   * machine-wide (the sync overview's running build sessions); never an
   * answer to the renderer on its own.
   */
  getAnyOwner(chatId: string): Pick<ChatRow, 'id' | 'userId' | 'title' | 'agentId' | 'deletedAt'> | undefined {
    return getDb()
      .select({ id: chats.id, userId: chats.userId, title: chats.title, agentId: chats.agentId, deletedAt: chats.deletedAt })
      .from(chats)
      .where(eq(chats.id, chatId))
      .get()
  },

  /** Whether anything has been said or attached in the chat yet. */
  hasContent(chatId: string): boolean {
    const vault = vaultReadRoute(chatId)
    // A locked vault chat may well have content; it is just not readable now.
    if (vault) return vault === 'locked' || vault.list().length > 0
    const db = getDb()
    return !!db.select({ id: messages.id }).from(messages).where(eq(messages.chatId, chatId)).limit(1).get() ||
      !!db.select({ id: chatFiles.id }).from(chatFiles).where(eq(chatFiles.chatId, chatId)).limit(1).get()
  },

  /** Load the full message history for an owned chat (caller must pre-verify ownership). */
  listMessageIds(chatId: string): string[] {
    const vault = vaultReadRoute(chatId)
    if (vault) return vault === 'locked' ? [] : vault.list().map((row) => row.id)
    return getDb().select({ id: messages.id }).from(messages).where(eq(messages.chatId, chatId)).all().map((row) => row.id)
  },

  listMessages(chatId: string): MessageRow[] {
    const vault = vaultReadRoute(chatId)
    if (vault) return vault === 'locked' ? [] : vault.list()
    return getDb()
      .select()
      .from(messages)
      .where(eq(messages.chatId, chatId))
      .orderBy(messages.sortOrder)
      .all()
  },

  list(owners: ChatOwners): ChatRow[] {
    return getDb()
      .select()
      .from(chats)
      .where(listedChats(owners))
      .orderBy(desc(chats.updatedAt))
      .all()
  },

  /**
   * The three reads behind the sidebar's per-chat summary. Each covers every
   * listed chat of the user in one statement (joined on the list's own
   * condition, so there is no id list to outgrow SQLite's variable limit);
   * none of them runs per chat. `idx_messages_chat_id` only finds the row ids:
   * every message row of every listed chat is still read, so the cost grows
   * with the messages table. Never call these from a polled path.
   */
  listMessageStats(owners: ChatOwners): ChatMessageStats[] {
    return getDb()
      .select({
        chatId: messages.chatId,
        firstAt: min(messages.createdAt),
        lastAt: max(messages.createdAt),
        messageCount: sql<number>`sum(case when ${messages.role} in ('user', 'assistant') then 1 else 0 end)`.mapWith(Number)
      })
      .from(messages)
      .innerJoin(chats, eq(chats.id, messages.chatId))
      .where(listedChats(owners))
      .groupBy(messages.chatId)
      .all()
  },

  /** Distinct agents named on a chat's messages, in order of first appearance. */
  listMessageAgentIds(owners: ChatOwners): { chatId: string; sourceAgentId: string | null; toolAgentId: string | null }[] {
    return getDb()
      .select({ chatId: messages.chatId, sourceAgentId: messages.sourceAgentId, toolAgentId: messages.toolAgentId })
      .from(messages)
      .innerJoin(chats, eq(chats.id, messages.chatId))
      .where(and(listedChats(owners), or(isNotNull(messages.sourceAgentId), isNotNull(messages.toolAgentId))))
      .groupBy(messages.chatId, messages.sourceAgentId, messages.toolAgentId)
      .orderBy(asc(min(messages.sortOrder)))
      .all()
  },

  /** On-demand agents of every listed chat, in the order they were attached. */
  listOnDemandAgentIds(owners: ChatOwners): { chatId: string; agentId: string }[] {
    return getDb()
      .select({ chatId: chatOnDemandAgents.chatId, agentId: chatOnDemandAgents.agentId })
      .from(chatOnDemandAgents)
      .innerJoin(chats, eq(chats.id, chatOnDemandAgents.chatId))
      .where(listedChats(owners))
      .orderBy(asc(chatOnDemandAgents.createdAt), asc(chatOnDemandAgents.agentId))
      .all()
  },

  /**
   * A dashboard panel's chat for one agent (Dashboards D3): the most recently
   * active chat of `owners` opened from `dashboardId` and bound to `agentId`,
   * not in the trash; undefined when there is none.
   */
  latestFromDashboard(owners: ChatOwners, dashboardId: string, agentId: string): ChatRow | undefined {
    return getDb()
      .select()
      .from(chats)
      .where(and(ownedBy(owners), isNull(chats.deletedAt), eq(chats.originDashboardId, dashboardId), eq(chats.agentId, agentId)))
      .orderBy(desc(chats.updatedAt), desc(chats.createdAt))
      .limit(1)
      .get()
  },

  /**
   * All-chats search over the listed chats of `owners`: the user's and the
   * assistant's messages whose `content` contains `query`, case folded by
   * Unicode as the renderer's in-chat search folds it (`привет` finds
   * `Привет`; diacritics are not stripped). Chats come newest match first, at
   * most `chatLimit + 1` (the extra one says there were more), each with its
   * match count and its `perChat` newest matches. `chatIds` limits the search
   * to those chats (still only listed ones).
   *
   * A query of {@link SEARCH_INDEX_MIN_CHARS} code points or more is a phrase
   * on the `messages_search` trigram index (`migrations/messages-search.ts`),
   * every character taken literally. A shorter one has no trigram to look up
   * and reads every user/assistant row of the listed chats through
   * `cinna_contains_folded`. On demand only, never from a polled path.
   */
  searchMessages(
    owners: ChatOwners,
    query: string,
    { perChat, chatLimit, chatIds }: { perChat: number; chatLimit: number; chatIds?: readonly string[] }
  ): { chatId: string; title: string; total: number; latestAt: Date; messages: { id: string; role: string; content: string; createdAt: Date }[] }[] {
    // FTS5 rejects a NUL inside a phrase and a bound SQL argument stops at one;
    // chat text never holds a NUL, so such a query finds nothing.
    if (query.includes('\0')) return []
    const db = getDb()
    const matches = and(
      inArray(messages.role, ['user', 'assistant']),
      [...query].length >= SEARCH_INDEX_MIN_CHARS
        ? sql`${messages}.rowid IN (SELECT rowid FROM messages_search WHERE messages_search MATCH ${ftsPhrase(query)})`
        : sql`${sql.raw(CONTAINS_FOLDED)}(${messages.content}, ${query.toLowerCase()})`
    )
    const groups = db
      .select({
        chatId: messages.chatId,
        title: chats.title,
        total: sql<number>`count(*)`.mapWith(Number),
        latestAt: max(messages.createdAt)
      })
      .from(messages)
      .innerJoin(chats, eq(chats.id, messages.chatId))
      .where(and(listedChats(owners), matches, chatIds ? inArray(messages.chatId, [...chatIds]) : undefined))
      .groupBy(messages.chatId)
      .orderBy(desc(max(messages.createdAt)), desc(chats.updatedAt), asc(messages.chatId))
      .limit(chatLimit + 1)
      .all()
    return groups.map((group) => ({
      chatId: group.chatId,
      title: group.title,
      total: group.total,
      latestAt: group.latestAt ?? new Date(0),
      messages: db
        .select({ id: messages.id, role: messages.role, content: messages.content, createdAt: messages.createdAt })
        .from(messages)
        .where(and(eq(messages.chatId, group.chatId), matches))
        .orderBy(desc(messages.createdAt), desc(messages.sortOrder))
        .limit(perChat)
        .all()
    }))
  },

  listTrash(owners: ChatOwners): ChatRow[] {
    return getDb()
      .select()
      .from(chats)
      .where(and(ownedBy(owners), isNotNull(chats.deletedAt)))
      .orderBy(desc(chats.deletedAt))
      .all()
  },

  create(
    userId: string,
    init?: {
      title?: string
      modelId?: string | null
      providerId?: string | null
      modeId?: string | null
      agentId?: string | null
      router?: ChatRouter
      originatingJobRunId?: string | null
      hiddenFromList?: boolean
      /**
       * Who opens it (`shared/chatOrigin.ts`), fixed for the chat's life. Every
       * production caller names it; omitted (tests, the hub spike) means `user`.
       */
      origin?: ChatOrigin
      /** The dashboard whose chat panel opens it (Dashboards D3); fixed for the chat's life. */
      originDashboardId?: string | null
      /** A placeholder title (the title too, unless `title` is given) that auto titling may still replace. */
      initialTitle?: string | null
    }
  ): ChatRow {
    const now = new Date()
    const chat = {
      id: nanoid(),
      userId,
      title: init?.title ?? init?.initialTitle ?? 'New Chat',
      modelId: init?.modelId ?? null,
      providerId: init?.providerId ?? null,
      modeId: init?.modeId ?? null,
      agentId: init?.agentId ?? null,
      router: init?.router ?? 'direct',
      originatingJobRunId: init?.originatingJobRunId ?? null,
      hiddenFromList: init?.hiddenFromList ?? false,
      origin: init?.origin ?? 'user',
      // Never at insert: main decides it when the chat is bound (`chatService.update`).
      guidedBuild: false,
      // Never at insert: a capability call switches it, or Start building's request (`chatService.update`).
      buildingMode: false,
      originDashboardId: init?.originDashboardId ?? null,
      // Never at insert: main binds a chat to a vault (`bindVault`).
      vaultId: null,
      // Never at insert: Open with agent marks it (`setOpenedMessageId`).
      openedMessageId: null,
      initialTitle: init?.initialTitle ?? null,
      pinnedRank: null,
      sortKey: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    }
    getDb().insert(chats).values(chat).run()
    return chat
  },

  /** Promote a hidden (job-spawned) chat into the main chat list. */
  showInList(userId: string, chatId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ hiddenFromList: false, updatedAt: new Date() })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  softDelete(userId: string, chatId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ deletedAt: new Date() })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  restore(userId: string, chatId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ deletedAt: null })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  permanentDelete(userId: string, chatId: string): boolean {
    const result = getDb()
      .delete(chats)
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  emptyTrash(owners: ChatOwners): number {
    const result = getDb()
      .delete(chats)
      .where(and(ownedBy(owners), isNotNull(chats.deletedAt)))
      .run()
    return result.changes
  },

  updateMeta(userId: string, chatId: string, updates: ChatMetaUpdate): boolean {
    const result = getDb()
      .update(chats)
      .set({ ...updates, updatedAt: new Date() })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * Make a chat a vault chat: its transcript goes to vault `vaultId` from now
   * on, and its title is the stub `title` ("<agent> · <date>"). Written once,
   * by the vault service, and only for a chat with no vault yet and nothing in
   * `messages`, so no row is left behind on the host. Leaves `updatedAt`.
   */
  bindVault(userId: string, chatId: string, vaultId: string, title: string): boolean {
    const db = getDb()
    const bound = db.transaction((tx) => {
      const row = tx.select({ vaultId: chats.vaultId }).from(chats).where(and(eq(chats.id, chatId), eq(chats.userId, userId))).get()
      if (!row || row.vaultId) return false
      if (tx.select({ id: messages.id }).from(messages).where(eq(messages.chatId, chatId)).limit(1).get()) return false
      return tx.update(chats).set({ vaultId, title, initialTitle: null })
        .where(and(eq(chats.id, chatId), eq(chats.userId, userId))).run().changes > 0
    })
    if (bound) vaultIds.set(chatId, vaultId)
    return bound
  },

  /** Every chat of a vault, across profiles: what an unlock rebuilds. */
  listVaultChatIds(vaultId: string): string[] {
    return getDb().select({ id: chats.id }).from(chats).where(eq(chats.vaultId, vaultId)).all().map((row) => row.id)
  },

  /** Mark a chat as a guided first build. Written once, by `chatService.update`; leaves `updatedAt`. */
  setGuidedBuild(userId: string, chatId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ guidedBuild: true })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * The user message opened in this chat (user messages D7). Written once, by
   * Open with agent (part B); leaves `updatedAt`. Answers whether it changed.
   */
  setOpenedMessageId(userId: string, chatId: string, messageId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ openedMessageId: messageId })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * The chats of `owners` opened on this user message (Open with agent sets
   * `opened_message_id`), as `list` lists them: not trashed, not hidden; newest first
   * (`created_at` is in seconds, so two made in the same second keep their insertion order).
   */
  listOpenedFromMessage(owners: ChatOwners, messageId: string): ChatRow[] {
    return getDb()
      .select()
      .from(chats)
      .where(and(listedChats(owners), eq(chats.openedMessageId, messageId)))
      .orderBy(desc(chats.createdAt), sql`rowid DESC`)
      .all()
  },

  /** The person switched the chat to building mode (DD1). Answers whether it changed; leaves `updatedAt`. */
  setBuildingMode(userId: string, chatId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ buildingMode: true })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId), eq(chats.buildingMode, false)))
      .run()
    return result.changes > 0
  },

  /**
   * The title alone. Unlike {@link chatRepo.updateMeta} it leaves `updatedAt`
   * as it is: a rename is not activity, and must not move the chat in a list
   * sorted by recency.
   */
  rename(userId: string, chatId: string, title: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ title })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * Pin a chat at the top of the user's Pinned block: the highest rank among
   * the chats listed with it (`rankOwners`, the owner alone by default) + 1,
   * read and written in one transaction. A chat already pinned moves to the
   * top too. Returns the rank, or null for a chat not found. Leaves
   * `updatedAt` alone.
   */
  pin(userId: string, chatId: string, rankOwners: ChatOwners = userId): number | null {
    return getDb().transaction((tx) => {
      const top = tx
        .select({ rank: max(chats.pinnedRank) })
        .from(chats)
        .where(and(ownedBy(rankOwners), ne(chats.id, chatId)))
        .get()
      const rank = (top?.rank ?? 0) + 1
      const result = tx
        .update(chats)
        .set({ pinnedRank: rank })
        .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
        .run()
      return result.changes > 0 ? rank : null
    })
  },

  unpin(userId: string, chatId: string): boolean {
    const result = getDb()
      .update(chats)
      .set({ pinnedRank: null })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * A new place inside Pinned. Only for a chat that is pinned: it never pins
   * one as a side effect. Leaves `updatedAt` alone.
   */
  setPinnedRank(userId: string, chatId: string, rank: number): boolean {
    const result = getDb()
      .update(chats)
      .set({ pinnedRank: rank })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId), isNotNull(chats.pinnedRank)))
      .run()
    return result.changes > 0
  },

  /** A new place inside the chat's Chats-list group. Leaves `updatedAt` alone. */
  setSortKey(userId: string, chatId: string, rank: number): boolean {
    const result = getDb()
      .update(chats)
      .set({ sortKey: rank })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  },

  /**
   * Atomically move a chat onto a router, carrying its one agent across the
   * boundary between "the root" and "one of the attached".
   *
   * `detachRoot` (an agent-rooted chat leaving `direct`) re-exposes the former
   * root as an on-demand agent and clears `agent_id`; `bindRoot` (a chat
   * arriving at `direct` with a single attached agent) does the reverse. Either
   * happens in the same transaction as the router write, so a mid-sequence
   * failure can't leave the chat agent-rooted *and* carrying its own root in
   * the on-demand set — or, the other way, rooted on an agent it has also
   * forgotten. `providerId`/`modelId` are applied only when supplied (resolved
   * by the caller for a chat that lacked a model and is moving to
   * `coordinator`).
   *
   * The agent's `a2a_sessions` row is never touched by any of it: switching
   * routers must not cost an agent the context it has built up in this chat.
   */
  setRouter(
    userId: string,
    chatId: string,
    router: ChatRouter,
    opts: {
      detachRoot?: string | null
      bindRoot?: string | null
      providerId?: string
      modelId?: string
    } = {}
  ): void {
    getDb().transaction((tx) => {
      if (opts.detachRoot) {
        // Mirrors `chatOnDemandAgentRepo.add` — inlined so the insert shares
        // this transaction (repo methods use the non-transactional handle).
        tx.insert(chatOnDemandAgents)
          .values({ chatId, agentId: opts.detachRoot, pendingAnnounce: true })
          .onConflictDoUpdate({
            target: [chatOnDemandAgents.chatId, chatOnDemandAgents.agentId],
            set: { pendingAnnounce: true }
          })
          .run()
      }
      if (opts.bindRoot) {
        tx.delete(chatOnDemandAgents)
          .where(
            and(
              eq(chatOnDemandAgents.chatId, chatId),
              eq(chatOnDemandAgents.agentId, opts.bindRoot)
            )
          )
          .run()
      }
      const set: Partial<typeof chats.$inferInsert> = {
        router,
        updatedAt: new Date()
      }
      if (opts.detachRoot) set.agentId = null
      if (opts.bindRoot) set.agentId = opts.bindRoot
      if (opts.providerId) set.providerId = opts.providerId
      if (opts.modelId) set.modelId = opts.modelId
      tx.update(chats)
        .set(set)
        .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
        .run()
    })
  },

  /**
   * Hand an empty chat to another owner (`chatService.update` deciding a new
   * chat's owner from its first runtime binding). Moves the chat's generated
   * conductor runtime with it, in the same transaction, because that row is
   * looked up under the chat owner's id. Only for a chat with no messages and
   * no files: nothing else is keyed by the chat owner. False when the chat is
   * not `from`'s.
   */
  reassignOwner(chatId: string, from: string, to: string, conductorAgentIds: readonly string[]): boolean {
    return getDb().transaction((tx) => {
      const result = tx.update(chats).set({ userId: to })
        .where(and(eq(chats.id, chatId), eq(chats.userId, from))).run()
      if (result.changes === 0) return false
      if (conductorAgentIds.length) {
        tx.update(agents).set({ userId: to })
          .where(and(inArray(agents.id, [...conductorAgentIds]), eq(agents.userId, from))).run()
      }
      return true
    })
  },

  /**
   * Wire a chat to the job_runs row that spawned it — the streaming
   * completion hook reads this back to flip the run's status without
   * renderer cooperation. Called inside the same transaction as the
   * chat/run creation in `jobsRepo.createLocalChatAndRun`.
   */
  setOriginatingJobRunId(userId: string, chatId: string, runId: string | null): boolean {
    const result = getDb()
      .update(chats)
      .set({ originatingJobRunId: runId })
      .where(and(eq(chats.id, chatId), eq(chats.userId, userId)))
      .run()
    return result.changes > 0
  }
}
