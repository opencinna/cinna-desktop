import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'
const world = vi.hoisted(() => ({ user: '__default__', home: '', agents: [] as any[], rows: new Map<string, any>(), metadata: [] as any[], users: new Map<string, any>(),
  fetch: vi.fn(), list: vi.fn(), accessToken: vi.fn(), holdMs: undefined as number | undefined, brokerCalls: 0, decryptFails: false, decryptGate: null as Promise<void> | null, google: { token: 'ya29.google-token-AAA111', expires: 0 } }))
vi.mock('../../host/runtimeHost', async () => {
  const { createFakePresence } = await import('../../host/desktop/credlockFakePresence')
  return { runtimeHost: { getPath: () => world.home, shell: { openExternal: async () => {} }, keystore: {
    isEncryptionAvailable: () => true,
    isSecureStorageAvailable: () => true,
    encryptString: async (s: string) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0x93)),
    decryptString: async (b: Buffer) => { if (world.decryptGate) await world.decryptGate; if (world.decryptFails) throw new Error('keystore says no'); return Buffer.from([...b].map(v => v ^ 0x93)).toString() }
  },
  // The desktop's E2E fake, as the app runs it: answers from <userData>/credlock-fake.json, logs every prompt.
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
  list: (id: string) => [...world.rows.values()].filter(r => r.user_id === id), get: (id: string) => world.rows.get(id), put: (r: any) => world.rows.set(r.id, r), remove: (id: string) => world.rows.delete(id), clearProfile: (id: string) => { for (const [key, row] of world.rows) if (row.user_id === id && row.origin === 'cloud') world.rows.delete(key) }
} }))
vi.mock('../localAgents/localAgentService', () => ({ localAgentService: { list: () => ({ agents: world.agents, roots: [], homeAccess: 'ready', homeMissing: false }), get: (_: string, id: string) => { const a = world.agents.find(a => a.id === id); if (!a) throw new Error('Agent missing'); return a } } }))
vi.mock('../localAgents/scannerService', () => ({ markAllRootsDirty() {} }))
vi.mock('../../shell/env', () => ({ getShellEnv: async () => process.env, usableTool: async (bin: string) => bin }))
vi.mock('./cloud', () => ({ serviceCredentialCloud: { list: (...args: unknown[]) => world.list(...args), materialize: (...args: unknown[]) => world.fetch(...args), provisionLocal: async () => ({ slots: [] }),
  createOAuth: async () => { throw new Error('unused') }, authorizeOAuth: async () => { throw new Error('unused') }, accessToken: (...args: unknown[]) => world.accessToken(...args) } }))
import { brokerSetHeld, serviceCredentialService as service, tokenTiming } from './service'
import { credentialKeySuffix, engineCredentialEnv } from '../skillRuntime'
import { turnLock } from '../localAgents/turnLock'
import { desktopStateService } from '../localAgents/desktopStateService'
import { credentialsLockService, CREDENTIALS_LOCK_DEADLINE_MS } from '../credentialsLock/credentialsLockService'
import { agentCredentialKey } from './files'
import { secretFileValues } from './transforms'
import { autoMatch } from './slotMatch'
import { credentialHelper } from './helper'
import { compareVersionStrings } from '../../../shared/kit/contractVersion'
import { clearCredentialRedaction, redactCredentialText } from '../../security/serviceCredentialRedaction'

const run = promisify(execFile)
const hasPython = (() => { try { execFileSync('python3', ['--version']); return true } catch { return false } })()
const kitScripts = join(process.cwd(), 'resources/cinna-agent-kit/templates/agent/scripts')
const fork = join(process.cwd(), 'resources/skill-runtime')
const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
const answer = (value: 'approve' | 'deny' | 'hang') => writeFileSync(join(world.home, 'credlock-fake.json'), JSON.stringify({ answer: value }))
const prompts = (): { reason: string }[] => { const p = join(world.home, 'credlock-fake-prompts.jsonl'); return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] }
const accountKey = createHash('sha256').update('http://localhost:8000\naccount-a').digest('hex').slice(0, 16)

beforeEach(async () => {
  world.home = mkdtempSync(join(tmpdir(), 'cinna-credlock-svc-')); world.user = '__default__'; world.rows.clear(); world.agents = []; world.metadata = []; world.users.clear(); world.holdMs = undefined; world.brokerCalls = 0; world.decryptFails = false; world.decryptGate = null
  world.list.mockImplementation(async () => ({ items: world.metadata }))
  world.fetch.mockImplementation(async (_user: string, ids: string[]) => ({ items: ids.map(id => {
    const meta = world.metadata.find(m => m.id === id)
    return { id, revision: meta.revision, entry: { id, name: meta.name, type: meta.type, notes: null, service_uri: meta.service_uri, is_placeholder: false,
      credential_data: { access_token: world.google.token, token_type: 'Bearer', expires_at: world.google.expires, scope: 'gmail.readonly' } }, service_account_file: null, ssh_key: null }
  }), refused: [], current_user: null, owner_identity: null }))
  world.accessToken.mockReset()
  service.installUnlockCheck(() => false)
  // As the hub wires it; counted, so a test can see what a reader's cache saved.
  service.registerTokenRoute('/credentials/all', async (agentId, body, signal) => { world.brokerCalls++; return service.brokerRoute(agentId, body, signal) })
  answer('deny')
  await service.activate('__default__')
})
afterEach(async () => {
  service.retire(); world.agents = []; turnLock.releaseAll(); credentialsLockService.reset(); await service.closeTokenServer(); await sleep()
  rmSync(world.home, { recursive: true, force: true }); clearCredentialRedaction(); tokenTiming.replyWaitMs = 2_000
})

function addAgent(kind: 'kit' | 'bare') {
  const path = join(world.home, kind); mkdirSync(path)
  // A kit agent carries the bundled helper (at or above the broker floor); `skills` marks it kit.
  if (kind === 'kit') { mkdirSync(join(path, 'scripts')); copyFileSync(join(kitScripts, 'cinna_credentials.py'), join(path, 'scripts', 'cinna_credentials.py')) }
  const a = { id: `folder:${kind}`, kind, path, name: kind === 'kit' ? 'Ledger' : 'Bare', ...(kind === 'kit' ? { skills: [] } : {}) }
  world.agents.push(a); return a
}
async function settle(id: string) { await sleep(); for (let i = 0; i < 100 && (turnLock.isExclusivelyLocked(id) || turnLock.isLocked(id)); i++) await sleep() }
async function lockOn(a: { id: string; path: string }, lockAfterMs: 30_000 | 300_000 | 0 = 300_000) {
  desktopStateService.setCredentialsLock(a.path, { lockAfterMs }); service.credentialsLockChanged(a.id); await settle(a.id)
}
async function lockOff(a: { id: string; path: string }) { desktopStateService.setCredentialsLock(a.path, null); service.credentialsLockChanged(a.id); await settle(a.id) }
async function prepare(id: string) { return turnLock.withQueuedSharedLock(id, 'test-turn', new AbortController().signal, () => service.prepare(id)) }
async function localToken(a: { id: string }, secret = 'local-fixture-secret-123') {
  const c = await service.save({ name: 'Vendor API', type: 'api_token', serviceUri: 'api', values: { api_token: secret } }); await sleep()
  await service.setAttachments(a.id, 'local', [c.id]); await settle(a.id)
  return c
}
/** Nothing of the agent's credentials anywhere on disk: no kit file, no side file, no bare store, no inventory. */
function noFiles(a: { path: string; kind: string }) {
  if (a.kind === 'kit') {
    const dir = join(a.path, 'credentials')
    const left = existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter(n => n !== '.gitignore') : []
    expect(left).toEqual([])
  }
  expect(existsSync(join(world.home, 'agent-credentials', agentCredentialKey(a.path)))).toBe(false)
}
const broker = (url: string, token: string) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })

describe('Credentials Lock delivery', () => {
  it('says the engine key’s facts as a turn would, writing nothing', async () => {
    const a = addAgent('kit')
    expect(await service.keyFacts(a.id)).toEqual({ generation: (await prepare(a.id)).generation, locked: false })
    await localToken(a)
    const { generation, path } = await prepare(a.id)
    rmSync(path!)
    expect(await service.keyFacts(a.id)).toEqual({ generation, locked: false })
    expect(existsSync(path!)).toBe(false)
    await lockOn(a)
    expect(await service.keyFacts(a.id)).toEqual({ generation, locked: true })
    noFiles(a)
  })

  it('turning it on deletes the files, writes none, keeps the generation and switches the env once', async () => {
    const a = addAgent('kit')
    await localToken(a)
    const open = await prepare(a.id)
    expect(existsSync(open.path!)).toBe(true)
    const openEnv = engineCredentialEnv({}, { ...open, skillRuntime: false })
    expect(openEnv.CINNA_CREDENTIALS_PATH).toBe(open.path)

    await lockOn(a)
    noFiles(a)
    const locked = await prepare(a.id)
    noFiles(a)
    expect(locked.path).toBeUndefined()
    // The fingerprint never depends on lock state: the session is not restarted for it.
    expect(locked.generation).toBe(open.generation)
    expect(locked.broker).toEqual({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/credentials\/all$/), token: expect.any(String), scratch: join(world.home, 'credentials-scratch', agentCredentialKey(a.path)) })
    const env = engineCredentialEnv({ CINNA_CREDENTIALS_PATH: 'stale', CINNA_CREDENTIALS_URL: 'stale', CINNA_CREDENTIALS_SCRATCH: 'stale' }, { ...locked, skillRuntime: false })
    expect(env).toMatchObject({ CINNA_CREDENTIALS_URL: locked.broker!.url, CINNA_CREDENTIALS_TOKEN: locked.broker!.token, CINNA_CREDENTIALS_SCRATCH: locked.broker!.scratch })
    expect(env).not.toHaveProperty('CINNA_CREDENTIALS_PATH')
    expect(redactCredentialText(locked.broker!.token)).toBe('***REDACTED***')

    // Unlock and lock again: env and generation (the spec key's part) do not move.
    answer('approve')
    const turn = turnLock.acquireShared(a.id, 'turn')
    try { expect((await broker(locked.broker!.url, locked.broker!.token)).status).toBe(200) } finally { turn.release() }
    expect(credentialsLockService.isUnlocked(a.id)).toBe(true)
    const unlocked = await prepare(a.id)
    credentialsLockService.lock(a.id)
    const relocked = await prepare(a.id)
    for (const p of [unlocked, relocked]) {
      expect(p.generation).toBe(open.generation)
      expect(engineCredentialEnv({}, { ...p, skillRuntime: false })).toEqual(env)
    }
    // The pool key: on/off changes it (one respawn, so no engine keeps a stale URL or path), lock/unlock never.
    expect(credentialKeySuffix(locked)).toBe(`:credentials:${open.generation}:broker`)
    expect(credentialKeySuffix(open)).toBe(`:credentials:${open.generation}`)
    expect(new Set([locked, unlocked, relocked].map(credentialKeySuffix)).size).toBe(1)
    noFiles(a)

    // Off: files come back at the next materialization.
    await lockOff(a)
    const again = await prepare(a.id)
    expect(existsSync(again.path!)).toBe(true)
    expect(again.broker).toBeUndefined()
    expect(credentialKeySuffix(again)).toBe(credentialKeySuffix(open))
  })

  it('turned on while a turn holds the agent: the files go at once, not when the turn ends', async () => {
    const a = addAgent('kit')
    await localToken(a)
    const open = await prepare(a.id)
    expect(existsSync(open.path!)).toBe(true)
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 }); void service.credentialsLockChanged(a.id)
      noFiles(a) // synchronously, with the turn still holding the agent
      await sleep()
      noFiles(a)
    } finally { turn.release() }
    await settle(a.id)
    noFiles(a)
  })

  it('a build already past its lock check when the lock turns on writes no file', async () => {
    const a = addAgent('kit')
    await localToken(a)
    await prepare(a.id)
    let open!: () => void
    world.decryptGate = new Promise<void>(resolve => { open = resolve })
    // The turn's build checked the setting (off) and now waits on the keystore.
    const building = prepare(a.id)
    await sleep()
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 }); void service.credentialsLockChanged(a.id)
    noFiles(a)
    world.decryptGate = null; open()
    const p = await building
    // It became the locked build: no path, the broker instead, and nothing on disk.
    expect(p.path).toBeUndefined()
    expect(p.broker?.url).toMatch(/\/credentials\/all$/)
    noFiles(a)
    await settle(a.id)
    noFiles(a)
  })

  it('removes a bare agent’s whole agent-credentials store', async () => {
    const a = addAgent('bare')
    await localToken(a)
    const open = await prepare(a.id)
    expect(open.path).toContain('/agent-credentials/')
    await lockOn(a)
    noFiles(a)
    expect((await prepare(a.id)).broker?.url).toMatch(/\/credentials\/all$/)
    noFiles(a)
  })

  it('sweeps a locked agent’s files and every scratch directory at activation, before any turn', async () => {
    const a = addAgent('kit')
    await localToken(a)
    const open = await prepare(a.id)
    // A crash (or an older build) left files behind under a lock that is on now.
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    mkdirSync(join(world.home, 'credentials-scratch', 'x', '123'), { recursive: true })
    writeFileSync(join(world.home, 'credentials-scratch', 'x', '123', 'k.json'), '{}')
    expect(existsSync(open.path!)).toBe(true)
    service.retire()
    await service.activate('__default__')
    noFiles(a)
    expect(existsSync(join(world.home, 'credentials-scratch'))).toBe(false)
  })

  it('a kit agent whose helper predates the broker fails closed with Update credential helper, and writes nothing', async () => {
    const a = addAgent('kit')
    await localToken(a)
    await lockOn(a)
    const helper = join(a.path, 'scripts', 'cinna_credentials.py')
    writeFileSync(helper, readFileSync(helper, 'utf8').replace(/^HELPER_VERSION = .*$/m, 'HELPER_VERSION = "1.23.0"'))
    await expect(prepare(a.id)).rejects.toThrow(/Update helper in its Security tab/)
    noFiles(a)
  })

  it('1.35.0 is below the floor (it may state that version without reading CINNA_SLOTS_*); the bundled helper is not', async () => {
    const a = addAgent('kit')
    const helper = join(a.path, 'scripts', 'cinna_credentials.py')
    const bundled = /^HELPER_VERSION = "([^"]+)"$/m.exec(readFileSync(helper, 'utf8'))?.[1] ?? ''
    expect(compareVersionStrings(bundled, '1.35.1')).toBeGreaterThanOrEqual(0)
    expect(credentialHelper.predatesBroker(a.id)).toBe(false)
    writeFileSync(helper, readFileSync(helper, 'utf8').replace(/^HELPER_VERSION = .*$/m, 'HELPER_VERSION = "1.35.0"'))
    expect(credentialHelper.predatesBroker(a.id)).toBe(true)
    await localToken(a)
    await lockOn(a)
    await expect(prepare(a.id)).rejects.toThrow(/Update helper in its Security tab/)
    noFiles(a)
  })

  it('a failed build is 503 broker_unavailable, logged without a value; an empty set stays 200 []', async () => {
    const a = addAgent('kit')
    await localToken(a)
    await lockOn(a)
    const p = await prepare(a.id)
    world.decryptFails = true
    answer('approve')
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      const res = await broker(p.broker!.url, p.broker!.token)
      expect([res.status, await res.json()]).toEqual([503, { detail: { code: 'broker_unavailable', message: expect.any(String) } }])
      expect(credentialsLockService.isUnlocked(a.id)).toBe(true)
      // Built again on the next read once it can be.
      world.decryptFails = false
      const ok = await broker(p.broker!.url, p.broker!.token)
      expect(ok.status).toBe(200)
      expect((await ok.json() as { credentials: unknown[] }).credentials).toHaveLength(1)
    } finally { turn.release() }
    // Before any set is known (turned off and on while builds fail): 503 too, not "nothing attached", and no prompt.
    await lockOff(a)
    world.decryptFails = true
    credentialsLockService.lock(a.id)
    await lockOn(a)
    expect(brokerSetHeld(a.id)).toBe(false)
    const before = prompts().length
    const t2 = turnLock.acquireShared(a.id, 'turn')
    try {
      const res = await broker(p.broker!.url, p.broker!.token)
      expect([res.status, (await res.json()).detail.code]).toEqual([503, 'broker_unavailable'])
      expect(prompts()).toHaveLength(before)
    } finally { t2.release(); world.decryptFails = false }
  })

  describe('one deadline from arrival', () => {
    const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    afterEach(() => { vi.useRealTimers() })
    const gate = () => { let open!: () => void; world.decryptGate = new Promise<void>(resolve => { open = resolve }); return () => { world.decryptGate = null; open() } }

    it('approved, but the build is not ready by the deadline: 503 broker_unavailable before the reader times out', async () => {
      const a = addAgent('kit')
      await localToken(a)
      await lockOn(a)
      await prepare(a.id)
      answer('approve')
      const release = gate()
      fakeClock()
      let answered: { status: number; body: any } | undefined
      void service.brokerRoute(a.id, {}).then(r => { answered = r })
      await vi.advanceTimersByTimeAsync(CREDENTIALS_LOCK_DEADLINE_MS - 1)
      expect(answered).toBeUndefined()
      expect(credentialsLockService.isUnlocked(a.id)).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(answered?.status).toBe(503)
      expect(answered?.body.detail.code).toBe('broker_unavailable')
      vi.useRealTimers(); release(); await settle(a.id)
    })

    it('a build still running before the hold at the deadline: 423 while locked, and the hold gets only what is left', async () => {
      const a = addAgent('kit')
      await localToken(a)
      // Turned on while the first locked build cannot finish: no set is known yet.
      const release = gate()
      desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 }); service.credentialsLockChanged(a.id)
      await sleep()
      answer('hang')
      fakeClock()
      let answered: { status: number; body: any } | undefined
      void service.brokerRoute(a.id, {}).then(r => { answered = r })
      await vi.advanceTimersByTimeAsync(CREDENTIALS_LOCK_DEADLINE_MS)
      expect(answered?.status).toBe(423)
      expect(prompts()).toEqual([]) // never asked: the set was not known
      vi.useRealTimers(); release(); await settle(a.id)
      // Again, but the build lands 100 s in: the hold that follows gets only the 10 s left, not 90 s.
      await lockOff(a)
      const slow = gate()
      desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 }); service.credentialsLockChanged(a.id)
      await sleep()
      fakeClock()
      answered = undefined as typeof answered
      void service.brokerRoute(a.id, {}).then(r => { answered = r })
      await vi.advanceTimersByTimeAsync(100_000)
      slow()
      await vi.advanceTimersByTimeAsync(1)
      expect(prompts()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(CREDENTIALS_LOCK_DEADLINE_MS - 100_000 - 2)
      expect(answered).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(answered?.status).toBe(423)
    })
  })

  it('the broker: 404 without the lock, 401 not held, 423 refused, 200 approved; an empty set needs no prompt', async () => {
    const plain = addAgent('bare')
    const p = await prepare(plain.id)
    const a = addAgent('kit')
    await lockOn(a)
    const empty = await prepare(a.id)
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      const none = await broker(empty.broker!.url, empty.broker!.token)
      expect([none.status, await none.json()]).toEqual([200, { credentials: [], generation: 'empty' }])
      expect(prompts()).toEqual([])
    } finally { turn.release() }
    await localToken(a)
    const { broker: { url, token } } = await prepare(a.id) as { broker: { url: string; token: string } }
    expect((await broker(url, token)).status).toBe(401) // nothing holds the agent
    const t = turnLock.acquireShared(a.id, 'turn'), other = turnLock.acquireShared(plain.id, 'turn')
    try {
      const bareToken = engineCredentialEnv({}, { ...p, skillRuntime: false }).CINNA_CREDENTIALS_TOKEN
      expect(bareToken).toBeUndefined() // an unlocked bare agent without Google gets no bearer at all
      const refused = await broker(url, token)
      expect([refused.status, await refused.json()]).toEqual([423, { detail: { code: 'credential_locked', message: expect.any(String) } }])
      expect(prompts().map(p => p.reason)).toEqual(['Ledger wants to use Vendor API'])
      answer('approve')
      const ok = await broker(url, token)
      expect(ok.status).toBe(200)
      const body = await ok.json() as { credentials: any[]; generation: string }
      expect(body.credentials).toEqual([expect.objectContaining({ name: 'Vendor API', service_uri: 'api', credential_data: { http_header_name: 'Authorization', http_header_value: 'Bearer local-fixture-secret-123', http_query_name: null, http_query_value: null, auth_scheme: 'bearer', params: {}, secret_param_keys: [], service_uri: 'api' } })])
      // What the form entered stays in main: the broker answers with `entry` only.
      expect(JSON.stringify(body)).not.toContain('local_values')
      expect(body.generation).toBe((await prepare(a.id)).generation)
      // Unlocked now: the next read is answered without a prompt.
      expect((await broker(url, token)).status).toBe(200)
      expect(prompts()).toHaveLength(2)
      // A lock drops the in-memory set; a prepare while locked does not build it; the next unlocked read does.
      expect(brokerSetHeld(a.id)).toBe(true)
      credentialsLockService.lock(a.id)
      expect(brokerSetHeld(a.id)).toBe(false)
      await prepare(a.id)
      expect(brokerSetHeld(a.id)).toBe(false)
      const back = await broker(url, token)
      expect(back.status).toBe(200)
      expect((await back.json() as { credentials: any[] }).credentials[0].credential_data.http_header_value).toBe('Bearer local-fixture-secret-123')
      expect(brokerSetHeld(a.id)).toBe(true)
      // Turned off while a read is held: answered as an agent without the lock (404), not as refused.
      credentialsLockService.lock(a.id)
      answer('hang')
      const held = broker(url, token)
      await vi.waitFor(() => expect(credentialsLockService.status(a.id).pending).not.toBeNull())
      desktopStateService.setCredentialsLock(a.path, null); service.credentialsLockChanged(a.id)
      expect((await held).status).toBe(404)
      desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 }); service.credentialsLockChanged(a.id)
    } finally { t.release(); other.release() }
    // An agent without the lock: 404 on the broker (its bearer exists through the Google endpoint only, so mint one here).
    await lockOff(a)
    const t2 = turnLock.acquireShared(a.id, 'turn')
    try {
      const res = await broker(url, token)
      expect([res.status, (await res.json()).detail.code]).toEqual([404, 'not_found'])
    } finally { t2.release() }
  })

  it('a Google renewal for a locked agent goes through the prompt and lands in memory, never on disk', async () => {
    const now = () => Math.floor(Date.now() / 1000)
    world.google = { token: 'ya29.google-token-AAA111', expires: now() + 120 }
    world.metadata = [{ id: 'g-1', name: 'Gmail (work)', type: 'gmail_oauth_readonly', notes: null, service_uri: 'gmail', status: 'complete', is_placeholder: false, relation: 'owned', owner_email: null,
      local_use_allowed: true, revision: 'g1', expires_at: world.google.expires, oauth_status: 'ready', granted_user_email: 'me@gmail.test' }]
    const a = addAgent('kit')
    world.users.set('account-a', { id: 'account-a', type: 'cinna_user', cinnaServerUrl: 'http://localhost:8000', displayName: 'account-a', username: 'account-a', passwordHash: null })
    world.user = 'account-a'; await service.activate('account-a'); await service.sync(); await sleep()
    await lockOn(a)
    await service.setAttachments(a.id, accountKey, ['g-1']); await settle(a.id)
    const p = await prepare(a.id)
    noFiles(a)
    expect(p.tokenEndpoint).toBeDefined()
    world.accessToken.mockResolvedValue({ status: 200, ok: true, body: { access_token: 'ya29.renewed-DDD444', token_type: 'Bearer', expires_at: now() + 3599, refreshed: true } })
    const ask = () => fetch(`${p.tokenEndpoint!.url}/g-1/access-token`, { method: 'POST', headers: { authorization: `Bearer ${p.tokenEndpoint!.token}`, 'content-type': 'application/json' }, body: '{"min_ttl": 600}' })
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      // Locked: the token route takes the broker's path first.
      const refused = await ask()
      expect(refused.status).toBe(423)
      expect(world.accessToken).not.toHaveBeenCalled()
      expect(prompts().map(p => p.reason)).toEqual(['Ledger wants to use Gmail (work)'])
      answer('approve')
      const ok = await ask()
      expect(ok.status).toBe(200)
      await vi.waitFor(async () => {
        const body = await (await broker(p.broker!.url, p.broker!.token)).json() as { credentials: any[] }
        expect(body.credentials[0].credential_data.access_token).toBe('ya29.renewed-DDD444')
      })
      noFiles(a)
      if (hasPython) {
        // The fork's access_token reads the broker (no file), and the renewed token there needs no network.
        world.accessToken.mockClear()
        const env = engineCredentialEnv({ PATH: process.env.PATH ?? '' }, { ...p, skillRuntime: false })
        const out = await run('python3', ['-I', '-B', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(fork)})
from core.cinna_api import credentials
print(credentials.access_token('g-1', min_ttl=600))`], { env })
        expect(out.stdout.trim()).toBe('ya29.renewed-DDD444')
        expect(world.accessToken).not.toHaveBeenCalled()
      }
    } finally { turn.release() }
    await settle(a.id)
    noFiles(a)
    expect((await prepare(a.id)).generation).toBe(p.generation)
  })
})

describe.skipIf(!hasPython)('the fork’s access_token with the lock on', () => {
  it('raises CredentialLocked when Cinna is not running for the token endpoint, CredentialRefreshError for a refresh failure', async () => {
    const now = () => Math.floor(Date.now() / 1000)
    world.google = { token: 'ya29.google-token-AAA111', expires: now() - 10 } // expired: nothing synced to fall back on
    world.metadata = [{ id: 'g-1', name: 'Gmail (work)', type: 'gmail_oauth_readonly', notes: null, service_uri: 'gmail', status: 'complete', is_placeholder: false, relation: 'owned', owner_email: null,
      local_use_allowed: true, revision: 'g1', expires_at: world.google.expires, oauth_status: 'ready', granted_user_email: 'me@gmail.test' }]
    const a = addAgent('kit')
    world.users.set('account-a', { id: 'account-a', type: 'cinna_user', cinnaServerUrl: 'http://localhost:8000', displayName: 'account-a', username: 'account-a', passwordHash: null })
    world.user = 'account-a'; await service.activate('account-a'); await service.sync(); await sleep()
    await lockOn(a)
    await service.setAttachments(a.id, accountKey, ['g-1']); await settle(a.id)
    const p = await prepare(a.id)
    answer('approve')
    const env = engineCredentialEnv({ PATH: process.env.PATH ?? '' }, { ...p, skillRuntime: false })
    const call = (extra: Record<string, string>) => run('python3', ['-I', '-B', '-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(fork)})
from core.cinna_api import credentials, CredentialLocked
from core.cinna_api.credentials import CredentialRefreshError
try: print(json.dumps(['ok', credentials.access_token('g-1', min_ttl=600)]))
except CredentialLocked as e: print(json.dumps(['locked', str(e)]))
except CredentialRefreshError as e: print(json.dumps(['refresh', e.code]))`], { env: { ...env, ...extra } }).then(o => JSON.parse(o.stdout.trim()))
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      // The broker answers (unlocked), the token endpoint refuses the connection: locked, not "unavailable".
      expect(await call({ CINNA_SLOTS_REFRESH_URL: 'http://127.0.0.1:1/credentials' })).toEqual(['locked', "credential 'g-1' locked: Cinna is not running."])
      // Cinna answers that Google needs reconnecting: a refresh failure, as in the cloud reader.
      world.accessToken.mockResolvedValue({ status: 409, ok: false, body: { detail: { code: 'reauthorization_required', message: 'x' } } })
      expect(await call({})).toEqual(['refresh', 'reauthorization_required'])
    } finally { turn.release() }
  })
})

