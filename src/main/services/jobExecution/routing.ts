import { agentRepo, type AgentRow } from '../../db/agents'
import { canConduct } from '../../../shared/chatRouting'
import { jobRouting, type JobRouting } from '../../../shared/jobRouting'
import { acpTransportOf } from '../agentTypeFields'
import type { JobExecutionScope } from './contract'

/**
 * A job's routing against this device's agent rows — the executor's answer and
 * the schedule summary's, from one place. Local agents live in the settings
 * scope, remote ones in the profile; a missing row cannot conduct.
 */
export function routeJob(
  scope: JobExecutionScope,
  agentIds: readonly string[],
  mcpIds: readonly string[]
): { routing: JobRouting; rows: Map<string, AgentRow | undefined> } {
  const rows = new Map(agentIds.map((id) => [id, agentRepo.getOwned(scope.settingsUserId, id) ?? agentRepo.getOwned(scope.profileUserId, id)]))
  const routing = jobRouting({
    agentIds,
    mcpIds,
    canConduct: (id) => {
      const row = rows.get(id)
      // The row carries the ACP transport in `driverConfig`; the shared rule reads the DTO's field.
      return !!row && canConduct({ source: row.source, driver: row.driver, acpTransport: acpTransportOf(row) ?? null })
    }
  })
  return { routing, rows }
}
