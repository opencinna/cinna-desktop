vi.mock('../../host/runtimeHost', async () => {
  const { createDesktopHost } = await import('../../host/desktop/runtimeHost')
  return { runtimeHost: createDesktopHost() }
})
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { envSlotFilled } from './agentFolderText'
import { ownSlotFilled } from '../serviceCredentials/skillSlots'
import { createTestDatabase, type TestDatabase } from '../../db/testSupport/nodeSqlite'

/**
 * Scaffold real folders into a temp workshop, scan them, then edit them the way
 * the three parties that share these folders do — a rename, a hand-broken
 * manifest, a credential appearing in `.env` — and assert the index follows.
 *
 * Everything here is the production code path: the contract tree in
 * `resources/`, the scaffolder, the validator, the scanner and a real database
 * with the real migrations. The only stand-ins are Electron (`app`) and the
 * logger.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
/**
 * The contract version this build bundles, read rather than pinned: what these
 * tests assert is that the scaffolder records *the contract it built against*,
 * which is a property of the code, not of any particular version number.
 */
const BUNDLED_CONTRACT = readFileSync(
  join(repoRoot, 'resources/cinna-agent-kit/CONTRACT_VERSION'),
  'utf8'
).trim()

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

/**
 * The walk's cap, narrowed for a truncated scan without building two hundred
 * folders. Null leaves the walk exactly as the scanner calls it. The seam it
 * goes through clamps, so this can only ever lower the cap.
 */
const walkCap = vi.hoisted(() => ({ limit: null as number | null }))
vi.mock('./externalScan', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./externalScan')>()
  return {
    ...actual,
    discoverBareAgents: (...args: Parameters<typeof actual.discoverBareAgents>) => {
      const [rootPath, maxDepth, options = {}] = args
      return actual.discoverBareAgents(
        rootPath,
        maxDepth,
        walkCap.limit === null ? options : { ...options, limit: walkCap.limit }
      )
    }
  }
})

/** Plugin folders the cache reads as ready and unmodified, by pin name (the scan's delivered plugins). */
const pluginDirs = vi.hoisted(() => ({ byName: {} as Record<string, string> }))
vi.mock('../marketplacePluginCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../marketplacePluginCache')>()
  return {
    ...actual,
    marketplacePluginCache: {
      ...actual.marketplacePluginCache,
      resolve: (ref: { name: string }) => pluginDirs.byName[ref.name] ? { state: 'ready', dir: pluginDirs.byName[ref.name] } : { state: 'missing' }
    },
    verifyPluginTree: (dir: string) => Object.values(pluginDirs.byName).includes(dir)
  }
})

const { agentRepo } = await import('../../db/agents')
const { agentAddonOffRepo } = await import('../../db/agentAddonOff')
const { agentRootRepo } = await import('../../db/agentRoots')
const { clearContractCache, getLayoutView } = await import('../../kit/contractStore')
const { manifestPath, readManifest, writeManifest } = await import('../../kit/manifestIo')
const { scaffoldService } = await import('./scaffoldService')
const { scannerService, installCredentialReadiness, readEnvKeys } = await import('./scannerService')
const { execFileSync } = await import('node:child_process')
const { desktopStatePath, desktopStateService } = await import('./desktopStateService')

const USER = '__default__'

let workshop: string
let root: Awaited<ReturnType<typeof agentRootRepo.create>>

beforeEach(() => {
  holder.current = createTestDatabase()
  installCredentialReadiness(() => [])
  walkCap.limit = null
  clearContractCache()
  scannerService.markAllRootsDirty()
  workshop = mkdtempSync(join(tmpdir(), 'cinna-workshop-'))
  scaffoldService.installRootTemplates(workshop)
  root = agentRootRepo.create(USER, { path: workshop, label: 'Agents', isDefault: true })
})

afterEach(() => {
  holder.current?.close()
  holder.current = null
  clearContractCache()
  rmSync(workshop, { recursive: true, force: true })
})

function scaffold(slug: string, name = slug, description = `Does ${slug} things.`): string {
  return scaffoldService.scaffoldAgent({ rootPath: workshop, slug, name, description }).agentDir
}

/**
 * Turn a scaffolded folder into a pre-contract one: the integer
 * `schema_version` the old start-kit wrote, and neither of the keys 1.0.0
 * introduced. This is the exact shape `validator.checkIdentity` recognises as
 * legacy, and the shape a workshop built before the desktop existed has.
 */
function makeLegacy(agentDir: string): void {
  const manifest = readManifest(manifestPath(agentDir))
  delete manifest.id
  delete manifest.contract_version
  manifest.schema_version = 1
  writeManifest(manifestPath(agentDir), manifest)
}

