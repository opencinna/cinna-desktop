import { describe, expect, it, vi } from 'vitest'

/**
 * A pinned plugin's MCP servers as managed Cinna providers: one row per
 * snapshot, created and attached on sync, shared by two agents on the same
 * snapshot and separate for agents on different ones; a server turned off or
 * blocked is detached and kept (with the user's values), a row is deleted
 * only once no pin references its snapshot — and a connector the user
 * attached by hand is never touched. The user's values are encrypted apart
 * from the plugin's own env. Over an in-memory provider table and link table.
 */

vi.mock('../host/runtimeHost', () => ({
  runtimeHost: { getPath: () => '/ud', keystore: { isEncryptionAvailable: () => false } }
}))

const { createPluginMcpProviders, managedRowSpec, planSharedMerge, pluginServerRow, sharedKeyOfSpec } = await import('./pluginMcpProviders')
const { encryptManagedSecrets, managedSecrets, missingManagedEnv } = await import('../mcp/managed')
import type { PluginMcpDeps, PluginServers } from './pluginMcpProviders'
import type { McpProviderRow, UpsertInput } from '../db/mcpProviders'
import type { PluginMcpServerSpec } from './pluginTree'

const USER = '__default__'
const ENTRY = '3c9a7e21-5b4d-4f60-8e12-7a9b0c1d2e3f'
const SHA1 = '1'.repeat(64)
const SHA2 = '2'.repeat(64)
const UV = { uvBin: '/ud/localdev/uv-0.12.10/uv', uvxBin: '/ud/localdev/uv-0.12.10/uvx' }

