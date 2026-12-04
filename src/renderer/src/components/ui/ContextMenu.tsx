import { createContext, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MENU_ITEM, MENU_SURFACE } from '../agents/local/OpenInMenu'
import { unwrapIpcError } from '../../utils/ipcError'

/** One item of a right-click menu: the shared menu row, with a keyboard focus mark. */
export const CONTEXT_MENU_ITEM = `${MENU_ITEM} focus-visible:bg-[var(--color-bg-hover)] focus-visible:outline-none`
/** The menu surface, narrower than `OpenInMenu`'s. */
export const CONTEXT_MENU_SURFACE = MENU_SURFACE.replace('w-56', 'w-44')

/**
 * The menu tree a {@link ContextMenu} heads: each cascading submenu
 * (`ContextSubmenu`) registers its surface, so a press, a key or a focus move
 * inside one is not "outside" the menu, and only a press outside the whole
 * tree closes it.
 */
export interface ContextMenuTree {
  /** Add a submenu's surface to the tree; answers its removal. */
  register(element: HTMLElement): () => void
}

export const ContextMenuTreeContext = createContext<ContextMenuTree | null>(null)

/** Every kind of menu row takes focus and arrow-key moves: plain, radio and checkbox items. */
export const ENABLED_MENU_ITEMS = ['menuitem', 'menuitemradio', 'menuitemcheckbox'].map((role) => `[role="${role}"]:not(:disabled)`).join(',')
const ENABLED_ITEMS = ENABLED_MENU_ITEMS

interface ContextMenuProps {
  /** The pointer, where the menu opens; clamped to the viewport. */
  x: number
  y: number
  /**
   * What the menu was opened on: a scroll of anything containing it that moves
   * it closes the menu. Without one, any scroll closes it.
   */
  anchor: HTMLElement | null
  /** The menu's accessible name. */
  label: string
  /** A failed pick's reason, shown last in the menu. */
  error?: string | null
  /**
   * Which edge `x` names: the menu's left edge (a pointer, a trigger at the
   * start of a line), or its right edge, for a trigger at the end of a row
   * whose menu would otherwise hang past it.
   */
  align?: 'left' | 'right'
  className?: string
  onClose: () => void
  children: ReactNode
}

/**
 * The shell of a right-click menu. Portaled, opened at the pointer and kept
 * inside the window; the first enabled item takes focus and the arrow keys
 * move between items. Closes on Escape, Tab, an outside click, a scroll that
 * moves the anchor (one that leaves it in place does not), a resize and the
 * window losing focus. Closing on a pick is the caller's: see
 * {@link useContextMenuAction}. Escape and presses inside it stop at the
 * menu, so a dialog it was opened from stays open.
 */
export function ContextMenu({
  x, y, anchor, label, error, align = 'left', className = CONTEXT_MENU_SURFACE, onClose, children
}: ContextMenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  // The submenus open under this menu: part of it for an outside press and for Escape.
  const submenus = useRef(new Set<HTMLElement>())
  const tree = useMemo<ContextMenuTree>(() => ({
    register: (element) => {
      submenus.current.add(element)
      return () => { submenus.current.delete(element) }
    }
  }), [])
  const inTree = (target: Node | null): boolean =>
    !!target && (!!ref.current?.contains(target) || [...submenus.current].some((element) => element.contains(target)))
  const [position, setPosition] = useState<{ left: number; top?: number; bottom?: number }>({ left: x, top: y })
  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    const clamp = (): void => {
      const rect = menu.getBoundingClientRect()
      const start = align === 'right' ? x - rect.width : x
      const left = Math.max(8, Math.min(start, window.innerWidth - rect.width - 8))
      // Pushed up to fit, the bottom edge stays put and anything arriving later
      // (an error line, a late item) grows the menu upward. Re-decided on every
      // size change: content shrinking back to fit below the pointer (a retried
      // pick clearing its error) returns the menu to where it opened.
      const pushedUp = y + rect.height > window.innerHeight - 8
      // Taller than the window: pin the top, as nothing else can show it whole.
      if (pushedUp && rect.height <= window.innerHeight - 16) setPosition({ left, bottom: 8 })
      else setPosition({ left, top: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) })
    }
    clamp()
    // An item whose condition resolves after opening grows the menu; keep it inside the window.
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(clamp)
    observer.observe(menu)
    return () => observer.disconnect()
  }, [x, y, error, align])

  // Where the anchor sat when the menu opened. A scroll event can arrive after
  // the menu opened for a scroll that ended before it (a scroll into view just
  // before the click, momentum settling); only a scroll that moves the anchor
  // away from the menu closes it.
  const anchorAt = useRef<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const rect = anchor?.getBoundingClientRect()
    anchorAt.current = rect ? { left: rect.left, top: rect.top } : null
  }, [anchor])

  // Once, on opening: a caller's inline onClose changes on every render of its
  // own, and that must not pull the focus back from the item the user moved to.
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>(ENABLED_ITEMS)?.focus({ preventScroll: true })
  }, [])

  useLayoutEffect(() => {
    const outside = (event: PointerEvent): void => {
      if (!inTree(event.target as Node)) onClose()
    }
    // Escape is the menu's alone: a dialog under it (a window listener) must
    // not close as well. An Escape inside a submenu closes that submenu only (its own handler).
    const escape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if ([...submenus.current].some((element) => element.contains(event.target as Node))) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    // A press inside the menu is not a press outside whatever opened it: a
    // dialog or the catalog that closes on an outside mousedown would
    // otherwise close under the item being picked, since the menu is portaled
    // to <body>.
    const menu = ref.current
    const contain = (event: MouseEvent): void => event.stopPropagation()
    menu?.addEventListener('mousedown', contain)
    // Only a scroller holding the anchor moves it; the transcript scrolls on
    // its own while a turn streams and must not close the menu.
    const scroll = (event: Event): void => {
      if (event.target instanceof Node && anchor && !event.target.contains(anchor)) return
      const at = anchorAt.current
      if (anchor && at) {
        const rect = anchor.getBoundingClientRect()
        if (Math.abs(rect.left - at.left) <= 1 && Math.abs(rect.top - at.top) <= 1) return
      }
      onClose()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    return () => {
      menu?.removeEventListener('mousedown', contain)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose, anchor])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>(ENABLED_ITEMS) ?? [])
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
  }

  const errorLine = <p role="alert" className="break-words px-2 py-1.5 text-xs text-[var(--color-danger)]">{error}</p>

  return createPortal(
    <ContextMenuTreeContext.Provider value={tree}>
      <div
        ref={ref}
        role="menu"
        aria-label={label}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => event.preventDefault()}
        style={{ position: 'fixed', ...position }}
        className={className}
      >
        {/* Pinned to the bottom, the menu grows upward: the error goes above the
            items so the one just clicked stays under the pointer. */}
        {error && position.bottom !== undefined && errorLine}
        {children}
        {error && position.bottom === undefined && errorLine}
      </div>
    </ContextMenuTreeContext.Provider>,
    document.body
  )
}

/**
 * A menu pick that can fail: one at a time, the menu closes when it succeeds
 * and stays open with the reason when it does not (ux_rules §6).
 */
export function useContextMenuAction(onClose: () => void): {
  busy: boolean
  error: string | null
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>
} {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const run = useCallback(async (action: () => Promise<unknown>, fallback: string): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      await action()
      busyRef.current = false
      onClose()
    } catch (err) {
      busyRef.current = false
      setError(unwrapIpcError(err, fallback))
      setBusy(false)
    }
  }, [onClose])
  return { busy, error, run }
}
