import { describe, expect, it, vi } from 'vitest'
import type { ControllerOutput } from '../../../shared/externalController/protocol'
import { createPublisher, derive, listWindow, type PublisherInput } from './publisher'
import type { QuickNavItem } from './quickNavModel'
import { levelFromRms, pcmRms } from './voiceBridge'

const item = (id: string, state: QuickNavItem['state'] = 'idle', sub = 'Idle'): QuickNavItem => ({ id, title: `Title ${id}`, state, sub })
const recent = Array.from({ length: 8 }, (_, i) => item(`c${i}`))

function input(over: Partial<PublisherInput> = {}): PublisherInput {
  return {
    quickNav: { open: false, column: 'recent', index: 0 },
    columns: { recent, tasks: [item('t1', 'held', 'Blocked')] },
    voice: { phase: 'idle', secs: 0, level: 0, notice: null },
    session: { title: 'Refactor auth', state: 'running', sub: 'Running' },
    scrollContext: false,
    scrollPosition: null,
    ...over
  }
}

describe('derive', () => {
  it('idle: the open session title on eye 1, its status on eye 2', () => {
    expect(derive(input())).toEqual({
      mode: 'idle',
      screens: [
        { t: 'scr', eye: 1, kind: 'text', title: 'Refactor auth' },
        { t: 'scr', eye: 2, kind: 'status', title: 'Refactor auth', sub: 'Running', state: 'running' }
      ],
      scroll: false
    })
  })

  it('idle with no session open: "Cinna"; a notice takes eye 2', () => {
    expect(derive(input({ session: null })).screens).toEqual([
      { t: 'scr', eye: 1, kind: 'text', title: 'Cinna' },
      { t: 'scr', eye: 2, kind: 'text', title: 'No session' }
    ])
    expect(derive(input({ voice: { phase: 'idle', secs: 0, level: 0, notice: 'Voice unavailable' } })).screens[1])
      .toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Voice unavailable' })
  })

  it('Quick Navigation: the column as a list of at most 5 around the focus, the focused item on eye 2', () => {
    const state = derive(input({ quickNav: { open: true, column: 'recent', index: 6 } }))
    expect(state.mode).toBe('quicknav')
    expect(state.screens[0]).toEqual({ t: 'scr', eye: 1, kind: 'list', title: 'Recent', items: ['Title c3', 'Title c4', 'Title c5', 'Title c6', 'Title c7'], sel: 3 })
    expect(state.screens[1]).toEqual({ t: 'scr', eye: 2, kind: 'status', title: 'Title c6', sub: 'Idle', state: 'idle' })
    const tasks = derive(input({ quickNav: { open: true, column: 'tasks', index: 0 } }))
    expect(tasks.screens).toEqual([
      { t: 'scr', eye: 1, kind: 'list', title: 'Tasks', items: ['Title t1'], sel: 0 },
      { t: 'scr', eye: 2, kind: 'status', title: 'Title t1', sub: 'Blocked', state: 'held' }
    ])
  })

  it('Quick Navigation on an empty column: an empty list without sel, and a quiet line', () => {
    const state = derive(input({ columns: { recent: [], tasks: [] }, quickNav: { open: true, column: 'recent', index: 0 } }))
    expect(state.screens).toEqual([
      { t: 'scr', eye: 1, kind: 'list', title: 'Recent', items: [] },
      { t: 'scr', eye: 2, kind: 'text', title: 'No sessions' }
    ])
  })

  it('recording: seconds and level on eye 1, "Listening" on eye 2; sending: "Sending"', () => {
    expect(derive(input({ voice: { phase: 'recording', secs: 4, level: 0.4, notice: null } }))).toEqual({
      mode: 'recording',
      screens: [{ t: 'scr', eye: 1, kind: 'rec', secs: 4, level: 0.4 }, { t: 'scr', eye: 2, kind: 'text', title: 'Listening' }],
      scroll: false
    })
    const sending = derive(input({ voice: { phase: 'sending', secs: 4, level: 0.4, notice: null } }))
    expect(sending.mode).toBe('sending')
    expect(sending.screens[1]).toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Sending' })
    expect(derive(input({ voice: { phase: 'idle', secs: 0, level: 0, notice: 'Sent' } })).screens[1])
      .toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Sent' })
  })
})

