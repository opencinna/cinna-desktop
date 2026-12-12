/**
 * User messages, part B: the active profile's received and archived messages,
 * held in memory (no SQLite copy) while its core carries messages.
 *
 * - **Start** when the profile is ready and its core says `messages: 1`
 *   (`follow`); **stop** when it is not, or the profile closes. Nothing of a
 *   profile whose core lacks messages is read, polled or wanted (V9).
 * - **First** a full list of `box=inbox` and `box=archived`, paginated with
 *   `skip`/`limit` and no cursor; then **deltas** per box with
 *   `updated_since` + `updated_since_id`, the largest `(updated_at, id)` seen
 *   in that box — never `skip` beside a cursor (core answers 422).
 * - Deletions are not in deltas: a `user_message_updated` event reads the
 *   full list again; `user_message_received` reads a delta.
 * - **Live**: a standing `coreEvents` want (`messages`) for the profile. While
 *   the socket is not live, a delta every {@link MESSAGE_POLL_MS}; one on
 *   every (re)connect and on window focus as well.
 * - Every change is published (`messages:changed`); a message newly waiting
 *   after the first read is handed to `onNewWaiting` (the OS notification).
 * - **Drafts** (step 2, only while core says `messages >= 2`): the pending
 *   list (`GET /messages/drafts?status=pending&limit=100`) is read again on
 *   every full and delta run, and on `user_message_draft_created|updated`
 *   (`draftChanged`), which also pushes `messages:draft-changed`.
 *
 * Core service: no Electron. Core's answers are read as untrusted shapes.
 */

import { isWaitingMessage, type MessageDraft, type MessageDraftChangedPayload, type UserMessage, type UserMessagePerson, type UserMessageFileInfo } from '../../../shared/messages'
import { draftStatusOf, messageDraftsOf } from './messageDrafts'

export type MessageBox = 'inbox' | 'archived'

/** How often a profile without a live socket asks for a delta. */
export const MESSAGE_POLL_MS = 60_000
/** Core's largest page. */
export const MESSAGE_PAGE_LIMIT = 100
/** A full read stops here, whatever core says the count is. */
const MAX_PAGES = 50
/** Before every message: a delta of a box nothing was seen in yet. */
export const EPOCH_CURSOR = '1970-01-01T00:00:00Z'

export interface MessageListQuery {
  box: MessageBox | 'sent'
  updatedSince?: string
  updatedSinceId?: string
  skip?: number
  limit: number
}

export interface MessageSyncDeps {
  /** `GET /api/v1/messages/?…` as JSON; throws on any failure. */
  list(profileId: string, query: MessageListQuery): Promise<unknown>
  /** This account's id on core (`GET /users/me`); throws on failure. */
  me(profileId: string): Promise<string>
  supported(profileId: string): boolean
  events: {
    want(userId: string, on: boolean, reason: 'messages'): void
    isLive(userId: string): boolean
  }
  /** The chat on this computer a thread or message was sent from. */
  originChatFor(profileId: string, threadOrMessageId: string): string | null
  /** Step 2: the local chat bound to this core session (its A2A task id); null below level 2 or when none is. */
  sessionChatFor?(profileId: string, coreSessionId: string): string | null
  publish(profileId: string): void
  /** Messages that started waiting since the last read (never on the first). */
  onNewWaiting?(profileId: string, messages: UserMessage[]): void
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
  warn?: (message: string, data?: Record<string, unknown>) => void
  /**
   * Step 2: the profile's core carries drafts (`messages >= 2`). Without it
   * (or without {@link listDrafts}) no draft is read and none is held.
   */
  draftsSupported?(profileId: string): boolean
  /** `GET /api/v1/messages/drafts?status=pending&limit=100` as JSON; throws on any failure. */
  listDrafts?(profileId: string): Promise<unknown>
  /** `GET /api/v1/messages/drafts/{id}` as JSON; throws on any failure. Reads what became of a draft that left the pending list unseen. */
  readDraft?(profileId: string, draftId: string): Promise<unknown>
  /** Push `messages:draft-changed` (windows and in-process listeners). */
  publishDraftChanged?(payload: MessageDraftChangedPayload): void
}

