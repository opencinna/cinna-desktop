import type { DecodedItem } from '../../../shared/externalController/framing'
import {
  AUDIO_TYPE_PCM,
  controllerCanScroll,
  controllerHasClock,
  controllerScreenKinds,
  controllerTimeMessage,
  parseDeviceMessage,
  PROTO_VERSION,
  type ByeReason,
  type ControllerMode,
  type ControllerOutput,
  type EventMessage,
  type HelloMessage,
  type MicStateMessage,
  type ScreenMessage
} from '../../../shared/externalController/protocol'
import { Listeners, type ControllerTransport, type TransportKind } from './transports'

export type ControllerLinkStatus = 'handshake' | 'ok' | 'unsupported' | 'closed'

/** What the store and the status modal show for one link. */
export interface ControllerLinkMeta {
  linkId: string
  transport: TransportKind
  /** The port's label: loopback number or serial USB id. */
  label: string
  status: ControllerLinkStatus
  /** From the latest `hello`; null before the first one. */
  dev: string | null
  fw: string | null
  id: string | null
  proto: number | null
  /** The latest `hello` announced the scroll stream (`caps.events` has "scroll"). */
  canScroll: boolean
  /** The screen kinds the latest `hello` announced; the v1 four when it named none. */
  kinds: string[]
}

/** Why a link ended. `ping-timeout`: three pings went unanswered. */
export type ControllerCloseReason = 'transport' | 'ping-timeout' | 'host'

/** The mode and both screens a fresh session starts with (round B's publisher supplies them). */
export interface FreshSessionState {
  mode: ControllerMode
  screens: [ScreenMessage, ScreenMessage]
  /** The scroll stream is wanted; sent as `scroll on` only to a link that announced it. */
  scroll: boolean
  /** Screens (eye 1, eye 2) the publisher may hold back a moment: the live ones change often. */
  paced?: [boolean, boolean]
}

/** Until a publisher exists: idle and two text placeholders. */
export const PLACEHOLDER_SESSION_STATE: FreshSessionState = {
  mode: 'idle',
  screens: [
    { t: 'scr', eye: 1, kind: 'text', title: 'Cinna' },
    { t: 'scr', eye: 2, kind: 'text', title: 'Connected' }
  ],
  scroll: false
}

export interface ControllerLog {
  info(message: string, data?: unknown): void
  warn(message: string, data?: unknown): void
}

/** How often a controller's clock is set again; this also picks up DST changes. */
const TIME_INTERVAL_MS = 60 * 60 * 1000

const NO_LOG: ControllerLog = { info: () => {}, warn: () => {} }

export interface ControllerSessionOptions {
  transport: ControllerTransport
  /** Sent in `welcome` as `ver`. */
  hostVersion: string
  /** Read on every fresh session, with the screen kinds its controller draws. */
  freshState?: (kinds: string[]) => FreshSessionState
  /** Items the transport already delivered before the session subscribed (the probe's `hello`). */
  replay?: DecodedItem[]
  pingIntervalMs?: number
  missedPongLimit?: number
  log?: ControllerLog
}

let nextLinkId = 0

/**
 * One controller link: the protocol session over a transport. Every `hello`
 * starts a fresh session (welcome → mode → scr ×2, then `scroll on` when
 * wanted and announced); a proto
 * mismatch answers `bye proto` and the link stays listed as `unsupported`.
 * While live it pings every 2 s and drops the link after 3 unanswered pings.
 * Unknown messages are ignored.
 */
export class ControllerLink {
  readonly linkId = `controller-${++nextLinkId}`
  private _meta: ControllerLinkMeta
  private readonly transport: ControllerTransport
  private readonly options: Required<Omit<ControllerSessionOptions, 'replay' | 'transport'>>
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pingN = 0
  private missed = 0
  private timeTimer: ReturnType<typeof setInterval> | null = null
  /** The time goes out once more on this session's first pong. */
  private timeAfterPong = false
  private closeReason: ControllerCloseReason | null = null
  private readonly unsubscribe: (() => void)[] = []

  private readonly metaListeners = new Listeners<[ControllerLinkMeta]>()
  private readonly eventListeners = new Listeners<[EventMessage]>()
  private readonly scrollListeners = new Listeners<[number]>()
  private readonly micListeners = new Listeners<[MicStateMessage]>()
  private readonly audioListeners = new Listeners<[Uint8Array]>()
  private readonly closeListeners = new Listeners<[ControllerCloseReason]>()

  constructor(options: ControllerSessionOptions) {
    this.transport = options.transport
    this.options = {
      hostVersion: options.hostVersion,
      freshState: options.freshState ?? (() => PLACEHOLDER_SESSION_STATE),
      pingIntervalMs: options.pingIntervalMs ?? 2000,
      missedPongLimit: options.missedPongLimit ?? 3,
      log: options.log ?? NO_LOG
    }
    this._meta = {
      linkId: this.linkId,
      transport: this.transport.meta.kind,
      label: this.transport.meta.label,
      status: 'handshake',
      dev: null,
      fw: null,
      id: null,
      proto: null,
      canScroll: false,
      kinds: controllerScreenKinds(null)
    }
    this.unsubscribe.push(this.transport.onItem((item) => this.handleItem(item)))
    this.unsubscribe.push(this.transport.onClose(() => this.finish('transport')))
    for (const item of options.replay ?? []) this.handleItem(item)
  }

  get meta(): ControllerLinkMeta {
    return this._meta
  }

  get closed(): boolean {
    return this._meta.status === 'closed'
  }

