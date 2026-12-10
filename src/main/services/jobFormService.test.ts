import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'
import type { LocalJobFormInput, InlineJobScheduleInput } from '../../shared/jobs'

/**
 * The local job form's two writes, `createLocal` and `saveLocal`: the job, its
 * ordered agents, its connectors and its one inline schedule in a single
 * transaction, and saving the form as consent for the schedule it shows (D8).
 */

const state = vi.hoisted(() => ({ database: null as TestDatabase | null, prepare: vi.fn() }))
vi.mock('../db/client', () => ({ getDb: () => state.database!.db, getRawSqlite: () => state.database!.sqlite }))
vi.mock('../db/sync', () => ({ syncRepo: { getState: () => ({ deviceId: 'this-device' }) } }))
vi.mock('../logger/logger', () => ({ createLogger: () => ({ info() {}, debug() {}, warn() {}, error() {} }) }))
vi.mock('../auth/scope', () => ({
  getSettingsScopeUserId: () => '__default__',
  getProfileScopeUserId: () => '__default__',
  getAgentLookupScope: () => ['__default__']
}))
vi.mock('./cinnaApiService', () => ({ getCinnaServerUrl: () => null, cinnaApiService: {} }))
vi.mock('./syncService', () => ({ syncService: { markDirty: () => undefined } }))
vi.mock('./jobExecution/scheduled', () => ({ prepareScheduledJob: state.prepare, interruptScheduledOrdinaryJob: vi.fn() }))
vi.mock('./localAgents/localAgentService', () => ({ localAgentService: { get: vi.fn() } }))
vi.mock('./localAgents/commandService', () => ({ commandService: {} }))
vi.mock('./scriptRuntimeService', () => ({ scriptRuntimeService: {} }))
vi.mock('./taskRuntimeService', () => ({ taskRuntimeService: { cancel: vi.fn() } }))
vi.mock('./runExecutionService', () => ({ runExecutionService: { isRunning: () => false, cancelChat: vi.fn() } }))

const { jobFormService, CONNECTORS_NEED_AGENT_MESSAGE } = await import('./jobFormService')
const { jobScheduleService, jobScheduleRevision } = await import('./jobScheduleService')
const { localScheduleRepo } = await import('../db/localSchedules')
const { jobsRepo, jobAgentRepo, jobMcpRepo, jobRunsRepo } = await import('../db/jobs')
const { COLLECTION_MAPPERS, newResolveCache } = await import('../sync/collections')
const { JOB_NO_AGENT_MESSAGE } = await import('../../shared/jobRouting')

const USER = '__default__'
const scope = { profileUserId: USER, settingsUserId: USER }
const BASE = Date.parse('2026-09-14T07:00:00Z')
const MORNING: InlineJobScheduleInput = {
  cron: '0 8 * * 1-5', timezone: 'UTC',
  editorMetadata: { mode: 'template', templateId: 'workday-morning', templateVersion: 1, weekdays: [1, 2, 3, 4, 5], hours: [8] }
}
const CUSTOM: InlineJobScheduleInput = { cron: '0 9 * * 1,3', timezone: 'UTC', editorMetadata: { mode: 'custom', weekdays: [1, 3], hours: [9] } }

function form(patch: Partial<LocalJobFormInput> = {}): LocalJobFormInput {
  return { title: 'Morning digest', description: null, prompt: 'Summarise the inbox.', agentIds: ['zulu', 'alpha'], mcpProviderIds: [], ...patch }
}
const schedules = (jobId: string) => jobScheduleService.list(scope, jobId).items
const inline = (jobId: string) => localScheduleRepo.list(USER).find((row) => row.jobId === jobId && row.definition.executionType === 'job' && row.definition.inline)

beforeEach(() => {
  state.database = createTestDatabase()
  state.prepare.mockReset()
  for (const id of ['zulu', 'alpha']) {
    state.database.raw
      .prepare("INSERT INTO agents (id,user_id,name,protocol,card_url,enabled,created_at) VALUES (?,?,?,'a2a',?,1,1)")
      .run(id, USER, id, `https://${id}.example/.well-known/agent.json`)
  }
  state.database.raw.prepare("INSERT INTO agents (id,user_id,name,protocol,enabled,created_at) VALUES ('off',?,'Off','a2a',0,1)").run(USER)
  state.database.raw.prepare("INSERT INTO mcp_providers (id,user_id,name,transport_type,enabled,created_at) VALUES ('tool',?,'Tool','stdio',1,1)").run(USER)
})
afterEach(() => { state.database?.close(); state.database = null })

