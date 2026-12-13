import { createHash } from 'node:crypto'
import { nanoid } from 'nanoid'
import { getDb } from '../db/client'
import { jobsRepo, jobAgentRepo, jobMcpRepo, type JobRow } from '../db/jobs'
import { localScheduleRepo, type ScheduleBindingRow, type ScheduleOccurrenceRow } from '../db/localSchedules'
import { agentRepo } from '../db/agents'
import { mcpProviderRepo } from '../db/mcpProviders'
import { taskRuntimeRepo } from '../db/taskRuntimes'
import { scriptRuntimeRepo } from '../db/scriptRuntimes'
import { taskRepo } from '../db/tasks'
import { jobRuntimeDefinition } from '../tasks/jobRuntimeDefinition'
import { nextScheduleOccurrence, scheduleMinute, scheduleTimezone, parseScheduleCron } from '../tasks/scheduleCron'
import { normalizeScheduleEditorMetadata, scheduleTimingName, type ScheduleEditorMetadata } from '../../shared/scheduleTemplates'
import { routeJob } from './jobExecution/routing'
import { canScheduleJob, type LocalJobScheduleSnapshot, type JobScheduleSaveInput, type JobScheduleMutationInput, type JobScheduleEnableInput } from '../../shared/localJobSchedules'
import type { LocalJobScheduleDefinition, LocalScheduleHistoryInput, LocalScheduleStopInput } from '../../shared/localSchedules'
import { localScheduleService, occurrenceDto, reconcileOccurrence } from './localScheduleService'
import { prepareScheduledJob } from './jobExecution/scheduled'
import { runExecutionService, type RunScope } from './runExecutionService'
import { taskRuntimeService } from './taskRuntimeService'
import { taskService } from './taskService'
import { jobRunsOnMobile } from './jobExecution/mobileOnly'
import { jobHasNoAgent, SCHEDULE_NO_AGENT_MESSAGE } from './jobExecution/noAgent'
import { ASSISTANT_JOB_MODE_LABEL } from '../../shared/jobMode'
import { createLogger } from '../logger/logger'
import { onJobRestored } from './jobEvents'

const logger = createLogger('job-schedule')

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export type JobBinding = Omit<ScheduleBindingRow, 'definition'> & { definition: LocalJobScheduleDefinition }
const isJobBinding = (row: ScheduleBindingRow): row is JobBinding => row.definition.executionType === 'job'
const pending = new Set<string>()
/** A Job mobile runs as the Assistant never runs here, so it is not scheduled here either. */
export const SCHEDULE_ON_MOBILE_MESSAGE = "This Job runs on mobile as the Assistant, so it can't be scheduled on this device."

