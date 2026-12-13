import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server as IoServer, type Socket } from 'socket.io'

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
 *
 * ## Step 2 (`level: 2`, discovery `messages: 2`; `user-messages-step2.spec.ts`)
 *
 * Adds what step 2 of the contract note (`contract.step2.md`) names:
 * - drafts: `GET /messages/drafts` (`status=pending|all`), `GET|PATCH /{id}`,
 *   `POST /{id}/send` (`client_ref` replay 200, `draft_changed`,
 *   `draft_not_pending`, `draft_expired`, `recipient_required`),
 *   `POST /{id}/decline`, `GET /{id}/files/{file_id}` (a draft's file bytes);
 * - cloud agents in `GET /external/agents` and, per agent, an A2A card,
 *   `message/stream`, `tasks/get` (history with `cinna.*` metadata) and
 *   `tasks/cancel`. A turn's reply is scripted with `cloud.next(...)`, and may
 *   prepare drafts (a `message_draft` TextPart on its final status message);
 * - the `[Cinna]` continuation core posts into the draft's session after a
 *   decision (a user row with `cinna.system_notice`, then the agent's reply);
 * - `POST /messages/{id}/open` and `/task`, `origin_session_id` and
 *   `reply_to_origin_session_id` on messages;
 * - socket.io at `/ws` (auth `{token}`), whose `event` the test emits.
 */

export interface FakePerson { id: string; name: string; email: string }

export const ME: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000001', name: 'Ada Admin', email: 'ada@acme.test' }
export const BOB: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000002', name: 'Bob Baker', email: 'bob@acme.test' }
export const DANA_LEE: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000003', name: 'Dana Lee', email: 'dana.lee@acme.test' }
export const DANA_LOPEZ: FakePerson = { id: '0b1d0000-0000-4000-8000-000000000004', name: 'Dana Lopez', email: 'dana.lopez@acme.test' }
export const PEOPLE: FakePerson[] = [ME, BOB, DANA_LEE, DANA_LOPEZ]

/** A realistic content type for a file name, so a binary file is not offered a text preview. */
export function mimeFor(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const types: Record<string, string> = {
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
    zip: 'application/zip', bin: 'application/octet-stream', pdf: 'application/pdf', png: 'image/png'
  }
  return types[ext] ?? 'application/octet-stream'
}

export interface FakeFile { id: string; name: string; mimeType: string; data: Buffer }

/** The token `linkSandboxAccount` writes into the profile (`jobRemoteService.ts`). */
export const FAKE_TOKEN = 'task-handoff-fixture-token'

export type DraftStatus = 'pending' | 'sent' | 'declined' | 'expired'

export interface FakeDraft {
  id: string
  status: DraftStatus
  source: 'agent' | 'cli'
  agent: { id: string; name: string } | null
  sessionId: string | null
  sourceLabel: string
  to: string
  recipient: FakePerson | null
  candidates: FakePerson[]
  replyTo: string | null
  title: string
  callTitle: string
  summary: string
  body: string
  files: FakeFile[]
  edited: boolean
  messageId: string | null
  agentMessageId: string | null
  clientRef: string | null
  createdAt: string
  updatedAt: string
  expiresAt: string
}

export interface FakeCloudAgent { id: string; name: string }

/** One A2A history message, as `tasks/get` returns it. */
interface HistoryMessage { kind: 'message'; messageId: string; role: 'user' | 'agent'; parts: Array<Record<string, unknown>>; metadata: Record<string, unknown> }
export interface FakeSession { id: string; agentId: string; history: HistoryMessage[] }

/** A draft to prepare. `recipient: null` is a name that matched nobody or several people (`candidates`). */
export interface DraftInput {
  title: string
  to?: string
  recipient?: FakePerson | null
  candidates?: FakePerson[]
  summary?: string
  body?: string
  /** `data` for bytes that are not text. */
  files?: Array<{ name: string; text?: string; data?: Buffer }>
  sourceLabel?: string
  source?: 'agent' | 'cli'
  replyTo?: string | null
  agent?: FakeCloudAgent | null
  sessionId?: string | null
  agentMessageId?: string | null
}

/** What a cloud agent's next turn says, and the drafts it prepares. */
export interface ScriptedTurn {
  text: string
  drafts?: Array<Omit<DraftInput, 'agent' | 'sessionId' | 'agentMessageId'>>
}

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
  /** Step 2: the core session an agent drafted a sent message in (sender only). */
  originSessionId: string | null
  /** Step 2: for a reply, the session its original was drafted in (the original's sender only). */
  replyToOriginSessionId: string | null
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
  /** Discovery advertises `messages`. */
  messages: boolean
  /** The level it advertises (default 1; 2 is step 2). */
  level?: 1 | 2
  instanceName?: string
  /** Cloud agents the profile owns (`GET /external/agents`). */
  cloudAgents?: string[]
}

export async function fakeUserMessagesCore(options: FakeCoreOptions) {
  let host = ''
  const messages = new Map<string, FakeMessage>()
  const posts: RecordedPost[] = []
  const requests: string[] = []
  const patches: Array<{ id: string; body: Record<string, unknown> }> = []
  const mutes = new Map<string, FakePerson>()
  /** `rateLimit`: that many sends are answered 429 (`Retry-After: 120`) before one goes through. */
  const flags = {
    rateLimit: 0,
    /** Draft ids whose next Send answers 409 `draft_changed` after the draft was changed "elsewhere" (the title below). */
    changedElsewhere: new Map<string, string>(),
    /** Draft ids whose next Send finds them expired: 409 `draft_expired`, core's `[Cinna]` row (no turn) and its event. */
    expireOnSend: new Set<string>(),
    /** The HTTP status the next draft file download is answered with, instead of the bytes. */
    draftFileFailure: null as number | null,
    /** An `/open` or `/task` refusal (a bare code in `detail`, 409) for the next call. */
    openRefusal: null as string | null
  }
  const level = options.level ?? 1
  const drafts = new Map<string, FakeDraft>()
  const sessions = new Map<string, FakeSession>()
  const cloudAgents: FakeCloudAgent[] = (options.cloudAgents ?? []).map((name) => ({ id: randomUUID(), name }))
  const turns: ScriptedTurn[] = []
  const a2aSends: Array<{ agentId: string; method: string; sessionId: string | null; text: string }> = []
  const sends: Array<{ draftId: string; payload: Record<string, unknown>; status: number }> = []
  const draftPatches: Array<{ draftId: string; body: Record<string, unknown> }> = []
  const draftDeclines: string[] = []
  const opens: Array<{ messageId: string; body: Record<string, unknown> }> = []
  const taskRequests: Array<{ messageId: string; body: Record<string, unknown> }> = []
  /** What the agent says after a decision (the turn core runs after its `[Cinna]` row). */
  const followUpReply = { sent: 'Thanks, it is delivered.', declined: 'Understood, I will not send it.' }
  const sockets: Socket[] = []
  let io: IoServer | null = null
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
    archived: m.archived,
    ...(level >= 2 ? {
      origin_session_id: m.sender.id === ME.id ? m.originSessionId : null,
      reply_to_origin_session_id: m.replyTo && m.recipient.id === ME.id ? m.replyToOriginSessionId : null
    } : {})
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
    files?: Array<{ name: string; text?: string; data?: Buffer }>
    replyTo?: string | null
    threadId?: string
    archived?: boolean
    originSessionId?: string | null
    replyToOriginSessionId?: string | null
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
      files: (input.files ?? []).map((file) => ({ id: randomUUID(), name: file.name, mimeType: mimeFor(file.name), data: file.data ?? Buffer.from(file.text ?? '') })),
      createdAt: stamp,
      updatedAt: stamp,
      readAt: null,
      handledAt: null,
      archived: input.archived ?? false,
      originSessionId: input.originSessionId ?? null,
      replyToOriginSessionId: input.replyToOriginSessionId ?? null
    }
    messages.set(id, message)
    return message
  }

  const emit = (type: string, meta: Record<string, unknown>): void => {
    for (const socket of sockets) socket.emit('event', { type, model_id: meta.draft_id, meta })
  }
  const recipientState = (d: FakeDraft): 'resolved' | 'ambiguous' | 'unknown' => (d.recipient ? 'resolved' : d.candidates.length > 1 ? 'ambiguous' : 'unknown')
  const draftItem = (d: FakeDraft) => ({
    id: d.id,
    status: d.status,
    source: d.source,
    agent: d.agent,
    session_id: d.sessionId,
    source_label: d.sourceLabel,
    to: d.to,
    recipient: d.recipient ? participant(d.recipient) : null,
    recipient_state: recipientState(d),
    reply_to: d.replyTo,
    title: d.title,
    call_title: d.callTitle,
    summary: d.summary,
    files: d.files.map(fileInfo),
    edited: d.edited,
    message_id: d.messageId,
    agent_message_id: d.agentMessageId,
    created_at: d.createdAt,
    updated_at: d.updatedAt,
    expires_at: d.expiresAt
  })
  const draftFull = (d: FakeDraft) => ({ ...draftItem(d), body: d.body, candidates: d.candidates.map(participant) })

  function addDraft(input: DraftInput): FakeDraft {
    const stamp = clock()
    const recipient = input.recipient === undefined ? BOB : input.recipient
    const draft: FakeDraft = {
      id: randomUUID(),
      status: 'pending',
      source: input.source ?? 'agent',
      agent: input.agent ? { id: input.agent.id, name: input.agent.name } : null,
      sessionId: input.sessionId ?? null,
      sourceLabel: input.sourceLabel ?? input.agent?.name ?? 'An agent',
      to: input.to ?? recipient?.name ?? 'Bob',
      recipient,
      candidates: input.candidates ?? [],
      replyTo: input.replyTo ?? null,
      title: input.title,
      callTitle: input.title,
      summary: input.summary ?? `Please look at ${input.title}.`,
      body: input.body ?? '',
      files: (input.files ?? []).map((file) => ({ id: randomUUID(), name: file.name, mimeType: mimeFor(file.name), data: file.data ?? Buffer.from(file.text ?? '') })),
      edited: false,
      messageId: null,
      agentMessageId: input.agentMessageId ?? null,
      clientRef: null,
      createdAt: stamp,
      updatedAt: stamp,
      expiresAt: new Date(Date.parse(stamp) + 7 * 86_400_000).toISOString()
    }
    drafts.set(draft.id, draft)
    return draft
  }

  function newSession(agentId: string, id?: string): FakeSession {
    const session: FakeSession = { id: id ?? randomUUID(), agentId, history: [] }
    sessions.set(session.id, session)
    return session
  }

  const draftPart = (d: FakeDraft) => ({
    kind: 'text',
    text: `Message to approve: ${d.title}`,
    metadata: { 'cinna.content_kind': 'message_draft', 'cinna.message_draft': { draft_id: d.id, status: d.status, to: d.to, title: d.title } }
  })

  /** One turn of a cloud agent: the user's row, the scripted reply, and the drafts it prepared (the part rides on the final message). */
  function runTurn(agent: FakeCloudAgent, session: FakeSession, userMessage: { messageId?: string; text: string; metadata?: Record<string, unknown> }): HistoryMessage {
    const turn = turns.shift() ?? { text: 'Noted.' }
    session.history.push({
      kind: 'message', messageId: userMessage.messageId ?? randomUUID(), role: 'user',
      parts: [{ kind: 'text', text: userMessage.text }],
      metadata: { ...userMessage.metadata, 'cinna.client_message_id': userMessage.messageId }
    })
    const agentMessageId = randomUUID()
    const created = (turn.drafts ?? []).map((input) => addDraft({ ...input, agent, sessionId: session.id, agentMessageId }))
    const reply: HistoryMessage = {
      kind: 'message', messageId: agentMessageId, role: 'agent',
      parts: [{ kind: 'text', text: turn.text }, ...created.map(draftPart)],
      metadata: { 'cinna.message_state': 'complete' }
    }
    session.history.push(reply)
    for (const d of created) emit('user_message_draft_created', { draft_id: d.id, session_id: session.id, status: d.status })
    return reply
  }

  /** What core does when a draft is decided: its `[Cinna]` row in the session, then the agent's answer (expired: the row only). */
  function continuation(d: FakeDraft, state: 'sent' | 'declined' | 'expired'): void {
    const session = d.sessionId ? sessions.get(d.sessionId) : undefined
    if (!session) return
    const text = state === 'sent'
      ? `[Cinna] The user sent your message "${d.title}".${d.edited ? ' They edited it before sending.' : ''}`
      : state === 'declined'
        ? `[Cinna] The user declined your message "${d.title}"; it was not sent. Don't send it again unless they ask.`
        : `[Cinna] Your message "${d.title}" was not approved within 7 days and has expired; it was not sent.`
    session.history.push({
      kind: 'message', messageId: randomUUID(), role: 'user',
      parts: [{ kind: 'text', text }],
      metadata: { 'cinna.system_notice': { kind: 'message_draft', draft_id: d.id, state, title: d.title, ...(d.messageId ? { message_id: d.messageId } : {}) } }
    })
    if (state === 'expired') return
    session.history.push({
      kind: 'message', messageId: randomUUID(), role: 'agent',
      parts: [{ kind: 'text', text: followUpReply[state] }],
      metadata: { 'cinna.message_state': 'complete' }
    })
  }

  const handle = (m: FakeMessage): void => {
    const stamp = clock()
    if (!m.handledAt) m.handledAt = stamp
    m.updatedAt = stamp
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
        ...(options.messages ? { messages: level } : {})
      })
      return
    }
    if (req.method === 'GET' && path === '/api/v1/users/me') return send({ id: ME.id, email: ME.email, full_name: ME.name })
    if (req.method === 'GET' && path === '/api/v1/users/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const found = PEOPLE.filter((person) => person.id !== ME.id && (person.name.toLowerCase().includes(q) || person.email.toLowerCase().includes(q)))
      return send({ data: found.map((person) => ({ id: person.id, email: person.email, full_name: person.name })), count: found.length })
    }

    // ---- step 2: drafts -------------------------------------------------------------------------
    const draftFile = /^\/api\/v1\/messages\/drafts\/([0-9a-f-]{36})\/files\/([0-9a-f-]{36})$/.exec(path)
    if (draftFile && req.method === 'GET') {
      const found = drafts.get(draftFile[1])?.files.find((candidate) => candidate.id === draftFile[2])
      if (flags.draftFileFailure !== null) {
        const status = flags.draftFileFailure
        flags.draftFileFailure = null
        return send({ detail: 'download_failed' }, status)
      }
      if (!found) return send({ detail: 'File not found' }, 404)
      res.statusCode = 200
      res.setHeader('content-type', found.mimeType)
      res.end(found.data)
      return
    }
    if (path === '/api/v1/messages/drafts' && req.method === 'GET') {
      const status = url.searchParams.get('status') ?? 'pending'
      const list = [...drafts.values()].filter((d) => status === 'all' || d.status === 'pending').sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      return send({ data: list.map(draftItem), count: list.length })
    }
    const draftRoute = /^\/api\/v1\/messages\/drafts\/([0-9a-f-]{36})(\/send|\/decline)?$/.exec(path)
    if (draftRoute) {
      const draft = drafts.get(draftRoute[1])
      if (!draft) return send({ detail: 'draft_not_found' }, 404)
      const sub = draftRoute[2]
      const changed = (): void => {
        draft.updatedAt = clock()
        emit('user_message_draft_updated', { draft_id: draft.id, session_id: draft.sessionId, status: draft.status })
      }
      if (!sub && req.method === 'GET') return send(draftFull(draft))
      if (!sub && req.method === 'PATCH') {
        const patch = JSON.parse(body.toString('utf8')) as { recipient_id?: string }
        draftPatches.push({ draftId: draft.id, body: patch })
        const person = PEOPLE.find((candidate) => candidate.id === patch.recipient_id)
        if (draft.status !== 'pending') return send({ detail: 'draft_not_pending' }, 409)
        if (person) draft.recipient = person
        draft.updatedAt = clock()
        return send(draftFull(draft))
      }
      if (sub === '/decline' && req.method === 'POST') {
        draftDeclines.push(draft.id)
        if (draft.status !== 'pending') return send({ detail: draft.status === 'expired' ? 'draft_expired' : 'draft_not_pending' }, 409)
        draft.status = 'declined'
        continuation(draft, 'declined')
        changed()
        return send(draftFull(draft))
      }
      if (sub === '/send' && req.method === 'POST') {
        const payload = JSON.parse(body.toString('utf8')) as { client_ref?: string; recipient_id?: string; title?: string; summary?: string; body?: string; remove_file_ids?: string[] }
        const record = { draftId: draft.id, payload: payload as Record<string, unknown>, status: 0 }
        sends.push(record)
        const reply = (status: number, value: unknown): void => { record.status = status; send(value, status) }
        if (draft.status === 'sent' && draft.clientRef === payload.client_ref) {
          return reply(200, { draft: draftFull(draft), message: full(messages.get(draft.messageId!)!) })
        }
        if (draft.status === 'pending' && flags.expireOnSend.delete(draft.id)) {
          draft.status = 'expired'
          continuation(draft, 'expired')
          changed()
        }
        if (draft.status === 'expired') return reply(409, { detail: 'draft_expired' })
        if (draft.status !== 'pending') return reply(409, { detail: 'draft_not_pending' })
        const elsewhere = flags.changedElsewhere.get(draft.id)
        if (elsewhere !== undefined) {
          flags.changedElsewhere.delete(draft.id)
          draft.title = elsewhere
          draft.edited = true
          draft.updatedAt = clock()
          return reply(409, { detail: 'draft_changed' })
        }
        const recipient = (payload.recipient_id ? PEOPLE.find((person) => person.id === payload.recipient_id) : undefined) ?? draft.recipient
        if (!recipient) return reply(422, { detail: 'recipient_required' })
        draft.recipient = recipient
        if (typeof payload.title === 'string' && payload.title !== draft.title) { draft.title = payload.title; draft.edited = true }
        if (typeof payload.summary === 'string' && payload.summary !== draft.summary) { draft.summary = payload.summary; draft.edited = true }
        if (typeof payload.body === 'string' && payload.body !== draft.body) { draft.body = payload.body; draft.edited = true }
        if (payload.remove_file_ids?.length) { draft.files = draft.files.filter((file) => !payload.remove_file_ids!.includes(file.id)); draft.edited = true }
        const created = add({
          from: ME, to: recipient, title: draft.title, summary: draft.summary, body: draft.body,
          files: draft.files.map((file) => ({ name: file.name, text: file.data.toString('utf8') })),
          replyTo: draft.replyTo, originSessionId: draft.sessionId
        })
        draft.status = 'sent'
        draft.messageId = created.id
        draft.clientRef = payload.client_ref ?? null
        continuation(draft, 'sent')
        changed()
        return reply(201, { draft: draftFull(draft), message: full(created) })
      }
    }

    // ---- step 2: open and task for a received message --------------------------------------------
    const act = /^\/api\/v1\/messages\/([0-9a-f-]{36})\/(open|task)$/.exec(path)
    if (act && req.method === 'POST') {
      const message = messages.get(act[1])
      if (!message) return send({ detail: 'Message not found' }, 404)
      const input = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      ;(act[2] === 'open' ? opens : taskRequests).push({ messageId: message.id, body: input })
      if (message.recipient.id !== ME.id) return send({ detail: 'recipient_only' }, 403)
      const agent = cloudAgents.find((candidate) => candidate.id === input.agent_id)
      if (!agent) return send({ detail: 'agent_not_found' }, 404)
      if (flags.openRefusal) {
        const detail = flags.openRefusal
        flags.openRefusal = null
        return send({ detail }, 409)
      }
      handle(message)
      if (act[2] === 'task') {
        return send({ id: randomUUID(), short_code: 'MSG-1', title: message.title, status: 'new', selected_agent_id: agent.id, outside_origin: true, updated_at: message.updatedAt }, 201)
      }
      const given = typeof input.session_id === 'string' ? input.session_id : null
      const session = (given ? sessions.get(given) : undefined) ?? newSession(agent.id, given ?? undefined)
      const files = [
        { id: randomUUID(), filename: 'message.md', file_size: 400, mime_type: 'text/markdown' },
        ...message.files.map((file) => ({ id: randomUUID(), filename: file.name, file_size: file.data.length, mime_type: file.mimeType }))
      ]
      return send({
        session_id: session.id,
        created: !given,
        prefill: `Read message.md: ${message.sender.name} sent it through Cinna. Tell me how you would take it from here.`,
        files
      })
    }

    // ---- step 2: cloud agents and their A2A endpoints ---------------------------------------------
    if (req.method === 'GET' && path === '/api/v1/external/agents') {
      return send({
        targets: cloudAgents.map((agent) => ({
          target_type: 'agent',
          target_id: agent.id,
          name: agent.name,
          description: `${agent.name} on the fake core.`,
          entrypoint_prompt: null,
          example_prompts: [],
          session_mode: null,
          ui_color_preset: null,
          agent_card_url: `${host}/api/v1/external/a2a/agent/${agent.id}/.well-known/agent-card.json`,
          protocol_versions: ['0.3.0'],
          metadata: { bundle_id: `com.me.${agent.id.slice(0, 8)}`, bundle_uuid: null, is_publisher_install: false }
        }))
      })
    }
    if (req.method === 'GET' && path === '/api/v1/tasks/') return send({ data: [], count: 0 })
    const a2aRoute = /^\/api\/v1\/external\/a2a\/agent\/([0-9a-f-]{36})\/(\.well-known\/agent-card\.json)?$/.exec(path)
    if (a2aRoute) {
      const agent = cloudAgents.find((candidate) => candidate.id === a2aRoute[1])
      if (!agent) return send({ detail: 'Agent not found' }, 404)
      if (req.method === 'GET' && a2aRoute[2]) {
        return send({
          name: agent.name, description: agent.name, url: `${host}/api/v1/external/a2a/agent/${agent.id}/`,
          protocolVersion: '0.3.0', version: '1.0.0', capabilities: { streaming: true },
          defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: []
        })
      }
      if (req.method === 'POST' && !a2aRoute[2]) {
        const rpc = JSON.parse(body.toString('utf8')) as { id: string | number; method: string; params?: { id?: string; message?: { messageId?: string; taskId?: string; contextId?: string; parts?: Array<{ kind?: string; text?: string }>; metadata?: Record<string, unknown> } } }
        const rpcError = (message: string): void => send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message } })
        if (rpc.method === 'tasks/get' || rpc.method === 'tasks/cancel') {
          const session = sessions.get(rpc.params?.id ?? '')
          a2aSends.push({ agentId: agent.id, method: rpc.method, sessionId: rpc.params?.id ?? null, text: '' })
          if (!session) return rpcError('Task not found')
          return send({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'task', id: session.id, contextId: `ctx-${session.id}`, status: { state: rpc.method === 'tasks/cancel' ? 'canceled' : 'completed' }, history: session.history } })
        }
        const message = rpc.params?.message ?? {}
        const text = (message.parts ?? []).filter((part) => part.kind === 'text').map((part) => part.text ?? '').join('')
        const session = (message.taskId ? sessions.get(message.taskId) : undefined) ?? newSession(agent.id, message.taskId)
        a2aSends.push({ agentId: agent.id, method: rpc.method, sessionId: session.id, text })
        const reply = runTurn(agent, session, { messageId: message.messageId, text, metadata: message.metadata })
        const status = { state: 'completed', message: { kind: 'message', messageId: reply.messageId, role: 'agent', parts: reply.parts } }
        const result = { kind: 'status-update', taskId: session.id, contextId: `ctx-${session.id}`, final: true, status }
        if (rpc.method === 'message/stream') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`)
        } else {
          send({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'task', id: session.id, contextId: result.contextId, status } })
        }
        return
      }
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
        return send({ data: list.slice(0, limit).map(item), count: list.length, waiting_count: waiting, ...(level >= 2 ? { drafts_pending_count: [...drafts.values()].filter((d) => d.status === 'pending').length } : {}) })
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
  io = new IoServer(server, { path: '/ws', cors: { origin: '*' } })
  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown })?.token
    if (token !== FAKE_TOKEN) return next(new Error('Unauthorized'))
    next()
  })
  io.on('connection', (socket) => {
    sockets.push(socket)
    socket.on('disconnect', () => {
      const at = sockets.indexOf(socket)
      if (at >= 0) sockets.splice(at, 1)
    })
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
    /** A draft waiting on the owner (no chat needed: a scheduled run's has a session nobody here is bound to). */
    addDraft,
    drafts,
    /** Draft writes the desktop made. */
    draftSends: sends,
    draftPatches,
    draftDeclines,
    followUpReply,
    /** Core pushes its `event` (`user_message_draft_created|updated`, meta `{draft_id, session_id, status}`) to every connected socket. */
    emit,
    sockets,
    /** The profile's own cloud agents, their scripted turns and the A2A calls they got. */
    cloud: {
      agents: cloudAgents,
      sessions,
      calls: a2aSends,
      /** The next turn a cloud agent takes says this (and prepares these drafts). */
      next(turn: ScriptedTurn): void { turns.push(turn) }
    },
    opens,
    taskRequests,
    async close(): Promise<void> {
      io?.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
export type FakeUserMessagesCore = Awaited<ReturnType<typeof fakeUserMessagesCore>>
