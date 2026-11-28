/**
 * Credentials Lock as a window asks for it: the Security tab's status, Lock now,
 * Unlock, and the `.env` import (L8). The setting itself is `localAgentService.setCredentialsLock`. Every answer is
 * data (codes as data: a thrown code never reaches the renderer).
 *
 * Core module: no Electron.
 */
import { closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { localAgentService } from '../localAgents/localAgentService'
import { desktopStateService } from '../localAgents/desktopStateService'
import { ENV_FILE, credentialStates, parseEnvKeysText } from '../localAgents/agentFolderText'
import type { CinnaAgentManifest } from '../../../shared/kit/manifest'
import { credentialHelper } from '../serviceCredentials/helper'
import { serviceCredentialService } from '../serviceCredentials/service'
import { readManifest, manifestPath, readStamp, stampsMatch, type ManifestStamp } from '../../kit/manifestIo'
import { publishEvent } from '../../host/events'
import { LocalAgentError } from '../../errors'
import { createLogger } from '../../logger/logger'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { credentialsLockService, credentialsScratchDir, type CredentialsLockAgent } from './credentialsLockService'
import { countEnvValues, planEnvImport, rewriteEnvImport } from './envImport'
import { credentialsSealing } from './sealing'
import {
  CREDENTIALS_LOCK_CHANGED,
  DEFAULT_CREDENTIALS_LOCK_AFTER_MS,
  type CredentialsEnvImportPlanResult,
  type CredentialsEnvImportResult,
  type CredentialsLockErrorCode,
  type CredentialsLockResult,
  type CredentialsLockSetting,
  type CredentialsLockStatusDto
} from '../../../shared/credentialsLock'

const logger = createLogger('credentials-lock')

interface Located { name: string; path: string; setting: CredentialsLockSetting | null }

function locate(userId: string, agentId: string): Located | null {
  if (typeof agentId !== 'string' || isVaultAgent(agentId)) return null
  try {
    const a = localAgentService.get(userId, agentId)
    return { name: a.name || agentId, path: a.path, setting: desktopStateService.read(a.path, a.kind).credentialsLock ?? null }
  } catch { return null }
}

/**
 * A kit agent's `credentials/.env` as text with its stamp, or null (no kit helper, so a bare
 * agent; no file; a link or not a file). The kit helper is the file's only reader, so its
 * presence is the question (`credentialHelper` owns the kind check).
 */
interface EnvFile {
  path: string
  /** The text, or null when the bytes are not UTF-8 (the kit reader fails on such a file too). */
  text: string | null
  /** For counting only: the bytes decoded with replacement. */
  loose: string
  stamp: ManifestStamp
}
function readEnv(located: Located, agentId: string): EnvFile | null {
  try { if (credentialHelper.version(agentId) === undefined) return null } catch { return null }
  const path = join(located.path, ENV_FILE)
  try {
    // Never through a link: the rewrite renames over the path, which would replace the link itself.
    const stat = lstatSync(path)
    if (!stat.isFile()) return null
    // One read: the stamp is of the bytes the plan is made from.
    const bytes = readFileSync(path)
    let text: string | null
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { text = null }
    const stamp = { mtimeMs: stat.mtimeMs, size: stat.size, hash: createHash('sha256').update(bytes).digest('hex') }
    return { path, text, loose: bytes.toString('utf8'), stamp }
  } catch { return null }
}
const NOT_UTF8 = 'credentials/.env is not UTF-8 text, so nothing was imported.'

/**
 * Each agent's last plan, behind a random token: the renderer hands back only the token,
 * and the stamp it stands for never leaves main. A newer plan replaces the older one.
 */
const plans = new Map<string, { token: string; stamp: ManifestStamp }>()

/** Replace `path` with `text` in one rename, keeping its mode. */
function writeEnvAtomically(path: string, text: string): void {
  const mode = lstatSync(path).mode & 0o777
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeSync(fd, text); fchmodSync(fd, mode); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* renamed or never written */ }
    throw error
  }
}

