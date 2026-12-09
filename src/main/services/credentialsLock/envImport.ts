/**
 * Credentials Lock, L8 / round 2 auto-protection: moving the values of a kit agent's
 * `credentials/.env` into encrypted local credentials. The file is the user's, and the lock does not cover
 * it: with the broker URL set, the kit reader still reads `.env` for every slot the
 * broker's answer does not cover.
 *
 * Pure text in, plan or text out: no file access and no logging, so no value
 * leaves through here. The lines are read with the readiness parser
 * (`parseEnvLine`, the kit's `_parse_env_file` step for step), and a slot takes
 * the names under its prefix as the kit's `_local_payload` does.
 *
 * Core module: no Electron.
 */
import type { CinnaAgentManifest, CredentialSlot } from '../../../shared/kit/manifest'
import { slotEnvPrefix } from '../../../shared/kit/manifest'
import type { CredentialsOutsideReason } from '../../../shared/credentialsLock'
import { API_TOKEN_SCHEMES, LOCAL_CREDENTIAL_TYPES, type LocalCredentialType } from '../../../shared/serviceCredentials'
import { parseEnvLine } from '../localAgents/agentFolderText'
import { pySplitLines, pySplitLinesKeepEnds, pyStrip } from '../localAgents/envFile'
import { localComplete, localEnvField, lockFieldOfEnv, lockValuesOf, recordValuesOfLock } from '../serviceCredentials/transforms'
import { API_TOKEN_PARAM_FIELD_PREFIX, normaliseDeclaredFields } from '../../../shared/apiTokenAuth'

/** One slot to import: main only, since it carries the values. */
export interface EnvImportSlot {
  name: string
  type: LocalCredentialType
  serviceUri: string | null
  envNames: string[]
  values: Record<string, unknown>
}
/** A name that stays in the file, and why: names only. */
export interface EnvUnmapped { name: string; reason: CredentialsOutsideReason; slot?: string; unknownFields?: string[] }
export interface EnvImportPlan {
  slots: EnvImportSlot[]
  unmapped: EnvUnmapped[]
}

/** What replaces each imported assignment: the name stays, as a comment, and the value goes. */
export const MOVED_MARK = '# moved into Cinna (Credentials Lock)'
export const movedLine = (name: string): string => `# ${name}=  ${MOVED_MARK}`

/** The names `.env` gives a value, each with its last assignment's value (the one the kit reads). */
export function effectiveValues(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const raw of pySplitLines(text)) {
    const assignment = parseEnvLine(raw)
    if (assignment) values.set(assignment.key, assignment.value)
  }
  for (const [key, value] of values) if (value === '') values.delete(key)
  return values
}

/**
 * Python's `int(text)` for the ASCII forms: surrounding whitespace, an optional sign, and
 * digits with single underscores between them. Anything else (`1e3`, `0x10`, `9.0`, `1__0`)
 * is null, as `int()` raises on it and the kit keeps the text.
 */
export function pyInt(text: string): number | null {
  const t = pyStrip(text)
  return /^[+-]?\d+(?:_\d+)*$/.test(t) ? Number(t.replace(/_/g, '')) : null
}

/** The kit's `_coerce`: a port as a number, `is_*` / `use_*` as a boolean, else the text. */
export function coerce(field: string, raw: string): unknown {
  if (field === 'port' || field.endsWith('_port')) return pyInt(raw) ?? raw
  if (field.startsWith('is_') || field.startsWith('use_')) {
    const v = raw.trim().toLowerCase()
    if (['true', 'yes', '1', 'on'].includes(v)) return true
    if (['false', 'no', '0', 'off'].includes(v)) return false
  }
  return raw
}

/**
 * An `api_token` slot's auth scheme, made one a local record keeps, the way the kit reads it
 * (`_derive_api_token`): none is `bearer`, and `bearer`, `custom`, `basic` and `query` stay (each
 * scheme's own input is `localComplete`'s to check); any other type renders `api_token_template`
 * as `custom` does, so such a type becomes `custom`, and without a template it is refused (false).
 * Mutates `values`.
 */
export function apiTokenHeader(values: Record<string, unknown>): boolean {
  const type = values.api_token_type
  if (type === undefined || (API_TOKEN_SCHEMES as readonly unknown[]).includes(type)) return true
  if (typeof values.api_token_template !== 'string' || values.api_token_template === '') return false
  values.api_token_type = 'custom'
  return true
}

/**
 * A slot's record values from its `.env` fields (lower-cased, after the prefix, coerced) over
 * `base`, the values of the record it updates (absent for a new record), or null when an
 * `api_token`'s type cannot be kept ({@link apiTokenHeader}). An `api_token`'s `param_<key>`
 * fields become params (C4/C6: secret unless the slot declares the field `secret: false`; the record is sealed
 * whole either way), and a new record takes the slot's `declared_fields`; an updated one keeps its own (C9).
 * The slot's `auth` is not applied: the kit does not apply it to `.env` either.
 */
