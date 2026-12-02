import type Database from 'better-sqlite3'
import { hasTable } from './helpers'

/**
 * A role's precedence, as a SQL expression over `value`: one chat keeps one
 * role per task, the strongest it has had (created > delegated > started >
 * reported). Shared with `taskChatRepo.record`, so the backfill and the live
 * writers merge alike.
 */
export function taskChatRoleRank(value: string): string {
  return `(CASE ${value} WHEN 'created' THEN 4 WHEN 'delegated' THEN 3 WHEN 'started' THEN 2 ELSE 1 END)`
}

/** The merge an upsert into `task_chats` makes: earliest first, latest last, strongest role. */
export const TASK_CHATS_MERGE = `ON CONFLICT(task_id, chat_id) DO UPDATE SET
  first_at = min(task_chats.first_at, excluded.first_at),
  last_at = max(task_chats.last_at, excluded.last_at),
  role = CASE WHEN ${taskChatRoleRank('excluded.role')} > ${taskChatRoleRank('task_chats.role')} THEN excluded.role ELSE task_chats.role END`

/**
 * `task_chats` — every chat that worked on a task: the task page's Started in
 * and Sessions rows (`tasks/taskSessions.ts`).
 *
 * One row per (task row, chat). `user_id` is the **task row's** profile, never
 * the chat's owner: a `__default__` chat is shared into every profile, and the
 * tasks it makes keep the active profile's id. No FK to `chats`, as
 * `tasks.job_id`: a deleted chat keeps its row so the page can say "a deleted
 * chat". Times are Unix seconds, as `tasks` and `messages` keep them.
 * The reported backfill reads `messages` only: past reports in Agent Vault
 * transcripts (`vaultTranscripts`) are not backfilled; live writes cover them.
 *
 * Created with a one-time backfill that runs only in the pass that creates the
 * table, so a replay never rewrites what a later build recorded:
 *
 * 1. `created` from `tasks.created_by_chat_id` (at `created_at`).
 * 2. `started` from `tasks.chat_id` — `delegated` when a delegation or a
 *    handover of the same profile names the task — at
 *    `coalesce(started_at, created_at)`.
 * 3. `reported` from each `tasks_report` call whose stored result is not an
 *    error and is JSON naming a task row (`ref`, or `taskId` for a delegation
 *    report): the exact row id the call resolved, so a folder key is never
 *    re-resolved and the profile is the row's own. Plain-text results (every
 *    refusal) and a result naming no existing row are skipped. First and last
 *    are the earliest and latest such call per (task, chat).
 *
 * Each step merges as the live writer does ({@link TASK_CHATS_MERGE}). Reads
 * `tasks`, `delegations`, `handovers` and `messages`: DML, so it runs after
 * every table exists.
 */
export function migrateTaskChats(sqlite: Database.Database): void {
  if (hasTable(sqlite, 'task_chats')) return
  sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE task_chats (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, chat_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_chats_user_task ON task_chats(user_id, task_id);
    `)
    if (!hasTable(sqlite, 'tasks')) return
    // Every SELECT below has a WHERE: without one, SQLite reads the upsert's
    // `ON CONFLICT` as a join constraint.
    sqlite.exec(`INSERT INTO task_chats (task_id, chat_id, user_id, role, first_at, last_at)
      SELECT t.id, t.created_by_chat_id, t.user_id, 'created', t.created_at, t.created_at
      FROM tasks t WHERE t.created_by_chat_id IS NOT NULL
      ${TASK_CHATS_MERGE}`)
    const delegated = [
      hasTable(sqlite, 'delegations') ? 'EXISTS (SELECT 1 FROM delegations d WHERE d.task_id = t.id AND d.user_id = t.user_id)' : null,
      hasTable(sqlite, 'handovers') ? 'EXISTS (SELECT 1 FROM handovers h WHERE h.task_id = t.id AND h.user_id = t.user_id)' : null
    ].filter(Boolean).join(' OR ') || '0'
    sqlite.exec(`INSERT INTO task_chats (task_id, chat_id, user_id, role, first_at, last_at)
      SELECT t.id, t.chat_id, t.user_id, CASE WHEN ${delegated} THEN 'delegated' ELSE 'started' END,
        coalesce(t.started_at, t.created_at), coalesce(t.started_at, t.created_at)
      FROM tasks t WHERE t.chat_id IS NOT NULL
      ${TASK_CHATS_MERGE}`)
    if (!hasTable(sqlite, 'messages')) return
    // The nested CASE keeps json_type / json_extract off a row json_valid
    // refused: SQLite does not promise to evaluate a WHERE before an
    // expression a join compares, and both throw on malformed JSON.
    sqlite.exec(`INSERT INTO task_chats (task_id, chat_id, user_id, role, first_at, last_at)
      SELECT t.id, r.chat_id, t.user_id, 'reported', min(r.created_at), max(r.created_at)
      FROM (
        SELECT m.chat_id, m.created_at,
          CASE WHEN json_valid(m.content) THEN CASE WHEN json_type(m.content) = 'object'
            THEN coalesce(json_extract(m.content, '$.ref'), json_extract(m.content, '$.taskId')) END END AS task_id
        FROM messages m
        WHERE m.tool_name = 'tasks_report' AND m.tool_error = 0
      ) r
      JOIN tasks t ON t.id = r.task_id
      WHERE r.task_id IS NOT NULL
      GROUP BY t.id, r.chat_id
      ${TASK_CHATS_MERGE}`)
  })()
}
