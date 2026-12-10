import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecodedItem } from '../../../shared/externalController/framing'
import type { HostMessage } from '../../../shared/externalController/protocol'
import { ControllerLink, PLACEHOLDER_SESSION_STATE, type FreshSessionState } from './session'
import { Listeners, type ControllerTransport, type TransportKind } from './transports'

class FakeTransport implements ControllerTransport {
  readonly meta: { kind: TransportKind; label: string }
  sent: HostMessage[] = []
  closed = false
  private items = new Listeners<[DecodedItem]>()
  private closes = new Listeners<[]>()
  constructor(kind: TransportKind) {
    this.meta = { kind, label: kind === 'serial' ? 'Serial 1' : 'Loopback 1' }
  }
  send(message: HostMessage): void {
    this.sent.push(message)
  }
  onItem(listener: (item: DecodedItem) => void): () => void {
    return this.items.add(listener)
  }
  onClose(listener: () => void): () => void {
    return this.closes.add(listener)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.closes.emit()
  }
  device(message: Record<string, unknown>): void {
    this.items.emit({ kind: 'json', text: JSON.stringify(message) })
  }
  audio(type: number, payload: Uint8Array): void {
    this.items.emit({ kind: 'audio', type, payload })
  }
  /** Raw non-JSON text on the link (what a garbled line decodes to). */
  garbage(): void {
    this.items.emit({ kind: 'json', text: '\u0001{not json' })
  }
  types(): string[] {
    return this.sent.map((m) => m.t)
  }
}

const HELLO = { t: 'hello', proto: 1, dev: 'kind', fw: '0.1.0', id: 'abc' }

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('ControllerLink handshake', () => {
  it.each(['serial', 'ws'] as const)('on %s: welcome → mode → scr ×2 at once, then ok', (kind) => {
    const t = new FakeTransport(kind)
    const link = new ControllerLink({ transport: t, hostVersion: '0.14.0' })
    expect(link.meta.status).toBe('handshake')
    t.device(HELLO)
    expect(t.sent).toEqual([
      { t: 'welcome', proto: 1, host: 'desktop', ver: '0.14.0' },
      { t: 'mode', mode: 'idle' },
      ...PLACEHOLDER_SESSION_STATE.screens
    ])
    expect(link.meta).toMatchObject({ status: 'ok', dev: 'kind', fw: '0.1.0', id: 'abc', proto: 1, transport: kind })
  })

  it('ignores a baud message, which is not part of the protocol', () => {
    const t = new FakeTransport('serial')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    t.device({ t: 'baud', ok: true })
    expect(t.types()).toEqual(['welcome', 'mode', 'scr', 'scr'])
    expect(link.meta.status).toBe('ok')
  })

  it('takes mode and screens from the fresh-state provider on every session', () => {
    const t = new FakeTransport('ws')
    let n = 0
    const freshState = (): FreshSessionState => {
      n += 1
      return {
        mode: 'quicknav',
        screens: [
          { t: 'scr', eye: 1, kind: 'list', title: 'Recent', items: [`a${n}`], sel: 0 },
          { t: 'scr', eye: 2, kind: 'status', title: 'Task', state: 'running' }
        ],
        scroll: false
      }
    }
    new ControllerLink({ transport: t, hostVersion: '1', freshState })
    t.device(HELLO)
    t.device(HELLO)
    expect(t.sent.filter((m) => m.t === 'scr' && m.eye === 1)).toEqual([
      { t: 'scr', eye: 1, kind: 'list', title: 'Recent', items: ['a1'], sel: 0 },
      { t: 'scr', eye: 1, kind: 'list', title: 'Recent', items: ['a2'], sel: 0 }
    ])
    expect(t.sent.filter((m) => m.t === 'mode')).toEqual([{ t: 'mode', mode: 'quicknav' }, { t: 'mode', mode: 'quicknav' }])
  })

  it('replays items the probe already read', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1', replay: [{ kind: 'json', text: JSON.stringify(HELLO) }] })
    expect(link.meta.status).toBe('ok')
  })

  it('a later hello starts a fresh session with one ping timer', async () => {
    const t = new FakeTransport('serial')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    t.device({ ...HELLO, fw: '0.2.0' })
    expect(t.types()).toEqual(['welcome', 'mode', 'scr', 'scr', 'welcome', 'mode', 'scr', 'scr'])
    expect(link.meta.fw).toBe('0.2.0')
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.types().filter((x) => x === 'ping')).toHaveLength(1)
  })
})