/**
 * Both Python readers — the desktop fork (`core.cinna_api.credentials`) and the kit's
 * `scripts/cinna_credentials.py` — against the real token server and broker route,
 * with a locked agent and the desktop's fake presence. One process per call; `ops`
 * run in order inside it, so the cache and a change of answer are seen from one process.
 */
describe.skipIf(!hasPython)('both readers against the broker', () => {
  type Op = ['read', string] | ['get', string] | ['sa', string] | ['answer', 'approve' | 'deny' | 'hang'] | ['exit_now'] | ['rmscratch']
  const script = (scripts: string) => `
import json, os, sys
reader, home, ops = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
if reader == 'kit':
    sys.path.insert(0, ${JSON.stringify(scripts)})
    from cinna_credentials import require_slot, get_credential, service_account_file_path, CredentialLocked, CredentialError
    read = lambda slot: require_slot(slot)['http_header_value']
    get = lambda name: get_credential(name)
    sa = service_account_file_path
else:
    sys.path.insert(0, ${JSON.stringify(fork)})
    from core.cinna_api import credentials, CredentialLocked, CredentialMissing as CredentialError
    read = lambda slot: credentials.require_slot(slot)['credential_data']['http_header_value']
    get = lambda name: credentials.get(name)
    sa = credentials.service_account_file_path
out = []
for op in ops:
    try:
        if op[0] == 'read': out.append(['ok', read(op[1])])
        elif op[0] == 'get': out.append(['ok', get(op[1])])
        elif op[0] == 'sa':
            path = sa(op[1])
            out.append(['ok', path, oct(os.stat(path).st_mode & 0o777), json.load(open(path))['client_email']])
        elif op[0] == 'answer':
            open(os.path.join(home, 'credlock-fake.json'), 'w').write(json.dumps({'answer': op[1]})); out.append(['ok'])
        elif op[0] == 'rmscratch':
            import shutil; shutil.rmtree(os.environ['CINNA_CREDENTIALS_SCRATCH']); out.append(['ok'])
        elif op[0] == 'exit_now':
            print(json.dumps(out)); sys.stdout.flush(); os._exit(0)
    except CredentialLocked as e: out.append(['locked', str(e)])
    except CredentialError as e: out.append(['error', type(e).__name__, str(e)])
print(json.dumps(out))
`
  const py = async (reader: 'kit' | 'fork', scripts: string, env: Record<string, string>, ops: Op[]) =>
    JSON.parse((await run('python3', ['-I', '-B', '-c', script(scripts), reader, world.home, JSON.stringify(ops)], { env: { PATH: process.env.PATH ?? '', ...env } })).stdout.trim()) as unknown[][]

  async function lockedAgent() {
    const a = addAgent('kit')
    await localToken(a)
    await lockOn(a)
    const p = await prepare(a.id)
    noFiles(a)
    return { a, env: engineCredentialEnv({}, { ...p, skillRuntime: false }), scripts: join(a.path, 'scripts') }
  }
  const LOCKED = /^credential 'api' locked: the user declined or did not unlock Cinna in time \(.+\)\.$/

  for (const reader of ['kit', 'fork'] as const) {
    describe(reader, () => {
      it('200 reads the value; a second read within 5 s is the cache (one request)', async () => {
        const { a, env, scripts } = await lockedAgent()
        answer('approve')
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          expect(await py(reader, scripts, env, [['read', 'api'], ['read', 'api']])).toEqual([['ok', 'Bearer local-fixture-secret-123'], ['ok', 'Bearer local-fixture-secret-123']])
          expect(world.brokerCalls).toBe(1)
          expect(prompts()).toHaveLength(1)
        } finally { turn.release() }
        noFiles(a)
      })

      it('reads with the neutral names alone, the legacy ones scrubbed from the env', async () => {
        const { a, env, scripts } = await lockedAgent()
        answer('approve')
        const scrubbed = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('CINNA_CREDENTIALS_')))
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          expect(await py(reader, scripts, scrubbed, [['read', 'api']])).toEqual([['ok', 'Bearer local-fixture-secret-123']])
        } finally { turn.release() }
        noFiles(a)
      })

      it('423 when the user declines, never cached: the same process reads once the user approves', async () => {
        const { a, env, scripts } = await lockedAgent()
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          const out = await py(reader, scripts, env, [['read', 'api'], ['answer', 'approve'], ['read', 'api']])
          expect(out[0][0]).toBe('locked')
          expect(out[0][1]).toMatch(LOCKED)
          expect(out[2]).toEqual(['ok', 'Bearer local-fixture-secret-123'])
          expect(world.brokerCalls).toBe(2)
        } finally { turn.release() }
      })

      it('423 when nobody answers before the hold ends', async () => {
        world.holdMs = 300
        const { a, env, scripts } = await lockedAgent()
        answer('hang')
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          const [out] = await py(reader, scripts, env, [['read', 'api']])
          expect(out[0]).toBe('locked')
          expect(out[1]).toMatch(LOCKED)
          expect(prompts()).toHaveLength(1)
        } finally { turn.release() }
      })

      it('a set that cannot be built after the unlock is 503, never an empty 200 the kit would fill from .env', async () => {
        const { a, env, scripts } = await lockedAgent()
        // The kit reader falls back to credentials/.env for a name the broker does not list.
        mkdirSync(join(a.path, 'credentials'), { recursive: true })
        writeFileSync(join(a.path, 'credentials', '.env'), 'VENDOR_API_API_TOKEN=dotenv-secret-999\n')
        world.decryptFails = true
        answer('approve')
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          const out = await py(reader, scripts, env, [['get', 'Vendor API'], ['read', 'api']])
          for (const result of out) {
            expect(result.slice(0, 2)).toEqual(['error', 'CredentialError'])
            expect(String(result[2])).toMatch(/HTTP 503/)
          }
          expect(JSON.stringify(out)).not.toContain('dotenv-secret-999')
        } finally { turn.release() }
      })

      it('401 while nothing holds the agent', async () => {
        const { env, scripts } = await lockedAgent()
        answer('approve')
        const [out] = await py(reader, scripts, env, [['read', 'api']])
        expect(out).toEqual(['error', 'CredentialError', 'this agent does not hold its folder in Cinna right now, so its credentials are not served (HTTP 401) (This token is not valid now.).'])
        expect(prompts()).toEqual([])
      })

      it('a refused connection (Cinna not running) is locked', async () => {
        const { env, scripts } = await lockedAgent()
        await service.closeTokenServer()
        expect(await py(reader, scripts, env, [['read', 'api']])).toEqual([['locked', "credential 'api' locked: Cinna is not running."]])
      })

      it('a service-account key goes to scratch (0600) only on request, and main removes it at lock', async () => {
        const a = addAgent('kit')
        const c = await service.save({ name: 'GCP', type: 'google_service_account', serviceUri: 'gcp', values: { type: 'service_account', project_id: 'p', private_key: '-----BEGIN PRIVATE KEY-----\nfixture-key-AAA\n-----END PRIVATE KEY-----\n', client_email: 'robot@p.iam.test' } })
        await sleep()
        await service.setAttachments(a.id, 'local', [c.id]); await settle(a.id)
        await lockOn(a)
        const p = await prepare(a.id)
        noFiles(a)
        const env = engineCredentialEnv({}, { ...p, skillRuntime: false })
        answer('approve')
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          // `exit_now` skips the reader's own exit cleanup, so main's is what is tested.
          const [out] = await py(reader, join(a.path, 'scripts'), env, [['sa', 'gcp'], ['exit_now']])
          expect(out[0]).toBe('ok')
          expect(String(out[1])).toMatch(new RegExp(`^${p.broker!.scratch}/\\d+/${c.id}\\.json$`))
          expect(out.slice(2)).toEqual(['0o600', 'robot@p.iam.test'])
          expect(existsSync(String(out[1]))).toBe(true)
          noFiles(a)
          credentialsLockService.lock(a.id)
          expect(existsSync(String(out[1]))).toBe(false)
          expect(existsSync(p.broker!.scratch)).toBe(false)
          // Scratch gone (main locked it) while the reader still has a cached answer: the fork
          // raises CredentialLocked and never makes the directory again. The kit reader does the
          // same since kit 1.29.1.
          answer('approve')
          const again = await py(reader, join(a.path, 'scripts'), env, [['read', 'gcp-nope'], ['sa', 'gcp'], ['rmscratch'], ['sa', 'gcp']])
          if (reader === 'fork') expect(again[3]).toEqual(['locked', "credential 'gcp' locked: Cinna locked them again before the key file was written."])
          else expect(again[3][0]).toBe('locked')
          expect(existsSync(p.broker!.scratch)).toBe(false)
        } finally { turn.release() }
      })
    })
  }
})

