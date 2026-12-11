import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'
const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('./client', () => ({ getDb: () => holder.current!.db, getRawSqlite: () => holder.current!.sqlite }))
const { messageSupportRepo, userMessageOriginRepo } = await import('./userMessages')
const { chatRepo } = await import('./chats')

beforeEach(() => {
  holder.current = createTestDatabase()
  holder.current.raw.exec(`INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p1', 'cinna_user', 'p1', 'P1', 1), ('p2', 'cinna_user', 'p2', 'P2', 1);`)
})
afterEach(() => {
  holder.current?.close()
})

describe('messageSupportRepo', () => {
  it('keeps the last supported answer per profile and server, and forgets it', () => {
    expect(messageSupportRepo.get('p1', 'https://a')).toBeNull()
    messageSupportRepo.set('p1', 'https://a', { instanceName: 'Acme' })
    messageSupportRepo.set('p2', 'https://a', {})
    expect(messageSupportRepo.get('p1', 'https://a')).toEqual({ instanceName: 'Acme' })
    expect(messageSupportRepo.get('p2', 'https://a')).toEqual({})
    messageSupportRepo.forget('p1', 'https://a')
    expect(messageSupportRepo.get('p1', 'https://a')).toBeNull()
  })
})

describe('userMessageOriginRepo', () => {
  it('finds the chat a message, or the newest message of a thread, was sent from — for this user only', () => {
    userMessageOriginRepo.record('p1', { messageId: 'm-1', threadId: 't-1', chatId: 'chat-a' })
    userMessageOriginRepo.record('p1', { messageId: 'm-1', threadId: 't-1', chatId: 'chat-other' })
    expect(userMessageOriginRepo.originChatFor('p1', 'm-1')).toBe('chat-a')
    expect(userMessageOriginRepo.originChatFor('p1', 't-1')).toBe('chat-a')
    expect(userMessageOriginRepo.originChatFor('p2', 'm-1')).toBeNull()
    expect(userMessageOriginRepo.originChatFor('p1', 'unknown')).toBeNull()
  })
})

describe('chats.opened_message_id', () => {
  it('is null on a new chat and set once by its owner', () => {
    const chat = chatRepo.create('p1', { title: 'T' })
    expect(chatRepo.getOwned('p1', chat.id)?.openedMessageId).toBeNull()
    expect(chatRepo.setOpenedMessageId('p2', chat.id, 'm-1')).toBe(false)
    expect(chatRepo.setOpenedMessageId('p1', chat.id, 'm-1')).toBe(true)
    expect(chatRepo.getOwned('p1', chat.id)?.openedMessageId).toBe('m-1')
  })
})
