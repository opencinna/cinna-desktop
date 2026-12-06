import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'
import { cinnaNoticeOf } from '../../shared/capabilityDiscovery'

/**
 * A `[Cinna]` continuation is a system row whose one part carries the notice
 * the transcript draws its status line from; a plain system row keeps no
 * parts. The chat's building flag starts off and is set once.
 */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('./client', () => ({ getDb: () => holder.current!.db, getRawSqlite: () => holder.current!.sqlite }))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  setLogValueRedactor: () => {}
}))
vi.mock('../services/jobService', () => ({ jobService: { reportRunCompletion: () => {} } }))

const { chatRepo } = await import('./chats')
const { messageRepo } = await import('./messages')

const USER = '__default__'

beforeEach(() => {
  holder.current = createTestDatabase()
})
afterEach(() => {
  holder.current?.close()
  holder.current = null
})

describe('a continuation’s system row', () => {
  it('keeps the cinna_notice part, and a plain system row keeps none', () => {
    const chatId = chatRepo.create(USER, {}).id
    const notice = { kind: 'capability_proposal' as const, proposalId: 'p-1', state: 'ready' as const, title: 'Company ERP' }
    messageRepo.saveSystem({ chatId, content: '[Cinna] The user installed Company ERP (plugin). Continue the task.', parts: [{ kind: 'cinna_notice', text: '', notice }] })
    messageRepo.saveSystem({ chatId, content: 'You coordinate this task.' })
    const rows = chatRepo.listMessages(chatId)
    expect(rows.map((row) => row.role)).toEqual(['system', 'system'])
    expect(cinnaNoticeOf(rows[0].parts)).toEqual(notice)
    expect(rows[1].parts).toBeNull()
  })
})

describe('chats.building_mode', () => {
  it('starts off and is set once', () => {
    const chat = chatRepo.create(USER, {})
    expect(chatRepo.getOwned(USER, chat.id)?.buildingMode).toBe(false)
    expect(chatRepo.setBuildingMode(USER, chat.id)).toBe(true)
    expect(chatRepo.setBuildingMode(USER, chat.id)).toBe(false)
    expect(chatRepo.getOwned(USER, chat.id)?.buildingMode).toBe(true)
    expect(chatRepo.setBuildingMode('someone-else', chat.id)).toBe(false)
  })
})
