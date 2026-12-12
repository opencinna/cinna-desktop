import { describe, expect, it, vi } from 'vitest'
import { createMessageSync, EPOCH_CURSOR, MESSAGE_PAGE_LIMIT, MESSAGE_POLL_MS, type MessageListQuery, type MessageSyncDeps } from './messageSync'

const ME = 'me-1'

function raw(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    thread_id: `t-${id}`,
    reply_to: null,
    sender: { id: 'ann', name: 'Ann Lee', email: 'ann@x.com' },
    recipient: { id: ME, name: 'Me', email: 'me@x.com' },
    title: `Title ${id}`,
    summary: `Summary ${id}`,
    files: [],
    created_at: '2026-12-11T10:00:00Z',
    updated_at: '2026-12-11T10:00:00Z',
    read_at: null,
    handled_at: null,
    archived: false,
    ...over
  }
}

function setup(overrides: Partial<MessageSyncDeps> = {}) {
  const boxes: Record<string, ReturnType<typeof raw>[]> = { inbox: [], archived: [] }
  const deltas: Record<string, ReturnType<typeof raw>[]> = { inbox: [], archived: [] }
  const queries: MessageListQuery[] = []
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  let supported = true
  let liveSocket = false
  const want = vi.fn()
  const publish = vi.fn()
  const onNewWaiting = vi.fn()
  const deps: MessageSyncDeps = {
    list: vi.fn(async (_profile, query: MessageListQuery) => {
      queries.push(query)
      if (query.box === 'sent') return { data: [], count: 0 }
      if (query.updatedSince) {
        const data = deltas[query.box]
        deltas[query.box] = []
        return { data, count: data.length }
      }
      const all = boxes[query.box]
      const page = all.slice(query.skip ?? 0, (query.skip ?? 0) + query.limit)
      return { data: page, count: all.length }
    }),
    me: vi.fn(async () => ME),
    supported: () => supported,
    events: { want, isLive: () => liveSocket },
    originChatFor: (_profile, id) => (id === 't-reply' ? 'chat-origin' : null),
    publish,
    onNewWaiting,
    setInterval: (fn, ms) => {
      const timer = { fn, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearInterval: (handle) => {
      ;(handle as { cleared: boolean }).cleared = true
    },
    ...overrides
  }
  const sync = createMessageSync(deps)
  const tick = async () => {
    for (const timer of timers.filter((t) => !t.cleared && t.ms === MESSAGE_POLL_MS)) timer.fn()
    await flush()
  }
  return {
    sync, deps, boxes, deltas, queries, want, publish, onNewWaiting, timers, tick,
    setSupported: (on: boolean) => { supported = on },
    setLive: (on: boolean) => { liveSocket = on }
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('messageSync', () => {
  it('reads both boxes in full first (skip/limit, no cursor), then deltas per box from the largest (updated_at, id), never with skip', async () => {
    const t = setup()
    t.boxes.inbox = Array.from({ length: MESSAGE_PAGE_LIMIT + 1 }, (_, i) => raw(`m${String(i).padStart(3, '0')}`, {
      updated_at: i === 7 ? '2026-12-11T12:00:00Z' : '2026-12-11T10:00:00Z'
    }))
    t.boxes.archived = [raw('a1', { archived: true, updated_at: '2026-12-11T11:00:00Z' }), raw('a2', { archived: true, updated_at: '2026-12-11T11:00:00Z' })]
    t.sync.follow('p1')
    await flush()
    const full = t.queries.splice(0)
    expect(full.map((q) => [q.box, q.skip, q.updatedSince])).toEqual([
      ['inbox', 0, undefined], ['inbox', MESSAGE_PAGE_LIMIT, undefined], ['archived', 0, undefined]
    ])
    expect(t.sync.waiting('p1')).toHaveLength(MESSAGE_PAGE_LIMIT + 1)
    expect(t.publish).toHaveBeenCalledWith('p1')

    await t.sync.refresh('p1')
    const delta = t.queries.splice(0)
    expect(delta).toEqual([
      { box: 'inbox', updatedSince: '2026-12-11T12:00:00Z', updatedSinceId: 'm007', limit: MESSAGE_PAGE_LIMIT },
      // A tie on updated_at: the larger id.
      { box: 'archived', updatedSince: '2026-12-11T11:00:00Z', updatedSinceId: 'a2', limit: MESSAGE_PAGE_LIMIT }
    ])
    expect(delta.every((q) => q.skip === undefined)).toBe(true)
  })

  it('asks a delta of an empty box from the epoch, and moves the cursor with what the delta brought', async () => {
    const t = setup()
    t.sync.follow('p1')
    await flush()
    t.queries.splice(0)
    t.deltas.inbox = [raw('n1', { updated_at: '2026-12-11T13:00:00Z' })]
    await t.sync.received('p1')
    expect(t.queries.splice(0).map((q) => [q.box, q.updatedSince, q.updatedSinceId])).toEqual([
      ['inbox', EPOCH_CURSOR, undefined], ['archived', EPOCH_CURSOR, undefined]
    ])
    await t.sync.refresh('p1')
    expect(t.queries.splice(0)[0]).toMatchObject({ box: 'inbox', updatedSince: '2026-12-11T13:00:00Z', updatedSinceId: 'n1' })
  })

  it('keeps both cursors and the messages when the archived read of a delta fails', async () => {
    const t = setup({ warn: () => {} })
    t.sync.follow('p1')
    await flush()
    t.deltas.inbox = [raw('n1', { updated_at: '2026-12-11T13:00:00Z' })]
    const list = t.deps.list as ReturnType<typeof vi.fn>
    const real = list.getMockImplementation()! as (profile: string, query: MessageListQuery) => Promise<unknown>
    let failArchived = true
    list.mockImplementation(async (profile: string, query: MessageListQuery) => {
      if (failArchived && query.box === 'archived' && query.updatedSince) throw new Error('boom')
      return real(profile, query)
    })
    await t.sync.refresh('p1')
    expect(t.sync.waiting('p1')).toEqual([])
    // The inbox delta is gone from the fake after one read; the retry must not need it from the cursor.
    t.deltas.inbox = [raw('n1', { updated_at: '2026-12-11T13:00:00Z' })]
    failArchived = false
    t.queries.splice(0)
    await t.sync.refresh('p1')
    expect(t.queries[0]).toMatchObject({ box: 'inbox', updatedSince: EPOCH_CURSOR })
    expect(t.sync.waiting('p1').map((m) => m.id)).toEqual(['n1'])
  })

  it('merges a message that moved to the archived box, and reads the full list again on user_message_updated (deletions)', async () => {
    const t = setup()
    t.boxes.inbox = [raw('m1'), raw('m2')]
    t.sync.follow('p1')
    await flush()
    t.deltas.archived = [raw('m1', { archived: true, updated_at: '2026-12-11T11:00:00Z' })]
    await t.sync.refresh('p1')
    expect(t.sync.waiting('p1').map((m) => m.id)).toEqual(['m2'])
    expect(t.sync.settled('p1').map((m) => m.id)).toEqual(['m1'])

    // m2 deleted on the web: not in any delta, gone after the full list.
    t.boxes.inbox = []
    t.boxes.archived = [raw('m1', { archived: true, updated_at: '2026-12-11T11:00:00Z' })]
    t.queries.splice(0)
    await t.sync.updated('p1')
    expect(t.queries.every((q) => q.updatedSince === undefined)).toBe(true)
    expect(t.sync.waiting('p1')).toEqual([])
  })

  it('tells who is new only after the first read, and never for archived (muted) arrivals', async () => {
    const t = setup()
    t.boxes.inbox = [raw('old')]
    t.sync.follow('p1')
    await flush()
    expect(t.onNewWaiting).not.toHaveBeenCalled()
    t.deltas.inbox = [raw('new', { updated_at: '2026-12-11T12:00:00Z' })]
    t.deltas.archived = [raw('muted', { archived: true, updated_at: '2026-12-11T12:00:00Z' })]
    await t.sync.received('p1')
    expect(t.onNewWaiting).toHaveBeenCalledTimes(1)
    expect(t.onNewWaiting.mock.calls[0][1].map((m: { id: string }) => m.id)).toEqual(['new'])
  })

  it('polls only while the socket is not live, and holds a standing messages want', async () => {
    const t = setup()
    t.sync.follow('p1')
    await flush()
    expect(t.want).toHaveBeenCalledWith('p1', true, 'messages')
    t.queries.splice(0)
    t.setLive(true)
    await t.tick()
    expect(t.queries).toEqual([])
    t.setLive(false)
    await t.tick()
    expect(t.queries.map((q) => q.box)).toEqual(['inbox', 'archived'])
  })

  it('stops when the core no longer carries messages, and starts nothing for one that does not', async () => {
    const t = setup()
    t.setSupported(false)
    t.sync.follow('p1')
    await flush()
    expect(t.deps.list).not.toHaveBeenCalled()
    expect(t.want).not.toHaveBeenCalled()
    expect(t.timers).toHaveLength(0)

    t.setSupported(true)
    t.sync.follow('p1')
    await flush()
    t.setSupported(false)
    t.sync.follow('p1')
    expect(t.want).toHaveBeenLastCalledWith('p1', false, 'messages')
    expect(t.timers[0].cleared).toBe(true)
    expect(t.sync.waiting('p1')).toEqual([])
    t.queries.splice(0)
    await t.tick()
    await t.sync.refresh('p1')
    expect(t.queries).toEqual([])
  })

  it('reads direction from the account id and links a reply to the chat it was sent from', async () => {
    const t = setup()
    t.boxes.inbox = [raw('r1', { thread_id: 't-reply', reply_to: 'orig' })]
    t.boxes.archived = [raw('s1', { archived: true, sender: { id: ME, name: 'Me', email: 'me@x.com' }, recipient: null })]
    t.sync.follow('p1')
    await flush()
    expect(t.sync.get('p1', 'r1')).toMatchObject({ direction: 'received', originChatId: 'chat-origin' })
    expect(t.sync.get('p1', 's1')).toMatchObject({ direction: 'sent', recipient: null })
  })

  it('step 2: links a sent message and a received reply to the chat bound to their core session, never a plain received one', async () => {
    const sessions: Record<string, string> = { 'sess-sent': 'chat-drafted', 'sess-reply': 'chat-asked', 'sess-foreign': 'chat-foreign' }
    const t = setup({ sessionChatFor: (_profile, session) => sessions[session] ?? null })
    t.boxes.inbox = [
      raw('r1', { thread_id: 't-reply', reply_to: 'orig', reply_to_origin_session_id: 'sess-reply' }),
      raw('r2', { thread_id: 't-reply', reply_to: 'orig', reply_to_origin_session_id: 'sess-none' }),
      // Not a reply: a session named on it is never the reader's chat.
      raw('m1', { origin_session_id: 'sess-foreign', reply_to_origin_session_id: 'sess-foreign' })
    ]
    t.boxes.archived = [raw('s1', { archived: true, sender: { id: ME, name: 'Me', email: 'me@x.com' }, origin_session_id: 'sess-sent' })]
    t.sync.follow('p1')
    await flush()
    expect(t.sync.get('p1', 's1')).toMatchObject({ direction: 'sent', originChatId: 'chat-drafted' })
    expect(t.sync.get('p1', 'r1')).toMatchObject({ direction: 'received', originChatId: 'chat-asked' })
    // No local chat for that session: the local origin answer (step 1's) stands.
    expect(t.sync.get('p1', 'r2')).toMatchObject({ originChatId: 'chat-origin' })
    expect(t.sync.get('p1', 'm1')).toMatchObject({ originChatId: null })
  })

  it('step 1 (no session lookup): core’s session fields are ignored', async () => {
    const t = setup()
    t.boxes.archived = [raw('s1', { archived: true, sender: { id: ME, name: 'Me', email: 'me@x.com' }, origin_session_id: 'sess-sent' })]
    t.sync.follow('p1')
    await flush()
    expect(t.sync.get('p1', 's1')).toMatchObject({ originChatId: null })
  })

  it('keeps what it held when a read fails, and a local change is held at once', async () => {
    const t = setup()
    t.boxes.inbox = [raw('m1')]
    t.sync.follow('p1')
    await flush()
    ;(t.deps.list as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('offline'))
    await t.sync.refresh('p1')
    expect(t.sync.waiting('p1').map((m) => m.id)).toEqual(['m1'])
    t.sync.apply('p1', raw('m1', { handled_at: '2026-12-11T12:00:00Z', updated_at: '2026-12-11T12:00:00Z' }))
    expect(t.sync.waiting('p1')).toEqual([])
  })
})

function rawDraft(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    status: 'pending',
    source: 'agent',
    agent: { id: 'ag1', name: 'Researcher' },
    session_id: 'sess-1',
    source_label: 'Researcher',
    to: 'Ann',
    recipient: { id: 'ann', name: 'Ann Lee', email: 'ann@x.com' },
    recipient_state: 'resolved',
    reply_to: null,
    title: `Draft ${id}`,
    call_title: `Draft ${id}`,
    summary: 'S',
    files: [],
    edited: false,
    message_id: null,
    agent_message_id: null,
    created_at: '2026-12-11T10:00:00Z',
    updated_at: '2026-12-11T10:00:00Z',
    expires_at: '2026-12-18T10:00:00Z',
    ...over
  }
}

function draftsSetup(level: { value: number }, overrides: Partial<MessageSyncDeps> = {}) {
  let pending: unknown[] = []
  const listDrafts = vi.fn(async () => ({ data: pending, count: pending.length }))
  const publishDraftChanged = vi.fn()
  const readDraft = vi.fn(async (_profileId: string, _id: string): Promise<unknown> => ({}))
  const t = setup({ draftsSupported: () => level.value >= 2, listDrafts, readDraft, publishDraftChanged, ...overrides })
  return { ...t, listDrafts, readDraft, publishDraftChanged, setPending: (next: unknown[]) => { pending = next } }
}

describe('messageSync drafts (step 2)', () => {
  it('never asks for drafts while core is at level 1, and holds none', async () => {
    const t = draftsSetup({ value: 1 })
    t.setPending([rawDraft('d1')])
    t.sync.follow('p1')
    await flush()
    await t.sync.refresh('p1')
    await t.sync.updated('p1')
    await t.sync.draftChanged('p1', { draftId: 'd1', sessionId: 's', status: 'pending' })
    await t.sync.refreshDrafts('p1')
    expect(t.listDrafts).not.toHaveBeenCalled()
    expect(t.publishDraftChanged).not.toHaveBeenCalled()
    expect(t.sync.drafts('p1')).toEqual([])
  })

  it('names the local chat bound to a draft’s core session (chatId), null when none', async () => {
    const t = draftsSetup({ value: 2 }, { sessionChatFor: (_profileId: string, session: string) => (session === 'sess-1' ? 'chat-1' : null) })
    t.setPending([rawDraft('d1'), rawDraft('d2', { session_id: 'other' })])
    t.sync.follow('p1')
    await flush()
    expect(Object.fromEntries(t.sync.drafts('p1').map((d) => [d.id, d.chatId]))).toEqual({ d1: 'chat-1', d2: null })
  })

  it('reads the pending list on the full read and every delta at level 2, newest first, and publishes when it changed', async () => {
    const t = draftsSetup({ value: 2 })
    t.setPending([rawDraft('d1'), rawDraft('d2', { created_at: '2026-12-11T11:00:00Z' }), rawDraft('gone', { status: 'sent' }), { id: 'bad' }])
    t.sync.follow('p1')
    await flush()
    expect(t.listDrafts).toHaveBeenCalledTimes(1)
    expect(t.sync.drafts('p1').map((d) => d.id)).toEqual(['d2', 'd1'])
    expect(t.sync.drafts('p1')[0]).toMatchObject({ sourceLabel: 'Researcher', sessionId: 'sess-1', recipientState: 'resolved', recipient: { id: 'ann', fullName: 'Ann Lee' } })

    // A delta with no message change: drafts unchanged → no publish; changed → publish.
    t.publish.mockClear()
    await t.sync.refresh('p1')
    expect(t.listDrafts).toHaveBeenCalledTimes(2)
    expect(t.publish).not.toHaveBeenCalled()
    t.setPending([rawDraft('d1')])
    await t.sync.refresh('p1')
    expect(t.publish).toHaveBeenCalledWith('p1')
    expect(t.sync.drafts('p1').map((d) => d.id)).toEqual(['d1'])
  })

  it('keeps the drafts it held when the drafts read fails, and messages are read regardless', async () => {
    const t = draftsSetup({ value: 2 }, { warn: () => {} })
    t.setPending([rawDraft('d1')])
    t.boxes.inbox = [raw('m1')]
    t.sync.follow('p1')
    await flush()
    t.listDrafts.mockRejectedValueOnce(new Error('offline'))
    t.deltas.inbox = [raw('m2', { updated_at: '2026-12-11T12:00:00Z' })]
    await t.sync.refresh('p1')
    expect(t.sync.drafts('p1').map((d) => d.id)).toEqual(['d1'])
    expect(t.sync.waiting('p1').map((m) => m.id).sort()).toEqual(['m1', 'm2'])
  })

  it('draftChanged reads the list again, publishes messages:changed and pushes messages:draft-changed', async () => {
    const t = draftsSetup({ value: 2 })
    t.sync.follow('p1')
    await flush()
    t.publish.mockClear()
    t.setPending([rawDraft('d9')])
    await t.sync.draftChanged('p1', { draftId: 'd9', sessionId: 'sess-1', status: 'pending' })
    expect(t.sync.drafts('p1').map((d) => d.id)).toEqual(['d9'])
    expect(t.publish).toHaveBeenCalledWith('p1')
    expect(t.publishDraftChanged).toHaveBeenCalledWith({ profileId: 'p1', draftId: 'd9', sessionId: 'sess-1', status: 'pending' })
    await t.sync.draftChanged('p1', { draftId: 'd9', sessionId: null, status: 'weird' })
    expect(t.publishDraftChanged).toHaveBeenLastCalledWith({ profileId: 'p1', draftId: 'd9', sessionId: null, status: null })
    // Another profile's event: nothing.
    t.listDrafts.mockClear()
    await t.sync.draftChanged('p2', { draftId: 'd9', sessionId: null, status: 'sent' })
    expect(t.listDrafts).not.toHaveBeenCalled()
  })

  it('pushes draft-changed for a held draft that left the pending list unseen, once its own status is final', async () => {
    const t = draftsSetup({ value: 2 })
    t.setPending([rawDraft('d1'), rawDraft('d2', { session_id: null }), rawDraft('d3')])
    t.sync.follow('p1')
    await flush()
    // The first read held nothing: nothing was read or pushed.
    expect(t.readDraft).not.toHaveBeenCalled()
    expect(t.publishDraftChanged).not.toHaveBeenCalled()
    t.readDraft.mockImplementation(async (_p, id) => (id === 'd1' ? rawDraft('d1', { status: 'sent' }) : rawDraft('d3')))
    t.setPending([])
    await t.sync.refresh('p1')
    expect(t.readDraft).toHaveBeenCalledTimes(2)
    expect(t.publishDraftChanged).toHaveBeenCalledTimes(1)
    expect(t.publishDraftChanged).toHaveBeenCalledWith({ profileId: 'p1', draftId: 'd1', sessionId: 'sess-1', status: 'sent' })
  })

  it('does not treat a failed drafts read, or a failed draft read, as a vanish', async () => {
    const t = draftsSetup({ value: 2 }, { warn: () => {} })
    t.setPending([rawDraft('d1')])
    t.sync.follow('p1')
    await flush()
    t.listDrafts.mockRejectedValueOnce(new Error('offline'))
    await t.sync.refresh('p1')
    expect(t.readDraft).not.toHaveBeenCalled()
    t.readDraft.mockRejectedValueOnce(new Error('offline'))
    t.setPending([])
    await t.sync.refresh('p1')
    expect(t.publishDraftChanged).not.toHaveBeenCalled()
  })

  it('drops the drafts when core stops offering them', async () => {
    const level = { value: 2 }
    const t = draftsSetup(level)
    t.setPending([rawDraft('d1')])
    t.sync.follow('p1')
    await flush()
    expect(t.sync.drafts('p1')).toHaveLength(1)
    level.value = 1
    expect(t.sync.drafts('p1')).toEqual([])
  })
})

describe('messageSync drafts when core’s level changes under a followed profile', () => {
  it('reads the drafts at once when the level rises to 2, and drops them (publishing) when it falls', async () => {
    const level = { value: 1 }
    const t = draftsSetup(level)
    t.setPending([rawDraft('d1')])
    t.sync.follow('p1')
    await flush()
    expect(t.listDrafts).not.toHaveBeenCalled()
    level.value = 2
    t.sync.follow('p1')
    await flush()
    expect(t.listDrafts).toHaveBeenCalledTimes(1)
    expect(t.sync.drafts('p1').map((d) => d.id)).toEqual(['d1'])
    t.publish.mockClear()
    level.value = 1
    t.sync.follow('p1')
    expect(t.publish).toHaveBeenCalledWith('p1')
    expect(t.sync.drafts('p1')).toEqual([])
  })
})
