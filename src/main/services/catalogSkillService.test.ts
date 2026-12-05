import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CORE_BUILT_ERP_LOOKUP, sha256Of, skillTgz } from '../kit/testSupport/skillTar'
import { SERVICE_CREDENTIALS_CHANGED } from '../../shared/serviceCredentials'

/**
 * Catalog skills in local agents: add, update, remove and fetch-what-is-pinned,
 * over a real agent folder, a real manifest and a real cache, with only the
 * network, the agent index, the git origin and the listing faked. What is
 * proved is what the service decides — U9's read-only rule, clashes, the two
 * digest checks, the pin it writes and the local-install reports — and that a
 * failure writes nothing.
 */

const PROFILE = 'profile-cinna'
const HOST = 'https://cinna.test'
const USER = '__default__'
const AGENT_ID = 'folder:11111111-2222-4333-8444-555566667777'
const MANIFEST_ID = '11111111-2222-4333-8444-555566667777'
const UUID = '0b6f3c1e-1111-4222-8333-444455556666'
const OTHER_AGENT_ID = 'folder:99999999-2222-4333-8444-555566667777'

const host = vi.hoisted(() => ({ userData: '' }))
const cinnaFetch = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>())
const cinnaFetchBytes = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>())
const publishEvent = vi.hoisted(() => vi.fn())
const located = vi.hoisted(() => ({ dir: '', other: '', kind: 'managed' as string, missing: false }))
const remote = vi.hoisted(() => ({ ownRepo: false, originUrl: null as string | null, cinnaServer: null as string | null }))
const listing = vi.hoisted(() => ({ value: null as null | { items: unknown[]; agents: unknown[] } }))
const refresh = vi.hoisted(() => vi.fn(async () => listing.value))
/** The skill slots main fills after Add and Update (U11), faked: what it would have attached. */
const autoAttachSkills = vi.hoisted(() => vi.fn(async (_agentId: string, _options?: { onBusy?: () => void }): Promise<unknown[]> => []))
/** What main detaches after Remove and Update, faked. */
const detachUnusedAutoAttachments = vi.hoisted(() => vi.fn(async (_agentId: string): Promise<unknown[]> => []))
/** The registered roots, the agent index and what a scan of each root finds: what the garbage collection reads. */
const registry = vi.hoisted(() => ({
  roots: [] as { id: string; path: string }[],
  rows: [] as { localPath: string | null }[],
  scans: {} as Record<string, { path: string; skills?: unknown[] }[]>
}))

vi.mock('../host/runtimeHost', () => ({ runtimeHost: { getPath: () => host.userData } }))
vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../auth/scope', () => ({ getProfileScopeUserId: () => PROFILE, getSettingsScopeUserId: () => USER }))
vi.mock('../host/events', () => ({ publishEvent }))
vi.mock('./cinna-http', () => ({ cinnaFetch, cinnaFetchBytes }))
vi.mock('./libraryService', () => ({
  catalogItemPath: (uuid: string) => `/api/v1/catalog/items/${encodeURIComponent(uuid)}`,
  libraryService: {
    hostOf: (profile: string) => (profile === PROFILE ? HOST : null),
    knownHosts: () => new Set([HOST]),
    cached: () => listing.value,
    refresh
  }
}))
vi.mock('./localAgents/localAgentService', async () => {
  const { LocalAgentError } = await import('../errors')
  return {
    localAgentService: {
      // A bare folder's DTO carries no `skills`.
      get: (_user: string, agentId: string) => {
        if (located.missing) throw new LocalAgentError('not_found', 'gone')
        return { rootId: 'root-1', path: agentId === OTHER_AGENT_ID ? located.other : located.dir, ...(located.kind === 'external' ? {} : { skills: [] }) }
      }
    }
  }
})
vi.mock('./localAgents/scannerService', () => ({
  scannerService: {
    markAllRootsDirty: () => {},
    scanRootCached: (_user: string, scanned: { id: string }) => ({ agents: registry.scans[scanned.id] ?? [] })
  }
}))
vi.mock('./serviceCredentials/service', () => ({ serviceCredentialService: { autoAttachSkills, detachUnusedAutoAttachments } }))
vi.mock('../db/agents', () => ({ agentRepo: { listFolder: (user: string) => (user === USER ? registry.rows : []) } }))
vi.mock('../db/agentRoots', () => ({ agentRootRepo: { list: (user: string) => (user === USER ? registry.roots : []) } }))
/** Run just before the manifest guard compares its stamp: lets a test change the file underneath. */
const manifestRace = vi.hoisted(() => ({ before: null as null | (() => void) }))
vi.mock('../kit/manifestIo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kit/manifestIo')>()
  return {
    ...actual,
    writeIfUnchanged: (...args: Parameters<typeof actual.writeIfUnchanged>) => {
      const before = manifestRace.before
      manifestRace.before = null
      before?.()
      return actual.writeIfUnchanged(...args)
    }
  }
})
vi.mock('./localAgents/gitService', () => ({
  gitService: { readShareRemote: async () => ({ ...remote, refusal: null }) }
}))

const { catalogSkillService, skillCredentialsAfterGet, afterGetTiming } = await import('./catalogSkillService')
const { catalogSkillCache, removeTree } = await import('./catalogSkillCache')
const { catalogLocalInstalls } = await import('./catalogLocalInstalls')
const { beginTeamBehindRead, catalogSkillDisconnectedItems, catalogSkillUpdateItems, noteTeamBehind, withCatalogSkillUpdates } = await import('./catalogSkillUpdates')
const { disconnectedKey } = await import('../../shared/inbox')
const { agentSkillRows, deliverableSkills } = await import('../kit/skills')
const { CinnaApiError } = await import('../errors')
const { libraryTrust } = await import('./libraryTrust')
const { turnLock } = await import('./localAgents/turnLock')

let root: string
let agentDir: string

/** A skill package as the listing sends it, latest revision `revision` with `archive`'s digest. */
function skillItem(revision: number, archive: Buffer, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'skill',
    runs_on: null,
    uuid: UUID,
    id: 'test.cinna.skill.erp-lookup',
    name: 'erp-lookup',
    display_name: 'ERP lookup',
    access: 'use',
    latest: { revision_number: revision, version: `${revision}.0`, published_at: '', published_by: null, release_notes: null },
    skill: { frontmatter: {}, archive_sha256: sha256Of(archive), size_bytes: archive.length },
    ...over
  }
}

/** The server: `archives[n]` for revision n, with a correct digest header unless told otherwise. */
function serve(archives: Record<number, Buffer>, header: (bytes: Buffer) => string = sha256Of): void {
  cinnaFetchBytes.mockImplementation(async (...args: unknown[]) => {
    const path = args[1] as string
    const match = path.match(/\/revisions\/(\d+)\/download$/)
    const bytes = match ? archives[Number(match[1])] : undefined
    if (!bytes) throw new CinnaApiError('request_failed', 'Cinna API 404: Not Found', 'Not Found', 404)
    return { ok: true, bytes, headers: new Headers({ 'X-Content-SHA256': header(bytes) }) }
  })
}

function writeManifest(extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(agentDir, 'cinna-agent.json'),
    `${JSON.stringify({ id: MANIFEST_ID, slug: 'invoices', name: 'Invoices', ...extra }, null, 2)}\n`
  )
}

const manifest = (): Record<string, unknown> => JSON.parse(readFileSync(join(agentDir, 'cinna-agent.json'), 'utf8'))
const cacheRoot = (): string => join(host.userData, 'catalog-skills')
const revisionDir = (revision: number): string => join(cacheRoot(), 'https-cinna.test', UUID, String(revision))
const posts = (): unknown[][] => cinnaFetch.mock.calls.filter((call) => (call[2] as { method?: string })?.method === 'POST')
const deletes = (): unknown[][] => cinnaFetch.mock.calls.filter((call) => (call[2] as { method?: string })?.method === 'DELETE')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cinna-catalog-skills-'))
  host.userData = join(root, 'userData')
  agentDir = join(root, 'Local', 'invoices')
  mkdirSync(agentDir, { recursive: true })
  writeManifest()
  located.dir = agentDir
  located.kind = 'managed'
  located.missing = false
  remote.ownRepo = false
  remote.originUrl = null
  remote.cinnaServer = null
  located.other = ''
  libraryTrust._reset(join(root, 'team-library-trust.json'))
  listing.value = { items: [], agents: [] }
  registry.roots = []
  registry.rows = []
  registry.scans = {}
  cinnaFetch.mockReset()
  cinnaFetch.mockResolvedValue({})
  cinnaFetchBytes.mockReset()
  refresh.mockClear()
  publishEvent.mockClear()
  catalogSkillCache._reset()
  catalogSkillService._reset()
  catalogLocalInstalls._reset(join(root, 'catalog-device.json'))
  noteTeamBehind(new Map())
  manifestRace.before = null
})

afterEach(() => {
  removeTree(root)
})

