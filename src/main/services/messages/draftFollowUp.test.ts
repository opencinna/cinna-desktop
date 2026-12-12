import { describe, expect, it, vi } from 'vitest'
import { createDraftFollowUp, type DraftFollowUpDeps, type DraftFollowUpRow } from './draftFollowUp'
import type { CollectedTask, CollectTaskInput, HistoryUserMessage, MatchedUserMessage } from '../../agents/a2aTaskCollect'
import type { MessagePart } from '../../../shared/messageParts'
import type { MessageDraftChangedPayload } from '../../../shared/messages'
import type { AdoptedRunIO, RunHandle } from '../runExecutionService'
import type { TurnOutcome } from '../turnCompletion'

/**
 * The follow-up after a draft was decided: core's `[Cinna]` row and the
 * agent's answer to it, collected into the chat bound to the draft's session
 * through an adopted run, once per draft, and nothing where drafts are off
 * or no chat here is bound to the session.
 */

const SCOPE = { profileUserId: 'alice', settingsUserId: 'alice' }
const CINNA_TEXT = '[Cinna] The user sent your message "Q3" to Ann.'

const cinnaRow = (draftId: string, state = 'sent'): MatchedUserMessage => ({
  messageId: 'c1', text: CINNA_TEXT,
  metadata: { 'cinna.system_notice': { kind: 'message_draft', draft_id: draftId, state, title: 'Q3', message_id: state === 'sent' ? 'm-9' : null } }
})

const reply = (over: Partial<Extract<CollectedTask, { supported: true }>> = {}): CollectedTask => ({
  supported: true, state: 'completed', found: true, hasReply: true, historyFull: false,
  parts: [{ kind: 'text', text: 'Thanks, Ann has it.' }], notices: [], text: 'Thanks, Ann has it.',
  userMessage: cinnaRow('d1'), ...over
})

const payload = (over: Partial<MessageDraftChangedPayload> = {}): MessageDraftChangedPayload => ({
  profileId: 'alice', draftId: 'd1', sessionId: 'sess-1', status: 'sent', ...over
})

function setup(over: Partial<DraftFollowUpDeps> = {}) {
  /** The chat's rows' parts, as written. */
  const chat: MessagePart[][] = [[{ kind: 'text', text: 'Drafted it.' }, { kind: 'message_draft', text: 'Message to approve: Q3', draft: { draftId: 'd1', status: 'pending', to: 'Ann', title: 'Q3' } }]]
  const written: DraftFollowUpRow[] = []
  const runs: Promise<TurnOutcome>[] = []
  const deps: DraftFollowUpDeps = {
    draftsSupported: vi.fn(() => true),
    scopeFor: vi.fn(() => SCOPE),
    boundChat: vi.fn(() => ({ chatId: 'chat-1', agentId: 'cloud:agent' })),
    chatParts: vi.fn(() => chat),
    activeRun: vi.fn(() => null),
    adopt: vi.fn((_scope, input, drive: (io: AdoptedRunIO) => Promise<TurnOutcome>) => {
      const io: AdoptedRunIO = { signal: new AbortController().signal, post: vi.fn(), observe: vi.fn(), resend: vi.fn() }
      const completed = drive(io)
      runs.push(completed)
      return { id: input.runId, completed } as unknown as RunHandle
    }),
    sessionTask: vi.fn(() => ({ taskId: 'sess-1', client: { getTask: vi.fn() }, renewClient: vi.fn(), cancel: vi.fn(async () => {}) })),
    collectTask: vi.fn(async () => reply()),
    readTask: vi.fn(async () => ({ history: [] })),
    findUserMessage: vi.fn(() => cinnaRow('d1', 'expired')),
    inputRequestOf: vi.fn(() => undefined),
    writeRows: vi.fn((_chatId, _agentId, rows: DraftFollowUpRow[]) => {
      written.push(...rows)
      for (const row of rows) chat.push('parts' in row ? row.parts : [])
      return rows.map((_row, at) => `row-${written.length - rows.length + at}`)
    }),
    settleSession: vi.fn(),
    recordResult: vi.fn(),
    timings: { pollMs: 1, maxWaitMs: 20, replyGraceMs: 0, replyPollMs: 1 },
    log: vi.fn(),
    ...over
  }
  return { deps, followUp: createDraftFollowUp(deps), written, chat, runs }
}

