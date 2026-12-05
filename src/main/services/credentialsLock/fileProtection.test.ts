import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'

/**
 * Credentials Lock round 2, R2-D2 in main: files in a locked kit agent's `credentials/` (P2, the
 * P4 helper gate), the lock-on preview's files, and R3 for a Secret file (Replace… through the
 * host's open dialog, Reveal text/binary, Save a copy…). Mocks as `protectedValues.test.ts`, with
 * the host's dialogs answering from `world.dialogs`.
 */
const world = vi.hoisted(() => ({ home: '', agents: [] as any[], rows: new Map<string, any>(), dialogs: { open: null as string | null, save: null as string | null, asked: [] as string[] } }))
vi.mock('../../host/runtimeHost', async () => {
  const { createFakePresence } = await import('../../host/desktop/credlockFakePresence')
  return { runtimeHost: { getPath: () => world.home, getAppPath: () => process.cwd(), isPackaged: false, shell: { openExternal: async () => {} }, keystore: {
    isEncryptionAvailable: () => true,
    isSecureStorageAvailable: () => true,
    encryptString: async (s: string) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0x93)),
    decryptString: async (b: Buffer) => Buffer.from([...b].map(v => v ^ 0x93)).toString()
  }, get presence() { return createFakePresence(() => world.home, {}) },
  dialogs: {
    openFile: async ({ title }: { title: string }) => { world.dialogs.asked.push(`open:${title}`); return world.dialogs.open },
    saveFile: async ({ title, defaultName }: { title: string; defaultName: string }) => { world.dialogs.asked.push(`save:${title}:${defaultName}`); return world.dialogs.save }
  } } }
})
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
import { lockedFileNames } from './lockedFiles'
import { serviceCredentialService as service } from '../serviceCredentials/service'
import { secretFileValues } from '../serviceCredentials/transforms'
import { desktopStateService } from '../localAgents/desktopStateService'
import { turnLock } from '../localAgents/turnLock'
import { credentialStates } from '../localAgents/agentFolderText'
import { readManifest, manifestPath, readStamp } from '../../kit/manifestIo'
import { credentialHelper } from '../serviceCredentials/helper'
import { resetVaultAgentsForTest } from '../../vault/isVaultAgent'
import { publishEvent } from '../../host/events'
import { CREDENTIALS_LOCK_CHANGED } from '../../../shared/credentialsLock'

const U = '__default__'
const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (check()) return
  throw new Error('timed out')
}
const answer = (value: 'approve' | 'deny') => writeFileSync(join(world.home, 'credlock-fake.json'), JSON.stringify({ answer: value }))
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const PEM = Buffer.from('-----BEGIN PRIVATE KEY-----\nsigning-secret-PEM\n-----END PRIVATE KEY-----\n')
const BINARY = Buffer.from([0x30, 0x82, 0x00, 0xff, 0x00, 0x01, 0x7f])
const SA = Buffer.from(JSON.stringify({ type: 'service_account', project_id: 'proj', private_key: '-----BEGIN PRIVATE KEY-----\nsa-secret\n-----END PRIVATE KEY-----\n', client_email: 'robot@proj.iam.test' }))

let listener: ((agentId: string) => void) | null = null
const watcher = { onCredentialsDirChanged(fn: (agentId: string) => void) { listener = fn; return () => { listener = null } } }

beforeEach(async () => {
  world.home = mkdtempSync(join(tmpdir(), 'cinna-file-protect-')); world.rows.clear(); world.agents = []
  world.dialogs = { open: null, save: null, asked: [] }
  resetVaultAgentsForTest([])
  service.installUnlockCheck(() => false)
  await service.activate(U)
  vi.mocked(publishEvent).mockClear(); lockWrote.mockClear()
  autoProtectTiming.stableMs = 60
  autoProtect.start(watcher)
})
afterEach(async () => {
  autoProtect.stop()
  vi.restoreAllMocks(); service.retire(); world.agents = []; turnLock.releaseAll(); credentialsLockService.reset(); await service.closeTokenServer(); await sleep()
  resetVaultAgentsForTest(); rmSync(world.home, { recursive: true, force: true })
})

