/**
 * User messages, step 2: drafts — a message a cloud agent or the CLI prepared
 * on core that waits for its owner's Send, Edit or Don't send (design D-c,
 * D-d). Core holds the draft; nothing leaves before the owner's Send.
 *
 * - Read: `GET /messages/drafts/{id}` (body and candidates).
 * - Pick: `PATCH /messages/drafts/{id} {recipient_id}`, so web, mobile and
 *   the Inbox see the pick.
 * - Send: `POST /messages/drafts/{id}/send` with **one `client_ref` per draft**
 *   for the life of the process, reused on every retry, so a retry after a
 *   lost answer is core's replay (200), never a second message.
 * - Don't send: `POST /messages/drafts/{id}/decline`.
 *
 * Every answer, refusals included, is data ({@link MessageDraftOutcome}); a
 * 409/422 body is read through `cinnaSend`. After any action the pending list
 * is read again and published, and `messages:draft-changed` is pushed so the
 * chat's card and the follow-up collector hear it without the socket.
 *
 * Gated on `messages >= 2` (`draftsSupported`): a step-1 core is never asked.
 * Core service: no Electron. Core's answers are read as untrusted shapes.
 */

import { randomUUID } from 'node:crypto'
import { CinnaApiError } from '../../errors'
import type { CinnaSendResult } from '../cinna-http'
import {
  type MessageDraft,
  type MessageDraftChangedPayload,
  type MessageDraftDetail,
  type MessageDraftOutcome,
  type MessageDraftRecipientState,
  type MessageDraftSendEdits,
  type MessageDraftStatus,
  type MessageRecipient,
  type UserMessageFileInfo
} from '../../../shared/messages'
import { messageSendError, SEND_REAUTH, SEND_UNREACHABLE } from './messageSend'

export const MESSAGE_DRAFTS_PATH = '/api/v1/messages/drafts'

/** The pending list's one page: core's largest. */
export const MESSAGE_DRAFTS_LIMIT = 100

export const DRAFT_EXPIRED = 'This message expired after 7 days; nothing was sent.'
export const DRAFT_CHANGED = 'It was changed somewhere else. Your edits are kept; check them and send again.'
export const DRAFT_NOT_PENDING = 'It was already answered somewhere else.'
export const DRAFT_RECIPIENT_REQUIRED = 'Pick who receives it.'
const DRAFT_GONE = 'This message is no longer on Cinna.'
const UNSUPPORTED = 'Messages from agents aren’t available on this Cinna.'
const REAUTH = 'Sign in to Cinna again, then try again.'
const UNREACHABLE = 'Couldn’t reach Cinna; check the connection and try again.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

const STATUSES: readonly MessageDraftStatus[] = ['pending', 'sent', 'declined', 'expired']
const RECIPIENT_STATES: readonly MessageDraftRecipientState[] = ['resolved', 'ambiguous', 'unknown']

export function draftStatusOf(value: unknown): MessageDraftStatus | null {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value) ? (value as MessageDraftStatus) : null
}

/** Core's participant (`{id, name, email}`; `name` is the email when there is none) as the card's person. */
function recipientOf(value: unknown): MessageRecipient | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.email !== 'string') return null
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const fullName = typeof value.full_name === 'string' && value.full_name.trim() ? value.full_name.trim() : name && name !== value.email ? name : null
  return { id: value.id, email: value.email, fullName }
}

function fileOf(value: unknown): UserMessageFileInfo | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null
  return {
    id: value.id,
    name: value.name,
    size: typeof value.size === 'number' && Number.isFinite(value.size) ? value.size : 0,
    mimeType: typeof value.mime_type === 'string' ? value.mime_type : 'application/octet-stream'
  }
}

