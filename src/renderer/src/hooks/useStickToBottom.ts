import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/**
 * How close to the bottom counts as "at the bottom". Wide enough that a
 * sub-pixel `scrollHeight` rounding or the last line of a growing paragraph
 * does not silently unpin the view, narrow enough that a deliberate scroll of
 * one wheel notch does.
 */
export const BOTTOM_THRESHOLD_PX = 64

/**
 * How long an upward wheel gesture suspends sticking.
 *
 * Not one frame. Within a rendering opportunity the order is scroll steps →
 * `requestAnimationFrame` callbacks → **resize-observer steps** → paint, so a
 * suspension released from a rAF is already gone by the time the observer that
 * it was meant to hold off runs. Worse, a wheel scroll handled off the main
 * thread need not have reached `scrollTop` by that rAF at all, so releasing
 * there can read the pre-gesture position, conclude nothing moved, and stick —
 * which is the "cannot scroll up" bug, one frame later.
 *
 * A window measured in milliseconds outlives both. Nothing is lost by holding
 * it: if the gesture really did scroll the container, the `scroll` event
 * unpins on its own and the suspension is moot; if it did not — the wheel
 * belonged to a nested scroller — the transcript resumes following when the
 * window closes, a delay no one can see mid-stream.
 */
const WHEEL_SUSPEND_MS = 150

/**
 * How far the view must move up before that counts as the user leaving the
 * bottom. Bigger than a device-pixel rounding, because the one window where
 * `movedUp` decides anything is the frame in which a tall chunk has already
 * opened up distance and the stick has not run yet — and there a 2px trackpad
 * tremor, or a scroll-anchoring adjustment landing in the same frame as the
 * chunk, is otherwise enough to unpin a transcript nobody was leaving.
 */
const MOVED_UP_SLACK_PX = 4

/**
 * Dispatched on the scroll container by a block that is about to grow
 * downward from a click — a clamped user bubble's Show more. A pinned view
 * would follow that growth and push the lines the user clicked to read off the
 * top (ux_rules §1), so the click counts as the user leaving the bottom: the
 * view unpins, and growth alone cannot re-pin it until the user scrolls.
 */
export const LEAVE_BOTTOM_EVENT = 'cinna:leave-bottom'

/** Ask the transcript that owns `container` to stop following the bottom. */
export function leaveBottom(container: HTMLElement): void {
  container.dispatchEvent(new Event(LEAVE_BOTTOM_EVENT))
}

/**
 * Dispatched on the scroll container by something that scrolls it up
 * programmatically (the external controller), the way an upward wheel gesture
 * would: sticking is suspended for {@link WHEEL_SUSPEND_MS}, so a chunk landing
 * mid-gesture cannot pull the view back while it is still inside the bottom
 * band. Leaving the band is the caller's {@link leaveBottom}; a release inside
 * it sticks back to the bottom when the window closes, as a wheel does.
 */
export const SUSPEND_STICK_EVENT = 'cinna:suspend-stick'

/** Ask the transcript that owns `container` to hold off sticking, as an upward wheel does. */
export function suspendStick(container: HTMLElement): void {
  container.dispatchEvent(new Event(SUSPEND_STICK_EVENT))
}

export interface StickToBottom {
  /** The scrolling element. */
  containerRef: React.RefObject<HTMLDivElement | null>
  /** The element whose height changes — observed to keep the view at the bottom. */
  contentRef: React.RefObject<HTMLDivElement | null>
  /** Whether the view is currently following the bottom of the content. */
  pinned: boolean
  /** Re-pin and jump to the bottom (used by the "jump to latest" affordance). */
  scrollToBottom: () => void
}

