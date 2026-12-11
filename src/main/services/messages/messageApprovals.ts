/**
 * Approvals of an agent's `messages_send` (user messages D2): every call
 * waits here, in memory, until the person answers on the transcript card or
 * in the Inbox — Send, Edit then Send, or Cancel — or until the park timeout,
 * or until the call is aborted. No engine mode and no setting skips it.
 *
 * Keyed `msg_<toolCallId>`. The provider that opened a request owns what
 * sending means (`send(content)`); this registry holds what the card shows,
 * applies the person's edits, runs one answer at a time and settles the
 * waiting call exactly once. A send core refused for a reason the person can
 * act on leaves the request pending with the reason on the card (UX rule 6);
 * only a refusal that a retry cannot fix (`terminal`) settles it as failed.
 *
 * A stop or the park timeout that lands while a send is uploading waits for
 * it: the upload cannot be called back, so the call settles with what really
 * happened.
 *
 * Core: no Electron. Notifications go through `host/events`.
 */

import { REQUEST_PARK_TIMEOUT_MS } from '../../../shared/localAgentRequests'
import { ASK_NO_LONGER_WAITING, type InboxAnswerCode, type InboxAnswerResult } from '../../../shared/inbox'
import type { RequestResolution } from '../../../shared/localAgentRequests'
import {
  MESSAGE_APPROVAL_PREFIX,
  MESSAGE_LIMITS,
  MESSAGES_APPROVALS_CHANNEL,
  utf8Length,
  type MessageApprovalAnswer,
  type MessageApprovalEdits,
  type MessageApprovalSummary,
  type MessageFailureCode,
  type MessageRecipient
} from '../../../shared/messages'

export type MessageOutcome =
  | { kind: 'sent'; sentence: string }
  | { kind: 'declined' }
  /** Core refused it for good (`client_ref_conflict`, `client_ref_used`). */
  | { kind: 'failed'; sentence: string }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }

/** What a Send uploads: the card's content after the person's edits. */
export interface MessageContent {
  recipient: MessageRecipient
  title: string
  summary: string
  body: string
  /** Relative paths, a subset of the request's. */
  files: string[]
}

export type SendAttempt =
  | { kind: 'sent'; sentence: string }
  /** The card stays open with this sentence; Send again, Edit or Cancel. */
  | { kind: 'retry'; sentence: string }
  | { kind: 'terminal'; sentence: string }

export interface MessageApprovalRequest {
  summary: MessageApprovalSummary
  profileUserId: string
  send(content: MessageContent): Promise<SendAttempt>
}

interface Pending extends MessageApprovalRequest {
  deferred: MessageOutcome | null
  settle(outcome: MessageOutcome): void
}

export interface MessageApprovalsDeps {
  publishEvent(channel: string, payload: unknown): void
  timeoutMs?: number
  /** Tests only: how long a stop waits for an upload already under way. */
  uploadGraceMs?: number
}

const UPLOAD_GRACE_MS = 2 * 60_000

/** What the agent is told when the grace ran out with an upload still in flight: it may have gone. */
export const SEND_STILL_IN_PROGRESS = 'The send was still in progress when the turn stopped, so it may have reached them; check Messages in the Inbox before sending again.'

const BUSY = 'This message is already being sent.'

const fail = (code: MessageFailureCode, message: string): MessageApprovalAnswer => ({ ok: false, code, message })

/** Code points, as core counts title and summary. */
const chars = (text: string): number => [...text].length

/**
 * The summary with the person's edits applied, or why they cannot be. Each
 * field is checked as core checks it; files can only be removed.
 */