/** Secret files (kit contract 1.30.0): storage, delivery, the per-agent total and both readers. */
const CERT = Buffer.from('-----BEGIN CERTIFICATE-----\nfile-fixture-cert-ZZZ\n-----END CERTIFICATE-----\n\u0000ÿ')
async function localFile(name: string, filename: string, bytes: Buffer = CERT, serviceUri?: string) {
  const c = await service.save({ name, type: 'file', ...(serviceUri ? { serviceUri } : {}), values: secretFileValues(filename, bytes) }); await sleep()
  return c
}
function cloudFileWorld(items: Record<string, unknown>[]) {
  world.metadata = items.map(item => ({ id: item.id, name: item.name ?? 'Vendor keystore', type: 'file', notes: null, service_uri: null, status: 'complete', is_placeholder: false, relation: 'owned', owner_email: null, local_use_allowed: true, revision: 'r1' }))
  world.fetch.mockImplementation(async (_user: string, ids: string[]) => ({ items: ids.map(id => {
    const { item } = items.find(v => v.id === id) as { item: Record<string, unknown> }
    return { id, revision: 'r1', service_account_file: null, ssh_key: null, ...item,
      entry: { id, name: 'Vendor keystore', type: 'file', notes: null, service_uri: null, is_placeholder: false, credential_data: {}, ...(item.entry as object) } }
  }), refused: [], current_user: null, owner_identity: null }))
}
async function cloudAccount() {
  world.users.set('account-a', { id: 'account-a', type: 'cinna_user', cinnaServerUrl: 'http://localhost:8000', displayName: 'account-a', username: 'account-a', passwordHash: null })
  world.user = 'account-a'; await service.activate('account-a'); await service.sync(); await sleep()
}

