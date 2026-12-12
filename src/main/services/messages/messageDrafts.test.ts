import { describe, expect, it, vi } from 'vitest'
import { CinnaApiError } from '../../errors'
import type { CinnaSendResult } from '../cinna-http'
import { createMessageDrafts, DRAFT_CHANGED, DRAFT_EXPIRED, DRAFT_RECIPIENT_REQUIRED, editsOf, messageDraftDetailOf, type MessageDraftsDeps } from './messageDrafts'
import { SEND_UNREACHABLE } from './messageSend'

const DRAFT = '11111111-2222-3333-4444-555555555555'

function rawDraft(over: Record<string, unknown> = {}) {
  return {
    id: DRAFT,
    status: 'pending',
    source: 'agent',
    agent: { id: 'ag1', name: 'Researcher' },
    session_id: 'sess-1',
    source_label: 'Researcher',
    to: 'Ann',
    recipient: { id: 'ann', name: 'Ann Lee', email: 'ann@x.com' },
    recipient_state: 'resolved',
    reply_to: null,
    title: 'Weekly numbers',
    call_title: 'Weekly numbers',
    summary: 'The summary',
    body: 'The body',
    candidates: [],
    files: [{ id: 'f1', name: 'report.csv', size: 12, mime_type: 'text/csv' }],
    edited: false,
    message_id: null,
    agent_message_id: null,
    created_at: '2026-12-11T10:00:00Z',
    updated_at: '2026-12-11T10:00:00Z',
    expires_at: '2026-12-18T10:00:00Z',
    ...over
  }
}

const answer = (status: number, body: unknown): CinnaSendResult => ({ status, ok: status >= 200 && status < 300, body })

function setup(over: Partial<MessageDraftsDeps> = {}) {
  let refs = 0
  const calls: Array<{ path: string; method: string; json?: unknown }> = []
  const replies: Array<CinnaSendResult | Error> = []
  const send = vi.fn(async (_profile: string, path: string, opts: { method: 'GET' | 'POST' | 'PATCH'; json?: unknown }) => {
    calls.push({ path, method: opts.method, ...(opts.json !== undefined ? { json: opts.json } : {}) })
    const next = replies.shift()
    if (!next) throw new Error('no reply queued')
    if (next instanceof Error) throw next
    return next
  })
  const refreshDrafts = vi.fn(async () => {})
  const publishDraftChanged = vi.fn()
  const drafts = createMessageDrafts({
    supported: () => true,
    send,
    refreshDrafts,
    publishDraftChanged,
    newClientRef: () => `ref-${++refs}`,
    ...over
  })
  return { drafts, calls, replies, send, refreshDrafts, publishDraftChanged }
}