describe('scaffolding', () => {
  it('lays out a folder the contract recognises', () => {
    const dir = scaffold('invoice-reader', 'Invoice Reader', 'Reads invoices and files them.')

    const manifest = readManifest(manifestPath(dir))
    expect(manifest.slug).toBe('invoice-reader')
    expect(manifest.name).toBe('Invoice Reader')
    expect(manifest.description).toBe('Reads invoices and files them.')
    expect(manifest.contract_version).toBe(BUNDLED_CONTRACT)
    // A fresh UUID, written once, that identity survives a rename by.
    expect(manifest.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
    expect(manifest.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // Serialized the way every writer of these files writes them.
    const text = readFileSync(manifestPath(dir), 'utf8')
    expect(text.endsWith('}\n')).toBe(true)
    expect(text).toContain('\n  "id": ')
  })

  it('restores every dotless ignore file the contract declares', () => {
    const dir = scaffold('alpha')
    // Driven by the contract, not by a list written here: a future third pair
    // added to `scaffold_ignore_files` must be restored too, and a test that
    // named the files by hand would keep passing while the scaffolder missed it.
    const pairs = getLayoutView(workshop).scaffoldIgnoreFiles('agent')
    expect(pairs.length).toBeGreaterThan(1)
    for (const [from, to] of pairs) {
      expect(existsSync(join(dir, ...to.split('/')))).toBe(true)
      expect(existsSync(join(dir, ...from.split('/')))).toBe(false)
    }
    // …and the one that ships dotted on purpose is not in the list, and keeps
    // its dot regardless.
    expect(pairs.some(([, to]) => to.endsWith('credentials/.gitignore'))).toBe(false)
    expect(readFileSync(join(dir, 'credentials/.gitignore'), 'utf8')).not.toBe('')
  })

  it('restores the root tree’s own ignore file, which is keyed separately', () => {
    for (const [from, to] of getLayoutView(workshop).scaffoldIgnoreFiles('root')) {
      expect(existsSync(join(workshop, ...to.split('/')))).toBe(true)
      expect(existsSync(join(workshop, ...from.split('/')))).toBe(false)
    }
  })

  it('substitutes the tokens in the documents, and only there', () => {
    const dir = scaffold('alpha', 'Alpha Agent', 'Watches the alpha feed.')
    const workflow = readFileSync(join(dir, 'docs/WORKFLOW_PROMPT.md'), 'utf8')
    expect(workflow).toContain('Alpha Agent')
    expect(workflow).not.toContain('{{NAME}}')
    // A script is copied byte-for-byte; nothing the user typed rewrites code.
    const script = readFileSync(join(dir, 'scripts/update_status.py'), 'utf8')
    expect(script).not.toContain('Alpha Agent')
  })

  it('refuses to write into a folder that already exists', () => {
    scaffold('alpha')
    expect(() => scaffold('alpha')).toThrow(/already/i)
  })

  it('rejects a slug the contract would not accept', () => {
    expect(() =>
      scaffoldService.scaffoldAgent({
        rootPath: workshop,
        slug: 'Not A Slug',
        name: 'x',
        description: 'y'
      })
    ).toThrow(/lower case/i)
  })

  it('leaves nothing behind in Local/ but the agent folder', () => {
    scaffold('alpha')
    expect(scannerService.listAgentDirs(workshop)).toEqual([join(workshop, 'Local', 'alpha')])
  })
})

describe('slugify', () => {
  it('derives a folder name from what the user typed', () => {
    expect(scaffoldService.slugify('Invoice Reader')).toBe('invoice-reader')
    expect(scaffoldService.slugify('  Café  Monitor ')).toBe('cafe-monitor')
    expect(scaffoldService.slugify('A/B — test!')).toBe('a-b-test')
  })

  it('returns empty when nothing usable survives', () => {
    expect(scaffoldService.slugify('!!!')).toBe('')
    expect(scaffoldService.slugify('a')).toBe('')
  })
})

describe('the scan cache', () => {
  it('does not re-walk the disk until something marks the root dirty', () => {
    const dir = scaffold('alpha', 'Alpha')
    expect(scannerService.scanRootCached(USER, root).agents[0].name).toBe('Alpha')

    // An edit the app never learned about: no watcher event, no mutation.
    const manifest = readManifest(manifestPath(dir))
    manifest.name = 'Alpha, renamed'
    writeManifest(manifestPath(dir), manifest)

    // Still the cached answer — this is the point: `list` is called on every
    // renderer refetch, and re-validating every agent each time blocked the
    // main thread.
    expect(scannerService.scanRootCached(USER, root).agents[0].name).toBe('Alpha')

    scannerService.markRootDirty(root.id)
    expect(scannerService.scanRootCached(USER, root).agents[0].name).toBe('Alpha, renamed')
  })

  it('never caches a root it could not read', () => {
    scaffold('alpha')
    scannerService.scanRootCached(USER, root)
    rmSync(join(workshop, 'Local'), { recursive: true, force: true })
    scannerService.markRootDirty(root.id)

    expect(scannerService.scanRootCached(USER, root).rootMissing).toBe(true)
    // An unavailable root must be retried, not remembered as empty — otherwise
    // remounting a volume would leave the list blank until a manual rescan.
    mkdirSync(join(workshop, 'Local'), { recursive: true })
    expect(scannerService.scanRootCached(USER, root).rootMissing).toBe(false)
  })

  it('ignores a cache entry taken at a different root path', () => {
    scaffold('alpha')
    scannerService.scanRootCached(USER, root)
    // The home moved; the cached scan describes the old location.
    const moved = { ...root, path: join(workshop, 'nowhere') }
    expect(scannerService.scanRootCached(USER, moved).rootMissing).toBe(true)
  })
})

describe('scanning a workshop', () => {
  it('indexes what it finds, keyed by the manifest id', () => {
    const dir = scaffold('alpha', 'Alpha')
    const manifestId = readManifest(manifestPath(dir)).id

    const result = scannerService.scanRoot(USER, root)

    expect(result.rootMissing).toBe(false)
    expect(result.agents).toHaveLength(1)
    expect(result.agents[0].id).toBe(`folder:${manifestId}`)
    expect(result.agents[0].name).toBe('Alpha')
    expect(result.agents[0].readiness).toBe('ok')
    expect(result.agents[0].path).toBe(dir)

    const rows = agentRepo.listFolder(USER)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(`folder:${manifestId}`)
    expect(rows[0].source).toBe('folder')
    expect(rows[0].localRootId).toBe(root.id)
  })

  it('lists a kit agent’s own skills, broken ones included, without touching readiness', () => {
    const dir = scaffold('alpha', 'Alpha')
    mkdirSync(join(dir, 'skills', 'pdf-tools'), { recursive: true })
    writeFileSync(join(dir, 'skills', 'pdf-tools', 'SKILL.md'), '---\nname: pdf-tools\ndescription: Fill PDFs.\n---\n\n# PDF\n')
    mkdirSync(join(dir, 'skills', 'broken'), { recursive: true })
    writeFileSync(join(dir, 'skills', 'broken', 'SKILL.md'), '---\nname: other\ndescription: x\n---\n')

    const [agent] = scannerService.scanRoot(USER, root).agents
    expect(agent.skills?.map((skill) => [skill.name, skill.deliverable, skill.issues.map((i) => i.code)])).toEqual([
      ['broken', false, ['name_mismatch']],
      ['pdf-tools', true, []]
    ])
    expect(agent.readiness).toBe('ok')
  })

  it('lists pinned catalog skills as rows no engine gets, and a bad pin leaves readiness alone', () => {
    const dir = scaffold('alpha', 'Alpha')
    mkdirSync(join(dir, 'skills', 'pdf-tools'), { recursive: true })
    writeFileSync(join(dir, 'skills', 'pdf-tools', 'SKILL.md'), '---\nname: pdf-tools\ndescription: Fill PDFs.\n---\n\n# PDF\n')
    const manifest = readManifest(manifestPath(dir))
    manifest.catalog_skills = [
      {
        package_id: 'io.example.team.skill.csv-export',
        package_uuid: '6f1e2d3c-4b5a-4968-8776-655443322110',
        name: 'csv-export',
        revision_number: 3,
        version: '1.2.0',
        archive_sha256: 'a'.repeat(64)
      },
      // Collides with the folder above, and its sha is malformed: both are errors.
      {
        package_id: 'io.example.team.skill.pdf-tools',
        package_uuid: '0b5c1f8e-6a43-4d7e-9a51-2f0c7d1e9b34',
        name: 'pdf-tools',
        revision_number: 1,
        archive_sha256: 'nope'
      }
    ]
    writeManifest(manifestPath(dir), manifest)

    const [agent] = scannerService.scanRoot(USER, root).agents
    expect(agent.skills?.map((skill) => [skill.name, skill.source, skill.deliverable, skill.issues.map((i) => i.code)])).toEqual([
      ['csv-export', 'catalog', false, ['not_downloaded']],
      ['pdf-tools', 'authored', true, []],
      ['pdf-tools', 'catalog', false, ['name_clash', 'not_downloaded']]
    ])
    expect(agent.skills?.[0]).toMatchObject({
      packageId: 'io.example.team.skill.csv-export',
      packageUuid: '6f1e2d3c-4b5a-4968-8776-655443322110',
      revisionNumber: 3,
      version: '1.2.0',
      path: ''
    })
    expect(agent.validation.errors.map((finding) => finding.code)).toEqual(
      expect.arrayContaining(['manifest.catalog_skills.archive_sha256', 'manifest.catalog_skills.name.authored_clash'])
    )
    expect(agent.readiness).toBe('ok')
  })

  it('lists each delivered plugin’s credential slots, judged like a skill’s, and none of a plugin turned off', () => {
    const dir = scaffold('alpha', 'Alpha')
    const pluginDir = join(workshop, '.plugin-cache', 'erp')
    mkdirSync(join(pluginDir, '.cinna-plugin'), { recursive: true })
    writeFileSync(join(pluginDir, '.cinna-plugin', 'plugin.json'), JSON.stringify({ schema: 1, credentials: [{ slot: 'https://erp.example.com', type: 'oauth2_app', description: 'Sign in to the ERP' }] }))
    mkdirSync(join(pluginDir, 'skills', 'orders'), { recursive: true })
    writeFileSync(join(pluginDir, 'skills', 'orders', 'SKILL.md'), '---\nname: orders\ndescription: Orders.\ncredentials:\n  - slot: erp-api\n    type: api_token\n---\n\nBody.\n')
    pluginDirs.byName = { erp: pluginDir }
    const manifest = readManifest(manifestPath(dir))
    manifest.marketplace_plugins = [
      { entry_uuid: '1a2b3c4d-0000-4000-8000-000000000001', marketplace_uuid: '1a2b3c4d-0000-4000-8000-0000000000aa', marketplace_name: 'Team', name: 'erp', archive_sha256: 'b'.repeat(64) },
      // Pinned but not on this computer: no entry.
      { entry_uuid: '1a2b3c4d-0000-4000-8000-000000000002', marketplace_uuid: '1a2b3c4d-0000-4000-8000-0000000000aa', marketplace_name: 'Team', name: 'later', archive_sha256: 'c'.repeat(64) }
    ]
    writeManifest(manifestPath(dir), manifest)
    installCredentialReadiness(() => [{ id: 'cred-erp', type: 'oauth2_app', serviceUri: 'https://erp.example.com', state: 'ready' } as unknown as ReturnType<Parameters<typeof installCredentialReadiness>[0]>[number]])

    const [agent] = scannerService.scanRoot(USER, root).agents
    expect(agent.pluginCredentials).toEqual([{
      plugin: 'erp', entryUuid: '1a2b3c4d-0000-4000-8000-000000000001', problem: null,
      credentials: [
        { slot: 'https://erp.example.com', type: 'oauth2_app', description: 'Sign in to the ERP', filled: true, attachment: { credentialId: 'cred-erp', state: 'ready' } },
        { slot: 'erp-api', type: 'api_token', description: null, filled: false, attachment: null }
      ]
    }])
    // Plugin skills are not skill rows.
    expect(agent.skills?.some((skill) => skill.name === 'orders')).toBe(false)
    expect(agent.readiness).toBe('ok')

    agentAddonOffRepo.set(agent.id, 'plugin:erp', true)
    scannerService.markAllRootsDirty()
    expect(scannerService.scanRoot(USER, root).agents[0].pluginCredentials).toEqual([])
    pluginDirs.byName = {}
  })

  it('follows a manifest edited on disk', () => {
    const dir = scaffold('alpha', 'Alpha')
    scannerService.scanRoot(USER, root)

    // What an assistant working in the folder does.
    const manifest = readManifest(manifestPath(dir))
    manifest.name = 'Alpha, renamed'
    manifest.example_prompts = ['Summarise today', 'What changed?']
    writeManifest(manifestPath(dir), manifest)

    const result = scannerService.scanRoot(USER, root)
    expect(result.agents[0].name).toBe('Alpha, renamed')
    expect(result.agents[0].manifest.example_prompts).toEqual([
      'Summarise today',
      'What changed?'
    ])
    expect(agentRepo.listFolder(USER)[0].name).toBe('Alpha, renamed')
    // Same row: the id came from the manifest, not the name.
    expect(agentRepo.listFolder(USER)).toHaveLength(1)
  })

  it('prunes an agent whose folder was deleted', () => {
    scaffold('alpha')
    scaffold('beta')
    expect(scannerService.scanRoot(USER, root).agents).toHaveLength(2)

    rmSync(join(workshop, 'Local', 'beta'), { recursive: true, force: true })

    const result = scannerService.scanRoot(USER, root)
    expect(result.pruned).toBe(1)
    expect(agentRepo.listFolder(USER)).toHaveLength(1)
  })

  it('reports a corrupt manifest as invalid instead of crashing', () => {
    const dir = scaffold('alpha')
    writeFileSync(manifestPath(dir), '{ "name": "half a fi')

    const result = scannerService.scanRoot(USER, root)

    expect(result.agents).toHaveLength(1)
    expect(result.agents[0].readiness).toBe('invalid')
    expect(result.agents[0].validation.errors[0].code).toContain('manifest')
    expect(result.agents[0].name).toBe('alpha')
  })

  /**
   * The destructive case. A manifest is unparseable for the moment an assistant
   * saves it — the designed workflow — and for the duration of a `git checkout`
   * or an unresolved merge conflict. A rescan in that window must change
   * readiness and nothing else.
   *
   * Asserting the DTO is not enough: the row is what `a2a_sessions` and
   * `job_agents` cascade from, so this asserts the row id, the prune count, and
   * that the session survived.
   */
  it('keeps the row and its session when a manifest goes unparseable', () => {
    const dir = scaffold('alpha')
    const before = scannerService.scanRoot(USER, root)
    const agentId = before.agents[0].id
    expect(agentId).toMatch(/^folder:[0-9a-f]{8}-/)

    // A live chat with this agent, holding the engine session id (seam 9).
    holder.current!.raw
      .prepare('INSERT INTO chats (id, title, created_at, updated_at) VALUES (?,?,?,?)')
      .run('c1', 'chat', Date.now(), Date.now())
    holder.current!.raw
      .prepare(
        `INSERT INTO a2a_sessions (id, chat_id, agent_id, context_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?)`
      )
      .run('s1', 'c1', agentId, 'engine-session-1', Date.now(), Date.now())

    writeFileSync(manifestPath(dir), '{ "name": "half a fi')
    const during = scannerService.scanRoot(USER, root)

    expect(during.pruned).toBe(0)
    expect(during.indexed).toBe(0)
    // The list still shows the agent, under the same id, now invalid.
    expect(during.agents.map((a) => a.id)).toEqual([agentId])
    expect(during.agents[0].readiness).toBe('invalid')

    // The row and its session are untouched — identity did not change.
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([agentId])
    expect(
      holder.current!.raw.prepare('SELECT context_id FROM a2a_sessions').all()
    ).toEqual([{ context_id: 'engine-session-1' }])
  })

  it('recovers cleanly once the manifest parses again', () => {
    const dir = scaffold('alpha')
    const agentId = scannerService.scanRoot(USER, root).agents[0].id
    const good = readFileSync(manifestPath(dir), 'utf8')

    writeFileSync(manifestPath(dir), 'not json at all')
    scannerService.scanRoot(USER, root)
    writeFileSync(manifestPath(dir), good)

    const after = scannerService.scanRoot(USER, root)
    expect(after.pruned).toBe(0)
    expect(after.agents[0].id).toBe(agentId)
    expect(after.agents[0].readiness).toBe('ok')
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([agentId])
  })

  it('never indexes a synthetic identity for a folder it has never seen', () => {
    // A broken folder with no row yet must not get a substitute row that a
    // later, valid scan would then have to prune.
    mkdirSync(join(workshop, 'Local', 'broken'), { recursive: true })
    writeFileSync(join(workshop, 'Local', 'broken', 'cinna-agent.json'), '{{{')

    const result = scannerService.scanRoot(USER, root)
    expect(result.indexed).toBe(0)
    expect(result.pruned).toBe(0)
    expect(agentRepo.listFolder(USER)).toEqual([])
    // It is still listed, so the user can see what is wrong with it.
    expect(result.agents).toHaveLength(1)
    expect(result.agents[0].readiness).toBe('invalid')
  })

  it('still prunes a folder that is genuinely gone while another is unreadable', () => {
    const alpha = scaffold('alpha')
    scaffold('beta')
    const ids = scannerService.scanRoot(USER, root).agents.map((a) => a.id)
    expect(ids).toHaveLength(2)

    // One folder breaks, the other is deleted, in the same pass.
    writeFileSync(manifestPath(alpha), '{ broken')
    rmSync(join(workshop, 'Local', 'beta'), { recursive: true, force: true })

    const result = scannerService.scanRoot(USER, root)
    expect(result.pruned).toBe(1)
    // The unreadable one survives; only the deleted one went.
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([ids[0]])
  })

  it('re-keys a folder whose manifest id was deliberately changed', () => {
    const dir = scaffold('alpha')
    const oldId = scannerService.scanRoot(USER, root).agents[0].id

    const manifest = readManifest(manifestPath(dir))
    manifest.id = '11111111-2222-4333-8444-555555555555'
    writeManifest(manifestPath(dir), manifest)

    const result = scannerService.scanRoot(USER, root)
    // A readable manifest that states a new identity *is* a new identity — the
    // protection above must not turn into "rows are never pruned".
    expect(result.pruned).toBe(1)
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([
      'folder:11111111-2222-4333-8444-555555555555'
    ])
    expect(oldId).not.toBe(result.agents[0].id)

    // Same rule in both directions across the legacy boundary. Losing the `id`
    // drops the folder onto its positional identity...
    makeLegacy(dir)
    const legacy = scannerService.scanRoot(USER, root)
    expect(legacy.pruned).toBe(1)
    expect(legacy.agents[0].identity).toBe('legacy')
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([
      `folder:legacy:${root.id}:alpha`
    ])

    // ...and an `id` appearing later re-keys it back, exactly as a changed id
    // does. This is the transition "Stamp identity" performs.
    const stamped = readManifest(manifestPath(dir))
    stamped.id = '99999999-8888-4777-8666-555555555555'
    writeManifest(manifestPath(dir), stamped)

    const after = scannerService.scanRoot(USER, root)
    expect(after.pruned).toBe(1)
    expect(after.agents[0].identity).toBe('manifest')
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([
      'folder:99999999-8888-4777-8666-555555555555'
    ])
  })

  /**
   * A workshop built by hand before the desktop existed — `schema_version`, no
   * `contract_version`, no `id`. The kit contract tolerates this deliberately
   * (1.0.0 "Breaking": such a manifest is *read*, not rejected), and "an
   * existing workshop is adopted as-is" is an explicit goal of the feature, so
   * the folder has to be a usable agent rather than a row that never exists.
   */
  it('indexes a legacy folder, so a hand-built workshop can be opened', () => {
    const dir = scaffold('alpha')
    makeLegacy(dir)

    const result = scannerService.scanRoot(USER, root)

    expect(result.indexed).toBe(1)
    expect(result.agents[0].identity).toBe('legacy')
    expect(result.agents[0].manifestId).toBe('')
    expect(result.agents[0].id).toBe(`folder:legacy:${root.id}:alpha`)
    // Valid, not broken: the validator warns about the missing identity and
    // reports no error, so the agent is runnable as it stands.
    expect(result.agents[0].readiness).toBe('ok')
    expect(result.agents[0].validation.warnings.some((w) => w.code === 'manifest.schema_version.restamp')).toBe(
      true
    )
    // And it is in the index, which is what `locate()` — and so the page, the
    // editors and every write — resolves through.
    const row = agentRepo.listFolder(USER)[0]
    expect(row.id).toBe(`folder:legacy:${root.id}:alpha`)
    expect(row.localPath).toBe(dir)
  })

  it('keys a legacy folder by its root, so same-named folders in two roots do not collide', () => {
    const second = mkdtempSync(join(tmpdir(), 'cinna-workshop-b-'))
    try {
      scaffoldService.installRootTemplates(second)
      const otherRoot = agentRootRepo.create(USER, { path: second, label: 'Other' })
      makeLegacy(scaffold('assistant'))
      makeLegacy(
        scaffoldService.scaffoldAgent({
          rootPath: second,
          slug: 'assistant',
          name: 'assistant',
          description: 'Does assistant things.'
        }).agentDir
      )

      scannerService.scanRoot(USER, root)
      scannerService.scanRoot(USER, otherRoot)

      // Two folders, two rows. A folder-name-only key would have handed the
      // second scan the first one's row and re-pointed it at the other root.
      expect(agentRepo.listFolder(USER).map((r) => r.id).sort()).toEqual(
        [`folder:legacy:${root.id}:assistant`, `folder:legacy:${otherRoot.id}:assistant`].sort()
      )
    } finally {
      rmSync(second, { recursive: true, force: true })
    }
  })

  it('holds a legacy folder back when its manifest stops parsing, like any other', () => {
    const dir = scaffold('alpha')
    makeLegacy(dir)
    const agentId = scannerService.scanRoot(USER, root).agents[0].id

    writeFileSync(manifestPath(dir), '{ "name": "half a fi')
    const during = scannerService.scanRoot(USER, root)

    // Unreadable is `unresolved`, never `legacy`: there is no manifest to say
    // it has no id. The row survives on the protected-path ground.
    expect(during.pruned).toBe(0)
    expect(during.agents[0].identity).toBe('unresolved')
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([agentId])
  })

  it('reports a folder with no manifest at all as invalid', () => {
    mkdirSync(join(workshop, 'Local', 'not-an-agent'), { recursive: true })

    const result = scannerService.scanRoot(USER, root)

    expect(result.agents).toHaveLength(1)
    expect(result.agents[0].readiness).toBe('invalid')
    expect(result.agents[0].validation.errors[0].code).toBe('manifest.manifest_not_found')
  })

  it('reports a folder whose slug no longer matches its name as invalid', () => {
    const dir = scaffold('alpha')
    const manifest = readManifest(manifestPath(dir))
    manifest.slug = 'renamed-in-the-manifest-only'
    writeManifest(manifestPath(dir), manifest)

    const result = scannerService.scanRoot(USER, root)
    expect(result.agents[0].readiness).toBe('invalid')
    expect(result.agents[0].validation.errors.some((e) => e.code.includes('slug'))).toBe(true)
  })

  it('flags a missing credential, and clears it once .env supplies the key', () => {
    const dir = scaffold('alpha')
    const manifest = readManifest(manifestPath(dir))
    manifest.credentials = [
      { name: 'Acme API', type: 'api_token', env_prefix: 'ACME_', fields: ['token'] }
    ]
    writeManifest(manifestPath(dir), manifest)

    let agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.readiness).toBe('credentials_needed')
    expect(agent.credentials[0].expectedKeys).toEqual(['ACME_TOKEN'])
    expect(agent.credentials[0].presentKeys).toEqual([])

    writeFileSync(join(dir, 'credentials/.env'), 'ACME_TOKEN=super-secret\n')

    agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.readiness).toBe('ok')
    expect(agent.credentials[0].presentKeys).toEqual(['ACME_TOKEN'])
    // The value is never read, so it cannot leak into the DTO.
    expect(JSON.stringify(agent)).not.toContain('super-secret')
  })

  it('does not count an empty .env value as a filled credential', () => {
    const dir = scaffold('alpha')
    const manifest = readManifest(manifestPath(dir))
    manifest.credentials = [
      { name: 'Acme API', type: 'api_token', env_prefix: 'ACME_', fields: ['token', 'team', 'org', 'zone'] }
    ]
    writeManifest(manifestPath(dir), manifest)

    writeFileSync(
      join(dir, 'credentials/.env'),
      'ACME_TOKEN=\nACME_TEAM=""\nexport ACME_ORG=\'\'\nACME_ZONE=  \n'
    )
    let agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.readiness).toBe('credentials_needed')
    expect(agent.credentials[0].presentKeys).toEqual([])

    // The last assignment wins, as in the kit's reader: emptied after a value is empty.
    writeFileSync(
      join(dir, 'credentials/.env'),
      'ACME_TOKEN=x\nACME_TOKEN=\nACME_TEAM=" "\nACME_ORG=\'o\'\nACME_ZONE=z # note\n'
    )
    agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.credentials[0].presentKeys).toEqual(['ACME_TEAM', 'ACME_ORG', 'ACME_ZONE'])
    expect(agent.readiness).toBe('credentials_needed')
  })

  it('refuses to operate a folder built against a newer contract major', () => {
    const dir = scaffold('alpha')
    const manifest = readManifest(manifestPath(dir))
    manifest.contract_version = '9.0.0'
    writeManifest(manifestPath(dir), manifest)

    const agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.readiness).toBe('contract_too_new')
    expect(agent.contractStatus).toBe('app_too_old')
  })

  it('reads the command catalog and localises each command', () => {
    const dir = scaffold('alpha')
    writeFileSync(
      join(dir, 'docs/CLI_COMMANDS.yaml'),
      [
        'commands:',
        '  - name: refresh',
        '    description: Refresh the status file',
        '    command: python scripts/update_status.py',
        ''
      ].join('\n')
    )

    // A scaffolded agent ships a pyproject.toml, so the contract's
    // local_command_runner rule turns the cloud-first command into a local one.
    let agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.commands).toEqual([
      {
        name: 'refresh',
        description: 'Refresh the status file',
        command: 'python scripts/update_status.py',
        localCommand: 'uv run scripts/update_status.py'
      }
    ])

    // Without one, the rule's condition fails and the command runs as written.
    rmSync(join(dir, 'pyproject.toml'))
    agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.commands[0].localCommand).toBe('python scripts/update_status.py')
  })

  it('is not runnable when a command entry cannot be read', () => {
    const dir = scaffold('alpha')
    writeFileSync(
      join(dir, 'docs/CLI_COMMANDS.yaml'),
      [
        'commands:',
        '  - name: refresh',
        '    description: Refresh the status file',
        // An unquoted `#` truncates the command — the exact construct the kit's
        // YAML reader reports rather than silently mis-parsing.
        '    command: python scripts/update_status.py --tag #1',
        ''
      ].join('\n')
    )

    const agent = scannerService.scanRoot(USER, root).agents[0]
    // The dropped command must not simply vanish into a shorter list.
    expect(agent.commands).toEqual([])
    expect(agent.readiness).toBe('invalid')
    expect(
      [...agent.validation.errors, ...agent.validation.warnings].some((f) =>
        f.code.includes('command')
      )
    ).toBe(true)
  })

  it('reads STATUS.md frontmatter into the list sub-line', () => {
    const dir = scaffold('alpha')
    writeFileSync(
      join(dir, 'app-data/storage/STATUS.md'),
      '---\nsummary: 4 invoices waiting\nstate: healthy\nupdated: 2026-09-02\n---\n\n# Detail\n'
    )

    const agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.status?.summary).toBe('4 invoices waiting')
    expect(agent.status?.state).toBe('healthy')
    expect(agent.status?.updatedAt).toBe('2026-09-02')
    expect(agent.status?.body).toContain('# Detail')
  })

  it('reads the timestamp key the contract\u2019s own update_status.py writes', () => {
    const dir = scaffold('alpha')
    // Byte-for-byte the shape `render_status()` emits — the contract's
    // `scripts/update_status.py` writes `status:`/`summary:`/`timestamp:`, and
    // `timestamp` was the one key `readStatus` did not accept, so every
    // scaffolded agent's status arrived with no time on it.
    writeFileSync(
      join(dir, 'app-data/storage/STATUS.md'),
      '---\nstatus: attention\nsummary: "3 invoices without a PO number"\ntimestamp: 2026-09-02T10:15:00Z\n---\n\nOptional detail.\n'
    )

    const agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.status?.updatedAt).toBe('2026-09-02T10:15:00Z')
    expect(agent.status?.state).toBe('attention')
    expect(agent.status?.summary).toBe('3 invoices without a PO number')
  })

  it('keeps the desktop-owned state out of the renderer’s reach', () => {
    const dir = scaffold('alpha')
    writeFileSync(
      join(dir, 'app-data/desktop.json'),
      JSON.stringify({
        localApiBaseUrl: 'http://127.0.0.1:4096',
        agentToken: 'tok_do_not_leak',
        sessions: { chat1: { sessionId: 's1', updatedAt: 1 } }
      })
    )

    const agent = scannerService.scanRoot(USER, root).agents[0]
    expect(agent.desktop).toEqual({
      localApiBaseUrl: 'http://127.0.0.1:4096',
      hasAgentToken: true,
      sessionCount: 1,
      lastStatusAt: null,
      claudeApproval: null, codexApproval: null, antigravityApproval: null, handovers: null, delegations: null, cloudDelegations: null
    })
    expect(JSON.stringify(agent)).not.toContain('tok_do_not_leak')
  })

  it('marks the second folder claiming an id as invalid, and indexes only the first', () => {
    const alpha = scaffold('alpha')
    const beta = scaffold('beta')
    const shared = readManifest(manifestPath(alpha)).id
    const betaManifest = readManifest(manifestPath(beta))
    betaManifest.id = shared
    writeManifest(manifestPath(beta), betaManifest)

    const result = scannerService.scanRoot(USER, root)
    expect(result.agents).toHaveLength(2)
    expect(result.agents[1].readiness).toBe('invalid')
    expect(result.agents[1].validation.errors[0].code).toBe('manifest.id.duplicate')
    expect(agentRepo.listFolder(USER)).toHaveLength(1)

    // The finding being *produced* is not enough. The two entries have to be
    // **distinguishable**: the list keys rows by `id` and selects by `id`, so a
    // shared id gives React a duplicate key and sends a click on the loser to
    // the winner's page — where the user then edits a different agent's files
    // than the one they clicked, with no indication. Assert the set of ids.
    const ids = result.agents.map((a) => a.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(result.agents[1].id).toBe(`folder:duplicate:${root.id}:beta`)
    // ...while still naming the identity they are fighting over, so the message
    // and the Publish path keep talking about the same thing.
    expect(result.agents[1].manifestId).toBe(shared)
    expect(result.agents[0].id).toBe(`folder:${shared}`)
    // The loser is not indexed, so `locate()` says `not_found` and the page
    // shows its "could not be read" state instead of opening someone else's.
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([`folder:${shared}`])
  })

  it('leaves the index untouched when the root is unreadable', () => {
    scaffold('alpha')
    scannerService.scanRoot(USER, root)
    expect(agentRepo.listFolder(USER)).toHaveLength(1)

    // An unmounted volume, or a folder the user moved.
    rmSync(join(workshop, 'Local'), { recursive: true, force: true })

    const result = scannerService.scanRoot(USER, root)
    expect(result.rootMissing).toBe(true)
    expect(result.pruned).toBe(0)
    // Critically: the row survives, so its chats and sessions do too.
    expect(agentRepo.listFolder(USER)).toHaveLength(1)
  })

  it('ignores the scaffolder’s staging directory', () => {
    mkdirSync(join(workshop, 'Local', '.alpha.scaffold-1-2'), { recursive: true })
    expect(scannerService.scanRoot(USER, root).agents).toEqual([])
  })
})

