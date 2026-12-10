import { createLogger } from '../../logger/logger'
import { markAllRootsDirty } from '../localAgents/scannerService'
import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { runtimeHost } from '../../host/runtimeHost'
import { publishEvent } from '../../host/events'
import { getProfileScopeUserId } from '../../auth/scope'
import { getStoredCinnaSubject } from '../../auth/cinna-tokens'
import { userRepo } from '../../db/users'
import { credentialAccountRepo, credentialRefRepo, type CredentialAccountRecord, type CredentialRefRecord } from '../../db/credentialAccounts'
import { unavailableReason as accountReason } from './accountAvailability'
import { credentialDto, serviceCredentialRepo as repo, type ServiceCredentialRow } from '../../db/serviceCredentials'
import { envSlotFilled } from '../localAgents/agentFolderText'
import { localAgentService } from '../localAgents/localAgentService'
import { desktopStateService } from '../localAgents/desktopStateService'
import { CREDENTIALS_PROTECT_OWNER, turnLock } from '../localAgents/turnLock'
import { createLocalScheduleScheduler } from '../localScheduleScheduler'
import { rememberCredentialSecrets } from '../../security/serviceCredentialRedaction'
import { checkCredentialPaths, collectOrphanBareCredentials, compareGeneration, removeCredentials, renderBrokerFiles, renderFiles, sameBytes, writeCredentials, type GeneratedBytes } from './files'
import { credentialsLockService, credentialsScratchDir, type CredentialsLockAgent } from '../credentialsLock/credentialsLockService'
import { credentialsSealing, SealedRecordError } from '../credentialsLock/sealing'
import { credentialHelper } from './helper'
import type { CredentialsLockSetting } from '../../../shared/credentialsLock'
import { serviceCredentialCloud } from './cloud'
import { createCredentialTokenServer, type CredentialTokenAnswer, type CredentialTokenRequest, type TokenServerRoute } from './tokenServer'
import type { CinnaSendResult } from '../cinna-http'
import { apiTokenShape, listedFileFacts, localBundle, omittedSchemeInput, localFieldsOf, secretFileInfo, secretFileOf, secretFilesOverTotal, secretFilesTotalRefusal, validateLocal, withStoredDeclaredFields, withStoredSchemeInput } from './transforms'
import { autoMatch, isDeadKey, slotCandidates, type SlotSpec } from './slotMatch'
import { collectSkillSlots, judgeSkillSlot, ownSlotFor, skillSlotSpec, slotClaimed, type SkillSlot } from './skillSlots'
import { AGENT_API_KEY_PAUSED_STATUSES, NO_MATCHING_OAUTH_APP, SERVICE_CREDENTIALS_CHANGED, OAUTH_APP_TYPE, type SlotOAuthAppsDto, isGoogleOAuthType, isOAuthAuthorizableType, type OAuthAppDto, type OAuthConnectFlow, type OAuthCredentialStatus, type SlotOAuthAction, type AutoAttachedCredential, type CredentialSetupDto, type CredentialSetupOption, type CredentialSetupSkillSlot, type CredentialSetupSlot, type SkillProvisionOutcome, type UnavailableCredentialAccount, type SkillProvisionSlot, type ServiceCredentialAttachOptions, type ServiceCredentialAttachments, type ServiceCredentialAttachmentRef, type ServiceCredentialAttachmentDto, type ServiceCredentialBundle, type ServiceCredentialDto, type ServiceCredentialEntry, type ServiceCredentialInput } from '../../../shared/serviceCredentials'
import { ACCOUNT_UNAVAILABLE, missingCredentialSlots, type LocalAgentCredentialState, type LocalAgentDto } from '../../../shared/localAgents'
import { refuseVaultAgent } from '../../vault/isVaultAgent'
import { pluginPinsOf } from '../pluginSkills'
import { pluginsOffFor } from '../../db/agentAddonOff'

const LOCAL = '__default__', SHARED_TTL = 7 * 86400_000
const CHANGED_ERROR = 'The account changed. Start the turn again.'
/**
 * One eligible Cinna account. Delivery does not depend on the current profile:
 * every eligible account contributes its attachments. Retiring an account bumps
 * its epoch and aborts its requests, so no awaited response can write for it.
 */
interface Account {
  key: string; userId: string; origin: string; label: string; detail: string
  /** The profile's server URL as stored, for links to the account's Core pages. */
  serverUrl: string
  /** How the account is named on screen: the Cinna full name, and the email it signs in with. */
  name: string; email: string
  epoch: number; abort: AbortController; syncError: string | null; lastSync: number | null
  /** When a sync of this account last started (poll, manual or turn start), successful or not. */
  lastAttempt: number | null
  synthetic: ServiceCredentialEntry[]
  /** Polls every minute while an attached issued key is active or paused (a rotation must land inside Core's 5-minute overlap). */
  fast: boolean
  flight: { global: number; epoch: number; promise: Promise<void>; again: boolean } | null
  scheduler: ReturnType<typeof createLocalScheduleScheduler>
}
type AccountInfo = Pick<Account, 'key' | 'userId' | 'origin' | 'label' | 'detail' | 'serverUrl' | 'name' | 'email'>
/** Global epoch/abort cover only suspend and shutdown; accounts carry their own. */
let epoch = 0, suspended = false, currentUser = LOCAL, started = false
let lifecycleAbort = new AbortController()
let cleanupError: string | null = null
const accounts = new Map<string, Account>()
/** Profiles signed out in this app session stay ineligible until activated again. */
const signedOut = new Set<string>()
let unlocked: (userId: string) => boolean = () => false
/** The profile whose GitHub commit identity an agent's git gets, installed by the hub (null: none). */
let githubIdentityProfile: (agentId: string) => Promise<string | null> = async () => null
/** Writes a kit agent's plugin repositories file for a profile (`pluginNeeds/reposFile.ts`, installed by the hub): its path, or null. */
let pluginRepos: (agent: { id: string; path: string }, profile: string | null) => Promise<string | null> = async () => null
/**
 * The account key each Cinna profile's stored token derived to at the last refresh (null: none),
 * eligible or not, so an unavailable account can be told from one whose identity is gone.
 */
const identities = new Map<string, string | null>()
/** {@link credentialAccountRepo}, read once and kept current as keys are derived. */
let recorded: Map<string, CredentialAccountRecord> | null = null
/** {@link credentialRefRepo}, read once and kept current as references are recorded and pruned. */
let refRecords: Map<string, Map<string, CredentialRefRecord>> | null = null
const logger = createLogger('service-credentials')
const pendingAgents = new Set<string>()
/**
 * What `provision-local` last answered this app session, per account and catalog skill revision
 * (`<account key>/<package uuid>/<revision>`). Only shown in Finish setup; never decides anything.
 */
const provisioned = new Map<string, SkillProvisionSlot[]>()
const PROVISION_OUTCOMES: readonly SkillProvisionOutcome[] = ['shared', 'already_shared', 'user_provides', 'not_shareable', 'not_allowed_locally']
const emptyAttachments = (): ServiceCredentialAttachments => ({ local: [], accounts: {} })
function secure(): void { if (!runtimeHost.keystore.isSecureStorageAvailable()) throw new Error('Secure storage is unavailable. Unlock the system keychain before using credentials.') }
/**
 * A row's payload as written: keystore-encrypted, and (Credentials Lock Phase 2) sealed to the
 * lock key inside that when `seal`. A sealed write carries the bundle's fingerprint, so the
 * generation stays computable while it cannot be opened. An unsealed payload that did not
 * change keeps its old bytes (callers compare them to see a write in between).
 */
async function pack(rowId: string, bundle: unknown, previous: Pick<ServiceCredentialRow, 'payload_enc' | 'sealed'> | null | undefined, seal: boolean): Promise<{ payload_enc: Buffer; sealed: number; fingerprint: string | null }> {
  secure(); const bytes = JSON.stringify(bundle)
  if (seal) {
    const fingerprint = JSON.stringify(await shapeOf(bundle as ServiceCredentialBundle))
    return { payload_enc: await runtimeHost.keystore.encryptString(credentialsSealing.seal(bytes, rowId)), sealed: 1, fingerprint }
  }
  if (previous?.payload_enc && previous.sealed !== 1 && await runtimeHost.keystore.decryptString(previous.payload_enc) === bytes) return { payload_enc: previous.payload_enc, sealed: 0, fingerprint: null }
  return { payload_enc: await runtimeHost.keystore.encryptString(bytes), sealed: 0, fingerprint: null }
}
const UNDECRYPTABLE = 'Stored credential values could not be decrypted. Replace the local values or sync again.'
/** @throws SealedRecordError for a sealed row while the lock key is not in memory. */
async function decrypt(row: ServiceCredentialRow): Promise<ServiceCredentialBundle | null> {
  if (!row.payload_enc) return null
  secure()
  let text: string
  try { text = await runtimeHost.keystore.decryptString(row.payload_enc) }
  catch { throw new Error(UNDECRYPTABLE) }
  if (credentialsSealing.isSealed(text)) {
    if (!credentialsSealing.holdsKey()) throw new SealedRecordError()
    try { text = credentialsSealing.open(text, row.id) }
    catch (error) { if (error instanceof SealedRecordError) throw error; throw new Error('A sealed credential could not be opened with this install\u2019s lock key. Replace the local values or sync again.') }
  }
  let bundle: ServiceCredentialBundle
  try { bundle = JSON.parse(text) as ServiceCredentialBundle }
  catch { throw new Error(UNDECRYPTABLE) }
  rememberCredentialSecrets(bundle)
  return bundle
}
/**
 * A bundle as the generation sees it: the entry's non-secret shape (what the effective set is
 * chosen by) and a keyed MAC of the bundle with a Google record's token fields and revision
 * stripped — a renewal alone must not change the generation and respawn the engine. Stored with
 * a sealed row; computed from the bundle for any other.
 */
interface BundleShape { v: 1; id: string; type: string; serviceUri: string | null; name: string; filled: boolean; mac: string }
function stripTokens(b: ServiceCredentialBundle): ServiceCredentialBundle {
  if (!isOAuthAuthorizableType(b.entry.type) || b.entry.unavailable_reason) return b
  const { access_token: _token, expires_at: _expiry, token_type: _kind, ...data } = b.entry.credential_data
  return { ...b, revision: '', entry: { ...b.entry, credential_data: data } }
}
async function shapeOf(b: ServiceCredentialBundle): Promise<BundleShape> {
  return { v: 1, id: b.entry.id, type: b.entry.type, serviceUri: b.entry.service_uri ?? null, name: b.entry.name,
    filled: b.entry.is_placeholder === false && !b.entry.unavailable_reason, mac: await credentialsSealing.fingerprint(JSON.stringify(stripTokens(b))) }
}
function storedShape(row: ServiceCredentialRow): BundleShape | null {
  if (!row.fingerprint) return null
  try {
    const shape = JSON.parse(row.fingerprint) as Partial<BundleShape>
    return shape.v === 1 && typeof shape.id === 'string' && typeof shape.type === 'string' && typeof shape.name === 'string' && typeof shape.mac === 'string' && typeof shape.filled === 'boolean'
      ? { v: 1, id: shape.id, type: shape.type, serviceUri: typeof shape.serviceUri === 'string' ? shape.serviceUri : null, name: shape.name, filled: shape.filled, mac: shape.mac } : null
  } catch { return null }
}
/** A row's bundle and shape; a sealed row without the key in memory gives its stored shape and no bundle. */
async function openRow(row: ServiceCredentialRow): Promise<{ bundle: ServiceCredentialBundle | null; shape: BundleShape } | null> {
  if (row.sealed === 1 && !credentialsSealing.holdsKey()) {
    const shape = storedShape(row)
    return shape ? { bundle: null, shape } : null
  }
  let bundle: ServiceCredentialBundle | null
  try { bundle = await decrypt(row) }
  catch (error) {
    if (!(error instanceof SealedRecordError)) throw error
    const shape = storedShape(row)
    return shape ? { bundle: null, shape } : null
  }
  return bundle ? { bundle, shape: await shapeOf(bundle) } : null
}
/**
 * Cached metadata as stored. `keyStub` keeps an issued key's non-secret file fields (main only,
 * stripped from DTOs); `keyBlocked` marks a delivery Desktop refused to store (an insecure
 * `base_url`) until Core's revision changes, and reaches the renderer as the row's status.
 */
type StoredMetadata = Omit<ServiceCredentialDto, 'keyBlocked'> & { keyStub?: Record<string, string>; keyBlocked?: string | null
  /** `file` came from Core's listed `file_facts`, not a delivery (main-only, stripped from DTOs). */
  fileListed?: boolean }
function stored(row: ServiceCredentialRow): StoredMetadata { return JSON.parse(row.metadata) as StoredMetadata }
const KEY_STATUS = /^[a-z0-9_]{1,64}$/
/** Never `token`: only these fields survive into a token-less entry. */
const KEY_STUB_FIELDS = ['base_url', 'spec_url', 'label', 'producer_agent_id'] as const
const REFUSAL_STATUS: Record<string, string> = { key_revoked: 'revoked_by_issuer', key_expired: 'expired', key_paused: 'external_access_paused' }
const KEY_STATUS_WORDS: Record<string, string> = { revoked_by_issuer: 'revoked by issuer', producer_removed: 'producer removed', issuer_removed: 'issuer account removed',
  expired: 'expired', api_disabled: 'API turned off by producer', external_access_paused: 'external access paused' }
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const AUTO_ATTACH_RETRIES = 25, AUTO_ATTACH_RETRY_MS = 200
const FAST_POLL = 60_000, SLOW_POLL = 300_000, TURN_SYNC_AGE = 120_000, TURN_SYNC_BUDGET = 5_000
/**
 * `replyWaitMs`: how long the token endpoint waits for the calling agent's credentials.json write before
 * answering anyway (the per-path chain can be held by a turn's preparation; the write still lands later).
 * `unavailableRetryMs`: how long a sync pass leaves a Google record alone after Core answered
 * `token_unavailable` for it (transient), so polls do not spend Core's materialize budget on it. Tests shorten both.
 */
export const tokenTiming = { replyWaitMs: 2_000, unavailableRetryMs: 60_000 }
/** Row id → until when, and at which revision, a sync pass does not re-fetch it after `token_unavailable`. */
const tokenBackoff = new Map<string, { until: number; revision: string | null }>()
function backedOff(row: ServiceCredentialRow): boolean {
  const b = tokenBackoff.get(row.id)
  if (!b) return false
  if (b.until > Date.now() && b.revision === (stored(row).revision ?? null)) return true
  tokenBackoff.delete(row.id); return false
}
/** An issued key's list expiry in ms: epoch seconds, or an ISO-8601 string; anything else is no expiry. */
function expiresAt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value * 1000 : null
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}
function isKey(m: Pick<ServiceCredentialDto, 'type'>): boolean { return m.type === 'agent_api' }
/** Fail closed: only an `active` issued key delivers a token; every other (or unknown) status is unavailable. */
function keyUnavailable(m: Pick<ServiceCredentialDto, 'type' | 'keyStatus'>): boolean { return isKey(m) && m.keyStatus !== 'active' }
/** Unavailable by status, or because Desktop refused its last delivery. */
function rowKeyUnavailable(row: ServiceCredentialRow): boolean { const m = stored(row); return keyUnavailable(m) || (isKey(m) && !!m.keyBlocked) }
/** Revoked, removed, expired or unknown: no use attaching it. Paused keys recover by themselves. */
function keyTerminal(m: ServiceCredentialDto): boolean { return isDeadKey(m) }
/** An issued key that is active or paused: one worth polling for and syncing at turn start. */
function liveKey(row: ServiceCredentialRow): boolean { const m = credentialDto(row); return isKey(m) && !keyTerminal(m) }
const OAUTH_STATUSES: readonly OAuthCredentialStatus[] = ['pending_authorization', 'ready', 'reauth_required', 'app_disabled']
function isOAuth(m: Pick<ServiceCredentialDto, 'type'>): boolean { return isOAuthAuthorizableType(m.type) }
/** An `oauth2_app` delivery's display facts: its OAuth application's name and the signed-in user's name (never a token). */
function oauthAppFacts(data: Record<string, unknown> | null | undefined): Pick<ServiceCredentialDto, 'oauthAppName' | 'grantedUserName'> {
  const name = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim().slice(0, 255) : null
  return { oauthAppName: name(data?.oauth_app_name), grantedUserName: name(data?.granted_user_name) }
}
/** An `oauth2_app` record Core listed with no OAuth application (a placeholder, a draft): authorizing it has to name one. */
function appless(m: Pick<ServiceCredentialDto, 'type' | 'oauthAppId'>): boolean { return m.type === OAUTH_APP_TYPE && m.oauthAppId === null }
/** A Google record Core has not authorized (yet, or any more): no token is fetched for it and its entry is token-less. */
/**
 * A Google record Core holds but nobody has connected (a canceled or timed-out connect leaves one). Never offered
 * or auto-attached unless already attached: it would attach a broken credential, and Core hands the same pending
 * record back on the next New of that type.
 */
function pendingOAuth(m: Pick<ServiceCredentialDto, 'type' | 'oauthStatus'>): boolean { return isOAuth(m) && m.oauthStatus === 'pending_authorization' }
function oauthUnavailable(m: Pick<ServiceCredentialDto, 'type' | 'oauthStatus'>): boolean { return isOAuth(m) && m.oauthStatus !== 'ready' }
/**
 * A record that attaching would leave unready until someone fixes the record itself: values missing
 * (a placeholder, an incomplete record), a Google grant not ready, an issued key whose delivery was
 * refused. Never offered and never attached without asking. Values not fetched yet and an expired
 * share are fetched again on attach, and a paused key recovers by itself, so those still count.
 */
function unusableOnceAttached(m: ServiceCredentialDto): boolean {
  return m.isPlaceholder || m.status !== 'complete' || oauthUnavailable(m) || (isKey(m) && !!m.keyBlocked)
}
function unavailableReason(status: string | null): string { return status === 'expired' ? 'key_expired' : AGENT_API_KEY_PAUSED_STATUSES.includes(status ?? '') ? 'key_paused' : 'key_revoked' }
function keyStub(data: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of KEY_STUB_FIELDS) if (typeof data?.[field] === 'string') out[field] = data[field] as string
  return out
}
/** Rows a materialize call may fetch: allowed locally and not a non-active issued key. */
function deliverable(row: ServiceCredentialRow): boolean { const m = credentialDto(row); return m.localUseAllowed && !rowKeyUnavailable(row) && !oauthUnavailable(m) }
/**
 * An issued key's API address must be absolute http(s). Plain http only to this computer or to the
 * very origin this account already signs in to (a local or LAN Core the user configured over http):
 * the token goes nowhere the account's own bearer does not already go.
 */
export function keyApiUrl(entry: ServiceCredentialEntry, accountOrigin: string): URL | null {
  let url: URL
  try { url = new URL(String(entry.credential_data.base_url)) } catch { return null }
  if (url.protocol === 'https:') return url
  if (url.protocol === 'http:' && (LOOPBACK.has(url.hostname) || url.origin === accountOrigin)) return url
  return null
}
/** The token-less entry an attached non-active key writes, so the agent can say why it cannot call the producer. */
function unavailableBundle(row: ServiceCredentialRow): ServiceCredentialBundle {
  const m = stored(row)
  return { id: row.cloud_id!, revision: m.revision ?? '', service_account_file: null, ssh_key: null, entry: { id: row.cloud_id!, name: m.name, type: m.type, notes: m.notes,
    service_uri: m.serviceUri, is_placeholder: false, unavailable_reason: m.keyStatus === 'active' && m.keyBlocked ? m.keyBlocked : unavailableReason(m.keyStatus), ...(m.keyStatus && !(m.keyStatus === 'active' && m.keyBlocked) ? { key_status: m.keyStatus } : {}), credential_data: { ...m.keyStub } } }
}
/**
 * The token-less entry an attached Google record writes while Core has not authorized it, named as
 * Core's materialize refusal names it, so the skill runtime and the kit helper can say what to do.
 */
function oauthUnavailableBundle(row: ServiceCredentialRow): ServiceCredentialBundle {
  const m = stored(row)
  return { id: row.cloud_id!, revision: m.revision ?? '', service_account_file: null, ssh_key: null, entry: { id: row.cloud_id!, name: m.name, type: m.type, notes: m.notes,
    service_uri: m.serviceUri, is_placeholder: false, unavailable_reason: m.oauthStatus === 'reauth_required' ? 'reauthorization_required' : m.oauthStatus === 'app_disabled' ? 'oauth_app_disabled' : 'pending_authorization', credential_data: {} } }
}
/**
 * The token-less entry of a sealed record this materialization cannot open (Credentials Lock
 * Phase 2): `sealed_other_build` when another build's key sealed it (its values must be entered
 * again), `sealed` while this build's key is not in memory (an agent without the lock: Unseal…).
 * Delivered in its slot so a reader raises a clear error instead of filling the slot from
 * `credentials/.env` or the environment; the generation still counts the stored shape.
 */
function sealedUnavailableBundle(shape: BundleShape): ServiceCredentialBundle {
  return { id: shape.id, revision: '', service_account_file: null, ssh_key: null, entry: { id: shape.id, name: shape.name, type: shape.type, notes: null,
    service_uri: shape.serviceUri, is_placeholder: false, unavailable_reason: credentialsSealing.stateNow() === 'other-build' ? 'sealed_other_build' : 'sealed', credential_data: {} } }
}
interface Guard { global: number; accounts: [Account, number][] }
function guard(list: Account[]): Guard { return { global: epoch, accounts: list.map(acc => [acc, acc.epoch]) } }
function live(g: Guard): boolean { return g.global === epoch && !suspended && g.accounts.every(([acc, e]) => accounts.get(acc.key) === acc && acc.epoch === e) }
function check(g: Guard): void { if (!live(g)) throw new Error(CHANGED_ERROR) }
function checkProfile(userId: string, serverUrl?: string | null): void {
  if (!userId || userId !== currentUser || userId !== getProfileScopeUserId() ||
    (serverUrl !== undefined && (userRepo.get(userId)?.cinnaServerUrl?.replace(/\/$/, '') ?? null) !== (serverUrl?.replace(/\/$/, '') ?? null))) {
    throw new Error('The active profile changed. Open its credentials and try again.')
  }
}
function accountOf(userId: string): Account | undefined { return [...accounts.values()].find(acc => acc.userId === userId) }
/** Group order: local first, then accounts by profile name. */
function ordered(): Account[] { return [...accounts.values()].sort((x, y) => x.label.localeCompare(y.label) || x.key.localeCompare(y.key)) }
function status() {
  const acc = currentUser === LOCAL ? undefined : accountOf(currentUser)
  const u = currentUser === LOCAL ? undefined : userRepo.get(currentUser)
  // A current Cinna profile without a derivable identity has no account entry: it needs reauth.
  const own = acc ? acc.syncError : u?.type === 'cinna_user' && u.cinnaServerUrl && !signedOut.has(currentUser) ? 'reauth_required' : null
  return { lastSync: acc?.lastSync ?? null, error: own ?? cleanupError, secureStorage: runtimeHost.keystore.isSecureStorageAvailable() }
}
function changed(): void { markAllRootsDirty(); publishEvent('local-agent:changed', {}, 'all'); const s = status(); publishEvent(SERVICE_CREDENTIALS_CHANGED, { lastSync: s.lastSync, error: s.error }, 'all') }
function agent(id: string): LocalAgentDto { return localAgentService.get(LOCAL, id) }
function allAgents(): LocalAgentDto[] { return localAgentService.list(LOCAL).agents }
function state(a: Pick<LocalAgentDto, 'path' | 'kind'>): ServiceCredentialAttachments { return desktopStateService.read(a.path, a.kind).serviceCredentials ?? emptyAttachments() }
/** The agent's Credentials Lock setting (null: off), read fresh. */
function lockSetting(a: Pick<LocalAgentDto, 'path' | 'kind'>): CredentialsLockSetting | null { return desktopStateService.read(a.path, a.kind).credentialsLock ?? null }
function lockAgent(a: LocalAgentDto, setting: CredentialsLockSetting): CredentialsLockAgent {
  return { name: a.name || a.id, lockAfterMs: setting.lockAfterMs, scratch: credentialsScratchDir(a.path) }
}
/**
 * Credentials Lock: what the broker serves each locked agent, by agent id — the last
 * materialization's generation and credential names, and, only while the agent is unlocked,
 * its rendered set (`renderBrokerFiles`; null while locked: a lock drops it, the first read
 * after an unlock builds it again). Never on disk. Decided by the same queue and
 * exclusive-hold chain as files are; the in-place token changes (an issued key's rotation,
 * a Google renewal) update it like they rewrite a file.
 */
