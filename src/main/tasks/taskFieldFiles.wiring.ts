/**
 * The production world for {@link createTaskFieldFileResolver}: folder agents
 * from the settings scope, where they live, and the profile's handover rows.
 * The local-agent stack is imported on first use, as in
 * `folderTaskAdapter.wiring.ts`, so it does not load behind every module that
 * reaches a task.
 */

import { getSettingsScopeUserId } from '../auth/scope'
import { handoverRepo } from '../db/handovers'
import { createTaskFieldFileResolver } from './taskFieldFiles'

export const resolveTaskFieldFiles = createTaskFieldFileResolver({
  async locateAgentDir(agentId) {
    const { localAgentService } = await import('../services/localAgents/localAgentService')
    try {
      // Throws for a vault agent or one no longer in the agents folder.
      return localAgentService.locate(getSettingsScopeUserId(), agentId).agentDir
    } catch {
      return null
    }
  },
  handoversById: (userId, handoverId) => handoverRepo.listByHandoverId(userId, handoverId)
})