interface Options { lock?: boolean; slug?: string; helper?: string; slots?: unknown[] }
function addKitAgent({ lock = true, slug = 'kit', helper, slots = [{ name: 'Vendor API', type: 'api_token' }] }: Options = {}) {
  const path = join(world.home, slug); mkdirSync(join(path, 'credentials'), { recursive: true })
  mkdirSync(join(path, 'scripts'))
  const helperPath = join(path, 'scripts', 'cinna_credentials.py')
  copyFileSync(join(process.cwd(), 'resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py'), helperPath)
  if (helper) writeFileSync(helperPath, readFileSync(helperPath, 'utf8').replace(/^HELPER_VERSION\s*=.*$/m, `HELPER_VERSION = "${helper}"`))
  writeFileSync(join(path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: slots }))
  const a: any = { id: `folder:${slug}`, kind: 'kit', path, name: 'Ledger', skills: [] }
  Object.defineProperty(a, 'credentials', { enumerable: true, get: () => credentialStates(readManifest(manifestPath(path)), new Set(), service.metadataForPath(path)) })
  world.agents.push(a)
  if (lock) desktopStateService.setCredentialsLock(path, { lockAfterMs: 300_000 })
  return a as { id: string; kind: 'kit'; path: string }
}
const cred = (a: { path: string }, name: string) => join(a.path, 'credentials', name)
const put = (a: { path: string }, name: string, bytes: Buffer | string) => writeFileSync(cred(a, name), bytes)
const attached = (a: { path: string }) => (desktopStateService.read(a.path, 'kit').serviceCredentials?.local ?? []).map(v => v.ref)
async function settle(a: { id: string }) { await sleep(); for (let i = 0; i < 200 && turnLock.isLocked(a.id); i++) await sleep(10) }
/** Run the scan and wait until the agent's chain is idle. */
async function scan(a: { id: string }, ms = 300) { listener!(a.id); await sleep(ms); await settle(a) }
const status = (a: { id: string }) => credentialsLockApi.status(U, a.id)

