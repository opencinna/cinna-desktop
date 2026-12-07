# Database Migrations — LLM Reference

Project-specific conventions for the SQLite (better-sqlite3 + Drizzle) schema-migration subsystem. LLM-targeted — concise patterns only; skip standard SQLite/Drizzle knowledge. This project does **not** use Drizzle Kit / generated migration files; migrations are hand-written, inline, and idempotent.

## Model

- Migrations are plain functions `migrateX(sqlite)` taking the raw `better-sqlite3` handle, each in `src/main/db/migrations/<topic>.ts`. <!-- nocheck -->
- All are invoked sequentially from `runAllMigrations(sqlite)` in `src/main/db/migrations/index.ts`, which `runMigrations()` in `src/main/db/client.ts` delegates to; `initDatabase()` calls it on **every** boot against the user's existing `cinna.db` (`userData/cinna.db`).
- **The chain lives in its own module on purpose.** `client.ts` imports `better-sqlite3`, whose native binding is built for Electron's ABI and will not load under plain Node, so a chain defined there could never be replayed by the test suite. Every module the chain imports takes the handle as a *type* only, so it can be driven by any handle with the same surface — see `src/main/db/testSupport/nodeSqlite.ts` (a `node:sqlite` adapter, test-only) and `src/main/db/migrations/migrations.test.ts`.
- `client.ts` still owns everything else: the connection, the pragmas, the FK-off/on lifecycle, `runConsistencyChecks()` and the fatal-startup path. Boot behaviour is unchanged.
- There is no version table and no "already applied" tracking. Every migration runs every launch and **must be idempotent** — running it twice is a no-op the second time.
- A fresh install runs the whole chain top-to-bottom against an empty DB. This is the failure case to design for: a migration that only works because an earlier launch warmed the DB will pass in dev and crash only brand-new users.

## Connection setup (`initDatabase`, `client.ts`)

- `journal_mode = WAL`.
- **`foreign_keys = OFF` for the entire migration pass**, re-enabled (`foreign_keys = ON`) only after `runMigrations()` returns. Reason: SQLite compiles `ON DELETE CASCADE` chains at statement-prepare time, so DML on a table whose FK targets a not-yet-created parent throws `no such table: …` even with zero rows. FK-off makes table-creation order non-fatal; the post-pass re-enable restores runtime enforcement.
- Do **not** re-enable `foreign_keys = ON` inside a migration, and do not add a pre-migration query that relies on FK enforcement — that re-opens the ordering trap.
- After migrations, `runConsistencyChecks()` runs idempotent data-healing inside `safeRun` (e.g. `chatModeRepo.pruneDanglingMcpProviderIds()`); each check is try/caught so it can never block startup.
- Driver legacy backfill belongs only to `src/main/db/migrations/agent-drivers.ts`, followed by `src/main/db/migrations/acp-driver.ts`. New writes name a driver. No agents-driver-populated boot heal remains: an unknown/null value during ordinary reads stays visible and refuses execution instead of guessing transport from source. Unknown non-null IDs are never overwritten by the backfill.
- Any throw from `runMigrations()` is fatal startup → boot-resilience native dialog + `app.exit(1)`. See [Boot Resilience](../../core/boot_resilience/boot_resilience.md).

## Current run order (`runAllMigrations`)

Parents before children; pure table-creation before backfills; legacy-table backfills last.

