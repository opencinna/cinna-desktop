import { jobAgentRepo, type JobRow } from '../../db/jobs'
import { buildResolveIndex, profileServerUrl } from '../../sync/resolvers'
import { JOB_NO_AGENT_MESSAGE } from '../../../shared/jobRouting'
import { unresolvableAgentLabels } from './dependencies'
import { jobRunsOnMobile } from './mobileOnly'
import type { JobExecutionScope } from './contract'

/** Why a no-agent job's schedule cannot be turned on. */
export const SCHEDULE_NO_AGENT_MESSAGE = 'Add an agent to this job before scheduling it.'

type AgentlessCandidate = Pick<JobRow, 'type' | 'router' | 'script' | 'budget' | 'syncDeps'>

/**
 * A local ordinary job with no agent: a legacy mode-only or connectors-only
 * job, local or pulled. Jobs are agents-first, so nothing may answer it — it
 * cannot run, and its schedules cannot be turned on.
 *
 * The one predicate behind the DTO's `noAgent`, the executor's `no_agent`
 * refusal and the scheduler's skip, so none of them can disagree. A job that
 * runs on mobile, or names an agent this device lacks (`incompleteSetup`),
 * already carries its own reason and is not counted here. Autonomous and script
 * jobs (`router`/`script`/`budget`) bring their own agents.
 */
export function isAgentlessJob(job: AgentlessCandidate, agentCount: number, incompleteSetup: boolean): boolean {
  return job.type === 'local' && job.router == null && job.script == null && job.budget == null
    && !jobRunsOnMobile(job) && !incompleteSetup && agentCount === 0
}

/** {@link isAgentlessJob}, reading the job's agents and manifest against this device. */
export function jobHasNoAgent(scope: JobExecutionScope, job: AgentlessCandidate & Pick<JobRow, 'id'>): boolean {
  if (!isAgentlessJob(job, jobAgentRepo.listAgentIds(job.id).length, false)) return false
  // Only asked when it can change the answer: it scans four tables.
  const incompleteSetup = job.syncDeps
    ? unresolvableAgentLabels(job.syncDeps, buildResolveIndex(scope.profileUserId, scope.settingsUserId), profileServerUrl(scope.profileUserId)).length > 0
    : false
  return !incompleteSetup
}

export { JOB_NO_AGENT_MESSAGE }
