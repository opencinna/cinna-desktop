import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testSupport/nodeSqlite'
import type { JobDepDescriptor } from '../../shared/sync'

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))

vi.mock('../db/client', () => ({
  getDb: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.db
  },
  getRawSqlite: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.sqlite
  }
}))
vi.mock('../auth/scope', () => ({
  getSettingsScopeUserId: () => '__default__',
  getProfileScopeUserId: () => 'profile-1',
  getAgentLookupScope: () => ['__default__', 'profile-1']
}))
vi.mock('../services/cinnaApiService', () => ({
  getCinnaServerUrl: () => null,
  cinnaApiService: {}
}))
vi.mock('../services/syncService', () => ({ syncService: { markDirty: () => undefined } }))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined })
}))

const { COLLECTION_MAPPERS, newResolveCache } = await import('./collections')
const { agentRepo } = await import('../db/agents')
const { jobsRepo, jobAgentRepo } = await import('../db/jobs')
const { relinkJobsToFolderAgents } = await import('./relinkFolderJobs')

const USER = '__default__'
const JOB_ID = 'job-1'
const META = {
  entrypoint_prompt: null,
  example_prompts: [],
  session_mode: null,
  ui_color_preset: null,
  protocol_versions: []
}
const entry = (id: string) => ({
  id,
  name: id,
  description: null,
  localPath: `/w/${id}`,
  launcher: 'opencode' as const,
  remoteMetadata: META
})
const folderDep = (manifestId: string): JobDepDescriptor => ({
  kind: 'agent',
  source: 'folder',
  manifestId,
  name: manifestId
})

beforeEach(() => {
  holder.current = createTestDatabase()
})
afterEach(() => {
  holder.current?.close()
  holder.current = null
})

describe('relinkJobsToFolderAgents', () => {
  it('restores a pruned folder agent link in manifest order without an edit', () => {
    const mapper = COLLECTION_MAPPERS.find((m) => m.collection === 'job')!
    agentRepo.replaceFolderIndex(USER, 'r1', [entry('folder:a'), entry('folder:b')])
    const stamp = Date.now() - 60_000
    mapper.apply(
      USER,
      JOB_ID,
      {
        type: 'local',
        title: 'J',
        description: null,
        prompt: 'p',
        modeName: null,
        deps: [folderDep('a'), folderDep('b')],
        folderId: null,
        position: 0,
        deletedAt: null
      },
      false,
      { clientUpdatedAt: stamp, cache: newResolveCache() }
    )
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual(['folder:a', 'folder:b'])
    const before = jobsRepo.getById(USER, JOB_ID)!.updatedAt

    // The folders move away: the rescan prunes both rows and the cascade drops the links.
    agentRepo.replaceFolderIndex(USER, 'r1', [entry('folder:other')])
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual([])

    // One folder returns first, the other later; the manifest order wins.
    agentRepo.replaceFolderIndex(USER, 'r1', [entry('folder:other'), entry('folder:b')])
    relinkJobsToFolderAgents()
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual(['folder:b'])
    agentRepo.replaceFolderIndex(USER, 'r1', [entry('folder:b'), entry('folder:a')])
    relinkJobsToFolderAgents()
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual(['folder:a', 'folder:b'])

    expect(jobsRepo.getById(USER, JOB_ID)!.updatedAt).toEqual(before)
  })
})
