import type { ControllerEvent, ControllerOutput, EventMessage, MicStateMessage, SoundCue } from '../../../shared/externalController/protocol'
import type { QuickNavColumn } from '../stores/ui.store'
import type { PcmSource } from '../components/chat/voice/useVoiceRecorder'
import { QUICK_NAV_COLUMNS, type QuickNavColumns } from './quickNavModel'
import type { ControllerVoicePhase, ControllerVoiceTarget } from './voiceBridge'

/**
 * The external controller's router: what each finished event does, by
 * context (feature.md "Interaction map"). `decide` is pure; the runner below
 * carries its actions out. The device owns every timing (D3): the only wait
 * here is the bounded one for the device's `mic off` after a stop.
 */

export interface RouterState {
  quickNav: { open: boolean; column: QuickNavColumn; index: number }
  columns: QuickNavColumns
  voice: ControllerVoicePhase
  activeView: string
  activeChatId: string | null
}

export type RouterAction =
  | { type: 'quicknav-open' }
  | { type: 'quicknav-close' }
  | { type: 'quicknav-focus'; column: QuickNavColumn; index: number }
  | { type: 'cue'; cue: SoundCue }
  | { type: 'open-session'; chatId: string }
  | { type: 'open-task'; taskId: string }
  /** `wait`: the session was just opened, so its composer registers a moment later. */
  | { type: 'start-voice'; chatId: string; wait: boolean }
  | { type: 'stop-and-send' }
  | { type: 'cancel-voice' }
  /** Lost link, a device mic error, the dictation ending on its own: drop it, send nothing. */
  | { type: 'discard-voice'; error?: string; tellDevice: boolean }
  | { type: 'go-dashboard' }
  /** A controller without the scroll stream: one fixed step of the open session's transcript. */
  | { type: 'scroll-step'; direction: 'up' | 'down' }

const EDGE: RouterAction[] = [{ type: 'cue', cue: 'edge' }]

/** The focused row, clamped to the column (a list can shrink under the focus). */
function focusedIndex(state: RouterState, column: QuickNavColumn): number {
  const length = state.columns[column].length
  return Math.max(0, Math.min(state.quickNav.index, length - 1))
}

function move(state: RouterState, event: 'up' | 'down' | 'left' | 'right'): RouterAction[] {
  const { column } = state.quickNav
  const index = focusedIndex(state, column)
  const length = state.columns[column].length
  if (event === 'up' || event === 'down') {
    const next = index + (event === 'up' ? -1 : 1)
    if (length === 0 || next < 0 || next >= length) return EDGE
    return [{ type: 'quicknav-focus', column, index: next }]
  }
  const at = QUICK_NAV_COLUMNS.indexOf(column)
  const neighbour = QUICK_NAV_COLUMNS[at + (event === 'left' ? -1 : 1)]
  // Nothing beside it, or an empty column: the focus has nowhere to land.
  if (!neighbour || state.columns[neighbour].length === 0) return EDGE
  return [{ type: 'quicknav-focus', column: neighbour, index: Math.min(index, state.columns[neighbour].length - 1) }]
}

function quickNav(state: RouterState, event: ControllerEvent): RouterAction[] {
  switch (event) {
    case 'up':
    case 'down':
    case 'left':
    case 'right':
      return move(state, event)
    case 'long-click':
      return [{ type: 'quicknav-close' }]
    case 'click':
    case 'double-click': {
      const { column } = state.quickNav
      const item = state.columns[column][focusedIndex(state, column)]
      if (!item) return [{ type: 'quicknav-close' }]
      if (column === 'tasks') return [{ type: 'quicknav-close' }, { type: 'open-task', taskId: item.id }]
      const open: RouterAction[] = [{ type: 'quicknav-close' }, { type: 'open-session', chatId: item.id }]
      return event === 'click' ? open : [...open, { type: 'start-voice', chatId: item.id, wait: true }]
    }
  }
}

/**
 * Where the controller scrolls the open session's transcript (D10): the chat
 * view with a session, Quick Navigation closed, whatever the voice phase.
 */
export function inScrollContext(state: { activeView: string; activeChatId: string | null; quickNav: { open: boolean } }): boolean {
  return state.activeView === 'chat' && !!state.activeChatId && !state.quickNav.open
}