/**
 * The manifest metadata the chat surfaces read, end to end from real bytes.
 *
 * `remoteMetadata` was built for backend-synced agents and a folder row always
 * carried null, which left two things dead: the composer's `#` prompt list, and
 * the "Example tasks: …" clause of the description the orchestrator LLM sees
 * for the agent-as-tool. Both read `example_prompts` off that column and
 * nothing else.
 *
 * These go through the real scaffolder, the real manifest writer and the real
 * scanner rather than a hand-built fixture, because a fixture written from a
 * format's documentation rather than its emitter is how a defect survives —
 * this project has one that lasted from Phase 3 that way.
 */
describe('the manifest metadata a folder row carries', () => {
  it('carries the folder’s example prompts onto the row', () => {
    const dir = scaffold('alpha', 'Alpha')
    const manifest = readManifest(manifestPath(dir))
    manifest.example_prompts = ['dad-joke: tell me one', 'Summarise today']
    writeManifest(manifestPath(dir), manifest)

    scannerService.scanRoot(USER, root)

    expect(agentRepo.listFolder(USER)[0].remoteMetadata?.example_prompts).toEqual([
      'dad-joke: tell me one',
      'Summarise today'
    ])
  })

  it('follows an edit to them, which is a rescan and therefore an update', () => {
    // The trap this design exists to defeat: a rescan never inserts again, so a
    // write on the insert branch alone would leave the row's copy frozen at
    // whatever the folder said the first time it was seen.
    const dir = scaffold('alpha', 'Alpha')
    const manifest = readManifest(manifestPath(dir))
    manifest.example_prompts = ['first']
    writeManifest(manifestPath(dir), manifest)
    scannerService.scanRoot(USER, root)

    manifest.example_prompts = ['second', 'third']
    writeManifest(manifestPath(dir), manifest)
    scannerService.markAllRootsDirty()
    scannerService.scanRoot(USER, root)

    expect(agentRepo.listFolder(USER)[0].remoteMetadata?.example_prompts).toEqual([
      'second',
      'third'
    ])
  })

  it('drops junk an editor put in `example_prompts` before it reaches the row', () => {
    // Written as real bytes because that is the only way to show the guard is
    // reachable in production: `parseManifest` proves the file is a JSON object
    // and nothing more, and the scanner indexes a folder whose manifest is
    // invalid as long as its *identity* resolved. The validator does flag this
    // — but it flags it as a finding, and a finding does not stop the row being
    // written. Whatever survives here is joined into an LLM-facing description.
    const dir = scaffold('alpha', 'Alpha')
    const manifest = readManifest(manifestPath(dir))
    ;(manifest as Record<string, unknown>).example_prompts = [1, null, {}, '  ', 'the real one']
    writeManifest(manifestPath(dir), manifest)

    scannerService.scanRoot(USER, root)

    expect(agentRepo.listFolder(USER)[0].remoteMetadata?.example_prompts).toEqual(['the real one'])
  })

  it('leaves an empty list, not a null column, for a folder that lists none', () => {
    // A scaffolded manifest has no `example_prompts`. The row still gets an
    // object, so `#` and the tool description read an empty list rather than
    // stepping through a null the way they did before.
    scaffold('alpha', 'Alpha')
    scannerService.scanRoot(USER, root)

    const meta = agentRepo.listFolder(USER)[0].remoteMetadata
    expect(meta?.example_prompts).toEqual([])
    // No `cinna_mcp`: `A2AAsMcpProvider` builds a better tool from its own
    // fallbacks than a descriptor synthesized from the manifest blurb would,
    // and the remote write path omits the key in the same situation.
    expect(meta?.cinna_mcp).toBeUndefined()
  })
})