describe('secret files', () => {
  it('a local record carries its file facts in the DTO, never the content, and its payload is encrypted', async () => {
    const c = await localFile('Client cert', 'client.pem')
    expect(c.file).toEqual({ filename: 'client.pem', size: CERT.length, sha256: createHash('sha256').update(CERT).digest('hex'), mimeType: null, text: false })
    expect(c.status).toBe('complete')
    expect(JSON.stringify(service.list())).not.toContain(CERT.toString('base64'))
    expect(world.rows.get(c.id).payload_enc.toString('latin1')).not.toContain(CERT.toString('base64'))
  })

  it('refuses an attach or a larger replace that would take an agent over 10 MiB of secret files, as data with Core’s code', async () => {
    const a = addAgent('kit')
    const MiB = Buffer.alloc(1_048_576, 7)
    const ids: string[] = []
    for (let i = 0; i < 11; i++) ids.push((await localFile(`f${i}`, `f${i}.pem`, MiB)).id)
    await service.setAttachments(a.id, 'local', ids.slice(0, 10)); await settle(a.id)
    const refused = await service.setAttachments(a.id, 'local', ids).then(() => null, (e: Error & { code?: string }) => e)
    expect(refused?.code).toBe('file_credentials_total_too_large')
    expect(refused?.message).toBe('Secret files attached to agent "Ledger" would total 11.0 MB; the limit is 10 MB per agent. Detach a secret file from this agent or use a smaller file.')
    expect(service.attachments(a.id)).toHaveLength(10)
    // Exactly 10 MiB is within the limit; a larger replace that crosses it is refused, the same size is fine.
    const almost = await localFile('almost', 'almost.pem', Buffer.alloc(1_048_576 - 10, 3))
    const small = await localFile('small', 'small.pem', Buffer.from('tiny'))
    await service.setAttachments(a.id, 'local', [...ids.slice(0, 9), almost.id, small.id]); await settle(a.id)
    expect(service.attachments(a.id)).toHaveLength(11)
    const grown = await service.save({ id: small.id, name: 'small', type: 'file', values: secretFileValues('small.pem', Buffer.alloc(1_048_576, 1)) }).catch(e => e)
    expect(grown.code).toBe('file_credentials_total_too_large')
    expect(grown.message).toMatch(/^This file would take 1 attached agent\(s\) over the 10 MB limit/)
    await expect(service.save({ id: ids[0], name: 'f0', type: 'file', values: secretFileValues('f0.pem', Buffer.alloc(1_048_576, 2)) })).resolves.toMatchObject({ file: { size: 1_048_576 } })
   }, 60_000)

  it('the per-agent total counts the agent’s attached Core files too (their delivered size); one of unknown size counts 0', async () => {
    const MiB = Buffer.alloc(1_048_576, 7)
    cloudFileWorld([{ id: 'cf-big', item: { secret_file: { filename: 'vendor.p12', content_base64: MiB.toString('base64') }, entry: { credential_data: { filename: 'vendor.p12', size: MiB.length } } } },
      { id: 'cf-old', item: { entry: { credential_data: { filename: 'old.pem' } } } }])
    await cloudAccount()
    const a = addAgent('kit')
    await service.setAttachments(a.id, accountKey, ['cf-big', 'cf-old']); await settle(a.id)
    expect(service.attachments(a.id).map(v => v.credential?.file?.size ?? null)).toEqual([MiB.length, null])
    const ids: string[] = []
    for (let i = 0; i < 10; i++) ids.push((await localFile(`f${i}`, `f${i}.pem`, MiB)).id)
    // 9 local + the Core file: exactly 10 MiB; the unknown-size one adds nothing.
    await service.setAttachments(a.id, 'local', ids.slice(0, 9)); await settle(a.id)
    const refused = await service.setAttachments(a.id, 'local', ids).then(() => null, (e: Error & { code?: string }) => e)
    expect(refused?.code).toBe('file_credentials_total_too_large')
    expect(refused?.message).toMatch(/would total 11\.0 MB/)
    expect(service.attachments(a.id).filter(v => v.origin === 'local')).toHaveLength(9)
    // A larger replace of a local record counts the Core file as well: 8 MiB + (1 MiB − 10) + 4 bytes
    // local beside the Core MiB fits; growing the 4 bytes to 1 MiB would not.
    const almost = await localFile('almost', 'almost.pem', Buffer.alloc(1_048_576 - 10, 3))
    const small = await localFile('small', 'small.pem', Buffer.from('tiny'))
    await service.setAttachments(a.id, 'local', [...ids.slice(0, 8), almost.id, small.id]); await settle(a.id)
    const grown = await service.save({ id: small.id, name: 'small', type: 'file', values: secretFileValues('small.pem', MiB) }).catch(e => e)
    expect(grown.code).toBe('file_credentials_total_too_large')
    expect(grown.message).toMatch(/^This file would take 1 attached agent\(s\) over the 10 MB limit/)
  }, 60_000)

  it('Core’s listed file_facts name a Core file before its first delivery, so a slot’s filename matches it; absent, null or malformed change nothing', async () => {
    const facts = { filename: 'client.pem', size: CERT.length, sha256: createHash('sha256').update(CERT).digest('hex') }
    cloudFileWorld([{ id: 'cf-new', item: {} }, { id: 'cf-old', item: {} }, { id: 'cf-null', item: {} }, { id: 'cf-bad', item: {} }])
    world.metadata[0].file_facts = facts
    world.metadata[2].file_facts = null
    world.metadata[3].file_facts = { filename: '../client.pem', size: CERT.length, sha256: facts.sha256 }
    await cloudAccount()
    const byCloud = (id: string) => service.list().find(r => r.cloudId === id)!
    expect(byCloud('cf-new').file).toEqual({ ...facts, mimeType: null })
    for (const id of ['cf-old', 'cf-null', 'cf-bad']) expect(byCloud(id)).not.toHaveProperty('file')
    const slot = { name: 'client-cert', type: 'file', serviceUri: null, filename: 'client.pem' }
    expect(autoMatch(slot, service.list())?.cloudId).toBe('cf-new')
    // Never delivered and no listed facts: nothing to match by filename (as before file_facts).
    world.metadata[0].file_facts = undefined; await service.sync(); await sleep()
    expect(autoMatch(slot, service.list())).toBeNull()
    // Once delivered, the delivery decides for that revision, whatever the list says.
    world.metadata[0].file_facts = facts
    world.fetch.mockImplementation(async (_user: string, ids: string[]) => ({ items: ids.map(id => ({ id, revision: 'r1', service_account_file: null, ssh_key: null,
      secret_file: { filename: 'vendor.p12', content_base64: CERT.toString('base64') },
      entry: { id, name: 'Vendor keystore', type: 'file', notes: null, service_uri: null, is_placeholder: false, credential_data: { filename: 'vendor.p12' } } })), refused: [], current_user: null, owner_identity: null }))
    const a = addAgent('kit')
    await service.setAttachments(a.id, accountKey, ['cf-new']); await settle(a.id)
    await service.sync(); await sleep()
    expect(byCloud('cf-new').file?.filename).toBe('vendor.p12')
  })

  it('a cloud bundle’s secret file is stored with the bundle, written to the desktop path, and inline under the broker', async () => {
    cloudFileWorld([{ id: 'cf-1', item: { secret_file: { filename: 'vendor.p12', content_base64: CERT.toString('base64') },
      entry: { credential_data: { filename: 'vendor.p12', mime_type: null, size: CERT.length, sha256: 'core', file_path: 'credentials/files/cf-1/vendor.p12' } } } }])
    await cloudAccount()
    const a = addAgent('kit')
    await service.setAttachments(a.id, accountKey, ['cf-1']); await settle(a.id)
    const open = await prepare(a.id)
    expect(service.attachments(a.id).map(v => [v.state, v.credential?.file?.filename])).toEqual([['ready', 'vendor.p12']])
    const [entry] = JSON.parse(readFileSync(open.path!, 'utf8'))
    expect(entry.credential_data.file_path).toBe('credentials/cf-1/vendor.p12')
    expect(readFileSync(join(a.path, 'credentials/cf-1/vendor.p12')).equals(CERT)).toBe(true)
    const row = [...world.rows.values()].find(r => r.cloud_id === 'cf-1')
    expect(row.payload_enc.toString('latin1')).not.toContain(CERT.toString('base64'))
    await lockOn(a)
    const p = await prepare(a.id)
    noFiles(a)
    answer('approve')
    const turn = turnLock.acquireShared(a.id, 'turn')
    try {
      const body = await (await broker(p.broker!.url, p.broker!.token)).json() as { credentials: any[] }
      expect(body.credentials[0].secret_file).toEqual({ filename: 'vendor.p12', content_base64: CERT.toString('base64') })
      expect(body.credentials[0].credential_data).not.toHaveProperty('file_path')
    } finally { turn.release() }
  })

  it('W10: an older Core’s item without secret_file and an empty draft are delivered as placeholders, without a crash', async () => {
    cloudFileWorld([{ id: 'old-1', item: { entry: { credential_data: { filename: 'x.pem', file_path: 'credentials/files/old-1/x.pem' } } } },
      { id: 'draft-1', item: { secret_file: null, entry: { credential_data: {} } } }])
    await cloudAccount()
    const a = addAgent('kit')
    await service.setAttachments(a.id, accountKey, ['old-1', 'draft-1']); await settle(a.id)
    const p = await prepare(a.id)
    const entries = JSON.parse(readFileSync(p.path!, 'utf8'))
    expect(entries.map((e: any) => [e.id, e.is_placeholder, 'file_path' in e.credential_data])).toEqual([['old-1', true, false], ['draft-1', true, false]])
    // Readiness agrees: no file came, so neither is ready, and a list pass keeps that.
    expect(service.attachments(a.id).map(v => v.state)).toEqual(['incomplete', 'incomplete'])
    await service.sync(); await sleep()
    expect(service.attachments(a.id).map(v => v.state)).toEqual(['incomplete', 'incomplete'])
    expect(readdirSync(join(a.path, 'credentials')).sort()).toEqual(['.gitignore', 'credentials.json'])
  })
})

