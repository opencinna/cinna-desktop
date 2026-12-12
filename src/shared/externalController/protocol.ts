import type { LiveActivity } from '../liveSessions'
import type { AgentStatusSeverity } from '../agentStatus'

/**
 * Experimental external controller API, protocol v1: the message vocabulary
 * both transports carry (Web Serial in the renderer, the loopback WebSocket
 * in main). Pure: no DOM, no Node, no Electron.
 *
 * Compat rule, both directions: unknown `t` values, unknown fields and unknown
 * `ev` values are ignored. The device owns gesture timing; the host only
 * answers finished events.
 */

export const PROTO_VERSION = 1

/** Finished input events a controller sends. Anything else is ignored. */
export const CONTROLLER_EVENTS = ['up', 'down', 'left', 'right', 'click', 'double-click', 'long-click'] as const
export type ControllerEvent = (typeof CONTROLLER_EVENTS)[number]

/**
 * `hello.caps.events` entry of a controller that can stream an analog scroll
 * speed (`{t:'ev',ev:'scroll',v}`) once the host turns it on with
 * `{t:'scroll',on:true}`. Not one of {@link CONTROLLER_EVENTS}: it is a
 * stream, not a finished event the router decides on.
 */
export const SCROLL_CAP = 'scroll'

/** Whether a controller's `hello` caps announce the scroll stream. */
export function controllerCanScroll(caps: { events?: string[] } | undefined | null): boolean {
  return caps?.events?.includes(SCROLL_CAP) ?? false
}

/** The screen kinds every protocol v1 controller draws: those of one whose `hello` names none. */
export const V1_SCREEN_KINDS: readonly string[] = ['list', 'status', 'rec', 'text']

/** The screen kinds a controller draws, from its `hello` caps. */
export function controllerScreenKinds(caps: { kinds?: string[] } | undefined | null): string[] {
  return [...(caps?.kinds ?? V1_SCREEN_KINDS)]
}

/** Whether a controller's `hello` caps announce a clock the host has to set (`caps.clock`). */
export function controllerHasClock(caps: { clock?: boolean } | undefined | null): boolean {
  return caps?.clock === true
}

/** The host's time at `now`: whole Unix seconds and the UTC offset in minutes east, DST included. */
export function controllerTimeMessage(now: Date = new Date()): TimeMessage {
  // `0 - x`, not `-x`: UTC must be 0, not -0.
  return { t: 'time', epoch: Math.floor(now.getTime() / 1000), tz: 0 - now.getTimezoneOffset() }
}

/** The one serial rate, 8N1, from the start (audio needs 32 KB/s of 16 kHz s16le). */
export const SERIAL_BAUD_RATE = 2_000_000

/** Binary frame type 1: PCM s16le mono 16 kHz. */
export const AUDIO_TYPE_PCM = 1

export interface ControllerUsbId {
  vendorId: number
  productId: number
}

/** Serial ports probed for a controller. Nothing outside this table is ever opened. */
export const KNOWN_CONTROLLER_USB_IDS: readonly ControllerUsbId[] = [
  // USB-serial bridge used by the reference controller.
  { vendorId: 0x1a86, productId: 0x55d3 }
]

export function isKnownControllerUsbId(vendorId: number | undefined | null, productId: number | undefined | null): boolean {
  if (typeof vendorId !== 'number' || typeof productId !== 'number') return false
  return KNOWN_CONTROLLER_USB_IDS.some((id) => id.vendorId === vendorId && id.productId === productId)
}

// ---------------------------------------------------------------- device → host

export interface ControllerScreenCaps {
  w: number
  h: number
  round?: boolean
}

export interface ControllerCaps {
  events?: string[]
  screens?: ControllerScreenCaps[]
  mic?: { rate?: number; fmt?: string; ch?: number }
  speaker?: boolean
  /** It keeps time for its own screens and takes `{t:'time'}`. */
  clock?: boolean
  /** The screen kinds it draws; absent = {@link V1_SCREEN_KINDS}. */
  kinds?: string[]
}

