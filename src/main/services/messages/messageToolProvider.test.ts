import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunEvent } from '../../../shared/runEvents'
import type { MessageRecipient } from '../../../shared/messages'
import { CinnaApiError } from '../../errors'
import { createMessageApprovals, messageApprovalInboxHook, SEND_STILL_IN_PROGRESS } from './messageApprovals'
import { MessageToolProvider, MESSAGE_SENTENCES } from './messageToolProvider'
import type { SendAnswer } from './messageSend'

const session = { scope: { profileUserId: 'p1', settingsUserId: '__default__' }, chatId: 'chat-1', agentId: 'folder:analyst' }
const ann: MessageRecipient = { id: 'u-ann', email: 'ann@x.com', fullName: 'Ann Lee' }
const anna: MessageRecipient = { id: 'u-anna', email: 'anna@x.com', fullName: 'Anna Berg' }

let root: string
let agentDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'msg-tool-'))
  agentDir = realpathSync(root)
  mkdirSync(join(agentDir, 'reports'))
  writeFileSync(join(agentDir, 'reports', 'q3.md'), '# Q3')
  writeFileSync(join(agentDir, 'notes.txt'), 'notes')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

interface Posted { payload: Record<string, unknown>; files: Array<{ name: string; data: string }> }

/** The payload JSON and the file parts of a multipart body. */
function parse(body: { data: Buffer; contentType: string }): Posted {
  const boundary = body.contentType.split('boundary=')[1]
  const parts = body.data.toString('utf8').split(`--${boundary}`).slice(1, -1)
  const posted: Posted = { payload: {}, files: [] }
  for (const part of parts) {
    const [head, ...rest] = part.split('\r\n\r\n')
    const content = rest.join('\r\n\r\n').replace(/\r\n$/, '')
    if (head.includes('name="payload"')) posted.payload = JSON.parse(content)
    else posted.files.push({ name: /filename="([^"]+)"/.exec(head)![1], data: content })
  }
  return posted
}

function setup(opts: { supported?: boolean; opened?: string | null; people?: MessageRecipient[]; answers?: Array<SendAnswer | Error>; timeoutMs?: number; uploadGraceMs?: number; hold?: Promise<unknown> } = {}) {
  const posts: Posted[] = []
  const searches: string[] = []
  const origins: unknown[] = []
  const events: unknown[] = []
  const answers = [...(opts.answers ?? [])]
  const approvals = createMessageApprovals({ publishEvent: (channel, payload) => events.push({ channel, payload }), timeoutMs: opts.timeoutMs, uploadGraceMs: opts.uploadGraceMs })
  let refs = 0
  const provider = new MessageToolProvider(session, {
    validate: () => ({ agentName: 'Analyst', agentDir }),
    supportedNow: () => (opts.supported === false ? { supported: false } : { supported: true, instanceName: 'Acme' }),
    openedMessageId: () => opts.opened ?? null,
    search: async (_profile, query) => {
      searches.push(query)
      return { ok: true, people: opts.people ?? [ann] }
    },
    messageSender: async () => ({ ok: true, sender: { id: ann.id, name: 'Ann Lee', email: ann.email } }),
    post: async (_profile, body) => {
      posts.push(parse(body))
      if (opts.hold) await opts.hold
      const next = answers.shift() ?? { status: 201, body: { id: 'm-new', thread_id: 't-1', recipient: { name: 'Ann Lee', email: 'ann@x.com' } } }
      if (next instanceof Error) throw next
      return next
    },
    recordOrigin: (profile, input) => origins.push({ profile, ...input }),
    approvals,
    newClientRef: () => `ref-${++refs}`
  })
  return { provider, approvals, posts, searches, origins, events }
}

const message = { to: 'Ann', title: 'Q3 handover', summary: 'Please take over the Q3 report.', body: '## Goal\nFinish Q3.', files: ['reports/q3.md', 'notes.txt'] }

function call(provider: MessageToolProvider, input: Record<string, unknown>, extra: { signal?: AbortSignal; toolCallId?: string } = {}) {
  const runEvents: RunEvent[] = []
  const result = provider.callTool('messages_send', input, { toolCallId: extra.toolCallId ?? 'tc1', signal: extra.signal, onEvent: (event) => runEvents.push(event) })
  return { result, runEvents }
}