const brokerSets = new Map<string, { files: Map<string, string> | null; generation: string; names: string[] }>()
/** Tests only: whether the broker holds the agent's rendered set in memory now. */
export function brokerSetHeld(agentId: string): boolean { return !!brokerSets.get(agentId)?.files }
credentialsLockService.onLocked(agentId => {
  const set = brokerSets.get(agentId)
  if (set) brokerSets.set(agentId, { ...set, files: null })
})
/**
 * Credentials Lock Phase 2 (L12): a record is sealed while every agent attaching it is locked.
 * One an agent without the lock also uses is in that agent's files anyway, so sealing it would
 * buy nothing and would make every one of that agent's materializations need the key.
 */
function attachersOf(agents: LocalAgentDto[]): Map<string, LocalAgentDto[]> {
  const out = new Map<string, LocalAgentDto[]>()
  for (const a of agents) for (const v of resolve(a)) if (v.row) { const list = out.get(v.row.id) ?? []; if (!list.includes(a)) list.push(a); out.set(v.row.id, list) }
  return out
}
function lockedOnly(list: LocalAgentDto[] | undefined): boolean { return !!list?.length && list.every(a => !!lockSetting(a)) }
/** Whether a write of `rowId`'s bundle is sealed: sealing is on here and only locked agents attach it. Never prompts. */
async function sealDecision(rowId: string): Promise<boolean> {
  if (!credentialsSealing.enabled() || !lockedOnly(attachersOf(allAgents()).get(rowId))) return false
  return await credentialsSealing.ensureKey() && credentialsSealing.canSealNow()
}
let reconciling: Promise<void> = Promise.resolve()
/**
 * Brings every row's seal in line with the rule: seals what only locked agents attach (no
 * prompt), unseals what an agent without the lock attaches or nothing attaches any more once
 * the lock key is in memory (an unlock, a lock-off, an attach brought it; otherwise it waits
 * for the next). With a key this build cannot open, sealed cloud rows drop their cached values
 * so Core delivers them again. One pass at a time; never rejects.
 */
function reconcileSeals(): Promise<void> {
  const run = reconciling.then(reconcileNow).catch(error => logger.warn('Credential seals were not brought in line', { error: error instanceof Error ? error.message : String(error) }))
  reconciling = run
  return run
}
async function reconcileNow(): Promise<void> {
  if (!credentialsSealing.enabled() || suspended) return
  const agents = allAgents()
  const rows = repo.listWithValues()
  const anyLocked = agents.some(a => !!lockSetting(a))
  // Nothing locked and nothing sealed: the helper is not even asked.
  if (!anyLocked && !rows.some(r => r.sealed === 1)) return
  // The key a lock-off or an attach brought stays for this pass (a system lock still zeroes it:
  // what is left sealed then is handled below as without the key, and again at the next unlock).
  const unpin = credentialsSealing.pin()
  const touched = new Set<string>(), refetch = new Set<string>()
  try {
    const sealing = await credentialsSealing.state()
    const attachers = attachersOf(agents)
    /** A cloud row's sealed values go; Core delivers them again, unsealed unless only locked agents use it. No prompt. */
    const dropCloud = (row: ServiceCredentialRow, why: string): void => {
      const current = repo.get(row.id)
      if (!current?.payload_enc || !current.payload_enc.equals(row.payload_enc!)) return
      repo.put({ ...current, payload_enc: null, payload_fetched_at: null, sealed: 0, fingerprint: null, updated_at: Date.now() })
      touched.add(row.id); refetch.add(row.user_id)
      logger.info(why, { cloud_id: row.cloud_id })
    }
    const reseal = async (row: ServiceCredentialRow, want: boolean): Promise<boolean> => {
      let bundle: ServiceCredentialBundle | null
      try { bundle = await decrypt(row) } catch (error) {
        if (!(error instanceof SealedRecordError)) logger.warn('A credential was not resealed: its values could not be read', { error: error instanceof Error ? error.message : String(error) })
        return false
      }
      if (!bundle) return false
      const packed = await pack(row.id, bundle, row, want)
      // The keystore awaited: write only over the row as it was read (a newer write decided for itself).
      const current = repo.get(row.id)
      if (!current?.payload_enc || !current.payload_enc.equals(row.payload_enc!) || current.metadata !== row.metadata) return true
      repo.put({ ...current, ...packed })
      if (!want) touched.add(row.id)
      logger.info(want ? 'Sealed a credential only locked agents use' : 'Unsealed a credential', { id: row.id })
      return true
    }
    for (const row of rows) {
      if (row.sealed !== 1) continue
      if (sealing === 'other-build') {
        if (row.origin === 'cloud') dropCloud(row, 'A cloud credential sealed by another build is fetched again')
        continue
      }
      const list = attachers.get(row.id) ?? []
      if (lockedOnly(list)) continue
      // Unsealing needs only the key, not the helper.
      if (credentialsSealing.holdsKey() && await reseal(row, false)) continue
      // Without the key, an agent without the lock attaching it (a background attach, a lock-off the
      // helper could not open for): a cloud row is fetched again; a local one reads `sealed` to that
      // agent, with Unseal, and is unsealed at the next unlock. One nothing attaches waits for a key.
      if (list.length && row.origin === 'cloud') dropCloud(row, 'A sealed cloud credential an agent without Credentials Lock uses is fetched again')
    }
    if (sealing === 'on' && anyLocked && await credentialsSealing.ensureKey()) {
      for (const row of rows) {
        if (row.sealed === 1 || !lockedOnly(attachers.get(row.id)) || !credentialsSealing.canSealNow()) continue
        await reseal(row, true)
      }
    }
  } finally { unpin() }
  // What an agent without the lock can now read (or must fetch again) is written for it.
  if (touched.size) regenerate(a => !lockSetting(a) && resolve(a).some(v => !!v.row && touched.has(v.row.id)))
  for (const userId of refetch) { const account = accountOf(userId); if (account) void syncAccount(account).catch(() => undefined) }
}
credentialsSealing.onKeyAvailable(() => { void reconcileSeals() })
/**
 * L12: giving a sealed record to an agent without the lock opens it, so it asks for presence
 * first (the helper's unlock, worded by the helper) unless the key is in memory. Refused
 * (`sealed_denied`) when the user does not confirm; nothing is attached then.
 */
async function confirmSealedAttach(id: string, group: string, refsOf: (before: ServiceCredentialAttachmentRef[]) => string[]): Promise<void> {
  if (!credentialsSealing.enabled() || typeof group !== 'string') return
  const a = agent(id)
  if (lockSetting(a)) return
  const s = state(a), before = group === 'local' ? s.local : s.accounts[group] ?? []
  const refs = refsOf(before)
  if (!Array.isArray(refs)) return
  const account = group === 'local' ? undefined : accounts.get(group)
  const rows = account ? repo.list(account.userId).filter(r => r.origin === 'cloud') : group === 'local' ? repo.list(LOCAL).filter(r => r.origin === 'local') : []
  const sealed = refs.filter(ref => !before.some(v => v.ref === ref)).flatMap(ref => {
    const row = rows.find(r => (account ? r.cloud_id : r.id) === ref)
    return row?.payload_enc && row.sealed === 1 ? [row] : []
  })
  if (!sealed.length || credentialsSealing.holdsKey() || await credentialsSealing.state() !== 'on') return
  const names = sealed.map(r => credentialDto(r).name)
  if (!await credentialsSealing.unlock({ purpose: 'attach', agentName: a.name || a.id, names, promptId: credentialsSealing.newPromptId() })) {
    throw coded('sealed_denied', `${names[0]} is sealed by Credentials Lock, so giving it to ${a.name || a.id} needs your confirmation. Nothing was attached.`)
  }
}
/**
 * An attachment change the user made: a sealed record given to an agent without the lock is
 * confirmed first ({@link confirmSealedAttach}), then unsealed, and the key dropped unless an
 * unlocked agent needs it. Where nothing can be sealed, exactly `writeAttachments`.
 */
async function sealAwareAttach(id: string, group: string, refsOf: (before: ServiceCredentialAttachmentRef[]) => string[]): Promise<ServiceCredentialAttachmentDto[]> {
  if (!credentialsSealing.enabled()) return writeAttachments(id, group, refsOf)
  await confirmSealedAttach(id, group, refsOf)
  try { return await writeAttachments(id, group, refsOf) } finally { await reconcileSeals(); credentialsLockService.dropKeyIfIdle() }
}
const servedNames = (entries: { type: string; name: string }[]): string[] =>
  entries.filter(e => e.type !== 'current_user' && e.type !== 'owner_identity_token').map(e => e.name)
interface Resolved { ref: string; group: string; origin: 'local' | 'cloud'; account?: Account; available: boolean; row?: ServiceCredentialRow }
/** Every stored attachment. Ones whose account is not eligible are kept but never delivered. */
function resolve(a: Pick<LocalAgentDto, 'path' | 'kind'>): Resolved[] { return resolveState(state(a)) }
/** {@link resolve} for attachments held elsewhere than a folder's desktop state (a vault agent's, in its vault). */
function resolveState(s: ServiceCredentialAttachments): Resolved[] {
  const local = repo.list(LOCAL)
  const out: Resolved[] = s.local.map(({ ref }) => ({ ref, group: 'local', origin: 'local', available: true, row: local.find(r => r.origin === 'local' && r.id === ref) }))
  for (const account of ordered()) {
    const cached = repo.list(account.userId)
    for (const { ref } of s.accounts[account.key] ?? []) out.push({ ref, group: account.key, origin: 'cloud', account, available: true, row: cached.find(r => r.origin === 'cloud' && r.cloud_id === ref) })
  }
  for (const [key, list] of Object.entries(s.accounts)) if (!accounts.has(key)) for (const { ref } of list) out.push({ ref, group: key, origin: 'cloud', available: false })
  return out
}
function attachedAccounts(a: Pick<LocalAgentDto, 'path' | 'kind'>): Account[] { return attachedAccountsOf(state(a)) }
function attachedAccountsOf(s: ServiceCredentialAttachments): Account[] { return ordered().filter(acc => s.accounts[acc.key]?.length) }
/**
 * `withoutLock`: judged for an agent without Credentials Lock, to which a record still sealed (its
 * key not in memory) delivers nothing: `sealed`, until an unlock unseals it.
 */
function attachmentState(row?: ServiceCredentialRow, withoutLock = false): Exclude<ServiceCredentialAttachmentDto['state'], 'account_unavailable'> {
  if (!row) return 'missing'
  const m = credentialDto(row)
  if (rowKeyUnavailable(row)) return 'key_unavailable'
  if (!m.localUseAllowed) return 'local_use_not_allowed'
  if (oauthUnavailable(m)) return m.oauthStatus === 'reauth_required' || m.oauthStatus === 'app_disabled' ? m.oauthStatus : 'pending_authorization'
  if (!row.payload_enc) return m.isPlaceholder || m.status !== 'complete' ? 'incomplete' : 'not_cached'
  // Sealed by a lock key this build cannot open (another build or Mac): still saved, but entered again to be used here.
  if (row.sealed === 1 && credentialsSealing.stateNow() === 'other-build') return 'sealed_other_build'
  // A Secret file whose delivery held no file (an older Core, an empty draft): nothing to read.
  if (m.type === 'file' && !m.file) return 'incomplete'
  if (withoutLock && row.sealed === 1 && !credentialsSealing.holdsKey()) return 'sealed'
  // A Google record's expiry is its access token's: the entry stays, and the skill runtime asks the token endpoint for a new one.
  if ((m.relation === 'shared' && (row.payload_fetched_at ?? 0) + SHARED_TTL <= Date.now()) || (!isOAuth(m) && row.expires_at && row.expires_at <= Date.now())) return 'expired'
  if (m.isPlaceholder || m.status !== 'complete') return 'incomplete'
  return 'ready'
}
function queue(a: LocalAgentDto): void {
  // A running turn holds the agent shared: an issued key's rotation or loss, or a new Google access token, is written now (D7), the rest waits below.
  if (turnLock.isLocked(a.id) && !turnLock.isExclusivelyLocked(a.id)) void writeKeyChanges(a)
  if (pendingAgents.has(a.id)) return
  pendingAgents.add(a.id)
  // Queued, so the exclusive hold is taken atomically once the agent is free:
  // a shared turn that fires first from the same release must not turn this
  // into a refusal (and a spurious cleanup error). Never canceled, like the
  // `whenFree` waiter it replaces: a suspension is checked when it runs.
  void turnLock.withQueuedLock(a.id, 'credentials', new AbortController().signal, () => {
    pendingAgents.delete(a.id)
    if (suspended) return
    return materialize(a, false)
  }).catch(() => { cleanupError = 'cleanup_failed'; changed() })
}
function regenerate(filter?: (a: LocalAgentDto) => boolean): void { for (const a of allAgents()) if (!filter || filter(a)) queue(a) }
function signal(account: Account): AbortSignal { return AbortSignal.any([lifecycleAbort.signal, account.abort.signal]) }
async function fetchValues(account: Account, selected: ServiceCredentialRow[], g: Guard): Promise<void> {
  if (!selected.length) return
  secure()
  for (let i = 0; i < selected.length; i += 50) {
    const batch = selected.slice(i, i + 50)
    const delivery = await serviceCredentialCloud.materialize(account.userId, batch.map(r => r.cloud_id!), signal(account))
    check(g)
    if (!Array.isArray(delivery.items) || !Array.isArray(delivery.refused)) throw new Error('Invalid credential delivery response.')
    for (const row of batch) {
      const current = repo.get(row.id)
      // A list may revoke access while this delivery is in flight. Never put
      // a previously authorized payload back into a changed/deleted cache row.
      if (!current || current.metadata !== row.metadata || !deliverable(current)) continue
      const item = delivery.items.find(v => v.id === row.cloud_id)
      const refusal = delivery.refused.find(v => v.id === row.cloud_id)
      if (refusal) {
        const m = stored(row)
        // Google could not issue a token just now: transient. The cached token (if any) stays, untouched.
        if (isOAuth(m) && refusal.reason === 'token_unavailable') {
          logger.warn('Google token not issued at delivery; the cached one is kept', { userId: account.userId, cloud_id: row.cloud_id })
          tokenBackoff.set(row.id, { until: Date.now() + tokenTiming.unavailableRetryMs, revision: m.revision ?? null })
          continue
        }
        tokenBackoff.delete(row.id)
        // Backstop for a key the list still called active: record its status; the
        // owner's local-use setting is not what refused it. Stands until the next list pass,
        // which takes the status from Core's list again.
        if (isKey(m) && typeof refusal.reason === 'string' && refusal.reason.startsWith('key_')) {
          m.keyStatus = typeof refusal.key_status === 'string' && KEY_STATUS.test(refusal.key_status) && refusal.key_status !== 'active' ? refusal.key_status : REFUSAL_STATUS[refusal.reason] ?? 'revoked_by_issuer'
          logger.warn('Issued key refused at delivery', { userId: account.userId, cloud_id: row.cloud_id, key_status: m.keyStatus })
        } else if (isOAuth(m) && (refusal.reason === 'pending_authorization' || refusal.reason === 'reauthorization_required' || (refusal.reason === 'oauth_app_disabled' && m.type === OAUTH_APP_TYPE))) {
          // Core's authorization state, not the owner's local-use setting. Like a key's status, it holds until
          // the next list pass, which takes `oauth_status` from Core's list again.
          m.oauthStatus = refusal.reason === 'reauthorization_required' ? 'reauth_required' : refusal.reason === 'oauth_app_disabled' ? 'app_disabled' : 'pending_authorization'
          logger.warn('Google credential refused at delivery', { userId: account.userId, cloud_id: row.cloud_id, reason: refusal.reason })
        } else m.localUseAllowed = false
        repo.put({ ...row, metadata: JSON.stringify(m), payload_enc: null, payload_fetched_at: null, updated_at: Date.now() })
      } else if (item && item.entry?.id === row.cloud_id && item.entry.type === credentialDto(row).type && item.ssh_key === null && typeof item.revision === 'string') {
        tokenBackoff.delete(row.id)
        // A Secret file's content is kept (encrypted with the rest of the bundle) only when it is
        // usable; an older Core's item has none and an empty draft carries null, rendered as a placeholder.
        if (item.entry.type === 'file') item.secret_file = secretFileOf(item) ? item.secret_file : null
        else delete item.secret_file
        rememberCredentialSecrets(item)
        const m = stored(row); m.revision = item.revision
        // What the delivered file is (null: none came), so readiness never calls a file-less record ready.
        if (m.type === 'file') { m.file = secretFileInfo(item); delete m.fileListed }
        // An `oauth2_app` delivery names its OAuth application and the signed-in user (non-secret, for display).
        if (m.type === OAUTH_APP_TYPE) Object.assign(m, oauthAppFacts(item.entry.credential_data))
        const keyed = isKey(m)
        let blocked = false
        if (keyed) {
          const url = keyApiUrl(item.entry, account.origin)
          // A refused delivery's fields (its address included) do not become the stub.
          if (url) m.keyStub = { ...m.keyStub, ...keyStub(item.entry.credential_data) }
          // Never store a token Desktop would hand to a non-https, non-loopback API. Marked until the
          // revision changes (base_url is part of it), so this logs once per revision.
          if (!url) {
            blocked = true; m.keyBlocked = 'insecure_base_url'
            logger.warn('Issued key not stored: its API address is not https, this computer or its own server', { userId: account.userId, cloud_id: row.cloud_id })
          } else if (url.origin !== account.origin) logger.warn('Issued key calls an API on another origin than its account', { userId: account.userId, cloud_id: row.cloud_id, apiOrigin: url.origin })
        }
        const expiry = item.entry.credential_data.expires_at
        // The token endpoint may have stored a newer Google token while this delivery was in flight: keep it.
        if (isOAuth(m) && typeof expiry === 'number' && current.expires_at !== null && current.expires_at > expiry * 1000) continue
        if (blocked) { repo.put({ ...row, metadata: JSON.stringify(m), payload_enc: null, payload_fetched_at: null, updated_at: Date.now() }); continue }
        // A delivery for a record only locked agents use arrives sealed (Credentials Lock Phase 2).
        const packed = await pack(row.id, item, row, await sealDecision(row.id))
        // Encrypting awaited: re-check the account, the row and a newer Google token as above.
        check(g)
        const again = repo.get(row.id)
        if (!again || again.metadata !== row.metadata || !deliverable(again)) continue
        if (isOAuth(m) && typeof expiry === 'number' && again.expires_at !== null && again.expires_at > expiry * 1000) continue
        repo.put({ ...row, metadata: JSON.stringify(m), ...packed, payload_fetched_at: Date.now(),
          expires_at: typeof expiry === 'number' ? expiry * 1000 : keyed ? row.expires_at : null, updated_at: Date.now() })
      } else throw new Error('Incomplete credential delivery response.')
    }
    if (delivery.current_user) account.synthetic = [...account.synthetic.filter(e => e.type !== 'current_user'), delivery.current_user]
    rememberCredentialSecrets(account.synthetic)
  }
}
/**
 * One materialization per agent folder at a time. Turns of one agent run side
 * by side and each prepares credentials, and `writeCredentials` reads the old
 * files, awaits (the cloud fetch, the path check) and only then writes or
 * unlinks: two interleaved would act on a stale read. Chained here so every
 * caller — turns, commands, attachment edits, regeneration — is covered.
 */
const materializing = new Map<string, Promise<unknown>>()
function chain<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const run = (materializing.get(path) ?? Promise.resolve()).then(fn)
  const tail = run.catch(() => undefined)
  materializing.set(path, tail)
  void tail.then(() => { if (materializing.get(path) === tail) materializing.delete(path) })
  return run
}
function materialize(a: LocalAgentDto, refresh: boolean): Promise<{ path?: string; generation: string; prompt: string; locked?: boolean }> { return chain(a.path, () => materializeNow(a, refresh)) }
/** Credentials Lock was turned on between a write's lock check and its first byte: nothing is written. */
class LockTurnedOnError extends Error { constructor() { super('Credentials Lock was turned on; no credential file is written.') } }
/**
 * A file write's last check, run by `writeCredentials` right before its first byte (nothing
 * awaits after it): the account guard, and Credentials Lock still off. Lock-on writes the
 * setting before it removes the files, so a write that passes this ran before that removal.
 */
function unlockedWriteCheck(a: Pick<LocalAgentDto, 'path' | 'kind'>, g: Guard): () => void {
  return () => { check(g); if (lockSetting(a)) throw new LockTurnedOnError() }
}
/**
 * Await the account's sync for at most the turn-start budget; a slow or failed one leaves the cache as it is.
 * `fresh`: the list must be read after this call (Core just shared something), so a sync already in flight
 * is asked for one more pass rather than joined.
 */
async function boundedSync(account: Account, fresh = false): Promise<void> {
  const running = !fresh && account.flight?.epoch === account.epoch && account.flight.global === epoch ? account.flight.promise : syncAccount(account)
  let timer: ReturnType<typeof setTimeout> | undefined
  try { await Promise.race([running.catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, TURN_SYNC_BUDGET) })]) }
  finally { clearTimeout(timer) }
}
/**
 * What a generation consists of: the entries in attachment order, the identity entry and the fingerprint.
 * A sealed row whose lock key is not in memory takes part by its stored shape only: the generation and the
 * served names are the same as with it open, and `complete` is false (its bundle is missing from `bundles`).
 */