export interface HelloMessage {
  t: 'hello'
  proto: number
  dev: string
  fw: string
  id: string
  caps?: ControllerCaps
}

export interface EventMessage {
  t: 'ev'
  ev: ControllerEvent
  /** Auto-repeat of a held direction; still a move. */
  rep?: boolean
}

/**
 * Streamed scroll speed, only while the host has scroll on: `v` in −1..1,
 * positive = towards older messages (up), negative = towards the latest.
 * About 30 Hz while non-zero, then exactly one `v: 0`.
 */
export interface ScrollEventMessage {
  t: 'ev'
  ev: 'scroll'
  v: number
}

export interface MicStateMessage {
  t: 'mic'
  state: 'on' | 'off' | 'error'
  msg?: string
}

export interface PongMessage {
  t: 'pong'
  n: number
}

export interface LogMessage {
  t: 'log'
  lvl: string
  msg: string
}

export type DeviceMessage = HelloMessage | EventMessage | ScrollEventMessage | MicStateMessage | PongMessage | LogMessage

// ---------------------------------------------------------------- host → device

export type ControllerMode = 'idle' | 'quicknav' | 'recording' | 'sending'
export type ByeReason = 'off' | 'proto' | 'quit'
export type SoundCue = 'done' | 'error' | 'attention' | 'cancel' | 'edge'
export type MicCommand = 'start' | 'stop' | 'cancel'
export type ScreenEye = 1 | 2

/**
 * One ring of the `gauge` screen. `v` is 0–100, or null when unknown (drawn
 * dim and dotted). `week` and `5h` are the plan usage limits, `ctx` the
 * session's context window with the eco and mid budgets as `bands` (% of it).
 * `p` (0–100) is how much of a plan window's period has gone by, absent when
 * `v` is null or the reset is unknown or passed.
 */
export type GaugeRing =
  | { id: 'week' | '5h'; v: number | null; st: 'ok' | 'warn' | 'limit' | 'stale'; dim?: boolean; p?: number }
  | { id: 'ctx'; v: number | null; bands?: [number, number] }

/** What the `gauge` screen's centre shows: a session's activity, or the agent status. */
export type GaugeAct = LiveActivity | 'status'

/**
 * One dot of the `where` screen: an active session, one waiting for the user,
 * a finished one not seen yet, or the open one when it is neither.
 */
export type WhereDot = 'run' | 'input' | 'unseen' | 'idle'

export type ScreenContent =
  | { kind: 'list'; title: string; items: string[]; sel?: number }
  | {
      kind: 'status'
      title: string
      sub?: string
      value?: number
      unit?: string
      state?: 'running' | 'held' | 'idle' | 'error'
    }
  | { kind: 'rec'; secs: number; level: number }
  | { kind: 'text'; title: string; sub?: string }
  | { kind: 'gauge'; rings: GaugeRing[]; act: GaugeAct; sev?: AgentStatusSeverity; title?: string }
  | { kind: 'where'; title: string; sub?: string; dots: WhereDot[]; cur: number | null }

export type ScreenMessage = { t: 'scr'; eye: ScreenEye } & ScreenContent

export interface WelcomeMessage {
  t: 'welcome'
  proto: number
  host: 'desktop'
  ver: string
}
export interface ByeMessage {
  t: 'bye'
  reason: ByeReason
}
export interface ModeMessage {
  t: 'mode'
  mode: ControllerMode
}
export interface MicCommandMessage {
  t: 'mic'
  cmd: MicCommand
}
export interface SoundMessage {
  t: 'snd'
  cue: SoundCue
}
/** Turn the scroll stream on or off. Every `welcome` and `bye` resets it to off on the device. */
export interface ScrollModeMessage {
  t: 'scroll'
  on: boolean
}
/** Sets the controller's clock; only to one with `caps.clock`. */
export interface TimeMessage {
  t: 'time'
  /** Unix time in whole seconds. */
  epoch: number
  /** The UTC offset in minutes east, DST included. */
  tz: number
}
export interface PingMessage {
  t: 'ping'
  n: number
}

