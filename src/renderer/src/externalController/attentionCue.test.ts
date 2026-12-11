import { describe, expect, it } from 'vitest'
import type { LiveSession } from '../../../shared/liveSessions'
import type { ChatRunResultStatus } from '../../../shared/chatRunResult'
import { observeAttention, type AttentionChat, type AttentionState } from './attentionCue'

const live = (chatId: string, over: Partial<LiveSession> = {}): LiveSession => ({
  chatId, since: 0, activity: 'work', waiting: false, ended: false, telemetry: null, ...over
})
const asking = (id = 'a'): LiveSession => live(id, { waiting: true, activity: 'input' })
const ended = (id = 'a'): LiveSession => live(id, { ended: true, activity: 'done' })
const chat = (id = 'a', runId?: string, status: ChatRunResultStatus = 'needs_input', hidden = false): AttentionChat => ({
  id, hiddenFromList: hidden, lastRunResult: runId ? { runId, status, unread: true } : null
})

/** Feeds the observations in order; answers which of them started a wait. */
function run(...steps: [LiveSession[], AttentionChat[], (string | null)?][]): boolean[] {
  let state: AttentionState | null = null
  return steps.map(([sessions, chats, openChatId = null]) => {
    const next = observeAttention(state, { live: { sessions, plan: null }, chats, openChatId })
    state = next.state
    return next.started
  })
}

describe('observeAttention', () => {
  it('cues when a live session turns waiting', () => {
    expect(run([[live('a')], [chat()]], [[asking()], [chat()]], [[asking()], [chat()]])).toEqual([false, true, false])
  })

  it('cues when a run ends asking, in the open chat too', () => {
    expect(run([[live('a')], [chat()], 'a'], [[ended()], [chat('a', 'r1')], 'a'])).toEqual([false, true])
  })

  it('cues a result already read', () => {
    const read = { id: 'a', lastRunResult: { runId: 'r1', status: 'needs_input' as const, unread: false } }
    expect(run([[], [chat()]], [[], [read]])).toEqual([false, true])
  })

  it('is silent about what already waits at the first look', () => {
    expect(
      run([[asking()], [chat('a'), chat('b', 'r1')]], [[asking()], [chat('a', 'r2'), chat('b', 'r1')]], [[], [chat('b', 'r1')]])
    ).toEqual([false, false, false])
  })

  it('keeps one wait across waiting, the hold, absence and the result', () => {
    expect(
      run(
        [[live('a')], [chat('a', 'r0', 'completed')]],
        [[asking()], [chat('a', 'r0', 'completed')]],
        [[ended()], [chat('a', 'r0', 'completed')]],
        [[], [chat('a', 'r0', 'completed')]],
        [[], [chat('a', 'r1')]]
      )
    ).toEqual([false, true, false, false, false])
  })

  it('keeps one wait when the result comes before the live session says it waits', () => {
    expect(
      run([[live('a')], [chat()]], [[live('a')], [chat('a', 'r1')]], [[asking()], [chat('a', 'r1')]], [[ended()], [chat('a', 'r1')]])
    ).toEqual([false, true, false, false])
  })

  it('cues again for a new question after an answer', () => {
    expect(
      run([[live('a')], [chat()]], [[asking()], [chat()]], [[live('a')], [chat()]], [[asking()], [chat()]])
    ).toEqual([false, true, false, true])
    // Answered with the next message, the run in between never seen.
    expect(run([[], [chat()]], [[], [chat('a', 'r1')]], [[], [chat('a', 'r2')]])).toEqual([false, true, true])
    expect(run([[], [chat()]], [[], [chat('a', 'r1')]], [[live('a')], [chat('a', 'r1')]], [[], [chat('a', 'r2')]])).toEqual(
      [false, true, false, true]
    )
  })

  it('ends a wait whose run was stopped', () => {
    expect(
      run([[live('a')], [chat()]], [[asking()], [chat()]], [[], [chat('a', 'r1', 'canceled')]], [[], [chat('a', 'r2')]])
    ).toEqual([false, true, false, true])
  })

  it('is silent on opening a chat and on reading the list again', () => {
    expect(
      run([[], [chat('a', 'r1')]], [[], [chat('a', 'r1')], 'a'], [[], [chat('a', 'r1')], 'a'], [[], [chat('a', 'r1', 'needs_input', true)], 'a'])
    ).toEqual([false, false, false, false])
  })

  it('leaves out a chat kept out of the list unless it is open', () => {
    expect(run([[], []], [[], [chat('a', 'r1', 'needs_input', true)]], [[], [chat('a', 'r1', 'needs_input', true)], 'a'])).toEqual(
      [false, false, false]
    )
    expect(run([[], []], [[], [chat('a', 'r1', 'needs_input', true)], 'a'])).toEqual([false, true])
  })

  it('has no limit on how many sessions it follows', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `c${i}`)
    const working = ids.map((id) => live(id))
    expect(run([working, ids.map((id) => chat(id))], [[...working.slice(0, 19), asking('c19')], ids.map((id) => chat(id))])).toEqual([false, true])
  })
})
