/**
 * The agent's answer after a message draft was decided (user messages step 2,
 * D-e). When the owner sends or declines a draft a cloud agent prepared, core
 * posts a `[Cinna]` user row into the agent's session (metadata
 * `cinna.system_notice {kind:"message_draft", draft_id, state, title,
 * message_id?}`) and runs a turn; for `expired` it posts the row only. This
 * service brings both into the local chat bound to that session.
 *
 * - **Trigger.** `messages:draft-changed` (core's socket event, or an action
 *   here) with a final status and a `sessionId` that a local chat of the
 *   profile is bound to (its A2A row's task id). Nothing while the profile's
 *   core does not offer drafts (`messages >= 2`).
 * - **Once per draft.** A draft already in flight, or whose `cinna_notice`
 *   the chat already holds, is skipped — the same draft is announced by the
 *   action here and by core's event.
 * - **Sent / declined.** Waits for a free chat as `followUpTurnService` does
 *   (behind its run, then polled up to the same ceiling; past it, given up
 *   quietly), then runs through `runExecutionService.adopt` — spinner, Stop,
 *   the queue — whose drive collects the turn with `collectTask`, finding the
 *   user row whose `cinna.system_notice.draft_id` is the draft. Core starts
 *   the turn after the row, so a row with no reply yet is read again for
 *   {@link DraftFollowUpTimings.replyGraceMs}. Then the rows: a `role:
 *   'system'` continuation with one `cinna_notice` part (the transcript's
 *   status line; the content is the words the agent got) and the agent's
 *   reply as an assistant turn. Stop cancels core's task and keeps the notice.
 * - **Expired.** No turn: a short run that reads the row once and writes the
 *   notice row only, with no sidebar result.
 * - **Gone wrong.** An agent that cannot be reached, a row that never shows:
 *   the notice from the chat's own `message_draft` part when it has one (the
 *   decision did happen), else nothing. Never a failure in the chat.
 *
 * Core code: every platform and persistence call is a dependency, wired in
 * `draftFollowUpService.ts`. Out of scope: a restart mid-collection.
 */
import { nanoid } from 'nanoid'
import { CINNA_NOTICE_PART_KIND, CINNA_NOTICE_PREFIX, CINNA_SYSTEM_NOTICE_KEY, cinnaNoticeOfSystemNotice, type CapabilitySystemNotice, type MessageDraftNoticeState } from '../../../shared/capabilityDiscovery'
import type { MessagePart } from '../../../shared/messageParts'
import type { InputRequest, RunEvent } from '../../../shared/runEvents'
import type { MessageDraftChangedPayload } from '../../../shared/messages'
import type { CollectedTask, CollectTaskInput, MatchedUserMessage, TaskGetter, TaskRead, UserMessageMatch } from '../../agents/a2aTaskCollect'
import type { MessageLike } from '../../agents/streamPartsAccumulator'
import type { AdoptedRunIO, RunHandle, RunScope } from '../runExecutionService'
import type { TurnOutcome } from '../turnCompletion'

type DraftNotice = Extract<CapabilitySystemNotice, { kind: 'message_draft' }>
type Collected = Extract<CollectedTask, { supported: true }>

const FINAL_STATES: readonly MessageDraftNoticeState[] = ['sent', 'declined', 'expired']

export interface DraftFollowUpTimings {
  /** How often a chat a task runner or a handoff holds is looked at again. */
  pollMs: number
  /** How long a busy chat is waited for before the follow-up is given up. */
  maxWaitMs: number
  /** How long a found row with no reply yet is read again (core starts its turn after the row). */
  replyGraceMs: number
  /** The wait between those reads. */
  replyPollMs: number
}

/** The chat's core task, as `a2aSessionReader` hands it out. */
export interface DraftSessionTask {
  taskId: string
  client: TaskGetter
  renewClient(): void
  cancel(): Promise<void>
}

/** A row the collector writes. */
export type DraftFollowUpRow =
  | { role: 'system'; content: string; parts: MessagePart[] }
  | { role: 'agent_transition'; content: string }
  | { role: 'assistant'; content: string; parts: MessagePart[] }