export function applyMessageEdits(summary: MessageApprovalSummary, edits: MessageApprovalEdits | undefined): { ok: true; summary: MessageApprovalSummary } | { ok: false; message: string } {
  if (!edits) return { ok: true, summary }
  const next = { ...summary }
  if (edits.recipient !== undefined) {
    const person = edits.recipient as Partial<MessageRecipient> | null
    if (!person || typeof person.id !== 'string' || !person.id || typeof person.email !== 'string') return { ok: false, message: 'Pick who receives the message.' }
    next.recipient = { id: person.id, email: person.email, fullName: typeof person.fullName === 'string' && person.fullName ? person.fullName : null }
    next.candidates = []
    next.recipientNote = null
  }
  if (edits.title !== undefined) {
    const title = typeof edits.title === 'string' ? edits.title.trim() : ''
    if (!title || chars(title) > MESSAGE_LIMITS.titleChars || title.includes('\u0000')) return { ok: false, message: `The title must be 1 to ${MESSAGE_LIMITS.titleChars} characters.` }
    next.title = title
  }
  if (edits.summary !== undefined) {
    const text = typeof edits.summary === 'string' ? edits.summary.trim() : ''
    if (!text || chars(text) > MESSAGE_LIMITS.summaryChars || text.includes('\u0000')) return { ok: false, message: `The summary must be 1 to ${MESSAGE_LIMITS.summaryChars} characters.` }
    next.summary = text
  }
  if (edits.body !== undefined) {
    const body = typeof edits.body === 'string' ? edits.body : ''
    if (utf8Length(body) > MESSAGE_LIMITS.bodyBytes || body.includes('\u0000')) return { ok: false, message: 'The brief must be at most 200 KB.' }
    next.body = body
  }
  if (edits.files !== undefined) {
    if (!Array.isArray(edits.files)) return { ok: false, message: 'Files can only be removed.' }
    const keep = new Set(edits.files)
    if ([...keep].some((path) => !summary.files.some((file) => file.path === path))) return { ok: false, message: 'Files can only be removed, not added.' }
    next.files = summary.files.filter((file) => keep.has(file.path))
  }
  return { ok: true, summary: next }
}

export function createMessageApprovals(deps: MessageApprovalsDeps) {
  const pending = new Map<string, Pending>()
  const changed = (chatId: string): void => deps.publishEvent(MESSAGES_APPROVALS_CHANNEL, { chatId })

  return {
    /**
     * Hold the call until it is answered, timed out or aborted. Resolves once,
     * never rejects. A second request with the same id is cancelled.
     */
    open(request: MessageApprovalRequest, signal?: AbortSignal): Promise<MessageOutcome> {
      const { requestId, chatId } = request.summary
      if (pending.has(requestId) || signal?.aborted) return Promise.resolve({ kind: 'cancelled' })
      return new Promise<MessageOutcome>((resolve) => {
        let done = false
        const finish = (outcome: MessageOutcome): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          pending.delete(requestId)
          changed(chatId)
          resolve(outcome)
        }
        const interrupt = (outcome: MessageOutcome): void => {
          const entry = pending.get(requestId)
          if (entry?.summary.busy) {
            if (!entry.deferred) {
              entry.deferred = outcome
              // Still uploading when the grace ends: the message may have gone, so never say it did not.
              const grace = setTimeout(() => finish({ kind: 'failed', sentence: SEND_STILL_IN_PROGRESS }), deps.uploadGraceMs ?? UPLOAD_GRACE_MS)
              grace.unref?.()
            }
            return
          }
          finish(outcome)
        }
        const onAbort = (): void => interrupt({ kind: 'cancelled' })
        const timer = setTimeout(() => interrupt({ kind: 'timeout' }), deps.timeoutMs ?? REQUEST_PARK_TIMEOUT_MS)
        timer.unref?.()
        signal?.addEventListener('abort', onAbort, { once: true })
        pending.set(requestId, { ...request, summary: { ...request.summary, busy: false, error: null }, deferred: null, settle: finish })
        changed(chatId)
      })
    },

    /** The pending sends of a chat for this profile. */
    list(profileUserId: string, chatId: string): MessageApprovalSummary[] {
      return [...pending.values()]
        .filter((entry) => entry.profileUserId === profileUserId && entry.summary.chatId === chatId)
        .map((entry) => entry.summary)
    },

    /** One pending send by its address (the Inbox row's card); null when it no longer waits. */
    get(profileUserId: string, requestId: string): MessageApprovalSummary | null {
      const entry = pending.get(requestId)
      return entry && entry.profileUserId === profileUserId ? entry.summary : null
    },

    has(requestId: string): boolean {
      return pending.has(requestId)
    },

    /**
     * Answer for the person. `cancel` settles at once as declined; `send`
     * applies the edits and uploads, settling only when it went through or
     * core refused it for good.
     */
    async answer(profileUserId: string, requestId: string, action: 'send' | 'cancel', edits?: MessageApprovalEdits): Promise<MessageApprovalAnswer> {
      const entry = pending.get(requestId)
      if (!entry) return fail('not_found', 'This message is no longer waiting.')
      if (entry.profileUserId !== profileUserId) return fail('forbidden', 'Switch to the profile this message belongs to.')
      if (entry.summary.busy) return fail('invalid_input', BUSY)
      if (action === 'cancel') {
        entry.settle({ kind: 'declined' })
        return { ok: true, status: 'declined', message: 'Not sent.' }
      }
      const edited = applyMessageEdits(entry.summary, edits)
      if (!edited.ok) return fail('invalid_input', edited.message)
      const summary = edited.summary
      if (!summary.recipient) return fail('invalid_input', 'Pick who receives the message first.')
      entry.summary = { ...summary, busy: true, error: null }
      changed(summary.chatId)
      let attempt: SendAttempt
      try {
        attempt = await entry.send({
          recipient: summary.recipient,
          title: summary.title,
          summary: summary.summary,
          body: summary.body,
          files: summary.files.map((file) => file.path)
        })
      } catch (error) {
        attempt = { kind: 'retry', sentence: error instanceof Error ? error.message : String(error) }
      }
      if (attempt.kind === 'sent') {
        entry.settle({ kind: 'sent', sentence: attempt.sentence })
        return { ok: true, status: 'sent', message: attempt.sentence }
      }
      if (attempt.kind === 'terminal') {
        entry.settle({ kind: 'failed', sentence: attempt.sentence })
        return { ok: true, status: 'failed', message: attempt.sentence }
      }
      // Stopped or timed out meanwhile: nothing was sent, and nobody waits for a retry.
      if (entry.deferred) {
        entry.settle(entry.deferred)
        return fail('send_failed', attempt.sentence)
      }
      entry.summary = { ...entry.summary, busy: false, error: attempt.sentence }
      changed(summary.chatId)
      return fail('send_failed', attempt.sentence)
    }
  }
}

