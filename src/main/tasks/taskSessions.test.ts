import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'

/**
 * `task:sessions` over a real database: the active profile's rows only, each
 * chat resolved as that profile sees it, the origin rule and the count of the
 * same file's sessions in other profiles.
 */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null, running: new Set<string>() }))
vi.mock('../db/client', () => ({ getDb: () => holder.current!.db, getRawSqlite: () => holder.current!.sqlite }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('../services/chatRemoval', () => ({ activeChatRunId: (chatId: string) => (holder.running.has(chatId) ? 'run-1' : null) }))
vi.mock('../services/taskService', async () => {
  const { taskRepo } = await import('../db/tasks')
  const { TaskError } = await import('../errors')
  return {
    taskService: {
      getRow: (userId: string, taskId: string) => {
        const row = taskRepo.getById(userId, taskId)
        if (!row || row.deletedAt) throw new TaskError('not_found', 'Task not found')
        return row
      }
    }
  }
})

const { readTaskSessions } = await import('./taskSessions')
const { taskChatRepo } = await import('../db/taskChats')

const FILE = JSON.stringify({ path: '/agents/itan/.cinna/tasks/ITAN-1.md', readOnlyFields: [], blockedBy: [], digest: 'd' })

beforeEach(() => {
  holder.current = createTestDatabase()
  holder.running.clear()
  holder.current.raw.exec(`
    INSERT INTO users (id, type, username, display_name, created_at) VALUES
      ('acct', 'local_user', 'acct', 'Account', 1), ('other', 'local_user', 'other', 'Other', 1);
    INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at, deleted_at) VALUES
      ('c-open', 'acct', 'Doing it', 'direct', 0, 1, 1, NULL),
      ('c-shared', '__default__', '  ', 'direct', 0, 1, 1, NULL),
      ('c-trash', 'acct', 'Old plan', 'direct', 0, 1, 1, 5),
      ('c-other', 'other', 'Not yours', 'direct', 0, 1, 1, NULL);
    INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at, local_file, assignee_agent_id) VALUES
      ('t1', 'acct', 'Task', 'g', 1, 1, '${FILE}', 'itan'),
      ('t2', 'acct', 'No created', 'g', 1, 1, NULL, NULL),
      ('t-sib', 'other', 'Task', 'g', 1, 1, '${FILE}', 'itan'),
      ('t-theirs', 'other', 'Theirs', 'g', 1, 1, NULL, NULL);
  `)
})
afterEach(() => { holder.current?.close() })

const at = (seconds: number): Date => new Date(seconds * 1000)

describe('task sessions', () => {
  it('resolves each chat as the profile sees it, newest first, with the created one as origin', () => {
    holder.running.add('c-open')
    taskChatRepo.record('acct', 't1', 'c-trash', 'created', at(10))
    taskChatRepo.record('acct', 't1', 'c-open', 'started', at(20))
    taskChatRepo.record('acct', 't1', 'c-open', 'reported', at(60))
    taskChatRepo.record('acct', 't1', 'c-shared', 'reported', at(50))
    taskChatRepo.record('acct', 't1', 'c-other', 'reported', at(40))
    taskChatRepo.record('acct', 't1', 'c-gone', 'delegated', at(30))
    const read = readTaskSessions('acct', 't1')
    expect(read.sessions).toEqual([
      { chatId: 'c-open', title: 'Doing it', running: true, state: 'open', role: 'started', firstAt: 20_000, lastAt: 60_000 },
      // A __default__ chat shared into the profile opens; a blank title is null ("New Chat").
      { chatId: 'c-shared', title: null, running: false, state: 'open', role: 'reported', firstAt: 50_000, lastAt: 50_000 },
      { chatId: null, title: null, running: false, state: 'other_profile', role: 'reported', firstAt: 40_000, lastAt: 40_000 },
      { chatId: null, title: null, running: false, state: 'gone', role: 'delegated', firstAt: 30_000, lastAt: 30_000 },
      { chatId: null, title: 'Old plan', running: false, state: 'trash', role: 'created', firstAt: 10_000, lastAt: 10_000 }
    ])
    expect(read.origin).toEqual(read.sessions[4])
  })

  it('takes the earliest session as origin when none created the task, and null when there is none', () => {
    taskChatRepo.record('acct', 't2', 'c-open', 'reported', at(30))
    taskChatRepo.record('acct', 't2', 'c-trash', 'started', at(20))
    taskChatRepo.record('acct', 't2', 'c-trash', 'reported', at(90))
    expect(readTaskSessions('acct', 't2').origin).toMatchObject({ state: 'trash', firstAt: 20_000 })
    holder.current!.raw.exec("DELETE FROM task_chats WHERE task_id = 't2'")
    expect(readTaskSessions('acct', 't2')).toEqual({ sessions: [], origin: null, otherProfiles: 0 })
  })

  it('returns only the active profile’s rows, counts the same file’s sessions in other profiles, and refuses a task it does not have', () => {
    taskChatRepo.record('acct', 't1', 'c-open', 'started', at(10))
    // A row under another profile on this row (should not happen) and two on the sibling row.
    taskChatRepo.record('other', 't1', 'c-other', 'started', at(10))
    taskChatRepo.record('other', 't-sib', 'c-other', 'started', at(10))
    taskChatRepo.record('other', 't-sib', 'c-x', 'reported', at(11))
    const read = readTaskSessions('acct', 't1')
    expect(read.sessions.map((session) => session.chatId)).toEqual(['c-open'])
    expect(read.otherProfiles).toBe(2)
    expect(readTaskSessions('acct', 't2').otherProfiles).toBe(0)
    expect(() => readTaskSessions('acct', 't-theirs')).toThrow('Task not found')
    expect(() => readTaskSessions('acct', 'missing')).toThrow('Task not found')
  })

  it('reads a shared __default__ chat as another profile’s once the profile stops showing local data', () => {
    taskChatRepo.record('acct', 't1', 'c-shared', 'reported', at(10))
    holder.current!.raw.exec(`INSERT INTO app_settings (key, value, updated_at) VALUES ('showLocalDataInAllProfiles', 'false', 1)`)
    expect(readTaskSessions('acct', 't1').sessions[0]).toMatchObject({ chatId: null, state: 'other_profile' })
  })
})
