import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { V1_SCREEN_KINDS, type ControllerOutput, type ScreenMessage } from '../../../shared/externalController/protocol'
import { createPublisher, derive, listWindow, type PublisherInput } from './publisher'
import type { QuickNavItem } from './quickNavModel'
import { PACED_SCREEN_MS } from './publisher'
import { buildLiveView, type LiveView } from './liveEyes'
import type { FreshSessionState } from './session'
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
    live: null,
    kinds: V1_SCREEN_KINDS,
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

describe('derive: the live sessions', () => {
  const LIVE_KINDS = [...V1_SCREEN_KINDS, 'gauge', 'where']
  const active = { kind: 'active' as const, chatId: 'a', title: 'Session A', agent: 'Agent A', waiting: false, activity: 'bash' as const, telemetry: null }
  const live: LiveView = {
    sessions: [active],
    shown: active,
    gauge: { rings: [{ id: 'week', v: 62, st: 'ok' }, { id: '5h', v: 91, st: 'warn' }, { id: 'ctx', v: null }], act: 'bash' },
    where: { title: 'Session A', sub: 'Agent A', dots: ['run'], cur: 0 }
  }
  const idle: LiveView = { sessions: [], shown: null, gauge: { rings: [], act: 'status', sev: 'ok' }, where: { title: '', dots: [], cur: null } }
  const kinds = (over: Partial<PublisherInput> = {}): string[] =>
    derive(input({ live, kinds: LIVE_KINDS, ...over })).screens.map((s) => s.kind)

  it('gauge on eye 1 and where on eye 2, both paced', () => {
    expect(derive(input({ live, kinds: LIVE_KINDS }))).toEqual({
      mode: 'idle',
      screens: [{ t: 'scr', eye: 1, kind: 'gauge', ...live.gauge }, { t: 'scr', eye: 2, kind: 'where', ...live.where }],
      scroll: false,
      paced: [true, true]
    })
    expect(kinds({ live: idle })).toEqual(['gauge', 'where'])
  })

  it('the notice, then the scroll gauge, take eye 2 and go at once; eye 1 stays', () => {
    const scrolling = derive(input({ live, kinds: LIVE_KINDS, scrollPosition: 37 }))
    expect(scrolling.screens[1]).toMatchObject({ kind: 'status', title: 'Refactor auth', value: 37 })
    expect(scrolling.screens[0].kind).toBe('gauge')
    expect(scrolling.paced).toEqual([true, false])
    const noticed = derive(input({ live, kinds: LIVE_KINDS, scrollPosition: 37, voice: { phase: 'idle', secs: 0, level: 0, notice: 'Sent' } }))
    expect(noticed.screens[1]).toEqual({ t: 'scr', eye: 2, kind: 'text', title: 'Sent' })
    expect(noticed.paced).toEqual([true, false])
  })

  it('voice and Quick Navigation keep both screens, not paced', () => {
    expect(kinds({ voice: { phase: 'recording', secs: 1, level: 0, notice: null } })).toEqual(['rec', 'text'])
    expect(kinds({ voice: { phase: 'sending', secs: 1, level: 0, notice: null } })).toEqual(['text', 'text'])
    const nav = { quickNav: { open: true, column: 'recent' as const, index: 0 } }
    expect(kinds(nav)).toEqual(['list', 'status'])
    expect(derive(input({ live, kinds: LIVE_KINDS, ...nav })).paced).toBeUndefined()
  })

  it('a controller without the kinds: words and the fullest ring while active, today’s screens when idle', () => {
    const state = derive(input({ live }))
    expect(state.screens).toEqual([
      { t: 'scr', eye: 1, kind: 'status', title: 'Running command', value: 91, unit: '%', state: 'running' },
      { t: 'scr', eye: 2, kind: 'status', title: 'Session A', sub: '1 active', state: 'running' }
    ])
    expect(state.paced).toEqual([true, true])
    expect(derive(input({ live: idle }))).toEqual(derive(input()))
    // Each eye by its own kind.
    expect(derive(input({ live, kinds: [...V1_SCREEN_KINDS, 'where'] })).screens.map((s) => s.kind)).toEqual(['status', 'where'])
  })
})

