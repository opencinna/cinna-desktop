import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeLine } from '../../../shared/externalController/framing'
import { startSerialProbe, type SerialLike, type SerialPortLike, type SerialProbe } from './serialTransport'
import { ControllerLink } from './session'

/**
 * A fake Web Serial port with a scripted device on the far end. Nothing here
 * reaches the real `navigator.serial`.
 */
class FakePort implements SerialPortLike {
  opens: number[] = []
  closes = 0
  /** Host → device messages, per open, parsed. */
  written: Record<string, unknown>[][] = []
  readable: ReadableStream<Uint8Array> | null = null
  writable: WritableStream<Uint8Array> | null = null
  openError: Error | null = null
  /** When set, `open` waits for it before the port is open. */
  openGate: Promise<void> | null = null
  /** The device's reply to a host message, written back on the same open. */
  device: ((message: Record<string, unknown>, port: FakePort) => void) | null = null
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null
  private pending = ''

  constructor(private readonly info: { usbVendorId?: number; usbProductId?: number } = { usbVendorId: 0x1a86, usbProductId: 0x55d3 }) {}

  getInfo(): { usbVendorId?: number; usbProductId?: number } {
    return this.info
  }

  get isOpen(): boolean {
    return this.readable !== null
  }

  get rate(): number | undefined {
    return this.opens.at(-1)
  }

  get lastWritten(): Record<string, unknown>[] {
    return this.written.at(-1) ?? []
  }

  async open({ baudRate }: { baudRate: number }): Promise<void> {
    if (this.openError) throw this.openError
    if (this.readable) throw new DOMException('The port is already open.', 'InvalidStateError')
    if (this.openGate) await this.openGate
    this.opens.push(baudRate)
    const sink: Record<string, unknown>[] = []
    this.written.push(sink)
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller
      }
    })
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.pending += new TextDecoder().decode(chunk)
        let nl: number
        while ((nl = this.pending.indexOf('\n')) >= 0) {
          const message = JSON.parse(this.pending.slice(0, nl)) as Record<string, unknown>
          this.pending = this.pending.slice(nl + 1)
          sink.push(message)
          this.device?.(message, this)
        }
      }
    })
  }

  async close(): Promise<void> {
    if (!this.readable) throw new Error('not open')
    if (this.readable.locked || this.writable?.locked) throw new Error('locked')
    this.closes += 1
    try {
      this.controller?.close()
    } catch {
      // Already errored.
    }
    this.readable = null
    this.writable = null
    this.controller = null
  }

  /** The device writes a control line. */
  say(message: Record<string, unknown>): void {
    this.controller?.enqueue(encodeLine(message))
  }

  bytes(bytes: Uint8Array): void {
    this.controller?.enqueue(bytes)
  }

  /** Unplugged: the stream errors. */
  pull(): void {
    try {
      this.controller?.error(new Error('device lost'))
    } catch {
      // Already closed.
    }
  }
}

class FakeSerial implements SerialLike {
  ports: FakePort[] = []
  getPortsCalls = 0
  private listeners = { connect: new Set<(e: Event) => void>(), disconnect: new Set<(e: Event) => void>() }
  async getPorts(): Promise<SerialPortLike[]> {
    this.getPortsCalls += 1
    return [...this.ports]
  }
  addEventListener(type: 'connect' | 'disconnect', listener: (event: Event) => void): void {
    this.listeners[type].add(listener)
  }
  removeEventListener(type: 'connect' | 'disconnect', listener: (event: Event) => void): void {
    this.listeners[type].delete(listener)
  }
  plug(port: FakePort): void {
    this.ports.push(port)
    for (const l of this.listeners.connect) l({ target: port } as unknown as Event)
  }
  unplug(port: FakePort): void {
    this.ports = this.ports.filter((p) => p !== port)
    port.pull()
    for (const l of this.listeners.disconnect) l({ target: port } as unknown as Event)
  }
  get listenerCount(): number {
    return this.listeners.connect.size + this.listeners.disconnect.size
  }
}

const HELLO = { t: 'hello', proto: 1, dev: 'kind', fw: '0.1.0', id: 'abc' }

