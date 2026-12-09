vi.mock('../../host/runtimeHost', async () => {
  const { createDesktopHost } = await import('../../host/desktop/runtimeHost')
  return { runtimeHost: createDesktopHost() }
})
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestDatabase, type TestDatabase } from '../../db/testSupport/nodeSqlite'

/**
 * The write path: Invariant 3 in both halves.
 *
 * A save must be refused while a turn holds the agent, and refused when the
 * file changed since the editor read it. Both are tested against real files —
 * the stamp guard is only meaningful over a real mtime.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

const holder = vi.hoisted(() => ({ current: null as TestDatabase | null }))
/** `shell.trashItem`, replaced per test — the default fake is set in `delete`. */
const trash = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>())
/** `shell.openPath` — '' is Electron's "it opened"; a message is a failure. */
const openPath = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>(async () => ''))
/** `shell.showItemInFolder` — the fallback the credentials click must not need. */
const reveal = vi.hoisted(() => vi.fn<(path: string) => void>())
/** `app.getPath('userData')`, set by the tests that need one. */
const userData = vi.hoisted(() => ({ path: '' }))
/** Set to make the next stamped manifest write throw — the rename's rollback test. */
const failNextManifestWrite = vi.hoisted(() => ({ on: false, occupy: null as string | null }))
vi.mock('../../kit/manifestIo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../kit/manifestIo')>()
  const fs = await import('node:fs')
  return {
    ...actual,
    writeIfUnchanged: (...args: Parameters<typeof actual.writeIfUnchanged>) => {
      if (failNextManifestWrite.on) {
        failNextManifestWrite.on = false
        // Something takes the old folder's place, so the move back fails too.
        const occupy = failNextManifestWrite.occupy
        failNextManifestWrite.occupy = null
        if (occupy) {
          fs.mkdirSync(occupy, { recursive: true })
          fs.writeFileSync(`${occupy}/squatter.txt`, 'here\n')
        }
        throw new Error('disk full')
      }
      return actual.writeIfUnchanged(...args)
    }
  }
})

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => repoRoot,
    getVersion: () => '0.0.0-test',
    // Unset, it throws as the mock without it did: a relative '' would land files in the repo.
    getPath: () => { if (!userData.path) throw new Error('no userData in this test'); return userData.path },
    on: () => undefined
  },
  shell: { showItemInFolder: reveal, trashItem: trash, openPath },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
}))
vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../../index', () => ({ getMainWindow: () => null }))
/** Credentials Lock: what turning it on or off queued (the materialization itself is the service's test). */
const lockChanged = vi.hoisted(() => vi.fn<(id: string) => void>())
vi.mock('../serviceCredentials/service', () => ({ serviceCredentialService: { credentialsLockChanged: lockChanged, hasSealedAttached: () => false } }))
/** Credentials Lock round 2: Finish setup of a locked agent writes into the lock (its own test is autoProtect's). */
const saveSetupValues = vi.hoisted(() => vi.fn(async (_id: string, _path: string, _values: Record<string, string>): Promise<'saved' | 'lock_off'> => 'saved'))
vi.mock('../credentialsLock/autoProtect', () => ({ autoProtect: { saveSetupValues, schedule: () => {}, lockTurnedOn: () => {} } }))
/** Credentials Lock presence: answered by the test, every reason recorded. */
const presence = vi.hoisted(() => ({ answer: true, reasons: [] as string[] }))
vi.mock('../credentialsLock/credentialsLockService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../credentialsLock/credentialsLockService')>()
  return { ...actual, credentialsLockService: { ...actual.credentialsLockService,
    confirm: async (_agentId: string, ask: { reason: string }) => { presence.reasons.push(ask.reason); return presence.answer } } }
})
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

const { agentRepo } = await import('../../db/agents')
const { agentRootRepo } = await import('../../db/agentRoots')
const { appSettingsRepo } = await import('../../db/appSettings')
const { clearContractCache } = await import('../../kit/contractStore')
const { manifestPath, readManifest } = await import('../../kit/manifestIo')
const { scaffoldService } = await import('./scaffoldService')
const { markAllRootsDirty, scannerService } = await import('./scannerService')
const { desktopStatePath, desktopStateService } = await import('./desktopStateService')
const { installFolderMovedListener, localAgentService } = await import('./localAgentService')
const { sharingService } = await import('./sharingService')
const { gitService } = await import('./gitService')
const { turnLock } = await import('./turnLock')
const { catalogLocalInstalls } = await import('../catalogLocalInstalls')
const { isBlockedWriteError, isStaleWriteError } = await import('../../../shared/localAgents')
const { LocalAgentError } = await import('../../errors')
const { jobsRepo, jobAgentRepo } = await import('../../db/jobs')
const { agentSessionRepo } = await import('../../db/agents')
const { chatRepo } = await import('../../db/chats')
const { rebuildJobManifest } = await import('../../sync/manifest')
const { buildResolveIndex, manifestNeedsSetup } = await import('../../sync/resolvers')

const USER = '__default__'
const WORKFLOW = 'docs/WORKFLOW_PROMPT.md'
const MANIFEST = 'cinna-agent.json'

let workshop: string
let agentDir: string
let agentId: string

beforeEach(() => {
  holder.current = createTestDatabase()
  clearContractCache()
  scannerService.markAllRootsDirty()
  turnLock.releaseAll()
  // One level below a private parent: the overlap test picks `dirname(workshop)`,
  // and the picker scans what it is given — never the whole system temp dir.
  workshop = join(mkdtempSync(join(tmpdir(), 'cinna-write-')), 'workshop')
  mkdirSync(workshop)
  // Point the agents home at the temp workshop *before* anything calls
  // `ensureHome`, which would otherwise resolve the real `~/CinnaAgents`
  // and create it. A test must never write outside its temp directory.
  appSettingsRepo.set('localAgentsHome', workshop)
  scaffoldService.installRootTemplates(workshop)
  const root = agentRootRepo.create(USER, { path: workshop, label: 'Agents', isDefault: true })
  agentDir = scaffoldService.scaffoldAgent({
    rootPath: workshop,
    slug: 'alpha',
    name: 'Alpha',
    description: 'Watches the alpha feed.'
  }).agentDir
  agentId = scannerService.scanRoot(USER, root).agents[0].id
})

afterEach(() => {
  turnLock.releaseAll()
  holder.current?.close()
  holder.current = null
  clearContractCache()
  rmSync(dirname(workshop), { recursive: true, force: true })
})

function currentAgent() {
  return localAgentService.get(USER, agentId)
}

/** Age a file so a later write produces a different mtime on any filesystem. */
function ageFile(path: string): void {
  const past = new Date(Date.now() - 60_000)
  utimesSync(path, past, past)
}

describe('updateField', () => {
  it('writes a manifest field back to the folder', () => {
    const agent = currentAgent()
    const updated = localAgentService.updateField(USER, {
      agentId,
      update: { field: 'description', value: 'Now watches the beta feed.' },
      expectedStamp: agent.stamps[MANIFEST]!
    })

    expect(updated.description).toBe('Now watches the beta feed.')
    expect(readManifest(manifestPath(agentDir)).description).toBe('Now watches the beta feed.')
  })

  it('preserves unknown manifest keys across a write', () => {
    const raw = JSON.parse(readFileSync(manifestPath(agentDir), 'utf8'))
    raw.some_future_key = { written_by: 'cinna-core' }
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(raw, null, 2)}\n`)

    const agent = currentAgent()
    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'name', value: 'Renamed' },
      expectedStamp: agent.stamps[MANIFEST]!
    })

    const after = readManifest(manifestPath(agentDir))
    expect(after.name).toBe('Renamed')
    expect(after.some_future_key).toEqual({ written_by: 'cinna-core' })
  })

  it('writes a prompt document', () => {
    const agent = currentAgent()
    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'prompt', prompt: 'workflow', value: '# New workflow\n' },
      expectedStamp: agent.stamps[WORKFLOW]!
    })
    expect(readFileSync(join(agentDir, WORKFLOW), 'utf8')).toBe('# New workflow\n')
  })

  it('refuses a manifest that changed underneath', () => {
    const agent = currentAgent()
    const stale = agent.stamps[MANIFEST]!

    // Someone else writes the file while the editor is open.
    const manifest = readManifest(manifestPath(agentDir))
    manifest.description = 'edited by an assistant'
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'description', value: 'edited in the app' },
        expectedStamp: stale
      })
    ).toThrow(/changed on disk/i)

    // The other party's edit survives untouched.
    expect(readManifest(manifestPath(agentDir)).description).toBe('edited by an assistant')
  })

  it('refuses a prompt document that changed underneath', () => {
    const agent = currentAgent()
    const stale = agent.stamps[WORKFLOW]!
    const path = join(agentDir, WORKFLOW)
    writeFileSync(path, 'rewritten by an assistant\n')

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'prompt', prompt: 'workflow', value: 'rewritten in the app\n' },
        expectedStamp: stale
      })
    ).toThrow(/changed on disk/i)
    expect(readFileSync(path, 'utf8')).toBe('rewritten by an assistant\n')
  })

  /**
   * The silent-clobber case, on the files it matters most for. A second writer
   * replaces a prompt document at **equal size** with the **original
   * timestamps** — `cp -p`, `rsync -t`, `git checkout`, `unzip`, a backup
   * restore. Metadata says "unchanged"; only the content hash knows better.
   */
  it('refuses a same-size, same-mtime rewrite of a prompt document', () => {
    const path = join(agentDir, WORKFLOW)
    writeFileSync(path, 'AAAAAAAAAA\n')
    const stale = currentAgent().stamps[WORKFLOW]!
    const before = statSync(path)

    // Byte-for-byte the same length, timestamps put back exactly.
    writeFileSync(path, 'BBBBBBBBBB\n')
    utimesSync(path, before.atime, before.mtime)
    expect(statSync(path).size).toBe(stale.size)

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'prompt', prompt: 'workflow', value: 'CCCCCCCCCC\n' },
        expectedStamp: stale
      })
    ).toThrow(/changed on disk/i)

    // The other writer's content is intact — nothing was destroyed silently.
    expect(readFileSync(path, 'utf8')).toBe('BBBBBBBBBB\n')
  })

  /**
   * The deterministic companion to the case above. On APFS `utimes` lands a
   * fraction of a microsecond off, so the metadata pre-check can fire by luck
   * and mask a hash that is not actually consulted. Handing the write a stamp
   * carrying the file's *current* metadata but an *earlier* hash removes the
   * luck: this can only pass if the hash is the authority.
   */
  it('refuses when only the hash differs, whatever the metadata says', () => {
    const path = join(agentDir, WORKFLOW)
    writeFileSync(path, 'the assistant wrote this\n')
    const current = currentAgent().stamps[WORKFLOW]!

    const forged = { ...current, hash: 'f'.repeat(64) }
    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'prompt', prompt: 'workflow', value: 'clobbered\n' },
        expectedStamp: forged
      })
    ).toThrow(/changed on disk/i)
    expect(readFileSync(path, 'utf8')).toBe('the assistant wrote this\n')
  })

  /** The same guarantee on the manifest, through Phase 1's `writeIfUnchanged`. */
  it('refuses a same-size, same-mtime rewrite of the manifest', () => {
    const path = manifestPath(agentDir)
    const stale = currentAgent().stamps[MANIFEST]!
    const before = statSync(path)

    const manifest = readManifest(path)
    // `description` is 'Watches the alpha feed.' — same length, different bytes.
    manifest.description = 'Watches the omega feed.'
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
    utimesSync(path, before.atime, before.mtime)
    expect(statSync(path).size).toBe(stale.size)

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'description', value: 'clobbered' },
        expectedStamp: stale
      })
    ).toThrow(/changed on disk/i)
    expect(readManifest(path).description).toBe('Watches the omega feed.')
  })

  it('releases the lock even when the write is refused', () => {
    const agent = currentAgent()
    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'description', value: '' },
        expectedStamp: agent.stamps[MANIFEST]!
      })
    ).toThrow()

    expect(turnLock.isLocked(agentId)).toBe(false)
    // …and a valid save straight afterwards still works.
    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'description', value: 'fine now' },
      expectedStamp: currentAgent().stamps[MANIFEST]!
    })
    expect(readManifest(manifestPath(agentDir)).description).toBe('fine now')
  })

  it('refuses to write while a turn holds the agent', () => {
    const agent = currentAgent()
    const handle = turnLock.acquire(agentId, 'turn')
    try {
      expect(() =>
        localAgentService.updateField(USER, {
          agentId,
          update: { field: 'description', value: 'mid-stream' },
          expectedStamp: agent.stamps[MANIFEST]!
        })
      ).toThrow(/busy/i)

      // The *code* is what the page keys off, and it must not be one of the
      // stale-write codes: those mean "the file changed, reload" and the page
      // answers them by discarding the user's text. This one means "not yet".
      let thrown: unknown = null
      try {
        localAgentService.updateField(USER, {
          agentId,
          update: { field: 'description', value: 'mid-stream' },
          expectedStamp: agent.stamps[MANIFEST]!
        })
      } catch (err) {
        thrown = err
      }
      expect(isBlockedWriteError(thrown)).toBe(true)
      expect(isStaleWriteError(thrown)).toBe(false)
    } finally {
      handle.release()
    }
    expect(readManifest(manifestPath(agentDir)).description).toBe('Watches the alpha feed.')
  })

  it('requires a stamp', () => {
    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'description', value: 'x' },
        expectedStamp: undefined as never
      })
    ).toThrow(/out of date/i)
  })

  it('validates what it is given', () => {
    const stamp = () => currentAgent().stamps[MANIFEST]!
    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'name', value: '   ' },
        expectedStamp: stamp()
      })
    ).toThrow(/cannot be empty/i)

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'example_prompts', value: 'not a list' as never },
        expectedStamp: stamp()
      })
    ).toThrow(/list/i)

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'description', value: 'x'.repeat(2001) },
        expectedStamp: stamp()
      })
    ).toThrow(/too long/i)
  })

  it('clears an optional field when given null', () => {
    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'router_trigger_prompt', value: 'Use me for alpha questions.' },
      expectedStamp: currentAgent().stamps[MANIFEST]!
    })
    expect(readManifest(manifestPath(agentDir)).router_trigger_prompt).toBe(
      'Use me for alpha questions.'
    )

    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'router_trigger_prompt', value: null },
      expectedStamp: currentAgent().stamps[MANIFEST]!
    })
    expect(readManifest(manifestPath(agentDir)).router_trigger_prompt).toBeNull()
  })

  it('refuses an id that is not a folder agent', () => {
    expect(() =>
      localAgentService.updateField(USER, {
        agentId: 'remote:agent:abc',
        update: { field: 'name', value: 'x' },
        expectedStamp: { mtimeMs: 1, size: 1, hash: 'deadbeef' }
      })
    ).toThrow(/not a local agent/i)
  })

  it('writes atomically — the file is never left half-written', () => {
    const path = join(agentDir, WORKFLOW)
    ageFile(path)
    const before = statSync(path).mtimeMs
    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'prompt', prompt: 'workflow', value: 'x'.repeat(50_000) },
      expectedStamp: currentAgent().stamps[WORKFLOW]!
    })
    expect(readFileSync(path, 'utf8')).toHaveLength(50_000)
    expect(statSync(path).mtimeMs).toBeGreaterThan(before)
  })
})

/**
 * Stamping a legacy folder's identity.
 *
 * The action exists because a hand-built workshop is adopted as-is, and a
 * manifest with no `id` is a *supported* shape rather than a broken one. Two
 * rules make it safe: it goes through the same stamped write as every other
 * edit (Invariant 3), and it never runs by itself.
 */
describe('stamp_identity', () => {
  /** Strip the folder back to the pre-contract shape a legacy workshop has. */
  function writeLegacyManifest(): void {
    const manifest = readManifest(manifestPath(agentDir))
    delete manifest.id
    delete manifest.contract_version
    manifest.schema_version = 1
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  /** Re-read the root and return the id the legacy folder was indexed under. */
  function rescan(): string {
    scannerService.markAllRootsDirty()
    return scannerService.scanRoot(USER, agentRootRepo.list(USER)[0]).agents[0].id
  }

  function makeLegacy(): string {
    writeLegacyManifest()
    return rescan()
  }

  it('writes a fresh id and re-keys the agent', () => {
    const legacyId = makeLegacy()
    expect(legacyId).toBe(`folder:legacy:${agentRootRepo.list(USER)[0].id}:alpha`)
    const before = localAgentService.get(USER, legacyId)
    expect(before.identity).toBe('legacy')

    const after = localAgentService.updateField(USER, {
      agentId: legacyId,
      update: { field: 'stamp_identity' },
      expectedStamp: before.stamps[MANIFEST]!
    })

    const manifest = readManifest(manifestPath(agentDir))
    expect(manifest.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/)
    expect(after.identity).toBe('manifest')
    expect(after.id).toBe(`folder:${manifest.id}`)
    // The index followed: the positional row is gone and the durable one is
    // there, which is what `locate()` — and so the page — resolves through.
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([after.id])
  })

  it('writes contract_version too, so the folder does not become invalid', () => {
    const legacyId = makeLegacy()
    const before = localAgentService.get(USER, legacyId)
    // The premise: legacy is a *warning*, and the folder is runnable as it is.
    expect(before.readiness).toBe('ok')

    const after = localAgentService.updateField(USER, {
      agentId: legacyId,
      update: { field: 'stamp_identity' },
      expectedStamp: before.stamps[MANIFEST]!
    })

    // An `id` without a `contract_version` leaves the legacy shape behind and
    // the manifest then fails a required-field check — the fix would break the
    // folder it was meant to repair.
    expect(readManifest(manifestPath(agentDir)).contract_version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(after.readiness).toBe('ok')
    expect(after.validation.errors).toEqual([])
    expect(after.validation.warnings.some((w) => w.code === 'manifest.schema_version.restamp')).toBe(false)
  })

  /**
   * The point of the whole action. Stamping is offered as the cure for "this
   * folder loses its chats if you rename it" — so it must not itself be the
   * thing that loses them. Every table that names an agent id has to follow the
   * row, including the three columns with no foreign key behind them, which a
   * cascade would not have touched at all.
   */
  it('carries every attached row across the re-key', () => {
    const legacyId = makeLegacy()
    const raw = holder.current!.raw
    const now = Date.now()
    raw.prepare('INSERT INTO chats (id, title, agent_id, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run('c1', 'A chat with the legacy agent', legacyId, now, now)
    raw.prepare(
      `INSERT INTO a2a_sessions (id, chat_id, agent_id, context_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?)`
    ).run('s1', 'c1', legacyId, 'engine-session-1', now, now)
    raw.prepare(
      'INSERT INTO chat_on_demand_agents (chat_id, agent_id, pending_announce, created_at) VALUES (?,?,?,?)'
    ).run('c1', legacyId, 1, now)
    raw.prepare(
      `INSERT INTO jobs (id, user_id, title, prompt, agent_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?)`
    ).run('j1', USER, 'Nightly', 'go', legacyId, now, now)
    raw.prepare('INSERT INTO job_agents (job_id, agent_id) VALUES (?,?)').run('j1', legacyId)
    raw.prepare(
      `INSERT INTO messages (id, chat_id, role, content, addressed_agent_id, source_agent_id,
                             sort_order, created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run('m1', 'c1', 'user', 'hello', legacyId, legacyId, 0, now)

    const before = localAgentService.get(USER, legacyId)
    const after = localAgentService.updateField(USER, {
      agentId: legacyId,
      update: { field: 'stamp_identity' },
      expectedStamp: before.stamps[MANIFEST]!
    })

    expect(after.id).not.toBe(legacyId)
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([after.id])

    // Stated before the per-column checks so a regression to insert+prune fails
    // with "expected 0 to be 1" rather than a null dereference downstream.
    const rows = (table: string): number =>
      (raw.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c
    expect(rows('a2a_sessions')).toBe(1)
    expect(rows('chat_on_demand_agents')).toBe(1)
    expect(rows('job_agents')).toBe(1)

    const one = (sql: string): unknown => Object.values(raw.prepare(sql).get() as object)[0]
    // The FK children survived rather than cascading away with the old row...
    expect(one('SELECT context_id FROM a2a_sessions')).toBe('engine-session-1')
    expect(one('SELECT agent_id FROM a2a_sessions')).toBe(after.id)
    expect(one('SELECT agent_id FROM chat_on_demand_agents')).toBe(after.id)
    expect(one('SELECT agent_id FROM job_agents')).toBe(after.id)
    // ...and the columns with no foreign key, which a cascade never touches and
    // which would otherwise have been left pointing at a row that is gone.
    expect(one('SELECT agent_id FROM chats')).toBe(after.id)
    expect(one('SELECT agent_id FROM jobs')).toBe(after.id)
    expect(one('SELECT addressed_agent_id FROM messages')).toBe(after.id)
    expect(one('SELECT source_agent_id FROM messages')).toBe(after.id)
    // Nothing anywhere still names the id the folder used to have.
    expect(
      raw.prepare('SELECT COUNT(*) c FROM agents WHERE id = ?').get(legacyId)
    ).toEqual({ c: 0 })
  })

  it('refuses to re-stamp an agent that already has an id', () => {
    const agent = currentAgent()
    const original = readManifest(manifestPath(agentDir)).id

    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'stamp_identity' },
        expectedStamp: agent.stamps[MANIFEST]!
      })
    ).toThrow(/already has an id/)

    // A second stamp would be a silent re-key: new row, and the old one's
    // chats cascade away.
    expect(readManifest(manifestPath(agentDir)).id).toBe(original)
  })

  it('is refused when the manifest changed since the page read it', () => {
    const legacyId = makeLegacy()
    const before = localAgentService.get(USER, legacyId)

    // An assistant edits the manifest while the page sits on the strip.
    const manifest = readManifest(manifestPath(agentDir))
    manifest.description = 'Rewritten by an assistant.'
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
    ageFile(manifestPath(agentDir))

    let error: unknown = null
    try {
      localAgentService.updateField(USER, {
        agentId: legacyId,
        update: { field: 'stamp_identity' },
        expectedStamp: before.stamps[MANIFEST]!
      })
    } catch (err) {
      error = err
    }

    expect(isStaleWriteError(error)).toBe(true)
    // Their edit survives, and no id was written behind their back.
    const now = readManifest(manifestPath(agentDir))
    expect(now.description).toBe('Rewritten by an assistant.')
    expect(now.id).toBeUndefined()
  })

  it('never stamps on its own — indexing a legacy folder leaves the file alone', () => {
    // The bytes are captured *before* any scan sees the folder: reading them
    // afterwards would let a scanner that stamps on sight pass, because the
    // second scan then finds an id and has nothing left to write.
    writeLegacyManifest()
    const bytes = readFileSync(manifestPath(agentDir), 'utf8')

    const legacyId = rescan()
    rescan()
    // Indexed — the point of the change — and still untouched on disk. Writing
    // to a user's manifest unprompted is what Invariant 3 forbids, and an
    // assistant may have that file open.
    expect(legacyId).toBe(`folder:legacy:${agentRootRepo.list(USER)[0].id}:alpha`)
    expect(readFileSync(manifestPath(agentDir), 'utf8')).toBe(bytes)
    expect(agentRepo.listFolder(USER).map((r) => r.id)).toEqual([legacyId])
  })
})