1. `migrateUsers` — `users` table + seeds `__default__` guest row (referenced by all data tables)
2. `migrateProviders` — `llm_providers`
3. `migrateMcp` — `mcp_providers`
4. `migrateAgents` — `agents` (must precede `chats`: `chat_on_demand_agents` FK-references it)
5. `migrateAgentRoots` — `agent_roots` (the workshop folders local agents are scanned from). Placed beside the table it extends; it creates only its own table + indexes and touches nothing else. **Deliberately no FK** from `agents.local_root_id` — a folder row is a derived index pruned explicitly, and a second FK edge on `agents` is what caused the `no such table: main.agents` crash
6. `migrateChats` — `chats` + `chat_mcp_providers` + `chat_on_demand_mcps` + `chat_on_demand_agents`
    - Followed by `migrateInflightTurns` (`migrations/inflight-turns.ts`) — `inflight_turns` (FK → chats, creation only, no DML). See [Interrupted Turn Recovery](../../agents/turn_recovery/turn_recovery_tech.md#database-schema)
7. `migrateMessages` — `messages`
8. `migrateChatModes` — `chat_modes`
9. `migrateAccountConfig` — managed-provider/mode columns + `managed_overrides` (after providers + chat-modes)
10. `migrateAgentOverrides` — `agent_overrides` (no FK, survives resync)
    - Followed by `migrateAgentShortcuts` (`migrations/agent-shortcuts.ts`) — `agent_shortcuts` (no FK, same reason; creation only). See [Keyboard Shortcuts](../../ui/keyboard_shortcuts/keyboard_shortcuts_tech.md#database-schema)
    - Then `migrateAgentColors` (`migrations/agent-colors.ts`) — `agent_colors` (no FK, same reason; creation only). See [Agent Colors](../../agents/agents/agent_colors_tech.md#database-schema)
    - Then `migrateAgentStatusMutes` (`migrations/agent-status-mutes.ts`) — `agent_status_mutes` (no FK, same reason; creation only). See [Agent Status](../../agents/agent_status/agent_status_tech.md#database-schema)
11. `migrateA2aSessions` — `a2a_sessions` (FK → agents), `managed_agent_sessions`, and its `hasColumn`-gated `kickoff_event_id` / `kickoff_message_id` columns
12. `migrateChatFiles` — chat file tables
13. `migrateJobs` — `jobs`, `job_mcp_providers`, `job_runs`, `job_folders`, `job_agents` (FK → jobs/chats/mcp_providers/agents)
14. `migrateNotes` — notes tables
15. `migrateAppSettings` — app settings
    - Followed by `migrateInboxDismissals` (`migrations/inbox-dismissals.ts`) — `inbox_dismissals` (dismissed Inbox cards per profile; no FK, creation only). See [Inbox](../../jobs/tasks/inbox.md)
    - Then `migratePublishedArtifacts` (`migrations/published-artifacts.ts`) — `published_artifacts` (which artifact a path on this machine was published as, per profile and server; unique per `(profile_user_id, server_url, artifact_id)`; FK → `users` cascade) and `chat_artifact_cards` (a chat's artifact cards, anchored after a message; FK → `users`, `chats` cascade; `message_id` deliberately unreferenced). Creation only, no DML
16. `runSyncMigrations` — `sync_state` / `sync_device_key` / `sync_tombstone` (after notes/jobs)
17. `runSyncDepsMigrations` — `jobs.sync_deps`, `mcp_providers.created_by_sync`, `agents.created_by_sync`
18. `migrateAgentDrivers` (`migrations/agent-drivers.ts`) — `agents.driver` + `agents.driver_config`, and the backfill: `'a2a'` for `source IN ('local', 'remote')`, `'opencode'` for `source = 'folder'`.
    - **Placement:** it runs `ALTER` and DML on a table `migrateAgents` created, so it comes after every table-creation migration, returns early without `hasTable('agents')`, and gates each `ADD COLUMN` on `hasColumn`
    - **Idempotency:** each backfill `UPDATE` carries `driver IS NULL`, so a row that already names a driver is never rewritten on any later boot. That is what keeps the scanner's correction of a Claude folder backfilled as `opencode`. See [Agent Drivers](../../agents/drivers/drivers_tech.md#database-schema)
19. `migrateChatRouter` (`migrations/chat-router.ts`) — `chats.router` + `chat_agent_cursors`.
    - **Placement:** after `agents` **and** `chats` exist (the cursor table FK-references both), and after the driver migrations so the whole agent-runtime set reads in plan order. Returns early without `hasTable('chats')`; the cursor table is additionally gated on `hasTable('agents')`
    - **Backfill:** `orchestrated = 1` → `router = 'coordinator'`; everything else stays on the column default `'direct'`. No row is ever backfilled to `'human'` — that value is only reached by a gesture made after the migration, so nothing has to guess which of a chat's agents was being addressed
    - **Idempotency:** the `UPDATE` is nested inside the `if (!hasColumn(…, 'router'))` block rather than gated on a data predicate. On a second boot the column exists and it never runs again, so a chat the user has since moved off `coordinator` is not dragged back onto it. This is the *other* shape of the `agent-drivers.ts` rule — guard by the schema change when the column is new, guard by `IS NULL` when it is not
    - After this guarded legacy backfill, `src/main/db/migrations/retire-chat-mirror.ts` drops orchestrated only when table/router/mirror exist. migrateChats never recreates it. Existing router values win over stale mirror values. Cover fresh/absent, populated legacy, contradictory mirror, repeated startup and foreign keys.
20. `migrateChatOrigin` (`migrations/chat-origin.ts`) — `chats.origin` (who opened the chat) + a one-time backfill.
    - **Placement:** after `migrateRetireChatMirror`; its backfill is DML over `handovers`, `delegations`, `tasks` and `messages`, so every one of those must exist first (each read is `hasTable`-gated)
    - **Idempotency:** the `ALTER` and the backfill run in one transaction inside `if (!hasColumn(…, 'origin'))`, the same shape as `migrateChatRouter`: a replay never rewrites an origin a later build recorded. Backfill order and the hand-opened-chat test are in [Desktop Notifications](../../ui/desktop_notifications/desktop_notifications_tech.md#database-schema)
    - Immediately before `migrateUserIdColumns`, `migrateChatVault` (`migrations/chat-vault.ts`) — `chats.vault_id`, the [Agent Vault](../../agents/vault/vault_tech.md#database-schema) a chat's transcript lives in. A nullable column, guarded by `hasTable('chats')` and `hasColumn`, no DML, so no ordering constraint beyond `chats` existing. A non-null value means the chat's rows are never written to `messages`.
21. `migrateUserIdColumns` — backfill `user_id` on legacy tables; every ALTER `hasTable`-guarded. Only the one-time repairs below run after it
22. `backfillAiFunctionsCredential` (`migrations/app-settings.ts`) — one-time AI Functions credential backfill; reads `chat_modes.user_id`. See [AI Functions](../../llm/ai_functions/ai_functions.md)
23. `shareLocalAgentChats` (`migrations/share-local-agent-chats.ts`) — one-time move of user-opened, local-agent-only profile chats no hidden runtime answers to `__default__`. Reads `chats.origin`, `chats.router`, `agents.driver`, `agents.driver_config` and the legacy `user_id` columns, so it comes after them. Rules in [Settings Scope](../../core/settings_scope/settings_scope.md#business-rules)
24. `migrateMessagesSearch` (`migrations/messages-search.ts`) — `messages_search`, the contentless FTS5 trigram index behind all-chats [Chat Search](../../chat/chat_search/chat_search_tech.md), plus insert/delete/update triggers on `messages` keyed on its implicit rowid. **Placement: last**, after every migration that alters or rewrites `messages`, so none runs under the triggers or renumbers rowids the index holds. Created idempotently; existing user/assistant rows are copied in once, only when the table was just created. Any later `INSERT OR REPLACE`, rebuild or `VACUUM` of `messages` must drop `messages_search` so it is rebuilt

## Helpers (`migrations/helpers.ts`)

- `hasColumn(sqlite, table, column)` — gate every `ADD COLUMN` on this.
- `hasTable(sqlite, table)` — gate any cross-table `ALTER`/DML on this when the table isn't the one this migration creates.

## Mandatory idempotency patterns

- New table: `CREATE TABLE IF NOT EXISTS …`. New index: `CREATE INDEX IF NOT EXISTS …`.
- Add column: `if (!hasColumn(sqlite, 't', 'c')) sqlite.exec('ALTER TABLE t ADD COLUMN c …')`.
- Drop column/table: `IF EXISTS`, or guard with `hasColumn`/`hasTable` (see `chats.ts` dropping `active_agent_id`, `chat_agent_sessions`).
- One-time backfill that must not re-run: pair the `INSERT … SELECT` with a state change that makes the source predicate false next boot (see `jobs.ts`: copy `jobs.agent_id` → `job_agents`, then `UPDATE jobs SET agent_id = NULL`). Without the null-out the backfill resurrects rows the user deleted.
- A one-time repair whose predicate a later boot could still match (a chat a user rebinds afterwards, a setting turned back on): gate it on a marker row in `app_settings` (`__migration.<name>`, not an `AppSettingsSchema` key, so `appSettingsRepo.getAll` never surfaces it), and write the marker on every path — fresh install and no-op included (`shareLocalAgentChats` writes it inside the same transaction as its moves). `backfillAiFunctionsCredential` and `shareLocalAgentChats` both do; a repair that skipped the marker on its no-op path would act on the first boot where its condition happened to hold.
- Backfill INSERT against an FK target uses an existence guard (`… IN (SELECT id FROM parent)`) so a dangling ref can't throw.
- A backfill whose value a later writer may correct: make `<column> IS NULL` part of the predicate, as `agent-drivers.ts` does. The `UPDATE` then never touches a value set after the first boot — here, the scanner's correction of a Claude folder backfilled as `opencode`.

## Ordering rules (enforced by review)

- A table that is FK-referenced by another (parent) must be created by an **earlier** migration than the referencing table (child). E.g. `agents` (4) before `chats` (6).
- Pure `CREATE TABLE` migrations before any backfill/DML that touches the created tables.
- Any `ALTER TABLE x …` / `INSERT INTO x` where `x` is **not** this migration's own table → must run after all table-creation migrations **and** be `hasTable`-guarded. The canonical example is `migrateUserIdColumns` (runs last, loops `hasTable` then `hasColumn`).
- Timestamp comparisons must match the column's scale. `chats.deleted_at` is stored as **Unix seconds** (Drizzle `mode: 'timestamp'`); compare against `Math.floor(Date.now()/1000)`, never raw ms `Date.now()` (which would wipe every trashed row). `created_at` columns here are stored as **ms** — check the column.

## Adding a migration

1. Create `migrations/<topic>.ts` exporting `migrate<Topic>(sqlite)`; import + call it from `runAllMigrations()` in `src/main/db/migrations/index.ts` at the correct ordered position (parent tables earlier than referencing tables; backfills touching other tables last).
2. `CREATE TABLE IF NOT EXISTS`; gate every `ADD COLUMN` with `hasColumn`; gate cross-table touches with `hasTable`.
3. Mirror the table in the Drizzle schema under `src/main/db/<entity>.ts` (e.g. `chatOnDemandAgent.ts`) and register in `src/main/db/schema.ts`. <!-- nocheck -->
4. Validate fresh-install safety — see below.

## Validation (run for any `src/main/db/` change)

- **Build:** `npx electron-vite build` (full main+preload+renderer). Type-check renderer: `npx tsc --noEmit --project tsconfig.web.json`. Never bare `npx tsc --noEmit` (hangs).
- **Fresh-DB simulation:** extend `src/main/db/migrations/migrations.test.ts`, which drives the real `runAllMigrations()` against an empty `node:sqlite` database (the `better-sqlite3` binding is Electron-ABI-bound and won't load under plain `node`). It already asserts: replay from empty without throwing, a clean `PRAGMA foreign_key_check`, second and third runs as no-ops, a re-run over a populated DB, the `agents.driver` backfill on an install that predates the column (mapped by source, a no-op on replay, never rewriting a row that names a driver), and the `chats.router` backfill (`orchestrated = 1` → `'coordinator'`, no row reaching `'human'`, and a chat moved off `coordinator` staying off it on replay). Watch for FK-cascade DML hitting a not-yet-created table; model the FK-off-then-on lifecycle if testing cascade behavior.
- **Idempotency:** run the migration block a second time against the populated DB; it must not throw.
- **Real fresh install (definitive):** remove/relocate `userData/cinna.db`, launch, confirm the window opens with no fatal dialog and no `no such table` / `no such column` in `cinna-errors.log`.

## Gotchas

- `cinna.db` lives in Electron `userData`; deleting it is the only "reset" — there is no down-migration.
- WAL: each `sqlite.exec` auto-commits (no wrapping transaction around the pass), so a mid-pass failure leaves earlier tables committed — relied on for self-healing re-runs, not atomicity.
- A half-migrated DB from a previous crash self-heals on next launch precisely because every statement is idempotent + the FK-off pass tolerates partial schema.