describe('Add to agent', () => {
  it('names the skill once its slot fill settles, whether it attached nothing, was refused by a turn, or failed', async () => {
    const settled = { skillSlotsSettled: { agentId: AGENT_ID, skills: ['erp-lookup'] } }
    autoAttachSkills.mockClear()
    const credentialEvents = (): unknown[] => publishEvent.mock.calls.filter(([channel]) => channel === SERVICE_CREDENTIALS_CHANGED).map(([, payload]) => payload)
    for (const pass of [
      async () => [],
      async (_id: string, options?: { onBusy?: () => void }) => { options?.onBusy?.(); return [] },
      async () => { throw new Error('boom') }
    ]) {
      writeManifest({ catalog_skills: [] })
      const archive = skillTgz('erp-lookup', 'Look things up in the ERP.')
      listing.value = { items: [skillItem(3, archive)], agents: [] }
      serve({ 3: archive })
      publishEvent.mockClear()
      autoAttachSkills.mockImplementationOnce(pass)
      expect((await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).ok).toBe(true)
      await vi.waitFor(() => expect(credentialEvents()).toEqual([settled]))
    }
    expect(autoAttachSkills).toHaveBeenCalledTimes(3)
    autoAttachSkills.mockClear()
  })

  it('downloads, checks both digests, caches read-only, writes the pin through the manifest guard and reports the install', async () => {
    const archive = skillTgz('erp-lookup', 'Look things up in the ERP.')
    listing.value = { items: [skillItem(3, archive)], agents: [] }
    serve({ 3: archive })

    // The skill's slots get their credentials once it is pinned (U11), in the background: the verb
    // answers before provision-local does, and what was attached is pushed to the renderer.
    let attach!: (items: unknown[]) => void
    autoAttachSkills.mockImplementationOnce(() => new Promise((resolve) => { attach = resolve }))
    const outcome = await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)
    expect(outcome).toEqual({ ok: true, name: 'erp-lookup', revisionNumber: 3 })
    await vi.waitFor(() => expect(autoAttachSkills).toHaveBeenCalledWith(AGENT_ID))
    expect(publishEvent).not.toHaveBeenCalledWith(SERVICE_CREDENTIALS_CHANGED, expect.anything(), 'all')
    attach([{ slot: 'erp-api', credentialName: 'ERP', skill: true }])
    await vi.waitFor(() => expect(publishEvent).toHaveBeenCalledWith(SERVICE_CREDENTIALS_CHANGED,
      { autoAttached: { agentId: AGENT_ID, items: [{ slot: 'erp-api', credentialName: 'ERP', skill: true }] },
        skillSlotsSettled: { agentId: AGENT_ID, skills: ['erp-lookup'] } }, 'all'))
    expect(publishEvent.mock.calls.filter(([channel]) => channel === SERVICE_CREDENTIALS_CHANGED)).toHaveLength(1)
    expect(cinnaFetchBytes.mock.calls[0].slice(0, 2)).toEqual([PROFILE, `/api/v1/skills/packages/${UUID}/revisions/3/download`])

    expect(manifest().catalog_skills).toEqual([
      {
        package_id: 'test.cinna.skill.erp-lookup',
        package_uuid: UUID,
        name: 'erp-lookup',
        revision_number: 3,
        version: '3.0',
        archive_sha256: sha256Of(archive)
      }
    ])
    // Unknown keys of the manifest survive, and it is still the 2-space JSON every writer keeps.
    expect(manifest().slug).toBe('invoices')

    const skillDir = join(revisionDir(3), 'erp-lookup')
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toContain('name: erp-lookup')
    expect(statSync(join(skillDir, 'SKILL.md')).mode & 0o777).toBe(0o444)
    expect(statSync(join(skillDir, 'scripts', 'run.sh')).mode & 0o777).toBe(0o555)

    // Delivered: the agent's skills now include it, from the cache.
    const delivered = deliverableSkills(agentSkillRows(agentDir, manifest(), catalogSkillCache.resolve))
    expect(delivered.map((skill) => [skill.name, skill.source, skill.path])).toEqual([
      ['erp-lookup', 'catalog', join(skillDir, 'SKILL.md')]
    ])
    expect(publishEvent).toHaveBeenCalledWith('local-agent:changed', { rootId: 'root-1', agentId: AGENT_ID, reason: 'rescan' })

    await vi.waitFor(() => expect(posts()).toHaveLength(1))
    expect(posts()[0].slice(0, 3)).toEqual([
      PROFILE,
      `/api/v1/catalog/items/${UUID}/local-installs`,
      {
        method: 'POST',
        body: { device_id: catalogLocalInstalls.deviceId(), revision_number: 3, host_manifest_id: MANIFEST_ID }
      }
    ])
  })

  it('writes nothing when the bytes do not match the server’s digest or the pin’s', async () => {
    const archive = skillTgz('erp-lookup')
    const before = readFileSync(join(agentDir, 'cinna-agent.json'), 'utf8')

    // The header lies.
    listing.value = { items: [skillItem(3, archive)], agents: [] }
    serve({ 3: archive }, () => 'f'.repeat(64))
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'hash_mismatch' })

    // The header and the bytes agree, but not with what the catalog published.
    listing.value = { items: [skillItem(3, archive, { skill: { archive_sha256: 'e'.repeat(64) } })], agents: [] }
    serve({ 3: archive })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'hash_mismatch' })

    expect(readFileSync(join(agentDir, 'cinna-agent.json'), 'utf8')).toBe(before)
    expect(existsSync(join(cacheRoot(), 'https-cinna.test', UUID)) ? readdirSync(join(cacheRoot(), 'https-cinna.test', UUID)) : []).toEqual([])
    expect(posts()).toEqual([])
    // The failure is the row's issue until a download succeeds.
    expect(catalogSkillCache.resolve({ packageUuid: UUID, revisionNumber: 3, name: 'erp-lookup', archiveSha256: 'e'.repeat(64) })).toMatchObject({
      state: 'failed'
    })
  })

  it('refuses a shared agent this person may only use (U9), before any download', async () => {
    const archive = skillTgz('erp-lookup')
    remote.ownRepo = true
    remote.originUrl = `${HOST}/git/r1.git`
    listing.value = {
      items: [skillItem(3, archive)],
      agents: [{ repoId: 'r1', bundleId: 'test.cinna.r1', cloneUrl: `${HOST}/git/r1.git`, access: 'use' }]
    }
    serve({ 3: archive })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'read_only' })
    expect(cinnaFetchBytes).not.toHaveBeenCalled()

    // With edit it may; with no word from the listing it may not.
    ;(listing.value.agents[0] as { access: string }).access = 'edit'
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: true })
    listing.value.agents = []
    expect(await catalogSkillService.remove(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'access_unknown' })
  })

  it('falls back to the shared_remote link when git cannot answer: linked with use access, no repo of its own', async () => {
    const archive = skillTgz('erp-lookup')
    mkdirSync(join(agentDir, 'app-data'), { recursive: true })
    writeFileSync(
      join(agentDir, 'app-data', 'desktop.json'),
      JSON.stringify({ shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: `${HOST}/git/r1.git` } })
    )
    listing.value = {
      items: [skillItem(3, archive)],
      agents: [{ repoId: 'r1', bundleId: 'b', cloneUrl: `${HOST}/git/r1.git`, access: 'use' }]
    }
    serve({ 3: archive })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'read_only' })
    expect(cinnaFetchBytes).not.toHaveBeenCalled()
    // Linked, and the listing does not say how: refused rather than guessed.
    listing.value.agents = []
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'access_unknown' })
    // With edit it may.
    listing.value.agents = [{ repoId: 'r1', bundleId: 'b', cloneUrl: `${HOST}/git/r1.git`, access: 'edit' }]
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: true })
  })

  it('treats an origin on a server no Cinna instance named as the developer’s own, even with /git/<x>.git', async () => {
    const archive = skillTgz('erp-lookup')
    remote.ownRepo = true
    remote.originUrl = 'https://example.org/git/tools.git'
    listing.value = { items: [skillItem(3, archive)], agents: [] }
    serve({ 3: archive })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: true })
    // The folder says it was shared through Cinna: no longer the developer's own business.
    remote.cinnaServer = HOST
    expect(await catalogSkillService.remove(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'access_unknown' })
    // A git origin the instance itself named in its listing is Cinna's too.
    remote.cinnaServer = null
    libraryTrust.learn(HOST, 'https://git.cinna.test/git/r9.git')
    remote.originUrl = 'https://git.cinna.test/git/r9.git'
    expect(await catalogSkillService.remove(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'access_unknown' })
  })

  it('refuses a name the agent already has: its own skill, the platform’s, or a pin of the package', async () => {
    const archive = skillTgz('erp-lookup')
    listing.value = { items: [skillItem(3, archive)], agents: [] }
    serve({ 3: archive })
    mkdirSync(join(agentDir, 'skills', 'erp-lookup'), { recursive: true })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'clash' })
    rmSync(join(agentDir, 'skills'), { recursive: true })

    const tasks = skillTgz('cinna-tasks')
    listing.value = { items: [skillItem(1, tasks, { name: 'cinna-tasks' })], agents: [] }
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'clash' })

    listing.value = { items: [skillItem(3, archive)], agents: [] }
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: true })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'already_added' })
    expect(cinnaFetchBytes).toHaveBeenCalledTimes(1)
  })

  it('answers the other refusals as data', async () => {
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'not_in_catalog' })
    expect(refresh).toHaveBeenCalled()
    located.kind = 'external'
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'not_kit_agent' })
    located.missing = true
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'not_found' })
    located.missing = false
    located.kind = 'managed'
    listing.value = { items: [skillItem(3, skillTgz('erp-lookup'))], agents: [] }
    cinnaFetchBytes.mockRejectedValue(new CinnaApiError('reauth_required', 'Cinna 401', '401', 401))
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'reauth_required' })
    cinnaFetchBytes.mockResolvedValue({ ok: false, reason: 'too_large' })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'too_large' })
    expect(manifest().catalog_skills).toBeUndefined()
  })

  it('refuses an archive that breaks the unpacking rules, whatever its digest', async () => {
    const wrongFolder = skillTgz('something-else')
    listing.value = { items: [skillItem(3, wrongFolder)], agents: [] }
    serve({ 3: wrongFolder })
    expect(await catalogSkillService.addToAgent(USER, AGENT_ID, UUID)).toMatchObject({ ok: false, code: 'invalid_archive' })
    expect(existsSync(revisionDir(3))).toBe(false)
  })
})

