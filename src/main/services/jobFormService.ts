import { getDb } from '../db/client'
import { jobsRepo, jobAgentRepo, jobMcpRepo, type JobRow } from '../db/jobs'
import { agentRepo } from '../db/agents'
import { localScheduleRepo } from '../db/localSchedules'
import { mcpProviderRepo } from '../db/mcpProviders'
import { nanoid } from 'nanoid'
import { JobError } from '../errors'
import { createLogger } from '../logger/logger'
import { rebuildJobManifest } from '../sync/manifest'
import { isVaultAgent, VaultAgentRefused } from '../vault/isVaultAgent'
import { scheduleTimezone } from '../tasks/scheduleCron'
import { jobRuntimeDefinition } from '../tasks/jobRuntimeDefinition'
import { JOB_NO_AGENT_MESSAGE } from '../../shared/jobRouting'
import { normalizeScheduleEditorMetadata, scheduleTimingName } from '../../shared/scheduleTemplates'
import type { InlineJobScheduleInput, LocalJobFormInput } from '../../shared/jobs'
import { jobRunsOnMobile } from './jobExecution/mobileOnly'
import {
  inlineJobSchedule,
  jobScheduleRevision,
  uniqueJobScheduleName,
  writeJobSchedule
} from './jobScheduleService'
import { jobService, type JobDetail } from './jobService'
import type { RunScope } from './runExecutionService'
import { syncService } from './syncService'

const logger = createLogger('job')

/** Why a form with connectors and no agent is refused: connectors ride with an agent. */
export const CONNECTORS_NEED_AGENT_MESSAGE = 'Connectors need an agent: add an agent first.'

/**
 * The local job form (`job:create-local` / `job:save-local`): a job's text,
 * its ordered agents, its connectors and its one inline schedule, written in
 * one transaction so a refusal anywhere — a bad cron, an agent gone — leaves
 * nothing half-saved. Its own module so the job and schedule services, which
 * it calls both of, need not import each other.
 *
 * Messages are user-ready on purpose: a `DomainError.code` does not survive
 * IPC (`ipc/_wrap.ts`), so the sentence is the contract.
 */
export const jobFormService = {
  createLocal(scope: RunScope, input: LocalJobFormInput, now = Date.now()): JobDetail {
    const text = validText(input)
    const { agentIds, mcpIds } = validRefs(scope, input)
    if (input.schedule) validSchedulePrompt(text.prompt)
    const definition = jobRuntimeDefinition({ type: 'local' })
    const jobId = getDb().transaction(() => {
      const job = jobsRepo.create(scope.profileUserId, { type: 'local', ...text, modeId: null, ...definition })
      jobAgentRepo.setAgentIds(job.id, agentIds)
      jobMcpRepo.setProviderIds(job.id, mcpIds)
      // A new job carries no `modeName`: jobs run on their agents.
      rebuildJobManifest(scope.profileUserId, job.id)
      if (input.schedule) saveInlineSchedule(scope, job.id, input.schedule, now)
      return job.id
    })
    logger.info('job created', { jobId, type: 'local', agents: agentIds.length, mcps: mcpIds.length, scheduled: !!input.schedule })
    syncService.markDirty(scope.profileUserId)
    return jobService.getDetail(scope.profileUserId, jobId)
  },

  /**
   * Save the form over an existing local job. Saving where the inline schedule
   * is shown is consent (D8): the schedule stays on, re-adopting the job as
   * saved. The job's other schedules are not touched here; `check` turns them
   * off if what the job runs changed.
   *
   * A job mobile runs as the Assistant takes its title, description and prompt
   * only — the desktop cannot run it, so its agents, connectors and schedule
   * are not this form's to change, and its marker is preserved.
   */
  saveLocal(scope: RunScope, jobId: string, input: LocalJobFormInput, now = Date.now()): JobDetail {
    const existing = jobsRepo.getById(scope.profileUserId, jobId)
    if (!existing || existing.deletedAt) throw new JobError('not_found', 'This job is no longer available.')
    if (existing.type !== 'local' || existing.router != null || existing.script != null || existing.budget != null) {
      throw new JobError('unsupported_type', 'This job is not edited in this form.')
    }
    const text = validText(input)
    const mobile = jobRunsOnMobile(existing)
    const refs = mobile ? null : validRefs(scope, input, new Set(jobAgentRepo.listAgentIds(jobId)))
    const schedule = mobile ? undefined : input.schedule
    if (schedule) validSchedulePrompt(text.prompt)

    const changed = getDb().transaction(() => {
      let changed = false
      if (text.title !== existing.title || text.description !== existing.description || text.prompt !== existing.prompt) {
        jobsRepo.update(scope.profileUserId, jobId, text)
        changed = true
      }
      if (refs && !sameRefs(jobId, refs)) {
        jobAgentRepo.setAgentIds(jobId, refs.agentIds)
        jobMcpRepo.setProviderIds(jobId, refs.mcpIds)
        // No `explicitMode`: a pulled `modeName` is preserved, never rewritten.
        rebuildJobManifest(scope.profileUserId, jobId)
        jobsRepo.touch(scope.profileUserId, jobId)
        changed = true
      }
      if (schedule) saveInlineSchedule(scope, jobId, schedule, now)
      else if (schedule === null) turnOffInlineSchedule(scope, jobId)
      return changed
    })
    if (changed) {
      logger.info('job saved', { jobId, agents: refs?.agentIds.length ?? null, mcps: refs?.mcpIds.length ?? null })
      syncService.markDirty(scope.profileUserId)
    }
    return jobService.getDetail(scope.profileUserId, jobId)
  }
}