describe('create', () => {
  it('scaffolds and indexes in one step', () => {
    const created = localAgentService.create(USER, {
      name: 'Invoice Reader',
      description: 'Reads invoices.'
    })
    expect(created.slug).toBe('invoice-reader')
    expect(created.readiness).toBe('ok')

    const { agents } = localAgentService.list(USER)
    expect(agents.map((a) => a.slug).sort()).toEqual(['alpha', 'invoice-reader'])
  })

  it('refuses a name with nothing to build a folder name from', () => {
    expect(() => localAgentService.create(USER, { name: '!!!', description: 'x' })).toThrow(
      /letters or digits/i
    )
  })

  it('writes the name as the description when none is given — the schema needs one', () => {
    const created = localAgentService.create(USER, { name: 'Fine' })
    expect(created.description).toBe('Fine')
    expect(created.readiness).toBe('ok')
    expect(readManifest(manifestPath(created.path)).description).toBe('Fine')
  })

  it('treats a blank description the same as an absent one', () => {
    const created = localAgentService.create(USER, { name: 'Blank', description: '  ' })
    expect(created.description).toBe('Blank')
  })

  it('leaves the index row’s description empty when it would only repeat the name', () => {
    // The `@` and `[+]` pickers render `agents.description` under the name;
    // "Fine — Fine" is not a description, it is the absence of one.
    const created = localAgentService.create(USER, { name: 'Fine' })
    expect(agentRepo.getOwned(USER, created.id)?.description ?? null).toBeNull()
    const real = localAgentService.create(USER, { name: 'Real', description: 'Does things.' })
    expect(agentRepo.getOwned(USER, real.id)?.description).toBe('Does things.')
  })
})

describe('a home that does not exist yet', () => {
  it('is reported missing by the list, which creates nothing, and created by create', () => {
    // The list is read at launch by surfaces unrelated to agents; creating the
    // home there put a folder on every launcher's disk. Only the Agents tab
    // (`prepare`) or a write that needs it creates it.
    const next = join(dirname(workshop), 'moved-home')
    appSettingsRepo.set('localAgentsHome', next)
    const listed = localAgentService.list(USER)
    expect(listed.homeMissing).toBe(true)
    expect(listed.homeAccess).toBe('ready')
    expect(existsSync(next)).toBe(false)
    expect(localAgentService.listRoots(USER).find((root) => root.isDefault)?.path).toBe(workshop)

    const created = localAgentService.create(USER, { name: 'Lands here' })
    expect(dirname(dirname(created.path))).toBe(next)
    expect(localAgentService.list(USER).homeMissing).toBe(false)
  })

  it('is not missing once registered', () => {
    expect(localAgentService.list(USER).homeMissing).toBe(false)
  })
})

describe('a root that is there but cannot be listed', () => {
  it('is reported not listable, so nothing reads its missing agents as gone', () => {
    const root = () => localAgentService.list(USER).roots.find((r) => r.isDefault)
    expect(root()).toMatchObject({ exists: true, listable: true })
    // `Local/` this app may not read (EACCES): the root itself is still there.
    const local = join(workshop, 'Local')
    chmodSync(local, 0o000)
    try {
      // The watcher marks the root dirty; an unlistable scan is not cached, so it is asked again.
      markAllRootsDirty()
      expect(root()).toMatchObject({ exists: true, listable: false })
    } finally {
      chmodSync(local, 0o755)
    }
    markAllRootsDirty()
    expect(root()).toMatchObject({ exists: true, listable: true })
  })
})

describe('delete', () => {
  beforeEach(() => {
    trash.mockReset()
    // The default fake does what the OS would: the folder is gone afterwards.
    trash.mockImplementation(async (path: string) => {
      rmSync(path, { recursive: true, force: true })
    })
  })

  it('moves the folder to the trash and prunes the row', async () => {
    const result = await localAgentService.delete(USER, { agentId, trashFolder: true })

    expect(result).toEqual({ agentId, trashed: true })
    expect(trash).toHaveBeenCalledWith(agentDir)
    expect(agentRepo.getOwned(USER, agentId)).toBeUndefined()
    expect(localAgentService.list(USER).agents).toEqual([])
    expect(() => localAgentService.get(USER, agentId)).toThrow(/no longer/i)
  })

  it('refuses while a turn holds the agent, and touches nothing', async () => {
    const handle = turnLock.acquire(agentId, 'turn')
    try {
      await expect(localAgentService.delete(USER, { agentId, trashFolder: true })).rejects.toMatchObject({
        code: 'turn_in_progress'
      })
    } finally {
      handle.release()
    }
    expect(trash).not.toHaveBeenCalled()
    expect(agentRepo.getOwned(USER, agentId)).toBeDefined()
  })

  it('releases the lock and keeps the row when the trash call fails', async () => {
    trash.mockRejectedValueOnce(new Error('EPERM'))

    await expect(localAgentService.delete(USER, { agentId, trashFolder: true })).rejects.toMatchObject({
      code: 'write_failed'
    })
    expect(turnLock.isLocked(agentId)).toBe(false)
    expect(agentRepo.getOwned(USER, agentId)).toBeDefined()
    expect(currentAgent().readiness).toBe('ok')
  })

  it('refuses an id that is not a folder agent', async () => {
    await expect(localAgentService.delete(USER, { agentId: 'remote-1', trashFolder: true })).rejects.toMatchObject({
      code: 'not_found'
    })
    expect(trash).not.toHaveBeenCalled()
  })

  describe('a shared agent', () => {
    const GIT_ENV = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.test',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.test',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null'
    }
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV })

    /** Make the agent its own repository with an origin the team has caught up with. */
    function share(): void {
      const team = join(workshop, '.team.git')
      mkdirSync(team)
      git(team, 'init', '--bare', '-q', '-b', 'main', '.')
      git(agentDir, 'init', '-q', '-b', 'main', '.')
      git(agentDir, 'remote', 'add', 'origin', team)
      git(agentDir, 'add', '-A')
      git(agentDir, 'commit', '-q', '-m', 'shared')
      git(agentDir, 'push', '-q', '-u', 'origin', 'main')
    }

    it('refuses Remove from this computer while changes are unshared, naming how many', async () => {
      share()
      writeFileSync(join(agentDir, 'notes.md'), 'not sent yet\n')
      writeFileSync(join(agentDir, 'more.md'), 'nor this\n')
      const refusal = localAgentService.delete(USER, { agentId, trashFolder: true })
      await expect(refusal).rejects.toMatchObject({ code: 'unshared_changes' })
      await expect(refusal).rejects.toThrow(
        "2 changes on this agent haven't been shared with the team yet (more.md and notes.md). " +
          'Share them first, or they will be lost when it is removed from this computer.'
      )
      expect(trash).not.toHaveBeenCalled()
      expect(agentRepo.getOwned(USER, agentId)).toBeDefined()
    }, 30_000)

    it('names three of the unshared files, then how many more', async () => {
      share()
      writeFileSync(join(agentDir, 'AGENT.md'), '# Edited\n')
      for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) writeFileSync(join(agentDir, name), 'x\n')
      const refusal = localAgentService.delete(USER, { agentId, trashFolder: true })
      await expect(refusal).rejects.toMatchObject({ code: 'unshared_changes' })
      await expect(refusal).rejects.toThrow(
        /^5 changes on this agent haven't been shared with the team yet \(AGENT\.md, a\.md, b\.md, and 2 more\)\. Share them first/
      )
    }, 30_000)

    it('refuses Remove from this computer while a session is bringing the team’s changes together', async () => {
      share()
      desktopStateService.patch(agentDir, 'kit', {
        adoption: {
          startedAt: '2026-10-16T10:00:00.000Z',
          headBefore: 'a'.repeat(40),
          teamHead: 'b'.repeat(40),
          base: 'c'.repeat(40),
          chatId: null,
          mode: 'rebase'
        }
      })
      const refusal = localAgentService.delete(USER, { agentId, trashFolder: true })
      await expect(refusal).rejects.toMatchObject({ code: 'adoption_in_progress' })
      await expect(refusal).rejects.toThrow(
        'A session is bringing the team’s changes together on this agent. Finish or discard it first; nothing was removed.'
      )
      expect(trash).not.toHaveBeenCalled()
      expect(agentRepo.getOwned(USER, agentId)).toBeDefined()
    }, 30_000)

    it('removes a shared agent that is up to date with the team, and tells the catalog in the background', async () => {
      share()
      const report = vi.spyOn(catalogLocalInstalls, 'reportRemovedByOrigin').mockResolvedValue()
      try {
        const result = await localAgentService.delete(USER, { agentId, trashFolder: true })
        expect(result).toEqual({ agentId, trashed: true })
        expect(trash).toHaveBeenCalledWith(agentDir)
        expect(report).toHaveBeenCalledTimes(1)
        expect(report.mock.calls[0][1]).toBe(join(workshop, '.team.git'))
      } finally {
        report.mockRestore()
      }
    }, 30_000)

    it('tells the catalog nothing when the removal is refused, or the agent was never shared', async () => {
      const report = vi.spyOn(catalogLocalInstalls, 'reportRemovedByOrigin').mockResolvedValue()
      try {
        share()
        writeFileSync(join(agentDir, 'notes.md'), 'not sent yet\n')
        await expect(localAgentService.delete(USER, { agentId, trashFolder: true })).rejects.toMatchObject({
          code: 'unshared_changes'
        })
        rmSync(join(agentDir, '.git'), { recursive: true, force: true })
        await localAgentService.delete(USER, { agentId, trashFolder: true })
        expect(report).not.toHaveBeenCalled()
      } finally {
        report.mockRestore()
      }
    }, 30_000)
  })
})

describe('reindexAgent', () => {
  it('re-points the row when a folder is renamed in place', () => {
    const renamed = join(workshop, 'Local', 'alpha-renamed')
    renameSync(agentDir, renamed)
    // The manifest's `slug` must match the folder, so the rename is completed
    // the way a user would.
    const manifest = readManifest(manifestPath(renamed))
    manifest.slug = 'alpha-renamed'
    writeFileSync(manifestPath(renamed), `${JSON.stringify(manifest, null, 2)}\n`)

    const root = agentRootRepo.getDefault(USER)!
    localAgentService.reindexAgent(USER, root, renamed)

    // Same row — the id came from the manifest — now pointing at the new path.
    // Without this, `locate()` keeps returning the old folder and every read
    // and write for this agent fails until something triggers a full root scan.
    const row = agentRepo.getOwned(USER, agentId)
    expect(row?.localPath).toBe(renamed)
    expect(row?.localRootId).toBe(root.id)
    expect(localAgentService.get(USER, agentId).path).toBe(renamed)
  })

  it('refreshes the row’s manifest metadata, which is why the watcher path matters', () => {
    // This is the single-folder update, and it is what the watcher calls when
    // `cinna-agent.json` changes — so it is the path that runs at exactly the
    // moment `example_prompts` is edited. A full rescan would eventually catch
    // up, but nothing guarantees one runs, and until it did the composer's `#`
    // list and the agent's own tool description would show the old prompts.
    const manifest = readManifest(manifestPath(agentDir))
    manifest.example_prompts = ['ask about last quarter']
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)

    const root = agentRootRepo.getDefault(USER)!
    localAgentService.reindexAgent(USER, root, agentDir)

    expect(agentRepo.getOwned(USER, agentId)?.remoteMetadata?.example_prompts).toEqual([
      'ask about last quarter'
    ])
  })

  it('moves the row to the engine an edit on disk names', () => {
    const manifest = readManifest(manifestPath(agentDir))
    manifest.runtime = { engine: 'claude' }
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)

    localAgentService.reindexAgent(USER, agentRootRepo.getDefault(USER)!, agentDir)

    expect(agentRepo.getOwned(USER, agentId)?.driverConfig?.launcher).toBe('claude')
  })
})

