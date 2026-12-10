import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServiceCredentialRow } from '../../db/serviceCredentials'

/**
 * Credentials Lock round 2, R3 for values: the Protected values list, Replace, Reveal (behind
 * the E2E fake presence), Remove, the notice's Dismiss and the lock-on preview, as
 * `credentialsLockApi` answers them. Mocks as `autoProtect.test.ts`.
 */
const world = vi.hoisted(() => ({ home: '', agents: [] as any[], rows: new Map<string, any>() }))
vi.mock('../../host/runtimeHost', async () => {
  const { createFakePresence } = await import('../../host/desktop/credlockFakePresence')
  return { runtimeHost: { getPath: () => world.home, shell: { openExternal: async () => {} }, keystore: {
    isEncryptionAvailable: () => true,
    isSecureStorageAvailable: () => true,
    encryptString: async (s: string) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0x93)),
    decryptString: async (b: Buffer) => Buffer.from([...b].map(v => v ^ 0x93)).toString()
  }, get presence() { return createFakePresence(() => world.home, {}) } } }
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
import { credentialsLockApi } from './credentialsLockApi'
import { credentialsSealing, SealedRecordError } from './sealing'
import { credentialsLockService } from './credentialsLockService'
import { autoProtect, autoProtectTiming } from './autoProtect'
import { serviceCredentialService as service } from '../serviceCredentials/service'
import { desktopStateService } from '../localAgents/desktopStateService'
import { turnLock } from '../localAgents/turnLock'
import { credentialStates } from '../localAgents/agentFolderText'
import { readManifest, manifestPath } from '../../kit/manifestIo'
import { resetVaultAgentsForTest } from '../../vault/isVaultAgent'
import { publishEvent } from '../../host/events'
import { CREDENTIALS_LOCK_CHANGED } from '../../../shared/credentialsLock'

const U = '__default__'
const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
const answer = (value: 'approve' | 'deny') => writeFileSync(join(world.home, 'credlock-fake.json'), JSON.stringify({ answer: value }))
const prompts = (): { reason: string }[] => { const p = join(world.home, 'credlock-fake-prompts.jsonl'); return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] }

beforeEach(async () => {
  world.home = mkdtempSync(join(tmpdir(), 'cinna-protected-')); world.rows.clear(); world.agents = []
  resetVaultAgentsForTest([])
  service.installUnlockCheck(() => false)
  await service.activate(U)
  vi.mocked(publishEvent).mockClear(); lockWrote.mockClear()
})
afterEach(async () => {
  autoProtect.stop()
  vi.restoreAllMocks(); service.retire(); world.agents = []; turnLock.releaseAll(); credentialsLockService.reset(); await service.closeTokenServer(); await sleep()
  resetVaultAgentsForTest(); rmSync(world.home, { recursive: true, force: true })
})