describe('Update and Remove', () => {
  const pinOf = (revision: number, archive: Buffer): Record<string, unknown> => ({
    package_id: 'test.cinna.skill.erp-lookup',
    package_uuid: UUID,
    name: 'erp-lookup',
    revision_number: revision,
    version: `${revision}.0`,
    archive_sha256: sha256Of(archive),
    note: 'kept'
  })

  it('moves the pin to the latest version, keeping the pin’s other keys, and reports the new revision', async () => {
    const v1 = skillTgz('erp-lookup', 'First.')
    const v2 = skillTgz('erp-lookup', 'Second.')
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    listing.value = { items: [skillItem(2, v2)], agents: [] }
    serve({ 2: v2 })
    autoAttachSkills.mockClear()
    autoAttachSkills.mockImplementationOnce(() => new Promise(() => {}))
    detachUnusedAutoAttachments.mockClear()
    // Answers without waiting for the slots to be filled (provision-local may take its timeout).
    expect(await catalogSkillService.update(USER, AGENT_ID, 'erp-lookup')).toEqual({ ok: true, name: 'erp-lookup', revisionNumber: 2 })
    await vi.waitFor(() => expect(autoAttachSkills).toHaveBeenCalledTimes(1))
    // A later version can drop a provider: what was attached for it is detached first.
    expect(detachUnusedAutoAttachments).toHaveBeenCalledWith(AGENT_ID)
    expect(detachUnusedAutoAttachments.mock.invocationCallOrder[0]).toBeLessThan(autoAttachSkills.mock.invocationCallOrder[0])
    expect(manifest().catalog_skills).toEqual([{ ...pinOf(2, v2) }])
    await vi.waitFor(() => expect(posts()).toHaveLength(1))
    expect((posts()[0][2] as { body: unknown }).body).toEqual({
      device_id: catalogLocalInstalls.deviceId(),
      revision_number: 2,
      host_manifest_id: MANIFEST_ID
    })
    // Already at the latest: nothing fetched again, but the slot fill runs and settles under the
    // skill's name, so a skill-link offer waiting on it does not sit until its fallback.
    publishEvent.mockClear()
    autoAttachSkills.mockImplementationOnce(async () => [])
    expect(await catalogSkillService.update(USER, AGENT_ID, 'erp-lookup')).toEqual({ ok: true, name: 'erp-lookup', revisionNumber: 2 })
    expect(cinnaFetchBytes).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(publishEvent).toHaveBeenCalledWith(SERVICE_CREDENTIALS_CHANGED,
      { skillSlotsSettled: { agentId: AGENT_ID, skills: ['erp-lookup'] } }, 'all'))
  })

  it('drops the pin and tells core this agent no longer holds it', async () => {
    const v1 = skillTgz('erp-lookup')
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    // What auto-attach put there for the skill's slots goes, in the background, once the pin is gone.
    detachUnusedAutoAttachments.mockClear()
    let pinsWhenDetached: unknown = null
    detachUnusedAutoAttachments.mockImplementationOnce(async () => {
      pinsWhenDetached = manifest().catalog_skills
      return []
    })
    expect(await catalogSkillService.remove(USER, AGENT_ID, 'erp-lookup')).toEqual({ ok: true, name: 'erp-lookup', revisionNumber: 1 })
    await vi.waitFor(() => expect(detachUnusedAutoAttachments).toHaveBeenCalledWith(AGENT_ID))
    expect(pinsWhenDetached).toEqual([])
    expect(manifest().catalog_skills).toEqual([])
    await vi.waitFor(() => expect(deletes()).toHaveLength(1))
    expect(deletes()[0].slice(0, 2)).toEqual([
      PROFILE,
      `/api/v1/catalog/items/${UUID}/local-installs/${catalogLocalInstalls.deviceId()}?host_manifest_id=${MANIFEST_ID}`
    ])
    expect(await catalogSkillService.remove(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'not_found' })
  })

  it('refuses both on a shared agent this person may only use', async () => {
    writeManifest({ catalog_skills: [pinOf(1, skillTgz('erp-lookup'))] })
    remote.ownRepo = true
    remote.originUrl = `${HOST}/git/r1.git`
    listing.value = {
      items: [skillItem(2, skillTgz('erp-lookup', 'Second.'))],
      agents: [{ repoId: 'r1', bundleId: 'b', cloneUrl: `${HOST}/git/r1.git`, access: 'use' }]
    }
    expect(await catalogSkillService.update(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'read_only' })
    expect(await catalogSkillService.remove(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'read_only' })
    expect((manifest().catalog_skills as unknown[]).length).toBe(1)
  })
})

describe('fetching what an agent pins (U7)', () => {
  it('fetches every missing revision, records a refusal on the row, and never throws', async () => {
    const good = skillTgz('erp-lookup')
    const other = skillTgz('csv-export')
    const otherUuid = '9a9a9a9a-1111-4222-8333-444455556666'
    writeManifest({
      catalog_skills: [
        { package_id: 'p.skill.erp-lookup', package_uuid: UUID, name: 'erp-lookup', revision_number: 2, archive_sha256: sha256Of(good) },
        { package_id: 'p.skill.csv-export', package_uuid: otherUuid, name: 'csv-export', revision_number: 5, archive_sha256: sha256Of(other) }
      ]
    })
    // The teammate is behind: core answers 404 for csv-export.
    serve({ 2: good })

    const result = await catalogSkillService.ensurePinned(USER, AGENT_ID)
    expect(result).toMatchObject({ ok: true, fetched: ['erp-lookup'], failed: [{ name: 'csv-export', code: 'download_failed' }] })
    const rows = agentSkillRows(agentDir, manifest(), catalogSkillCache.resolverFor(false))
    expect(rows.map((row) => [row.name, row.deliverable, row.issues.map((issue) => issue.code)])).toEqual([
      ['csv-export', false, ['download_failed']],
      ['erp-lookup', true, []]
    ])
    // An agent no team tracks: the 404 is the person's own access gone.
    expect(rows[0].issues[0].message).toBe(
      'This skill is no longer available to you — its publisher took away your access or removed it from the catalog.'
    )
    await vi.waitFor(() => expect(posts()).toHaveLength(1))

    // Already here: nothing is fetched again.
    cinnaFetchBytes.mockClear()
    expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({ ok: true, fetched: [] })
    expect(cinnaFetchBytes.mock.calls.map((call) => call[1])).toEqual([`/api/v1/skills/packages/${otherUuid}/revisions/5/download`])

    located.missing = true
    expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({ ok: false, code: 'not_found' })
  })

  it('refuses a pin naming the revision under another name, keeping the folder another agent uses', async () => {
    const good = skillTgz('erp-lookup')
    const pinNamed = (name: string) => ({ package_id: 'p.skill.erp-lookup', package_uuid: UUID, name, revision_number: 2, archive_sha256: sha256Of(good) })
    writeManifest({ catalog_skills: [pinNamed('erp-lookup')] })
    serve({ 2: good })
    expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({ ok: true, fetched: ['erp-lookup'] })
    const marker = readFileSync(join(revisionDir(2), '.cinna-catalog-skill.json'), 'utf8')

    writeManifest({ catalog_skills: [pinNamed('erp-renamed')] })
    expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({
      ok: true,
      fetched: [],
      failed: [{ name: 'erp-renamed', code: 'invalid_archive' }]
    })
    expect(readFileSync(join(revisionDir(2), '.cinna-catalog-skill.json'), 'utf8')).toBe(marker)
    expect(existsSync(join(revisionDir(2), 'erp-lookup', 'SKILL.md'))).toBe(true)
  })

  it('says a team-tracked agent is behind the team’s latest on a 404: a shared_remote link, or a Cinna team origin', async () => {
    const pin = { package_id: 'p.skill.csv-export', package_uuid: UUID, name: 'csv-export', revision_number: 5, archive_sha256: sha256Of(skillTgz('csv-export')) }
    writeManifest({ catalog_skills: [pin] })
    serve({})
    const message = async (): Promise<string | undefined> => {
      const result = await catalogSkillService.ensurePinned(USER, AGENT_ID)
      return result.ok ? result.failed[0]?.message : undefined
    }
    const behind = 'This version is not available to you. If the agent is shared, update it to the team’s latest version first.'
    const withdrawn = 'This skill is no longer available to you — its publisher took away your access or removed it from the catalog.'
    expect(await message()).toBe(withdrawn)

    // Got from (or shared to) the catalog: the link in desktop.json.
    mkdirSync(join(agentDir, 'app-data'), { recursive: true })
    writeFileSync(
      join(agentDir, 'app-data', 'desktop.json'),
      JSON.stringify({ shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: `${HOST}/git/r1.git` } })
    )
    expect(await message()).toBe(behind)
    expect(agentSkillRows(agentDir, manifest(), catalogSkillCache.resolverFor(true))[0].issues[0].message).toBe(behind)

    // No link, but a git origin that is a Cinna team agent's (cloned by hand).
    rmSync(join(agentDir, 'app-data'), { recursive: true, force: true })
    remote.ownRepo = true
    remote.originUrl = `${HOST}/git/r1.git`
    remote.cinnaServer = HOST
    expect(await message()).toBe(behind)

    // Any other git remote is the developer's own: the person's access went.
    remote.originUrl = 'https://github.com/someone/agent.git'
    remote.cinnaServer = null
    expect(await message()).toBe(withdrawn)
  })

  it('words one shared 404 per agent: a tracked and an untracked agent pinning one revision each get their own sentence, in either order', async () => {
    const behind = 'This version is not available to you. If the agent is shared, update it to the team’s latest version first.'
    const withdrawn = 'This skill is no longer available to you — its publisher took away your access or removed it from the catalog.'
    const pin = { package_id: 'p.skill.csv-export', package_uuid: UUID, name: 'csv-export', revision_number: 5, archive_sha256: sha256Of(skillTgz('csv-export')) }
    // Two kit agents pinning the same revision; only the other one is linked to a Cinna team agent.
    const otherDir = join(root, 'Local', 'tracked')
    mkdirSync(join(otherDir, 'app-data'), { recursive: true })
    writeFileSync(join(otherDir, 'cinna-agent.json'), `${JSON.stringify({ id: 'x', slug: 'tracked', name: 'Tracked', catalog_skills: [pin] })}\n`)
    writeFileSync(
      join(otherDir, 'app-data', 'desktop.json'),
      JSON.stringify({ shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: `${HOST}/git/r1.git` } })
    )
    located.other = otherDir
    writeManifest({ catalog_skills: [pin] })
    serve({})
    const messageOf = (result: Awaited<ReturnType<typeof catalogSkillService.ensurePinned>>): string | undefined =>
      result.ok ? result.failed[0]?.message : undefined

    for (const order of [[AGENT_ID, OTHER_AGENT_ID], [OTHER_AGENT_ID, AGENT_ID]]) {
      catalogSkillCache._reset()
      catalogSkillService._reset()
      cinnaFetchBytes.mockClear()
      // Started together: one download serves both, whichever agent started it.
      const [first, second] = order.map((id) => catalogSkillService.ensurePinned(USER, id))
      const answers = new Map([[order[0], messageOf(await first)], [order[1], messageOf(await second)]])
      expect(cinnaFetchBytes).toHaveBeenCalledTimes(1)
      expect(answers.get(AGENT_ID)).toBe(withdrawn)
      expect(answers.get(OTHER_AGENT_ID)).toBe(behind)
      // The record is shared; each agent's row words it by its own link.
      expect(agentSkillRows(agentDir, manifest(), catalogSkillCache.resolverFor(false))[0].issues[0].message).toBe(withdrawn)
      expect(agentSkillRows(otherDir, manifest(), catalogSkillCache.resolverFor(true))[0].issues[0].message).toBe(behind)
    }
  })

  it('fills the skill slots after the background fetch of a sharing verb, never failing it', async () => {
    const good = skillTgz('erp-lookup')
    writeManifest({ catalog_skills: [{ package_id: 'p.skill.erp-lookup', package_uuid: UUID, name: 'erp-lookup', revision_number: 2, archive_sha256: sha256Of(good) }] })
    serve({ 2: good })
    autoAttachSkills.mockClear()
    // Asked only once the revision is cached, so the cached SKILL.md's slots are known.
    let cachedFirst: string | null = null
    autoAttachSkills.mockImplementationOnce(async () => {
      cachedFirst = catalogSkillCache.resolve({ name: 'erp-lookup', packageUuid: UUID, revisionNumber: 2, archiveSha256: sha256Of(good) }).state
      throw new Error('boom')
    })
    catalogSkillService.ensurePinnedInBackground(USER, AGENT_ID)
    await vi.waitFor(() => expect(autoAttachSkills).toHaveBeenCalledWith(AGENT_ID, expect.anything()))
    expect(cachedFirst).toBe('ready')
    // A background pass names no skill: nothing is announced, so the composer prompts for nothing.
    await new Promise((r) => setTimeout(r, 10))
    expect(publishEvent).not.toHaveBeenCalledWith(SERVICE_CREDENTIALS_CHANGED, expect.anything(), 'all')
  })

  it('tries the background attach once more when the turn that refused it lets the agent go', async () => {
    const good = skillTgz('erp-lookup')
    writeManifest({ catalog_skills: [{ package_id: 'p.skill.erp-lookup', package_uuid: UUID, name: 'erp-lookup', revision_number: 2, archive_sha256: sha256Of(good) }] })
    serve({ 2: good })
    autoAttachSkills.mockClear()
    // The turn holds the agent shared when the fetch lands: the write is refused, and says so twice.
    autoAttachSkills.mockImplementationOnce(async (_id: string, options?: { onBusy?: () => void }) => {
      options?.onBusy?.(); options?.onBusy?.()
      return []
    })
    const turn = turnLock.acquireShared(AGENT_ID, 'turn')
    try {
      catalogSkillService.ensurePinnedInBackground(USER, AGENT_ID)
      await vi.waitFor(() => expect(autoAttachSkills).toHaveBeenCalledTimes(1))
      await new Promise((r) => setTimeout(r, 10))
      expect(autoAttachSkills).toHaveBeenCalledTimes(1)
    } finally { turn.release() }
    // One retry, without arming another.
    await vi.waitFor(() => expect(autoAttachSkills).toHaveBeenCalledTimes(2))
    expect(autoAttachSkills.mock.calls[1]).toEqual([AGENT_ID])
    await new Promise((r) => setTimeout(r, 10))
    expect(autoAttachSkills).toHaveBeenCalledTimes(2)
  })
})

