import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Which background work counts, whose answer it is, and when the windows are told. */

const world = vi.hoisted(() => ({ row: {} as Record<string, unknown> | null }))
const nextTurnRestarts = vi.hoisted(() => vi.fn(async () => true))
const publishEvent = vi.hoisted(() => vi.fn())
const findAgent = vi.hoisted(() => vi.fn())
vi.mock('../agents/drivers', () => ({ acpDriver: { nextTurnRestarts } }))
vi.mock('../host/events', () => ({ publishEvent }))
vi.mock('./agentService', () => ({ agentService: { findAgent } }))
vi.mock('./chatConductorService', () => ({ isChatConductor: (row: { conductor?: boolean }) => row.conductor === true }))

const { hasBackgroundWork, installBackgroundWorkWatch, nextMessageStopsWork } = await import('./agentBackgroundWork')
const { sessionActivityHub: hub } = await import('./sessionActivityHub')
const { activeRunsByChat, runClosed, runOpened } = await import('./runExecutionState')
const { AGENT_SESSIONS_CHANGED_CHANNEL } = await import('../../shared/agentSessions')

const SCOPE = { profileUserId: 'u', settingsUserId: '__default__' }
const start = (chatId: string, kind: 'background' | 'subagent' | 'command', id: string = kind): void => hub.report(chatId, 'a', { type: 'upsert', id, kind, title: id })
const end = (chatId: string, id: string): void => hub.report(chatId, 'a', { type: 'end', id, state: 'completed' })
const open = (chatId: string): void => { activeRunsByChat.set(chatId, {} as never); runOpened(chatId) }
const close = (chatId: string): void => { activeRunsByChat.delete(chatId); runClosed(chatId, 'a') }
const stops = (chatId: string | null = 'c-1'): Promise<boolean> => nextMessageStopsWork(SCOPE, 'a', chatId)

beforeEach(() => {
  hub.clear('c-1'); hub.clear('c-2')
  activeRunsByChat.clear()
  vi.clearAllMocks()
  nextTurnRestarts.mockImplementation(async () => true)
  world.row = { id: 'a', source: 'folder', driverConfig: {} }
  findAgent.mockImplementation(() => world.row && { row: world.row, userId: '__default__' })
})

describe('the work that counts', () => {
  it('is a background task in any chat, never the user’s own command', () => {
    start('c-2', 'command')
    expect(hasBackgroundWork('a')).toBe(false)
    open('c-2')
    start('c-2', 'background')
    expect(hasBackgroundWork('a')).toBe(true)
    expect(hasBackgroundWork('b')).toBe(false)
    end('c-2', 'background')
    expect(hasBackgroundWork('a')).toBe(false)
  })

  it('is a subagent only once the turn of its chat is over', () => {
    open('c-2')
    start('c-2', 'subagent')
    expect(hasBackgroundWork('a')).toBe(false)
    open('c-1'); close('c-2')
    expect(hasBackgroundWork('a')).toBe(true)
  })
})

describe('nextMessageStopsWork', () => {
  it('asks the driver only when there is work, for another chat’s and on the new-chat screen too', async () => {
    expect(await stops()).toBe(false)
    expect(findAgent).not.toHaveBeenCalled()
    start('c-2', 'background')
    expect(await stops()).toBe(true)
    expect(await stops(null)).toBe(true)
    expect(findAgent).toHaveBeenCalledWith('__default__', 'u', 'a')
    expect(nextTurnRestarts).toHaveBeenCalledWith('__default__', world.row)
    nextTurnRestarts.mockImplementation(async () => false)
    expect(await stops()).toBe(false)
  })

  it('is no while a turn runs in the chat, and when the work ends while the driver answers', async () => {
    start('c-1', 'background')
    open('c-1')
    expect(await stops()).toBe(false)
    expect(await stops('c-2')).toBe(true)
    close('c-1')
    nextTurnRestarts.mockImplementation(async () => { end('c-1', 'background'); return true })
    expect(await stops()).toBe(false)
  })

  // A remote or custom agent is the driver's to refuse: its runtime is not a folder.
  it('is never about an unknown, conductor or development agent', async () => {
    start('c-1', 'background')
    for (const row of [null, { source: 'folder', conductor: true }, { source: 'local', driver: 'acp', driverConfig: { developmentProfileId: 'p' } }]) {
      world.row = row
      expect(await stops()).toBe(false)
    }
    expect(nextTurnRestarts).not.toHaveBeenCalled()
  })
})

describe('the watch', () => {
  const told = (): number => publishEvent.mock.calls.filter(([channel]) => channel === AGENT_SESSIONS_CHANGED_CHANNEL).length

  it('tells the windows of a flip, not of progress, a second task or a removal that changes nothing', () => {
    const off = installBackgroundWorkWatch()
    start('c-1', 'background', 'one')
    expect(told()).toBe(1)
    hub.report('c-1', 'a', { type: 'upsert', id: 'one', kind: 'background', detail: '50%' })
    start('c-2', 'background', 'two')
    end('c-1', 'one')
    expect(told()).toBe(1)
    // A deleted chat takes its items with it: the snapshot names no agent.
    hub.clear('c-2')
    expect(told()).toBe(2)
    off()
    start('c-1', 'background', 'three')
    expect(told()).toBe(2)
  })

  it('tells of the end of a subagent that began to count when its turn closed', () => {
    const off = installBackgroundWorkWatch()
    open('c-1')
    start('c-1', 'subagent')
    expect(told()).toBe(0)
    close('c-1')
    expect(told()).toBe(1)
    end('c-1', 'subagent')
    expect(told()).toBe(2)
    off()
  })
})