/** Include attachments: changing tools/participants is an execution change too. */
export function jobScheduleRevision(job: JobRow): string {
  return hash([job.userId, job.id, job.type, job.title, job.prompt, job.router, job.script, job.budget, job.modeId,
    job.agentId, job.cinnaPriority, job.syncDeps, jobAgentRepo.listAgentIds(job.id).sort(), jobMcpRepo.listProviderIds(job.id).sort()])
}
function isLiveJob(scope: RunScope, jobId: string): boolean {
  const job = jobsRepo.getById(scope.profileUserId, jobId)
  return !!job && !job.deletedAt
}
/** The reason `check` turns a schedule off with while its Job is deleted; `jobRestored` looks for it. */
const JOB_GONE = 'This Job is no longer available in the active profile.'
function requireJob(scope: RunScope, id: string): JobRow {
  const job = typeof id === 'string' ? jobsRepo.getById(scope.profileUserId, id) : undefined
  if (!job || job.deletedAt) throw new Error(JOB_GONE)
  if (!canScheduleJob(job.type)) throw new Error('Only local Jobs can run on this device’s scheduler.')
  jobRuntimeDefinition(job)
  if (!job.prompt.trim() || job.prompt.length > 64000) throw new Error('The Job needs instructions of 1–64000 characters before scheduling.')
  return job
}
function assertScope(scope: RunScope, input: { profileUserId: string }): void {
  if (!input || input.profileUserId !== scope.profileUserId) throw new Error('The active profile changed. Reopen this Job’s schedules.')
}
function requireBinding(scope: RunScope, id: string, jobId?: string, includeDeleted = false): JobBinding {
  const row = localScheduleRepo.get(scope.profileUserId, id)
  if (!row || !isJobBinding(row) || (!includeDeleted && row.definition.deletedAt) || (jobId !== undefined && row.jobId !== jobId)) throw new Error('This Job schedule is no longer available.')
  return row
}
function reviewedBinding(scope: RunScope, input: JobScheduleMutationInput): JobBinding {
  assertScope(scope, input)
  const row = requireBinding(scope, input.id, input.jobId)
  if (row.revision !== input.revision) throw new Error('This schedule changed a moment ago. Try again.')
  return row
}
function rows(scope: RunScope, jobId: string): JobBinding[] {
  return localScheduleRepo.list(scope.profileUserId).filter(isJobBinding).filter(row => row.jobId === jobId && !row.definition.deletedAt)
}
function jobProblem(scope: RunScope, binding: JobBinding): string | null {
  try {
    const job = requireJob(scope, binding.jobId)
    if (jobScheduleRevision(job) !== binding.definition.jobRevision) return 'The Job changed since this schedule was turned on. Turn it on again to use the Job as it is now.'
    return null
  } catch (error) { return message(error) }
}
/** Who answers an ordinary job's run, as `jobRouting` decides it for the executor. */
function ordinaryRouting(scope: RunScope, job: JobRow): string {
  if (jobRunsOnMobile(job)) return ASSISTANT_JOB_MODE_LABEL
  const { routing, rows } = routeJob(scope, jobAgentRepo.listAgentIds(job.id), jobMcpRepo.listProviderIds(job.id))
  const name = (id: string | null) => (id && rows.get(id)?.name) || 'Unavailable agent'
  if (routing.router === 'none') return 'No agent'
  if (routing.router === 'direct') return `Direct to ${name(routing.rootAgentId)}`
  return routing.rootAgentId ? `Coordinated by ${name(routing.rootAgentId)}` : 'Coordinated by the Default runtime'
}
function summary(scope: RunScope, job: JobRow): string {
  const agents = job.router === 'script' && job.script
    ? Object.entries(job.script.agents).map(([alias, descriptor]) => descriptor.name || alias)
    : jobAgentRepo.listAgentIds(job.id).map(id => (agentRepo.getOwned(scope.settingsUserId, id) ?? agentRepo.getOwned(scope.profileUserId, id))?.name ?? 'Unavailable agent')
  const tools = jobMcpRepo.listProviderIds(job.id).map(id => mcpProviderRepo.getOwned(scope.settingsUserId, id)?.name ?? 'Unavailable tool')
  const routing = job.router === 'script' ? 'Script Job' : job.router === 'coordinator' ? 'Coordinator Job' : 'Ordinary Job'
  const route = job.router ? [] : [ordinaryRouting(scope, job)]
  const budget = job.router ? `${job.budget?.maxRounds ?? 20} turns / ${job.budget?.maxMinutes ?? 60} minutes` : 'Same routing and turn controls as Run'
  return [routing, `Agents: ${agents.join(', ') || 'none'}`, `Tools: ${tools.join(', ') || 'none'}`, ...route, budget].join(' · ')
}

/** What a job schedule is set to, whoever writes it: the Schedules tab or the job form. */
export interface JobScheduleWrite {
  name: string
  cron: string
  timezone: string
  enabled: boolean
  editorMetadata?: ScheduleEditorMetadata | null
  inline?: boolean
}

/**
 * Validate and write one job schedule, opening only a savepoint of its own so
 * the job form's transaction can roll it back with the job. The caller has
 * checked the job is schedulable here and that `prior`, if any, is current.
 */
export function writeJobSchedule(scope: RunScope, job: JobRow, prior: JobBinding | undefined, input: JobScheduleWrite, now: number): string {
  const jobRevision = jobScheduleRevision(job)
  if (typeof input.name !== 'string' || !input.name.trim() || input.name !== input.name.trim() || input.name.length > 255) throw new Error('Enter a schedule name of 1–255 characters without surrounding spaces.')
  if (typeof input.enabled !== 'boolean' || typeof input.cron !== 'string' || typeof input.timezone !== 'string') throw new Error('The schedule form is invalid.')
  const cron = input.cron.trim().replace(/\s+/g, ' '), timezone = scheduleTimezone(input.timezone)
  const nextDueAt = nextScheduleOccurrence(cron, timezone, now)
  const editorMetadata = normalizeScheduleEditorMetadata(input.editorMetadata, cron)
  if (input.editorMetadata && !editorMetadata) throw new Error('The selected days and hours do not match this schedule.')
  if (rows(scope, job.id).some(row => row.name === input.name && row.id !== prior?.id)) throw new Error('Schedule names must be unique within this Job.')
  const inline = input.inline ?? prior?.definition.inline === true
  if (inline && rows(scope, job.id).some(row => row.definition.inline && row.id !== prior?.id)) throw new Error('This Job already has a schedule set in its form.')
  const definition: LocalJobScheduleDefinition = { executionType: 'job', jobId: job.id, jobTitle: job.title, jobRevision, prompt: job.prompt, name: input.name, cron, timezone,
    ...(inline ? { inline: true as const } : {}) }
  const id = prior?.id ?? nanoid()
  getDb().transaction(() => {
    localScheduleRepo.save({ id, userId: scope.profileUserId, manifestId: `job:${job.id}`, name: input.name,
      definition, revision: nanoid(), jobId: job.id, jobFingerprint: jobRevision, jobIds: [job.id], enabled: input.enabled, reason: null,
      watermark: Math.max(prior?.watermark ?? -Infinity, Math.floor(now / 60000)), nextDueAt: input.enabled ? nextDueAt : null,
      enabledSince: input.enabled ? now : null, lastAttemptAt: prior?.lastAttemptAt ?? null, lastCompletedAt: prior?.lastCompletedAt ?? null,
      cursorVersion: (prior?.cursorVersion ?? 0) + 1, editorMetadata })
  })
  return id
}