interface Cursor {
  at: string
  ms: number
  id: string
}

interface ProfileState {
  profileId: string
  me: string | null
  messages: Map<string, UserMessage>
  cursors: Record<MessageBox, Cursor | null>
  loaded: boolean
  poll: unknown
  running: Promise<void> | null
  /** What to read once the running read ends: a full list wins over a delta. */
  queued: 'full' | 'delta' | null
  stopped: boolean
  /** Step 2: the pending drafts, newest first; null until read (or while drafts are not offered). */
  drafts: MessageDraft[] | null
  /** Draft reads may overlap (an event beside a delta): only the latest started one is kept. */
  draftsReadSeq: number
  draftsAppliedSeq: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

function personOf(value: unknown): UserMessagePerson | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.email !== 'string') return null
  return { id: value.id, name: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : value.email, email: value.email }
}

function fileOf(value: unknown): UserMessageFileInfo | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null
  return {
    id: value.id,
    name: value.name,
    size: typeof value.size === 'number' && Number.isFinite(value.size) ? value.size : 0,
    mimeType: typeof value.mime_type === 'string' ? value.mime_type : 'application/octet-stream'
  }
}

/**
 * Step 2: the caller's own core session behind a message — the chat that
 * drafted a sent message (`origin_session_id`, sender only), or the chat that
 * drafted what a received reply answers (`reply_to_origin_session_id`). Never
 * read for a received message that is not a reply: that is someone else's chat.
 */
export function originSessionOf(value: unknown, direction: UserMessage['direction']): string | null {
  if (!isRecord(value)) return null
  if (direction === 'sent') return str(value.origin_session_id)
  return str(value.reply_to) ? str(value.reply_to_origin_session_id) : null
}

/**
 * Core's message (list item or full) as main keeps it; null for a shape it cannot use. `me` decides the direction.
 * `sessionChat` (step 2 only) is the local chat bound to a core session; it wins over the local `user_message_origins` answer.
 */
export function userMessageOf(
  value: unknown,
  me: string | null,
  originChatFor?: (id: string) => string | null,
  sessionChat?: (coreSessionId: string) => string | null
): UserMessage | null {
  if (!isRecord(value)) return null
  const id = str(value.id)
  const threadId = str(value.thread_id)
  const createdAt = str(value.created_at)
  const updatedAt = str(value.updated_at)
  if (!id || !threadId || !createdAt || !updatedAt) return null
  const sender = personOf(value.sender)
  const recipient = personOf(value.recipient)
  const direction: UserMessage['direction'] = me !== null && sender?.id === me ? 'sent' : 'received'
  const replyTo = str(value.reply_to)
  let originChatId: string | null = null
  const session = sessionChat ? originSessionOf(value, direction) : null
  if (session && sessionChat) {
    try {
      originChatId = sessionChat(session)
    } catch {
      originChatId = null
    }
  }
  if (originChatId === null && originChatFor) {
    try {
      // A sent message: the chat it went from. A received one: the chat of what it answers, or of its thread.
      originChatId = direction === 'sent' ? originChatFor(id) : (replyTo ? originChatFor(replyTo) : null) ?? originChatFor(threadId)
    } catch {
      originChatId = null
    }
  }
  return {
    id,
    threadId,
    replyTo,
    sender,
    recipient,
    title: typeof value.title === 'string' ? value.title : '',
    summary: typeof value.summary === 'string' ? value.summary : '',
    files: Array.isArray(value.files) ? value.files.map(fileOf).filter((file): file is UserMessageFileInfo => file !== null) : [],
    createdAt,
    updatedAt,
    readAt: str(value.read_at),
    handledAt: str(value.handled_at),
    archived: value.archived === true,
    direction,
    originChatId
  }
}

