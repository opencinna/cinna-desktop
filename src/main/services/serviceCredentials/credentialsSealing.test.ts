/**
 * Credentials Lock Phase 2 (sealed storage) against the real service, token server and lock
 * service, with a fake vault-helper seal backend: the L12 sealing rule, fingerprint stability,
 * the lock key's lifetime, another build's key, the Phase 1 fallback and the helper's
 * system-lock event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createECDH, createHash } from 'node:crypto'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'
import type { CredentialsSealBackend, VaultBackendEvent } from '../../vault/backend'
const world = vi.hoisted(() => ({ user: '__default__', home: '', agents: [] as any[], rows: new Map<string, any>(), metadata: [] as any[], users: new Map<string, any>(),
  fetch: vi.fn(), list: vi.fn(), accessToken: vi.fn(), holdMs: undefined as number | undefined, google: { token: 'ya29.google-token-AAA111', expires: 0 },
  keyRecord: null as any, fingerprintKey: null as string | null }))
vi.mock('../../host/runtimeHost', async () => {
  const { createFakePresence } = await import('../../host/desktop/credlockFakePresence')
  return { runtimeHost: { getPath: () => world.home, shell: { openExternal: async () => {} }, keystore: {
    isEncryptionAvailable: () => true,
    isSecureStorageAvailable: () => true,
    encryptString: async (s: string) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0x93)),
    decryptString: async (b: Buffer) => Buffer.from([...b].map(v => v ^ 0x93)).toString()
  },
  // Phase 1's presence (the E2E fake): what an install that cannot seal asks with.
  get presence() { return createFakePresence(() => world.home, { CINNA_CREDLOCK_FAKE_HOLD_MS: world.holdMs ? String(world.holdMs) : undefined }) } } }
})
vi.mock('../../host/events', () => ({ publishEvent: vi.fn() }))
vi.mock('../../auth/scope', () => ({ getProfileScopeUserId: () => world.user }))
vi.mock('../../auth/cinna-tokens', () => ({ getStoredCinnaSubject: async (id: string) => id }))
vi.mock('../../db/credentialAccounts', () => {
  const recorded = new Map<string, any>(), refs = new Map<string, any>()
  return { credentialAccountRepo: { list: () => new Map(recorded), set: (k: string, r: any) => recorded.set(k, r), remove: (k: string) => recorded.delete(k) },
    credentialRefRepo: { list: () => new Map([...refs].map(([k, v]) => [k, new Map(v)])), set: (k: string, v: Map<string, any>) => { if (v.size) refs.set(k, new Map(v)); else refs.delete(k) } } }
})
vi.mock('../../db/users', () => ({ userRepo: { get: (id: string) => world.users.get(id) ?? ({ id, type: id === '__default__' ? 'local_user' : 'cinna_user', cinnaServerUrl: 'http://localhost:8000', displayName: id, username: id, passwordHash: null }), list: () => [...world.users.values()] } }))
vi.mock('../../db/serviceCredentials', () => ({ credentialDto: (r: ServiceCredentialRow) => { const { keyStub: _stub, ...m } = JSON.parse(r.metadata); return { ...m, keyStatus: m.keyStatus ?? null, agentApi: m.agentApi ?? null, keyBlocked: m.keyBlocked ?? null, oauthStatus: m.oauthStatus ?? null, grantedUserEmail: m.grantedUserEmail ?? null, oauthAppName: m.oauthAppName ?? null, grantedUserName: m.grantedUserName ?? null, id: r.id, origin: r.origin, cloudId: r.cloud_id, hasValues: !!r.payload_enc, expiresAt: r.expires_at } }, serviceCredentialRepo: {
  list: (id: string) => [...world.rows.values()].filter(r => r.user_id === id), get: (id: string) => world.rows.get(id),
  // As the real repo stores it: no payload, nothing sealed.
  put: (r: any) => world.rows.set(r.id, { ...r, sealed: r.payload_enc ? (r.sealed === 1 ? 1 : 0) : 0, fingerprint: r.payload_enc ? r.fingerprint ?? null : null }),
  remove: (id: string) => world.rows.delete(id), clearProfile: (id: string) => { for (const [key, row] of world.rows) if (row.user_id === id && row.origin === 'cloud') world.rows.delete(key) },
  listWithValues: () => [...world.rows.values()].filter(r => !!r.payload_enc)
} }))
vi.mock('../../db/credentialsLockKey', () => ({ credentialsLockKeyRepo: {
  get: () => world.keyRecord, put: (r: any) => { world.keyRecord = r },
  fingerprintKey: () => world.fingerprintKey, putFingerprintKeyIfAbsent: (v: string) => { world.fingerprintKey ??= v; return world.fingerprintKey }
} }))
vi.mock('../localAgents/localAgentService', () => ({ localAgentService: { credentialsLockWrote: () => {}, list: () => ({ agents: world.agents, roots: [], homeAccess: 'ready', homeMissing: false }), get: (_: string, id: string) => { const a = world.agents.find(a => a.id === id); if (!a) throw new Error('Agent missing'); return a } } }))
vi.mock('../localAgents/scannerService', () => ({ markAllRootsDirty() {} }))
vi.mock('../../shell/env', () => ({ getShellEnv: async () => process.env, usableTool: async (bin: string) => bin }))
vi.mock('./cloud', () => ({ serviceCredentialCloud: { list: (...args: unknown[]) => world.list(...args), materialize: (...args: unknown[]) => world.fetch(...args), provisionLocal: async () => ({ slots: [] }),
  createOAuth: async () => { throw new Error('unused') }, authorizeOAuth: async () => { throw new Error('unused') }, accessToken: (...args: unknown[]) => world.accessToken(...args) } }))
import { serviceCredentialService as service } from './service'
import { turnLock } from '../localAgents/turnLock'
import { desktopStateService } from '../localAgents/desktopStateService'
import { credentialsLockService } from '../credentialsLock/credentialsLockService'
import { credentialsSealing, sealingTiming } from '../credentialsLock/sealing'
import { credentialsLockApi } from '../credentialsLock/credentialsLockApi'
import { installVaultBackend, unavailableBackend, VaultBackendError } from '../../vault/backend'
import { clearCredentialRedaction } from '../../security/serviceCredentialRedaction'

const kitScripts = join(process.cwd(), 'resources/cinna-agent-kit/templates/agent/scripts')
const run = promisify(execFile)
const hasPython = (() => { try { execFileSync('python3', ['--version']); return true } catch { return false } })()
const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
const answer = (value: 'approve' | 'deny' | 'hang') => writeFileSync(join(world.home, 'credlock-fake.json'), JSON.stringify({ answer: value }))
const prompts = (): { reason: string }[] => { const p = join(world.home, 'credlock-fake-prompts.jsonl'); return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] }
const accountKey = createHash('sha256').update('http://localhost:8000\naccount-a').digest('hex').slice(0, 16)
const inner = (row: { payload_enc: Buffer }) => Buffer.from([...row.payload_enc].map(v => v ^ 0x93)).toString()

/** The helper's seal methods, answered by the test: a software key pair stands in for the SE wrap. */
const seal = {
  avail: { ok: true, flavor: 'test', seKeyId: 'se-1' } as Awaited<ReturnType<CredentialsSealBackend['availability']>>,
  /** Set: availability rejects (the helper not answering). */
  failing: false,
  /** What createKey reports (and what availability then reports when it started from none). */
  madeId: 'se-1',
  answer: 'approve' as 'approve' | 'deny' | 'hang',
  creates: 0,
  unlocks: [] as Parameters<CredentialsSealBackend['unlock']>[0][],
  approves: [] as Parameters<CredentialsSealBackend['approve']>[0][],
  cancels: [] as string[],
  hanging: new Map<string, (error: Error) => void>(),
  emit: null as ((event: VaultBackendEvent) => void) | null
}
const fakeSeal: CredentialsSealBackend = {
  async availability() {
    if (seal.failing) throw new Error('The vault helper exited.')
    return seal.avail
  },
  async createKey() {
    seal.creates++
    let e = createECDH('prime256v1'); e.generateKeys()
    while (e.getPrivateKey().length !== 32) { e = createECDH('prime256v1'); e.generateKeys() }
    // "Wrapped": the private half padded to the ECIES blob's size (the real wrap is the helper's).
    return { publicKey: e.getPublicKey().toString('base64'), wrapped: Buffer.concat([e.getPrivateKey(), Buffer.alloc(92)]).toString('base64'), seKeyId: seal.madeId, flavor: 'test' }
  },
  async unlock(input) {
    seal.unlocks.push(input)
    if (seal.answer === 'hang') return new Promise<Buffer>((_resolve, reject) => { seal.hanging.set(input.promptId, reject) })
    if (seal.answer === 'deny') throw new VaultBackendError('denied', 'the user did not approve')
    return Buffer.from(Buffer.from(input.wrapped, 'base64').subarray(0, 32))
  },
  async approve(input) {
    seal.approves.push(input)
    if (seal.answer !== 'approve') throw new VaultBackendError('denied', 'the user did not approve')
  },
  async cancel(promptId) {
    seal.cancels.push(promptId)
    seal.hanging.get(promptId)?.(new VaultBackendError('denied', 'cancelled'))
  }
}
function installSeal(): void {
  installVaultBackend({ ...unavailableBackend('image-missing'), credentials: fakeSeal, onEvent: (listener) => { seal.emit = listener; return () => { seal.emit = null } } })
}
// As the hub wires it (hub/core.ts).
credentialsSealing.onSystemLocked(why => credentialsLockService.lockAll(why))