describe('after a team library Get', () => {
  it('fills the skill slots once, after every fetch settled, and names each deliverable skill', async () => {
    const { localAgentService } = await import('./localAgents/localAgentService')
    const get = vi.spyOn(localAgentService, 'get').mockReturnValue({ rootId: 'root-1', path: located.dir, skills: [
      { name: 'mail-digest', deliverable: true }, { name: 'held-back', deliverable: false }, { name: 'erp-lookup', deliverable: true }
    ] } as never)
    autoAttachSkills.mockClear()
    publishEvent.mockClear()
    let finish!: () => void
    const marketplace = new Promise<void>((resolve) => { finish = resolve })
    try {
      // The catalog fetch refused, the marketplace one still running: no fill yet.
      const done = skillCredentialsAfterGet(USER, AGENT_ID, [Promise.reject(new Error('refused')), marketplace])
      await new Promise((r) => setTimeout(r, 10))
      expect(autoAttachSkills).not.toHaveBeenCalled()
      finish()
      await done
      expect(autoAttachSkills).toHaveBeenCalledTimes(1)
      expect(publishEvent.mock.calls.filter(([channel]) => channel === SERVICE_CREDENTIALS_CHANGED).map(([, payload]) => payload))
        .toEqual([{ skillSlotsSettled: { agentId: AGENT_ID, skills: ['mail-digest', 'erp-lookup'] } }])
      // Read the agent with the Get's own user, after the fill.
      expect(get).toHaveBeenLastCalledWith(USER, AGENT_ID)
    } finally { get.mockRestore() }
  })

  it('names a plugin as plugin:<name> in the settle after a Get', async () => {
    const { localAgentService } = await import('./localAgents/localAgentService')
    const get = vi.spyOn(localAgentService, 'get').mockReturnValue({ rootId: 'root-1', path: located.dir, skills: [{ name: 'mail-digest', deliverable: true }], pluginCredentials: [{ plugin: 'erp', entryUuid: 'u-1', problem: null, credentials: [] }] } as never)
    autoAttachSkills.mockClear()
    publishEvent.mockClear()
    try {
      await skillCredentialsAfterGet(USER, AGENT_ID, [])
      expect(publishEvent.mock.calls.filter(([channel]) => channel === SERVICE_CREDENTIALS_CHANGED).map(([, payload]) => payload))
        .toEqual([{ skillSlotsSettled: { agentId: AGENT_ID, skills: ['mail-digest', 'plugin:erp'] } }])
    } finally { get.mockRestore() }
  })

  it('names the skills only after the real fill when a turn refused the first one', async () => {
    const { localAgentService } = await import('./localAgents/localAgentService')
    const get = vi.spyOn(localAgentService, 'get').mockReturnValue({ rootId: 'root-1', path: located.dir, skills: [{ name: 'mail-digest', deliverable: true }] } as never)
    autoAttachSkills.mockClear()
    publishEvent.mockClear()
    autoAttachSkills.mockImplementationOnce(async (_id: string, options?: { onBusy?: () => void }) => { options?.onBusy?.(); return [] })
    const settles = () => publishEvent.mock.calls.filter(([channel]) => channel === SERVICE_CREDENTIALS_CHANGED).map(([, payload]) => payload)
    const turn = turnLock.acquireShared(AGENT_ID, 'turn')
    try {
      await skillCredentialsAfterGet(USER, AGENT_ID, [])
      expect(settles()).toEqual([])
    } finally { turn.release() }
    try {
      await vi.waitFor(() => expect(autoAttachSkills).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(settles()).toEqual([{ skillSlotsSettled: { agentId: AGENT_ID, skills: ['mail-digest'] } }]))
    } finally { get.mockRestore() }
  })

  it('fills anyway once a fetch has not settled in time', async () => {
    afterGetTiming.fetchWaitMs = 20
    autoAttachSkills.mockClear()
    try {
      await skillCredentialsAfterGet(USER, AGENT_ID, [new Promise(() => undefined)])
      expect(autoAttachSkills).toHaveBeenCalledTimes(1)
    } finally { afterGetTiming.fetchWaitMs = 60_000 }
  })

  it('names nothing for an agent without deliverable skills', async () => {
    publishEvent.mockClear()
    await skillCredentialsAfterGet(USER, AGENT_ID, [])
    expect(publishEvent).not.toHaveBeenCalledWith(SERVICE_CREDENTIALS_CHANGED, expect.anything(), 'all')
  })
})

describe('downloads in flight', () => {
  it('never shares one download between two pins of a revision with different digests', async () => {
    const good = skillTgz('erp-lookup', 'Good.')
    const otherDir = join(root, 'Local', 'other')
    mkdirSync(otherDir, { recursive: true })
    located.other = otherDir
    const pinWith = (digest: string) => ({ package_id: 'p.skill.erp-lookup', package_uuid: UUID, name: 'erp-lookup', revision_number: 2, archive_sha256: digest })
    writeManifest({ catalog_skills: [pinWith(sha256Of(good))] })
    writeFileSync(join(otherDir, 'cinna-agent.json'), JSON.stringify({ id: 'other', slug: 'other', catalog_skills: [pinWith('d'.repeat(64))] }))
    // Both requests are open at once.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    cinnaFetchBytes.mockImplementation(async () => {
      await gate
      return { ok: true, bytes: good, headers: new Headers({ 'X-Content-SHA256': sha256Of(good) }) }
    })
    const first = catalogSkillService.ensurePinned(USER, AGENT_ID)
    const second = catalogSkillService.ensurePinned(USER, OTHER_AGENT_ID)
    await vi.waitFor(() => expect(cinnaFetchBytes).toHaveBeenCalledTimes(2))
    release()
    expect(await first).toMatchObject({ ok: true, fetched: ['erp-lookup'], failed: [] })
    expect(await second).toMatchObject({ ok: true, fetched: [], failed: [{ name: 'erp-lookup', code: 'hash_mismatch' }] })
  })

  it('asks for nothing for a pin whose package is not a UUID: a failure on its row', async () => {
    writeManifest({
      catalog_skills: [{ package_id: 'p', package_uuid: '../../admin', name: 'erp-lookup', revision_number: 2, archive_sha256: 'a'.repeat(64) }]
    })
    const result = await catalogSkillService.ensurePinned(USER, AGENT_ID)
    expect(result).toMatchObject({ ok: true, fetched: [], failed: [{ name: 'erp-lookup', code: 'download_failed' }] })
    expect(cinnaFetchBytes).not.toHaveBeenCalled()
  })
})

