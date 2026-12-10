/**
 * Credentials Lock as a window asks for it: the Security tab's status, Lock now, Unlock,
 * Unseal, the Protected values list (Replace, Reveal, Remove; for a Secret file Replace… through
 * the host's open dialog and Save a copy… through its save dialog), the auto-protection notice's
 * Dismiss, and what turning the lock on would move (P3). The setting itself is
 * `localAgentService.setCredentialsLock`; the moving itself is `autoProtect`. Every answer is
 * data (codes as data: a thrown code never reaches the renderer).
 *
 * Core module: no Electron.
 */
import { closeSync, constants as fsConstants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { localAgentService } from '../localAgents/localAgentService'
import { credentialHelper } from '../serviceCredentials/helper'
import { serviceCredentialService } from '../serviceCredentials/service'
import { decodeSecretFileContent, isTextBytes, localComplete, localLockFields, lockValuesOf, recordValuesOfLock, secretFileValues } from '../serviceCredentials/transforms'
import { publishEvent } from '../../host/events'
import { runtimeHost } from '../../host/runtimeHost'
import { LocalAgentError } from '../../errors'
import { createLogger } from '../../logger/logger'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { credentialsLockService, credentialsScratchDir, type CredentialsLockAgent } from './credentialsLockService'
import { autoProtect, locateForLock, type ProtectLocated } from './autoProtect'
import { apiTokenHeader, coerce } from './envImport'
import { credentialsSealing, SealedRecordError } from './sealing'
import { SECRET_FILE_MAX_BYTES, isSecretFileName, type LocalCredentialType } from '../../../shared/serviceCredentials'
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
 * The agent's protected records: its `local` attachments whose record is a local one, then (with
 * `cloud`, the list only) its attachments from an account that resolve to a cloud record. A
 * cloud record is managed on the server: it is listed, never replaced, revealed, copied or
 * removed here, so every action looks a row up without it ({@link protectedRow}).
 */
function protectedRows(userId: string, agentId: string, options: { cloud?: boolean } = {}): ProtectedCredentialDto[] {
  const slots = localAgentService.get(userId, agentId).credentials
  const attachments = serviceCredentialService.attachments(agentId)
  const local = attachments.flatMap((v) => {
    if (v.group !== 'local') return []
    const info = serviceCredentialService.localRecordInfo(v.ref)
    if (!info) return []
    const type = info.dto.type
    const file = type === 'file' ? info.dto.file ?? null : null
    const row: ProtectedCredentialDto = { ref: v.ref, source: 'local', kind: type === 'file' ? 'file' : 'value', slot: slots.find((slot) => slot.attachment?.credentialId === v.ref)?.name ?? null,
      name: info.dto.name, type, serviceUri: info.dto.serviceUri ?? null, protectedAt: info.updatedAt, ...localLockFields(type, info.dto.apiToken) }
    const labels = Object.fromEntries((info.dto.apiToken?.declaredFields ?? []).filter((f) => f.label && f.label !== f.key).map((f) => [`params.${f.key}`, f.label]))
    if (Object.keys(labels).length) row.fieldLabels = labels
    if (type === 'file') row.file = { filename: file?.filename ?? info.dto.name, size: file?.size ?? 0, sha256: file?.sha256 ?? '', mimeType: file?.mimeType ?? null, text: file?.text === true }
    return [row]
  })
  if (!options.cloud) return local
  const cloud = attachments.flatMap((v) => {
    const dto = v.credential
    if (v.group === 'local' || v.origin !== 'cloud' || !dto || dto.origin !== 'cloud') return []
    const type = dto.type
    // A slot's attachment names the record by its row id; the account's reference is the cloud id.
    const row: ProtectedCredentialDto = { ref: v.ref, source: 'cloud', kind: type === 'file' ? 'file' : 'value', slot: slots.find((slot) => slot.attachment?.credentialId === dto.id)?.name ?? null,
      name: dto.name, type, serviceUri: dto.serviceUri ?? null, protectedAt: null, fields: [], secretFields: [],
      cloud: { account: v.groupLabel, relation: dto.relation, ownerEmail: dto.ownerEmail ?? null, state: v.state } }
    if (type === 'file' && dto.file) row.file = { filename: dto.file.filename, size: dto.file.size, sha256: dto.file.sha256, mimeType: dto.file.mimeType ?? null, text: dto.file.text === true }
    return [row]
  })
  return [...local, ...cloud]
}

/** Codes a save or attach of a Secret file carries (`transforms.ts`), passed through as data. */
const FILE_CODES = new Set<CredentialsLockErrorCode>(['file_too_large', 'invalid_file_content', 'invalid_filename', 'file_credentials_total_too_large'])