describe('the launcher follows an engine chosen in the app', () => {
  it('moves a kit agent’s row when its runtime is saved, and back when it is cleared', () => {
    const toClaude = localAgentService.updateField(USER, {
      agentId,
      update: {
        field: 'runtime',
        value: { engine: 'claude', credential: null, modelId: null, complexity: null }
      },
      expectedStamp: currentAgent().stamps[MANIFEST]!
    })
    expect(toClaude.runtime?.engine).toBe('claude')
    expect(agentRepo.getOwned(USER, agentId)?.driverConfig?.launcher).toBe('claude')

    localAgentService.updateField(USER, {
      agentId,
      update: {
        field: 'runtime',
        value: { engine: null, credential: null, modelId: null, complexity: null }
      },
      expectedStamp: currentAgent().stamps[MANIFEST]!
    })
    expect(agentRepo.getOwned(USER, agentId)?.driverConfig?.launcher).toBe('opencode')
  })
})

describe('a runtime saved while the agent runs', () => {
  const RUNTIME = { engine: 'claude', credential: null, modelId: null, complexity: 'complex' } as const
  const save = (over: Record<string, unknown> = {}, expectedStamp = currentAgent().stamps[MANIFEST]!): ReturnType<typeof localAgentService.updateField> =>
    localAgentService.updateField(USER, { agentId, update: { field: 'runtime', value: RUNTIME, ...over } as never, expectedStamp })
  /** The agent rewriting its own manifest during its run. */
  const agentWrites = (edit: (manifest: Record<string, unknown>) => void): void => {
    const manifest = readManifest(manifestPath(agentDir)) as Record<string, unknown>
    edit(manifest)
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  it('lands beside a turn, whose hold it leaves alone; every other field is still refused', () => {
    // Mutation: take the exclusive lock for the runtime again and the save is refused.
    const turn = turnLock.acquireShared(agentId, 'turn')
    try {
      expect(save({ value: { ...RUNTIME, runsOn: { kind: 'engine', engine: 'claude' } } }).resolvedRuntime).toMatchObject({ engine: 'claude', source: 'choice' })
      expect(agentRepo.getOwned(USER, agentId)?.driverConfig?.launcher).toBe('claude')
      expect(turnLock.isLocked(agentId)).toBe(true)
      expect(() => localAgentService.updateField(USER, { agentId, update: { field: 'name', value: 'Other' }, expectedStamp: currentAgent().stamps[MANIFEST]! }))
        .toThrow(expect.objectContaining({ code: 'turn_in_progress' }))
      expect(() => localAgentService.setClaudeApproval(USER, agentId, 'ask')).toThrow(expect.objectContaining({ code: 'turn_in_progress' }))
    } finally {
      turn.release()
    }
  })

  it('is refused, writing nothing, while the desktop itself works on the folder', () => {
    const before = readFileSync(manifestPath(agentDir), 'utf8')
    const work = turnLock.acquire(agentId, 'credentials')
    try {
      expect(() => save()).toThrow(expect.objectContaining({ code: 'turn_in_progress', message: expect.stringMatching(/Nothing was changed/) }))
    } finally {
      work.release()
    }
    expect(readFileSync(manifestPath(agentDir), 'utf8')).toBe(before)
  })

  it('keeps what the agent wrote elsewhere in the file when the runtime block is as the panel saw it', () => {
    const { runtime } = save({ value: { ...RUNTIME, complexity: 'simple' } })
    const stamp = currentAgent().stamps[MANIFEST]!
    agentWrites((manifest) => { manifest.description = 'Written by the agent during its run.' })
    // Key order is not a difference.
    save({ expectedRuntime: Object.fromEntries(Object.entries(runtime!).reverse()) }, stamp)
    expect(readManifest(manifestPath(agentDir))).toMatchObject({ description: 'Written by the agent during its run.', runtime: { engine: 'claude', complexity: 'complex' } })
  })

  it('is refused when the runtime block itself moved, and on a stale stamp with nothing to compare', () => {
    const stamp = currentAgent().stamps[MANIFEST]!
    agentWrites((manifest) => { manifest.runtime = { engine: 'codex' } })
    expect(() => save({ expectedRuntime: null }, stamp)).toThrow(expect.objectContaining({ code: 'manifest_modified' }))
    expect(() => save({}, stamp)).toThrow(expect.objectContaining({ code: 'manifest_modified' }))
    expect(readManifest(manifestPath(agentDir)).runtime).toEqual({ engine: 'codex' })
  })
})

describe('the stored Runs-on choice', () => {
  const save = (value: Record<string, unknown>): ReturnType<typeof localAgentService.updateField> =>
    localAgentService.updateField(USER, {
      agentId,
      update: { field: 'runtime', value: { engine: 'keep', credential: null, modelId: null, complexity: null, ...value } as never },
      expectedStamp: currentAgent().stamps[MANIFEST]!
    })

  it('records the choice a Runs-on pick sends, with the manifest write, and nothing else touches it', () => {
    const picked = save({ engine: 'claude', runsOn: { kind: 'engine', engine: 'claude' } })
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'claude' })
    expect(readManifest(manifestPath(agentDir)).runtime).toEqual({ engine: 'claude' })
    expect(picked.resolvedRuntime).toMatchObject({ engine: 'claude', source: 'choice', choice: { kind: 'engine', engine: 'claude' }, conflict: null })
    // A complexity edit sends no choice and leaves the stored one alone.
    save({ complexity: 'complex' })
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'claude' })
    expect(readManifest(manifestPath(agentDir)).runtime).toEqual({ engine: 'claude', complexity: 'complex' })
  })

  it('records nothing — and writes nothing — for a choice it cannot read', () => {
    const before = readFileSync(manifestPath(agentDir), 'utf8')
    expect(() => save({ engine: 'claude', runsOn: { kind: 'engine', engine: 'gemini' } })).toThrow(/runtime this app can run/)
    expect(readFileSync(manifestPath(agentDir), 'utf8')).toBe(before)
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toBeNull()
  })

  it('records nothing when the manifest write is refused', () => {
    const stale = currentAgent().stamps[MANIFEST]!
    writeFileSync(manifestPath(agentDir), readFileSync(manifestPath(agentDir), 'utf8').replace('\n}', ',\n  "x_note": "edited"\n}'))
    expect(() =>
      localAgentService.updateField(USER, {
        agentId,
        update: { field: 'runtime', value: { engine: 'claude', credential: null, modelId: null, complexity: null, runsOn: { kind: 'engine', engine: 'claude' } } },
        expectedStamp: stale
      })
    ).toThrow()
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toBeNull()
  })

  it('launches on the stored choice when the file is rewritten under it, and says the two disagree', () => {
    save({ engine: null, runsOn: { kind: 'default' } })
    // An assistant pins Claude into the file behind the app's back (this test
    // machine's Default runtime is OpenCode).
    const manifest = readManifest(manifestPath(agentDir))
    manifest.runtime = { engine: 'claude', complexity: 'simple' }
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
    localAgentService.reindexAgent(USER, agentRootRepo.getDefault(USER)!, agentDir)
    const dto = localAgentService.get(USER, agentId)
    expect(dto.manifest.runtime).toEqual({ engine: 'claude', complexity: 'simple' })
    expect(dto.runtime).toEqual({ complexity: 'simple' })
    expect(dto.resolvedRuntime).toMatchObject({ engine: 'opencode', source: 'choice', conflict: { kind: 'choice', file: { engine: 'claude' }, app: { engine: 'opencode' } } })
    // The row's cached launcher follows what runs, not the file.
    expect(agentRepo.getOwned(USER, agentId)?.driverConfig?.launcher).toBe('opencode')
  })

  it('follows the file with no choice, and flags a file engine that is not the default', () => {
    const manifest = readManifest(manifestPath(agentDir))
    manifest.runtime = { engine: 'claude' }
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
    localAgentService.reindexAgent(USER, agentRootRepo.getDefault(USER)!, agentDir)
    const dto = localAgentService.get(USER, agentId)
    expect(dto.runtime).toEqual({ engine: 'claude' })
    expect(dto.resolvedRuntime).toMatchObject({ engine: 'claude', source: 'file', choice: null, conflict: { kind: 'unrecorded' } })
  })

  it('records the Default runtime for an agent the app creates, before its first turn', () => {
    const created = localAgentService.create(USER, { name: 'Fresh One', description: 'New.' })
    expect(desktopStateService.read(created.path, 'kit').runsOn).toEqual({ kind: 'default' })
    expect(created.resolvedRuntime).toMatchObject({ source: 'choice', choice: { kind: 'default' } })
  })
})

describe('resolveRuntimeConflict', () => {
  /** Put `runtime` in the file and, optionally, a stored choice beside it; this test machine's default is OpenCode. */
  function setUp(runtime: Record<string, unknown> | null, runsOn: unknown = null): void {
    const manifest = readManifest(manifestPath(agentDir))
    if (runtime) manifest.runtime = runtime as never
    else delete manifest.runtime
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
    desktopStateService.patch(agentDir, 'kit', { runsOn: runsOn as never })
    localAgentService.reindexAgent(USER, agentRootRepo.getDefault(USER)!, agentDir)
  }
  const act = (action: 'update_file' | 'use_file' | 'use_default', stamp = currentAgent().stamps[MANIFEST]!) =>
    localAgentService.resolveRuntimeConflict(USER, { agentId, action, stamp })
  const fileRuntime = (): unknown => readManifest(manifestPath(agentDir)).runtime

  it('update_file rewrites the file to the stored choice, keeping keys it does not own, and says what it dropped', () => {
    setUp({ engine: 'opencode', model: 'gpt-5.5-pro', complexity: 'complex', permissions: { bash: 'ask' } }, { kind: 'engine', engine: 'claude' })
    expect(currentAgent().resolvedRuntime.conflict?.kind).toBe('choice')
    expect(act('update_file')).toEqual({ note: 'Dropped “gpt-5.5-pro”.' })
    expect(fileRuntime()).toEqual({ engine: 'claude', complexity: 'complex', permissions: { bash: 'ask' } })
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'claude' })
    expect(localAgentService.get(USER, agentId).resolvedRuntime.conflict).toBeNull()
  })

  it('update_file for a stored Default removes the engine, and the runtime block when nothing is left', () => {
    setUp({ engine: 'claude' }, { kind: 'default' })
    expect(act('update_file')).toEqual({ note: null })
    expect(fileRuntime()).toBeUndefined()
  })

  it('use_file adopts the file’s outcome as the choice and writes no file — on either kind', () => {
    setUp({ engine: 'claude', complexity: 'simple' }, { kind: 'default' })
    const before = readFileSync(manifestPath(agentDir), 'utf8')
    expect(act('use_file')).toEqual({ note: null })
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'claude' })
    expect(readFileSync(manifestPath(agentDir), 'utf8')).toBe(before)
    expect(localAgentService.get(USER, agentId).resolvedRuntime).toMatchObject({ engine: 'claude', conflict: null })

    setUp({ engine: 'codex' })
    expect(currentAgent().resolvedRuntime.conflict?.kind).toBe('unrecorded')
    act('use_file')
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'codex' })
  })

  it('use_file names the file’s credential, and adopts an engine this build cannot run as OpenCode', () => {
    setUp({ credential: 'Somebody’s key' }, { kind: 'engine', engine: 'claude' })
    act('use_file')
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'credential', name: 'Somebody’s key' })

    setUp({ engine: 'gemini' }, { kind: 'engine', engine: 'codex' })
    act('use_file')
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'opencode' })
    expect(localAgentService.get(USER, agentId).resolvedRuntime.conflict).toBeNull()
  })

  it('use_default records the Default runtime and rewrites the pin away, dropping a bare model', () => {
    setUp({ engine: 'claude', model: 'opus', effort: 'high', complexity: 'medium' })
    expect(act('use_default')).toEqual({ note: 'Dropped “opus”.' })
    expect(fileRuntime()).toEqual({ effort: 'high', complexity: 'medium' })
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'default' })
    expect(localAgentService.get(USER, agentId).resolvedRuntime).toMatchObject({ engine: 'opencode', source: 'choice', conflict: null })
  })

  it('refuses an action for the other kind, or with no conflict at all, as no_conflict', () => {
    setUp({ engine: 'claude' })
    expect(() => act('update_file')).toThrow(expect.objectContaining({ code: 'no_conflict' }))
    setUp({ engine: 'claude' }, { kind: 'default' })
    expect(() => act('use_default')).toThrow(expect.objectContaining({ code: 'no_conflict' }))
    setUp(null)
    expect(() => act('use_file')).toThrow(expect.objectContaining({ code: 'no_conflict' }))
  })

  it('refuses a notice drawn from a file that has since changed, and writes and records nothing', () => {
    setUp({ engine: 'claude' })
    const stale = currentAgent().stamps[MANIFEST]!
    writeFileSync(manifestPath(agentDir), readFileSync(manifestPath(agentDir), 'utf8').replace('\n}', ',\n  "x_note": "edited"\n}'))
    const before = readFileSync(manifestPath(agentDir), 'utf8')
    for (const action of ['use_default', 'use_file'] as const) {
      expect(() => act(action, stale)).toThrow(expect.objectContaining({ code: 'manifest_modified' }))
    }
    expect(readFileSync(manifestPath(agentDir), 'utf8')).toBe(before)
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toBeNull()
  })

  it('refuses while a turn holds the agent', () => {
    setUp({ engine: 'claude' })
    const handle = turnLock.acquireShared(agentId, 'turn')
    try {
      expect(() => act('use_default')).toThrow(expect.objectContaining({ code: 'turn_in_progress' }))
      expect(fileRuntime()).toEqual({ engine: 'claude' })
    } finally {
      handle.release()
    }
  })

  it('refuses an action it does not know', () => {
    setUp({ engine: 'claude' })
    expect(() => localAgentService.resolveRuntimeConflict(USER, { agentId, action: 'fix' as never, stamp: currentAgent().stamps[MANIFEST]! }))
      .toThrow(expect.objectContaining({ code: 'invalid_input' }))
  })

  it('re-indexes the folder when the choice cannot be saved after the file was, and returns write_failed', () => {
    // updateField: a Runs-on pick whose desktop.json write fails still leaves the
    // index describing the manifest it just wrote; the failure is a coded one.
    const patch = vi.spyOn(desktopStateService, 'patch').mockImplementationOnce(() => { throw new Error('disk full') })
    try {
      expect(() => localAgentService.updateField(USER, {
        agentId,
        update: { field: 'runtime', value: { engine: 'claude', credential: null, modelId: null, complexity: null, runsOn: { kind: 'engine', engine: 'claude' } } },
        expectedStamp: currentAgent().stamps[MANIFEST]!
      })).toThrow(expect.objectContaining({ code: 'write_failed', detail: 'disk full' }))
    } finally {
      patch.mockRestore()
    }
    expect(agentRepo.getOwned(USER, agentId)?.driverConfig?.launcher).toBe('claude')
  })

  it('returns a failed choice write as write_failed, for use_file and for use_default', () => {
    setUp({ engine: 'claude' })
    const before = currentAgent().stamps[MANIFEST]!
    const patch = vi.spyOn(desktopStateService, 'patch').mockImplementation(() => { throw new Error('disk full') })
    try {
      expect(() => act('use_file')).toThrow(expect.objectContaining({ name: 'LocalAgentError', code: 'write_failed' }))
      // use_default writes the file first; the folder is re-indexed before the failure returns.
      expect(() => act('use_default')).toThrow(expect.objectContaining({ name: 'LocalAgentError', code: 'write_failed' }))
    } finally {
      patch.mockRestore()
    }
    expect(fileRuntime()).toBeUndefined()
    expect(currentAgent().stamps[MANIFEST]).not.toEqual(before)
  })

  it('returns the stale-stamp refusal even when the re-index beside it fails', () => {
    setUp({ engine: 'claude' })
    const stale = currentAgent().stamps[MANIFEST]!
    ageFile(manifestPath(agentDir))
    writeFileSync(manifestPath(agentDir), readFileSync(manifestPath(agentDir), 'utf8').replace('\n}', ',\n  "x_note": "edited"\n}'))
    const reindex = vi.spyOn(localAgentService, 'reindexAgent').mockImplementation(() => { throw new Error('index locked') })
    try {
      expect(() => act('use_default', stale)).toThrow(expect.objectContaining({ code: 'manifest_modified' }))
    } finally {
      reindex.mockRestore()
    }
  })

  it('re-indexes on a stale stamp, so the next try from the refreshed notice goes through', () => {
    setUp({ engine: 'claude' })
    // The list the composer and the sidebar read is the cached scan, unlike `get`.
    const listed = () => localAgentService.list(USER).agents.find((agent) => agent.id === agentId)!
    const stale = listed().stamps[MANIFEST]!
    ageFile(manifestPath(agentDir))
    writeFileSync(manifestPath(agentDir), readFileSync(manifestPath(agentDir), 'utf8').replace('\n}', ',\n  "x_note": "edited"\n}'))
    expect(() => act('use_default', stale)).toThrow(expect.objectContaining({ code: 'manifest_modified' }))
    const fresh = listed().stamps[MANIFEST]!
    expect(fresh).not.toEqual(stale)
    expect(fresh).toEqual(currentAgent().stamps[MANIFEST])
    expect(act('use_default', fresh)).toEqual({ note: null })
    expect(desktopStateService.read(agentDir, 'kit').runsOn).toEqual({ kind: 'default' })
  })
})

