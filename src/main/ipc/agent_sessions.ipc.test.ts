import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'

/**
 * `agentSessions:active` is an adapter: the active profile's running sessions,
 * and "no profile yet" as data rather than a thrown error.
 */

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('./_wrap', () => ({
  ipcHandle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler) }
}))
const activated = vi.hoisted(() => ({ value: true }))
vi.mock('../auth/activation', () => ({ userActivation: { isActivated: () => activated.value } }))
vi.mock('../auth/scope', () => ({ getProfileScopeUserId: () => 'profile-1', getSettingsScopeUserId: () => '__default__' }))
const activeAgentSessions = vi.hoisted(() => vi.fn(() => [{ agentId: 'agent-a', chatId: 'c-1', title: 'Reconcile August' }]))
const chatLastRun = vi.hoisted(() => vi.fn(async () => ({ running: false, lastRun: null })))
vi.mock('../services/agentRunModels', () => ({ describeActiveSessions: activeAgentSessions, chatLastRun }))
const nextMessageStopsWork = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../services/agentBackgroundWork', () => ({ nextMessageStopsWork }))

const { registerAgentSessionHandlers } = await import('./agent_sessions.ipc')

function invoke(): Promise<unknown> {
  return (handlers.get('agentSessions:active') as (event: IpcMainInvokeEvent) => Promise<unknown>)({} as IpcMainInvokeEvent)
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  activated.value = true
  registerAgentSessionHandlers()
})

describe('agentSessions:active', () => {
  it('answers with the active profile’s running sessions', async () => {
    await expect(invoke()).resolves.toEqual({ ok: true, sessions: [{ agentId: 'agent-a', chatId: 'c-1', title: 'Reconcile August' }] })
    expect(activeAgentSessions).toHaveBeenCalledWith({ profileUserId: 'profile-1', settingsUserId: '__default__' })
  })

  it('answers before activation as data, reading nothing', async () => {
    activated.value = false
    await expect(invoke()).resolves.toMatchObject({ ok: false, code: 'not_activated' })
    expect(activeAgentSessions).not.toHaveBeenCalled()
  })
})

describe('agentSessions:last-run', () => {
  const lastRun = (...args: unknown[]): Promise<unknown> => (handlers.get('agentSessions:last-run') as (...args: unknown[]) => Promise<unknown>)({}, ...args)

  it('answers as data: the service’s, nothing for a malformed call, and "not yet" before activation', async () => {
    await expect(lastRun('c-1', 'agent-a')).resolves.toEqual({ ok: true, running: false, lastRun: null })
    expect(chatLastRun).toHaveBeenCalledWith({ profileUserId: 'profile-1', settingsUserId: '__default__' }, 'c-1', 'agent-a')
    chatLastRun.mockClear()
    await expect(lastRun({}, null)).resolves.toEqual({ ok: true, running: false, lastRun: null })
    activated.value = false
    await expect(lastRun('c-1', 'agent-a')).resolves.toMatchObject({ ok: false, code: 'not_activated' })
    expect(chatLastRun).not.toHaveBeenCalled()
  })
})

describe('agentSessions:background-work', () => {
  const ask = (...args: unknown[]): Promise<unknown> => (handlers.get('agentSessions:background-work') as (...args: unknown[]) => Promise<unknown>)({}, ...args)

  it('answers one boolean as data, for an open chat or a new one, and "not yet" before activation', async () => {
    const scope = { profileUserId: 'profile-1', settingsUserId: '__default__' }
    await expect(ask('agent-a', 'c-1')).resolves.toEqual({ ok: true, stops: true })
    await ask('agent-a', null)
    expect(nextMessageStopsWork.mock.calls).toEqual([[scope, 'agent-a', 'c-1'], [scope, 'agent-a', null]])
    nextMessageStopsWork.mockClear()
    await expect(ask({}, 'c-1')).resolves.toEqual({ ok: true, stops: false })
    activated.value = false
    await expect(ask('agent-a', 'c-1')).resolves.toMatchObject({ ok: false, code: 'not_activated' })
    expect(nextMessageStopsWork).not.toHaveBeenCalled()
  })
})
