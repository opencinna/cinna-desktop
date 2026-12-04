import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'
import type { CliCommand } from '../../shared/cliCommands'

/**
 * The command a user message was sent with travels from the IPC boundary to
 * the row by chat and text: remembered there, taken once by `saveUser`, in
 * order, within bounds.
 */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))

vi.mock('./client', () => ({
  getDb: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.db
  },
  getRawSqlite: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.sqlite
  }
}))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  setLogValueRedactor: () => {}
}))
vi.mock('../services/jobService', () => ({ jobService: { reportRunCompletion: () => {} } }))

const { chatRepo } = await import('./chats')
const { messageRepo } = await import('./messages')
const { rememberSentCommand, takeSentCommand, forgetSentCommand, clearSentCommands, SENT_COMMANDS_PER_CHAT, SENT_COMMAND_CHATS } = await import('./sentCommands')

const USER = '__default__'
const SEARCH: CliCommand = {
  slug: 'notion:search', name: 'search', description: 'Find pages', command: '/notion:search',
  plugin: { name: 'notion', title: 'Notion', argumentHint: '[query]', args: [] }
}
const CHECK: CliCommand = { slug: 'check', name: 'Check', description: 'Run checks', command: '/run:check' }

beforeEach(() => {
  clearSentCommands()
})

describe('the sent-command registry', () => {
  it('gives a command back once, for its chat and trimmed text only', () => {
    rememberSentCommand('c1', ' /notion:search Q1 ', SEARCH)
    expect(takeSentCommand('c2', '/notion:search Q1')).toBeNull()
    expect(takeSentCommand('c1', '/notion:search Q2')).toBeNull()
    expect(takeSentCommand('c1', '/notion:search Q1\n')).toEqual(SEARCH)
    expect(takeSentCommand('c1', '/notion:search Q1')).toBeNull()
  })

  it('forgets only the oldest entry of the chat and text', () => {
    const older = { ...SEARCH, description: 'older' }
    rememberSentCommand('c1', '/notion:search', older)
    rememberSentCommand('c1', '/notion:search', SEARCH)
    forgetSentCommand('c2', '/notion:search')
    forgetSentCommand('c1', ' /notion:search ')
    expect(takeSentCommand('c1', '/notion:search')).toBe(SEARCH)
    expect(takeSentCommand('c1', '/notion:search')).toBeNull()
    forgetSentCommand('c1', '/notion:search')
  })

  it('takes the same text first in, first out', () => {
    const older = { ...SEARCH, description: 'older' }
    rememberSentCommand('c1', '/notion:search', older)
    rememberSentCommand('c1', '/run:check', CHECK)
    rememberSentCommand('c1', '/notion:search', SEARCH)
    expect(takeSentCommand('c1', '/notion:search')).toBe(older)
    expect(takeSentCommand('c1', '/notion:search')).toBe(SEARCH)
    expect(takeSentCommand('c1', '/run:check')).toBe(CHECK)
  })

  it('keeps the newest per chat, and the most recently used chats', () => {
    for (let i = 0; i <= SENT_COMMANDS_PER_CHAT; i++) rememberSentCommand('c1', `/run:check ${i}`, CHECK)
    expect(takeSentCommand('c1', '/run:check 0')).toBeNull()
    expect(takeSentCommand('c1', '/run:check 1')).toBe(CHECK)
    expect(takeSentCommand('c1', `/run:check ${SENT_COMMANDS_PER_CHAT}`)).toBe(CHECK)

    clearSentCommands()
    rememberSentCommand('first', '/run:check', CHECK)
    rememberSentCommand('touched', '/run:check', CHECK)
    for (let i = 0; i < SENT_COMMAND_CHATS - 2; i++) rememberSentCommand(`chat-${i}`, '/run:check', CHECK)
    // Touching a chat makes it the most recent; the next new chat pushes out the oldest.
    rememberSentCommand('touched', '/run:check again', CHECK)
    rememberSentCommand('newest', '/run:check', CHECK)
    rememberSentCommand('newer still', '/run:check', CHECK)
    expect(takeSentCommand('first', '/run:check')).toBeNull()
    expect(takeSentCommand('chat-0', '/run:check')).toBeNull()
    expect(takeSentCommand('touched', '/run:check')).toBe(CHECK)
    expect(takeSentCommand('chat-1', '/run:check')).toBe(CHECK)
    expect(takeSentCommand('newer still', '/run:check')).toBe(CHECK)
  })
})

describe('saveUser and the command column', () => {
  beforeEach(() => {
    holder.current = createTestDatabase()
  })
  afterEach(() => {
    holder.current?.close()
    holder.current = null
  })

  it('writes the remembered command on the row of that text, once', () => {
    const chatId = chatRepo.create(USER, {}).id
    rememberSentCommand(chatId, '/notion:search Q1', SEARCH)
    const plain = messageRepo.saveUser({ chatId, content: 'hello' })
    const first = messageRepo.saveUser({ chatId, content: '/notion:search Q1', addressedAgentId: 'a-1' }, () => {})
    const again = messageRepo.saveUser({ chatId, content: '/notion:search Q1' })
    const byId = new Map(chatRepo.listMessages(chatId).map((row) => [row.id, row]))
    expect(byId.get(plain)?.command).toBeNull()
    expect(byId.get(first)?.command).toEqual(SEARCH)
    expect(byId.get(again)?.command).toBeNull()
  })
})