describe('refreshing agents when what they resolve against moves', () => {
  it('re-resolves only when the credentials or the Default runtime moved, from any core signal', async () => {
    const { runtimeService } = await import('./runtimeService')
    const { notifyAiCredentialsChanged } = await import('../aiCredentialChanges')
    const { notifyChatModesChanged } = await import('../chatModeChanges')
    const key = vi.spyOn(runtimeService, 'resolutionInputsKey').mockReturnValue('k1')
    const rescan = vi.spyOn(localAgentService, 'rescan').mockReturnValue([])
    const off = localAgentService.installRuntimeInputsFollow(() => USER)
    try {
      // A sync, or a chat-mode edit, that moved nothing re-scans nothing.
      notifyAiCredentialsChanged()
      notifyChatModesChanged()
      localAgentService.runtimeInputsMayHaveMoved(USER)
      expect(rescan).not.toHaveBeenCalled()
      key.mockReturnValue('k2')
      notifyChatModesChanged()
      expect(rescan).toHaveBeenCalledTimes(1)
      notifyAiCredentialsChanged()
      expect(rescan).toHaveBeenCalledTimes(1)
      key.mockReturnValue('k3')
      notifyAiCredentialsChanged()
      expect(rescan).toHaveBeenCalledTimes(2)
      // Never fails the change that raised it.
      key.mockReturnValue('k4')
      rescan.mockImplementation(() => { throw new Error('scan failed') })
      expect(() => notifyAiCredentialsChanged()).not.toThrow()
    } finally {
      off()
      key.mockRestore()
      rescan.mockRestore()
    }
  })

  it('against the real credential list: a sync that moved nothing publishes nothing; a new credential re-resolves every root as runtime-defaults', async () => {
    const { notifyAiCredentialsChanged } = await import('../aiCredentialChanges')
    const { installEventPublisher } = await import('../../host/events')
    const { llmProviderRepo } = await import('../../db/llmProviders')
    const published: { channel: string; payload: unknown }[] = []
    installEventPublisher((channel, payload) => { published.push({ channel, payload }) })
    const rescan = vi.spyOn(localAgentService, 'rescan')
    const off = localAgentService.installRuntimeInputsFollow(() => USER)
    try {
      notifyAiCredentialsChanged()
      notifyAiCredentialsChanged()
      expect(rescan).not.toHaveBeenCalled()
      expect(published).toEqual([])
      llmProviderRepo.upsert(USER, { type: 'anthropic', name: 'Work Anthropic', apiKeyEncrypted: Buffer.from('sealed'), enabled: true })
      notifyAiCredentialsChanged()
      expect(rescan).toHaveBeenCalledTimes(1)
      const root = agentRootRepo.getDefault(USER)!
      expect(published).toContainEqual({ channel: 'local-agent:changed', payload: { rootId: root.id, agentId: null, reason: 'runtime-defaults' } })
      // Resolved under the new list: the next sync with nothing new is quiet again.
      published.length = 0
      notifyAiCredentialsChanged()
      expect(rescan).toHaveBeenCalledTimes(1)
      expect(published).toEqual([])
    } finally {
      off()
      rescan.mockRestore()
      installEventPublisher(() => {})
    }
  })

  it('re-resolves on the next ready once a profile was closed, though no signal moved the inputs', async () => {
    const { runtimeService } = await import('./runtimeService')
    const key = vi.spyOn(runtimeService, 'resolutionInputsKey').mockReturnValue('k1')
    const rescan = vi.spyOn(localAgentService, 'rescan').mockReturnValue([])
    const off = localAgentService.installRuntimeInputsFollow(() => USER)
    try {
      localAgentService.runtimeInputsMayHaveMoved(USER)
      expect(rescan).not.toHaveBeenCalled()
      // Log out and back in, or switch away and back: the key reads the same
      // afterwards, but the agents were last resolved before the close.
      localAgentService.runtimeInputsClosed()
      localAgentService.runtimeInputsMayHaveMoved(USER)
      expect(rescan).toHaveBeenCalledTimes(1)
      localAgentService.runtimeInputsMayHaveMoved(USER)
      expect(rescan).toHaveBeenCalledTimes(1)
    } finally {
      off()
      key.mockRestore()
      rescan.mockRestore()
    }
  })

  it('raises the chat-mode signal from the service, not the IPC handler', async () => {
    const { onChatModesChanged } = await import('../chatModeChanges')
    const { chatModeService } = await import('../chatModeService')
    const heard = vi.fn()
    const off = onChatModesChanged(heard)
    try {
      const { id } = chatModeService.upsert(USER, { name: 'Mine', isDefault: false } as never)
      expect(heard).toHaveBeenCalledTimes(1)
      chatModeService.delete(USER, id)
      expect(heard).toHaveBeenCalledTimes(2)
    } finally {
      off()
    }
  })
})

describe('openPath', () => {
  it('refuses a path that escapes the agent folder', () => {
    expect(() =>
      localAgentService.openPath(USER, { agentId, relPath: '../../../etc/passwd' })
    ).toThrow(/not inside/i)
  })

  it('accepts an agent-relative path', () => {
    expect(() => localAgentService.openPath(USER, { agentId, relPath: WORKFLOW })).not.toThrow()
  })
})

describe('openUploads', () => {
  beforeEach(() => {
    openPath.mockClear()
    openPath.mockImplementation(async () => '')
  })

  it('opens a kit agent\'s app-data/uploads, and says so when it is gone', async () => {
    // The scaffold lays the folder down.
    await localAgentService.openUploads(USER, agentId)
    expect(openPath).toHaveBeenCalledWith(join(agentDir, 'app-data', 'uploads'))

    // Nothing is created by a click: without the folder the user is told so.
    openPath.mockClear()
    rmSync(join(agentDir, 'app-data', 'uploads'), { recursive: true })
    await expect(localAgentService.openUploads(USER, agentId)).rejects.toThrow(/No files have been attached/)
    expect(existsSync(join(agentDir, 'app-data', 'uploads'))).toBe(false)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('refuses a kit uploads folder symlinked out of the agent', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'cinna-uploads-out-'))
    try {
      rmSync(join(agentDir, 'app-data', 'uploads'), { recursive: true, force: true })
      symlinkSync(elsewhere, join(agentDir, 'app-data', 'uploads'))
      await expect(localAgentService.openUploads(USER, agentId)).rejects.toThrow(/not inside/i)
      expect(openPath).not.toHaveBeenCalled()
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('opens a bare agent\'s desktop-owned folder, never one inside the user\'s tree', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cinna-bare-uploads-'))
    userData.path = mkdtempSync(join(tmpdir(), 'cinna-userdata-'))
    try {
      mkdirSync(join(outside, 'support'))
      writeFileSync(join(outside, 'support', 'CLAUDE.md'), '# Support\n')
      localAgentService.pickedAgentFolder(USER, outside)
      const { root } = localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['support'] })
      const bareId = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)[0].id
      // A bare folder with its own app-data/uploads is still not where attachments go.
      mkdirSync(join(outside, 'support', 'app-data', 'uploads'), { recursive: true })
      await expect(localAgentService.openUploads(USER, bareId)).rejects.toThrow(/No files have been attached/)

      mkdirSync(join(userData.path, 'agent-uploads', bareId), { recursive: true })
      await localAgentService.openUploads(USER, bareId)
      expect(openPath).toHaveBeenCalledWith(join(userData.path, 'agent-uploads', bareId))
    } finally {
      rmSync(outside, { recursive: true, force: true })
      rmSync(userData.path, { recursive: true, force: true })
      userData.path = ''
    }
  })

  it('passes on what the OS said when nothing could open the folder', async () => {
    openPath.mockImplementation(async () => 'Failed to open path')
    await expect(localAgentService.openUploads(USER, agentId)).rejects.toThrow('Could not open the uploads folder: Failed to open path')
  })
})

