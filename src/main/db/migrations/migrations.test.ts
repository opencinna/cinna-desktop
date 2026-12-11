import { describe, it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { adaptDatabase } from '../testSupport/nodeSqlite'
import { runAllMigrations } from './index'

/**
 * The fresh-install replay, as section 10 of the review command specifies it:
 * start from an empty database, run the whole chain in `runMigrations()` order,
 * and watch for the failure mode this project actually shipped once — DML whose
 * `ON DELETE CASCADE` chain compiles against a table a later migration creates,
 * which throws `no such table` even with zero rows.
 *
 * These run against `node:sqlite` rather than `better-sqlite3`, whose binding is
 * built for Electron; it is the same SQLite engine and the same statement
 * compiler, which is what the ordering trap is about. See `testSupport/nodeSqlite.ts`.
 */

function freshDatabase(): DatabaseSync {
  const raw = new DatabaseSync(':memory:')
  // Exactly what `initDatabase` does around the pass.
  raw.exec('PRAGMA foreign_keys = OFF')
  runAllMigrations(adaptDatabase(raw))
  raw.exec('PRAGMA foreign_keys = ON')
  return raw
}

describe('local schedule migration', () => {
  it('adds local tables to a populated install and preserves receipts on repeated migration', () => {
    const raw = freshDatabase()
    raw.exec(`DROP TABLE local_schedule_occurrences; DROP TABLE local_schedule_bindings;
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('scheduler-user', 'local_user', 'scheduler-user', 'Scheduler', 1);
      INSERT INTO tasks (id,user_id,title,goal,created_at,updated_at) VALUES ('existing-task','scheduler-user','Existing','Keep work',1,1);`)
    runAllMigrations(adaptDatabase(raw))
    raw.exec(`INSERT INTO local_schedule_bindings (id,user_id,manifest_id,name,definition,revision,job_id,job_fingerprint,job_ids,enabled,watermark)
      VALUES ('binding','scheduler-user','manifest','Daily','{}','revision','job','fingerprint','["job"]',1,42);
      INSERT INTO local_schedule_occurrences (id,binding_id,user_id,civil_key,utc_minute,definition,revision,status,task_id)
      VALUES ('receipt','binding','scheduler-user','UTC|2026-09-12T09:00',42,'{}','revision','interrupted','existing-task');`)
    const before = raw.prepare('SELECT * FROM local_schedule_occurrences').all()
    runAllMigrations(adaptDatabase(raw)); runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare('SELECT * FROM local_schedule_occurrences').all()).toEqual(before)
    expect(raw.prepare('SELECT goal FROM tasks WHERE id = ?').get('existing-task')).toEqual({ goal: 'Keep work' })
    expect(() => raw.exec(`INSERT INTO local_schedule_occurrences (id,binding_id,user_id,civil_key,utc_minute,definition,revision,status)
      VALUES ('duplicate','binding','scheduler-user','UTC|2026-09-12T09:00',43,'{}','new-revision','prepared')`)).toThrow(/UNIQUE/)
    raw.exec("DELETE FROM tasks WHERE id = 'existing-task'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM local_schedule_occurrences').get()).toEqual({ n: 1 })
    raw.exec("DELETE FROM users WHERE id = 'scheduler-user'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM local_schedule_bindings').get()).toEqual({ n: 0 })
    expect(raw.prepare('SELECT COUNT(*) AS n FROM local_schedule_occurrences').get()).toEqual({ n: 0 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})

function tableNames(raw: DatabaseSync): Set<string> {
  const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
    name: string
  }>
  return new Set(rows.map((r) => r.name))
}

function columnNames(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

describe('the migration chain on a fresh install', () => {
  it('replays from an empty database without throwing', () => {
    expect(() => freshDatabase()).not.toThrow()
  })

  it('creates agent_roots and the folder-agent columns', () => {
    const raw = freshDatabase()
    expect(tableNames(raw)).toContain('agent_roots')

    const rootCols = columnNames(raw, 'agent_roots')
    for (const col of ['id', 'user_id', 'path', 'label', 'is_default', 'created_at']) {
      expect(rootCols).toContain(col)
    }

    const agentCols = columnNames(raw, 'agents')
    expect(agentCols).toContain('local_path')
    expect(agentCols).toContain('local_root_id')
    // Added by the last migration in the chain, over a table created early.
    expect(agentCols).toContain('user_id')
    raw.close()
  })

  it('leaves referential integrity intact', () => {
    const raw = freshDatabase()
    const violations = raw.prepare('PRAGMA foreign_key_check').all()
    expect(violations).toEqual([])
    raw.close()
  })

  it('is a no-op the second time — and the third', () => {
    const raw = freshDatabase()
    const before = tableNames(raw)
    const sqlite = adaptDatabase(raw)
    expect(() => runAllMigrations(sqlite)).not.toThrow()
    expect(() => runAllMigrations(sqlite)).not.toThrow()
    expect(tableNames(raw)).toEqual(before)
    expect(columnNames(raw, 'agents')).toContain('local_path')
    raw.close()
  })

  it('re-runs cleanly over a database that already holds rows', () => {
    // The upgrade path: an existing install, not an empty file. A migration
    // that only works against zero rows fails here.
    const raw = freshDatabase()
    raw
      .prepare(
        `INSERT INTO agent_roots (id, user_id, path, label, is_default, created_at)
         VALUES ('r1', '__default__', '/tmp/workshop', 'Agents', 1, ?)`
      )
      .run(Date.now())
    raw
      .prepare(
        `INSERT INTO agents (id, user_id, name, protocol, enabled, source, local_path, local_root_id, created_at)
         VALUES ('folder:abc', '__default__', 'A', 'local-folder', 1, 'folder', '/tmp/workshop/Local/a', 'r1', ?)`
      )
      .run(Date.now())

    expect(() => runAllMigrations(adaptDatabase(raw))).not.toThrow()

    const rows = raw.prepare('SELECT id, local_root_id FROM agents').all()
    expect(rows).toEqual([{ id: 'folder:abc', local_root_id: 'r1' }])
    raw.close()
  })

  it('adds the driver columns', () => {
    const cols = columnNames(freshDatabase(), 'agents')
    expect(cols).toContain('driver')
    expect(cols).toContain('driver_config')
  })

  it('starts a fresh install with only the default user and no agent rows', () => {
    const raw = freshDatabase()
    const users = raw.prepare('SELECT id FROM users').all() as Array<{ id: string }>
    expect(users.map((u) => u.id)).toEqual(['__default__'])
    expect(raw.prepare('SELECT COUNT(*) AS c FROM agent_roots').get()).toEqual({ c: 0 })
    raw.close()
  })
})

describe('agents.driver on an install that predates it', () => {
  /**
   * The upgrade path, not the fresh one: an existing `agents` table with rows of
   * all three sources and no `driver` column. Dropping the columns from a fresh
   * database is the closest node:sqlite gets to a pre-phase-2 file.
   */
  function preDriverDatabase(): DatabaseSync {
    const raw = freshDatabase()
    raw.exec('ALTER TABLE agents DROP COLUMN driver')
    raw.exec('ALTER TABLE agents DROP COLUMN driver_config')
    const insert = raw.prepare(
      `INSERT INTO agents (id, user_id, name, protocol, enabled, source, created_at)
       VALUES (?, '__default__', ?, ?, 1, ?, ?)`
    )
    insert.run('hand-added', 'Hand added', 'a2a', 'local', Date.now())
    insert.run('remote:agent:u1', 'Synced', 'a2a', 'remote', Date.now())
    insert.run('folder:abc', 'Folder', 'local-folder', 'folder', Date.now())
    return raw
  }

  function drivers(raw: DatabaseSync): Record<string, string | null> {
    const rows = raw.prepare('SELECT id, driver FROM agents').all() as Array<{
      id: string
      driver: string | null
    }>
    return Object.fromEntries(rows.map((r) => [r.id, r.driver]))
  }

  function launchers(raw: DatabaseSync): Record<string, string | null> {
    const rows = raw.prepare('SELECT id, driver_config FROM agents').all() as Array<{
      id: string
      driver_config: string | null
    }>
    return Object.fromEntries(
      rows.map((r) => [
        r.id,
        r.driver_config ? ((JSON.parse(r.driver_config).launcher as string) ?? null) : null
      ])
    )
  }

  it('maps every row to the driver its source runs on, and every folder to a launcher', () => {
    const raw = preDriverDatabase()
    runAllMigrations(adaptDatabase(raw))
    expect(drivers(raw)).toEqual({
      'hand-added': 'a2a',
      'remote:agent:u1': 'a2a',
      // One driver for every folder agent since phase 3; which engine it runs
      // is a setting of that driver, not an identity.
      'folder:abc': 'acp'
    })
    expect(launchers(raw)).toEqual({
      'hand-added': null,
      'remote:agent:u1': null,
      // The default engine; the scanner writes the engine the folder names.
      'folder:abc': 'opencode'
    })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })

  it('is a no-op on replay', () => {
    const raw = preDriverDatabase()
    const sqlite = adaptDatabase(raw)
    runAllMigrations(sqlite)
    const once = drivers(raw)
    const onceLaunchers = launchers(raw)
    expect(() => runAllMigrations(sqlite)).not.toThrow()
    expect(drivers(raw)).toEqual(once)
    expect(launchers(raw)).toEqual(onceLaunchers)
    raw.close()
  })

  it('carries a Claude row’s engine into its launcher rather than losing it', () => {
    // The phase-3 collapse: `driver` stops naming the engine, so the engine has
    // to be somewhere before it is overwritten. A Claude folder that came back
    // as the default engine would run on the wrong one until its next rescan.
    const raw = freshDatabase()
    raw
      .prepare(
        `INSERT INTO agents (id, user_id, name, protocol, enabled, source, driver, created_at)
         VALUES ('folder:claude', '__default__', 'C', 'local-folder', 1, 'folder', 'claude', ?)`
      )
      .run(Date.now())
    runAllMigrations(adaptDatabase(raw))
    expect(drivers(raw)).toEqual({ 'folder:claude': 'acp' })
    expect(launchers(raw)).toEqual({ 'folder:claude': 'claude' })
    raw.close()
  })

  it('leaves a driver_config another build wrote alone', () => {
    // Nothing wrote one before phase 3, so a value here is from a newer build
    // or a repair — both of which know more than a backfill does.
    const raw = freshDatabase()
    raw
      .prepare(
        `INSERT INTO agents (id, user_id, name, protocol, enabled, source, driver, driver_config, created_at)
         VALUES ('folder:x', '__default__', 'X', 'local-folder', 1, 'folder', 'opencode', '{"launcher":"gemini"}', ?)`
      )
      .run(Date.now())
    runAllMigrations(adaptDatabase(raw))
    expect(drivers(raw)).toEqual({ 'folder:x': 'acp' })
    expect(launchers(raw)).toEqual({ 'folder:x': 'gemini' })
    raw.close()
  })

  it('leaves a row already on acp exactly as it is', () => {
    const raw = freshDatabase()
    raw
      .prepare(
        `INSERT INTO agents (id, user_id, name, protocol, enabled, source, driver, driver_config, created_at)
         VALUES ('folder:acp', '__default__', 'A', 'local-folder', 1, 'folder', 'acp', '{"launcher":"claude"}', ?)`
      )
      .run(Date.now())
    runAllMigrations(adaptDatabase(raw))
    expect(drivers(raw)).toEqual({ 'folder:acp': 'acp' })
    expect(launchers(raw)).toEqual({ 'folder:acp': 'claude' })
    raw.close()
  })
})

describe('chats.pinned_rank and chats.sort_key on an install that predates them', () => {
  it('adds both as nullable REAL columns and keeps the rows, replay after replay', () => {
    const raw = freshDatabase()
    raw.exec('ALTER TABLE chats DROP COLUMN pinned_rank')
    raw.exec('ALTER TABLE chats DROP COLUMN sort_key')
    raw
      .prepare(
        `INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at)
         VALUES ('c-1', '__default__', 'A chat', 'direct', 0, 1, 1)`
      )
      .run()
    const sqlite = adaptDatabase(raw)
    runAllMigrations(sqlite)
    expect(() => runAllMigrations(sqlite)).not.toThrow()
    const cols = raw.prepare("PRAGMA table_info('chats')").all() as Array<{ name: string; type: string; notnull: number }>
    for (const name of ['pinned_rank', 'sort_key']) {
      expect(cols.find((col) => col.name === name)).toMatchObject({ type: 'REAL', notnull: 0 })
    }
    expect(raw.prepare('SELECT id, pinned_rank, sort_key FROM chats').all()).toEqual([{ id: 'c-1', pinned_rank: null, sort_key: null }])
    raw.close()
  })
})

describe('chats.router on an install that predates it', () => {
  /**
   * The upgrade path for phase 4: an existing `chats` table whose only record of
   * how a chat routes is the `orchestrated` boolean.
   *
   * The migration runs after `migrateChats`, which is what creates the column it
   * backfills from, so the fixture has to reach back past both: create the chain
   * once, then drop `router` and reinstate whatever `orchestrated` said.
   */
  function chatsWithoutRouter(): DatabaseSync {
    const raw = freshDatabase()
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec('ALTER TABLE chats DROP COLUMN router')
    raw.exec('ALTER TABLE chats ADD COLUMN orchestrated INTEGER NOT NULL DEFAULT 0')
    const now = Date.now()
    for (const [id, orchestrated, agentId] of [
      ['c-plain', 0, null],
      ['c-agent', 0, 'a-1'],
      ['c-orch', 1, null]
    ] as Array<[string, number, string | null]>) {
      raw
        .prepare(
          `INSERT INTO chats (id, user_id, title, agent_id, orchestrated, hidden_from_list, created_at, updated_at)
           VALUES (?, '__default__', 'A chat', ?, ?, 0, ?, ?)`
        )
        .run(id, agentId, orchestrated, now, now)
    }
    return raw
  }

  function routers(raw: DatabaseSync): Record<string, string> {
    const rows = raw.prepare('SELECT id, router FROM chats ORDER BY id').all() as Array<{
      id: string
      router: string
    }>
    return Object.fromEntries(rows.map((r) => [r.id, r.router]))
  }

  it('backfills the two values the old flag could say, and invents no third', () => {
    const raw = chatsWithoutRouter()
    runAllMigrations(adaptDatabase(raw))
    expect(routers(raw)).toEqual({
      // A chat with no agent and no flag is "direct to the local model".
      'c-plain': 'direct',
      // A bound agent, answering directly — unchanged.
      'c-agent': 'direct',
      'c-orch': 'coordinator'
    })
    // `human` is reachable only by a gesture the user makes after the upgrade:
    // nothing in an old row says which of several agents was being addressed.
    expect(Object.values(routers(raw))).not.toContain('human')
    raw.close()
  })

  it('does not drag a chat back to coordinator on a later boot', () => {
    // The backfill is guarded by the `ADD COLUMN`, not by a predicate on the
    // data, so a chat the user has since moved off `coordinator` stays moved —
    // while `orchestrated` still says what it said before the router existed.
    const raw = chatsWithoutRouter()
    runAllMigrations(adaptDatabase(raw))
    raw.prepare("UPDATE chats SET router = 'human' WHERE id = 'c-orch'").run()
    runAllMigrations(adaptDatabase(raw))
    expect(routers(raw)['c-orch']).toBe('human')
    raw.close()
  })

  it('creates the per-agent catch-up cursor table', () => {
    const raw = freshDatabase()
    expect(tableNames(raw)).toContain('chat_agent_cursors')
    expect(columnNames(raw, 'chat_agent_cursors')).toEqual(
      new Set(['chat_id', 'agent_id', 'last_message_id', 'updated_at'])
    )
    raw.close()
  })

  it('cascades a cursor away with the chat — and with the agent — it belongs to', () => {
    const raw = freshDatabase()
    const now = Date.now()
    raw
      .prepare(
        `INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at)
         VALUES ('c-1', '__default__', 'A chat', 'human', 0, ?, ?)`
      )
      .run(now, now)
    raw
      .prepare(
        `INSERT INTO agents (id, user_id, name, protocol, enabled, source, created_at)
         VALUES ('a-1', '__default__', 'A', 'a2a', 1, 'local', ?)`
      )
      .run(now)
    raw
      .prepare(
        `INSERT INTO chat_agent_cursors (chat_id, agent_id, last_message_id, updated_at)
         VALUES ('c-1', 'a-1', 'm-9', ?)`
      )
      .run(now)

    // Removing the agent takes its cursor with it. Without that reference a
    // deleted-then-recreated agent id would inherit a cursor pointing into a
    // conversation it never had, and be told it had already seen it.
    raw.prepare("DELETE FROM agents WHERE id = 'a-1'").run()
    expect(raw.prepare('SELECT COUNT(*) AS c FROM chat_agent_cursors').get()).toEqual({ c: 0 })

    raw
      .prepare(
        `INSERT INTO agents (id, user_id, name, protocol, enabled, source, created_at)
         VALUES ('a-1', '__default__', 'A', 'a2a', 1, 'local', ?)`
      )
      .run(now)
    raw
      .prepare(
        `INSERT INTO chat_agent_cursors (chat_id, agent_id, last_message_id, updated_at)
         VALUES ('c-1', 'a-1', 'm-9', ?)`
      )
      .run(now)
    raw.prepare("DELETE FROM chats WHERE id = 'c-1'").run()
    expect(raw.prepare('SELECT COUNT(*) AS c FROM chat_agent_cursors').get()).toEqual({ c: 0 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})

describe('tasks on an install that predates them', () => {
  it('creates both tables with the columns the phase specifies', () => {
    const raw = freshDatabase()
    expect(tableNames(raw)).toContain('tasks')
    expect(tableNames(raw)).toContain('task_input_requests')

    const taskCols = columnNames(raw, 'tasks')
    for (const col of [
      'id',
      'user_id',
      'title',
      'goal',
      'description',
      'status',
      'priority',
      'router',
      // Provenance and who-runs-it-now are two columns on purpose.
      'origin',
      'executor',
      'executor_device',
      'chat_id',
      'assignee_agent_id',
      'assignee_name',
      'assignee_kind',
      'assignee_ref',
      'parent_task_id',
      'job_id',
      'job_run_id',
      'remote_adapter',
      'remote_id',
      'remote_key',
      'remote_url',
      'remote_state',
      'remote_synced_at',
      'remote_dirty',
      'handoff_note',
      'artifacts',
      'budget',
      'error_message',
      'created_at',
      'updated_at',
      'started_at',
      'finished_at',
      'deleted_at'
    ]) {
      expect(taskCols).toContain(col)
    }

    // No column names a particular remote system: the binding is an adapter id
    // plus opaque state, so the next integration adds a file, not a column.
    expect([...taskCols].filter((c) => c.includes('cinna'))).toEqual([])

    expect(columnNames(raw, 'task_input_requests')).toEqual(
      new Set([
        'id',
        'task_id',
        'chat_id',
        'agent_id',
        'root_run_id',
        'invocation_id',
        'delivery_owner',
        'request',
        'resume',
        'status',
        'resolution',
        'created_at',
        'resolved_at',
        'queued_answer',
        'queued_at',
        'queued_error'
      ])
    )
    raw.close()
  })

  it('adds task_id to job_runs without touching the cinna mirrors', () => {
    const raw = freshDatabase()
    const runCols = columnNames(raw, 'job_runs')
    expect(runCols).toContain('task_id')
    // Kept for one phase as mirrors of the task's remote binding, so a
    // downgrade to the previous build still finds the remote task.
    expect(runCols).toContain('cinna_task_id')
    expect(runCols).toContain('cinna_short_code')
    raw.close()
  })

  it('replays over a database that already holds a task', () => {
    const raw = freshDatabase()
    const now = Date.now()
    raw
      .prepare(
        `INSERT INTO tasks (id, user_id, title, goal, status, priority, router, origin, executor,
                            assignee_kind, created_at, updated_at)
         VALUES ('t-1', '__default__', 'Ship it', 'Ship the thing', 'in_progress', 'high',
                 'direct', 'local', 'desktop', 'agent', ?, ?)`
      )
      .run(now, now)
    raw
      .prepare(
        `INSERT INTO task_input_requests (id, task_id, chat_id, agent_id, request, resume, status, created_at)
         VALUES ('per_1', 't-1', 'c-1', 'a-1', '{"kind":"permission","action":"bash","resources":[]}',
                 'reply', 'open', ?)`
      )
      .run(now)

    expect(() => runAllMigrations(adaptDatabase(raw))).not.toThrow()
    expect(raw.prepare('SELECT COUNT(*) AS c FROM tasks').get()).toEqual({ c: 1 })
    expect(raw.prepare('SELECT COUNT(*) AS c FROM task_input_requests').get()).toEqual({ c: 1 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })

  it('cascades an ask away with its task, and releases a task from its deleted chat', () => {
    const raw = freshDatabase()
    const now = Date.now()
    raw
      .prepare(
        `INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at)
         VALUES ('c-1', '__default__', 'A chat', 'direct', 1, ?, ?)`
      )
      .run(now, now)
    raw
      .prepare(
        `INSERT INTO tasks (id, user_id, title, goal, status, priority, router, origin, executor,
                            assignee_kind, chat_id, created_at, updated_at)
         VALUES ('t-1', '__default__', 'Ship it', 'Ship the thing', 'blocked', 'normal',
                 'direct', 'local', 'desktop', 'model', 'c-1', ?, ?)`
      )
      .run(now, now)
    raw
      .prepare(
        `INSERT INTO task_input_requests (id, task_id, chat_id, agent_id, request, resume, status, created_at)
         VALUES ('per_1', 't-1', 'c-1', 'a-1', '{"kind":"permission","action":"bash","resources":[]}',
                 'reply', 'open', ?)`
      )
      .run(now)

    // A task outlives its chat — that is the whole point of it — so the chat
    // reference is SET NULL, not CASCADE.
    raw.prepare("DELETE FROM chats WHERE id = 'c-1'").run()
    expect(raw.prepare("SELECT chat_id FROM tasks WHERE id = 't-1'").get()).toEqual({
      chat_id: null
    })
    expect(raw.prepare('SELECT COUNT(*) AS c FROM tasks').get()).toEqual({ c: 1 })

    // An ask is meaningless without the task it is asking about.
    raw.prepare("DELETE FROM tasks WHERE id = 't-1'").run()
    expect(raw.prepare('SELECT COUNT(*) AS c FROM task_input_requests').get()).toEqual({ c: 0 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})

describe('input request ownership on an existing install', () => {
  it('rebuilds the old NOT NULL agent column without losing open or answered requests', () => {
    const raw = freshDatabase()
    raw.exec(`DROP TABLE task_input_requests;
      CREATE TABLE task_input_requests (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL, agent_id TEXT NOT NULL, request TEXT NOT NULL,
        resume TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', resolution TEXT,
        created_at INTEGER NOT NULL, resolved_at INTEGER
      );
      INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at)
        VALUES ('old-task', '__default__', 'Task', 'Goal', 1, 1);
      INSERT INTO task_input_requests VALUES
        ('open-ask', 'old-task', 'chat', 'agent', '{"kind":"question","questions":[]}', 'next_message', 'open', NULL, 12, NULL),
        ('answered-ask', 'old-task', 'chat', 'agent', '{"kind":"question","questions":[]}', 'reply', 'answered', '{"kind":"question","answers":[["yes"]]}', 10, 11);`)
    const before = raw.prepare('SELECT * FROM task_input_requests ORDER BY id').all()
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare('SELECT * FROM task_input_requests ORDER BY id').all()).toEqual(before.map((row) => ({
      ...row, delivery_owner: 'driver', root_run_id: null, invocation_id: null,
      queued_answer: null, queued_at: null, queued_error: null
    })))
    expect(() => raw.prepare(`INSERT INTO task_input_requests (id, task_id, chat_id, agent_id, delivery_owner, request, resume, created_at)
      VALUES ('gate', 'old-task', 'chat', NULL, 'runner', '{"kind":"question","questions":[]}', 'reply', 15)`).run()).not.toThrow()
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.prepare("DELETE FROM tasks WHERE id = 'old-task'").run()
    expect(raw.prepare('SELECT COUNT(*) AS count FROM task_input_requests').get()).toEqual({ count: 0 })
    raw.close()
  })

  it('preserves legacy requests without assigning them to a new run, and replays idempotently', () => {
    const raw = freshDatabase()
    raw.exec('DROP INDEX idx_task_input_requests_run')
    raw.exec('ALTER TABLE task_input_requests DROP COLUMN root_run_id')
    raw.exec('ALTER TABLE task_input_requests DROP COLUMN invocation_id')
    raw.exec(`INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at)
      VALUES ('legacy-task', '__default__', 'Task', 'Goal', 1, 1)`)
    const request = JSON.stringify({ kind: 'permission', action: 'bash', resources: ['build'] })
    raw.prepare(`INSERT INTO task_input_requests (id, task_id, chat_id, agent_id, request, resume, status, created_at)
      VALUES ('legacy-ask', 'legacy-task', 'legacy-chat', 'legacy-agent', ?, 'reply', 'open', 42)`).run(request)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare('SELECT * FROM task_input_requests').all()).toEqual([{
      id: 'legacy-ask', task_id: 'legacy-task', chat_id: 'legacy-chat', agent_id: 'legacy-agent',
      request, resume: 'reply', status: 'open', resolution: null, created_at: 42, resolved_at: null,
      root_run_id: null, invocation_id: null, delivery_owner: 'driver',
      queued_answer: null, queued_at: null, queued_error: null
    }])
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})


describe('handovers on an install that has the table already', () => {
  it('adds the missing-brief column to a table created before it existed', () => {
    /*
      `CREATE TABLE IF NOT EXISTS` does nothing to a table that is there, so a
      machine that ran a development build of the feature before this column
      existed would be one column short for ever — every read of the row would
      throw. Mutation: drop the guarded ALTER and this fails.
    */
    const raw = freshDatabase()
    raw.exec('DROP TABLE handovers')
    raw.exec(`CREATE TABLE handovers (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      folder_path TEXT NOT NULL,
      handover_id TEXT NOT NULL,
      task_id TEXT,
      origin_chat_id TEXT,
      group_id TEXT,
      state TEXT NOT NULL DEFAULT 'seen',
      brief_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`)
    runAllMigrations(adaptDatabase(raw))

    const columns = raw.prepare("SELECT name FROM pragma_table_info('handovers')").all() as {
      name: string
    }[]
    expect(columns.map((column) => column.name)).toContain('brief_missing_at')
    // And twice over: the guard is what keeps a second run from throwing.
    expect(() => runAllMigrations(adaptDatabase(raw))).not.toThrow()
    raw.close()
  })
})

/**
 * The shape the table had when phase 2 of the feature landed, against the
 * shape it has now.
 *
 * Every column below was added by a later development build, and `CREATE TABLE
 * IF NOT EXISTS` does nothing to a table that already exists: a machine that
 * ran any intermediate build is short every one of them, for ever, and every
 * read of a row throws. Mutation: remove any entry from `ADDED_COLUMNS` in
 * `migrations/handovers.ts` and this names it.
 */
describe('handovers on an install that stopped at phase 2', () => {
  it('adds every column the feature has grown since, and its indexes', () => {
    const raw = freshDatabase()
    raw.exec('DROP TABLE handovers')
    raw.exec(`CREATE TABLE handovers (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      folder_path TEXT NOT NULL,
      handover_id TEXT NOT NULL,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      origin_agent_id TEXT,
      origin_chat_id TEXT,
      origin_task_id TEXT,
      depth INTEGER NOT NULL DEFAULT 1,
      group_id TEXT,
      execution TEXT NOT NULL DEFAULT 'ask',
      state TEXT NOT NULL DEFAULT 'seen',
      refusal_reason TEXT,
      warning TEXT,
      brief_digest TEXT NOT NULL,
      report_digest TEXT,
      report_status TEXT,
      gate_request_id TEXT,
      gate_chat_id TEXT,
      run_id TEXT,
      last_scanned_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(agent_id, handover_id)
    )`)
    runAllMigrations(adaptDatabase(raw))

    const columns = new Set(
      (raw.prepare("SELECT name FROM pragma_table_info('handovers')").all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    for (const name of [
      'summary',
      'revisions_delivered',
      'brief_stat',
      'report_stat',
      'woke_at',
      'wake_run_id',
      'gate_chat_id',
      'run_id',
      'brief_missing_at',
      'last_scanned_at'
    ]) {
      expect([name, columns.has(name)]).toEqual([name, true])
    }

    // Every one of them is writable, which is the thing the column list is a
    // proxy for.
    raw.exec(`INSERT INTO users (id, type, username, display_name, created_at) VALUES ('phase2-user', 'local_user', 'phase2-user', 'P', 1);`)
    raw.exec(`INSERT INTO handovers (id,user_id,agent_id,folder_path,handover_id,task_id,depth,execution,state,brief_digest,brief_stat,report_stat,summary,revisions_delivered,woke_at,wake_run_id,brief_missing_at,created_at,updated_at)
      VALUES ('row-p2','phase2-user','folder:external:root:.','/p','20260917-1200-retry',NULL,1,'ask','done','digest','1:2','3:4','Retry added','["001.md"]',5,'run-9',6,1,1)`)
    expect(raw.prepare("SELECT brief_stat, report_stat, summary FROM handovers WHERE id = 'row-p2'").get())
      .toEqual({ brief_stat: '1:2', report_stat: '3:4', summary: 'Retry added' })

    // The group index is over two of the columns above: created with the table
    // it would have thrown on a shape that did not have them yet.
    const indexes = (raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='handovers'").all() as {
      name: string
    }[]).map((index) => index.name)
    expect(indexes).toContain('idx_handovers_group')

    // And twice over: the guards are what keep a second run from throwing.
    expect(() => runAllMigrations(adaptDatabase(raw))).not.toThrow()
    raw.close()
  })
})

describe('handovers on an install that predates them', () => {
  it('creates the table, dedupes on (agent_id, handover_id) and keeps the row when the task goes', () => {
    const raw = freshDatabase()
    raw.exec(`DROP TABLE handovers;
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('handover-user', 'local_user', 'handover-user', 'H', 1);
      INSERT INTO tasks (id,user_id,title,goal,created_at,updated_at) VALUES ('brief-task','handover-user','Retry','Add retry',1,1);`)
    runAllMigrations(adaptDatabase(raw))
    raw.exec(`INSERT INTO handovers (id,user_id,agent_id,folder_path,handover_id,task_id,depth,execution,state,brief_digest,created_at,updated_at)
      VALUES ('row-1','handover-user','folder:external:root:.','/p','20260917-1200-retry','brief-task',1,'ask','gated','digest',1,1)`)

    // One brief, one task, forever: the index is what enforces it, not a read
    // the next scan could race.
    expect(() => raw.exec(`INSERT INTO handovers (id,user_id,agent_id,folder_path,handover_id,task_id,depth,execution,state,brief_digest,created_at,updated_at)
      VALUES ('row-2','handover-user','folder:external:root:.','/p','20260917-1200-retry',NULL,1,'ask','seen','digest',2,2)`)).toThrow(/UNIQUE/)

    // A deleted task must not make the brief look new again, so the reference
    // is SET NULL and the row survives to keep holding the unique pair.
    raw.prepare("DELETE FROM tasks WHERE id = 'brief-task'").run()
    expect(raw.prepare('SELECT id, task_id FROM handovers').all()).toEqual([{ id: 'row-1', task_id: null }])

    // The wake columns: set once, when the origin is told how it ended.
    raw.prepare("UPDATE handovers SET woke_at = 99, wake_run_id = 'run-1' WHERE id = 'row-1'").run()
    expect(raw.prepare('SELECT woke_at, wake_run_id FROM handovers').get())
      .toEqual({ woke_at: 99, wake_run_id: 'run-1' })

    // And the column that says the brief is no longer on disk.
    raw.prepare("UPDATE handovers SET brief_missing_at = 42 WHERE id = 'row-1'").run()
    expect(raw.prepare('SELECT brief_missing_at FROM handovers').get())
      .toEqual({ brief_missing_at: 42 })

    runAllMigrations(adaptDatabase(raw)); runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare('SELECT COUNT(*) AS n FROM handovers').get()).toEqual({ n: 1 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // The profile owns its handovers: dropping the user takes them with it.
    raw.prepare("DELETE FROM users WHERE id = 'handover-user'").run()
    expect(raw.prepare('SELECT COUNT(*) AS n FROM handovers').get()).toEqual({ n: 0 })
    raw.close()
  })

  it('accepts a handover-owned input request with no agent', () => {
    const raw = freshDatabase()
    raw.exec(`INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at)
      VALUES ('gate-task', '__default__', 'Task', 'Goal', 1, 1)`)
    expect(() => raw.prepare(`INSERT INTO task_input_requests (id, task_id, chat_id, agent_id, delivery_owner, request, resume, created_at)
      VALUES ('handover:row-1', 'gate-task', 'gate-chat', NULL, 'handover', '{"kind":"question","questions":[]}', 'reply', 15)`).run()).not.toThrow()
    raw.close()
  })
})

describe('retired chat routing mirror', () => {
  it('is absent on fresh installs and never added back on repeated startup', () => {
    const raw = freshDatabase()
    expect(columnNames(raw, 'chats')).not.toContain('orchestrated')
    runAllMigrations(adaptDatabase(raw))
    expect(columnNames(raw, 'chats')).not.toContain('orchestrated')
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })

  it('preserves an already-routed populated chat even when its old mirror disagrees', () => {
    const raw = freshDatabase()
    raw.exec(`ALTER TABLE chats ADD COLUMN orchestrated INTEGER NOT NULL DEFAULT 0;
      INSERT INTO chats (id,user_id,title,router,orchestrated,created_at,updated_at)
      VALUES ('retained','__default__','Keep route','human',1,1,1);`)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT title,router FROM chats WHERE id = 'retained'").get())
      .toEqual({ title: 'Keep route', router: 'human' })
    expect(columnNames(raw, 'chats')).not.toContain('orchestrated')
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})

describe('session telemetry', () => {
  it('adds the per-chat table and the per-message column, on a fresh install and an existing one', () => {
    const raw = freshDatabase()
    expect(columnNames(raw, 'session_telemetry')).toEqual(new Set(['chat_id', 'json', 'updated_at']))
    expect(columnNames(raw, 'messages')).toContain('telemetry')

    // An install from before: neither exists yet, and a message row is kept.
    raw.exec(`DROP TABLE session_telemetry; ALTER TABLE messages DROP COLUMN telemetry;
      INSERT INTO chats (id,user_id,title,created_at,updated_at) VALUES ('c1','__default__','Chat',1,1);
      INSERT INTO messages (id,chat_id,role,content,sort_order,created_at) VALUES ('m1','c1','assistant','Hi',0,1);`)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT content, telemetry FROM messages WHERE id = 'm1'").get()).toEqual({ content: 'Hi', telemetry: null })

    // A chat's telemetry goes with the chat.
    raw.exec(`INSERT INTO session_telemetry (chat_id,json,updated_at) VALUES ('c1','{}',1)`)
    raw.exec("DELETE FROM chats WHERE id = 'c1'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM session_telemetry').get()).toEqual({ n: 0 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})

describe('task dispatcher runs in flight on an install from before up_to', () => {
  it('moves each recorded run to its own table, adds max_runs, and replays idempotently', () => {
    // Mutation: drop the copy into `agent_task_dispatch_runs` → the interrupted runs are lost at boot.
    const raw = freshDatabase()
    raw.exec(`DROP TABLE agent_task_dispatch; DROP TABLE agent_task_dispatch_runs;
      CREATE TABLE agent_task_dispatch (
        user_id TEXT NOT NULL, agent_id TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'manual',
        paused_reason TEXT, paused_task_id TEXT, paused_at INTEGER,
        active_task_id TEXT, active_chat_id TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, agent_id));
      INSERT INTO agent_task_dispatch (user_id, agent_id, mode, active_task_id, active_chat_id, updated_at)
        VALUES ('u1', 'queue-agent', 'one', 't-queue', 'c-queue', 10),
               ('u1', 'manual-agent', 'manual', 't-manual', NULL, 20),
               ('u1', 'idle-agent', 'one', NULL, NULL, 30);`)
    runAllMigrations(adaptDatabase(raw))
    const runs = (): unknown[] => raw.prepare('SELECT * FROM agent_task_dispatch_runs ORDER BY task_id').all()
    expect(runs()).toEqual([
      { user_id: 'u1', agent_id: 'manual-agent', task_id: 't-manual', chat_id: null, started_at: 20 },
      { user_id: 'u1', agent_id: 'queue-agent', task_id: 't-queue', chat_id: 'c-queue', started_at: 10 }
    ])
    // The run Run next started in Manual is kept; the row it alone kept alive is not (no row = manual).
    expect(raw.prepare('SELECT agent_id, mode, max_runs, active_task_id, active_chat_id FROM agent_task_dispatch ORDER BY agent_id').all()).toEqual([
      { agent_id: 'idle-agent', mode: 'one', max_runs: null, active_task_id: null, active_chat_id: null },
      { agent_id: 'queue-agent', mode: 'one', max_runs: null, active_task_id: null, active_chat_id: null }
    ])
    runAllMigrations(adaptDatabase(raw))
    expect(runs()).toHaveLength(2)
    raw.close()
  })

  it('creates the table with max_runs and without the legacy columns on a fresh install', () => {
    const raw = freshDatabase()
    const columns = (raw.prepare("SELECT name FROM pragma_table_info('agent_task_dispatch')").all() as { name: string }[]).map((c) => c.name)
    expect(columns).toContain('max_runs')
    expect(columns).not.toContain('active_task_id')
    expect(tableNames(raw).has('agent_task_dispatch_runs')).toBe(true)
    raw.close()
  })
})

describe('chats.origin and tasks.started_by_user on an install that predates them', () => {
  function chatsWithoutOrigin(): DatabaseSync {
    const raw = freshDatabase()
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec('ALTER TABLE chats DROP COLUMN origin')
    raw.exec('ALTER TABLE tasks DROP COLUMN started_by_user')
    const chat = raw.prepare(`INSERT INTO chats (id, user_id, title, router, hidden_from_list, originating_job_run_id, created_at, updated_at)
      VALUES (?, 'u', ?, 'direct', ?, ?, 1, 1)`)
    const task = raw.prepare(`INSERT INTO tasks (id, user_id, title, goal, chat_id, job_run_id, created_by_agent_id, dispatch_agent_id, parent_task_id, created_at, updated_at)
      VALUES (?, 'u', ?, 'goal', ?, ?, ?, ?, ?, 1, 1)`)
    chat.run('plain', 'Hand-opened', 0, null)
    const message = raw.prepare(`INSERT INTO messages (id, chat_id, role, content, sort_order, created_at) VALUES (?, ?, 'user', 'x', ?, ?)`)
    // Talked in before the Inbox attached a task on the first ask: the user's.
    chat.run('asked', 'Hand-opened, task attached by an ask', 0, null)
    message.run('m-asked', 'asked', 0, 0)
    task.run('t-asked', 'Ask', 'asked', null, null, null, null)
    // A queue run the dispatcher has released (`dispatch_agent_id` cleared):
    // its first message is the task's own, in the second the task was made.
    chat.run('released', 'Dispatched, then released', 0, null)
    task.run('t-released', 'Released', 'released', null, null, null, null)
    message.run('m-released-1', 'released', 0, 1)
    message.run('m-released-2', 'released', 1, 5)
    chat.run('job-hidden', 'Job run', 1, null)
    chat.run('job-run', 'Job run, moved to Chats', 0, 'run-1')
    chat.run('by-job', 'Task of a job', 0, null)
    task.run('t-job', 'Job task', 'by-job', 'run-2', null, null, null)
    chat.run('by-agent', 'Task from tasks_create', 0, null)
    task.run('t-agent', 'Agent task', 'by-agent', null, 'agent-1', null, null)
    chat.run('by-queue', 'Dispatched task', 0, null)
    task.run('t-queue', 'Queued task', 'by-queue', null, null, 'agent-1', null)
    chat.run('subtask', 'Subtask', 0, null)
    task.run('t-sub', 'Subtask', 'subtask', null, null, null, 't-job')
    chat.run('delegated', 'Delegated executor', 0, null)
    task.run('t-deleg', 'Delegated', 'delegated', null, null, null, null)
    chat.run('handed', 'Handover executor', 0, null)
    task.run('t-hand', 'Handed over', 'handed', null, null, null, null)
    chat.run('d-gate', 'Delegation gate', 1, null)
    chat.run('h-gate', 'Handover gate', 1, null)
    raw.exec(`INSERT INTO delegations (id, user_id, requester_key, origin_key, origin_kind, target_kind, target_agent_id, channel, root_delegation_id, task_id, gate_chat_id, created_at, updated_at)
      VALUES ('d-1', 'u', 'k', '[]', 'local_chat', 'agent', 'agent-2', 'local', 'd-1', 't-deleg', 'd-gate', 1, 1)`)
    raw.exec(`INSERT INTO handovers (id, user_id, agent_id, folder_path, handover_id, task_id, brief_digest, gate_chat_id, created_at, updated_at)
      VALUES ('h-1', 'u', 'agent-3', '/x', 'h', 't-hand', 'digest', 'h-gate', 1, 1)`)
    return raw
  }

  const origins = (raw: DatabaseSync): Record<string, string> =>
    Object.fromEntries((raw.prepare('SELECT id, origin FROM chats ORDER BY id').all() as Array<{ id: string; origin: string }>)
      .map((row) => [row.id, row.origin]))

  it('backfills who opened each chat from what the row and its task say', () => {
    const raw = chatsWithoutOrigin()
    runAllMigrations(adaptDatabase(raw))
    expect(origins(raw)).toEqual({
      plain: 'user',
      // A task an Inbox ask attached to a hand-opened chat does not make it a task's chat.
      asked: 'user',
      'job-hidden': 'job',
      'job-run': 'job',
      'by-job': 'task',
      'by-agent': 'task',
      'by-queue': 'task',
      released: 'task',
      subtask: 'task',
      delegated: 'task',
      handed: 'task',
      'd-gate': 'delegation',
      'h-gate': 'handover'
    })
    const cols = raw.prepare("PRAGMA table_info('chats')").all() as Array<{ name: string; notnull: number; dflt_value: string }>
    expect(cols.find((col) => col.name === 'origin')).toMatchObject({ notnull: 1, dflt_value: "'user'" })
    // No task was started by the user before the column existed.
    expect(raw.prepare('SELECT DISTINCT started_by_user AS v FROM tasks').all()).toEqual([{ v: 0 }])
    raw.close()
  })

  it('backfills once: a replay never rewrites an origin written since', () => {
    const raw = chatsWithoutOrigin()
    const sqlite = adaptDatabase(raw)
    runAllMigrations(sqlite)
    raw.exec("UPDATE chats SET origin = 'task' WHERE id = 'plain'")
    raw.exec("UPDATE chats SET origin = 'user' WHERE id = 'job-hidden'")
    raw.exec("UPDATE tasks SET started_by_user = 1 WHERE id = 't-asked'")
    const before = origins(raw)
    runAllMigrations(sqlite)
    expect(() => runAllMigrations(sqlite)).not.toThrow()
    expect(origins(raw)).toEqual(before)
    expect(raw.prepare("SELECT started_by_user AS v FROM tasks WHERE id = 't-asked'").get()).toEqual({ v: 1 })
    raw.close()
  })

  it('gives a fresh install both columns', () => {
    const raw = freshDatabase()
    expect(columnNames(raw, 'chats')).toContain('origin')
    expect(columnNames(raw, 'tasks')).toContain('started_by_user')
    raw.close()
  })
})

describe('tasks.session_owned on an install that predates it', () => {
  it('adds it false on every existing task, and a replay keeps a value written since', () => {
    const raw = freshDatabase()
    // An install that predates the column has no trigger on it either.
    raw.exec('DROP TRIGGER tasks_session_owned_follows_chat')
    raw.exec('ALTER TABLE tasks DROP COLUMN session_owned')
    raw.exec(`INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at) VALUES ('t-1', 'u', 'T', 'goal', 1, 1)`)
    const sqlite = adaptDatabase(raw)
    runAllMigrations(sqlite)
    const col = (raw.prepare("PRAGMA table_info('tasks')").all() as Array<{ name: string; notnull: number; dflt_value: string }>)
      .find((column) => column.name === 'session_owned')
    expect(col).toMatchObject({ notnull: 1, dflt_value: '0' })
    expect(raw.prepare("SELECT session_owned AS v FROM tasks WHERE id = 't-1'").get()).toEqual({ v: 0 })
    raw.exec("UPDATE tasks SET session_owned = 1 WHERE id = 't-1'")
    runAllMigrations(sqlite)
    expect(raw.prepare("SELECT session_owned AS v FROM tasks WHERE id = 't-1'").get()).toEqual({ v: 1 })
    raw.close()
  })

  it('is cleared with the chat binding when the chat is hard-deleted, and left alone on a task whose chat stays', () => {
    const raw = freshDatabase()
    raw.exec(`INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at)
      VALUES ('c-gone', '__default__', 'Gone', 'direct', 0, 1, 1), ('c-kept', '__default__', 'Kept', 'direct', 0, 1, 1)`)
    raw.exec(`INSERT INTO tasks (id, user_id, title, goal, chat_id, session_owned, created_at, updated_at)
      VALUES ('t-gone', 'u', 'T', 'goal', 'c-gone', 1, 1, 7), ('t-kept', 'u', 'T', 'goal', 'c-kept', 1, 1, 7)`)
    // The migration replays on every boot; the trigger is created once.
    runAllMigrations(adaptDatabase(raw))
    raw.exec("DELETE FROM chats WHERE id = 'c-gone'")
    expect(raw.prepare("SELECT chat_id, session_owned, updated_at FROM tasks WHERE id = 't-gone'").get())
      .toEqual({ chat_id: null, session_owned: 0, updated_at: 7 })
    expect(raw.prepare("SELECT chat_id, session_owned FROM tasks WHERE id = 't-kept'").get())
      .toEqual({ chat_id: 'c-kept', session_owned: 1 })
    raw.close()
  })
})

describe('tasks.ask_born on an install that predates it', () => {
  it('adds it false on every existing task, and a replay keeps a value written since', () => {
    const raw = freshDatabase()
    raw.exec('ALTER TABLE tasks DROP COLUMN ask_born')
    raw.exec(`INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at) VALUES ('t-1', 'u', 'T', 'goal', 1, 1)`)
    const sqlite = adaptDatabase(raw)
    runAllMigrations(sqlite)
    const col = (raw.prepare("PRAGMA table_info('tasks')").all() as Array<{ name: string; notnull: number; dflt_value: string }>)
      .find((column) => column.name === 'ask_born')
    expect(col).toMatchObject({ notnull: 1, dflt_value: '0' })
    expect(raw.prepare("SELECT ask_born AS v FROM tasks WHERE id = 't-1'").get()).toEqual({ v: 0 })
    raw.exec("UPDATE tasks SET ask_born = 1 WHERE id = 't-1'")
    runAllMigrations(sqlite)
    expect(raw.prepare("SELECT ask_born AS v FROM tasks WHERE id = 't-1'").get()).toEqual({ v: 1 })
    raw.close()
  })
})

describe('kept artifacts support on an install that predates it', () => {
  it('creates the table, replays as a no-op, keeps rows across boots and goes with the profile', () => {
    const raw = freshDatabase()
    for (const col of ['profile_user_id', 'server_url', 'instance_name', 'max_revision_bytes', 'max_revision_files', 'max_file_bytes', 'updated_at']) {
      expect(columnNames(raw, 'artifact_support')).toContain(col)
    }
    raw.exec(`DROP TABLE artifact_support;
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p', 'cinna_user', 'p', 'P', 1);`)
    runAllMigrations(adaptDatabase(raw))
    raw.exec(`INSERT INTO artifact_support (profile_user_id, server_url, instance_name, max_revision_bytes, max_revision_files, max_file_bytes, updated_at)
      VALUES ('p', 'https://a', 'Acme', 1, 2, 3, 1);`)
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_support').get()).toEqual({ n: 1 })
    raw.exec("DELETE FROM users WHERE id = 'p'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM artifact_support').get()).toEqual({ n: 0 })
    raw.close()
  })
})

describe('published artifacts on an install that predates them', () => {
  it('creates both tables, replays as a no-op, and keeps rows across boots', () => {
    const raw = freshDatabase()
    expect(tableNames(raw)).toContain('published_artifacts')
    expect(tableNames(raw)).toContain('chat_artifact_cards')
    for (const col of ['profile_user_id', 'server_url', 'source_path', 'agent_id', 'artifact_id', 'title', 'kind', 'revision', 'visibility', 'url', 'live_link_count', 'approved_agent_id', 'created_at', 'updated_at']) {
      expect(columnNames(raw, 'published_artifacts')).toContain(col)
    }
    for (const col of ['id', 'profile_user_id', 'chat_id', 'message_id', 'artifact_id', 'created_at']) {
      expect(columnNames(raw, 'chat_artifact_cards')).toContain(col)
    }
    // An install from before: neither table, a profile and a chat already there.
    raw.exec(`DROP TABLE chat_artifact_cards; DROP TABLE published_artifacts;
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p', 'cinna_user', 'p', 'P', 1);
      INSERT INTO chats (id, title, created_at, updated_at) VALUES ('c', 'Chat', 1, 1);`)
    runAllMigrations(adaptDatabase(raw))
    raw.exec(`INSERT INTO published_artifacts (id, profile_user_id, server_url, source_path, agent_id, artifact_id, title, kind, revision, visibility, url, created_at, updated_at)
      VALUES ('r', 'p', 'https://a', '/x', 'folder:a', 'art', 'T', 'site', 1, 'private', 'u', 1, 1);
      INSERT INTO chat_artifact_cards (id, profile_user_id, chat_id, message_id, artifact_id, created_at) VALUES ('k', 'p', 'c', 'm', 'art', 1);`)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare('SELECT live_link_count FROM published_artifacts').get()).toEqual({ live_link_count: 0 })
    expect(raw.prepare('SELECT COUNT(*) AS n FROM chat_artifact_cards').get()).toEqual({ n: 1 })
    raw.exec("DELETE FROM chats WHERE id = 'c'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM chat_artifact_cards').get()).toEqual({ n: 0 })
    raw.exec("DELETE FROM users WHERE id = 'p'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM published_artifacts').get()).toEqual({ n: 0 })
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    raw.close()
  })
})

describe('delegations.result_input_id on an install that predates it', () => {
  it('adds the nullable column, keeps the rows, and replays as a no-op', () => {
    const raw = freshDatabase()
    raw.exec(`ALTER TABLE delegations DROP COLUMN result_input_id;
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p', 'local_user', 'p', 'P', 1);
      INSERT INTO delegations (id, user_id, requester_key, origin_key, origin_kind, target_kind, target_agent_id, channel, root_delegation_id, state, result_status, result_digest, woke_at, created_at, updated_at)
      VALUES ('d', 'p', 'k', 'o', 'local_chat', 'kit', 'a', 'local', 'd', 'done', 'done', 'digest', 1, 1, 1);`)
    expect(columnNames(raw, 'delegations')).not.toContain('result_input_id')
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(columnNames(raw, 'delegations')).toContain('result_input_id')
    expect(raw.prepare("SELECT state, result_digest, result_input_id FROM delegations WHERE id = 'd'").get())
      .toEqual({ state: 'done', result_digest: 'digest', result_input_id: null })
    raw.close()
  })
})

describe('chats.guided_build', () => {
  it('exists on a fresh install, and is added as not guided to an install that predates it', () => {
    const fresh = freshDatabase()
    expect((fresh.prepare("SELECT name FROM pragma_table_info('chats')").all() as { name: string }[]).map((c) => c.name)).toContain('guided_build')
    fresh.close()

    const raw = freshDatabase()
    raw.exec('ALTER TABLE chats DROP COLUMN guided_build')
    raw.exec(`INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at) VALUES ('old', 'u', 'Old', 'direct', 0, 1, 1)`)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT guided_build FROM chats WHERE id = 'old'").get()).toEqual({ guided_build: 0 })
    raw.close()
  })
})

describe('user messages on an install that predates them', () => {
  it('adds chats.opened_message_id as null, creates both tables, replays as a no-op and goes with the profile', () => {
    const fresh = freshDatabase()
    expect(columnNames(fresh, 'chats')).toContain('opened_message_id')
    for (const col of ['profile_user_id', 'server_url', 'instance_name', 'updated_at']) expect(columnNames(fresh, 'message_support')).toContain(col)
    for (const col of ['user_id', 'message_id', 'thread_id', 'chat_id', 'created_at']) expect(columnNames(fresh, 'user_message_origins')).toContain(col)
    fresh.close()

    const raw = freshDatabase()
    raw.exec(`ALTER TABLE chats DROP COLUMN opened_message_id; DROP TABLE message_support; DROP TABLE user_message_origins;
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('p', 'cinna_user', 'p', 'P', 1);
      INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at) VALUES ('old', 'p', 'Old', 'direct', 0, 1, 1);`)
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT opened_message_id FROM chats WHERE id = 'old'").get()).toEqual({ opened_message_id: null })
    raw.exec(`UPDATE chats SET opened_message_id = 'm-1' WHERE id = 'old';
      INSERT INTO message_support (profile_user_id, server_url, instance_name, updated_at) VALUES ('p', 'https://a', 'Acme', 1);
      INSERT INTO user_message_origins (user_id, message_id, thread_id, chat_id, created_at) VALUES ('p', 'm-2', 't-1', 'old', 1);`)
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT opened_message_id FROM chats WHERE id = 'old'").get()).toEqual({ opened_message_id: 'm-1' })
    expect(raw.prepare('SELECT COUNT(*) AS n FROM message_support').get()).toEqual({ n: 1 })
    expect(() => raw.exec("INSERT INTO user_message_origins (user_id, message_id, chat_id, created_at) VALUES ('p', 'm-2', 'other', 2)")).toThrow(/UNIQUE|PRIMARY/)
    raw.exec("DELETE FROM users WHERE id = 'p'")
    expect(raw.prepare('SELECT COUNT(*) AS n FROM message_support').get()).toEqual({ n: 0 })
    expect(raw.prepare('SELECT COUNT(*) AS n FROM user_message_origins').get()).toEqual({ n: 0 })
    raw.close()
  })
})

describe('chats.vault_id', () => {
  it('exists on a fresh install, and is added as null to an install that predates it', () => {
    const fresh = freshDatabase()
    expect((fresh.prepare("SELECT name FROM pragma_table_info('chats')").all() as { name: string }[]).map((c) => c.name)).toContain('vault_id')
    fresh.close()

    const raw = freshDatabase()
    raw.exec('ALTER TABLE chats DROP COLUMN vault_id')
    raw.exec(`INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at) VALUES ('old', 'u', 'Old', 'direct', 0, 1, 1)`)
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT vault_id FROM chats WHERE id = 'old'").get()).toEqual({ vault_id: null })
    raw.close()
  })
})

describe('task_chats backfill', () => {
  function seeded(): DatabaseSync {
    const raw = freshDatabase()
    raw.exec('DROP TABLE task_chats')
    raw.exec(`
      INSERT INTO users (id, type, username, display_name, created_at) VALUES ('acct', 'local_user', 'acct', 'Account', 1);
      INSERT INTO chats (id, user_id, title, router, hidden_from_list, created_at, updated_at) VALUES
        ('c-def', '__default__', 'Shared', 'direct', 0, 1, 1),
        ('c-exec', 'acct', 'Executor', 'direct', 0, 1, 1),
        ('c-acct', 'acct', 'Mine', 'direct', 0, 1, 1);
      INSERT INTO tasks (id, user_id, title, goal, created_at, updated_at, started_at, chat_id, created_by_chat_id) VALUES
        ('t1', 'acct', 'Made here', 'g', 100, 100, 110, 'c-def', 'c-def'),
        ('t2', 'acct', 'Delegated', 'g', 120, 120, 130, 'c-exec', NULL),
        ('t3', 'acct', 'Reported only', 'g', 140, 140, NULL, NULL, NULL);
      INSERT INTO delegations (id, user_id, requester_key, origin_key, origin_kind, target_kind, target_agent_id, channel, root_delegation_id, task_id, created_at, updated_at)
        VALUES ('d1', 'acct', 'r', '[]', 'local_chat', 'kit', 'a2', 'local', 'd1', 't2', 1, 1);
      INSERT INTO messages (id, chat_id, role, content, tool_name, tool_error, sort_order, created_at) VALUES
        ('m1', 'c-def', 'tool_call', '{"ref":"t3","status":"done"}', 'tasks_report', 0, 1, 200),
        ('m2', 'c-def', 'tool_call', '{"ref":"t3","status":"done","taskStatus":"completed"}', 'tasks_report', 0, 2, 250),
        ('m3', 'c-acct', 'tool_call', 'The active profile changed.', 'tasks_report', 1, 1, 260),
        ('m4', 'c-acct', 'tool_call', '{"ref":"t1","status":"done"}', 'tasks_report', 1, 2, 270),
        ('m5', 'c-acct', 'tool_call', '{"ref":"nope","status":"done"}', 'tasks_report', 0, 3, 280),
        ('m6', 'c-acct', 'tool_call', 'ok', 'tasks_report', 0, 4, 285),
        ('m7', 'c-exec', 'tool_call', '{"delegationId":"d1","taskId":"t2","status":"done"}', 'tasks_report', 0, 1, 300),
        ('m8', 'c-def', 'tool_call', '{"ref":"t1","status":"in_progress"}', 'tasks_report', 0, 3, 400),
        ('m9', 'c-acct', 'tool_call', '{"ref":"t3"}', 'tasks_get', 0, 5, 290);
    `)
    runAllMigrations(adaptDatabase(raw))
    return raw
  }

  function rows(raw: DatabaseSync): unknown[] {
    return raw.prepare('SELECT task_id, chat_id, user_id, role, first_at, last_at FROM task_chats ORDER BY task_id, chat_id').all()
  }

  it('records created, started/delegated and each successful report, under the task row’s profile', () => {
    const raw = seeded()
    expect(rows(raw)).toEqual([
      // A __default__ chat's sessions land on the account profile that holds the task row.
      { task_id: 't1', chat_id: 'c-def', user_id: 'acct', role: 'created', first_at: 100, last_at: 400 },
      { task_id: 't2', chat_id: 'c-exec', user_id: 'acct', role: 'delegated', first_at: 130, last_at: 300 },
      { task_id: 't3', chat_id: 'c-def', user_id: 'acct', role: 'reported', first_at: 200, last_at: 250 }
    ])
    raw.close()
  })

  it('skips an error result, even one that names a task, a result naming no task row, and plain text', () => {
    const raw = seeded()
    expect(raw.prepare("SELECT count(*) AS n FROM task_chats WHERE chat_id = 'c-acct'").get()).toEqual({ n: 0 })
    raw.close()
  })

  it('runs once: a later pass never rewrites what the live writers recorded', () => {
    const raw = seeded()
    raw.exec("UPDATE task_chats SET last_at = 999 WHERE task_id = 't3'")
    raw.exec("DELETE FROM task_chats WHERE task_id = 't2'")
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT last_at FROM task_chats WHERE task_id = 't3'").get()).toEqual({ last_at: 999 })
    expect(raw.prepare("SELECT count(*) AS n FROM task_chats WHERE task_id = 't2'").get()).toEqual({ n: 0 })
    // The cascade from tasks holds.
    raw.exec("DELETE FROM tasks WHERE id = 't1'")
    expect(raw.prepare("SELECT count(*) AS n FROM task_chats WHERE task_id = 't1'").get()).toEqual({ n: 0 })
    raw.close()
  })
})

describe('sent command', () => {
  it('adds the per-message command column, on a fresh install and an existing one', () => {
    const raw = freshDatabase()
    expect(columnNames(raw, 'messages')).toContain('command')

    // An install from before: no column yet, and a message row is kept.
    raw.exec(`ALTER TABLE messages DROP COLUMN command;
      INSERT INTO chats (id,user_id,title,created_at,updated_at) VALUES ('c1','__default__','Chat',1,1);
      INSERT INTO messages (id,chat_id,role,content,sort_order,created_at) VALUES ('m1','c1','user','/run:check',0,1);`)
    expect(columnNames(raw, 'messages')).not.toContain('command')
    runAllMigrations(adaptDatabase(raw))
    runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT content, command FROM messages WHERE id = 'm1'").get()).toEqual({ content: '/run:check', command: null })
    raw.close()
  })
})

describe('what a turn was started on', () => {
  it('adds the columns to an existing a2a_sessions, leaves its rows unrecorded, and repeats harmlessly', () => {
    const raw = freshDatabase()
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec(`ALTER TABLE a2a_sessions DROP COLUMN run_engine; ALTER TABLE a2a_sessions DROP COLUMN run_model;
      INSERT INTO a2a_sessions (id, chat_id, agent_id, context_id, created_at, updated_at) VALUES ('s', 'c', 'a', 'ses', 1, 1)`)
    runAllMigrations(adaptDatabase(raw)); runAllMigrations(adaptDatabase(raw))
    expect(raw.prepare("SELECT context_id, run_engine, run_model FROM a2a_sessions WHERE id = 's'").get())
      .toEqual({ context_id: 'ses', run_engine: null, run_model: null })
    raw.close()
  })
})