/** The plan for `text`, with the declared slots that already have a credential attached left out. */
function planFor(located: Located, text: string) {
  const manifest: CinnaAgentManifest = readManifest(manifestPath(located.path))
  const attached = new Set(credentialStates(manifest, parseEnvKeysText(text), serviceCredentialService.metadataForPath(located.path))
    .filter((slot) => slot.attachment !== null).map((slot) => slot.name))
  return planEnvImport(manifest, text, attached)
}

/** A refusal found under the hold, carried out of it as a code. */
class EnvImportRefusal extends Error { constructor(readonly code: CredentialsLockErrorCode) { super(code) } }


/** Why an agent cannot import: a vault agent, a missing one, or one whose lock is off. */
function refusal(located: Located | null, agentId: string): { ok: false; code: CredentialsLockErrorCode } | null {
  if (!located) return { ok: false, code: isVaultAgent(agentId) ? 'vault_agent' : 'not_found' }
  if (!located.setting) return { ok: false, code: 'not_enabled' }
  return null
}
function lockAgent(located: Located, setting: CredentialsLockSetting): CredentialsLockAgent {
  return { name: located.name, lockAfterMs: setting.lockAfterMs, scratch: credentialsScratchDir(located.path) }
}
function helperOutdated(agentId: string): boolean {
  try { return credentialHelper.predatesBroker(agentId) } catch { return false }
}

