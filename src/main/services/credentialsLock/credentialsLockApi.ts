/**
 * Credentials Lock as a window asks for it: the Security tab's status, Lock now, Unlock,
 * Unseal, the Protected values list (Replace, Reveal, Remove), the auto-protection notice's
 * Dismiss, and what turning the lock on would move (P3). The setting itself is
 * `localAgentService.setCredentialsLock`; the moving itself is `autoProtect`. Every answer is
 * data (codes as data: a thrown code never reaches the renderer).
 *
 * Core module: no Electron.
 */
import { localAgentService } from '../localAgents/localAgentService'
import { credentialHelper } from '../serviceCredentials/helper'
import { serviceCredentialService } from '../serviceCredentials/service'
import { localComplete, localCredentialFields, localSecretFields } from '../serviceCredentials/transforms'
import { publishEvent } from '../../host/events'
import { LocalAgentError } from '../../errors'
import { createLogger } from '../../logger/logger'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { credentialsLockService, credentialsScratchDir, type CredentialsLockAgent } from './credentialsLockService'
import { autoProtect, locateForLock, type ProtectLocated } from './autoProtect'
import { apiTokenHeader, coerce } from './envImport'
import { credentialsSealing, SealedRecordError } from './sealing'
import type { LocalCredentialType } from '../../../shared/serviceCredentials'
import {
  CREDENTIALS_LOCK_CHANGED,
  DEFAULT_CREDENTIALS_LOCK_AFTER_MS,
  type CredentialsLockErrorCode,
  type CredentialsLockOnPreviewResult,
  type CredentialsLockResult,
  type CredentialsLockSetting,
  type CredentialsLockStatusDto,
  type CredentialsProtectedResult,
  type CredentialsRevealResult,
  type ProtectedCredentialDto
} from '../../../shared/credentialsLock'

const logger = createLogger('credentials-lock')

type Located = ProtectLocated

function locate(userId: string, agentId: string): Located | null {
  return locateForLock(agentId, userId)
}

function lockAgent(located: Located, setting: CredentialsLockSetting): CredentialsLockAgent {
  return { name: located.name, lockAfterMs: setting.lockAfterMs, scratch: credentialsScratchDir(located.path) }
}
function helperOutdated(agentId: string): boolean {
  try { return credentialHelper.predatesBroker(agentId) } catch { return false }
}
function missing(agentId: unknown): { ok: false; code: CredentialsLockErrorCode } {
  return { ok: false, code: typeof agentId === 'string' && isVaultAgent(agentId) ? 'vault_agent' : 'not_found' }
}

/** The longest value Replace takes for one field (a PEM private key fits many times over). */
const MAX_FIELD_LENGTH = 65_536

/**
 * The agent's protected records: its `local` attachments whose record is a local one. Cloud
 * records are managed on the server and are not listed.
 */
function protectedRows(userId: string, agentId: string): ProtectedCredentialDto[] {
  const slots = localAgentService.get(userId, agentId).credentials
  return serviceCredentialService.attachments(agentId).flatMap((v) => {
    if (v.group !== 'local') return []
    const info = serviceCredentialService.localRecordInfo(v.ref)
    if (!info) return []
    const type = info.dto.type
    return [{ ref: v.ref, kind: 'value' as const, slot: slots.find((slot) => slot.attachment?.credentialId === v.ref)?.name ?? null,
      name: info.dto.name, type, serviceUri: info.dto.serviceUri ?? null, protectedAt: info.updatedAt, fields: [...localCredentialFields(type)], secretFields: [...localSecretFields(type)] }]
  })
}
/** The row `ref` of the agent, or null when the agent has no such protected record. */
function protectedRow(userId: string, agentId: string, ref: unknown): ProtectedCredentialDto | null {
  if (typeof ref !== 'string' || ref === '') return null
  try { return protectedRows(userId, agentId).find((row) => row.ref === ref) ?? null } catch { return null }
}

