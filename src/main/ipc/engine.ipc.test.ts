import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A runtime Path saved in Settings → Local Development takes effect when it is
 * saved, for every runtime: until something re-resolves, the status row, the
 * Path field's failure line and readiness go on describing the old binary.
 */

const saved = vi.hoisted(() => new Map<string, () => void>())
const services = vi.hoisted(() => {
  const make = () => ({ refresh: vi.fn(async () => ({ state: 'unresolved' })), onChange: vi.fn(), peek: vi.fn(), state: vi.fn() })
  return { engine: make(), codex: make(), claude: make(), antigravity: make() }
})
const probes = vi.hoisted(() => ({ codex: { invalidate: vi.fn() }, claude: { invalidate: vi.fn() }, antigravity: { invalidate: vi.fn() } }))

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('./_wrap', () => ({ ipcHandle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler) } }))
vi.mock('../services/appSettingsService', () => ({
  appSettingsService: {
    onSaved: (key: string, listener: () => void) => {
      saved.set(key, listener)
      return () => saved.delete(key)
    }
  }
}))
vi.mock('../engine/engineBinaryService', () => ({
  engineBinaryService: services.engine,
  codexBinaryService: services.codex,
  claudeBinaryService: services.claude,
  antigravityBinaryService: services.antigravity
}))
vi.mock('../agents/drivers', () => ({ codexAuthProbe: probes.codex, claudeAuthProbe: probes.claude, antigravityAuthProbe: probes.antigravity }))
vi.mock('../index', () => ({ getMainWindow: () => null }))
vi.mock('../auth/scope', () => ({ getProfileScopeUserId: () => 'user', getSettingsScopeUserId: () => 'settings' }))
const getForPage = vi.hoisted(() => vi.fn((): unknown => ({ vault: { vaultId: 'v1' } })))
vi.mock('../services/localAgents/localAgentService', () => ({ localAgentService: { getForPage } }))
vi.mock('../auth/activation', () => ({ userActivation: { requireActivated: vi.fn() } }))
vi.mock('../services/runtimeModelCatalog', () => ({ getRuntimeModelCatalog: vi.fn(), getVaultRuntimeModelCatalog: vi.fn(), refreshRuntimeModelCatalog: vi.fn() }))
vi.mock('../services/localAgents/defaultEngineService', () => ({ defaultEngineService: { resolved: vi.fn() } }))

const { registerEngineHandlers } = await import('./engine.ipc')
registerEngineHandlers()

describe('engine:model-catalog for a vault agent', () => {
  it('finds the agent in the settings scope and reads the profile’s list', async () => {
    // Mutation: look the agent up with the profile id and every signed-in profile's read is rejected.
    const { getVaultRuntimeModelCatalog } = await import('../services/runtimeModelCatalog')
    const handler = handlers.get('engine:model-catalog')!
    handler({}, 'antigravity', 'folder:v')
    expect(getForPage).toHaveBeenCalledWith('settings', 'folder:v')
    expect(getVaultRuntimeModelCatalog).toHaveBeenCalledWith('user', 'antigravity', 'v1')
    getForPage.mockReturnValueOnce({})
    expect(() => handler({}, 'antigravity', 'folder:host')).toThrow('This agent is not in a vault')
  })
})

describe('saving a runtime path', () => {
  beforeEach(() => {
    for (const service of Object.values(services)) service.refresh.mockClear()
  })

  it.each([
    ['localAgentsEnginePath', 'engine'],
    ['localAgentsCodexPath', 'codex'],
    ['localAgentsClaudePath', 'claude'],
    ['localAgentsAntigravityPath', 'antigravity']
  ] as const)('%s re-resolves that runtime, and only that one', (key, which) => {
    saved.get(key)!()
    for (const [name, service] of Object.entries(services)) {
      expect(service.refresh).toHaveBeenCalledTimes(name === which ? 1 : 0)
    }
  })
})

describe('saving the Antigravity path', () => {
  it('drops the cached Antigravity login answer, and no other', () => {
    for (const probe of Object.values(probes)) probe.invalidate.mockClear()
    saved.get('localAgentsAntigravityPath')!()
    expect(probes.antigravity.invalidate).toHaveBeenCalledTimes(1)
    expect(probes.codex.invalidate).not.toHaveBeenCalled()
    expect(probes.claude.invalidate).not.toHaveBeenCalled()
  })
})
