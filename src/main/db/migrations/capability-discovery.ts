import type Database from 'better-sqlite3'
import { hasColumn } from './helpers'

/**
 * Capability discovery (DD1, DD8, DD13):
 *
 * * `chats.building_mode` — the person switched the chat to building mode;
 *   every existing chat is in conversation mode.
 * * `capability_proposals` — an agent's `capabilities_propose` call and its
 *   state; goes with its chat and its profile.
 * * `capability_source_trust` — sources trusted for automatic installs, per
 *   profile, for one agent or (`agent_id` null) all of them. One row per
 *   (profile, agent, source) and per (profile, source) for the all-agents row.
 * * `capability_proposals.action|brief|article` (phase 2) — nullable, added to
 *   existing tables.
 *
 * A column with a default and creation only, no DML. After `users` and `chats`.
 */
export function migrateCapabilityDiscovery(sqlite: Database.Database): void {
  if (!hasColumn(sqlite, 'chats', 'building_mode')) {
    sqlite.exec('ALTER TABLE chats ADD COLUMN building_mode INTEGER NOT NULL DEFAULT 0')
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS capability_proposals (
      id TEXT PRIMARY KEY,
      profile_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      tool_call_id TEXT,
      ref TEXT NOT NULL,
      kind TEXT,
      item TEXT,
      reason TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0,
      can_remember INTEGER NOT NULL DEFAULT 0,
      refusal TEXT,
      progress TEXT,
      signin TEXT,
      outcome TEXT,
      error TEXT,
      continuation_posted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_capability_proposals_chat ON capability_proposals(chat_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_capability_proposals_state ON capability_proposals(state);
    CREATE TABLE IF NOT EXISTS capability_source_trust (
      id TEXT PRIMARY KEY,
      profile_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      agent_id TEXT,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_source_trust_agent
      ON capability_source_trust(profile_user_id, agent_id, source_id) WHERE agent_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_source_trust_user
      ON capability_source_trust(profile_user_id, source_id) WHERE agent_id IS NULL;
  `)
  // Phase 2: the action the person ran, an own agent's brief, the shared article (JSON).
  for (const column of ['action', 'brief', 'article']) {
    if (!hasColumn(sqlite, 'capability_proposals', column)) sqlite.exec(`ALTER TABLE capability_proposals ADD COLUMN ${column} TEXT`)
  }
}