describe('the cache', () => {
  const ref = (archive: Buffer) => ({ packageUuid: UUID, revisionNumber: 4, name: 'erp-lookup', archiveSha256: sha256Of(archive) })

  it('holds a revision complete or not at all: a failed install leaves neither the revision nor its staging', async () => {
    const { readSkillArchive } = await import('../kit/skillArchive')
    const archive = skillTgz('erp-lookup')
    const parsed = readSkillArchive(archive, 'erp-lookup')
    // A file and a folder at one path: the disk refuses half-way through.
    const broken = { dirs: ['x'], files: [...parsed.files, { path: 'x', data: Buffer.from('no'), executable: false }] }
    expect(() => catalogSkillCache.install('https-cinna.test', ref(archive), broken)).toThrow()
    expect(readdirSync(join(cacheRoot(), 'https-cinna.test', UUID))).toEqual([])
    expect(catalogSkillCache.resolve(ref(archive))).toEqual({ state: 'missing' })

    const dir = catalogSkillCache.install('https-cinna.test', ref(archive), parsed)
    expect(readdirSync(join(cacheRoot(), 'https-cinna.test', UUID))).toEqual(['4'])
    expect(catalogSkillCache.resolve(ref(archive))).toEqual({ state: 'ready', dir })
  })

  it('does not count a revision folder whose marker names another digest, and replaces it on install', () => {
    const archive = skillTgz('erp-lookup')
    mkdirSync(join(revisionDir(4), 'erp-lookup'), { recursive: true })
    writeFileSync(join(revisionDir(4), '.cinna-catalog-skill.json'), JSON.stringify({ ...ref(archive), archive_sha256: 'c'.repeat(64) }))
    expect(catalogSkillCache.resolve(ref(archive))).toEqual({ state: 'missing' })
  })

  it('does not count, or write through, a linked <uuid> folder', async () => {
    const { readSkillArchive } = await import('../kit/skillArchive')
    const archive = skillTgz('erp-lookup')
    const parsed = readSkillArchive(archive, 'erp-lookup')
    // A real cached revision, then its <uuid> folder moved elsewhere and linked back.
    catalogSkillCache.install('https-cinna.test', ref(archive), parsed)
    const elsewhere = join(root, 'elsewhere')
    renameSync(join(cacheRoot(), 'https-cinna.test', UUID), elsewhere)
    symlinkSync(elsewhere, join(cacheRoot(), 'https-cinna.test', UUID), 'dir')
    expect(catalogSkillCache.resolve(ref(archive))).toEqual({ state: 'missing' })
    expect(catalogSkillCache.has('https-cinna.test', ref(archive))).toBe(false)
    // Installing another revision refuses to go through the link.
    const before = readdirSync(elsewhere)
    expect(() => catalogSkillCache.install('https-cinna.test', { ...ref(archive), revisionNumber: 5 }, parsed)).toThrow()
    expect(readdirSync(elsewhere)).toEqual(before)
  })

  it('does not count a linked revision folder, and replaces the link on install', async () => {
    const { readSkillArchive } = await import('../kit/skillArchive')
    const archive = skillTgz('erp-lookup')
    const parsed = readSkillArchive(archive, 'erp-lookup')
    catalogSkillCache.install('https-cinna.test', ref(archive), parsed)
    const elsewhere = join(root, 'elsewhere-revision')
    renameSync(revisionDir(4), elsewhere)
    symlinkSync(elsewhere, revisionDir(4), 'dir')
    expect(catalogSkillCache.resolve(ref(archive))).toEqual({ state: 'missing' })
    expect(catalogSkillCache.has('https-cinna.test', ref(archive))).toBe(false)
    const dir = catalogSkillCache.install('https-cinna.test', ref(archive), parsed)
    expect(catalogSkillCache.resolve(ref(archive))).toEqual({ state: 'ready', dir })
    // The link was moved aside and removed; what it pointed at was not touched.
    expect(existsSync(join(elsewhere, 'erp-lookup', 'SKILL.md'))).toBe(true)
  })

  it('remembers a failure for the pin that failed, not for another pin of the same revision', async () => {
    const good = skillTgz('erp-lookup')
    // One agent pins revision 2 with a digest the server's bytes do not match.
    const wrong = { package_id: 'p.skill.erp-lookup', package_uuid: UUID, name: 'erp-lookup', revision_number: 2, archive_sha256: 'e'.repeat(64) }
    writeManifest({ catalog_skills: [wrong] })
    serve({ 2: good })
    const result = await catalogSkillService.ensurePinned(USER, AGENT_ID)
    expect(result).toMatchObject({ ok: true, failed: [{ name: 'erp-lookup', code: 'hash_mismatch' }] })
    expect(catalogSkillCache.resolve({ packageUuid: UUID, revisionNumber: 2, name: 'erp-lookup', archiveSha256: 'e'.repeat(64) })).toMatchObject({
      state: 'failed'
    })
    // The same revision pinned with the right digest has not been tried, so it is only missing.
    expect(catalogSkillCache.resolve({ packageUuid: UUID, revisionNumber: 2, name: 'erp-lookup', archiveSha256: sha256Of(good) })).toEqual({
      state: 'missing'
    })
  })

  it('keys an instance by its origin as one safe folder name', () => {
    expect(catalogSkillCache.instanceKey('https://Cinna.Example.com:8443/')).toBe('https-cinna.example.com-8443')
    expect(catalogSkillCache.instanceKey('http://localhost:8000')).toBe('http-localhost-8000')
    expect(catalogSkillCache.revisionDir('x', { ...ref(skillTgz('a')), packageUuid: '../../etc' })).toBeNull()
  })
})

describe('garbage collection of revisions no agent pins', () => {
  const OTHER = '9a9a9a9a-1111-4222-8333-444455556666'
  const UNPINNED = '7b7b7b7b-1111-4222-8333-444455556666'
  const archive = skillTgz('erp-lookup')
  const at = (...parts: string[]): string => join(cacheRoot(), ...parts)
  const pin = (uuid: string, revision: number) => ({ package_id: 'p', package_uuid: uuid.toUpperCase(), name: 'erp-lookup', revision_number: revision, archive_sha256: sha256Of(archive) })
  let workshop: string

  /** A real cached revision: read-only folders, as an install leaves them. */
  async function cache(instance: string, uuid: string, revision: number): Promise<void> {
    const { readSkillArchive } = await import('../kit/skillArchive')
    catalogSkillCache.install(instance, { packageUuid: uuid, revisionNumber: revision, name: 'erp-lookup', archiveSha256: sha256Of(archive) }, readSkillArchive(archive, 'erp-lookup'))
  }
  /** A kit agent folder pinning `pins` that the scan finds, indexed unless told otherwise. */
  function agent(name: string, pins: unknown[], indexed = true): string {
    const dir = join(workshop, 'agents', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cinna-agent.json'), JSON.stringify({ id: name, slug: name, catalog_skills: pins }))
    if (indexed) registry.rows.push({ localPath: dir })
    ;(registry.scans['root-1'] ??= []).push({ path: dir, skills: [] })
    return dir
  }

  beforeEach(() => {
    workshop = join(root, 'Workshop')
    registry.roots = [{ id: 'root-1', path: workshop }]
  })

  it('keeps what any agent pins, on every instance, and removes the rest with the folders left empty', async () => {
    // Two agents, one indexed and one on disk the index has not seen yet; a malformed pin keeps nothing.
    agent('invoices', [pin(UUID, 2), { package_uuid: UNPINNED, revision_number: 'one' }])
    agent('payroll', [pin(OTHER, 5)], false)
    await cache('https-a.test', UUID, 1)
    await cache('https-a.test', UUID, 2)
    await cache('https-a.test', UUID, 3)
    await cache('https-b.test', UUID, 2)
    await cache('https-b.test', OTHER, 5)
    await cache('https-b.test', OTHER, 6)
    await cache('https-c.test', UNPINNED, 1)
    // A staging folder of an install still running stays; a stale one goes. A dot-name is left alone.
    mkdirSync(at('https-a.test', UUID, '3.tmp-fresh'))
    mkdirSync(at('https-a.test', UUID, '1.old-stale'))
    const old = new Date(Date.now() - 60 * 60 * 1000)
    utimesSync(at('https-a.test', UUID, '1.old-stale'), old, old)
    writeFileSync(at('.DS_Store'), '')

    expect(catalogSkillService.collectGarbage()).toEqual({ ok: true, removed: 5 })
    expect(readdirSync(at('https-a.test', UUID)).sort()).toEqual(['2', '3.tmp-fresh'])
    expect(readdirSync(at('https-b.test', UUID))).toEqual(['2'])
    expect(readdirSync(at('https-b.test', OTHER))).toEqual(['5'])
    // The instance holding only an unpinned revision is gone, parents and all.
    expect(existsSync(at('https-c.test'))).toBe(false)
    expect(readdirSync(cacheRoot()).sort()).toEqual(['.DS_Store', 'https-a.test', 'https-b.test'])
    const kept = { packageUuid: UUID, revisionNumber: 2, name: 'erp-lookup', archiveSha256: sha256Of(archive) }
    expect(catalogSkillCache.resolve(kept)).toMatchObject({ state: 'ready' })
  })

  it('reads no agent’s pins when nothing is cached: no cache folder, or only dot-names in it', () => {
    // An indexed agent no scan reaches: reading the pins would answer not ok.
    registry.rows.push({ localPath: join(workshop, 'agents', 'unmounted') })
    expect(existsSync(cacheRoot())).toBe(false)
    expect(catalogSkillService.collectGarbage()).toEqual({ ok: true, removed: 0 })
    mkdirSync(cacheRoot(), { recursive: true })
    writeFileSync(at('.DS_Store'), '')
    expect(catalogSkillService.collectGarbage()).toEqual({ ok: true, removed: 0 })
    // Something cached: now the pins are read, and the unreadable agent stops the clean-up.
    mkdirSync(at('https-a.test'))
    expect(catalogSkillService.collectGarbage()).toMatchObject({ ok: false })
  })

  it('removes nothing when an agent’s pins cannot be read: a manifest unparsable or gone, a drive not mounted', async () => {
    agent('invoices', [pin(UUID, 2)])
    const broken = agent('broken', [])
    await cache('https-a.test', UUID, 1)
    const before = (): string[] => readdirSync(at('https-a.test', UUID))

    writeFileSync(join(broken, 'cinna-agent.json'), '{ not json')
    expect(catalogSkillService.collectGarbage()).toMatchObject({ ok: false })
    expect(before()).toEqual(['1'])

    rmSync(join(broken, 'cinna-agent.json'))
    expect(catalogSkillService.collectGarbage()).toMatchObject({ ok: false })
    expect(before()).toEqual(['1'])

    // An indexed agent the scan does not reach: its root is not readable (an unmounted drive).
    registry.scans['root-1'] = registry.scans['root-1'].filter((scanned) => scanned.path !== broken)
    expect(catalogSkillService.collectGarbage()).toMatchObject({ ok: false })
    expect(before()).toEqual(['1'])

    registry.rows = registry.rows.filter((row) => row.localPath !== broken)
    expect(catalogSkillService.collectGarbage()).toEqual({ ok: true, removed: 1 })
  })

  it('reads no pins from a bare folder, and counts a kit folder the index has not seen yet', async () => {
    const bare = join(root, 'Elsewhere', 'notes')
    registry.roots.push({ id: 'root-ext', path: join(root, 'Elsewhere') })
    registry.rows.push({ localPath: bare })
    registry.scans['root-ext'] = [{ path: bare }]
    agent('payroll', [pin(UUID, 2)], false)
    await cache('https-a.test', UUID, 1)
    await cache('https-a.test', UUID, 2)
    expect(catalogSkillService.collectGarbage()).toEqual({ ok: true, removed: 1 })
    expect(readdirSync(at('https-a.test', UUID))).toEqual(['2'])
  })

  it('removes a link anywhere in the cache as a link, never what it points at', async () => {
    agent('invoices', [pin(UUID, 2)])
    await cache('https-a.test', UUID, 2)
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(join(elsewhere, UUID, '1'), { recursive: true })
    writeFileSync(join(elsewhere, UUID, '1', 'keep.txt'), 'mine')
    // A linked <instance>, a linked <uuid>, and a linked revision folder whose name is even pinned.
    symlinkSync(elsewhere, at('https-linked.test'), 'dir')
    symlinkSync(join(elsewhere, UUID), at('https-a.test', OTHER), 'dir')
    mkdirSync(at('https-b.test', UUID), { recursive: true })
    symlinkSync(join(elsewhere, UUID, '1'), at('https-b.test', UUID, '2'), 'dir')

    expect(catalogSkillService.collectGarbage()).toEqual({ ok: true, removed: 3 })
    expect(readFileSync(join(elsewhere, UUID, '1', 'keep.txt'), 'utf8')).toBe('mine')
    expect(readdirSync(cacheRoot()).sort()).toEqual(['https-a.test'])
    expect(readdirSync(at('https-a.test'))).toEqual([UUID])
    expect(readdirSync(at('https-a.test', UUID))).toEqual(['2'])
  })
})

describe('the update signal (U9)', () => {
  const agentWith = (revision: number) => ({
    path: agentDir,
    skills: [{ name: 'erp-lookup', source: 'catalog', packageUuid: UUID, revisionNumber: revision }]
  })

  it('offers an update when the listing is past the pin and the agent may be changed', () => {
    listing.value = { items: [skillItem(3, skillTgz('erp-lookup'))], agents: [] }
    const out = withCatalogSkillUpdates(agentWith(1) as never)
    expect(out.skills?.[0]).toMatchObject({ latestRevision: 3, updatable: true })
    expect(withCatalogSkillUpdates(agentWith(3) as never).skills?.[0]).toMatchObject({ latestRevision: 3, updatable: false })
  })

  it('names the row by its catalog title and labels the latest version, from the listing', () => {
    listing.value = { items: [skillItem(3, skillTgz('erp-lookup'))], agents: [] }
    expect(withCatalogSkillUpdates(agentWith(1) as never).skills?.[0]).toMatchObject({
      name: 'erp-lookup',
      title: 'ERP lookup',
      latestVersion: '3.0'
    })
    listing.value = { items: [], agents: [] }
    expect(withCatalogSkillUpdates(agentWith(1) as never).skills?.[0]).toMatchObject({ title: null, latestRevision: null, latestVersion: null })
  })

  it('never offers one in a shared agent this person may only use', () => {
    mkdirSync(join(agentDir, 'app-data'), { recursive: true })
    writeFileSync(
      join(agentDir, 'app-data', 'desktop.json'),
      JSON.stringify({ shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: `${HOST}/git/r1.git` } })
    )
    listing.value = {
      items: [skillItem(3, skillTgz('erp-lookup'))],
      agents: [{ repoId: 'r1', bundleId: 'b', cloneUrl: `${HOST}/git/r1.git`, access: 'use' }]
    }
    expect(withCatalogSkillUpdates(agentWith(1) as never).skills?.[0]).toMatchObject({ latestRevision: 3, updatable: false })
    ;(listing.value.agents[0] as { access: string }).access = 'maintain'
    expect(withCatalogSkillUpdates(agentWith(1) as never).skills?.[0]).toMatchObject({ updatable: true })
  })
})