describe('derive: the scroll context', () => {
  it('wants the scroll stream exactly in the scroll context, in every voice phase', () => {
    expect(derive(input()).scroll).toBe(false)
    expect(derive(input({ scrollContext: true })).scroll).toBe(true)
    expect(derive(input({ scrollContext: true, voice: { phase: 'recording', secs: 1, level: 0, notice: null } })).scroll).toBe(true)
    expect(derive(input({ scrollContext: true, voice: { phase: 'sending', secs: 1, level: 0, notice: null } })).scroll).toBe(true)
  })

  it('while scrolling, eye 2 is the position gauge with the session’s status', () => {
    expect(derive(input({ scrollContext: true, scrollPosition: 37 })).screens).toEqual([
      { t: 'scr', eye: 1, kind: 'text', title: 'Refactor auth' },
      { t: 'scr', eye: 2, kind: 'status', title: 'Refactor auth', sub: 'Running', value: 37, unit: '%', state: 'running' }
    ])
  })

  it('a voice screen and a notice outrank the gauge', () => {
    const scrolling = { scrollContext: true, scrollPosition: 37 }
    expect(derive(input({ ...scrolling, voice: { phase: 'recording', secs: 2, level: 0, notice: null } })).screens[1])
      .toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Listening' })
    expect(derive(input({ ...scrolling, voice: { phase: 'sending', secs: 2, level: 0, notice: null } })).screens[1])
      .toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Sending' })
    expect(derive(input({ ...scrolling, voice: { phase: 'idle', secs: 0, level: 0, notice: 'Sent' } })).screens[1])
      .toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Sent' })
  })
})

describe('listWindow', () => {
  it('keeps the focus inside a window of 5, clamped to the ends', () => {
    expect(listWindow(3, 2)).toEqual({ start: 0, end: 3 })
    expect(listWindow(8, 0)).toEqual({ start: 0, end: 5 })
    expect(listWindow(8, 4)).toEqual({ start: 2, end: 7 })
    expect(listWindow(8, 7)).toEqual({ start: 3, end: 8 })
  })
})

describe('createPublisher', () => {
  it('sends only what changed, mode first', () => {
    const sent: ControllerOutput[] = []
    const publisher = createPublisher((out) => { sent.push(out); return true })
    const idle = derive(input())
    publisher.publish(idle)
    expect(sent.map((o) => o.t)).toEqual(['mode', 'scr', 'scr'])
    publisher.publish(derive(input()))
    expect(sent).toHaveLength(3)
    publisher.publish(derive(input({ session: { title: 'Refactor auth', state: 'idle', sub: 'Idle' } })))
    expect(sent.slice(3)).toEqual([{ t: 'scr', eye: 2, kind: 'status', title: 'Refactor auth', sub: 'Idle', state: 'idle' }])
  })

  it('after a fresh session sent everything, nothing goes again; after reset, everything does', () => {
    const send = vi.fn(() => true)
    const publisher = createPublisher(send)
    const state = derive(input())
    publisher.markSent(state)
    publisher.publish(state)
    expect(send).not.toHaveBeenCalled()
    publisher.reset()
    publisher.publish(state)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('scroll on and off go out on a change of context, only to a primary that can scroll', () => {
    const sent: ControllerOutput[] = []
    let canScroll = true
    const publisher = createPublisher((out) => { sent.push(out); return true }, () => canScroll)
    publisher.publish(derive(input()))
    expect(sent.filter((o) => o.t === 'scroll')).toEqual([{ t: 'scroll', on: false }])
    publisher.publish(derive(input({ scrollContext: true })))
    publisher.publish(derive(input({ scrollContext: true })))
    publisher.publish(derive(input()))
    expect(sent.filter((o) => o.t === 'scroll')).toEqual([{ t: 'scroll', on: false }, { t: 'scroll', on: true }, { t: 'scroll', on: false }])
    canScroll = false
    publisher.publish(derive(input({ scrollContext: true })))
    expect(sent.filter((o) => o.t === 'scroll')).toHaveLength(3)
  })

  it('a fresh session’s scroll on is not repeated; after reset (a new primary) it is', () => {
    const send = vi.fn((_out: ControllerOutput) => true)
    const publisher = createPublisher(send, () => true)
    const state = derive(input({ scrollContext: true }))
    publisher.markSent(state)
    publisher.publish(state)
    expect(send).not.toHaveBeenCalled()
    publisher.reset()
    publisher.publish(state)
    expect(send.mock.calls.map(([o]) => o).filter((o) => o.t === 'scroll')).toEqual([{ t: 'scroll', on: true }])
  })

  it('a controller without the stream never hears of it', () => {
    const send = vi.fn((_out: ControllerOutput) => true)
    const publisher = createPublisher(send)
    publisher.publish(derive(input({ scrollContext: true })))
    publisher.publish(derive(input()))
    expect(send.mock.calls.map(([o]) => o.t)).not.toContain('scroll')
  })

  it('retries what did not go out (no live primary)', () => {
    let live = false
    const send = vi.fn(() => live)
    const publisher = createPublisher(send)
    publisher.publish(derive(input()))
    live = true
    publisher.publish(derive(input()))
    expect(send).toHaveBeenCalledTimes(6)
  })
})

describe('recording level', () => {
  it('RMS of s16le PCM, scaled to 0–1', () => {
    const pcm = new Uint8Array(8)
    const view = new DataView(pcm.buffer)
    for (let i = 0; i < 4; i++) view.setInt16(i * 2, i % 2 ? -8192 : 8192, true)
    expect(pcmRms(pcm)).toBeCloseTo(0.25)
    expect(levelFromRms(0.1)).toBe(0.4)
    expect(levelFromRms(0.5)).toBe(1)
    expect(pcmRms(new Uint8Array(0))).toBe(0)
  })
})