describe('createLocal', () => {
  it('refuses a job with no agent, or with connectors and no agent, and writes nothing', () => {
    expect(() => jobFormService.createLocal(scope, form({ agentIds: [] }), BASE)).toThrow(JOB_NO_AGENT_MESSAGE)
    expect(() => jobFormService.createLocal(scope, form({ agentIds: [], mcpProviderIds: ['tool'] }), BASE)).toThrow(CONNECTORS_NEED_AGENT_MESSAGE)
    // An agent that is switched off is not one the job can run on.
    expect(() => jobFormService.createLocal(scope, form({ agentIds: ['off', 'gone'] }), BASE)).toThrow(JOB_NO_AGENT_MESSAGE)
    expect(() => jobFormService.createLocal(scope, form({ title: '  ' }), BASE)).toThrow('Enter a title')
    expect(() => jobFormService.createLocal(scope, form({ prompt: '' }), BASE)).toThrow('Enter a prompt')
    expect(jobsRepo.list(USER)).toEqual([])
  })

  it('creates the job with its agents in order, its connectors and no mode', () => {
    const detail = jobFormService.createLocal(scope, form({ mcpProviderIds: ['tool'] }), BASE)
    expect(detail).toMatchObject({ type: 'local', title: 'Morning digest', modeId: null, router: null, agentIds: ['zulu', 'alpha'], mcpProviderIds: ['tool'], noAgent: false })
    expect(detail.syncDeps?.modeName).toBeNull()
    expect(detail.syncDeps?.deps.map((d) => d.name)).toEqual(['zulu', 'alpha', 'Tool'])
    expect(schedules(detail.id)).toEqual([])
  })

  it('turns on the inline schedule with the job, named after its timing', () => {
    const detail = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    const [item] = schedules(detail.id)
    expect(item).toMatchObject({ name: 'Workday morning', inline: true, cron: '0 8 * * 1-5', problem: null,
      binding: { enabled: true, nextDueAt: Date.parse('2026-09-14T08:00:00Z') } })
  })

  it('rolls back the job when its schedule is invalid', () => {
    expect(() => jobFormService.createLocal(scope, form({ schedule: { cron: 'not a cron', timezone: 'UTC', editorMetadata: null } }), BASE)).toThrow()
    expect(() => jobFormService.createLocal(scope, form({ schedule: { cron: '0 8 * * *', timezone: 'Nowhere/Atlantis', editorMetadata: null } }), BASE)).toThrow()
    expect(jobsRepo.list(USER)).toEqual([])
    expect(localScheduleRepo.list(USER)).toEqual([])
    expect(state.database!.raw.prepare('SELECT COUNT(*) AS n FROM job_agents').get()).toEqual({ n: 0 })
  })
})

