import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useUIStore } from '../../stores/ui.store'

/** How long a leaving row fades; `chat-row-leaving` in main.css runs as long. */
export const ROW_FADE_OUT_MS = 110
/** How long the rows and headers around them slide to their new places. */
const ROW_SLIDE_MS = 180

/** The rows fading out, as {@link chatRowKey}s: they take no clicks and answer no reveal. */
export const LeavingRowsContext = createContext<ReadonlySet<string>>(new Set())

/** A row by where it is drawn: the same chat in another block or group is another row. */
export function chatRowKey(place: string, chatId: string): string {
  return `${place}/${chatId}`
}

function motionAllowed(): boolean {
  return typeof window.matchMedia === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function topsOf(list: HTMLElement | null): Map<Element, number> {
  return new Map([...(list?.querySelectorAll('[data-chat-row], [data-chat-group]') ?? [])].map((el) => [el, el.getBoundingClientRect().top]))
}

function slideFrom(list: HTMLElement | null, before: Map<Element, number>): void {
  for (const [el, top] of topsOf(list)) {
    const was = before.get(el)
    if (was === undefined || Math.abs(was - top) < 1 || !el.animate) continue
    el.animate([{ transform: `translateY(${was - top}px)` }, { transform: 'none' }], { duration: ROW_SLIDE_MS, easing: 'ease-out' })
  }
}

/**
 * The Chats list as it should be on screen. When rows go (a chat moves to
 * another block, is deleted, its group closes), the list as last drawn stays
 * for a moment with those rows fading, then the new one takes its place: the
 * rows around them slide there, once, while a row in a new place fades in. Only the drawing waits. At once with Extra UI
 * animation off or reduced motion.
 */
export function useFadingRows(tree: ReactNode, keys: string[], list: RefObject<HTMLElement | null>): { tree: ReactNode; leaving: ReadonlySet<string> } {
  const animate = useUIStore((s) => s.extraUIAnimation)
  const [held, setHeld] = useState<{ tree: ReactNode; keys: string[] } | null>(null)
  const drawn = useRef({ tree, keys })
  // The hold is over: draw the list as it is now, whatever else has gone since.
  const accept = useRef(false)
  const tops = useRef<Map<Element, number> | null>(null)

  const now = new Set(keys)
  const gone = (held ?? drawn.current).keys.filter((key) => !now.has(key))
  if (!held && !accept.current && gone.length > 0 && animate && motionAllowed()) setHeld(drawn.current)

  useLayoutEffect(() => {
    if (held) return
    drawn.current = { tree, keys }
    accept.current = false
    const before = tops.current
    tops.current = null
    if (before) slideFrom(list.current, before)
  })
  useEffect(() => {
    if (!held) return
    const timer = setTimeout(() => {
      accept.current = true
      tops.current = topsOf(list.current)
      setHeld(null)
    }, ROW_FADE_OUT_MS)
    return () => clearTimeout(timer)
  }, [held, list])

  const goneKey = held ? JSON.stringify(gone) : '[]'
  const leaving = useMemo(() => new Set(JSON.parse(goneKey) as string[]), [goneKey])
  return { tree: held ? held.tree : tree, leaving }
}