describe('createPublisher: pacing', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const screens = (a: string, b = 'same', paced: [boolean, boolean] | null = [true, true]): FreshSessionState => ({
    mode: 'idle',
    screens: [{ t: 'scr', eye: 1, kind: 'text', title: a }, { t: 'scr', eye: 2, kind: 'text', title: b }],
    scroll: false,
    ...(paced ? { paced } : {})
  })
  function start(send: (out: ControllerOutput) => boolean = () => true) {
    const sent: string[] = []
    const publisher = createPublisher((out) => {
      if (!send(out)) return false
      if (out.t === 'scr') sent.push(`${out.eye}:${(out as ScreenMessage & { title: string }).title}`)
      return true
    })
    return { sent, publisher }
  }

  it('at most one a gap, the latest when it ends, and nothing more', () => {
    const { sent, publisher } = start()
    publisher.publish(screens('a'))
    for (const title of ['b', 'c', 'd']) publisher.publish(screens(title))
    vi.advanceTimersByTime(PACED_SCREEN_MS - 1)
    expect(sent).toEqual(['1:a', '2:same'])
    vi.advanceTimersByTime(1)
    expect(sent).toEqual(['1:a', '2:same', '1:d'])
    vi.advanceTimersByTime(5_000)
    expect(sent).toHaveLength(3)
    publisher.publish(screens('e'))
    expect(sent.at(-1)).toBe('1:e')
  })

  it('stays within 5 Hz per eye, and both eyes move together', () => {
    const { sent, publisher } = start()
    for (let t = 0; t < 1_000; t += 20) {
      publisher.publish(screens(`a${t}`, `b${t}`))
      vi.advanceTimersByTime(20)
    }
    const eye = (n: number): string[] => sent.filter((s) => s.startsWith(`${n}:`)).map((s) => s.slice(3))
    expect(eye(1).length).toBeLessThanOrEqual(6)
    expect(eye(1).length).toBeGreaterThanOrEqual(5)
    expect(eye(1)).toEqual(eye(2))
    sent.length = 0
    vi.advanceTimersByTime(1_000)
    sent.length = 0
    // Only eye 1 moved just now: the next session still reaches both at once.
    publisher.publish(screens('x', 'b980'))
    publisher.publish(screens('y', 'y'))
    expect(sent).toEqual(['1:x'])
    vi.advanceTimersByTime(PACED_SCREEN_MS)
    expect(sent).toEqual(['1:x', '1:y', '2:y'])
  })

  it('back to what was sent: the one waiting is dropped', () => {
    const { sent, publisher } = start()
    publisher.publish(screens('a'))
    publisher.publish(screens('b'))
    publisher.publish(screens('a'))
    vi.advanceTimersByTime(1_000)
    expect(sent).toEqual(['1:a', '2:same'])
  })

  it('another screen goes at once and cancels the one waiting', () => {
    const { sent, publisher } = start()
    publisher.publish(screens('a'))
    publisher.publish(screens('b'))
    publisher.publish(screens('now', 'same', null))
    expect(sent.at(-1)).toBe('1:now')
    vi.advanceTimersByTime(1_000)
    expect(sent).toEqual(['1:a', '2:same', '1:now'])
  })

  it.each(['reset', 'dispose', 'markSent'] as const)('%s drops the one waiting', (how) => {
    const { sent, publisher } = start()
    publisher.publish(screens('a'))
    publisher.publish(screens('old'))
    if (how === 'markSent') publisher.markSent(screens('fresh'))
    else publisher[how]()
    vi.advanceTimersByTime(1_000)
    expect(sent).toEqual(['1:a', '2:same'])
  })

  it('one that did not go out is retried', () => {
    let live = false
    const { sent, publisher } = start(() => live)
    publisher.publish(screens('a'))
    live = true
    vi.advanceTimersByTime(PACED_SCREEN_MS)
    publisher.publish(screens('a'))
    expect(sent).toEqual(['1:a', '2:same'])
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

describe('the pacing of the plan rings on the clock alone', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sends eye 1 again only when a later now changes a rounded p', () => {
    const start = Date.now()
    const plan = { engine: 'claude' as const, fiveHour: { used: 41, at: start, resetsAt: start + 2 * 3_600_000 }, sevenDay: null, modelWeekly: [] }
    const at = (now: number): FreshSessionState => derive(input({
      live: buildLiveView({ live: { sessions: [], plan }, chats: [], agents: [], statuses: [], openChatId: null, shownChatId: null, now }),
      kinds: ['gauge', 'where']
    }))
    const sent: ControllerOutput[] = []
    const publisher = createPublisher((out) => { sent.push(out); return true })
    publisher.publish(at(start))
    vi.advanceTimersByTime(PACED_SCREEN_MS)
    const after = (ms: number): ControllerOutput[] => {
      const mark = sent.length
      vi.setSystemTime(start + ms)
      publisher.publish(at(Date.now()))
      vi.advanceTimersByTime(PACED_SCREEN_MS)
      return sent.slice(mark)
    }
    // 1% of 5 h is 3 min: 30 s later p is still 60, 2 min later it is 61.
    expect(after(30_000)).toEqual([])
    expect(after(120_000)).toEqual([expect.objectContaining({ t: 'scr', eye: 1, kind: 'gauge', rings: [expect.objectContaining({ id: 'week' }), { id: '5h', v: 41, st: 'ok', dim: true, p: 61 }] })])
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