/** Wait until the call's approval is open. */
async function opened(ctx: ReturnType<typeof setup>, requestId = 'msg_tc1') {
  await vi.waitFor(() => expect(ctx.approvals.has(requestId)).toBe(true))
  return ctx.approvals.get('p1', requestId)!
}

describe('messages_send: refused before any card (V10)', () => {
  it('fails with a sentence, nothing searched or posted, when the account does not carry messages', async () => {
    const ctx = setup({ supported: false })
    const { result, runEvents } = call(ctx.provider, message)
    expect(await result).toEqual({ isError: false, content: { status: 'failed', message: MESSAGE_SENTENCES.unsupported } })
    expect(runEvents).toEqual([])
    expect(ctx.posts).toEqual([])
  })

  it('refuses unknown arguments, reply_to where no message was opened, and text over the limits', async () => {
    const ctx = setup()
    const failed = async (input: Record<string, unknown>) => ((await call(ctx.provider, input).result).content as { status: string; message: string })
    expect(await failed({ ...message, cc: 'Bob' })).toMatchObject({ status: 'failed', message: expect.stringContaining('Unknown argument `cc`') })
    expect(await failed({ ...message, reply_to: 'm-1' })).toMatchObject({ status: 'failed', message: expect.stringContaining('reply_to must be the id of the message opened in this chat') })
    expect(await failed({ ...message, title: 'x'.repeat(201) })).toMatchObject({ status: 'failed', message: expect.stringContaining('`title`') })
    expect(await failed({ ...message, summary: 'x'.repeat(501) })).toMatchObject({ status: 'failed', message: expect.stringContaining('`summary`') })
    expect(await failed({ ...message, body: 'é'.repeat(110 * 1024) })).toMatchObject({ status: 'failed', message: expect.stringContaining('over 200 KB') })
    expect(ctx.searches).toEqual([])
    expect(ctx.posts).toEqual([])
  })

  it('refuses a file outside the folder or a secret one, naming it, before any card', async () => {
    const ctx = setup()
    writeFileSync(join(agentDir, '.env'), 'KEY=1')
    for (const files of [['../elsewhere.txt'], ['.env']]) {
      const { result, runEvents } = call(ctx.provider, { ...message, files })
      const content = (await result).content as { status: string; message: string }
      expect(content.status).toBe('failed')
      expect(content.message).toContain(`\`${files[0]}\``)
      expect(runEvents).toEqual([])
    }
    expect(ctx.posts).toEqual([])
  })
})

