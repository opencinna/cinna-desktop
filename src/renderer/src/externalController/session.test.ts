import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecodedItem } from '../../../shared/externalController/framing'
import type { HostMessage } from '../../../shared/externalController/protocol'
import { ControllerLink, PLACEHOLDER_SESSION_STATE, type FreshSessionState } from './session'
import { Listeners, type ControllerTransport, type TransportKind } from './transports'

class FakeTransport implements ControllerTransport {
  readonly meta: { kind: TransportKind; label: string }
  sent: HostMessage[] = []
  closed = false
  baudSwitches: number[] = []
  switchResult = true
  allowBaud: boolean
  private items = new Listeners<[DecodedItem]>()
  private closes = new Listeners<[]>()
  constructor(kind: TransportKind) {
    this.meta = { kind, label: kind === 'serial' ? 'Serial 1' : 'Loopback 1' }
    this.allowBaud = kind === 'serial'
    if (kind === 'serial') {
      this.canSwitchBaud = () => this.allowBaud && !this.baudSwitches.length
      this.switchBaud = async (rate: number) => {
        this.baudSwitches.push(rate)
        if (!this.switchResult) this.close()
        return this.switchResult
      }
    }
  }
  canSwitchBaud?: () => boolean
  switchBaud?: (rate: number) => Promise<boolean>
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

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('ControllerLink handshake', () => {
  it('on serial: welcome → baud → (ack, reopen) → mode → scr ×2, then ok', async () => {
    const t = new FakeTransport('serial')
    const link = new ControllerLink({ transport: t, hostVersion: '0.14.0' })
    expect(link.meta.status).toBe('handshake')
    t.device(HELLO)
    expect(t.sent).toEqual([
      { t: 'welcome', proto: 1, host: 'desktop', ver: '0.14.0' },
      { t: 'baud', rate: 2_000_000 }
    ])
    t.device({ t: 'baud', ok: true })
    await flush()
    expect(t.baudSwitches).toEqual([2_000_000])
    expect(t.types()).toEqual(['welcome', 'baud', 'mode', 'scr', 'scr'])
    expect(t.sent.slice(2)).toEqual([{ t: 'mode', mode: 'idle' }, ...PLACEHOLDER_SESSION_STATE.screens])
    expect(link.meta).toMatchObject({ status: 'ok', dev: 'kind', fw: '0.1.0', id: 'abc', proto: 1, transport: 'serial', label: 'Serial 1' })
  })

  it('on the loopback socket skips baud', () => {
    const t = new FakeTransport('ws')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    expect(t.types()).toEqual(['welcome', 'mode', 'scr', 'scr'])
    expect(link.meta.status).toBe('ok')
  })

  it('on a noBaud serial port skips baud', () => {
    const t = new FakeTransport('serial')
    t.allowBaud = false
    new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    expect(t.types()).toEqual(['welcome', 'mode', 'scr', 'scr'])
  })

  it('stays at the control rate when the ack never comes or says no', async () => {
    const t = new FakeTransport('serial')
    const link = new ControllerLink({ transport: t, hostVersion: '1', baudAckTimeoutMs: 1000 })
    t.device(HELLO)
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.baudSwitches).toEqual([])
    expect(t.types()).toEqual(['welcome', 'baud', 'mode', 'scr', 'scr'])
    expect(link.meta.status).toBe('ok')

    const u = new FakeTransport('serial')
    new ControllerLink({ transport: u, hostVersion: '1' })
    u.device(HELLO)
    u.device({ t: 'baud', ok: false })
    await flush()
    expect(u.baudSwitches).toEqual([])
    expect(u.types()).toEqual(['welcome', 'baud', 'mode', 'scr', 'scr'])
  })

  it('waits 2 s for the baud ack by default', async () => {
    const t = new FakeTransport('serial')
    new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    await vi.advanceTimersByTimeAsync(1999)
    expect(t.types()).toEqual(['welcome', 'baud'])
    await vi.advanceTimersByTimeAsync(1)
    expect(t.types()).toEqual(['welcome', 'baud', 'mode', 'scr', 'scr'])
  })

  it('ends the session when the reopen at the audio rate fails', async () => {
    const t = new FakeTransport('serial')
    t.switchResult = false
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    t.device({ t: 'baud', ok: true })
    await flush()
    expect(link.meta.status).toBe('closed')
    expect(t.types()).toEqual(['welcome', 'baud'])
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
        ]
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

  it('a later hello starts a fresh session, abandoning a pending baud step', async () => {
    const t = new FakeTransport('serial')
    const link = new ControllerLink({ transport: t, hostVersion: '1' })
    t.device(HELLO)
    t.allowBaud = false
    t.device({ ...HELLO, fw: '0.2.0' })
    await flush()
    expect(t.types()).toEqual(['welcome', 'baud', 'welcome', 'mode', 'scr', 'scr'])
    expect(link.meta.fw).toBe('0.2.0')
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.types().filter((x) => x === 'mode')).toHaveLength(1)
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