/** Core's draft list item as main keeps it; null for a shape it cannot use. */
export function messageDraftOf(value: unknown): MessageDraft | null {
  if (!isRecord(value)) return null
  const id = str(value.id)
  const status = draftStatusOf(value.status)
  const createdAt = str(value.created_at)
  const updatedAt = str(value.updated_at)
  if (!id || !status || !createdAt || !updatedAt) return null
  const agent = isRecord(value.agent) && typeof value.agent.id === 'string' ? { id: value.agent.id, name: typeof value.agent.name === 'string' ? value.agent.name : '' } : null
  const recipient = recipientOf(value.recipient)
  const state = typeof value.recipient_state === 'string' && (RECIPIENT_STATES as readonly string[]).includes(value.recipient_state)
    ? (value.recipient_state as MessageDraftRecipientState)
    : recipient ? 'resolved' : 'unknown'
  const title = typeof value.title === 'string' ? value.title : ''
  return {
    id,
    status,
    source: value.source === 'cli' ? 'cli' : 'agent',
    agent,
    sessionId: str(value.session_id),
    sourceLabel: typeof value.source_label === 'string' && value.source_label.trim() ? value.source_label.trim() : agent?.name || 'An agent',
    to: typeof value.to === 'string' ? value.to : '',
    recipient,
    recipientState: state,
    replyTo: str(value.reply_to),
    title,
    callTitle: typeof value.call_title === 'string' ? value.call_title : title,
    summary: typeof value.summary === 'string' ? value.summary : '',
    files: Array.isArray(value.files) ? value.files.map(fileOf).filter((file): file is UserMessageFileInfo => file !== null) : [],
    edited: value.edited === true,
    messageId: str(value.message_id),
    agentMessageId: str(value.agent_message_id),
    createdAt,
    updatedAt,
    expiresAt: str(value.expires_at) ?? ''
  }
}

/** Core's full draft (`GET /drafts/{id}`, a write's answer); null for a shape it cannot use. */
export function messageDraftDetailOf(value: unknown): MessageDraftDetail | null {
  const draft = messageDraftOf(value)
  if (!draft || !isRecord(value)) return null
  return {
    ...draft,
    body: typeof value.body === 'string' ? value.body : '',
    candidates: Array.isArray(value.candidates) ? value.candidates.map(recipientOf).filter((person): person is MessageRecipient => person !== null) : []
  }
}

/** The pending list's answer (`{data, count}`); throws on anything else. */
export function messageDraftsOf(body: unknown): MessageDraft[] {
  if (!isRecord(body) || !Array.isArray(body.data)) throw new Error('Core answered the draft list in an unknown shape.')
  return body.data.map(messageDraftOf).filter((draft): draft is MessageDraft => draft !== null)
}

export interface MessageDraftsDeps {
  /** The profile's core carries drafts now (`messages >= 2`). */
  supported(profileId: string): boolean
  /** A request whose refusals come back as data; a 401 or no answer throws. */
  send(profileId: string, path: string, opts: { method: 'GET' | 'POST' | 'PATCH'; json?: unknown }): Promise<CinnaSendResult>
  /** Read the pending list again and publish `messages:changed` (the Inbox). */
  refreshDrafts(profileId: string): Promise<void>
  /** Push `messages:draft-changed`. */
  publishDraftChanged(payload: MessageDraftChangedPayload): void
  newClientRef?: () => string
  warn?(message: string, data?: Record<string, unknown>): void
}

export const draftPath = (id: string): string => `${MESSAGE_DRAFTS_PATH}/${encodeURIComponent(id)}`

/** Core's ids of drafts, people and files, as this app will put them in a path. */
export const DRAFT_ID = /^[A-Za-z0-9-]{1,100}$/

function thrown(error: unknown): { code: 'reauth' | 'unreachable'; message: string } {
  if (error instanceof CinnaApiError && (error.code === 'reauth_required' || error.code === 'not_cinna_user' || error.code === 'missing_server_url')) return { code: 'reauth', message: REAUTH }
  if (error instanceof Error && error.name === 'CinnaSessionChanged') return { code: 'reauth', message: REAUTH }
  return { code: 'unreachable', message: UNREACHABLE }
}

const detailOf = (answer: CinnaSendResult): string | null =>
  isRecord(answer.body) && typeof answer.body.detail === 'string' ? answer.body.detail : null