describe('a pin the catalog no longer lists for this person', () => {
  const unavailable = {
    code: 'catalog_disconnected',
    message:
      'Disconnected — this skill is no longer in the catalog for you. The copy on this computer is now a local version: it keeps working but no longer syncs or gets updates.',
    severity: 'warning'
  }
  const ready = (issues: unknown[] = [], instance = 'https-cinna.test') => ({
    path: agentDir,
    skills: [
      {
        name: 'erp-lookup',
        source: 'catalog',
        packageUuid: UUID,
        revisionNumber: 1,
        path: join(cacheRoot(), instance, UUID, '1', 'erp-lookup', 'SKILL.md'),
        deliverable: true,
        issues
      },
      { name: 'own', source: 'authored', deliverable: true, issues: [] }
    ]
  })
  const loaded = (items: unknown[], available = true) => {
    listing.value = { host: HOST, items, agents: [], available } as never
  }

  it('warns on a ready row of an agent no team tracks once a loaded listing lacks the package, and keeps it deliverable', () => {
    loaded([])
    const out = withCatalogSkillUpdates(ready() as never)
    expect(out.skills?.[0]).toMatchObject({ deliverable: true, issues: [unavailable], latestRevision: null })
    // Never on an own skill.
    expect(out.skills?.[1]).toMatchObject({ issues: [] })
    // After the row's own issues (a clash error stays first).
    const clash = { code: 'name_clash', message: 'x', severity: 'error' }
    expect(withCatalogSkillUpdates(ready([clash]) as never).skills?.[0].issues).toEqual([clash, unavailable])
    // Listed again: no warning.
    loaded([skillItem(1, skillTgz('erp-lookup'))])
    expect(withCatalogSkillUpdates(ready() as never).skills?.[0].issues).toEqual([])
  })

  it('says nothing for a copy cached under another server: a lookup falls back across instances, this listing does not cover it', () => {
    loaded([])
    // Downloaded under profile A's server; profile B, on cinna.test, is active.
    expect(withCatalogSkillUpdates(ready([], 'https-other.example') as never).skills?.[0]).toMatchObject({ deliverable: true, issues: [] })
    expect(withCatalogSkillUpdates(ready([], 'https-cinna.test') as never).skills?.[0].issues).toEqual([unavailable])
  })

  it('says nothing without a listing that loaded: no account or not loaded yet, or an instance without the catalog', () => {
    listing.value = null
    expect(withCatalogSkillUpdates(ready() as never).skills?.[0].issues).toEqual([])
    loaded([], false)
    expect(withCatalogSkillUpdates(ready() as never).skills?.[0].issues).toEqual([])
  })

  it('says nothing on a team-tracked agent, whose pins come with the team’s version (U7)', () => {
    loaded([])
    mkdirSync(join(agentDir, 'app-data'), { recursive: true })
    writeFileSync(
      join(agentDir, 'app-data', 'desktop.json'),
      JSON.stringify({ shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: `${HOST}/git/r1.git` } })
    )
    expect(withCatalogSkillUpdates(ready() as never).skills?.[0].issues).toEqual([])
  })

  it('leaves a row that is not on this computer in its own state', () => {
    loaded([])
    const notHere = { code: 'not_downloaded', message: 'Not on this computer yet.', severity: 'warning' }
    const failed = { code: 'download_failed', message: 'gone', severity: 'warning' }
    expect(withCatalogSkillUpdates(ready([notHere]) as never).skills?.[0].issues).toEqual([notHere])
    expect(withCatalogSkillUpdates(ready([failed]) as never).skills?.[0].issues).toEqual([failed])
  })
})

describe('the Inbox items (Update available for a skill)', () => {
  const agent = (id: string, name: string, rows: Record<string, unknown>[]) => ({ id, name, path: agentDir, skills: rows })
  const row = (over: Record<string, unknown>) => ({
    name: 'erp-lookup', source: 'catalog', packageUuid: UUID, revisionNumber: 1, latestRevision: 3, updatable: true, ...over
  })

  it('lists one item per agent and updatable pin, with the version, who and when from the listing', () => {
    listing.value = {
      items: [skillItem(3, skillTgz('erp-lookup'), {
        latest: { revision_number: 3, version: '3.0', published_at: '2026-09-13T12:00:00Z', published_by: { display_name: 'Anna Berg' }, release_notes: null }
      })],
      agents: []
    }
    const items = catalogSkillUpdateItems([
      agent('folder:a', 'Invoices', [row({}), row({ name: 'own', source: 'authored', updatable: undefined })]),
      agent('folder:b', 'Payroll', [row({ updatable: false })]),
      agent('folder:c', 'Ledger', [row({ revisionNumber: 2 })])
    ] as never)
    expect(items).toEqual([
      {
        kind: 'update_available', target: 'skill', agentId: 'folder:a', agentName: 'Invoices', skillName: 'erp-lookup',
        skillTitle: 'ERP lookup', pinnedRevision: 1, version: 3, versionLabel: '3.0', changedBy: 'Anna Berg',
        changedAt: new Date('2026-09-13T12:00:00Z')
      },
      expect.objectContaining({ agentId: 'folder:c', pinnedRevision: 2, version: 3 })
    ])
  })

  it('names no label, publisher or date when the listing no longer describes that version, and none without a skill', () => {
    listing.value = { items: [], agents: [] }
    expect(catalogSkillUpdateItems([agent('folder:a', 'Invoices', [row({})])] as never)).toEqual([
      expect.objectContaining({ skillTitle: 'erp-lookup', version: 3, versionLabel: null, changedBy: null, changedAt: null })
    ])
    expect(catalogSkillUpdateItems([{ id: 'folder:bare', name: 'Bare', path: agentDir }] as never)).toEqual([])
  })
})

