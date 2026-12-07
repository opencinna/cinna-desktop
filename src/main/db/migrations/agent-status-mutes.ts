import type Database from 'better-sqlite3'

/**
 * Agents a profile muted in the status overlay: their status stays out of the
 * top-bar dot and the menu bar. A row means muted; nothing else reads it.
 *
 * A table of its own rather than a column on `agent_overrides`, and no FK to
 * `agents.id`, for the reasons `agent_colors` has. A deleted user's rows are
 * removed in `userRepo.deleteWithCascade`.
 */
export function migrateAgentStatusMutes(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS agent_status_mutes (
      user_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, agent_id)
    );
  `)
}