describe('messageDrafts', () => {
  it('reads core’s draft as an untrusted shape', () => {
    const detail = messageDraftDetailOf(rawDraft({ candidates: [{ id: 'b', name: 'bob@x.com', email: 'bob@x.com' }, { nope: 1 }], recipient_state: 'odd' }))
    expect(detail).toMatchObject({
      id: DRAFT,
      sourceLabel: 'Researcher',
      recipient: { id: 'ann', email: 'ann@x.com', fullName: 'Ann Lee' },
      recipientState: 'resolved',
      candidates: [{ id: 'b', email: 'bob@x.com', fullName: null }],
      files: [{ id: 'f1', name: 'report.csv', size: 12, mimeType: 'text/csv' }]
    })
    expect(messageDraftDetailOf({ id: DRAFT, status: 'odd' })).toBeNull()
  })

  it('sends one client_ref per draft and reuses it on every retry, network failures included', async () => {
    const t = setup()
    t.replies.push(new Error('socket hang up'))
    const first = await t.drafts.send('p1', DRAFT, { title: 'New title', removeFileIds: ['f1'], body: 'B' })
    expect(first).toEqual({ ok: false, code: 'unreachable', message: SEND_UNREACHABLE })
    t.replies.push(answer(201, { draft: rawDraft({ status: 'sent', message_id: 'm1' }), message: {} }))
    const second = await t.drafts.send('p1', DRAFT, { title: 'New title' })
    expect(second).toMatchObject({ ok: true, draft: { status: 'sent', messageId: 'm1' } })
    expect(t.calls.map((c) => (c.json as { client_ref: string }).client_ref)).toEqual(['ref-1', 'ref-1'])
    expect(t.calls[0]).toEqual({
      path: `/api/v1/messages/drafts/${DRAFT}/send`,
      method: 'POST',
      json: { client_ref: 'ref-1', title: 'New title', body: 'B', remove_file_ids: ['f1'] }
    })
    expect(t.drafts.clientRefOf(DRAFT)).toBe('ref-1')
    // After the send: the list again and the push.
    expect(t.refreshDrafts).toHaveBeenCalledWith('p1')
    expect(t.publishDraftChanged).toHaveBeenCalledWith({ profileId: 'p1', draftId: DRAFT, sessionId: 'sess-1', status: 'sent' })
  })

  it('takes a 200 replay as success, like 201', async () => {
    const t = setup()
    t.replies.push(answer(200, { draft: rawDraft({ status: 'sent', message_id: 'm1' }), message: {} }))
    expect(await t.drafts.send('p1', DRAFT)).toMatchObject({ ok: true, draft: { status: 'sent' } })
  })

  it.each([
    ['draft_changed', DRAFT_CHANGED, 'pending'],
    ['draft_not_pending', null, 'declined'],
    ['draft_expired', DRAFT_EXPIRED, 'expired']
  ])('a 409 %s reads the draft again and returns it with the refusal', async (code, sentence, status) => {
    const t = setup()
    t.replies.push(answer(409, { detail: code }))
    t.replies.push(answer(200, rawDraft({ status, title: 'Changed elsewhere' })))
    const out = await t.drafts.send('p1', DRAFT, { recipientId: 'ann' })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.code).toBe(code)
    if (sentence) expect(out.message).toBe(sentence)
    expect(out.draft).toMatchObject({ status, title: 'Changed elsewhere' })
    expect(t.calls.map((c) => c.method)).toEqual(['POST', 'GET'])
    expect(t.calls[1].path).toBe(`/api/v1/messages/drafts/${DRAFT}`)
    expect(t.refreshDrafts).toHaveBeenCalled()
    expect(t.publishDraftChanged).toHaveBeenCalledWith(expect.objectContaining({ draftId: DRAFT, status }))
  })

  it('a 422 recipient_required asks for a pick; another 422 is step 1’s sentence; client_ref errors are final', async () => {
    const t = setup()
    t.replies.push(answer(422, { detail: 'recipient_required' }))
    expect(await t.drafts.send('p1', DRAFT)).toEqual({ ok: false, code: 'recipient_required', message: DRAFT_RECIPIENT_REQUIRED })
    t.replies.push(answer(422, { detail: [{ msg: 'secret body echoed' }] }))
    const other = await t.drafts.send('p1', DRAFT)
    expect(other).toMatchObject({ ok: false, code: 'send_failed' })
    expect(JSON.stringify(other)).not.toContain('secret body')
    t.replies.push(answer(409, { detail: 'client_ref_used' }))
    expect(await t.drafts.send('p1', DRAFT)).toMatchObject({ ok: false, code: 'send_final' })
    expect(t.calls).toHaveLength(3)
  })

  it('answers a thrown sign-in failure as reauth, never throws', async () => {
    const t = setup()
    t.replies.push(new CinnaApiError('reauth_required', 'x'))
    expect(await t.drafts.decline('p1', DRAFT)).toMatchObject({ ok: false, code: 'reauth' })
    t.replies.push(new Error('ECONNRESET'))
    expect(await t.drafts.get('p1', DRAFT)).toMatchObject({ ok: false, code: 'unreachable' })
  })

  it('picks a recipient with PATCH and declines with POST, then reads the list and pushes', async () => {
    const t = setup()
    t.replies.push(answer(200, rawDraft({ recipient: { id: 'bob', name: 'Bob', email: 'bob@x.com' } })))
    expect(await t.drafts.pickRecipient('p1', DRAFT, 'bob')).toMatchObject({ ok: true, draft: { recipient: { id: 'bob' } } })
    expect(t.calls[0]).toEqual({ path: `/api/v1/messages/drafts/${DRAFT}`, method: 'PATCH', json: { recipient_id: 'bob' } })
    t.replies.push(answer(200, rawDraft({ status: 'declined' })))
    expect(await t.drafts.decline('p1', DRAFT)).toMatchObject({ ok: true, draft: { status: 'declined' } })
    expect(t.calls[1]).toEqual({ path: `/api/v1/messages/drafts/${DRAFT}/decline`, method: 'POST' })
    expect(t.refreshDrafts).toHaveBeenCalledTimes(2)
    expect(t.publishDraftChanged).toHaveBeenCalledTimes(2)
  })

  it('asks nothing of a step-1 core or for an id that is not one', async () => {
    const t = setup({ supported: () => false })
    expect(await t.drafts.get('p1', DRAFT)).toMatchObject({ ok: false, code: 'unsupported' })
    const u = setup()
    expect(await u.drafts.get('p1', '../users/me')).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(await u.drafts.pickRecipient('p1', DRAFT, 42)).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(t.send).not.toHaveBeenCalled()
    expect(u.send).not.toHaveBeenCalled()
  })

  it('keeps only well-formed edits', () => {
    expect(editsOf({ title: 'T', summary: 3, removeFileIds: ['f1', '../x', 7], recipientId: 'a b' })).toEqual({ title: 'T', removeFileIds: ['f1'] })
    expect(editsOf('nope')).toEqual({})
  })
})
