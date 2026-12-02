import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from './testSupport/nodeSqlite'
const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('./client', () => ({ getDb: () => holder.current!.db, getRawSqlite: () => holder.current!.sqlite }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }) }))
const { taskChatRepo } = await import('./taskChats')
beforeEach(() => { holder.current = createTestDatabase() })
afterEach(() => { holder.current?.close() })

function task(id: string, userId = 'p1', extra: { localFile?: string; assignee?: string; deleted?: boolean } = {}): void {
  holder.current!.raw.prepare(`INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at, local_file, assignee_agent_id, deleted_at)
    VALUES (?, ?, 'T', 'G', 1, 1, ?, ?, ?)`).run(id, userId, extra.localFile ?? null, extra.assignee ?? null, extra.deleted ? 5 : null)
}

const at = (seconds: number): Date => new Date(seconds * 1000)

function row(taskId: string, chatId: string) {
  return holder.current!.raw.prepare('SELECT role, first_at AS firstAt, last_at AS lastAt, user_id AS userId FROM task_chats WHERE task_id = ? AND chat_id = ?').get(taskId, chatId)
}

describe('task chats', () => {
  it('keeps the earliest first, the latest last and the strongest role, whatever order the writes come in', () => {
    task('t1')
    taskChatRepo.record('p1', 't1', 'c1', 'reported', at(50))
    expect(row('t1', 'c1')).toEqual({ role: 'reported', firstAt: 50, lastAt: 50, userId: 'p1' })
    taskChatRepo.record('p1', 't1', 'c1', 'started', at(40))
    expect(row('t1', 'c1')).toEqual({ role: 'started', firstAt: 40, lastAt: 50, userId: 'p1' })
    // A later report bumps last and keeps the stronger role.
    taskChatRepo.record('p1', 't1', 'c1', 'reported', at(90))
    expect(row('t1', 'c1')).toEqual({ role: 'started', firstAt: 40, lastAt: 90, userId: 'p1' })
    taskChatRepo.record('p1', 't1', 'c1', 'delegated', at(60))
    expect(row('t1', 'c1')).toMatchObject({ role: 'delegated', firstAt: 40, lastAt: 90 })
    taskChatRepo.record('p1', 't1', 'c1', 'created', at(70))
    expect(row('t1', 'c1')).toMatchObject({ role: 'created' })
    taskChatRepo.record('p1', 't1', 'c1', 'delegated', at(100))
    expect(row('t1', 'c1')).toEqual({ role: 'created', firstAt: 40, lastAt: 100, userId: 'p1' })
  })

  it('never throws: a write that cannot land (no such task) is only logged', () => {
    expect(() => taskChatRepo.record('p1', 'missing', 'c1', 'reported')).not.toThrow()
    expect(row('missing', 'c1')).toBeUndefined()
  })

  it('records a bind as delegated when a delegation or a handover of the same profile names the task', () => {
    task('t-plain'); task('t-del'); task('t-hand')
    holder.current!.raw.exec(`INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p1', 'local_user', 'p1', 'P1', 1)`)
    holder.current!.raw.prepare(`INSERT INTO delegations (id, user_id, requester_key, origin_key, origin_kind, target_kind, target_agent_id, channel, root_delegation_id, task_id, created_at, updated_at)
      VALUES ('d1', 'p1', 'r', '[]', 'local_chat', 'kit', 'a2', 'local', 'd1', 't-del', 1, 1)`).run()
    holder.current!.raw.prepare(`INSERT INTO handovers (id, user_id, handover_id, agent_id, folder_path, brief_digest, task_id, created_at, updated_at)
      VALUES ('h1', 'p1', 'hid', 'a2', '/x', 'dg', 't-hand', 1, 1)`).run()
    taskChatRepo.recordBind('p1', 't-plain', 'c1')
    taskChatRepo.recordBind('p1', 't-del', 'c2')
    taskChatRepo.recordBind('p1', 't-hand', 'c3')
    expect(row('t-plain', 'c1')).toMatchObject({ role: 'started' })
    expect(row('t-del', 'c2')).toMatchObject({ role: 'delegated' })
    expect(row('t-hand', 'c3')).toMatchObject({ role: 'delegated' })
  })

  it('counts sessions on the same task file’s rows in other profiles only', () => {
    const file = JSON.stringify({ path: '/a/.cinna/tasks/x.md', readOnlyFields: [], blockedBy: [], digest: 'd' })
    const otherDigest = JSON.stringify({ path: '/a/.cinna/tasks/x.md', readOnlyFields: [], blockedBy: [], digest: 'e' })
    task('mine', 'p1', { localFile: file, assignee: 'a1' })
    task('sib', 'p2', { localFile: otherDigest, assignee: 'a1' })
    task('sib-deleted', 'p3', { localFile: file, assignee: 'a1', deleted: true })
    task('other-agent', 'p4', { localFile: file, assignee: 'a9' })
    task('plain')
    taskChatRepo.record('p1', 'mine', 'c1', 'started')
    taskChatRepo.record('p2', 'sib', 'c2', 'started')
    taskChatRepo.record('p2', 'sib', 'c3', 'reported')
    taskChatRepo.record('p3', 'sib-deleted', 'c4', 'started')
    taskChatRepo.record('p4', 'other-agent', 'c5', 'started')
    expect(taskChatRepo.countOnSiblings('p1', 'mine')).toBe(2)
    expect(taskChatRepo.countOnSiblings('p1', 'plain')).toBe(0)
    // Another profile's own read sees this one's session.
    expect(taskChatRepo.countOnSiblings('p2', 'sib')).toBe(1)
  })

  it('moves a coalesced duplicate’s rows onto the winner, merged', () => {
    task('win'); task('lose')
    taskChatRepo.record('p1', 'win', 'c1', 'reported', at(50))
    taskChatRepo.record('p1', 'lose', 'c1', 'started', at(20))
    taskChatRepo.record('p1', 'lose', 'c1', 'reported', at(80))
    taskChatRepo.record('p1', 'lose', 'c2', 'created', at(10))
    taskChatRepo.moveToTask('p1', 'lose', 'win')
    expect(row('win', 'c1')).toEqual({ role: 'started', firstAt: 20, lastAt: 80, userId: 'p1' })
    expect(row('win', 'c2')).toMatchObject({ role: 'created', firstAt: 10, lastAt: 10 })
    expect(taskChatRepo.listForTask('p1', 'lose')).toEqual([])
  })
})
