import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'

/** A folder agent's addons turned off on this computer, against the real migration chain. */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))

vi.mock('./client', () => ({
  getDb: () => holder.current!.db,
  getRawSqlite: () => holder.current!.sqlite
}))

const { agentRepo } = await import('./agents')
const { agentAddonOffRepo, connectorsOffFor, pluginsOffFor } = await import('./agentAddonOff')
const { migrateAgentAddonOff } = await import('./migrations/agent-addon-off')

const USER = '__default__'

type FolderIndexEntry = Parameters<typeof agentRepo.replaceFolderIndex>[2][number]
function folder(id: string, name = id): FolderIndexEntry {
  return { id, name, description: null, localPath: `/w/Local/${id}`, launcher: 'claude',
    remoteMetadata: { entrypoint_prompt: null, example_prompts: [], session_mode: null, ui_color_preset: null, protocol_versions: [] } }
}

beforeEach(() => {
  holder.current = createTestDatabase()
  agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:a', 'Alpha'), folder('folder:b', 'Beta')])
})
afterEach(() => { holder.current?.close(); holder.current = null })

describe('agentAddonOffRepo', () => {
  it('turns keys off idempotently, lists them oldest first and turns them back on', () => {
    expect(agentAddonOffRepo.set('folder:a', 'mcp:m1', true)).toBe(true)
    expect(agentAddonOffRepo.set('folder:a', 'plugin:p', true)).toBe(true)
    expect(agentAddonOffRepo.set('folder:a', 'mcp:m1', true)).toBe(false)
    expect(agentAddonOffRepo.list('folder:a')).toEqual(['mcp:m1', 'plugin:p'])
    expect(agentAddonOffRepo.list('folder:b')).toEqual([])
    expect(agentAddonOffRepo.set('folder:a', 'mcp:m1', false)).toBe(true)
    expect(agentAddonOffRepo.set('folder:a', 'mcp:m1', false)).toBe(false)
    expect(agentAddonOffRepo.list('folder:a')).toEqual(['plugin:p'])
  })

  it('splits the keys into plugin names and connector ids', () => {
    agentAddonOffRepo.set('folder:a', 'plugin:p', true)
    agentAddonOffRepo.set('folder:a', 'plugin:q:with-colon', true)
    agentAddonOffRepo.set('folder:a', 'mcp:m1', true)
    agentAddonOffRepo.set('folder:a', 'junk', true)
    expect([...pluginsOffFor('folder:a')].sort()).toEqual(['p', 'q:with-colon'])
    expect([...connectorsOffFor('folder:a')]).toEqual(['m1'])
  })

  it('goes with the agent when its folder is pruned', () => {
    agentAddonOffRepo.set('folder:a', 'plugin:p', true)
    agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:b', 'Beta')])
    expect(agentAddonOffRepo.list('folder:a')).toEqual([])
  })

  it('survives a rescan of the same folder', () => {
    agentAddonOffRepo.set('folder:a', 'plugin:p', true)
    agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:a', 'Alpha renamed'), folder('folder:b', 'Beta')])
    expect(agentAddonOffRepo.list('folder:a')).toEqual(['plugin:p'])
  })

  it('follows the agent through a stamp re-key', () => {
    agentRepo.replaceFolderIndex(USER, 'r1', [folder('folder:legacy:r1:a', 'Alpha')])
    agentAddonOffRepo.set('folder:legacy:r1:a', 'mcp:m1', true)
    const result = agentRepo.rekeyFolderRow(USER, 'folder:legacy:r1:a', 'folder:stamped')
    expect(result.repointed).toMatchObject({ agent_addon_off: 1 })
    expect(agentAddonOffRepo.list('folder:stamped')).toEqual(['mcp:m1'])
    expect(agentAddonOffRepo.list('folder:legacy:r1:a')).toEqual([])
  })

  it('reads nothing off, rather than failing a delivery, when the store cannot be read', () => {
    const current = holder.current
    holder.current = { db: undefined } as unknown as TestDatabase
    try {
      expect([...pluginsOffFor('folder:a')]).toEqual([])
      expect([...connectorsOffFor('folder:a')]).toEqual([])
    } finally {
      holder.current = current
    }
  })

  it('replays its migration as a no-op', () => {
    agentAddonOffRepo.set('folder:a', 'plugin:p', true)
    migrateAgentAddonOff(holder.current!.sqlite)
    expect(agentAddonOffRepo.list('folder:a')).toEqual(['plugin:p'])
  })
})