describe.skipIf(!hasPython)('both readers and a secret file', () => {
  type Op = ['path' | 'bytes', string] | ['strip_inline'] | ['tamper', string] | ['rmscratch'] | ['exit_now']
  const script = (scripts: string) => `
import json, os, sys, base64
reader, ops = sys.argv[1], json.loads(sys.argv[2])
if reader == 'kit':
    sys.path.insert(0, ${JSON.stringify(scripts)})
    import cinna_credentials as m
    from cinna_credentials import credential_file_path as fpath, credential_file_bytes as fbytes, CredentialLocked, CredentialError
else:
    sys.path.insert(0, ${JSON.stringify(fork)})
    import core.cinna_api.credentials; m = sys.modules['core.cinna_api.credentials']
    from core.cinna_api import credentials, CredentialLocked, CredentialMissing as CredentialError
    fpath, fbytes = credentials.credential_file_path, credentials.credential_file_bytes
out = []
for op in ops:
    try:
        if op[0] == 'path':
            p = fpath(op[1])
            out.append(['ok', p, oct(os.stat(p).st_mode & 0o777), oct(os.stat(os.path.dirname(p)).st_mode & 0o777), base64.b64encode(open(p, 'rb').read()).decode()])
        elif op[0] == 'bytes': out.append(['ok', base64.b64encode(fbytes(op[1])).decode()])
        elif op[0] == 'strip_inline':
            for _, entries in m._broker_cache.values():
                for e in entries: e.pop('secret_file', None)
            out.append(['ok'])
        elif op[0] == 'tamper':
            path = os.environ.get('CINNA_CREDENTIALS_PATH')
            entries = json.load(open(path))
            for e in entries:
                if e.get('type') == 'file':
                    if op[1] == '-': e['credential_data'].pop('file_path', None)
                    else: e['credential_data']['file_path'] = op[1]
            json.dump(entries, open(path, 'w')); out.append(['ok'])
        elif op[0] == 'rmscratch':
            import shutil; shutil.rmtree(os.environ['CINNA_CREDENTIALS_SCRATCH']); out.append(['ok'])
        elif op[0] == 'exit_now':
            print(json.dumps(out)); sys.stdout.flush(); os._exit(0)
    except CredentialLocked as e: out.append(['locked', str(e)])
    except CredentialError as e: out.append(['error', str(e)])
print(json.dumps(out))
`
  const py = async (reader: 'kit' | 'fork', scripts: string, env: Record<string, string>, ops: Op[]) =>
    JSON.parse((await run('python3', ['-I', '-B', '-c', script(scripts), reader, JSON.stringify(ops)], { env: { PATH: process.env.PATH ?? '', ...env } })).stdout.trim()) as unknown[][]
  const b64 = CERT.toString('base64')
  /** A kit agent whose manifest declares a file slot by filename, with A (Service URI `vendor`, `client.pem`) and B (`other.p12`). */
  async function filesAgent() {
    const a = addAgent('kit')
    writeFileSync(join(a.path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [{ name: 'client-cert', type: 'file', filename: 'client.pem' }] }))
    const A = await localFile('Client cert', 'client.pem', CERT, 'vendor')
    const B = await localFile('Other', 'other.p12', Buffer.from('other-bytes'))
    await service.setAttachments(a.id, 'local', [A.id, B.id]); await settle(a.id)
    return { a, A, B, scripts: join(a.path, 'scripts') }
  }
  for (const reader of ['kit', 'fork'] as const) {
    const slot = reader === 'kit' ? 'client-cert' : 'vendor'
    describe(reader, () => {
      it('on disk: by slot, id and filename; the path’s content and modes; ambiguity; missing; outside credentials/; no file', async () => {
        const { a, A, B, scripts } = await filesAgent()
        const env = engineCredentialEnv({}, { ...(await prepare(a.id)), skillRuntime: false })
        const [bySlot, byId, byName, bytes, byRecordName] = await py(reader, scripts, env, [['path', slot], ['path', B.id], ['bytes', 'other.p12'], ['bytes', A.id], ['bytes', 'Other']])
        expect(bySlot).toEqual(['ok', join(realDir(a.path), 'credentials', A.id, 'client.pem'), '0o600', '0o700', b64])
        expect(byId[0]).toBe('ok'); expect(byId[4]).toBe(Buffer.from('other-bytes').toString('base64'))
        expect(byName).toEqual(['ok', Buffer.from('other-bytes').toString('base64')])
        expect(bytes).toEqual(['ok', b64])
        // No slot of that name: the record's own name, as the kit reader looks it up before its Service URI.
        expect(byRecordName).toEqual(['ok', Buffer.from('other-bytes').toString('base64')])
        // A second record holding client.pem: the filename (and the kit slot's filename) now names two.
        const C = await localFile('Copy', 'client.pem', CERT)
        await service.setAttachments(a.id, 'local', [A.id, B.id, C.id]); await settle(a.id)
        const env2 = engineCredentialEnv({}, { ...(await prepare(a.id)), skillRuntime: false })
        const ambiguous = await py(reader, scripts, env2, [['path', 'client.pem'], ...(reader === 'kit' ? [['bytes', 'client-cert'] as Op] : [])])
        for (const result of ambiguous) expect(result[0]).toBe('error'), expect(String(result[1])).toMatch(/matches several secret files \('.+', '.+'\)\. Ask for it by credential id\.$/)
        rmSync(join(a.path, 'credentials', B.id, 'other.p12'))
        const broken = await py(reader, scripts, env2, [['path', B.id], ['tamper', '../cinna-agent.json'], ['bytes', A.id], ['tamper', '-'], ['path', A.id]])
        expect(broken[0]).toEqual(['error', `credential '${B.id}': its file 'credentials/${B.id}/other.p12' is missing.`])
        expect(broken[2]).toEqual(['error', `credential '${A.id}': its file '../cinna-agent.json' is outside credentials/.`])
        expect(broken[4]).toEqual(['error', `credential '${A.id}' has no secret file.`])
      })

      it('the broker: bytes write nothing; a path goes to scratch/<pid>/<id>/<filename> (0700/0600) and is removed at exit', async () => {
        const { a, A, scripts } = await filesAgent()
        await lockOn(a)
        const p = await prepare(a.id)
        noFiles(a)
        const env = engineCredentialEnv({}, { ...p, skillRuntime: false })
        answer('approve')
        const turn = turnLock.acquireShared(a.id, 'turn')
        try {
          const [bytes] = await py(reader, scripts, env, [['bytes', slot]])
          expect(bytes).toEqual(['ok', b64])
          expect(readdirSync(p.broker!.scratch)).toEqual([])
          const [path] = await py(reader, scripts, env, [['path', A.id]])
          expect(path[0]).toBe('ok')
          expect(String(path[1])).toMatch(new RegExp(`^${p.broker!.scratch}/\\d+/${A.id}/client\\.pem$`))
          expect(path.slice(2)).toEqual(['0o600', '0o700', b64])
          // The reader's own exit removed the file, its <id>/ and <pid>/ folders.
          expect(readdirSync(p.broker!.scratch)).toEqual([])
          noFiles(a)
          const [kept] = await py(reader, scripts, env, [['path', A.id], ['exit_now']])
          expect(statSync(String(kept[1])).isFile()).toBe(true)
          // Scratch unset; the entry without its inline file; scratch removed (a lock): locked.
          const { CINNA_SLOTS_SCRATCH: _n, CINNA_CREDENTIALS_SCRATCH: _s, ...unset } = env
          const [noScratch] = await py(reader, scripts, unset, [['path', A.id]])
          expect(noScratch).toEqual(['error', 'CINNA_SLOTS_SCRATCH (or CINNA_CREDENTIALS_SCRATCH) is not set, so no secret file can be written for a locked agent. Update Cinna Desktop.'])
          const out = await py(reader, scripts, env, [['bytes', A.id], ['strip_inline'], ['path', A.id], ['bytes', A.id]])
          expect(out.slice(2)).toEqual([['error', `credential '${A.id}' has no secret file.`], ['error', `credential '${A.id}' has no secret file.`]])
          const gone = await py(reader, scripts, env, [['bytes', A.id], ['rmscratch'], ['path', A.id]])
          expect(gone[2]).toEqual(['locked', `credential '${A.id}' locked: Cinna locked them again before the secret file was written.`])
        } finally { turn.release() }
      })
    })
  }

  it('fork: the slot (Service URI) is matched before a record named like it, as the contract and Core’s reader order them', async () => {
    const { a, A, scripts } = await filesAgent()
    // A record whose own name is the slot A serves: the slot still decides.
    const D = await localFile('vendor', 'decoy.pem', Buffer.from('decoy-bytes'))
    const B = (await service.list()).find(r => r.name === 'Other')!
    await service.setAttachments(a.id, 'local', [A.id, B.id, D.id]); await settle(a.id)
    const env = engineCredentialEnv({}, { ...(await prepare(a.id)), skillRuntime: false })
    const [bySlot, byName] = await py('fork', scripts, env, [['bytes', 'vendor'], ['bytes', 'decoy.pem']])
    expect(bySlot).toEqual(['ok', b64])
    expect(byName).toEqual(['ok', Buffer.from('decoy-bytes').toString('base64')])
  })
})
function realDir(path: string): string { return execFileSync('python3', ['-I', '-c', 'import os,sys; print(os.path.realpath(sys.argv[1]))', path], { encoding: 'utf8' }).trim() }