/** What one finished event does now. Auto-repeated moves (`rep`) are moves. */
export function decide(state: RouterState, event: EventMessage | { ev: ControllerEvent }): RouterAction[] {
  const ev = event.ev
  // Up and down scroll the open session, during a dictation too.
  if ((ev === 'up' || ev === 'down') && inScrollContext(state)) return [{ type: 'scroll-step', direction: ev }]
  switch (state.voice) {
    case 'recording':
      if (ev === 'click') return [{ type: 'stop-and-send' }]
      if (ev === 'long-click') return [{ type: 'cancel-voice' }]
      return []
    case 'starting':
    case 'sending':
      return []
    case 'idle':
      break
  }
  if (state.quickNav.open) return quickNav(state, ev)
  if (ev === 'long-click') return [{ type: 'quicknav-open' }]
  if (ev === 'double-click') {
    if (state.activeView === 'chat' && state.activeChatId) return [{ type: 'start-voice', chatId: state.activeChatId, wait: false }]
    return [{ type: 'go-dashboard' }]
  }
  // Nothing open: left, right and a click do nothing for now (D8).
  return []
}

/** The device's microphone failed while recording: drop the dictation. */
export function decideMic(state: RouterState, message: MicStateMessage): RouterAction[] {
  if (message.state !== 'error') return []
  if (state.voice !== 'recording' && state.voice !== 'starting') return []
  return [{ type: 'discard-voice', error: message.msg?.trim() || 'The controller’s microphone failed.', tellDevice: true }, { type: 'cue', cue: 'error' }]
}

/** The link that drove the recording is gone (unplugged, timed out, replaced): nothing is sent. */
export function decideLinkLost(state: RouterState): RouterAction[] {
  if (state.voice !== 'recording' && state.voice !== 'starting') return []
  return [{ type: 'discard-voice', tellDevice: false }]
}

/** The dictation ended without the controller (the composer's own stop, Esc, a keystroke, an engine error). */
export function decideDictationEnded(state: RouterState): RouterAction[] {
  if (state.voice !== 'recording') return []
  return [{ type: 'discard-voice', tellDevice: true }]
}

// ---------------------------------------------------------------- the runner

/** How long a session opened from Quick Navigation gets to mount its composer. */
export const TARGET_WAIT_MS = 2_000
/** After `mic stop`, how long to wait for the device's `mic off` before sending anyway. */
export const MIC_OFF_WAIT_MS = 500

export const VOICE_UNAVAILABLE = 'Voice unavailable'
export const SENT = 'Sent'
export const NOT_SENT = 'Not sent'

export interface ControllerRouterDeps {
  getState(): RouterState
  setQuickNavOpen(open: boolean): void
  setQuickNavFocus(column: QuickNavColumn, index: number): void
  openSession(chatId: string): void
  openTask(taskId: string): void
  goDashboard(): void
  /** One fixed step of the open session's transcript. */
  scrollStep(direction: 'up' | 'down'): void
  send(output: ControllerOutput): boolean
  /** The primary link's PCM. */
  pcm: PcmSource
  setVoice(patch: { phase?: ControllerVoicePhase; chatId?: string | null; notice?: string | null }): void
  /** Count seconds and level while recording; returns a stop. */
  startMeter(): () => void
  currentTarget(): ControllerVoiceTarget | null
  waitForTarget(chatId: string, timeoutMs: number): Promise<ControllerVoiceTarget | null>
  onEvent(listener: (event: EventMessage) => void): () => void
  onMic(listener: (message: MicStateMessage) => void): () => void
  onPrimaryChange(listener: (meta: unknown) => void): () => void
  onDictationEnded(listener: (target: ControllerVoiceTarget) => void): () => void
  onTargetChange(listener: (target: ControllerVoiceTarget | null) => void): () => void
}

export interface ControllerRouter {
  /** A finished event from the keyboard (Quick Navigation's arrows, Enter, Esc) or the controller. */
  handle(event: { ev: ControllerEvent }): void
  stop(): void
}

