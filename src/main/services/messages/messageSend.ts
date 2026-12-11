/**
 * The pure halves of sending a user message: the multipart body core takes,
 * who `to` resolves to, and what each answer of core's means in a sentence.
 *
 * Core's answers (`plan.desktop.md`, "Core as built"): `detail` is a bare code
 * where the API names one (`recipient_self`, `client_ref_conflict`, …) and a
 * sentence otherwise. A 422 is a list that may echo the message itself, so it
 * is never logged or repeated.
 */

import { randomBytes } from 'node:crypto'
import type { MessageRecipient } from '../../../shared/messages'

export const MESSAGES_PATH = '/api/v1/messages/'
export const USER_SEARCH_PATH = '/api/v1/users/search'

/** What `POST /messages/` is sent, as `payload` (a JSON string). */
export interface MessagePayload {
  client_ref: string
  recipient_id: string
  title: string
  summary: string
  body: string
  reply_to?: string
}

/**
 * A `multipart/form-data` body: the `payload` field, then one `files` part per
 * file whose filename is its path relative to the agent folder.
 */
export function messageMultipart(payload: MessagePayload, files: ReadonlyArray<{ path: string; data: Buffer }>): { data: Buffer; contentType: string } {
  const boundary = `----cinna-message-${randomBytes(16).toString('hex')}`
  const parts: Buffer[] = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="payload"\r\nContent-Type: application/json; charset=utf-8\r\n\r\n`, 'utf8'),
    Buffer.from(JSON.stringify(payload), 'utf8'),
    Buffer.from('\r\n', 'utf8')
  ]
  for (const file of files) {
    // Checked paths carry no quotes, line breaks or backslashes; replaced anyway, since they would end the header.
    const name = file.path.replace(/["\r\n\\]/g, '_')
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'),
      file.data,
      Buffer.from('\r\n', 'utf8')
    )
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return { data: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

/** One person from `GET /users/search` (`{data:[{id,email,full_name}]}`), or null. */
function personOf(value: unknown): MessageRecipient | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || typeof raw.email !== 'string') return null
  const fullName = typeof raw.full_name === 'string' && raw.full_name.trim() ? raw.full_name.trim() : null
  return { id: raw.id, email: raw.email, fullName }
}

/** The people of a search answer; null when it is not one. */
export function peopleOf(body: unknown): MessageRecipient[] | null {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { data?: unknown }).data)) return null
  return ((body as { data: unknown[] }).data).map(personOf).filter((person): person is MessageRecipient => person !== null)
}

export type RecipientResolution =
  | { recipient: MessageRecipient; candidates: MessageRecipient[]; note: null }
  | { recipient: null; candidates: MessageRecipient[]; note: string }

/**
 * Who `to` is: the only person the search found, or the one whose email or
 * full name equals it (case-insensitive). Otherwise nobody yet — the card
 * shows the candidates and a search, and Send waits for a pick.
 */
export async function resolveRecipient(
  to: string,
  search: (query: string) => Promise<{ ok: true; people: MessageRecipient[] } | { ok: false; message: string }>,
  instanceName?: string
): Promise<RecipientResolution> {
  const query = to.trim()
  if (query.length < 2) return { recipient: null, candidates: [], note: `“${to}” is too short to search for; pick who receives it.` }
  let found: Awaited<ReturnType<typeof search>>
  try {
    found = await search(query)
  } catch (error) {
    found = { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  if (!found.ok) return { recipient: null, candidates: [], note: `Couldn’t look up “${query}”: ${found.message}` }
  const people = found.people
  if (people.length === 1) return { recipient: people[0], candidates: [], note: null }
  const wanted = query.toLowerCase()
  const exact = people.filter((person) => person.email.toLowerCase() === wanted || person.fullName?.toLowerCase() === wanted)
  if (exact.length === 1) return { recipient: exact[0], candidates: [], note: null }
  if (people.length === 0) return { recipient: null, candidates: [], note: `No one on ${instanceName || 'Cinna'} matches “${query}”; search for the person.` }
  return { recipient: null, candidates: people, note: `More than one person matches “${query}”; pick one.` }
}

/** Whether `to` names this person: their email or name, or a part of either. */
export function namesPerson(to: string, person: { name: string | null; email: string }): boolean {
  const wanted = to.trim().toLowerCase()
  if (!wanted) return false
  const name = (person.name ?? '').toLowerCase()
  const email = person.email.toLowerCase()
  return wanted === email || wanted === name || (wanted.length >= 2 && (name.includes(wanted) || email.includes(wanted)))
}

/** A core answer of {@link cinnaSend} (4xx as data). */
export interface SendAnswer {
  status: number
  body: unknown
  retryAfter?: string | null
}

/**
 * What a refused send means: the sentence for the person (on the card) and the
 * agent, and whether it ends the call (`terminal`: a `failed` result, the card
 * closes) or leaves the card open for a retry, an edit or Cancel.
 */
export function messageSendError(answer: SendAnswer, recipientName?: string): { sentence: string; terminal: boolean } {
  const { status } = answer
  const detail = typeof (answer.body as { detail?: unknown } | null)?.detail === 'string' ? (answer.body as { detail: string }).detail : null
  const who = recipientName || 'This person'
  if (status === 409 && detail === 'client_ref_conflict') {
    return { sentence: 'An earlier attempt of this send already reached Cinna with different content; check Sent before sending again.', terminal: true }
  }
  if (status === 409 && detail === 'client_ref_used') {
    return { sentence: 'This message was already sent once and then deleted from Sent, so it was not sent again.', terminal: true }
  }
  if (status === 400 && detail === 'recipient_self') return { sentence: 'You can’t message yourself; pick someone else.', terminal: false }
  if (status === 400 && detail === 'reply_recipient_mismatch') return { sentence: 'A reply goes back to the person who sent the message.', terminal: false }
  if (status === 404 && detail === 'recipient_unavailable') return { sentence: `${who} can’t receive messages on this Cinna; pick someone else.`, terminal: false }
  if (status === 404 && detail === 'User not found') return { sentence: 'Your Cinna account was not found; sign in again, then send.', terminal: false }
  if (status === 404 && detail === 'Message not found') return { sentence: 'The message this answers is no longer on Cinna, so the reply can’t be sent.', terminal: false }
  if (status === 429) {
    const seconds = Number.parseInt(String(answer.retryAfter ?? ''), 10)
    const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.ceil(seconds / 60)) : null
    return {
      sentence: minutes ? `Too many messages this hour; try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` : 'Too many messages this hour; try again later.',
      terminal: false
    }
  }
  // Never the body of a 422: it may echo the message itself.
  if (status === 422) return { sentence: 'Cinna refused the message’s text or form; edit it and send again.', terminal: false }
  // Core's file refusals are sentences ("These files cannot be uploaded: .env").
  if ((status === 400 || status === 413) && detail) {
    const sentence = detail.replace(/\.?$/, '.')
    const aboutFiles = status === 413 || /^(These files cannot be uploaded|Duplicate path|Invalid path|File |Too many files|Upload is larger|Empty file name|Nothing to publish)/.test(detail) || /\bpath\b/i.test(detail)
    return { sentence: aboutFiles ? `${sentence} Remove those files and send again.` : sentence, terminal: false }
  }
  if (status === 413) return { sentence: 'The message is too large for Cinna; remove files and send again.', terminal: false }
  if (status === 401 || status === 403) return { sentence: 'Sign in to Cinna again, then send.', terminal: false }
  if (status >= 500) return { sentence: `Cinna had a problem (HTTP ${status}); send again in a moment.`, terminal: false }
  return { sentence: `Cinna refused the message (HTTP ${status}); send again, or edit it.`, terminal: false }
}

/** The network or session failure of a send, as a sentence. */
/** A message upload that has not answered in this long is abandoned; the card stays open and a retry reuses its client_ref. */
export const MESSAGE_POST_TIMEOUT_MS = 100_000

export const SEND_UNREACHABLE = 'Couldn’t reach Cinna; check the connection and send again.'
export const SEND_REAUTH = 'Sign in to Cinna again, then send.'