function spec(over: Partial<PluginMcpServerSpec> = {}): PluginMcpServerSpec {
  return { name: 'carbone', transport: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'], env: {}, url: null, headers: {}, ...over }
}

function pin(over: Partial<PluginServers> = {}): PluginServers {
  return { entryUuid: ENTRY, sha: SHA1, dir: '/cache/v1/carbone', servers: [spec()], disabled: [], ...over }
}

function world() {
  const rows: McpProviderRow[] = []
  const links: Array<{ agentId: string; id: string }> = []
  /** `agentId|id` of the links a plugin's sync made (`attached_by 'plugin'`). */
  const byPlugin = new Set<string>()
  /** `entry/sha` keys some agent's pin names. */
  const pinned = new Set<string>()
  /** Server keys some pin declares (enabled, off or blocked); null: the pins cannot be read. */
  const declared: { keys: Set<string> | null } = { keys: new Set() }
  let next = 1
  const deps: PluginMcpDeps = {
    rows: () => rows,
    upsert: vi.fn((userId: string, input: UpsertInput) => {
      const existing = input.id ? rows.find((row) => row.id === input.id) : undefined
      const row = {
        ...(existing ?? {
          id: `m${next++}`,
          userId,
          createdAt: new Date(next),
          managedBy: input.managedBy ?? null,
          registryRef: null,
          authTokensEncrypted: null,
          clientInfo: null,
          oauthDiscoveryState: null,
          configRevision: 0,
          bearerTokenEncrypted: null,
          envSecretEncrypted: null,
          managedSpec: null,
          createdBySync: false,
          authType: 'oauth'
        }),
        name: input.name,
        transportType: input.transportType,
        command: input.command ?? null,
        args: input.args ?? null,
        url: input.url ?? null,
        env: input.env ?? null,
        enabled: input.enabled ?? true,
        ...(input.authType !== undefined ? { authType: input.authType } : {}),
        ...(input.managedSpec !== undefined ? { managedSpec: input.managedSpec } : {}),
        ...(input.envSecretEncrypted !== undefined ? { envSecretEncrypted: input.envSecretEncrypted } : {}),
        ...(input.bearerTokenEncrypted !== undefined ? { bearerTokenEncrypted: input.bearerTokenEncrypted } : {})
      } as McpProviderRow
      if (existing) rows.splice(rows.indexOf(existing), 1, row)
      else rows.push(row)
      return { id: row.id, created: !existing, row }
    }),
    remove: vi.fn(async (_userId: string, id: string) => {
      const at = rows.findIndex((row) => row.id === id)
      if (at >= 0) rows.splice(at, 1)
    }),
    disconnect: vi.fn(async () => undefined),
    attached: (_userId, agentId) => links.filter((link) => link.agentId === agentId).map((link) => link.id),
    attach: (_userId, agentId, id) => {
      if (links.some((link) => link.agentId === agentId && link.id === id)) return
      links.push({ agentId, id })
      byPlugin.add(`${agentId}|${id}`)
    },
    detach: (_userId, agentId, id) => {
      const at = links.findIndex((link) => link.agentId === agentId && link.id === id)
      if (at >= 0) links.splice(at, 1)
      byPlugin.delete(`${agentId}|${id}`)
    },
    attachedByPlugin: (agentId, id) => byPlugin.has(`${agentId}|${id}`),
    // As mcpProviderRepo.absorb: links move as a plugin's (kept when there), the sign-in only to a target with none.
    absorb: vi.fn((_userId: string, from: string, into: string) => {
      const source = rows.find((row) => row.id === from)
      const target = rows.find((row) => row.id === into)
      if (!source || !target) return false
      for (const link of links.filter((l) => l.id === from)) {
        if (links.some((l) => l.agentId === link.agentId && l.id === into)) continue
        links.push({ agentId: link.agentId, id: into })
        byPlugin.add(`${link.agentId}|${into}`)
      }
      for (let at = links.length - 1; at >= 0; at--) if (links[at].id === from) links.splice(at, 1)
      if (!target.authTokensEncrypted && source.authTokensEncrypted) {
        Object.assign(target, { authTokensEncrypted: source.authTokensEncrypted, clientInfo: source.clientInfo, oauthDiscoveryState: source.oauthDiscoveryState })
      }
      rows.splice(rows.indexOf(source), 1)
      return true
    }),
    agentsUsing: (id) => links.filter((link) => link.id === id).map((link) => link.agentId),
    referenced: vi.fn(() => pinned),
    declaredServers: vi.fn(() => declared.keys),
    uv: () => UV
  }
  /** The user types `values` into row `id` (what mcpService does on a Save). */
  const type = async (id: string, values: Record<string, string>): Promise<void> => {
    const row = rows.find((candidate) => candidate.id === id)!
    row.envSecretEncrypted = await encryptManagedSecrets({ ...(await managedSecrets(row)), ...values })
  }
  /** The user attaches `id` (the directory, the picker): a link the plugin made becomes the user's. */
  const userAttach = (agentId: string, id: string): void => {
    if (!links.some((link) => link.agentId === agentId && link.id === id)) links.push({ agentId, id })
    byPlugin.delete(`${agentId}|${id}`)
  }
  return { rows, links, pinned, declared, byPlugin, deps, type, userAttach, managed: createPluginMcpProviders(deps) }
}

const noBlock = (): string | null => null
const NO_NODE = 'Needs Node.js — install it from nodejs.org'

describe('managedRowSpec', () => {
  it('fills the plugin root, keeps the plugin’s env as written and makes every ${VAR} a slot of the user’s', () => {
    const wanted = managedRowSpec(
      spec({ args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs', '--key', '${API_KEY}'], env: { API_KEY: '${API_KEY}', MODE: 'fast', AUTH: 'Bearer ${TOKEN}', DATA: '${CLAUDE_PLUGIN_ROOT}/data' } }),
      '/cache/carbone',
      UV
    )
    expect(wanted).toEqual({
      transportType: 'stdio',
      command: 'node',
      args: ['/cache/carbone/server.mjs', '--key', '${API_KEY}'],
      url: null,
      // The user's values are never in here: they are encrypted apart.
      env: { API_KEY: '${API_KEY}', MODE: 'fast', AUTH: 'Bearer ${TOKEN}', DATA: '/cache/carbone/data' },
      managedSpec: { root: '/cache/carbone', slots: ['API_KEY', 'TOKEN'] }
    })
  })

  it('a literal value — even an empty one — is the plugin’s, never a value the user must give', () => {
    const wanted = managedRowSpec(spec({ env: { DEBUG: '', MODE: 'fast' } }), '/c', UV)
    expect(wanted.managedSpec.slots).toEqual([])
    expect(wanted.env).toEqual({ DEBUG: '', MODE: 'fast' })
  })

  it('runs a `uvx --from` of the plugin folder from the snapshot’s working copy, and records it to be made at launch', () => {
    const wanted = managedRowSpec(spec({ command: 'uvx', args: ['--from', '${CLAUDE_PLUGIN_ROOT}', 'carbone'] }), '/cache/carbone', UV, '/ud/plugin-work/e/s')
    expect(wanted).toMatchObject({ command: UV.uvxBin, args: ['--from', '/ud/plugin-work/e/s', 'carbone'], managedSpec: { root: '/cache/carbone', work: '/ud/plugin-work/e/s' } })
    // A package from an index needs no copy.
    expect(managedRowSpec(spec({ command: 'uvx', args: ['carbone-mcp'] }), '/cache/carbone', UV, '/ud/plugin-work/e/s').managedSpec).not.toHaveProperty('work')
  })

  it('runs a Python server through the managed uv', () => {
    expect(managedRowSpec(spec({ command: 'uvx', args: ['carbone-mcp', '--port', '0'] }), '/c', UV)).toMatchObject({
      command: UV.uvxBin,
      args: ['carbone-mcp', '--port', '0']
    })
    expect(managedRowSpec(spec({ command: 'python3', args: ['${CLAUDE_PLUGIN_ROOT}/s.py'] }), '/c', UV)).toMatchObject({
      command: UV.uvBin,
      args: ['run', '--no-project', 'python', '/c/s.py']
    })
    expect(managedRowSpec(spec({ command: 'uv', args: ['run', 'x'] }), '/c', UV)).toMatchObject({ command: UV.uvBin, args: ['run', 'x'] })
  })

  it('keeps an HTTP server’s URL with its placeholders, on OAuth when it declares no headers', () => {
    expect(managedRowSpec(spec({ transport: 'http', command: null, args: [], url: 'https://api.example/${TENANT}/mcp' }), '/c', UV)).toEqual({
      transportType: 'streamable-http',
      command: null,
      args: null,
      url: 'https://api.example/${TENANT}/mcp',
      env: null,
      authType: 'oauth',
      managedSpec: { root: '/c', slots: ['TENANT'] }
    })
  })

  it('an `Authorization: Bearer ${X}` header is the connector’s bearer token; other headers keep their ${VAR}s as slots', () => {
    const http = (headers: Record<string, string>) => spec({ transport: 'http', command: null, args: [], url: 'https://api.example/mcp', headers })
    expect(managedRowSpec(http({ Authorization: 'Bearer ${API_KEY}' }), '/c', UV)).toMatchObject({
      authType: 'bearer',
      managedSpec: { root: '/c', slots: [], bearer: true }
    })
    expect(managedRowSpec(http({ 'X-Api-Key': '${API_KEY}', 'X-Org': 'acme' }), '/c', UV)).toMatchObject({
      // Declared headers are the auth: no OAuth round-trip forced on top.
      authType: 'bearer',
      managedSpec: { root: '/c', slots: ['API_KEY'], headers: { 'X-Api-Key': '${API_KEY}', 'X-Org': 'acme' } }
    })
  })
})

describe('pluginMcpProviders.sync', () => {
  it('creates one managed provider per enabled server of the pin’s snapshot and attaches it', async () => {
    const { rows, links, managed } = world()
    const outcomes = await managed.sync(USER, 'a1', [pin({ servers: [spec(), spec({ name: 'off' })], disabled: ['off'] })], noBlock)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'carbone', managedBy: `plugin:${ENTRY}@${SHA1}`, command: 'node', args: ['/cache/v1/carbone/server.mjs'], enabled: true })
    expect(links).toEqual([{ agentId: 'a1', id: rows[0].id }])
    expect(outcomes).toEqual([{ entryUuid: ENTRY, name: 'carbone', mcpProviderId: rows[0].id, missingEnv: [] }])
  })

  it('says which settings a new connector still needs, and stores what the user gives encrypted, not in env', async () => {
    const { rows, managed, type } = world()
    const outcomes = await managed.sync(USER, 'a1', [pin({ servers: [spec({ env: { API_KEY: '${API_KEY}' } })] })], noBlock)
    expect(outcomes[0].missingEnv).toEqual(['API_KEY'])
    await type(rows[0].id, { API_KEY: 'sk-typed' })
    expect(await missingManagedEnv(rows[0])).toEqual([])
    expect(JSON.stringify(rows[0].env)).not.toContain('sk-typed')
    expect(await managedSecrets(rows[0])).toEqual({ API_KEY: 'sk-typed' })
  })

  it('a literal "" in the plugin’s env never reads as missing', async () => {
    const { managed } = world()
    const outcomes = await managed.sync(USER, 'a1', [pin({ servers: [spec({ env: { DEBUG: '' } })] })], noBlock)
    expect(outcomes[0].missingEnv).toEqual([])
  })

  it('installs nothing a block names, and says why', async () => {
    const { rows, managed } = world()
    const outcomes = await managed.sync(USER, 'a1', [pin()], () => NO_NODE)
    expect(rows).toHaveLength(0)
    expect(outcomes).toEqual([{ entryUuid: ENTRY, name: 'carbone', blocked: NO_NODE, missingEnv: [] }])
  })

  it('a transient block detaches the connector and keeps it with the user’s values; recovery attaches the same row', async () => {
    const { rows, links, pinned, deps, managed, type } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    const withKey = [pin({ servers: [spec({ env: { API_KEY: '${API_KEY}' } })] })]
    await managed.sync(USER, 'a1', withKey, noBlock)
    const id = rows[0].id
    await type(id, { API_KEY: 'sk-user-typed' })
    // Node missing this session (a slow login shell), or core's policy turning local servers off.
    const blocked = await managed.sync(USER, 'a1', withKey, () => NO_NODE)
    expect(blocked[0].blocked).toBe(NO_NODE)
    expect(links).toEqual([])
    expect(rows.map((row) => row.id)).toEqual([id])
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.disconnect).toHaveBeenCalledWith(id)
    const back = await managed.sync(USER, 'a1', withKey, noBlock)
    expect(back[0]).toMatchObject({ mcpProviderId: id, missingEnv: [] })
    expect(await managedSecrets(rows[0])).toEqual({ API_KEY: 'sk-user-typed' })
  })

  it('turning a server off and on keeps its row and the user’s values', async () => {
    const { rows, links, pinned, deps, managed, type } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    await managed.sync(USER, 'a1', [pin({ servers: [spec({ env: { API_KEY: '${API_KEY}' } })] })], noBlock)
    await type(rows[0].id, { API_KEY: 'sk-1' })
    await managed.sync(USER, 'a1', [pin({ servers: [spec({ env: { API_KEY: '${API_KEY}' } })], disabled: ['carbone'] })], noBlock)
    expect(links).toEqual([])
    expect(rows).toHaveLength(1)
    expect(deps.remove).not.toHaveBeenCalled()
    await managed.sync(USER, 'a1', [pin({ servers: [spec({ env: { API_KEY: '${API_KEY}' } })] })], noBlock)
    expect(links).toEqual([{ agentId: 'a1', id: rows[0].id }])
    expect(await managedSecrets(rows[0])).toEqual({ API_KEY: 'sk-1' })
  })

  it('agents on different snapshots get a row each and never re-point or disconnect the other’s', async () => {
    const { rows, links, pinned, deps, managed } = world()
    pinned.add(`${ENTRY}/${SHA1}`).add(`${ENTRY}/${SHA2}`)
    await managed.sync(USER, 'team', [pin()], noBlock)
    await managed.sync(USER, 'mine', [pin({ sha: SHA2, dir: '/cache/v2/carbone' })], noBlock)
    await managed.sync(USER, 'team', [pin()], noBlock)
    await managed.sync(USER, 'mine', [pin({ sha: SHA2, dir: '/cache/v2/carbone' })], noBlock)
    expect(rows).toHaveLength(2)
    const byAgent = (agentId: string) => rows.find((row) => row.id === links.find((link) => link.agentId === agentId)?.id)
    expect(byAgent('team')).toMatchObject({ managedBy: `plugin:${ENTRY}@${SHA1}`, args: ['/cache/v1/carbone/server.mjs'] })
    expect(byAgent('mine')).toMatchObject({ managedBy: `plugin:${ENTRY}@${SHA2}`, args: ['/cache/v2/carbone/server.mjs'] })
    expect(deps.upsert).toHaveBeenCalledTimes(2)
    expect(deps.disconnect).not.toHaveBeenCalled()
  })

  it('an update moves the agent to the new snapshot’s row, with the values the user gave the old one', async () => {
    const { rows, links, pinned, managed, type } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    const servers = [spec({ env: { API_KEY: '${API_KEY}' } })]
    await managed.sync(USER, 'a1', [pin({ servers })], noBlock)
    const old = rows[0].id
    await type(old, { API_KEY: 'sk-kept' })
    pinned.clear()
    pinned.add(`${ENTRY}/${SHA2}`)
    const outcomes = await managed.sync(USER, 'a1', [pin({ sha: SHA2, dir: '/cache/v2/carbone', servers })], noBlock)
    expect(outcomes[0].missingEnv).toEqual([])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ managedBy: `plugin:${ENTRY}@${SHA2}`, args: ['/cache/v2/carbone/server.mjs'] })
    expect(rows[0].id).not.toBe(old)
    expect(links).toEqual([{ agentId: 'a1', id: rows[0].id }])
    expect(await managedSecrets(rows[0])).toEqual({ API_KEY: 'sk-kept' })
  })

  it('shares one provider between two agents on the same snapshot and deletes it only once no pin references it', async () => {
    const { rows, links, pinned, deps, managed } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    await managed.sync(USER, 'a1', [pin()], noBlock)
    await managed.sync(USER, 'a2', [pin()], noBlock)
    expect(rows).toHaveLength(1)
    expect(links.map((link) => link.agentId).sort()).toEqual(['a1', 'a2'])
    // a1 unpins: detached from a1, kept for a2.
    await managed.sync(USER, 'a1', [], noBlock)
    expect(links.map((link) => link.agentId)).toEqual(['a2'])
    expect(rows).toHaveLength(1)
    // a2 unpins too; a pin elsewhere (an agent not synced yet) still references the snapshot: kept.
    await managed.sync(USER, 'a2', [], noBlock)
    expect(links).toEqual([])
    expect(rows).toHaveLength(1)
    expect(deps.remove).not.toHaveBeenCalled()
    // Nothing references it any more: the next sync that lets go of it… there is none, so collection does.
    pinned.clear()
    expect(await managed.collectUnreferenced(USER, pinned)).toBe(1)
    expect(rows).toHaveLength(0)
  })

  it('deletes a row at once when its agent lets go and no pin anywhere references it', async () => {
    const { rows, managed } = world()
    await managed.sync(USER, 'a1', [pin()], noBlock)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(rows).toEqual([])
  })

  it('deletes nothing when the pins cannot all be read', async () => {
    const { rows, deps, managed } = world()
    await managed.sync(USER, 'a1', [pin()], noBlock)
    vi.mocked(deps.referenced).mockReturnValue(null)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(rows).toHaveLength(1)
  })

  it('drops the connectors of a plugin no longer pinned, never one attached by hand', async () => {
    const { rows, links, deps, managed, userAttach } = world()
    await managed.sync(USER, 'a1', [pin({ dir: '/c' })], noBlock)
    deps.upsert(USER, { name: 'mine', transportType: 'stdio', command: 'my-server' })
    userAttach('a1', rows[1].id)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(rows.map((row) => row.name)).toEqual(['mine'])
    expect(links).toEqual([{ agentId: 'a1', id: rows[0].id }])
  })

  it('leaves what the agent has while the snapshot is not on this computer', async () => {
    const { rows, links, managed } = world()
    await managed.sync(USER, 'a1', [pin()], noBlock)
    await managed.sync(USER, 'a1', [pin({ sha: SHA2, dir: null, servers: [] })], noBlock)
    expect(rows).toHaveLength(1)
    expect(links).toHaveLength(1)
  })

  it('a plugin turned off for the agent whose snapshot is not on this computer lets go of its rows: disconnected, kept while pinned', async () => {
    const { rows, links, pinned, deps, managed } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    await managed.sync(USER, 'a1', [pin()], noBlock)
    const id = rows[0].id
    // Not off: kept as it is.
    await managed.sync(USER, 'a1', [pin({ dir: null, servers: [] })], noBlock)
    expect(links).toEqual([{ agentId: 'a1', id }])
    await managed.sync(USER, 'a1', [pin({ dir: null, servers: [], off: true })], noBlock)
    expect(links).toEqual([])
    expect(rows.map((row) => row.id)).toEqual([id])
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.disconnect).toHaveBeenCalledWith(id)
  })

  it('a bearer-header server answers that its token is still to be given', async () => {
    const { managed } = world()
    const http = spec({ transport: 'http', command: null, args: [], url: 'https://api.example/mcp', headers: { Authorization: 'Bearer ${API_KEY}' } })
    const outcomes = await managed.sync(USER, 'a1', [pin({ servers: [http] })], noBlock)
    expect(outcomes[0]).toMatchObject({ missingEnv: [], needsBearer: true })
  })
})

