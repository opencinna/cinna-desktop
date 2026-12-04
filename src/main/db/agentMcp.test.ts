import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'

/** Folder-agent MCP addons, against the real migration chain. */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))

vi.mock('./client', () => ({
  getDb: () => holder.current!.db,
  getRawSqlite: () => holder.current!.sqlite
}))

const { agentRepo } = await import('./agents')
const { agentMcpRepo } = await import('./agentMcp')
const { mcpProviderRepo } = await import('./mcpProviders')

const USER = '__default__'

type FolderIndexEntry = Parameters<typeof agentRepo.replaceFolderIndex>[2][number]
function folder(id: string, name = id): FolderIndexEntry {
  return { id, name, description: null, localPath: `/w/Local/${id}`, launcher: 'claude',
    remoteMetadata: { entrypoint_prompt: null, example_prompts: [], session_mode: null, ui_color_preset: null, protocol_versions: [] } }
}
function mcp(id: string, userId = USER): void {
  holder.current!.raw
    .prepare("INSERT INTO mcp_providers (id,user_id,name,transport_type,enabled,created_at) VALUES (?,?,?,'stdio',1,1)")
    .run(id, userId, id.toUpperCase())
}

beforeEach(() => {
  holder.current = createTestDatabase()
  agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:a', 'Alpha'), folder('folder:b', 'Beta')])
  mcp('m1'); mcp('m2'); mcp('other', 'someone-else')
})
afterEach(() => { holder.current?.close(); holder.current = null })

describe('agentMcpRepo', () => {
  it('attaches idempotently, lists oldest first and detaches', () => {
    expect(agentMcpRepo.attach('folder:a', 'm2')).toBe(true)
    expect(agentMcpRepo.attach('folder:a', 'm1')).toBe(true)
    expect(agentMcpRepo.attach('folder:a', 'm2')).toBe(false)
    expect(agentMcpRepo.listProviderIds(USER, 'folder:a')).toEqual(['m2', 'm1'])
    expect(agentMcpRepo.detach('folder:a', 'm2')).toBe(true)
    expect(agentMcpRepo.detach('folder:a', 'm2')).toBe(false)
    expect(agentMcpRepo.listProviderIds(USER, 'folder:a')).toEqual(['m1'])
  })

  it('lists only connectors the owner holds', () => {
    agentMcpRepo.attach('folder:a', 'm1')
    agentMcpRepo.attach('folder:a', 'other')
    expect(agentMcpRepo.listProviderIds(USER, 'folder:a')).toEqual(['m1'])
    expect(agentMcpRepo.listProviderIds('someone-else', 'folder:a')).toEqual(['other'])
  })

  it('names the agents a connector is attached to', () => {
    agentMcpRepo.attach('folder:a', 'm1')
    agentMcpRepo.attach('folder:b', 'm1')
    expect(agentMcpRepo.agentsUsing(USER, 'm1')).toEqual([{ id: 'folder:a', name: 'Alpha' }, { id: 'folder:b', name: 'Beta' }])
    expect(agentMcpRepo.agentsUsing('someone-else', 'm1')).toEqual([])
    expect(agentMcpRepo.agentIdsFor('m1').sort()).toEqual(['folder:a', 'folder:b'])
  })

  it('goes with the connector when it is deleted', () => {
    agentMcpRepo.attach('folder:a', 'm1')
    agentMcpRepo.attach('folder:a', 'm2')
    mcpProviderRepo.delete(USER, 'm1')
    expect(agentMcpRepo.listProviderIds(USER, 'folder:a')).toEqual(['m2'])
  })

  it('goes with the agent when its folder is pruned', () => {
    agentMcpRepo.attach('folder:a', 'm1')
    agentMcpRepo.attach('folder:b', 'm1')
    agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:b', 'Beta')])
    expect(agentMcpRepo.agentsUsing(USER, 'm1')).toEqual([{ id: 'folder:b', name: 'Beta' }])
  })

  it('survives a rescan of the same folder', () => {
    agentMcpRepo.attach('folder:a', 'm1')
    agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:a', 'Alpha renamed'), folder('folder:b', 'Beta')])
    agentRepo.updateFolderIndex(USER, folder('folder:a', 'Alpha'), 'r1')
    expect(agentMcpRepo.listProviderIds(USER, 'folder:a')).toEqual(['m1'])
  })

  it('follows the agent through a stamp re-key', () => {
    agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:legacy:r1:a', 'Alpha')])
    agentMcpRepo.attach('folder:legacy:r1:a', 'm1')
    const result = agentRepo.rekeyFolderRow(USER, 'folder:legacy:r1:a', 'folder:stamped')
    expect(result.repointed).toMatchObject({ agent_mcp_providers: 1 })
    expect(agentMcpRepo.listProviderIds(USER, 'folder:stamped')).toEqual(['m1'])
    expect(agentMcpRepo.listProviderIds(USER, 'folder:legacy:r1:a')).toEqual([])
  })
})