async function candidate(attached: Resolved[]): Promise<{ bundles: ServiceCredentialBundle[]; shapes: BundleShape[]; identity: ServiceCredentialEntry[]; generation: string; complete: boolean }> {
  const pieces = (await Promise.all(attached.map(async v => {
    const status = attachmentState(v.row)
    const synthetic = async (bundle: ServiceCredentialBundle) => [{ bundle, shape: await shapeOf(bundle), account: v.account, unopened: false }]
    if (v.row && status === 'key_unavailable') return synthetic(unavailableBundle(v.row))
    if (v.row && (status === 'pending_authorization' || status === 'reauth_required' || status === 'app_disabled')) return synthetic(oauthUnavailableBundle(v.row))
    // Another build's sealed row still takes part (by its stored shape): its slot gets the token-less `sealed_other_build` entry.
    if (!v.row || !['ready', 'incomplete', 'sealed_other_build'].includes(status)) return []
    const opened = await openRow(v.row)
    if (!opened) return []
    // Sealed and not openable now: its slot gets a token-less entry, never nothing.
    if (!opened.bundle) return [{ bundle: sealedUnavailableBundle(opened.shape), shape: opened.shape, account: v.account, unopened: true }]
    return [{ bundle: opened.bundle, shape: opened.shape, account: v.account, unopened: false }]
  }))).flat()
  // A filled duplicate slot wins without field-level merging; a token-less key entry is never "filled".
  // Preserve attachment order otherwise. One Core record attached under two accounts is written once
  // (first group wins): duplicate entry ids would also collide on the service-account side file.
  const effective = pieces.filter(({ shape: b }) => b.filled || !pieces.some(({ shape: other }) => other.filled && other.type === b.type && other.serviceUri === b.serviceUri))
    .filter((v, i, all) => all.findIndex(o => o.shape.id === v.shape.id) === i)
  // Only ready rows contribute, so an unavailable key does not make its account count.
  const contributing = ordered().filter(account => attached.some(v => v.account === account && v.row && attachmentState(v.row) === 'ready'))
  // `current_user` is the only synthetic identity entry (an issued key carries its identity in the key),
  // and Core gives it one fixed id. With several accounts contributing it would name
  // an arbitrary one of them, so it is written only when exactly one account does.
  const identity = contributing.length === 1 ? contributing[0].synthetic.filter(e => e.type === 'current_user') : []
  const keys = contributing.map(account => account.key)
  // A single account fingerprints as its bare key, so upgraded single-account runtimes stay stable.
  // A Google access token is renewed about hourly (and Core's revision moves with it); the file is rewritten
  // in place and read fresh, so a renewal alone must not change the fingerprint and respawn the engine
  // (`shapeOf` strips those fields). Each bundle counts by its keyed MAC, the same sealed or open.
  const generation = effective.length ? createHash('sha256').update(JSON.stringify([keys.length === 0 ? null : keys.length === 1 ? keys[0] : keys, effective.map(v => v.shape.mac), identity])).digest('hex') : 'empty'
  return { bundles: effective.map(v => v.bundle), shapes: effective.map(v => v.shape), identity, generation, complete: effective.every(v => !v.unopened) }
}
function promptState(row: ServiceCredentialRow, withoutLock = false): string {
  const state = attachmentState(row, withoutLock)
  if (state === 'sealed') return 'unavailable — sealed by Credentials Lock; the user can unseal it in this agent’s Credentials tab'
  if (state === 'sealed_other_build') return 'unavailable — sealed by another build of Cinna; the user can enter it again in this agent’s Credentials tab'
  const google = isGoogleOAuthType(credentialDto(row).type)
  if (state === 'pending_authorization') return google ? 'unavailable — the Google account is not connected yet' : 'unavailable — the account is not connected yet'
  if (state === 'reauth_required') return google ? 'unavailable — Google needs the account reconnected' : 'unavailable — the account needs to be reconnected'
  if (state === 'app_disabled') return 'unavailable — its OAuth application is turned off on Cinna; an administrator must turn it back on'
  if (state !== 'key_unavailable') return state
  if (credentialDto(row).keyStatus === 'active') return 'unavailable — insecure API address'
  const words = KEY_STATUS_WORDS[credentialDto(row).keyStatus ?? '']
  return words ? `unavailable — ${words}` : 'unavailable'
}
async function materializeNow(a: LocalAgentDto, refresh: boolean): Promise<{ path?: string; generation: string; prompt: string; locked?: boolean }> {
  const g = guard(attachedAccounts(a))
  check(g)
  let attached = resolve(a).filter(v => v.available)
  if (refresh) {
    // An attached issued key may have rotated or died while the poll was not running
    // (sleep, offline): sync its account first, bounded, and fall back to the cache.
    for (const account of attachedAccounts(a)) {
      // Gated on the last attempt, not the last success: a slow or offline Core costs one budget per interval, not one per turn.
      if ((account.lastAttempt ?? 0) >= Date.now() - TURN_SYNC_AGE || !attached.some(v => v.account === account && v.row && liveKey(v.row))) continue
      account.lastAttempt = Date.now()
      await boundedSync(account)
      check(g)
    }
    attached = resolve(a).filter(v => v.available)
    for (const account of attachedAccounts(a)) {
      const stale = attached.flatMap(v => v.account === account && v.row && deliverable(v.row) &&
        (!v.row.payload_enc || (v.row.expires_at !== null && v.row.expires_at < Date.now() + 600_000) || (v.row.payload_fetched_at ?? 0) < Date.now() - 300_000) ? [v.row] : [])
      try { await fetchValues(account, stale, g) } catch { check(g) /* Same-account offline use is bounded below. */ }
    }
    attached = resolve(a).filter(v => v.available)
  }
  check(g)
  if (lockSetting(a)) return materializeLocked(a, attached, refresh, g)
  brokerSets.delete(a.id)
  try {
    if (!runtimeHost.keystore.isSecureStorageAvailable()) {
      await writeCredentials(a.path, a.kind, [], [], 'empty', unlockedWriteCheck(a, g))
      if (refresh && attached.length) secure()
      return { generation: 'empty', prompt: '' }
    }
  } catch (error) { if (error instanceof LockTurnedOnError) return materializeLocked(a, attached, refresh, g); throw error }
  const { bundles, identity, generation, complete } = await candidate(attached)
  check(g)
  // A sealed record only a lock key could open (attached here before it was unsealed): left out until then.
  if (!complete) logger.warn('A sealed credential is left out of an agent without Credentials Lock until it is unsealed', { agentId: a.id })
  let path: string | undefined
  // Turned on while this build awaited: it becomes the locked build (memory only), never a file.
  try { path = await writeCredentials(a.path, a.kind, bundles, identity, generation, unlockedWriteCheck(a, g)) }
  catch (error) { if (error instanceof LockTurnedOnError) return materializeLocked(a, attached, refresh, g); throw error }
  check(g)
  return { path, generation, prompt: attached.length ? '\nAttached credentials (values are private):\n' + attached.map(v => v.row ? `${credentialDto(v.row).name} (${credentialDto(v.row).type}; slot ${credentialDto(v.row).serviceUri ?? 'none'}): ${promptState(v.row, true)}` : `Missing credential: ${v.ref}`).join('\n') : '' }
}
/**
 * A locked agent's materialization: every file a generation owns goes (and nothing is
 * written), and the same candidate — so the same generation — is kept in memory for the
 * broker. Files go first, so a failure past this point never leaves any.
 */
async function materializeLocked(a: LocalAgentDto, attached: Resolved[], refresh: boolean, g: Guard): Promise<{ generation: string; prompt: string; locked: true }> {
  removeCredentials(a.path, a.kind)
  if (!runtimeHost.keystore.isSecureStorageAvailable()) {
    brokerSets.set(a.id, { files: null, generation: 'empty', names: [] })
    if (refresh && attached.length) secure()
    return { generation: 'empty', prompt: '', locked: true }
  }
  const { bundles, shapes, identity, generation } = await candidate(attached)
  check(g)
  // Held in memory only while unlocked (re-read after the decrypt awaited: a lock may have landed).
  // While locked a sealed row is not opened at all: its stored shape names it.
  brokerSets.set(a.id, { files: credentialsLockService.isUnlocked(a.id) ? renderBrokerFiles(bundles, identity) : null,
    generation, names: servedNames(shapes) })
  return { generation, locked: true, prompt: attached.length ? '\nAttached credentials (values are private):\n' + attached.map(v => v.row ? `${credentialDto(v.row).name} (${credentialDto(v.row).type}; slot ${credentialDto(v.row).serviceUri ?? 'none'}): ${promptState(v.row)}` : `Missing credential: ${v.ref}`).join('\n') : '' }
}
/** Same key set either way, compared field by field (Core's and Desktop's entries need not share key order). */
function sameFields(x: Record<string, unknown>, y: Record<string, unknown>, ignore: string[]): boolean {
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(k => ignore.includes(k) || JSON.stringify(x[k]) === JSON.stringify(y[k]))
}
/**
 * Whether the next generation differs from the one on disk only by tokens: an issued key's token
 * changed (a rotation) or its entry is now token-less, or a Google record's access token was renewed
 * (`access_token`, `expires_at`, `token_type`) or its entry is now token-less. Same files, same
 * entries in the same order, every other field equal.
 */
function keyOnlyChange(current: Map<string, GeneratedBytes>, next: Map<string, GeneratedBytes>): boolean {
  if (current.size !== next.size || [...next.keys()].some(name => !current.has(name))) return false
  for (const [name, bytes] of next) if (name !== 'credentials.json' && !sameBytes(current.get(name), bytes)) return false
  const before = current.get('credentials.json'), after = next.get('credentials.json')
  if (typeof before !== 'string' || typeof after !== 'string' || !before || !after || before === after) return false
  let old: ServiceCredentialEntry[], now: ServiceCredentialEntry[]
  try { old = JSON.parse(before); now = JSON.parse(after) } catch { return false }
  if (!Array.isArray(old) || !Array.isArray(now) || old.length !== now.length) return false
  return now.every((n, i) => {
    const o = old[i]
    if (JSON.stringify(o) === JSON.stringify(n)) return true
    if (!o || !n || o.id !== n.id || o.type !== n.type) return false
    if (isOAuthAuthorizableType(n.type)) {
      if (!sameFields(o as unknown as Record<string, unknown>, n as unknown as Record<string, unknown>, ['credential_data', 'unavailable_reason'])) return false
      // Becoming (or staying) unavailable may only remove data: no access token in the new entry.
      if (n.unavailable_reason) return !('access_token' in (n.credential_data ?? {}))
      // A renewal: both available, only the token and its expiry differ.
      return !o.unavailable_reason && typeof n.credential_data?.access_token === 'string' && sameFields(o.credential_data ?? {}, n.credential_data, ['access_token', 'expires_at', 'token_type'])
    }
    if (n.type !== 'agent_api') return false
    if (!sameFields(o as unknown as Record<string, unknown>, n as unknown as Record<string, unknown>, ['credential_data', 'unavailable_reason', 'key_status'])) return false
    // Becoming (or staying) unavailable may only remove data: no token in the new entry.
    if (n.unavailable_reason) return !('token' in (n.credential_data ?? {}))
    // A rotation: both active, only the token differs.
    return !o.unavailable_reason && typeof n.credential_data?.token === 'string' && sameFields(o.credential_data ?? {}, n.credential_data, ['token'])
  })
}
/**
 * D7: while a turn runs, an issued key's rotation or loss cannot wait for the
 * exclusive hold (the old secret dies 5 minutes after a rotate), and neither can a
 * Google access token the token endpoint just renewed. Written through the
 * per-path chain like a turn's own preparation; atomic per file. Any other change
 * returns here untouched and waits for the queued exclusive regeneration.
 * Answers whether it wrote; never rejects.
 */
function writeKeyChanges(a: LocalAgentDto): Promise<boolean> {
  return chain(a.path, async () => {
    // Re-checked when it runs: the turn may have ended, or an exclusive holder taken over, since it was queued.
    const writable = (): boolean => !suspended && turnLock.isLocked(a.id) && !turnLock.isExclusivelyLocked(a.id) && runtimeHost.keystore.isSecureStorageAvailable()
    if (!writable()) return false
    const g = guard(attachedAccounts(a))
    check(g)
    const { bundles, identity, generation, complete } = await candidate(resolve(a).filter(v => v.available))
    // Decrypting awaited: the turn may have ended or the account changed meanwhile.
    check(g)
    if (!writable() || !complete) return false
    if (lockSetting(a)) {
      // Locked: the same rule, in memory. Nothing is written.
      const current = brokerSets.get(a.id), next = renderBrokerFiles(bundles, identity)
      if (!current?.files || !credentialsLockService.isUnlocked(a.id) || !keyOnlyChange(current.files, next)) return false
      brokerSets.set(a.id, { ...current, files: next, generation })
      logger.info('Updated a locked agent\'s token during a running turn', { agentId: a.id })
      return true
    }
    const files = compareGeneration(a.path, a.kind, bundles, identity)
    if (!files || !keyOnlyChange(files.current, files.next)) return false
    // Turned on meanwhile: no file. The cached row has the token; the queued rebuild serves it from memory.
    try { await writeCredentials(a.path, a.kind, bundles, identity, generation, unlockedWriteCheck(a, g)) }
    catch (error) { if (error instanceof LockTurnedOnError) return false; throw error }
    logger.info('Wrote a token change during a running turn', { agentId: a.id })
    return true
  }).catch(() => { logger.warn('Token change waits for the running turn', { agentId: a.id }); return false })
}
function hostOf(url: string): string { try { return new URL(url).host } catch { return url } }
/** Who may hold an account now, current profile first: a Cinna profile with a server, not signed out this session, and either passwordless or unlocked. */
function eligibleUsers(): ReturnType<typeof userRepo.list> {
  // The current profile wins a key shared with another row (a recreated profile).
  return userRepo.list().sort((x, y) => Number(y.id === currentUser) - Number(x.id === currentUser))
    .filter(u => u.type === 'cinna_user' && !!u.cinnaServerUrl && !signedOut.has(u.id) && !(u.passwordHash && !unlocked(u.id) && u.id !== currentUser))
}
/** Eligible: {@link eligibleUsers} whose stored token names a subject, with the subjects read for them. */
async function eligible(): Promise<{ found: Map<string, AccountInfo>; subjects: Map<string, string | null> }> {
  const before = eligibleUsers()
  const subjects = new Map<string, string | null>(await Promise.all(before.map(async u => [u.id, await getStoredCinnaSubject(u.id).catch(() => null)] as const)))
  const out = new Map<string, AccountInfo>()
  // Read again after the keystore: a profile signed out, locked or deleted meanwhile is left out,
  // and one that became eligible meanwhile is added by the refresh its change queued.
  for (const u of eligibleUsers()) {
    const subject = subjects.get(u.id)
    if (!subject) continue
    let origin: string
    try { origin = new URL(u.cinnaServerUrl!).origin } catch { continue }
    const key = accountKeyOf(origin, subject)
    if (!out.has(key)) out.set(key, { key, userId: u.id, origin, label: u.displayName || u.username, detail: hostOf(u.cinnaServerUrl!), serverUrl: u.cinnaServerUrl!,
      name: u.cinnaFullName?.trim() || u.displayName || u.username, email: u.username })
  }
  return { found: out, subjects }
}
function accountKeyOf(origin: string, subject: string): string { return createHash('sha256').update(origin + '\n' + subject).digest('hex').slice(0, 16) }
function originOf(url: string | null | undefined): string | null { try { return url ? new URL(url).origin : null } catch { return null } }
function recordedAccounts(): Map<string, CredentialAccountRecord> {
  if (!recorded) { try { recorded = credentialAccountRepo.list() } catch { return new Map() } }
  return recorded
}
function sameRecord(x: CredentialAccountRecord | undefined, y: CredentialAccountRecord): boolean {
  return !!x && x.userId === y.userId && x.name === y.name && x.email === y.email && x.serverUrl === y.serverUrl
}
/** Persist `record` as the name of `key` when it changed. Never throws. */
function recordAccount(key: string, record: CredentialAccountRecord): void {
  const known = recordedAccounts()
  if (sameRecord(known.get(key), record)) return
  try { credentialAccountRepo.set(key, record); known.set(key, record) }
  catch (error) { logger.warn('A credential account name was not recorded', { error: error instanceof Error ? error.message : String(error) }) }
}
/** Forget the name of `key` (no agent attaches under it). Never throws. */
function forgetAccount(key: string): void {
  try { credentialAccountRepo.remove(key); recordedAccounts().delete(key) }
  catch (error) { logger.warn('A credential account name was not forgotten', { error: error instanceof Error ? error.message : String(error) }) }
}
/**
 * The profile a key is named after when several derive it (a recreated profile): the current one,
 * else the one already recorded for it, else the first. The same answer every refresh, so neither
 * the record nor {@link profileOfKey} flips between them.
 */
function ownerOf(deriving: readonly string[], recordedUserId: string | undefined): string | undefined {
  if (deriving.includes(currentUser)) return currentUser
  if (recordedUserId !== undefined && deriving.includes(recordedUserId)) return recordedUserId
  return deriving[0]
}
/**
 * Remember which key every Cinna profile's token derives to, eligible or not (a locked or signed-out
 * profile's token still names its account), and persist the names of the keys agents attach under,
 * so an agent whose credentials come from an account that cannot supply them can name it later,
 * after its tokens or its profile are gone. Runs after the eligible set is applied, reading the
 * other profiles' tokens side by side. Never throws: naming is a courtesy, eligibility is not.
 */
async function recordIdentities(found: Map<string, AccountInfo>, subjects: Map<string, string | null>): Promise<void> {
  try {
    const byUser = new Map([...found.values()].map(acc => [acc.userId, acc.key]))
    const users = userRepo.list().filter(u => u.type === 'cinna_user' && !!u.cinnaServerUrl)
    const derived = new Map<string, string | null>(await Promise.all(users.map(async u => {
      const held = byUser.get(u.id)
      if (held) return [u.id, held] as const
      const subject = subjects.has(u.id) ? subjects.get(u.id) ?? null : await getStoredCinnaSubject(u.id).catch(() => null)
      const origin = originOf(u.cinnaServerUrl)
      return [u.id, subject && origin ? accountKeyOf(origin, subject) : null] as const
    })))
    identities.clear()
    for (const [userId, key] of derived) identities.set(userId, key)
    // Named only while some agent attaches under the key: a name nothing needs is not kept.
    const { refs: referenced } = referencedRefs()
    const deriving = new Map<string, string[]>()
    for (const [userId, key] of derived) if (key && referenced.has(key)) deriving.set(key, [...(deriving.get(key) ?? []), userId])
    for (const [key, userIds] of deriving) {
      // The eligible holder first, as the eligible set decides; else the tie rule.
      const owner = found.get(key)?.userId ?? ownerOf(userIds, recordedAccounts().get(key)?.userId)
      const u = users.find(row => row.id === owner)
      if (u) recordAccount(key, { userId: u.id, name: u.cinnaFullName?.trim() || u.displayName || u.username, email: u.username, serverUrl: u.cinnaServerUrl! })
    }
  } catch (error) {
    logger.warn('Credential account names were not recorded', { error: error instanceof Error ? error.message : String(error) })
  }
}
/** {@link recordIdentities}' answer for the profiles whose subjects `eligible` read, at once: no keystore read. */
function setEligibleIdentities(found: Map<string, AccountInfo>, subjects: Map<string, string | null>): void {
  const byUser = new Map([...found.values()].map(acc => [acc.userId, acc.key]))
  for (const [userId, subject] of subjects) {
    const held = byUser.get(userId)
    if (held) { identities.set(userId, held); continue }
    const origin = originOf(userRepo.list().find(u => u.id === userId)?.cinnaServerUrl)
    identities.set(userId, subject && origin ? accountKeyOf(origin, subject) : null)
  }
}
/**
 * Whether the profile recorded for `key` still holds that account. A profile signed in again to
 * another server or as another account (`registerCinna`'s rebind) keeps its id but derives another
 * key, and nothing it can do brings this one back. Without an identity to compare (its tokens name
 * none now), the server it was recorded on decides. A deleted profile answers true: `removed` says so.
 */
function stillDerives(key: string, record: CredentialAccountRecord): boolean {
  const u = userRepo.list().find(row => row.id === record.userId)
  if (!u) return true
  const derived = identities.get(u.id)
  if (derived) return derived === key
  return originOf(record.serverUrl) === originOf(u.cinnaServerUrl)
}
/** The profile an account key belongs to, as last derived or recorded; null when none is known (or the recorded one now holds another account). */
function profileOfKey(key: string): string | null {
  const record = recordedAccounts().get(key)
  const derivedBy = [...identities].filter(([, derived]) => derived === key).map(([userId]) => userId)
  return ownerOf(derivedBy, record?.userId) ?? (record && stillDerives(key, record) ? record.userId : null)
}
/**
 * An account that cannot supply the agent's credentials now, named and explained (counts only).
 * With no profile known (`userId` null: `unknown`), it is still named from what was recorded for
 * its key, if anything: a profile since rebound to another account leaves its old name there.
 */
function unavailableAccount(key: string, userId: string | null, kind: 'credentials' | 'ai', credentials: number): UnavailableCredentialAccount {
  const record = recordedAccounts().get(key)
  const u = userId ? userRepo.list().find(row => row.id === userId) : undefined
  // Signed out this session, or a non-current Cinna profile with no stored tokens, which stays
  // signed out across a restart: a Sign Out that kept this device's data, or a session revoked
  // while it was current and then switched away from. The latter deliberately reads as signed out
  // too, since Switch + sign in is the action either way. Stored tokens that name no account are
  // not this: they read as an expired session. The current profile is `session_expired` first.
  const tokenless = u?.type === 'cinna_user' && !(u.cinnaAccessTokenEnc && u.cinnaRefreshTokenEnc)
  const reason = accountReason(userId === null ? null : {
    exists: !!u, current: userId === currentUser, signedOut: signedOut.has(userId) || tokenless, hasIdentity: !!identities.get(userId),
    hasPassword: !!u?.passwordHash, unlocked: unlocked(userId)
  }, kind)
  const fromRecord = !!record && (userId === null || record.userId === userId)
  const serverUrl = u?.cinnaServerUrl ?? (fromRecord ? record!.serverUrl : null) ?? null
  const named = u ? { name: u.cinnaFullName?.trim() || u.displayName || u.username, email: u.username } : fromRecord ? { name: record!.name, email: record!.email } : null
  return { key, userId, name: named?.name ?? null, email: named?.email ?? null, host: serverUrl ? hostOf(serverUrl) : null, reason,
    current: userId !== null && userId === currentUser && reason === 'session_expired', credentials, aiCredential: kind === 'ai' }
}
function recordedRefs(): Map<string, Map<string, CredentialRefRecord>> {
  if (!refRecords) { try { refRecords = credentialRefRepo.list() } catch { return new Map() } }
  return refRecords
}
function sameRef(x: CredentialRefRecord | undefined, y: CredentialRefRecord): boolean {
  return !!x && x.type === y.type && x.serviceUri === y.serviceUri && x.name === y.name
}
/**
 * Every account key folder agents attach under, with the refs attached. `complete` is false while a
 * root is not there or cannot be listed (an unmounted volume, a home this app may not read), or a
 * listed folder is gone: its agents are missing from the listing, so what they attach would read as
 * unreferenced.
 */
function referencedRefs(): { refs: Map<string, Set<string>>; complete: boolean } {
  const listed = localAgentService.list(LOCAL)
  const refs = new Map<string, Set<string>>()
  for (const a of listed.agents) {
    for (const [key, list] of Object.entries(state(a).accounts)) {
      if (!refs.has(key)) refs.set(key, new Set())
      for (const { ref } of list) refs.get(key)!.add(ref)
    }
  }
  // A root that is there but could not be listed (EPERM, or `Local/` gone for the moment of a git
  // branch switch) is as incomplete as a missing one, and so is a listing that names a folder no
  // longer on disk (a cached scan): what those agents attach would read as unreferenced.
  const complete = (listed.roots ?? []).every(root => root.exists && root.listable !== false)
    && (listed.homeMissing || listed.homeAccess === 'ready')
    && listed.agents.every(a => isFolder(a.path))
  return { refs, complete }
}
function isFolder(path: string): boolean { try { return statSync(path).isDirectory() } catch { return false } }
/**
 * Keep {@link credentialRefRepo} and {@link credentialAccountRepo} to what folder agents attach
 * under. For an `account` that is eligible now, each referenced record its profile's cache holds is
 * recorded (`type`, `serviceUri`, `name`), so its slot still reads as held once the account cannot
 * supply it and its cache is gone, and the account's name is recorded too. Pruning: a key no agent
 * attaches under loses its references and its name (a deleted profile's included); an eligible
 * account's references are kept to what is attached (its cache can record them again); an
 * ineligible one's are never pruned one by one (a signed-out account's cache is gone, so they could
 * not be recorded again). Nothing is pruned while a root is not there. Never throws.
 */
