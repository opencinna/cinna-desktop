import { beforeEach, describe, expect, it, vi } from 'vitest'

const reads = vi.hoisted(() => ({ run: vi.fn(), delegations: vi.fn(), task: vi.fn(), handover: vi.fn() }))
vi.mock('../db/jobs', () => ({ jobRunsRepo: { getByLocalChatId: reads.run } }))
vi.mock('../db/delegations', () => ({ delegationRepo: { listOpenForExecutorChat: reads.delegations } }))
vi.mock('../db/tasks', () => ({ taskRepo: { getByChatId: reads.task } }))
vi.mock('../db/handovers', () => ({ handoverRepo: { byTaskId: reads.handover } }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ warn: () => {} }) }))

const { stopSettlesOwnedWork } = await import('./chatOwnedWork')
const owned = (): boolean => stopSettlesOwnedWork('user-1', 'chat-1')

beforeEach(() => {
  reads.run.mockReset().mockReturnValue(undefined)
  reads.delegations.mockReset().mockReturnValue([])
  reads.task.mockReset().mockReturnValue({ id: 'task-1', dispatchAgentId: null })
  reads.handover.mockReset().mockReturnValue(undefined)
})

describe('stopSettlesOwnedWork', () => {
  it('is false for a chat with no task, or only its own', () => {
    expect(owned()).toBe(false)
    reads.task.mockReturnValue(undefined)
    expect(owned()).toBe(false)
  })

  it('is true for a live job run, not a finished one', () => {
    reads.run.mockReturnValue({ status: 'running' })
    expect(owned()).toBe(true)
    reads.run.mockReturnValue({ status: 'succeeded' })
    expect(owned()).toBe(false)
  })

  it('is true for an open delegation and for a task the queue started', () => {
    reads.delegations.mockReturnValue([{}])
    expect(owned()).toBe(true)
    reads.delegations.mockReturnValue([])
    reads.task.mockReturnValue({ id: 'task-1', dispatchAgentId: 'agent-a' })
    expect(owned()).toBe(true)
  })

  it('is true for a running handover, not a settled one', () => {
    reads.handover.mockReturnValue({ state: 'running' })
    expect(owned()).toBe(true)
    reads.handover.mockReturnValue({ state: 'done' })
    expect(owned()).toBe(false)
  })

  it('is true when the store cannot be read', () => {
    reads.run.mockImplementation(() => { throw new Error('locked') })
    expect(owned()).toBe(true)
  })
})