describe('ControllerLink scroll stream', () => {
  const SCROLL_HELLO = { ...HELLO, caps: { events: ['up', 'down', 'scroll'] } }
  const wanting = (scroll: boolean) => (): FreshSessionState => ({ ...PLACEHOLDER_SESSION_STATE, scroll })

  it('a controller that announces it and a host that wants it: scroll on after the screens', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1', freshState: wanting(true) })
    t.device(SCROLL_HELLO)
    expect(t.types()).toEqual(['welcome', 'mode', 'scr', 'scr', 'scroll'])
    expect(t.sent.at(-1)).toEqual({ t: 'scroll', on: true })
    expect(link.meta.canScroll).toBe(true)
  })

  it('nothing about scroll when the host does not want it or the controller did not announce it', () => {
    const off = new FakeTransport('ws')
    new ControllerLink({ transport: off, hostVersion: '1', freshState: wanting(false) })
    off.device(SCROLL_HELLO)
    expect(off.types()).toEqual(['welcome', 'mode', 'scr', 'scr'])
    const old = new FakeTransport('ws')
    const link = new ControllerLink({ transport: old, hostVersion: '1', freshState: wanting(true) })
    old.device(HELLO)
    expect(old.types()).toEqual(['welcome', 'mode', 'scr', 'scr'])
    expect(link.meta.canScroll).toBe(false)
  })

  it('a later hello without the cap takes canScroll back', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1', freshState: wanting(true) })
    t.device(SCROLL_HELLO)
    t.device(HELLO)
    expect(link.meta.canScroll).toBe(false)
    expect(t.types().slice(5)).toEqual(['welcome', 'mode', 'scr', 'scr'])
  })

  it('delivers scroll speeds of a live session apart from the finished events', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    const speeds: number[] = []
    const events: unknown[] = []
    link.onScroll((v) => speeds.push(v))
    link.onEvent((e) => events.push(e))
    t.device({ t: 'ev', ev: 'scroll', v: 0.5 }) // before hello: ignored
    t.device(SCROLL_HELLO)
    t.device({ t: 'ev', ev: 'scroll', v: 0.42 })
    t.device({ t: 'ev', ev: 'scroll', v: 0 })
    t.device({ t: 'ev', ev: 'scroll', v: 'fast' })
    t.device({ t: 'ev', ev: 'up' })
    expect(speeds).toEqual([0.42, 0])
    expect(events).toEqual([{ t: 'ev', ev: 'up' }])
  })
})

describe('ControllerLink protocol mismatch', () => {
  it('answers bye proto, lists the link as unsupported and stays open', async () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    const events: unknown[] = []
    link.onEvent((e) => events.push(e))
    t.device({ ...HELLO, proto: 2 })
    expect(t.sent).toEqual([{ t: 'bye', reason: 'proto' }])
    expect(link.meta).toMatchObject({ status: 'unsupported', proto: 2 })
    expect(t.closed).toBe(false)
    t.device({ t: 'ev', ev: 'click' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(events).toEqual([])
    expect(t.types()).toEqual(['bye'])
    expect(link.send({ t: 'snd', cue: 'done' })).toBe(false)
  })

  it('a later hello with the right proto recovers', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device({ ...HELLO, proto: 2 })
    t.device(HELLO)
    expect(link.meta.status).toBe('ok')
  })
})

describe('ControllerLink ping', () => {
  it('pings every 2 s and keeps a link that answers', async () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(2000)
      const ping = t.sent.at(-1)
      expect(ping).toEqual({ t: 'ping', n: i })
      t.device({ t: 'pong', n: i })
    }
    expect(link.meta.status).toBe('ok')
  })

  it('drops the link after 3 unanswered pings', async () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    const reasons: string[] = []
    link.onClosed((r) => reasons.push(r))
    t.device(HELLO)
    await vi.advanceTimersByTimeAsync(6000)
    expect(t.sent.filter((m) => m.t === 'ping')).toHaveLength(3)
    expect(link.meta.status).toBe('ok')
    await vi.advanceTimersByTimeAsync(2000)
    expect(link.meta.status).toBe('closed')
    expect(reasons).toEqual(['ping-timeout'])
    expect(t.closed).toBe(true)
  })

  it('does not ping before the handshake is done', async () => {
    const t = new FakeTransport('ws')
    new ControllerLink({ transport: t, hostVersion: '1' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.sent).toEqual([])
  })
})

describe('ControllerLink messages', () => {
  it('delivers events, mic state and PCM of a live session; ignores unknowns', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    const got: unknown[] = []
    link.onEvent((e) => got.push(e))
    link.onMic((m) => got.push(m))
    link.onAudio((pcm) => got.push(Array.from(pcm)))
    t.device({ t: 'ev', ev: 'click' }) // before hello: ignored
    t.device(HELLO)
    t.device({ t: 'ev', ev: 'down', rep: true })
    t.device({ t: 'ev', ev: 'shake' })
    t.device({ t: 'config', x: 1 })
    t.device({ t: 'mic', state: 'on' })
    t.audio(1, new Uint8Array([1, 2]))
    t.audio(9, new Uint8Array([3]))
    t.garbage()
    expect(got).toEqual([{ t: 'ev', ev: 'down', rep: true }, { t: 'mic', state: 'on' }, [1, 2]])
  })

  it('send goes out only while live; close says bye and closes the transport', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    expect(link.send({ t: 'mode', mode: 'quicknav' })).toBe(false)
    t.device(HELLO)
    expect(link.send({ t: 'snd', cue: 'edge' })).toBe(true)
    link.close('off')
    expect(t.sent.slice(-2)).toEqual([{ t: 'snd', cue: 'edge' }, { t: 'bye', reason: 'off' }])
    expect(t.closed).toBe(true)
    expect(link.meta.status).toBe('closed')
  })

  it('a closed transport closes the link', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    const reasons: string[] = []
    link.onClosed((r) => reasons.push(r))
    t.device(HELLO)
    t.close()
    expect(reasons).toEqual(['transport'])
  })
})