describe('listRepositories', () => {
  const clone = (dir: string): void => {
    mkdirSync(join(dir, 'app-data', 'repos', 'acme__web', '.git'), { recursive: true })
    writeFileSync(join(dir, 'app-data', 'repos', 'acme__web', '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, 'app-data', 'repos', 'acme__web', '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/web.git\n')
  }

  it('lists a kit agent’s clones, and none before the first one', async () => {
    expect(await localAgentService.listRepositories(USER, agentId)).toEqual([])
    clone(agentDir)
    expect(await localAgentService.listRepositories(USER, agentId)).toEqual([
      { repo: 'acme/web', branch: 'main', relPath: 'app-data/repos/acme__web', url: 'https://github.com/acme/web' }
    ])
  })

  it('answers none for a bare agent, whatever its folder holds', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cinna-bare-repos-'))
    try {
      mkdirSync(join(outside, 'support'))
      writeFileSync(join(outside, 'support', 'CLAUDE.md'), '# Support\n')
      clone(join(outside, 'support'))
      localAgentService.pickedAgentFolder(USER, outside)
      const { root } = localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['support'] })
      const bareId = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)[0].id
      expect(await localAgentService.listRepositories(USER, bareId)).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.getuid?.() === 0)('says the folder could not be read, without its absolute path', async () => {
    clone(agentDir)
    const repos = join(agentDir, 'app-data', 'repos')
    chmodSync(repos, 0)
    try {
      await expect(localAgentService.listRepositories(USER, agentId)).rejects.toMatchObject({
        code: 'read_failed',
        message: 'Could not read app-data/repos in the agent’s folder (EACCES).'
      })
    } finally {
      chmodSync(repos, 0o755)
    }
  })

  it('says so when the agent’s own folder is gone', async () => {
    rmSync(agentDir, { recursive: true, force: true })
    await expect(localAgentService.listRepositories(USER, agentId)).rejects.toMatchObject({ code: 'read_failed' })
  })

  it('refuses an unknown agent', async () => {
    await expect(localAgentService.listRepositories(USER, 'folder:nope')).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('openRepository', () => {
  beforeEach(() => reveal.mockClear())

  it('reveals a clone that is there, and never opens it', () => {
    mkdirSync(join(agentDir, 'app-data', 'repos', 'x.app'), { recursive: true })
    localAgentService.openRepository(USER, agentId, 'app-data/repos/x.app')
    expect(reveal).toHaveBeenCalledTimes(1)
    expect(reveal.mock.calls[0][0]).toMatch(/app-data\/repos\/x\.app$/)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('says a clone deleted since the list was read is no longer there', () => {
    expect(() => localAgentService.openRepository(USER, agentId, 'app-data/repos/gone')).toThrow(
      expect.objectContaining({ code: 'not_found', message: 'This folder is no longer there.' })
    )
    expect(reveal).not.toHaveBeenCalled()
  })

  it.each(['app-data/repos', 'app-data/repos/', 'app-data/repos/a/b', 'app-data/repos/..', 'app-data/repos/../x', 'app-data', '../x', '/etc', 'skills', ''])(
    'refuses %j: only one folder directly under app-data/repos',
    (relPath) => {
      mkdirSync(join(agentDir, 'app-data', 'repos', 'a', 'b'), { recursive: true })
      expect(() => localAgentService.openRepository(USER, agentId, relPath)).toThrow(expect.objectContaining({ code: 'invalid_path' }))
      expect(reveal).not.toHaveBeenCalled()
    }
  )

  it('does not follow a symlink out of the folder', () => {
    const outside = mkdtempSync(join(tmpdir(), 'cinna-repo-link-'))
    try {
      mkdirSync(join(agentDir, 'app-data', 'repos'), { recursive: true })
      symlinkSync(outside, join(agentDir, 'app-data', 'repos', 'link'))
      expect(() => localAgentService.openRepository(USER, agentId, 'app-data/repos/link')).toThrow(expect.objectContaining({ code: 'not_found' }))
      expect(reveal).not.toHaveBeenCalled()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

/**
 * The "Add them in credentials/.env" click.
 *
 * The label names a file, so the click has to end on that file — and on a
 * scaffolded agent the file does not exist yet, which is exactly the agent
 * whose credentials are missing. Seeding it is therefore part of opening it,
 * and the seed has to leave the credential *unsatisfied*: the scanner counts a
 * bare `KEY=` as defined, so an uncommented placeholder would report every
 * credential as filled the moment the user looked at the file.
 */
describe('openCredentials', () => {
  const ENV = 'credentials/.env'

  /** Declare one credential slot in the scaffolded manifest. */
  function declareCredential(): void {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.credentials = [
      { name: 'Vendor Portal', type: 'api_key', env_prefix: 'VENDOR_PORTAL_', fields: ['token'] }
    ]
    writeFileSync(path, JSON.stringify(manifest, null, 2))
  }

  beforeEach(() => {
    openPath.mockClear()
    openPath.mockImplementation(async () => '')
    reveal.mockClear()
  })

  it('creates the file from the declared names and opens it, not its folder', async () => {
    declareCredential()

    const result = await localAgentService.openCredentials(USER, agentId)

    expect(result).toEqual({ created: true, revealed: false, editCredentials: false })
    expect(openPath).toHaveBeenCalledWith(join(agentDir, ENV))
    expect(reveal).not.toHaveBeenCalled()
    const text = readFileSync(join(agentDir, ENV), 'utf8')
    expect(text).toContain('# VENDOR_PORTAL_TOKEN=')
  })

  it('neither seeds nor opens .env for a locked agent, and answers Edit credentials instead of refusing', async () => {
    declareCredential()
    desktopStateService.setCredentialsLock(agentDir, { lockAfterMs: 300_000 })

    const result = await localAgentService.openCredentials(USER, agentId)

    expect(result).toEqual({ created: false, revealed: false, editCredentials: true })
    expect(existsSync(join(agentDir, ENV))).toBe(false)
    expect(openPath).not.toHaveBeenCalled()
    expect(reveal).not.toHaveBeenCalled()
  })

  it('leaves an existing .env of a locked agent unopened', async () => {
    writeFileSync(join(agentDir, ENV), '# mine\n')
    desktopStateService.setCredentialsLock(agentDir, { lockAfterMs: 300_000 })

    await expect(localAgentService.openCredentials(USER, agentId)).resolves.toMatchObject({ editCredentials: true })
    expect(openPath).not.toHaveBeenCalled()
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('# mine\n')
  })

  it('seeds a slot with no fields as a pattern under its prefix, which fills nothing', async () => {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.credentials = [{ name: 'Vendor Portal', type: 'api_key' }]
    writeFileSync(path, JSON.stringify(manifest, null, 2))
    await localAgentService.openCredentials(USER, agentId)

    expect(readFileSync(join(agentDir, ENV), 'utf8')).toContain('# VENDOR_PORTAL_<FIELD>=')
    expect(currentAgent().credentials[0]).toMatchObject({ presentKeys: [], satisfied: false })
  })

  it('leaves the credential unsatisfied — the seed defines no variable', async () => {
    declareCredential()
    await localAgentService.openCredentials(USER, agentId)

    const [slot] = currentAgent().credentials
    expect(slot.presentKeys).toEqual([])
    expect(slot.satisfied).toBe(false)
  })

  it('opens an existing file without touching a byte of it', async () => {
    writeFileSync(join(agentDir, ENV), 'VENDOR_PORTAL_TOKEN=already-here\n')

    const result = await localAgentService.openCredentials(USER, agentId)

    expect(result).toEqual({ created: false, revealed: false, editCredentials: false })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('VENDOR_PORTAL_TOKEN=already-here\n')
  })

  it('refuses to seed a secrets file no .gitignore rule would cover', async () => {
    // The agent's own ignore file, the workshop's, and the one the contract puts
    // in credentials/ — all gone, which is a hand-made folder or one dropped
    // into somebody else's repo.
    rmSync(join(agentDir, '.gitignore'), { force: true })
    rmSync(join(agentDir, 'credentials/.gitignore'), { force: true })
    rmSync(join(workshop, '.gitignore'), { force: true })
    // The contract's template is what gets installed in its place…
    await expect(localAgentService.openCredentials(USER, agentId)).resolves.toEqual({
      created: true,
      revealed: false,
      editCredentials: false
    })
    expect(readFileSync(join(agentDir, 'credentials/.gitignore'), 'utf8')).toContain('.env')
    expect(currentAgent().readiness).not.toBe('invalid')

    // …and where the folder un-ignores the file on purpose, the click is
    // refused rather than making the agent invalid on the spot.
    rmSync(join(agentDir, ENV), { force: true })
    writeFileSync(join(agentDir, 'credentials/.gitignore'), '!.env\n')
    await expect(localAgentService.openCredentials(USER, agentId)).rejects.toThrow(/gitignore/i)
    expect(existsSync(join(agentDir, ENV))).toBe(false)
  })

  it('refuses to seed while a turn holds the agent, and opens an existing file anyway', async () => {
    const handle = turnLock.acquire(agentId, 'turn')
    try {
      await expect(localAgentService.openCredentials(USER, agentId)).rejects.toThrow(/busy/i)
      expect(existsSync(join(agentDir, ENV))).toBe(false)

      // A file that is already there is only opened — no write, so no lock.
      writeFileSync(join(agentDir, ENV), '# mine\n')
      await expect(localAgentService.openCredentials(USER, agentId)).resolves.toEqual({
        created: false,
        revealed: false,
        editCredentials: false
      })
    } finally {
      handle.release()
    }
  })

  it('never lets a name with a newline in it define a variable', async () => {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.name = 'Portal\nVENDOR_PORTAL_TOKEN='
    manifest.credentials = [
      { name: 'Vendor Portal', type: 'api_key', env_prefix: 'VENDOR_PORTAL_', fields: ['token'] }
    ]
    writeFileSync(path, JSON.stringify(manifest, null, 2))

    await localAgentService.openCredentials(USER, agentId)

    const [slot] = currentAgent().credentials
    expect(slot.satisfied).toBe(false)
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toContain(
      '# Credentials for Portal VENDOR_PORTAL_TOKEN=.'
    )
  })

  it('reveals the file when nothing on this machine will open it', async () => {
    openPath.mockImplementation(async () => 'no application knows how to open this file')
    // Pinned to a platform without macOS's `open -t` in between — the point is
    // the last resort, and a real `open` would launch an editor from the suite.
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const result = await localAgentService.openCredentials(USER, agentId)

      expect(result).toEqual({ created: true, revealed: true, editCredentials: false })
      expect(reveal).toHaveBeenCalledWith(join(agentDir, ENV))
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    }
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toContain(
      '# This agent declares no credentials yet.'
    )
  })
})

describe('setEnvValues', () => {
  const ENV = 'credentials/.env'
  beforeEach(() => saveSetupValues.mockClear())

  function declare(): void {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.credentials = [
      { name: 'Weather', type: 'api_token', env_prefix: 'WEATHER_', fields: ['api_key'] },
      { name: 'Mail', type: 'email_imap', env_prefix: 'MAIL_', fields: ['login', 'password'] }
    ]
    writeFileSync(path, JSON.stringify(manifest, null, 2))
  }

  it('merges declared values in place, 0600, replacing the commented seed', async () => {
    declare()
    writeFileSync(
      join(agentDir, ENV),
      '# Credentials\n# WEATHER_API_KEY=\nOTHER=keep # me\nMAIL_LOGIN=old\nMAIL_LOGIN=older\n'
    )
    const states = await localAgentService.setEnvValues(USER, agentId, {
      WEATHER_API_KEY: 'w-secret',
      MAIL_LOGIN: 'me'
    })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe(
      '# Credentials\nWEATHER_API_KEY=w-secret\nOTHER=keep # me\nMAIL_LOGIN=me\n'
    )
    expect(statSync(join(agentDir, ENV)).mode & 0o777).toBe(0o600)
    expect(states.find((s) => s.name === 'Weather')?.satisfied).toBe(true)
    expect(states.find((s) => s.name === 'Mail')?.presentKeys).toEqual(['MAIL_LOGIN'])
    expect(JSON.stringify(states)).not.toContain('w-secret')
  })

  it('an api_token slot with auth and declared fields: takes its PARAM names, and writes its auth lines with the token unless .env has a type', async () => {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.credentials = [
      { name: 'Jira', type: 'api_token', env_prefix: 'JIRA_', auth: { scheme: 'basic', username: '{param.email}' }, declared_fields: [{ key: 'email' }, { key: 'site', required: false }] },
      { name: 'Maps', type: 'api_token', env_prefix: 'MAPS_', fields: ['api_token'], auth: { scheme: 'query', query_param: 'key' } },
      { name: 'Plain', type: 'api_token', env_prefix: 'PLAIN_', fields: ['api_token'], auth: { scheme: 'bearer' } }
    ]
    writeFileSync(path, JSON.stringify(manifest, null, 2))
    const states = await localAgentService.setEnvValues(USER, agentId, { JIRA_API_TOKEN: 'tok', JIRA_PARAM_EMAIL: 'me@org.com', JIRA_PARAM_SITE: 'eu', PLAIN_API_TOKEN: 'p' })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe(
      'JIRA_API_TOKEN=tok\nJIRA_PARAM_EMAIL=me@org.com\nJIRA_PARAM_SITE=eu\nPLAIN_API_TOKEN=p\nJIRA_API_TOKEN_TYPE=basic\nJIRA_BASIC_USERNAME={param.email}\n'
    )
    expect(states.find((s) => s.name === 'Jira')?.satisfied).toBe(true)
    // A type the user set in .env is theirs: nothing is added.
    writeFileSync(join(agentDir, ENV), 'MAPS_API_TOKEN_TYPE=bearer\n')
    await localAgentService.setEnvValues(USER, agentId, { MAPS_API_TOKEN: 'm' })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('MAPS_API_TOKEN_TYPE=bearer\nMAPS_API_TOKEN=m\n')
    writeFileSync(join(agentDir, ENV), '')
    await localAgentService.setEnvValues(USER, agentId, { MAPS_API_TOKEN: 'm' })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('MAPS_API_TOKEN=m\nMAPS_API_TOKEN_TYPE=query\nMAPS_QUERY_PARAM_NAME=key\n')
    // An undeclared PARAM name is still refused.
    await expect(localAgentService.setEnvValues(USER, agentId, { JIRA_PARAM_OTHER: 'x' })).rejects.toThrow(/not a credential/)
  })

  it('creates the file when there is none', async () => {
    declare()
    await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'x' })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('WEATHER_API_KEY=x\n')
    expect(statSync(join(agentDir, ENV)).mode & 0o777).toBe(0o600)
  })

  it('refuses names the manifest does not declare, empty and multi-line values, writing nothing', async () => {
    declare()
    const refuse = async (values: unknown, pattern: RegExp): Promise<void> => {
      await expect(localAgentService.setEnvValues(USER, agentId, values)).rejects.toThrow(pattern)
      expect(existsSync(join(agentDir, ENV))).toBe(false)
    }
    await refuse({ PATH: 'x' }, /not a credential/)
    await refuse({ WEATHER_API_KEY: '' }, /empty/)
    await refuse({ WEATHER_API_KEY: '   ' }, /empty/)
    await refuse({ WEATHER_API_KEY: 'a\nMAIL_LOGIN=b' }, /single line/)
    await refuse({ WEATHER_API_KEY: 'a\u2028b' }, /single line/)
    await refuse({ WEATHER_API_KEY: 'a\0b' }, /single line/)
    await refuse({ WEATHER_API_KEY: 42 }, /empty/)
    await refuse({}, /Nothing/)
    await refuse(['x'], /Nothing/)
  })

  it('refuses every name for a slot with no fields, even one under its prefix', async () => {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.credentials = [{ name: 'Vendor', type: 'api_token', env_prefix: 'VENDOR_' }]
    writeFileSync(path, JSON.stringify(manifest, null, 2))
    for (const key of ['VENDOR_TOKEN', 'VENDOR', 'VENDOR_']) {
      await expect(localAgentService.setEnvValues(USER, agentId, { [key]: 'x' })).rejects.toThrow(/not a credential/)
    }
    expect(existsSync(join(agentDir, ENV))).toBe(false)
  })

  it('saves while a turn holds the agent, and leaves the turn its hold', async () => {
    declare()
    writeFileSync(join(agentDir, ENV), '# WEATHER_API_KEY=\n')
    const handle = turnLock.acquireShared(agentId, 'turn')
    try {
      await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'x' })
      expect(turnLock.isLocked(agentId)).toBe(true)
      expect(turnLock.isExclusivelyLocked(agentId)).toBe(false)
    } finally {
      handle.release()
    }
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('WEATHER_API_KEY=x\n')
    expect(turnLock.isLocked(agentId)).toBe(false)
  })

  it('refuses while the desktop holds the agent exclusively, and changes nothing', async () => {
    declare()
    writeFileSync(join(agentDir, ENV), '# WEATHER_API_KEY=\n')
    const handle = turnLock.acquire(agentId, 'editor')
    try {
      let refusal: unknown
      try {
        await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'x' })
      } catch (err) {
        refusal = err
      }
      expect(refusal).toMatchObject({ code: 'turn_in_progress', message: expect.stringMatching(/Nothing was changed/) })
    } finally {
      handle.release()
    }
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('# WEATHER_API_KEY=\n')
  })

  it('refuses a declared name that is not a plain variable name', async () => {
    const path = manifestPath(agentDir)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    manifest.credentials = [{ name: 'Odd', type: 'api_token', env_prefix: 'ODD-X=1 #', fields: ['key'] }]
    writeFileSync(path, JSON.stringify(manifest, null, 2))
    const declared = currentAgent().credentials[0].expectedKeys[0]
    expect(declared).toBe('ODD-X=1 #KEY')
    await expect(localAgentService.setEnvValues(USER, agentId, { [declared]: 'x' })).rejects.toThrow(/not a credential/)
    expect(existsSync(join(agentDir, ENV))).toBe(false)
  })

  it('says why a write failed when the system does', async () => {
    declare()
    mkdirSync(join(agentDir, 'credentials'), { recursive: true })
    chmodSync(join(agentDir, 'credentials'), 0o500)
    try {
      await expect(localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'x' })).rejects.toThrow(
        /you do not have permission to write/
      )
    } finally {
      chmodSync(join(agentDir, 'credentials'), 0o700)
    }
  })

  it('refuses when no ignore rule covers .env', async () => {
    declare()
    writeFileSync(join(agentDir, 'credentials/.gitignore'), '!.env\n')
    rmSync(join(agentDir, '.gitignore'), { force: true })
    rmSync(join(workshop, '.gitignore'), { force: true })
    await expect(localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'x' })).rejects.toThrow(/gitignore/i)
    expect(existsSync(join(agentDir, ENV))).toBe(false)
  })
  it('with Credentials Lock on never writes .env: the values go into the lock', async () => {
    declare()
    writeFileSync(join(agentDir, ENV), '# WEATHER_API_KEY=\n')
    desktopStateService.setCredentialsLock(agentDir, { lockAfterMs: 300_000 })
    try {
      await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'w-secret' })
      expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('# WEATHER_API_KEY=\n')
      expect(saveSetupValues).toHaveBeenCalledWith(agentId, agentDir, { WEATHER_API_KEY: 'w-secret' })
      // No file at all stays no file.
      rmSync(join(agentDir, ENV))
      await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'w-secret' })
      expect(existsSync(join(agentDir, ENV))).toBe(false)
      // Refused by the lock (an incomplete slot): the refusal reaches the caller, nothing is written.
      saveSetupValues.mockRejectedValueOnce(new LocalAgentError('invalid_input', 'Mail is not complete.'))
      await expect(localAgentService.setEnvValues(USER, agentId, { MAIL_LOGIN: 'me' })).rejects.toMatchObject({ code: 'invalid_input' })
      expect(existsSync(join(agentDir, ENV))).toBe(false)
      // Turned off while the save waited: nothing went into the lock, so `.env` takes the values.
      saveSetupValues.mockResolvedValueOnce('lock_off')
      await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'w-secret' })
      expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('WEATHER_API_KEY=w-secret\n')
    } finally {
      desktopStateService.setCredentialsLock(agentDir, null)
    }
  })

  it('a Credentials Lock write pushes local-agent:changed and re-asks the readiness at once', async () => {
    const { installEventPublisher } = await import('../../host/events')
    const { agentReadinessService } = await import('../agentReadinessService')
    const published: { channel: string; payload: unknown }[] = []
    installEventPublisher((channel, payload) => { published.push({ channel, payload }) })
    const refresh = vi.spyOn(agentReadinessService, 'refresh').mockResolvedValue(null)
    try {
      const root = agentRootRepo.getDefault(USER)!
      expect(localAgentService.credentialsLockWrote(USER, agentId)?.id).toBe(agentId)
      expect(published).toContainEqual({ channel: 'local-agent:changed', payload: { rootId: root.id, agentId, reason: 'rescan' } })
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledWith(USER, expect.objectContaining({ id: agentId }), { fresh: true }))
      // An agent that cannot be found: nothing, and no throw.
      expect(localAgentService.credentialsLockWrote(USER, 'folder:missing')).toBeNull()
    } finally {
      refresh.mockRestore()
      installEventPublisher(() => {})
    }
  })

  it('with the lock off writes .env and never the lock', async () => {
    declare()
    await localAgentService.setEnvValues(USER, agentId, { WEATHER_API_KEY: 'x' })
    expect(readFileSync(join(agentDir, ENV), 'utf8')).toBe('WEATHER_API_KEY=x\n')
    expect(saveSetupValues).not.toHaveBeenCalled()
  })
})

/**
 * "Stamp identity" and the jobs that already depend on the folder.
 *
 * Stamping changes a folder agent's identity — `folder:legacy:<rootId>:<name>`
 * becomes `folder:<uuid>` — and `rekeyFolderRow` moves the `job_agents` join
 * rows with it. A job's *synced* dependency, though, lives in `jobs.sync_deps`
 * as a descriptor keyed on the manifest id, and nothing rebuilt it: the stored
 * descriptor went on naming an id no row has.
 *
 * Two things followed, and the first is what the user sees. The job reported
 * "needs setup" about an agent sitting right there and working, with no action
 * in the app that would clear it. And the next edit to the job re-emitted
 * **both** descriptors — old and new produce different `agentIdentityKey`s, so
 * `remember()`'s dedupe does not merge them — leaving a ghost with no join row
 * that every later rebuild carried forward and every peer received.
 *
 * The job here is owned by a **different user id** from the agent on purpose.
 * A folder agent is a settings-scope row and a property of the machine; jobs
 * are profile-scoped. A repair that passed the agent's own `userId` to
 * `rebuildJobManifest` would find no job and return silently — a fix that looks
 * applied and does nothing — and under a fixture where both scopes were the
 * same string, no test could tell the difference.
 */
