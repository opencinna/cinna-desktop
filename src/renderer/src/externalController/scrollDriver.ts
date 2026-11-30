import { create } from 'zustand'
import { BOTTOM_THRESHOLD_PX, leaveBottom, suspendStick } from '../hooks/useStickToBottom'

/**
 * Scrolls the open session's transcript from the external controller: the
 * analog speed a scroll-capable controller streams, integrated per animation
 * frame, and the fixed step an older controller's up/down gives. Moving up
 * leaves the bottom the way a wheel does; coming back to it re-engages
 * following (useStickToBottom's own scroll handler). Pure apart from the
 * element it is handed: frames, clocks and timers are injectable.
 */

/** Scroll speed at full deflection (`v` = ±1), in px/s. */
export const SCROLL_MAX_PX_PER_S = 3000
/** No speed update for this long stops the scroll (a lost `v: 0`). */
export const SCROLL_WATCHDOG_MS = 250
/** One up/down of a controller without the scroll stream. */
export const SCROLL_STEP_PX = 120
/** The position gauge stays on eye 2 this long after the last scroll movement. */
export const SCROLL_GAUGE_LINGER_MS = 1500
/** Position updates at most this often (5 Hz), the last one always delivered. */
export const SCROLL_POSITION_INTERVAL_MS = 200
/** A frame longer than this (a stall, a throttled window) counts as this long, so nothing jumps. */
const MAX_FRAME_MS = 50

/** The gauge's value while the controller scrolls: 0–100, 100 at the latest message; null when no gauge shows. */
export const useControllerScrollStore = create<{ position: number | null }>(() => ({ position: null }))

/** Where `el` is scrolled to: 100 at the bottom (or when nothing scrolls), 0 at the top. */
export function transcriptPosition(el: HTMLElement): number {
  const max = el.scrollHeight - el.clientHeight
  if (max <= 0) return 100
  return Math.max(0, Math.min(100, Math.round((el.scrollTop / max) * 100)))
}