/**
 * A file the user picked for Replace…: read once, never through a link, a regular non-empty file
 * of at most 1 MiB. Codes as data.
 */
function readPickedFile(path: string): { ok: true; bytes: Buffer } | { ok: false; code: CredentialsLockErrorCode; message: string } {
  let fd: number
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)) }
  catch { return { ok: false, code: 'invalid_file_content', message: 'That file could not be read. Choose the file itself, not a link to it.' } }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { ok: false, code: 'invalid_file_content', message: 'Choose a file, not a folder.' }
    if (stat.size > SECRET_FILE_MAX_BYTES) return { ok: false, code: 'file_too_large', message: 'The file is larger than 1 MB (1,048,576 bytes). Use a smaller file.' }
    const bytes = readFileSync(fd)
    if (bytes.length === 0) return { ok: false, code: 'invalid_file_content', message: 'The file is empty.' }
    if (bytes.length > SECRET_FILE_MAX_BYTES) return { ok: false, code: 'file_too_large', message: 'The file is larger than 1 MB (1,048,576 bytes). Use a smaller file.' }
    return { ok: true, bytes }
  } catch { return { ok: false, code: 'invalid_file_content', message: 'That file could not be read.' } } finally { closeSync(fd) }
}

/** Write `bytes` to `path` 0600 through a temp file in the same folder and a rename. */
function writePrivateCopy(path: string, bytes: Buffer): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* renamed or never written */ }
    throw error
  }
}
/** The local row `ref` of the agent, or null when the agent has no such protected local record (a cloud ref is never one). */
function protectedRow(userId: string, agentId: string, ref: unknown): ProtectedCredentialDto | null {
  if (typeof ref !== 'string' || ref === '') return null
  try { return protectedRows(userId, agentId).find((row) => row.ref === ref) ?? null } catch { return null }
}

/** A sentence from main for a failure (never a value); `turn_in_progress` and a Secret file's codes keep theirs. */
function failure(error: unknown): { ok: false; code: CredentialsLockErrorCode; message?: string } {
  if (error instanceof LocalAgentError && error.code === 'turn_in_progress') return { ok: false, code: 'turn_in_progress' }
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && FILE_CODES.has(code as CredentialsLockErrorCode)) return { ok: false, code: code as CredentialsLockErrorCode, ...(error instanceof Error ? { message: error.message } : {}) }
  return { ok: false, code: 'import_failed', ...(error instanceof Error ? { message: error.message } : {}) }
}

/** A protected record's fields after the presence check; a sealed record that would not open is `denied`. */
async function openFields(ref: string): Promise<{ ok: true; values: Record<string, unknown> } | { ok: false; code: CredentialsLockErrorCode; message?: string }> {
  let fields: Record<string, unknown> | null
  try { fields = await serviceCredentialService.localFields(ref) }
  catch (error) {
    if (error instanceof SealedRecordError) return { ok: false, code: 'denied', message: 'This credential is sealed and could not be opened.' }
    return { ok: false, code: 'import_failed', ...(error instanceof Error ? { message: error.message } : {}) }
  }
  return fields ? { ok: true, values: fields } : { ok: false, code: 'not_found' }
}

