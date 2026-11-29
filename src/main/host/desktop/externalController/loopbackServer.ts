import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import type { ByeReason } from '../../../../shared/externalController/protocol'
import type { ExternalControllerLinkMessage, ExternalControllerLinkMeta } from '../../../../shared/externalController/link'
import { createLogger } from '../../../logger/logger'

const logger = createLogger('external-controller')

/** A WebSocket message is one control line or one audio frame; far below this. */
const MAX_WS_PAYLOAD = 64 * 1024

/**
 * The main-side end of one relayed link: in the app, port1 of a
 * `MessageChannelMain` whose port2 went to the main window. Kept abstract so
 * the server runs (and is tested) in plain Node.
 */
export interface LoopbackLinkSink {
  post(message: ExternalControllerLinkMessage): void
  onMessage(listener: (message: ExternalControllerLinkMessage) => void): void
  /** The renderer end went away (window closed or reloaded). */
  onClose(listener: () => void): void
  close(): void
}

export interface LoopbackServerDeps {
  /** `<userData>/external-controller.json`. */
  discoveryPath: string
  /** A link to the main window for one authorised socket; `null` when there is no window (the socket is refused: no window, or its renderer is not listening). */
  openLink(meta: ExternalControllerLinkMeta): LoopbackLinkSink | null
}

/** The discovery file a dev simulator or E2E test reads. */
export interface LoopbackDiscovery {
  url: string
  token: string
  pid: number
}

interface Connection {
  socket: WebSocket
  sink: LoopbackLinkSink
  closed: boolean
}

function bearerFrom(request: IncomingMessage): string | null {
  const header = request.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice('Bearer '.length).trim()
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    return url.searchParams.get('token')
  } catch {
    return null
  }
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

function rawToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0))
  // A copy, not a view into ws's pooled buffer: it is posted across a port.
  return new Uint8Array(data)
}

/**
 * The loopback WebSocket for the experimental external controller API: the
 * same protocol as the serial link, for dev simulators and E2E. Listens on
 * 127.0.0.1, port 0, only while the setting is on. A client authenticates
 * with `Authorization: Bearer <token>` (or `?token=`); the token is in the
 * discovery file (0600) and nowhere else — never logged, never sent to the
 * renderer. Each socket is relayed to the main window over its own port.
 */
export class ExternalControllerLoopbackServer {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private token: Buffer | null = null
  private connections = new Set<Connection>()
  private listenPort: number | null = null
  private starting: Promise<number> | null = null
  private linkCount = 0

  constructor(private readonly deps: LoopbackServerDeps) {}

  get port(): number | null {
    return this.listenPort
  }

  /** Starts once; resolves the listen port. */
  start(): Promise<number> {
    if (this.starting) return this.starting
    const token = randomBytes(32).toString('base64url')
    this.token = Buffer.from(token)
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD })
    const server = createServer((_request, response) => {
      response.writeHead(426, { Connection: 'close' })
      response.end()
    })
    server.on('upgrade', (request, socket, head) => {
      if (!this.authorised(request)) {
        logger.warn('loopback connection refused: bad token')
        refuse(socket, 401, 'Unauthorized')
        return
      }
      wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws))
    })
    this.server = server
    this.wss = wss
    this.starting = new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('external controller loopback has no address'))
          return
        }
        server.off('error', reject)
        server.on('error', (error) => logger.warn('loopback server error', { error: error.message }))
        this.listenPort = address.port
        try {
          this.writeDiscovery({ url: `ws://127.0.0.1:${address.port}`, token, pid: process.pid })
        } catch (error) {
          logger.warn('could not write the discovery file', { error: error instanceof Error ? error.message : String(error) })
        }
        logger.info('loopback listening', { port: address.port })
        resolve(address.port)
      })
    })
    this.starting.catch(() => this.teardown())
    return this.starting
  }

  /**
   * Switch off (`off`) or app quit (`quit`): `bye` on every socket, close
   * them and their window ports, close the server, delete the discovery
   * file. Synchronous up to the sockets' own close handshakes, so a quit
   * path can call it without awaiting.
   */
  stop(reason: ByeReason): void {
    if (!this.server) return
    const bye = JSON.stringify({ t: 'bye', reason })
    for (const connection of [...this.connections]) {
      if (connection.socket.readyState === connection.socket.OPEN) connection.socket.send(bye)
      this.closeConnection(connection, 'host stopped')
    }
    logger.info('loopback stopped', { reason })
    this.teardown()
  }

  private teardown(): void {
    const server = this.server
    this.server = null
    this.wss?.close()
    this.wss = null
    server?.close()
    server?.closeAllConnections()
    this.token?.fill(0)
    this.token = null
    this.listenPort = null
    this.starting = null
    removeDiscoveryFile(this.deps.discoveryPath)
  }

  private authorised(request: IncomingMessage): boolean {
    const expected = this.token
    const offered = bearerFrom(request)
    if (!expected || !offered) return false
    const given = Buffer.from(offered)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private accept(socket: WebSocket): void {
    const label = `Loopback ${++this.linkCount}`
    const sink = this.deps.openLink({ transport: 'ws', label })
    if (!sink) {
      logger.warn('loopback link refused: no main window or renderer not listening')
      socket.close(1013, 'host not ready')
      return
    }
    const connection: Connection = { socket, sink, closed: false }
    this.connections.add(connection)
    logger.info('link open', { transport: 'ws', label })
    socket.on('message', (data, isBinary) => {
      if (connection.closed) return
      if (isBinary) sink.post({ kind: 'binary', bytes: rawToBytes(data) })
      else sink.post({ kind: 'text', text: Buffer.from(rawToBytes(data)).toString('utf8') })
    })
    socket.on('close', () => this.closeConnection(connection, 'socket closed'))
    socket.on('error', (error) => logger.warn('loopback socket error', { label, error: error.message }))
    sink.onMessage((message) => {
      if (connection.closed) return
      if (message.kind === 'close') this.closeConnection(connection, 'renderer closed')
      else if (socket.readyState === socket.OPEN) socket.send(message.kind === 'text' ? message.text : message.bytes)
    })
    sink.onClose(() => this.closeConnection(connection, 'window port closed'))
  }

  private closeConnection(connection: Connection, why: string): void {
    if (connection.closed) return
    connection.closed = true
    this.connections.delete(connection)
    try {
      connection.sink.post({ kind: 'close' })
    } catch {
      // The window end is already gone.
    }
    connection.sink.close()
    if (connection.socket.readyState === connection.socket.OPEN || connection.socket.readyState === connection.socket.CONNECTING) {
      connection.socket.close(1000, 'closed')
    }
    logger.info('link close', { transport: 'ws', why })
  }

  private writeDiscovery(discovery: LoopbackDiscovery): void {
    writeFileSync(this.deps.discoveryPath, `${JSON.stringify(discovery)}\n`, { mode: 0o600 })
    // `mode` applies only when the file is created; a stale file keeps its old one.
    chmodSync(this.deps.discoveryPath, 0o600)
  }
}

/** Remove a discovery file (also a stale one left by a crash); never throws. */
export function removeDiscoveryFile(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch (error) {
    logger.warn('could not remove the discovery file', { error: error instanceof Error ? error.message : String(error) })
  }
}
