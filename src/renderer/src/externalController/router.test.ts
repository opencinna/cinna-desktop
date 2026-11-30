import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ControllerEvent, ControllerOutput, EventMessage, MicStateMessage } from '../../../shared/externalController/protocol'
import type { QuickNavColumns, QuickNavItem } from './quickNavModel'
import {
  decide,
  decideDictationEnded,
  decideLinkLost,
  decideMic,
  MIC_OFF_WAIT_MS,
  NOT_SENT,
  SENT,
  startControllerRouter,
  TARGET_WAIT_MS,
  VOICE_UNAVAILABLE,
  type ControllerRouterDeps,
  type RouterState
} from './router'
import { Listeners } from './transports'
import type { ControllerVoicePhase, ControllerVoiceTarget } from './voiceBridge'

const item = (id: string): QuickNavItem => ({ id, title: id, state: 'idle', sub: 'Idle' })
const COLUMNS: QuickNavColumns = { recent: [item('c1'), item('c2'), item('c3')], tasks: [item('t1'), item('t2')] }

function state(over: Partial<Omit<RouterState, 'quickNav'>> & { quickNav?: Partial<RouterState['quickNav']> } = {}): RouterState {
  return {
    columns: COLUMNS,
    voice: 'idle',
    activeView: 'chat',
    activeChatId: 'c1',
    ...over,
    quickNav: { open: false, column: 'recent', index: 0, ...over.quickNav }
  }
}
const ev = (e: ControllerEvent, rep = false): EventMessage => ({ t: 'ev', ev: e, ...(rep ? { rep: true } : {}) })
const MOVES: ControllerEvent[] = ['up', 'down', 'left', 'right']

describe('decide: idle, no overlay, not recording', () => {
  it('left, right and a click do nothing (D8)', () => {
    for (const e of ['left', 'right', 'click'] as ControllerEvent[]) expect(decide(state(), ev(e))).toEqual([])
  })

  it('up and down step the open session’s transcript; auto-repeats too', () => {
    expect(decide(state(), ev('up'))).toEqual([{ type: 'scroll-step', direction: 'up' }])
    expect(decide(state(), ev('down', true))).toEqual([{ type: 'scroll-step', direction: 'down' }])
  })

  it('outside a chat with a session, up and down do nothing', () => {
    for (const e of MOVES) {
      expect(decide(state({ activeView: 'tasks' }), ev(e))).toEqual([])
      expect(decide(state({ activeChatId: null }), ev(e))).toEqual([])
    }
  })

  it('a double click starts voice in the open session', () => {
    expect(decide(state(), ev('double-click'))).toEqual([{ type: 'start-voice', chatId: 'c1', wait: false }])
  })

  it('a double click with no open session goes to the main dashboard', () => {
    expect(decide(state({ activeChatId: null }), ev('double-click'))).toEqual([{ type: 'go-dashboard' }])
    // A chat id left over while another view is on screen is not an open session.
    expect(decide(state({ activeView: 'tasks' }), ev('double-click'))).toEqual([{ type: 'go-dashboard' }])
  })

  it('a long click opens Quick Navigation', () => {
    expect(decide(state(), ev('long-click'))).toEqual([{ type: 'quicknav-open' }])
  })
})

