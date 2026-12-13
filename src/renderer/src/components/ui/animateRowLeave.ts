import { ROW_FADE_OUT_MS } from '../chat/useFadingRows'

/** The collapse after the fade, the sidebar's slide length (`useFadingRows`). */
const COLLAPSE_MS = 180

/**
 * A card leaving a list on the user's step (an archived Inbox message): it
 * fades as a sidebar chat row does, then folds its height, padding, border and
 * the gap above it to nothing, so the cards below close up instead of jumping.
 * Resolves once it is gone; the caller then drops it from the data. The card
 * stays folded (`fill: forwards`) until React unmounts it.
 *
 * Instant where there is nothing to animate with (tests) or the user asks for
 * reduced motion.
 */
export async function animateRowLeave(el: HTMLElement | null): Promise<void> {
  if (!el || typeof el.animate !== 'function') return
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  try {
    await el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ROW_FADE_OUT_MS, easing: 'ease-out', fill: 'forwards' }).finished
    const style = getComputedStyle(el)
    el.style.overflow = 'hidden'
    await el.animate([
      {
        height: `${el.offsetHeight}px`,
        marginTop: style.marginTop,
        paddingTop: style.paddingTop,
        paddingBottom: style.paddingBottom,
        borderTopWidth: style.borderTopWidth,
        borderBottomWidth: style.borderBottomWidth
      },
      { height: '0px', marginTop: '0px', paddingTop: '0px', paddingBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' }
    ], { duration: COLLAPSE_MS, easing: 'ease-out', fill: 'forwards' }).finished
  } catch {
    // Cancelled (the card unmounted mid-way): nothing left to wait for.
  }
}

/** Undoes {@link animateRowLeave} on a card that is staying after all (Undo pressed mid-fade). */
export function restoreRow(el: HTMLElement | null): void {
  if (!el) return
  el.getAnimations?.().forEach((animation) => animation.cancel())
  el.style.overflow = ''
}