describe('the Inbox items (Disconnected)', () => {
  const AGENT = 'folder:a'
  const KEY = (revision = 1) => disconnectedKey(AGENT, UUID, revision)
  const cachedPath = join('catalog-skills', 'https-cinna.test', UUID, '1', 'erp-lookup', 'SKILL.md')
  const pinRow = (over: Record<string, unknown> = {}) => ({
    name: 'erp-lookup',
    source: 'catalog',
    packageUuid: UUID,
    revisionNumber: 1,
    path: join(host.userData, cachedPath),
    deliverable: true,
    issues: [],
    ...over
  })
  /** The agent as `localAgentService.list` answers it: folded with the listing. */
  const listed = (rows: Record<string, unknown>[] = [pinRow()]) =>
    [withCatalogSkillUpdates({ id: AGENT, name: 'Invoices', path: agentDir, skills: rows } as never)] as never
  const loaded = (items: unknown[], agents: unknown[] = []) => {
    listing.value = { host: HOST, items, agents, available: true } as never
  }
  const compute = (agents: never, dismissed: string[] = [], behind: ReadonlySet<string> | null = new Set()) =>
    catalogSkillDisconnectedItems(agents, { behind, dismissed: new Set(dismissed) })
  const track = () => {
    mkdirSync(join(agentDir, 'app-data'), { recursive: true })
    writeFileSync(
      join(agentDir, 'app-data', 'desktop.json'),
      JSON.stringify({ shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: `${HOST}/git/r1.git` } })
    )
  }
  const teamAgent = (access = 'maintain') => ({ repoId: 'r1', bundleId: 'b', cloneUrl: `${HOST}/git/r1.git`, access })
  const refused = () =>
    catalogSkillCache.recordNotAvailable({ packageUuid: UUID, revisionNumber: 1, name: 'erp-lookup', archiveSha256: 'a'.repeat(64) })
  const failedRow = () => pinRow({ path: '', deliverable: false, issues: [{ code: 'download_failed', message: 'x', severity: 'error' }] })

  it('shows a card for a pin of an agent no team tracks once the catalog no longer lists it, and none once it is listed again', () => {
    loaded([])
    expect(compute(listed())).toEqual({
      items: [
        {
          kind: 'skill_disconnected', agentId: AGENT, agentName: 'Invoices', skillName: 'erp-lookup', skillTitle: 'erp-lookup',
          packageUuid: UUID, revision: 1, removable: true, cached: true
        }
      ],
      clear: []
    })
    loaded([skillItem(1, skillTgz('erp-lookup'))])
    expect(compute(listed()).items).toEqual([])
  })

  it('hides a dismissed card while the pin stays disconnected, and forgets the dismissal once it is connected again', () => {
    loaded([])
    expect(compute(listed(), [KEY()])).toEqual({ items: [], clear: [] })
    // Listed again: the dismissal is over…
    loaded([skillItem(1, skillTgz('erp-lookup'))])
    expect(compute(listed(), [KEY()])).toEqual({ items: [], clear: [KEY()] })
    // …so a later disconnect is a new card.
    loaded([])
    expect(compute(listed(), []).items).toHaveLength(1)
  })

  it('keeps a dismissal while the state is not known, and forgets it once the pin or its agent is gone', () => {
    // No listing that loaded: neither connected nor disconnected.
    listing.value = { host: HOST, items: [], agents: [], available: false } as never
    expect(compute(listed(), [KEY()])).toEqual({ items: [], clear: [] })
    loaded([])
    // The skill removed from the agent, or moved to another revision.
    expect(compute(listed([]), [KEY()]).clear).toEqual([KEY()])
    expect(compute(listed([pinRow({ revisionNumber: 2, path: '' })]), [KEY()]).clear).toEqual([KEY()])
    // The agent gone.
    expect(compute([] as never, [KEY()]).clear).toEqual([KEY()])
  })

  describe('a pin with no copy here whose download was refused as not available', () => {
    const disconnected = {
      code: 'catalog_disconnected',
      message:
        'Disconnected — this skill is no longer in the catalog for you, so this agent can’t download it. Ask a maintainer for access, or remove it.',
      severity: 'warning'
    }
    const rowIssues = (agents: never) => (agents as { skills: { issues: unknown[] }[] }[])[0].skills[0].issues

    it('on an agent no team tracks: the row and the card say Disconnected, not cached, and the row has no download failure left', () => {
      loaded([])
      // Not refused: the row keeps its own failure, and no card.
      expect(rowIssues(listed([failedRow()]))).toEqual([{ code: 'download_failed', message: 'x', severity: 'error' }])
      expect(compute(listed([failedRow()])).items).toEqual([])
      refused()
      expect(rowIssues(listed([failedRow()]))).toEqual([disconnected])
      expect(compute(listed([failedRow()])).items).toEqual([expect.objectContaining({ agentId: AGENT, revision: 1, cached: false })])
      // No listing loaded: the refusal alone still says it.
      listing.value = null
      expect(rowIssues(listed([failedRow()]))).toEqual([disconnected])
    })

    it('on an agent no team tracks: listed again, the row keeps its failure (Try again) and the card goes', () => {
      refused()
      loaded([skillItem(1, skillTgz('erp-lookup'))])
      expect(rowIssues(listed([failedRow()]))).toEqual([{ code: 'download_failed', message: 'x', severity: 'error' }])
      expect(compute(listed([failedRow()])).items).toEqual([])
    })

    it('on a team-tracked agent: the row says Disconnected only while the last read found the folder not behind', () => {
      track()
      loaded([], [teamAgent()])
      refused()
      const failure = [{ code: 'download_failed', message: 'x', severity: 'error' }]
      // Not known yet: the row keeps the behind sentence and its Try again.
      expect(rowIssues(listed([failedRow()]))).toEqual(failure)
      expect(noteTeamBehind(new Map([[AGENT, false]]))).toEqual([AGENT])
      expect(rowIssues(listed([failedRow()]))).toEqual([disconnected])
      expect(compute(listed([failedRow()])).items).toEqual([expect.objectContaining({ agentId: AGENT, cached: false })])
      // Behind the team's version: updating the agent is the way out.
      expect(noteTeamBehind(new Map([[AGENT, true]]))).toEqual([AGENT])
      expect(rowIssues(listed([failedRow()]))).toEqual(failure)
      // The same answer again changes nothing; an agent no longer read is a change.
      expect(noteTeamBehind(new Map([[AGENT, true]]))).toEqual([])
      expect(noteTeamBehind(new Map())).toEqual([AGENT])
      // Not behind, but the team agent is not in the listing: nothing.
      noteTeamBehind(new Map([[AGENT, false]]))
      loaded([], [])
      expect(rowIssues(listed([failedRow()]))).toEqual(failure)
    })

    it('on a team-tracked agent: a read made under another profile says nothing about this one’s rows', () => {
      track()
      loaded([], [teamAgent()])
      refused()
      const failure = [{ code: 'download_failed', message: 'x', severity: 'error' }]
      expect(noteTeamBehind(new Map([[AGENT, false]]), 'another-profile')).toEqual([AGENT])
      expect(rowIssues(listed([failedRow()]))).toEqual(failure)
      // The active profile's own read, and the other profile's answer stays its own.
      expect(noteTeamBehind(new Map([[AGENT, false]]), PROFILE)).toEqual([AGENT])
      expect(rowIssues(listed([failedRow()]))).toEqual([disconnected])
      expect(noteTeamBehind(new Map([[AGENT, true]]), 'another-profile')).toEqual([AGENT])
      expect(rowIssues(listed([failedRow()]))).toEqual([disconnected])
    })

    it('on a team-tracked agent: a read that finishes after a newer one was applied is dropped', () => {
      track()
      loaded([], [teamAgent()])
      refused()
      const older = beginTeamBehindRead()
      const newer = beginTeamBehindRead()
      // The newer read (not behind) lands first; the older one (behind) last.
      expect(noteTeamBehind(new Map([[AGENT, false]]), PROFILE, newer)).toEqual([AGENT])
      expect(noteTeamBehind(new Map([[AGENT, true]]), PROFILE, older)).toEqual([])
      expect(rowIssues(listed([failedRow()]))).toEqual([disconnected])
      // A read begun later still applies.
      expect(noteTeamBehind(new Map([[AGENT, true]]), PROFILE, beginTeamBehindRead())).toEqual([AGENT])
      expect(rowIssues(listed([failedRow()]))).toEqual([{ code: 'download_failed', message: 'x', severity: 'error' }])
    })

    it('on a team-tracked agent: Check again (the same fetch) clears the refusal once access is back, and the row and the card go', async () => {
      track()
      loaded([], [teamAgent()])
      const archive = skillTgz('erp-lookup')
      writeManifest({
        catalog_skills: [{ package_id: 'p.skill.erp-lookup', package_uuid: UUID, name: 'erp-lookup', revision_number: 1, archive_sha256: sha256Of(archive) }]
      })
      noteTeamBehind(new Map([[AGENT, false]]))
      /** The rows as the agent list folds them, from the real scan and cache. */
      const scanned = () => listed(agentSkillRows(agentDir, manifest(), catalogSkillCache.resolverFor(true)) as never)
      serve({})
      expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({ ok: true, failed: [{ name: 'erp-lookup' }] })
      expect(rowIssues(scanned())).toEqual([disconnected])
      expect(compute(scanned()).items).toHaveLength(1)
      // Still refused: still Disconnected.
      expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({ ok: true, failed: [{ name: 'erp-lookup' }] })
      expect(rowIssues(scanned())).toEqual([disconnected])
      // Access back, no new team version: the download lands and the refusal is gone.
      serve({ 1: archive })
      expect(await catalogSkillService.ensurePinned(USER, AGENT_ID)).toMatchObject({ ok: true, fetched: ['erp-lookup'], failed: [] })
      expect(catalogSkillCache.notAvailable(UUID, 1)).toBe(false)
      expect(rowIssues(scanned())).toEqual([])
      expect(compute(scanned())).toEqual({ items: [], clear: [] })
    })
  })

  it('offers no Remove where the person may not change the agent', () => {
    track()
    loaded([], [teamAgent('use')])
    refused()
    expect(compute(listed([failedRow()])).items).toEqual([expect.objectContaining({ removable: false })])
  })

  describe('an agent a team tracks', () => {
    beforeEach(() => track())

    it('shows a card only when the pinned revision was refused as not available and the folder is not behind the team', () => {
      loaded([], [teamAgent()])
      // Not refused (yet): nothing.
      expect(compute(listed([failedRow()])).items).toEqual([])
      refused()
      expect(compute(listed([failedRow()])).items).toEqual([expect.objectContaining({ agentId: AGENT, revision: 1, removable: true })])
      // Behind the team's version: the refusal is the old version's, nothing.
      expect(compute(listed([failedRow()]), [], new Set([AGENT])).items).toEqual([])
      // Whether it is behind could not be read: nothing.
      expect(compute(listed([failedRow()]), [], null).items).toEqual([])
      // The team agent not in the listing: nothing.
      loaded([], [])
      expect(compute(listed([failedRow()])).items).toEqual([])
    })

    it('never reads the person’s own listing for it, and forgets a dismissal once the revision is on this computer', () => {
      // Listed or not, a ready copy is connected: its pins come with the team’s version.
      loaded([], [teamAgent()])
      expect(compute(listed([pinRow()]), [KEY()])).toEqual({ items: [], clear: [KEY()] })
      refused()
      expect(compute(listed([failedRow()]), [KEY()])).toEqual({ items: [], clear: [] })
    })
  })
})

describe('the pin row’s access to its package (co-maintainers D1)', () => {
  it('carries the listing’s access on a catalog row, matched without case, null when not listed, and never on a marketplace row', () => {
    const item = skillItem(1, skillTgz('erp-lookup'), { uuid: UUID.toUpperCase(), access: 'maintain' })
    listing.value = { items: [item], agents: [] }
    const agent = {
      path: agentDir,
      skills: [
        { name: 'erp-lookup', source: 'catalog', packageUuid: UUID, revisionNumber: 1, issues: [] },
        { name: 'other', source: 'catalog', packageUuid: '0b6f3c1e-9999-4222-8333-444455556666', revisionNumber: 1, issues: [] },
        { name: 'market', source: 'marketplace', entryUuid: UUID, issues: [] },
        { name: 'own', source: 'authored', issues: [] }
      ]
    }
    const out = withCatalogSkillUpdates(agent as never).skills ?? []
    expect(out[0]).toMatchObject({ access: 'maintain' })
    expect(out[1]).toMatchObject({ access: null })
    expect(out[2]).not.toHaveProperty('access')
    expect(out[3]).not.toHaveProperty('access')
    ;(item as { access: string }).access = 'edit'
    expect(withCatalogSkillUpdates(agent as never).skills?.[0]).toMatchObject({ access: 'edit' })
  })
})

