import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What a running turn was started on and whether it waits for the agent's
 * process, as the running-sessions answer carries it.
 */

const publishEvent = vi.hoisted(() => vi.fn())
vi.mock('../host/events', () => ({ publishEvent }))
const recordRun = vi.hoisted(() => vi.fn())
vi.mock('../db/agents', () => ({ agentSessionRepo: { recordRun } }))
vi.mock('../auth/chatScope', () => ({ visibleChat: (_profile: string, id: string) => ({ id, title: `Chat ${id}`, agentId: 'a', deletedAt: null }) }))

const { agentTurnRegistry, WAIT_SHOWN_AFTER_MS } = await import('./agentTurnRegistry')
const { activeAgentSessions } = await import('./activeAgentSessions')
const { activeRunsByChat, runClosed, runOpened } = await import('./runExecutionState')

const begin = (chatId: string, over: { followUp?: boolean; model?: string | null } = {}) => {
  activeRunsByChat.set(chatId, { id: chatId, agentId: 'a' } as never)
  runOpened(chatId)
  return agentTurnRegistry.begin({ agent: { id: 'a' } as never, chatId, engine: 'codex', model: 'm', followUp: false, ...over })
}
const waitingOf = (chatId: string) => activeAgentSessions('p').find((session) => session.chatId === chatId)?.waiting

beforeEach(() => { vi.useFakeTimers(); publishEvent.mockClear(); recordRun.mockReset() })
afterEach(() => {
  for (const chatId of [...activeRunsByChat.keys()]) { activeRunsByChat.delete(chatId); runClosed(chatId) }
  vi.useRealTimers()
})

describe('agentTurnRegistry', () => {
  it('records at the prompt, once, and never for a follow-up, which runs on its session’s plan', () => {
    const turn = begin('r1')
    expect(agentTurnRegistry.runningOn('r1', 'a')).toBeNull()
    expect(recordRun).not.toHaveBeenCalled()
    const plannedAt = Date.now()
    vi.advanceTimersByTime(10)
    turn.sent(); turn.sent()
    expect(recordRun.mock.calls).toEqual([[{ chatId: 'r1', agentId: 'a', engine: 'codex', model: 'm' }]])
    expect(agentTurnRegistry.runningOn('r1', 'a')).toEqual({ engine: 'codex', model: 'm', plannedAt })
    turn.end()
    expect(agentTurnRegistry.runningOn('r1', 'a')).toBeNull()
    vi.advanceTimersByTime(60_000)
    const followUp = begin('r1', { followUp: true })
    expect(agentTurnRegistry.runningOn('r1', 'a')).toMatchObject({ plannedAt })
    followUp.sent(); followUp.end()
    expect(recordRun).toHaveBeenCalledTimes(1)
  })

  it('a record that cannot be written does not reach the turn', () => {
    recordRun.mockImplementation(() => { throw new Error('locked') })
    const turn = begin('r2')
    expect(() => turn.sent()).not.toThrow()
    turn.end()
  })

  it('shows a wait only once it lasts, naming a chat past its own wait, and clears it', () => {
    const old = begin('old'); old.sent()
    vi.advanceTimersByTime(1)
    const beside = begin('beside'); beside.waiting('changed')
    vi.advanceTimersByTime(1)
    const turn = begin('new'); turn.waiting('changed')
    publishEvent.mockClear()
    vi.advanceTimersByTime(WAIT_SHOWN_AFTER_MS - 1)
    expect(waitingOf('new')).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(publishEvent).toHaveBeenCalledWith('agentSessions:changed', { chatId: 'new' })
    // `beside` is newer than `old`, and waiting too: never what Open goes to.
    expect(waitingOf('new')).toEqual({ reason: 'changed', on: { chatId: 'old', title: 'Chat old' } })
    expect(waitingOf('beside')).toMatchObject({ on: { chatId: 'old' } })
    expect(waitingOf('old')).toBeUndefined()
    publishEvent.mockClear()
    turn.waiting(null)
    expect(publishEvent).toHaveBeenCalledTimes(1)
    expect(waitingOf('new')).toBeUndefined()
    // A Stop: the driver only ends the turn.
    beside.end()
    expect(waitingOf('beside')).toBeUndefined()
    old.end(); turn.end()
  })

  it('names no chat when none holds the process, and nothing at all for a quick swap', () => {
    const turn = begin('alone'); turn.waiting('restart')
    vi.advanceTimersByTime(WAIT_SHOWN_AFTER_MS)
    expect(waitingOf('alone')).toEqual({ reason: 'restart', on: null })
    turn.end()
    const quick = begin('quick')
    publishEvent.mockClear()
    quick.waiting('changed'); quick.waiting(null)
    vi.advanceTimersByTime(5_000)
    expect(publishEvent).not.toHaveBeenCalled()
    quick.end()
  })
})