export type MessageApprovals = ReturnType<typeof createMessageApprovals>

/**
 * The Inbox's way back to a pending send: an answer to a `msg_` row through
 * the generic ask path (Send / Cancel) is routed here. The Inbox draws the
 * same card as the transcript, whose buttons call {@link MessageApprovals.answer}
 * directly; this covers the generic question path.
 */
export function messageApprovalInboxHook(approvals: MessageApprovals) {
  return {
    answer(userId: string, requestId: string, resolution: RequestResolution): Promise<InboxAnswerResult> | null {
      if (!requestId.startsWith(MESSAGE_APPROVAL_PREFIX)) return null
      return (async (): Promise<InboxAnswerResult> => {
        if (!approvals.has(requestId)) return { ok: false, code: 'no_longer_waiting', reason: ASK_NO_LONGER_WAITING }
        const choice = resolution.kind === 'question' ? resolution.answers?.[0]?.[0] : undefined
        if (choice !== 'Send' && choice !== 'Cancel') return { ok: false, code: 'malformed', reason: 'Choose Send or Cancel.' }
        const answer = await approvals.answer(userId, requestId, choice === 'Send' ? 'send' : 'cancel')
        if (answer.ok) return { ok: true }
        const code: InboxAnswerCode =
          answer.code === 'not_found' ? 'no_longer_waiting'
            : answer.code === 'forbidden' ? 'not_owned'
              : answer.message === BUSY ? 'answer_in_progress'
                : answer.code === 'invalid_input' ? 'malformed' : 'unavailable'
        return { ok: false, code, reason: answer.message }
      })()
    },
    taskChanged: (): void => {},
    chatRemoved: (): void => {},
    profileRemoved: (): void => {}
  }
}