export interface ScrollDriverDeps {
  /** The transcript to scroll, or null when there is none (no session open, Quick Navigation up). */
  getTarget(): HTMLElement | null
  /** The top or the bottom was hit: once per push. */
  onEdge(): void
  /** The gauge's position, throttled; null when the gauge ends. */
  onPosition(position: number | null): void
  raf?: (callback: () => void) => number
  cancelRaf?: (id: number) => void
  now?: () => number
  setTimeout?: (callback: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
}

export interface ScrollDriver {
  /** The latest streamed speed, −1..1, positive = towards older messages. */
  setSpeed(v: number): void
  /** One fixed step of a controller without the scroll stream. */
  step(direction: 'up' | 'down'): void
  /** Stop at once: speed 0, no frame, no watchdog, no gauge. */
  halt(): void
  dispose(): void
}

function atTop(el: HTMLElement): boolean {
  return el.scrollTop <= 0
}

function atBottom(el: HTMLElement): boolean {
  return el.scrollTop >= el.scrollHeight - el.clientHeight - 1
}

/**
 * The view just moved up, by the controller. Inside the bottom band it is
 * still "at the bottom" and only holds off sticking, as an upward wheel does;
 * leaving the unpin to the band edge keeps the pinned state (and the
 * jump-to-latest pill) from flipping every frame of a slow push. Past the
 * band it leaves the bottom explicitly: a slow push moves a few pixels a
 * frame, below the hook's own slack for telling a user scroll from growth.
 */
function movedUp(el: HTMLElement): void {
  if (el.scrollHeight - el.scrollTop - el.clientHeight > BOTTOM_THRESHOLD_PX) leaveBottom(el)
  else suspendStick(el)
}

export function createScrollDriver(deps: ScrollDriverDeps): ScrollDriver {
  const raf = deps.raf ?? ((cb: () => void) => requestAnimationFrame(cb))
  const cancelRaf = deps.cancelRaf ?? ((id: number) => cancelAnimationFrame(id))
  const now = deps.now ?? (() => performance.now())
  const later = deps.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
  const cancel = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let disposed = false
  let speed = 0
  let frameId: number | null = null
  let lastFrame = 0
  /** Sub-pixel distance not yet applied. */
  let carry = 0
  /** −1 up, 1 down, 0 still: a change of direction re-arms the edge cue. */
  let direction = 0
  let edgeArmed = true
  let watchdog: unknown = null

  // The gauge: active from a movement until SCROLL_GAUGE_LINGER_MS after the last one.
  let gaugeEl: HTMLElement | null = null
  let linger: unknown = null
  let trailing: unknown = null
  let lastReport: number | null = null

  const report = (): void => {
    if (!gaugeEl) return
    lastReport = now()
    deps.onPosition(transcriptPosition(gaugeEl))
  }
  const reportThrottled = (): void => {
    if (!gaugeEl) return
    const wait = lastReport === null ? 0 : lastReport + SCROLL_POSITION_INTERVAL_MS - now()
    if (wait <= 0) {
      if (trailing !== null) cancel(trailing)
      trailing = null
      report()
      return
    }
    if (trailing !== null) return
    trailing = later(() => {
      trailing = null
      report()
    }, wait)
  }
  // A smooth step lands over several frames: its scroll events carry the position.
  const onGaugeScroll = (): void => reportThrottled()
  const endGauge = (): void => {
    if (linger !== null) cancel(linger)
    if (trailing !== null) cancel(trailing)
    linger = null
    trailing = null
    lastReport = null
    if (!gaugeEl) return
    gaugeEl.removeEventListener('scroll', onGaugeScroll)
    gaugeEl = null
    deps.onPosition(null)
  }
  const moved = (el: HTMLElement): void => {
    if (gaugeEl !== el) {
      gaugeEl?.removeEventListener('scroll', onGaugeScroll)
      gaugeEl = el
      el.addEventListener('scroll', onGaugeScroll, { passive: true })
    }
    if (linger !== null) cancel(linger)
    linger = later(endGauge, SCROLL_GAUGE_LINGER_MS)
    reportThrottled()
  }

  const edge = (): void => {
    carry = 0
    if (!edgeArmed) return
    edgeArmed = false
    deps.onEdge()
  }

  const stopMotion = (): void => {
    speed = 0
    carry = 0
    direction = 0
    edgeArmed = true
    if (frameId !== null) cancelRaf(frameId)
    frameId = null
    if (watchdog !== null) cancel(watchdog)
    watchdog = null
  }

  const frame = (): void => {
    frameId = null
    if (disposed || speed === 0) return
    const el = deps.getTarget()
    // No transcript (yet): wait for the next speed update to try again.
    if (!el) return
    const t = now()
    const dt = Math.min(Math.max(0, t - lastFrame), MAX_FRAME_MS)
    lastFrame = t
    const up = speed > 0
    if (up ? atTop(el) : atBottom(el)) {
      edge()
    } else {
      const exact = (-speed * SCROLL_MAX_PX_PER_S * dt) / 1000 + carry
      const whole = Math.trunc(exact)
      carry = exact - whole
      if (whole !== 0) {
        el.scrollTop = el.scrollTop + whole
        if (whole < 0) movedUp(el)
        moved(el)
      }
    }
    frameId = raf(frame)
  }

  return {
    setSpeed: (v) => {
      if (disposed) return
      if (watchdog !== null) cancel(watchdog)
      watchdog = null
      if (!Number.isFinite(v) || v === 0) {
        stopMotion()
        return
      }
      const next = v > 0 ? -1 : 1
      if (next !== direction) {
        edgeArmed = true
        carry = 0
      }
      direction = next
      speed = Math.max(-1, Math.min(1, v))
      watchdog = later(() => {
        watchdog = null
        stopMotion()
      }, SCROLL_WATCHDOG_MS)
      if (frameId === null) {
        lastFrame = now()
        frameId = raf(frame)
      }
    },
    step: (dir) => {
      if (disposed) return
      const el = deps.getTarget()
      if (!el) return
      if (dir === 'up' ? atTop(el) : atBottom(el)) {
        deps.onEdge()
        return
      }
      // Up holds off sticking first: the smooth step's early frames are still
      // inside the bottom band, and a streaming chunk's stick would cancel it.
      // Its later frames leave the band by the hook's own upward-move rule.
      if (dir === 'up') suspendStick(el)
      el.scrollBy({ top: dir === 'up' ? -SCROLL_STEP_PX : SCROLL_STEP_PX, behavior: 'smooth' })
      moved(el)
    },
    halt: () => {
      stopMotion()
      endGauge()
    },
    dispose: () => {
      stopMotion()
      endGauge()
      disposed = true
    }
  }
}
