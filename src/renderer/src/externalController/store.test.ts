import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExternalControllerLinkMessage, ExternalControllerLinkPort, ExternalControllerStatus } from '../../../shared/externalController/link'
import { startExternalController } from './bootstrap'
import { ControllerLink } from './session'
import {
  getPrimaryControllerLink,
  onPrimaryControllerChange,
  onPrimaryControllerEvent,
  onPrimaryControllerScroll,
  primaryControllerCanScroll,
  registerControllerLink,
  resetExternalControllerStoreForTests,
  sendToPrimaryController,
  setControllerFreshSessionState,
  subscribePrimaryControllerPcm,
  useExternalControllerStore
} from './store'

/** A relayed loopback port as the preload hands it over, with the device on the far end. */
class FakeLinkPort implements ExternalControllerLinkPort {
  sent: ExternalControllerLinkMessage[] = []
  closed = false
  private messages = new Set<(m: Exclude<ExternalControllerLinkMessage, { kind: 'close' }>) => void>()
  private closes = new Set<() => void>()
  send(message: ExternalControllerLinkMessage): void {
    this.sent.push(message)
  }
  onMessage(l: (m: Exclude<ExternalControllerLinkMessage, { kind: 'close' }>) => void): () => void {
    this.messages.add(l)
    return () => this.messages.delete(l)
  }
  onClose(l: () => void): () => void {
    this.closes.add(l)
    return () => this.closes.delete(l)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const l of this.closes) l()
  }
  say(message: Record<string, unknown>): void {
    for (const l of this.messages) l({ kind: 'text', text: JSON.stringify(message) })
  }
  pcm(bytes: number[]): void {
    for (const l of this.messages) l({ kind: 'binary', bytes: new Uint8Array([1, ...bytes]) })
  }
  hostMessages(): Record<string, unknown>[] {
    return this.sent.flatMap((m) => (m.kind === 'text' ? [JSON.parse(m.text) as Record<string, unknown>] : []))
  }
}

const HELLO = { t: 'hello', proto: 1, dev: 'kind', fw: '0.1.0', id: 'abc' }
const STATUS: ExternalControllerStatus = { enabled: true, serialEnabled: false, loopback: { port: 1 }, hostVersion: '0.14.0' }
const LOG = { info: () => {}, warn: () => {} }

