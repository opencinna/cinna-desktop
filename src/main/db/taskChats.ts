import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { getDb } from './client'
import { chats, delegations, handovers, taskChats } from './schema'
import { taskChatRoleRank } from './migrations/task-chats'
import { createLogger } from '../logger/logger'
import type { TaskChatRole } from '../../shared/tasks'

const logger = createLogger('task-chats')

export type TaskChatRow = typeof taskChats.$inferSelect

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Every chat that worked on a task (`migrations/task-chats.ts`): the evidence
 * behind the task page's Started in and Sessions rows. `userId` is always the
 * task row's profile (`scope.profileUserId`), never the chat's owner.
 *
 * The writers are bookkeeping beside an operation that has already happened:
 * {@link taskChatRepo.record} and {@link taskChatRepo.recordBind} never throw,
 * so a failed write here never fails a create, a start or a report.
 */
export const taskChatRepo = {
  /**
   * Upsert one (task, chat): first at the earliest, last at the latest, and
   * the role kept by precedence (created > delegated > started > reported).
   */
  record(userId: string, taskId: string, chatId: string, role: TaskChatRole, at: Date = new Date()): void {
    try {
      getDb()
        .insert(taskChats)
        .values({ taskId, chatId, userId, role, firstAt: at, lastAt: at })
        .onConflictDoUpdate({
          target: [taskChats.taskId, taskChats.chatId],
          set: {
            firstAt: sql`min(${taskChats.firstAt}, excluded.first_at)`,
            lastAt: sql`max(${taskChats.lastAt}, excluded.last_at)`,
            role: sql.raw(`CASE WHEN ${taskChatRoleRank('excluded.role')} > ${taskChatRoleRank('task_chats.role')} THEN excluded.role ELSE task_chats.role END`)
          }
        })
        .run()
    } catch (error) {
      logger.warn('a task session could not be recorded', { taskId, chatId, role, error: describe(error) })
    }
  },

  /**
   * A chat bound to a task: `delegated` when the task is a delegation's or a
   * handover's (the executor's chat), else `started`.
   */
  recordBind(userId: string, taskId: string, chatId: string, at: Date = new Date()): void {
    let role: TaskChatRole = 'started'
    try {
      const delegated = getDb().select({ id: delegations.id }).from(delegations)
        .where(and(eq(delegations.userId, userId), eq(delegations.taskId, taskId))).get() ??
        getDb().select({ id: handovers.id }).from(handovers)
          .where(and(eq(handovers.userId, userId), eq(handovers.taskId, taskId))).get()
      if (delegated) role = 'delegated'
    } catch (error) {
      logger.warn('a task session’s role could not be read', { taskId, chatId, error: describe(error) })
    }
    this.record(userId, taskId, chatId, role, at)
  },

  /** A task's rows in one profile, newest `lastAt` first. */
  listForTask(userId: string, taskId: string): TaskChatRow[] {
    return getDb().select().from(taskChats)
      .where(and(eq(taskChats.userId, userId), eq(taskChats.taskId, taskId)))
      .orderBy(desc(taskChats.lastAt))
      .all()
  },

  /**
   * How many sessions the same task file's rows in **other** profiles hold:
   * rows naming the same `local_file.path` and assignee, another `user_id`,
   * not deleted. Zero for a task with no file.
   */
  countOnSiblings(userId: string, taskId: string): number {
    const row = getDb().get<{ n: number }>(sql`
      SELECT count(*) AS n FROM task_chats c
      JOIN tasks s ON s.id = c.task_id AND s.user_id = c.user_id
      JOIN tasks t ON t.id = ${taskId} AND t.user_id = ${userId}
      WHERE s.user_id <> t.user_id AND s.deleted_at IS NULL
        AND t.local_file IS NOT NULL AND s.local_file IS NOT NULL
        AND json_valid(t.local_file) AND json_valid(s.local_file)
        AND json_extract(s.local_file, '$.path') = json_extract(t.local_file, '$.path')
        AND s.assignee_agent_id IS t.assignee_agent_id`)
    return Number(row?.n ?? 0)
  },

  /** Which of these chat ids have a row in `chats` at all, whoever owns it. */
  existingChatIds(chatIds: readonly string[]): Set<string> {
    if (chatIds.length === 0) return new Set()
    const rows = getDb().select({ id: chats.id }).from(chats).where(inArray(chats.id, [...chatIds])).all()
    return new Set(rows.map((row) => row.id))
  },

  /**
   * Drop a task's rows — a task removed right after it was made (a soft
   * delete keeps the row, so the cascade does not). Never throws.
   */
  removeForTask(userId: string, taskId: string): void {
    try {
      getDb().delete(taskChats).where(and(eq(taskChats.userId, userId), eq(taskChats.taskId, taskId))).run()
    } catch (error) {
      logger.warn('a task’s sessions could not be removed', { taskId, error: describe(error) })
    }
  },

  /**
   * Move a task's rows onto another row of the same profile (a coalesced
   * duplicate): merged as {@link taskChatRepo.record} merges, then removed
   * from the loser. Call inside the caller's transaction.
   */
  moveToTask(userId: string, fromTaskId: string, toTaskId: string): void {
    const rows = getDb().select().from(taskChats)
      .where(and(eq(taskChats.userId, userId), eq(taskChats.taskId, fromTaskId))).all()
    for (const row of rows) {
      this.record(userId, toTaskId, row.chatId, row.role, row.firstAt)
      this.record(userId, toTaskId, row.chatId, row.role, row.lastAt)
    }
    getDb().delete(taskChats).where(and(eq(taskChats.userId, userId), eq(taskChats.taskId, fromTaskId))).run()
  }
}