function rememberRefs(account?: Account): void {
  try {
    const { refs: referenced, complete } = referencedRefs()
    const all = recordedRefs()
    const current = account && accounts.get(account.key) === account ? account : undefined
    const cached = current ? repo.list(current.userId).filter(r => r.origin === 'cloud') : []
    for (const key of new Set([...all.keys(), ...(current ? [current.key] : [])])) {
      const before = all.get(key) ?? new Map<string, CredentialRefRecord>(), refs = referenced.get(key)
      const next = !complete ? new Map(before)
        : !refs ? new Map<string, CredentialRefRecord>()
          : accounts.has(key) ? new Map([...before].filter(([ref]) => refs.has(ref)))
            : new Map(before)
      if (current && key === current.key && refs) {
        for (const ref of refs) {
          const row = cached.find(r => r.cloud_id === ref)
          if (!row) continue
          const m = credentialDto(row)
          next.set(ref, { type: m.type, serviceUri: m.serviceUri, name: m.name })
        }
      }
      const unchanged = next.size === before.size && [...next].every(([ref, r]) => sameRef(before.get(ref), r))
      if (unchanged) continue
      credentialRefRepo.set(key, next)
      if (next.size) all.set(key, next); else all.delete(key)
    }
    if (current && referenced.has(current.key)) recordAccount(current.key, { userId: current.userId, name: current.name, email: current.email, serverUrl: current.serverUrl })
    if (complete) for (const key of [...recordedAccounts().keys()]) if (!referenced.has(key)) forgetAccount(key)
  } catch (error) {
    logger.warn('Credential references were not recorded', { error: error instanceof Error ? error.message : String(error) })
  }
}
/** An id for a held record known only by what was recorded for it: stable, and naming neither the account nor Core's id. */
function heldId(key: string, ref: string): string { return createHash('sha256').update('held\n' + key + '\n' + ref).digest('hex') }
type HeldRecord = { group: string; ref: string; dto: ServiceCredentialDto & { state: 'account_unavailable' } }
/**
 * Every attachment of `a` whose account cannot supply it now, as metadata to match slots by: its
 * profile's cached row while there is one (a locked or not-current profile keeps its cache), else
 * what {@link rememberRefs} recorded for it (a signed-out profile's cache is gone). One with
 * neither matches nothing. Main-only: what these say is never sent to the renderer.
 */
function heldRecords(a: Pick<LocalAgentDto, 'path' | 'kind'>): HeldRecord[] {
  const out: HeldRecord[] = []
  const cached = new Map<string, ServiceCredentialRow[]>()
  for (const v of resolve(a)) {
    if (v.available) continue
    const userId = profileOfKey(v.group)
    if (userId && !cached.has(userId)) cached.set(userId, repo.list(userId).filter(r => r.origin === 'cloud'))
    const row = userId ? cached.get(userId)!.find(r => r.cloud_id === v.ref) : undefined
    if (row) { out.push({ group: v.group, ref: v.ref, dto: { ...credentialDto(row), state: ACCOUNT_UNAVAILABLE } }); continue }
    const known = recordedRefs().get(v.group)?.get(v.ref)
    if (!known) continue
    out.push({ group: v.group, ref: v.ref, dto: { id: heldId(v.group, v.ref), origin: 'cloud', cloudId: v.ref, name: known.name, type: known.type, serviceUri: known.serviceUri,
      notes: null, status: 'complete', isPlaceholder: false, relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: null, hasValues: false, expiresAt: null,
      keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null, state: ACCOUNT_UNAVAILABLE } })
  }
  return out
}
/** The account a held record's group belongs to, as the composer's account row names it. */
function heldAccount(a: Pick<LocalAgentDto, 'path' | 'kind'>, group: string): UnavailableCredentialAccount {
  return unavailableAccount(group, profileOfKey(group), 'credentials', state(a).accounts[group]?.length ?? 0)
}
function retireAccount(account: Account): void {
  account.abort.abort(); account.epoch++; account.flight = null; account.synthetic = []; account.scheduler.stop()
  accounts.delete(account.key)
  failFlows(flow => flow.account === account, tokensCleared(account.userId) ? REAUTH_REQUIRED : ACCOUNT_CHANGED)
}
/** The profile is still a Cinna profile, not signed out, but its tokens are gone (a refused refresh cleared them). */
function tokensCleared(userId: string): boolean {
  const u = userRepo.list().find(row => row.id === userId)
  return u?.type === 'cinna_user' && !signedOut.has(userId) && !(u.cinnaAccessTokenEnc && u.cinnaRefreshTokenEnc)
}
/** Whether an agent has an issued key from this account attached that can still come back or rotate. */
function watchesKeys(account: Account): boolean {
  return allAgents().some(a => resolve(a).some(v => v.account === account && v.row && liveKey(v.row)))
}
/** Recompute the poll cadence; re-arm the timer when it shortens, so the first fast tick is not 5 minutes away. */
function updatePolling(account: Account): void {
  const fast = watchesKeys(account), shrinks = fast && !account.fast
  account.fast = fast
  if (shrinks) account.scheduler.reschedule()
}
function createAccount(value: AccountInfo): Account {
  const account: Account = { ...value, epoch: 0, abort: new AbortController(), syncError: null, lastSync: null, lastAttempt: null, synthetic: [], fast: false, flight: null,
    scheduler: createLocalScheduleScheduler(async (_scope, current) => { if (current() && accounts.get(account.key) === account) await syncAccount(account) }, () => account.fast ? FAST_POLL : SLOW_POLL) }
  account.scheduler.setSuspended(suspended)
  return account
}
/**
 * Recompute the eligible set; start/stop per-account sync and regenerate only agents attached to a changed account.
 * A profile that stopped being eligible (signed out, locked, deleted) is retired at once; the rest waits for the
 * keystore (an account's key needs its token's subject). Runs are chained so they apply in call order. Never rejects.
 */
let accountsRefresh: Promise<void> = Promise.resolve()
function refreshAccounts(): Promise<void> {
  if (!started) return Promise.resolve()
  retireIneligible()
  const run = accountsRefresh.then(applyEligible).catch((error: unknown) => {
    logger.warn('Credential accounts were not refreshed', { error: error instanceof Error ? error.message : String(error) })
  })
  accountsRefresh = run
  return run
}
function retireIneligible(): void {
  const users = new Set(eligibleUsers().map(u => u.id)), touched = new Set<string>()
  for (const account of [...accounts.values()]) if (!users.has(account.userId)) { retireAccount(account); touched.add(account.key) }
  if (!touched.size) return
  regenerate(a => Object.keys(state(a).accounts).some(key => touched.has(key)))
  changed()
}
async function applyEligible(): Promise<void> {
  if (!started) return
  const { found: next, subjects } = await eligible(), touched = new Set<string>()
  if (!started) return
  for (const account of [...accounts.values()]) {
    const wanted = next.get(account.key)
    if (!wanted || wanted.userId !== account.userId || wanted.origin !== account.origin) { retireAccount(account); touched.add(account.key) }
    else { account.label = wanted.label; account.detail = wanted.detail; account.serverUrl = wanted.serverUrl; account.name = wanted.name; account.email = wanted.email }
  }
  for (const [key, value] of next) {
    if (accounts.has(key)) continue
    const account = createAccount(value)
    accounts.set(key, account); touched.add(key)
    account.scheduler.start({ profileUserId: account.userId, settingsUserId: LOCAL })
  }
  // The eligible profiles' identities are known now, from the keystore read above: set before anything
  // regenerates or answers, so a profile rebound to another account never reads, for the length of the
  // other profiles' token reads, as still holding the old one (its row would say Re-authenticate, then
  // Open accounts).
  setEligibleIdentities(next, subjects)
  if (touched.size) regenerate(a => Object.keys(state(a).accounts).some(key => touched.has(key)))
  // Awaited, since what is pruned below reads them: the other, ineligible profiles' tokens are read
  // only to name accounts, and nothing above waits on them.
  await recordIdentities(next, subjects)
  // What no agent attaches under any more is forgotten (a deleted profile's names included).
  if (started) rememberRefs()
  changed()
}
/**
 * `light` (a waiting Google connect's poll): read the list and update the cache, and only when a row
 * actually changed fetch, regenerate and announce like a full pass. It joins a pass in flight as it
 * is; a full request joining a light pass asks for one more, full, pass.
 */
function syncAccount(account: Account, light = false): Promise<void> {
  const g = guard([account])
  if (account.flight?.epoch === account.epoch && account.flight.global === epoch) { if (!light) account.flight.again = true; return account.flight.promise }
  const flight = { global: epoch, epoch: account.epoch, promise: Promise.resolve(), again: false }
  account.flight = flight
  flight.promise = (async () => {
    let pass = light
    do { flight.again = false; await syncPass(account, g, pass); pass = false } while (flight.again && live(g))
  })().finally(() => { if (account.flight === flight) account.flight = null })
  return flight.promise
}
async function syncPass(account: Account, g: Guard, light = false): Promise<void> {
  if (!live(g)) return
  account.lastAttempt = Date.now()
  const errorBefore = account.syncError
  let dirty = false
  try {
    const response = await serviceCredentialCloud.list(account.userId, signal(account))
    check(g)
    if (!Array.isArray(response.items)) throw new Error('Invalid credential list.')
    const userId = account.userId, origin = account.origin
    const seen = new Set<string>(), previous = repo.list(userId)
    for (const item of response.items) {
      if (typeof item?.id !== 'string') throw new Error('Invalid credential identity.')
      const keyed = item.type === 'agent_api'
      // Core lists only issued keys owned by the caller. Anything else of this type is
      // not cached, and a cached copy is pruned below, so a Core bug cannot reach a file.
      if (keyed && (item.relation !== 'owned' || typeof item.key_status !== 'string' || !KEY_STATUS.test(item.key_status))) {
        logger.warn('Ignored an Agent API credential Core should not list', { userId, cloud_id: item.id.slice(0, 128) })
        continue
      }
      // Core decides what is usable locally and lists nothing else, so the list
      // is taken as the full local set: a record it stops listing is pruned below.
      seen.add(item.id)
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(item.id) || typeof item.name !== 'string' || typeof item.type !== 'string' || typeof item.revision !== 'string' || !['owned', 'shared'].includes(item.relation) || typeof item.local_use_allowed !== 'boolean' || typeof item.is_placeholder !== 'boolean' || !['complete', 'incomplete'].includes(item.status) || [item.notes, item.service_uri, item.owner_email].some(v => v !== null && typeof v !== 'string')) continue
      const id = createHash('sha256').update(userId + '\n' + origin + '\n' + item.id).digest('hex')
      const old = repo.get(id), previous = old ? stored(old) : undefined
      // The list is authoritative for key status: a delivery refusal (the backstop) holds only
      // until this pass, since a pause and resume can leave Core's revision where it was.
      const keyStatus: string | null = keyed ? item.key_status! : null
      // OAuth types (Google, `oauth2_app`): Core's authorization state, also authoritative here. Anything unknown reads as not authorized.
      const oauth = isOAuthAuthorizableType(item.type)
      const oauthStatus: OAuthCredentialStatus | null = oauth ? OAUTH_STATUSES.find(v => v === item.oauth_status) ?? 'pending_authorization' : null
      // Fail closed: a non-active key, or a Google record Core has not authorized, drops its cached token now and is never fetched while it stays so.
      const allowed = item.local_use_allowed, usable = allowed && (!keyed || keyStatus === 'active') && (!oauth || oauthStatus === 'ready')
      const facts = keyed && item.agent_api && typeof item.agent_api === 'object' ? item.agent_api : null
      const text = (v: unknown) => typeof v === 'string' ? v : null
      // `oauth2_app` facts the list carries (id and names; null: none). An older Core sends none of the fields: unknown.
      const app = item.type === OAUTH_APP_TYPE
      const listedName = (v: unknown) => oauthAppFacts({ oauth_app_name: v }).oauthAppName
      const sameAccount = (oauth ? text(item.granted_user_email)?.slice(0, 320) ?? null : null) === (previous?.grantedUserEmail ?? null)
      const metadata: StoredMetadata = { id, origin: 'cloud', cloudId: item.id, name: item.name, type: item.type, serviceUri: item.service_uri, notes: item.notes, status: item.status,
        isPlaceholder: item.is_placeholder, relation: item.relation, ownerEmail: item.owner_email, localUseAllowed: allowed, revision: item.revision, hasValues: false, expiresAt: null,
        keyStatus, agentApi: facts ? { producerName: text(facts.producer_name), issuerEmail: text(facts.issuer_email) } : null,
        oauthStatus, grantedUserEmail: oauth ? text(item.granted_user_email)?.slice(0, 320) ?? null : null,
        // `oauth2_app`: the list's app and user names decide. From an older Core they come only with a delivery and are
        // kept until the next one; those belong to the account delivered for, so a listing naming another drops them.
        oauthAppName: !app ? null : item.oauth_app_name !== undefined ? listedName(item.oauth_app_name) : sameAccount ? previous?.oauthAppName ?? null : null,
        grantedUserName: !app ? null : item.granted_user_name !== undefined ? listedName(item.granted_user_name) : sameAccount ? previous?.grantedUserName ?? null : null,
        // Absent stays absent: only a listed null says the record has no application.
        ...(app && (item.oauth_app_id === null || (typeof item.oauth_app_id === 'string' && ID.test(item.oauth_app_id))) ? { oauthAppId: item.oauth_app_id } : {}) }
      // A Secret file's facts: its last delivery's for this revision decide (null: it held no usable
      // file), and the next delivery replaces them. Core's listed `file_facts` stand in before the
      // first delivery and after a change on Core, so a slot's `filename` matches a record not yet
      // delivered and the per-agent total counts its size; facts only listed go when the list stops
      // carrying them. A record never listed with facts (an older Core, or null): as before.
      if (item.type === 'file') {
        const listed = listedFileFacts(item.file_facts), delivered = previous?.fileListed ? undefined : previous?.file
        const fromList = listed ? { filename: listed.filename, size: listed.size, sha256: listed.sha256, mimeType: null } : undefined
        const file = delivered === undefined ? fromList : delivered !== null && fromList && previous!.revision !== item.revision ? fromList : delivered
        if (file !== undefined) metadata.file = file
        if (file && file === fromList) metadata.fileListed = true
      }
      if (keyed) {
        // The list's non-secret facts win; the last delivery's fill the gaps (label). Never the token.
        const listed = keyStub({ ...facts })
        metadata.keyStub = Object.keys(listed).length ? keyStub({ ...previous?.keyStub, ...listed }) : previous?.keyStub
        // A refused delivery stays refused for this revision only.
        if (previous?.keyBlocked && previous.revision === item.revision) metadata.keyBlocked = previous.keyBlocked
        if (!usable && old?.payload_enc) logger.info('Issued key is not active; its cached token was dropped', { userId, cloud_id: item.id, key_status: keyStatus })
      }
      const expiry = keyed ? expiresAt(item.expires_at) ?? expiresAt(facts?.expires_at) : typeof item.expires_at === 'number' ? item.expires_at * 1000 : null
      const next = { id, user_id: userId, origin: 'cloud' as const, cloud_id: item.id, server_origin: origin, metadata: JSON.stringify(metadata), payload_enc: usable ? old?.payload_enc ?? null : null,
        // A kept payload keeps its seal and fingerprint with it.
        sealed: usable ? old?.sealed ?? 0 : 0, fingerprint: usable ? old?.fingerprint ?? null : null,
        payload_fetched_at: usable && old && credentialDto(old).revision === item.revision ? old.payload_fetched_at : null,
        expires_at: expiry, created_at: old?.created_at ?? Date.now(), updated_at: Date.now() }
      if (!old || old.metadata !== next.metadata || !!old.payload_enc !== !!next.payload_enc || old.payload_fetched_at !== next.payload_fetched_at || old.expires_at !== next.expires_at) dirty = true
      repo.put(next)
    }
    for (const row of previous) if (!seen.has(row.cloud_id!)) { repo.remove(row.id); dirty = true }
    if (!light || dirty) {
      // What the account's attached records are matched by once it cannot supply them (its cache gone).
      rememberRefs(account)
      const attachedIds = new Set(allAgents().flatMap(a => resolve(a).flatMap(v => v.account === account && v.row ? [v.row.id] : [])))
      // A record Core just could not get a token for is left alone for a while (tokenTiming.unavailableRetryMs).
      await fetchValues(account, repo.list(userId).filter(r => attachedIds.has(r.id) && deliverable(r) && !backedOff(r) && (!r.payload_enc || r.payload_fetched_at === null || (r.expires_at !== null && r.expires_at < Date.now() + 600_000))), g)
    }
    check(g); account.lastSync = Date.now(); account.syncError = null
  } catch (err) {
    if (!live(g)) return
    const failure = err as { code?: string; status?: number }
    account.syncError = failure.status === 403 ? 'permission_denied' : failure.code === 'reauth_required' ? 'reauth_required'
      : failure.status === 404 || failure.status === 405 ? 'not_supported'
        : failure.status && failure.status >= 500 ? 'server_error'
          : failure.code === 'invalid_response' ? 'invalid_response' : 'sync_failed'
    logger.warn('Credential sync failed for profile', { userId: account.userId, status: failure.status, code: account.syncError })
    if (account.syncError === 'reauth_required') account.scheduler.stop()
  }
  // A light pass that changed nothing (rows nor error) regenerates and announces nothing.
  if (live(g) && (!light || dirty || account.syncError !== errorBefore)) { updatePolling(account); regenerate(a => !!state(a).accounts[account.key]?.length); changed() }
}
function toAttachmentDto(v: Resolved, withoutLock = false): ServiceCredentialAttachmentDto {
  const account = v.group === 'local' ? undefined : accounts.get(v.group)
  const dtoState = v.available ? attachmentState(v.row, withoutLock) : 'account_unavailable'
  return { ref: v.ref, origin: v.origin, group: v.group, groupLabel: v.group === 'local' ? 'This computer' : account?.label ?? 'Signed-out account',
    credential: v.available && v.row ? credentialDto(v.row) : null, state: dtoState,
    serverUrl: account?.serverUrl ?? null, account: account ? { name: account.name, email: account.email } : null, ...sealedByOf(dtoState) }
}
/** `sealedBy` for a record another build sealed: which build can still open it (Credentials tab, Finish setup). */
function sealedByOf(state: ServiceCredentialAttachmentDto['state']): Pick<ServiceCredentialAttachmentDto, 'sealedBy'> {
  return state === 'sealed_other_build' ? { sealedBy: credentialsSealing.sealedBy() } : {}
}

/** The current profile's account, when it is a signed-in Cinna account: the one the team library belongs to. */
function activeAccount(): Account | undefined {
  if (currentUser === LOCAL || currentUser !== getProfileScopeUserId()) return undefined
  return accountOf(currentUser)
}
function spec(slot: LocalAgentCredentialState): SlotSpec { return { name: slot.name, type: slot.type, serviceUri: slot.serviceUri ?? null, filename: slot.filename ?? null } }
/**
 * `.env` fills the slot as the scanner judges it: every expected name has a value, or, for a slot
 * that declares no `fields` (no expected names), some name under its prefix does.
 */
function envFilled(slot: LocalAgentCredentialState): boolean {
  return envSlotFilled(slot)
}
/** The scanner's verdict on a slot, restated: what Finish setup shows and auto-attach skips. */
function slotState(slot: LocalAgentCredentialState): CredentialSetupSlot['state'] {
  // Held by an account that cannot supply it now: not missing, so nothing attaches a duplicate unasked.
  // A sealed record is attached and only waits for an unseal (Credentials tab): connected, so
  // auto-attach never adds a second record for the slot. One another build sealed is not missing
  // either (no second record), nor connected (the agent cannot read it): its values are entered again.
  if (slot.attachment) {
    const s = slot.attachment.state
    return s === 'ready' || s === 'sealed' ? 'connected' : s === ACCOUNT_UNAVAILABLE ? ACCOUNT_UNAVAILABLE : s === 'sealed_other_build' ? 'other_build' : 'missing'
  }
  return envFilled(slot) ? 'env' : 'missing'
}
/**
 * Replace one group's attachments with `refsOf(current)`, computed under the agent's lock so an
 * append never drops a reference written in between. One state write and one materialization.
 * `queue: false` refuses (`turn_in_progress`) instead of waiting for a running turn. `'held'`: the caller
 * already holds the agent (Credentials Lock protection: exclusive, or shared beside a turn for a locked agent). A ref that
 * survives keeps its entry as it was (its `auto` mark with it); `autoOf` marks a newly added one.
 */
/** A local `file` record's decoded size, from its metadata (derived in main at save); 0 for any other record. */
function localFileSize(row: ServiceCredentialRow | undefined): number {
  if (!row || row.origin !== 'local') return 0
  const m = credentialDto(row)
  return m.type === 'file' ? m.file?.size ?? 0 : 0
}
/** The secret files of these local references together, `except` one record (being replaced). */
function localFilesTotal(refs: string[], except?: string): number {
  return [...new Set(refs)].filter(ref => ref !== except).reduce((sum, ref) => sum + localFileSize(repo.get(ref)), 0)
}
/**
 * The agent's attached Core `file` records together, as the per-agent cap counts them beside its
 * local ones: each by its last delivery's size, or Core's listed `file_facts` before one. A record
 * whose size is not known yet (an older Core, never delivered) counts 0.
 */
function cloudFilesTotal(a: Pick<LocalAgentDto, 'path' | 'kind'>): number {
  return resolve(a).reduce((sum, v) => {
    if (v.origin !== 'cloud' || !v.row) return sum
    const m = credentialDto(v.row)
    return sum + (m.type === 'file' ? m.file?.size ?? 0 : 0)
  }, 0)
}
async function writeAttachments(id: string, group: string, refsOf: (before: ServiceCredentialAttachmentRef[]) => string[], queue: boolean | 'held' = true,
  autoOf: (ref: string) => ServiceCredentialAttachmentRef['auto'] = () => undefined): Promise<ServiceCredentialAttachmentDto[]> {
  const a = agent(id)
  const valid = (refs: unknown): refs is string[] => Array.isArray(refs) && !refs.some(r => typeof r !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(r))
  const current = (): ServiceCredentialAttachmentRef[] => { const s = state(a); return group === 'local' ? s.local : s.accounts[group] ?? [] }
  if (typeof group !== 'string' || !valid(refsOf(current()))) throw new Error('Invalid attachment references.')
  const account = group === 'local' ? undefined : accounts.get(group)
  // A signed-out or deleted account's intent can only shrink: removals need no
  // rows, tokens or fetch, and a deleted profile's key may never be eligible again.
  const inert = group !== 'local' && !account
  if (inert && (!/^[a-f0-9]{16}$/.test(group) || refsOf(current()).some(ref => !(state(a).accounts[group] ?? []).some(v => v.ref === ref)))) throw new Error('Sign in to that account to change its credentials.')
  const g = guard(account ? [account] : [])
  const locked = <T,>(fn: () => Promise<T>): Promise<T> =>
    queue === 'held' ? fn() : queue ? turnLock.withQueuedLock(id, 'credentials', new AbortController().signal, fn) : turnLock.withLock(id, 'credentials', fn)
  await locked(async () => {
    check(g)
    const s = state(a), before = group === 'local' ? s.local : s.accounts[group] ?? []
    const refs = refsOf(before)
    if (!valid(refs)) throw new Error('Invalid attachment references.')
    if (refs.length) secure()
    if (refs.length && a.kind === 'kit') await checkCredentialPaths(a.path)
    check(g)
    const available = inert ? [] : account ? repo.list(account.userId).filter(r => r.origin === 'cloud') : repo.list(LOCAL).filter(r => r.origin === 'local')
    for (const ref of refs.filter(ref => !before.some(v => v.ref === ref))) {
      const row = available.find(r => (account ? r.cloud_id : r.id) === ref)
      if (!row) throw new Error('Credential is no longer available.')
      if (!credentialDto(row).localUseAllowed) throw new Error('The owner has not allowed use on this computer.')
    }
    if (group === 'local') {
      // Core's per-agent cap on secret files; only a change that grows an agent's total past it is refused.
      // The agent's Core files count too: they take the same room in its folder (or broker set).
      const cloud = cloudFilesTotal(a), total = localFilesTotal(refs) + cloud, was = localFilesTotal(before.map(v => v.ref)) + cloud
      if (secretFilesOverTotal(total) && total > was) throw secretFilesTotalRefusal([{ agentName: a.name || a.id, total }], false)
    }
    const next = [...new Set(refs)].map(ref => {
      const kept = before.find(v => v.ref === ref), auto = kept ? undefined : autoOf(ref)
      return kept ?? (auto ? { ref, auto } : { ref })
    })
    if (group === 'local') s.local = next
    else if (next.length) s.accounts[group] = next
    else delete s.accounts[group]
    desktopStateService.patch(a.path, a.kind, { serviceCredentials: s })
    // Local records need none: only an account's can become unavailable.
    if (group !== 'local') rememberRefs(account)
    await materialize(a, true)
  })
  if (account) updatePolling(account)
  // Seals follow the attachment (Phase 2); the interactive callers await it themselves.
  void reconcileSeals()
  changed(); return serviceCredentialService.attachments(id)
}