function fakeApi(status: Promise<ExternalControllerStatus> = Promise.resolve(STATUS)) {
  let handler: ((meta: { transport: 'ws'; label: string }, link: ExternalControllerLinkPort) => void) | null = null
  return {
    api: {
      status: vi.fn(() => status),
      onLink: vi.fn((h: typeof handler) => {
        handler = h
        return () => {
          handler = null
        }
      })
    },
    relay(label: string): FakeLinkPort {
      const port = new FakeLinkPort()
      handler?.({ transport: 'ws', label }, port)
      return port
    },
    get listening(): boolean {
      return handler !== null
    }
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

afterEach(() => resetExternalControllerStoreForTests())

describe('controller store via the loopback bootstrap', () => {
  it('never touches serial when main says it is off, and relays a link into a session', async () => {
    const fake = fakeApi()
    const getSerial = vi.fn(() => null)
    const runtime = startExternalController({ api: fake.api, getSerial, log: LOG })
    const port = fake.relay('Loopback 1')
    await flush()
    expect(getSerial).not.toHaveBeenCalled()
    port.say(HELLO)
    expect(port.hostMessages().map((m) => m.t)).toEqual(['welcome', 'mode', 'scr', 'scr'])
    expect(port.hostMessages()[0]).toEqual({ t: 'welcome', proto: 1, host: 'desktop', ver: '0.14.0' })
    expect(useExternalControllerStore.getState().links.map((l) => [l.label, l.status])).toEqual([['Loopback 1', 'ok']])
    runtime.stop('off')
    expect(port.closed).toBe(true)
    // Main says bye on loopback sockets; the renderer does not add a second one.
    expect(port.hostMessages().some((m) => m.t === 'bye')).toBe(false)
    expect(useExternalControllerStore.getState().links).toEqual([])
    expect(fake.listening).toBe(false)
  })

  it('asks for serial only when main enables it', async () => {
    const fake = fakeApi(Promise.resolve({ ...STATUS, serialEnabled: true }))
    const getSerial = vi.fn(() => null)
    const runtime = startExternalController({ api: fake.api, getSerial, log: LOG })
    await flush()
    expect(getSerial).toHaveBeenCalledTimes(1)
    runtime.stop()
  })

  it('primary is the first live link; events, PCM and sends follow it', async () => {
    const fake = fakeApi()
    const runtime = startExternalController({ api: fake.api, getSerial: () => null, log: LOG })
    const a = fake.relay('A')
    const b = fake.relay('B')
    await flush()
    const changes: (string | null)[] = []
    onPrimaryControllerChange((meta) => changes.push(meta?.label ?? null))
    a.say(HELLO)
    b.say(HELLO)
    const state = useExternalControllerStore.getState()
    expect(state.links.map((l) => l.label)).toEqual(['A', 'B'])
    expect(getPrimaryControllerLink()?.meta.label).toBe('A')
    expect(changes).toEqual(['A'])

    const events: string[] = []
    onPrimaryControllerEvent((e) => events.push(e.ev))
    const pcm: number[][] = []
    subscribePrimaryControllerPcm((s) => pcm.push(Array.from(s)))
    a.say({ t: 'ev', ev: 'click' })
    b.say({ t: 'ev', ev: 'down' })
    a.pcm([5, 6])
    b.pcm([7])
    expect(events).toEqual(['click'])
    expect(pcm).toEqual([[5, 6]])
    expect(sendToPrimaryController({ t: 'snd', cue: 'done' })).toBe(true)
    expect(a.hostMessages().at(-1)).toEqual({ t: 'snd', cue: 'done' })

    a.close()
    expect(getPrimaryControllerLink()?.meta.label).toBe('B')
    expect(changes.at(-1)).toBe('B')
    b.close()
    expect(getPrimaryControllerLink()).toBeNull()
    expect(changes.at(-1)).toBeNull()
    expect(sendToPrimaryController({ t: 'snd', cue: 'done' })).toBe(false)
    runtime.stop()
  })

  it('scroll speeds and canScroll follow the primary', async () => {
    const fake = fakeApi()
    const runtime = startExternalController({ api: fake.api, getSerial: () => null, log: LOG })
    const a = fake.relay('A')
    const b = fake.relay('B')
    await flush()
    expect(primaryControllerCanScroll()).toBe(false)
    a.say({ ...HELLO, caps: { events: ['up', 'scroll'] } })
    b.say(HELLO)
    expect(primaryControllerCanScroll()).toBe(true)
    const speeds: number[] = []
    onPrimaryControllerScroll((v) => speeds.push(v))
    a.say({ t: 'ev', ev: 'scroll', v: 0.5 })
    b.say({ t: 'ev', ev: 'scroll', v: -0.5 })
    expect(speeds).toEqual([0.5])
    a.close()
    expect(primaryControllerCanScroll()).toBe(false)
    runtime.stop()
  })

  it('keeps the primary while it is live, even when an earlier link goes live later', async () => {
    const fake = fakeApi()
    const runtime = startExternalController({ api: fake.api, getSerial: () => null, log: LOG })
    const a = fake.relay('A')
    const b = fake.relay('B')
    await flush()
    b.say(HELLO)
    a.say(HELLO)
    expect(getPrimaryControllerLink()?.meta.label).toBe('B')
    // B goes away: the first live link in connect order takes over.
    b.close()
    expect(getPrimaryControllerLink()?.meta.label).toBe('A')
    runtime.stop()
  })

  it('keeps an unsupported link listed, never primary', async () => {
    const fake = fakeApi()
    const runtime = startExternalController({ api: fake.api, getSerial: () => null, log: LOG })
    const port = fake.relay('Old')
    await flush()
    port.say({ ...HELLO, proto: 9 })
    expect(useExternalControllerStore.getState().links.map((l) => l.status)).toEqual(['unsupported'])
    expect(useExternalControllerStore.getState().primaryId).toBeNull()
    runtime.stop()
  })

  it('a fresh session takes the provider’s mode and screens', async () => {
    setControllerFreshSessionState(() => ({
      mode: 'recording',
      screens: [
        { t: 'scr', eye: 1, kind: 'rec', secs: 1, level: 0.5 },
        { t: 'scr', eye: 2, kind: 'text', title: 'Listening' }
      ],
      scroll: false
    }))
    const fake = fakeApi()
    const runtime = startExternalController({ api: fake.api, getSerial: () => null, log: LOG })
    const port = fake.relay('A')
    await flush()
    port.say(HELLO)
    expect(port.hostMessages().slice(1)).toEqual([
      { t: 'mode', mode: 'recording' },
      { t: 'scr', eye: 1, kind: 'rec', secs: 1, level: 0.5 },
      { t: 'scr', eye: 2, kind: 'text', title: 'Listening' }
    ])
    runtime.stop()
  })

  it('closes a link that arrives after stop', async () => {
    const fake = fakeApi()
    let resolve!: (s: ExternalControllerStatus) => void
    const pending = new Promise<ExternalControllerStatus>((r) => (resolve = r))
    fake.api.status.mockReturnValue(pending)
    const runtime = startExternalController({ api: fake.api, getSerial: () => null, log: LOG })
    const port = fake.relay('Late')
    runtime.stop()
    resolve(STATUS)
    await flush()
    expect(port.closed).toBe(true)
    expect(useExternalControllerStore.getState().links).toEqual([])
  })

  it('ignores registering a closed link', () => {
    const transport = {
      meta: { kind: 'ws' as const, label: 'x' },
      send: () => {},
      onItem: () => () => {},
      onClose: () => () => {},
      close: () => {}
    }
    const link = new ControllerLink({ transport, hostVersion: '1' })
    link.close()
    registerControllerLink(link)
    expect(useExternalControllerStore.getState().links).toEqual([])
  })
})