/** A sentence from main for a failure (never a value); `turn_in_progress` keeps its code. */
function failure(error: unknown): { ok: false; code: CredentialsLockErrorCode; message?: string } {
  if (error instanceof LocalAgentError && error.code === 'turn_in_progress') return { ok: false, code: 'turn_in_progress' }
  return { ok: false, code: 'import_failed', ...(error instanceof Error ? { message: error.message } : {}) }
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
        helperOutdated: located ? helperOutdated(agentId) : false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false }
    }
    const sealing = await credentialsSealing.state().catch(() => 'unavailable' as const)
    // Read after the await: the window may have moved meanwhile.
    const live = credentialsLockService.status(agentId)
    return { enabled: true, lockAfterMs: located.setting.lockAfterMs, ...live, helperOutdated: helperOutdated(agentId),
      outside: autoProtect.outside(located), protectedNotice: autoProtect.notice(agentId),
      sealing, sealingNew: sealing === 'on' && credentialsSealing.keyCreatedThisSession() }
  },

  /** What turning the lock on would move from `credentials/.env` (P3's confirmation): names only. Works with the lock off. */
  lockOnPreview(userId: string, agentId: string): CredentialsLockOnPreviewResult {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    try { return { ok: true, values: { names: autoProtect.preview(located) } } }
    catch { return { ok: false, code: 'import_failed', message: 'This agent’s cinna-agent.json could not be read.' } }
  },

  /** Dismiss the auto-protection notice `id` (the composer's). */
  dismissProtected(userId: string, agentId: string, id: unknown): CredentialsLockResult {
    if (!locate(userId, agentId)) return missing(agentId)
    return autoProtect.dismiss(agentId, id) ? { ok: true } : { ok: false, code: 'not_found' }
  },

  /** The Security tab's Protected values: names, types and field names, never a value. */
  protectedList(userId: string, agentId: string): CredentialsProtectedResult {
    if (!locate(userId, agentId)) return missing(agentId)
    try { return { ok: true, rows: protectedRows(userId, agentId) } } catch (error) { return failure(error) }
  },

  /**
   * Replace…: a write-only update of a protected record, merged over its stored fields, which
   * must stay complete. No presence check (nothing is read out). A sealed record whose key is not
   * in memory takes only a replacement that is complete on its own (`record_sealed` otherwise).
   * Beside a running turn (the protection's shared hold). A record other agents attach too is
   * copied for this agent, theirs left as it was; and what `.env` holds for the slot now never
   * overwrites the new values later (`autoProtect.slotWritten`). `not_enabled` with the lock off:
   * the Protected values list is the lock's.
   */
  async replace(userId: string, agentId: string, ref: unknown, values: unknown): Promise<CredentialsLockResult> {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    const row = protectedRow(userId, agentId, ref)
    if (!row) return { ok: false, code: 'not_found' }
    if (values === null || typeof values !== 'object' || Array.isArray(values)) return { ok: false, code: 'invalid_input', message: 'Nothing to save.' }
    const entries = Object.entries(values as Record<string, unknown>)
    if (entries.length === 0) return { ok: false, code: 'invalid_input', message: 'Nothing to save.' }
    const given: Record<string, unknown> = {}
    for (const [field, value] of entries) {
      if (!row.fields.includes(field)) return { ok: false, code: 'invalid_input', message: `${field.slice(0, 64)} is not a field of ${row.name}.` }
      if (typeof value !== 'string' || value.trim() === '') return { ok: false, code: 'invalid_input', message: `${field} is empty.` }
      if (value.length > MAX_FIELD_LENGTH || value.includes('\0')) return { ok: false, code: 'invalid_input', message: `${field} is not a value Cinna can keep.` }
      given[field] = coerce(field, value)
    }
    return autoProtect.serialized(agentId, async () => {
      let stored: Record<string, unknown> = {}, sealed = false
      try { stored = (await serviceCredentialService.localFields(row.ref)) ?? {} } catch (error) {
        if (!(error instanceof SealedRecordError)) return failure(error)
        sealed = true
      }
      const merged = { ...stored, ...given }
      const type = row.type as LocalCredentialType
      if ((type === 'api_token' && !apiTokenHeader(merged)) || !localComplete(type, merged)) {
        return sealed
          ? { ok: false, code: 'record_sealed', message: `Unlock ${row.name} first, or enter every field it needs.` }
          : { ok: false, code: 'invalid_input', message: `${row.name} would not be complete: the lock keeps a credential only whole.` }
      }
      const info = serviceCredentialService.localRecordInfo(row.ref)
      if (!info) return { ok: false, code: 'not_found' }
      const input = { id: row.ref, name: info.dto.name, type, ...(info.dto.serviceUri ? { serviceUri: info.dto.serviceUri } : {}), ...(info.dto.notes ? { notes: info.dto.notes } : {}), values: merged }
      try {
        await serviceCredentialService.importLocalRecords(agentId, () => ({ inputs: [input], commit: () => undefined }), { hold: 'shared' })
        autoProtect.slotWritten(agentId, located.path, row.slot)
        localAgentService.credentialsLockWrote(userId, agentId)
        return { ok: true }
      } catch (error) { return failure(error) } finally { publishEvent(CREDENTIALS_LOCK_CHANGED, { agentId }) }
    })
  },

  /**
   * Reveal: the record's fields as text, after the user's presence (Phase 2: the helper's unlock,
   * which brings the lock key into memory so a sealed record opens). `denied` when not confirmed.
   * The only path a value reaches a window; never logged.
   */
  async reveal(userId: string, agentId: string, ref: unknown): Promise<CredentialsRevealResult> {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    const row = protectedRow(userId, agentId, ref)
    if (!row) return { ok: false, code: 'not_found' }
    const confirmed = await credentialsLockService.confirm(agentId, { action: 'reveal', agentName: located.name, reason: `Show ${row.name} for ${located.name}`, needsKey: true, credentialName: row.name })
      .catch(() => false)
    try {
      if (!confirmed) return { ok: false, code: 'denied' }
      let fields: Record<string, unknown> | null
      try { fields = await serviceCredentialService.localFields(row.ref) }
      catch (error) {
        if (error instanceof SealedRecordError) return { ok: false, code: 'denied', message: 'This credential is sealed and could not be opened.' }
        return { ok: false, code: 'import_failed', ...(error instanceof Error ? { message: error.message } : {}) }
      }
      if (!fields) return { ok: false, code: 'not_found' }
      const out: Record<string, string> = {}
      for (const [field, value] of Object.entries(fields)) if (value !== undefined && value !== null) out[field] = String(value)
      return { ok: true, values: out }
    } finally { credentialsLockService.dropKeyIfIdle() }
  },

  /**
   * Remove: detach the record from this agent (beside a running turn, as the protection does),
   * then delete it unless another agent still attaches it. `not_enabled` with the lock off.
   */
  async remove(userId: string, agentId: string, ref: unknown): Promise<CredentialsLockResult> {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    const row = protectedRow(userId, agentId, ref)
    if (!row) return { ok: false, code: 'not_found' }
    return autoProtect.serialized(agentId, async () => {
      try {
        await serviceCredentialService.detachLocalShared(agentId, row.ref)
        if (serviceCredentialService.localAttachers(row.ref).length === 0) serviceCredentialService.remove(row.ref)
        logger.info('removed a protected credential', { agentId })
        localAgentService.credentialsLockWrote(userId, agentId)
        return { ok: true as const }
      } catch (error) { return failure(error) } finally { publishEvent(CREDENTIALS_LOCK_CHANGED, { agentId }) }
    })
  },

  set(userId: string, agentId: string, value: unknown): Promise<CredentialsLockResult> {
    return localAgentService.setCredentialsLock(userId, agentId, value)
  },

  lockNow(userId: string, agentId: string): CredentialsLockResult {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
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
    if (!located) return missing(agentId)
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    const outcome = await credentialsLockService.unlock(agentId, lockAgent(located, located.setting))
    return outcome === 'unlocked' ? { ok: true } : { ok: false, code: outcome }
  }
}