describe('decide: Quick Navigation open', () => {
  const open = (column: 'recent' | 'tasks', index: number, over: Partial<Omit<RouterState, 'quickNav'>> = {}): RouterState =>
    state({ ...over, quickNav: { open: true, column, index } })

  it('up and down move within the column; auto-repeats are moves too', () => {
    expect(decide(open('recent', 0), ev('down'))).toEqual([{ type: 'quicknav-focus', column: 'recent', index: 1 }])
    expect(decide(open('recent', 1), ev('down', true))).toEqual([{ type: 'quicknav-focus', column: 'recent', index: 2 }])
    expect(decide(open('recent', 2), ev('up'))).toEqual([{ type: 'quicknav-focus', column: 'recent', index: 1 }])
  })

  it('past either end of a column: the edge cue, focus stays', () => {
    expect(decide(open('recent', 0), ev('up'))).toEqual([{ type: 'cue', cue: 'edge' }])
    expect(decide(open('recent', 2), ev('down', true))).toEqual([{ type: 'cue', cue: 'edge' }])
    expect(decide(open('tasks', 1), ev('down'))).toEqual([{ type: 'cue', cue: 'edge' }])
  })

  it('right moves from Recent to Tasks, left back; nothing left of Recent or right of Tasks', () => {
    expect(decide(open('recent', 1), ev('right'))).toEqual([{ type: 'quicknav-focus', column: 'tasks', index: 1 }])
    // The row is clamped to the shorter column.
    expect(decide(open('recent', 2), ev('right'))).toEqual([{ type: 'quicknav-focus', column: 'tasks', index: 1 }])
    expect(decide(open('tasks', 0), ev('left'))).toEqual([{ type: 'quicknav-focus', column: 'recent', index: 0 }])
    expect(decide(open('recent', 0), ev('left'))).toEqual([{ type: 'cue', cue: 'edge' }])
    expect(decide(open('tasks', 0), ev('right'))).toEqual([{ type: 'cue', cue: 'edge' }])
  })

  it('an empty column takes no focus, and moves in an empty one are edges', () => {
    const columns = { recent: COLUMNS.recent, tasks: [] }
    expect(decide(open('recent', 0, { columns }), ev('right'))).toEqual([{ type: 'cue', cue: 'edge' }])
    const none = { recent: [], tasks: [] }
    expect(decide(open('recent', 0, { columns: none }), ev('down'))).toEqual([{ type: 'cue', cue: 'edge' }])
  })

  it('a click opens the focused session or task and closes', () => {
    expect(decide(open('recent', 1), ev('click'))).toEqual([{ type: 'quicknav-close' }, { type: 'open-session', chatId: 'c2' }])
    expect(decide(open('tasks', 0), ev('click'))).toEqual([{ type: 'quicknav-close' }, { type: 'open-task', taskId: 't1' }])
    // A focus past a shrunken list lands on its last row.
    expect(decide(open('recent', 9), ev('click'))).toEqual([{ type: 'quicknav-close' }, { type: 'open-session', chatId: 'c3' }])
    expect(decide(open('recent', 0, { columns: { recent: [], tasks: [] } }), ev('click'))).toEqual([{ type: 'quicknav-close' }])
  })

  it('a double click opens the focused session and starts voice in it; a task opens without voice', () => {
    expect(decide(open('recent', 2), ev('double-click'))).toEqual([
      { type: 'quicknav-close' },
      { type: 'open-session', chatId: 'c3' },
      { type: 'start-voice', chatId: 'c3', wait: true }
    ])
    expect(decide(open('tasks', 1), ev('double-click'))).toEqual([{ type: 'quicknav-close' }, { type: 'open-task', taskId: 't2' }])
  })

  it('a long click closes it', () => {
    expect(decide(open('tasks', 1), ev('long-click'))).toEqual([{ type: 'quicknav-close' }])
  })
})

describe('decide: recording', () => {
  it('a click stops and sends, a long click cancels, up/down scroll, the rest do nothing', () => {
    const s = state({ voice: 'recording' })
    expect(decide(s, ev('click'))).toEqual([{ type: 'stop-and-send' }])
    expect(decide(s, ev('long-click'))).toEqual([{ type: 'cancel-voice' }])
    expect(decide(s, ev('up'))).toEqual([{ type: 'scroll-step', direction: 'up' }])
    expect(decide(s, ev('down'))).toEqual([{ type: 'scroll-step', direction: 'down' }])
    for (const e of ['left', 'right', 'double-click'] as ControllerEvent[]) expect(decide(s, ev(e))).toEqual([])
    // Not in a chat: nothing to scroll.
    expect(decide(state({ voice: 'recording', activeView: 'tasks' }), ev('up'))).toEqual([])
  })

  it('while starting or sending, up and down still scroll the open session; clicks wait', () => {
    for (const voice of ['starting', 'sending'] as ControllerVoicePhase[]) {
      expect(decide(state({ voice }), ev('down'))).toEqual([{ type: 'scroll-step', direction: 'down' }])
      for (const e of ['left', 'right', 'click', 'double-click', 'long-click'] as ControllerEvent[]) {
        expect(decide(state({ voice }), ev(e))).toEqual([])
      }
    }
  })

  it('while a start waits for its composer or a send runs, every event waits', () => {
    for (const voice of ['starting', 'sending'] as ControllerVoicePhase[]) {
      for (const e of [...MOVES, 'click', 'double-click', 'long-click'] as ControllerEvent[]) {
        expect(decide(state({ voice, quickNav: { open: true } }), ev(e))).toEqual([])
      }
    }
  })
})

