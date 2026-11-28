import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'

/**
 * Credentials Lock L8 end to end in main: Import… makes encrypted local records of the
 * slots `.env` fills, attaches them, then rewrites the file. Refused as data with the lock
 * off, for a vault agent, or over a file that changed since the plan; and nothing in the
 * file moves when attaching (or the rewrite) fails. Mocks as `serviceCredentials/credentialsLock.test.ts`.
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
vi.mock('../localAgents/localAgentService', () => ({ localAgentService: { list: () => ({ agents: world.agents, roots: [], homeAccess: 'ready', homeMissing: false }), get: (_: string, id: string) => { const a = world.agents.find(a => a.id === id); if (!a) throw new Error('Agent missing'); return a } } }))
vi.mock('../localAgents/scannerService', () => ({ markAllRootsDirty() {} }))
vi.mock('../../shell/env', () => ({ getShellEnv: async () => process.env, usableTool: async (bin: string) => bin }))
vi.mock('../serviceCredentials/cloud', () => ({ serviceCredentialCloud: { list: async () => ({ items: [] }), materialize: async () => ({ items: [], refused: [] }), provisionLocal: async () => ({ slots: [] }) } }))
import { credentialsLockApi } from './credentialsLockApi'
import { credentialsLockService } from './credentialsLockService'
import { serviceCredentialService as service } from '../serviceCredentials/service'
import { desktopStateService } from '../localAgents/desktopStateService'
import { turnLock } from '../localAgents/turnLock'
import { resetVaultAgentsForTest } from '../../vault/isVaultAgent'
import { publishEvent } from '../../host/events'
import { CREDENTIALS_LOCK_CHANGED } from '../../../shared/credentialsLock'

const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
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

beforeEach(async () => {
  world.home = mkdtempSync(join(tmpdir(), 'cinna-env-import-')); world.rows.clear(); world.agents = []
  resetVaultAgentsForTest([])
  service.installUnlockCheck(() => false)
  await service.activate('__default__')
  vi.mocked(publishEvent).mockClear()
})
afterEach(async () => {
  vi.restoreAllMocks(); service.retire(); world.agents = []; turnLock.releaseAll(); credentialsLockService.reset(); await service.closeTokenServer(); await sleep()
  resetVaultAgentsForTest(); rmSync(world.home, { recursive: true, force: true })
})

function addKitAgent(env = ENV, lock = true) {
  const path = join(world.home, 'kit'); mkdirSync(join(path, 'credentials'), { recursive: true })
  // The bundled kit helper: the file's reader, and what marks a kit agent here.
  mkdirSync(join(path, 'scripts')); copyFileSync(join(process.cwd(), 'resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py'), join(path, 'scripts', 'cinna_credentials.py'))
  writeFileSync(join(path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [
    { name: 'Vendor API', type: 'api_token' },
    { name: 'Work mail', type: 'email_imap', env_prefix: 'MAIL_', service_uri: 'work-mail' }
  ] }))
  writeFileSync(join(path, 'credentials', '.env'), env); chmodSync(join(path, 'credentials', '.env'), 0o640)
  const a = { id: 'folder:kit', kind: 'kit', path, name: 'Ledger', skills: [] }
  world.agents.push(a)
  if (lock) desktopStateService.setCredentialsLock(path, { lockAfterMs: 300_000 })
  return a
}
const envOf = (a: { path: string }) => readFileSync(join(a.path, 'credentials', '.env'), 'utf8')
const attached = (a: { path: string; kind: string }) => (desktopStateService.read(a.path, a.kind as 'kit').serviceCredentials?.local ?? []).map(v => v.ref)
async function plan(a: { id: string }) {
  const result = credentialsLockApi.envImportPlan('__default__', a.id)
  if (!result.ok) throw new Error(result.code)
  return result.plan
}

describe('Credentials Lock .env import', () => {
  it('counts the values, plans by slot, imports, attaches and rewrites the file in place', async () => {
    const a = addKitAgent()
    expect((await credentialsLockApi.status('__default__', a.id)).envValues).toEqual({ count: 6, importable: true })
    const p = await plan(a)
    expect(p.slots).toEqual([
      { name: 'Vendor API', type: 'api_token', envNames: ['VENDOR_API_API_TOKEN'] },
      { name: 'Work mail', type: 'email_imap', envNames: ['MAIL_HOST', 'MAIL_LOGIN', 'MAIL_PASSWORD', 'MAIL_PORT'] }
    ])
    expect(p.unmapped).toEqual([{ name: 'STRAY', reason: 'no_slot' }])
    expect(JSON.stringify(p)).not.toMatch(/secret|mtimeMs|hash/)

    const result = await credentialsLockApi.envImport('__default__', a.id, p.token)
    expect(result).toEqual({ ok: true, imported: 2 })
    expect(envOf(a)).toBe([
      '# Vendor portal',
      '# VENDOR_API_API_TOKEN=  # moved into Cinna (Credentials Lock)',
      '',
      '# MAIL_HOST=  # moved into Cinna (Credentials Lock)',
      '# MAIL_PORT=  # moved into Cinna (Credentials Lock)',
      '# MAIL_LOGIN=  # moved into Cinna (Credentials Lock)',
      '# MAIL_PASSWORD=  # moved into Cinna (Credentials Lock)',
      'STRAY=stays',
      ''
    ].join('\n'))
    expect(statSync(join(a.path, 'credentials', '.env')).mode & 0o777).toBe(0o640)
    const records = service.list()
    expect(records.map(r => [r.name, r.type, r.serviceUri, r.status])).toEqual([
      ['Vendor API', 'api_token', null, 'complete'], ['Work mail', 'email_imap', 'work-mail', 'complete']
    ])
    expect(attached(a).sort()).toEqual(records.map(r => r.id).sort())
    // Encrypted like every local record: the value is not in the stored row.
    for (const row of world.rows.values()) expect(Buffer.from(row.payload_enc).toString()).not.toMatch(/secret/)
    // STRAY is left, and no slot can take it: counted, not importable.
    expect((await credentialsLockApi.status('__default__', a.id)).envValues).toEqual({ count: 1, importable: false })
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: a.id })
  })

  it('leaves a slot that already has a credential attached alone: no second record, its lines untouched', async () => {
    const a = addKitAgent()
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'attached-secret' } })
    await service.setAttachments(a.id, 'local', [own.id]); await sleep()
    const p = await plan(a)
    expect(p.slots.map(s => s.name)).toEqual(['Work mail'])
    expect(p.unmapped).toEqual([{ name: 'STRAY', reason: 'no_slot' }, { name: 'VENDOR_API_API_TOKEN', reason: 'already_attached' }])
    // Settle the attach's own queued regeneration so the stamp is the file's.
    for (let i = 0; i < 100 && turnLock.isLocked(a.id); i++) await sleep()
    expect(await credentialsLockApi.envImport('__default__', a.id, p.token)).toEqual({ ok: true, imported: 1 })
    expect(envOf(a)).toContain('export VENDOR_API_API_TOKEN="tok-secret-1"\n')
    expect(envOf(a)).toContain('# MAIL_HOST=  # moved into Cinna (Credentials Lock)\n')
    expect(service.list().filter(r => r.name === 'Vendor API')).toHaveLength(1)
    expect(attached(a)).toHaveLength(2)
  })

  it('refuses with the lock off, for a vault agent, and over a stamp that is not a stamp', async () => {
    const a = addKitAgent(ENV, false)
    expect((await credentialsLockApi.status('__default__', a.id)).envValues).toEqual({ count: 0, importable: false })
    expect(credentialsLockApi.envImportPlan('__default__', a.id)).toEqual({ ok: false, code: 'not_enabled' })
    expect(await credentialsLockApi.envImport('__default__', a.id, { mtimeMs: 1, size: 1, hash: 'x' })).toEqual({ ok: false, code: 'not_enabled' })
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    expect(await credentialsLockApi.envImport('__default__', a.id, 'nope')).toEqual({ ok: false, code: 'invalid_input' })
    resetVaultAgentsForTest(['vault:x'])
    expect(credentialsLockApi.envImportPlan('__default__', 'vault:x')).toEqual({ ok: false, code: 'vault_agent' })
    expect(await credentialsLockApi.envImport('__default__', 'vault:x', { mtimeMs: 1, size: 1, hash: 'x' })).toEqual({ ok: false, code: 'vault_agent' })
    expect(envOf(a)).toBe(ENV)
    expect(world.rows.size).toBe(0)
  })

  it('takes only the latest plan token for the agent', async () => {
    const a = addKitAgent()
    const first = await plan(a)
    const second = await plan(a)
    expect(first.token).not.toBe(second.token)
    expect(await credentialsLockApi.envImport('__default__', a.id, first.token)).toEqual({ ok: false, code: 'invalid_input' })
    expect(await credentialsLockApi.envImport('__default__', a.id, { mtimeMs: 1, size: 1, hash: 'x' })).toEqual({ ok: false, code: 'invalid_input' })
    expect(envOf(a)).toBe(ENV)
    expect(await credentialsLockApi.envImport('__default__', a.id, second.token)).toEqual({ ok: true, imported: 2 })
  })

  it('a file that is not UTF-8 is refused and left as it is', async () => {
    const a = addKitAgent()
    const bytes = Buffer.concat([Buffer.from(ENV), Buffer.from([0xff, 0xfe, 0x0a])])
    writeFileSync(join(a.path, 'credentials', '.env'), bytes)
    expect(credentialsLockApi.envImportPlan('__default__', a.id)).toEqual({ ok: false, code: 'import_failed', message: 'credentials/.env is not UTF-8 text, so nothing was imported.' })
    expect((await credentialsLockApi.status('__default__', a.id)).envValues.importable).toBe(false)
    expect(readFileSync(join(a.path, 'credentials', '.env')).equals(bytes)).toBe(true)
    expect(world.rows.size).toBe(0)
  })

  it('a rollback whose detach fails keeps the original error and the records the agent still points at', async () => {
    const a = addKitAgent()
    const p = await plan(a)
    const save = service.save.bind(service)
    vi.spyOn(service, 'save').mockImplementation(async (input) => {
      const made = await save(input)
      writeFileSync(join(a.path, 'credentials', '.env'), ENV + '# an editor saved\n')
      return made
    })
    const patch = desktopStateService.patch.bind(desktopStateService)
    let attaches = 0
    vi.spyOn(desktopStateService, 'patch').mockImplementation((path, kind, value) => {
      // The import's attach goes through; the rollback's detach fails.
      if ((value as { serviceCredentials?: unknown }).serviceCredentials && ++attaches > 1) throw new Error('disk full')
      return patch(path, kind, value)
    })
    expect(await credentialsLockApi.envImport('__default__', a.id, p.token)).toEqual({ ok: false, code: 'env_changed' })
    expect(world.rows.size).toBe(2)
    expect(attached(a).sort()).toEqual([...world.rows.keys()].sort())
  })

  it('refuses a file that changed since the plan, making nothing', async () => {
    const a = addKitAgent()
    const p = await plan(a)
    writeFileSync(join(a.path, 'credentials', '.env'), ENV + 'NEW=1\n')
    expect(await credentialsLockApi.envImport('__default__', a.id, p.token)).toEqual({ ok: false, code: 'env_changed' })
    expect(envOf(a)).toBe(ENV + 'NEW=1\n')
    expect(world.rows.size).toBe(0)
    expect(attached(a)).toEqual([])
  })

  it('removes the records it made when attaching fails, and leaves the file', async () => {
    const a = addKitAgent()
    const p = await plan(a)
    const patch = desktopStateService.patch.bind(desktopStateService)
    vi.spyOn(desktopStateService, 'patch').mockImplementation((path, kind, value) => {
      if ((value as { serviceCredentials?: unknown }).serviceCredentials) throw new Error('disk full')
      return patch(path, kind, value)
    })
    const result = await credentialsLockApi.envImport('__default__', a.id, p.token)
    expect(result).toEqual({ ok: false, code: 'import_failed', message: 'disk full' })
    expect(envOf(a)).toBe(ENV)
    expect(world.rows.size).toBe(0)
  })

  it('puts the attachments back and removes the records when the file changes before the rewrite', async () => {
    const a = addKitAgent()
    const p = await plan(a)
    const save = service.save.bind(service)
    vi.spyOn(service, 'save').mockImplementation(async (input) => {
      const made = await save(input)
      writeFileSync(join(a.path, 'credentials', '.env'), ENV + '# an editor saved\n')
      return made
    })
    expect(await credentialsLockApi.envImport('__default__', a.id, p.token)).toEqual({ ok: false, code: 'env_changed' })
    expect(envOf(a)).toBe(ENV + '# an editor saved\n')
    expect(world.rows.size).toBe(0)
    expect(attached(a)).toEqual([])
  })

  it('refuses while a turn holds the agent', async () => {
    const a = addKitAgent()
    const p = await plan(a)
    const turn = turnLock.acquireShared(a.id, 'turn')
    try { expect(await credentialsLockApi.envImport('__default__', a.id, p.token)).toEqual({ ok: false, code: 'turn_in_progress' }) } finally { turn.release() }
    expect(envOf(a)).toBe(ENV)
    expect(world.rows.size).toBe(0)
  })

  it('a bare agent has no file to count', async () => {
    const path = join(world.home, 'bare'); mkdirSync(join(path, 'credentials'), { recursive: true })
    writeFileSync(join(path, 'credentials', '.env'), 'A=1\n')
    world.agents.push({ id: 'folder:bare', kind: 'bare', path, name: 'Bare' })
    desktopStateService.setCredentialsLock(path, { lockAfterMs: 300_000 })
    expect((await credentialsLockApi.status('__default__', 'folder:bare')).envValues).toEqual({ count: 0, importable: false })
    expect(credentialsLockApi.envImportPlan('__default__', 'folder:bare')).toEqual({ ok: false, code: 'nothing_to_import' })
  })
})