/**
 * Follow the bottom of a growing scroll container **only while the user wants
 * it followed**.
 *
 * Two things this deliberately does *not* do, both of which it replaces:
 *
 *  - **It never animates.** The previous implementation called
 *    `scrollIntoView({ behavior: 'smooth' })` from an effect keyed on the
 *    streaming state, so every chunk that arrived started a fresh several-
 *    hundred-millisecond animation over the one still running. At the chunk
 *    rate of a local engine printing a table that reads as the window
 *    shaking. Sticking is a `scrollTop` assignment inside a `ResizeObserver`
 *    callback — that fires after layout and before paint, so the bottom of the
 *    content is simply where it always was; there is no intermediate frame to
 *    see.
 *  - **It never scrolls when unpinned.** The old effect had no notion of where
 *    the user was: reading back through a long answer meant being dragged to
 *    the bottom on the next chunk. Scrolling up unpins, scrolling back to
 *    within {@link BOTTOM_THRESHOLD_PX} of the bottom re-pins, and both work
 *    mid-stream.
 *
 * `resetKey` (the chat id) re-pins and jumps: opening a different chat starts
 * at its latest message, whatever the previous chat's scroll state was.
 */
export interface StickToBottomOptions {
  /**
   * Stop following new content while true, and unpin instead once it grows past
   * the band — so the "jump to latest" pill appears rather than the view moving.
   * Takes effect from the frame after it turns on (the content that turned it
   * on is still followed), and a viewport change is still followed.
   *
   * For the one moment a moving view is worse than a stale one: a control the
   * user is about to click. MessageStream sets it while the stream has
   * announced a top-level ask that is still unsettled (a block made live by the
   * registry poll alone, after a reload, does not hold), because a second ask
   * arriving under a pinned view put its own button exactly where the first
   * one's had been.
   */
  hold?: boolean
}