/** A well-behaved device: hello on every open, acks baud, answers pings (unless told not to). */
function scriptedDevice(port: FakePort, options: { answerPings?: (rate: number | undefined) => boolean } = {}): void {
  port.device = (message, p) => {
    if (message.t === 'baud') p.say({ t: 'baud', ok: true })
    if (message.t === 'ping' && (options.answerPings?.(p.rate) ?? true)) p.say({ t: 'pong', n: message.n })
  }
}

let serial: FakeSerial
let links: ControllerLink[]
let probe: SerialProbe | null

const start = (): SerialProbe => {
  probe = startSerialProbe({
    serial,
    createLink: (transport, replay) => {
      const link = new ControllerLink({ transport, hostVersion: '0.14.0', replay })
      links.push(link)
      return link
    }
  })
  return probe
}

beforeEach(() => {
  vi.useFakeTimers()
  serial = new FakeSerial()
  links = []
  probe = null
})

afterEach(() => {
  probe?.stop()
  vi.useRealTimers()
})

describe('serial probe', () => {
  it('never opens a port outside the known table', async () => {
    const other = new FakePort({ usbVendorId: 0x2341, usbProductId: 0x0043 })
    const bare = new FakePort({})
    serial.ports.push(other, bare)
    start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(other.opens).toEqual([])
    expect(bare.opens).toEqual([])
    expect(serial.getPortsCalls).toBeGreaterThanOrEqual(5)
  })

  it('closes a port with no hello after 3 s and does not reprobe it until it is unplugged', async () => {
    const port = new FakePort()
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(0)
    expect(port.opens).toEqual([115_200])
    await vi.advanceTimersByTimeAsync(2_999)
    expect(port.isOpen).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(port.isOpen).toBe(false)
    expect(port.closes).toBe(1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(port.opens).toHaveLength(1)
    expect(links).toEqual([])

    // Unplugged and back (same object, as a test can): probed again.
    serial.unplug(port)
    serial.plug(port)
    await vi.advanceTimersByTimeAsync(0)
    expect(port.opens).toHaveLength(2)
  })

  it('garbage alone is not a hello, and never closes the port early', async () => {
    const port = new FakePort()
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(0)
    port.bytes(new Uint8Array([0xff, 0xff, 0x00, 0x01, 0x00]))
    port.say({ t: 'log', msg: 'booting' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(port.isOpen).toBe(true)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(port.isOpen).toBe(false)
  })

  it('a hello within 3 s starts a session that switches to the audio rate by reopening', async () => {
    const port = new FakePort()
    scriptedDevice(port)
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(0)
    port.bytes(new Uint8Array([0xff]))
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(0)
    expect(links).toHaveLength(1)
    expect(port.written[0].map((m) => m.t)).toEqual(['welcome', 'baud'])
    expect(port.written[0][1]).toEqual({ t: 'baud', rate: 2_000_000 })
    // The ack arrived at once; the switch waits 50 ms, then closes and reopens.
    await vi.advanceTimersByTimeAsync(49)
    expect(port.opens).toEqual([115_200])
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(port.opens).toEqual([115_200, 2_000_000])
    expect(port.closes).toBe(1)
    expect(port.written[1].map((m) => m.t)).toEqual(['mode', 'scr', 'scr'])
    expect(links[0].meta.status).toBe('ok')

    // Live at 2 M: pings go out and are answered.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(links[0].meta.status).toBe('ok')
    expect(port.written[1].filter((m) => m.t === 'ping').length).toBeGreaterThanOrEqual(4)
  })

  it('marks a port noBaud when the link at 2 M stops answering, and reopens it at 115200 without a baud step', async () => {
    const port = new FakePort()
    scriptedDevice(port, { answerPings: (rate) => rate !== 2_000_000 })
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(0)
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    expect(port.opens).toEqual([115_200, 2_000_000])
    // Three unanswered pings, then the drop.
    await vi.advanceTimersByTimeAsync(8_000)
    expect(links[0].meta.status).toBe('closed')
    await vi.advanceTimersByTimeAsync(0)
    expect(port.isOpen).toBe(false)
    // The next scan reopens it at the control rate.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(port.opens).toEqual([115_200, 2_000_000, 115_200])
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    expect(links).toHaveLength(2)
    expect(port.lastWritten.map((m) => m.t)).toEqual(['welcome', 'mode', 'scr', 'scr'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(links[1].meta.status).toBe('ok')
    expect(port.opens).toHaveLength(3)
  })

  it('leaves a port it cannot open alone until it is re-plugged', async () => {
    const port = new FakePort()
    port.openError = new Error('busy')
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(port.opens).toEqual([])
    port.openError = null
    await vi.advanceTimersByTimeAsync(10_000)
    expect(port.opens).toEqual([])
    serial.unplug(port)
    serial.plug(port)
    await vi.advanceTimersByTimeAsync(0)
    expect(port.opens).toEqual([115_200])
  })

  it('ignores a boot banner and a debug line before hello, and the session works', async () => {
    const port = new FakePort()
    scriptedDevice(port)
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(0)
    port.bytes(new TextEncoder().encode('ets Jun  8 2016 00:22:57\r\nrst:0x1 (POWERON_RESET)\r\n'))
    port.bytes(new TextEncoder().encode('{"t":"dbg","msg":"boot"}\n'))
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    expect(links).toHaveLength(1)
    expect(links[0].meta.status).toBe('ok')
  })

  it('a close during the baud reopen releases the port that just opened', async () => {
    const port = new FakePort()
    scriptedDevice(port)
    serial.ports.push(port)
    const p = start()
    await vi.advanceTimersByTimeAsync(0)
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(0)
    let release = (): void => {}
    // The first open is done; hold the reopen.
    await vi.advanceTimersByTimeAsync(49)
    port.openGate = new Promise<void>((resolve) => (release = resolve))
    await vi.advanceTimersByTimeAsync(10)
    p.stop('off')
    await vi.advanceTimersByTimeAsync(300)
    release()
    await vi.advanceTimersByTimeAsync(300)
    expect(port.opens).toEqual([115_200, 2_000_000])
    expect(port.isOpen).toBe(false)
    probe = null
  })

  it('an off then on toggle while the port is still closing retries instead of giving it up', async () => {
    const port = new FakePort()
    scriptedDevice(port)
    serial.ports.push(port)
    const first = start()
    await vi.advanceTimersByTimeAsync(0)
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    expect(port.rate).toBe(2_000_000)
    first.stop('off')
    // On again at once: the old close is waiting for its last write to flush.
    start()
    await vi.advanceTimersByTimeAsync(2_500)
    await vi.advanceTimersByTimeAsync(0)
    expect(port.opens.at(-1)).toBe(115_200)
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    expect(links).toHaveLength(2)
    expect(links[1].meta.status).toBe('ok')
  })

  it('an unplugged live port closes its link', async () => {
    const port = new FakePort()
    scriptedDevice(port)
    serial.ports.push(port)
    start()
    await vi.advanceTimersByTimeAsync(0)
    port.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    expect(links[0].meta.status).toBe('ok')
    serial.unplug(port)
    await vi.advanceTimersByTimeAsync(0)
    expect(links[0].meta.status).toBe('closed')
  })

  it('stop says bye on live links, closes every port and stops listening', async () => {
    const live = new FakePort()
    scriptedDevice(live)
    const probing = new FakePort()
    serial.ports.push(live, probing)
    const p = start()
    await vi.advanceTimersByTimeAsync(0)
    live.say(HELLO)
    await vi.advanceTimersByTimeAsync(100)
    p.stop('off')
    await vi.advanceTimersByTimeAsync(300)
    expect(live.lastWritten.at(-1)).toEqual({ t: 'bye', reason: 'off' })
    expect(live.isOpen).toBe(false)
    expect(probing.isOpen).toBe(false)
    expect(serial.listenerCount).toBe(0)
    const calls = serial.getPortsCalls
    await vi.advanceTimersByTimeAsync(10_000)
    expect(serial.getPortsCalls).toBe(calls)
    probe = null
  })
})
