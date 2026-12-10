import { useEffect, useRef, useState } from 'react'
import { Circle, X } from 'lucide-react'
import { useAppSettings } from '../hooks/useAppSettings'
import { useUIStore, type QuickNavColumn } from '../stores/ui.store'
import type { ControllerEvent } from '../../../shared/externalController/protocol'
import { QUICK_NAV_COLUMN_TITLE, QUICK_NAV_COLUMNS, type QuickNavItem, type QuickNavItemState } from './quickNavModel'
import { LiveSessionsFeed } from './liveFeed'
import { useExternalControllerStore } from './store'
import { useQuickNavController } from './useQuickNavController'

const FADE_MS = 350

/** The overlay's keys, as the controller's events: arrows move, Enter is a click, Esc a long click. */
const KEY_EVENTS: Record<string, ControllerEvent> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'click',
  Escape: 'long-click'
}

const EMPTY_LINE: Record<QuickNavColumn, string> = {
  recent: 'No recent sessions.',
  tasks: 'No tasks.'
}

const STATE_DOT: Partial<Record<QuickNavItemState, string>> = {
  running: 'text-[var(--color-accent)] motion-safe:animate-pulse',
  held: 'text-[var(--color-warning)]',
  error: 'text-[var(--color-danger)]'
}

/**
 * Quick Navigation, the external controller's overlay: recent sessions in
 * the centre (the default focus) and tasks to their right. Exists only while
 * the experimental controller API is on; turning it off closes the overlay.
 */
export function QuickNavOverlay(): React.JSX.Element | null {
  const { data: settings } = useAppSettings()
  const enabled = settings?.experimentalControllerApi === true
  const primaryId = useExternalControllerStore((s) => s.primaryId)
  useEffect(() => {
    if (!enabled && useUIStore.getState().quickNavOpen) useUIStore.getState().setQuickNavOpen(false)
  }, [enabled])
  if (!enabled) return null
  return (
    <>
      <QuickNavHost />
      {primaryId && <LiveSessionsFeed key={primaryId} />}
    </>
  )
}

function QuickNavHost(): React.JSX.Element | null {
  const { columns, router } = useQuickNavController()
  const open = useUIStore((s) => s.quickNavOpen)
  const column = useUIStore((s) => s.quickNavColumn)
  const index = useUIStore((s) => s.quickNavIndex)
  const [mounted, setMounted] = useState(open)
  const [visible, setVisible] = useState(open)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) {
      setMounted(true)
      const id = requestAnimationFrame(() => setVisible(true))
      return () => cancelAnimationFrame(id)
    }
    setVisible(false)
    const t = setTimeout(() => setMounted(false), FADE_MS)
    return () => clearTimeout(t)
  }, [open])

  // Focus moves into the overlay, so keys never reach the composer under it,
  // and returns to where it was on close.
  const returnFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      return
    }
    const previous = returnFocus.current
    returnFocus.current = null
    if (previous?.isConnected) previous.focus()
  }, [open])
  useEffect(() => {
    if (open && mounted) panelRef.current?.focus()
  }, [open, mounted])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return
      const ev = KEY_EVENTS[event.key]
      if (!ev) return
      // A modal opened above the overlay keeps its own Enter and Esc: only
      // keys from the panel (or from nowhere in particular) are the overlay's.
      const target = event.target
      if (target instanceof Element && target !== document.body && !panelRef.current?.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      router.current?.handle({ ev })
    }
    // Capture: ahead of the composer's own Esc and Enter.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, router])

  const focusedIndex = Math.max(0, Math.min(index, columns[column].length - 1))
  const focusedId = columns[column].length > 0 ? `quicknav-${column}-${focusedIndex}` : undefined
  useEffect(() => {
    if (!focusedId) return
    document.getElementById(focusedId)?.scrollIntoView?.({ block: 'nearest' })
  }, [focusedId])

  if (!mounted) return null

  const close = (): void => useUIStore.getState().setQuickNavOpen(false)
  const pick = (col: QuickNavColumn, i: number): void => {
    useUIStore.getState().setQuickNavFocus(col, i)
    router.current?.handle({ ev: 'click' })
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quick Navigation"
      className={`fixed inset-0 z-50 flex items-stretch justify-stretch bg-[var(--color-overlay-backdrop)] backdrop-blur-sm transition-opacity ease-out ${
        visible ? 'opacity-100' : 'opacity-0'
      }`}
      style={{ padding: '5vmin', transitionDuration: `${FADE_MS}ms` }}
      onClick={close}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        aria-activedescendant={focusedId}
        onClick={(e) => e.stopPropagation()}
        className="relative flex-1 flex flex-col rounded-xl overflow-hidden border border-[var(--color-border)] bg-[var(--color-overlay-panel)] backdrop-blur-md shadow-2xl outline-none"
      >
        <button
          type="button"
          onClick={close}
          className="absolute top-2 right-2 z-10 p-1.5 rounded-md text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors"
          title="Close"
          aria-label="Close"
        >
          <X size={14} />
        </button>
        <div className="flex items-center gap-2 px-4 pt-3 pb-2 pr-12">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">Quick Navigation</span>
        </div>
        {/* Three equal tracks: nothing left of Recent yet, so Recent sits in the centre. */}
        <div className="flex-1 min-h-0 grid grid-cols-3 gap-4 px-4 pb-4">
          <div aria-hidden="true" />
          {QUICK_NAV_COLUMNS.map((col) => (
            <QuickNavColumnList
              key={col}
              column={col}
              items={columns[col]}
              focused={col === column ? focusedIndex : null}
              onPick={(i) => pick(col, i)}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

function QuickNavColumnList({
  column,
  items,
  focused,
  onPick
}: {
  column: QuickNavColumn
  items: readonly QuickNavItem[]
  focused: number | null
  onPick: (index: number) => void
}): React.JSX.Element {
  const title = QUICK_NAV_COLUMN_TITLE[column]
  return (
    <section className="min-h-0 flex flex-col">
      <h3 className="px-1 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">{title}</h3>
      {items.length === 0 ? (
        <p className="px-1 text-[10px] text-[var(--color-text-muted)]">{EMPTY_LINE[column]}</p>
      ) : (
        <ul role="listbox" aria-label={title} className="min-h-0 flex-1 overflow-y-auto space-y-1 p-0.5">
          {items.map((item, i) => {
            const isFocused = focused === i
            // A task always shows its status word, with the running dot before it;
            // a session shows a dot only while running or held.
            const dot = column === 'tasks' && item.state !== 'running' ? undefined : STATE_DOT[item.state]
            return (
              <li
                key={item.id}
                id={`quicknav-${column}-${i}`}
                role="option"
                aria-selected={isFocused}
                onClick={() => onPick(i)}
                className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer transition-colors ${
                  isFocused
                    ? 'border-[var(--color-accent)] bg-[var(--color-bg-hover)] ring-2 ring-[var(--color-accent)]'
                    : 'border-[var(--color-border)] bg-[var(--color-bg-secondary)] hover:bg-[var(--color-bg-hover)]'
                }`}
              >
                <span className="min-w-0 flex-1 truncate text-xs text-[var(--color-text)]">{item.title}</span>
                {dot && (
                  <span className="shrink-0 inline-flex">
                    <Circle size={6} aria-hidden="true" className={`fill-current ${dot}`} />
                    {column !== 'tasks' && <span className="sr-only">{item.sub}</span>}
                  </span>
                )}
                {column === 'tasks' && (
                  <span className="shrink-0 text-[10px] text-[var(--color-text-muted)]">{item.sub}</span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
