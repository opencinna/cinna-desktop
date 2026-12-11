import { beforeEach, describe, expect, it, vi } from 'vitest'

/** What an agent's plugins need: which plugins are listed, each server's state, and what GitHub is asked. */

const at = vi.hoisted(() => ({
  plugins: [] as unknown[], standings: new Map<unknown, Map<string, unknown>>(), access: 'ok', kit: { rootId: 'r', dir: '/agent' } as unknown,
  vault: new Set<string>(), connections: {} as Record<string, unknown>, attempts: new Set<string>(),
  states: vi.fn(async (_user: string | null, repos: readonly unknown[]): Promise<unknown[]> => repos.map(() => ({ state: 'ready' }))),
  offAsked: [] as unknown[]
}))
vi.mock('../../logger/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('../../auth/scope', () => ({ getProfileScopeUserId: () => 'profile' }))
vi.mock('../../db/agentAddonOff', () => ({ pluginsOffFor: () => new Set(['off-plugin']) }))
vi.mock('../../kit/manifestIo', () => ({ manifestPath: (dir: string) => dir, readManifest: () => ({}) }))
vi.mock('../../mcp/manager', () => ({ mcpManager: { getConnection: (id: string) => at.connections[id], connecting: (id: string) => (at.attempts.has(id) ? Promise.resolve({}) : undefined) } }))
vi.mock('../../vault/isVaultAgent', () => ({ isVaultAgent: (id: string) => at.vault.has(id) }))
vi.mock('../catalogSkillService', () => ({ locateKit: () => at.kit, changeability: async () => at.access }))
vi.mock('../catalogSkillUpdates', () => ({ activeListing: () => null }))
vi.mock('../github/githubAuthService', () => ({ githubAuthService: { repoStates: at.states } }))
vi.mock('../marketplacePluginService', () => ({ marketplacePluginService: { serverStandings: async () => at.standings } }))
vi.mock('../pluginSkills', () => ({ cachedPlugins: (_manifest: unknown, off: unknown) => { at.offAsked.push(off); return at.plugins } }))
vi.mock('../pluginTree', () => ({ pluginTitleOf: () => 'Spec Writer' }))

const { pluginNeedsService } = await import('./pluginNeedsService')

const fixed = { role: 'specs', url: 'https://github.com/acme/specs', owner: null, access: 'write', description: 'Specs' }
const chosen = { role: 'product', url: null, owner: 'acme', access: 'read', description: null }
const plugin = (over: { pin?: Record<string, unknown>; tree?: unknown; repositories?: unknown[]; mcp?: unknown[] } = {}): unknown => ({
  pin: { name: 'spec-writer', entry_uuid: 'e-1', ...over.pin }, dir: '/cache/spec-writer',
  tree: 'tree' in over ? over.tree : { repositories: over.repositories ?? [], mcp: over.mcp ?? [] }
})
const standing = (status: Record<string, unknown>, connectorOff = false) => ({ status: { name: 'jira', transport: 'http', disabled: false, ...status }, connectorOff })
const jira = async (value: unknown): Promise<unknown> => {
  const one = plugin({ mcp: [{ server: 'jira', description: 'Tickets' }] })
  at.plugins = [one]
  at.standings = new Map([[one, new Map([['jira', value]])]])
  return (await pluginNeedsService.forAgent('user', 'agent'))[0].mcp[0]
}

beforeEach(() => {
  at.plugins = []; at.standings = new Map(); at.access = 'ok'; at.kit = { rootId: 'r', dir: '/agent' }
  at.vault.clear(); at.connections = {}; at.attempts.clear(); at.offAsked = []
  at.states.mockReset().mockImplementation(async (_user, repos) => repos.map(() => ({ state: 'ready' })))
})

describe('forAgent', () => {
  it('lists only delivered plugins that declare repositories or servers', async () => {
    at.plugins = [plugin({ pin: { name: 'not-here' }, tree: null }), plugin({ pin: { name: 'plain' } }), plugin({ repositories: [fixed, chosen] })]
    at.states.mockResolvedValue([{ state: 'needs_access', installUrl: 'https://github.com/x' }, { state: 'needs_choice' }])
    expect(await pluginNeedsService.forAgent('user', 'agent')).toEqual([{
      plugin: 'spec-writer', title: 'Spec Writer', entryUuid: 'e-1', canChoose: true, mcp: [],
      repositories: [
        { role: 'specs', declaredUrl: fixed.url, url: fixed.url, chosen: false, ownerHint: null, owner: 'acme', name: 'specs', access: 'write', description: 'Specs', state: 'needs_access', installUrl: 'https://github.com/x' },
        { role: 'product', declaredUrl: null, url: null, chosen: true, ownerHint: 'acme', owner: null, name: null, access: 'read', description: null, state: 'needs_choice' }
      ]
    }])
    expect(at.states).toHaveBeenCalledWith('profile', [{ url: fixed.url, access: 'write' }, { url: null, access: 'read' }])
    expect(at.offAsked).toEqual([new Set(['off-plugin'])])
  })

  it('reads the pin’s choice, and a malformed one as none', async () => {
    at.plugins = [plugin({ repositories: [chosen], pin: { repositories: { product: 'https://github.com/Acme/Shop.git', gone: 'x' } } })]
    expect((await pluginNeedsService.forAgent('user', 'agent'))[0].repositories[0]).toMatchObject({ url: 'https://github.com/Acme/Shop', owner: 'Acme', name: 'Shop' })
    for (const repositories of [['x'], 'x', null, { product: 5 }, { product: 'nope' }]) {
      at.plugins = [plugin({ repositories: [chosen], pin: { repositories } })]
      expect((await pluginNeedsService.forAgent('user', 'agent'))[0].repositories[0]).toMatchObject({ url: null, owner: null })
    }
  })

  it('is empty for a vault agent, a bare folder and an agent with nothing to list, without asking GitHub', async () => {
    at.plugins = [plugin({ repositories: [fixed] })]
    at.vault.add('agent')
    expect(await pluginNeedsService.forAgent('user', 'agent')).toEqual([])
    at.vault.clear()
    at.kit = { ok: false, code: 'not_kit_agent' }
    expect(await pluginNeedsService.forAgent('user', 'agent')).toEqual([])
    at.kit = { rootId: 'r', dir: '/agent' }
    at.plugins = [plugin()]
    expect(await pluginNeedsService.forAgent('user', 'agent')).toEqual([])
    expect(at.states).not.toHaveBeenCalled()
  })

  it('an agent shared to use only is not this person’s to choose for', async () => {
    at.plugins = [plugin({ repositories: [chosen] })]
    at.access = 'read_only'
    expect((await pluginNeedsService.forAgent('user', 'agent'))[0]).not.toHaveProperty('chooseUnknown')
    expect((await pluginNeedsService.forAgent('user', 'agent'))[0].canChoose).toBe(false)
  })

  it('an agent whose listing is not read yet is neither the person’s to choose for nor the owner’s', async () => {
    at.plugins = [plugin({ repositories: [chosen] })]
    at.access = 'access_unknown'
    expect((await pluginNeedsService.forAgent('user', 'agent'))[0]).toMatchObject({ canChoose: false, chooseUnknown: true })
    at.access = 'ok'
    expect((await pluginNeedsService.forAgent('user', 'agent'))[0]).not.toHaveProperty('chooseUnknown')
  })

  it('a connector that is connecting or waiting for its sign-in is not said to be ready', async () => {
    const base = { server: 'jira', description: 'Tickets', mcpProviderId: 'm1' }
    at.connections.m1 = { status: 'disconnected' }
    at.attempts.add('m1')
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toEqual({ ...base, state: 'ready', pending: true })
    at.attempts.clear()
    at.connections.m1 = { status: 'awaiting-auth' }
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toEqual({ ...base, state: 'ready', pending: true })
    at.connections.m1 = { status: 'connected' }
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toEqual({ ...base, state: 'ready' })
  })

  it('judges a server by its switch, the policy, its step, then its connection', async () => {
    const base = { server: 'jira', description: 'Tickets' }
    expect(await jira(undefined)).toEqual({ ...base, state: 'ready' })
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toEqual({ ...base, mcpProviderId: 'm1', state: 'ready' })
    expect(await jira(standing({ disabled: true, setup: 'env' }))).toMatchObject({ state: 'blocked', message: 'Turned off in this plugin.' })
    expect(await jira(standing({ blocked: 'No Node.js.', setup: 'env' }))).toMatchObject({ state: 'blocked', message: 'No Node.js.' })
    expect(await jira(standing({ setup: 'oauth' }, true))).toMatchObject({ state: 'blocked', message: 'Turned off for this agent.' })
    at.connections.m1 = { status: 'error', error: 'Connection refused' }
    for (const step of ['oauth', 'bearer', 'env', 'enable']) {
      expect(await jira(standing({ setup: step, mcpProviderId: 'm1' }))).toEqual({ ...base, mcpProviderId: 'm1', state: 'needs_sign_in', step })
    }
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toEqual({ ...base, mcpProviderId: 'm1', state: 'error', message: 'Connection refused' })
    at.connections.m1 = { status: 'error' }
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toMatchObject({ state: 'error', message: 'It could not connect.' })
    at.connections.m1 = { status: 'connected' }
    expect(await jira(standing({ mcpProviderId: 'm1' }))).toMatchObject({ state: 'ready' })
  })
})

describe('previewRepos', () => {
  it('reads what a renderer sent defensively, and answers in order', async () => {
    at.states.mockImplementation(async (_user, repos) => (repos as { url: string | null }[]).map((r) => ({ state: r.url === null ? 'needs_choice' : 'ready' })))
    expect(await pluginNeedsService.previewRepos('p', [{ url: 'https://github.com/a/b.git', access: 'write' }, { url: 'javascript:x' }, null, { url: null, access: 'read' }]))
      .toEqual([{ state: 'ready' }, { state: 'unknown' }, { state: 'unknown' }, { state: 'needs_choice' }])
    expect(at.states.mock.calls[0][1]).toMatchObject([{ url: 'https://github.com/a/b', access: 'write' }, { url: null, access: 'read' }, { url: null }, { url: null }])
    expect(await pluginNeedsService.previewRepos('p', 'x')).toEqual([])
    expect(await pluginNeedsService.previewRepos('p', Array.from({ length: 30 }, () => ({ url: null })))).toHaveLength(10)
  })
})