/**
 * External roots: a folder the user pointed at, walked for `AGENT.md`.
 *
 * The kit scan's hard-won rules — identity from a manifest, protecting an
 * unreadable folder from the prune, arbitrating an id collision — have no
 * counterpart here, because a bare agent's identity is derived from where it
 * sits. What has to hold instead is that the DTO is complete enough for every
 * surface that renders one, and that "removed from the list" outlives a rescan.
 */
describe('the launcher a folder row names', () => {
  function setEngine(dir: string, engine: string | null): void {
    const manifest = readManifest(manifestPath(dir))
    if (engine === null) delete manifest.runtime
    else manifest.runtime = { ...(manifest.runtime ?? {}), engine }
    writeManifest(manifestPath(dir), manifest)
  }
  /** The engine the row's driver launches — `driver_config.launcher`. */
  const launcherOf = (id: string): unknown =>
    agentRepo.getOwned(USER, id)?.driverConfig?.launcher ?? null

  it('is the engine the manifest names', () => {
    const dir = scaffold('alpha')
    setEngine(dir, 'claude')
    const [agent] = scannerService.scanRoot(USER, root).agents
    expect(launcherOf(agent.id)).toBe('claude')
  })

  it('is the default engine for a manifest that names none, and follows an edit', () => {
    const dir = scaffold('alpha')
    setEngine(dir, null)
    const [agent] = scannerService.scanRoot(USER, root).agents
    expect(launcherOf(agent.id)).toBe('opencode')

    setEngine(dir, 'claude')
    scannerService.scanRoot(USER, root)
    expect(launcherOf(agent.id)).toBe('claude')
  })

  it('is no answer at all for a folder whose manifest could not be read', async () => {
    // The rule itself, asked directly. Neither index writer reaches such a
    // folder today, so the scan below cannot fail when this breaks — a future
    // writer would, by reading the unread runtime as "the default engine".
    const { folderIndexLauncher } = await import('./scannerService')
    const dir = scaffold('alpha')
    writeFileSync(manifestPath(dir), '{ "name": "half a fi')
    const dto = scannerService.scanAgentFolder(dir, root)
    expect(dto.identity).toBe('unresolved')
    expect(folderIndexLauncher(dto)).toBeNull()
  })

  it('stays on Claude while the manifest is unparseable', () => {
    // A scan changes readiness, never identity: reading the missing runtime as
    // "the default engine" would send the next turn to the wrong runner.
    const dir = scaffold('alpha')
    setEngine(dir, 'claude')
    const [agent] = scannerService.scanRoot(USER, root).agents
    writeFileSync(manifestPath(dir), '{ "name": "half a fi')
    scannerService.scanRoot(USER, root)
    expect(launcherOf(agent.id)).toBe('claude')
  })

  it('is what a bare folder’s desktop state names', () => {
    const external = mkdtempSync(join(tmpdir(), 'cinna-external-driver-'))
    try {
      const dir = join(external, 'alpha')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'AGENT.md'), '# Alpha\n')
      desktopStateService.patch(dir, 'bare', { runtime: { engine: 'claude' } })
      const externalRoot = agentRootRepo.create(USER, {
        path: external,
        label: 'Support agents',
        kind: 'external'
      })
      const [agent] = scannerService.scanRoot(USER, externalRoot).agents
      expect(launcherOf(agent.id)).toBe('claude')
    } finally {
      rmSync(external, { recursive: true, force: true })
    }
  })
})

