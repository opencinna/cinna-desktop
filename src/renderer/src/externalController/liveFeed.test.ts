import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveSession, LiveSessionsSnapshot } from '../../../shared/liveSessions'
import { buildLiveView } from './liveEyes'
import { CLOCK_MS, LiveSessionsFeed, PLAN_AFTER_TURN_MS, PLAN_REFRESH_MS, useLiveFeedStore, useLiveSessions, usePlanRefresh } from './liveFeed'

const snapshot = (...ids: string[]): LiveSessionsSnapshot => ({
  sessions: ids.map((chatId) => ({ chatId, since: 1, activity: 'work', waiting: false, ended: false, telemetry: null })),
  plan: null
})
const get = vi.fn<() => Promise<LiveSessionsSnapshot>>()
const refreshPlan = vi.fn<() => Promise<void>>()
let push: ((s: LiveSessionsSnapshot) => void) | null = null
beforeEach(() => {
  get.mockReset()
  refreshPlan.mockReset().mockResolvedValue(undefined)
  ;(window as unknown as { api: unknown }).api = {
    liveSessions: {
      get,
      refreshPlan,
      onChanged: (handler: typeof push) => {
        push = handler
        return () => { push = null }
      }
    }
  }
})

describe('useLiveSessions', () => {
  function run() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element => createElement(QueryClientProvider, { client }, children)
    return renderHook(() => useLiveSessions(), { wrapper })
  }
  const ids = (s: LiveSessionsSnapshot): string[] => s.sessions.map((x) => x.chatId)

  it('reads once, then follows the push', async () => {
    get.mockResolvedValue(snapshot('a'))
    const { result, unmount } = run()
    expect(ids(result.current)).toEqual([])
    await waitFor(() => expect(ids(result.current)).toEqual(['a']))
    act(() => push!(snapshot('a', 'b')))
    await waitFor(() => expect(ids(result.current)).toEqual(['a', 'b']))
    expect(get).toHaveBeenCalledTimes(1)
    unmount()
    expect(push).toBeNull()
  })

  it('a push newer than the read in flight wins', async () => {
    let answer!: (s: LiveSessionsSnapshot) => void
    get.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const { result } = run()
    await waitFor(() => expect(get).toHaveBeenCalled())
    act(() => push!(snapshot('new')))
    await act(async () => {
      answer(snapshot('old'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(ids(result.current)).toEqual(['new'])
  })
})

describe('usePlanRefresh', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const telemetry = (engine: 'claude' | 'codex'): LiveSession['telemetry'] =>
    ({ engine, auth: 'subscription', model: null, context: { used: 0, size: 0, sizeAuthoritative: false } })
  const of = (over: Partial<LiveSession>): LiveSessionsSnapshot => ({ ...snapshot(), sessions: [{ ...snapshot('a').sessions[0], ...over }] })
  const run = (live: LiveSessionsSnapshot) => renderHook((s: LiveSessionsSnapshot) => usePlanRefresh(s), { initialProps: live })

  it('on connect, then every 5 min only while a Claude session is live', () => {
    const { rerender, unmount } = run(of({ telemetry: telemetry('claude') }))
    expect(refreshPlan).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(PLAN_REFRESH_MS * 2)
    expect(refreshPlan).toHaveBeenCalledTimes(3)
    rerender(of({ telemetry: telemetry('codex') }))
    vi.advanceTimersByTime(PLAN_REFRESH_MS * 2)
    expect(refreshPlan).toHaveBeenCalledTimes(3)
    unmount()
    vi.advanceTimersByTime(PLAN_REFRESH_MS * 2)
    expect(refreshPlan).toHaveBeenCalledTimes(3)
  })

  it('once, a while after a turn ends, whether it ends in the list or just goes', () => {
    const { rerender } = run(of({}))
    refreshPlan.mockClear()
    rerender(of({ activity: 'typing' }))
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS)
    expect(refreshPlan).not.toHaveBeenCalled()
    rerender(of({ ended: true, activity: 'done' }))
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS - 1)
    expect(refreshPlan).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(refreshPlan).toHaveBeenCalledTimes(1)
    rerender(snapshot())
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS)
    expect(refreshPlan).toHaveBeenCalledTimes(1)
    rerender(of({}))
    rerender(snapshot())
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS)
    expect(refreshPlan).toHaveBeenCalledTimes(2)
  })

  it('the wait is cancelled when a session starts working again, or on unmount', () => {
    const { rerender, unmount } = run(of({}))
    refreshPlan.mockClear()
    rerender(snapshot())
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS - 1)
    rerender(of({}))
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS)
    expect(refreshPlan).not.toHaveBeenCalled()
    rerender(snapshot())
    unmount()
    vi.advanceTimersByTime(PLAN_AFTER_TURN_MS)
    expect(refreshPlan).not.toHaveBeenCalled()
  })

  it('a failure is quiet', async () => {
    refreshPlan.mockRejectedValue(new Error('no'))
    run(snapshot())
    await vi.advanceTimersByTimeAsync(0)
    expect(refreshPlan).toHaveBeenCalled()
  })
})

