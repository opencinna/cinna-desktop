import { encodeLine, SerialDecoder, type DecodedItem } from '../../../shared/externalController/framing'
import {
  BAUD_AUDIO,
  BAUD_CONTROL,
  isKnownControllerUsbId,
  parseDeviceMessage,
  type ByeReason,
  type HostMessage
} from '../../../shared/externalController/protocol'
import type { ControllerLink, ControllerLog } from './session'
import { Listeners, type ControllerTransport, type TransportMeta } from './transports'

/**
 * The slice of Web Serial this uses. Declared here (the DOM lib has no Web
 * Serial types) and narrow on purpose, so tests hand in a fake and nothing
 * under test ever reaches the real `navigator.serial`.
 */
export interface SerialPortLike {
  getInfo(): { usbVendorId?: number; usbProductId?: number }
  open(options: { baudRate: number }): Promise<void>
  close(): Promise<void>
  readonly readable: ReadableStream<Uint8Array> | null
  readonly writable: WritableStream<Uint8Array> | null
}

export interface SerialLike {
  getPorts(): Promise<SerialPortLike[]>
  addEventListener(type: 'connect' | 'disconnect', listener: (event: Event) => void): void
  removeEventListener(type: 'connect' | 'disconnect', listener: (event: Event) => void): void
}

const BAUD_SWITCH_DELAY_MS = 50
/** How long a close waits for the last write (a `bye`) before it releases the port. */
const FLUSH_ON_CLOSE_MS = 200

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One open Web Serial port as a controller transport. Garbage bytes never
 * close it; the decoder drops them. Close = cancel the reader, release both
 * locks, `port.close()`.
 */
export class SerialPortTransport implements ControllerTransport {
  readonly meta: TransportMeta
  private readonly decoder = new SerialDecoder()
  private readonly items = new Listeners<[DecodedItem]>()
  private readonly closes = new Listeners<[]>()
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null
  private loop: Promise<void> | null = null
  private reopening = false
  private closed = false
  /** The latest write, so a close lets a final `bye` reach the wire first. */
  private lastWrite: Promise<void> = Promise.resolve()
  private _rate: number
  private markReleased: () => void = () => {}
  /** Resolves once `close()` has actually released the port (or at once for a port that never opened). */
  readonly released: Promise<void> = new Promise((resolve) => {
    this.markReleased = resolve
  })

  private constructor(
    private readonly port: SerialPortLike,
    label: string,
    rate: number,
    private readonly noBaud: () => boolean
  ) {
    this.meta = { kind: 'serial', label }
    this._rate = rate
  }

  /** Open `port` at `rate` and start reading. Throws when the port cannot be opened (busy, gone). */
  static async open(port: SerialPortLike, label: string, rate: number, noBaud: () => boolean): Promise<SerialPortTransport> {
    await port.open({ baudRate: rate })
    const transport = new SerialPortTransport(port, label, rate, noBaud)
    transport.attach()
    return transport
  }

  get rate(): number {
    return this._rate
  }

  send(message: HostMessage): void {
    if (this.closed || this.reopening || !this.writer) return
    this.lastWrite = this.writer.write(encodeLine(message)).catch(() => {})
  }

  onItem(listener: (item: DecodedItem) => void): () => void {
    return this.items.add(listener)
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener()
      return () => {}
    }
    return this.closes.add(listener)
  }

  canSwitchBaud(): boolean {
    return !this.closed && this._rate !== BAUD_AUDIO && !this.noBaud()
  }

  async switchBaud(rate: number): Promise<boolean> {
    if (this.closed) return false
    this.reopening = true
    try {
      await sleep(BAUD_SWITCH_DELAY_MS)
      if (this.closed) return false
      await this.detach()
      await this.port.close()
      if (this.closed) return false
      await this.port.open({ baudRate: rate })
      if (this.closed) {
        // Closed while the port was reopening: release what was just opened.
        await this.port.close().catch(() => {})
        return false
      }
      this._rate = rate
      this.decoder.reset()
      this.reopening = false
      this.attach()
      return true
    } catch {
      this.reopening = false
      this.close()
      return false
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const flushed = Promise.race([this.lastWrite, sleep(FLUSH_ON_CLOSE_MS)])
    void (async () => {
      await flushed
      try {
        await this.detach()
      } catch {
        // Already released.
      }
      try {
        await this.port.close()
      } catch {
        // Unplugged or already closed.
      }
      this.markReleased()
    })()
    this.closes.emit()
    this.closes.clear()
    this.items.clear()
  }

  private attach(): void {
    const readable = this.port.readable
    const writable = this.port.writable
    if (!readable || !writable) {
      this.close()
      return
    }
    this.writer = writable.getWriter()
    const reader = readable.getReader()
    this.reader = reader
    this.loop = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (value && value.length > 0) for (const item of this.decoder.push(value)) this.items.emit(item)
        }
      } catch {
        // A read error (unplugged, cancelled) ends the loop.
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // Already released.
        }
      }
      if (!this.reopening && !this.closed) this.close()
    })()
  }

  private async detach(): Promise<void> {
    const reader = this.reader
    const writer = this.writer
    const loop = this.loop
    this.reader = null
    this.writer = null
    this.loop = null
    if (reader) await reader.cancel().catch(() => {})
    if (loop) await loop
    if (writer) {
      try {
        writer.releaseLock()
      } catch {
        // Already released.
      }
    }
  }
}

