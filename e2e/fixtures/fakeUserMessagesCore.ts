import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A loopback cinna-core with just the routes user messages call
 * (`user-messages.spec.ts`): discovery (with or without `messages: 1`), the
 * user search and `users/me`, and `/api/v1/messages/` — send (multipart:
 * a `payload` JSON field plus one `files` part per file, its filename the
 * relative path), the box lists with `updated_since` deltas, one message, a
 * thread, a file, PATCH, and the mutes. It follows core's contract note
 * (`plan.desktop.md`, "Core as built"): bare error codes in `detail`, the same
 * `client_ref` answered with the first message (200), `Retry-After` on a 429,
 * a reply marking the original handled.
 *
 * Only the signed-in account's own side is modelled: `read`, `handled` and
 * `archived` belong to it. Every request is recorded.
 */

export interface FakePerson { id: string; name: string; email: string }

export const ME: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000001', name: 'Ada Admin', email: 'ada@acme.test' }
export const BOB: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000002', name: 'Bob Baker', email: 'bob@acme.test' }
export const DANA_LEE: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000003', name: 'Dana Lee', email: 'dana.lee@acme.test' }
export const DANA_LOPEZ: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000004', name: 'Dana Lopez', email: 'dana.lopez@acme.test' }
export const PEOPLE: FakePerson[] = [ME, BOB, DANA_LEE, DANA_LOPEZ]

export interface FakeFile { id: string; name: string; mimeType: string; data: Buffer }

export interface FakeMessage {
  id: string
  threadId: string
  replyTo: string | null
  sender: FakePerson
  recipient: FakePerson
  title: string
  summary: string
  body: string
  files: FakeFile[]
  createdAt: string
  updatedAt: string
  /** The signed-in account's own side. */
  readAt: string | null
  handledAt: string | null
  archived: boolean
}

export interface RecordedPost {
  payload: { client_ref: string; recipient_id: string; title: string; summary: string; body: string; reply_to?: string }
  files: Array<{ name: string; text: string }>
  status: number
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

/** The `payload` field and the `files` parts (filename and bytes) of a multipart body. */
function parseMultipart(body: Buffer, contentType: string): { payload: string | null; files: Array<{ name: string; data: Buffer }> } {
  const boundary = /boundary=(.+)$/.exec(contentType)?.[1]
  if (!boundary) throw new Error(`no boundary in ${contentType}`)
  const delimiter = Buffer.from(`--${boundary}`)
  let payload: string | null = null
  const files: Array<{ name: string; data: Buffer }> = []
  let start = body.indexOf(delimiter)
  while (start >= 0) {
    const next = body.indexOf(delimiter, start + delimiter.length)
    if (next < 0) break
    const part = body.subarray(start + delimiter.length + 2, next - 2)
    const split = part.indexOf('\r\n\r\n')
    const headers = part.subarray(0, split).toString('utf8')
    const content = part.subarray(split + 4)
    const name = /name="([^"]+)"/.exec(headers)?.[1] ?? ''
    const filename = /filename="([^"]*)"/.exec(headers)?.[1]
    if (name === 'payload') payload = content.toString('utf8')
    else if (name === 'files' && filename !== undefined) files.push({ name: filename, data: Buffer.from(content) })
    start = next
  }
  return { payload, files }
}

export interface FakeCoreOptions {
  /** Discovery advertises `messages: 1`. */
  messages: boolean
  instanceName?: string
}