export function startControllerRouter(deps: ControllerRouterDeps): ControllerRouter {
  let stopped = false
  /** Bumped whenever a dictation ends, so a start or a send in flight knows it was overtaken. */
  let voiceRun = 0
  let target: ControllerVoiceTarget | null = null
  let stopMeter: (() => void) | null = null
  const micOffWaiters = new Set<() => void>()

  const endMeter = (): void => {
    stopMeter?.()
    stopMeter = null
  }
  const toIdle = (notice: string | null = null): void => {
    endMeter()
    target = null
    deps.setVoice({ phase: 'idle', chatId: null, notice })
  }
  const unavailable = (): void => {
    deps.send({ t: 'snd', cue: 'error' })
    toIdle(VOICE_UNAVAILABLE)
  }

  const startVoice = async (chatId: string, wait: boolean): Promise<void> => {
    const run = ++voiceRun
    deps.setVoice({ phase: 'starting', chatId, notice: null })
    let found = deps.currentTarget()
    if (found?.chatId !== chatId) found = wait ? await deps.waitForTarget(chatId, TARGET_WAIT_MS) : null
    if (stopped || run !== voiceRun) return
    if (!found || !found.available() || !found.start(deps.pcm)) {
      unavailable()
      return
    }
    target = found
    deps.send({ t: 'mic', cmd: 'start' })
    deps.setVoice({ phase: 'recording', chatId })
    stopMeter = deps.startMeter()
  }

  const waitMicOff = (): Promise<void> => new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      micOffWaiters.delete(done)
      resolve()
    }
    const timer = setTimeout(done, MIC_OFF_WAIT_MS)
    micOffWaiters.add(done)
  })

  const stopAndSend = async (): Promise<void> => {
    const run = ++voiceRun
    const sending = target
    deps.send({ t: 'mic', cmd: 'stop' })
    endMeter()
    deps.setVoice({ phase: 'sending' })
    await waitMicOff()
    if (stopped || run !== voiceRun) return
    const sent = sending ? await sending.send() : false
    if (stopped || run !== voiceRun) return
    deps.send({ t: 'snd', cue: sent ? 'done' : 'error' })
    toIdle(sent ? SENT : NOT_SENT)
  }

  const run = (actions: RouterAction[]): void => {
    for (const action of actions) {
      switch (action.type) {
        case 'quicknav-open':
          deps.setQuickNavOpen(true)
          break
        case 'quicknav-close':
          deps.setQuickNavOpen(false)
          break
        case 'quicknav-focus':
          deps.setQuickNavFocus(action.column, action.index)
          break
        case 'cue':
          deps.send({ t: 'snd', cue: action.cue })
          break
        case 'open-session':
          deps.openSession(action.chatId)
          break
        case 'open-task':
          deps.openTask(action.taskId)
          break
        case 'go-dashboard':
          deps.goDashboard()
          break
        case 'scroll-step':
          deps.scrollStep(action.direction)
          break
        case 'start-voice':
          void startVoice(action.chatId, action.wait)
          break
        case 'stop-and-send':
          void stopAndSend()
          break
        case 'cancel-voice': {
          voiceRun++
          deps.send({ t: 'mic', cmd: 'cancel' })
          target?.discard()
          deps.send({ t: 'snd', cue: 'cancel' })
          toIdle()
          break
        }
        case 'discard-voice': {
          voiceRun++
          if (action.tellDevice) deps.send({ t: 'mic', cmd: 'cancel' })
          target?.discard(action.error)
          toIdle()
          break
        }
      }
    }
  }

  const handle = (event: { ev: ControllerEvent }): void => {
    if (stopped) return
    // A notice ("Sent", "Voice unavailable") holds until the next event.
    deps.setVoice({ notice: null })
    run(decide(deps.getState(), event))
  }

  const offs = [
    deps.onEvent(handle),
    deps.onMic((message) => {
      if (message.state === 'off') for (const done of [...micOffWaiters]) done()
      run(decideMic(deps.getState(), message))
    }),
    deps.onPrimaryChange(() => run(decideLinkLost(deps.getState()))),
    deps.onDictationEnded((ended) => {
      if (ended === target) run(decideDictationEnded(deps.getState()))
    }),
    deps.onTargetChange((current) => {
      // The composer recording went away (chat switched, view left) without a word.
      if (target && current !== target) run(decideDictationEnded(deps.getState()))
    })
  ]

  return {
    handle,
    stop: () => {
      if (stopped) return
      stopped = true
      for (const off of offs) off()
      for (const done of [...micOffWaiters]) done()
      if (deps.getState().voice !== 'idle') {
        target?.discard()
        toIdle()
      }
      endMeter()
    }
  }
}