/** The job's schedule set in its form, if it has one. */
export function inlineJobSchedule(scope: RunScope, jobId: string): JobBinding | undefined {
  return rows(scope, jobId).find(row => row.definition.inline === true)
}

/** A schedule name unused in this job: `base`, else `base (2)`, `base (3)`… */
export function uniqueJobScheduleName(scope: RunScope, jobId: string, base: string, exceptId?: string): string {
  const taken = new Set(rows(scope, jobId).filter(row => row.id !== exceptId).map(row => row.name))
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) if (!taken.has(`${base} (${n})`)) return `${base} (${n})`
}

/** The name the form gives an inline schedule: its timing (`scheduleTimingName`). */
export function inlineScheduleLabel(cron: string, editorMetadata: unknown): string {
  return scheduleTimingName(cron, editorMetadata)
}

/** Refuse to schedule a job that cannot run here. Existing schedules stay; `check` skips them. */
function refuseUnschedulable(scope: RunScope, job: JobRow): void {
  if (jobRunsOnMobile(job)) throw new Error(SCHEDULE_ON_MOBILE_MESSAGE)
  if (jobHasNoAgent(scope, job)) throw new Error(SCHEDULE_NO_AGENT_MESSAGE)
}

export const jobScheduleService = {
  list(scope: RunScope, jobId: string): LocalJobScheduleSnapshot {
    const job = requireJob(scope, jobId), jobRevision = jobScheduleRevision(job)
    return { profileUserId: scope.profileUserId, jobId, jobTitle: job.title, jobPrompt: job.prompt, jobSummary: summary(scope, job), jobScript: job.script, jobRevision,
      items: rows(scope, jobId).map(row => {
        const problem = jobProblem(scope, row)
        const last = localScheduleRepo.latest(scope.profileUserId, row.id)
        return { profileUserId: scope.profileUserId, name: row.name, cron: row.definition.cron, timezone: row.definition.timezone,
          prompt: job.prompt, revision: row.revision, problem, editorMetadata: normalizeScheduleEditorMetadata(row.editorMetadata, row.definition.cron),
          ...(row.definition.inline ? { inline: true } : {}),
          binding: { id: row.id, enabled: row.enabled && !problem, reason: problem ?? row.reason, jobId,
            nextDueAt: row.nextDueAt, last: last ? occurrenceDto(last) : null } }
      }) }
  },

  save(scope: RunScope, input: JobScheduleSaveInput, now = Date.now()): LocalJobScheduleSnapshot {
    assertScope(scope, input)
    const job = requireJob(scope, input.jobId), jobRevision = jobScheduleRevision(job)
    // `enable` saves through here too.
    refuseUnschedulable(scope, job)
    if (jobRevision !== input.jobRevision) throw new Error('The Job changed a moment ago. Try again.')
    const prior = input.id ? reviewedBinding(scope, { ...input, id: input.id, revision: input.revision ?? null }) : undefined
    // An edit from the tab keeps the form's marker (`writeJobSchedule` carries it from `prior`).
    writeJobSchedule(scope, job, prior, { name: input.name, cron: input.cron, timezone: input.timezone, enabled: input.enabled, editorMetadata: input.editorMetadata }, now)
    return this.list(scope, job.id)
  },

  enable(scope: RunScope, input: JobScheduleEnableInput, now = Date.now()): LocalJobScheduleSnapshot {
    const row = reviewedBinding(scope, input)
    return this.save(scope, { ...input, name: row.name, cron: row.definition.cron, timezone: row.definition.timezone, enabled: true, editorMetadata: row.editorMetadata }, now)
  },
  /**
   * A deleted Job brought back (the toast's Undo): the schedules the scheduler
   * turned off *because* it was deleted go back on, through `enable`, so the
   * next due time is worked out as on any re-enable. One the user turned off,
   * or that went off for another reason, stays off. Best effort: a schedule
   * that cannot go back on keeps its reason on the Schedules tab.
   */
  jobRestored(scope: RunScope, jobId: string, now = Date.now()): void {
    const job = jobsRepo.getById(scope.profileUserId, jobId)
    if (!job || job.deletedAt) return
    for (const row of rows(scope, jobId)) {
      if (row.enabled || row.reason !== JOB_GONE) continue
      try {
        this.enable(scope, { profileUserId: scope.profileUserId, jobId, id: row.id, revision: row.revision, jobRevision: jobScheduleRevision(job) }, now)
      } catch { /* stays off with its reason */ }
    }
  },
  disable(scope: RunScope, input: JobScheduleMutationInput): void {
    const row = reviewedBinding(scope, input)
    localScheduleRepo.save({ ...row, enabled: false, reason: null, revision: nanoid(), cursorVersion: row.cursorVersion + 1 })
  },
  delete(scope: RunScope, input: JobScheduleMutationInput): void {
    const row = reviewedBinding(scope, input)
    localScheduleRepo.save({ ...row, name: `${row.name} [deleted ${row.id}]`, definition: { ...row.definition, deletedAt: Date.now() },
      enabled: false, reason: 'This schedule was deleted.', revision: nanoid(), cursorVersion: row.cursorVersion + 1 })
  },
  history(scope: RunScope, input: LocalScheduleHistoryInput) {
    assertScope(scope, input); requireBinding(scope, input.bindingId, undefined, true)
    return localScheduleService.history(scope, input)
  },
  stop(scope: RunScope, input: LocalScheduleStopInput): void {
    assertScope(scope, input); requireBinding(scope, input.bindingId, undefined, true)
    const receipt = localScheduleRepo.unfinished(scope.profileUserId, input.bindingId).find(row => row.id === input.occurrenceId)
    if (!receipt) return
    if (!receipt.taskId) {
      localScheduleRepo.updateOccurrence(scope.profileUserId, receipt.id, { status: 'cancelled', reason: 'Interrupted admission dismissed.', finishedAt: Date.now() })
    } else if (scriptRuntimeRepo.owner(scope.profileUserId, receipt.taskId) || taskRuntimeRepo.get(scope.profileUserId, receipt.taskId)) {
      taskRuntimeService.cancel(scope.profileUserId, receipt.taskId)
    } else if (receipt.chatId && runExecutionService.isRunning(receipt.chatId)) {
      runExecutionService.cancelChat(scope.profileUserId, receipt.chatId)
    } else if (taskRepo.getById(scope.profileUserId, receipt.taskId)) {
      taskService.setStatus(scope.profileUserId, receipt.taskId, 'cancelled')
    }
  },

  /** Shares the activated scheduler; async preflight is parallel, actual runs are detached. */
  async check(scope: RunScope, current: () => boolean, now: () => number = Date.now): Promise<void> {
    const due: Promise<void>[] = []
    for (const binding of localScheduleRepo.list(scope.profileUserId).filter(isJobBinding)) {
      if (!current()) return
      for (const row of localScheduleRepo.unfinished(scope.profileUserId, binding.id)) reconcileOccurrence(row)
      // Off only because its Job was deleted, and the Job is back (an Undo here
      // or synced from another device): on again, from the next due time.
      if (!binding.enabled && binding.reason === JOB_GONE && !binding.definition.deletedAt && isLiveJob(scope, binding.jobId)) {
        this.jobRestored(scope, binding.jobId, now())
        continue
      }
      if (!binding.enabled || binding.definition.deletedAt) continue
      const problem = jobProblem(scope, binding)
      if (problem) { localScheduleRepo.save({ ...binding, enabled: false, reason: problem }); continue }
      const observedAt = now(), observed = Math.floor(observedAt / 60000)
      if (observed <= binding.watermark) continue
      if (binding.nextDueAt == null || binding.nextDueAt > observedAt) { localScheduleRepo.observe(scope.profileUserId, binding.id, observed); continue }
      if (pending.has(binding.id)) continue
      if (skipUnrunnableJob(scope, binding, observedAt)) continue
      pending.add(binding.id)
      due.push(admit(scope, binding, current, now, observedAt).finally(() => pending.delete(binding.id)))
    }
    await Promise.all(due)
  }
}