export async function fakeUserMessagesCore(options: FakeCoreOptions) {
  let host = ''
  const messages = new Map<string, FakeMessage>()
  const posts: RecordedPost[] = []
  const requests: string[] = []
  const patches: Array<{ id: string; body: Record<string, unknown> }> = []
  const mutes = new Map<string, FakePerson>()
  /** `rateLimit`: that many sends are answered 429 (`Retry-After: 120`) before one goes through. */
  const flags = { rateLimit: 0 }
  let tick = 0
  const base = Date.now() - 3_600_000
  const clock = (): string => new Date(base + ++tick * 1000).toISOString()

  const participant = (person: FakePerson) => ({ id: person.id, name: person.name, email: person.email })
  const fileInfo = (file: FakeFile) => ({ id: file.id, name: file.name, size: file.data.length, mime_type: file.mimeType })
  const item = (m: FakeMessage) => ({
    id: m.id,
    thread_id: m.threadId,
    reply_to: m.replyTo,
    sender: participant(m.sender),
    recipient: participant(m.recipient),
    title: m.title,
    summary: m.summary,
    files: m.files.map(fileInfo),
    created_at: m.createdAt,
    updated_at: m.updatedAt,
    read_at: m.recipient.id === ME.id ? m.readAt : null,
    handled_at: m.recipient.id === ME.id ? m.handledAt : null,
    archived: m.archived
  })
  const full = (m: FakeMessage) => ({ ...item(m), body: m.body })
  const inInbox = (m: FakeMessage): boolean => m.recipient.id === ME.id && !m.archived
  const inArchived = (m: FakeMessage): boolean => m.archived && (m.recipient.id === ME.id || m.sender.id === ME.id)
  const inSent = (m: FakeMessage): boolean => m.sender.id === ME.id

  function add(input: {
    from: FakePerson
    to?: FakePerson
    title: string
    summary: string
    body?: string
    files?: Array<{ name: string; text: string }>
    replyTo?: string | null
    threadId?: string
    archived?: boolean
  }): FakeMessage {
    const id = randomUUID()
    const stamp = clock()
    const message: FakeMessage = {
      id,
      threadId: input.threadId ?? id,
      replyTo: input.replyTo ?? null,
      sender: input.from,
      recipient: input.to ?? ME,
      title: input.title,
      summary: input.summary,
      body: input.body ?? '',
      files: (input.files ?? []).map((file) => ({ id: randomUUID(), name: file.name, mimeType: 'text/plain', data: Buffer.from(file.text) })),
      createdAt: stamp,
      updatedAt: stamp,
      readAt: null,
      handledAt: null,
      archived: input.archived ?? false
    }
    messages.set(id, message)
    return message
  }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const body = await readBody(req)
    requests.push(`${req.method} ${url.pathname}${url.search}`)
    const send = (value: unknown, status = 200, headers: Record<string, string> = {}): void => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      for (const [key, header] of Object.entries(headers)) res.setHeader(key, header)
      res.end(JSON.stringify(value))
    }
    const path = url.pathname
    if (req.method === 'GET' && path === '/.well-known/cinna-desktop') {
      send({
        authorization_endpoint: `${host}/oauth/authorize`,
        token_endpoint: `${host}/oauth/token`,
        userinfo_endpoint: `${host}/oauth/userinfo`,
        instance_name: options.instanceName ?? 'Acme Labs',
        ...(options.messages ? { messages: 1 } : {})
      })
      return
    }
    if (req.method === 'GET' && path === '/api/v1/users/me') return send({ id: ME.id, email: ME.email, full_name: ME.name })
    if (req.method === 'GET' && path === '/api/v1/users/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const found = PEOPLE.filter((person) => person.id !== ME.id && (person.name.toLowerCase().includes(q) || person.email.toLowerCase().includes(q)))
      return send({ data: found.map((person) => ({ id: person.id, email: person.email, full_name: person.name })), count: found.length })
    }

    if (path === '/api/v1/messages/' || path === '/api/v1/messages') {
      if (req.method === 'POST') {
        const parsed = parseMultipart(body, String(req.headers['content-type'] ?? ''))
        if (!parsed.payload) return send({ detail: 'No payload.' }, 422)
        const payload = JSON.parse(parsed.payload) as RecordedPost['payload']
        const record: RecordedPost = { payload, files: parsed.files.map((file) => ({ name: file.name, text: file.data.toString('utf8') })), status: 0 }
        posts.push(record)
        const earlier = [...messages.values()].find((m) => m.sender.id === ME.id && (m as FakeMessage & { clientRef?: string }).clientRef === payload.client_ref)
        if (earlier) {
          record.status = 200
          return send(full(earlier), 200)
        }
        if (flags.rateLimit > 0) {
          flags.rateLimit -= 1
          record.status = 429
          return send({ detail: 'rate_limited' }, 429, { 'Retry-After': '120' })
        }
        const recipient = PEOPLE.find((person) => person.id === payload.recipient_id)
        if (!recipient) {
          record.status = 404
          return send({ detail: 'recipient_unavailable' }, 404)
        }
        const original = payload.reply_to ? messages.get(payload.reply_to) : undefined
        const created = add({
          from: ME,
          to: recipient,
          title: payload.title,
          summary: payload.summary,
          body: payload.body,
          files: parsed.files.map((file) => ({ name: file.name, text: file.data.toString('utf8') })),
          replyTo: original?.id ?? null,
          ...(original ? { threadId: original.threadId } : {})
        })
        ;(created as FakeMessage & { clientRef?: string }).clientRef = payload.client_ref
        // A reply marks the original handled on the server.
        if (original && original.recipient.id === ME.id) {
          original.handledAt = clock()
          original.updatedAt = original.handledAt
        }
        record.status = 201
        return send(full(created), 201)
      }
      if (req.method === 'GET') {
        const box = url.searchParams.get('box') ?? 'inbox'
        const since = url.searchParams.get('updated_since')
        const sinceId = url.searchParams.get('updated_since_id')
        const limit = Number(url.searchParams.get('limit') ?? 50)
        let list = [...messages.values()].filter(box === 'sent' ? inSent : box === 'archived' ? inArchived : inInbox)
        if (since) {
          const at = Date.parse(since)
          list = list
            .filter((m) => Date.parse(m.updatedAt) > at || (sinceId !== null && Date.parse(m.updatedAt) === at && m.id > sinceId))
            .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || a.id.localeCompare(b.id))
        } else {
          list.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        }
        const waiting = [...messages.values()].filter((m) => inInbox(m) && !m.handledAt).length
        return send({ data: list.slice(0, limit).map(item), count: list.length, waiting_count: waiting })
      }
    }
    if (path === '/api/v1/messages/mutes' && req.method === 'GET') {
      return send({ data: [...mutes.values()].map((user) => ({ user: participant(user), created_at: clock() })), count: mutes.size })
    }
    const mute = /^\/api\/v1\/messages\/mutes\/([0-9a-f-]{36})$/.exec(path)
    if (mute) {
      const person = PEOPLE.find((candidate) => candidate.id === mute[1])
      if (!person) return send({ detail: 'User not found' }, 404)
      if (req.method === 'PUT') mutes.set(person.id, person)
      else if (req.method === 'DELETE') mutes.delete(person.id)
      return send({ message: 'ok' })
    }
    const thread = /^\/api\/v1\/messages\/threads\/([0-9a-f-]{36})$/.exec(path)
    if (thread && req.method === 'GET') {
      const list = [...messages.values()].filter((m) => m.threadId === thread[1]).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      return send({ data: list.map(full), count: list.length })
    }
    const file = /^\/api\/v1\/messages\/([0-9a-f-]{36})\/files\/([0-9a-f-]{36})$/.exec(path)
    if (file && req.method === 'GET') {
      const found = messages.get(file[1])?.files.find((candidate) => candidate.id === file[2])
      if (!found) return send({ detail: 'File not found' }, 404)
      res.statusCode = 200
      res.setHeader('content-type', found.mimeType)
      res.end(found.data)
      return
    }
    const one = /^\/api\/v1\/messages\/([0-9a-f-]{36})$/.exec(path)
    if (one) {
      const message = messages.get(one[1])
      if (!message) return send({ detail: 'Message not found' }, 404)
      if (req.method === 'GET') return send(full(message))
      if (req.method === 'PATCH') {
        const patch = JSON.parse(body.toString('utf8')) as Record<string, unknown>
        patches.push({ id: message.id, body: patch })
        const stamp = clock()
        if (patch.read === true && !message.readAt) message.readAt = stamp
        if (patch.handled === true && !message.handledAt) message.handledAt = stamp
        if (typeof patch.archived === 'boolean') message.archived = patch.archived
        message.updatedAt = stamp
        return send(full(message))
      }
      if (req.method === 'DELETE') {
        messages.delete(message.id)
        return send({ message: 'Message deleted' })
      }
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    host,
    messages,
    posts,
    requests,
    patches,
    mutes,
    flags,
    /** A message someone sent the signed-in account (or, with `to`, anyone else). */
    add,
    async close(): Promise<void> {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
export type FakeUserMessagesCore = Awaited<ReturnType<typeof fakeUserMessagesCore>>
