import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'

/**
 * The per-agent addon switches: which keys may be switched for which agent,
 * every refusal as data, and the estimate's routing. What "off" does is
 * tested with its owners (`agentMcpService`, `marketplacePluginService`).
 */

const state = vi.hoisted(() => ({
  database: null as TestDatabase | null,
  setOff: vi.fn(async (..._args: unknown[]) => ({ changed: true, starting: [] as string[] })),
  setAgentOff: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, starting: [] })),
  contextInputs: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  connected: new Set<string>(),
  tools: {} as Record<string, Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>>
}))
vi.mock('../db/client', () => ({ getDb: () => state.database!.db, getRawSqlite: () => state.database!.sqlite }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ info() {}, debug() {}, warn() {}, error() {} }) }))
vi.mock('./agentMcpService', () => ({ agentMcpService: { setOff: state.setOff },
  takesAddons: (ownerId: string, agentId: string) => agentRepo.listFolder(ownerId).some((row) => row.id === agentId)
}))
vi.mock('./marketplacePluginService', () => ({ marketplacePluginService: { setAgentOff: state.setAgentOff, contextInputs: state.contextInputs } }))
vi.mock('../mcp/manager', () => ({ mcpManager: {
  getConnection: (id: string) => (state.connected.has(id) ? { status: 'connected' } : undefined),
  getToolsForProviders: (ids: string[]) => ids.flatMap((id) => state.tools[id] ?? [])
} }))

const { agentAddonSwitches } = await import('./agentAddonSwitches')
const { agentRepo } = await import('../db/agents')
const { agentMcpRepo } = await import('../db/agentMcp')
const { agentAddonOffRepo } = await import('../db/agentAddonOff')

const OWNER = '__default__'
const meta = { entrypoint_prompt: null, example_prompts: [], session_mode: null, ui_color_preset: null, protocol_versions: [] }

function mcp(id: string, owner = OWNER): void {
  state.database!.raw.prepare("INSERT INTO mcp_providers (id,user_id,name,transport_type,enabled,created_at) VALUES (?,?,?,'stdio',1,1)").run(id, owner, id.toUpperCase())
}

beforeEach(() => {
  state.database = createTestDatabase()
  state.setOff.mockClear()
  state.setAgentOff.mockReset().mockResolvedValue({ ok: true, starting: [] })
  state.contextInputs.mockReset().mockResolvedValue([])
  state.connected = new Set()
  state.tools = {}
  agentRepo.replaceFolderIndex(OWNER, 'r1', [
    { id: 'folder:a', name: 'Alpha', description: null, localPath: '/w/a', launcher: 'claude', remoteMetadata: meta }
  ])
  mcp('mine'); mcp('plugins'); mcp('loose')
  agentMcpRepo.attach('folder:a', 'mine')
  agentMcpRepo.attach('folder:a', 'plugins', 'plugin')
})
afterEach(() => { state.database?.close(); state.database = null })

describe('agentAddonSwitches.set', () => {
  it('switches a connector the user attached through its owner, and hands back what started', async () => {
    state.setOff.mockResolvedValueOnce({ changed: true, starting: ['mine'] })
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'mcp:mine', false)).toEqual({ ok: true, starting: ['mine'] })
    expect(state.setOff).toHaveBeenCalledWith(OWNER, 'folder:a', 'mine', false)
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'mcp:mine', true)).toEqual({ ok: true })
  })

  it('refuses a connector a plugin attached: the plugin is the unit', async () => {
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'mcp:plugins', true)).toMatchObject({ ok: false, code: 'unsupported' })
    expect(state.setOff).not.toHaveBeenCalled()
  })

  it('refuses a connector the agent does not have, an agent that is not a folder agent here, and a malformed key, as data', async () => {
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'mcp:loose', true)).toMatchObject({ ok: false, code: 'not_found' })
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'mcp:nowhere', true)).toMatchObject({ ok: false, code: 'not_found' })
    expect(await agentAddonSwitches.set(OWNER, 'folder:zz', 'mcp:mine', true)).toMatchObject({ ok: false, code: 'not_found' })
    expect(await agentAddonSwitches.set('someone-else', 'folder:a', 'mcp:mine', true)).toMatchObject({ ok: false, code: 'not_found' })
    for (const key of ['mine', 'mcp:', 'skill:x', ':x']) {
      expect(await agentAddonSwitches.set(OWNER, 'folder:a', key, true)).toMatchObject({ ok: false, code: 'invalid_key' })
    }
    expect(state.setOff).not.toHaveBeenCalled()
    expect(state.setAgentOff).not.toHaveBeenCalled()
  })

  it('routes a plugin to its service, and reads a pin it does not have as not found', async () => {
    state.setAgentOff.mockResolvedValueOnce({ ok: true, starting: ['m9'] })
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'plugin:p', false)).toEqual({ ok: true, starting: ['m9'] })
    expect(state.setAgentOff).toHaveBeenCalledWith(OWNER, 'folder:a', 'p', false)
    state.setAgentOff.mockResolvedValueOnce({ ok: false, code: 'not_found', message: 'gone' })
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'plugin:q', true)).toMatchObject({ ok: false, code: 'not_found' })
    state.setAgentOff.mockResolvedValueOnce({ ok: false, code: 'not_kit_agent', message: 'bare' })
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'plugin:q', true)).toMatchObject({ ok: false, code: 'not_found' })
    state.setAgentOff.mockRejectedValueOnce(new Error('boom'))
    expect(await agentAddonSwitches.set(OWNER, 'folder:a', 'plugin:q', true)).toMatchObject({ ok: false, code: 'write_failed' })
  })
})

describe('agentAddonSwitches.list', () => {
  it('lists the agent’s keys, and nothing for an agent that is not a folder agent here', () => {
    agentAddonOffRepo.set('folder:a', 'plugin:p', true)
    expect(agentAddonSwitches.list(OWNER, 'folder:a')).toEqual({ ok: true, off: ['plugin:p'] })
    expect(agentAddonSwitches.list(OWNER, 'folder:zz')).toEqual({ ok: true, off: [] })
    expect(agentAddonSwitches.list('someone-else', 'folder:a')).toEqual({ ok: true, off: [] })
  })
})

describe('agentAddonSwitches.estimate', () => {
  it('estimates each plugin and each connector the user attached, never a plugin’s own connector', async () => {
    state.connected.add('mine')
    state.tools.mine = [{ name: 'search', description: 'x'.repeat(40), inputSchema: { type: 'object' } }]
    state.contextInputs.mockResolvedValueOnce([
      { name: 'p', input: { key: 'plugin:p', connectors: [], skills: [{ name: 'abcd', description: 'efgh' }] } },
      { name: 'gone', input: null }
    ])
    const { items } = await agentAddonSwitches.estimate(OWNER, 'folder:a')
    expect(items.map((item) => item.key)).toEqual(['plugin:p', 'plugin:gone', 'mcp:mine'])
    expect(items[0].tokens).toBe(2)
    expect(items[1].tokens).toBeNull()
    expect(items[2].tokens).toBeGreaterThan(10)
    expect(items[2].notConnected).toEqual([])
  })

  it('knows nothing of a connector that is not connected, and estimates nothing for another agent', async () => {
    const { items } = await agentAddonSwitches.estimate(OWNER, 'folder:a')
    expect(items).toEqual([{ key: 'mcp:mine', tokens: null, parts: { tools: null, skills: 0, commands: 0, agents: 0 }, notConnected: ['MINE'] }])
    expect(await agentAddonSwitches.estimate(OWNER, 'folder:zz')).toEqual({ ok: true, items: [] })
  })
})