describe('ControllerLink screen kinds', () => {
  it('come from hello, for the link and for its fresh state; the v1 four without them', () => {
    const t = new FakeTransport('ws')
    const seen: string[][] = []
    const link = new ControllerLink({
      transport: t,
      hostVersion: '1',
      freshState: (kinds) => {
        seen.push(kinds)
        return PLACEHOLDER_SESSION_STATE
      }
    })
    t.device({ ...HELLO, caps: { kinds: ['list', 'gauge', 'where'] } })
    expect(link.meta.kinds).toEqual(['list', 'gauge', 'where'])
    t.device(HELLO)
    expect(link.meta.kinds).toEqual(['list', 'status', 'rec', 'text'])
    expect(seen).toEqual([['list', 'gauge', 'where'], ['list', 'status', 'rec', 'text']])
  })
})

describe('ControllerLink clock', () => {
  const CLOCK_HELLO = { ...HELLO, caps: { clock: true } }
  const HOUR = 60 * 60 * 1000
  const times = (t: FakeTransport): HostMessage[] => t.sent.filter((m) => m.t === 'time')

  /** A link that answers its pings, so it outlives an hour. */
  function answering(t: FakeTransport): void {
    const send = t.send.bind(t)
    t.send = (message) => {
      send(message)
      if (message.t === 'ping') t.device({ t: 'pong', n: message.n })
    }
  }

  function connect(hello: Record<string, unknown> = CLOCK_HELLO): { t: FakeTransport; link: ControllerLink } {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(hello)
    return { t, link }
  }

  beforeEach(() => {
    vi.stubEnv('TZ', 'Europe/Berlin')
    vi.setSystemTime(new Date('2026-01-15T12:00:00.900Z'))
  })
  afterEach(() => vi.unstubAllEnvs())

  it('sends whole seconds and the offset east of UTC after welcome', () => {
    const { t } = connect()
    expect(t.types()).toEqual(['welcome', 'mode', 'scr', 'scr', 'time'])
    expect(times(t)).toEqual([{ t: 'time', epoch: Date.UTC(2026, 0, 15, 12) / 1000, tz: 60 }])
  })

  it('sends once more after the first pong only', () => {
    const { t } = connect()
    t.device({ t: 'pong', n: 1 })
    expect(times(t)).toHaveLength(2)
    t.device({ t: 'pong', n: 2 })
    expect(times(t)).toHaveLength(2)
  })

  it('a fresh hello sends again, then once more on its first pong, with one hourly timer', async () => {
    const { t } = connect()
    answering(t)
    t.device(CLOCK_HELLO)
    expect(times(t)).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2000)
    expect(times(t)).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(HOUR - 2000)
    expect(times(t)).toHaveLength(4)
  })

  it('sends hourly, reading the time and offset at each send', async () => {
    vi.setSystemTime(new Date('2026-03-29T00:30:00Z'))
    const { t } = connect()
    answering(t)
    await vi.advanceTimersByTimeAsync(HOUR - 1)
    expect(times(t)).toHaveLength(2) // welcome, first pong
    await vi.advanceTimersByTimeAsync(1)
    expect(times(t).at(-1)).toEqual({ t: 'time', epoch: Date.UTC(2026, 2, 29, 1, 30) / 1000, tz: 120 })
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(times(t)).toHaveLength(4)
  })

  it.each([undefined, {}, { clock: false }, { clock: 'yes' }])('never without caps.clock true (%o)', async (caps) => {
    const { t } = connect({ ...HELLO, ...(caps ? { caps } : {}) })
    answering(t)
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(times(t)).toEqual([])
  })

  it.each([
    ['bye', (_t: FakeTransport, link: ControllerLink) => link.close('quit')],
    ['link loss', (t: FakeTransport) => t.close()],
    ['an unsupported hello', (t: FakeTransport) => t.device({ ...CLOCK_HELLO, proto: 2 })]
  ])('stops on %s', async (_name, end) => {
    const { t, link } = connect()
    end(t, link)
    t.device({ t: 'pong', n: 1 })
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(times(t)).toHaveLength(1)
  })

  it.each(['handshake', 'ok'])('starts no timer when a listener closes the link on %s', (status) => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    link.onMeta((meta) => {
      if (meta.status === status) link.close()
    })
    t.device(CLOCK_HELLO)
    expect(link.closed).toBe(true)
    expect(times(t)).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops when the pings go unanswered', async () => {
    const { t, link } = connect()
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(link.closed).toBe(true)
    expect(times(t)).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