beforeEach(async () => {
  world.home = mkdtempSync(join(tmpdir(), 'cinna-credseal-')); world.user = '__default__'; world.rows.clear(); world.agents = []; world.metadata = []; world.users.clear(); world.holdMs = undefined
  world.keyRecord = null; world.fingerprintKey = null
  sealingTiming.retryMs = 30_000
  Object.assign(seal, { avail: { ok: true, flavor: 'test', seKeyId: 'se-1' }, failing: false, madeId: 'se-1', answer: 'approve', creates: 0, unlocks: [], approves: [], cancels: [], hanging: new Map() })
  world.list.mockImplementation(async () => ({ items: world.metadata }))
  world.fetch.mockImplementation(async (_user: string, ids: string[]) => ({ items: ids.map(id => {
    const meta = world.metadata.find(m => m.id === id)
    return { id, revision: meta.revision, entry: { id, name: meta.name, type: meta.type, notes: null, service_uri: meta.service_uri, is_placeholder: false,
      credential_data: { access_token: world.google.token, token_type: 'Bearer', expires_at: world.google.expires, scope: 'gmail.readonly' } }, service_account_file: null, ssh_key: null }
  }), refused: [], current_user: null, owner_identity: null }))
  world.accessToken.mockReset()
  installSeal()
  credentialsSealing.enable()
  service.installUnlockCheck(() => false)
  service.registerTokenRoute('/credentials/all', (agentId, body, signal) => service.brokerRoute(agentId, body, signal))
  answer('deny')
  await service.activate('__default__')
})
afterEach(async () => {
  service.retire(); world.agents = []; turnLock.releaseAll(); credentialsLockService.reset(); credentialsSealing.reset()
  installVaultBackend(unavailableBackend('helper-missing'))
  await service.closeTokenServer(); await sleep()
  rmSync(world.home, { recursive: true, force: true }); clearCredentialRedaction()
})

