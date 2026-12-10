import type { ControllerMode, ControllerOutput, ScreenMessage } from '../../../shared/externalController/protocol'
import type { QuickNavColumn } from '../stores/ui.store'
import { liveEye1, liveEye2, type LiveView } from './liveEyes'
import { QUICK_NAV_COLUMN_SHORT_TITLE, type QuickNavColumns, type QuickNavItem } from './quickNavModel'
import type { FreshSessionState } from './session'
import type { ControllerVoicePhase } from './voiceBridge'

/**
 * What the controller shows: its mode and both screens, derived from the
 * app's state. Eye 1 is the main screen (where you are, the list, the
 * recording), eye 2 the status beside it. `derive` is pure; the publisher
 * sends only what changed since the last send to the primary link.
 */

/** At most this many list rows fit a screen. */
export const SCREEN_LIST_ROWS = 5

export interface PublisherInput {
  quickNav: { open: boolean; column: QuickNavColumn; index: number }
  columns: QuickNavColumns
  voice: { phase: ControllerVoicePhase; secs: number; level: number; notice: string | null }
  /** The session open in the chat view, or null. */
  session: { title: string; state: QuickNavItem['state']; sub: string } | null
  /** The controller may scroll the open session (D10): the scroll stream is wanted. */
  scrollContext: boolean
  /** The transcript position gauge (0–100, 100 = latest) while scrolling, else null. */
  scrollPosition: number | null
  /** The live sessions for both screens; null when nothing is known of them. */
  live: LiveView | null
  /** The screen kinds the controller draws. */
  kinds: readonly string[]
}

/** Up to {@link SCREEN_LIST_ROWS} rows around the focus, and the focus's place among them. */
export function listWindow(count: number, focus: number, rows = SCREEN_LIST_ROWS): { start: number; end: number } {
  if (count <= rows) return { start: 0, end: count }
  const start = Math.max(0, Math.min(focus - Math.floor(rows / 2), count - rows))
  return { start, end: start + rows }
}

function statusOf(eye: 1 | 2, item: { title: string; state: QuickNavItem['state']; sub: string }): ScreenMessage {
  return { t: 'scr', eye, kind: 'status', title: item.title, sub: item.sub, state: item.state }
}

/** Eye 2 while the controller scrolls: where the transcript is, 100% at the latest message. */
function gauge(item: { title: string; state: QuickNavItem['state']; sub: string }, position: number): ScreenMessage {
  return { t: 'scr', eye: 2, kind: 'status', title: item.title, sub: item.sub, value: position, unit: '%', state: item.state }
}

function text(eye: 1 | 2, title: string, sub?: string): ScreenMessage {
  return sub ? { t: 'scr', eye, kind: 'text', title, sub } : { t: 'scr', eye, kind: 'text', title }
}

export function derive(input: PublisherInput): FreshSessionState {
  const { voice, session } = input
  const sessionTitle = session?.title ?? 'Cinna'
  const scroll = input.scrollContext
  if (voice.phase === 'recording') {
    return { mode: 'recording', screens: [{ t: 'scr', eye: 1, kind: 'rec', secs: voice.secs, level: voice.level }, text(2, 'Listening')], scroll }
  }
  if (voice.phase === 'sending') {
    return { mode: 'sending', screens: [text(1, sessionTitle), text(2, 'Sending')], scroll }
  }
  if (input.quickNav.open && voice.phase === 'idle') {
    const { column } = input.quickNav
    const items = input.columns[column]
    const focus = Math.max(0, Math.min(input.quickNav.index, items.length - 1))
    const { start, end } = listWindow(items.length, focus)
    const list: ScreenMessage = {
      t: 'scr',
      eye: 1,
      kind: 'list',
      title: QUICK_NAV_COLUMN_SHORT_TITLE[column],
      items: items.slice(start, end).map((item) => item.title),
      ...(items.length > 0 ? { sel: focus - start } : {})
    }
    const focused = items[focus]
    return { mode: 'quicknav', screens: [list, focused ? statusOf(2, focused) : text(2, column === 'recent' ? 'No sessions' : 'No tasks')], scroll }
  }
  // Idle (and the moment a voice start waits for its composer). A notice
  // ("Sent", "Voice unavailable") outranks the scroll gauge, which outranks
  // the live sessions.
  const { live } = input
  const gauged = live ? liveEye1(live, input.kinds) : null
  const where = live ? liveEye2(live, input.kinds) : null
  const covered = voice.notice !== null || (session !== null && input.scrollPosition !== null)
  const eye2 = voice.notice
    ? text(2, voice.notice)
    : session && input.scrollPosition !== null
      ? gauge(session, input.scrollPosition)
      : (where ?? (session ? statusOf(2, session) : text(2, 'No session')))
  const paced: [boolean, boolean] = [gauged !== null, where !== null && !covered]
  return { mode: 'idle', screens: [gauged ?? text(1, sessionTitle), eye2], scroll, ...(paced[0] || paced[1] ? { paced } : {}) }
}

