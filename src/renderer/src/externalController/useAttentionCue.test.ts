// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_LIVE_SESSIONS, type LiveSession } from '../../../shared/liveSessions'
import type { AttentionChat } from './attentionCue'

const { send, link } = vi.hoisted(() => ({ send: vi.fn(() => true), link: new Set<() => void>() }))
vi.mock('./store', () => ({
  sendToPrimaryController: send,
  onPrimaryControllerChange: (listener: () => void) => {
    link.add(listener)
    return () => link.delete(listener)
  }
}))
vi.mock('../hooks/useChat', () => ({ useChatDetail: () => ({ isFetchedAfterMount: false, data: undefined }) }))
vi.mock('./voiceBridge', async () => {
  const { create } = await import('zustand')
  return { useControllerVoiceStore: create(() => ({ phase: 'idle' })) }
})
vi.mock('./liveFeed', async () => {
  const { create } = await import('zustand')
  return { useLiveFeedStore: create(() => ({ feed: null })) }
})

import { useAttentionCue } from './useAttentionCue'
import { useLiveFeedStore } from './liveFeed'
import { useControllerVoiceStore } from './voiceBridge'

const chats: AttentionChat[] = []
const asking = (chatId: string): LiveSession => ({ chatId, since: 0, activity: 'input', waiting: true, ended: false, telemetry: null })
const feed = (...sessions: LiveSession[]): void => {
  act(() => useLiveFeedStore.setState({ feed: { live: { sessions, plan: null } } as never }))
}
const CUE = { t: 'snd', cue: 'attention' }

let now = 0
beforeEach(() => {
  now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  send.mockClear()
  useLiveFeedStore.setState({ feed: null })
  useControllerVoiceStore.setState({ phase: 'idle' })
})
afterEach(() => vi.restoreAllMocks())

const mount = () => renderHook(() => useAttentionCue(chats, null))

describe('useAttentionCue', () => {
  it('sends one cue for sessions that start within a second, another after it', () => {
    mount()
    feed()
    feed(asking('a'))
    now = 999
    feed(asking('a'), asking('b'))
    expect(send.mock.calls).toEqual([[CUE]])
    now = 1_000
    feed(asking('a'), asking('b'), asking('c'))
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('drops the cue while voice is in use, and does not send it later', () => {
    mount()
    feed()
    useControllerVoiceStore.setState({ phase: 'recording' })
    feed(asking('a'))
    useControllerVoiceStore.setState({ phase: 'idle' })
    feed(asking('a'))
    expect(send).not.toHaveBeenCalled()
  })

  it('waits for the first real snapshot, and starts over for a new primary controller', () => {
    mount()
    act(() => useLiveFeedStore.setState({ feed: { live: EMPTY_LIVE_SESSIONS } as never }))
    feed(asking('a'))
    expect(send).not.toHaveBeenCalled()
    feed(asking('a'), asking('b'))
    expect(send).toHaveBeenCalledTimes(1)
    now = 5_000
    act(() => link.forEach((listener) => listener()))
    feed(asking('a'), asking('b'))
    expect(send).toHaveBeenCalledTimes(1)
    // A controller that went and came back: what started in between is known.
    act(() => useLiveFeedStore.setState({ feed: null }))
    feed(asking('a'), asking('b'), asking('c'))
    expect(send).toHaveBeenCalledTimes(1)
  })
})