/**
 * One `writeAttachments` without waiting for a running turn: a turn (shared hold) refuses at once,
 * while an exclusive holder — another short write (a credential regeneration, a sharing verb) — is
 * retried for a few seconds, never queued.
 */
async function writeWithoutWaiting(id: string, write: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await write(); return }
    catch (error) {
      if ((error as { code?: string }).code !== 'turn_in_progress' || !turnLock.isExclusivelyLocked(id) || attempt >= AUTO_ATTACH_RETRIES) throw error
      await new Promise(resolve => setTimeout(resolve, AUTO_ATTACH_RETRY_MS))
    }
  }
}
/**
 * Append `added` to the account's group without waiting for a running turn ({@link writeWithoutWaiting}).
 * `keep` filters the additions once more under the lock, on the fresh state and given what this write
 * appends before it; `autoOf` marks what it appends. The answer is what was appended.
 */
async function appendWithoutWaiting(id: string, account: Account, added: string[], keep: (ref: string, appendedSoFar: readonly string[]) => boolean = () => true,
  autoOf: (ref: string) => ServiceCredentialAttachmentRef['auto'] = () => undefined): Promise<string[]> {
  let appended: string[] = []
  const append = (before: ServiceCredentialAttachmentRef[]) => {
    appended = []
    for (const ref of added) if (!before.some(v => v.ref === ref) && keep(ref, appended)) appended.push(ref)
    return [...before.map(v => v.ref), ...appended]
  }
  await writeWithoutWaiting(id, () => writeAttachments(id, account.key, append, false, autoOf))
  return appended
}
/**
 * Whether a marketplace plugin pinned and on for `a` is not delivered (not on this computer yet, or
 * its cached copy was changed): its slots cannot be read, and one of them may be the slot.
 */
function pluginSlotsUnknown(a: LocalAgentDto): boolean {
  const pins = pluginPinsOf(a.manifest)
  if (!pins.length) return false
  const off = pluginsOffFor(a.id), delivered = new Set((a.pluginCredentials ?? []).map(p => p.plugin))
  return pins.some(pin => !off.has(pin.name) && !delivered.has(pin.name))
}
/**
 * The auto-attached entries of `a` (account groups only; only `autoAttachSkills` marks) that nothing
 * uses any more: no skill and no delivered marketplace plugin on the agent declares their slot (a plugin
 * removed, turned off, or one whose skill was turned off), and no agent credential slot is judged by
 * their record. Null when the agent's skill slots cannot be known: a pinned catalog or marketplace skill,
 * or a pinned plugin, not on this computer declares slots nobody can read, and one of them may be the slot.
 */
function unusedAutoEntries(a: LocalAgentDto): Map<string, Set<string>> | null {
  if ((a.skills ?? []).some(skill => (skill.source === 'catalog' || skill.source === 'marketplace') && skill.path === '')) return null
  if (pluginSlotsUnknown(a)) return null
  // Every declared slot, deliverable or not: a skill held back by a clash may still be fixed, and keeping is the safe side.
  const declared = new Set([
    ...(a.skills ?? []).flatMap(skill => skill.credentials.map(c => c.slot)),
    ...(a.pluginCredentials ?? []).flatMap(plugin => plugin.credentials.map(c => c.slot))
  ])
  const judged = new Set(a.credentials.flatMap(slot => slot.attachment ? [slot.attachment.credentialId] : []))
  const resolved = resolve(a)
  const out = new Map<string, Set<string>>()
  for (const [group, list] of Object.entries(state(a).accounts)) {
    for (const entry of list) {
      if (!entry.auto || declared.has(entry.auto.slot)) continue
      const row = resolved.find(v => v.group === group && v.ref === entry.ref)?.row
      if (row && judged.has(row.id)) continue
      if (!out.has(group)) out.set(group, new Set())
      out.get(group)!.add(entry.ref)
    }
  }
  return out
}
/** Every available attachment as metadata with its state: what the scanner judges slots by. */
function attachedMetadata(a: Pick<LocalAgentDto, 'path' | 'kind'>): (ServiceCredentialDto & { state: ServiceCredentialAttachmentDto['state'] })[] {
  const withoutLock = !lockSetting(a)
  return resolve(a).flatMap(v => v.available && v.row ? [{ ...credentialDto(v.row), state: attachmentState(v.row, withoutLock) }] : [])
}
function withoutState(record: ServiceCredentialDto & { state: string }): ServiceCredentialDto {
  const { state: _state, ...dto } = record
  return dto
}
function provisionKey(account: Account, revision: { packageUuid: string; revisionNumber: number }): string {
  return `${account.key}/${revision.packageUuid.toLowerCase()}/${revision.revisionNumber}`
}
/**
 * `provision-local` for one pinned catalog skill revision: Core shares the publisher's credentials for
 * a local install with this account (idempotent, no values). Best effort: a failure is logged, and
 * answered as null.
 */
async function provisionRevision(account: Account, revision: { packageUuid: string; revisionNumber: number }): Promise<SkillProvisionSlot[] | null> {
  try {
    const answer = await serviceCredentialCloud.provisionLocal(account.userId, revision.packageUuid, revision.revisionNumber, signal(account))
    if (!Array.isArray(answer?.slots)) throw new Error('Invalid provision response.')
    const slots: SkillProvisionSlot[] = answer.slots.flatMap(item =>
      typeof item?.slot === 'string' && typeof item.type === 'string' && PROVISION_OUTCOMES.includes(item.outcome as SkillProvisionOutcome)
        ? [{ slot: item.slot, type: item.type, providedBy: typeof item.provided_by === 'string' ? item.provided_by : 'user',
          outcome: item.outcome as SkillProvisionOutcome, credentialId: typeof item.credential_id === 'string' ? item.credential_id : null }]
        : [])
    provisioned.set(provisionKey(account, revision), slots)
    return slots
  } catch (error) {
    const failure = error as { status?: number; code?: string }
    logger.info('Could not provision a catalog skill’s credentials for this computer', { revision: revision.revisionNumber, status: failure.status, code: failure.code })
    return null
  }
}
/** The last `provision-local` outcome for this slot under the account, from any of its declaring revisions. */
function provisionOf(account: Account | undefined, slot: SkillSlot): SkillProvisionOutcome | null {
  if (!account) return null
  for (const revision of slot.catalog) {
    const found = provisioned.get(provisionKey(account, revision))?.find(item => item.slot === slot.slot && item.type === slot.type)
    if (found) return found.outcome
  }
  return null
}

/**
 * One agent's Google connect (New in Attach credential, or Reconnect), owned here so it survives the
 * modal closing. The consent URL stays in main: it opens the browser, and is never sent to the renderer.
 */
interface Flow {
  dto: OAuthConnectFlow
  account: Account; accountEpoch: number
  url: string
  timer: ReturnType<typeof setTimeout> | null
  /** The record's status and revision when the flow began: a reconnect of a ready record succeeds only once its grant changed. */
  start: { status: OAuthCredentialStatus | null; revision: string | null }
}
const flows = new Map<string, Flow>()
/** The latest start per agent: an older start whose Core answer arrives late does not become the flow. */
const flowStarts = new Map<string, number>()
let flowSeq = 0
/** How often a waiting connect polls Core's list, and its longest window (Core's state lives 10 minutes). Tests shorten both. */
export const oauthFlowTiming = { pollMs: 2_000, windowMs: 600_000 }
const ID = /^[a-zA-Z0-9_-]{1,128}$/
function coded(code: string, message: string): Error { return Object.assign(new Error(message), { code }) }
/** Core's coded refusal (`{detail: {code, message}}`), or a fixed sentence for an uncoded one. */
function refusalOf(answer: CinnaSendResult): { code: string; message: string } {
  const detail = (answer.body as { detail?: unknown } | null)?.detail
  if (detail && typeof detail === 'object' && typeof (detail as { code?: unknown }).code === 'string') {
    const { code, message } = detail as { code: string; message?: unknown }
    return { code: code.slice(0, 64), message: typeof message === 'string' && message ? message.slice(0, 300) : 'Cinna refused the request.' }
  }
  if (answer.status === 429) return { code: 'rate_limited', message: 'Too many requests to Cinna. Try again in a minute.' }
  if (answer.status === 403) return { code: 'permission_denied', message: 'Cinna refused the request for this app.' }
  return { code: 'request_failed', message: `Cinna answered ${answer.status}.` }
}
/**
 * Core's `{credential_id, authorization_url, expires_at, service_uri}`; the URL must be https (http only to
 * this computer). `serviceUri` is the record's, `undefined` when Core sent none (a Core older than slot-targeted
 * Authorize).
 */
function authorizationOf(body: unknown): { credentialId: string; url: string; expiresAt: number; serviceUri: string | null | undefined } | null {
  const b = body as Record<string, unknown> | null
  if (!b || typeof b.credential_id !== 'string' || !ID.test(b.credential_id) || typeof b.authorization_url !== 'string' || typeof b.expires_at !== 'number' || !Number.isFinite(b.expires_at)) return null
  let url: URL
  try { url = new URL(b.authorization_url) } catch { return null }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return null
  const serviceUri = typeof b.service_uri === 'string' || b.service_uri === null ? b.service_uri : undefined
  return { credentialId: b.credential_id, url: url.toString(), expiresAt: b.expires_at * 1000, serviceUri }
}
function flowCurrent(flow: Flow): boolean { return flows.get(flow.dto.agentId) === flow && flow.dto.state === 'waiting' }
function flowAccountLive(flow: Flow): boolean { return accounts.get(flow.account.key) === flow.account && flow.account.epoch === flow.accountEpoch }
function stopFlow(flow: Flow): void { if (flow.timer) clearTimeout(flow.timer); flow.timer = null }
function settleFlow(flow: Flow, state: 'failed' | 'attached', error: { code: string; message: string } | null): void {
  stopFlow(flow)
  if (!flowCurrent(flow)) return
  flow.dto = { ...flow.dto, state, error }
  logger.info('Google connect ended', { agentId: flow.dto.agentId, state, code: error?.code })
  changed()
}
/** Waiting flows the filter picks fail with `error` (account retired, profile switched). */
function failFlows(filter: (flow: Flow) => boolean, error: { code: string; message: string }): void {
  for (const flow of [...flows.values()]) if (flow.dto.state === 'waiting' && filter(flow)) settleFlow(flow, 'failed', error)
}
const ACCOUNT_CHANGED = { code: 'account_changed', message: 'The account changed. Start the connection again.' }
const REAUTH_REQUIRED = { code: 'reauth_required', message: 'Sign in to Cinna again, then connect once more.' }
function schedulePoll(flow: Flow): void {
  stopFlow(flow)
  flow.timer = setTimeout(() => { flow.timer = null; void pollFlow(flow) }, oauthFlowTiming.pollMs)
}
/** One poll: a light sync of the account's list (the cache follows), then judge the record. */
async function pollFlow(flow: Flow): Promise<void> {
  if (!flowCurrent(flow)) return
  if (!flowAccountLive(flow)) return settleFlow(flow, 'failed', ACCOUNT_CHANGED)
  const account = flow.account
  // Suspended (sleep): no sync, the window still runs.
  if (!suspended) await syncAccount(account, true).catch(() => undefined)
  if (!flowCurrent(flow)) return
  if (!flowAccountLive(flow)) return settleFlow(flow, 'failed', ACCOUNT_CHANGED)
  if (account.syncError === 'reauth_required') return settleFlow(flow, 'failed', REAUTH_REQUIRED)
  const row = repo.list(account.userId).find(r => r.origin === 'cloud' && r.cloud_id === flow.dto.credentialId)
  const m = row ? stored(row) : null
  if (m?.oauthStatus === 'ready' && (flow.start.status !== 'ready' || m.revision !== flow.start.revision)) return finishFlow(flow)
  if (Date.now() >= flow.dto.expiresAt) return settleFlow(flow, 'failed', { code: 'timeout', message: `The ${flow.dto.provider} sign-in was not finished in time. Try again.` })
  schedulePoll(flow)
}
/** Ready on Core: append it to the agent's group (a reconnect is attached already), then `attached`. */
async function finishFlow(flow: Flow): Promise<void> {
  stopFlow(flow)
  const { agentId, group } = flow.dto, ref = flow.dto.credentialId!
  try {
    const a = agent(agentId)
    if ((state(a).accounts[group] ?? []).some(v => v.ref === ref)) {
      // A reconnect is attached already: fetch its token now (the light poll may have skipped or failed it), then regenerate.
      const account = accounts.get(group), row = account && repo.list(account.userId).find(r => r.origin === 'cloud' && r.cloud_id === ref)
      if (account && row && deliverable(row)) await fetchValues(account, [row], guard([account])).catch(error => logger.warn('Reconnected credential not fetched yet', { agentId, error: String(error) }))
      queue(a)
    }
    // Decided again under the lock: a flow canceled meanwhile attaches nothing.
    else await writeAttachments(agentId, group, before => [...before.map(v => v.ref), ...(flowCurrent(flow) && !before.some(v => v.ref === ref) ? [ref] : [])])
  } catch (error) {
    return settleFlow(flow, 'failed', { code: (error as { code?: unknown }).code && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'attach_failed',
      message: error instanceof Error ? error.message : 'The credential could not be attached.' })
  }
  settleFlow(flow, 'attached', null)
}
/**
 * Where a flow came from beyond its record: `slot`, the slot an Authorize was clicked for (Finish setup, the
 * composer); `serviceUri`, the Service URI a New gives the record; `unattached`, a reconnect of an owned record
 * that is not attached yet (a slot's not-ready record), which the flow appends once ready, as for a New.
 */
interface FlowOrigin { slot?: string | null; serviceUri?: string; unattached?: boolean; oauthApp?: OAuthAppDto }
/** Who a flow signs in with, for its wording: Google, the record's OAuth application, or a neutral name when it is not known yet. */
const NEUTRAL_PROVIDER = 'OAuth application'
function providerOf(type: string, appName: string | null | undefined): string { return isGoogleOAuthType(type) ? 'Google' : appName || NEUTRAL_PROVIDER }
/** Create (ref null) or reconnect (ref = Core id): ask Core for the consent URL, open it, start polling. */
async function startFlow(agentId: string, group: string, type: unknown, ref: string | null, origin: FlowOrigin = {}): Promise<OAuthConnectFlow> {
  const a = agent(agentId)
  if (typeof group !== 'string' || group === 'local') throw coded('invalid_group', 'Sign-in credentials live in a Cinna account, not on this computer.')
  const account = accounts.get(group)
  if (!account) throw coded('account_unavailable', 'Sign in to that account to connect this credential.')
  let start: Flow['start'] = { status: null, revision: null }
  let kind: string, provider: string
  if (ref === null) {
    if (typeof type !== 'string' || !isOAuthAuthorizableType(type)) throw coded('unsupported_type', 'That credential type cannot be connected by signing in.')
    if (type === OAUTH_APP_TYPE && !origin.oauthApp) throw coded('oauth_app_required', 'Choose which OAuth application to sign in with.')
    kind = type
    provider = providerOf(type, origin.oauthApp?.name)
  } else {
    if (typeof ref !== 'string' || !ID.test(ref) || (!origin.unattached && !(state(a).accounts[group] ?? []).some(v => v.ref === ref))) throw coded('not_attached', 'That credential is not attached to this agent.')
    const row = repo.list(account.userId).find(r => r.origin === 'cloud' && r.cloud_id === ref)
    if (!row || !isOAuth(stored(row))) throw coded('unsupported_type', 'Only a credential you sign in to can be reconnected.')
    const m = stored(row)
    kind = m.type
    provider = providerOf(m.type, origin.oauthApp?.name ?? m.oauthAppName)
    start = { status: m.oauthStatus, revision: m.revision }
  }
  // A new flow replaces the agent's previous one at once, whatever Core answers; every exit
  // below announces it, so the renderer never keeps showing a flow main has dropped.
  const previous = flows.get(agentId)
  if (previous) { stopFlow(previous); flows.delete(agentId) }
  try { return await requestFlow(agentId, group, account, kind, provider, ref, start, origin) }
  catch (error) { if (previous) changed(); throw error }
}
async function requestFlow(agentId: string, group: string, account: Account, kind: string, provider: string, ref: string | null, start: Flow['start'], origin: FlowOrigin): Promise<OAuthConnectFlow> {
  const seq = ++flowSeq, accountEpoch = account.epoch
  flowStarts.set(agentId, seq)
  let answer: CinnaSendResult
  try {
    answer = ref === null ? await serviceCredentialCloud.createOAuth(account.userId, kind, signal(account), { serviceUri: origin.serviceUri, oauthAppId: kind === OAUTH_APP_TYPE ? origin.oauthApp?.id : undefined })
      : await serviceCredentialCloud.authorizeOAuth(account.userId, ref, signal(account), origin.oauthApp?.id)
  }
  catch (error) {
    const code = (error as { code?: unknown }).code
    throw coded(typeof code === 'string' ? code : 'request_failed', typeof code === 'string' && error instanceof Error ? error.message : 'Cinna could not be reached. Try again.')
  }
  if (flowStarts.get(agentId) !== seq) throw coded('superseded', 'Another sign-in for this agent started.')
  if (accounts.get(group) !== account || account.epoch !== accountEpoch) throw coded(ACCOUNT_CHANGED.code, ACCOUNT_CHANGED.message)
  if (!answer.ok) {
    const r = refusalOf(answer)
    // The application list this choice came from is stale.
    if (r.code === 'oauth_app_disabled' || r.code === 'oauth_app_not_found') forgetOAuthApps(account)
    throw coded(r.code, r.message)
  }
  const auth = authorizationOf(answer.body)
  if (!auth || (ref !== null && auth.credentialId !== ref)) throw coded('invalid_response', 'Cinna sent an answer this app cannot use.')
  if (ref === null && origin.serviceUri && auth.serviceUri !== origin.serviceUri) {
    // An older Core ignores the Service URI: the record then fills no strict slot, but the connect still goes on.
    logger.warn(auth.serviceUri === undefined ? 'Cinna did not say which Service URI the Google credential got; it may not fill the slot'
      : 'Cinna gave the Google credential another Service URI than the slot’s', { agentId, type: kind })
  }
  if (ref === null) {
    // Core may hand back the caller's pending record of this type; judge success against what is cached now.
    const row = repo.list(account.userId).find(r => r.origin === 'cloud' && r.cloud_id === auth.credentialId)
    if (row) start = { status: stored(row).oauthStatus, revision: stored(row).revision }
  }
  const flow: Flow = { dto: { id: randomUUID(), agentId, group, type: kind as OAuthConnectFlow['type'], oauthAppId: kind === OAUTH_APP_TYPE ? origin.oauthApp?.id ?? null : null, provider,
    credentialId: auth.credentialId, reconnect: ref !== null, slot: origin.slot ?? null, state: 'waiting', error: null,
    expiresAt: Math.min(auth.expiresAt, Date.now() + oauthFlowTiming.windowMs) }, account, accountEpoch, url: auth.url, timer: null, start }
  flows.set(agentId, flow)
  logger.info('Google connect started', { agentId, reconnect: ref !== null, type: kind, slot: origin.slot ?? null })
  try { await runtimeHost.shell.openExternal(auth.url) }
  catch (error) { logger.warn('Could not open the browser for a Google connect', { agentId, error: error instanceof Error ? error.message : String(error) }) }
  if (flowCurrent(flow)) schedulePoll(flow)
  changed()
  return { ...flow.dto }
}

/** Each account's OAuth applications, read at most every `OAUTH_APPS_TTL` (the attach modal, Finish setup and the composer ask often). */
const OAUTH_APPS_TTL = 60_000
const oauthAppsCache = new Map<string, { account: Account; epoch: number; at: number; apps: OAuthAppDto[] }>()
/** The account's enabled OAuth applications from Core; `fresh` bypasses the cache (an Authorize decides with it). Refusals are thrown coded. */
async function oauthAppsOfAccount(account: Account, fresh = false): Promise<OAuthAppDto[]> {
  const hit = oauthAppsCache.get(account.key)
  if (!fresh && hit && hit.account === account && hit.epoch === account.epoch && Date.now() - hit.at < OAUTH_APPS_TTL) return hit.apps.map(v => ({ ...v }))
  const epoch = account.epoch
  let answer: Awaited<ReturnType<typeof serviceCredentialCloud.oauthApps>>
  try { answer = await serviceCredentialCloud.oauthApps(account.userId, signal(account)) }
  catch (error) {
    const code = (error as { code?: unknown }).code
    throw coded(code === 'reauth_required' ? 'reauth_required' : 'request_failed', code === 'reauth_required' ? REAUTH_REQUIRED.message : 'Cinna could not be reached. Try again.')
  }
  if (accounts.get(account.key) !== account || account.epoch !== epoch) throw coded(ACCOUNT_CHANGED.code, ACCOUNT_CHANGED.message)
  if (!answer.ok) { const r = refusalOf(answer); throw coded(r.code, r.message) }
  if (!answer.apps) throw coded('request_failed', 'Cinna sent an answer this app cannot use.')
  oauthAppsCache.set(account.key, { account, epoch, at: Date.now(), apps: answer.apps })
  return answer.apps.map(v => ({ ...v }))
}
/** Each account's matches per Service URI (`account.key` + `\n` + URI), as {@link oauthAppsCache}; `apps: null` = Core does not match. */
const oauthAppsMatchCache = new Map<string, { account: Account; epoch: number; at: number; apps: OAuthAppDto[] | null }>()
/** Drop the account's cached application lists (a refusal said one is stale). */
function forgetOAuthApps(account: Account): void {
  oauthAppsCache.delete(account.key)
  for (const key of [...oauthAppsMatchCache.keys()]) if (key.startsWith(`${account.key}\n`)) oauthAppsMatchCache.delete(key)
}
/**
 * The account's enabled OAuth applications that serve `serviceUri` (Core's match, longest prefix first, kept in its
 * order), cached like {@link oauthAppsOfAccount}; `fresh` bypasses the cache (an Authorize decides with it). Null when
 * Core cannot match: one that predates the call (404) or refuses the URI (422) — the caller falls back to the whole
 * list. Other refusals are thrown coded.
 */
