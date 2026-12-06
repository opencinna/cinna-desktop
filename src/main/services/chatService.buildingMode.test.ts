import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'

/**
 * Start building's chat opens in building mode through `chat:update`'s
 * `buildingMode` request, and only when main agrees: the chat is still empty
 * and bound to an agent that is not in a vault. Against a real database; the
 * agents and the vault are stubbed.
 */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
const vault = vi.hoisted(() => ({ ids: new Set<string>() }))

vi.mock('../db/client', () => ({
  getDb: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.db
  },
  getRawSqlite: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.sqlite
  }
}))
vi.mock('../auth/scope', () => ({
  getSettingsScopeUserId: () => '__default__',
  getProfileScopeUserId: () => '__default__',
  getAgentLookupScope: () => ['__default__'],
  getManagedResourceScopes: () => ['__default__']
}))
vi.mock('./agentService', () => ({ agentService: { findAgent: () => null } }))
vi.mock('./conductorBridge', () => ({ conductorBridge: { refresh: async () => {} } }))
vi.mock('./localAgents/localAgentService', () => ({
  localAgentService: { get: (_user: string, agentId: string) => ({ id: agentId, kind: 'kit', unbuilt: false }) }
}))
vi.mock('../vault/isVaultAgent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../vault/isVaultAgent')>()),
  isVaultAgent: (agentId: string | null | undefined) => typeof agentId === 'string' && vault.ids.has(agentId)
}))
vi.mock('../vault/vaultService', () => ({ vaultService: { bindChat: () => undefined } }))

const USER = '__default__'
const { chatService } = await import('./chatService')
const { chatRepo } = await import('../db/chats')
const { messageRepo } = await import('../db/messages')

const building = (chatId: string): boolean => chatRepo.getOwned(USER, chatId)!.buildingMode

beforeEach(() => {
  holder.current = createTestDatabase()
  vault.ids = new Set(['folder:sealed'])
})
afterEach(() => {
  holder.current?.close()
  holder.current = null
})

describe('chats.building_mode from chat:update', () => {
  it('is set when a new empty chat is bound to an agent and asks for it', () => {
    const chat = chatService.create(USER)
    expect(building(chat.id)).toBe(false)
    chatService.update(USER, chat.id, { title: 'Hi', router: 'direct', agentId: 'folder:erp', buildingMode: true })
    expect(building(chat.id)).toBe(true)
  })

  it('is never set when not asked for', () => {
    const chat = chatService.create(USER)
    chatService.update(USER, chat.id, { title: 'Hi', router: 'direct', agentId: 'folder:erp' })
    expect(building(chat.id)).toBe(false)
  })

  it('is refused once the chat has a message', () => {
    const chat = chatService.create(USER)
    chatService.update(USER, chat.id, { router: 'direct', agentId: 'folder:erp' })
    messageRepo.saveUser({ chatId: chat.id, content: 'connect the ERP' } as never)
    chatService.update(USER, chat.id, { buildingMode: true })
    expect(building(chat.id)).toBe(false)
  })

  it('is refused for a chat with no agent', () => {
    const chat = chatService.create(USER)
    chatService.update(USER, chat.id, { title: 'Hi', router: 'human', buildingMode: true })
    expect(chatRepo.getOwned(USER, chat.id)!.agentId).toBeNull()
    expect(building(chat.id)).toBe(false)
  })

  it('is refused for an agent in a vault', () => {
    const chat = chatService.create(USER)
    chatService.update(USER, chat.id, { title: 'Hi', router: 'direct', agentId: 'folder:sealed', buildingMode: true })
    expect(building(chat.id)).toBe(false)
  })

  it('is never written from the request as a value', () => {
    const chat = chatService.create(USER)
    chatService.update(USER, chat.id, { router: 'direct', agentId: 'folder:erp', buildingMode: true })
    chatService.update(USER, chat.id, { title: 'Renamed', buildingMode: false })
    expect(building(chat.id)).toBe(true)
  })
})
