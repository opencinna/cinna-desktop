import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'

/**
 * Credentials Lock round 2 in main: auto-protection of a locked kit agent's `credentials/.env`
 * (R1/P1) and Finish setup into the lock (R2). Mocks as `serviceCredentials/credentialsLock.test.ts`;
 * the watcher is a fake that hands its listener to the test.
 */
const world = vi.hoisted(() => ({ home: '', agents: [] as any[], rows: new Map<string, any>() }))
vi.mock('../../host/runtimeHost', () => ({ runtimeHost: { getPath: () => world.home, shell: { openExternal: async () => {} }, keystore: {
  isEncryptionAvailable: () => true,
  isSecureStorageAvailable: () => true,
  encryptString: async (s: string) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0x93)),
  decryptString: async (b: Buffer) => Buffer.from([...b].map(v => v ^ 0x93)).toString()
} } }))
vi.mock('../../host/events', () => ({ publishEvent: vi.fn() }))
vi.mock('../../auth/scope', () => ({ getProfileScopeUserId: () => '__default__' }))
vi.mock('../../auth/cinna-tokens', () => ({ getStoredCinnaSubject: async (id: string) => id }))
vi.mock('../../db/credentialAccounts', () => {
  const recorded = new Map<string, any>(), refs = new Map<string, any>()
  return { credentialAccountRepo: { list: () => new Map(recorded), set: (k: string, r: any) => recorded.set(k, r), remove: (k: string) => recorded.delete(k) },
    credentialRefRepo: { list: () => new Map([...refs].map(([k, v]) => [k, new Map(v)])), set: (k: string, v: Map<string, any>) => { if (v.size) refs.set(k, new Map(v)); else refs.delete(k) } } }
})
vi.mock('../../db/users', () => ({ userRepo: { get: (id: string) => ({ id, type: 'local_user', cinnaServerUrl: null, displayName: id, username: id, passwordHash: null }), list: () => [] } }))
vi.mock('../../db/serviceCredentials', () => ({ credentialDto: (r: ServiceCredentialRow) => { const m = JSON.parse(r.metadata); return { ...m, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, id: r.id, origin: r.origin, cloudId: r.cloud_id, hasValues: !!r.payload_enc, expiresAt: r.expires_at } }, serviceCredentialRepo: {
  list: (id: string) => [...world.rows.values()].filter(r => r.user_id === id), get: (id: string) => world.rows.get(id), put: (r: any) => world.rows.set(r.id, r), remove: (id: string) => world.rows.delete(id), clearProfile: () => {}
} }))
/** `localAgentService.credentialsLockWrote`: the agent list and its readiness re-read after a lock write. */
const lockWrote = vi.hoisted(() => vi.fn((_userId: string, _agentId: string) => null))
vi.mock('../localAgents/localAgentService', () => ({ localAgentService: {
  list: () => ({ agents: world.agents, roots: [], homeAccess: 'ready', homeMissing: false }),
  get: (_: string, id: string) => { const a = world.agents.find(a => a.id === id); if (!a) throw new Error('Agent missing'); return a },
  locate: (_: string, id: string) => { const a = world.agents.find(a => a.id === id); if (!a) throw new Error('Agent missing'); return { root: { id: 'root' }, agentDir: a.path } },
  credentialsLockWrote: lockWrote
} }))
vi.mock('../localAgents/scannerService', () => ({ markAllRootsDirty() {} }))
vi.mock('../../shell/env', () => ({ getShellEnv: async () => process.env, usableTool: async (bin: string) => bin }))
vi.mock('../serviceCredentials/cloud', () => ({ serviceCredentialCloud: { list: async () => ({ items: [] }), materialize: async () => ({ items: [], refused: [] }), provisionLocal: async () => ({ slots: [] }) } }))
import { autoProtect, autoProtectTiming } from './autoProtect'
import { credentialsLockApi } from './credentialsLockApi'
import { credentialsLockService } from './credentialsLockService'
import { serviceCredentialService as service } from '../serviceCredentials/service'
import { desktopStateService } from '../localAgents/desktopStateService'
import { turnLock } from '../localAgents/turnLock'
import { resetVaultAgentsForTest } from '../../vault/isVaultAgent'
import { publishEvent } from '../../host/events'
import { CREDENTIALS_LOCK_CHANGED } from '../../../shared/credentialsLock'
import { credentialStates } from '../localAgents/agentFolderText'
import { readManifest, manifestPath } from '../../kit/manifestIo'

const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (check()) return
  throw new Error('timed out')
}
const ENV = [
  '# Vendor portal',
  'export VENDOR_API_API_TOKEN="tok-secret-1"',
  '',
  "MAIL_HOST='imap.example.com'",
  'MAIL_PORT=993',
  'MAIL_LOGIN=me',
  'MAIL_PASSWORD=pw-secret-2',
  'STRAY=stays',
  ''
].join('\n')
const MOVED = (name: string) => `# ${name}=  # moved into Cinna (Credentials Lock)`