/** The live screens change at most this often (5 Hz). */
export const PACED_SCREEN_MS = 200

/**
 * Sends a state to the primary link, only the parts that changed. `reset`
 * forgets what was sent (a new primary); a fresh session's handshake sends
 * everything itself, so `markSent` records it. The scroll switch goes only to
 * a primary that announced the stream (`canScroll`); to any other it counts
 * as sent, since such a device is always off.
 *
 * Paced screens share one gate, so both eyes move to the next session
 * together: one that comes too soon waits, and the latest of each eye goes
 * when the gate opens. Any other screen goes at once and drops what waited.
 */
export function createPublisher(
  send: (output: ControllerOutput) => boolean,
  canScroll: () => boolean = () => false
): {
  publish(state: FreshSessionState): void
  markSent(state: FreshSessionState): void
  reset(): void
  /** Drops what waits; nothing is sent after it unless published again. */
  dispose(): void
} {
  let mode: ControllerMode | null = null
  const eyes: [string | null, string | null] = [null, null]
  let scroll: boolean | null = null
  const waiting: [ScreenMessage | null, ScreenMessage | null] = [null, null]
  let lastPaced = -Infinity
  let timer: ReturnType<typeof setTimeout> | null = null

  const sendScreen = (i: 0 | 1, screen: ScreenMessage): void => {
    if (send(screen)) eyes[i] = JSON.stringify(screen)
  }
  const flush = (): void => {
    timer = null
    if (!waiting[0] && !waiting[1]) return
    lastPaced = Date.now()
    for (const i of [0, 1] as const) {
      const screen = waiting[i]
      waiting[i] = null
      if (screen) sendScreen(i, screen)
    }
  }
  const drop = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    waiting[0] = null
    waiting[1] = null
  }

  return {
    publish: (state) => {
      if (state.mode !== mode && send({ t: 'mode', mode: state.mode })) mode = state.mode
      for (const i of [0, 1] as const) {
        const screen = state.screens[i]
        const changed = JSON.stringify(screen) !== eyes[i]
        const paced = state.paced?.[i] ?? false
        waiting[i] = changed && paced ? screen : null
        if (changed && !paced) sendScreen(i, screen)
      }
      if (!timer && (waiting[0] || waiting[1])) {
        const wait = lastPaced + PACED_SCREEN_MS - Date.now()
        if (wait <= 0) flush()
        else timer = setTimeout(flush, Math.min(wait, PACED_SCREEN_MS))
      }
      if (state.scroll !== scroll && (!canScroll() || send({ t: 'scroll', on: state.scroll }))) scroll = state.scroll
    },
    markSent: (state) => {
      drop()
      mode = state.mode
      scroll = state.scroll
      eyes[0] = JSON.stringify(state.screens[0])
      eyes[1] = JSON.stringify(state.screens[1])
      if (state.paced) lastPaced = Date.now()
    },
    reset: () => {
      drop()
      lastPaced = -Infinity
      mode = null
      eyes[0] = null
      eyes[1] = null
      scroll = null
    },
    dispose: drop
  }
}