/** A `file` record's filename and bytes from its fields, or null. Main only. */
function fileOf(fields: Record<string, unknown>): { filename: string; bytes: Buffer } | null {
  if (!isSecretFileName(fields.filename)) return null
  try { return { filename: fields.filename, bytes: decodeSecretFileContent(fields.content_base64) } } catch { return null }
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
        helperOutdated: located ? helperOutdated(agentId) : false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false,
        // What this session already knows, never a helper call: records another build sealed stay sealed after the lock is turned off.
        sealedBy: credentialsSealing.sealedBy() }
    }
    const sealing = await credentialsSealing.state().catch(() => 'unavailable' as const)
    // Read after the await: the window may have moved meanwhile.
    const live = credentialsLockService.status(agentId)
    return { enabled: true, lockAfterMs: located.setting.lockAfterMs, ...live, helperOutdated: helperOutdated(agentId),
      outside: autoProtect.outside(located), protectedNotice: autoProtect.notice(agentId),
      sealing, sealingNew: sealing === 'on' && credentialsSealing.keyCreatedThisSession(),
      sealedBy: sealing === 'other-build' ? credentialsSealing.sealedBy() : null }
  },

  /**
   * What turning the lock on would move (P3's confirmation): the `credentials/.env` names and the
   * files directly in `credentials/`, names only. Works with the lock off.
   */
  async lockOnPreview(userId: string, agentId: string): Promise<CredentialsLockOnPreviewResult> {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    // A file git tracks is never moved, so it is not listed either.
    await autoProtect.refreshTracked(located)
    try { const preview = autoProtect.preview(located); return { ok: true, values: { names: preview.names }, files: { names: preview.files } } }
    catch { return { ok: false, code: 'import_failed', message: 'This agent’s cinna-agent.json could not be read.' } }
  },

  /** Dismiss the auto-protection notice `id` (the composer's). */
  dismissProtected(userId: string, agentId: string, id: unknown): CredentialsLockResult {
    if (!locate(userId, agentId)) return missing(agentId)
    return autoProtect.dismiss(agentId, id) ? { ok: true } : { ok: false, code: 'not_found' }
  },

  /** The Security tab's Protected values: names, types and field names, never a value; local records first, then cloud ones (listed only). */
  protectedList(userId: string, agentId: string): CredentialsProtectedResult {
    if (!locate(userId, agentId)) return missing(agentId)
    try { return { ok: true, rows: protectedRows(userId, agentId, { cloud: true }) } } catch (error) { return failure(error) }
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
    if (row.kind === 'file') return { ok: false, code: 'invalid_input', message: `${row.name} is a file: replace it with a file.` }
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
      const type = row.type as LocalCredentialType
      // Flat (D6): an `api_token`'s params are `params.<key>` fields, merged over the stored ones and put back into its params.
      const flat = { ...lockValuesOf(type, stored), ...given }
      const shape = serviceCredentialService.localRecordInfo(row.ref)?.dto.apiToken
      // Sealed, nothing stored is read: the record's declared fields still decide, and a param left out would be lost.
      const base = sealed && shape ? { declared_fields: shape.declaredFields, params: shape.params.map((p) => ({ key: p.key, value: '', secret: p.secret })) } : stored
      const schemeKept = type !== 'api_token' || apiTokenHeader(flat)
      // Sealed, the stored scheme is unread: a Replace that names none would save the record as bearer.
      // Metadata from before 1.39.0 has no shape, so its scheme is unknown and may not be bearer either.
      const schemeUnread = sealed && type === 'api_token' && flat.api_token_type === undefined && (!shape || shape.scheme !== 'bearer')
      const merged = recordValuesOfLock(type, flat, base)
      // Only a param that held a value is lost when left out; one saved blank stays blank (`filled: false`; older metadata has no bit: filled).
      const blankKeys = new Set((shape?.params ?? []).filter((p) => p.filled === false).map((p) => p.key))
      const lost = sealed && Array.isArray(merged.params) && merged.params.some((p: { key?: string; value?: unknown }) => p.value === '' && !blankKeys.has(String(p.key)))
      if (!schemeKept || schemeUnread || lost || !localComplete(type, merged)) {
        // Another build's key sealed it: no unlock here opens it, so the whole record is entered again.
        if (sealed && credentialsSealing.stateNow() === 'other-build') {
          return { ok: false, code: 'invalid_input', message: `${row.name} was sealed by another build: enter every field it needs.` }
        }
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
   * Reveal, after the user's presence (Phase 2: the helper's unlock, which brings the lock key
   * into memory so a sealed record opens): a value record's fields as text (`kind: 'values'`); a
   * Secret file's content when it is UTF-8 text without NUL (`kind: 'text'`), else only its size
   * and SHA-256 (`kind: 'binary'`). `denied` when not confirmed. The only path a value reaches a
   * window; never logged.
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
      const fields = await openFields(row.ref)
      if (!fields.ok) return fields
      if (row.kind === 'file') {
        const file = fileOf(fields.values)
        if (!file) return { ok: false, code: 'not_found' }
        if (isTextBytes(file.bytes)) return { ok: true, kind: 'text', filename: file.filename, text: file.bytes.toString('utf8') }
        return { ok: true, kind: 'binary', filename: file.filename, size: file.bytes.length, sha256: createHash('sha256').update(file.bytes).digest('hex') }
      }
      const out: Record<string, string> = {}
      for (const [field, value] of Object.entries(lockValuesOf(row.type, fields.values))) if (value !== undefined && value !== null) out[field] = String(value)
      return { ok: true, kind: 'values', values: out }
    } finally { credentialsLockService.dropKeyIfIdle() }
  },

  /**
   * Replace… for a Secret file: the host's open dialog (no presence check: nothing is read out),
   * then the chosen file (a regular non-empty file of at most 1 MiB, never through a link)
   * replaces the record's content. The record keeps its filename when it serves a declared slot
   * (a `file` slot names the file it reads) or when the chosen file's name is not one a secret
   * file may have or another of the agent's files already has it; otherwise it takes the chosen
   * file's name. A record other agents attach too is copied for this agent (copy-on-write).
   * `cancelled` when the dialog is closed; `not_supported` on a host without dialogs;
   * `not_enabled` with the lock off.
   */
  async replaceFile(userId: string, agentId: string, ref: unknown): Promise<CredentialsLockResult> {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    if (!located.setting) return { ok: false, code: 'not_enabled' }
    const row = protectedRow(userId, agentId, ref)
    if (!row) return { ok: false, code: 'not_found' }
    if (row.kind !== 'file' || !row.file) return { ok: false, code: 'invalid_input', message: `${row.name} is not a file.` }
    const dialogs = runtimeHost.dialogs
    if (!dialogs) return { ok: false, code: 'not_supported' }
    const path = await dialogs.openFile({ title: `Replace ${row.file.filename}` }).catch(() => null)
    if (!path) return { ok: false, code: 'cancelled' }
    const picked = readPickedFile(path)
    if (!picked.ok) return picked
    const current = row.file.filename
    const chosen = basename(path)
    const taken = new Set(protectedRows(userId, agentId).filter((r) => r.kind === 'file' && r.ref !== row.ref).map((r) => r.file?.filename))
    const filename = row.slot === null && chosen !== current && isSecretFileName(chosen) && !taken.has(chosen) ? chosen : current
    if (!isSecretFileName(filename)) return { ok: false, code: 'invalid_filename', message: 'The file name must be 1 to 128 letters, digits, dots, dashes or underscores, and not . or ..' }
    return autoProtect.serialized(agentId, async () => {
      const info = serviceCredentialService.localRecordInfo(row.ref)
      if (!info) return { ok: false, code: 'not_found' }
      // The type stays informational: kept only for the same filename.
      const mime = filename === current ? info.dto.file?.mimeType ?? null : null
      const input = { id: row.ref, name: info.dto.name, type: 'file' as const, ...(info.dto.serviceUri ? { serviceUri: info.dto.serviceUri } : {}), ...(info.dto.notes ? { notes: info.dto.notes } : {}), values: secretFileValues(filename, picked.bytes, mime) }
      try {
        await serviceCredentialService.importLocalRecords(agentId, () => ({ inputs: [input], commit: () => undefined }), { hold: 'shared' })
        logger.info('replaced a protected file', { agentId })
        localAgentService.credentialsLockWrote(userId, agentId)
        return { ok: true as const }
      } catch (error) { return failure(error) } finally { publishEvent(CREDENTIALS_LOCK_CHANGED, { agentId }) }
    })
  },

  /**
   * Save a copy… of a protected Secret file: presence first (as Reveal), then the host's save
   * dialog with the filename, then the bytes are written there 0600. The content never reaches a
   * window. `denied`, `cancelled`, `not_supported`; `invalid_input` for a value record.
   */
  async saveCopy(userId: string, agentId: string, ref: unknown): Promise<CredentialsLockResult> {
    const located = locate(userId, agentId)
    if (!located) return missing(agentId)
    const row = protectedRow(userId, agentId, ref)
    if (!row) return { ok: false, code: 'not_found' }
    if (row.kind !== 'file' || !row.file) return { ok: false, code: 'invalid_input', message: `${row.name} is not a file.` }
    const dialogs = runtimeHost.dialogs
    if (!dialogs) return { ok: false, code: 'not_supported' }
    const confirmed = await credentialsLockService.confirm(agentId, { action: 'reveal', agentName: located.name, reason: `Save a copy of ${row.file.filename} for ${located.name}`, needsKey: true, credentialName: row.name })
      .catch(() => false)
    try {
      if (!confirmed) return { ok: false, code: 'denied' }
      const fields = await openFields(row.ref)
      if (!fields.ok) return fields
      const file = fileOf(fields.values)
      if (!file) return { ok: false, code: 'not_found' }
      const path = await dialogs.saveFile({ title: `Save a copy of ${file.filename}`, defaultName: file.filename }).catch(() => null)
      if (!path) return { ok: false, code: 'cancelled' }
      try { writePrivateCopy(path, file.bytes) } catch (error) {
        return { ok: false, code: 'import_failed', message: `The copy could not be written${error instanceof Error && 'code' in error ? ` (${String((error as { code?: unknown }).code)})` : ''}.` }
      }
      logger.info('saved a copy of a protected file', { agentId })
      return { ok: true }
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