export interface SerialProbeOptions {
  serial: SerialLike
  /** Make (and register) the session for a port that said hello; `replay` holds that hello. */
  createLink(transport: ControllerTransport, replay: DecodedItem[]): ControllerLink
  helloTimeoutMs?: number
  pollMs?: number
  log?: ControllerLog
}

export interface SerialProbe {
  /** Close every link (with `bye` when a reason is given) and stop probing. */
  stop(bye?: ByeReason): void
  /** One pass over `getPorts()`; also run on a timer and on `connect`. */
  scan(): Promise<void>
}

interface ActivePort {
  transport: SerialPortTransport | null
  link: ControllerLink | null
}

/**
 * The Web Serial probe loop. Only ports whose USB id is in the known table are
 * opened, at the control rate; a port that says no `hello` within 3 s is closed
 * and not probed again until it is unplugged (a re-plugged device is a new
 * object). A port whose link at the audio rate stopped answering pings is
 * marked `noBaud`: its later sessions stay at the control rate. Enumeration
 * (`getPorts`, every 2 s and on `connect`) never opens a port.
 */
export function startSerialProbe(options: SerialProbeOptions): SerialProbe {
  const { serial } = options
  const helloTimeoutMs = options.helloTimeoutMs ?? 3000
  const pollMs = options.pollMs ?? 2000
  const log = options.log ?? { info: () => {}, warn: () => {} }
  const active = new Map<SerialPortLike, ActivePort>()
  let probed = new WeakSet<SerialPortLike>()
  const noBaud = new WeakSet<SerialPortLike>()
  let stopped = false
  let scanning: Promise<void> | null = null
  let portCount = 0

  const waitForHello = (transport: SerialPortTransport): Promise<DecodedItem[] | null> =>
    new Promise((resolve) => {
      const done = (value: DecodedItem[] | null): void => {
        clearTimeout(timer)
        offItem()
        offClose()
        resolve(value)
      }
      const timer = setTimeout(() => done(null), helloTimeoutMs)
      const offItem = transport.onItem((item) => {
        if (item.kind === 'json' && parseDeviceMessage(item.text)?.t === 'hello') done([item])
      })
      const offClose = transport.onClose(() => done(null))
    })

  /** Forget a port only once its close has released it, so a scan cannot reopen it mid-close. */
  const dropWhenReleased = (port: SerialPortLike, entry: ActivePort): void => {
    const done = (): void => {
      if (active.get(port) === entry) active.delete(port)
    }
    if (entry.transport) void entry.transport.released.then(done)
    else done()
  }

  const probe = async (port: SerialPortLike): Promise<void> => {
    const entry: ActivePort = { transport: null, link: null }
    active.set(port, entry)
    const label = `Serial ${++portCount}`
    let transport: SerialPortTransport
    try {
      transport = await SerialPortTransport.open(port, label, BAUD_CONTROL, () => noBaud.has(port))
    } catch (error) {
      active.delete(port)
      // Busy (another tool holds it) or gone: leave it alone until it is re-plugged.
      // InvalidStateError is our own previous session still closing: retry on the next scan.
      if ((error as { name?: string } | null)?.name !== 'InvalidStateError') probed.add(port)
      log.warn('controller port could not be opened', { label, error: error instanceof Error ? error.message : String(error) })
      return
    }
    entry.transport = transport
    if (stopped) {
      transport.close()
      return
    }
    const replay = await waitForHello(transport)
    if (stopped || active.get(port) !== entry) {
      transport.close()
      return
    }
    if (!replay) {
      transport.close()
      dropWhenReleased(port, entry)
      probed.add(port)
      log.info('no controller hello on port; not probing it again until re-plugged', { label })
      return
    }
    const link = options.createLink(transport, replay)
    entry.link = link
    link.onClosed((reason) => {
      dropWhenReleased(port, entry)
      if (reason === 'ping-timeout' && transport.rate === BAUD_AUDIO && !noBaud.has(port)) {
        noBaud.add(port)
        log.warn('controller link failed at the audio rate; staying at the control rate on this port', { label })
      }
    })
  }

  const scanOnce = async (): Promise<void> => {
    let ports: SerialPortLike[]
    try {
      ports = await serial.getPorts()
    } catch {
      return
    }
    for (const port of ports) {
      if (stopped) return
      const info = port.getInfo()
      if (!isKnownControllerUsbId(info.usbVendorId, info.usbProductId)) continue
      if (active.has(port) || probed.has(port)) continue
      void probe(port)
    }
  }

  const scan = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (!scanning) scanning = scanOnce().finally(() => (scanning = null))
    return scanning
  }

  const onConnect = (): void => {
    void scan()
  }
  const onDisconnect = (event: Event): void => {
    const port = event.target as SerialPortLike | null
    if (!port) return
    probed.delete(port)
    const entry = active.get(port)
    if (entry) {
      if (entry.link) entry.link.close()
      else entry.transport?.close()
      dropWhenReleased(port, entry)
    }
  }
  serial.addEventListener('connect', onConnect)
  serial.addEventListener('disconnect', onDisconnect)
  const poll = setInterval(() => void scan(), pollMs)
  void scan()

  return {
    scan,
    stop: (bye) => {
      if (stopped) return
      stopped = true
      clearInterval(poll)
      serial.removeEventListener('connect', onConnect)
      serial.removeEventListener('disconnect', onDisconnect)
      for (const entry of [...active.values()]) {
        if (entry.link) entry.link.close(bye)
        else entry.transport?.close()
      }
      active.clear()
      probed = new WeakSet()
    }
  }
}