export function createMessageDrafts(deps: MessageDraftsDeps) {
  const newClientRef = deps.newClientRef ?? (() => randomUUID())
  const warn = deps.warn ?? (() => {})
  /** One `client_ref` per draft for the life of the process: every retry of a Send is the same send to core. */
  const clientRefs = new Map<string, string>()

  function clientRefFor(draftId: string): string {
    let ref = clientRefs.get(draftId)
    if (!ref) {
      ref = newClientRef()
      clientRefs.set(draftId, ref)
    }
    return ref
  }

  /** `GET /drafts/{id}`; null when it could not be read. */
  async function read(profile: string, draftId: string): Promise<MessageDraftOutcome> {
    let answer: CinnaSendResult
    try {
      answer = await deps.send(profile, draftPath(draftId), { method: 'GET' })
    } catch (error) {
      return { ok: false, ...thrown(error) }
    }
    if (answer.status === 404) return { ok: false, code: 'not_found', message: DRAFT_GONE }
    if (answer.status === 403) return { ok: false, code: 'reauth', message: REAUTH }
    const draft = answer.ok ? messageDraftDetailOf(answer.body) : null
    if (draft) return { ok: true, draft }
    if (answer.ok) return { ok: false, code: 'unreachable', message: 'Cinna answered with a message this app can’t read.' }
    return { ok: false, code: 'unreachable', message: answer.status >= 500 ? `Cinna had a problem (HTTP ${answer.status}); try again in a moment.` : `Cinna refused that (HTTP ${answer.status}).` }
  }

  /** The pending list again, and the push; a failure of either is only logged. */
  async function after(profile: string, draft: Pick<MessageDraft, 'id' | 'sessionId' | 'status'> | null, draftId: string): Promise<void> {
    try {
      await deps.refreshDrafts(profile)
    } catch (err) {
      warn('drafts could not be read again', { error: err instanceof Error ? err.message : String(err) })
    }
    try {
      deps.publishDraftChanged({ profileId: profile, draftId, sessionId: draft?.sessionId ?? null, status: draft?.status ?? null })
    } catch {
      // The push is a courtesy; the next read brings it.
    }
  }

  /** A 409 that names the draft's state: read it again, so the card shows what it is now. */
  async function refusedWithState(profile: string, draftId: string, code: 'draft_expired' | 'draft_not_pending' | 'draft_changed', message: string): Promise<MessageDraftOutcome> {
    const now = await read(profile, draftId)
    await after(profile, now.ok ? now.draft : null, draftId)
    return { ok: false, code, message, ...(now.ok ? { draft: now.draft } : {}) }
  }

  /** What a refused write means; the draft codes first, then step 1's send sentences. */
  async function refused(profile: string, draftId: string, answer: CinnaSendResult, recipientName?: string): Promise<MessageDraftOutcome> {
    const detail = detailOf(answer)
    if (answer.status === 409 && detail === 'draft_expired') return refusedWithState(profile, draftId, 'draft_expired', DRAFT_EXPIRED)
    if (answer.status === 409 && detail === 'draft_not_pending') return refusedWithState(profile, draftId, 'draft_not_pending', DRAFT_NOT_PENDING)
    if (answer.status === 409 && detail === 'draft_changed') return refusedWithState(profile, draftId, 'draft_changed', DRAFT_CHANGED)
    if (answer.status === 422 && detail === 'recipient_required') return { ok: false, code: 'recipient_required', message: DRAFT_RECIPIENT_REQUIRED }
    if (answer.status === 404 && (detail === null || /draft/i.test(detail))) return { ok: false, code: 'not_found', message: DRAFT_GONE }
    const { sentence, terminal } = messageSendError(answer, recipientName)
    return { ok: false, code: terminal ? 'send_final' : 'send_failed', message: sentence }
  }

  function checked(profile: string, draftId: unknown): { ok: true; id: string } | { ok: false; code: 'unsupported' | 'invalid_input'; message: string } {
    if (!deps.supported(profile)) return { ok: false, code: 'unsupported', message: UNSUPPORTED }
    if (typeof draftId !== 'string' || !DRAFT_ID.test(draftId)) return { ok: false, code: 'invalid_input', message: DRAFT_GONE }
    return { ok: true, id: draftId }
  }

  return {
    /** One draft with its body and candidates. */
    async get(profile: string, draftId: unknown): Promise<MessageDraftOutcome> {
      const ok = checked(profile, draftId)
      if (!ok.ok) return ok
      return read(profile, ok.id)
    },

    /** The owner picked who receives it: kept on core, so every surface sees the pick. */
    async pickRecipient(profile: string, draftId: unknown, recipientId: unknown): Promise<MessageDraftOutcome> {
      const ok = checked(profile, draftId)
      if (!ok.ok) return ok
      if (typeof recipientId !== 'string' || !DRAFT_ID.test(recipientId)) return { ok: false, code: 'invalid_input', message: DRAFT_RECIPIENT_REQUIRED }
      let answer: CinnaSendResult
      try {
        answer = await deps.send(profile, draftPath(ok.id), { method: 'PATCH', json: { recipient_id: recipientId } })
      } catch (error) {
        return { ok: false, ...thrown(error) }
      }
      if (answer.ok) {
        const draft = messageDraftDetailOf(answer.body)
        await after(profile, draft, ok.id)
        if (draft) return { ok: true, draft }
        const now = await read(profile, ok.id)
        return now
      }
      return refused(profile, ok.id, answer)
    },

    /**
     * Send, with the owner's last edits. The draft's one `client_ref` goes
     * with every attempt; 201 (sent) and 200 (a replay of the same send)
     * are both success.
     */
    async send(profile: string, draftId: unknown, edits?: unknown): Promise<MessageDraftOutcome> {
      const ok = checked(profile, draftId)
      if (!ok.ok) return ok
      const change = editsOf(edits)
      const json: Record<string, unknown> = { client_ref: clientRefFor(ok.id) }
      if (change.recipientId) json.recipient_id = change.recipientId
      if (change.title !== undefined) json.title = change.title
      if (change.summary !== undefined) json.summary = change.summary
      if (change.body !== undefined) json.body = change.body
      if (change.removeFileIds && change.removeFileIds.length > 0) json.remove_file_ids = change.removeFileIds
      let answer: CinnaSendResult
      try {
        answer = await deps.send(profile, `${draftPath(ok.id)}/send`, { method: 'POST', json })
      } catch (error) {
        const failure = thrown(error)
        return { ok: false, code: failure.code, message: failure.code === 'reauth' ? SEND_REAUTH : SEND_UNREACHABLE }
      }
      if (answer.status === 200 || answer.status === 201) {
        const draft = isRecord(answer.body) ? messageDraftDetailOf(answer.body.draft) : null
        await after(profile, draft ?? { id: ok.id, sessionId: null, status: 'sent' }, ok.id)
        if (draft) return { ok: true, draft }
        const now = await read(profile, ok.id)
        return now.ok ? now : { ok: false, code: 'unreachable', message: 'Sent, but Cinna’s answer couldn’t be read.' }
      }
      return refused(profile, ok.id, answer)
    },

    /** Don't send: declined on core; nothing leaves. Declining again changes nothing. */
    async decline(profile: string, draftId: unknown): Promise<MessageDraftOutcome> {
      const ok = checked(profile, draftId)
      if (!ok.ok) return ok
      let answer: CinnaSendResult
      try {
        answer = await deps.send(profile, `${draftPath(ok.id)}/decline`, { method: 'POST' })
      } catch (error) {
        return { ok: false, ...thrown(error) }
      }
      if (answer.ok) {
        const draft = messageDraftDetailOf(answer.body)
        await after(profile, draft ?? { id: ok.id, sessionId: null, status: 'declined' }, ok.id)
        if (draft) return { ok: true, draft }
        return read(profile, ok.id)
      }
      return refused(profile, ok.id, answer)
    },

    /** Tests: the `client_ref` a draft's Send carries. */
    clientRefOf: (draftId: string): string | null => clientRefs.get(draftId) ?? null
  }
}

/** Send's edits, field by field, from an untrusted payload. */
export function editsOf(value: unknown): MessageDraftSendEdits {
  if (!isRecord(value)) return {}
  const edits: MessageDraftSendEdits = {}
  if (typeof value.recipientId === 'string' && DRAFT_ID.test(value.recipientId)) edits.recipientId = value.recipientId
  if (typeof value.title === 'string') edits.title = value.title
  if (typeof value.summary === 'string') edits.summary = value.summary
  if (typeof value.body === 'string') edits.body = value.body
  if (Array.isArray(value.removeFileIds)) edits.removeFileIds = value.removeFileIds.filter((id): id is string => typeof id === 'string' && DRAFT_ID.test(id))
  return edits
}

export type MessageDrafts = ReturnType<typeof createMessageDrafts>