let listener: ((agentId: string) => void) | null = null
const watcher = { onCredentialsDirChanged(fn: (agentId: string) => void) { listener = fn; return () => { listener = null } } }

beforeEach(async () => {
  world.home = mkdtempSync(join(tmpdir(), 'cinna-auto-protect-')); world.rows.clear(); world.agents = []
  resetVaultAgentsForTest([])
  service.installUnlockCheck(() => false)
  await service.activate('__default__')
  vi.mocked(publishEvent).mockClear(); lockWrote.mockClear()
  autoProtectTiming.stableMs = 60
  autoProtect.start(watcher)
})
afterEach(async () => {
  autoProtect.stop()
  vi.restoreAllMocks(); service.retire(); world.agents = []; turnLock.releaseAll(); credentialsLockService.reset(); await service.closeTokenServer(); await sleep()
  resetVaultAgentsForTest(); rmSync(world.home, { recursive: true, force: true })
})

function addKitAgent(env: string | Buffer | null = ENV, lock = true, slug = 'kit') {
  const path = join(world.home, slug); mkdirSync(join(path, 'credentials'), { recursive: true })
  // The bundled kit helper: the file's reader, and what marks a kit agent here.
  mkdirSync(join(path, 'scripts')); copyFileSync(join(process.cwd(), 'resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py'), join(path, 'scripts', 'cinna_credentials.py'))
  writeFileSync(join(path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [
    { name: 'Vendor API', type: 'api_token' },
    { name: 'Work mail', type: 'email_imap', env_prefix: 'MAIL_', service_uri: 'work-mail' }
  ] }))
  if (env !== null) { writeFileSync(join(path, 'credentials', '.env'), env); chmodSync(join(path, 'credentials', '.env'), 0o640) }
  const a: any = { id: `folder:${slug}`, kind: 'kit', path, name: 'Ledger', skills: [] }
  // As the scanner judges the slots (Replace reads the row's slot from it): by the attached records.
  Object.defineProperty(a, 'credentials', { enumerable: true, get: () => credentialStates(readManifest(manifestPath(path)), new Set(), service.metadataForPath(path)) })
  world.agents.push(a)
  if (lock) desktopStateService.setCredentialsLock(path, { lockAfterMs: 300_000 })
  return a as { id: string; kind: string; path: string; name: string }
}
const envPath = (a: { path: string }) => join(a.path, 'credentials', '.env')
const envOf = (a: { path: string }) => readFileSync(envPath(a), 'utf8')
const attached = (a: { path: string; kind: string }) => (desktopStateService.read(a.path, a.kind as 'kit').serviceCredentials?.local ?? []).map(v => v.ref)
/** Settle what an attach queued (its regeneration takes the exclusive hold). */
async function settle(a: { id: string }) { await sleep(); for (let i = 0; i < 200 && turnLock.isLocked(a.id); i++) await sleep(10) }
const fieldsOf = async (id: string) => service.localFields(id)