/** The items of a list answer (`{data, count}`); throws on anything else. */
function pageOf(body: unknown): { data: unknown[]; count: number | null } {
  if (!isRecord(body) || !Array.isArray(body.data)) throw new Error('Core answered the message list in an unknown shape.')
  return { data: body.data, count: typeof body.count === 'number' ? body.count : null }
}

function cursorOf(message: UserMessage): Cursor | null {
  const ms = Date.parse(message.updatedAt)
  return Number.isFinite(ms) ? { at: message.updatedAt, ms, id: message.id } : null
}

function later(a: Cursor | null, b: Cursor | null): Cursor | null {
  if (!a) return b
  if (!b) return a
  if (a.ms !== b.ms) return a.ms > b.ms ? a : b
  return a.id >= b.id ? a : b
}

/** Whether `incoming` is at least as new as what is held (by `updated_at`). */
function newer(incoming: UserMessage, held: UserMessage | undefined): boolean {
  if (!held) return true
  const a = Date.parse(incoming.updatedAt)
  const b = Date.parse(held.updatedAt)
  return !Number.isFinite(a) || !Number.isFinite(b) || a >= b
}

const byNewest = (a: UserMessage, b: UserMessage): number => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)

const byNewestDraft = (a: MessageDraft, b: MessageDraft): number => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)

/** Same drafts, same order, same last change: nothing to publish. */
function sameDrafts(held: MessageDraft[] | null, next: MessageDraft[]): boolean {
  if (!held || held.length !== next.length) return false
  return held.every((draft, i) => draft.id === next[i].id && draft.updatedAt === next[i].updatedAt && draft.status === next[i].status)
}

