import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import type { ExternalControllerLinkMessage, ExternalControllerLinkMeta } from '../../../../shared/externalController/link'

const logged = vi.hoisted(() => [] as { message: string; data: unknown }[])
vi.mock('../../../logger/logger', () => ({
  createLogger: () => {
    const log = (message: string, data?: unknown): void => {
      logged.push({ message, data })
    }
    return { debug: log, info: log, warn: log, error: log }
  }
}))

const { ExternalControllerLoopbackServer } = await import('./loopbackServer')

/** The window end of a relayed link, as a test sees it. */
class FakeSink {
  received: ExternalControllerLinkMessage[] = []
  closed = false
  private messageListeners: ((m: ExternalControllerLinkMessage) => void)[] = []
  private closeListeners: (() => void)[] = []
  constructor(readonly meta: ExternalControllerLinkMeta) {}
  post(message: ExternalControllerLinkMessage): void {
    this.received.push(message)
  }
  onMessage(listener: (m: ExternalControllerLinkMessage) => void): void {
    this.messageListeners.push(listener)
  }
  onClose(listener: () => void): void {
    this.closeListeners.push(listener)
  }
  close(): void {
    this.closed = true
  }
  /** The renderer sends to the device. */
  fromRenderer(message: ExternalControllerLinkMessage): void {
    for (const l of this.messageListeners) l(message)
  }
  /** The window went away. */
  windowGone(): void {
    for (const l of this.closeListeners) l()
  }
}

let dir: string
let discoveryPath: string
let sinks: FakeSink[]
let server: InstanceType<typeof ExternalControllerLoopbackServer>
const clients: WebSocket[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ext-controller-'))
  discoveryPath = join(dir, 'external-controller.json')
  sinks = []
  logged.length = 0
  server = new ExternalControllerLoopbackServer({
    discoveryPath,
    openLink: (meta) => {
      const sink = new FakeSink(meta)
      sinks.push(sink)
      return sink
    }
  })
})

afterEach(() => {
  server.stop('off')
  for (const c of clients) {
    c.on('error', () => {})
    c.terminate()
  }
  clients.length = 0
  rmSync(dir, { recursive: true, force: true })
})

function discovery(): { url: string; token: string; pid: number } {
  return JSON.parse(readFileSync(discoveryPath, 'utf8'))
}

async function connect(options: { token?: string; query?: boolean } = {}): Promise<WebSocket> {
  const { url, token } = discovery()
  const t = options.token ?? token
  const client = options.query
    ? new WebSocket(`${url}/?token=${encodeURIComponent(t)}`)
    : new WebSocket(url, { headers: { Authorization: `Bearer ${t}` } })
  clients.push(client)
  await once(client, 'open')
  return client
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(check()).toBe(true)
}

