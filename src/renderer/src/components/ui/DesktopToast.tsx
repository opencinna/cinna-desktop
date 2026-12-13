import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Info, Loader2, Undo2, X, XCircle } from 'lucide-react'
import { useToastStore, type ToastItem, type ToastKind } from '../../stores/toast.store'
import { unwrapIpcError } from '../../utils/ipcError'
import { useUIStore } from '../../stores/ui.store'

/** A kind adds its icon and a tinted border; a toast without one stays plain. */
const KINDS: Record<ToastKind, { icon: typeof Info; color: string; label: string }> = {
  info: { icon: Info, color: 'var(--color-severity-info)', label: 'Info' },
  success: { icon: CheckCircle2, color: 'var(--color-success)', label: 'Done' },
  warning: { icon: AlertTriangle, color: 'var(--color-warning)', label: 'Warning' },
  error: { icon: XCircle, color: 'var(--color-danger)', label: 'Error' }
}

const DEFAULT_MS = 10000

/**
 * The composer's action size (Send, Stop: 28 px tall, `rounded-lg`), with a
 * label, so the toast's one step is as easy to hit as the composer's.
 */
const ACTION_BUTTON =
  'ambient-button inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-2.5 text-xs font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)] aria-disabled:cursor-default aria-disabled:opacity-60 aria-disabled:hover:bg-transparent'

/** Closes only the toast it was opened for, never one that replaced it. */
function dismissIfCurrent(id: number): void {
  const store = useToastStore.getState()
  if (store.toast?.id === id) store.dismiss()
}

export function DesktopToast(): React.JSX.Element | null {
  const toast = useToastStore((s) => s.toast)
  return toast ? <ToastCard key={toast.id} toast={toast} /> : null
}

function ToastCard({ toast }: { toast: ToastItem }): React.JSX.Element {
  const [hovered, setHovered] = useState(false)
  const [running, setRunning] = useState(false)
  /** Time left, kept across pauses: the pointer on it, or its step in flight. */
  const remaining = useRef(toast.durationMs ?? DEFAULT_MS)
  const paused = hovered || running
  useEffect(() => {
    if (paused) return
    const started = Date.now()
    const timer = window.setTimeout(() => dismissIfCurrent(toast.id), remaining.current)
    return () => {
      window.clearTimeout(timer)
      remaining.current = Math.max(0, remaining.current - (Date.now() - started))
    }
  }, [paused, toast.id])

  const runAction = async (): Promise<void> => {
    const action = toast.action
    if (!action || running) return
    setRunning(true)
    try {
      await action.run()
      dismissIfCurrent(toast.id)
    } catch (err) {
      // Said even if a newer toast took this one's place: a step that did not
      // happen must not pass in silence (ux_rules §6).
      useToastStore.getState().show(unwrapIpcError(err, action.failure ?? 'That didn’t work; try again.'), { link: null, kind: 'error' })
    } finally {
      setRunning(false)
    }
  }

  const link = toast.link
  const kind = toast.kind ? KINDS[toast.kind] : null
  const Icon = kind?.icon
  const action = toast.action
  return <div
    role={toast.kind === 'error' ? 'alert' : 'status'}
    data-testid="desktop-toast"
    onMouseEnter={() => setHovered(true)}
    onMouseLeave={() => setHovered(false)}
    style={kind ? { borderColor: `color-mix(in srgb, ${kind.color} 45%, transparent)` } : undefined}
    className={`app-popover-surface fixed bottom-5 left-1/2 z-50 flex max-w-lg -translate-x-1/2 gap-3 rounded-lg border border-[var(--color-border)] px-4 py-3 text-xs shadow-lg ${action ? 'items-center py-2.5 pr-3' : 'items-start'}`}
  >
    {Icon && <Icon size={14} aria-label={kind.label} style={{ color: kind.color }} className="mt-px shrink-0" />}
    <div className="min-w-0 space-y-1">
      <p className="break-words">{toast.message}</p>
      {link && <button type="button" onClick={() => { useUIStore.getState().setSettingsMenu(link.settingsMenu); useUIStore.getState().setActiveView('settings'); dismissIfCurrent(toast.id) }} className="text-[var(--color-accent)]">{link.label}</button>}
    </div>
    {action && (
      <button type="button" data-testid="toast-action" aria-disabled={running || undefined} aria-busy={running || undefined} onClick={() => void runAction()} className={ACTION_BUTTON}>
        {running ? <Loader2 size={14} className="animate-spin" /> : action.label === 'Undo' ? <Undo2 size={14} /> : null}
        {action.label}
      </button>
    )}
    <button type="button" aria-label="Dismiss notification" onClick={() => dismissIfCurrent(toast.id)} className="shrink-0 text-[var(--color-text-muted)]"><X size={14} /></button>
  </div>
}