export function createMessageSync(deps: MessageSyncDeps) {
  const every = deps.setInterval ?? ((fn: () => void, ms: number) => {
    const handle = setInterval(fn, ms)
    handle.unref?.()
    return handle
  })
  const stopEvery = deps.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>))
  const warn = deps.warn ?? (() => {})
  let state: ProfileState | null = null
  /** Step 2's origin: the local chat bound to a message's core session (absent: step 1's answer only). */
  const sessionChatOf = (profileId: string): ((coreSessionId: string) => string | null) | undefined =>
    deps.sessionChatFor ? (coreSessionId) => deps.sessionChatFor!(profileId, coreSessionId) : undefined

  function live(target: ProfileState): boolean {
    return state === target && !target.stopped
  }

  /** Read every page of one box, newest first, with no cursor. */
  async function fullBox(target: ProfileState, box: MessageBox): Promise<UserMessage[]> {
    const out: UserMessage[] = []
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = pageOf(await deps.list(target.profileId, { box, skip: page * MESSAGE_PAGE_LIMIT, limit: MESSAGE_PAGE_LIMIT }))
      for (const raw of answer.data) {
        const message = userMessageOf(raw, target.me, (id) => deps.originChatFor(target.profileId, id), sessionChatOf(target.profileId))
        if (message) out.push(message)
      }
      const seen = (page + 1) * MESSAGE_PAGE_LIMIT
      if (answer.data.length < MESSAGE_PAGE_LIMIT || (answer.count !== null && seen >= answer.count)) break
    }
    return out
  }

  /** What changed in one box since its cursor, ascending; the cursor follows. */
  async function deltaBox(target: ProfileState, box: MessageBox): Promise<{ messages: UserMessage[]; cursor: Cursor | null }> {
    const out: UserMessage[] = []
    let cursor = target.cursors[box]
    for (let page = 0; page < MAX_PAGES; page++) {
      const query: MessageListQuery = cursor
        ? { box, updatedSince: cursor.at, updatedSinceId: cursor.id, limit: MESSAGE_PAGE_LIMIT }
        : { box, updatedSince: EPOCH_CURSOR, limit: MESSAGE_PAGE_LIMIT }
      const answer = pageOf(await deps.list(target.profileId, query))
      for (const raw of answer.data) {
        const message = userMessageOf(raw, target.me, (id) => deps.originChatFor(target.profileId, id), sessionChatOf(target.profileId))
        if (!message) continue
        out.push(message)
        cursor = later(cursor, cursorOf(message))
      }
      if (answer.data.length < MESSAGE_PAGE_LIMIT) break
    }
    return { messages: out, cursor }
  }

  function waitingIds(target: ProfileState): Set<string> {
    return new Set([...target.messages.values()].filter(isWaitingMessage).map((message) => message.id))
  }

  function announce(target: ProfileState, before: Set<string>, known: Set<string>): void {
    deps.publish(target.profileId)
    if (!deps.onNewWaiting) return
    const fresh = [...target.messages.values()].filter((message) => isWaitingMessage(message) && !before.has(message.id) && !known.has(message.id))
    if (fresh.length === 0) return
    try {
      deps.onNewWaiting(target.profileId, fresh.sort(byNewest))
    } catch (err) {
      warn('a new-message listener failed', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  function draftsOn(profileId: string): boolean {
    if (!deps.listDrafts || !deps.draftsSupported) return false
    try {
      return deps.draftsSupported(profileId)
    } catch {
      return false
    }
  }

  /**
   * Step 2: read the pending drafts again when the profile's core carries
   * them. Whether what is held changed; a failed read keeps what was held
   * (and is only logged), and a core that stopped offering drafts drops them.
   */
  async function readDrafts(target: ProfileState): Promise<boolean> {
    if (!draftsOn(target.profileId)) {
      const had = target.drafts !== null && target.drafts.length > 0
      target.drafts = null
      return had
    }
    const seq = ++target.draftsReadSeq
    let next: MessageDraft[]
    try {
      next = messageDraftsOf(await deps.listDrafts!(target.profileId))
        .filter((draft) => draft.status === 'pending')
        .sort(byNewestDraft)
    } catch (err) {
      warn('message drafts could not be read from Cinna', { error: err instanceof Error ? err.message : String(err) })
      return false
    }
    if (!live(target) || seq < target.draftsAppliedSeq) return false
    target.draftsAppliedSeq = seq
    const changed = !sameDrafts(target.drafts, next)
    const held = target.drafts
    target.drafts = next
    // A draft decided while no event reached us (socket down): its follow-up is still due.
    if (held && held.length > 0) await announceVanished(target, held, next)
    return changed
  }

  /** Held pending drafts missing from `next`: read each one's own status and push the final ones. A failed read is not a vanish. */
  async function announceVanished(target: ProfileState, held: MessageDraft[], next: MessageDraft[]): Promise<void> {
    if (!deps.readDraft || !deps.publishDraftChanged) return
    const still = new Set(next.map((draft) => draft.id))
    for (const draft of held) {
      if (still.has(draft.id) || !draft.sessionId) continue
      try {
        const status = draftStatusOf(((await deps.readDraft(target.profileId, draft.id)) as { status?: unknown } | null)?.status)
        if (!status || status === 'pending' || !live(target)) continue
        deps.publishDraftChanged({ profileId: target.profileId, draftId: draft.id, sessionId: draft.sessionId, status })
      } catch (err) {
        warn('a vanished draft could not be read from Cinna', { error: err instanceof Error ? err.message : String(err) })
      }
    }
  }

  async function runFull(target: ProfileState): Promise<void> {
    if (target.me === null) target.me = await deps.me(target.profileId)
    const inbox = await fullBox(target, 'inbox')
    const archived = await fullBox(target, 'archived')
    if (!live(target)) return
    const firstRead = !target.loaded
    const before = waitingIds(target)
    const known = new Set(target.messages.keys())
    const next = new Map<string, UserMessage>()
    for (const message of [...inbox, ...archived]) {
      const held = next.get(message.id)
      if (newer(message, held)) next.set(message.id, message)
    }
    target.messages = next
    target.cursors = {
      inbox: inbox.map(cursorOf).reduce(later, null),
      archived: archived.map(cursorOf).reduce(later, null)
    }
    target.loaded = true
    await readDrafts(target)
    if (!live(target)) return
    if (firstRead) {
      deps.publish(target.profileId)
      return
    }
    announce(target, before, known)
  }

  async function runDelta(target: ProfileState): Promise<void> {
    if (!target.loaded) return runFull(target)
    const inboxRead = await deltaBox(target, 'inbox')
    const archivedRead = await deltaBox(target, 'archived')
    if (!live(target)) return
    // Cursors move only once both boxes are read, so a failed read loses nothing.
    target.cursors = { inbox: inboxRead.cursor, archived: archivedRead.cursor }
    const inbox = inboxRead.messages
    const archived = archivedRead.messages
    const draftsChanged = await readDrafts(target)
    if (!live(target)) return
    if (inbox.length === 0 && archived.length === 0) {
      if (draftsChanged) deps.publish(target.profileId)
      return
    }
    const before = waitingIds(target)
    const known = new Set(target.messages.keys())
    for (const message of [...inbox, ...archived]) {
      if (newer(message, target.messages.get(message.id))) target.messages.set(message.id, message)
    }
    announce(target, before, known)
  }

  /** Run `kind` now, or after the read under way (a full list absorbs a queued delta). */
  function request(kind: 'full' | 'delta', profileId?: string): Promise<void> {
    const target = state
    if (!target || target.stopped || (profileId !== undefined && target.profileId !== profileId)) return Promise.resolve()
    if (target.running) {
      if (kind === 'full' || target.queued === null) target.queued = kind
      return target.running
    }
    const run = (async () => {
      let next: 'full' | 'delta' | null = kind
      while (next && live(target)) {
        target.queued = null
        try {
          await (next === 'full' ? runFull(target) : runDelta(target))
        } catch (err) {
          // Kept as it was: the next poll, event or focus reads again.
          warn('messages could not be read from Cinna', { kind: next, error: err instanceof Error ? err.message : String(err) })
        }
        next = target.queued
      }
    })().finally(() => {
      target.running = null
    })
    target.running = run
    return run
  }

  function stop(): void {
    const target = state
    if (!target) return
    target.stopped = true
    if (target.poll !== null) stopEvery(target.poll)
    target.poll = null
    state = null
    try {
      deps.events.want(target.profileId, false, 'messages')
    } catch {
      /* nothing to let go */
    }
    if (target.loaded) deps.publish(target.profileId)
  }

  function start(profileId: string): void {
    if (state?.profileId === profileId && !state.stopped) return
    stop()
    const target: ProfileState = {
      profileId,
      me: null,
      messages: new Map(),
      cursors: { inbox: null, archived: null },
      loaded: false,
      poll: null,
      running: null,
      queued: null,
      stopped: false,
      drafts: null,
      draftsReadSeq: 0,
      draftsAppliedSeq: 0
    }
    state = target
    deps.events.want(profileId, true, 'messages')
    target.poll = every(() => {
      if (live(target) && !deps.events.isLive(profileId)) void request('delta', profileId)
    }, MESSAGE_POLL_MS)
    void request('full', profileId)
  }

  function held(profileId: string): ProfileState | null {
    return state && !state.stopped && state.profileId === profileId && state.loaded ? state : null
  }

  return {
    /** Start or stop for `profileId` by whether its core carries messages now. */
    follow(profileId: string): void {
      if (deps.supported(profileId)) {
        const held = state && !state.stopped && state.profileId === profileId ? state : null
        start(profileId)
        // Step 2: core's level changed under a followed profile (a launch reads the remembered
        // answer as level 1 first): read the drafts now, or drop them, rather than at the next delta.
        if (held && draftsOn(profileId) && held.drafts === null) void request('delta', profileId)
        else if (held && !draftsOn(profileId) && held.drafts !== null) {
          held.drafts = null
          deps.publish(profileId)
        }
      } else if (state?.profileId === profileId) stop()
    },

    /** The profile is closing: forget everything and let the socket go. */
    stop,

    /** A message arrived (event): a delta. */
    received: (profileId: string): Promise<void> => request('delta', profileId),
    /** A message changed or went (event): the full list, since deletions are not in deltas. */
    updated: (profileId: string): Promise<void> => request('full', profileId),
    /** The socket (re)connected, or a window took focus: a delta. */
    refresh: (profileId: string): Promise<void> => request('delta', profileId),

    /** Main changed a message here (a PATCH answered with it): held at once; cursors stay. */
    apply(profileId: string, raw: unknown): UserMessage | null {
      const target = held(profileId)
      if (!target) return null
      const message = userMessageOf(raw, target.me, (id) => deps.originChatFor(profileId, id), sessionChatOf(profileId))
      if (!message) return null
      if (newer(message, target.messages.get(message.id))) target.messages.set(message.id, message)
      deps.publish(profileId)
      return message
    },

    /** Received, not handled, not archived; newest first. Empty while not loaded or not this profile's. */
    waiting(profileId: string): UserMessage[] {
      const target = held(profileId)
      return target ? [...target.messages.values()].filter(isWaitingMessage).sort(byNewest) : []
    },

    /** Everything held that is not waiting: received handled or archived, and archived sent. Newest first. */
    settled(profileId: string): UserMessage[] {
      const target = held(profileId)
      return target ? [...target.messages.values()].filter((message) => !isWaitingMessage(message)).sort(byNewest) : []
    },

    get(profileId: string, messageId: string): UserMessage | null {
      return held(profileId)?.messages.get(messageId) ?? null
    },

    /**
     * Step 2: core says a draft was created or changed (socket event), or an
     * action here changed one: the pending list again, `messages:changed`,
     * and `messages:draft-changed` for the chat's card and the follow-up
     * collector. Nothing for a profile not followed or a core without drafts.
     */
    async draftChanged(profileId: string, meta: { draftId: string; sessionId?: string | null; status?: unknown }): Promise<void> {
      const target = state && !state.stopped && state.profileId === profileId ? state : null
      if (!target || !draftsOn(profileId)) return
      await readDrafts(target)
      if (!live(target)) return
      deps.publish(profileId)
      try {
        deps.publishDraftChanged?.({ profileId, draftId: meta.draftId, sessionId: meta.sessionId ?? null, status: draftStatusOf(meta.status) })
      } catch (err) {
        warn('a draft-changed push failed', { error: err instanceof Error ? err.message : String(err) })
      }
    },

    /** Step 2: the pending list again and `messages:changed` (after an action here). */
    async refreshDrafts(profileId: string): Promise<void> {
      const target = state && !state.stopped && state.profileId === profileId ? state : null
      if (!target || !draftsOn(profileId)) return
      await readDrafts(target)
      if (live(target)) deps.publish(profileId)
    },

    /** Step 2: the pending drafts, newest first. Empty while not read, not this profile's, or not offered by its core. */
    drafts(profileId: string): MessageDraft[] {
      const target = state && !state.stopped && state.profileId === profileId ? state : null
      if (!target || !target.drafts || !draftsOn(profileId)) return []
      // The local chat bound to the draft's core session, when there is one (the Inbox's "Open the chat").
      return target.drafts.map((draft) => ({ ...draft, chatId: draft.sessionId && deps.sessionChatFor ? deps.sessionChatFor(profileId, draft.sessionId) : null }))
    },

    /** This account's id on core, once the first read asked. */
    me(profileId: string): string | null {
      return state && state.profileId === profileId ? state.me : null
    },

    /** Tests: whether a profile is followed. */
    activeProfile(): string | null {
      return state && !state.stopped ? state.profileId : null
    }
  }
}

export type MessageSync = ReturnType<typeof createMessageSync>
