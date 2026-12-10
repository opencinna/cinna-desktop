import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'
import type { JobDepDescriptor } from '../../shared/sync'

/**
 * A job's agents keep the order the user picked, because the first that can
 * conduct coordinates its run. The order lives in `job_agents.position` and
 * travels in the synced manifest's `deps` array — no new manifest field — so it
 * must survive both directions: local edit → manifest, and pull → join rows.
 */

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
vi.mock('../db/client', () => ({
  getDb: () => holder.current!.db,
  getRawSqlite: () => holder.current!.sqlite
}))
vi.mock('../auth/scope', () => ({
  getSettingsScopeUserId: () => '__default__',
  getProfileScopeUserId: () => '__default__',
  getAgentLookupScope: () => ['__default__']
}))
vi.mock('./cinnaApiService', () => ({ getCinnaServerUrl: () => null, cinnaApiService: {} }))
vi.mock('./syncService', () => ({ syncService: { markDirty: () => undefined } }))

const { COLLECTION_MAPPERS, newResolveCache } = await import('../sync/collections')
const { jobsRepo, jobAgentRepo } = await import('../db/jobs')
const { jobService } = await import('./jobService')

const USER = '__default__'
const JOB_ID = 'job-1'

/** Ids deliberately against the alphabet, so id order and user order differ. */
function seedAgents(): void {
  for (const id of ['zulu', 'alpha', 'mike']) {
    holder.current!.raw
      .prepare("INSERT INTO agents (id,user_id,name,protocol,card_url,enabled,created_at) VALUES (?,?,?,'a2a',?,1,1)")
      .run(id, USER, id, `https://${id}.example/.well-known/agent.json`)
  }
}

const dep = (id: string): JobDepDescriptor => ({
  kind: 'agent',
  source: 'local',
  cardUrl: `https://${id}.example/.well-known/agent.json`,
  name: id
})

function applyIncomingJob(deps: JobDepDescriptor[]): void {
  COLLECTION_MAPPERS.find((m) => m.collection === 'job')!.apply(
    USER,
    JOB_ID,
    { type: 'local', title: 'Pulled', description: null, prompt: 'Go', modeName: null,
      deps: JSON.parse(JSON.stringify(deps)), folderId: null, position: 0, deletedAt: null },
    false,
    { clientUpdatedAt: Date.now(), cache: newResolveCache() }
  )
}

beforeEach(() => {
  holder.current = createTestDatabase()
  seedAgents()
})
afterEach(() => {
  holder.current?.close()
  holder.current = null
})

describe('job agent order', () => {
  it('round-trips the order setAgentIds was given, not id order', () => {
    const job = jobsRepo.create(USER, { type: 'local', title: 'Ordered', prompt: 'Go' })
    jobAgentRepo.setAgentIds(job.id, ['zulu', 'alpha', 'mike'])
    expect(jobAgentRepo.listAgentIds(job.id)).toEqual(['zulu', 'alpha', 'mike'])
    expect(jobsRepo.listRefs(job.id).agentRefs).toEqual(['zulu', 'alpha', 'mike'])
    jobAgentRepo.setAgentIds(job.id, ['mike', 'zulu'])
    expect(jobAgentRepo.listAgentIds(job.id)).toEqual(['mike', 'zulu'])
  })

  it('writes the order into the synced manifest deps', () => {
    const job = jobsRepo.create(USER, { type: 'local', title: 'Ordered', prompt: 'Go' })
    jobService.setAgents(USER, job.id, ['mike', 'zulu', 'alpha'])
    const deps = jobsRepo.getById(USER, job.id)!.syncDeps!.deps
    expect(deps.map((d) => d.name)).toEqual(['mike', 'zulu', 'alpha'])
  })

  it('keeps the manifest order when a pull writes the join rows', () => {
    applyIncomingJob([dep('zulu'), dep('mike'), dep('alpha')])
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual(['zulu', 'mike', 'alpha'])
    expect(jobService.getDetail(USER, JOB_ID).agentIds).toEqual(['zulu', 'mike', 'alpha'])
  })

  it('reads legacy rows, all at position 0, in agent id order', () => {
    const job = jobsRepo.create(USER, { type: 'local', title: 'Legacy', prompt: 'Go' })
    for (const id of ['zulu', 'alpha', 'mike']) {
      holder.current!.raw.prepare('INSERT INTO job_agents (job_id, agent_id) VALUES (?, ?)').run(job.id, id)
    }
    expect(jobAgentRepo.listAgentIds(job.id)).toEqual(['alpha', 'mike', 'zulu'])
  })
})