describe('messages_send: the approval (D2)', () => {
  it('asks every time, and Cancel sends nothing and returns declined', async () => {
    const ctx = setup()
    const { result, runEvents } = call(ctx.provider, message)
    const summary = await opened(ctx)
    expect(summary).toMatchObject({ recipient: ann, title: 'Q3 handover', body: '## Goal\nFinish Q3.', files: [{ path: 'reports/q3.md', size: 4 }, { path: 'notes.txt', size: 5 }], busy: false, error: null })
    // The card previews a file through the agent-file preview, which takes the absolute path inside the folder.
    expect(summary.files.map((file) => file.absPath)).toEqual([join(agentDir, 'reports/q3.md'), join(agentDir, 'notes.txt')])
    expect(ctx.approvals.list('p1', 'chat-1')).toHaveLength(1)
    expect(runEvents[0]).toMatchObject({ type: 'needs_input', requestId: 'msg_tc1', resume: 'reply', request: { kind: 'question' } })
    expect(ctx.posts).toEqual([])
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'cancel')).toMatchObject({ ok: true, status: 'declined' })
    expect(await result).toEqual({ isError: false, content: { status: 'declined', message: MESSAGE_SENTENCES.declined } })
    expect(runEvents.at(-1)).toEqual({ type: 'input_resolved', requestId: 'msg_tc1', resolution: { kind: 'question', answers: [['Cancel']] } })
    expect(ctx.posts).toEqual([])
  })

  it('Send uploads the payload and the files, says who received it, and remembers the chat', async () => {
    const ctx = setup()
    const { result } = call(ctx.provider, message)
    await opened(ctx)
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toEqual({ ok: true, status: 'sent', message: 'Sent to Ann Lee (ann@x.com).' })
    expect(await result).toEqual({ isError: false, content: { status: 'sent', message: 'Sent to Ann Lee (ann@x.com).' } })
    expect(ctx.posts).toEqual([{
      payload: { client_ref: 'ref-1', recipient_id: 'u-ann', title: 'Q3 handover', summary: 'Please take over the Q3 report.', body: '## Goal\nFinish Q3.' },
      files: [{ name: 'reports/q3.md', data: '# Q3' }, { name: 'notes.txt', data: 'notes' }]
    }])
    expect(ctx.origins).toEqual([{ profile: 'p1', messageId: 'm-new', threadId: 't-1', chatId: 'chat-1' }])
  })

  it('sends what Edit changed: the recipient, the text and only the files kept', async () => {
    const ctx = setup()
    const { result } = call(ctx.provider, message)
    await opened(ctx)
    await ctx.approvals.answer('p1', 'msg_tc1', 'send', { recipient: anna, title: 'Q3, edited', summary: 'Edited summary', body: 'Edited brief', files: ['notes.txt'] })
    expect(((await result).content as { status: string }).status).toBe('sent')
    expect(ctx.posts[0]).toEqual({
      payload: { client_ref: 'ref-1', recipient_id: 'u-anna', title: 'Q3, edited', summary: 'Edited summary', body: 'Edited brief' },
      files: [{ name: 'notes.txt', data: 'notes' }]
    })
  })

  it('refuses an edit that adds a file or breaks a limit, leaving the card as it was', async () => {
    const ctx = setup()
    call(ctx.provider, message)
    await opened(ctx)
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send', { files: ['notes.txt', 'other.txt'] })).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send', { title: 'x'.repeat(201) })).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send', { title: '   ' })).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(ctx.posts).toEqual([])
    expect(ctx.approvals.get('p1', 'msg_tc1')).toMatchObject({ title: 'Q3 handover', busy: false })
  })

  it('keeps the card open on a refused send, and retries with the same client_ref', async () => {
    const ctx = setup({ answers: [{ status: 429, body: { detail: 'rate_limited' }, retryAfter: '600' }, new Error('socket hang up'), new CinnaApiError('reauth_required', 'Cinna 401')] })
    const { result } = call(ctx.provider, message)
    await opened(ctx)
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toEqual({ ok: false, code: 'send_failed', message: 'Too many messages this hour; try again in 10 minutes.' })
    expect(ctx.approvals.get('p1', 'msg_tc1')).toMatchObject({ busy: false, error: 'Too many messages this hour; try again in 10 minutes.' })
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toMatchObject({ ok: false, message: 'Couldn’t reach Cinna; check the connection and send again.' })
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toMatchObject({ ok: false, message: 'Sign in to Cinna again, then send.' })
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toMatchObject({ ok: true, status: 'sent' })
    expect(((await result).content as { status: string }).status).toBe('sent')
    expect(ctx.posts.map((post) => post.payload.client_ref)).toEqual(['ref-1', 'ref-1', 'ref-1', 'ref-1'])
    // A new call is a new message: a new client_ref.
    const second = call(ctx.provider, message, { toolCallId: 'tc2' })
    await opened(ctx, 'msg_tc2')
    await ctx.approvals.answer('p1', 'msg_tc2', 'send')
    await second.result
    expect(ctx.posts.at(-1)!.payload.client_ref).toBe('ref-2')
  })

  it('fails and closes the card when an earlier attempt delivered different content', async () => {
    const ctx = setup({ answers: [{ status: 409, body: { detail: 'client_ref_conflict' } }] })
    const { result } = call(ctx.provider, message)
    await opened(ctx)
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toMatchObject({ ok: true, status: 'failed' })
    expect(await result).toEqual({ isError: false, content: { status: 'failed', message: 'An earlier attempt of this send already reached Cinna with different content; check Sent before sending again.' } })
    expect(ctx.approvals.has('msg_tc1')).toBe(false)
  })

  it('fails when nobody answers in time, and when the turn is stopped', async () => {
    const timed = setup({ timeoutMs: 20 })
    expect(await call(timed.provider, message).result).toEqual({ isError: false, content: { status: 'failed', message: MESSAGE_SENTENCES.timeout } })
    const stopped = setup()
    const controller = new AbortController()
    const { result, runEvents } = call(stopped.provider, message, { signal: controller.signal })
    await opened(stopped)
    controller.abort()
    expect(await result).toEqual({ isError: false, content: { status: 'failed', message: MESSAGE_SENTENCES.cancelled } })
    expect(runEvents.at(-1)).toEqual({ type: 'input_resolved', requestId: 'msg_tc1', resolution: { kind: 'rejected' } })
    expect(stopped.posts).toEqual([])
  })

  it('never says nothing was sent when the grace runs out with an upload still in flight', async () => {
    const ctx = setup({ hold: new Promise(() => {}), uploadGraceMs: 20 })
    const controller = new AbortController()
    const { result } = call(ctx.provider, message, { signal: controller.signal })
    await opened(ctx)
    void ctx.approvals.answer('p1', 'msg_tc1', 'send')
    await vi.waitFor(() => expect(ctx.posts).toHaveLength(1))
    controller.abort()
    expect(await result).toEqual({ isError: false, content: { status: 'failed', message: SEND_STILL_IN_PROGRESS } })
  })

  it('waits for someone to be picked when `to` is ambiguous', async () => {
    const ctx = setup({ people: [ann, anna] })
    const { result } = call(ctx.provider, message)
    const summary = await opened(ctx)
    expect(summary).toMatchObject({ recipient: null, candidates: [ann, anna], recipientNote: 'More than one person matches “Ann”; pick one.' })
    expect(await ctx.approvals.answer('p1', 'msg_tc1', 'send')).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(ctx.posts).toEqual([])
    await ctx.approvals.answer('p1', 'msg_tc1', 'send', { recipient: anna })
    await result
    expect(ctx.posts[0].payload.recipient_id).toBe('u-anna')
  })

  it('answers from the Inbox’s generic Send / Cancel, only for its own msg_ address', async () => {
    const ctx = setup()
    const hook = messageApprovalInboxHook(ctx.approvals)
    expect(hook.answer('p1', 'art_tc1', { kind: 'question', answers: [['Publish']] })).toBeNull()
    const { result } = call(ctx.provider, message)
    await opened(ctx)
    expect(await hook.answer('p1', 'msg_tc1', { kind: 'question', answers: [['Maybe']] })).toMatchObject({ ok: false, code: 'malformed' })
    expect(await hook.answer('p2', 'msg_tc1', { kind: 'question', answers: [['Send']] })).toMatchObject({ ok: false, code: 'not_owned' })
    expect(await hook.answer('p1', 'msg_tc1', { kind: 'question', answers: [['Send']] })).toEqual({ ok: true })
    expect(((await result).content as { status: string }).status).toBe('sent')
    expect(await hook.answer('p1', 'msg_tc1', { kind: 'question', answers: [['Send']] })).toMatchObject({ ok: false, code: 'no_longer_waiting' })
  })
})

describe('messages_send in a chat where a message was opened', () => {
  it('offers reply_to, takes only that id, and replies to its sender', async () => {
    const ctx = setup({ opened: 'm-1' })
    expect(Object.keys((ctx.provider.getTools()[0].inputSchema as { properties: object }).properties)).toContain('reply_to')
    const wrong = await call(ctx.provider, { ...message, reply_to: 'm-2' }).result
    expect(wrong.content).toEqual({ status: 'failed', message: `${MESSAGE_SENTENCES.replyToWrong} Nothing was sent.` })
    const elsewhere = await call(ctx.provider, { ...message, to: 'Bob', reply_to: 'm-1' }).result
    expect((elsewhere.content as { message: string }).message).toMatch(/^A reply goes back to the person who sent the message\./)
    const { result } = call(ctx.provider, { ...message, reply_to: 'm-1' })
    expect(await opened(ctx)).toMatchObject({ recipient: { id: 'u-ann' }, replyTo: 'm-1' })
    expect(ctx.searches).toEqual([])
    await ctx.approvals.answer('p1', 'msg_tc1', 'send')
    await result
    expect(ctx.posts[0].payload).toMatchObject({ recipient_id: 'u-ann', reply_to: 'm-1' })
  })
})