export function slotRecordValues(slot: CredentialSlot, env: Record<string, unknown>, base?: Record<string, unknown>): Record<string, unknown> | null {
  const type = slot.type
  const flat: Record<string, unknown> = { ...lockValuesOf(type, base ?? {}) }
  for (const [field, value] of Object.entries(env)) flat[lockFieldOfEnv(type, field)] = value
  if (type !== 'api_token') return flat
  if (!apiTokenHeader(flat)) return null
  const declared = normaliseDeclaredFields(slot.declared_fields)
  const stand = base ?? (declared.length ? { declared_fields: declared } : {})
  // A declared non-secret field `.env` does not give (and the updated record has no value for) starts at its `default`.
  for (const field of normaliseDeclaredFields(stand.declared_fields)) {
    const name = API_TOKEN_PARAM_FIELD_PREFIX + field.key
    if (!field.secret && field.default && (flat[name] === undefined || flat[name] === '')) flat[name] = field.default
  }
  return recordValuesOfLock(type, flat, stand)
}

/** How many names `.env` gives a non-empty value: the Security tab's N. */
export function countEnvValues(text: string): number {
  return effectiveValues(text).size
}

/**
 * Which declared slots `.env` can fill a local record for, with the values, and
 * which names stay. A slot imports when its type has a local record, every
 * name under its prefix is a field of that type, and they make it complete; a name
 * may fill more than one slot, as the kit reads it for each prefix it starts
 * with. Every other filled name stays in the file, with the first reason a
 * slot gave for it (`undeclared` when under no prefix). A slot in `attachedSlots`
 * (it has a credential attached) imports nothing: its names stay, `already_attached`.
 * A slot in `bases` (the fields of the local record it updates) takes `.env`'s fields over
 * that record's, and the merged result is what must be complete: an agent that rewrote only
 * the password line updates the password and keeps the rest.
 */
export function planEnvImport(manifest: CinnaAgentManifest, text: string, attachedSlots: ReadonlySet<string> = new Set(), bases: ReadonlyMap<string, Record<string, unknown>> = new Map()): EnvImportPlan {
  const values = effectiveValues(text)
  const declared = (Array.isArray(manifest.credentials) ? manifest.credentials : [])
    .filter((slot): slot is CredentialSlot => slot !== null && typeof slot === 'object' && typeof slot.name === 'string' && slot.name.trim() !== '')
  const imported = new Set<string>()
  const reasons = new Map<string, CredentialsOutsideReason>()
  // The first slot to give a name a reason names it too (every reason but `undeclared` has one).
  const detail = new Map<string, { slot: string; unknownFields?: string[] }>()
  const why = (name: string, reason: CredentialsOutsideReason, slot: string, unknownFields?: string[]): void => {
    if (reasons.has(name)) return
    reasons.set(name, reason)
    detail.set(name, { slot, ...(unknownFields ? { unknownFields } : {}) })
  }
  const slots: EnvImportSlot[] = []
  for (const slot of declared) {
    const prefix = slotEnvPrefix(slot)
    if (prefix === null) continue
    const under = [...values.keys()].filter((key) => key.startsWith(prefix) && key.length > prefix.length)
    if (under.length === 0) continue
    const slotName = slot.name.trim()
    // A slot with a credential attached is the broker's while locked: a second record would compete with it.
    if (attachedSlots.has(slot.name)) { under.forEach((key) => why(key, 'already_attached', slotName)); continue }
    // A secret file is never a `.env` value: its slot's names are not imported (files are protected by their own path).
    const local = slot.type !== 'file' && (LOCAL_CREDENTIAL_TYPES as readonly string[]).includes(slot.type)
    if (!local) { under.forEach((key) => why(key, 'unsupported_type', slotName)); continue }
    // Once a record covers the slot the kit reads no `<prefix>*` name for it: a name the
    // record cannot keep would be lost, so such a slot is not imported at all.
    const unknownFields = under.filter((key) => !localEnvField(slot.type, key.slice(prefix.length).toLowerCase())).sort()
    if (unknownFields.length > 0) {
      under.forEach((key) => why(key, 'unknown_field', slotName, unknownFields))
      continue
    }
    const envNames = [...under].sort()
    const env: Record<string, unknown> = {}
    for (const key of envNames) {
      const field = key.slice(prefix.length).toLowerCase()
      env[field] = coerce(field, values.get(key)!)
    }
    const slotValues = slotRecordValues(slot, env, bases.get(slot.name))
    if (!slotValues || !localComplete(slot.type, slotValues)) { envNames.forEach((key) => why(key, 'incomplete', slotName)); continue }
    envNames.forEach((key) => imported.add(key))
    slots.push({
      name: slotName,
      type: slot.type as LocalCredentialType,
      serviceUri: typeof slot.service_uri === 'string' && slot.service_uri ? slot.service_uri : null,
      envNames,
      values: slotValues
    })
  }
  const unmapped = [...values.keys()]
    .filter((key) => !imported.has(key))
    .sort()
    .map((name) => ({ name, reason: reasons.get(name) ?? ('undeclared' as const), ...detail.get(name) }))
  return { slots, unmapped }
}

/**
 * `text` with every assignment of `names` replaced by {@link movedLine}, each
 * line's own break kept. Every other line (comments, blank lines, names left in
 * the file, empty assignments of other names) is kept byte for byte. A name's
 * earlier assignments go too: the kit reads only the last, but each one still
 * holds a value.
 */
export function rewriteEnvImport(text: string, names: ReadonlySet<string>): string {
  return pySplitLinesKeepEnds(text)
    .map(({ line, end }) => {
      const assignment = parseEnvLine(line)
      return assignment && names.has(assignment.key) ? movedLine(assignment.key) + end : line + end
    })
    .join('')
}