export const credentialsLockApi = {
  /**
   * With the lock on, also whether this install seals (Phase 2): that asks the vault helper
   * once per session, so it is awaited only for an agent whose lock is on.
   */
  async status(userId: string, agentId: string): Promise<CredentialsLockStatusDto> {
    const located = locate(userId, agentId)
    if (!located?.setting) {
      const live = credentialsLockService.status(agentId)
      return { enabled: false, lockAfterMs: DEFAULT_CREDENTIALS_LOCK_AFTER_MS, state: 'locked', until: null, method: live.method, pending: null,
        helperOutdated: located ? helperOutdated(agentId) : false, envValues: { count: 0, importable: false }, sealing: 'unavailable', sealingNew: false }
    }
    const sealing = await credentialsSealing.state().catch(() => 'unavailable' as const)
    // Read after the await: the window may have moved meanwhile.
    const live = credentialsLockService.status(agentId)
    const env = readEnv(located, agentId)
    let importable = false
    if (env?.text != null) { try { importable = planFor(located, env.text).slots.length > 0 } catch { /* no manifest: nothing to import */ } }
    return { enabled: true, lockAfterMs: located.setting.lockAfterMs, ...live, helperOutdated: helperOutdated(agentId),
      envValues: { count: env ? countEnvValues(env.loose) : 0, importable },
      sealing, sealingNew: sealing === 'on' && credentialsSealing.keyCreatedThisSession() }
  },

  /** What Import… would do, for its confirm: names only, and a token for the file as read. */
  envImportPlan(userId: string, agentId: string): CredentialsEnvImportPlanResult {
    const located = locate(userId, agentId)
    const refused = refusal(located, agentId)
    if (refused) return refused
    const env = readEnv(located!, agentId)
    if (!env) return { ok: false, code: 'nothing_to_import' }
    if (env.text === null) return { ok: false, code: 'import_failed', message: NOT_UTF8 }
    let plan
    try { plan = planFor(located!, env.text) } catch { return { ok: false, code: 'import_failed', message: 'This agent’s cinna-agent.json could not be read.' } }
    const token = randomUUID()
    plans.set(agentId, { token, stamp: env.stamp })
    return { ok: true, plan: { slots: plan.slots.map(({ name, type, envNames }) => ({ name, type, envNames })), unmapped: plan.unmapped, token } }
  },

  /**
   * Import…: each declared slot `.env` fills becomes an encrypted local credential attached
   * to the agent, then each imported line becomes `# NAME=  # moved into Cinna (Credentials
   * Lock)`. Refused while the lock is off, for a vault agent, or when the file is not the one
   * the dialog read (the plan's `token`). Nothing in the file changes unless every record was made and
   * attached (`importLocalRecords`).
   */
  async envImport(userId: string, agentId: string, token: unknown): Promise<CredentialsEnvImportResult> {
    const located = locate(userId, agentId)
    const refused = refusal(located, agentId)
    if (refused) return refused
    const held = typeof agentId === 'string' ? plans.get(agentId) : undefined
    if (typeof token !== 'string' || !held || held.token !== token) return { ok: false, code: 'invalid_input' }
    const stamp = held.stamp
    try {
      const imported = await serviceCredentialService.importLocalRecords(agentId, () => {
        // Read again under the hold: the stamp decides, and the plan is the file's as it is now.
        const env = readEnv(located!, agentId)
        if (!env || !stampsMatch(env.stamp, stamp)) throw new EnvImportRefusal('env_changed')
        if (env.text === null) throw new EnvImportRefusal('import_failed')
        const text = env.text
        const plan = planFor(located!, text)
        if (plan.slots.length === 0) throw new EnvImportRefusal('nothing_to_import')
        const names = new Set(plan.slots.flatMap((slot) => slot.envNames))
        return {
          inputs: plan.slots.map((slot) => ({ name: slot.name, type: slot.type, ...(slot.serviceUri ? { serviceUri: slot.serviceUri } : {}),
            notes: 'Imported from credentials/.env', values: slot.values })),
          commit: () => {
            // The last check before the rename: an editor's save while the records were made.
            if (!stampsMatch(readStamp(env.path), env.stamp)) throw new EnvImportRefusal('env_changed')
            writeEnvAtomically(env.path, rewriteEnvImport(text, names))
          }
        }
      })
      plans.delete(agentId)
      logger.info('imported credentials/.env', { agentId, imported })
      return { ok: true, imported }
    } catch (error) {
      if (error instanceof EnvImportRefusal) return error.code === 'import_failed' ? { ok: false, code: 'import_failed', message: NOT_UTF8 } : { ok: false, code: error.code }
      if (error instanceof LocalAgentError && error.code === 'turn_in_progress') return { ok: false, code: 'turn_in_progress' }
      // Main's sentence (a field that fails validation, the keychain locked): never a value.
      return { ok: false, code: 'import_failed', message: error instanceof Error ? error.message : undefined }
    } finally {
      publishEvent(CREDENTIALS_LOCK_CHANGED, { agentId })
    }
  },

  set(userId: string, agentId: string, value: unknown): Promise<CredentialsLockResult> {
    return localAgentService.setCredentialsLock(userId, agentId, value)
  },

  lockNow(userId: string, agentId: string): CredentialsLockResult {
    const located = locate(userId, agentId)
    if (!located) return { ok: false, code: isVaultAgent(agentId) ? 'vault_agent' : 'not_found' }
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    credentialsLockService.lock(agentId, 'lock now')
    return { ok: true }
  },

  /**
   * Unseal… (Phase 2) on an agent without the lock whose attached records are still sealed: the
   * helper's prompt, then they are unsealed and delivered. `denied` when not confirmed (or this
   * build cannot open them).
   */
  async unseal(userId: string, agentId: string): Promise<CredentialsLockResult> {
    if (typeof agentId !== 'string' || isVaultAgent(agentId)) return { ok: false, code: 'vault_agent' }
    try { localAgentService.get(userId, agentId) } catch { return { ok: false, code: 'not_found' } }
    try { return await serviceCredentialService.unsealFor(agentId) ? { ok: true } : { ok: false, code: 'denied' } }
    catch (error) { return { ok: false, code: 'denied', message: error instanceof Error ? error.message : undefined } }
  },

  /** The notice's Unlock: raise the prompt for what is held, or unlock up front. */
  async unlock(userId: string, agentId: string): Promise<CredentialsLockResult> {
    const located = locate(userId, agentId)
    if (!located) return { ok: false, code: isVaultAgent(agentId) ? 'vault_agent' : 'not_found' }
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    const outcome = await credentialsLockService.unlock(agentId, lockAgent(located, located.setting))
    return outcome === 'unlocked' ? { ok: true } : { ok: false, code: outcome }
  }
}
