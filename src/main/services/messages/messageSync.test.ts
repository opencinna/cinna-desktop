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
