import { jobsRepo, jobAgentRepo } from '../db/jobs'
import { parseDeps } from './collections'
import { profileServerUrl, resolveFolderAgent, resolveRemoteAgent, findLocalAgent } from './resolvers'
import { createLogger } from '../logger/logger'

const logger = createLogger('job-relink')

/**
 * Restore the `job_agents` links of jobs whose manifest names a folder agent
 * that this device has (again).
 *
 * `job_agents` cascades from `agents.id`, so a rescan that prunes a folder
 * agent (the folder moved away) deletes the link while `jobs.sync_deps` still
 * names it. When the folder comes back the rescan recreates the row, and
 * nothing else would reconnect it. This is a device-local repair, not an edit:
 * the manifest is unchanged, so `updatedAt` is not bumped and nothing is marked
 * dirty. The manifest's agents are resolved the way the sync pull does, without
 * auto-creating shells; linked agents the manifest does not name stay, last.
 *
 * Cheap: a job without a folder descriptor is skipped before any lookup.
 */
export function relinkJobsToFolderAgents(): void {
  for (const job of jobsRepo.listAllWithManifest()) {
    const descs = parseDeps(job.syncDeps?.deps)
    if (!descs.some((d) => d.kind === 'agent' && d.source === 'folder')) continue

    const linked = jobAgentRepo.listAgentIds(job.id)
    const resolved: string[] = []
    let regained = false
    for (const d of descs) {
      if (d.kind !== 'agent') continue
      const id =
        d.source === 'folder'
          ? resolveFolderAgent(d)
          : d.source === 'remote'
            ? resolveRemoteAgent(job.userId, d, profileServerUrl(job.userId))
            : (findLocalAgent(d)?.id ?? null)
      if (!id) continue
      if (d.source === 'folder' && !linked.includes(id)) regained = true
      resolved.push(id)
    }
    if (!regained) continue

    const ids = [...new Set([...resolved, ...linked])]
    jobAgentRepo.setAgentIds(job.id, ids)
    logger.info('re-linked a job to a folder agent that is back', { jobId: job.id, agentIds: ids })
  }
}