describe('Credentials Lock: files in credentials/ (P2, P4)', () => {
  it('protects a .pem as a file credential, attached, and deletes the file only afterwards; the notice names it', async () => {
    const a = addKitAgent()
    put(a, 'signing.pem', PEM)
    // The file must still be there when its record is made (delete after the record, never before).
    const seen: boolean[] = []
    const save = service.save.bind(service)
    vi.spyOn(service, 'save').mockImplementation(async (input) => { seen.push(existsSync(cred(a, 'signing.pem'))); return save(input) })
    listener!(a.id)
    await until(() => !existsSync(cred(a, 'signing.pem')))
    await settle(a)
    expect(seen).toEqual([true])
    const records = service.list()
    expect(records.map(r => [r.name, r.type, r.file?.filename, r.file?.size, r.file?.sha256, r.file?.text])).toEqual([['signing.pem', 'file', 'signing.pem', PEM.length, sha(PEM), true]])
    expect(attached(a)).toEqual([records[0].id])
    expect(await service.localFields(records[0].id)).toMatchObject({ filename: 'signing.pem', content_base64: PEM.toString('base64') })
    const s = await status(a)
    expect(s.protectedNotice).toEqual({ id: expect.any(String), names: ['signing.pem'], files: ['signing.pem'], at: expect.any(Number) })
    expect(s.outside).toEqual([])
    expect(JSON.stringify(s)).not.toContain('signing-secret')
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: a.id })
    expect(lockWrote).toHaveBeenCalledWith(U, a.id)
    // Nothing of it is left in the folder (no generated file under the lock either).
    for (const name of readdirSync(join(a.path, 'credentials'))) expect(readFileSync(cred(a, name)).includes('signing-secret')).toBe(false)
    expect(lockedFileNames(a)).toEqual(['signing.pem'])
  })

  it('a file whose attach fails stays where it is, and no record is left', async () => {
    const a = addKitAgent()
    put(a, 'signing.pem', PEM)
    const patch = desktopStateService.patch.bind(desktopStateService)
    let failed = 0
    vi.spyOn(desktopStateService, 'patch').mockImplementation((path, kind, value) => {
      if ('serviceCredentials' in (value as object) && failed === 0) { failed++; throw new Error('state write refused') }
      return patch(path, kind, value)
    })
    await scan(a)
    expect(failed).toBe(1)
    expect(readFileSync(cred(a, 'signing.pem')).equals(PEM)).toBe(true)
    expect(world.rows.size).toBe(0)
    expect(attached(a)).toEqual([])
    expect((await status(a)).outside).toEqual([{ name: 'signing.pem', where: 'file', reason: 'protect_failed' }])
    // The next scan succeeds and clears it.
    await scan(a)
    expect(existsSync(cred(a, 'signing.pem'))).toBe(false)
    expect((await status(a)).outside).toEqual([])
  })

  it('a file changed while its record was made is left intact, the record rolled back, and the new bytes protected later', async () => {
    const a = addKitAgent()
    put(a, 'signing.pem', PEM)
    // Whole milliseconds, so the mtime can be put back exactly.
    utimesSync(cred(a, 'signing.pem'), new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    // Same size, other bytes: only the SHA-256 can tell.
    const NEWER = Buffer.from(PEM.toString().replace('signing-secret-PEM', 'signing-NEWERS-PEM'))
    expect(NEWER.length).toBe(PEM.length)
    const save = service.save.bind(service)
    const made: string[] = []
    let contentAtRollback: Buffer | null = null
    vi.spyOn(service, 'save').mockImplementation(async (input) => {
      const dto = await save(input)
      made.push(dto.id)
      // The agent rewrites the file while the first protection is making its record.
      // Its mtime put back as it was: only the SHA-256 of the bytes can tell.
      if (made.length === 1) { const before = statSync(cred(a, 'signing.pem')); writeFileSync(cred(a, 'signing.pem'), NEWER); utimesSync(cred(a, 'signing.pem'), before.atime, before.mtime) }
      return dto
    })
    const remove = service.remove.bind(service)
    vi.spyOn(service, 'remove').mockImplementation((id) => { contentAtRollback = readFileSync(cred(a, 'signing.pem')); remove(id) })
    listener!(a.id)
    await until(() => made.length >= 2 && !existsSync(cred(a, 'signing.pem')))
    await settle(a)
    // Rolled back with the file still there, holding what the agent wrote.
    expect(contentAtRollback && (contentAtRollback as Buffer).equals(NEWER)).toBe(true)
    expect(world.rows.has(made[0])).toBe(false)
    // Then protected again: one record, the newer bytes, never the old ones.
    expect(service.list().map(r => r.id)).toEqual([made[1]])
    expect((await service.localFields(made[1]))?.content_base64).toBe(NEWER.toString('base64'))
  })

  it('a stalled writer that resumes while the record is attached (after the read, before the delete) keeps its file whole; the full file is protected later', async () => {
    const a = addKitAgent()
    const HEAD = Buffer.from('-----BEGIN PRIVATE KEY-----\nsigning-')
    const TAIL = Buffer.from('rest-of-the-key\n-----END PRIVATE KEY-----\n')
    put(a, 'signing.pem', HEAD)
    const patch = desktopStateService.patch.bind(desktopStateService)
    let resumed = false, unlinkedTruncated = false
    vi.spyOn(desktopStateService, 'patch').mockImplementation((path, kind, value) => {
      const out = patch(path, kind, value)
      // The first attach (the truncated record) is written: now the writer finishes its file.
      if ('serviceCredentials' in (value as object) && !resumed && (value as any).serviceCredentials.local.length) { resumed = true; appendFileSync(cred(a, 'signing.pem'), TAIL) }
      return out
    })
    const remove = service.remove.bind(service)
    vi.spyOn(service, 'remove').mockImplementation((id) => { if (!existsSync(cred(a, 'signing.pem'))) unlinkedTruncated = true; remove(id) })
    listener!(a.id)
    await until(() => resumed && !existsSync(cred(a, 'signing.pem')))
    await settle(a)
    expect(unlinkedTruncated).toBe(false)
    const records = service.list()
    expect(records).toHaveLength(1)
    expect((await service.localFields(records[0].id))?.content_base64).toBe(Buffer.concat([HEAD, TAIL]).toString('base64'))
    expect(attached(a)).toEqual([records[0].id])
  })

  it('a service-account JSON fills the declared google_service_account slot that has nothing attached', async () => {
    const a = addKitAgent({ slots: [{ name: 'GCP', type: 'google_service_account', service_uri: 'gcp' }] })
    put(a, 'gcp-key.json', SA)
    await scan(a)
    expect(existsSync(cred(a, 'gcp-key.json'))).toBe(false)
    const records = service.list()
    expect(records.map(r => [r.name, r.type, r.serviceUri])).toEqual([['GCP', 'google_service_account', 'gcp']])
    expect(attached(a)).toEqual([records[0].id])
    expect((world.agents[0].credentials as any[])[0].attachment).toEqual({ credentialId: records[0].id, state: 'ready' })
    expect(await service.localFields(records[0].id)).toMatchObject({ type: 'service_account', client_email: 'robot@proj.iam.test' })
    // Named in the notice, but no `credential_file_path` file.
    expect((await status(a)).protectedNotice).toMatchObject({ names: ['gcp-key.json'], files: [] })
  })

  it('a service-account JSON with no free slot is a plain file, and files need no declaration (P1 is for .env)', async () => {
    const a = addKitAgent({ slots: [] })
    put(a, 'gcp-key.json', SA)
    put(a, 'vendor.p12', BINARY)
    await scan(a)
    expect(service.list().map(r => [r.name, r.type]).sort()).toEqual([['gcp-key.json', 'file'], ['vendor.p12', 'file']])
    expect((await status(a)).protectedNotice).toMatchObject({ names: ['gcp-key.json', 'vendor.p12'], files: ['gcp-key.json', 'vendor.p12'] })
  })

  it('a second write of a protected file updates its record in place', async () => {
    const a = addKitAgent()
    put(a, 'signing.pem', PEM)
    await scan(a)
    const [first] = service.list()
    const NEXT = Buffer.from('second version of the key\n')
    put(a, 'signing.pem', NEXT)
    await scan(a)
    expect(service.list().map(r => r.id)).toEqual([first.id])
    expect(attached(a)).toEqual([first.id])
    expect((await service.localFields(first.id))?.content_base64).toBe(NEXT.toString('base64'))
  })

  it('leaves outside: over 1 MiB (too_large), a link (symlink, the target untouched), a bad name (invalid_filename)', async () => {
    const a = addKitAgent()
    put(a, 'big.bin', Buffer.alloc(2 * 1_048_576, 1))
    const target = join(world.home, 'elsewhere.pem'); writeFileSync(target, PEM)
    symlinkSync(target, cred(a, 'linked.pem'))
    put(a, 'my key.pem', PEM)
    await scan(a)
    expect(world.rows.size).toBe(0)
    expect(existsSync(cred(a, 'big.bin'))).toBe(true)
    expect(readFileSync(target).equals(PEM)).toBe(true)
    expect(existsSync(cred(a, 'linked.pem'))).toBe(true)
    expect((await status(a)).outside).toEqual([
      { name: 'big.bin', where: 'file', reason: 'too_large' },
      { name: 'linked.pem', where: 'file', reason: 'symlink' },
      { name: 'my key.pem', where: 'file', reason: 'invalid_filename' }
    ])
  })

  it('a helper older than 1.30.0 moves no file: each is helper_outdated (P4)', async () => {
    const a = addKitAgent({ helper: '1.29.1' })
    put(a, 'signing.pem', PEM)
    await scan(a)
    expect(world.rows.size).toBe(0)
    expect(readFileSync(cred(a, 'signing.pem')).equals(PEM)).toBe(true)
    expect((await status(a)).outside).toEqual([{ name: 'signing.pem', where: 'file', reason: 'helper_outdated' }])
  })

  it('a 1.30.0 helper, below the 1.35.1 lock floor, still gets its files protected: the file floor stays 1.30.0', async () => {
    const a = addKitAgent({ helper: '1.30.0' })
    put(a, 'signing.pem', PEM)
    await scan(a)
    expect(existsSync(cred(a, 'signing.pem'))).toBe(false)
    expect((await status(a)).outside).toEqual([])
  })

  it('a kit agent with no credential helper moves no file either: each is helper_outdated', async () => {
    const a = addKitAgent()
    rmSync(join(a.path, 'scripts', 'cinna_credentials.py'))
    put(a, 'signing.pem', PEM)
    await scan(a)
    expect(existsSync(cred(a, 'signing.pem'))).toBe(true)
    expect((await status(a)).outside).toEqual([{ name: 'signing.pem', where: 'file', reason: 'helper_outdated' }])
  })

  it('updating the helper scans again (nothing under credentials/ changed); after stop it no longer does', async () => {
    const a = addKitAgent({ helper: '1.29.1' })
    const helperPath = join(a.path, 'scripts', 'cinna_credentials.py')
    put(a, 'signing.pem', PEM)
    await scan(a)
    expect(existsSync(cred(a, 'signing.pem'))).toBe(true)
    autoProtect.stop(); autoProtect.start(watcher); autoProtect.start(watcher)
    await credentialHelper.update(a.id, readStamp(helperPath)!)
    await until(() => !existsSync(cred(a, 'signing.pem')))
    await settle(a)
    expect(service.list().map(r => r.name)).toEqual(['signing.pem'])
    // Stopped: an update schedules nothing (the listener is gone), and never fails the update.
    const b = addKitAgent({ helper: '1.29.1', slug: 'other' })
    put(b, 'other.pem', PEM)
    autoProtect.stop()
    await credentialHelper.update(b.id, readStamp(join(b.path, 'scripts', 'cinna_credentials.py'))!)
    await sleep(200)
    expect(existsSync(cred(b, 'other.pem'))).toBe(true)
  })

  it('stops at 10 MiB per agent, counting what is attached and the earlier files of the same scan', async () => {
    const a = addKitAgent()
    // 9 MiB already attached.
    const ids: string[] = []
    for (let i = 0; i < 9; i++) ids.push((await service.save({ name: `f${i}`, type: 'file', values: secretFileValues(`f${i}.bin`, Buffer.alloc(1_048_576, i + 1)) })).id)
    await service.setAttachments(a.id, 'local', ids); await settle(a)
    put(a, 'a.bin', Buffer.alloc(600_000, 7))
    put(a, 'b.bin', Buffer.alloc(600_000, 8))
    await scan(a)
    expect(existsSync(cred(a, 'a.bin'))).toBe(false)
    expect(existsSync(cred(a, 'b.bin'))).toBe(true)
    expect((await status(a)).outside).toEqual([{ name: 'b.bin', where: 'file', reason: 'total_too_large' }])
  })

  it('counts an attached Core file in the 10 MiB as well', async () => {
    const a = addKitAgent()
    const ids: string[] = []
    for (let i = 0; i < 9; i++) ids.push((await service.save({ name: `f${i}`, type: 'file', values: secretFileValues(`f${i}.bin`, Buffer.alloc(1_048_576, i + 1)) })).id)
    await service.setAttachments(a.id, 'local', ids); await settle(a)
    // 9 MiB local beside a Core file of 1 MiB: nothing more fits.
    const metadataForPath = service.metadataForPath.bind(service)
    vi.spyOn(service, 'metadataForPath').mockImplementation((path) => [...metadataForPath(path), { id: 'cloud-row', origin: 'cloud', cloudId: 'cf-1', name: 'Vendor keystore', type: 'file', serviceUri: null,
      relation: 'owned', localUseAllowed: true, state: 'ready', file: { filename: 'vendor.p12', size: 1_048_576, sha256: 'x', mimeType: null } } as never])
    put(a, 'a.bin', Buffer.alloc(600_000, 7))
    await scan(a)
    expect(existsSync(cred(a, 'a.bin'))).toBe(true)
    expect((await status(a)).outside).toEqual([{ name: 'a.bin', where: 'file', reason: 'total_too_large' }])
  })

  it('waits for the folder to hold still, and an empty file is not written yet', async () => {
    const a = addKitAgent()
    put(a, 'signing.pem', '')
    listener!(a.id)
    await sleep(30)
    put(a, 'signing.pem', PEM.subarray(0, 10))
    listener!(a.id)
    await sleep(45)
    // Still inside the re-armed wait.
    expect(world.rows.size).toBe(0)
    put(a, 'signing.pem', PEM)
    listener!(a.id)
    await until(() => !existsSync(cred(a, 'signing.pem')))
    await settle(a)
    expect((await service.localFields(service.list()[0].id))?.content_base64).toBe(PEM.toString('base64'))
    // An empty file alone: neither moved nor listed.
    put(a, 'later.pem', '')
    await scan(a)
    expect(existsSync(cred(a, 'later.pem'))).toBe(true)
    expect((await status(a)).outside).toEqual([])
  })

  it('ignores the standard files, junk, its own temp and side files, and never enters a subdirectory', async () => {
    const a = addKitAgent()
    put(a, '.gitignore', '*\n!.gitignore\n!README.md\n!*.example\n')
    for (const name of ['README.md', '.env.example', 'settings.example', 'credentials.json', '.DS_Store', 'Thumbs.db', 'desktop.ini', '._signing.pem', 'notes.swp', 'notes.txt~',
      `.env.${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.tmp`]) put(a, name, 'x')
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 't' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    put(a, `${own.id}.json`, '{"legacy":"side file"}')
    mkdirSync(cred(a, 'nested')); put(a, 'nested/inner.pem', PEM)
    put(a, '.env', 'VENDOR_API_API_TOKEN=\n')
    await scan(a)
    expect(service.list().map(r => r.id)).toEqual([own.id])
    expect(existsSync(cred(a, 'nested/inner.pem'))).toBe(true)
    expect(existsSync(cred(a, `${own.id}.json`))).toBe(true)
    expect((await status(a)).outside).toEqual([])
    expect((await status(a)).protectedNotice).toBeNull()
  })

  it('never takes a template (.example/.sample/.template dot-segment), a Markdown note, or a file git tracks; none is listed as outside', async () => {
    const a = addKitAgent()
    const templates = ['x.sample', 'config.template', 'service-account.json.sample', 'x.example.json', 'a.SAMPLE', '.sample', 'SETUP.md', 'notes.MD']
    for (const name of templates) put(a, name, SA)
    put(a, 'token.txt', 'tracked-token')
    put(a, 'loose.pem', PEM)
    execFileSync('git', ['init', '-q', a.path])
    execFileSync('git', ['-C', a.path, 'add', '-f', 'credentials/token.txt'])
    expect((await credentialsLockApi.lockOnPreview(U, a.id))).toMatchObject({ ok: true, files: { names: ['loose.pem'] } })
    await scan(a)
    expect(existsSync(cred(a, 'loose.pem'))).toBe(false)
    for (const name of [...templates, 'token.txt']) expect(existsSync(cred(a, name))).toBe(true)
    expect(service.list().map(r => r.name)).toEqual(['loose.pem'])
    expect((await status(a)).outside).toEqual([])
    // No repository: nothing is tracked, so the same file is taken.
    rmSync(join(a.path, '.git'), { recursive: true, force: true })
    await scan(a)
    expect(existsSync(cred(a, 'token.txt'))).toBe(false)
  })

  it('moves no file when git cannot say what it tracks in a repository (fail safe)', async () => {
    const { handoverGit } = await import('../handoverGit')
    const spy = vi.spyOn(handoverGit, 'trackedUnder').mockResolvedValue(null)
    try {
      const a = addKitAgent()
      put(a, 'loose.pem', PEM)
      await scan(a)
      expect(existsSync(cred(a, 'loose.pem'))).toBe(true)
      expect(service.list()).toEqual([])
    } finally { spy.mockRestore() }
  })

  it('the lock-on preview lists the files; a protection of only those raises no notice (P3)', async () => {
    const a = addKitAgent({ lock: false })
    put(a, 'signing.pem', PEM)
    put(a, '.env', 'VENDOR_API_API_TOKEN=tok-1\n')
    expect(await credentialsLockApi.lockOnPreview(U, a.id)).toEqual({ ok: true, values: { names: ['VENDOR_API_API_TOKEN'] }, files: { names: ['signing.pem'] } })
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    autoProtect.lockTurnedOn(a.id)
    await until(() => !existsSync(cred(a, 'signing.pem')))
    await settle(a)
    expect((await status(a)).protectedNotice).toBeNull()
    // A file the confirmation did not list raises one.
    put(a, 'other.pem', PEM)
    await scan(a)
    expect((await status(a)).protectedNotice).toMatchObject({ names: ['other.pem'], files: ['other.pem'] })
  })
})