describe('decide: the link and the device mic', () => {
  it('a mic error while recording discards, with the error cue and the message for the toast', () => {
    const error: MicStateMessage = { t: 'mic', state: 'error', msg: 'mic broke' }
    expect(decideMic(state({ voice: 'recording' }), error)).toEqual([
      { type: 'discard-voice', error: 'mic broke', tellDevice: true },
      { type: 'cue', cue: 'error' }
    ])
    expect(decideMic(state(), error)).toEqual([])
    expect(decideMic(state({ voice: 'recording' }), { t: 'mic', state: 'off' })).toEqual([])
  })

  it('the link lost while recording discards without a word to the device', () => {
    expect(decideLinkLost(state({ voice: 'recording' }))).toEqual([{ type: 'discard-voice', tellDevice: false }])
    expect(decideLinkLost(state({ voice: 'starting' }))).toEqual([{ type: 'discard-voice', tellDevice: false }])
    expect(decideLinkLost(state())).toEqual([])
    expect(decideLinkLost(state({ voice: 'sending' }))).toEqual([])
  })

  it('a dictation that ended on its own puts the device back to idle', () => {
    expect(decideDictationEnded(state({ voice: 'recording' }))).toEqual([{ type: 'discard-voice', tellDevice: true }])
    expect(decideDictationEnded(state({ voice: 'sending' }))).toEqual([])
  })
})

// ---------------------------------------------------------------- the runner