function addAgent(kind: 'kit' | 'bare') {
  const path = join(world.home, kind); mkdirSync(path)
  if (kind === 'kit') { mkdirSync(join(path, 'scripts')); copyFileSync(join(kitScripts, 'cinna_credentials.py'), join(path, 'scripts', 'cinna_credentials.py')) }
  const a = { id: `folder:${kind}`, kind, path, name: kind === 'kit' ? 'Ledger' : 'Bare', ...(kind === 'kit' ? { skills: [] } : {}) }
  world.agents.push(a); return a
}
async function settle(id: string) { await sleep(); for (let i = 0; i < 100 && (turnLock.isExclusivelyLocked(id) || turnLock.isLocked(id)); i++) await sleep() }
async function lockOn(a: { id: string; path: string }) {
  desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 }); service.credentialsLockChanged(a.id); await settle(a.id); await service.reconcileSeals()
}
async function lockOff(a: { id: string; path: string }) {
  desktopStateService.setCredentialsLock(a.path, null); service.credentialsLockChanged(a.id); await settle(a.id); await service.reconcileSeals()
}
async function prepare(id: string) { return turnLock.withQueuedSharedLock(id, 'test-turn', new AbortController().signal, () => service.prepare(id)) }
async function localToken(a: { id: string }, secret = 'local-fixture-secret-123') {
  const c = await service.save({ name: 'Vendor API', type: 'api_token', serviceUri: 'api', values: { api_token: secret } }); await sleep()
  await service.setAttachments(a.id, 'local', [c.id]); await settle(a.id)
  return c
}
const broker = (url: string, token: string) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })
/** One broker read of `a` with a turn holding it. */
async function read(a: { id: string }) {
  const p = await prepare(a.id)
  const turn = turnLock.acquireShared(a.id, 'turn')
  try { const res = await broker(p.broker!.url, p.broker!.token); return { status: res.status, body: await res.json() as any } } finally { turn.release() }
}
const lockAgent = (id: string) => ({ name: id, lockAfterMs: 300_000 as const, scratch: join(world.home, 'scratch', id) })