describe('pluginMcpProviders.sync — one connector per remote OAuth server', () => {
  const ENTRY2 = '9f8e7d6c-5b4a-4321-8fed-cba987654321'
  const NOTION_URL = 'https://mcp.notion.com/mcp'
  const notion = (over: Partial<PluginMcpServerSpec> = {}): PluginMcpServerSpec =>
    spec({ name: 'notion', transport: 'http', command: null, args: [], url: NOTION_URL, ...over })
  const notionPin = (over: Partial<PluginServers> = {}): PluginServers => pin({ dir: '/cache/v1/notion', servers: [notion()], ...over })
  /** A connector the user added by hand for the same server. */
  const userRow = (deps: PluginMcpDeps, url = NOTION_URL) => deps.upsert(USER, { name: 'My Notion', transportType: 'streamable-http', url, authType: 'oauth' }).row

  it('makes one shared connector for a plain remote OAuth server, not a snapshot’s', async () => {
    const { rows, links, managed } = world()
    const outcomes = await managed.sync(USER, 'a1', [notionPin()], noBlock)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: 'notion', managedBy: 'plugins:remote', transportType: 'streamable-http', url: NOTION_URL, authType: 'oauth', managedSpec: { slots: [] } })
    expect(links).toEqual([{ agentId: 'a1', id: rows[0].id }])
    expect(outcomes).toEqual([{ entryUuid: ENTRY, name: 'notion', mcpProviderId: rows[0].id, missingEnv: [] }])
  })

  it('two agents and two plugins declaring the same server share the one connector', async () => {
    const { rows, links, deps, managed } = world()
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    // Another plugin, another snapshot, the same server spelled differently.
    await managed.sync(USER, 'a2', [notionPin({ entryUuid: ENTRY2, sha: SHA2, dir: '/cache/other', servers: [notion({ name: 'Notion', url: 'https://MCP.notion.com/mcp/' })] })], noBlock)
    expect(rows).toHaveLength(1)
    expect(deps.upsert).toHaveBeenCalledTimes(1)
    expect(links.map((link) => [link.agentId, link.id])).toEqual([['a1', rows[0].id], ['a2', rows[0].id]])
  })

  it('an Update keeps the same connector: never re-made, disconnected or deleted', async () => {
    const { rows, links, pinned, deps, managed } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    const id = rows[0].id
    rows[0].authTokensEncrypted = Buffer.from('signed-in')
    pinned.clear()
    pinned.add(`${ENTRY}/${SHA2}`)
    await managed.sync(USER, 'a1', [notionPin({ sha: SHA2, dir: '/cache/v2/notion' })], noBlock)
    expect(rows.map((row) => row.id)).toEqual([id])
    expect(rows[0].authTokensEncrypted).toEqual(Buffer.from('signed-in'))
    expect(links).toEqual([{ agentId: 'a1', id }])
    expect(deps.disconnect).not.toHaveBeenCalled()
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.upsert).toHaveBeenCalledTimes(1)
  })

  it('a shared connector goes only when the last agent using it lets go', async () => {
    const { rows, links, pinned, deps, managed } = world()
    pinned.add(`${ENTRY}/${SHA1}`)
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a2', [notionPin()], noBlock)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(rows).toHaveLength(1)
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.disconnect).not.toHaveBeenCalled()
    // Still pinned somewhere (no snapshot of its own to weigh): deleted once no agent uses it.
    await managed.sync(USER, 'a2', [], noBlock)
    expect(links).toEqual([])
    expect(rows).toEqual([])
    expect(deps.remove).toHaveBeenCalledTimes(1)
  })

  it('a shared connector a pin still declares, off or blocked, is only disconnected: its sign-in is kept and turning it on finds the same row', async () => {
    const { rows, links, declared, deps, managed } = world()
    declared.keys!.add(sharedKeyOfSpec(notion(), '/cache/v1/notion')!)
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    const id = rows[0].id
    rows[0].authTokensEncrypted = Buffer.from('tokens')
    // Off.
    await managed.sync(USER, 'a1', [notionPin({ disabled: ['notion'] })], noBlock)
    expect(links).toEqual([])
    expect(rows.map((row) => row.id)).toEqual([id])
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.disconnect).toHaveBeenCalledWith(id)
    // Blocked.
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a1', [notionPin()], () => 'Needs Node.js')
    expect(deps.remove).not.toHaveBeenCalled()
    expect(rows.map((row) => row.id)).toEqual([id])
    // On again: the same row, the same tokens, attached.
    await managed.sync(USER, 'a1', [notionPin({ disabled: ['notion'] })], noBlock)
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    expect(rows.map((row) => row.id)).toEqual([id])
    expect(rows[0].authTokensEncrypted).toEqual(Buffer.from('tokens'))
    expect(links).toEqual([{ agentId: 'a1', id }])
  })

  it('the start-up sweep keeps a shared connector a pin still declares and deletes one none does', async () => {
    const { rows, declared, managed } = world()
    declared.keys!.add(sharedKeyOfSpec(notion(), '/cache/v1/notion')!)
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a1', [notionPin({ disabled: ['notion'] })], noBlock)
    expect(await managed.collectUnreferenced(USER, new Set())).toBe(0)
    expect(rows).toHaveLength(1)
    declared.keys!.clear()
    expect(await managed.collectUnreferenced(USER, new Set())).toBe(1)
    expect(rows).toHaveLength(0)
  })

  it('a shared connector is kept, not deleted, when the pins cannot be read', async () => {
    const { rows, declared, deps, managed } = world()
    declared.keys = null
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(rows).toHaveLength(1)
    expect(deps.remove).not.toHaveBeenCalled()
  })

  it('uses the user’s own connector for the server first; letting go detaches it and never deletes or disconnects it', async () => {
    const { rows, links, deps, managed } = world()
    const mine = userRow(deps)
    const outcomes = await managed.sync(USER, 'a1', [notionPin()], noBlock)
    expect(rows.map((row) => row.id)).toEqual([mine.id])
    expect(links).toEqual([{ agentId: 'a1', id: mine.id }])
    expect(outcomes[0].mcpProviderId).toBe(mine.id)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(links).toEqual([])
    expect(rows.map((row) => row.id)).toEqual([mine.id])
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.disconnect).not.toHaveBeenCalled()
  })

  it('the user’s own link to that connector stays when the plugin goes, and a user attach claims a plugin’s link', async () => {
    const { rows, links, deps, managed, userAttach } = world()
    const mine = userRow(deps)
    userAttach('a1', mine.id)
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a1', [], noBlock)
    expect(links).toEqual([{ agentId: 'a1', id: mine.id }])
    // a2: attached by the plugin, then by the user (claimed): the plugin's removal leaves it.
    await managed.sync(USER, 'a2', [notionPin()], noBlock)
    userAttach('a2', mine.id)
    await managed.sync(USER, 'a2', [], noBlock)
    expect(links.filter((link) => link.agentId === 'a2')).toEqual([{ agentId: 'a2', id: mine.id }])
    expect(rows).toHaveLength(1)
  })

  it('folds the shared connector into one the user adds later: its links and its sign-in, no second sign-in', async () => {
    const { rows, links, deps, managed } = world()
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a2', [notionPin()], noBlock)
    const shared = rows[0].id
    rows[0].authTokensEncrypted = Buffer.from('signed-in')
    rows[0].clientInfo = { client_id: 'c1' }
    const mine = userRow(deps)
    // Only a1 syncs: a2's link moves too.
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    expect(rows.map((row) => row.id)).toEqual([mine.id])
    expect(rows[0].authTokensEncrypted).toEqual(Buffer.from('signed-in'))
    expect(rows[0].clientInfo).toEqual({ client_id: 'c1' })
    expect(links).toEqual([{ agentId: 'a1', id: mine.id }, { agentId: 'a2', id: mine.id }])
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.disconnect).toHaveBeenCalledWith(shared)
  })

  it('a user’s connector that is signed in already keeps its own sign-in when the shared one folds into it', async () => {
    const { rows, deps, managed } = world()
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    rows[0].authTokensEncrypted = Buffer.from('shared-tokens')
    const mine = userRow(deps)
    mine.authTokensEncrypted = Buffer.from('my-tokens')
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    expect(rows.map((row) => [row.id, row.authTokensEncrypted?.toString()])).toEqual([[mine.id, 'my-tokens']])
  })

  it('a remote server with headers, a bearer token or a ${VAR} stays its snapshot’s', async () => {
    const { rows, managed } = world()
    await managed.sync(USER, 'a1', [notionPin({ servers: [
      notion({ name: 'h', headers: { 'X-Org': 'acme' } }),
      notion({ name: 'b', headers: { Authorization: 'Bearer ${TOKEN}' } }),
      notion({ name: 'v', url: 'https://api.example/${TENANT}/mcp' })
    ] })], noBlock)
    expect(rows.map((row) => row.managedBy)).toEqual([`plugin:${ENTRY}@${SHA1}`, `plugin:${ENTRY}@${SHA1}`, `plugin:${ENTRY}@${SHA1}`])
  })

  it('keeps the shared connector while the plugin’s snapshot is not on this computer', async () => {
    const { rows, links, managed } = world()
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    await managed.sync(USER, 'a1', [notionPin({ sha: SHA2, dir: null, servers: [] })], noBlock)
    expect(rows).toHaveLength(1)
    expect(links).toHaveLength(1)
  })

  it('an off plugin whose snapshot is not here lets go of its plugin-made links to the shared connector and the user’s, never deleting the shared one', async () => {
    const { rows, links, deps, managed } = world()
    // `declared` is empty: an unreadable pin declares nothing the sweep can see.
    await managed.sync(USER, 'a1', [notionPin()], noBlock)
    const shared = rows[0].id
    rows[0].authTokensEncrypted = Buffer.from('tokens')
    await managed.sync(USER, 'a1', [notionPin({ sha: SHA2, dir: null, servers: [], off: true })], noBlock)
    expect(links).toEqual([])
    expect(rows.map((row) => row.id)).toEqual([shared])
    expect(rows[0].authTokensEncrypted).toEqual(Buffer.from('tokens'))
    expect(deps.remove).not.toHaveBeenCalled()
    // The user's own connector a plugin attached: the plugin's link goes, the row and a link the user made stay.
    const { rows: rows2, links: links2, deps: deps2, managed: managed2, userAttach } = world()
    const mine = userRow(deps2)
    await managed2.sync(USER, 'a1', [notionPin()], noBlock)
    userAttach('a2', mine.id)
    await managed2.sync(USER, 'a2', [notionPin()], noBlock)
    await managed2.sync(USER, 'a1', [notionPin({ dir: null, servers: [], off: true })], noBlock)
    await managed2.sync(USER, 'a2', [notionPin({ dir: null, servers: [], off: true })], noBlock)
    expect(links2).toEqual([{ agentId: 'a2', id: mine.id }])
    expect(rows2.map((row) => row.id)).toEqual([mine.id])
  })

  it('an off plugin whose snapshot is not here leaves a shared link another pin still on keeps', async () => {
    const { rows, links, managed } = world()
    const ENTRY3 = '11111111-2222-4333-8444-555566667777'
    await managed.sync(USER, 'a1', [notionPin(), notionPin({ entryUuid: ENTRY3, sha: SHA2, dir: '/cache/other' })], noBlock)
    const shared = rows[0].id
    // The other pin is readable and on: it keeps the link it declares.
    await managed.sync(USER, 'a1', [notionPin({ dir: null, servers: [], off: true }), notionPin({ entryUuid: ENTRY3, sha: SHA2, dir: '/cache/other' })], noBlock)
    expect(links).toEqual([{ agentId: 'a1', id: shared }])
    // The other pin is on but not readable either: it keeps every such link, as it always has.
    await managed.sync(USER, 'a1', [notionPin({ dir: null, servers: [], off: true }), notionPin({ entryUuid: ENTRY3, sha: SHA2, dir: null, servers: [] })], noBlock)
    expect(links).toEqual([{ agentId: 'a1', id: shared }])
  })

  it('resolves a plugin’s server to the row the sync attached (pluginServerRow)', async () => {
    const { rows, deps, managed } = world()
    await managed.sync(USER, 'a1', [notionPin({ servers: [notion(), spec()] })], noBlock)
    const plugin = { entryUuid: ENTRY, sha: SHA1, dir: '/cache/v1/notion' }
    expect(pluginServerRow(rows, plugin, notion())?.managedBy).toBe('plugins:remote')
    expect(pluginServerRow(rows, plugin, spec())?.managedBy).toBe(`plugin:${ENTRY}@${SHA1}`)
    const mine = userRow(deps)
    expect(pluginServerRow(rows, plugin, notion())?.id).toBe(mine.id)
  })
})

