import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CONTEXT_MENU_ITEM, CONTEXT_MENU_SURFACE, ContextMenuTreeContext, ENABLED_MENU_ITEMS } from './ContextMenu'

/** How long the pointer rests on the item before its submenu opens, and away from both before it closes. */
export const SUBMENU_DELAY_MS = 150
/** How far a submenu laps over its parent's edge, so the two read as one cascade. */
export const SUBMENU_OVERLAP_PX = 4
/** The gap kept to the window's edges. */
const EDGE_PX = 8

type Rect = Pick<DOMRect, 'left' | 'right' | 'top'>

/**
 * Where a submenu goes: right of its parent menu, lapping over its edge by
 * {@link SUBMENU_OVERLAP_PX}, its top at the item's; on the left (lapping the
 * same) when the right has no room; clamped into the window vertically. Pure.
 */
export function submenuPosition(
  item: Pick<DOMRect, 'top'>,
  parent: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number }
): { left: number; top: number; side: 'right' | 'left' } {
  const right = parent.right - SUBMENU_OVERLAP_PX
  const fitsRight = right + size.width <= viewport.width - EDGE_PX
  const left = fitsRight ? right : Math.max(EDGE_PX, parent.left - size.width + SUBMENU_OVERLAP_PX)
  const top = Math.max(EDGE_PX, Math.min(item.top, viewport.height - size.height - EDGE_PX))
  return { left, top, side: fitsRight ? 'right' : 'left' }
}

const enabledItems = (root: HTMLElement | null): HTMLElement[] => Array.from(root?.querySelectorAll<HTMLElement>(ENABLED_MENU_ITEMS) ?? [])

/**
 * An item of a {@link ContextMenu} that opens a cascading submenu beside the
 * menu, as an OS menu does: the menu stays open. Opens on a rest of
 * {@link SUBMENU_DELAY_MS} over the item, a click, or ArrowRight / Enter /
 * Space (then with focus on its first item). Closes when the pointer rests on
 * another item of the parent for the same delay (a diagonal move toward the
 * submenu does not close it), on ArrowLeft or Escape inside it (focus back on
 * the item), and with the parent menu. It registers with the parent's menu
 * tree, so a press inside it is not outside the menu.
 *
 * The item is `role="menuitem"` with `aria-haspopup="menu"` and
 * `aria-expanded`; the submenu is portaled, `role="menu"`, named `label`.
 */
export function ContextSubmenuItem({
  label,
  trigger,
  disabled = false,
  className = CONTEXT_MENU_ITEM,
  surfaceClassName = CONTEXT_MENU_SURFACE,
  children
}: {
  /** The submenu's accessible name. */
  label: string
  /** What the item shows: its icon, its name, a count. A chevron is the caller's. */
  trigger: ReactNode
  disabled?: boolean
  className?: string
  /** The submenu's surface: its own width, fitted to its items. */
  surfaceClassName?: string
  children: ReactNode
}): React.JSX.Element {
  const tree = useContext(ContextMenuTreeContext)
  const itemRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  // Focus the first item once it opens: set by the keyboard (and a keyboard click), not by a hover.
  const focusFirst = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const id = useId()
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  const cancel = useCallback((): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }, [])
  const later = useCallback((run: () => void): void => {
    cancel()
    timer.current = setTimeout(() => { timer.current = null; run() }, SUBMENU_DELAY_MS)
  }, [cancel])
  useEffect(() => cancel, [cancel])

  const show = (withFocus: boolean): void => {
    cancel()
    focusFirst.current = withFocus
    if (open && withFocus) enabledItems(menuRef.current)[0]?.focus({ preventScroll: true })
    setOpen(true)
  }
  const hide = useCallback((returnFocus: boolean): void => {
    cancel()
    setOpen(false)
    setPosition(null)
    if (returnFocus) itemRef.current?.focus({ preventScroll: true })
  }, [cancel])

  // Resting on another item of the parent menu closes it; back on the item or in the submenu keeps it.
  useEffect(() => {
    if (!open) return
    const parent = itemRef.current?.closest<HTMLElement>('[role="menu"]')
    if (!parent) return
    const over = (event: PointerEvent): void => {
      const target = event.target as Node
      if (itemRef.current?.contains(target)) cancel()
      else later(() => hide(false))
    }
    parent.addEventListener('pointerover', over)
    return () => parent.removeEventListener('pointerover', over)
  }, [open, cancel, later, hide])

  // Part of the parent's tree while open; its presses never reach a dialog under it.
  const setMenu = useCallback((element: HTMLDivElement | null): void => {
    menuRef.current = element
  }, [])
  useLayoutEffect(() => {
    const element = menuRef.current
    if (!open || !element) return
    const unregister = tree?.register(element)
    const contain = (event: MouseEvent): void => event.stopPropagation()
    element.addEventListener('mousedown', contain)
    return () => {
      unregister?.()
      element.removeEventListener('mousedown', contain)
    }
  }, [open, tree])

  // Placed beside the parent once its size is known, and again when it changes.
  useLayoutEffect(() => {
    const element = menuRef.current
    const item = itemRef.current
    if (!open || !element || !item) return
    const place = (): void => {
      const parent = item.closest<HTMLElement>('[role="menu"]') ?? item
      const rect = element.getBoundingClientRect()
      const at = submenuPosition(item.getBoundingClientRect(), parent.getBoundingClientRect(), { width: rect.width, height: rect.height }, { width: window.innerWidth, height: window.innerHeight })
      setPosition({ left: at.left, top: at.top })
    }
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(element)
    return () => observer.disconnect()
  }, [open])

  // Once placed (a hidden element takes no focus), a keyboard opening hands focus to the first item.
  useLayoutEffect(() => {
    if (!position || !focusFirst.current) return
    focusFirst.current = false
    enabledItems(menuRef.current)[0]?.focus({ preventScroll: true })
  }, [position])

  const onItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      show(true)
    }
  }

  // Keys inside the submenu are its own: they must not move the parent's focus (React bubbles them up the tree).
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab') return
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      hide(true)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    event.stopPropagation()
    const items = enabledItems(menuRef.current)
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLElement)
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
  }

  return (
    <>
      <button
        ref={itemRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        className={className}
        // A keyboard click (Enter, Space) carries no pointer position: then the first item takes focus.
        onClick={(event) => show(event.detail === 0)}
        onKeyDown={onItemKeyDown}
        onPointerEnter={() => { if (!open) later(() => show(false)) }}
        onPointerLeave={() => { if (!open) cancel() }}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div
            ref={setMenu}
            id={id}
            role="menu"
            aria-label={label}
            onKeyDown={onMenuKeyDown}
            onPointerEnter={cancel}
            onContextMenu={(event) => event.preventDefault()}
            // Measured hidden first, then placed: it never shows anywhere but beside its parent.
            style={{ position: 'fixed', left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? 'visible' : 'hidden' }}
            className={surfaceClassName}
          >
            {children}
          </div>,
          document.body
        )}
    </>
  )
}