describe('whether a kit agent is still unbuilt', () => {
  it('is true for a fresh scaffold, whatever its prompts say', () => {
    const dir = scaffold('alpha')
    expect(scannerService.scanAgentFolder(dir, root).unbuilt).toBe(true)
    // The workflow prompt does not count: an AI-drafted one is still unbuilt.
    writeFileSync(join(dir, 'docs/WORKFLOW_PROMPT.md'), '# Alpha\n\nYou sort the inbox.\n')
    mkdirSync(join(dir, 'scripts/__pycache__'), { recursive: true })
    expect(scannerService.scanAgentFolder(dir, root).unbuilt).toBe(true)
  })

  it('is false once a script, a skill or a credential slot was added', () => {
    const script = scaffold('with-script')
    writeFileSync(join(script, 'scripts/fetch.py'), 'print(1)\n')
    expect(scannerService.scanAgentFolder(script, root).unbuilt).toBe(false)
    const skill = scaffold('with-skill')
    mkdirSync(join(skill, 'skills/triage'), { recursive: true })
    writeFileSync(join(skill, 'skills/triage/SKILL.md'), '---\nname: triage\ndescription: Sorts mail.\n---\nSort.\n')
    expect(scannerService.scanAgentFolder(skill, root).unbuilt).toBe(false)
    const slot = scaffold('with-slot')
    const manifest = readManifest(manifestPath(slot))
    manifest.credentials = [{ name: 'GMAIL_TOKEN', description: 'Gmail', required: true }] as never
    writeManifest(manifestPath(slot), manifest)
    expect(scannerService.scanAgentFolder(slot, root).unbuilt).toBe(false)
  })

  it('is false once its guided build was done, and the marker stays out of the folder', () => {
    const dir = scaffold('alpha')
    try {
      desktopStateService.markGuidedBuildDone(dir)
      expect(scannerService.scanAgentFolder(dir, root).unbuilt).toBe(false)
      expect(existsSync(join(dir, 'app-data/desktop.json'))).toBe(false)
    } finally {
      rmSync(`${desktopStatePath(dir, 'bare')}.guided-build`, { force: true })
    }
  })

  it('is false for a shared or catalog agent', () => {
    const dir = scaffold('alpha')
    desktopStateService.patch(dir, 'kit', { shared_remote: { kind: 'cinna', repo_id: 'r', clone_url: 'https://core.example/r.git' } })
    expect(scannerService.scanAgentFolder(dir, root).unbuilt).toBe(false)
  })
})

