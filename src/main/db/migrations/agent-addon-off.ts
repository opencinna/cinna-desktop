import type Database from 'better-sqlite3'

/**
 * `agent_addon_off` — the addons a folder agent has turned off on this
 * computer: `plugin:<pin name>` (a pinned marketplace plugin) or
 * `mcp:<mcp_provider_id>` (a connector the user attached). A row means "off";
 * no row means on. Local and deliberately not in `cinna-agent.json`: a
 * temporary, this-computer choice that also works on a team agent shared to
 * use only, whose manifest is read-only. Goes with the agent row (FK cascade);
 * a stamp re-key moves it (`agentRepo.rekeyFolderRow`). Creation only, no DML.
 */
export function migrateAgentAddonOff(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS agent_addon_off (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      addon_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, addon_key)
    );
  `)
}