describe('stamp_identity with a job already depending on the folder', () => {
  const JOB_OWNER = 'profile-1'

  function writeLegacyManifest(): void {
    const manifest = readManifest(manifestPath(agentDir))
    delete manifest.id
    delete manifest.contract_version
    manifest.schema_version = 1
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  /** A legacy-indexed agent, and a job in another scope that depends on it. */
  function legacyAgentWithJob(): { legacyId: string; jobId: string } {
    writeLegacyManifest()
    scannerService.markAllRootsDirty()
    const legacyId = scannerService.scanRoot(USER, agentRootRepo.list(USER)[0]).agents[0].id

    const job = jobsRepo.create(JOB_OWNER, {
      type: 'local',
      title: 'Nightly check',
      prompt: 'Check the invoices'
    })
    jobAgentRepo.setAgentIds(job.id, [legacyId])
    rebuildJobManifest(JOB_OWNER, job.id)
    return { legacyId, jobId: job.id }
  }

  function folderDeps(jobId: string): Array<Record<string, unknown>> {
    const deps = jobsRepo.getById(JOB_OWNER, jobId)?.syncDeps?.deps ?? []
    return deps.filter(
      (d) => d.kind === 'agent' && d.source === 'folder'
    ) as unknown as Array<Record<string, unknown>>
  }

  function stamp(legacyId: string): string {
    const before = localAgentService.get(USER, legacyId)
    return localAgentService.updateField(USER, {
      agentId: legacyId,
      update: { field: 'stamp_identity' },
      expectedStamp: before.stamps[MANIFEST]!
    }).id
  }

  it('leaves the job resolvable instead of reporting setup it cannot need', () => {
    const { legacyId, jobId } = legacyAgentWithJob()
    // Sanity: before stamping, the job is fully set up.
    expect(
      manifestNeedsSetup(jobsRepo.getById(JOB_OWNER, jobId)?.syncDeps ?? null, buildResolveIndex(JOB_OWNER))
    ).toBe(false)

    stamp(legacyId)

    // The consequence first. The agent did not move, was not disabled and was
    // not deleted — the user pressed a button offered as a repair — so anything
    // but `false` here is the app contradicting itself on screen.
    expect(
      manifestNeedsSetup(jobsRepo.getById(JOB_OWNER, jobId)?.syncDeps ?? null, buildResolveIndex(JOB_OWNER))
    ).toBe(false)
  })

  it('re-keys the stored descriptor to the id the row now has', () => {
    const { legacyId, jobId } = legacyAgentWithJob()
    expect(folderDeps(jobId)[0].manifestId).toMatch(/^legacy:/)

    const newId = stamp(legacyId)

    expect(folderDeps(jobId)[0].manifestId).toBe(newId.replace('folder:', ''))
    expect(jobAgentRepo.listAgentIds(jobId)).toEqual([newId])
  })

  it('leaves exactly one folder descriptor behind, not a ghost beside it', () => {
    // The ghost is the expensive half: it has no join row and never will, so
    // every later rebuild carries it forward and every peer receives a job with
    // a dependency that cannot be satisfied anywhere.
    const { legacyId, jobId } = legacyAgentWithJob()
    stamp(legacyId)
    expect(folderDeps(jobId)).toHaveLength(1)
  })

  it('survives a second rebuild, which is where the carry-forward would resurrect it', () => {
    // `buildJobManifest` carries forward folder descriptors from the prior
    // manifest so an unresolvable dependency is not silently dropped. That is
    // correct, and it is also what would have preserved the stale id forever
    // had the rekey not repaired it at the source.
    const { legacyId, jobId } = legacyAgentWithJob()
    const newId = stamp(legacyId)
    rebuildJobManifest(JOB_OWNER, jobId)
    expect(folderDeps(jobId)).toHaveLength(1)
    expect(folderDeps(jobId)[0].manifestId).toBe(newId.replace('folder:', ''))
  })

  it('repairs a job in a scope the stamping caller does not hold', () => {
    // The job's owner is read off the job, never supplied by the caller. This
    // asserts it directly: the agent is stamped under `__default__` while the
    // job belongs to `profile-1`, and the repair still reaches it.
    const { legacyId, jobId } = legacyAgentWithJob()
    expect(jobsRepo.getById(USER, jobId)).toBeFalsy()
    const newId = stamp(legacyId)
    expect(folderDeps(jobId)[0].manifestId).toBe(newId.replace('folder:', ''))
  })
  it.each(['@assistant', 'Research'])('keeps a mode name %j this device could not resolve', (modeName) => {
    // A job pulled from mobile as the Assistant (or naming a mode this device
    // lacks) holds no local mode, so a rebuild from local state alone would
    // drop the sender's name on a repair the user never connected to the job.
    const { legacyId, jobId } = legacyAgentWithJob()
    const prior = jobsRepo.getById(JOB_OWNER, jobId)!.syncDeps!
    jobsRepo.setSyncDeps(JOB_OWNER, jobId, { ...prior, modeName })
    stamp(legacyId)
    expect(jobsRepo.getById(JOB_OWNER, jobId)?.syncDeps?.modeName).toBe(modeName)
    expect(folderDeps(jobId)).toHaveLength(1)
  })
})

/**
 * The init prompt — the briefing for an assistant Cinna cannot launch.
 *
 * The one thing worth testing is the entry document: the prompt's whole job is
 * to say "read this file", and naming a file the folder does not have would
 * send the assistant looking for the wrong thing. So the candidates are checked
 * against a real folder, in order, with each one removed in turn.
 */
describe('initPrompt', () => {
  it('names the folder, the agent and the entry document', () => {
    const prompt = localAgentService.initPrompt(USER, agentId)
    expect(prompt).toContain(`\`${agentDir}\``)
    expect(prompt).toContain('"Alpha"')
    expect(prompt).toContain('`AGENTS.md`')
    // The folder's own AGENTS.md routes on two roles; this prompt is always
    // the Builder one, and says so.
    expect(prompt).toContain('working *on* this agent, not running it')
  })

  it('falls back to CLAUDE.md when the folder has no AGENTS.md', () => {
    rmSync(join(agentDir, 'AGENTS.md'))
    const prompt = localAgentService.initPrompt(USER, agentId)
    expect(prompt).toContain('`CLAUDE.md`')
    expect(prompt).not.toContain('`AGENTS.md`')
  })

  it('points at the manifest and the workflow prompt when there is no entry document', () => {
    for (const file of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
      rmSync(join(agentDir, file), { force: true })
    }
    const prompt = localAgentService.initPrompt(USER, agentId)
    expect(prompt).toContain('`cinna-agent.json`')
    expect(prompt).toContain('`docs/WORKFLOW_PROMPT.md`')
  })

  it('keeps the last good name when the manifest is momentarily unparseable', () => {
    // The name comes from the index row, not from a fresh scan: a scan of this
    // folder is an `unreadableAgent` whose name is the directory basename
    // ('alpha'), which is not what the user calls this agent.
    writeFileSync(manifestPath(agentDir), '{ not json')
    expect(localAgentService.initPrompt(USER, agentId)).toContain('"Alpha"')
  })

  it('refuses a folder that is no longer on disk rather than briefing a dead path', () => {
    // The row outlives the directory (an unmounted volume, a folder moved
    // between rescans). Without the guard this reads as "a folder with no
    // entry document" and copies a confident prompt for a path that is gone.
    rmSync(agentDir, { recursive: true, force: true })
    expect(() => localAgentService.initPrompt(USER, agentId)).toThrow(/no longer there/)
  })

  it('refuses an agent that is not in the index', () => {
    expect(() => localAgentService.initPrompt(USER, 'folder:nope')).toThrow()
  })
})

/**
 * Adopting a folder, and unadopting one.
 *
 * The two halves that are genuinely new rather than a bare variant of something
 * kit agents already do: a pick that has to travel out to the renderer and back
 * without becoming a way to name any folder on disk, and a removal that means
 * two different things depending on which one the user chose.
 */
describe('adopting an existing folder', () => {
  let outside: string

  function bareAgent(relPath: string, body = '# Alpha\n\nDo alpha things.\n'): string {
    const dir = join(outside, ...relPath.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'AGENT.md'), body)
    return dir
  }

  beforeEach(() => {
    // Below a private parent, like `workshop`: `dirname(outside)` is picked, and scanned.
    outside = join(mkdtempSync(join(tmpdir(), 'cinna-adopt-')), 'outside')
    mkdirSync(outside)
  })
  afterEach(() => {
    rmSync(dirname(outside), { recursive: true, force: true })
  })

  it('previews what is in a folder without registering anything', () => {
    bareAgent('local_agents/alpha', '# Invoice watcher\n\nBody.\n')
    bareAgent('local_agents/beta')

    const pick = localAgentService.pickedAgentFolder(USER, outside)

    expect(pick.cancelled).toBe(false)
    if (pick.cancelled) return
    expect(pick.refusal).toBeNull()
    expect(pick.found.map((f) => f.relPath)).toEqual(['local_agents/alpha', 'local_agents/beta'])
    expect(pick.found[0].name).toBe('Invoice watcher')
    // Nothing registered, nothing written: the preview is a read.
    expect(localAgentService.listRoots(USER)).toHaveLength(1)
    expect(existsSync(join(outside, 'Local'))).toBe(false)
  })

  it('refuses a folder with nothing in it, as a state rather than a throw', () => {
    // The dialog stays open and says this (ux_rules rule 6). A rejection would
    // close the picker and leave the user with an error toast and no next step.
    const pick = localAgentService.pickedAgentFolder(USER, outside)
    expect(pick.cancelled).toBe(false)
    if (pick.cancelled) return
    // All three names: a user pointing at a folder of `CLAUDE.md` agents that
    // the walk cannot see must not be sent looking for an `AGENT.md` alone.
    expect(pick.refusal).toBe(
      "Nothing in this folder has an AGENT.md, AGENTS.md or CLAUDE.md. Choose the agent's own folder, or a folder that holds several of them."
    )
  })

  it('says why a kit folder’s own AGENTS.md and CLAUDE.md did not count', () => {
    // The user can see both files in the folder they picked; "nothing here has
    // one" would be false, and would not say where the folder belongs.
    writeFileSync(join(outside, 'AGENTS.md'), '# Workshop\n')
    writeFileSync(join(outside, 'CLAUDE.md'), '@AGENTS.md\n')
    mkdirSync(join(outside, '.cinna-kit'), { recursive: true })
    const workshop = localAgentService.pickedAgentFolder(USER, outside)
    if (workshop.cancelled) throw new Error('unexpected cancel')
    expect(workshop.refusal).toBe(
      'This is a Cinna agents folder: its AGENTS.md and CLAUDE.md guide building agents. Add it under Settings → Agents → Add an agents folder.'
    )

    rmSync(join(outside, '.cinna-kit'), { recursive: true })
    writeFileSync(join(outside, 'cinna-agent.json'), '{}\n')
    const agent = localAgentService.pickedAgentFolder(USER, outside)
    if (agent.cancelled) throw new Error('unexpected cancel')
    expect(agent.refusal).toBe(
      'This is a Cinna kit agent: its AGENTS.md and CLAUDE.md guide building it. Add the agents folder it lives in under Settings → Agents → Add an agents folder.'
    )

    // Only the files that are there. Mutation: name both whenever the folder
    // is kit-shaped, and each of these names a file the user cannot find.
    rmSync(join(outside, 'AGENTS.md'))
    const oneAgent = localAgentService.pickedAgentFolder(USER, outside)
    if (oneAgent.cancelled) throw new Error('unexpected cancel')
    expect(oneAgent.refusal).toBe(
      'This is a Cinna kit agent: its CLAUDE.md guides building it. Add the agents folder it lives in under Settings → Agents → Add an agents folder.'
    )

    rmSync(join(outside, 'cinna-agent.json'))
    mkdirSync(join(outside, '.cinna-kit'), { recursive: true })
    const oneWorkshop = localAgentService.pickedAgentFolder(USER, outside)
    if (oneWorkshop.cancelled) throw new Error('unexpected cancel')
    expect(oneWorkshop.refusal).toBe(
      'This is a Cinna agents folder: its CLAUDE.md guides building agents. Add it under Settings → Agents → Add an agents folder.'
    )

    // Neither file: the generic copy, which is then simply true.
    rmSync(join(outside, 'CLAUDE.md'))
    const none = localAgentService.pickedAgentFolder(USER, outside)
    if (none.cancelled) throw new Error('unexpected cancel')
    expect(none.refusal).toBe(
      "Nothing in this folder has an AGENT.md, AGENTS.md or CLAUDE.md. Choose the agent's own folder, or a folder that holds several of them."
    )
  })

  it('refuses a folder that overlaps a registered root', () => {
    // The security rule, checked while the dialog can still say so: every
    // registered root becomes an allowed area for the "open in…" path guard.
    const pick = localAgentService.pickedAgentFolder(USER, dirname(workshop))
    expect(pick.cancelled).toBe(false)
    if (pick.cancelled) return
    expect(pick.refusal).toMatch(/overlaps|already registered/i)
  })

  it('refuses a folder inside a SecureAgents folder (Agent Vault disks)', () => {
    // Cinna's own (marked), wherever it is…
    const marked = join(outside, 'SecureAgents', 'v1')
    mkdirSync(marked, { recursive: true })
    writeFileSync(join(outside, 'SecureAgents', '.cinna-vaults'), 'x')
    writeFileSync(join(marked, 'AGENT.md'), '# Not an agent\n')
    const pick = localAgentService.pickedAgentFolder(USER, marked)
    if (pick.cancelled) throw new Error('unexpected cancel')
    expect(pick.refusal).toMatch(/SecureAgents.*Agent Vault/)
    // …and one directly in a registered root, marker or not.
    const inRoot = join(workshop, 'SecureAgents')
    mkdirSync(inRoot, { recursive: true })
    const rootPick = localAgentService.pickedAgentFolder(USER, inRoot)
    if (rootPick.cancelled) throw new Error('unexpected cancel')
    expect(rootPick.refusal).toMatch(/SecureAgents.*Agent Vault/)
  })

  it('will not adopt a path the picker did not just return', () => {
    // The whole reason the pick is recorded. Without it, splitting the adopt
    // into two calls would make `folder-add` a channel that registers any
    // directory a renderer names.
    bareAgent('alpha')
    expect(() =>
      localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['alpha'] })
    ).toThrow(/picked/i)
  })

  it('adopts the ticked agents and hides the rest, without writing into the folder', () => {
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    localAgentService.pickedAgentFolder(USER, outside)

    const { root, agentIds } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })

    expect(root.kind).toBe('external')
    expect(root.agentCount).toBe(1)
    expect(root.hiddenAgentCount).toBe(1)
    // Returned so the dialog can land the user on what they just added.
    expect(agentIds).toHaveLength(1)
    const agents = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)
    expect(agents.map((a) => a.slug)).toEqual(['alpha'])
    // Not converted: no templates, no `.cinna-kit/`, no `Local/`, and no
    // `app-data/` in either agent folder.
    expect(existsSync(join(outside, '.cinna-kit'))).toBe(false)
    expect(existsSync(join(outside, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(outside, 'local_agents', 'alpha', 'app-data'))).toBe(false)
  })

  it('refuses when the folder has gone between the preview and the confirm', () => {
    // The preview and the adopt are separate calls, so the user can eject the
    // volume, move the folder or delete it in between. Without this the dialog
    // closed on success, no agent appeared, nothing said why, and a registered
    // root with no agents was left behind — which then refused the next attempt
    // for overlapping itself.
    bareAgent('alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    rmSync(outside, { recursive: true, force: true })

    expect(() =>
      localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['alpha'] })
    ).toThrow(/no longer there/i)
    // And nothing is left registered, so choosing the folder again is possible.
    expect(localAgentService.listRoots(USER).map((r) => r.path)).not.toContain(outside)
  })

  it('takes a name for a single adopted folder', () => {
    bareAgent('.', '# From the file\n')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root, agentIds } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['.'],
      name: 'My agent'
    })
    const [agent] = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)
    expect(agent.name).toBe('My agent')
    expect(agentIds).toEqual([agent.id])
  })

  it('counts a root the same whether the scan is cached or cold', () => {
    // The settings row's counts come off the cached scan, so the tree is not
    // walked again on every `local-agent:list`. The fallback for a root never
    // scanned in this process has to give the *same* answer — two independent
    // counts of the same thing is how they drift, and the drift would show as a
    // settings row disagreeing with the sidebar it sits beside.
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    bareAgent('local_agents/gamma')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha', 'local_agents/beta']
    })

    const warm = localAgentService.listRoots(USER).find((entry) => entry.id === root.id)
    expect(warm).toMatchObject({ agentCount: 2, hiddenAgentCount: 1, truncated: false })

    // Cold: no cached scan for this root, so `toDto` walks instead.
    scannerService.markAllRootsDirty()
    const cold = localAgentService.listRoots(USER).find((entry) => entry.id === root.id)
    expect(cold).toMatchObject({
      agentCount: warm?.agentCount,
      hiddenAgentCount: warm?.hiddenAgentCount,
      truncated: warm?.truncated
    })
  })

  it('re-picking a registered folder offers its agents again, ticked as they stand', () => {
    // This used to be the first refusal on the list, and it closed the only
    // door there was: a user who ticked one agent out of three had no way to
    // add a second later. The ⋯ menu removes one at a time and Settings' "Add
    // them" restores all of them at once; this is the only surface that lists
    // them individually.
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })

    const again = localAgentService.pickedAgentFolder(USER, outside)
    expect(again.cancelled).toBe(false)
    if (again.cancelled) return
    expect(again.refusal).toBeNull()
    expect(again.reselecting).toEqual({ rootId: root.id, label: basename(outside) })
    // What is in the app, per row — the dialog ticks from this.
    expect(again.found.map((f) => [f.relPath, f.alreadyAdded])).toEqual([
      ['local_agents/alpha', true],
      ['local_agents/beta', false]
    ])
  })

  it('lists an AGENT.md agent that lands inside a CLAUDE.md folder the user unticked', () => {
    // Unticking writes `hidden: true` for the folder. That says "declined", so
    // it must not keep the folder an agent once an `AGENT.md` appears below it
    // (one `git pull` away). Mutation: count any state file as known, and the
    // re-pick offers the declined `svc` again while `svc/bot` is never listed.
    // `svc/bot` rather than deeper: the walk reaches two levels below the root.
    mkdirSync(join(outside, 'svc'), { recursive: true })
    writeFileSync(join(outside, 'svc', 'CLAUDE.md'), '# Service\n')
    const alpha = bareAgent('alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['alpha'] })
    expect(desktopStateService.read(join(outside, 'svc'), 'bare').hidden).toBe(true)

    const bot = bareAgent('svc/bot')
    const again = localAgentService.pickedAgentFolder(USER, outside)
    if (again.cancelled) throw new Error('unexpected cancel')
    expect(again.found.map((f) => [f.relPath, f.alreadyAdded])).toEqual([
      ['alpha', true],
      ['svc/bot', false]
    ])

    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['alpha', 'svc/bot']
    })
    const agents = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)
    expect(agents.map((a) => a.path).sort()).toEqual([alpha, bot].sort())
  })

  it('previews a re-selected root exactly as its rescan indexes it, keeping a known CLAUDE.md agent', () => {
    // The preview and the scan must walk alike, or the dialog ticks rows that
    // are not what adopting indexes. Mutation: drop `keep` from the preview's
    // walk, and it offers `sub/x` in place of the adopted `.` the rescan keeps.
    writeFileSync(join(outside, 'CLAUDE.md'), '# Repo helper\n')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['.'] })
    // Known by its index row alone, which only the re-selecting root can see.
    expect(existsSync(desktopStatePath(outside, 'bare'))).toBe(false)

    bareAgent('sub/x')
    const again = localAgentService.pickedAgentFolder(USER, outside)
    if (again.cancelled) throw new Error('unexpected cancel')
    scannerService.markRootDirty(root.id)
    const rescan = scannerService.scanRoot(USER, agentRootRepo.getOwned(USER, root.id)!)

    expect(again.reselecting?.rootId).toBe(root.id)
    expect(again.found.map((f) => f.relPath)).toEqual(['.'])
    expect(again.found.map((f) => f.path)).toEqual(rescan.agents.map((a) => a.path))
    expect(
      agentRepo
        .listFolder(USER)
        .filter((r) => r.localRootId === root.id)
        .map((r) => r.localPath)
    ).toEqual([outside])
  })

  it('adds the agent left out the first time, and keeps the one already there', () => {
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    localAgentService.pickedAgentFolder(USER, outside)
    const first = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })

    localAgentService.pickedAgentFolder(USER, outside)
    const { root, agentIds } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha', 'local_agents/beta']
    })

    // The same root, not a second one registered over the same folder.
    expect(root.id).toBe(first.root.id)
    expect(localAgentService.listRoots(USER).filter((r) => r.path === outside)).toHaveLength(1)
    const agents = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)
    expect(agents.map((a) => a.slug).sort()).toEqual(['alpha', 'beta'])
    // Newly added first, so the dialog lands on the agent the user came back
    // for rather than on one they already had (ux_rules rule 3).
    expect(agentIds[0]).toBe(agents.find((a) => a.slug === 'beta')?.id)
  })

  it('takes an agent out of the list when it is unticked, leaving the folder alone', () => {
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    localAgentService.pickedAgentFolder(USER, outside)
    const first = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha', 'local_agents/beta']
    })

    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/beta']
    })

    expect(root.id).toBe(first.root.id)
    const agents = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)
    expect(agents.map((a) => a.slug)).toEqual(['beta'])
    // Removed from the list, never from the disk — the promise the whole
    // external-root shape rests on.
    expect(existsSync(join(outside, 'local_agents', 'alpha', 'AGENT.md'))).toBe(true)
    expect(existsSync(join(outside, 'local_agents', 'alpha', 'app-data'))).toBe(false)
  })

  it('keeps a registered root when the folders ticked in a re-pick have gone', () => {
    // The zero-indexed guard drops a root this call created, because a dialog
    // that closes on a folder that never appeared leaves a root nothing can
    // explain. A root that was already there is a different thing: dropping it
    // would take the watcher, the git update check and every other agent in the
    // repository with it.
    bareAgent('local_agents/alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })

    localAgentService.pickedAgentFolder(USER, outside)
    rmSync(join(outside, 'local_agents'), { recursive: true, force: true })
    expect(() =>
      localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['local_agents/alpha'] })
    ).toThrow(/no longer there|none of those agents could be read/i)
    expect(localAgentService.listRoots(USER).map((r) => r.id)).toContain(root.id)
  })

  it('keeps the user’s own name for an agent it puts back through the dialog', () => {
    // The dialog's Name field is prefilled from the folder, and re-picking used
    // to send it back — renaming an agent the user had named themselves, from a
    // surface that says nothing about names. The name is theirs; only an agent
    // being *added* takes one from this call.
    bareAgent('local_agents/alpha', '# Deploy Helper\n')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })
    const agentId = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)[0].id
    localAgentService.renameAgent(USER, agentId, 'Support Bot')

    // The picker offers the name the user knows, not the file's heading.
    const again = localAgentService.pickedAgentFolder(USER, outside)
    expect(again.cancelled).toBe(false)
    if (again.cancelled) return
    expect(again.found[0].name).toBe('Support Bot')

    localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha'],
      name: 'Deploy Helper'
    })
    expect(localAgentService.get(USER, agentId).name).toBe('Support Bot')
  })

  it('gives an agent put back through the dialog its engine sessions again', () => {
    // The same undo as Settings → "Add them", which reseeds. Without it the
    // chats re-bind and look intact while the next message opens a fresh engine
    // session — the model has forgotten the conversation still on screen.
    bareAgent('local_agents/alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })
    const agentId = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)[0].id
    const chatId = chatRepo.create(USER, { title: 'With the bare agent' }).id
    agentSessionRepo.upsert({
      chatId,
      agentId,
      contextId: 'ses_engine_1',
      taskId: null,
      taskState: null
    })
    desktopStateService.patch(join(outside, 'local_agents', 'alpha'), 'bare', {
      sessions: { [chatId]: { sessionId: 'ses_engine_1', updatedAt: Date.now() } }
    })

    localAgentService.pickedAgentFolder(USER, outside)
    localAgentService.addAgentFolder(USER, { path: outside, relPaths: [] })
    expect(agentSessionRepo.getByChatAndAgent(chatId, agentId)).toBeUndefined()

    localAgentService.pickedAgentFolder(USER, outside)
    localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['local_agents/alpha'] })
    expect(agentSessionRepo.getByChatAndAgent(chatId, agentId)?.contextId).toBe('ses_engine_1')
  })

  it('changes nothing at all when one of the agents it would remove is busy', () => {
    // The locks were taken one at a time, and `acquire` throws: the first agent
    // was already hidden on disk when the second refused, so the dialog said
    // "nothing was changed" over a folder where something had been — and the
    // index was never reconciled, so it vanished at the next unrelated rescan.
    bareAgent('local_agents/alpha')
    bareAgent('local_agents/beta')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha', 'local_agents/beta']
    })
    const beta = localAgentService
      .list(USER)
      .agents.filter((a) => a.rootId === root.id)
      .find((a) => a.slug === 'beta')
    const handle = turnLock.acquire(beta!.id, 'turn')

    localAgentService.pickedAgentFolder(USER, outside)
    expect(() =>
      localAgentService.addAgentFolder(USER, { path: outside, relPaths: [] })
    ).toThrow(/busy right now/i)
    handle.release()

    // Both still there, and alpha's state file untouched — not hidden by a call
    // that reported doing nothing.
    expect(
      localAgentService
        .list(USER)
        .agents.filter((a) => a.rootId === root.id)
        .map((a) => a.slug)
        .sort()
    ).toEqual(['alpha', 'beta'])
    expect(
      desktopStateService.read(join(outside, 'local_agents', 'alpha'), 'bare').hidden
    ).toBe(false)
  })

  it('empties the list on purpose without dropping the root', () => {
    // "Take all of these out" is a real answer from this dialog, and the way
    // back is Settings → "Add them" — which needs the root to still be there.
    bareAgent('local_agents/alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })

    localAgentService.pickedAgentFolder(USER, outside)
    const result = localAgentService.addAgentFolder(USER, { path: outside, relPaths: [] })

    expect(result.agentIds).toEqual([])
    expect(localAgentService.listRoots(USER).map((r) => r.id)).toContain(root.id)
    expect(localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)).toHaveLength(0)
    expect(localAgentService.restoreHiddenAgents(USER, root.id)).toEqual({ restored: 1 })
  })

  it('refuses an empty selection on a first adopt, where there is nothing to adopt', () => {
    bareAgent('local_agents/alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    expect(() =>
      localAgentService.addAgentFolder(USER, { path: outside, relPaths: [] })
    ).toThrow(/at least one/i)
  })

  it('still refuses a folder that merely overlaps a registered root', () => {
    // Re-selection is the *same* folder. A parent or a child of a registered
    // root is still the security rule's business: registering it would widen
    // the "open in…" path guard over the whole subtree.
    bareAgent('local_agents/alpha')
    localAgentService.pickedAgentFolder(USER, outside)
    localAgentService.addAgentFolder(USER, { path: outside, relPaths: ['local_agents/alpha'] })

    const parent = localAgentService.pickedAgentFolder(USER, dirname(outside))
    expect(parent.cancelled).toBe(false)
    if (parent.cancelled) return
    expect(parent.refusal).toMatch(/overlaps/i)
    expect(parent.reselecting).toBeNull()
  })
})