describe('external roots', () => {
  let external: string
  let externalRoot: Awaited<ReturnType<typeof agentRootRepo.create>>

  function bareAgent(relPath: string, body = '# Alpha\n\nDo alpha things.\n'): string {
    const dir = join(external, ...relPath.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'AGENT.md'), body)
    return dir
  }

  beforeEach(() => {
    external = mkdtempSync(join(tmpdir(), 'cinna-external-root-'))
    externalRoot = agentRootRepo.create(USER, {
      path: external,
      label: 'Support agents',
      kind: 'external'
    })
  })

  afterEach(() => {
    rmSync(external, { recursive: true, force: true })
  })

  it('indexes every AGENT.md folder it finds, two levels down', () => {
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')

    const result = scannerService.scanRoot(USER, externalRoot)

    expect(result.agents.map((a) => a.slug)).toEqual(['alpha', 'beta'])
    expect(result.indexed).toBe(2)
    for (const agent of result.agents) {
      expect(agent.kind).toBe('bare')
      expect(agent.identity).toBe('external')
      expect(agent.readiness).toBe('ok')
      // The fields every kit surface reads. A bare agent has none of them, and
      // they must be *empty* rather than absent — the agent page, the runtime
      // panel and the counterparty pickers all index into them.
      expect(agent.manifest).toEqual({})
      expect(agent.runtime).toBeNull()
      expect(agent.credentials).toEqual([])
      expect(agent.commands).toEqual([])
      expect(agent.publications).toEqual([])
    }
    // Indexed under a positional id, so two roots holding the same layout do
    // not collide and a rescan reproduces the same rows.
    expect(agentRepo.getOwned(USER, result.agents[0].id)).toBeDefined()
  })

  it('never routes a bare folder through the kit scan', () => {
    // Handed to `scanAgentFolder` a bare folder comes back as `unreadableAgent`
    // — "the manifest could not be read" — which is a plausible-looking wrong
    // answer, not a crash, and would reach the page, the watcher's re-index and
    // the engine's prompt assembly all three.
    bareAgent('alpha')
    const [agent] = scannerService.scanRoot(USER, externalRoot).agents
    expect(agent.identity).not.toBe('unresolved')
    expect(agent.validation.errors).toEqual([])
  })

  it('takes the name from AGENT.md, and the user’s own name over it', () => {
    const dir = bareAgent('alpha', '# Invoice Watcher\n\nBody.\n')
    expect(scannerService.scanRoot(USER, externalRoot).agents[0].name).toBe('Invoice Watcher')

    desktopStateService.patch(dir, 'bare', { displayName: 'My watcher' })
    scannerService.markRootDirty(externalRoot.id)
    expect(scannerService.scanRoot(USER, externalRoot).agents[0].name).toBe('My watcher')
  })

  it('drops an agent the user removed from the list, and puts it back', () => {
    // "Remove from the list" has to outlive a rescan or it means nothing: the
    // walk finds the folder every time.
    const dir = bareAgent('alpha')
    bareAgent('beta')
    expect(scannerService.scanRoot(USER, externalRoot).agents).toHaveLength(2)

    desktopStateService.patch(dir, 'bare', { hidden: true })
    scannerService.markRootDirty(externalRoot.id)
    const after = scannerService.scanRoot(USER, externalRoot)
    expect(after.agents.map((a) => a.slug)).toEqual(['beta'])
    expect(agentRepo.listFolder(USER).filter((r) => r.localRootId === externalRoot.id)).toHaveLength(1)

    desktopStateService.patch(dir, 'bare', { hidden: false })
    scannerService.markRootDirty(externalRoot.id)
    expect(scannerService.scanRoot(USER, externalRoot).agents).toHaveLength(2)
  })

  it('stops being an agent when AGENT.md has gone', () => {
    // The walk is what defines membership here — there is no manifest to lose
    // and no identity to protect — so a folder without `AGENT.md` is simply not
    // an agent, and its row is pruned like any other absent folder.
    const dir = bareAgent('alpha')
    rmSync(join(dir, 'AGENT.md'))
    scannerService.markRootDirty(externalRoot.id)
    expect(scannerService.scanRoot(USER, externalRoot).agents).toHaveLength(0)
  })

  it('indexes a folder whose only instructions are a CLAUDE.md, under that file', () => {
    // Mutation: read or stamp `AGENT.md` regardless of what the folder has, and
    // the agent reads as having no instructions while its editor has no stamp
    // to save against — every edit refused as "changed on disk".
    const dir = join(external, 'support')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'CLAUDE.md'), '# Support desk\n\nAnswer tickets.\n')

    const [agent] = scannerService.scanRoot(USER, externalRoot).agents

    expect(agent.kind).toBe('bare')
    expect(agent.instructionsFile).toBe('CLAUDE.md')
    expect(agent.name).toBe('Support desk')
    expect(agent.readiness).toBe('ok')
    expect(agent.validation.errors).toEqual([])
    expect(agent.stamps['CLAUDE.md']).toEqual(expect.objectContaining({ hash: expect.any(String) }))
    expect(Object.keys(agent.stamps)).not.toContain('AGENT.md')
  })

  it('keeps a registered root’s agents when an AGENTS.md appears at its top', () => {
    // The loss the walk's rule exists to prevent. Team repositories of
    // `local_agents/<x>/AGENT.md` very often carry a root `AGENTS.md`; read as
    // the one agent at `.`, the next rescan would index that and prune every
    // agent already adopted — and `a2a_sessions` cascades from their ids.
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    const before = scannerService.scanRoot(USER, externalRoot).agents.map((a) => a.id)
    expect(before).toHaveLength(2)

    writeFileSync(join(external, 'AGENTS.md'), '# Team agents\n\nHow we build these.\n')
    scannerService.markRootDirty(externalRoot.id)
    const after = scannerService.scanRoot(USER, externalRoot)

    expect(after.agents.map((a) => a.id)).toEqual(before)
    expect(after.pruned).toBe(0)
    for (const id of before) expect(agentRepo.getOwned(USER, id)).toBeDefined()
  })

  it('keeps a root adopted for its CLAUDE.md, and its chat, when an AGENT.md lands below it', () => {
    // A repository adopted as one agent by its `CLAUDE.md`; a `git pull` then
    // adds an example agent inside it. Mutation: stop passing the known-agent
    // filter to the walk, or drop its index half, and the rescan demotes `.` to
    // a container — `sub/x` is listed, the row is pruned and the session
    // cascades away.
    writeFileSync(join(external, 'CLAUDE.md'), '# Repo helper\n\nHelp with this repository.\n')
    const before = scannerService.scanRoot(USER, externalRoot)
    expect(before.agents.map((a) => a.path)).toEqual([external])
    const agentId = before.agents[0].id
    // Known by its row alone: nothing has written a state file for it.
    expect(existsSync(desktopStatePath(external, 'bare'))).toBe(false)

    holder.current!.raw
      .prepare('INSERT INTO chats (id, title, created_at, updated_at) VALUES (?,?,?,?)')
      .run('c1', 'chat', Date.now(), Date.now())
    holder.current!.raw
      .prepare(
        `INSERT INTO a2a_sessions (id, chat_id, agent_id, context_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?)`
      )
      .run('s1', 'c1', agentId, 'engine-session-1', Date.now(), Date.now())

    bareAgent('sub/x')
    scannerService.markRootDirty(externalRoot.id)
    const after = scannerService.scanRoot(USER, externalRoot)

    expect(after.agents.map((a) => a.id)).toEqual([agentId])
    expect(after.pruned).toBe(0)
    expect(agentRepo.getOwned(USER, agentId)).toBeDefined()
    expect(
      holder.current!.raw.prepare('SELECT context_id FROM a2a_sessions').all()
    ).toEqual([{ context_id: 'engine-session-1' }])
  })

  it('lists the AGENT.md agent below a hidden CLAUDE.md agent, and not the hidden one', () => {
    // A hidden state file is what `addAgentFolder` writes for every folder the
    // user unticks, and `removeRoot` leaves behind, so it says "declined", not
    // "an agent". Hiding already deleted the row, so letting the folder become
    // a plain one loses nothing. Mutation: count any state file as known, and
    // the rescan keeps `.` a hidden agent and `sub/x` is never listed.
    writeFileSync(join(external, 'CLAUDE.md'), '# Repo helper\n')
    scannerService.scanRoot(USER, externalRoot)
    desktopStateService.patch(external, 'bare', { hidden: true })
    scannerService.markRootDirty(externalRoot.id)
    expect(scannerService.scanRoot(USER, externalRoot).hiddenCount).toBe(1)
    const rowsOfRoot = (): (string | null)[] =>
      agentRepo
        .listFolder(USER)
        .filter((r) => r.localRootId === externalRoot.id)
        .map((r) => r.localPath)
    expect(rowsOfRoot()).toEqual([])

    const below = bareAgent('sub/x')
    scannerService.markRootDirty(externalRoot.id)
    const after = scannerService.scanRoot(USER, externalRoot)

    expect(after.agents.map((a) => a.path)).toEqual([below])
    expect(after.hiddenCount).toBe(0)
    expect(rowsOfRoot()).toEqual([below])
  })

  it('keeps a CLAUDE.md agent of a removed and re-added root when an AGENT.md lands below it', () => {
    // Removing the root dropped the row; the agent's state file (its name, its
    // sessions) outlives that and is what still says it was an agent. Mutation:
    // drop the state-file half of the known-agent filter, and the re-added
    // root's scan demotes `.` to a container and lists `sub/x` instead.
    writeFileSync(join(external, 'CLAUDE.md'), '# Repo helper\n')
    scannerService.scanRoot(USER, externalRoot)
    desktopStateService.patch(external, 'bare', { displayName: 'My helper' })
    agentRootRepo.delete(USER, externalRoot.id)

    bareAgent('sub/x')
    const readded = agentRootRepo.create(USER, {
      path: external,
      label: 'Support agents',
      kind: 'external'
    })
    expect(
      agentRepo.listFolder(USER).filter((r) => r.localRootId === readded.id)
    ).toEqual([])
    const after = scannerService.scanRoot(USER, readded)

    expect(after.agents.map((a) => [a.path, a.name])).toEqual([[external, 'My helper']])
    expect(after.hiddenCount).toBe(0)
  })

  it('keeps an indexed agent the capped walk did not reach, and still says it stopped', () => {
    // A root like `~/dev`: the cap counts folders in walk order, so an agent
    // adopted long ago can sit past it. Mutation: drop the past-cap backfill and
    // the capped rescan prunes `b` and `c`, taking their sessions with them.
    // `c` is indexed before the other two, so the index hands the kept rows back
    // as `c`, `b`. Mutation: append them in that order rather than in walk
    // order, and the capped list stops matching the uncapped one.
    const c = bareAgent('c')
    scannerService.scanRoot(USER, externalRoot)
    const a = bareAgent('a')
    const b = bareAgent('b')
    scannerService.markRootDirty(externalRoot.id)
    const uncapped = scannerService.scanRoot(USER, externalRoot).agents
    expect(uncapped.map((agent) => agent.path)).toEqual([a, b, c])
    const ids = uncapped.map((agent) => agent.id)

    walkCap.limit = 1
    scannerService.markRootDirty(externalRoot.id)
    const capped = scannerService.scanRoot(USER, externalRoot)

    expect(capped.truncated).toBe(true)
    expect(capped.agents.map((agent) => agent.path)).toEqual([a, b, c])
    expect(capped.pruned).toBe(0)
    for (const id of ids) expect(agentRepo.getOwned(USER, id)).toBeDefined()

    // Only while it is still an agent: past the cap, a folder that lost its
    // instructions is pruned exactly as it would be within it.
    rmSync(join(b, 'AGENT.md'))
    scannerService.markRootDirty(externalRoot.id)
    const lost = scannerService.scanRoot(USER, externalRoot)
    expect(lost.truncated).toBe(true)
    expect(lost.agents.map((agent) => agent.path)).toEqual([a, c])
    expect(agentRepo.getOwned(USER, ids[1])).toBeUndefined()
  })

  it('never reads a bare folder as unbuilt, even one with nothing in it', () => {
    // Guided first build is a kit-agent feature, and every surface reads
    // `unbuilt` alone. Mutation: compute it for bare folders too.
    const dir = bareAgent('empty-bare')
    expect(scannerService.scanBareAgentFolder(dir, externalRoot, 'empty-bare').unbuilt).toBe(false)
  })

  it('reads a folder whose AGENT.md vanished as invalid, never as a throw', () => {
    // Reached through the *page*, not the scan: `localAgentService.get` re-reads
    // one folder from its row, and between an assistant deleting the file and
    // the watcher's rescan that row still exists. The page must render a state.
    const dir = bareAgent('alpha')
    rmSync(join(dir, 'AGENT.md'))
    const dto = scannerService.scanBareAgentFolder(dir, externalRoot, 'alpha')
    expect(dto.readiness).toBe('invalid')
    expect(dto.instructionsFile).toBeNull()
    expect(dto.validation.errors.map((f) => f.code)).toEqual(['bare.prompt.missing'])
    // Every name it could have had, since it has none of them.
    expect(dto.readinessReason).toBe(
      'This folder has no AGENT.md, AGENTS.md or CLAUDE.md, so it has no instructions.'
    )
  })

  it('warns rather than erroring on an empty AGENT.md', () => {
    // Matching the kit path exactly: an error makes the folder `invalid`, and
    // an invalid folder is dropped from the engine config with nothing on
    // screen explaining it. `promptAssembly` has a stand-in for this instead.
    bareAgent('alpha', '   \n')
    const [agent] = scannerService.scanRoot(USER, externalRoot).agents
    expect(agent.readiness).toBe('ok')
    expect(agent.validation.warnings.map((f) => f.code)).toContain('bare.prompt.empty')
  })

  it('leaves the index untouched when the root is gone', () => {
    // The rule the kit scan keeps for an unmounted volume: writing an empty
    // index would prune every row and cascade their sessions away.
    bareAgent('alpha')
    scannerService.scanRoot(USER, externalRoot)
    const before = agentRepo.listFolder(USER).filter((r) => r.localRootId === externalRoot.id)
    expect(before).toHaveLength(1)

    rmSync(external, { recursive: true, force: true })
    scannerService.markRootDirty(externalRoot.id)
    const result = scannerService.scanRoot(USER, externalRoot)
    expect(result.rootMissing).toBe(true)
    expect(agentRepo.listFolder(USER).filter((r) => r.localRootId === externalRoot.id)).toHaveLength(1)
  })

  it('carries the counts the settings row needs, so nothing walks the tree twice', () => {
    // `list()` serves agents from this cache because re-walking every folder on
    // every call blocked the main thread, and the renderer refetches on every
    // watcher push. The settings row counting independently put that walk right
    // back — plus one state read per agent — and gave the same question two
    // answers that could drift apart.
    const alpha = bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    desktopStateService.patch(alpha, 'bare', { hidden: true })

    const scan = scannerService.scanRoot(USER, externalRoot)
    expect(scan.agents).toHaveLength(1)
    expect(scan.hiddenCount).toBe(1)
    expect(scan.truncated).toBe(false)

    // And the cache hands them back without walking again.
    const cached = scannerService.cachedScan(externalRoot.id, externalRoot.path)
    expect(cached?.hiddenCount).toBe(1)
    expect(cached?.agents).toHaveLength(1)
  })

  it('offers no cached scan for a root it has not walked, or one that moved', () => {
    // The fallback path has to be reachable, and it must not be reached by a
    // stale answer: a root repointed at a new path is a different question.
    expect(scannerService.cachedScan(externalRoot.id, externalRoot.path)).toBeNull()
    scannerService.scanRoot(USER, externalRoot)
    expect(scannerService.cachedScan(externalRoot.id, externalRoot.path)).not.toBeNull()
    expect(scannerService.cachedScan(externalRoot.id, '/somewhere/else')).toBeNull()
  })

  it('rebuilds identically from an empty index', () => {
    // Invariant 1 for bare agents: the row is a cache. Dropping every row and
    // rescanning must reproduce exactly what was there before.
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    const first = scannerService.scanRoot(USER, externalRoot).agents.map((a) => a.id)

    agentRepo.pruneFolderIndexForRoot(USER, externalRoot.id)
    scannerService.markRootDirty(externalRoot.id)
    expect(scannerService.scanRoot(USER, externalRoot).agents.map((a) => a.id)).toEqual(first)
  })
})


