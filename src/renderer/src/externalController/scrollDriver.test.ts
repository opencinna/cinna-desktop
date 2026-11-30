import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LEAVE_BOTTOM_EVENT, SUSPEND_STICK_EVENT } from '../hooks/useStickToBottom'
import {
  createScrollDriver,
  SCROLL_GAUGE_LINGER_MS,
  SCROLL_STEP_PX,
  SCROLL_WATCHDOG_MS,
  transcriptPosition,
  type ScrollDriver
} from './scrollDriver'

/** A scroll container with real events and a clamped `scrollTop`, as jsdom has no layout. */
function scroller({ height = 10_000, client = 500, top = 9_500 } = {}) {
  const el = document.createElement('div')
  let scrollTop = top
  Object.defineProperty(el, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(0, Math.min(height - client, v))
    }
  })
  Object.defineProperty(el, 'scrollHeight', { get: () => height })
  Object.defineProperty(el, 'clientHeight', { get: () => client })
  const scrollBy = vi.fn()
  el.scrollBy = scrollBy as unknown as HTMLElement['scrollBy']
  let leaves = 0
  let suspends = 0
  el.addEventListener(LEAVE_BOTTOM_EVENT, () => {
    leaves += 1
  })
  el.addEventListener(SUSPEND_STICK_EVENT, () => {
    suspends += 1
  })
  return { el, scrollBy, leaves: () => leaves, suspends: () => suspends }
}