describe('saveLocal', () => {
  it('keeps the inline schedule on across a change it shows (D8), and turns a tab-made one off', async () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    const job = jobsRepo.getById(USER, id)!
    const tab = jobScheduleService.save(scope, { profileUserId: USER, jobId: id, jobRevision: jobScheduleRevision(job), name: 'Evenings',
      cron: '0 18 * * *', timezone: 'UTC', enabled: true }, BASE)
    expect(tab.items.filter((item) => item.binding?.enabled)).toHaveLength(2)

    jobFormService.saveLocal(scope, id, form({ prompt: 'Summarise the inbox, briefly.', agentIds: ['alpha', 'zulu'], schedule: MORNING }), BASE + 60_000)
    const revision = jobScheduleRevision(jobsRepo.getById(USER, id)!)
    expect(inline(id)).toMatchObject({ enabled: true, definition: { jobRevision: revision, prompt: 'Summarise the inbox, briefly.' } })

    await jobScheduleService.check(scope, () => true, () => BASE + 120_000)
    const after = schedules(id)
    expect(after.find((item) => item.inline)?.binding).toMatchObject({ enabled: true, reason: null })
    expect(after.find((item) => item.name === 'Evenings')?.binding).toMatchObject({ enabled: false, reason: expect.stringContaining('The Job changed since this schedule was turned on') })
    expect(state.prepare).not.toHaveBeenCalled()
  })

  it('keeps an attached agent that is switched off, so a title-only save leaves the agents and the manifest alone', () => {
    const { id } = jobFormService.createLocal(scope, form(), BASE)
    state.database!.raw.prepare("UPDATE agents SET enabled = 0 WHERE id = 'alpha'").run()
    const deps = jobsRepo.getById(USER, id)!.syncDeps
    jobFormService.saveLocal(scope, id, form({ title: 'Renamed' }), BASE)
    expect(jobAgentRepo.listAgentIds(id)).toEqual(['zulu', 'alpha'])
    expect(jobsRepo.getById(USER, id)?.syncDeps).toEqual(deps)
    // A switched-off agent is still not offered as a new one.
    expect(() => jobFormService.saveLocal(scope, id, form({ agentIds: ['zulu', 'off'] }), BASE)).not.toThrow()
    expect(jobAgentRepo.listAgentIds(id)).toEqual(['zulu'])
  })

  it('treats a reorder as a change to the job: a tab-made schedule turns off, the inline one stays on', async () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    jobScheduleService.save(scope, { profileUserId: USER, jobId: id, jobRevision: jobScheduleRevision(jobsRepo.getById(USER, id)!), name: 'Evenings',
      cron: '0 18 * * *', timezone: 'UTC', enabled: true }, BASE)
    jobFormService.saveLocal(scope, id, form({ agentIds: ['alpha', 'zulu'], schedule: MORNING }), BASE + 60_000)
    expect(jobAgentRepo.listAgentIds(id)).toEqual(['alpha', 'zulu'])
    await jobScheduleService.check(scope, () => true, () => BASE + 120_000)
    const after = schedules(id)
    expect(after.find((item) => item.inline)?.binding).toMatchObject({ enabled: true, reason: null })
    expect(after.find((item) => item.name === 'Evenings')?.binding).toMatchObject({ enabled: false, reason: expect.stringContaining('The Job changed since this schedule was turned on') })
  })

  it('keeps a carried-forward foreign agent at its prior place when the local order changes', () => {
    const { id } = jobFormService.createLocal(scope, form(), BASE)
    const foreign = { kind: 'agent' as const, source: 'folder' as const, manifestId: 'elsewhere-uuid', name: 'Conductor' }
    const [zulu, alpha] = jobsRepo.getById(USER, id)!.syncDeps!.deps
    jobsRepo.setSyncDeps(USER, id, { modeName: null, deps: [foreign, zulu, alpha] })
    const names = () => jobsRepo.getById(USER, id)!.syncDeps!.deps.map((d) => d.name)

    jobFormService.saveLocal(scope, id, form({ agentIds: ['alpha', 'zulu'] }), BASE)
    expect(names()).toEqual(['Conductor', 'alpha', 'zulu'])

    const stable = JSON.stringify(jobsRepo.getById(USER, id)!.syncDeps)
    jobFormService.saveLocal(scope, id, form({ title: 'Renamed', agentIds: ['alpha', 'zulu'] }), BASE)
    jobFormService.saveLocal(scope, id, form({ title: 'Again', agentIds: ['alpha', 'zulu'], mcpProviderIds: ['tool'] }), BASE)
    jobFormService.saveLocal(scope, id, form({ title: 'Again', agentIds: ['alpha', 'zulu'], mcpProviderIds: [] }), BASE)
    expect(JSON.stringify(jobsRepo.getById(USER, id)!.syncDeps)).toBe(stable)
  })

  it('turns the inline schedule off, keeping it, for "Only when I run it"', () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    const before = inline(id)!
    jobFormService.saveLocal(scope, id, form({ schedule: null }), BASE)
    expect(inline(id)).toMatchObject({ id: before.id, enabled: false, reason: null, name: 'Workday morning' })
    // And on again from the form.
    jobFormService.saveLocal(scope, id, form({ schedule: MORNING }), BASE)
    expect(inline(id)).toMatchObject({ id: before.id, enabled: true })
  })

  it('leaves schedules alone when the form omits the schedule', () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    const before = inline(id)!
    jobFormService.saveLocal(scope, id, form({ title: 'Renamed' }), BASE)
    expect(inline(id)).toEqual(before)
  })

  it('renames the inline schedule with its timing, unless the user renamed it', () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    jobFormService.saveLocal(scope, id, form({ schedule: CUSTOM }), BASE)
    expect(inline(id)).toMatchObject({ name: 'Custom', definition: { cron: '0 9 * * 1,3' } })

    const row = inline(id)!
    localScheduleRepo.save({ ...row, name: 'My standup' })
    jobFormService.saveLocal(scope, id, form({ schedule: MORNING }), BASE)
    expect(inline(id)).toMatchObject({ name: 'My standup', definition: { cron: '0 8 * * 1-5' } })
  })

  it('gives the inline schedule a name unique within the job', () => {
    const { id } = jobFormService.createLocal(scope, form(), BASE)
    jobScheduleService.save(scope, { profileUserId: USER, jobId: id, jobRevision: jobScheduleRevision(jobsRepo.getById(USER, id)!), name: 'Workday morning',
      cron: '0 7 * * *', timezone: 'UTC', enabled: false }, BASE)
    jobFormService.saveLocal(scope, id, form({ schedule: MORNING }), BASE)
    expect(inline(id)?.name).toBe('Workday morning (2)')
  })

  it('changes neither the job revision nor the schedule on a save that changes nothing', () => {
    const { id } = jobFormService.createLocal(scope, form({ mcpProviderIds: ['tool'], schedule: MORNING }), BASE)
    const job = jobsRepo.getById(USER, id)!
    const revision = jobScheduleRevision(job)
    const binding = inline(id)!
    jobFormService.saveLocal(scope, id, form({ mcpProviderIds: ['tool'], schedule: MORNING }), BASE + 60_000)
    expect(jobScheduleRevision(jobsRepo.getById(USER, id)!)).toBe(revision)
    expect(jobsRepo.getById(USER, id)?.syncDeps).toEqual(job.syncDeps)
    expect(inline(id)).toEqual(binding)
  })

  it('refuses dropping the last agent and keeps the job as it was', () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    expect(() => jobFormService.saveLocal(scope, id, form({ agentIds: [], prompt: 'Changed' }), BASE)).toThrow(JOB_NO_AGENT_MESSAGE)
    expect(jobsRepo.getById(USER, id)?.prompt).toBe('Summarise the inbox.')
    expect(jobAgentRepo.listAgentIds(id)).toEqual(['zulu', 'alpha'])
  })

  it('saves only the text of a job mobile runs as the Assistant, and keeps its marker', () => {
    const { id } = jobFormService.createLocal(scope, form({ agentIds: ['zulu'] }), BASE)
    jobsRepo.setSyncDeps(USER, id, { modeName: '@assistant', deps: [] })
    const detail = jobFormService.saveLocal(scope, id, form({ title: 'Assistant digest', prompt: 'New words', agentIds: [], mcpProviderIds: ['tool'], schedule: MORNING }), BASE)
    expect(detail).toMatchObject({ title: 'Assistant digest', prompt: 'New words', runsOnMobile: true, noAgent: false, agentIds: ['zulu'], mcpProviderIds: [] })
    expect(jobsRepo.getById(USER, id)?.syncDeps?.modeName).toBe('@assistant')
    expect(jobMcpRepo.listProviderIds(id)).toEqual([])
    expect(localScheduleRepo.list(USER)).toEqual([])
  })

  it('refuses an autonomous job', () => {
    const job = jobsRepo.create(USER, { type: 'local', title: 'Auto', prompt: 'Go', router: 'coordinator' })
    expect(() => jobFormService.saveLocal(scope, job.id, form(), BASE)).toThrow('not edited in this form')
  })
})