it('matches attached credentials by service and type without spurious env overlap', () => {
  const dir = scaffold('slack-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'Slack', type: 'api_token', env_prefix: 'SLACK_', fields: ['token', 'team'] }]
  writeManifest(manifestPath(dir), manifest)
  writeFileSync(join(dir, 'credentials/.env'), 'SLACK_TEAM=fixture-team\n')
  const attached = { name: 'GitHub', type: 'api_token', serviceUri: 'github', state: 'ready' } as never
  installCredentialReadiness(() => [attached])
  let slot = scannerService.scanRoot(USER, root).agents[0].credentials[0]
  expect(slot.satisfied).toBe(false); expect(slot.overlappingKeys).toEqual([])
  installCredentialReadiness(() => [{ ...attached as object, name: 'Slack' } as never])
  slot = scannerService.scanRoot(USER, root).agents[0].credentials[0]
  expect(slot.satisfied).toBe(true); expect(slot.overlappingKeys).toEqual(['SLACK_TEAM'])
  manifest.credentials[0].service_uri = 'slack-workspace'
  writeManifest(manifestPath(dir), manifest)
  slot = scannerService.scanRoot(USER, root).agents[0].credentials[0]
  expect(slot.satisfied).toBe(false)
  installCredentialReadiness(() => [{ ...attached as object, serviceUri: 'slack-workspace' } as never])
  expect(scannerService.scanRoot(USER, root).agents[0].credentials[0].satisfied).toBe(true)
})

it('fills a slot that declares no .env names with a ready attachment, and names the one it judged', () => {
  const dir = scaffold('keyless-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'acme', type: 'api_token', service_uri: 'acme-api' }, { name: 'extra', type: 'api_token', optional: true }]
  writeManifest(manifestPath(dir), manifest)
  installCredentialReadiness(() => [])
  let agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials.map((c) => [c.name, c.satisfied])).toEqual([['acme', false], ['extra', true]])
  expect(agent.readiness).toBe('credentials_needed')
  expect(agent.credentials[0]).toMatchObject({ serviceUri: 'acme-api', expectedKeys: [], attachment: null })
  // With no fields, any set name under the derived prefix (`ACME_`) fills it too.
  writeFileSync(join(dir, 'credentials/.env'), 'ACME_ANYTHING=v\n')
  expect(scannerService.scanRoot(USER, root).agents[0].credentials[0]).toMatchObject({ envPrefix: 'ACME_', presentKeys: ['ACME_ANYTHING'], satisfied: true })
  writeFileSync(join(dir, 'credentials/.env'), '')

  const record = { id: 'row-1', name: 'Acme', type: 'api_token', serviceUri: 'acme-api', state: 'local_use_not_allowed' } as never
  installCredentialReadiness(() => [record])
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0]).toMatchObject({ satisfied: false, attachment: { credentialId: 'row-1', state: 'local_use_not_allowed' } })

  installCredentialReadiness(() => [record, { ...(record as object), id: 'row-2', state: 'ready' } as never])
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0]).toMatchObject({ satisfied: true, attachment: { credentialId: 'row-2', state: 'ready' } })
  expect(agent.readiness).toBe('ok')
  installCredentialReadiness(() => [])
})

it('a slot whose record another build sealed: unsatisfied, never named missing, its own reason after a genuinely missing slot', () => {
  const dir = scaffold('other-build-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'acme', type: 'api_token', service_uri: 'acme-api' }, { name: 'beta', type: 'api_token', service_uri: 'beta-api' }]
  writeManifest(manifestPath(dir), manifest)
  const sealed = { id: 'row-sealed', name: 'Acme', type: 'api_token', serviceUri: 'acme-api', state: 'sealed_other_build' } as never
  const ready = { id: 'row-beta', name: 'Beta', type: 'api_token', serviceUri: 'beta-api', state: 'ready' } as never
  installCredentialReadiness(() => [sealed, ready])
  let agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0]).toMatchObject({ satisfied: false, attachment: { credentialId: 'row-sealed', state: 'sealed_other_build' } })
  expect(agent.readiness).toBe('credentials_needed')
  expect(agent.readinessReason).toBe('acme — sealed by another build of Cinna; enter it again to use it here.')
  // Main names the build that sealed it: the reason names it too.
  installCredentialReadiness(() => [{ ...(sealed as object), sealedBy: 'dev' } as never, ready])
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0].attachment).toMatchObject({ state: 'sealed_other_build', sealedBy: 'dev' })
  expect(agent.readinessReason).toBe('acme — sealed by a development build of Cinna; enter it again to use it here.')
  // A slot that was never set comes first, and only it is asked for.
  installCredentialReadiness(() => [sealed])
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.readinessReason).toBe('Add the credentials for beta by attaching them or configuring credentials/.env.')
  installCredentialReadiness(() => [])
})

it('holds a slot an unavailable account fills: unsatisfied, not missing, with its own reason; .env and live records still decide', () => {
  const dir = scaffold('held-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'acme', type: 'api_token', service_uri: 'acme-api', env_prefix: 'ACME_', fields: ['token'] }, { name: 'beta', type: 'api_token', service_uri: 'beta-api' }]
  writeManifest(manifestPath(dir), manifest)
  const held = { id: 'row-held', name: 'Acme', type: 'api_token', serviceUri: 'acme-api', state: 'account_unavailable' } as never
  const ready = { id: 'row-beta', name: 'Beta', type: 'api_token', serviceUri: 'beta-api', state: 'ready' } as never
  installCredentialReadiness(() => [held, ready])
  let agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0]).toMatchObject({ satisfied: false, attachment: { credentialId: 'row-held', state: 'account_unavailable' }, overlappingKeys: [] })
  expect(agent.readiness).toBe('credentials_needed')
  // Not the "Add the credentials for …" sentence: attaching another would duplicate it.
  expect(agent.readinessReason).toBe('A credential this agent uses comes from a Cinna account that isn’t available right now.')
  // A genuinely missing slot keeps the old reason, naming only itself.
  installCredentialReadiness(() => [held])
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.readinessReason).toBe('Add the credentials for beta by attaching them or configuring credentials/.env.')
  // A locked agent's values live in Cinna, so its reason does not name `.env` (R3-9).
  desktopStateService.setCredentialsLock(dir, { lockAfterMs: 300_000 })
  scannerService.markRootDirty(root.id)
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.readinessReason).toBe('Add the credentials for beta by attaching them or configuring agent’s credentials.')
  desktopStateService.setCredentialsLock(dir, null)
  scannerService.markRootDirty(root.id)
  // `.env` fills it: the unavailable record decides nothing.
  installCredentialReadiness(() => [held, ready])
  writeFileSync(join(dir, 'credentials/.env'), 'ACME_TOKEN=x\n')
  agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0]).toMatchObject({ satisfied: true, attachment: null })
  expect(agent.readiness).toBe('ok')
  writeFileSync(join(dir, 'credentials/.env'), '')
  // A live attachment of the slot is judged first.
  installCredentialReadiness(() => [held, ready, { ...(held as object), id: 'row-live', state: 'expired' } as never])
  expect(scannerService.scanRoot(USER, root).agents[0].credentials[0]).toMatchObject({ satisfied: false, attachment: { credentialId: 'row-live', state: 'expired' } })
  installCredentialReadiness(() => [])
})