async function oauthAppsMatching(account: Account, serviceUri: string, fresh = false): Promise<OAuthAppDto[] | null> {
  const key = `${account.key}\n${serviceUri}`
  const hit = oauthAppsMatchCache.get(key)
  if (!fresh && hit && hit.account === account && hit.epoch === account.epoch && Date.now() - hit.at < OAUTH_APPS_TTL) return hit.apps ? hit.apps.map(v => ({ ...v })) : null
  const epoch = account.epoch
  let answer: Awaited<ReturnType<typeof serviceCredentialCloud.oauthAppsMatch>>
  try { answer = await serviceCredentialCloud.oauthAppsMatch(account.userId, serviceUri, signal(account)) }
  catch (error) {
    const code = (error as { code?: unknown }).code
    throw coded(code === 'reauth_required' ? 'reauth_required' : 'request_failed', code === 'reauth_required' ? REAUTH_REQUIRED.message : 'Cinna could not be reached. Try again.')
  }
  if (accounts.get(account.key) !== account || account.epoch !== epoch) throw coded(ACCOUNT_CHANGED.code, ACCOUNT_CHANGED.message)
  let apps: OAuthAppDto[] | null
  if (!answer.ok && (answer.status === 404 || answer.status === 422)) apps = null
  else if (!answer.ok) { const r = refusalOf(answer); throw coded(r.code, r.message) }
  else if (!answer.apps) throw coded('request_failed', 'Cinna sent an answer this app cannot use.')
  else apps = answer.apps
  if (apps === null) logger.info('Cinna does not match OAuth applications by Service URI; offering every application', { status: answer.status })
  oauthAppsMatchCache.set(key, { account, epoch, at: Date.now(), apps })
  return apps ? apps.map(v => ({ ...v })) : null
}
/**
 * A marketplace plugin or marketplace skill declares the slot, alone or beside another skill. Only such a slot is
 * refused when Core matches nothing; one that only catalog or local skills declare then takes any application.
 */
function fromMarketplace(setup: Pick<CredentialSetupDto, 'skillSlots'>, target: { serviceUri: string; type: string; skillSlot: boolean }): boolean {
  return target.skillSlot && setup.skillSlots.some(v => v.slot === target.serviceUri && v.type === target.type && v.marketplace)
}
/**
 * The OAuth application for an `oauth2_app` skill or plugin slot when the caller chose none (D5): the only one Core
 * matches to the slot's Service URI; several are refused with `oauth_app_choice`, and none with
 * `no_matching_oauth_app` for a slot a marketplace plugin or skill declares (`marketplaceSlot`). Undefined when Core cannot match,
 * or matched none for a slot nothing from a marketplace declares: the caller chooses as for any slot. Read fresh.
 */
async function matchedOAuthApp(account: Account, serviceUri: string, marketplaceSlot: boolean, several = 'Choose which OAuth application to sign in with.'): Promise<OAuthAppDto | undefined> {
  const matched = await oauthAppsMatching(account, serviceUri, true)
  if (matched === null) return undefined
  if (matched.length === 1) return matched[0]
  if (!matched.length && !marketplaceSlot) return undefined
  if (!matched.length) throw coded(NO_MATCHING_OAUTH_APP, `No OAuth application on this Cinna server serves ${serviceUri}. Ask an administrator.`)
  throw coded('oauth_app_choice', several)
}
/** The OAuth application to sign in with: the caller's choice, else the only enabled one. Read fresh. */
async function chooseOAuthApp(account: Account, oauthAppId: string | null | undefined, several = 'Choose which OAuth application to sign in with.'): Promise<OAuthAppDto> {
  const apps = await oauthAppsOfAccount(account, true)
  if (oauthAppId !== undefined && oauthAppId !== null) {
    const chosen = apps.find(v => v.id === oauthAppId)
    if (!chosen) throw coded('oauth_app_not_found', 'That OAuth application is no longer available on Cinna.')
    return chosen
  }
  if (apps.length === 1) return apps[0]
  if (!apps.length) throw coded('no_oauth_apps', 'No OAuth application is set up on Cinna yet. Ask an administrator to register one.')
  throw coded('oauth_app_choice', several)
}
/** The record's own application, which an Authorize that renews it keeps (see `CredentialSetupSlot.renewsApp`). */
function renewsApp(oauth: SlotOAuthAction | null, renew: ServiceCredentialDto | null): { renewsApp?: string } {
  return oauth && renew?.type === OAUTH_APP_TYPE && typeof renew.oauthAppId === 'string' ? { renewsApp: renew.oauthAppName || renew.name } : {}
}
/**
 * The record an Authorize for one slot renews rather than creating another: an owned Google record of the
 * active account whose grant is not ready and that the slot is judged by (attached) or would take (its
 * `notReady`), first found in `candidates`. A shared one is its owner's to reconnect, so it is never picked.
 */
function renewable(account: Account | undefined, candidates: (ServiceCredentialDto | null | undefined)[]): ServiceCredentialDto | null {
  if (!account) return null
  const cached = repo.list(account.userId)
  // A record whose OAuth application is turned off is never renewed: signing in again cannot fix it.
  return candidates.find((m): m is ServiceCredentialDto => !!m && m.origin === 'cloud' && !!m.cloudId && m.relation === 'owned' && isOAuth(m) && oauthUnavailable(m) && m.oauthStatus !== 'app_disabled'
    && cached.some(r => r.origin === 'cloud' && r.cloud_id === m.cloudId)) ?? null
}
/** A missing Google OAuth slot's button: Reconnect when it would renew a record whose Google access expired, else Authorize. */
function slotOAuth(type: string, missing: boolean, renew: ServiceCredentialDto | null): SlotOAuthAction | null {
  if (!missing || !isOAuthAuthorizableType(type)) return null
  return renew?.oauthStatus === 'reauth_required' ? 'reconnect' : 'authorize'
}
/**
 * The Authorize target `slotKey` names (an agent slot's name, or `skill:<slot>`), as Finish setup shows it; null when no slot has that key.
 * `skillSlot`: a skill or plugin declares it (an agent slot: with the same type and Service URI), so its OAuth application is matched by Service URI.
 */
function slotTarget(a: LocalAgentDto, setup: CredentialSetupDto, slotKey: string): { type: string; serviceUri: string; skillSlot: boolean; missing: boolean; judged: (ServiceCredentialDto | null)[] } | null {
  if (slotKey.startsWith('skill:')) {
    const name = slotKey.slice('skill:'.length)
    const declared = setup.skillSlots.filter(slot => slot.slot === name)
    // One Service URI two skills declare with different types: the missing Google one is the one to authorize.
    const slot = declared.find(v => isOAuthAuthorizableType(v.type) && v.state === 'missing') ?? declared.find(v => isOAuthAuthorizableType(v.type)) ?? declared.find(v => v.state === 'missing') ?? declared[0]
    // Sealed by another build: entered again, never authorized into a second record.
    return slot ? { type: slot.type, serviceUri: slot.slot, skillSlot: true, missing: slot.state === 'missing' || slot.state === ACCOUNT_UNAVAILABLE, judged: [slot.attached?.credential ?? null, slot.notReady] } : null
  }
  const slot = setup.slots.find(v => v.name === slotKey)
  if (!slot) return null
  // The scanner's tiers: the declared Service URI, else the slot's name (records named like it, then Service URI = name).
  const serviceUri = a.credentials.find(c => c.name === slotKey)?.serviceUri || slot.name
  // A held slot can be authorized too: Finish setup offers it only when the user asks to replace the held one.
  return { type: slot.type, serviceUri, skillSlot: slot.skillSlot !== undefined, missing: slot.state === 'missing' || slot.state === ACCOUNT_UNAVAILABLE, judged: [slot.attached?.credential ?? null, slot.notReady] }
}

/** The loopback token endpoint (D4). Bearers are per agent and app session; a turn holding the agent makes one usable. */
// Credentials Lock's own hold runs no agent code: it never makes the bearer live.
const tokenServer = createCredentialTokenServer({ live: agentId => !turnLock.isExclusivelyLocked(agentId) && turnLock.sharedOrigins(agentId, CREDENTIALS_PROTECT_OWNER).length > 0, issue: issueAccessToken },
  error => logger.warn('Credential token listener error', { error: String(error) }))
const NOT_LINKED: CredentialTokenAnswer = { status: 404, body: { detail: { code: 'credential_not_linked', message: 'This credential is not attached to this agent.' } } }
/** A locked agent's read the user did not unlock (refused, missed the hold, or locked meanwhile). */
const LOCKED: CredentialTokenAnswer = { status: 423, body: { detail: { code: 'credential_locked', message: 'The user did not unlock this agent\'s credentials in Cinna.' } } }
const BROKER_NOT_LOCKED: CredentialTokenAnswer = { status: 404, body: { detail: { code: 'not_found', message: 'This agent\'s credentials are not locked; read its credentials file.' } } }
/**
 * A locked agent's read Cinna could not answer although nothing refused it: the set could not be
 * built (or not in time). Never an empty 200 for a set with names — a reader would cache it, and
 * the kit reader would fill the slots from `.env` or the environment.
 */
const BROKER_UNAVAILABLE: CredentialTokenAnswer = { status: 503, body: { detail: { code: 'broker_unavailable', message: 'Cinna could not prepare this agent\'s credentials just now. Try again.' } } }
/**
 * A materialization for the broker, waited for until `deadline` at the latest (it goes on in the
 * chain past that). `failed` is logged with the error's message only, never a value.
 */
async function buildBefore(a: LocalAgentDto, deadline: number): Promise<'done' | 'failed' | 'late'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), Math.max(0, deadline - Date.now())) })
  const built = materialize(a, false).then(() => 'done' as const, (error: unknown) => {
    logger.warn('The credential broker could not build a locked agent\'s set', { agentId: a.id, error: error instanceof Error ? error.message : String(error) })
    return 'failed' as const
  })
  try { return await Promise.race([built, late]) } finally { clearTimeout(timer) }
}
/** No code: the skill runtime treats it as "platform unavailable" and falls back to a still-valid synced token. */
const TOKEN_UNAVAILABLE: CredentialTokenAnswer = { status: 503, body: { detail: 'Cinna could not be reached.' } }
/**
 * Core answered `reauthorization_required` (`reauth_required`) or, for an `oauth2_app` record, `oauth_app_disabled`
 * (`app_disabled`): record it like a delivery refusal (held until the next list) and regenerate.
 */
function markOAuthStatus(rowId: string, status: 'reauth_required' | 'app_disabled'): void {
  const current = repo.get(rowId)
  if (!current) return
  const m = stored(current)
  if (!isOAuth(m) || m.oauthStatus === status || (status === 'app_disabled' && m.type !== OAUTH_APP_TYPE)) return
  m.oauthStatus = status
  repo.put({ ...current, metadata: JSON.stringify(m), payload_enc: null, payload_fetched_at: null, updated_at: Date.now() })
  regenerate(o => resolve(o).some(v => v.row?.id === rowId)); changed()
}
/**
 * A Google access token for one attached record, through Core (`/external/credentials/{id}/access-token`).
 * The cached row and the calling agent's credentials.json take the new token before it is answered (the
 * agent's turn holds it shared, so the token-only change is written at once); other agents holding the
 * record follow through `queue`. Core's coded refusals are mirrored as they came.
 */
async function issueAccessToken({ agentId, credentialId, minTtl, knownExpiresAt, signal: requestSignal }: CredentialTokenRequest): Promise<CredentialTokenAnswer> {
  let a: LocalAgentDto
  try { a = agent(agentId) } catch { return NOT_LINKED }
  const v = resolve(a).find(v => v.available && v.origin === 'cloud' && v.ref === credentialId && v.row && v.account && isOAuth(credentialDto(v.row)))
  if (!v) return NOT_LINKED
  // A locked agent's token takes the broker's path first: held, and the user asked, within the
  // broker's one deadline.
  const setting = lockSetting(a)
  // Turned off while held: the read is answered as for an agent without the lock.
  if (setting && !await credentialsLockService.request(a.id, lockAgent(a, setting), [credentialDto(v.row!).name], requestSignal, credentialsLockService.deadline()) && lockSetting(a)) return LOCKED
  const account = v.account!, rowId = v.row!.id, g = guard([account])
  let answer: CinnaSendResult
  try { answer = await serviceCredentialCloud.accessToken(account.userId, credentialId, { min_ttl: minTtl, known_expires_at: knownExpiresAt }, signal(account)) }
  catch (error) {
    logger.warn('Google token request did not reach Cinna', { agentId, code: (error as { code?: unknown }).code })
    return TOKEN_UNAVAILABLE
  }
  if (!live(g)) return TOKEN_UNAVAILABLE
  if (!answer.ok) {
    const detail = (answer.body as { detail?: unknown } | null)?.detail
    if (!detail || typeof detail !== 'object' || typeof (detail as { code?: unknown }).code !== 'string') return TOKEN_UNAVAILABLE
    const refusal = refusalOf(answer)
    logger.warn('Cinna refused a Google token', { agentId, status: answer.status, code: refusal.code })
    if (refusal.code === 'reauthorization_required') markOAuthStatus(rowId, 'reauth_required')
    else if (refusal.code === 'oauth_app_disabled') markOAuthStatus(rowId, 'app_disabled')
    return { status: answer.status, body: { detail: refusal }, retryAfter: answer.retryAfter ?? null }
  }
  const b = answer.body as Record<string, unknown> | null
  if (!b || typeof b.access_token !== 'string' || !b.access_token || typeof b.expires_at !== 'number' || !Number.isFinite(b.expires_at)) return TOKEN_UNAVAILABLE
  const token = { access_token: b.access_token, token_type: typeof b.token_type === 'string' ? b.token_type : 'Bearer', expires_at: Math.trunc(b.expires_at) }
  rememberCredentialSecrets(token)
  try {
    const current = repo.get(rowId)
    if (current?.payload_enc && deliverable(current)) {
      const bundle = await decrypt(current)
      if (bundle) {
        bundle.entry.credential_data = { ...bundle.entry.credential_data, ...token }
        const packed = await pack(rowId, bundle, current, await sealDecision(rowId))
        // Re-checked after the keystore awaits: the account, and a row nobody rewrote or revoked meanwhile.
        const again = repo.get(rowId)
        if (!live(g) || !again || again.updated_at !== current.updated_at || again.metadata !== current.metadata || !again.payload_enc?.equals(current.payload_enc) || !deliverable(again)) {
          throw new Error('The cached record changed while the token was stored')
        }
        repo.put({ ...current, ...packed, expires_at: token.expires_at * 1000, updated_at: Date.now() })
        // Waits for the calling agent's file at most `replyWaitMs`: a turn's preparation can hold the per-path
        // chain for up to ~30 s, longer than the skill's request lives. The write lands later either way.
        const written = writeKeyChanges(a).then(wrote => { if (!wrote) queue(a) })
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([written, new Promise<void>(resolve => { timer = setTimeout(resolve, tokenTiming.replyWaitMs) })]).finally(() => clearTimeout(timer))
        for (const other of allAgents()) if (other.id !== a.id && resolve(other).some(x => x.row?.id === rowId)) queue(other)
      }
    }
  } catch (error) {
    logger.warn('A new Google token was not cached', { agentId, error: error instanceof Error ? error.message : String(error) })
  }
  return { status: 200, body: { ...token, refreshed: b.refreshed === true } }
}
/**
 * `POST /credentials/all`, the Credentials Lock broker (same bearer, Host/Origin, size and
 * held checks as every route of the listener): the locked agent's whole set, exactly the
 * array its `credentials.json` would hold, once it is unlocked. 404 for an agent without
 * the lock, 423 when the user did not unlock it. A set with no credentials is answered
 * without a prompt: there is nothing to protect.
 *
 * Never fails open: a set that could not be built, or one with credential names whose bytes
 * are missing, is 503 `broker_unavailable`, not an empty 200. Every wait (the build before
 * the hold, the hold, the build after the approval) shares one deadline from arrival
 * (`credentialsLockService.deadline()`, ~110 s), so the reader's 120 s timeout never fires
 * first; past it the answer is 423 while the agent is locked, 503 once it is unlocked.
 */
async function brokerRoute(agentId: string, _body: Record<string, unknown>, requestSignal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  const deadline = credentialsLockService.deadline()
  let a: LocalAgentDto
  try { a = agent(agentId) } catch { return BROKER_NOT_LOCKED }
  const setting = lockSetting(a)
  if (!setting) return BROKER_NOT_LOCKED
  // A build that failed is 503 whatever the lock state; one still running at the deadline is
  // 423 while the agent is locked (it was never unlocked in time) and 503 once it is unlocked.
  const notReady = (outcome: 'failed' | 'late'): CredentialTokenAnswer => !lockSetting(a) ? BROKER_NOT_LOCKED
    : outcome === 'failed' || credentialsLockService.isUnlocked(a.id) ? BROKER_UNAVAILABLE : LOCKED
  if (!brokerSets.has(a.id)) {
    const built = await buildBefore(a, deadline)
    if (built !== 'done') return notReady(built)
  }
  // No set known (a build that ran, but not for the lock): nothing says the set is empty.
  if (!brokerSets.has(a.id)) return notReady('failed')
  const names = brokerSets.get(a.id)!.names
  if (!names.length) return { status: 200, body: { credentials: [], generation: brokerSets.get(a.id)!.generation } }
  // Turned off while held: answered as an agent without the lock (404), not as refused.
  if (!await credentialsLockService.request(a.id, lockAgent(a, setting), names, requestSignal, deadline)) return lockSetting(a) ? LOCKED : BROKER_NOT_LOCKED
  if (!lockSetting(a)) return BROKER_NOT_LOCKED
  // Unlocked: the set is built now when a lock dropped it (or this is the first read).
  if (!brokerSets.get(a.id)?.files) {
    const built = await buildBefore(a, deadline)
    if (built !== 'done') return notReady(built)
  }
  if (!lockSetting(a)) return BROKER_NOT_LOCKED
  if (!credentialsLockService.isUnlocked(a.id)) return LOCKED
  const set = brokerSets.get(a.id)
  if (!set) return BROKER_UNAVAILABLE
  // Detached meanwhile: an empty set is an honest empty answer.
  if (!set.names.length) return { status: 200, body: { credentials: [], generation: set.generation } }
  // Not rendered (a build that did not run for this unlock): never answered as empty.
  if (!set.files) {
    logger.warn('The credential broker has no rendered set for an unlocked agent with credentials', { agentId: a.id })
    return BROKER_UNAVAILABLE
  }
  // Rendered with nothing deliverable (say a record sealed by another build, which reads as
  // incomplete): the same empty answer the file would be.
  const bytes = set.files.get('credentials.json')
  const credentials = bytes ? JSON.parse(bytes) as ServiceCredentialEntry[] : []
  rememberCredentialSecrets(credentials)
  return { status: 200, body: { credentials, generation: set.generation } }
}
/**
 * A locked agent's broker env: `POST /credentials/all` on the listener, its bearer, and its
 * scratch directory. Fails closed — the turn or command does not start — when the listener
 * cannot start, or when a kit agent's credential helper predates the broker (it would
 * read no credentials at all, or fall back to `.env`). A turn or command counts as use: an
 * unlocked agent's window restarts.
 */
async function brokerFor(a: LocalAgentDto): Promise<{ url: string; token: string; scratch: string }> {
  const setting = lockSetting(a)
  if (credentialHelper.predatesBroker(a.id)) {
    throw new Error('Credentials Lock needs a newer credential helper in this agent. Use Update helper in its Security tab, or turn Credentials Lock off.')
  }
  let origin: string
  try { origin = await tokenServer.start() }
  catch (error) {
    logger.warn('The credential broker could not start', { agentId: a.id, error: error instanceof Error ? error.message : String(error) })
    throw new Error('Credentials Lock: Cinna could not start the credential broker for this agent. Try again.')
  }
  const token = tokenServer.bearer(a.id)
  rememberCredentialSecrets({ token })
  if (setting) credentialsLockService.touch(a.id, lockAgent(a, setting))
  return { url: `${origin}/credentials/all`, token, scratch: credentialsScratchDir(a.path) }
}
/** The token endpoint for an agent with an OAuth record (Google, `oauth2_app`) attached (in an available account), or undefined. */
async function tokenEndpointFor(a: LocalAgentDto): Promise<{ url: string; token: string } | undefined> {
  if (!resolve(a).some(v => v.available && v.origin === 'cloud' && v.row && isOAuth(credentialDto(v.row)))) return undefined
  try {
    const origin = await tokenServer.start()
    const token = tokenServer.bearer(a.id)
    rememberCredentialSecrets({ token })
    return { url: `${origin}/credentials`, token }
  } catch (error) {
    logger.warn('The credential token endpoint could not start', { agentId: a.id, error: error instanceof Error ? error.message : String(error) })
    return undefined
  }
}

/**
 * The GitHub endpoint for a kit agent (every one, Google record or not): the listener's `/github`
 * base and the agent's bearer, or undefined when the listener cannot start. `identityProfile`: the
 * profile the agent is held for now, whose noreply commit identity its git gets
 * (`githubGitConfig.ts`).
 */
async function githubEndpointFor(a: LocalAgentDto): Promise<{ url: string; token: string; identityProfile?: string } | undefined> {
  if (a.skills === undefined) return undefined
  try {
    const origin = await tokenServer.start()
    const token = tokenServer.bearer(a.id)
    rememberCredentialSecrets({ token })
    const identityProfile = await githubIdentityProfile(a.id).catch(() => null)
    return { url: `${origin}/github`, token, ...(identityProfile ? { identityProfile } : {}) }
  } catch (error) {
    logger.warn('The credential token endpoint could not start', { agentId: a.id, error: error instanceof Error ? error.message : String(error) })
    return undefined
  }
}

/** Agents whose unused-attachment detach a holder refused, waiting for the agent to be free. */
const detachRetryPending = new Set<string>()

