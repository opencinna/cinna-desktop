import { useEffect, useRef } from 'react'
import { useAgentStatus } from './useAgentStatus'
import { useUIStore } from '../stores/ui.store'
import { SEVERITY_HEX, worstSeverity, type Severity } from '../constants/agentSeverity'
import { TRAY_MARK_PATH } from '../constants/trayMark'

// Logical icon is 16pt; the menu bar is retina, so render the buffer at 2x and
// tell the main process the scale factor when building the NativeImage.
const SIZE = 32
// The mark fills a 15pt box, centred, like the system's own menu-bar glyphs.
const MARK_BOX = 30

interface TrayIconImage {
  dataUrl: string
  /** No severity dot: a single-colour glyph macOS may tint to the menu bar itself. */
  template: boolean
}

function renderTrayIcon(worst: Severity | null, systemDark: boolean): TrayIconImage | null {
  const canvas = document.createElement('canvas')
  canvas.width = SIZE
  canvas.height = SIZE
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  // Template images are tinted by macOS from their alpha alone; the colour here
  // is for the coloured-dot variant and for platforms without template images,
  // where it follows the OS appearance: light on a dark bar, dark on a light one.
  const glyph = systemDark ? '#f5f5f5' : '#1a1a1a'

  const offset = (SIZE - MARK_BOX) / 2
  ctx.save()
  ctx.translate(offset, offset)
  ctx.scale(MARK_BOX / 100, MARK_BOX / 100)
  ctx.fillStyle = glyph
  ctx.fill(new Path2D(TRAY_MARK_PATH), 'evenodd')
  ctx.restore()

  if (worst) {
    const cx = SIZE - 6
    const cy = 6
    // Clear a ring around the dot so it reads apart from the mark's arc beneath.
    ctx.globalCompositeOperation = 'destination-out'
    ctx.beginPath()
    ctx.arc(cx, cy, 7.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.globalCompositeOperation = 'source-over'
    ctx.beginPath()
    ctx.arc(cx, cy, 5, 0, Math.PI * 2)
    ctx.fillStyle = SEVERITY_HEX[worst]
    ctx.fill()
  }

  return { dataUrl: canvas.toDataURL('image/png'), template: worst === null }
}

/**
 * Drives the menu-bar tray icon from the main window. Renders the Cinna mark + a
 * severity-colored dot (worst severity across the user's unmuted agents) to a canvas
 * and pushes it to the main process, which owns the `Tray`. Also wires the tray
 * popup's "Start Chat" action back into the in-app preselect flow.
 *
 * Mount once, in the main window only.
 */
export function useTrayIcon(): void {
  const { active: statuses } = useAgentStatus()
  const worst = worstSeverity(statuses)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const setPendingAgentId = useUIStore((s) => s.setPendingAgentId)
  const setAgentStatusOpen = useUIStore((s) => s.setAgentStatusOpen)
  const setAgentStatusDetailId = useUIStore((s) => s.setAgentStatusDetailId)
  const setLogsOpen = useUIStore((s) => s.setLogsOpen)

  const tooltip =
    statuses.length === 0
      ? 'Cinna — agent status'
      : `Cinna — ${statuses.length} agent${statuses.length === 1 ? '' : 's'}${worst ? ` · worst: ${worst}` : ''}`

  // Keep the latest push function in a ref so the request-icon listener (mounted
  // once) always re-pushes with the current severity/tooltip.
  const pushRef = useRef<() => void>(() => {})

  useEffect(() => {
    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const push = (): void => {
      const image = renderTrayIcon(worst, mql.matches)
      if (image) window.api.tray.setImage(image.dataUrl, tooltip, image.template)
    }
    pushRef.current = push
    push()
    mql.addEventListener('change', push)
    return () => mql.removeEventListener('change', push)
  }, [worst, tooltip])

  // Main fires `tray:request-icon` after (re-)creating the Tray — e.g. when the
  // user toggles "Enable Tray Icon" back on at runtime. Re-push so the fresh
  // Tray gets the mark instead of the placeholder image.
  useEffect(() => {
    return window.api.tray.onRequestIcon(() => pushRef.current())
  }, [])

  useEffect(() => {
    return window.api.tray.onFocusChat(({ agentId }) => {
      // Clear any open overlay so the chat page isn't left hidden underneath.
      setLogsOpen(false)
      setAgentStatusOpen(false)
      setAgentStatusDetailId(null)
      setActiveView('chat')
      setPendingAgentId(agentId)
    })
  }, [setActiveView, setPendingAgentId, setLogsOpen, setAgentStatusOpen, setAgentStatusDetailId])

  useEffect(() => {
    return window.api.tray.onFocusStatus(({ agentId }) => {
      setAgentStatusDetailId(agentId)
      setAgentStatusOpen(true)
    })
  }, [setAgentStatusOpen, setAgentStatusDetailId])
}