describe('Credentials Lock auto-protection', () => {
  it('waits for .env to hold still, then moves each complete declared slot under the lock', async () => {
    const a = addKitAgent()
    listener!(a.id)
    // Still moving: a write inside the wait re-arms it.
    await sleep(30)
    writeFileSync(envPath(a), ENV + '# still typing\n')
    await sleep(45)
    expect(world.rows.size).toBe(0)
    expect(envOf(a)).toBe(ENV + '# still typing\n')
    await until(() => world.rows.size === 2 && envOf(a).includes('moved into Cinna'))
    expect(envOf(a)).toBe([
      '# Vendor portal', MOVED('VENDOR_API_API_TOKEN'), '',
      MOVED('MAIL_HOST'), MOVED('MAIL_PORT'), MOVED('MAIL_LOGIN'), MOVED('MAIL_PASSWORD'),
      'STRAY=stays', '# still typing', ''
    ].join('\n'))
    expect(statSync(envPath(a)).mode & 0o777).toBe(0o640)
    const records = service.list()
    expect(records.map(r => [r.name, r.type, r.serviceUri, r.status])).toEqual([
      ['Vendor API', 'api_token', null, 'complete'], ['Work mail', 'email_imap', 'work-mail', 'complete']
    ])
    expect(attached(a).sort()).toEqual(records.map(r => r.id).sort())
    for (const row of world.rows.values()) expect(Buffer.from(row.payload_enc).toString()).not.toMatch(/secret/)
    const status = await credentialsLockApi.status('__default__', a.id)
    expect(status.outside).toEqual([{ name: 'STRAY', where: 'env', reason: 'undeclared' }])
    expect(status.protectedNotice).toEqual({ id: expect.any(String), names: ['MAIL_HOST', 'MAIL_LOGIN', 'MAIL_PASSWORD', 'MAIL_PORT', 'VENDOR_API_API_TOKEN'], files: [], at: expect.any(Number) })
    expect(JSON.stringify(status)).not.toMatch(/secret|stays/)
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: a.id })
  })

  it('moves nothing for an undeclared name, an incomplete slot or one with a field its type cannot keep', async () => {
    const env = 'STRAY=1\nMAIL_HOST=imap.example.com\nVENDOR_API_API_TOKEN=tok-secret-1\nVENDOR_API_EXTRA=x\n'
    const a = addKitAgent(env)
    const bytes = readFileSync(envPath(a))
    listener!(a.id)
    await sleep(250)
    expect(readFileSync(envPath(a)).equals(bytes)).toBe(true)
    expect(world.rows.size).toBe(0)
    expect((await credentialsLockApi.status('__default__', a.id)).outside).toEqual([
      { name: 'MAIL_HOST', where: 'env', reason: 'incomplete', slot: 'Work mail' },
      { name: 'STRAY', where: 'env', reason: 'undeclared' },
      { name: 'VENDOR_API_API_TOKEN', where: 'env', reason: 'unknown_field', slot: 'Vendor API', unknownFields: ['VENDOR_API_EXTRA'] },
      { name: 'VENDOR_API_EXTRA', where: 'env', reason: 'unknown_field', slot: 'Vendor API', unknownFields: ['VENDOR_API_EXTRA'] }
    ])
    expect((await credentialsLockApi.status('__default__', a.id)).protectedNotice).toBeNull()
  })

  it('a stale .env value of an attached slot never overwrites its record, even when the file is rewritten', async () => {
    // The reviewer's case: `.env` still holds an old A for a slot attached to R.
    const a = addKitAgent('VENDOR_API_API_TOKEN=tok-stale\n')
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'entered-by-user' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    // The first scan only records what is there.
    listener!(a.id)
    await sleep(250)
    expect(envOf(a)).toBe('VENDOR_API_API_TOKEN=tok-stale\n')
    expect((await credentialsLockApi.status('__default__', a.id)).outside).toEqual([{ name: 'VENDOR_API_API_TOKEN', where: 'env', reason: 'already_attached', slot: 'Vendor API' }])
    // A new value for B lands (a newer file): B is protected, A is not touched.
    writeFileSync(envPath(a), 'VENDOR_API_API_TOKEN=tok-stale\nMAIL_HOST=h\nMAIL_PORT=993\nMAIL_LOGIN=me\nMAIL_PASSWORD=pw\n')
    listener!(a.id)
    await until(() => envOf(a).includes(MOVED('MAIL_HOST')))
    expect(envOf(a).split('\n')[0]).toBe('VENDOR_API_API_TOKEN=tok-stale')
    expect(await fieldsOf(own.id)).toEqual({ api_token: 'entered-by-user' })
    // The rewrite's own events find nothing new either.
    listener!(a.id)
    await sleep(250)
    expect(await fieldsOf(own.id)).toEqual({ api_token: 'entered-by-user' })
  })

  it('a value the agent writes later for an attached slot updates its record in place', async () => {
    const a = addKitAgent('VENDOR_API_API_TOKEN=tok-stale\n')
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'attached-old' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    listener!(a.id)
    await sleep(250)
    writeFileSync(envPath(a), 'VENDOR_API_API_TOKEN=tok-newer-1\n')
    listener!(a.id)
    await until(() => envOf(a).includes('moved into Cinna'))
    expect(envOf(a)).toBe(MOVED('VENDOR_API_API_TOKEN') + '\n')
    expect(world.rows.size).toBe(1)
    expect(attached(a)).toEqual([own.id])
    expect(await fieldsOf(own.id)).toEqual({ api_token: 'tok-newer-1' })
    expect((await credentialsLockApi.status('__default__', a.id)).outside).toEqual([])
  })

  it('Replace… and Finish setup are never overwritten by what .env already held for the slot', async () => {
    const a = addKitAgent('VENDOR_API_API_TOKEN=tok-stale\n')
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'old' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    // `.env` changes before the first scan settles: the agent's write, not yet scanned.
    listener!(a.id); await sleep(250)
    writeFileSync(envPath(a), 'VENDOR_API_API_TOKEN=tok-agent\n')
    // The user replaces it meanwhile: what the file holds was there before the replacement.
    expect(await credentialsLockApi.replace('__default__', a.id, own.id, { api_token: 'replaced' })).toEqual({ ok: true })
    listener!(a.id); await sleep(250)
    expect(await fieldsOf(own.id)).toEqual({ api_token: 'replaced' })
    expect(envOf(a)).toBe('VENDOR_API_API_TOKEN=tok-agent\n')
    // Finish setup the same way.
    writeFileSync(envPath(a), 'VENDOR_API_API_TOKEN=tok-agent-2\n')
    expect(await autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed' })).toBe('saved')
    listener!(a.id); await sleep(250)
    expect(await fieldsOf(own.id)).toEqual({ api_token: 'typed' })
  })

  it('an update of a record another agent attaches too makes this agent its own copy', async () => {
    const a = addKitAgent('VENDOR_API_API_TOKEN=tok-a\n')
    const b = addKitAgent(null, true, 'other')
    const shared = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'shared' } })
    await service.setAttachments(a.id, 'local', [shared.id]); await service.setAttachments(b.id, 'local', [shared.id])
    await settle(a); await settle(b)
    listener!(a.id); await sleep(250)
    writeFileSync(envPath(a), 'VENDOR_API_API_TOKEN=tok-a-new\n')
    listener!(a.id)
    await until(() => envOf(a).includes('moved into Cinna'))
    expect(await fieldsOf(shared.id)).toEqual({ api_token: 'shared' })
    expect(attached(b)).toEqual([shared.id])
    const [mine] = attached(a)
    expect(mine).not.toBe(shared.id)
    expect(await fieldsOf(mine)).toEqual({ api_token: 'tok-a-new' })
    expect(service.list().find(r => r.id === mine)?.name).toBe('Vendor API')
    // Replace and Finish setup copy too.
    await service.setAttachments(a.id, 'local', [shared.id]); await settle(a)
    expect(await credentialsLockApi.replace('__default__', a.id, shared.id, { api_token: 'mine-2' })).toEqual({ ok: true })
    expect(await fieldsOf(shared.id)).toEqual({ api_token: 'shared' })
    expect(await fieldsOf(attached(a)[0])).toEqual({ api_token: 'mine-2' })
    await service.setAttachments(a.id, 'local', [shared.id]); await settle(a)
    await autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'mine-3' })
    expect(await fieldsOf(shared.id)).toEqual({ api_token: 'shared' })
    expect(attached(b)).toEqual([shared.id])
    expect(await fieldsOf(attached(a)[0])).toEqual({ api_token: 'mine-3' })
  })

  it('a lock turned off while the protection waited or ran makes nothing and leaves .env alone', async () => {
    const a = addKitAgent()
    const bytes = readFileSync(envPath(a))
    const real = service.importLocalRecords.bind(service)
    // Off while it waits for the hold.
    const imports = vi.spyOn(service, 'importLocalRecords').mockImplementationOnce(async (...args) => {
      desktopStateService.setCredentialsLock(a.path, null)
      return real(...args)
    })
    listener!(a.id)
    await until(() => imports.mock.calls.length === 1)
    await sleep(100)
    expect(world.rows.size).toBe(0)
    expect(readFileSync(envPath(a)).equals(bytes)).toBe(true)
    // Off while the records are made: they are undone before the rename.
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    const save = service.save.bind(service)
    vi.spyOn(service, 'save').mockImplementation(async (input) => {
      const made = await save(input)
      desktopStateService.setCredentialsLock(a.path, null)
      return made
    })
    listener!(a.id)
    await until(() => imports.mock.calls.length === 2)
    await sleep(100)
    expect(world.rows.size).toBe(0)
    expect(attached(a)).toEqual([])
    expect(readFileSync(envPath(a)).equals(bytes)).toBe(true)
    expect(autoProtect.notice(a.id)).toBeNull()
  })

  it('tells the windows when what is outside the lock changes, with nothing to protect', async () => {
    const a = addKitAgent('STRAY=1\n')
    listener!(a.id); await sleep(250)
    const published = () => vi.mocked(publishEvent).mock.calls.filter(([name]) => name === CREDENTIALS_LOCK_CHANGED).length
    const after = published()
    expect(after).toBeGreaterThan(0)
    // The same set again: nothing to say.
    listener!(a.id); await sleep(250)
    expect(published()).toBe(after)
    writeFileSync(envPath(a), 'STRAY=1\nOTHER=2\n')
    listener!(a.id); await sleep(250)
    expect(published()).toBe(after + 1)
    expect(vi.mocked(publishEvent)).toHaveBeenLastCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: a.id })
  })

  it('a protection that failed lists its names as outside the lock until one succeeds', async () => {
    const a = addKitAgent('VENDOR_API_API_TOKEN=tok-secret-1\nSTRAY=1\n')
    const save = vi.spyOn(service, 'save').mockRejectedValueOnce(new Error('The keychain is unavailable'))
    listener!(a.id)
    await until(() => save.mock.calls.length === 1)
    await sleep(100)
    expect((await credentialsLockApi.status('__default__', a.id)).outside).toEqual([
      { name: 'STRAY', where: 'env', reason: 'undeclared' },
      { name: 'VENDOR_API_API_TOKEN', where: 'env', reason: 'protect_failed', slot: 'Vendor API' }
    ])
    listener!(a.id)
    await until(() => envOf(a).includes('moved into Cinna'))
    expect((await credentialsLockApi.status('__default__', a.id)).outside).toEqual([{ name: 'STRAY', where: 'env', reason: 'undeclared' }])
  })

  it('finds nothing in its own rewrite: one protection, one notice, no loop', async () => {
    const a = addKitAgent()
    const imports = vi.spyOn(service, 'importLocalRecords')
    listener!(a.id)
    await until(() => world.rows.size === 2 && envOf(a).includes('moved into Cinna'))
    const first = autoProtect.notice(a.id)
    // The rewrite's own watch events.
    listener!(a.id); listener!(a.id)
    await sleep(250)
    expect(imports).toHaveBeenCalledTimes(1)
    expect(autoProtect.notice(a.id)).toEqual(first)
    expect(world.rows.size).toBe(2)
  })

  it('a failure leaves .env byte for byte and removes the records it made', async () => {
    const a = addKitAgent()
    const bytes = readFileSync(envPath(a))
    const patch = desktopStateService.patch.bind(desktopStateService)
    vi.spyOn(desktopStateService, 'patch').mockImplementation((path, kind, value) => {
      if ((value as { serviceCredentials?: unknown }).serviceCredentials) throw new Error('disk full')
      return patch(path, kind, value)
    })
    const imports = vi.spyOn(service, 'importLocalRecords')
    listener!(a.id)
    await until(() => imports.mock.calls.length === 1)
    await sleep(100)
    expect(readFileSync(envPath(a)).equals(bytes)).toBe(true)
    expect(world.rows.size).toBe(0)
    expect(autoProtect.notice(a.id)).toBeNull()
  })

  it('a file changed while the records were made rolls them back, then the new file is protected', async () => {
    const a = addKitAgent()
    const save = service.save.bind(service)
    let edits = 0
    vi.spyOn(service, 'save').mockImplementation(async (input) => {
      const made = await save(input)
      if (edits++ === 0) writeFileSync(envPath(a), ENV + '# an editor saved\n')
      return made
    })
    listener!(a.id)
    await until(() => envOf(a).includes('moved into Cinna'))
    expect(envOf(a)).toContain('# an editor saved\n')
    // The first two records were removed again: only the second protection's remain.
    expect(world.rows.size).toBe(2)
    expect(attached(a).sort()).toEqual([...world.rows.keys()].sort())
  })

  it('a rollback whose detach fails keeps the records the agent still points at; an updated record gets its old values back', async () => {
    const a = addKitAgent(null)
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'before' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    const patch = desktopStateService.patch.bind(desktopStateService)
    let attaches = 0
    vi.spyOn(desktopStateService, 'patch').mockImplementation((path, kind, value) => {
      // The protection's attach goes through; the rollback's detach fails.
      if ((value as { serviceCredentials?: unknown }).serviceCredentials && ++attaches > 1) throw new Error('disk full')
      return patch(path, kind, value)
    })
    await expect(service.importLocalRecords(a.id, () => ({
      inputs: [{ id: own.id, name: 'Vendor API', type: 'api_token', values: { api_token: 'after' } },
        { name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', values: { host: 'h', port: 1, login: 'l', password: 'p' } }],
      commit: () => { throw new Error('file changed') }
    }), { hold: 'shared' })).rejects.toThrow('file changed')
    expect(await fieldsOf(own.id)).toEqual({ api_token: 'before' })
    expect(world.rows.size).toBe(2)
    expect(attached(a).sort()).toEqual([...world.rows.keys()].sort())
  })

  it('runs while a turn holds the agent (shared), and leaves the turn its hold', async () => {
    const a = addKitAgent()
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      listener!(a.id)
      await until(() => world.rows.size === 2 && envOf(a).includes('moved into Cinna'))
      expect(turnLock.isLocked(a.id)).toBe(true)
      expect(attached(a)).toHaveLength(2)
    } finally { turn.release() }
  })

  it('waits for a desktop write (a non-brief exclusive hold) to finish, then protects', async () => {
    const a = addKitAgent()
    const editor = turnLock.acquire(a.id, 'editor')
    listener!(a.id)
    await sleep(4_000)
    expect(world.rows.size).toBe(0)
    editor.release()
    await until(() => world.rows.size === 2 && envOf(a).includes('moved into Cinna'))
  }, 10_000)

  it('runs one protection of an agent at a time', async () => {
    const a = addKitAgent()
    let inside = 0, overlapped = false
    const real = service.importLocalRecords.bind(service)
    vi.spyOn(service, 'importLocalRecords').mockImplementation(async (...args) => {
      if (++inside > 1) overlapped = true
      try { await sleep(60); return await real(...args) } finally { inside-- }
    })
    const one = autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed-1' })
    const two = autoProtect.serialized(a.id, async () => { if (inside > 0) overlapped = true })
    const three = autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed-2' })
    await Promise.all([one, two, three])
    expect(overlapped).toBe(false)
    // The second save updated the first's record in place.
    expect(service.list().filter(r => r.name === 'Vendor API')).toHaveLength(1)
  })

  it('leaves a file that is not UTF-8, a bare agent and an agent without the lock alone', async () => {
    const a = addKitAgent(Buffer.concat([Buffer.from(ENV), Buffer.from([0xff, 0xfe, 0x0a])]))
    const b = addKitAgent(ENV, false, 'open')
    const path = join(world.home, 'bare'); mkdirSync(join(path, 'credentials'), { recursive: true })
    writeFileSync(join(path, 'credentials', '.env'), 'A=1\n')
    world.agents.push({ id: 'folder:bare', kind: 'bare', path, name: 'Bare' })
    desktopStateService.setCredentialsLock(path, { lockAfterMs: 300_000 })
    for (const id of [a.id, b.id, 'folder:bare']) listener!(id)
    await sleep(250)
    expect(world.rows.size).toBe(0)
    expect(envOf(b)).toBe(ENV)
    expect((await credentialsLockApi.status('__default__', 'folder:bare')).outside).toEqual([])
    expect((await credentialsLockApi.status('__default__', b.id)).outside).toEqual([])
  })

  it('protects once the lock turns on, without a notice: the user just confirmed that move', async () => {
    const a = addKitAgent(ENV, false)
    autoProtect.schedule(a.id)
    await sleep(150)
    expect(world.rows.size).toBe(0)
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    autoProtect.lockTurnedOn(a.id)
    await until(() => world.rows.size === 2 && envOf(a).includes('moved into Cinna'))
    expect(autoProtect.notice(a.id)).toBeNull()
    // The next protection raises one again.
    writeFileSync(envPath(a), envOf(a) + 'VENDOR_API_API_TOKEN=tok-2\n')
    listener!(a.id)
    await until(() => autoProtect.notice(a.id) !== null)
    expect(autoProtect.notice(a.id)?.names).toEqual(['VENDOR_API_API_TOKEN'])
  })

  it('an agent rewriting one line of an attached slot updates that field over the record, keeping the rest', async () => {
    const a = addKitAgent([MOVED('MAIL_HOST'), MOVED('MAIL_PORT'), MOVED('MAIL_LOGIN'), MOVED('MAIL_PASSWORD'), ''].join('\n'))
    // What the user entered with Replace… after the first protection.
    const own = await service.save({ name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', values: { host: 'imap.example.com', port: 993, login: 'me', password: 'replaced-pw' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    listener!(a.id); await sleep(250)
    // Only the port line changes: the port wins, the user's password stays.
    writeFileSync(envPath(a), envOf(a).replace(MOVED('MAIL_PORT'), 'MAIL_PORT=1993'))
    listener!(a.id)
    await until(() => !envOf(a).includes('MAIL_PORT=1993'))
    expect(await fieldsOf(own.id)).toEqual({ host: 'imap.example.com', port: 1993, login: 'me', password: 'replaced-pw' })
    expect(world.rows.size).toBe(1)
    expect(autoProtect.notice(a.id)?.names).toEqual(['MAIL_PORT'])
    expect(lockWrote).toHaveBeenCalledWith('__default__', a.id)
  })

  it('a new password alone for an attached slot is protected, not incomplete', async () => {
    const a = addKitAgent("# MAIL_HOST='imap.example.com'\n# MAIL_PORT=993\n# MAIL_LOGIN=me\n")
    const own = await service.save({ name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', values: { host: 'imap.example.com', port: 993, login: 'me', password: 'old-pw' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    listener!(a.id); await sleep(250)
    writeFileSync(envPath(a), envOf(a) + 'MAIL_PASSWORD=pw-new-secret\n')
    listener!(a.id)
    await until(() => envOf(a).includes(MOVED('MAIL_PASSWORD')))
    expect(await fieldsOf(own.id)).toEqual({ host: 'imap.example.com', port: 993, login: 'me', password: 'pw-new-secret' })
    expect(envOf(a)).not.toContain('pw-new-secret')
    expect((await credentialsLockApi.status('__default__', a.id)).outside).toEqual([])
  })

  it('the first scan comments out a covered slot’s lines that match its record, and lists a different value as outside', async () => {
    const same = addKitAgent('VENDOR_API_API_TOKEN=tok-same\n')
    const differs = addKitAgent('VENDOR_API_API_TOKEN=tok-newer\n', true, 'other')
    const one = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'tok-same' } })
    const two = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'tok-kept' } })
    await service.setAttachments(same.id, 'local', [one.id]); await service.setAttachments(differs.id, 'local', [two.id])
    await settle(same); await settle(differs)
    const save = vi.spyOn(service, 'save')
    listener!(same.id); listener!(differs.id)
    await until(() => envOf(same).includes('moved into Cinna'))
    await sleep(150)
    expect(envOf(same)).toBe(MOVED('VENDOR_API_API_TOKEN') + '\n')
    // Nothing written to either record.
    expect(save).not.toHaveBeenCalled()
    expect(await fieldsOf(one.id)).toEqual({ api_token: 'tok-same' })
    expect(world.rows.size).toBe(2)
    // Which is newer is unclear: the file is left, and the user is told.
    expect(envOf(differs)).toBe('VENDOR_API_API_TOKEN=tok-newer\n')
    expect(await fieldsOf(two.id)).toEqual({ api_token: 'tok-kept' })
    expect((await credentialsLockApi.status('__default__', differs.id)).outside).toEqual([{ name: 'VENDOR_API_API_TOKEN', where: 'env', reason: 'already_attached', slot: 'Vendor API' }])
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: differs.id })
  })

  it('moves an api_token’s PARAM_<KEY> lines as protected params with the slot’s declared fields; the same values again write nothing', async () => {
    const env = 'JIRA_API_TOKEN=tok-jira\nJIRA_API_TOKEN_TYPE=basic\nJIRA_BASIC_USERNAME={param.email}\nJIRA_PARAM_EMAIL=me@org.com\n'
    const a = addKitAgent(env)
    writeFileSync(join(a.path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [{ name: 'Jira', type: 'api_token', env_prefix: 'JIRA_', declared_fields: [{ key: 'email', label: 'Email' }] }] }))
    listener!(a.id)
    await until(() => world.rows.size === 1 && envOf(a).includes('moved into Cinna'))
    const [record] = service.list()
    expect(record).toMatchObject({ name: 'Jira', status: 'complete', apiToken: { scheme: 'basic', declaredFields: [{ key: 'email', label: 'Email', required: true, secret: false }], params: [{ key: 'email', secret: false, filled: true }] } })
    expect(await fieldsOf(record.id)).toEqual({ api_token: 'tok-jira', api_token_type: 'basic', basic_username: '{param.email}', params: [{ key: 'email', value: 'me@org.com', secret: false }],
      declared_fields: [{ key: 'email', label: 'Email', required: true, secret: false }] })
    // Another agent's first scan finds the same lines over a record it attaches: they match (params compared deep), so they go without a write.
    const b = addKitAgent(env, true, 'other')
    writeFileSync(join(b.path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [{ name: 'Jira', type: 'api_token', env_prefix: 'JIRA_', declared_fields: [{ key: 'email', label: 'Email' }] }] }))
    await service.setAttachments(b.id, 'local', [record.id]); await settle(b)
    const save = vi.spyOn(service, 'save')
    listener!(b.id)
    await until(() => envOf(b).includes('moved into Cinna'))
    await sleep(100)
    expect(save).not.toHaveBeenCalled()
    expect(envOf(b)).not.toContain('tok-jira')
  })

  it('a lock-on whose confirmation listed nothing, or fewer names than moved, still raises the notice', async () => {
    const a = addKitAgent('STRAY=1\n', false)
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    autoProtect.lockTurnedOn(a.id)
    // Written right after the lock went on, before its first scan.
    writeFileSync(envPath(a), 'STRAY=1\nVENDOR_API_API_TOKEN=tok-after\n')
    await until(() => envOf(a).includes('moved into Cinna'))
    expect(autoProtect.notice(a.id)?.names).toEqual(['VENDOR_API_API_TOKEN'])
    // The confirmation listed the token; mail values landed too before the scan.
    const b = addKitAgent('VENDOR_API_API_TOKEN=tok-1\n', false, 'second')
    desktopStateService.setCredentialsLock(b.path, { lockAfterMs: 300_000 })
    autoProtect.lockTurnedOn(b.id)
    writeFileSync(envPath(b), 'VENDOR_API_API_TOKEN=tok-1\nMAIL_HOST=h\nMAIL_PORT=1\nMAIL_LOGIN=l\nMAIL_PASSWORD=p\n')
    await until(() => envOf(b).includes(MOVED('MAIL_PASSWORD')))
    expect(autoProtect.notice(b.id)?.names).toEqual(['MAIL_HOST', 'MAIL_LOGIN', 'MAIL_PASSWORD', 'MAIL_PORT', 'VENDOR_API_API_TOKEN'])
  })

  it('a failed first protection after lock-on does not swallow the notice of the next one', async () => {
    const a = addKitAgent('VENDOR_API_API_TOKEN=tok-secret-1\n', false)
    const save = vi.spyOn(service, 'save').mockRejectedValueOnce(new Error('The keychain is unavailable'))
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    autoProtect.lockTurnedOn(a.id)
    await until(() => save.mock.calls.length === 1)
    await sleep(100)
    expect(autoProtect.notice(a.id)).toBeNull()
    listener!(a.id)
    await until(() => envOf(a).includes('moved into Cinna'))
    expect(autoProtect.notice(a.id)?.names).toEqual(['VENDOR_API_API_TOKEN'])
  })

  it('its own hold never counts as a turn: no live bearer, no kept window, no company for a scheduled run', async () => {
    const a = addKitAgent(null)
    const { scheduledLockMisses } = await import('./scheduledLockMisses')
    let inside = false
    await service.importLocalRecords(a.id, () => {
      inside = true
      const run = turnLock.acquireShared(a.id, 'schedule', { runId: 'run-1', chatless: 'schedule' })
      try {
        expect(turnLock.sharedOrigins(a.id)).toHaveLength(2)
        expect(turnLock.sharedOrigins(a.id, 'credentials-protect')).toHaveLength(1)
        scheduledLockMisses.record(a.id, 'Ledger', ['Vendor API'], 'refused')
      } finally { run.release() }
      return { inputs: [], commit: () => undefined }
    }, { hold: 'shared' })
    expect(inside).toBe(true)
    expect(scheduledLockMisses.take('run-1')).toMatchObject({ credentialNames: ['Vendor API'] })
    scheduledLockMisses.reset()
  })
})