export const serviceCredentialService = {
  /**
   * What the scanner judges a folder's slots by: every available attachment with its state, and each
   * attachment of an account that cannot supply it now, as `account_unavailable`, matched by its
   * profile's cached record or, once that cache is gone (a logout clears it), by what was recorded
   * for it while the account was eligible ({@link heldRecords}). Those are only matched against slots
   * (a slot they fit is held, not missing) and never delivered or shown; with neither, the slot
   * stays plainly missing.
   */
  metadataForPath(path: string): (ServiceCredentialDto & Pick<ServiceCredentialAttachmentDto, 'state' | 'sealedBy'>)[] {
    const a = { path, kind: 'kit' as const }
    // One another build sealed carries that build, so the scanner's reason can name it.
    return [...attachedMetadata(a).map(m => ({ ...m, ...sealedByOf(m.state) })), ...heldRecords(a).map(h => h.dto)]
  },
  /**
   * The accounts a folder agent's attached Core credentials are stored under that cannot supply
   * them now (not in the eligible set), each named from its profile or from the last name recorded
   * for its key, with why and how many references it holds. Counts only, never the records.
   */
  unavailableAccounts(id: string): UnavailableCredentialAccount[] {
    const s = state(agent(id))
    return Object.entries(s.accounts)
      .filter(([key, list]) => list.length > 0 && !accounts.has(key))
      .map(([key, list]) => unavailableAccount(key, profileOfKey(key), 'credentials', list.length))
  },
  /**
   * The account of a profile an agent's AI credential was provisioned to, as an unavailable account
   * (`other_profile` when nothing but being the current profile stands in the way); null for the
   * current profile, whose credentials resolve.
   */
  profileAccount(userId: string): UnavailableCredentialAccount | null {
    if (userId === currentUser) return null
    const key = identities.get(userId) ?? [...recordedAccounts()].find(([, r]) => r.userId === userId)?.[0] ?? `user:${userId}`
    return unavailableAccount(key, userId, 'ai', 0)
  },
  /** Local records plus the current profile's cloud cache (the settings pages). */
  list(): ServiceCredentialDto[] { return [...repo.list(LOCAL), ...(currentUser === LOCAL ? [] : repo.list(currentUser))].map(credentialDto) },
  snapshot(userId: string, serverUrl: string | null) {
    checkProfile(userId, serverUrl)
    return { items: this.list(), ...this.status() }
  },
  status,
  async save(input: ServiceCredentialInput): Promise<ServiceCredentialDto> {
    secure()
    const old = input.id ? repo.get(input.id) : undefined
    if (input.id && (!old || old.origin !== 'local')) throw new Error('Only local credential records can be edited.')
    if (old && credentialDto(old).type !== input.type) throw new Error('Credential type cannot be changed.')
    const id = old?.id ?? randomUUID()
    let bundle: ServiceCredentialBundle
    if (old && input.values === undefined) {
      bundle = (await decrypt(old))!
      bundle.entry = { ...bundle.entry, name: input.name.trim(), notes: input.notes ?? null, service_uri: input.serviceUri || null }
      if (input.type === 'api_token') {
        if (input.serviceUri) bundle.entry.credential_data.service_uri = input.serviceUri
        else delete bundle.entry.credential_data.service_uri
      }
      validateLocal({ ...input, values: {} })
    } else {
      let given = input
      if (old && input.type === 'api_token') {
        const shape = credentialDto(old).apiToken
        given = withStoredDeclaredFields(input, shape)
        // Write-only: a replace that keeps the scheme but leaves its input empty keeps the stored input.
        const omitted = omittedSchemeInput(given.values, shape)
        if (omitted) {
          let stored: Record<string, unknown> | null = null
          try { const kept = await decrypt(old); stored = kept ? localFieldsOf(kept) : null } catch { stored = null }
          given = withStoredSchemeInput(given, omitted, stored)
        }
      }
      const values = validateLocal(given); rememberCredentialSecrets(values)
      bundle = localBundle(id, input, values)
    }
    rememberCredentialSecrets(bundle)
    const file = input.type === 'file' ? secretFileInfo(bundle) : null
    if (old && file && file.size > localFileSize(old)) {
      // A larger file must not take an agent that attaches this record past the per-agent total.
      const over = serviceCredentialService.localAttachers(id).flatMap(agentId => {
        const holder = agent(agentId), total = file.size + localFilesTotal(state(holder).local.map(v => v.ref), id) + cloudFilesTotal(holder)
        return secretFilesOverTotal(total) ? [{ agentName: holder.name || holder.id, total }] : []
      })
      if (over.length) throw secretFilesTotalRefusal(over, true)
    }
    const metadata: ServiceCredentialDto = { id, origin: 'local', cloudId: null, name: bundle.entry.name, type: input.type, serviceUri: bundle.entry.service_uri, notes: bundle.entry.notes,
      status: bundle.entry.is_placeholder ? 'incomplete' : 'complete', isPlaceholder: bundle.entry.is_placeholder,
      relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null,
      ...(input.type === 'file' ? { file } : {}), ...(input.type === 'api_token' && bundle.local_values ? { apiToken: apiTokenShape(bundle.local_values) } : {}) }
    // New values for a record only locked agents use are sealed again at once: no prompt (L13).
    const packed = await pack(id, bundle, old, old ? await sealDecision(id) : false)
    // Encrypting awaited: refuse to overwrite (or bring back) a record changed or removed meanwhile.
    const again = repo.get(id)
    if (old ? !again || again.updated_at !== old.updated_at || again.metadata !== old.metadata : again) throw new Error('The credential changed while it was being saved. Try again.')
    const now = Date.now()
    repo.put({ id, user_id: LOCAL, origin: 'local', cloud_id: null, server_origin: null, metadata: JSON.stringify(metadata), ...packed, payload_fetched_at: now, expires_at: null, created_at: old?.created_at ?? now, updated_at: now })
    regenerate(); changed(); return metadata
  },
  remove(id: string): void {
    const row = repo.get(id)
    if (!row || row.origin !== 'local') throw new Error('Only local records can be deleted.')
    repo.remove(id); regenerate(); changed()
  },
  attachments(id: string): ServiceCredentialAttachmentDto[] {
    const a = agent(id), withoutLock = !lockSetting(a)
    return resolve(a).map(v => toAttachmentDto(v, withoutLock))
  },
  /**
   * What can be attached to one agent: local records, then each eligible account's cache. Records the owner
   * keeps off this computer are omitted, and so are dead issued keys and pending Google records unless this agent
   * already has them attached.
   */
  attachOptions(id: string): ServiceCredentialAttachOptions {
    const s = state(agent(id))
    return { groups: [
      { key: 'local', label: 'This computer', detail: '', error: null, items: repo.list(LOCAL).filter(r => r.origin === 'local').map(r => ({ ...credentialDto(r), attached: s.local.some(v => v.ref === r.id) })) },
      ...ordered().map(account => ({ key: account.key, label: account.label, detail: account.detail, error: account.syncError,
        items: repo.list(account.userId).flatMap(r => {
          const m = credentialDto(r), attached = (s.accounts[account.key] ?? []).some(v => v.ref === r.cloud_id)
          return r.origin === 'cloud' && m.localUseAllowed && (attached || (!keyTerminal(m) && !pendingOAuth(m))) ? [{ ...m, attached }] : []
        }) }))
    ] }
  },
  setAttachments(id: string, group: string, refs: string[]): Promise<ServiceCredentialAttachmentDto[]> {
    return sealAwareAttach(id, group, () => refs)
  },
  /**
   * Credentials Lock: records made (or, for an input with an `id`, local records updated in
   * place) from values the lock takes over, attached to the agent's local group, then `commit`
   * (the `.env` rewrite) last. `prepare` runs under the hold and reads what to protect. On any
   * failure the attachments are put back if they changed, the new records are removed (kept,
   * and logged, if putting them back failed), updated records get their previous row back, and
   * the original error is thrown. Answers how many records were made or updated.
   *
   * Copy-on-write: an update of a record another agent attaches too is made as a new record
   * (same name, type, Service URI and notes, the new values) that takes the old one's place in
   * this agent's local group only; the others keep the old record as it was.
   *
   * `hold: 'exclusive'` (the default) refuses (`turn_in_progress`) while a turn runs.
   * `hold: 'shared'` (auto-protection and Finish setup of a locked agent) runs beside a turn,
   * since that is when values land in `.env`: it waits out a brief `credentials` exclusive and
   * refuses any other. Meant for a locked agent: its materialization writes no credential file
   * (it removes them and keeps the set in memory), so nothing here writes into the folder beside
   * the turn but the stamp-checked `.env` rename (setEnvValues' own shared write). The lock can be
   * turned off while this waits for or holds the agent — the setting is not under the hold — so
   * callers re-check it in `prepare` and again in `commit` and throw to refuse (nothing is made,
   * `.env` is untouched). A turn-off landing between those checks and the materialization still
   * gets this agent's `credentials.json` written beside the turn, as any key change of an
   * unlocked agent does. Callers serialize their protections per agent, so two never interleave
   * their `desktop.json` read-modify-write.
   */
  async importLocalRecords(id: string, prepare: () => { inputs: ServiceCredentialInput[]; commit: () => void }, options: { hold?: 'exclusive' | 'shared' } = {}): Promise<number> {
    secure()
    const body = async (): Promise<number> => {
      const { inputs, commit } = prepare()
      const before = state(agent(id)).local.map(v => v.ref)
      const made: string[] = []
      const replaced: ServiceCredentialRow[] = []
      /** Copy-on-write: a shared record's id → the new record that replaces it for this agent. */
      const swaps = new Map<string, string>()
      // Undo what was made, never masking the error that caused it: a record is deleted only
      // once nothing points at it, so a failed detach keeps the records (and logs, no values).
      const rollback = async (): Promise<void> => {
        for (const old of replaced) {
          try { repo.put(old) } catch (error) { logger.warn('credentials protect rollback: restoring an updated record failed', { agentId: id, error: error instanceof Error ? error.message : String(error) }) }
        }
        if (replaced.length) regenerate()
        if (state(agent(id)).local.some(v => made.includes(v.ref))) {
          try { await writeAttachments(id, 'local', () => before, 'held') } catch (error) {
            logger.warn('credentials protect rollback: detaching the new records failed; they are kept', { agentId: id, records: made.length, error: error instanceof Error ? error.message : String(error) })
            return
          }
        }
        for (const ref of made) {
          try { this.remove(ref) } catch (error) { logger.warn('credentials protect rollback: removing a new record failed', { agentId: id, error: error instanceof Error ? error.message : String(error) }) }
        }
      }
      try {
        for (const input of inputs) {
          if (input.id) {
            const old = repo.get(input.id)
            if (!old || old.origin !== 'local') throw new Error('Only local credential records can be edited.')
            if (this.localAttachers(old.id).some(other => other !== id)) {
              // Another agent attaches it too: this agent's new values must not change theirs.
              const { id: shared, ...copy } = input
              const fresh = (await this.save(copy)).id
              made.push(fresh); swaps.set(shared, fresh)
              continue
            }
            await this.save(input)
            replaced.push(old)
          } else made.push((await this.save(input)).id)
        }
        const swapped = new Set(swaps.values())
        // Also with only updates: its materialization under this hold is what brings a locked
        // agent's in-memory set (the broker's) to the new values now, not after the turn.
        await writeAttachments(id, 'local', current => [...current.map(v => swaps.get(v.ref) ?? v.ref), ...made.filter(ref => !swapped.has(ref))], 'held')
        commit()
      } catch (error) { await rollback(); throw error }
      return made.length + replaced.length
    }
    if (options.hold !== 'shared') return turnLock.withLock(id, 'credentials', body)
    // The hold works for whoever holds the agent now (a GitHub loopback request under it then
    // answers for the same profile); never a run id, which only a scheduled run's own hold carries.
    const latest = turnLock.latestOrigin(id)
    return turnLock.withSharedLock(id, CREDENTIALS_PROTECT_OWNER, body, undefined,
      latest ? { userId: latest.userId ?? null, ...(latest.chatless ? { chatless: latest.chatless } : {}) } : undefined)
  },
  /** A local record's metadata and times, or null (none, or not local). Never a value. */
  localRecordInfo(id: string): { dto: ServiceCredentialDto; createdAt: number; updatedAt: number } | null {
    const row = typeof id === 'string' ? repo.get(id) : undefined
    return row && row.origin === 'local' ? { dto: credentialDto(row), createdAt: row.created_at, updatedAt: row.updated_at } : null
  },
  /**
   * A local record's fields as entered (Credentials Lock Replace and Reveal), or null. Main only,
   * never logged. @throws SealedRecordError for a sealed record while the lock key is not in memory.
   */
  async localFields(id: string): Promise<Record<string, unknown> | null> {
    const row = typeof id === 'string' ? repo.get(id) : undefined
    if (!row || row.origin !== 'local') return null
    const bundle = await decrypt(row)
    return bundle ? localFieldsOf(bundle) : null
  },
  /** The agents whose local group attaches the record `ref`. */
  localAttachers(ref: string): string[] {
    return allAgents().filter(a => state(a).local.some(v => v.ref === ref)).map(a => a.id)
  },
  /**
   * Detach one local record from an agent beside a running turn (Credentials Lock Remove), under
   * the shared hold `importLocalRecords` takes for a locked agent: a running turn does not keep
   * the user from removing a credential. Refuses (`turn_in_progress`) under a non-brief exclusive hold.
   */
  async detachLocalShared(id: string, ref: string): Promise<void> {
    await turnLock.withSharedLock(id, CREDENTIALS_PROTECT_OWNER, () =>
      writeAttachments(id, 'local', before => before.map(v => v.ref).filter(r => r !== ref), 'held'))
  },
  /** Add one record to an agent's group, keeping what is there (the Finish setup dialog's Use this). */
  async attach(id: string, group: string, ref: string): Promise<ServiceCredentialAttachmentDto[]> {
    if (typeof ref !== 'string') throw new Error('Invalid attachment references.')
    return sealAwareAttach(id, group, before => [...before.map(v => v.ref), ref])
  },
  /**
   * D1: after a Get, an Update or Use the team's version, attach the active profile's
   * cloud records that fit a still-unsatisfied slot without doubt (exactly one record
   * in the winning sub-tier, see `slotMatch`). Only that account's group, only appends,
   * one write for the agent. Never waits for a running turn: if one holds the agent the
   * write is refused and nothing is attached, so the verb returns at once and the
   * Finish setup dialog offers the same records. Answers what it attached; never throws.
   */
  async autoAttach(id: string): Promise<AutoAttachedCredential[]> {
    try {
      const account = activeAccount()
      if (!account) return []
      // Nothing left to fill: answer before the sync, which could only find records for slots that need none.
      if (!agent(id).credentials.some(slot => slotState(slot) === 'missing')) return []
      await boundedSync(account)
      if (accounts.get(account.key) !== account || activeAccount() !== account) return []
      // A bare agent declares no slots, so the loop below finds nothing to do.
      const a = agent(id)
      const picks = new Map<string, { slot: string; credentialName: string }>()
      const mine = state(a).accounts[account.key] ?? []
      const pool = repo.list(account.userId).filter(r => r.origin === 'cloud').map(credentialDto).filter(m => !pendingOAuth(m) && !unusableOnceAttached(m))
      for (const slot of a.credentials) {
        if (slotState(slot) !== 'missing') continue
        const pick = autoMatch(spec(slot), pool.filter(m => !mine.some(v => v.ref === m.cloudId) && !picks.has(m.cloudId!)))
        if (pick?.cloudId) picks.set(pick.cloudId, { slot: slot.name, credentialName: pick.name })
      }
      if (!picks.size) return []
      await appendWithoutWaiting(id, account, [...picks.keys()])
      logger.info('Attached matching credentials after a team library change', { agentId: id, count: picks.size })
      return [...picks.values()]
    } catch (error) {
      if ((error as { code?: string }).code === 'turn_in_progress') logger.info('Did not attach matching credentials: a turn holds the agent', { agentId: id })
      else logger.warn('Could not attach matching credentials', { agentId: id, error: error instanceof Error ? error.message : String(error) })
      return []
    }
  },
  /**
   * U11: fill the agent's skill slots without asking where the answer is unambiguous. Called after
   * Add to agent and Update of a catalog or marketplace skill, after the sharing verbs have fetched the pinned
   * skills, and when Finish setup opens.
   *
   * 1. Only slots nobody chose for yet: an attachment with the slot's Service URI, of any type or
   *    state, is the user's choice and is never added to or replaced.
   * 2. `provision-local` for each pinned catalog revision declaring one of them (best effort), so a
   *    publisher-provided credential is listed for this account; then a sync of the account.
   * 3. Attach a cloud record of the active account only when exactly one strictly fits
   *    `(type, service_uri = slot)` (owned before shared, as `autoMatch`). Appends only.
   *
   * Never waits for a running turn and never throws: answers what it attached. `onBusy` is
   * called when a holder of the agent refused the write, so a background caller can try again
   * once the agent is free.
   */
  async autoAttachSkills(id: string, options?: { onBusy?: () => void }): Promise<AutoAttachedCredential[]> {
    try {
      const account = activeAccount()
      if (!account) return []
      // A slot an unavailable account holds is claimed too: attaching another would duplicate it.
      const claimed = (a: LocalAgentDto) => [...attachedMetadata(a), ...heldRecords(a).map(h => h.dto)]
      // Nor one the agent's own slot already fills: a record attached now would be read over its `.env`.
      const ownFilled = (a: LocalAgentDto, slot: SkillSlot): boolean => {
        const own = slot.authoredOnly ? ownSlotFor(slot, a.credentials) : null
        return own !== null && slotState(own) !== 'missing'
      }
      const open = (): SkillSlot[] => {
        const a = agent(id), attached = claimed(a)
        return collectSkillSlots(a.skills, a.pluginCredentials).filter(slot => !slotClaimed(slot, attached) && !ownFilled(a, slot))
      }
      const wanted = open()
      if (!wanted.length) return []
      const revisions = wanted.flatMap(slot => slot.catalog)
        .filter((r, i, all) => all.findIndex(o => o.packageUuid === r.packageUuid && o.revisionNumber === r.revisionNumber) === i)
      let shared = false
      for (const revision of revisions) {
        const answer = await provisionRevision(account, revision)
        if (accounts.get(account.key) !== account) return []
        if (answer?.some(item => item.outcome === 'shared' || item.outcome === 'already_shared')) shared = true
      }
      await boundedSync(account, shared)
      if (accounts.get(account.key) !== account || activeAccount() !== account) return []
      // Read again after the awaits: the user may have attached something meanwhile.
      const slots = open()
      const a = agent(id)
      const mine = state(a).accounts[account.key] ?? []
      const pool = repo.list(account.userId).filter(r => r.origin === 'cloud').map(credentialDto).filter(m => !pendingOAuth(m) && !unusableOnceAttached(m))
      const picks = new Map<string, { slot: SkillSlot; credentialName: string }>()
      for (const slot of slots) {
        const pick = autoMatch(skillSlotSpec(slot), pool.filter(m => !mine.some(v => v.ref === m.cloudId) && !picks.has(m.cloudId!)))
        if (pick?.cloudId) picks.set(pick.cloudId, { slot, credentialName: pick.name })
      }
      if (!picks.size) return []
      // Decided once more under the lock: a slot the user filled in between keeps their choice, and a
      // Service URI two skills declare with different types gets one record, not one per type.
      const appended = await appendWithoutWaiting(id, account, [...picks.keys()], (ref, soFar) => {
        const slot = picks.get(ref)!.slot
        // The agent is read again under the lock: a slot removed meanwhile (Add then Remove) is not attached.
        const now = agent(id)
        const declared = collectSkillSlots(now.skills, now.pluginCredentials).some(open => open.slot === slot.slot && open.type === slot.type && !ownFilled(now, open))
        return declared && !slotClaimed(slot, claimed(now)) && !soFar.some(other => picks.get(other)!.slot.slot === slot.slot)
      }, ref => ({ slot: picks.get(ref)!.slot.slot }))
      if (!appended.length) return []
      logger.info('Attached matching credentials for skill slots', { agentId: id, count: appended.length })
      return appended.map(ref => ({ slot: picks.get(ref)!.slot.slot, credentialName: picks.get(ref)!.credentialName, skill: true as const }))
    } catch (error) {
      if ((error as { code?: string }).code === 'turn_in_progress') {
        logger.info('Did not attach skill credentials: a turn holds the agent', { agentId: id })
        options?.onBusy?.()
      } else logger.warn('Could not attach skill credentials', { agentId: id, error: error instanceof Error ? error.message : String(error) })
      return []
    }
  },
  /**
   * After a catalog or marketplace skill is removed or updated: detach, in every account group, each record
   * `autoAttachSkills` put there for a skill slot that no skill on the agent declares any more and
   * that no agent credential slot is judged by. A record attached by hand is never touched. Decided
   * again under the agent's lock, on the fresh state; never waits for a running turn (one holding the
   * agent leaves everything attached) and never throws. Answers what was detached.
   */
  async detachUnusedAutoAttachments(id: string, options?: { retry?: boolean }): Promise<{ group: string; ref: string; slot: string }[]> {
    const detached: { group: string; ref: string; slot: string }[] = []
    try {
      const first = unusedAutoEntries(agent(id))
      if (!first?.size) return []
      for (const group of first.keys()) {
        let dropped: { group: string; ref: string; slot: string }[] = []
        const shrink = (before: ServiceCredentialAttachmentRef[]): string[] => {
          // `refsOf` runs once to validate and once under the lock: only the last answer counts.
          const unused = unusedAutoEntries(agent(id))?.get(group) ?? new Set<string>()
          dropped = before.flatMap(v => unused.has(v.ref) && v.auto ? [{ group, ref: v.ref, slot: v.auto.slot }] : [])
          return before.filter(v => !unused.has(v.ref)).map(v => v.ref)
        }
        await writeWithoutWaiting(id, () => writeAttachments(id, group, shrink, false))
        detached.push(...dropped)
      }
      if (detached.length) logger.info('Detached credentials no skill slot uses any more', { agentId: id, count: detached.length })
      return detached
    } catch (error) {
      if ((error as { code?: string }).code === 'turn_in_progress') {
        logger.info('Did not detach unused skill credentials: a turn holds the agent', { agentId: id })
        // Tried once more when the agent's last holder leaves; one pending retry per agent, and the retry does not arm another.
        if (!detachRetryPending.has(id) && !options?.retry) {
          detachRetryPending.add(id)
          turnLock.whenFree(id, () => {
            detachRetryPending.delete(id)
            void serviceCredentialService.detachUnusedAutoAttachments(id, { retry: true })
          })
        }
      }
      else logger.warn('Could not detach unused skill credentials', { agentId: id, error: error instanceof Error ? error.message : String(error) })
      return detached
    }
  },
  /**
   * What the Finish setup dialog shows: each slot as the scanner judges it, the attachment
   * it was judged by, and the records that fit it, the active account's and this computer's
   * ranked together (offered with or without an account, never attached without asking).
   */
  setupState(id: string): CredentialSetupDto {
    const a = agent(id)
    const account = activeAccount()
    const rows = resolve(a).filter(v => v.available && v.row)
    const mine = account ? state(a).accounts[account.key] ?? [] : []
    const pool = account ? repo.list(account.userId).filter(r => r.origin === 'cloud').map(credentialDto).filter(m => !mine.some(v => v.ref === m.cloudId) && !pendingOAuth(m)) : []
    const attachedLocal = state(a).local
    const localPool = repo.list(LOCAL).filter(r => r.origin === 'local').map(credentialDto).filter(m => !attachedLocal.some(v => v.ref === m.id) && !pendingOAuth(m))
    // Both pools ranked in one pass, so a better tier on this computer beats a worse one in the account;
    // within a tier the account's records come first (the ranking is stable). A local record is the
    // 'local' group's, by its own id.
    const tagged = [
      ...(account ? pool.map(m => ({ ...m, option: { group: account.key, ref: m.cloudId!, credential: m } })) : []),
      ...localPool.map(m => ({ ...m, option: { group: 'local', ref: m.id, credential: m } }))
    ]
    const usable = tagged.filter(m => !unusableOnceAttached(m.option.credential))
    const unusable = tagged.filter(m => unusableOnceAttached(m.option.credential))
    const offered = (slotSpec: SlotSpec): CredentialSetupOption[] => slotCandidates(slotSpec, usable).map(m => m.option)
    // When nothing usable is offered: the best record that fits but would not be ready, so the dialog says why.
    const notReadyFor = (slotSpec: SlotSpec): ServiceCredentialDto | null => slotCandidates(slotSpec, unusable)[0]?.option.credential ?? null
    const held = heldRecords(a)
    const heldBy = (credentialId: string | undefined): UnavailableCredentialAccount | null => {
      const record = credentialId ? held.find(h => h.dto.id === credentialId) : undefined
      return record ? heldAccount(a, record.group) : null
    }
    const slots: CredentialSetupSlot[] = a.credentials.map(slot => {
      const judged = slot.attachment ? rows.find(v => credentialDto(v.row!).id === slot.attachment!.credentialId) : undefined
      const verdict = slotState(slot)
      // Held: the account it comes from, never its record (a locked profile's metadata stays hidden).
      const heldAccountOf = verdict === ACCOUNT_UNAVAILABLE ? heldBy(slot.attachment?.credentialId) : null
      const options = verdict === 'connected' ? [] : offered(spec(slot))
      const attachedDto = judged ? credentialDto(judged.row!) : null
      const notReady = verdict === 'connected' || options.length > 0 ? null : notReadyFor(spec(slot))
      const renew = renewable(account, [attachedDto, notReady])
      const oauth = slotOAuth(slot.type, verdict === 'missing' || verdict === ACCOUNT_UNAVAILABLE, renew)
      return {
        ...(slot.serviceUri ? { serviceUri: slot.serviceUri } : {}),
        name: slot.name, type: slot.type, optional: slot.optional, envPrefix: slot.envPrefix,
        state: verdict,
        attached: judged ? (() => { const judgedState = attachmentState(judged.row, !lockSetting(a)); return { credential: attachedDto!, state: judgedState, ...sealedByOf(judgedState) } })() : null,
        expectedKeys: slot.expectedKeys, presentKeys: slot.presentKeys,
        ...(slot.apiToken ? { apiToken: slot.apiToken } : {}),
        options,
        notReady,
        account: heldAccountOf,
        // Sealed by another build: its record is entered again (Enter again…), never authorized into a second one.
        oauth, ...renewsApp(oauth, renew)
      }
    })
    const attached = attachedMetadata(a)
    const skillSlots: CredentialSetupSkillSlot[] = collectSkillSlots(a.skills, a.pluginCredentials).map(slot => {
      const judgedSkill = judgeSkillSlot(slot, [...attached, ...held.map(h => h.dto)])
      const heldSkill = judgedSkill.attachment?.state === ACCOUNT_UNAVAILABLE ? heldBy(judgedSkill.attachment.id) : null
      const { filled, typeMismatch } = judgedSkill, attachment = heldSkill ? null : judgedSkill.attachment
      // Only authored skills declare it and the agent does too: the agent's slot is the same credential, so its state is this one's.
      const own = slot.authoredOnly ? ownSlotFor(slot, a.credentials) : null
      if (own) slots[a.credentials.indexOf(own)].skillSlot = slot.slot
      const otherBuild = !filled && !heldSkill && attachment?.state === 'sealed_other_build'
      const options = filled ? [] : offered(skillSlotSpec(slot))
      const notLocal = filled || options.length > 0 ? null : pool.find(m => m.relation !== 'owned' && m.type === slot.type && m.serviceUri === slot.slot && !m.localUseAllowed) ?? null
      const notReady = filled || options.length > 0 ? null : notReadyFor(skillSlotSpec(slot))
      const renew = renewable(account, [attachment ? withoutState(attachment) : null, notReady])
      const oauth = slotOAuth(slot.type, !filled && !otherBuild, renew)
      return {
        slot: slot.slot, type: slot.type, skills: slot.skills, plugins: slot.plugins, marketplace: slot.marketplace, description: slot.description,
        ...(slot.apiToken ? { apiToken: slot.apiToken } : {}),
        // Sealed by another build: set, so never missing (nothing attaches a second record), as an agent slot.
        state: filled ? 'connected' : own ? slotState(own) : heldSkill ? ACCOUNT_UNAVAILABLE : otherBuild ? 'other_build' : 'missing',
        attached: attachment ? { credential: withoutState(attachment), state: attachment.state, ...sealedByOf(attachment.state) } : null,
        account: heldSkill,
        typeMismatch: typeMismatch ? withoutState(typeMismatch) : null,
        notLocal,
        notReady,
        options,
        provision: provisionOf(account, slot),
        oauth, ...renewsApp(oauth, renew)
      }
    })
    // The same credential declared twice: an explicit Service URI only, since a skill finds it by nothing else.
    a.credentials.forEach((slot, i) => {
      if (slot.serviceUri && skillSlots.some(v => v.type === slot.type && v.slot === slot.serviceUri)) slots[i].skillSlot = slot.serviceUri
    })
    // Skill slots never decide setupNeeded: they warn, as in Core, and never open the dialog.
    return { slots, skillSlots, setupNeeded: missingCredentialSlots(a.credentials).length > 0, oauthAccount: account !== undefined }
  },
  /**
   * A turn's or command's credentials: the files written (or removed), and whether the folder carries
   * skills (only a kit agent's DTO has `skills`), whose scripts get the skill runtime on `PYTHONPATH`.
   * A kit agent also gets the GitHub endpoint (`githubEndpoint`) on the same listener and bearer, and
   * the file of the repositories its plugins need (`reposFile`).
   */
  async prepare(id: string) {
    // A vault agent's credentials go into the vault (`secrets.put`), never into a file here.
    refuseVaultAgent(id, 'Credential files')
    const a = agent(id), { locked, ...prepared } = await materialize(a, true), tokenEndpoint = await tokenEndpointFor(a), githubEndpoint = await githubEndpointFor(a)
    const broker = locked ? await brokerFor(a) : undefined
    const reposFile = a.skills !== undefined ? await pluginRepos(a, githubEndpoint?.identityProfile ?? null) : null
    return { ...prepared, skillRuntime: a.skills !== undefined, ...(reposFile ? { reposFile } : {}), ...(tokenEndpoint ? { tokenEndpoint } : {}), ...(githubEndpoint ? { githubEndpoint } : {}), ...(broker ? { broker } : {}) }
  },
  /**
   * The part of {@link prepare} the engine's pool key is made of (`credentialKeySuffix`), from what
   * is already stored: nothing is fetched or written and no unlock window moves. Null when a turn
   * would fetch a value first, so the answer cannot be told.
   */
  async keyFacts(id: string): Promise<{ generation: string; locked: boolean } | null> {
    const a = agent(id), locked = lockSetting(a) !== null, attached = resolve(a).filter(v => v.available)
    if (attached.some(v => ['expired', 'not_cached'].includes(attachmentState(v.row)))) return null
    if (!runtimeHost.keystore.isSecureStorageAvailable()) return attached.length ? null : { generation: 'empty', locked }
    return { generation: (await candidate(attached)).generation, locked }
  },
  /** `POST /credentials/all` (Credentials Lock), registered on the token endpoint by the hub. */
  brokerRoute,
  /**
   * Credentials Lock was turned on or off for `id` (its setting already written). On: the
   * agent's generated files go now, even while a turn holds it (its reads fail until it ends,
   * and its next turn reads the broker); every write re-checks the setting right before its
   * first byte (`unlockedWriteCheck`), so none lands after this. Off: they come back at the
   * next exclusive hold.
   */
  credentialsLockChanged(id: string): Promise<void> {
    let a: LocalAgentDto
    try { a = agent(id) } catch { return Promise.resolve() }
    if (lockSetting(a)) {
      try { removeCredentials(a.path, a.kind) }
      catch (error) { logger.warn('A locked agent\'s credential files were not removed at once; the queued rebuild retries', { agentId: a.id, error: error instanceof Error ? error.message : String(error) }) }
    }
    // Phase 2: lock-on seals what only locked agents use; lock-off unseals with the key its confirm
    // brought, which the lock below must not zero before that is done.
    const unpin = credentialsSealing.pin()
    if (!lockSetting(a)) { brokerSets.delete(a.id); credentialsLockService.forget(a.id) }
    queue(a)
    return reconcileSeals().finally(() => { unpin(); credentialsLockService.dropKeyIfIdle() })
  },
  /** Credentials Lock Phase 2: whether a record attached to `id` is sealed (turning its lock off must open it). */
  hasSealedAttached(id: string): boolean {
    try { return resolve(agent(id)).some(v => !!v.row?.payload_enc && v.row.sealed === 1) } catch { return false }
  },
  /** Bring every record's seal in line with the rule now (tests; the hub reconciles on each change). */
  reconcileSeals,
  /**
   * Unseal… on an agent without the lock whose attached records are still sealed (a background
   * attach, a lock-off that could not open them): the helper's unlock, then the records are
   * unsealed and the key dropped unless an unlocked agent needs it. False when the user did not
   * confirm or this build cannot open them; true with nothing to do.
   */
  async unsealFor(id: string): Promise<boolean> {
    const a = agent(id)
    if (lockSetting(a)) return true
    const sealed = resolve(a).flatMap(v => v.row?.payload_enc && v.row.sealed === 1 ? [v.row] : [])
    if (!sealed.length) return true
    if (!credentialsSealing.holdsKey()) {
      if (await credentialsSealing.state() !== 'on') return false
      if (!await credentialsSealing.unlock({ purpose: 'attach', agentName: a.name || a.id, names: sealed.map(r => credentialDto(r).name), promptId: credentialsSealing.newPromptId() })) return false
    }
    const unpin = credentialsSealing.pin()
    try { await reconcileSeals() } finally { unpin(); credentialsLockService.dropKeyIfIdle() }
    changed()
    return !resolve(a).some(v => v.row?.payload_enc && v.row.sealed === 1)
  },
  /**
   * Agent Vault: the credential attachments of a folder agent as its desktop state holds them, captured
   * into the vault when the agent moves in (a vault agent has no folder here to read them from later).
   */
  attachmentsOf(id: string): ServiceCredentialAttachments {
    return structuredClone(state(agent(id)))
  },
  /**
   * Agent Vault: what {@link prepare} would write for `attachments`, rendered in memory and never written
   * here — the files (`credentials.json` and any service-account side file `<id>.json`, whose path names
   * `directory`, where the vault puts the agent's copy) and the generation, so a caller delivers only a
   * change. The same refresh as a turn's: a bounded account sync and fresh values. Never a token server:
   * nothing in a vault can reach this computer.
   */
  async vaultFiles(attachments: ServiceCredentialAttachments, directory: string): Promise<{ files: Map<string, string>; generation: string }> {
    const g = guard(attachedAccountsOf(attachments))
    check(g)
    let attached = resolveState(attachments).filter(v => v.available)
    for (const account of attachedAccountsOf(attachments)) {
      if ((account.lastAttempt ?? 0) >= Date.now() - TURN_SYNC_AGE || !attached.some(v => v.account === account && v.row && liveKey(v.row))) continue
      account.lastAttempt = Date.now()
      await boundedSync(account)
      check(g)
    }
    attached = resolveState(attachments).filter(v => v.available)
    for (const account of attachedAccountsOf(attachments)) {
      const stale = attached.flatMap(v => v.account === account && v.row && deliverable(v.row) &&
        (!v.row.payload_enc || (v.row.expires_at !== null && v.row.expires_at < Date.now() + 600_000) || (v.row.payload_fetched_at ?? 0) < Date.now() - 300_000) ? [v.row] : [])
      try { await fetchValues(account, stale, g) } catch { check(g) }
    }
    attached = resolveState(attachments).filter(v => v.available)
    check(g)
    if (!attached.length) return { files: new Map(), generation: 'empty' }
    secure()
    const { bundles, identity, generation, complete } = await candidate(attached)
    check(g)
    if (!complete) throw new Error('Some of these credentials are sealed by Credentials Lock. Unlock the agent\u2019s credentials first, then try again.')
    // A vault takes text files only: a secret file is not delivered into a vault (its entry is a placeholder).
    const files = renderFiles(directory, 'bare', bundles.map(b => b.entry.type === 'file' ? { ...b, secret_file: null } : b), identity)
    return { files: new Map([...files].flatMap(([name, bytes]) => typeof bytes === 'string' ? [[name, bytes] as const] : [])), generation }
  },
  /**
   * New in Attach credential: an OAuth record of `type` in account `group`, attached once Core reports it ready.
   * An `oauth2_app` record needs `oauthAppId`, one of the account's enabled OAuth applications (read fresh); a Google one ignores it.
   */
  async createOAuth(id: string, group: string, type: string, oauthAppId?: string | null): Promise<OAuthConnectFlow> {
    if (type !== OAUTH_APP_TYPE) return startFlow(id, group, type, null)
    if (typeof oauthAppId !== 'string' || !ID.test(oauthAppId)) throw coded('oauth_app_required', 'Choose which OAuth application to sign in with.')
    agent(id)
    if (typeof group !== 'string' || group === 'local') throw coded('invalid_group', 'Sign-in credentials live in a Cinna account, not on this computer.')
    const account = accounts.get(group)
    if (!account) throw coded('account_unavailable', 'Sign in to that account to connect this credential.')
    const app = (await oauthAppsOfAccount(account, true)).find(v => v.id === oauthAppId)
    if (!app) throw coded('oauth_app_not_found', 'That OAuth application is no longer available on Cinna.')
    return startFlow(id, group, type, null, { oauthApp: app })
  },
  /**
   * The enabled OAuth applications of account `group` (default: the active profile's account) for the agent's
   * New OAuth application credential and Finish setup. Cached per account for a minute.
   */
  async oauthApps(id: string, group?: string | null): Promise<OAuthAppDto[]> {
    agent(id)
    const account = typeof group === 'string' && group ? accounts.get(group) : activeAccount()
    if (!account) throw coded('account_unavailable', 'Sign in to Cinna to see its OAuth applications.')
    return oauthAppsOfAccount(account)
  },
  /**
   * The OAuth applications to offer for one slot of the agent (`slotKey` as `authorizeSlot` takes it), in the active
   * profile's account: for an `oauth2_app` skill or plugin slot (`skill:<slot>`), those Core matches to its Service URI
   * (`matched: true`, none only for a slot a marketplace plugin or skill declares); otherwise, or when Core cannot match, or matched none for a
   * slot only catalog or local skills declare, the account's whole list (`matched: false`).
   * Cached per account and Service URI for a minute, as `oauthApps`.
   */
  async slotOAuthApps(id: string, slotKey: string): Promise<SlotOAuthAppsDto> {
    const a = agent(id)
    const account = activeAccount()
    if (!account) throw coded('account_unavailable', 'Sign in to Cinna to see its OAuth applications.')
    const setup = this.setupState(id)
    const target = typeof slotKey === 'string' ? slotTarget(a, setup, slotKey) : null
    if (target?.skillSlot && target.type === OAUTH_APP_TYPE) {
      const matched = await oauthAppsMatching(account, target.serviceUri)
      if (matched !== null && (matched.length > 0 || fromMarketplace(setup, target))) return { apps: matched, matched: true }
    }
    return { apps: await oauthAppsOfAccount(account), matched: false }
  },
  /** Reconnect an attached OAuth record (`ref` = Core id) of the group. */
  async reconnectOAuth(id: string, group: string, ref: string): Promise<OAuthConnectFlow> {
    const account = accounts.get(group)
    const row = account && repo.list(account.userId).find(r => r.origin === 'cloud' && r.cloud_id === ref)
    // A record with no application takes the only one there is; with several, Finish setup has the picker. One that
    // fills a skill or plugin slot takes only an application that serves it, as `authorizeSlot` does.
    const several = 'This credential has no OAuth application yet. Choose one with Authorize in Finish setup, or on Cinna.'
    const choose = async (held: Account, m: StoredMetadata): Promise<OAuthAppDto> => {
      const a = agent(id)
      const slot = collectSkillSlots(a.skills, a.pluginCredentials).find(v => v.type === m.type && v.slot === m.serviceUri)
      return (slot && await matchedOAuthApp(held, slot.slot, slot.marketplace, several)) ?? chooseOAuthApp(held, null, several)
    }
    const oauthApp = account && row && appless(stored(row)) && (state(agent(id)).accounts[group] ?? []).some(v => v.ref === ref)
      ? await choose(account, stored(row)) : undefined
    return startFlow(id, group, null, typeof ref === 'string' ? ref : '', oauthApp ? { oauthApp } : {})
  },
  /**
   * Authorize one missing Google OAuth slot from Finish setup or the composer (`slotKey`: an agent slot's
   * name, or `skill:<slot>`). The type and Service URI are read from this agent's own scan, never taken from
   * the caller. In the active profile's account: an owned record that fits the slot but whose grant is not
   * ready is reconnected (and appended once ready when it is not attached; one with no OAuth application is given
   * one, chosen as for a new record); otherwise a record is created with
   * the slot's Service URI (a skill slot's slot, the agent slot's declared Service URI, else its name). The
   * attachment it makes counts as made by hand. Same flow, one per agent, as New and Reconnect.
   */
  async authorizeSlot(id: string, slotKey: string, oauthAppId?: string | null): Promise<OAuthConnectFlow> {
    if (typeof slotKey !== 'string' || !slotKey) throw coded('unknown_slot', 'This agent declares no such credential.')
    const a = agent(id)
    const setup = this.setupState(id)
    const target = slotTarget(a, setup, slotKey)
    if (!target) throw coded('unknown_slot', 'This agent declares no such credential.')
    if (!target.missing) throw coded('already_connected', 'This credential is connected already.')
    if (!isOAuthAuthorizableType(target.type)) throw coded('unsupported_type', 'Only a credential you sign in to can be authorized here.')
    const account = activeAccount()
    if (!account) throw coded('account_unavailable', 'Sign in to Cinna to authorize it.')
    const renew = renewable(account, target.judged)
    // A record that has its application keeps it (`oauthAppId` is not read). A kit slot names none, and neither
    // does a record without one: the caller's choice, else the only one there is.
    // A skill or plugin slot (or the agent slot declaring the same one) with no choice: the application Core matches to its Service URI, when Core matches.
    const needsApp = renew ? appless(renew) : target.type === OAUTH_APP_TYPE
    const marketplaceSlot = fromMarketplace(setup, target)
    const matched = needsApp && (oauthAppId === undefined || oauthAppId === null) && target.skillSlot && target.type === OAUTH_APP_TYPE
      ? await matchedOAuthApp(account, target.serviceUri, marketplaceSlot) : undefined
    // A choice the caller made must be one Core matches to the slot (when Core matches; an older core keeps any choice).
    if (needsApp && typeof oauthAppId === 'string' && target.skillSlot && target.type === OAUTH_APP_TYPE) {
      const serving = await oauthAppsMatching(account, target.serviceUri, true)
      if (serving !== null && (serving.length > 0 || marketplaceSlot) && !serving.some(v => v.id === oauthAppId)) throw coded('oauth_app_choice', 'That OAuth application does not serve this credential. Choose another.')
    }
    const oauthApp = needsApp ? matched ?? await chooseOAuthApp(account, oauthAppId) : undefined
    const app = oauthApp ? { oauthApp } : {}
    if (renew) return startFlow(id, account.key, null, renew.cloudId!, { slot: slotKey, unattached: true, ...app })
    return startFlow(id, account.key, target.type, null, { slot: slotKey, serviceUri: target.serviceUri, ...app })
  },
  /**
   * `cinna://oauth-done` came back from Core's end page: poll each waiting flow now (only the one for
   * `credentialId` when given) instead of at its next tick. A nudge, never a result: what the poll reads
   * from Core decides, as on any tick. A flow whose poll is running already is left to it. Answers how many
   * flows it polled.
   */
  nudgeOAuthFlows(credentialId: string | null): number {
    const wanted = typeof credentialId === 'string' ? credentialId.toLowerCase() : null
    let polled = 0
    for (const flow of [...flows.values()]) {
      if (!flowCurrent(flow) || !flow.timer) continue
      if (wanted !== null && flow.dto.credentialId?.toLowerCase() !== wanted) continue
      stopFlow(flow); polled++
      void pollFlow(flow)
    }
    if (polled) logger.info('Polled Google connects now: the browser came back', { count: polled })
    return polled
  },
  oauthFlow(id: string): OAuthConnectFlow | null { const flow = flows.get(id); return flow ? { ...flow.dto } : null },
  async reopenOAuth(id: string, flowId: string): Promise<void> {
    const flow = flows.get(id)
    if (!flow || flow.dto.id !== flowId || flow.dto.state !== 'waiting') throw coded('flow_not_found', 'This connection has ended. Start it again.')
    await runtimeHost.shell.openExternal(flow.url)
  },
  /** Stop polling and forget the flow, whatever its state. The record on Core is kept. */
  cancelOAuth(id: string, flowId: string): void {
    const flow = flows.get(id)
    if (!flow || flow.dto.id !== flowId) return
    stopFlow(flow); flows.delete(id); changed()
  },
  /** Another core service's route on the token endpoint (same bearer, held rule and checks), wired by the hub. */
  registerTokenRoute(path: string, handle: TokenServerRoute): void { tokenServer.route(path, handle) },
  /** Shutdown: the token endpoint stops listening and forgets every bearer. */
  closeTokenServer(): Promise<void> { return tokenServer.close() },
  /** Supplies the session unlock state; installed by the activation owner. */
  installUnlockCheck(fn: (userId: string) => boolean): void { unlocked = fn },
  /** Which profile's GitHub commit identity a kit agent's git gets (and bring its file up to date); installed by the hub. */
  installPluginRepos(fn: (agent: { id: string; path: string }, profile: string | null) => Promise<string | null>): void { pluginRepos = fn },
  installGithubIdentityProfile(fn: (agentId: string) => Promise<string | null>): void { githubIdentityProfile = fn },
  /** Recompute eligible accounts after unlock, lock, logout, deletion or renewal. */
  refreshAccounts,
  /** Shutdown: invalidates every awaited request and stops all account timers. */
  retire(): void {
    lifecycleAbort.abort(); lifecycleAbort = new AbortController(); epoch++
    for (const flow of flows.values()) stopFlow(flow)
    flows.clear(); flowStarts.clear(); tokenBackoff.clear(); oauthAppsCache.clear()
    for (const account of [...accounts.values()]) retireAccount(account)
    provisioned.clear()
    // Read from the store again on the next activation.
    recorded = null; refRecords = null; identities.clear()
    started = false
  },
  /**
   * Profile activation. Switching the current profile changes only settings
   * pinning; delivered files change only when the eligible set does. The first
   * activation also scans for orphaned bare secrets and brings every agent current.
   */
  async activate(userId: string): Promise<void> {
    // A profile switch ends every Google connect in progress: its modal belonged to the other profile.
    if (userId !== currentUser) failFlows(() => true, ACCOUNT_CHANGED)
    signedOut.delete(userId); currentUser = userId; cleanupError = null
    const first = !started
    started = true
    const captured = epoch
    // Credentials Lock: scratch key files a previous run left (a crash, a forced quit).
    if (first) credentialsLockService.sweepScratch()
    await refreshAccounts()
    markAllRootsDirty()
    const scanned = allAgents()
    try { collectOrphanBareCredentials(scanned.map(a => a.path)) }
    catch { cleanupError = 'cleanup_failed' /* Each affected agent retries at preparation. */ }
    if (!first) return
    // Try each folder independently; preparation refuses only the agent whose cleanup failed.
    for (const a of scanned) {
      if (captured !== epoch) return
      if (turnLock.isLocked(a.id)) { queue(a); continue }
      try { await turnLock.withLock(a.id, 'credentials', () => materialize(a, false)) }
      catch { if (captured === epoch && !suspended) cleanupError = 'cleanup_failed' }
    }
    if (captured === epoch) changed()
  },
  /** Logout: drop the profile's cache and keep it ineligible for this app session. */
  signOut(userId: string): void { signedOut.add(userId); repo.clearProfile(userId); void refreshAccounts() },
  clearProfile(userId: string): void { repo.clearProfile(userId) },
  /** Fresh tokens for any profile, current or not: re-derive its account and sync it now. */
  async renewed(userId: string): Promise<void> {
    const existed = accountOf(userId)
    await refreshAccounts()
    const account = accountOf(userId)
    // A newly eligible account was just started by refreshAccounts; starting it again would sync twice.
    if (account && account === existed) { account.syncError = null; account.scheduler.start({ profileUserId: userId, settingsUserId: LOCAL }) }
  },
  setSuspended(value: boolean): void {
    lifecycleAbort.abort(); lifecycleAbort = new AbortController(); suspended = value; epoch++
    for (const account of accounts.values()) account.scheduler.setSuspended(value)
    if (!value) regenerate()
  },
  /** Manual sync stays pinned to the displayed current profile. */
  sync(userId = currentUser, serverUrl?: string | null): Promise<void> {
    try { checkProfile(userId, serverUrl) } catch (error) { return Promise.reject(error) }
    const account = accountOf(userId)
    return account ? syncAccount(account) : Promise.resolve()
  }
}