describe('who attached a connector (attached_by)', () => {
  it('adds a nullable attached_by column to an install that predates it, keeps its links, and replays as a no-op', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { adaptDatabase } = await import('./testSupport/nodeSqlite')
    const { runAllMigrations } = await import('./migrations')
    const raw = new DatabaseSync(':memory:')
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec(`CREATE TABLE agent_mcp_providers (agent_id TEXT NOT NULL, mcp_provider_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, mcp_provider_id));
      INSERT INTO agent_mcp_providers VALUES ('folder:a', 'm1', 1);`)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    const cols = raw.prepare("PRAGMA table_info('agent_mcp_providers')").all() as Array<{ name: string; notnull: number }>
    expect(cols.find((c) => c.name === 'attached_by')).toMatchObject({ notnull: 0 })
    expect(raw.prepare('SELECT agent_id, attached_by FROM agent_mcp_providers').all()).toEqual([{ agent_id: 'folder:a', attached_by: null }])
    raw.close()
  })

  it('a plugin’s attach is marked; it never takes over the user’s link, and the user’s attach claims a plugin’s', () => {
    expect(agentMcpRepo.attach('folder:a', 'm1', 'plugin')).toBe(true)
    expect(agentMcpRepo.attachedBy('folder:a', 'm1')).toBe('plugin')
    expect(agentMcpRepo.attach('folder:a', 'm1')).toBe(false)
    expect(agentMcpRepo.attachedBy('folder:a', 'm1')).toBeNull()
    expect(agentMcpRepo.attach('folder:a', 'm1', 'plugin')).toBe(false)
    expect(agentMcpRepo.attachedBy('folder:a', 'm1')).toBeNull()
    agentMcpRepo.attach('folder:b', 'm2')
    expect(agentMcpRepo.attachedBy('folder:b', 'm2')).toBeNull()
    expect(agentMcpRepo.attachedBy('folder:b', 'm1')).toBeNull()
  })
})

describe('folding plugin connectors into one (mcpProviderRepo.absorb / setManaged)', () => {
  const remote = (id: string, tokens: string | null): void => {
    holder.current!.raw
      .prepare("INSERT INTO mcp_providers (id,user_id,name,transport_type,url,enabled,created_at,managed_by,auth_tokens_enc,client_info) VALUES (?,?,?,'streamable-http','https://mcp.notion.com/mcp',1,1,?,?,?)")
      .run(id, USER, 'notion', `plugin:e@${id}`, tokens ? Buffer.from(tokens) : null, tokens ? JSON.stringify({ client_id: `c-${id}` }) : null)
  }

  it('moves the links as a plugin’s (keeping the user’s), moves the sign-in only to a target with none, and deletes the old row', () => {
    remote('legacy', 'old-tokens')
    remote('target', null)
    agentMcpRepo.attach('folder:a', 'legacy', 'plugin')
    agentMcpRepo.attach('folder:b', 'legacy', 'plugin')
    agentMcpRepo.attach('folder:b', 'target')
    expect(mcpProviderRepo.absorb(USER, 'legacy', 'target')).toBe(true)
    expect(mcpProviderRepo.getOwned(USER, 'legacy')).toBeUndefined()
    expect(agentMcpRepo.agentIdsFor('target').sort()).toEqual(['folder:a', 'folder:b'])
    expect(agentMcpRepo.attachedBy('folder:a', 'target')).toBe('plugin')
    expect(agentMcpRepo.attachedBy('folder:b', 'target')).toBeNull()
    const target = mcpProviderRepo.getOwned(USER, 'target')!
    expect(target.authTokensEncrypted?.toString()).toBe('old-tokens')
    expect(target.clientInfo).toEqual({ client_id: 'c-legacy' })
    // A target already signed in keeps its own sign-in.
    remote('another', 'other-tokens')
    expect(mcpProviderRepo.absorb(USER, 'another', 'target')).toBe(true)
    expect(mcpProviderRepo.getOwned(USER, 'target')!.authTokensEncrypted?.toString()).toBe('old-tokens')
    // Gone, or another scope's: nothing changes.
    expect(mcpProviderRepo.absorb(USER, 'legacy', 'target')).toBe(false)
    expect(mcpProviderRepo.absorb('someone-else', 'target', 'm1')).toBe(false)
  })

  it('setManaged re-owns a row and keeps its sign-in and revision', () => {
    remote('legacy', 'tokens')
    expect(mcpProviderRepo.setManaged(USER, 'legacy', 'plugins:remote', { slots: [] })).toBe(true)
    const row = mcpProviderRepo.getOwned(USER, 'legacy')!
    expect(row).toMatchObject({ managedBy: 'plugins:remote', managedSpec: { slots: [] }, configRevision: 0 })
    expect(row.authTokensEncrypted?.toString()).toBe('tokens')
  })
})