/**
 * A bare agent whose instructions are a `CLAUDE.md`. The reader, the editor and
 * the briefing each have to use the file the folder actually has — a static
 * `AGENT.md` path reads nothing, and a write to it would create a second file
 * claiming to be the system prompt.
 */
describe('a bare agent defined by CLAUDE.md', () => {
  let outside: string
  let bareId: string
  let bareDir: string

  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), 'cinna-bare-claude-'))
    bareDir = join(outside, 'support')
    mkdirSync(bareDir, { recursive: true })
    writeFileSync(join(bareDir, 'CLAUDE.md'), '# Support\n\nAnswer tickets.\n')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['support']
    })
    bareId = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)[0].id
  })
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true })
  })

  it('reads the Instructions document from CLAUDE.md', () => {
    // Mutation: a static `AGENT.md` path, and the Prompts tab shows "This
    // folder has no …" over a folder whose instructions are right there.
    const doc = localAgentService.readDoc(USER, bareId, 'bare_prompt')
    expect(doc.relPath).toBe('CLAUDE.md')
    expect(doc.text).toContain('Answer tickets.')
    expect(doc.stamp).not.toBeNull()
    // The same key the DTO's stamps use, which is what the editor saves against.
    expect(localAgentService.get(USER, bareId).stamps[doc.relPath]).toEqual(doc.stamp)
  })

  it('saves an Instructions edit into CLAUDE.md, never into a new AGENT.md', () => {
    const agent = localAgentService.get(USER, bareId)
    expect(agent.instructionsFile).toBe('CLAUDE.md')

    const saved = localAgentService.updateField(USER, {
      agentId: bareId,
      update: { field: 'bare_prompt', value: '# Support\n\nAnswer tickets within a day.\n' },
      expectedStamp: agent.stamps['CLAUDE.md']!
    })

    expect(readFileSync(join(bareDir, 'CLAUDE.md'), 'utf8')).toContain('within a day')
    expect(existsSync(join(bareDir, 'AGENT.md'))).toBe(false)
    expect(saved.stamps['CLAUDE.md']).not.toEqual(agent.stamps['CLAUDE.md'])
  })

  it('refuses a save read from a file the folder no longer runs on', () => {
    // An `AGENT.md` added beside it now wins. The editor's stamp was taken from
    // `CLAUDE.md`, so writing its text over `AGENT.md` would clobber a file the
    // user never saw in the editor. Mutation: trust the stamp's file rather than
    // resolving at write time — or skip the guard — and one of these fails.
    const agent = localAgentService.get(USER, bareId)
    writeFileSync(join(bareDir, 'AGENT.md'), '# Newer\n')

    expect(() =>
      localAgentService.updateField(USER, {
        agentId: bareId,
        update: { field: 'bare_prompt', value: 'overwritten' },
        expectedStamp: agent.stamps['CLAUDE.md']!
      })
    ).toThrow(/changed on disk/)
    expect(readFileSync(join(bareDir, 'AGENT.md'), 'utf8')).toBe('# Newer\n')
    expect(readFileSync(join(bareDir, 'CLAUDE.md'), 'utf8')).toContain('Answer tickets.')
  })

  it('briefs an assistant from CLAUDE.md when the folder has no README', () => {
    expect(localAgentService.initPrompt(USER, bareId)).toContain('Read `CLAUDE.md` in that folder first')
  })
})

describe('removing a bare agent', () => {
  let outside: string
  let bareId: string
  let bareDir: string

  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), 'cinna-bare-del-'))
    bareDir = join(outside, 'local_agents', 'alpha')
    mkdirSync(bareDir, { recursive: true })
    writeFileSync(join(bareDir, 'AGENT.md'), '# Alpha\n')
    localAgentService.pickedAgentFolder(USER, outside)
    const { root } = localAgentService.addAgentFolder(USER, {
      path: outside,
      relPaths: ['local_agents/alpha']
    })
    bareId = localAgentService.list(USER).agents.filter((a) => a.rootId === root.id)[0].id
    trash.mockReset()
    trash.mockResolvedValue(undefined)
  })
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true })
  })

  it('removes only the list entry, leaving the folder exactly as it was', async () => {
    const result = await localAgentService.delete(USER, { agentId: bareId, trashFolder: false })

    expect(result).toEqual({ agentId: bareId, trashed: false })
    expect(trash).not.toHaveBeenCalled()
    expect(existsSync(join(bareDir, 'AGENT.md'))).toBe(true)
    expect(agentRepo.getOwned(USER, bareId)).toBeUndefined()
    // And it stays gone across a rescan, which is what makes the choice mean
    // something: the walk finds the folder every time.
    localAgentService.rescan(USER)
    expect(agentRepo.getOwned(USER, bareId)).toBeUndefined()
  })

  it('trashes the folder when that is what was chosen, and takes its state with it', async () => {
    // The state file is the sharp half. It lives under `userData`, keyed on the
    // folder's *realpath*, so it does not go to the Trash with the folder — and
    // left behind it is adopted wholesale by whatever the user next creates at
    // that path: its sessions, its agent token and every standing permission
    // grant. The path therefore has to be resolved before the folder moves;
    // resolving it afterwards silently derives a different key on any machine
    // where a component is a symlink, which on macOS is every temp directory.
    desktopStateService.patch(bareDir, 'bare', { agentToken: 'tok', displayName: 'Doomed' })
    const stateFile = desktopStatePath(bareDir, 'bare')
    expect(existsSync(stateFile)).toBe(true)
    // The fake `shell.trashItem` does not remove anything, so the folder is
    // taken out here — otherwise the ordering bug cannot show itself.
    trash.mockImplementationOnce(async (path: string) => {
      rmSync(path, { recursive: true, force: true })
    })

    const result = await localAgentService.delete(USER, { agentId: bareId, trashFolder: true })

    expect(result).toEqual({ agentId: bareId, trashed: true })
    expect(trash).toHaveBeenCalledWith(bareDir)
    expect(existsSync(stateFile)).toBe(false)
  })

  it('refuses to remove a kit agent from the list alone', async () => {
    // Its row is a derived index over its folder, so the next scan would put it
    // straight back. A removal that undoes itself is worse than a refusal.
    await expect(
      localAgentService.delete(USER, { agentId, trashFolder: false })
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(agentRepo.getOwned(USER, agentId)).toBeDefined()
  })

  it('refuses the kit rename for a bare agent, whose folder it never moves', async () => {
    await expect(
      localAgentService.renameKitAgent(USER, {
        agentId: bareId,
        name: 'Invoice watcher',
        renameFolder: true,
        expectedStamp: { mtimeMs: 0, size: 0, hash: '' }
      })
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(existsSync(bareDir)).toBe(true)
  })

  it('renames a bare agent without writing into its folder', () => {
    const renamed = localAgentService.renameAgent(USER, bareId, 'Invoice watcher')

    expect(renamed.name).toBe('Invoice watcher')
    expect(agentRepo.getOwned(USER, bareId)?.name).toBe('Invoice watcher')
    expect(existsSync(join(bareDir, 'app-data'))).toBe(false)
    // Survives a rescan — the name is the user's, not the file's.
    localAgentService.rescan(USER)
    expect(localAgentService.get(USER, bareId).name).toBe('Invoice watcher')
  })

  it('clears the name back to the heading in AGENT.md', () => {
    // The card offers this, and it is the only way back to a name that
    // *follows the file*: the scan prefers a stored name over the heading, so
    // re-typing the heading by hand pins the name to a string that happens to
    // match and stops following the moment the heading changes again. Clearing
    // used to silently revert the field, so the user read it as a typo of their
    // own and the rename was permanent for the life of the folder.
    localAgentService.renameAgent(USER, bareId, 'Support (old)')
    expect(localAgentService.get(USER, bareId).name).toBe('Support (old)')

    writeFileSync(join(bareDir, 'AGENT.md'), '# Support, properly named\n')
    scannerService.markAllRootsDirty()
    // Still pinned: a stored name outranks the file.
    expect(localAgentService.get(USER, bareId).name).toBe('Support (old)')

    const cleared = localAgentService.renameAgent(USER, bareId, null)
    expect(cleared.name).toBe('Support, properly named')
    // And it follows the file from now on, which re-typing the heading by hand
    // would not have done.
    writeFileSync(join(bareDir, 'AGENT.md'), '# Renamed again upstream\n')
    scannerService.markAllRootsDirty()
    expect(localAgentService.get(USER, bareId).name).toBe('Renamed again upstream')
  })

  it('saves a bare agent’s runtime beside a running turn, keeping the session that turn recorded', () => {
    const turn = turnLock.acquireShared(bareId, 'turn')
    try {
      desktopStateService.patch(bareDir, 'bare', { sessions: { c: { sessionId: 'ses', updatedAt: 1 } } })
      localAgentService.setBareRuntime(USER, bareId, { engine: 'claude', credential: null, modelId: 'haiku', complexity: null })
      expect(desktopStateService.read(bareDir, 'bare')).toMatchObject({ runtime: { engine: 'claude', model: 'haiku' }, sessions: { c: { sessionId: 'ses' } } })
    } finally {
      turn.release()
    }
    const work = turnLock.acquire(bareId, 'delete')
    try {
      expect(() => localAgentService.setBareRuntime(USER, bareId, { engine: null, credential: null, modelId: null, complexity: null }))
        .toThrow(expect.objectContaining({ code: 'turn_in_progress' }))
    } finally {
      work.release()
    }
  })

  it('keeps a bare agent’s runtime out of its folder and through a rescan', () => {
    const saved = localAgentService.setBareRuntime(USER, bareId, {
      engine: null,
      credential: 'Anthropic',
      modelId: null,
      complexity: 'medium'
    })

    expect(saved.runtime).toEqual({ credential: 'Anthropic', complexity: 'medium' })
    // The promise the whole external-root shape rests on: nothing is written
    // into the folder the user adopted, not even for a setting of ours.
    expect(existsSync(join(bareDir, 'app-data'))).toBe(false)
    expect(existsSync(join(bareDir, 'cinna-agent.json'))).toBe(false)
    // A rebuildable index over the files cannot recover this, so like the name
    // and `hidden` it has to survive a scan that re-reads the folder.
    localAgentService.rescan(USER)
    expect(localAgentService.get(USER, bareId).runtime).toEqual({
      credential: 'Anthropic',
      complexity: 'medium'
    })

    // Clearing it is a real state, not a no-op: the agent goes back to the
    // Default runtime, which is what `null` means everywhere else too.
    const cleared = localAgentService.setBareRuntime(USER, bareId, {
      engine: null,
      credential: null,
      modelId: null,
      complexity: null
    })
    expect(cleared.runtime).toBeNull()
  })

  it('moves a bare agent’s row to the engine chosen for it', () => {
    // The state file is outside the folder, so no watcher event follows the
    // click; the row has to be written on the way out.
    localAgentService.setBareRuntime(USER, bareId, {
      engine: 'claude',
      credential: null,
      modelId: null,
      complexity: null
    })
    expect(agentRepo.getOwned(USER, bareId)?.driverConfig?.launcher).toBe('claude')
  })

  it('refuses a runtime naming both a model and a tier, wherever it is stored', () => {
    // The same check the manifest writer runs. A second writer that skipped it
    // would be the place the rule quietly stops applying.
    expect(() =>
      localAgentService.setBareRuntime(USER, bareId, {
        engine: null,
        credential: null,
        modelId: 'claude-sonnet-4-5',
        complexity: 'complex'
      })
    ).toThrow(/model or a work complexity/)
  })

  it('refuses to set a kit agent’s runtime through this path', () => {
    // A kit agent's runtime is a block in its manifest, written under a stamp.
    // This channel carries none, so it would clobber an assistant's edit.
    expect(() =>
      localAgentService.setBareRuntime(USER, agentId, {
        engine: null,
        credential: 'Anthropic',
        modelId: null,
        complexity: null
      })
    ).toThrow(/manifest/i)
  })

  it('keeps who answers a Claude agent’s asks beside its grants, for either kind of folder', () => {
    // A bare folder's choice lands under `userData`; the folder is untouched.
    const bare = localAgentService.setClaudeApproval(USER, bareId, 'ask')
    expect(bare.desktop.claudeApproval).toBe('ask')
    expect(existsSync(join(bareDir, 'app-data'))).toBe(false)
    localAgentService.rescan(USER)
    expect(localAgentService.get(USER, bareId).desktop.claudeApproval).toBe('ask')

    // A kit folder's lands in its own `app-data/desktop.json` — the desktop's
    // file, not the manifest, so no stamp and no refusal on this path.
    const kit = localAgentService.setClaudeApproval(USER, agentId, 'ask')
    expect(kit.desktop.claudeApproval).toBe('ask')
    expect(existsSync(join(kit.path, 'app-data', 'desktop.json'))).toBe(true)
    expect(localAgentService.get(USER, agentId).runtime?.engine).toBeUndefined()

    // Clearing is a real state: back to following the default.
    expect(localAgentService.setClaudeApproval(USER, agentId, null).desktop.claudeApproval).toBeNull()
  })

  it('tells the windows of each engine’s approval save, which the watcher never sees', async () => {
    const { onPublishedEvent } = await import('../../host/events')
    const { LOCAL_AGENT_CHANGED_CHANNEL } = await import('../../../shared/localAgents')
    const told: unknown[] = []
    const off = onPublishedEvent(LOCAL_AGENT_CHANGED_CHANNEL, (payload) => told.push(payload))
    localAgentService.setClaudeApproval(USER, agentId, 'ask')
    localAgentService.setCodexApproval(USER, agentId, 'auto')
    localAgentService.setAntigravityApproval(USER, agentId, 'auto')
    off()
    expect(told).toEqual(Array(3).fill(expect.objectContaining({ agentId, reason: 'rescan' })))
  })

  it('refuses an approval setting it does not know, rather than storing it', () => {
    // The SDK's own vocabulary has two members that would take the desktop out
    // of the decision entirely. They are not this setting's values.
    expect(() =>
      localAgentService.setClaudeApproval(USER, bareId, 'bypassPermissions')
    ).toThrow(/approval setting/)
    expect(localAgentService.get(USER, bareId).desktop.claudeApproval).toBeNull()
  })

  it('refuses to rename a kit agent through this path', () => {
    // A kit agent's name lives in its manifest, and that write is stamp-guarded
    // so an assistant's edit cannot be clobbered. This channel carries no stamp.
    expect(() => localAgentService.renameAgent(USER, agentId, 'Nope')).toThrow(/manifest/i)
  })

  it('puts an agent’s engine sessions back with it', async () => {
    // The chats re-bind on their own — `chats.agent_id` declares no FK and the
    // id is positional — but `a2a_sessions` cascades away with the row, so
    // without this a restored agent's conversations silently start a fresh
    // engine session and the model has forgotten everything, ten seconds after
    // the user undid the removal that caused it.
    const chatId = chatRepo.create(USER, { title: 'With the bare agent' }).id
    agentSessionRepo.upsert({
      chatId,
      agentId: bareId,
      contextId: 'ses_engine_1',
      taskId: null,
      taskState: null
    })
    desktopStateService.patch(bareDir, 'bare', {
      sessions: { [chatId]: { sessionId: 'ses_engine_1', updatedAt: Date.now() } }
    })

    const rootId = localAgentService.get(USER, bareId).rootId
    await localAgentService.delete(USER, { agentId: bareId, trashFolder: false })
    expect(agentSessionRepo.getByChatAndAgent(chatId, bareId)).toBeUndefined()

    localAgentService.restoreHiddenAgents(USER, rootId)
    expect(agentSessionRepo.getByChatAndAgent(chatId, bareId)?.contextId).toBe('ses_engine_1')
  })

  it('puts back everything that was removed from one root’s list', async () => {
    // Without this, "remove from the list" is a one-way door: the folder is
    // still on disk and every rescan keeps skipping it, with nothing anywhere
    // that can bring it back short of re-picking the whole folder.
    const rootId = localAgentService.get(USER, bareId).rootId
    await localAgentService.delete(USER, { agentId: bareId, trashFolder: false })
    expect(localAgentService.list(USER).agents.filter((a) => a.rootId === rootId)).toHaveLength(0)

    expect(localAgentService.restoreHiddenAgents(USER, rootId)).toEqual({ restored: 1 })
    const back = localAgentService.list(USER).agents.filter((a) => a.rootId === rootId)
    expect(back).toHaveLength(1)
    // The same agent, not a new one: the id is positional, so its chats and
    // sessions come back with it.
    expect(back[0].id).toBe(bareId)
  })
})