describe('ExternalControllerLoopbackServer', () => {
  it('listens on loopback and writes a 0600 discovery file, never logging the token', async () => {
    const port = await server.start()
    expect(server.port).toBe(port)
    const file = discovery()
    expect(file.url).toBe(`ws://127.0.0.1:${port}`)
    expect(file.pid).toBe(process.pid)
    expect(file.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(statSync(discoveryPath).mode & 0o777).toBe(0o600)
    expect(logged.find((l) => l.message === 'loopback listening')?.data).toEqual({ port })
    expect(JSON.stringify(logged)).not.toContain(file.token)
  })

  it('tightens a stale discovery file to 0600', async () => {
    writeFileSync(discoveryPath, 'old', { mode: 0o644 })
    await server.start()
    expect(statSync(discoveryPath).mode & 0o777).toBe(0o600)
  })

  it('refuses a socket without the token, with a wrong one, and with none', async () => {
    const { url } = (await server.start(), discovery())
    for (const headers of [{ Authorization: 'Bearer wrong' }, {}, { Authorization: `Bearer ${discovery().token}x` }]) {
      const client = new WebSocket(url, { headers })
      clients.push(client)
      const [, response] = (await once(client, 'unexpected-response')) as [unknown, { statusCode: number }]
      expect(response.statusCode).toBe(401)
    }
    expect(sinks).toHaveLength(0)
  })

  it('accepts the token as a query parameter', async () => {
    await server.start()
    await connect({ query: true })
    await until(() => sinks.length === 1)
    expect(sinks[0].meta).toEqual({ transport: 'ws', label: 'Loopback 1' })
  })

  it('relays text and binary both ways', async () => {
    await server.start()
    const client = await connect()
    await until(() => sinks.length === 1)
    const sink = sinks[0]

    client.send('{"t":"hello"}')
    client.send(new Uint8Array([1, 9, 8]), { binary: true })
    await until(() => sink.received.length === 2)
    expect(sink.received[0]).toEqual({ kind: 'text', text: '{"t":"hello"}' })
    expect(sink.received[1].kind).toBe('binary')
    expect(Array.from((sink.received[1] as { bytes: Uint8Array }).bytes)).toEqual([1, 9, 8])

    const got: { data: string | Buffer; binary: boolean }[] = []
    client.on('message', (data, isBinary) => got.push({ data: data as Buffer, binary: isBinary }))
    sink.fromRenderer({ kind: 'text', text: '{"t":"welcome"}' })
    sink.fromRenderer({ kind: 'binary', bytes: new Uint8Array([7]) })
    await until(() => got.length === 2)
    expect(got[0]).toMatchObject({ binary: false })
    expect(got[0].data.toString()).toBe('{"t":"welcome"}')
    expect(got[1].binary).toBe(true)
    expect(Array.from(got[1].data as Buffer)).toEqual([7])
  })

  it('closes the window port when the socket closes', async () => {
    await server.start()
    const client = await connect()
    await until(() => sinks.length === 1)
    client.close()
    await until(() => sinks[0].closed)
    expect(sinks[0].received.at(-1)).toEqual({ kind: 'close' })
  })

  it('closes the socket when the renderer closes the link or the window goes', async () => {
    await server.start()
    const a = await connect()
    const b = await connect()
    await until(() => sinks.length === 2)
    const aClosed = once(a, 'close')
    const bClosed = once(b, 'close')
    sinks[0].fromRenderer({ kind: 'close' })
    sinks[1].windowGone()
    await aClosed
    await bClosed
  })

  it('refuses a socket when there is no window', async () => {
    const lonely = new ExternalControllerLoopbackServer({ discoveryPath, openLink: () => null })
    await lonely.start()
    const client = new WebSocket(discovery().url, { headers: { Authorization: `Bearer ${discovery().token}` } })
    clients.push(client)
    const [code] = (await once(client, 'close')) as [number]
    expect(code).toBe(1013)
    lonely.stop('off')
  })

  it.each(['off', 'quit'] as const)('stop(%s) says bye, closes every link and removes the discovery file', async (reason) => {
    await server.start()
    const client = await connect()
    await until(() => sinks.length === 1)
    const messages: string[] = []
    client.on('message', (data) => messages.push(String(data)))
    const closed = once(client, 'close')
    server.stop(reason)
    await closed
    expect(messages).toEqual([JSON.stringify({ t: 'bye', reason })])
    expect(sinks[0].closed).toBe(true)
    expect(existsSync(discoveryPath)).toBe(false)
    expect(server.port).toBeNull()
  })

  it('can start again after a stop, with a fresh token', async () => {
    await server.start()
    const first = discovery().token
    server.stop('off')
    await server.start()
    expect(discovery().token).not.toBe(first)
    await connect()
  })

  it('closes an authorised socket with 1013 "host not ready" when no link can be opened', async () => {
    server.stop('off')
    server = new ExternalControllerLoopbackServer({ discoveryPath, openLink: () => null })
    await server.start()
    const client = await connect()
    const [code, reason] = (await once(client, 'close')) as [number, Buffer]
    expect(code).toBe(1013)
    expect(reason.toString()).toBe('host not ready')
    expect(sinks).toHaveLength(0)
  })
})
