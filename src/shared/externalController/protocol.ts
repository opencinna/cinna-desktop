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

/** Control rate every port opens at; the handshake runs here. */
export const BAUD_CONTROL = 115_200
/** The rate audio needs (115200 ≈ 11.5 KB/s < 32 KB/s of 16 kHz s16le). */
export const BAUD_AUDIO = 2_000_000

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

export interface MicStateMessage {
  t: 'mic'
  state: 'on' | 'off' | 'error'
  msg?: string
}

export interface BaudAckMessage {
  t: 'baud'
  ok: boolean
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

export type DeviceMessage = HelloMessage | EventMessage | MicStateMessage | BaudAckMessage | PongMessage | LogMessage

// ---------------------------------------------------------------- host → device

export type ControllerMode = 'idle' | 'quicknav' | 'recording' | 'sending'
export type ByeReason = 'off' | 'proto' | 'quit'
export type SoundCue = 'done' | 'error' | 'attention' | 'cancel' | 'edge'
export type MicCommand = 'start' | 'stop' | 'cancel'
export type ScreenEye = 1 | 2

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
export interface BaudRequestMessage {
  t: 'baud'
  rate: number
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
export interface PingMessage {
  t: 'ping'
  n: number
}

export type HostMessage =
  | WelcomeMessage
  | ByeMessage
  | BaudRequestMessage
  | ModeMessage
  | ScreenMessage
  | MicCommandMessage
  | SoundMessage
  | PingMessage

/** What a feature (router, publisher) may send to a live controller; the session owns the rest. */
export type ControllerOutput = ModeMessage | ScreenMessage | MicCommandMessage | SoundMessage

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
  if (typeof value.speaker === 'boolean') caps.speaker = value.speaker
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
      if (!isControllerEvent(raw.ev)) return null
      return { t: 'ev', ev: raw.ev, ...(raw.rep === true ? { rep: true } : {}) }
    case 'mic':
      if (raw.state !== 'on' && raw.state !== 'off' && raw.state !== 'error') return null
      return { t: 'mic', state: raw.state, ...(typeof raw.msg === 'string' ? { msg: raw.msg } : {}) }
    case 'baud':
      if (typeof raw.ok !== 'boolean') return null
      return { t: 'baud', ok: raw.ok }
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