export interface DraftFollowUpDeps {
  draftsSupported(profileId: string): boolean
  /** The run scope while `profileId` is the active profile, else null. */
  scopeFor(profileId: string): RunScope | null
  /** The profile's local chat bound to core session `sessionId` (newest first), or null. */
  boundChat(profileId: string, sessionId: string): { chatId: string; agentId: string } | null
  /** The chat's saved parts (every row's), for the once-per-draft check and the fallback title. */
  chatParts(chatId: string): MessagePart[][]
  /** The run holding the chat now (its completion), or null when free. */
  activeRun(chatId: string): { completed: Promise<unknown> } | null
  adopt(scope: RunScope, input: { chatId: string; agentId: string; runId: string }, drive: (io: AdoptedRunIO) => Promise<TurnOutcome>): RunHandle
  /** The chat's core task, or null (no agent, no session). */
  sessionTask(scope: RunScope, chatId: string, agentId: string, signal: AbortSignal): DraftSessionTask | null
  collectTask(input: CollectTaskInput): Promise<CollectedTask>
  readTask(client: TaskGetter, taskId: string): Promise<TaskRead>
  findUserMessage(read: TaskRead, match: UserMessageMatch): MatchedUserMessage | null
  inputRequestOf(state: string, message: MessageLike | undefined): InputRequest | undefined
  /** Write the rows in order (one transaction); answers their ids. */
  writeRows(chatId: string, agentId: string, rows: DraftFollowUpRow[]): string[]
  /** After a collected turn: the agent's cursor and the session's task state. */
  settleSession(chatId: string, agentId: string, lastRowId: string | null, taskState: string | null): void
  /** The sidebar result, as a follow-up turn records it. */
  recordResult(chatId: string, runId: string, outcome: TurnOutcome, canceled: boolean): void
  timings: DraftFollowUpTimings
  log(level: 'info' | 'warn', message: string, data?: Record<string, unknown>): void
  delay?(ms: number, signal?: AbortSignal): Promise<void>
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = (): void => { clearTimeout(timer); reject(signal!.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** The draft id a history user row's `cinna.system_notice` names, when it is a draft's. */
export function systemNoticeDraftId(metadata: Record<string, unknown> | null | undefined): string | null {
  const notice = metadata?.[CINNA_SYSTEM_NOTICE_KEY]
  if (!notice || typeof notice !== 'object') return null
  const record = notice as Record<string, unknown>
  return record.kind === 'message_draft' && typeof record.draft_id === 'string' ? record.draft_id : null
}

/** Whether `parts` hold a `cinna_notice` for this draft (a continuation row already written). */
export function holdsDraftNotice(rows: MessagePart[][], draftId: string): boolean {
  return rows.some((parts) => parts.some((part) =>
    part.kind === CINNA_NOTICE_PART_KIND && part.notice?.kind === 'message_draft' && part.notice.draftId === draftId))
}

/** The title of the chat's own `message_draft` part for this draft, or null. */
function localTitle(rows: MessagePart[][], draftId: string): string | null {
  for (const parts of rows) {
    for (const part of parts) {
      if (part.kind === 'message_draft' && part.draft?.draftId === draftId) return part.draft.title
    }
  }
  return null
}

/** What core told the agent, for a notice written without its row (mirrors core's continuation text). */
function localContent(state: MessageDraftNoticeState, title: string): string {
  if (state === 'sent') return `${CINNA_NOTICE_PREFIX}The user sent your message "${title}".`
  if (state === 'declined') return `${CINNA_NOTICE_PREFIX}The user declined your message "${title}"; it was not sent. Don't send it again unless they ask.`
  return `${CINNA_NOTICE_PREFIX}Your message "${title}" was not approved within 7 days and has expired; it was not sent. Prepare it again only if the user asks.`
}

function noticeRow(notice: DraftNotice, content: string): DraftFollowUpRow {
  return { role: 'system', content, parts: [{ kind: CINNA_NOTICE_PART_KIND, text: '', notice }] }
}

/** The continuation row from core's `[Cinna]` row, or null when its notice is not this draft's. */
function rowFromCore(matched: MatchedUserMessage | null | undefined, draftId: string): DraftFollowUpRow | null {
  if (!matched) return null
  const notice = cinnaNoticeOfSystemNotice(matched.metadata[CINNA_SYSTEM_NOTICE_KEY])
  if (!notice || notice.kind !== 'message_draft' || notice.draftId !== draftId) return null
  return noticeRow(notice, matched.text)
}

/** The reply's rows: the agent's notices, then its parts as one assistant turn. */
function replyRows(collected: Collected): DraftFollowUpRow[] {
  const rows: DraftFollowUpRow[] = collected.notices.map((notice) => ({ role: 'agent_transition', content: notice.text }))
  if (collected.parts.length) {
    rows.push({ role: 'assistant', content: collected.text || collected.parts.map((part) => part.text).join(''), parts: collected.parts })
  }
  return rows
}

export function createDraftFollowUp(deps: DraftFollowUpDeps) {
  const delay = deps.delay ?? defaultDelay
  /** Drafts being followed now (an action here and core's event announce the same one). */
  const inFlight = new Set<string>()
  /** Each chat's follow-ups, one after another. */
  const chains = new Map<string, Promise<void>>()

  /** The notice row when core's row is not there: from the chat's own draft part, else null. */
  function fallbackRow(chatId: string, draftId: string, state: MessageDraftNoticeState): DraftFollowUpRow | null {
    const title = localTitle(deps.chatParts(chatId), draftId)
    if (title === null) return null
    return noticeRow({ kind: 'message_draft', draftId, state, title }, localContent(state, title))
  }

  /** Writes rows unless the chat already holds this draft's notice (checked again: time passed). */
  function write(chatId: string, agentId: string, draftId: string, rows: DraftFollowUpRow[]): string[] | null {
    if (holdsDraftNotice(deps.chatParts(chatId), draftId)) return null
    return deps.writeRows(chatId, agentId, rows)
  }

  const matcher = (draftId: string): UserMessageMatch => (message) => systemNoticeDraftId(message.metadata) === draftId

  /**
   * Expired: the row only, read once; core runs no turn. Still a (short) run
   * of the chat, so an open transcript reads the row when it closes, and
   * nothing else writes into the chat meanwhile. No sidebar result.
   */
  async function noticeOnly(io: AdoptedRunIO, scope: RunScope, chatId: string, agentId: string, draftId: string): Promise<TurnOutcome> {
    const task = deps.sessionTask(scope, chatId, agentId, io.signal)
    let row: DraftFollowUpRow | null = null
    if (task) {
      try {
        row = rowFromCore(deps.findUserMessage(await deps.readTask(task.client, task.taskId), matcher(draftId)), draftId)
      } catch (err) {
        deps.log('info', 'the expired draft’s row could not be read', { chatId, error: errorText(err) })
      }
    }
    row ??= fallbackRow(chatId, draftId, 'expired')
    if (row) write(chatId, agentId, draftId, [row])
    else deps.log('info', 'no notice for an expired draft', { chatId, draftId })
    return { state: 'completed', text: '' }
  }

  /** Sent or declined: the `[Cinna]` row and the agent's answer, collected as the chat's running turn. */
  async function collectTurn(io: AdoptedRunIO, scope: RunScope, chatId: string, agentId: string, draftId: string,
    state: MessageDraftNoticeState, runId: string): Promise<TurnOutcome> {
    const quiet: TurnOutcome = { state: 'completed', text: '' }
    const task = deps.sessionTask(scope, chatId, agentId, io.signal)
    const giveUp = (reason: string): TurnOutcome => {
      deps.log('info', 'a draft’s follow-up turn was not collected', { chatId, draftId, reason })
      const row = fallbackRow(chatId, draftId, state)
      if (row) write(chatId, agentId, draftId, [row])
      return quiet
    }
    if (!task) return giveUp('the chat has no agent session')
    const match = matcher(draftId)
    const startedAt = Date.now()
    let collected!: CollectedTask
    try {
      for (;;) {
        collected = await deps.collectTask({
          client: task.client,
          taskId: task.taskId,
          matchUserMessage: match,
          signal: io.signal,
          transientStatusUnreachable: true,
          rideOutFirstRead: true,
          renewClient: task.renewClient
        })
        const settled = !collected.supported || (collected.found && (collected.hasReply || !!collected.answeredWithNext))
        if (settled || Date.now() - startedAt >= deps.timings.replyGraceMs) break
        await delay(deps.timings.replyPollMs, io.signal)
      }
    } catch (err) {
      if (!io.signal.aborted) return giveUp(errorText(err))
      // Stop: core's turn stops too; the decision itself stays in the chat.
      await task.cancel()
      const row = fallbackRow(chatId, draftId, state)
      const canceled: TurnOutcome = { state: 'canceled', text: '' }
      if (row) write(chatId, agentId, draftId, [row])
      deps.recordResult(chatId, runId, canceled, true)
      return canceled
    }
    if (!collected.supported) return giveUp(`the agent cannot report the turn (${collected.reason})`)
    const notice = rowFromCore(collected.userMessage, draftId) ?? fallbackRow(chatId, draftId, state)
    if (!collected.found || !notice) return giveUp('the draft’s row is not in the session')
    const ids = write(chatId, agentId, draftId, [notice, ...replyRows(collected)])
    if (!ids) return quiet
    const outcome = outcomeOf(collected)
    try {
      deps.settleSession(chatId, agentId, ids.at(-1) ?? null, collected.state)
    } catch (err) {
      deps.log('warn', 'a draft’s follow-up turn could not settle its session', { chatId, error: errorText(err) })
    }
    if (outcome.state === 'needs_input') {
      const request = deps.inputRequestOf(collected.state, collected.lastAgentMessage)
      if (request) io.observe({ type: 'needs_input', requestId: task.taskId, request, resume: 'next_message' } satisfies RunEvent)
    }
    deps.recordResult(chatId, runId, outcome, false)
    return outcome
  }

  function outcomeOf(collected: Collected): TurnOutcome {
    const text = collected.text
    if (collected.state === 'completed') return { state: 'completed', text }
    if (collected.state === 'canceled') return { state: 'canceled', text }
    if (collected.state === 'input-required' || collected.state === 'auth-required') return { state: 'needs_input', text }
    return { state: 'failed', text, error: { message: `The agent’s turn ended as ${collected.state}.` } }
  }

  /** Waits for a free chat (as `followUpTurnService`), then opens the run; null once given up. */
  async function openRun(scope: RunScope, chatId: string, agentId: string, drive: (io: AdoptedRunIO, runId: string) => Promise<TurnOutcome>): Promise<RunHandle | null> {
    const started = Date.now()
    for (;;) {
      const active = deps.activeRun(chatId)
      if (active) {
        await active.completed.catch(() => undefined)
        continue
      }
      const runId = nanoid()
      try {
        return deps.adopt(scope, { chatId, agentId, runId }, (io) => drive(io, runId))
      } catch (err) {
        // A task runner, a handoff, or a run that started between the check and here.
        if (Date.now() - started >= deps.timings.maxWaitMs) {
          deps.log('info', 'a draft’s follow-up turn gave up on a busy chat', { chatId, error: errorText(err) })
          return null
        }
        await delay(deps.timings.pollMs)
      }
    }
  }

  async function follow(payload: MessageDraftChangedPayload, scope: RunScope, chatId: string, agentId: string, state: MessageDraftNoticeState): Promise<void> {
    const { draftId } = payload
    if (holdsDraftNotice(deps.chatParts(chatId), draftId)) return
    const handle = await openRun(scope, chatId, agentId, (io, runId) => state === 'expired'
      ? noticeOnly(io, scope, chatId, agentId, draftId)
      : collectTurn(io, scope, chatId, agentId, draftId, state, runId))
    if (!handle) return
    const outcome = await handle.completed
    deps.log('info', 'a draft’s follow-up turn ended', { chatId, draftId, state: outcome.state })
  }

  return {
    /**
     * React to one `messages:draft-changed`. Returns at once; never throws.
     * The promise (tests await it) settles once the follow-up is written or
     * was not needed.
     */
    handle(payload: MessageDraftChangedPayload): Promise<void> {
      try {
        const state = payload.status
        if (!state || !(FINAL_STATES as readonly string[]).includes(state) || !payload.sessionId) return Promise.resolve()
        if (!deps.draftsSupported(payload.profileId)) return Promise.resolve()
        if (inFlight.has(payload.draftId)) return Promise.resolve()
        const scope = deps.scopeFor(payload.profileId)
        if (!scope) return Promise.resolve()
        const bound = deps.boundChat(payload.profileId, payload.sessionId)
        if (!bound) return Promise.resolve()
        const { chatId, agentId } = bound
        if (holdsDraftNotice(deps.chatParts(chatId), payload.draftId)) return Promise.resolve()
        inFlight.add(payload.draftId)
        const previous = chains.get(chatId) ?? Promise.resolve()
        const next = previous
          .then(() => follow(payload, scope, chatId, agentId, state as MessageDraftNoticeState))
          .catch((err: unknown) => deps.log('warn', 'a draft’s follow-up failed', { chatId, draftId: payload.draftId, error: errorText(err) }))
          .finally(() => inFlight.delete(payload.draftId))
        chains.set(chatId, next)
        void next.finally(() => { if (chains.get(chatId) === next) chains.delete(chatId) })
        return next
      } catch (err) {
        deps.log('warn', 'a draft’s follow-up could not start', { draftId: payload.draftId, error: errorText(err) })
        return Promise.resolve()
      }
    }
  }
}

export type DraftFollowUp = ReturnType<typeof createDraftFollowUp>