export function useStickToBottom(
  resetKey?: string | null,
  { hold = false }: StickToBottomOptions = {}
): StickToBottom {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [pinned, setPinnedState] = useState(true)
  // Mirrored in a ref because the ResizeObserver and scroll callbacks are
  // registered once and would otherwise close over a stale `pinned`.
  const pinnedRef = useRef(true)
  // Same reason — but engaged late, on purpose. The ask that turns `hold` on
  // arrives with its own block, usually committed in the same frame, and that
  // block is exactly what must be followed into view: guarding it would unpin
  // the view and leave the first ask below the fold behind the pill. Two
  // animation frames put the switch after the resize-observer step of the frame
  // the block paints in; one would not, because rAF callbacks run *before* that
  // step. Releasing is immediate.
  const holdRef = useRef(false)
  useLayoutEffect(() => {
    if (!hold) {
      holdRef.current = false
      return
    }
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        holdRef.current = true
      })
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [hold])

  const setPinned = useCallback((next: boolean) => {
    pinnedRef.current = next
    setPinnedState((prev) => (prev === next ? prev : next))
  }, [])

  // The last scroll position this hook itself wrote. Kept so that a `scroll`
  // event can tell "the user moved the view" from "we put it there".
  const lastTopRef = useRef(0)
  // Held for {@link WHEEL_SUSPEND_MS} after an upward wheel gesture (see below).
  const wheelSuspendRef = useRef(false)
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Where the container was when the current suspension opened. What
  // distinguishes a gesture that is scrolling *this* element from one a nested
  // scroller is swallowing.
  const suspendTopRef = useRef(0)
  // Set by {@link LEAVE_BOTTOM_EVENT}: a resize alone must not re-pin. A block
  // growing from the bottom band passes through it for a frame or two, which
  // would otherwise put the view straight back on the bottom it left. The
  // user's next scroll clears it, as does anything that re-pins deliberately.
  const leftRef = useRef(false)

  const stick = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    lastTopRef.current = el.scrollTop
  }, [])

  /**
   * Cancel any open wheel suspension. Anything that deliberately puts the view
   * at the bottom must call this: the suspension exists to protect a gesture
   * in flight, and these are the events that supersede one.
   */
  const releaseSuspension = useCallback(() => {
    if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current)
    wheelTimerRef.current = null
    wheelSuspendRef.current = false
  }, [])

  const scrollToBottom = useCallback(() => {
    releaseSuspension()
    leftRef.current = false
    setPinned(true)
    stick()
  }, [releaseSuspension, setPinned, stick])

  /**
   * Decide, from the DOM rather than from anything remembered, whether the
   * view is following the bottom. The only thing that sets the pinned state.
   *
   * **Unpinning requires the view to have actually moved up.** Distance from
   * the bottom is not sufficient on its own, because `stick()` runs in a
   * ResizeObserver callback and the `scroll` event that assignment queues is
   * not dispatched until the next frame's scroll steps — by which time React
   * may have committed another chunk. This handler reads live geometry, so it
   * would measure that growth as distance the user never opened up and unpin a
   * transcript that is faithfully following. A chunk tall enough to clear the
   * threshold in one frame (a table gaining rows, a code block appearing, the
   * hand-off from streaming blocks to the persisted message) would stop the
   * stream following, mid-stream, for no reason the user could see.
   *
   * Scrolling up is the one thing that *decreases* `scrollTop`; content
   * growing never does. So that, and not distance alone, is what unpins.
   */
  const settle = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const top = el.scrollTop
    const movedUp = top < lastTopRef.current - MOVED_UP_SLACK_PX
    lastTopRef.current = top
    const distance = el.scrollHeight - top - el.clientHeight
    if (distance <= BOTTOM_THRESHOLD_PX) {
      setPinned(true)
      return
    }
    if (movedUp) setPinned(false)
  }, [setPinned])

  // Keep the view at the bottom whenever the content grows and we are pinned.
  // A ResizeObserver rather than a render-keyed effect: it also catches the
  // reflows React does not re-render for — a code block laying out, an image
  // finishing, a collapsible opening, a partial markdown table becoming a real
  // one on the next chunk.
  //
  // Both boxes are observed, and both in their default content-box, because
  // the distance to the bottom moves for two independent reasons: the
  // transcript grows, and the *viewport* changes under it — the window is
  // resized, or the composer gains a line and the scroller's bottom padding
  // grows with it. The latter never resizes the content element, so watching
  // that alone left the newest line drifting under the composer.
  useEffect(() => {
    const container = containerRef.current
    const content = contentRef.current
    if (!container || !content) return
    let lastContentHeight = content.offsetHeight
    const ro = new ResizeObserver(() => {
      const contentHeight = content.offsetHeight
      const contentGrew = contentHeight > lastContentHeight
      lastContentHeight = contentHeight
      // Held against **new content** only. When the transcript did not grow,
      // the viewport moved — the composer gained a line, a banner appeared —
      // and the pointer is on the composer, not on a block; not following then
      // would slide the ask's own buttons under the composer overlay.
      if (pinnedRef.current && holdRef.current && contentGrew) {
        // Held: the view stays where it is. Growth still inside the band moves
        // nothing and needs no pill; growth past it unpins, which is what shows
        // the pill. Unpinning here cannot re-enter for the reason `settle()`
        // below cannot — the pill is a sibling of the observed boxes.
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight
        if (distance > BOTTOM_THRESHOLD_PX) setPinned(false)
        return
      }
      if (pinnedRef.current) {
        if (!wheelSuspendRef.current) stick()
        return
      }
      // Unpinned, and the content just changed size. Shrinking it can put the
      // view back inside the band without moving `scrollTop` at all — no clamp,
      // so no scroll event, so nothing would otherwise recompute and the pill
      // would linger a few pixels from the bottom. Safe to call here under the
      // `movedUp` rule: a resize never decreases `scrollTop`, so this can only
      // ever re-pin, never unpin.
      //
      // Safe from re-entry only while nothing `settle()` can toggle sits inside
      // an observed box. Today the "jump to latest" pill is a *sibling* of the
      // scroll container, so mounting and unmounting it resizes neither — an
      // invariant that lives in MessageStream, not here. Move the pill inside
      // and this becomes resize → settle → setPinned → render → resize.
      if (!leftRef.current) settle()
    })
    ro.observe(content)
    ro.observe(container)
    return () => ro.disconnect()
  }, [settle, stick])

  // The user's own scrolling is what decides pinned-ness. Any scroll that ends
  // away from the bottom unpins; any that ends at it re-pins, which is how the
  // user opts back into following mid-stream.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    // An upward wheel or trackpad gesture suspends sticking for
    // {@link WHEEL_SUSPEND_MS} — a chunk landing while the gesture is in
    // flight must not pull the view back out from under it, and the gesture
    // may not have reached `scrollTop` yet.
    //
    // The suspension is its own ref, never the pinned state. Setting the state
    // here would flash the "jump to latest" pill for any wheel too small to
    // leave the threshold; overwriting `pinnedRef` would destroy the very
    // value that has to be restored when the gesture turns out not to have
    // scrolled this container at all — the common case, since `wheel` bubbles
    // and the transcript is full of nested scrollers (a tool result's
    // `max-h-96 overflow-y-auto`, a patch block, a command result).
    const arm = (): void => {
      wheelSuspendRef.current = true
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current)
      wheelTimerRef.current = setTimeout(() => {
        wheelTimerRef.current = null
        wheelSuspendRef.current = false
        // Settle first, then catch up: whatever arrived during the suspension
        // was not stuck to, so a still-pinned transcript is behind the bottom.
        settle()
        if (pinnedRef.current && !holdRef.current) stick()
      }, WHEEL_SUSPEND_MS)
    }
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY >= 0) return
      if (!wheelSuspendRef.current) {
        suspendTopRef.current = el.scrollTop
        arm()
        return
      }
      // A suspension is already open. Extend it only if this container is the
      // thing actually moving.
      //
      // Refreshing on every wheel unconditionally would let a swallowed
      // gesture hold the suspension open for as long as the user keeps
      // scrolling — ten seconds of reading inside a tool result freezes the
      // transcript for ten seconds and then takes the whole catch-up in one
      // assignment, which is a jump, not the invisible resume the window is
      // supposed to be. Declining to extend turns that into a series of 150ms
      // pauses the user cannot see, each catching up a chunk or two, while a
      // gesture that *is* scrolling the transcript still holds the suspension
      // for its whole duration.
      //
      // This read inherits the main-thread lag WHEEL_SUSPEND_MS is written
      // against, so one event of a fast compositor-handled gesture can compare
      // equal and decline to extend. It is allowed to be wrong: later events in
      // the same gesture see the committed offset and re-arm, and a gesture
      // that has left the band was unpinned by its own scroll events, so the
      // trailing catch-up is skipped. What is left is a gesture still inside
      // the band, where being stuck back to the bottom is what the band means.
      if (el.scrollTop !== suspendTopRef.current) {
        suspendTopRef.current = el.scrollTop
        arm()
      }
    }
    const onScroll = (): void => {
      leftRef.current = false
      settle()
    }
    const onSuspend = (): void => {
      suspendTopRef.current = el.scrollTop
      arm()
    }
    const onLeave = (): void => {
      releaseSuspension()
      leftRef.current = true
      lastTopRef.current = el.scrollTop
      setPinned(false)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener(LEAVE_BOTTOM_EVENT, onLeave)
    el.addEventListener(SUSPEND_STICK_EVENT, onSuspend)
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener(LEAVE_BOTTOM_EVENT, onLeave)
      el.removeEventListener(SUSPEND_STICK_EVENT, onSuspend)
      // The flag as well as the timer. Dropping the timer alone would leave a
      // suspension that nothing is left to lift, and sticking would never
      // resume.
      releaseSuspension()
    }
  }, [releaseSuspension, setPinned, settle, stick])

  // A different chat is a different transcript: start at its bottom. Any
  // suspension belongs to the transcript being left, and holding it would open
  // the new one at the top and then jump it to the bottom when the timer fired.
  useLayoutEffect(() => {
    releaseSuspension()
    leftRef.current = false
    setPinned(true)
    stick()
  }, [releaseSuspension, resetKey, setPinned, stick])

  return { containerRef, contentRef, pinned, scrollToBottom }
}