describe('LiveSessionsFeed: the agent statuses', () => {
  const list = vi.fn<() => Promise<unknown>>()
  beforeEach(() => {
    list.mockReset()
    get.mockResolvedValue(snapshot())
    Object.assign((window as unknown as { api: object }).api, {
      agents: { list: async () => [], onRemoteSyncComplete: () => () => {}, onReadinessChanged: () => () => {} },
      agentStatus: { list }
    })
  })
  function run() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(createElement(QueryClientProvider, { client }, createElement(LiveSessionsFeed)))
    return { client, unmount: view.unmount }
  }
  const feed = () => useLiveFeedStore.getState().feed!
  const settled = (client: QueryClient) =>
    waitFor(() => expect(client.getQueryState(['agent-status'])?.status).not.toBe('pending'))

  it('undefined while loading, then the rows', async () => {
    let answer!: (result: unknown) => void
    list.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const { unmount } = run()
    expect(feed().statuses).toBeUndefined()
    await act(async () => { answer({ success: true, items: [] }) })
    await waitFor(() => expect(feed().statuses).toEqual([]))
    expect(feed().statusesPartial).toBe(false)
    unmount()
  })

  it('undefined when the read failed with nothing to show', async () => {
    list.mockResolvedValue({ success: false, code: 'unknown', error: 'no' })
    const { client, unmount } = run()
    await settled(client)
    expect(feed().statuses).toBeUndefined()
    unmount()
  })

  it('the clock alone moves `now` on', async () => {
    vi.useFakeTimers()
    try {
      list.mockResolvedValue({ success: true, items: [] })
      const { unmount } = run()
      await act(() => vi.advanceTimersByTimeAsync(0))
      const before = feed().now
      await act(() => vi.advanceTimersByTimeAsync(CLOCK_MS))
      expect(feed().now - before).toBeGreaterThanOrEqual(CLOCK_MS)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a muted agent’s error reaches eye 1 like any other, open or not', async () => {
    const items = [{ agentId: 'a', name: 'A', severity: 'error' }]
    list.mockResolvedValue({ success: true, items, mutedAgentIds: ['a'] })
    const { unmount } = run()
    await waitFor(() => expect(feed().statuses).toEqual(items))
    const chats = [{ id: 'c', title: 'C', agentId: 'a', updatedAt: new Date(0) }]
    for (const openChatId of [null, 'c']) {
      const { gauge } = buildLiveView({ ...feed(), chats, openChatId, shownChatId: openChatId })
      expect(gauge).toMatchObject({ act: 'status', sev: 'error', title: 'A' })
    }
    unmount()
  })

  it('a partial failure is said, with the rows it has', async () => {
    list.mockResolvedValue({ success: true, items: [], remoteError: { code: 'remote_unreachable', message: 'no' } })
    const { unmount } = run()
    await waitFor(() => expect(feed().statusesPartial).toBe(true))
    expect(feed().statuses).toEqual([])
    unmount()
  })
})