describe('Credentials Lock: a protected Secret file (R3)', () => {
  async function protectedFile(a: { id: string; path: string }, filename = 'signing.pem', bytes = PEM) {
    put(a, filename, bytes)
    await scan(a)
    return service.list().find(r => r.file?.filename === filename)!
  }

  it('lists it as a file row with its facts, never the content', async () => {
    const a = addKitAgent()
    const r = await protectedFile(a)
    const listed = credentialsLockApi.protectedList(U, a.id)
    expect(listed).toEqual({ ok: true, rows: [{ ref: r.id, source: 'local', kind: 'file', slot: null, name: 'signing.pem', type: 'file', serviceUri: null, protectedAt: expect.any(Number),
      fields: ['filename', 'content_base64', 'mime_type'], secretFields: ['content_base64'], file: { filename: 'signing.pem', size: PEM.length, sha256: sha(PEM), mimeType: null, text: true } }] })
    expect(JSON.stringify(listed)).not.toContain('signing-secret')
    expect(await credentialsLockApi.replace(U, a.id, r.id, { filename: 'x' })).toMatchObject({ ok: false, code: 'invalid_input' })
  })

  it('Reveal: denied without presence; a text file as text; a binary file as size and SHA-256 only', async () => {
    const a = addKitAgent()
    const text = await protectedFile(a)
    const bin = await protectedFile(a, 'vendor.p12', BINARY)
    answer('deny')
    expect(await credentialsLockApi.reveal(U, a.id, text.id)).toEqual({ ok: false, code: 'denied' })
    answer('approve')
    expect(await credentialsLockApi.reveal(U, a.id, text.id)).toEqual({ ok: true, kind: 'text', filename: 'signing.pem', text: PEM.toString() })
    const binary = await credentialsLockApi.reveal(U, a.id, bin.id)
    expect(binary).toEqual({ ok: true, kind: 'binary', filename: 'vendor.p12', size: BINARY.length, sha256: sha(BINARY) })
  })

  it('Replace… takes the picked file without a prompt; the name follows the picked file unless a slot names it', async () => {
    const a = addKitAgent({ slots: [{ name: 'Signing', type: 'file', filename: 'signing.pem' }] })
    const r = await protectedFile(a)
    const picked = join(world.home, 'new-signing.pem'); writeFileSync(picked, 'replaced key\n')
    // Cancelled: nothing changes.
    expect(await credentialsLockApi.replaceFile(U, a.id, r.id)).toEqual({ ok: false, code: 'cancelled' })
    world.dialogs.open = picked
    expect(await credentialsLockApi.replaceFile(U, a.id, r.id)).toEqual({ ok: true })
    // The slot names signing.pem: the record keeps it.
    expect(await service.localFields(r.id)).toMatchObject({ filename: 'signing.pem', content_base64: Buffer.from('replaced key\n').toString('base64') })
    expect(world.dialogs.asked).toEqual(['open:Replace signing.pem', 'open:Replace signing.pem'])
    expect(existsSync(join(world.home, 'credlock-fake-prompts.jsonl'))).toBe(false)
    // A record no slot names takes the picked file's name.
    const other = await protectedFile(a, 'vendor.p12', BINARY)
    const next = join(world.home, 'vendor-2026.p12'); writeFileSync(next, BINARY)
    world.dialogs.open = next
    expect(await credentialsLockApi.replaceFile(U, a.id, other.id)).toEqual({ ok: true })
    expect((await service.localFields(other.id))?.filename).toBe('vendor-2026.p12')
    // Refusals as data: empty, too large, a link.
    const empty = join(world.home, 'empty.pem'); writeFileSync(empty, '')
    world.dialogs.open = empty
    expect(await credentialsLockApi.replaceFile(U, a.id, r.id)).toMatchObject({ ok: false, code: 'invalid_file_content' })
    const big = join(world.home, 'big.pem'); writeFileSync(big, Buffer.alloc(1_048_577, 1))
    world.dialogs.open = big
    expect(await credentialsLockApi.replaceFile(U, a.id, r.id)).toMatchObject({ ok: false, code: 'file_too_large' })
    const link = join(world.home, 'link.pem'); symlinkSync(picked, link)
    world.dialogs.open = link
    expect(await credentialsLockApi.replaceFile(U, a.id, r.id)).toMatchObject({ ok: false, code: 'invalid_file_content' })
  })

  it('Save a copy…: presence, then the save dialog with the filename, then the bytes 0600; denied writes nothing', async () => {
    const a = addKitAgent()
    const r = await protectedFile(a, 'vendor.p12', BINARY)
    const target = join(world.home, 'copy.p12')
    world.dialogs.save = target
    answer('deny')
    expect(await credentialsLockApi.saveCopy(U, a.id, r.id)).toEqual({ ok: false, code: 'denied' })
    expect(existsSync(target)).toBe(false)
    expect(world.dialogs.asked).toEqual([])
    answer('approve')
    expect(await credentialsLockApi.saveCopy(U, a.id, r.id)).toEqual({ ok: true })
    expect(readFileSync(target).equals(BINARY)).toBe(true)
    expect(statSync(target).mode & 0o777).toBe(0o600)
    expect(world.dialogs.asked).toEqual(['save:Save a copy of vendor.p12:vendor.p12'])
    world.dialogs.save = null
    expect(await credentialsLockApi.saveCopy(U, a.id, r.id)).toEqual({ ok: false, code: 'cancelled' })
  })

  it('Remove works for a file as for a value', async () => {
    const a = addKitAgent()
    const r = await protectedFile(a)
    expect(await credentialsLockApi.remove(U, a.id, r.id)).toEqual({ ok: true })
    expect(world.rows.has(r.id)).toBe(false)
    expect(attached(a)).toEqual([])
    expect(lockedFileNames(a)).toEqual([])
  })
})
