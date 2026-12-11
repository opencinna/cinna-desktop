import type { AgentStatusSeverity } from '../../../shared/agentStatus'

// For future UI evaluation; not wired in.
//
// The tray draws its severity dot onto the icon, so on macOS that image can't be
// a template: its glyph colour follows the system appearance, not the menu bar,
// whose shade also follows the wallpaper and which no API reports. Dark mode on
// a light wallpaper therefore draws a light glyph on a light bar.
//
// The variant tried on 2026-12-11 kept the mark a template image at all times
// and put the dot beside it as tray title text, which Electron renders with ANSI
// colours on macOS (`tray.setTitle(severityTitle(worst))`). The glyph then
// matched the bar, but the text dot looked out of place at both ● and • sizes.
// It is kept here for a later attempt.

const SEVERITY_ANSI: Record<AgentStatusSeverity, string | null> = {
  error: '31',
  warning: '33',
  info: '36',
  ok: '32',
  unknown: null
}

/** A macOS tray title: a dot in the severity's ANSI colour, or nothing. */
export function severityTitle(severity: AgentStatusSeverity | null): string {
  if (!severity) return ''
  const code = SEVERITY_ANSI[severity]
  return code ? `\x1b[${code}m•\x1b[0m` : '•'
}
