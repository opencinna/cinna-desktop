import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('./client', () => ({ getDb: () => holder.current!.db, getRawSqlite: () => holder.current!.sqlite }))
const { conductorSessionRepo } = await import('./conductorSessions')

describe('conductorSessionRepo.clearAgent', () => {
  beforeEach(() => {
    holder.current = createTestDatabase()
    holder.current.raw.exec(`INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p1', 'cinna_user', 'p1', 'P1', 1);
      INSERT INTO chats (id, title, created_at, updated_at, user_id) VALUES ('c1', 'A', 1, 1, 'p1'), ('c2', 'B', 1, 1, 'p1');
      INSERT INTO agents (id, user_id, name, protocol, created_at) VALUES ('a1', 'p1', 'A1', 'acp', 1), ('a2', 'p1', 'A2', 'acp', 1);`)
  })
  afterEach(() => holder.current?.close())

  it('forgets the digest of every chat of the agent and no other agent’s', () => {
    conductorSessionRepo.save('c1', 'a1', 'h1')
    conductorSessionRepo.save('c2', 'a1', 'h2')
    conductorSessionRepo.save('c2', 'a2', 'h3')
    conductorSessionRepo.clearAgent('a1')
    expect(conductorSessionRepo.get('c1', 'a1')).toBe('')
    expect(conductorSessionRepo.get('c2', 'a1')).toBe('')
    expect(conductorSessionRepo.get('c2', 'a2')).toBe('h3')
  })
})