function setup(el: HTMLElement | null) {
  let clock = 1_000
  let nextId = 0
  const frames = new Map<number, () => void>()
  const edges: number[] = []
  const positions: (number | null)[] = []
  const driver: ScrollDriver = createScrollDriver({
    getTarget: () => el,
    onEdge: () => edges.push(clock),
    onPosition: (p) => positions.push(p),
    raf: (cb) => {
      frames.set(++nextId, cb)
      return nextId
    },
    cancelRaf: (id) => frames.delete(id),
    now: () => clock
  })
  /** Let `ms` pass (timers too), then run one animation frame. */
  const frame = (ms = 16): void => {
    clock += ms
    vi.advanceTimersByTime(ms)
    const due = [...frames.values()]
    frames.clear()
    for (const cb of due) cb()
  }
  const wait = (ms: number): void => {
    clock += ms
    vi.advanceTimersByTime(ms)
  }
  return { driver, frame, wait, edges, positions, pending: () => frames.size }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('scroll driver: the streamed speed', () => {
  it('positive v scrolls towards older messages (scrollTop decreases), negative towards the latest', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.setSpeed(0.5)
    h.frame()
    // 0.5 × 3000 px/s × 16 ms
    expect(s.el.scrollTop).toBe(5_000 - 24)
    h.driver.setSpeed(-0.5)
    h.frame()
    expect(s.el.scrollTop).toBe(5_000)
  })

  it('speed scales with v', () => {
    const fast = scroller({ top: 5_000 })
    const slow = scroller({ top: 5_000 })
    const a = setup(fast.el)
    const b = setup(slow.el)
    a.driver.setSpeed(1)
    b.driver.setSpeed(0.25)
    for (let i = 0; i < 4; i++) {
      a.frame()
      b.frame()
    }
    expect(5_000 - fast.el.scrollTop).toBe(192)
    expect(5_000 - slow.el.scrollTop).toBe(48)
  })

  it('carries the sub-pixel remainder from frame to frame', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    // 30 px/s: 0.48 px per 16 ms frame.
    h.driver.setSpeed(0.01)
    h.frame()
    h.frame()
    expect(s.el.scrollTop).toBe(5_000)
    for (let i = 0; i < 8; i++) {
      h.frame()
      h.driver.setSpeed(0.01)
    }
    expect(s.el.scrollTop).toBe(5_000 - 4)
  })

  it('a long frame counts as 50 ms, so a stalled window does not jump', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    h.frame(200)
    expect(s.el.scrollTop).toBe(5_000 - 150)
  })

  it('stops by itself when no update arrives for 250 ms', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    for (let i = 0; i < 15; i++) h.frame()
    const moving = s.el.scrollTop
    expect(moving).toBeLessThan(5_000)
    h.frame(SCROLL_WATCHDOG_MS - 240 + 10)
    const stopped = s.el.scrollTop
    h.frame()
    h.frame()
    expect(s.el.scrollTop).toBe(stopped)
    expect(h.pending()).toBe(0)
  })

  it('v: 0 stops at once', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    h.frame()
    h.driver.setSpeed(0)
    const at = s.el.scrollTop
    h.frame()
    expect(s.el.scrollTop).toBe(at)
    expect(h.pending()).toBe(0)
  })

  it('the edge cue once per push at the top; v: 0 re-arms it', () => {
    const s = scroller({ top: 30 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    for (let i = 0; i < 5; i++) {
      h.frame()
      h.driver.setSpeed(1)
    }
    expect(s.el.scrollTop).toBe(0)
    expect(h.edges).toHaveLength(1)
    h.driver.setSpeed(0)
    h.driver.setSpeed(1)
    h.frame()
    expect(h.edges).toHaveLength(2)
  })

  it('a change of direction re-arms the edge cue; the bottom has one too', () => {
    const s = scroller({ top: 0 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    h.frame()
    expect(h.edges).toHaveLength(1)
    h.driver.setSpeed(-0.1)
    h.frame()
    expect(s.el.scrollTop).toBe(4)
    h.driver.setSpeed(1)
    h.frame()
    h.frame()
    expect(h.edges).toHaveLength(2)

    const bottom = scroller({ top: 9_500 })
    const b = setup(bottom.el)
    b.driver.setSpeed(-1)
    b.frame()
    b.frame()
    expect(b.edges).toHaveLength(1)
  })

  it('the watchdog stop re-arms the edge cue', () => {
    const s = scroller({ top: 0 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    h.frame()
    h.wait(SCROLL_WATCHDOG_MS)
    h.driver.setSpeed(1)
    h.frame()
    expect(h.edges).toHaveLength(2)
  })

  it('moving up leaves the bottom (unpins following); moving down does not', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.setSpeed(-1)
    h.frame()
    h.frame()
    expect(s.leaves()).toBe(0)
    h.driver.setSpeed(0.1)
    h.frame()
    expect(s.leaves()).toBe(1)
    expect(s.suspends()).toBe(0)
  })

  it('inside the bottom band an upward move only holds off sticking; past it, it leaves the bottom', () => {
    // At the bottom (scrollTop 9 500 of 9 500): 0.1 × 3000 px/s × 16 ms = 4.8 px a frame.
    const s = scroller()
    const h = setup(s.el)
    h.driver.setSpeed(0.1)
    h.frame()
    expect(s.el.scrollTop).toBeLessThan(9_500)
    expect(s.suspends()).toBe(1)
    expect(s.leaves()).toBe(0)
    // Keep pushing until the view is more than 64 px from the bottom.
    for (let i = 0; i < 20; i++) {
      h.driver.setSpeed(0.1)
      h.frame()
    }
    expect(9_500 - s.el.scrollTop).toBeGreaterThan(64)
    expect(s.leaves()).toBeGreaterThan(0)
    const suspendsInBand = s.suspends()
    h.driver.setSpeed(0.1)
    h.frame()
    expect(s.suspends()).toBe(suspendsInBand)
  })

  it('halt stops the movement and the gauge', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.setSpeed(1)
    h.frame()
    h.driver.halt()
    const at = s.el.scrollTop
    h.frame()
    expect(s.el.scrollTop).toBe(at)
    expect(h.positions.at(-1)).toBeNull()
  })

  it('no transcript: nothing moves, and the next update tries again', () => {
    let target: HTMLElement | null = null
    const s = scroller({ top: 5_000 })
    const h = setupWith(() => target)
    h.driver.setSpeed(1)
    h.frame()
    target = s.el
    h.driver.setSpeed(1)
    h.frame()
    expect(s.el.scrollTop).toBe(5_000 - 48)
  })
})

/** Like setup, with a target that can change. */
function setupWith(getTarget: () => HTMLElement | null) {
  let clock = 1_000
  let nextId = 0
  const frames = new Map<number, () => void>()
  const driver = createScrollDriver({
    getTarget,
    onEdge: () => {},
    onPosition: () => {},
    raf: (cb) => {
      frames.set(++nextId, cb)
      return nextId
    },
    cancelRaf: (id) => frames.delete(id),
    now: () => clock
  })
  return {
    driver,
    frame: (ms = 16) => {
      clock += ms
      vi.advanceTimersByTime(ms)
      const due = [...frames.values()]
      frames.clear()
      for (const cb of due) cb()
    }
  }
}

describe('scroll driver: the fixed step (a controller without the stream)', () => {
  it('scrolls 120 px smoothly; up holds off sticking first, as an upward wheel does', () => {
    const s = scroller({ top: 5_000 })
    const h = setup(s.el)
    h.driver.step('up')
    expect(s.scrollBy).toHaveBeenLastCalledWith({ top: -SCROLL_STEP_PX, behavior: 'smooth' })
    expect(s.suspends()).toBe(1)
    h.driver.step('down')
    expect(s.scrollBy).toHaveBeenLastCalledWith({ top: SCROLL_STEP_PX, behavior: 'smooth' })
    expect(s.suspends()).toBe(1)
    expect(s.leaves()).toBe(0)
  })

  it('a step at the end it points to is the edge cue, every time', () => {
    const top = scroller({ top: 0 })
    const h = setup(top.el)
    h.driver.step('up')
    h.driver.step('up')
    expect(top.scrollBy).not.toHaveBeenCalled()
    expect(h.edges).toHaveLength(2)
    const bottom = scroller({ top: 9_500 })
    const b = setup(bottom.el)
    b.driver.step('down')
    expect(bottom.scrollBy).not.toHaveBeenCalled()
    expect(b.edges).toHaveLength(1)
  })

  it('the gauge follows the smooth scroll’s own events and ends after the linger', () => {
    const s = scroller({ top: 9_500 })
    const h = setup(s.el)
    h.driver.step('up')
    expect(h.positions).toEqual([100])
    h.wait(250)
    s.el.scrollTop = 9_380
    s.el.dispatchEvent(new Event('scroll'))
    expect(h.positions).toEqual([100, 99])
    h.wait(SCROLL_GAUGE_LINGER_MS - 250)
    expect(h.positions.at(-1)).toBeNull()
  })
})

describe('scroll driver: the position gauge', () => {
  it('at most 5 updates a second, the last position always delivered, then null after the linger', () => {
    const s = scroller({ height: 3_500, client: 500, top: 3_000 })
    const h = setup(s.el)
    // 1.12 s at full speed upward: past the whole 3000 px transcript to its top.
    for (let i = 0; i < 70; i++) {
      h.driver.setSpeed(1)
      h.frame()
    }
    expect(s.el.scrollTop).toBe(0)
    const during = h.positions.filter((p) => p !== null)
    expect(during.length).toBeGreaterThanOrEqual(4)
    expect(during.length).toBeLessThanOrEqual(7)
    expect(during[0]).toBe(98)
    h.driver.setSpeed(0)
    h.wait(200)
    expect(h.positions.at(-1)).toBe(0)
    h.wait(SCROLL_GAUGE_LINGER_MS)
    expect(h.positions.at(-1)).toBeNull()
  })

  it('transcriptPosition: 100 at the latest message or when nothing scrolls, 0 at the top', () => {
    expect(transcriptPosition(scroller({ top: 9_500 }).el)).toBe(100)
    expect(transcriptPosition(scroller({ top: 0 }).el)).toBe(0)
    expect(transcriptPosition(scroller({ top: 4_750 }).el)).toBe(50)
    expect(transcriptPosition(scroller({ height: 400, client: 500, top: 0 }).el)).toBe(100)
  })
})