function validText(input: LocalJobFormInput): Pick<JobRow, 'title' | 'description' | 'prompt'> {
  if (!input || typeof input !== 'object') throw new JobError('invalid_input', 'The job form is invalid.')
  if (typeof input.title !== 'string' || !input.title.trim()) throw new JobError('invalid_input', 'Enter a title for this job.')
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new JobError('invalid_input', 'Enter a prompt for this job.')
  const description = typeof input.description === 'string' && input.description.trim() ? input.description : null
  return { title: input.title, description, prompt: input.prompt }
}

/**
 * The form's agents and connectors as they will be stored. An agent that no
 * longer exists, is off (unless the job already has it: a disabled shell a sync
 * pull attached stays), or is a chat's conductor is dropped (the form offers
 * none of those); a vault agent is refused outright, since it can never run a
 * job. What remains must include an agent.
 */
function validRefs(scope: RunScope, input: LocalJobFormInput, attached: ReadonlySet<string> = new Set()): { agentIds: string[]; mcpIds: string[] } {
  const requested = Array.isArray(input.agentIds) ? [...new Set(input.agentIds.filter((id) => typeof id === 'string'))] : []
  const requestedMcps = Array.isArray(input.mcpProviderIds) ? [...new Set(input.mcpProviderIds.filter((id) => typeof id === 'string'))] : []
  if (requested.some((id) => isVaultAgent(id))) throw new JobError('invalid_input', new VaultAgentRefused('A job').message)
  const agentIds = requested.filter((id) => {
    const row = agentRepo.getOwned(scope.settingsUserId, id) ?? agentRepo.getOwned(scope.profileUserId, id)
    return !!row && (row.enabled || attached.has(id)) && row.source !== 'vault' && typeof row.driverConfig?.conductorChatId !== 'string'
  })
  const validMcps = new Set(mcpProviderRepo.list(scope.settingsUserId).map((p) => p.id))
  const mcpIds = requestedMcps.filter((id) => validMcps.has(id))
  if (agentIds.length !== requested.length || mcpIds.length !== requestedMcps.length) {
    logger.warn('job form: dropped unavailable ids', {
      agents: requested.filter((id) => !agentIds.includes(id)),
      mcps: requestedMcps.filter((id) => !mcpIds.includes(id))
    })
  }
  if (agentIds.length === 0) {
    throw new JobError('no_agent', requestedMcps.length > 0 ? CONNECTORS_NEED_AGENT_MESSAGE : JOB_NO_AGENT_MESSAGE)
  }
  return { agentIds, mcpIds }
}

function sameRefs(jobId: string, refs: { agentIds: string[]; mcpIds: string[] }): boolean {
  const agents = jobAgentRepo.listAgentIds(jobId)
  const mcps = jobMcpRepo.listProviderIds(jobId)
  return agents.length === refs.agentIds.length && agents.every((id, i) => id === refs.agentIds[i])
    && mcps.length === refs.mcpIds.length && mcps.every((id) => refs.mcpIds.includes(id))
}

/** The scheduler's own limit (`jobScheduleService`), checked before anything is written. */
function validSchedulePrompt(prompt: string): void {
  if (prompt.length > 64000) throw new JobError('invalid_input', 'The Job needs instructions of 1–64000 characters before scheduling.')
}

/** `base` or `base (n)`: a name main gave, which a new timing may replace. */
function isGivenName(name: string, base: string): boolean {
  return name === base || (name.startsWith(`${base} (`) && /^ \(\d+\)$/.test(name.slice(base.length)))
}

/**
 * Turn the job's inline schedule on at `schedule`, adopting the job as it now
 * stands. Its name follows its timing unless the user renamed it in the
 * Schedules tab. A save that changes nothing about it writes nothing.
 */
function saveInlineSchedule(scope: RunScope, jobId: string, schedule: InlineJobScheduleInput, now: number): void {
  if (!schedule || typeof schedule.cron !== 'string' || typeof schedule.timezone !== 'string') throw new JobError('invalid_input', 'The schedule is invalid.')
  const job = jobsRepo.getById(scope.profileUserId, jobId)
  if (!job) throw new JobError('not_found', 'This job is no longer available.')
  const prior = inlineJobSchedule(scope, jobId)
  const label = scheduleTimingName(schedule.cron, schedule.editorMetadata)
  const name = !prior || isGivenName(prior.name, scheduleTimingName(prior.definition.cron, prior.editorMetadata))
    ? uniqueJobScheduleName(scope, jobId, label, prior?.id)
    : prior.name
  if (prior && prior.enabled && prior.name === name && prior.definition.jobRevision === jobScheduleRevision(job)) {
    const cron = schedule.cron.trim().replace(/\s+/g, ' ')
    let timezone: string | null = null
    try { timezone = scheduleTimezone(schedule.timezone) } catch { /* `writeJobSchedule` reports it */ }
    const metadata = (value: unknown) => JSON.stringify(normalizeScheduleEditorMetadata(value, cron))
    if (prior.definition.cron === cron && prior.definition.timezone === timezone
      && metadata(prior.editorMetadata) === metadata(schedule.editorMetadata)) return
  }
  writeJobSchedule(scope, job, prior, { name, cron: schedule.cron, timezone: schedule.timezone, enabled: true, editorMetadata: schedule.editorMetadata, inline: true }, now)
}

/** "Only when I run it": the inline schedule is kept, with its history, and turned off. */
function turnOffInlineSchedule(scope: RunScope, jobId: string): void {
  const row = inlineJobSchedule(scope, jobId)
  if (!row || !row.enabled) return
  localScheduleRepo.save({ ...row, enabled: false, reason: null, revision: nanoid(), cursorVersion: row.cursorVersion + 1 })
}