describe('a decided draft’s follow-up', () => {
  it('collects a sent draft’s turn through an adopted run, finding core’s row by its draft id', async () => {
    const { deps, followUp, written } = setup()
    await followUp.handle(payload())
    expect(deps.adopt).toHaveBeenCalledTimes(1)
    expect(deps.adopt).toHaveBeenCalledWith(SCOPE, expect.objectContaining({ chatId: 'chat-1', agentId: 'cloud:agent' }), expect.any(Function))
    const input = vi.mocked(deps.collectTask).mock.calls[0][0] as CollectTaskInput
    expect(input.clientMessageId).toBeUndefined()
    // The predicate is the draft's row and no other.
    const row = (draftId: string | null): HistoryUserMessage => ({ messageId: 'x', parts: [], metadata: draftId ? cinnaRow(draftId).metadata : { 'cinna.client_message_id': 'd1' } })
    expect(input.matchUserMessage?.(row('d1'))).toBe(true)
    expect(input.matchUserMessage?.(row('d2'))).toBe(false)
    expect(input.matchUserMessage?.(row(null))).toBe(false)
    expect(written).toEqual([
      { role: 'system', content: CINNA_TEXT, parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'message_draft', draftId: 'd1', state: 'sent', title: 'Q3', messageId: 'm-9' } }] },
      { role: 'assistant', content: 'Thanks, Ann has it.', parts: [{ kind: 'text', text: 'Thanks, Ann has it.' }] }
    ])
    expect(deps.settleSession).toHaveBeenCalledWith('chat-1', 'cloud:agent', 'row-1', 'completed')
    expect(deps.recordResult).toHaveBeenCalledWith('chat-1', expect.any(String), { state: 'completed', text: 'Thanks, Ann has it.' }, false)
  })

  it('reads a row with no reply yet again until the reply is there', async () => {
    // Core starts its turn after the row: a first read may find the row alone.
    const collectTask = vi.fn()
      .mockResolvedValueOnce(reply({ hasReply: false, parts: [], text: '' }))
      .mockResolvedValueOnce(reply())
    const { followUp, written } = setup({ collectTask, timings: { pollMs: 1, maxWaitMs: 20, replyGraceMs: 10_000, replyPollMs: 1 } })
    await followUp.handle(payload())
    expect(collectTask).toHaveBeenCalledTimes(2)
    expect(written.map((row) => row.role)).toEqual(['system', 'assistant'])
  })

  it('writes only the notice for an expired draft: one read, no turn collected, no sidebar result', async () => {
    // Mutation: route `expired` through `collectTurn` → collectTask is called.
    const { deps, followUp, written } = setup()
    await followUp.handle(payload({ status: 'expired' }))
    expect(deps.collectTask).not.toHaveBeenCalled()
    expect(deps.readTask).toHaveBeenCalledTimes(1)
    expect(written).toEqual([
      { role: 'system', content: CINNA_TEXT, parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'message_draft', draftId: 'd1', state: 'expired', title: 'Q3' } }] }
    ])
    expect(deps.recordResult).not.toHaveBeenCalled()
  })

  it('follows a draft once: the same draft announced again is skipped, in flight or written', async () => {
    // Mutation: drop the `holdsDraftNotice` checks and the in-flight set → two notices.
    const { deps, followUp, written } = setup()
    const first = followUp.handle(payload())
    const meanwhile = followUp.handle(payload())
    await Promise.all([first, meanwhile])
    await followUp.handle(payload({ status: 'sent' }))
    expect(deps.adopt).toHaveBeenCalledTimes(1)
    expect(written.filter((row) => row.role === 'system')).toHaveLength(1)
  })

  it('does not queue a second follow-up behind a draft already in flight', async () => {
    // Mutation: drop the in-flight set → the repeat waits in the chat's chain until the first ends.
    let release!: () => void
    const collectTask = vi.fn(() => new Promise<CollectedTask>((resolve) => { release = () => resolve(reply()) }))
    const { followUp } = setup({ collectTask })
    const first = followUp.handle(payload())
    await new Promise((resolve) => setTimeout(resolve, 5))
    let repeatDone = false
    void followUp.handle(payload()).then(() => { repeatDone = true })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(repeatDone).toBe(true)
    release()
    await first
  })

  it('writes nothing when the chat got the draft’s notice while the turn was collected', async () => {
    // Mutation: drop the check in `write` → a second notice.
    const notice: MessagePart = { kind: 'cinna_notice', text: '', notice: { kind: 'message_draft', draftId: 'd1', state: 'sent', title: 'Q3' } }
    let chatRef: MessagePart[][] = []
    const collectTask = vi.fn(async () => { chatRef.push([notice]); return reply() })
    const { deps, followUp, written, chat } = setup({ collectTask })
    chatRef = chat
    await followUp.handle(payload())
    expect(written).toEqual([])
    expect(deps.recordResult).not.toHaveBeenCalled()
  })

  it.each([
    ['no chat here is bound to the session', { boundChat: vi.fn(() => null) }, payload()],
    ['the profile’s core does not offer drafts', { draftsSupported: vi.fn(() => false) }, payload()],
    ['the profile is not the active one', { scopeFor: vi.fn(() => null) }, payload()],
    ['the draft is still pending', {}, payload({ status: 'pending' })],
    ['the draft has no session (the CLI)', {}, payload({ sessionId: null })]
  ])('does nothing when %s', async (_name, over, event) => {
    const { deps, followUp, written } = setup(over)
    await followUp.handle(event)
    expect(deps.adopt).not.toHaveBeenCalled()
    expect(written).toEqual([])
  })

  it('waits behind the chat’s running turn before it opens its own', async () => {
    let finish!: () => void
    const running = { completed: new Promise<void>((resolve) => { finish = resolve }) }
    const activeRun = vi.fn().mockReturnValueOnce(running).mockReturnValue(null)
    const { deps, followUp, written } = setup({ activeRun })
    const done = followUp.handle(payload())
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(deps.adopt).not.toHaveBeenCalled()
    finish()
    await done
    expect(deps.adopt).toHaveBeenCalledTimes(1)
    expect(written.map((row) => row.role)).toEqual(['system', 'assistant'])
  })

  it('gives up quietly on a chat that stays busy past the ceiling', async () => {
    const adopt = vi.fn(() => { throw new Error('This conversation already has a turn running.') })
    const { followUp, written } = setup({ adopt, timings: { pollMs: 1, maxWaitMs: 10, replyGraceMs: 0, replyPollMs: 1 } })
    await followUp.handle(payload())
    expect(adopt.mock.calls.length).toBeGreaterThan(1)
    expect(written).toEqual([])
  })

  it('keeps the decision in the chat from its own draft part when the agent cannot report the turn', async () => {
    const { deps, followUp, written } = setup({ collectTask: vi.fn(async () => ({ supported: false, reason: 'unreachable' }) as CollectedTask) })
    await followUp.handle(payload({ status: 'declined' }))
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ role: 'system', parts: [{ notice: { kind: 'message_draft', draftId: 'd1', state: 'declined', title: 'Q3' } }] })
    expect((written[0] as { content: string }).content).toMatch(/^\[Cinna\] The user declined your message "Q3"/)
    expect(deps.recordResult).not.toHaveBeenCalled()
  })
})