describe('a change pulled from another device', () => {
  it('turns the inline schedule off when the pull only reorders the agents', async () => {
    const { id } = jobFormService.createLocal(scope, form({ schedule: MORNING }), BASE)
    const job = jobsRepo.getById(USER, id)!
    const deps = (JSON.parse(JSON.stringify(job.syncDeps!.deps)) as unknown[]).reverse()
    COLLECTION_MAPPERS.find((m) => m.collection === 'job')!.apply(USER, id,
      { type: 'local', title: job.title, description: null, prompt: job.prompt, modeName: null,
        deps, folderId: null, position: job.position, deletedAt: null },
      false, { clientUpdatedAt: Date.now(), cache: newResolveCache() })
    expect(jobAgentRepo.listAgentIds(id)).toEqual(['alpha', 'zulu'])
    await jobScheduleService.check(scope, () => true, () => BASE + 60_000)
    expect(inline(id)).toMatchObject({ enabled: false, reason: expect.stringContaining('The Job changed since this schedule was turned on') })
  })

  it('turns the inline schedule off with the changed-job reason (no consent was given here)', async () => {
    const { id } = jobFormService.createLocal(scope, form({ agentIds: ['zulu'], schedule: MORNING }), BASE)
    const job = jobsRepo.getById(USER, id)!
    expect(inline(id)?.enabled).toBe(true)
    COLLECTION_MAPPERS.find((m) => m.collection === 'job')!.apply(USER, id,
      { type: 'local', title: job.title, description: null, prompt: 'Edited on the other device', modeName: null,
        deps: JSON.parse(JSON.stringify(job.syncDeps!.deps)), folderId: null, position: job.position, deletedAt: null },
      false, { clientUpdatedAt: Date.now(), cache: newResolveCache() })
    await jobScheduleService.check(scope, () => true, () => BASE + 60_000)
    expect(inline(id)).toMatchObject({ enabled: false, reason: expect.stringContaining('The Job changed since this schedule was turned on') })
    expect(jobRunsRepo.listByJob(USER, id)).toEqual([])
  })
})
