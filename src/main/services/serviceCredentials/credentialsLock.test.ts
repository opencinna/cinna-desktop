import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'
const world = vi.hoisted(() => ({ user: '__default__', home: '', agents: [] as any[], rows: new Map<string, any>(), metadata: [] as any[], users: new Map<string, any>(),
  fetch: vi.fn(), list: vi.fn(), accessToken: vi.fn(), holdMs: undefined as number | undefined, brokerCalls: 0, google: { token: 'ya29.google-token-AAA111', expires: 0 } }))
vi.mock('../../host/runtimeHost', async () => {
  const { createFakePresence } = await import('../../host/desktop/credlockFakePresence')
  return { runtimeHost: { getPath: () => world.home, shell: { openExternal: async () => {} }, keystore: {
    isEncryptionAvailable: () => true,
    isSecureStorageAvailable: () => true,
    encryptString: async (s: string) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0x93)),
    decryptString: async (b: Buffer) => Buffer.from([...b].map(v => v ^ 0x93)).toString()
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
vi.mock('../../db/serviceCredentials', () => ({ credentialDto: (r: ServiceCredentialRow) => { const { keyStub: _stub, ...m } = JSON.parse(r.metadata); return { ...m, keyStatus: m.keyStatus ?? null, agentApi: m.agentApi ?? null, keyBlocked: m.keyBlocked ?? null, oauthStatus: m.oauthStatus ?? null, grantedUserEmail: m.grantedUserEmail ?? null, id: r.id, origin: r.origin, cloudId: r.cloud_id, hasValues: !!r.payload_enc, expiresAt: r.expires_at } }, serviceCredentialRepo: {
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
import { credentialsLockService } from '../credentialsLock/credentialsLockService'
import { agentCredentialKey } from './files'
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
  world.home = mkdtempSync(join(tmpdir(), 'cinna-credlock-svc-')); world.user = '__default__'; world.rows.clear(); world.agents = []; world.metadata = []; world.users.clear(); world.holdMs = undefined; world.brokerCalls = 0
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
  // A kit agent carries the bundled helper (1.29.0, broker-aware); `skills` marks it kit.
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
    await expect(prepare(a.id)).rejects.toThrow(/Update credential helper/)
    noFiles(a)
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
      expect(body.credentials).toEqual([expect.objectContaining({ name: 'Vendor API', service_uri: 'api', credential_data: { http_header_name: 'Authorization', http_header_value: 'Bearer local-fixture-secret-123', service_uri: 'api' } })])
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

/**
 * Both Python readers — the desktop fork (`core.cinna_api.credentials`) and the kit's
 * `scripts/cinna_credentials.py` — against the real token server and broker route,
 * with a locked agent and the desktop's fake presence. One process per call; `ops`
 * run in order inside it, so the cache and a change of answer are seen from one process.
 */
describe.skipIf(!hasPython)('both readers against the broker', () => {
  type Op = ['read', string] | ['sa', string] | ['answer', 'approve' | 'deny' | 'hang'] | ['exit_now'] | ['rmscratch']
  const script = (scripts: string) => `
import json, os, sys
reader, home, ops = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
if reader == 'kit':
    sys.path.insert(0, ${JSON.stringify(scripts)})
    from cinna_credentials import require_slot, service_account_file_path, CredentialLocked, CredentialError
    read = lambda slot: require_slot(slot)['http_header_value']
    sa = service_account_file_path
else:
    sys.path.insert(0, ${JSON.stringify(fork)})
    from core.cinna_api import credentials, CredentialLocked, CredentialMissing as CredentialError
    read = lambda slot: credentials.require_slot(slot)['credential_data']['http_header_value']
    sa = credentials.service_account_file_path
out = []
for op in ops:
    try:
        if op[0] == 'read': out.append(['ok', read(op[1])])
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
          // raises CredentialLocked and never makes the directory again. The kit reader (core's,
          // not edited here) still recreates it.
          answer('approve')
          const again = await py(reader, join(a.path, 'scripts'), env, [['read', 'gcp-nope'], ['sa', 'gcp'], ['rmscratch'], ['sa', 'gcp']])
          if (reader === 'fork') {
            expect(again[3]).toEqual(['locked', "credential 'gcp' locked: Cinna locked them again before the key file was written."])
            expect(existsSync(p.broker!.scratch)).toBe(false)
          } else expect(again[3][0]).toBe('ok')
        } finally { turn.release() }
      })
    })
  }
})