describe('Credentials Lock sealed storage (Phase 2)', () => {
  it('seals a record only locked agents use, with no prompt; the generation is the same sealed, open, locked and unlocked', async () => {
    const a = addAgent('kit')
    const c = await localToken(a)
    const open = await prepare(a.id)
    expect(world.rows.get(c.id).sealed).toBe(0)

    await lockOn(a)
    const row = world.rows.get(c.id)
    expect(row.sealed).toBe(1)
    expect(inner(row).startsWith('cinna-sealed-v1:')).toBe(true)
    expect(inner(row)).not.toContain('local-fixture-secret-123')
    expect(row.fingerprint).not.toContain('local-fixture-secret-123')
    // Sealing made the key pair and never asked anything.
    expect([seal.creates, seal.unlocks.length, prompts().length]).toEqual([1, 0, 0])
    expect(credentialsSealing.holdsKey()).toBe(false)

    const locked = await prepare(a.id)
    expect(locked.generation).toBe(open.generation)
    // A read: the helper's unlock (worded by the helper from these fields), not Phase 1's prompt.
    const got = await read(a)
    expect(got.status).toBe(200)
    expect(got.body.credentials[0].credential_data.http_header_value).toBe('Bearer local-fixture-secret-123')
    expect(got.body.generation).toBe(open.generation)
    expect(seal.unlocks).toEqual([expect.objectContaining({ purpose: 'read', agentName: 'Ledger', credentialName: 'Vendor API', more: 0 })])
    expect(prompts()).toEqual([])
    expect((await prepare(a.id)).generation).toBe(open.generation)

    credentialsLockService.lock(a.id)
    expect((await prepare(a.id)).generation).toBe(open.generation)
    // New values while locked are sealed at once, still with no prompt.
    await service.save({ id: c.id, name: 'Vendor API', type: 'api_token', serviceUri: 'api', values: { api_token: 'second-secret-456' } })
    expect(world.rows.get(c.id).sealed).toBe(1)
    expect(inner(world.rows.get(c.id))).not.toContain('second-secret-456')
    expect(seal.unlocks).toHaveLength(1)
  })

  it('an agent without the lock attaching a sealed record asks first: refused attaches nothing, approved unseals it and drops the key', async () => {
    const a = addAgent('kit'), b = addAgent('bare')
    const c = await localToken(a)
    await lockOn(a)
    expect(world.rows.get(c.id).sealed).toBe(1)

    seal.answer = 'deny'
    await expect(service.setAttachments(b.id, 'local', [c.id])).rejects.toMatchObject({ code: 'sealed_denied' })
    expect(seal.unlocks.at(-1)).toMatchObject({ purpose: 'attach', agentName: 'Bare', credentialName: 'Vendor API' })
    expect(service.attachments(b.id)).toEqual([])
    expect(world.rows.get(c.id).sealed).toBe(1)

    seal.answer = 'approve'
    await service.setAttachments(b.id, 'local', [c.id]); await settle(b.id)
    expect(world.rows.get(c.id).sealed).toBe(0)
    expect(JSON.parse(inner(world.rows.get(c.id))).entry.credential_data.http_header_value).toBe('Bearer local-fixture-secret-123')
    const p = await prepare(b.id)
    expect(readFileSync(p.path!, 'utf8')).toContain('local-fixture-secret-123')
    // Nobody is unlocked: the key it brought is gone again.
    expect(credentialsSealing.holdsKey()).toBe(false)

    // The unlocked agent lets go: only a locked agent attaches it again, so it is sealed again, without asking.
    const asked = seal.unlocks.length
    await service.setAttachments(b.id, 'local', []); await settle(b.id)
    expect(world.rows.get(c.id).sealed).toBe(1)
    expect(seal.unlocks).toHaveLength(asked)
  })

  it('turning the last lock off unseals with the one prompt its confirm raised; a longer window is a helper confirm', async () => {
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    expect(service.hasSealedAttached(a.id)).toBe(true)

    expect(await credentialsLockService.confirm(a.id, { action: 'lock-longer', agentName: 'Ledger', reason: 'unused', lockAfterMs: 0 })).toBe(true)
    expect(seal.approves).toEqual([expect.objectContaining({ action: 'lock-longer', agentName: 'Ledger', lockAfterMs: 0 })])
    expect(seal.unlocks).toHaveLength(0)

    seal.answer = 'deny'
    expect(await credentialsLockService.confirm(a.id, { action: 'lock-off', agentName: 'Ledger', reason: 'unused', needsKey: true })).toBe(false)
    seal.answer = 'approve'
    expect(await credentialsLockService.confirm(a.id, { action: 'lock-off', agentName: 'Ledger', reason: 'unused', needsKey: service.hasSealedAttached(a.id) })).toBe(true)
    expect(seal.unlocks.map(u => u.purpose)).toEqual(['lock-off', 'lock-off'])
    expect(prompts()).toEqual([])
    await lockOff(a)
    expect(world.rows.get(c.id).sealed).toBe(0)
    expect(credentialsSealing.holdsKey()).toBe(false)
    expect(readFileSync((await prepare(a.id)).path!, 'utf8')).toContain('local-fixture-secret-123')
  })

  it('zeroes the lock key when the last unlocked agent locks, not before', async () => {
    expect(await credentialsLockService.unlock('x1', lockAgent('x1'))).toBe('unlocked')
    const held = credentialsSealing.heldKeyForTests()!
    expect(held.some(b => b !== 0)).toBe(true)
    expect(await credentialsLockService.unlock('x2', lockAgent('x2'))).toBe('unlocked')
    const second = credentialsSealing.heldKeyForTests()!
    credentialsLockService.lock('x1')
    expect(credentialsSealing.holdsKey()).toBe(true)
    credentialsLockService.lock('x2')
    expect(credentialsSealing.holdsKey()).toBe(false)
    expect(held.every(b => b === 0)).toBe(true)
    expect(second.every(b => b === 0)).toBe(true)
  })

  it('the helper’s system.locked locks every agent and drops the key', async () => {
    expect(await credentialsLockService.unlock('x1', lockAgent('x1'))).toBe('unlocked')
    expect(credentialsSealing.holdsKey()).toBe(true)
    seal.emit!({ event: 'system.locked', why: 'screen locked' })
    expect(credentialsLockService.isUnlocked('x1')).toBe(false)
    expect(credentialsSealing.holdsKey()).toBe(false)
  })

  it('a hold that ends with nobody approving takes the helper’s prompt down', async () => {
    world.holdMs = 150
    const a = addAgent('kit')
    await localToken(a)
    await lockOn(a)
    seal.answer = 'hang'
    const got = await read(a)
    expect(got.status).toBe(423)
    expect(seal.cancels).toEqual([seal.unlocks[0].promptId])
    await sleep()
    expect(credentialsLockService.isUnlocked(a.id)).toBe(false)
  })

  it('a Google record: the generation is the same unsealed, sealed, unlocked and after a renewal, which stays sealed', async () => {
    const now = () => Math.floor(Date.now() / 1000)
    world.google = { token: 'ya29.google-token-AAA111', expires: now() + 120 }
    world.metadata = [{ id: 'g-1', name: 'Gmail (work)', type: 'gmail_oauth_readonly', notes: null, service_uri: 'gmail', status: 'complete', is_placeholder: false, relation: 'owned', owner_email: null,
      local_use_allowed: true, revision: 'g1', expires_at: world.google.expires, oauth_status: 'ready', granted_user_email: 'me@gmail.test' }]
    const a = addAgent('kit')
    world.users.set('account-a', { id: 'account-a', type: 'cinna_user', cinnaServerUrl: 'http://localhost:8000', displayName: 'account-a', username: 'account-a', passwordHash: null })
    world.user = 'account-a'; await service.activate('account-a'); await service.sync(); await sleep()
    await service.setAttachments(a.id, accountKey, ['g-1']); await settle(a.id)
    const open = await prepare(a.id)
    const rowId = [...world.rows.values()].find(r => r.cloud_id === 'g-1').id
    await lockOn(a)
    expect(world.rows.get(rowId).sealed).toBe(1)
    const p = await prepare(a.id)
    expect(p.generation).toBe(open.generation)

    world.accessToken.mockResolvedValue({ status: 200, ok: true, body: { access_token: 'ya29.renewed-DDD444', token_type: 'Bearer', expires_at: now() + 3599, refreshed: true } })
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      const res = await fetch(`${p.tokenEndpoint!.url}/g-1/access-token`, { method: 'POST', headers: { authorization: `Bearer ${p.tokenEndpoint!.token}`, 'content-type': 'application/json' }, body: '{"min_ttl": 600}' })
      expect(res.status).toBe(200)
    } finally { turn.release() }
    await settle(a.id)
    const renewed = world.rows.get(rowId)
    expect(renewed.sealed).toBe(1)
    expect(inner(renewed)).not.toContain('ya29.renewed-DDD444')
    expect((await prepare(a.id)).generation).toBe(open.generation)
    credentialsLockService.lock(a.id)
    expect((await prepare(a.id)).generation).toBe(open.generation)

    // Another build's key: the sealed cloud row drops its values, so Core delivers them again.
    seal.avail = { ok: true, flavor: 'test', seKeyId: 'se-other' }
    installSeal()
    expect(await credentialsSealing.state()).toBe('other-build')
    await service.reconcileSeals()
    expect(world.rows.get(rowId).payload_enc).toBeNull()
  })

  it('another build’s key: other-build, a sealed local record needs entering again, nothing new is sealed, Phase 1 asks', async () => {
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    expect(world.rows.get(c.id).sealed).toBe(1)
    seal.avail = { ok: true, flavor: 'dev', seKeyId: 'se-1' }
    installSeal()
    expect((await credentialsLockApi.status('__default__', a.id)).sealing).toBe('other-build')
    // Not "incomplete": still saved, sealed by the test build (the stored key's flavor), which can open it.
    expect(service.attachments(a.id)[0]).toMatchObject({ state: 'sealed_other_build', sealedBy: 'test' })
    expect((await credentialsLockApi.status('__default__', a.id)).sealedBy).toBe('test')
    // The read asks with Phase 1's prompt, and gets the slot's token-less entry, never a value or nothing.
    answer('approve')
    const got = await read(a)
    expect(got.status).toBe(200)
    expect(got.body.credentials).toEqual([expect.objectContaining({ name: 'Vendor API', service_uri: 'api', unavailable_reason: 'sealed_other_build', credential_data: {} })])
    if (hasPython) {
      // The kit reader with the slot's value in credentials/.env: a clear error, never the .env value.
      mkdirSync(join(a.path, 'credentials'), { recursive: true })
      writeFileSync(join(a.path, 'credentials', '.env'), 'VENDOR_API_API_TOKEN=dotenv-secret-999\n')
      const p = await prepare(a.id)
      const env = { PATH: process.env.PATH ?? '', CINNA_CREDENTIALS_URL: p.broker!.url, CINNA_CREDENTIALS_TOKEN: p.broker!.token, CINNA_CREDENTIALS_SCRATCH: p.broker!.scratch }
      const turn = turnLock.acquireShared(a.id, 'turn')
      try {
        const out = (await run('python3', ['-I', '-B', '-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(join(a.path, 'scripts'))})
from cinna_credentials import require_credential, CredentialError
try: print(json.dumps(['ok', require_credential('Vendor API')]))
except CredentialError as e: print(json.dumps(['error', str(e)]))`], { env })).stdout.trim()
        expect(out).not.toContain('dotenv-secret-999')
        expect(JSON.parse(out)).toEqual(['error', expect.stringContaining('sealed_other_build')])
      } finally { turn.release() }
    }
    expect(prompts().map(p => p.reason)).toEqual(['Ledger wants to use Vendor API'])
    expect(seal.unlocks).toHaveLength(0)
    // Entered again: written unsealed (this build cannot seal) and delivered.
    const d = await service.save({ name: 'Other', type: 'api_token', serviceUri: 'other', values: { api_token: 'other-secret-789' } })
    await service.setAttachments(a.id, 'local', [c.id, d.id]); await settle(a.id)
    expect(world.rows.get(d.id).sealed).toBe(0)
  })

  it('another build’s sealed record: named by its build, a slot neither missing nor connected, the agent told, and entering it again makes it ready', async () => {
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    seal.avail = { ok: true, flavor: 'release', seKeyId: 'se-1' }
    installSeal()
    expect(await credentialsSealing.state()).toBe('other-build')
    expect(credentialsSealing.sealedBy()).toBe('test')
    // The slot it fills: not missing (nothing attaches a second record), not connected (unreadable here).
    Object.assign(a, { credentials: [{ name: 'Vendor API', type: 'api_token', optional: false, envPrefix: 'VENDOR_API_', expectedKeys: ['VENDOR_API_API_TOKEN'], presentKeys: [],
      attachment: { credentialId: c.id, state: 'sealed_other_build' }, satisfied: false }] })
    const slot = service.setupState(a.id).slots[0]
    expect(slot).toMatchObject({ name: 'Vendor API', state: 'other_build', attached: { state: 'sealed_other_build', sealedBy: 'test' } })
    expect(service.attachments(a.id)[0].state).toBe('sealed_other_build')
    // A skill slot the same record fills: other_build too, never missing, and no Authorize (not a Google type here either way).
    Object.assign(a, { skills: [{ name: 'vendor-skill', description: '', version: null, source: 'authored', path: '', deliverable: true, issues: [],
      credentials: [{ slot: 'api', type: 'api_token', description: null }] }] })
    expect(service.setupState(a.id).skillSlots[0]).toMatchObject({ slot: 'api', state: 'other_build', attached: { state: 'sealed_other_build', sealedBy: 'test' }, oauth: null })
    Object.assign(a, { skills: [] })
    // What the scanner judges the folder by carries the build too, for its readiness reason.
    expect(service.metadataForPath(a.path)[0]).toMatchObject({ state: 'sealed_other_build', sealedBy: 'test' })
    // The agent is told it exists and where the user enters it again.
    expect((await prepare(a.id)).prompt).toContain('Vendor API (api_token; slot api): unavailable — sealed by another build of Cinna; the user can enter it again in this agent’s Credentials tab')
    // Its build's own flavor on another key (another Mac, a restored backup): not named.
    seal.avail = { ok: true, flavor: 'test', seKeyId: 'se-other' }
    installSeal()
    expect(await credentialsSealing.state()).toBe('other-build')
    expect(credentialsSealing.sealedBy()).toBeNull()
    expect(service.attachments(a.id)[0]).toMatchObject({ state: 'sealed_other_build', sealedBy: null })
    // Enter again… (the protected row's Replace…): written unsealed, since this build cannot seal, and ready.
    // A partial Replace: no unlock opens another build's seal, so the whole record is asked for, not an unlock.
    expect(await credentialsLockApi.replace('__default__', a.id, c.id, { api_token_type: 'custom' }))
      .toEqual({ ok: false, code: 'invalid_input', message: 'Vendor API was sealed by another build: enter every field it needs.' })
    expect(await credentialsLockApi.replace('__default__', a.id, c.id, { api_token: 'entered-again-321' })).toEqual({ ok: true })
    await settle(a.id)
    expect(world.rows.get(c.id).sealed).toBe(0)
    expect(service.attachments(a.id)[0]).toMatchObject({ state: 'ready' })
    expect(service.attachments(a.id)[0].sealedBy).toBeUndefined()
  })

  it('another build’s sealed record entered again through the Settings form (Edit, lock off) is written unsealed and ready', async () => {
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    seal.avail = { ok: true, flavor: 'dev', seKeyId: 'se-1' }
    installSeal()
    expect(await credentialsSealing.state()).toBe('other-build')
    await lockOff(a)
    expect(world.rows.get(c.id).sealed).toBe(1)
    expect(service.attachments(a.id)[0].state).toBe('sealed_other_build')
    // The lock off still names the build that sealed it (the Security tab, the composer), without asking the helper.
    expect(await credentialsLockApi.status('__default__', a.id)).toMatchObject({ enabled: false, sealedBy: 'test' })
    await service.save({ id: c.id, name: 'Vendor API', type: 'api_token', serviceUri: 'api', values: { api_token: 'entered-again-654' } })
    await settle(a.id)
    expect(world.rows.get(c.id).sealed).toBe(0)
    expect(service.attachments(a.id)[0].state).toBe('ready')
  })

  it('where the helper cannot seal, Phase 1 stays as built: nothing sealed, no key, the host prompt', async () => {
    seal.avail = { ok: false, reason: 'unsupported-os', detail: 'macOS 14.6' }
    installSeal()
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    expect(world.rows.get(c.id).sealed).toBe(0)
    expect(JSON.parse(inner(world.rows.get(c.id))).entry.name).toBe('Vendor API')
    expect(seal.creates).toBe(0)
    expect((await credentialsLockApi.status('__default__', a.id)).sealing).toBe('unavailable')
    answer('approve')
    expect((await read(a)).status).toBe(200)
    expect(prompts().map(p => p.reason)).toEqual(['Ledger wants to use Vendor API'])
    expect(seal.unlocks).toHaveLength(0)
  })

  it('a Mac with no Secure Enclave key yet: the key made at lock-on keeps sealing on for the session', async () => {
    seal.avail = { ok: true, flavor: 'test', seKeyId: null }
    installSeal()
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    expect(seal.creates).toBe(1)
    expect(world.rows.get(c.id).sealed).toBe(1)
    expect(await credentialsSealing.state()).toBe('on')
    expect(await credentialsSealing.state()).toBe('on')
    expect(service.attachments(a.id)[0].state).toBe('ready')
    expect((await read(a)).status).toBe(200)
    expect(seal.unlocks).toHaveLength(1)
  })

  it('a helper that does not answer with a key stored is temporary: nothing dropped, asked again after the pause', async () => {
    sealingTiming.retryMs = 50
    const a = addAgent('kit')
    const c = await localToken(a)
    await lockOn(a)
    expect(world.rows.get(c.id).sealed).toBe(1)
    seal.failing = true
    installSeal()
    expect(await credentialsSealing.state()).toBe('temporarily-unavailable')
    expect((await credentialsLockApi.status('__default__', a.id)).sealing).toBe('temporarily-unavailable')
    await service.reconcileSeals()
    expect(world.rows.get(c.id).sealed).toBe(1)
    expect(world.rows.get(c.id).payload_enc).not.toBeNull()
    expect(service.attachments(a.id)[0].state).toBe('ready')
    seal.failing = false
    expect(await credentialsSealing.state()).toBe('temporarily-unavailable') // still believed until the pause ends
    await sleep(80)
    expect(await credentialsSealing.state()).toBe('on')
  })

  it('a sealed local record reaching an agent without the lock with no prompt reads sealed, with Unseal', async () => {
    const a = addAgent('kit'), b = addAgent('bare')
    const c = await localToken(a)
    await lockOn(a)
    // A background attach (no prompt): what appendWithoutWaiting or an OAuth finish writes.
    desktopStateService.patch(b.path, 'bare', { serviceCredentials: { local: [{ ref: c.id }], accounts: {} } })
    await service.reconcileSeals()
    expect(world.rows.get(c.id).sealed).toBe(1)
    expect(service.attachments(b.id)[0].state).toBe('sealed')
    const p = await prepare(b.id)
    expect(p.prompt).toContain('sealed by Credentials Lock')
    expect(existsSync(p.path ?? join(world.home, 'none')) ? readFileSync(p.path!, 'utf8') : '').not.toContain('local-fixture-secret-123')
    // The file holds the slot's token-less entry, so a reader names the reason rather than falling back to .env.
    expect(JSON.parse(readFileSync(p.path!, 'utf8'))).toEqual([expect.objectContaining({ name: 'Vendor API', service_uri: 'api', unavailable_reason: 'sealed', credential_data: {} })])
    seal.answer = 'deny'
    expect(await service.unsealFor(b.id)).toBe(false)
    seal.answer = 'approve'
    expect(await service.unsealFor(b.id)).toBe(true)
    expect(seal.unlocks.at(-1)).toMatchObject({ purpose: 'attach', agentName: 'Bare' })
    expect(world.rows.get(c.id).sealed).toBe(0)
    expect(service.attachments(b.id)[0].state).toBe('ready')
    expect(credentialsSealing.holdsKey()).toBe(false)
    await settle(b.id)
    expect(readFileSync((await prepare(b.id)).path!, 'utf8')).toContain('local-fixture-secret-123')
  })

  it('a sealed cloud record reaching an agent without the lock with no prompt is fetched again, unsealed', async () => {
    const now = () => Math.floor(Date.now() / 1000)
    world.google = { token: 'ya29.google-token-AAA111', expires: now() + 3600 }
    world.metadata = [{ id: 'g-1', name: 'Gmail (work)', type: 'gmail_oauth_readonly', notes: null, service_uri: 'gmail', status: 'complete', is_placeholder: false, relation: 'owned', owner_email: null,
      local_use_allowed: true, revision: 'g1', expires_at: world.google.expires, oauth_status: 'ready', granted_user_email: 'me@gmail.test' }]
    const a = addAgent('kit'), b = addAgent('bare')
    world.users.set('account-a', { id: 'account-a', type: 'cinna_user', cinnaServerUrl: 'http://localhost:8000', displayName: 'account-a', username: 'account-a', passwordHash: null })
    world.user = 'account-a'; await service.activate('account-a'); await service.sync(); await sleep()
    await service.setAttachments(a.id, accountKey, ['g-1']); await settle(a.id)
    await lockOn(a)
    const rowId = [...world.rows.values()].find(r => r.cloud_id === 'g-1').id
    expect(world.rows.get(rowId).sealed).toBe(1)
    desktopStateService.patch(b.path, 'bare', { serviceCredentials: { local: [], accounts: { [accountKey]: [{ ref: 'g-1' }] } } })
    await service.reconcileSeals()
    await vi.waitFor(() => expect(world.rows.get(rowId)).toMatchObject({ sealed: 0, payload_enc: expect.any(Buffer) }))
    expect(JSON.parse(inner(world.rows.get(rowId))).entry.credential_data.access_token).toBe('ya29.google-token-AAA111')
    expect(seal.unlocks).toHaveLength(0)
  })
})