  onMeta(listener: (meta: ControllerLinkMeta) => void): () => void {
    return this.metaListeners.add(listener)
  }
  /** Finished input events of a live session. */
  onEvent(listener: (event: EventMessage) => void): () => void {
    return this.eventListeners.add(listener)
  }
  /** Streamed scroll speed (−1..1, positive = towards older messages) of a live session. */
  onScroll(listener: (v: number) => void): () => void {
    return this.scrollListeners.add(listener)
  }
  /** The device's microphone state: on, off, error. */
  onMic(listener: (message: MicStateMessage) => void): () => void {
    return this.micListeners.add(listener)
  }
  /** PCM s16le mono 16 kHz chunks (type 1 frames). */
  onAudio(listener: (pcm: Uint8Array) => void): () => void {
    return this.audioListeners.add(listener)
  }
  onClosed(listener: (reason: ControllerCloseReason) => void): () => void {
    return this.closeListeners.add(listener)
  }

  /** Send a mode, screen, mic command, sound cue or scroll switch. Only while the session is live; returns whether it went out. */
  send(output: ControllerOutput): boolean {
    if (this._meta.status !== 'ok') return false
    this.transport.send(output)
    return true
  }

  /** End the link; with a reason, `bye` goes out first. */
  close(bye?: ByeReason): void {
    if (this.closed) return
    if (bye) this.transport.send({ t: 'bye', reason: bye })
    this.finish('host')
  }

  private setMeta(patch: Partial<ControllerLinkMeta>): void {
    this._meta = { ...this._meta, ...patch }
    this.metaListeners.emit(this._meta)
  }

  private handleItem(item: DecodedItem): void {
    if (this.closed) return
    if (item.kind === 'audio') {
      if (item.type === AUDIO_TYPE_PCM && this._meta.status === 'ok') this.audioListeners.emit(item.payload)
      return
    }
    const message = parseDeviceMessage(item.text)
    if (!message) return
    switch (message.t) {
      case 'hello':
        this.startSession(message)
        return
      case 'pong':
        this.missed = 0
        // A controller still starting up can be slow to take the first `time`.
        if (this.timeAfterPong && this._meta.status === 'ok') {
          this.timeAfterPong = false
          this.sendTime()
        }
        return
      case 'ev':
        if (this._meta.status !== 'ok') return
        if (message.ev === 'scroll') this.scrollListeners.emit(message.v)
        else this.eventListeners.emit(message)
        return
      case 'mic':
        if (this._meta.status === 'ok') this.micListeners.emit(message)
        return
      case 'log':
        this.options.log.info('controller log', { label: this._meta.label, lvl: message.lvl, msg: message.msg })
        return
    }
  }

  private startSession(hello: HelloMessage): void {
    this.stopPing()
    this.stopClock()
    const identity = { dev: hello.dev, fw: hello.fw, id: hello.id, proto: hello.proto, canScroll: controllerCanScroll(hello.caps), kinds: controllerScreenKinds(hello.caps) }
    if (hello.proto !== PROTO_VERSION) {
      this.transport.send({ t: 'bye', reason: 'proto' })
      this.options.log.warn('controller protocol not supported', { label: this._meta.label, proto: hello.proto })
      this.setMeta({ ...identity, status: 'unsupported' })
      return
    }
    this.setMeta({ ...identity, status: 'handshake' })
    // A meta listener may close the link; nothing may start on a closed one.
    if (this.closeReason) return
    this.transport.send({ t: 'welcome', proto: PROTO_VERSION, host: 'desktop', ver: this.options.hostVersion })

    const fresh = this.options.freshState(this._meta.kinds)
    this.transport.send({ t: 'mode', mode: fresh.mode })
    this.transport.send(fresh.screens[0])
    this.transport.send(fresh.screens[1])
    // `welcome` already reset the device to scroll off, so only on is ever sent here.
    if (fresh.scroll && this._meta.canScroll) this.transport.send({ t: 'scroll', on: true })
    this.setMeta({ status: 'ok' })
    if (this.closeReason) return
    this.options.log.info('controller session', { label: this._meta.label, dev: hello.dev, fw: hello.fw })
    if (controllerHasClock(hello.caps)) this.startClock()
    this.startPing()
  }

  private startPing(): void {
    this.missed = 0
    this.pingTimer = setInterval(() => {
      if (this.missed >= this.options.missedPongLimit) {
        this.options.log.warn('controller stopped answering pings', { label: this._meta.label })
        this.finish('ping-timeout')
        return
      }
      this.missed += 1
      this.transport.send({ t: 'ping', n: ++this.pingN })
    }, this.options.pingIntervalMs)
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = null
  }

  private startClock(): void {
    this.sendTime()
    this.timeAfterPong = true
    this.timeTimer = setInterval(() => this.sendTime(), TIME_INTERVAL_MS)
  }

  private stopClock(): void {
    if (this.timeTimer) clearInterval(this.timeTimer)
    this.timeTimer = null
    this.timeAfterPong = false
  }

  private sendTime(): void {
    this.transport.send(controllerTimeMessage())
  }

  private finish(reason: ControllerCloseReason): void {
    if (this.closeReason) return
    this.closeReason = reason
    this.stopPing()
    this.stopClock()
    for (const off of this.unsubscribe) off()
    this.transport.close()
    this.setMeta({ status: 'closed' })
    this.closeListeners.emit(reason)
    this.metaListeners.clear()
    this.eventListeners.clear()
    this.scrollListeners.clear()
    this.micListeners.clear()
    this.audioListeners.clear()
    this.closeListeners.clear()
  }
}