describe('planSharedMerge', () => {
  const URL = 'https://mcp.notion.com/mcp'
  let at = 0
  function row(id: string, over: Partial<McpProviderRow> = {}): McpProviderRow {
    return {
      id, userId: USER, name: 'notion', transportType: 'streamable-http', command: null, args: null, url: URL, env: null, enabled: true,
      authTokensEncrypted: null, clientInfo: null, oauthDiscoveryState: null, configRevision: 0, authType: 'oauth', bearerTokenEncrypted: null,
      createdBySync: false, registryRef: null, managedBy: `plugin:${ENTRY}@${SHA1}`, envSecretEncrypted: null,
      managedSpec: { root: '/cache/v1/notion', slots: [] }, createdAt: new Date(++at), ...over
    } as McpProviderRow
  }

  it('promotes the signed-in legacy row and folds the others into it', () => {
    const rows = [row('old', { managedBy: `plugin:${ENTRY}@${SHA2}` }), row('signed', { authTokensEncrypted: Buffer.from('t') }), row('newest', { managedBy: `plugin:other@${SHA1}` })]
    expect(planSharedMerge(rows)).toEqual([
      { kind: 'promote', userId: USER, id: 'signed' },
      { kind: 'absorb', userId: USER, from: 'newest', to: 'signed' },
      { kind: 'absorb', userId: USER, from: 'old', to: 'signed' }
    ])
  })

  it('folds every legacy row into the user’s own connector for the server, else the shared one', () => {
    const mine = row('mine', { managedBy: null, managedSpec: null, url: 'https://MCP.notion.com/mcp/' })
    expect(planSharedMerge([row('a'), mine, row('b', { authTokensEncrypted: Buffer.from('t') })])).toEqual([
      { kind: 'absorb', userId: USER, from: 'b', to: 'mine' },
      { kind: 'absorb', userId: USER, from: 'a', to: 'mine' }
    ])
    expect(planSharedMerge([row('a'), row('shared', { managedBy: 'plugins:remote', managedSpec: { slots: [] } })])).toEqual([
      { kind: 'absorb', userId: USER, from: 'a', to: 'shared' }
    ])
    // A shared connector beside the user's own: folded into the user's first, with the legacy rows.
    expect(planSharedMerge([row('shared', { managedBy: 'plugins:remote', managedSpec: { slots: [] } }), mine, row('a')])).toEqual([
      { kind: 'absorb', userId: USER, from: 'shared', to: 'mine' },
      { kind: 'absorb', userId: USER, from: 'a', to: 'mine' }
    ])
  })

  it('leaves local, header, bearer and ${VAR} servers, other scopes apart, and nothing to do once merged', () => {
    const rows = [
      row('stdio', { transportType: 'stdio', url: null, command: 'node' }),
      row('headers', { authType: 'bearer', managedSpec: { root: '/c', slots: [], headers: { 'X-Org': 'acme' } } }),
      row('bearer', { authType: 'bearer', managedSpec: { root: '/c', slots: [], bearer: true } }),
      row('slot', { url: 'https://api.example/${TENANT}/mcp', managedSpec: { root: '/c', slots: ['TENANT'] } }),
      row('theirs', { userId: 'someone-else' }),
      row('shared', { managedBy: 'plugins:remote', managedSpec: { slots: [] } })
    ]
    // One legacy row of another scope: promoted there, never folded into this scope's shared one.
    expect(planSharedMerge(rows)).toEqual([{ kind: 'promote', userId: 'someone-else', id: 'theirs' }])
    expect(planSharedMerge(rows.filter((candidate) => candidate.id !== 'theirs'))).toEqual([])
  })
})
