import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CAPABILITIES_IPC } from '../../shared/capabilityDiscovery'

/**
 * The capability discovery adapter: the activation gate, the active profile's
 * scope, and only strings and the two remember values reaching the service,
 * whatever the renderer sends.
 */

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('./_wrap', () => ({ ipcHandle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn) } }))
const activation = vi.hoisted(() => ({ activated: true }))
vi.mock('../auth/activation', () => ({
  userActivation: { requireActivated: () => { if (!activation.activated) throw new Error('not activated') } }
}))
vi.mock('../auth/scope', () => ({ getProfileScopeUserId: () => 'p1', getSettingsScopeUserId: () => '__default__' }))
const service = vi.hoisted(() => ({
  list: vi.fn(() => []),
  install: vi.fn(async () => ({ ok: true })),
  dismiss: vi.fn(async () => ({ ok: true })),
  retry: vi.fn(async () => ({ ok: true })),
  skipSignin: vi.fn(async () => ({ ok: true })),
  signin: vi.fn(async () => ({ ok: true })),
  undo: vi.fn(async () => ({ ok: true })),
  act: vi.fn(async () => ({ ok: true })),
  switchToBuilding: vi.fn(async () => ({ ok: true })),
  buildingMode: vi.fn(() => true),
  trustedSources: vi.fn(() => []),
  revokeTrustedSource: vi.fn(() => ({ ok: true }))
}))
vi.mock('../services/capabilityDiscovery', () => ({ capabilityService: service }))

const { registerCapabilityDiscoveryHandlers } = await import('./capabilityDiscovery.ipc')
registerCapabilityDiscoveryHandlers()
const call = (channel: string, input?: unknown): unknown => handlers.get(channel)!({}, input)
const SCOPE = { profileUserId: 'p1', settingsUserId: '__default__' }

beforeEach(() => {
  vi.clearAllMocks()
  activation.activated = true
})

describe('capabilities IPC', () => {
  it('registers every channel the preload names except the two broadcasts', () => {
    const invoked = Object.entries(CAPABILITIES_IPC).filter(([key]) => key !== 'updated' && key !== 'buildingChanged').map(([, channel]) => channel)
    expect([...handlers.keys()].sort()).toEqual(invoked.sort())
  })

  it('passes the active scope and only strings', async () => {
    call(CAPABILITIES_IPC.list, { chatId: 'chat-1' })
    expect(service.list).toHaveBeenCalledWith(SCOPE, 'chat-1')
    await call(CAPABILITIES_IPC.install, { proposalId: { id: 1 }, rememberSource: 'everyone' })
    expect(service.install).toHaveBeenCalledWith(SCOPE, '', undefined)
    await call(CAPABILITIES_IPC.install, { proposalId: 'p-1', rememberSource: 'user' })
    expect(service.install).toHaveBeenLastCalledWith(SCOPE, 'p-1', 'user')
    await call(CAPABILITIES_IPC.signin, { proposalId: 'p-1', slot: 'skill:https://erp.example.com' })
    expect(service.signin).toHaveBeenCalledWith(SCOPE, 'p-1', 'skill:https://erp.example.com')
    await call(CAPABILITIES_IPC.switchToBuilding, null)
    expect(service.switchToBuilding).toHaveBeenCalledWith(SCOPE, '')
  })

  it('passes a card action only when it is one of the card actions', async () => {
    await call(CAPABILITIES_IPC.act, { proposalId: 'p-1', action: 'use_in_chat' })
    expect(service.act).toHaveBeenCalledWith(SCOPE, 'p-1', 'use_in_chat')
    for (const action of ['finish_setup', 'rm -rf', { open: true }, undefined]) {
      expect(await call(CAPABILITIES_IPC.act, { proposalId: 'p-1', action })).toMatchObject({ ok: false, code: 'action_not_available' })
    }
    expect(service.act).toHaveBeenCalledTimes(1)
  })

  it('refuses before activation', () => {
    activation.activated = false
    expect(() => call(CAPABILITIES_IPC.list, { chatId: 'chat-1' })).toThrow('not activated')
    expect(service.list).not.toHaveBeenCalled()
  })
})