describe('Finish setup into the lock', () => {
  it('makes and attaches the slot’s record, and .env never gains a value', async () => {
    const a = addKitAgent('# VENDOR_API_API_TOKEN=\n')
    await autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed-secret' })
    expect(envOf(a)).toBe('# VENDOR_API_API_TOKEN=\n')
    const [record] = service.list()
    expect([record.name, record.type, record.status]).toEqual(['Vendor API', 'api_token', 'complete'])
    expect(attached(a)).toEqual([record.id])
    expect(await fieldsOf(record.id)).toEqual({ api_token: 'typed-secret' })
  })

  it('merges over the slot’s .env values, then comments those lines out', async () => {
    const a = addKitAgent("MAIL_HOST='imap.example.com'\nMAIL_PORT=993\nMAIL_LOGIN=me\nOTHER=1\n")
    await autoProtect.saveSetupValues(a.id, a.path, { MAIL_PASSWORD: 'pw-secret' })
    const [record] = service.list()
    expect(await fieldsOf(record.id)).toEqual({ host: 'imap.example.com', port: 993, login: 'me', password: 'pw-secret' })
    expect(envOf(a)).toBe([MOVED('MAIL_HOST'), MOVED('MAIL_PORT'), MOVED('MAIL_LOGIN'), 'OTHER=1', ''].join('\n'))
    expect(envOf(a)).not.toContain('pw-secret')
  })

  it('merges over the attached local record’s fields', async () => {
    const a = addKitAgent(null)
    const own = await service.save({ name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', values: { host: 'h', port: 993, login: 'me', password: 'old' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    await autoProtect.saveSetupValues(a.id, a.path, { MAIL_PASSWORD: 'new-secret' })
    expect(world.rows.size).toBe(1)
    expect(await fieldsOf(own.id)).toEqual({ host: 'h', port: 993, login: 'me', password: 'new-secret' })
  })

  it('an api_token slot with declared fields: its PARAM values make params, and a required one missing is refused', async () => {
    const a = addKitAgent(null)
    writeFileSync(join(a.path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [{ name: 'Jira', type: 'api_token', env_prefix: 'JIRA_', declared_fields: [{ key: 'email' }, { key: 'pin', secret: true, required: false }] }] }))
    await expect(autoProtect.saveSetupValues(a.id, a.path, { JIRA_API_TOKEN: 'tok' })).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringMatching(/Jira is not complete/) })
    expect(world.rows.size).toBe(0)
    await autoProtect.saveSetupValues(a.id, a.path, { JIRA_API_TOKEN: 'tok', JIRA_API_TOKEN_TYPE: 'basic', JIRA_BASIC_USERNAME: '{param.email}', JIRA_PARAM_EMAIL: 'me@org.com', JIRA_PARAM_PIN: '1234' })
    const [record] = service.list()
    expect(record.status).toBe('complete')
    expect((await fieldsOf(record.id))?.params).toEqual([{ key: 'email', value: 'me@org.com', secret: false }, { key: 'pin', value: '1234', secret: true }])
    // An update merges over the record's params.
    await autoProtect.saveSetupValues(a.id, a.path, { JIRA_PARAM_PIN: '5678' })
    expect((await fieldsOf(record.id))?.params).toEqual([{ key: 'email', value: 'me@org.com', secret: false }, { key: 'pin', value: '5678', secret: true }])
  })

  it('refuses a slot that would not be complete, changing nothing', async () => {
    const a = addKitAgent('MAIL_HOST=imap.example.com\n')
    await expect(autoProtect.saveSetupValues(a.id, a.path, { MAIL_PASSWORD: 'pw', VENDOR_API_API_TOKEN: 'tok' }))
      .rejects.toMatchObject({ code: 'invalid_input', message: expect.stringMatching(/Work mail is not complete/) })
    expect(world.rows.size).toBe(0)
    expect(attached(a)).toEqual([])
    expect(envOf(a)).toBe('MAIL_HOST=imap.example.com\n')
  })

  it('answers lock_off with nothing saved when the lock went off before or under the hold', async () => {
    const a = addKitAgent('MAIL_HOST=imap.example.com\n')
    const real = service.importLocalRecords.bind(service)
    vi.spyOn(service, 'importLocalRecords').mockImplementationOnce(async (...args) => {
      desktopStateService.setCredentialsLock(a.path, null)
      return real(...args)
    })
    expect(await autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed' })).toBe('lock_off')
    expect(world.rows.size).toBe(0)
    expect(attached(a)).toEqual([])
    expect(envOf(a)).toBe('MAIL_HOST=imap.example.com\n')
    // Already off: refused before anything is read.
    expect(await autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed' })).toBe('lock_off')
    expect(world.rows.size).toBe(0)
  })

  it('saves while a turn holds the agent', async () => {
    const a = addKitAgent(null)
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      await autoProtect.saveSetupValues(a.id, a.path, { VENDOR_API_API_TOKEN: 'typed' })
      expect(attached(a)).toHaveLength(1)
    } finally { turn.release() }
  })
})
