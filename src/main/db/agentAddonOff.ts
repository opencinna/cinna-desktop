import { and, asc, eq, sql } from 'drizzle-orm'
import { getDb } from './client'
import { agentAddonOff } from './schema'
import { parseAddonOffKey } from '../../shared/addons/agentOff'

/**
 * The addons a folder agent has turned off on this computer
 * (`agent_addon_off`): `plugin:<pin name>` and `mcp:<mcp_provider_id>`. A row
 * means off. Keyed by `agents.id`: a stamp re-key moves the rows
 * (`agentRepo.rekeyFolderRow`) and a pruned agent takes them with it (FK
 * cascade). Whether the key names something the agent has is the caller's
 * check (`agentAddonSwitches`).
 */
export const agentAddonOffRepo = {
  /** Every key turned off for the agent, oldest first. */
  list(agentId: string): string[] {
    return getDb()
      .select({ key: agentAddonOff.addonKey })
      .from(agentAddonOff)
      .where(eq(agentAddonOff.agentId, agentId))
      .orderBy(asc(agentAddonOff.createdAt), sql`${agentAddonOff}.rowid`)
      .all()
      .map((row) => row.key)
  },

  /** Turn `key` off (a row) or back on (no row). Answers whether anything changed. */
  set(agentId: string, key: string, off: boolean): boolean {
    const db = getDb()
    if (off) return db.insert(agentAddonOff).values({ agentId, addonKey: key }).onConflictDoNothing().run().changes > 0
    return db.delete(agentAddonOff).where(and(eq(agentAddonOff.agentId, agentId), eq(agentAddonOff.addonKey, key))).run().changes > 0
  },

  /** The pin names of the agent's plugins turned off. */
  pluginNames(agentId: string): Set<string> {
    return namesOf(agentAddonOffRepo.list(agentId), 'plugin')
  },

  /** The pin names of plugins turned off for any agent on this computer. */
  pluginNamesAnyAgent(): Set<string> {
    const keys = getDb().select({ key: agentAddonOff.addonKey }).from(agentAddonOff).all().map((row) => row.key)
    return namesOf(keys, 'plugin')
  },

  /** The ids of the agent's connectors turned off. */
  mcpIds(agentId: string): Set<string> {
    return namesOf(agentAddonOffRepo.list(agentId), 'mcp')
  }
}

function namesOf(keys: readonly string[], kind: 'plugin' | 'mcp'): Set<string> {
  const out = new Set<string>()
  for (const key of keys) {
    const parsed = parseAddonOffKey(key)
    if (parsed?.kind === kind) out.add(parsed.id)
  }
  return out
}

const NONE: ReadonlySet<string> = new Set()

/**
 * {@link agentAddonOffRepo.pluginNames} for a delivery path (a session being
 * built, a sync): never throws — a store that cannot be read turns nothing off.
 */
export function pluginsOffFor(agentId: string): ReadonlySet<string> {
  try {
    return agentAddonOffRepo.pluginNames(agentId)
  } catch {
    return NONE
  }
}

/** {@link agentAddonOffRepo.mcpIds} for a running session: never throws. */
export function connectorsOffFor(agentId: string): ReadonlySet<string> {
  try {
    return agentAddonOffRepo.mcpIds(agentId)
  } catch {
    return NONE
  }
}