it('picks a slot’s match tier over live records first: a held record named like the slot never hides a live one by Service URI', () => {
  const dir = scaffold('tiered-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'acme', type: 'api_token' }]
  writeManifest(manifestPath(dir), manifest)
  const heldByName = { id: 'row-held', name: 'acme', type: 'api_token', serviceUri: null, state: 'account_unavailable' } as never
  const liveByUri = { id: 'row-live', name: 'Acme API', type: 'api_token', serviceUri: 'acme', state: 'ready' } as never
  installCredentialReadiness(() => [heldByName, liveByUri])
  const agent = scannerService.scanRoot(USER, root).agents[0]
  expect(agent.credentials[0]).toMatchObject({ satisfied: true, attachment: { credentialId: 'row-live', state: 'ready' } })
  expect(agent.readiness).toBe('ok')
  // Alone, the held one still holds the slot by its tier.
  installCredentialReadiness(() => [heldByName])
  expect(scannerService.scanRoot(USER, root).agents[0].credentials[0]).toMatchObject({ satisfied: false, attachment: { credentialId: 'row-held', state: 'account_unavailable' } })
  installCredentialReadiness(() => [])
})

it('reads a slot with no env_prefix under the prefix the kit derives from its name', () => {
  const dir = scaffold('derived-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'Vendor Portal', type: 'api_token', fields: ['token'] }]
  writeManifest(manifestPath(dir), manifest)
  installCredentialReadiness(() => [])
  let [slot] = scannerService.scanRoot(USER, root).agents[0].credentials
  expect(slot).toMatchObject({ envPrefix: 'VENDOR_PORTAL_', expectedKeys: ['VENDOR_PORTAL_TOKEN'], satisfied: false })
  writeFileSync(join(dir, 'credentials/.env'), 'VENDOR_PORTAL_TOKEN=x\n')
  ;[slot] = scannerService.scanRoot(USER, root).agents[0].credentials
  expect(slot).toMatchObject({ presentKeys: ['VENDOR_PORTAL_TOKEN'], satisfied: true })
  expect(scannerService.scanRoot(USER, root).agents[0].readiness).toBe('ok')
})

it('expects only the token of an api_token slot that also declares its header type and template', () => {
  const dir = scaffold('bearer-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [
    { name: 'Acme', type: 'api_token', env_prefix: 'ACME_', fields: ['api_token_type', 'api_token_template', 'api_token'] },
    { name: 'Only Shape', type: 'api_token', env_prefix: 'SHAPE_', fields: ['api_token_template'] }
  ]
  writeManifest(manifestPath(dir), manifest)
  installCredentialReadiness(() => [])
  const scan = () => scannerService.scanRoot(USER, root).agents[0].credentials
  expect(scan()[0]).toMatchObject({ expectedKeys: ['ACME_API_TOKEN'], satisfied: false })
  // A slot naming only the header shape still needs the token itself.
  expect(scan()[1]).toMatchObject({ expectedKeys: ['SHAPE_API_TOKEN'], satisfied: false })
  writeFileSync(join(dir, 'credentials/.env'), 'ACME_API_TOKEN=x\nSHAPE_API_TOKEN=y\n')
  expect(scan()[0]).toMatchObject({ presentKeys: ['ACME_API_TOKEN'], satisfied: true })
  expect(scan()[1]).toMatchObject({ presentKeys: ['SHAPE_API_TOKEN'], satisfied: true })
})

it('an optional declared param set in .env never stands in for the token, and never blocks it', () => {
  const dir = scaffold('optional-param-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'Vendor', type: 'api_token', env_prefix: 'VENDOR_', fields: ['api_token'], declared_fields: [{ key: 'site', required: false }] }]
  writeManifest(manifestPath(dir), manifest)
  installCredentialReadiness(() => [])
  const scan = () => scannerService.scanRoot(USER, root).agents[0].credentials[0]
  writeFileSync(join(dir, 'credentials/.env'), 'VENDOR_PARAM_SITE=eu\n')
  expect(scan()).toMatchObject({ presentKeys: ['VENDOR_PARAM_SITE'], satisfied: false })
  expect(envSlotFilled(scan())).toBe(false)
  writeFileSync(join(dir, 'credentials/.env'), 'VENDOR_API_TOKEN=x\nVENDOR_PARAM_SITE=eu\n')
  expect(scan()).toMatchObject({ presentKeys: ['VENDOR_API_TOKEN', 'VENDOR_PARAM_SITE'], satisfied: true })
  expect(envSlotFilled(scan())).toBe(true)
  expect(ownSlotFilled(scan())).toBe(true)
  expect(envSlotFilled({ expectedKeys: [], presentKeys: ['A'] })).toBe(true)
  expect(envSlotFilled({ expectedKeys: [], presentKeys: [] })).toBe(false)
})

it('an api_token slot with declared fields expects the token and each required PARAM_<KEY>, and carries its auth and fields', () => {
  const dir = scaffold('declared-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [
    { name: 'Jira', type: 'api_token', env_prefix: 'JIRA_', auth: { scheme: 'basic', username: '{param.email}' },
      declared_fields: [{ key: 'email', label: 'Account email' }, { key: 'site', required: false }, { key: 'Bad Key' }] },
    { name: 'Shape', type: 'api_token', env_prefix: 'SHAPE_', fields: ['api_token', 'basic_username', 'query_param_name'], auth: { scheme: 'digest' } }
  ]
  writeManifest(manifestPath(dir), manifest)
  installCredentialReadiness(() => [])
  const scan = () => scannerService.scanRoot(USER, root).agents[0].credentials
  expect(scan()[0]).toMatchObject({ expectedKeys: ['JIRA_API_TOKEN', 'JIRA_PARAM_EMAIL'], satisfied: false, apiToken: { auth: { scheme: 'basic', username: '{param.email}' },
    declaredFields: [{ key: 'email', label: 'Account email', required: true, secret: false }, { key: 'site', label: 'site', required: false, secret: false }] } })
  // A scheme's input is the slot's shape, never expected; an unknown scheme is no auth.
  expect(scan()[1]).toMatchObject({ expectedKeys: ['SHAPE_API_TOKEN'] })
  expect(scan()[1]).not.toHaveProperty('apiToken')
  writeFileSync(join(dir, 'credentials/.env'), 'JIRA_API_TOKEN=x\n')
  expect(scan()[0]).toMatchObject({ presentKeys: ['JIRA_API_TOKEN'], satisfied: false })
  writeFileSync(join(dir, 'credentials/.env'), 'JIRA_API_TOKEN=x\nJIRA_PARAM_EMAIL=me@org.com\n')
  expect(scan()[0]).toMatchObject({ presentKeys: ['JIRA_API_TOKEN', 'JIRA_PARAM_EMAIL'], satisfied: true })
  // An optional declared field set in .env shows as present, without becoming expected.
  writeFileSync(join(dir, 'credentials/.env'), 'JIRA_API_TOKEN=x\nJIRA_PARAM_EMAIL=me@org.com\nJIRA_PARAM_SITE=eu\n')
  expect(scan()[0]).toMatchObject({ expectedKeys: ['JIRA_API_TOKEN', 'JIRA_PARAM_EMAIL'], presentKeys: ['JIRA_API_TOKEN', 'JIRA_PARAM_EMAIL', 'JIRA_PARAM_SITE'], satisfied: true })
  writeFileSync(join(dir, 'credentials/.env'), 'JIRA_API_TOKEN=x\nJIRA_PARAM_SITE=eu\n')
  expect(scan()[0]).toMatchObject({ presentKeys: ['JIRA_API_TOKEN', 'JIRA_PARAM_SITE'], satisfied: false })
})

it('fills a slot with a prefix and no fields by any set name under the full prefix, as the kit does', () => {
  const dir = scaffold('fieldless-agent')
  const manifest = readManifest(manifestPath(dir))
  manifest.credentials = [{ name: 'Weather', type: 'api_token', env_prefix: 'WEATHER_' }]
  writeManifest(manifestPath(dir), manifest)
  installCredentialReadiness(() => [])
  const scan = () => scannerService.scanRoot(USER, root).agents[0].credentials[0]
  // The prefix without its `_` is not under it, and an empty value counts for nothing.
  writeFileSync(join(dir, 'credentials/.env'), 'WEATHER=x\nWEATHER_TOKEN=\nWEATHERX_KEY=y\n')
  expect(scan()).toMatchObject({ expectedKeys: [], presentKeys: [], satisfied: false })
  writeFileSync(join(dir, 'credentials/.env'), 'WEATHER_TOKEN=\nWEATHER_ZONE=eu\nWEATHER_API_KEY="k"\n')
  expect(scan()).toMatchObject({ envPrefix: 'WEATHER_', expectedKeys: [], presentKeys: ['WEATHER_API_KEY', 'WEATHER_ZONE'], satisfied: true })
})

it('counts the .env names the kit reader fills, on a file only Python splits and strips this way', () => {
  const dir = mkdtempSync(join(tmpdir(), 'env-keys-'))
  try {
    mkdirSync(join(dir, 'credentials')); mkdirSync(join(dir, 'scripts'))
    const text = [
      '\x1fLEAD=1', 'A=x\x1cB=y', 'C=\x1f\x85', 'D=﻿', '  export   E = "e" ', 'export\tF=f', 'G="" ', '# H=h',
      'I=\x1e', 'my key = v', 'J=1\rJ=', 'K=　k　'
    ].join('\n') + '\n'
    writeFileSync(join(dir, 'credentials/.env'), text, 'utf8')
    const script = join(repoRoot, 'resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py')
    writeFileSync(join(dir, 'scripts/cinna_credentials.py'), readFileSync(script))
    const code = `import sys, json; sys.path.insert(0, ${JSON.stringify(join(dir, 'scripts'))})\nfrom cinna_credentials import _parse_env_file, LOCAL_ENV\nsys.stdout.write(json.dumps(sorted(k for k, v in _parse_env_file(LOCAL_ENV).items() if v != '')))`
    const kit = JSON.parse(execFileSync('python3', ['-I', '-c', code], { encoding: 'utf8' }))
    expect([...readEnvKeys(dir)].sort()).toEqual(kit)
    expect(kit).toEqual(['A', 'B', 'D', 'E', 'LEAD', 'export\tF', 'K', 'my key'].sort())
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('projects the sibling publication ledger with legacy fallback and no manifest mutation', () => {
  const dir = scaffold('published-agent')
  const manifest = readManifest(manifestPath(dir))
  const legacy = { platform_url: 'https://legacy.test', agent_id: 'old' }
  manifest.publications = [legacy]
  writeManifest(manifestPath(dir), manifest)
  const before = readFileSync(manifestPath(dir), 'utf8')
  expect(scannerService.scanRoot(USER, root).agents[0].publications).toEqual([legacy])
  const latest = { platform_url: 'https://current.test', agent_id: 'new', content_hash: 'fixture' }
  writeFileSync(join(dir, 'publications.json'), JSON.stringify({ publications: [latest] }))
  expect(scannerService.scanRoot(USER, root).agents[0].publications).toEqual([latest])
  writeFileSync(join(dir, 'publications.json'), JSON.stringify({ publications: [] }))
  expect(scannerService.scanRoot(USER, root).agents[0].publications).toEqual([])
  expect(readFileSync(manifestPath(dir), 'utf8')).toBe(before)
})
