vi.mock('../../host/runtimeHost', async () => {
  const { createDesktopHost } = await import('../../host/desktop/runtimeHost')
  return { runtimeHost: createDesktopHost() }
})
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestDatabase, type TestDatabase } from '../../db/testSupport/nodeSqlite'
import type { JobDepDescriptor } from '../../../shared/sync'

/**
 * The scan path of the folder re-link: a job's folder agent whose folder moves
 * away is pruned by the rescan (the cascade drops its `job_agents` link), and
 * when the folder comes back the next `scanRoot` — not a direct call to
 * `relinkJobsToFolderAgents` — links it to the job again in manifest order.
 * Real folders, the real scanner and a real database; `relinkFolderJobs.test.ts`
 * covers the repair's own rules.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => repoRoot,
    getVersion: () => '0.0.0-test',
    on: () => undefined
  },
  shell: { showItemInFolder: () => undefined }
}))
vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../../db/client', () => ({
  getDb: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.db
  },
  getRawSqlite: () => {
    if (!holder.current) throw new Error('test database not initialised')
    return holder.current.sqlite
  }
}))
vi.mock('../../auth/scope', () => ({
  getSettingsScopeUserId: () => '__default__',
  getProfileScopeUserId: () => 'profile-1',
  getAgentLookupScope: () => ['__default__', 'profile-1']
}))
vi.mock('../cinnaApiService', () => ({
  getCinnaServerUrl: () => null,
  cinnaApiService: {}
}))
const markDirty = vi.hoisted(() => vi.fn())
vi.mock('../syncService', () => ({ syncService: { markDirty } }))

const { agentRootRepo } = await import('../../db/agentRoots')
const { jobsRepo, jobAgentRepo } = await import('../../db/jobs')
const { clearContractCache } = await import('../../kit/contractStore')
const { manifestPath, readManifest } = await import('../../kit/manifestIo')
const { scaffoldService } = await import('./scaffoldService')
const { scannerService, installCredentialReadiness } = await import('./scannerService')
const { COLLECTION_MAPPERS, newResolveCache } = await import('../../sync/collections')

const USER = '__default__'
const JOB_ID = 'job-1'

let workshop: string
let parked: string
let root: Awaited<ReturnType<typeof agentRootRepo.create>>

beforeEach(() => {
  holder.current = createTestDatabase()
  installCredentialReadiness(() => [])
  clearContractCache()
  scannerService.markAllRootsDirty()
  workshop = mkdtempSync(join(tmpdir(), 'cinna-workshop-'))
  parked = mkdtempSync(join(tmpdir(), 'cinna-parked-'))
  scaffoldService.installRootTemplates(workshop)
  root = agentRootRepo.create(USER, { path: workshop, label: 'Agents', isDefault: true })
})

afterEach(() => {
  holder.current?.close()
  holder.current = null
  clearContractCache()
  rmSync(workshop, { recursive: true, force: true })
  rmSync(parked, { recursive: true, force: true })
})

function scaffold(slug: string): string {
  const { agentDir } = scaffoldService.scaffoldAgent({ rootPath: workshop, slug, name: slug, description: `Does ${slug} things.` })
  return readManifest(manifestPath(agentDir)).id as string
}

const folderDep = (manifestId: string): JobDepDescriptor => ({ kind: 'agent', source: 'folder', manifestId, name: manifestId })

describe('scanning a root re-links a job to a folder agent that is back', () => {
  it('restores the link the prune cascaded away, in manifest order, without an edit', () => {
    const alpha = scaffold('alpha')
    const beta = scaffold('beta')
    scannerService.scanRoot(USER, root)

    // A job whose manifest names beta first, applied the way a sync pull does.
    const mapper = COLLECTION_MAPPERS.find((m) => m.collection === 'job')!
    mapper.apply(
      USER,
      JOB_ID,
      {
        type: 'local',
        title: 'J',
        description: null,
        prompt: 'p',
        modeName: null,
        deps: [folderDep(beta), folderDep(alpha)],
        folderId: null,
        position: 0,
        deletedAt: null
      },
      false,
      { clientUpdatedAt: Date.now() - 60_000, cache: newResolveCache() }
    )
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual([`folder:${beta}`, `folder:${alpha}`])
    const before = jobsRepo.getById(USER, JOB_ID)!.updatedAt
    markDirty.mockClear()

    // Beta's folder moves away: the rescan prunes the row and the link with it.
    renameSync(join(workshop, 'Local', 'beta'), join(parked, 'beta'))
    expect(scannerService.scanRoot(USER, root).pruned).toBe(1)
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual([`folder:${alpha}`])

    // It comes back; the scan alone puts it back in front, where the manifest has it.
    renameSync(join(parked, 'beta'), join(workshop, 'Local', 'beta'))
    scannerService.scanRoot(USER, root)
    expect(jobAgentRepo.listAgentIds(JOB_ID)).toEqual([`folder:${beta}`, `folder:${alpha}`])
    expect(jobsRepo.getById(USER, JOB_ID)!.updatedAt).toEqual(before)
    expect(markDirty).not.toHaveBeenCalled()
  })
})