describe('Edit skill: a pin becomes a linked copy (co-maintainers D2)', () => {
  const pinOf = (revision: number, archive: Buffer, name = 'erp-lookup', uuid = UUID): Record<string, unknown> => ({
    package_id: 'test.cinna.skill.erp-lookup',
    package_uuid: uuid,
    name,
    revision_number: revision,
    version: `${revision}.0`,
    archive_sha256: sha256Of(archive)
  })
  const ledger = (): string => join(agentDir, 'publications.json')
  const manifestBytes = (): string => readFileSync(join(agentDir, 'cinna-agent.json'), 'utf8')
  /** The copy's tree hash, as core computes it over `skills/<name>/`. */
  const folderHash = async (): Promise<string> => {
    const { collectSkillTree, skillTreeHash } = await import('../kit/skillPack')
    const tree = collectSkillTree(join(agentDir, 'skills', 'erp-lookup'))
    if (!tree.ok) throw new Error('unreadable copy')
    return skillTreeHash('erp-lookup', tree.tree.files)
  }

  it('puts back a folder an interrupted swap left set aside, and then refuses as folder_exists', async () => {
    const v1 = skillTgz('erp-lookup', 'First.')
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    listing.value = { items: [skillItem(1, v1, { access: 'edit' })], agents: [] }
    serve({ 1: v1 })
    const aside = join(agentDir, 'skills', `.erp-lookup.cinna-previous-1-${Date.now() - 60_000}`)
    mkdirSync(aside, { recursive: true })
    writeFileSync(join(aside, 'notes.txt'), 'mine')
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'folder_exists' })
    expect(readdirSync(join(agentDir, 'skills'))).toEqual(['erp-lookup'])
    expect(readFileSync(join(agentDir, 'skills', 'erp-lookup', 'notes.txt'), 'utf8')).toBe('mine')
    expect(cinnaFetchBytes).not.toHaveBeenCalled()
  })

  it('copies the latest revision writable into skills/<name>/, records it, drops the pin and reports the removal', async () => {
    const v1 = skillTgz('erp-lookup', 'First.')
    const v2 = skillTgz('erp-lookup', 'Second.')
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    // Behind: the pin holds 1, the catalog's latest is 2 — the copy is taken at 2.
    listing.value = { items: [skillItem(2, v2, { access: 'edit' })], agents: [] }
    serve({ 1: v1, 2: v2 })
    detachUnusedAutoAttachments.mockClear()

    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toEqual({ ok: true, name: 'erp-lookup', revisionNumber: 2 })
    expect(cinnaFetchBytes.mock.calls.map((call) => call[1])).toEqual([`/api/v1/skills/packages/${UUID}/revisions/2/download`])

    const copy = join(agentDir, 'skills', 'erp-lookup')
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toContain('description: Second.')
    // Writable, the executable bit kept; nothing staged left beside it.
    expect(statSync(copy).mode & 0o777).toBe(0o755)
    expect(statSync(join(copy, 'scripts')).mode & 0o777).toBe(0o755)
    expect(statSync(join(copy, 'SKILL.md')).mode & 0o777).toBe(0o644)
    expect(statSync(join(copy, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755)
    expect(readdirSync(join(agentDir, 'skills'))).toEqual(['erp-lookup'])

    // Linked to the package at the copied revision, as Share records one; no hash from the listing, so the copy's own.
    expect(JSON.parse(readFileSync(ledger(), 'utf8'))).toEqual({
      publications: [],
      skills: [
        {
          platform_url: HOST,
          name: 'erp-lookup',
          package_id: 'test.cinna.skill.erp-lookup',
          package_uuid: UUID,
          revision_number: 2,
          content_hash: await folderHash()
        }
      ]
    })
    expect(manifest().catalog_skills).toEqual([])
    // Now an own skill of the agent, not a pin.
    expect(agentSkillRows(agentDir, manifest(), catalogSkillCache.resolve).map((row) => [row.name, row.source])).toEqual([
      ['erp-lookup', 'authored']
    ])
    expect(publishEvent).toHaveBeenCalledWith('local-agent:changed', { rootId: 'root-1', agentId: AGENT_ID, reason: 'rescan' })
    await vi.waitFor(() => expect(deletes()).toHaveLength(1))
    expect(deletes()[0].slice(0, 2)).toEqual([
      PROFILE,
      `/api/v1/catalog/items/${UUID}/local-installs/${catalogLocalInstalls.deviceId()}?host_manifest_id=${MANIFEST_ID}`
    ])
    await vi.waitFor(() => expect(detachUnusedAutoAttachments).toHaveBeenCalledWith(AGENT_ID))
  })

  it('records the catalog’s content hash when the listing carries it, and keeps the slots the pin declared', async () => {
    const archive = Buffer.from(CORE_BUILT_ERP_LOOKUP.base64, 'base64')
    writeManifest({ catalog_skills: [pinOf(1, archive)] })
    serve({ 1: archive })
    listing.value = { items: [skillItem(1, archive, { access: 'maintain' })], agents: [] }
    await catalogSkillService.ensurePinned(USER, AGENT_ID)
    const pinned = agentSkillRows(agentDir, manifest(), catalogSkillCache.resolve)
    expect(pinned[0].credentials.map((slot) => slot.slot)).toEqual(['erp-api'])
    // The hash core reports for the revision: the same tree hash over what it serves (O2).
    const { collectSkillTree, skillTreeHash } = await import('../kit/skillPack')
    const cached = collectSkillTree(join(revisionDir(1), 'erp-lookup'))
    if (!cached.ok) throw new Error('unreadable cache')
    const hash = skillTreeHash('erp-lookup', cached.tree.files)
    listing.value = {
      items: [skillItem(1, archive, { access: 'maintain', latest: { revision_number: 1, version: '1.0', published_at: '', published_by: null, release_notes: null, content_hash: hash.toUpperCase() } })],
      agents: []
    }

    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: true, revisionNumber: 1 })
    expect(JSON.parse(readFileSync(ledger(), 'utf8')).skills[0]).toMatchObject({ revision_number: 1, content_hash: hash })
    // The copy declares the pin's slots as an own skill, so what was attached for them is still in use
    // (`detachUnusedAutoAttachments` counts every row's declared slots, authored ones included).
    const own = agentSkillRows(agentDir, manifest(), catalogSkillCache.resolve)
    expect(own.map((row) => [row.source, row.credentials.map((slot) => slot.slot)])).toEqual([['authored', ['erp-api']]])
  })

  it('removes the copy and writes nothing when it does not hash to the catalog’s content hash', async () => {
    const v1 = skillTgz('erp-lookup')
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    const before = manifestBytes()
    listing.value = {
      items: [skillItem(1, v1, { access: 'edit', latest: { revision_number: 1, version: '1.0', published_at: '', published_by: null, release_notes: null, content_hash: 'a'.repeat(64) } })],
      agents: []
    }
    serve({ 1: v1 })
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'download_mismatch' })
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)
    expect(existsSync(ledger())).toBe(false)
    expect(manifestBytes()).toBe(before)
    expect(deletes()).toEqual([])
  })

  it('refuses before touching anything: no edit access, a folder already there, an agent not theirs to change, a clash', async () => {
    const v1 = skillTgz('erp-lookup')
    const otherUuid = '0b6f3c1e-2222-4222-8333-444455556666'
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    serve({ 1: v1 })
    writeFileSync(ledger(), '{"publications": [], "kept": true}\n')
    const ledgerBefore = readFileSync(ledger(), 'utf8')
    const untouched = (manifestBefore: string): void => {
      expect(manifestBytes()).toBe(manifestBefore)
      expect(readFileSync(ledger(), 'utf8')).toBe(ledgerBefore)
      expect(cinnaFetchBytes).not.toHaveBeenCalled()
      expect(deletes()).toEqual([])
    }

    // Can use only.
    listing.value = { items: [skillItem(1, v1, { access: 'use' })], agents: [] }
    let before = manifestBytes()
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toEqual({
      ok: false,
      code: 'not_editor',
      message: 'Ask a maintainer of this skill for edit access, then try again.'
    })
    untouched(before)
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)

    // Lowered to Can use since the cached listing was read: core's fresh answer wins.
    listing.value = { items: [skillItem(1, v1, { access: 'maintain' })], agents: [] }
    refresh.mockResolvedValueOnce({ items: [skillItem(1, v1, { access: 'use' })], agents: [] })
    before = manifestBytes()
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'not_editor' })
    untouched(before)
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)

    // skills/<name>/ already there: left exactly as it was.
    listing.value = { items: [skillItem(1, v1, { access: 'edit' })], agents: [] }
    mkdirSync(join(agentDir, 'skills', 'erp-lookup'), { recursive: true })
    writeFileSync(join(agentDir, 'skills', 'erp-lookup', 'notes.txt'), 'mine')
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toEqual({
      ok: false,
      code: 'folder_exists',
      message: 'Rename or remove skills/erp-lookup/ first.'
    })
    untouched(before)
    expect(readdirSync(join(agentDir, 'skills', 'erp-lookup'))).toEqual(['notes.txt'])
    rmSync(join(agentDir, 'skills'), { recursive: true })

    // A team agent shared to use only (U9): its pins are not the person's, edit access to the skill or not.
    remote.ownRepo = true
    remote.originUrl = `${HOST}/git/r1.git`
    listing.value = {
      items: [skillItem(1, v1, { access: 'maintain' })],
      agents: [{ repoId: 'r1', bundleId: 'b', cloneUrl: `${HOST}/git/r1.git`, access: 'use' }]
    }
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'read_only' })
    untouched(before)
    remote.ownRepo = false
    remote.originUrl = null

    // Two pins of one name (the row's clash).
    writeManifest({ catalog_skills: [pinOf(1, v1), pinOf(1, v1, 'erp-lookup', otherUuid)] })
    before = manifestBytes()
    listing.value = { items: [skillItem(1, v1, { access: 'edit' })], agents: [] }
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'clash' })
    untouched(before)

    // No such pin.
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'nope')).toMatchObject({ ok: false, code: 'not_found' })
    untouched(before)
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)
  })

  it('undoes the copy and the record when cinna-agent.json changes underneath the pin’s removal', async () => {
    const v1 = skillTgz('erp-lookup')
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    listing.value = { items: [skillItem(1, v1, { access: 'edit' })], agents: [] }
    serve({ 1: v1 })
    const earlier = { platform_url: HOST, name: 'other', package_id: 'p', package_uuid: 'u', revision_number: 1, content_hash: 'h' }
    writeFileSync(ledger(), `${JSON.stringify({ publications: [{ kept: true }], skills: [earlier] })}\n`)
    const ledgerBefore = readFileSync(ledger(), 'utf8')
    let edited = ''
    manifestRace.before = () => {
      // The agent writes its manifest while the verb is between its read and its write.
      writeManifest({ catalog_skills: [pinOf(1, v1)], description: 'changed underneath' })
      edited = manifestBytes()
    }

    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'manifest_modified' })
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)
    expect(readFileSync(ledger(), 'utf8')).toBe(ledgerBefore)
    expect(manifestBytes()).toBe(edited)
    expect(deletes()).toEqual([])

    // Without a ledger before, the one written is removed again.
    rmSync(ledger())
    writeManifest({ catalog_skills: [pinOf(1, v1)] })
    manifestRace.before = () => writeManifest({ catalog_skills: [pinOf(1, v1)], description: 'again' })
    expect(await catalogSkillService.makeEditable(USER, AGENT_ID, 'erp-lookup')).toMatchObject({ ok: false, code: 'manifest_modified' })
    expect(existsSync(ledger())).toBe(false)
    expect(existsSync(join(agentDir, 'skills'))).toBe(false)
  })
})