function addKitAgent(slug = 'kit', lock = true, env?: string) {
  const path = join(world.home, slug); mkdirSync(join(path, 'credentials'), { recursive: true })
  mkdirSync(join(path, 'scripts')); copyFileSync(join(process.cwd(), 'resources/cinna-agent-kit/templates/agent/scripts/cinna_credentials.py'), join(path, 'scripts', 'cinna_credentials.py'))
  writeFileSync(join(path, 'cinna-agent.json'), JSON.stringify({ name: 'Ledger', credentials: [
    { name: 'Vendor API', type: 'api_token' },
    { name: 'Work mail', type: 'email_imap', env_prefix: 'MAIL_', service_uri: 'work-mail' }
  ] }))
  if (env !== undefined) writeFileSync(join(path, 'credentials', '.env'), env)
  const a: any = { id: `folder:${slug}`, kind: 'kit', path, name: 'Ledger', skills: [] }
  // As the scanner judges the slots: by the attached records.
  Object.defineProperty(a, 'credentials', { enumerable: true, get: () => credentialStates(readManifest(manifestPath(path)), new Set(), service.metadataForPath(path)) })
  world.agents.push(a)
  if (lock) desktopStateService.setCredentialsLock(path, { lockAfterMs: 300_000 })
  return a as { id: string; kind: string; path: string }
}
const attached = (a: { path: string }) => (desktopStateService.read(a.path, 'kit').serviceCredentials?.local ?? []).map(v => v.ref)
async function settle(a: { id: string }) { await sleep(); for (let i = 0; i < 200 && turnLock.isLocked(a.id); i++) await sleep(10) }
async function protectedMail(a: { id: string }) {
  const own = await service.save({ name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', values: { host: 'imap.example.com', port: 993, login: 'me', password: 'pw-secret-1' } })
  await service.setAttachments(a.id, 'local', [...attached(a as never), own.id]); await settle(a)
  return own
}

describe('Protected values', () => {
  it('lists the agent’s local records with their slot and field names, never a value', async () => {
    const a = addKitAgent()
    const own = await protectedMail(a)
    const listed = credentialsLockApi.protectedList(U, a.id)
    expect(listed).toEqual({ ok: true, rows: [{ ref: own.id, source: 'local', kind: 'value', slot: 'Work mail', name: 'Work mail', type: 'email_imap', serviceUri: 'work-mail', protectedAt: expect.any(Number),
      fields: ['host', 'port', 'login', 'password', 'is_ssl'], secretFields: ['password'] }] })
    expect(JSON.stringify(listed)).not.toMatch(/pw-secret|imap\.example/)
    expect(credentialsLockApi.protectedList(U, 'folder:missing')).toEqual({ ok: false, code: 'not_found' })
    resetVaultAgentsForTest(['vault:x'])
    expect(credentialsLockApi.protectedList(U, 'vault:x')).toEqual({ ok: false, code: 'vault_agent' })
  })

  it('lists a cloud record the agent attaches as cloud, without a time or fields, and refuses every action on it', async () => {
    const a = addKitAgent()
    const own = await protectedMail(a)
    const real = service.attachments.bind(service)
    const cloudDto = { id: 'row-cloud-1', origin: 'cloud' as const, cloudId: 'cloud-1', name: 'Vendor API', type: 'api_token', serviceUri: null, notes: null, status: 'active',
      isPlaceholder: false, relation: 'shared' as const, ownerEmail: 'boss@example.com', localUseAllowed: true, revision: '1', hasValues: true, expiresAt: null,
      keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null }
    const keyDto = { ...cloudDto, id: 'row-cloud-2', cloudId: 'cloud-2', name: 'gcp-key', type: 'file', relation: 'owned' as const, ownerEmail: null,
      file: { filename: 'gcp.json', size: 120, sha256: 'ab'.repeat(32), mimeType: 'application/json', text: true } }
    vi.spyOn(service, 'attachments').mockImplementation((id: string) => [...real(id),
      { ref: 'cloud-1', origin: 'cloud', group: 'acct', groupLabel: 'Team', credential: cloudDto, state: 'ready', serverUrl: 'https://core.example', account: { name: 'Me', email: 'me@example.com' } },
      { ref: 'cloud-2', origin: 'cloud', group: 'acct', groupLabel: 'Team', credential: keyDto, state: 'expired', serverUrl: 'https://core.example', account: { name: 'Me', email: 'me@example.com' } },
      // An account that cannot supply its record now resolves to none: not listed.
      { ref: 'cloud-3', origin: 'cloud', group: 'gone', groupLabel: 'Signed-out account', credential: null, state: 'account_unavailable', serverUrl: null, account: null }
    ])
    const listed = credentialsLockApi.protectedList(U, a.id)
    expect(listed.ok && listed.rows.map(r => [r.ref, r.source])).toEqual([[own.id, 'local'], ['cloud-1', 'cloud'], ['cloud-2', 'cloud']])
    expect(listed.ok && listed.rows[1]).toEqual({ ref: 'cloud-1', source: 'cloud', kind: 'value', slot: null, name: 'Vendor API', type: 'api_token', serviceUri: null, protectedAt: null,
      fields: [], secretFields: [], cloud: { account: 'Team', relation: 'shared', ownerEmail: 'boss@example.com', state: 'ready' } })
    expect(listed.ok && listed.rows[2]).toMatchObject({ kind: 'file', file: { filename: 'gcp.json', size: 120, sha256: 'ab'.repeat(32), mimeType: 'application/json', text: true }, cloud: { relation: 'owned', state: 'expired' } })
    // Main refuses every action on a cloud ref: there is no local protected record by it.
    answer('approve')
    expect(await credentialsLockApi.reveal(U, a.id, 'cloud-1')).toEqual({ ok: false, code: 'not_found' })
    expect(await credentialsLockApi.replace(U, a.id, 'cloud-1', { token: 'x' })).toEqual({ ok: false, code: 'not_found' })
    expect(await credentialsLockApi.remove(U, a.id, 'cloud-1')).toEqual({ ok: false, code: 'not_found' })
    expect(await credentialsLockApi.saveCopy(U, a.id, 'cloud-2')).toEqual({ ok: false, code: 'not_found' })
    expect(await credentialsLockApi.replaceFile(U, a.id, 'cloud-2')).toEqual({ ok: false, code: 'not_found' })
    expect(prompts()).toHaveLength(0)
  })

  it('Reveal asks for presence first: approved, the fields as text; denied, nothing', async () => {
    const a = addKitAgent()
    const own = await protectedMail(a)
    answer('deny')
    expect(await credentialsLockApi.reveal(U, a.id, own.id)).toEqual({ ok: false, code: 'denied' })
    answer('approve')
    expect(await credentialsLockApi.reveal(U, a.id, own.id)).toEqual({ ok: true, kind: 'values', values: { host: 'imap.example.com', port: '993', login: 'me', password: 'pw-secret-1' } })
    expect(prompts()).toHaveLength(2)
    expect(prompts()[0].reason).toBe('Show Work mail for Ledger')
    // A record the agent does not have is not revealed, and no prompt is raised for it.
    expect(await credentialsLockApi.reveal(U, a.id, 'other')).toEqual({ ok: false, code: 'not_found' })
    expect(prompts()).toHaveLength(2)
  })

  it('Replace merges over the stored fields, must stay complete, and takes only the type’s fields', async () => {
    const a = addKitAgent()
    const own = await protectedMail(a)
    expect(await credentialsLockApi.replace(U, a.id, own.id, { password: 'pw-new' })).toEqual({ ok: true })
    expect(await service.localFields(own.id)).toEqual({ host: 'imap.example.com', port: 993, login: 'me', password: 'pw-new' })
    expect(prompts()).toHaveLength(0)
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(CREDENTIALS_LOCK_CHANGED, { agentId: a.id })
    // The agent list and its readiness are re-read at once (the composer's credentials row).
    expect(lockWrote).toHaveBeenCalledTimes(1)
    expect(lockWrote).toHaveBeenCalledWith(U, a.id)
    for (const values of [{}, null, ['x'], { password: '' }, { password: 7 }, { nope: 'x' }, { password: 'a\0b' }]) {
      expect(await credentialsLockApi.replace(U, a.id, own.id, values)).toMatchObject({ ok: false, code: 'invalid_input' })
    }
    expect(await credentialsLockApi.replace(U, a.id, 'other', { password: 'x' })).toEqual({ ok: false, code: 'not_found' })
    expect(await service.localFields(own.id)).toEqual({ host: 'imap.example.com', port: 993, login: 'me', password: 'pw-new' })
  })

  it('Replace of an api_token keeps its header shape', async () => {
    const a = addKitAgent()
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'old', api_token_type: 'custom', api_token_template: 'X-Key: {TOKEN}' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'new-token' })).toEqual({ ok: true })
    expect(await service.localFields(own.id)).toEqual({ api_token: 'new-token', api_token_type: 'custom', api_token_template: 'X-Key: {TOKEN}' })
  })

  it('an api_token’s params are flat fields: listed as params.<key> (secret ones protected), Replace merges them, Reveal shows them', async () => {
    const a = addKitAgent()
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'old-token', api_token_type: 'basic', basic_username: '{param.email}',
      params: [{ key: 'email', value: 'me@org.com', secret: false }, { key: 'pin', value: 'pin-secret-1', secret: true }], declared_fields: [{ key: 'email' }] } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    const listed = credentialsLockApi.protectedList(U, a.id)
    expect(listed.ok && listed.rows[0]).toMatchObject({ fields: ['api_token', 'api_token_type', 'api_token_template', 'basic_username', 'query_param_name', 'params.email', 'params.pin'], secretFields: ['api_token', 'params.pin'] })
    expect(JSON.stringify(listed)).not.toMatch(/pin-secret|me@org|old-token/)
    expect(await credentialsLockApi.replace(U, a.id, own.id, { 'params.pin': 'pin-secret-2' })).toEqual({ ok: true })
    expect(await service.localFields(own.id)).toEqual({ api_token: 'old-token', api_token_type: 'basic', basic_username: '{param.email}',
      params: [{ key: 'email', value: 'me@org.com', secret: false }, { key: 'pin', value: 'pin-secret-2', secret: true }], declared_fields: [{ key: 'email', label: 'email', required: true, secret: false }] })
    // A param the record does not have is not a field of it; a scheme core refuses is not complete.
    expect(await credentialsLockApi.replace(U, a.id, own.id, { 'params.other': 'x' })).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token_type: 'query' })).toMatchObject({ ok: false, code: 'invalid_input' })
    answer('approve')
    expect(await credentialsLockApi.reveal(U, a.id, own.id)).toEqual({ ok: true, kind: 'values', values: { api_token: 'old-token', api_token_type: 'basic', basic_username: '{param.email}', 'params.email': 'me@org.com', 'params.pin': 'pin-secret-2' } })
  })

  it('lists a declared param’s label with the row, and none for a free-form one', async () => {
    const a = addKitAgent()
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 't', params: [{ key: 'email', value: 'e', secret: false }, { key: 'free', value: 'f', secret: false }], declared_fields: [{ key: 'email', label: 'Account email' }] } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    const listed = credentialsLockApi.protectedList(U, a.id)
    expect(listed.ok && listed.rows[0].fieldLabels).toEqual({ 'params.email': 'Account email' })
  })

  it('a sealed api_token: Replace needs re-entry only of params that held a value (filled), older metadata counting as filled', async () => {
    const a = addKitAgent()
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'old-token', params: [{ key: 'note', value: '', secret: false }] } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    expect(JSON.parse(world.rows.get(own.id)!.metadata).apiToken.params).toEqual([{ key: 'note', secret: false, filled: false }])
    const real = service.localFields.bind(service)
    const seal = vi.spyOn(service, 'localFields').mockRejectedValue(new SealedRecordError())
    try {
      expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'new-token' })).toEqual({ ok: true })
      seal.mockRestore()
      expect(await real(own.id)).toEqual({ api_token: 'new-token', params: [{ key: 'note', value: '', secret: false }] })
      // Metadata saved before the bit existed: the blank param counts as lost, so the record must be unlocked first.
      const row = world.rows.get(own.id)!
      const meta = JSON.parse(row.metadata); delete meta.apiToken.params[0].filled; row.metadata = JSON.stringify(meta)
      vi.spyOn(service, 'localFields').mockRejectedValue(new SealedRecordError())
      expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'newer-token' })).toMatchObject({ ok: false, code: 'record_sealed' })
    } finally { vi.mocked(service.localFields).mockRestore?.() }
  })

  it('a sealed non-bearer api_token: a Replace naming no scheme is refused, not saved as bearer', async () => {
    const a = addKitAgent()
    const own = await service.save({ name: 'Vendor API', type: 'api_token', values: { api_token: 'old-token', api_token_type: 'custom', api_token_template: 'X {token}' } })
    await service.setAttachments(a.id, 'local', [own.id]); await settle(a)
    const seal = vi.spyOn(service, 'localFields').mockRejectedValue(new SealedRecordError())
    try {
      expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'new-token' })).toMatchObject({ ok: false, code: 'record_sealed' })
      // Sealed by another build: no unlock here opens it, so the answer is to enter every field.
      const other = vi.spyOn(credentialsSealing, 'stateNow').mockReturnValue('other-build')
      try {
        expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'new-token' })).toMatchObject({ ok: false, code: 'invalid_input', message: expect.stringContaining('sealed by another build') })
      } finally { other.mockRestore() }
      // Metadata from before 1.39.0 has no shape: the scheme is unknown, so a token-only Replace is refused too.
      const row = world.rows.get(own.id)!
      const meta = JSON.parse(row.metadata); delete meta.apiToken; row.metadata = JSON.stringify(meta)
      expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'new-token' })).toMatchObject({ ok: false, code: 'record_sealed' })
      // Naming the scheme makes the Replace whole on its own.
      expect(await credentialsLockApi.replace(U, a.id, own.id, { api_token: 'new-token', api_token_type: 'custom', api_token_template: 'X {token}' })).toEqual({ ok: true })
    } finally { seal.mockRestore() }
  })

  it('Remove detaches; the record goes only when no other agent attaches it', async () => {
    const a = addKitAgent('one'), b = addKitAgent('two')
    const own = await protectedMail(a)
    await service.setAttachments(b.id, 'local', [own.id]); await settle(b)
    expect(await credentialsLockApi.remove(U, a.id, own.id)).toEqual({ ok: true })
    expect(attached(a)).toEqual([])
    expect(world.rows.has(own.id)).toBe(true)
    expect(lockWrote).toHaveBeenCalledWith(U, a.id)
    expect(await credentialsLockApi.remove(U, b.id, own.id)).toEqual({ ok: true })
    expect(attached(b)).toEqual([])
    expect(world.rows.has(own.id)).toBe(false)
    expect(await credentialsLockApi.remove(U, b.id, own.id)).toEqual({ ok: false, code: 'not_found' })
  })

  it('Replace and Remove answer not_enabled with the agent’s lock off, changing nothing', async () => {
    const a = addKitAgent('kit', false)
    const own = await protectedMail(a)
    expect(await credentialsLockApi.replace(U, a.id, own.id, { password: 'pw-new' })).toEqual({ ok: false, code: 'not_enabled' })
    expect(await credentialsLockApi.remove(U, a.id, own.id)).toEqual({ ok: false, code: 'not_enabled' })
    expect(await service.localFields(own.id)).toEqual({ host: 'imap.example.com', port: 993, login: 'me', password: 'pw-secret-1' })
    expect(attached(a)).toEqual([own.id])
    expect(lockWrote).not.toHaveBeenCalled()
  })

  it('Remove runs beside a running turn', async () => {
    const a = addKitAgent()
    const own = await protectedMail(a)
    const turn = turnLock.acquireShared(a.id, 'turn')
    try { expect(await credentialsLockApi.remove(U, a.id, own.id)).toEqual({ ok: true }) } finally { turn.release() }
    expect(world.rows.has(own.id)).toBe(false)
  })

  it('the lock-on preview names what would move, with the lock off; Dismiss takes only the current notice', async () => {
    const a = addKitAgent('kit', false, 'VENDOR_API_API_TOKEN=tok-secret\nSTRAY=1\nMAIL_HOST=x\n')
    expect(await credentialsLockApi.lockOnPreview(U, a.id)).toEqual({ ok: true, values: { names: ['VENDOR_API_API_TOKEN'] }, files: { names: [] } })
    expect((await credentialsLockApi.status(U, a.id))).toMatchObject({ enabled: false, outside: [], protectedNotice: null })
    // Turned on, the same names move.
    desktopStateService.setCredentialsLock(a.path, { lockAfterMs: 300_000 })
    autoProtectTiming.stableMs = 30
    autoProtect.start({ onCredentialsDirChanged: () => () => {} })
    autoProtect.schedule(a.id)
    for (let i = 0; i < 200 && !autoProtect.notice(a.id); i++) await sleep(10)
    const notice = (await credentialsLockApi.status(U, a.id)).protectedNotice!
    expect(notice.names).toEqual(['VENDOR_API_API_TOKEN'])
    expect(credentialsLockApi.dismissProtected(U, a.id, 'not-it')).toEqual({ ok: false, code: 'not_found' })
    expect(credentialsLockApi.dismissProtected(U, a.id, notice.id)).toEqual({ ok: true })
    expect((await credentialsLockApi.status(U, a.id)).protectedNotice).toBeNull()
    expect(await credentialsLockApi.lockOnPreview(U, a.id)).toEqual({ ok: true, values: { names: [] }, files: { names: [] } })
  })
})
