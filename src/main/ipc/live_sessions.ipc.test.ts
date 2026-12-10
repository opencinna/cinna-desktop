import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_LIVE_SESSIONS, LIVE_SESSIONS_CHANGED_CHANNEL } from '../../shared/liveSessions'

/** Live sessions leave main only for the activated profile and only while the experimental API is on. */

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('./_wrap', () => ({ ipcHandle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler) } }))
const state = vi.hoisted(() => ({ on: true, activated: true, profile: 'p1', fire: () => {}, send: vi.fn(), snapshot: vi.fn(), refreshPlan: vi.fn(async () => {}) }))
vi.mock('../db/appSettings', () => ({ appSettingsRepo: { get: (key: string) => key === 'experimentalControllerApi' && state.on } }))
vi.mock('../auth/activation', () => ({ userActivation: {
  isActivated: () => state.activated,
  requireActivated: () => { if (!state.activated) throw new Error('Session not activated') }
} }))
vi.mock('../auth/scope', () => ({ getProfileScopeUserId: () => state.profile }))
vi.mock('../index', () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: state.send } }) }))
vi.mock('../services/liveSessionsService', () => ({ liveSessionsService: {
  onChange: (listener: () => void) => { state.fire = listener }, snapshot: state.snapshot, refreshPlan: state.refreshPlan
} }))

const { registerLiveSessionsHandlers } = await import('./live_sessions.ipc')
const invoke = (channel: string): unknown => handlers.get(channel)!({})
const busy = (chatId: string) => ({ sessions: [{ chatId }], plan: null })

beforeEach(() => {
  Object.assign(state, { on: true, activated: true, profile: 'p1' })
  vi.clearAllMocks()
  state.snapshot.mockImplementation((userId: string) => busy(`of-${userId}`))
  registerLiveSessionsHandlers()
})

describe('live sessions over IPC', () => {
  it('answers and pushes the active profile’s snapshot, the same one once', async () => {
    expect(invoke('liveSessions:get')).toEqual(busy('of-p1'))
    state.fire()
    state.fire()
    expect(state.send.mock.calls).toEqual([[LIVE_SESSIONS_CHANGED_CHANNEL, busy('of-p1')]])
    state.profile = 'p2'
    state.fire()
    expect(state.send).toHaveBeenLastCalledWith(LIVE_SESSIONS_CHANGED_CHANNEL, busy('of-p2'))
    await invoke('liveSessions:refreshPlan')
    expect(state.refreshPlan).toHaveBeenCalledWith('p2')
  })

  it('reads, asks and sends nothing while the API is off', async () => {
    state.on = false
    state.fire()
    expect(invoke('liveSessions:get')).toEqual(EMPTY_LIVE_SESSIONS)
    await invoke('liveSessions:refreshPlan')
    expect(state.send).not.toHaveBeenCalled()
    expect(state.snapshot).not.toHaveBeenCalled()
    expect(state.refreshPlan).not.toHaveBeenCalled()
    // Back on: the state is sent again.
    state.on = true
    state.fire()
    expect(state.send).toHaveBeenCalledTimes(1)
  })

  it('requires an activated session, and pushes nothing without one', async () => {
    state.activated = false
    expect(() => invoke('liveSessions:get')).toThrow('Session not activated')
    await expect(invoke('liveSessions:refreshPlan')).rejects.toThrow('Session not activated')
    state.fire()
    expect(state.send).not.toHaveBeenCalled()
  })
})