function harness(initial: Parameters<typeof state>[0] = {}) {
  let current = state(initial)
  const sent: ControllerOutput[] = []
  const events = new Listeners<[EventMessage]>()
  const mic = new Listeners<[MicStateMessage]>()
  const primary = new Listeners<[unknown]>()
  const ended = new Listeners<[ControllerVoiceTarget]>()
  const targetChange = new Listeners<[ControllerVoiceTarget | null]>()
  let target: ControllerVoiceTarget | null = null
  const calls: string[] = []
  const notices: (string | null)[] = []
  const deps: ControllerRouterDeps = {
    getState: () => current,
    setQuickNavOpen: (open) => {
      calls.push(open ? 'open' : 'close')
      current = { ...current, quickNav: { ...current.quickNav, open } }
    },
    setQuickNavFocus: (column, index) => {
      current = { ...current, quickNav: { ...current.quickNav, column, index } }
    },
    openSession: (chatId) => {
      calls.push(`session:${chatId}`)
      current = { ...current, activeChatId: chatId, activeView: 'chat' }
    },
    openTask: (taskId) => calls.push(`task:${taskId}`),
    goDashboard: () => calls.push('dashboard'),
    scrollStep: (direction) => calls.push(`scroll:${direction}`),
    send: (out) => {
      sent.push(out)
      return true
    },
    pcm: { subscribe: () => () => {} },
    setVoice: (patch) => {
      if (patch.phase) current = { ...current, voice: patch.phase }
      if ('notice' in patch) notices.push(patch.notice ?? null)
    },
    startMeter: vi.fn(() => vi.fn()),
    currentTarget: () => target,
    waitForTarget: (chatId, ms) => new Promise((resolve) => {
      if (target?.chatId === chatId) return resolve(target)
      const timer = setTimeout(() => { off(); resolve(null) }, ms)
      const off = targetChange.add((t) => {
        if (t?.chatId !== chatId) return
        clearTimeout(timer)
        off()
        resolve(t)
      })
    }),
    onEvent: (l) => events.add(l),
    onMic: (l) => mic.add(l),
    onPrimaryChange: (l) => primary.add(l),
    onDictationEnded: (l) => ended.add(l),
    onTargetChange: (l) => targetChange.add(l)
  }
  const router = startControllerRouter(deps)
  const makeTarget = (chatId: string, over: Partial<ControllerVoiceTarget> = {}): ControllerVoiceTarget => ({
    chatId,
    draftKey: `chat:${chatId}`,
    available: () => true,
    start: vi.fn(() => true),
    send: vi.fn(async () => true),
    discard: vi.fn(),
    ...over
  })
  return {
    router,
    sent,
    calls,
    notices,
    deps,
    get state() { return current },
    event: (e: ControllerEvent) => events.emit(ev(e)),
    mic: (m: MicStateMessage) => mic.emit(m),
    primaryChanged: (meta: unknown) => primary.emit(meta),
    ended: (t: ControllerVoiceTarget) => ended.emit(t),
    register: (t: ControllerVoiceTarget | null) => {
      target = t
      targetChange.emit(t)
    },
    makeTarget,
    tags: () => sent.map((o) => (o.t === 'mic' ? `mic ${o.cmd}` : o.t === 'snd' ? `snd ${o.cue}` : o.t))
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('the router runner', () => {
  it('double click in an open session: target.start, then mic start, then recording', async () => {
    const h = harness()
    const target = h.makeTarget('c1')
    h.register(target)
    h.event('double-click')
    await vi.advanceTimersByTimeAsync(0)
    expect(target.start).toHaveBeenCalledWith(h.deps.pcm)
    expect(h.tags()).toEqual(['mic start'])
    expect(h.state.voice).toBe('recording')
    expect(h.deps.startMeter).toHaveBeenCalledTimes(1)
  })

  it('voice not shown or blocked: the error cue and "Voice unavailable", no recording', async () => {
    const h = harness()
    h.event('double-click')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.tags()).toEqual(['snd error'])
    expect(h.notices.at(-1)).toBe(VOICE_UNAVAILABLE)
    expect(h.state.voice).toBe('idle')
    const blocked = h.makeTarget('c1', { available: () => false })
    h.register(blocked)
    h.event('double-click')
    await vi.advanceTimersByTimeAsync(0)
    expect(blocked.start).not.toHaveBeenCalled()
    expect(h.tags()).toEqual(['snd error', 'snd error'])
  })

  it('from Quick Navigation: opens the session, waits for its composer, then starts', async () => {
    const h = harness({ activeChatId: null, quickNav: { open: true, column: 'recent', index: 1 } })
    h.event('double-click')
    expect(h.calls).toEqual(['close', 'session:c2'])
    expect(h.state.voice).toBe('starting')
    await vi.advanceTimersByTimeAsync(300)
    const target = h.makeTarget('c2')
    h.register(target)
    await vi.advanceTimersByTimeAsync(0)
    expect(target.start).toHaveBeenCalledTimes(1)
    expect(h.state.voice).toBe('recording')
  })

  it('from Quick Navigation, a composer that never registers: unavailable after the bounded wait', async () => {
    const h = harness({ quickNav: { open: true, column: 'recent', index: 1 } })
    h.event('double-click')
    await vi.advanceTimersByTimeAsync(TARGET_WAIT_MS - 1)
    expect(h.tags()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(h.tags()).toEqual(['snd error'])
    expect(h.state.voice).toBe('idle')
  })

  async function recording(h: ReturnType<typeof harness>, over: Partial<ControllerVoiceTarget> = {}): Promise<ControllerVoiceTarget> {
    const target = h.makeTarget('c1', over)
    h.register(target)
    h.event('double-click')
    await vi.advanceTimersByTimeAsync(0)
    h.sent.length = 0
    return target
  }

  it('click while recording: mic stop, sending, waits for mic off, sends once, done cue and "Sent"', async () => {
    const h = harness()
    const target = await recording(h)
    h.event('click')
    expect(h.tags()).toEqual(['mic stop'])
    expect(h.state.voice).toBe('sending')
    await vi.advanceTimersByTimeAsync(100)
    expect(target.send).not.toHaveBeenCalled()
    h.mic({ t: 'mic', state: 'off' })
    await vi.advanceTimersByTimeAsync(0)
    expect(target.send).toHaveBeenCalledTimes(1)
    expect(h.tags()).toEqual(['mic stop', 'snd done'])
    expect(h.state.voice).toBe('idle')
    expect(h.notices.at(-1)).toBe(SENT)
  })

  it('click while recording with no mic off: sends after 500 ms', async () => {
    const h = harness()
    const target = await recording(h)
    h.event('click')
    await vi.advanceTimersByTimeAsync(MIC_OFF_WAIT_MS - 1)
    expect(target.send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(target.send).toHaveBeenCalledTimes(1)
  })

  it('a send that went nowhere (nothing heard, declined, failure): the error cue and "Not sent"', async () => {
    const h = harness()
    await recording(h, { send: vi.fn(async () => false) })
    h.event('click')
    await vi.advanceTimersByTimeAsync(MIC_OFF_WAIT_MS)
    expect(h.tags()).toEqual(['mic stop', 'snd error'])
    expect(h.notices.at(-1)).toBe(NOT_SENT)
  })

  it('long click while recording: mic cancel, discard, cancel cue, idle', async () => {
    const h = harness()
    const target = await recording(h)
    h.event('long-click')
    expect(h.tags()).toEqual(['mic cancel', 'snd cancel'])
    expect(target.discard).toHaveBeenCalledWith()
    expect(target.send).not.toHaveBeenCalled()
    expect(h.state.voice).toBe('idle')
  })

  it('the link lost while recording: discard, nothing sent', async () => {
    const h = harness()
    const target = await recording(h)
    h.primaryChanged(null)
    expect(target.discard).toHaveBeenCalledTimes(1)
    expect(target.send).not.toHaveBeenCalled()
    expect(h.tags()).toEqual([])
    expect(h.state.voice).toBe('idle')
  })

  it('a device mic error while recording: discard with the message, error cue', async () => {
    const h = harness()
    const target = await recording(h)
    h.mic({ t: 'mic', state: 'error', msg: 'mic broke' })
    expect(target.discard).toHaveBeenCalledWith('mic broke')
    expect(h.tags()).toEqual(['mic cancel', 'snd error'])
    expect(h.state.voice).toBe('idle')
  })

  it('the dictation ending on its own (or its composer going) puts the device back to idle', async () => {
    const h = harness()
    const target = await recording(h)
    h.ended(target)
    expect(h.tags()).toEqual(['mic cancel'])
    expect(h.state.voice).toBe('idle')
    const second = await recording(h)
    h.register(null)
    expect(h.tags()).toEqual(['mic cancel'])
    expect(second.discard).toHaveBeenCalled()
  })

  it('a send in flight is not overtaken by moves or a double click', async () => {
    const h = harness()
    const target = await recording(h)
    h.event('click')
    h.event('down')
    h.event('double-click')
    expect(h.tags()).toEqual(['mic stop'])
    await vi.advanceTimersByTimeAsync(MIC_OFF_WAIT_MS)
    expect(target.send).toHaveBeenCalledTimes(1)
  })

  it('keyboard handle() goes through the same decisions; stop() unsubscribes', () => {
    const h = harness()
    h.router.handle({ ev: 'long-click' })
    expect(h.calls).toEqual(['open'])
    h.router.stop()
    h.event('long-click')
    expect(h.calls).toEqual(['open'])
  })

  it('up and down in the open session go to the scroll step, not to Quick Navigation', () => {
    const h = harness()
    h.event('up')
    h.event('down')
    expect(h.calls).toEqual(['scroll:up', 'scroll:down'])
    expect(h.sent).toEqual([])
  })

  it('an edge cue goes to the device', () => {
    const h = harness({ quickNav: { open: true, column: 'recent', index: 0 } })
    h.event('up')
    expect(h.tags()).toEqual(['snd edge'])
  })

  it('a notice holds until the next event', async () => {
    const h = harness()
    h.event('double-click')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.notices.at(-1)).toBe(VOICE_UNAVAILABLE)
    h.event('up')
    expect(h.notices.at(-1)).toBeNull()
  })
})