/**
 * A due occurrence of a job that cannot run here — one mobile runs as the
 * Assistant, or a local job with no agent — is passed over, not failed: no
 * task, run or occurrence row, just the cursor moved to the next occurrence so
 * the skip is logged once per occurrence rather than every check.
 * `prepareScheduledJob` refuses the same jobs as a backstop.
 */
function skipUnrunnableJob(scope: RunScope, binding: JobBinding, observedAt: number): boolean {
  const job = jobsRepo.getById(scope.profileUserId, binding.jobId)
  if (!job) return false
  const why = jobRunsOnMobile(job) ? 'runs on mobile as the Assistant' : jobHasNoAgent(scope, job) ? 'has no agent' : null
  if (!why) return false
  const minute = scheduleMinute(parseScheduleCron(binding.definition.cron), binding.definition.timezone, binding.nextDueAt!)
  const nextDueAt = nextScheduleOccurrence(binding.definition.cron, binding.definition.timezone, observedAt, minute.civilKey)
  localScheduleRepo.claim(binding, nextDueAt, observedAt)
  logger.info(`skipped a scheduled job that ${why}`, { jobId: job.id, bindingId: binding.id })
  return true
}

async function admit(scope: RunScope, binding: JobBinding, current: () => boolean, now: () => number, observedAt: number): Promise<void> {
  const observed = Math.floor(observedAt / 60000)
  const valid = () => current() && Math.floor(now() / 60000) === observed
  const minute = scheduleMinute(parseScheduleCron(binding.definition.cron), binding.definition.timezone, binding.nextDueAt!)
  const nextDueAt = nextScheduleOccurrence(binding.definition.cron, binding.definition.timezone, observedAt, minute.civilKey)
  const receipt: ScheduleOccurrenceRow = { id: nanoid(), bindingId: binding.id, userId: scope.profileUserId,
    civilKey: minute.civilKey, utcMinute: minute.utcMinute, definition: binding.definition, revision: binding.revision,
    status: 'prepared', taskId: null, runId: null, chatId: null, reason: null, scheduledFor: binding.nextDueAt, observedAt,
    coveredThrough: observedAt, startedAt: null, finishedAt: null, triggerKind: minute.utcMinute < observed ? 'catch_up' : 'scheduled', resultKind: null, commandOutcome: null }
  let prepared: ReturnType<Awaited<ReturnType<typeof prepareScheduledJob>>> | undefined
  try {
    // A due occurrence is never gated on earlier work: it launches its own
    // task/run/chat and runs beside the agent's other turns.
    const factory = await prepareScheduledJob(scope, requireJob(scope, binding.jobId), current)
    if (!valid()) return
    const live = requireBinding(scope, binding.id)
    if (!live.enabled || live.revision !== binding.revision || jobProblem(scope, live)) return
    getDb().transaction(() => {
      if (!valid() || !localScheduleRepo.claim(binding, nextDueAt, observedAt)) return
      if (localScheduleRepo.occurrence(scope.profileUserId, binding.id, minute.civilKey)) return
      prepared = factory()
      localScheduleRepo.insertOccurrence({ ...receipt, taskId: prepared.taskId, runId: prepared.runId, chatId: prepared.chatId, resultKind: 'agent_started' })
    })
  } catch (error) {
    prepared = undefined
    if (!valid()) return
    const live = localScheduleRepo.get(scope.profileUserId, binding.id)
    if (!live || !isJobBinding(live) || live.revision !== binding.revision || !live.enabled) return
    const problem = jobProblem(scope, live)
    if (problem) { localScheduleRepo.save({ ...live, enabled: false, reason: problem }); return }
    getDb().transaction(() => {
      if (localScheduleRepo.claim(binding, nextDueAt, observedAt) && !localScheduleRepo.occurrence(scope.profileUserId, binding.id, minute.civilKey))
        localScheduleRepo.insertOccurrence({ ...receipt, status: 'failed', resultKind: 'execution_error', reason: message(error), finishedAt: now() })
    })
  }
  if (!prepared) return
  try {
    // The minute check guards the claim only; an admitted run launches even if
    // a minute boundary passed since.
    if (!current()) throw new Error('The active profile changed before launch. Review the interrupted task.')
    localScheduleRepo.updateOccurrence(scope.profileUserId, receipt.id, { status: 'dispatched', startedAt: now() })
    prepared.launch()
  } catch (error) {
    const reason = message(error)
    prepared.interrupt(reason)
    localScheduleRepo.updateOccurrence(scope.profileUserId, receipt.id, { status: 'interrupted', reason })
  }
}

// A Job brought back by Undo: its schedules go back on now, not at the next minute's check.
onJobRestored((scope, jobId) => jobScheduleService.jobRestored(scope, jobId))
