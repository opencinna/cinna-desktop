import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../db/testSupport/nodeSqlite'
import type { MessagePart } from '../../../shared/messageParts'

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('../../db/client', () => ({
  getDb: () => holder.current!.db,
  getRawSqlite: () => holder.current!.sqlite
}))
vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  setLogValueRedactor: () => {}
}))
vi.mock('../jobService', () => ({ jobService: { reportRunCompletion: () => {} } }))

const { chatRepo } = await import('../../db/chats')
const { messageRepo } = await import('../../db/messages')
const { writeFollowUpRows } = await import('./draftFollowUpRows')

beforeEach(() => { holder.current = createTestDatabase() })
afterEach(() => { vi.restoreAllMocks(); holder.current?.close() })

const notice = (text: string): MessagePart[] => [{ kind: 'notice', text, tone: 'info' } as MessagePart]

describe('writeFollowUpRows', () => {
  it('writes the notice, transition and reply together', () => {
    const chat = chatRepo.create('__default__', { title: 'c' })
    const ids = writeFollowUpRows(chat.id, 'ag1', [
      { role: 'system', content: 'n', parts: notice('n') },
      { role: 'agent_transition', content: 't' },
      { role: 'assistant', content: 'a', parts: [] }
    ])
    expect(ids).toHaveLength(3)
    expect(chatRepo.listMessages(chat.id)).toHaveLength(3)
  })

  it('leaves no notice row behind when a later row fails', () => {
    const chat = chatRepo.create('__default__', { title: 'c' })
    vi.spyOn(messageRepo, 'saveAssistant').mockImplementation(() => { throw new Error('disk full') })
    expect(() => writeFollowUpRows(chat.id, 'ag1', [
      { role: 'system', content: 'n', parts: notice('n') },
      { role: 'assistant', content: 'a', parts: [] }
    ])).toThrow('disk full')
    expect(chatRepo.listMessages(chat.id)).toHaveLength(0)
  })
})