export type HostMessage =
  | WelcomeMessage
  | ByeMessage
  | ModeMessage
  | ScreenMessage
  | MicCommandMessage
  | SoundMessage
  | ScrollModeMessage
  | TimeMessage
  | PingMessage

/** What a feature (router, publisher) may send to a live controller; the session owns the rest. */
export type ControllerOutput = ModeMessage | ScreenMessage | MicCommandMessage | SoundMessage | ScrollModeMessage

// ---------------------------------------------------------------- parsing

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCaps(value: unknown): ControllerCaps | undefined {
  if (!isRecord(value)) return undefined
  const caps: ControllerCaps = {}
  if (Array.isArray(value.events)) caps.events = value.events.filter((e): e is string => typeof e === 'string')
  if (Array.isArray(value.screens)) {
    caps.screens = value.screens
      .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.w === 'number' && typeof s.h === 'number')
      .map((s) => ({ w: s.w as number, h: s.h as number, ...(typeof s.round === 'boolean' ? { round: s.round } : {}) }))
  }
  if (isRecord(value.mic)) {
    const mic = value.mic
    caps.mic = {
      ...(typeof mic.rate === 'number' ? { rate: mic.rate } : {}),
      ...(typeof mic.fmt === 'string' ? { fmt: mic.fmt } : {}),
      ...(typeof mic.ch === 'number' ? { ch: mic.ch } : {})
    }
  }
  if (Array.isArray(value.kinds)) caps.kinds = value.kinds.filter((k): k is string => typeof k === 'string')
  if (typeof value.speaker === 'boolean') caps.speaker = value.speaker
  if (typeof value.clock === 'boolean') caps.clock = value.clock
  return caps
}

function isControllerEvent(value: unknown): value is ControllerEvent {
  return typeof value === 'string' && (CONTROLLER_EVENTS as readonly string[]).includes(value)
}

/**
 * One control line from a controller, validated. `null` for anything that is
 * not a message this host understands: invalid JSON, an unknown `t`, an
 * unknown `ev`, or a known `t` missing a required field. Unknown fields are
 * dropped, never an error.
 */
export function parseDeviceMessage(text: string): DeviceMessage | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  switch (raw.t) {
    case 'hello': {
      if (!Number.isInteger(raw.proto)) return null
      if (typeof raw.dev !== 'string' || typeof raw.fw !== 'string' || typeof raw.id !== 'string') return null
      const caps = parseCaps(raw.caps)
      return { t: 'hello', proto: raw.proto as number, dev: raw.dev, fw: raw.fw, id: raw.id, ...(caps ? { caps } : {}) }
    }
    case 'ev':
      if (raw.ev === SCROLL_CAP) {
        if (typeof raw.v !== 'number' || !Number.isFinite(raw.v)) return null
        return { t: 'ev', ev: 'scroll', v: Math.max(-1, Math.min(1, raw.v)) }
      }
      if (!isControllerEvent(raw.ev)) return null
      return { t: 'ev', ev: raw.ev, ...(raw.rep === true ? { rep: true } : {}) }
    case 'mic':
      if (raw.state !== 'on' && raw.state !== 'off' && raw.state !== 'error') return null
      return { t: 'mic', state: raw.state, ...(typeof raw.msg === 'string' ? { msg: raw.msg } : {}) }
    case 'pong':
      if (typeof raw.n !== 'number') return null
      return { t: 'pong', n: raw.n }
    case 'log':
      return {
        t: 'log',
        lvl: typeof raw.lvl === 'string' ? raw.lvl : 'info',
        msg: typeof raw.msg === 'string' ? raw.msg : ''
      }
    default:
      return null
  }
}