describe('renameKitAgent', () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tester',
    GIT_AUTHOR_EMAIL: 'tester@example.test',
    GIT_COMMITTER_NAME: 'Tester',
    GIT_COMMITTER_EMAIL: 'tester@example.test',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null'
  }
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV })

  const renamedDir = (): string => join(workshop, 'Local', 'invoice-watcher')

  function rename(name: string, renameFolder: boolean, id = agentId) {
    const agent = localAgentService.get(USER, id)
    return localAgentService.renameKitAgent(USER, {
      agentId: id,
      name,
      renameFolder,
      expectedStamp: agent.stamps[MANIFEST]!
    })
  }

  it('renames the agent and leaves the folder where it is', async () => {
    const dto = await rename('Invoice watcher', false)

    expect(dto.id).toBe(agentId)
    expect(dto.name).toBe('Invoice watcher')
    expect(dto.path).toBe(agentDir)
    const manifest = readManifest(manifestPath(agentDir))
    expect(manifest.name).toBe('Invoice watcher')
    expect(manifest.slug).toBe('alpha')
    expect(existsSync(renamedDir())).toBe(false)
  })

  it('moves the folder, writes name and slug, and keeps the same row', async () => {
    const raw = JSON.parse(readFileSync(manifestPath(agentDir), 'utf8'))
    raw.some_future_key = { kept: true }
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(raw, null, 2)}\n`)
    const keysBefore = Object.keys(raw)

    const dto = await rename('Invoice watcher', true)

    expect(existsSync(agentDir)).toBe(false)
    expect(dto.path).toBe(renamedDir())
    expect(dto.id).toBe(agentId)
    expect(dto.slug).toBe('invoice-watcher')
    expect(dto.readiness).not.toBe('invalid')
    const manifest = readManifest(manifestPath(renamedDir()))
    expect(manifest.name).toBe('Invoice watcher')
    expect(manifest.slug).toBe('invoice-watcher')
    expect(manifest.some_future_key).toEqual({ kept: true })
    expect(Object.keys(manifest)).toEqual(keysBefore)
    const rows = agentRepo.listFolder(USER)
    expect(rows.map((row) => row.id)).toEqual([agentId])
    expect(rows[0].localPath).toBe(renamedDir())
    expect(localAgentService.get(USER, agentId).path).toBe(renamedDir())
    expect(turnLock.isLocked(agentId)).toBe(false)
  })

  it('refuses a target folder that already exists, and moves nothing', async () => {
    mkdirSync(renamedDir())
    writeFileSync(join(renamedDir(), 'keep.txt'), 'mine\n')

    await expect(rename('Invoice watcher', true)).rejects.toMatchObject({
      code: 'already_exists',
      message: 'A folder named invoice-watcher already exists.'
    })
    expect(existsSync(manifestPath(agentDir))).toBe(true)
    expect(readManifest(manifestPath(agentDir)).name).toBe('Alpha')
    expect(readFileSync(join(renamedDir(), 'keep.txt'), 'utf8')).toBe('mine\n')
  })

  it('refuses to move a legacy folder, whose id is its folder name', async () => {
    const manifest = readManifest(manifestPath(agentDir))
    delete manifest.id
    delete manifest.contract_version
    manifest.schema_version = 1
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)
    scannerService.markAllRootsDirty()
    const legacyId = scannerService.scanRoot(USER, agentRootRepo.list(USER)[0]).agents[0].id

    await expect(rename('Invoice watcher', true, legacyId)).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringMatching(/Stamp identity first/)
    })
    expect(existsSync(agentDir)).toBe(true)
    expect(existsSync(renamedDir())).toBe(false)
    // The name alone is still allowed.
    expect((await rename('Invoice watcher', false, legacyId)).name).toBe('Invoice watcher')
  })

  it('moves a folder whose origin is the user\'s own, not a team version', async () => {
    const own = join(workshop, '.own.git')
    mkdirSync(own)
    git(own, 'init', '--bare', '-q', '-b', 'main', '.')
    git(agentDir, 'init', '-q', '-b', 'main', '.')
    git(agentDir, 'remote', 'add', 'origin', own)

    const dto = await rename('Invoice watcher', true)
    expect(dto.path).toBe(renamedDir())
    expect(existsSync(agentDir)).toBe(false)
  }, 30_000)

  it('refuses to move a folder whose origin is a Cinna team version', async () => {
    git(agentDir, 'init', '-q', '-b', 'main', '.')
    git(agentDir, 'remote', 'add', 'origin', 'https://cinna.example.test/git/r1.git')
    const teamRemote = vi.spyOn(sharingService, 'isTeamRemote').mockReturnValue(true)
    try {
      await expect(rename('Invoice watcher', true)).rejects.toMatchObject({
        code: 'invalid_input',
        message: 'The folder name is part of the team version, so it stays.'
      })
      expect(teamRemote).toHaveBeenCalledWith('https://cinna.example.test/git/r1.git', null)
    } finally {
      teamRemote.mockRestore()
    }
    expect(existsSync(agentDir)).toBe(true)
    expect(existsSync(renamedDir())).toBe(false)
  }, 30_000)

  it('refuses to move a folder this machine recorded as shared, even with no git', async () => {
    desktopStateService.patch(agentDir, 'kit', {
      shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: 'https://cinna.example.test/git/r1.git' }
    })
    const noGit = vi.spyOn(gitService, 'readShareRemote').mockResolvedValue({
      ownRepo: false, originUrl: null, cinnaServer: null, refusal: 'git_missing'
    })
    try {
      await expect(rename('Invoice watcher', true)).rejects.toMatchObject({
        code: 'invalid_input',
        message: 'The folder name is part of the team version, so it stays.'
      })
    } finally {
      noGit.mockRestore()
    }
    expect(existsSync(agentDir)).toBe(true)
    expect(existsSync(renamedDir())).toBe(false)
  })

  it('tells the runtime the folder moved while the lock is still held, and only then', async () => {
    const told: Array<{ agentId: string; locked: boolean }> = []
    installFolderMovedListener((id) => told.push({ agentId: id, locked: turnLock.isLocked(id) }))
    try {
      await rename('Beta', false)
      expect(told).toEqual([])
      await rename('Invoice watcher', true)
      expect(told).toEqual([{ agentId, locked: true }])
    } finally {
      installFolderMovedListener(null)
    }
  })

  it('renames a folder whose name differs only in case', async () => {
    const upper = join(dirname(agentDir), 'ALPHA')
    // A case-sensitive disk has no case-only rename to make.
    if (!existsSync(upper)) return
    const mixed = join(dirname(agentDir), 'Alpha')
    renameSync(agentDir, mixed)
    const manifest = readManifest(manifestPath(mixed))
    manifest.slug = 'Alpha'
    writeFileSync(manifestPath(mixed), `${JSON.stringify(manifest, null, 2)}\n`)
    scannerService.markAllRootsDirty()
    scannerService.scanRoot(USER, agentRootRepo.list(USER)[0])
    expect(agentRepo.getOwned(USER, agentId)?.localPath).toBe(mixed)

    const dto = await rename('Alpha', true)
    expect(dto.path).toBe(agentDir)
    expect(readdirSync(dirname(agentDir))).toContain('alpha')
    expect(readdirSync(dirname(agentDir))).not.toContain('Alpha')
    expect(readManifest(manifestPath(agentDir)).slug).toBe('alpha')
  })

  it('refuses a stale stamp, and moves nothing', async () => {
    const stale = localAgentService.get(USER, agentId).stamps[MANIFEST]!
    const manifest = readManifest(manifestPath(agentDir))
    manifest.description = 'edited by an assistant'
    writeFileSync(manifestPath(agentDir), `${JSON.stringify(manifest, null, 2)}\n`)

    await expect(
      localAgentService.renameKitAgent(USER, {
        agentId,
        name: 'Invoice watcher',
        renameFolder: true,
        expectedStamp: stale
      })
    ).rejects.toMatchObject({ code: 'manifest_modified' })
    expect(existsSync(agentDir)).toBe(true)
    expect(existsSync(renamedDir())).toBe(false)
    expect(readManifest(manifestPath(agentDir)).description).toBe('edited by an assistant')
  })

  it('refuses while a turn holds the agent, and moves nothing', async () => {
    const handle = turnLock.acquire(agentId, 'turn')
    try {
      await expect(rename('Invoice watcher', true)).rejects.toMatchObject({ code: 'turn_in_progress' })
    } finally {
      handle.release()
    }
    expect(existsSync(agentDir)).toBe(true)
    expect(existsSync(renamedDir())).toBe(false)
  })

  it('moves the folder back when the manifest cannot be written', async () => {
    failNextManifestWrite.on = true
    await expect(rename('Invoice watcher', true)).rejects.toThrow('disk full')
    expect(existsSync(agentDir)).toBe(true)
    expect(existsSync(renamedDir())).toBe(false)
    expect(readManifest(manifestPath(agentDir)).name).toBe('Alpha')
    expect(agentRepo.getOwned(USER, agentId)?.localPath).toBe(agentDir)
    expect(turnLock.isLocked(agentId)).toBe(false)
  })

  it('points the row at the new folder when it cannot be moved back', async () => {
    failNextManifestWrite.on = true
    failNextManifestWrite.occupy = agentDir
    await expect(rename('Invoice watcher', true)).rejects.toThrow('disk full')
    expect(existsSync(manifestPath(renamedDir()))).toBe(true)
    expect(agentRepo.getOwned(USER, agentId)?.localPath).toBe(renamedDir())
    expect(turnLock.isLocked(agentId)).toBe(false)
  })
})

describe('setCredentialsLock', () => {
  let data: string
  beforeEach(() => {
    data = mkdtempSync(join(tmpdir(), 'cinna-credlock-'))
    userData.path = data
    presence.answer = true; presence.reasons = []; lockChanged.mockReset()
  })
  afterEach(() => { userData.path = ''; rmSync(data, { recursive: true, force: true }) })
  const setting = () => desktopStateService.read(agentDir, 'kit').credentialsLock

  it('turns on without a prompt, kept under userData and never in the folder', async () => {
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 300_000 })).toEqual({ ok: true })
    expect(presence.reasons).toEqual([])
    expect(setting()).toEqual({ lockAfterMs: 300_000 })
    expect(lockChanged).toHaveBeenCalledWith(agentId)
    // The folder's own state file never names the lock: the agent cannot turn it off by editing it.
    const folderState = join(agentDir, 'app-data', 'desktop.json')
    if (existsSync(folderState)) expect(readFileSync(folderState, 'utf8')).not.toContain('credentialsLock')
    writeFileSync(folderState, JSON.stringify({ credentialsLock: null }))
    expect(setting()).toEqual({ lockAfterMs: 300_000 })
  })

  it('asks before a longer window or turning off, and a refusal changes nothing', async () => {
    await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 30_000 })
    lockChanged.mockReset()
    // Shorter or equal: stricter, no prompt.
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 30_000 })).toEqual({ ok: true })
    expect(presence.reasons).toEqual([])
    presence.answer = false
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 300_000 })).toEqual({ ok: false, code: 'denied' })
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 0 })).toEqual({ ok: false, code: 'denied' })
    expect(await localAgentService.setCredentialsLock(USER, agentId, null)).toEqual({ ok: false, code: 'denied' })
    expect(setting()).toEqual({ lockAfterMs: 30_000 })
    expect(presence.reasons).toEqual([
      "Keep Alpha's credentials unlocked longer", "Keep Alpha's credentials unlocked longer", 'Turn off Credentials Lock for Alpha'
    ])
    expect(lockChanged).not.toHaveBeenCalled()
    presence.answer = true
    // Until Cinna quits counts as the longest: 0 → 5 min is shorter, no prompt.
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 0 })).toEqual({ ok: true })
    presence.reasons = []
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 300_000 })).toEqual({ ok: true })
    expect(presence.reasons).toEqual([])
    expect(await localAgentService.setCredentialsLock(USER, agentId, null)).toEqual({ ok: true })
    expect(setting()).toBeNull()
    expect(lockChanged).toHaveBeenCalledTimes(1)
  })

  it('refuses an unknown value, an outdated kit helper, and a vault agent, as data', async () => {
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 60_000 })).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(await localAgentService.setCredentialsLock(USER, agentId, 'on')).toMatchObject({ ok: false, code: 'invalid_input' })
    const helper = join(agentDir, 'scripts', 'cinna_credentials.py')
    writeFileSync(helper, readFileSync(helper, 'utf8').replace(/^HELPER_VERSION = .*$/m, 'HELPER_VERSION = "1.23.0"'))
    expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 300_000 })).toMatchObject({ ok: false, code: 'helper_outdated' })
    expect(setting()).toBeNull()
    expect(await localAgentService.setCredentialsLock(USER, 'folder:nope', { lockAfterMs: 300_000 })).toMatchObject({ ok: false, code: 'not_found' })
    const { refreshVaultAgents } = await import('../../vault/isVaultAgent')
    agentRepo.markVault(USER, agentId, { vaultId: 'v-1', engine: 'claude', kind: 'kit', model: null, approval: null, hostCopyPath: agentDir, hostRootId: null } as never)
    refreshVaultAgents()
    try {
      expect(await localAgentService.setCredentialsLock(USER, agentId, { lockAfterMs: 300_000 })).toMatchObject({ ok: false, code: 'vault_agent' })
    } finally { holder.current?.close(); holder.current = createTestDatabase(); refreshVaultAgents() }
  })
})
