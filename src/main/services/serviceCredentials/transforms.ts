import { createHash } from 'node:crypto'
import type { ApiTokenShape, ServiceCredentialBundle, ServiceCredentialEntry, ServiceCredentialFileInfo, ServiceCredentialInput, ServiceCredentialSecretFile } from '../../../shared/serviceCredentials'
import { LOCAL_CREDENTIAL_FIELDS, LOCAL_CREDENTIAL_TYPES, SECRET_FILE_MAX_BYTES, SECRET_FILES_AGENT_TOTAL_MAX_BYTES, isSecretFileName } from '../../../shared/serviceCredentials'
import { API_TOKEN_PARAM_FIELD_PREFIX, deriveApiToken, effectiveScheme, flattenApiTokenValues, missingApiTokenFields, normaliseDeclaredFields, unflattenApiTokenValues, validateApiTokenData } from '../../../shared/apiTokenAuth'
const fields: Readonly<Record<string, readonly string[]>> = LOCAL_CREDENTIAL_FIELDS
const required: Record<string, string[]> = {
  api_token: ['api_token'], email_imap: ['host', 'port', 'login', 'password'],
  email_smtp: ['host', 'port', 'username', 'password', 'from_email'], odoo: ['url', 'database_name', 'login', 'api_token'],
  google_service_account: ['type', 'project_id', 'private_key', 'client_email'],
  file: ['filename', 'content_base64']
}
function coded(code: string, message: string): Error { return Object.assign(new Error(message), { code }) }
/** Core's refusal codes for a `file` record's fields, with the sentence a form shows (returned as data over IPC). */
export const SECRET_FILE_REFUSALS = {
  invalid_filename: 'The file name must be 1 to 128 letters, digits, dots, dashes or underscores, and not . or ..',
  file_too_large: 'The file is larger than 1 MB (1,048,576 bytes). Use a smaller file.',
  invalid_file_content: 'The file is empty or its content could not be read.',
  invalid_file_credential: 'Invalid secret file fields.'
} as const
// Longest strict base64 whose decoded length can still be within the cap (Core's pre-decode check).
const MAX_BASE64_CHARS = 4 * Math.ceil(SECRET_FILE_MAX_BYTES / 3) + 4
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
/**
 * A `file` record's content: strict base64 decoding to 1..{@link SECRET_FILE_MAX_BYTES} bytes.
 * @throws coded `invalid_file_content` (not a string, not strict base64, zero bytes) or `file_too_large`.
 */
export function decodeSecretFileContent(content: unknown): Buffer {
  if (typeof content !== 'string') throw coded('invalid_file_content', SECRET_FILE_REFUSALS.invalid_file_content)
  if (content.length > MAX_BASE64_CHARS) throw coded('file_too_large', SECRET_FILE_REFUSALS.file_too_large)
  if (!STRICT_BASE64.test(content)) throw coded('invalid_file_content', SECRET_FILE_REFUSALS.invalid_file_content)
  const bytes = Buffer.from(content, 'base64')
  if (!bytes.length) throw coded('invalid_file_content', SECRET_FILE_REFUSALS.invalid_file_content)
  if (bytes.length > SECRET_FILE_MAX_BYTES) throw coded('file_too_large', SECRET_FILE_REFUSALS.file_too_large)
  return bytes
}
/**
 * A record's `values` for a `file` credential made from bytes (the shape {@link validateLocal}
 * takes; `size` and `sha256` are derived later, never passed). For callers holding a file's bytes
 * (automatic protection); the save still validates it.
 */
export function secretFileValues(filename: string, bytes: Uint8Array, mimeType?: string | null): Record<string, unknown> {
  return { filename, content_base64: Buffer.from(bytes).toString('base64'), ...(mimeType ? { mime_type: mimeType } : {}) }
}
/**
 * The usable secret file of a `file` bundle (local or Core's), or null: no `secret_file` (an older
 * Core, an empty draft), an unsafe name, or content that is not 1..1 MiB of strict base64. Never throws.
 */
export function secretFileOf(bundle: Pick<ServiceCredentialBundle, 'entry' | 'secret_file'>): { filename: string; bytes: Buffer } | null {
  if (bundle.entry?.type !== 'file') return null
  const file = bundle.secret_file as Partial<ServiceCredentialSecretFile> | null | undefined
  if (!file || typeof file !== 'object' || !isSecretFileName(file.filename)) return null
  try { return { filename: file.filename, bytes: decodeSecretFileContent(file.content_base64) } } catch { return null }
}
/**
 * A Core list item's `file_facts` (`CloudCredentialMetadata.file_facts`), checked: a safe basename,
 * a whole size within the 1 MiB cap, a hex SHA-256. Null for anything else (absent on an older Core,
 * null for a record without content or without local use, or malformed): the caller then keeps what
 * it knew before.
 */
export function listedFileFacts(value: unknown): { filename: string; size: number; sha256: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { filename, size, sha256 } = value as Record<string, unknown>
  if (!isSecretFileName(filename) || typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > SECRET_FILE_MAX_BYTES) return null
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) return null
  return { filename, size, sha256: sha256.toLowerCase() }
}
/** A `file` bundle's non-secret facts, derived from its bytes; null without a usable file. */
export function secretFileInfo(bundle: Pick<ServiceCredentialBundle, 'entry' | 'secret_file'>): ServiceCredentialFileInfo | null {
  const file = secretFileOf(bundle)
  if (!file) return null
  const mime = bundle.entry.credential_data?.mime_type
  return { filename: file.filename, size: file.bytes.length, sha256: createHash('sha256').update(file.bytes).digest('hex'), mimeType: typeof mime === 'string' && mime ? mime : null, text: isTextBytes(file.bytes) }
}
/** Bytes that are valid UTF-8 without a NUL byte: a file Reveal may show as text. */
export function isTextBytes(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true } catch { return false }
}
/**
 * Core's sentence for an attach or a replace that would take an agent's secret files over
 * {@link SECRET_FILES_AGENT_TOTAL_MAX_BYTES}: an attach names the agent, a replace the count.
 */
export function secretFilesTotalRefusal(over: { agentName: string; total: number }[], replace: boolean): Error {
  const message = replace
    ? `This file would take ${over.length} attached agent(s) over the 10 MB limit for secret files per agent. Detach this credential from those agents or use a smaller file.`
    : `Secret files attached to agent "${over[0].agentName}" would total ${(over[0].total / 1_048_576).toFixed(1)} MB; the limit is 10 MB per agent. Detach a secret file from this agent or use a smaller file.`
  return coded('file_credentials_total_too_large', message)
}
export const secretFilesOverTotal = (total: number): boolean => total > SECRET_FILES_AGENT_TOTAL_MAX_BYTES
/** The fields a local record of `type` keeps (`validateLocal` drops the rest); empty for a type with no local record. */
export function localCredentialFields(type: string): readonly string[] { return Object.hasOwn(fields, type) ? fields[type] : [] }
export function validateLocal(input: ServiceCredentialInput): Record<string, unknown> {
  if (!LOCAL_CREDENTIAL_TYPES.includes(input.type) || !input.name?.trim() || input.name.length > 255) throw new Error('Enter a name and supported credential type.')
  const values = input.values ?? {}
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Invalid credential fields.')
  const result: Record<string, unknown> = {}
  for (const key of fields[input.type]) if (values[key] !== undefined) {
    const v = values[key]
    if (!['string', 'number', 'boolean'].includes(typeof v)) throw new Error('Invalid credential field.')
    result[key] = v
  }
  if (result.port !== undefined && (!Number.isInteger(Number(result.port)) || Number(result.port) < 1 || Number(result.port) > 65535)) throw new Error('Port must be between 1 and 65535.')
  if (result.port !== undefined) result.port = Number(result.port)
  if (input.type === 'file') {
    if (result.filename !== undefined && !isSecretFileName(result.filename)) throw coded('invalid_filename', SECRET_FILE_REFUSALS.invalid_filename)
    // Re-encoded from the decoded bytes, so the stored content is canonical.
    if (result.content_base64 !== undefined) result.content_base64 = decodeSecretFileContent(result.content_base64).toString('base64')
    if (result.mime_type !== undefined && typeof result.mime_type !== 'string') throw coded('invalid_file_credential', SECRET_FILE_REFUSALS.invalid_file_credential)
    if (result.mime_type === '') delete result.mime_type
  }
  if (input.type === 'api_token') {
    // The two lists of an `api_token` (C1, C9): every param, and the slot's declared fields (kept on
    // create only: `save` puts the stored copy back on update). Core's rules and messages.
    if (values.params !== undefined) result.params = values.params
    if (values.declared_fields !== undefined) {
      if (!Array.isArray(values.declared_fields)) throw new Error('Invalid credential field.')
      result.declared_fields = normaliseDeclaredFields(values.declared_fields)
    }
    return validateApiTokenData(result)
  }
  return result
}
/**
 * An update of a local `api_token` record: its stored `declared_fields` win over the input's (C9:
 * server-owned), and a record that has none (`shape` absent: saved before contract 1.39.0, or by a
 * form that sent none) keeps none, so an existing record is never flagged afresh (C9 Q1).
 */
export function withStoredDeclaredFields(input: ServiceCredentialInput, shape: ApiTokenShape | undefined): ServiceCredentialInput {
  if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values)) return input
  const { declared_fields: _given, ...values } = input.values
  return { ...input, values: shape?.declaredFields.length ? { ...values, declared_fields: shape.declaredFields } : values }
}
/** The one input each non-bearer scheme needs, with the sentence for it missing. */
const SCHEME_INPUT_KEYS = { custom: ['api_token_template', 'Enter the Header template'], basic: ['basic_username', 'Enter the Username'], query: ['query_param_name', 'Enter the Query parameter name'] } as const
/**
 * An update's values that keep the stored scheme (`shape.scheme`) but omit that scheme's own input
 * (write-only: the form cannot show it): the input's key, else null. `values` as the form sent them.
 */
export function omittedSchemeInput(values: ServiceCredentialInput['values'], shape: ApiTokenShape | undefined): 'api_token_template' | 'basic_username' | 'query_param_name' | null {
  if (!shape || !values || typeof values !== 'object' || Array.isArray(values)) return null
  const scheme = effectiveScheme(values)
  if (scheme === 'bearer' || scheme !== shape.scheme) return null
  const [key] = SCHEME_INPUT_KEYS[scheme]
  return typeof values[key] === 'string' && values[key].trim() !== '' ? null : key
}
/**
 * `input` with the stored value of its omitted scheme input put back (`key`, from {@link omittedSchemeInput});
 * `stored` are the record's readable values, null when they are not (sealed). A scheme input nobody can supply is refused.
 */
export function withStoredSchemeInput(input: ServiceCredentialInput, key: 'api_token_template' | 'basic_username' | 'query_param_name', stored: Record<string, unknown> | null): ServiceCredentialInput {
  const kept = stored?.[key]
  if (typeof kept === 'string' && kept.trim() !== '') return { ...input, values: { ...input.values, [key]: kept } }
  const scheme = effectiveScheme(input.values ?? {}) as keyof typeof SCHEME_INPUT_KEYS
  throw new Error(SCHEME_INPUT_KEYS[scheme][1])
}
/** A local `api_token` record's shape without a value (`ServiceCredentialDto.apiToken`), from its values as entered. */
export function apiTokenShape(values: Record<string, unknown>): ApiTokenShape {
  const params = Array.isArray(values.params)
    ? values.params.filter((item): item is { key: string; secret?: unknown; value?: unknown } => !!item && typeof item === 'object' && typeof (item as { key?: unknown }).key === 'string')
      .map(item => ({ key: item.key, secret: item.secret === true, filled: typeof item.value === 'string' && item.value !== '' }))
    : []
  return { scheme: effectiveScheme(values), declaredFields: normaliseDeclaredFields(values.declared_fields), params }
}
/**
 * Whether a local record's values make it complete. An `api_token` is core's `missing_fields` (the
 * token, the scheme's input, the required declared fields) over values core would accept.
 */
export function localComplete(type: string, values: Record<string, unknown>): boolean {
  if (type === 'api_token') {
    try { validateApiTokenData(values) } catch { return false }
    return missingApiTokenFields(values).length === 0
  }
  return (required[type] ?? []).every(k => values[k] !== undefined && values[k] !== '')
}
const secret: Record<string, string[]> = {
  api_token: ['api_token'], email_imap: ['password'], email_smtp: ['password'], odoo: ['api_token'],
  google_service_account: ['private_key', 'private_key_id'], file: ['content_base64']
}
/** The fields of a local record of `type` that are secret (a form masks them). */
export function localSecretFields(type: string): readonly string[] { return Object.hasOwn(secret, type) ? secret[type] : [] }
/** A `.env` field (`<P>PARAM_<KEY>` lower-cased, the kit's `_with_api_token_auth`) that is an `api_token` param. */
const ENV_PARAM_FIELD = /^param_([a-z][a-z0-9_]{0,39})$/
/**
 * Whether a slot of `type` keeps the `.env` field `field` (the name after its prefix, lower-cased)
 * in a local record: one of the type's fields, or for an `api_token` a param (`param_<key>`).
 */
export function localEnvField(type: string, field: string): boolean {
  return localCredentialFields(type).includes(field) || (type === 'api_token' && ENV_PARAM_FIELD.test(field))
}
/** A `.env` field as the Credentials Lock's flat field (D6): `param_<key>` is `params.<key>`; the rest as is. */
export function lockFieldOfEnv(type: string, field: string): string {
  const param = type === 'api_token' ? ENV_PARAM_FIELD.exec(field) : null
  return param ? API_TOKEN_PARAM_FIELD_PREFIX + param[1] : field
}
/**
 * A protected record's field names in the Credentials Lock (D6, names only): the type's fields, and
 * for an `api_token` one `params.<key>` per stored param (from its metadata), the secret ones among
 * `secretFields` with the token.
 */
export function localLockFields(type: string, shape?: ApiTokenShape): { fields: string[]; secretFields: string[] } {
  const params = type === 'api_token' ? shape?.params ?? [] : []
  return {
    fields: [...localCredentialFields(type), ...params.map(p => API_TOKEN_PARAM_FIELD_PREFIX + p.key)],
    secretFields: [...localSecretFields(type), ...params.filter(p => p.secret).map(p => API_TOKEN_PARAM_FIELD_PREFIX + p.key)]
  }
}
/** A record's values in the lock's flat form (D6): an `api_token`'s params as `params.<key>`, without its lists. */
export function lockValuesOf(type: string, values: Record<string, unknown>): Record<string, unknown> {
  return type === 'api_token' ? flattenApiTokenValues(values) : values
}
/**
 * Flat lock values back into a record's values over `base` (its stored values, or a stand-in): an
 * `api_token`'s `params.<key>` merged into its params, a new one secret (`unflattenApiTokenValues`).
 */
export function recordValuesOfLock(type: string, flat: Record<string, unknown>, base: Record<string, unknown> = {}): Record<string, unknown> {
  return type === 'api_token' ? unflattenApiTokenValues(flat, base) : flat
}
/**
 * A local record's fields as {@link validateLocal} took them, read back from its stored bundle
 * (Credentials Lock: Replace merges over them, Reveal shows them). Main only: these are values.
 * An `api_token` saved since contract 1.39.0 reads back as entered (`local_values`: params and
 * declared fields included). One saved before keeps only the header it renders, so it reads back as the token behind
 * `Authorization: Bearer`, or else as a `custom` template `<Header>: {TOKEN}` whose token is the
 * header's value; either renders the same header again through {@link localBundle}.
 */
export function localFieldsOf(bundle: ServiceCredentialBundle): Record<string, unknown> {
  const type = bundle.entry.type
  const keep = localCredentialFields(type)
  const pick = (source: Record<string, unknown> | null | undefined): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of keep) if (source && source[key] !== undefined && source[key] !== null) out[key] = source[key]
    return out
  }
  if (type === 'google_service_account') return pick(bundle.service_account_file)
  if (type === 'file') {
    const data = bundle.entry.credential_data ?? {}
    return pick({ filename: bundle.secret_file?.filename ?? data.filename, content_base64: bundle.secret_file?.content_base64, mime_type: data.mime_type })
  }
  if (type === 'api_token') {
    if (bundle.local_values && typeof bundle.local_values === 'object') return structuredClone(bundle.local_values)
    const data = bundle.entry.credential_data ?? {}
    const name = typeof data.http_header_name === 'string' ? data.http_header_name : 'Authorization'
    const value = typeof data.http_header_value === 'string' ? data.http_header_value : ''
    if (name === 'Authorization' && value.startsWith('Bearer ')) return { api_token: value.slice('Bearer '.length) }
    return { api_token: value, api_token_type: 'custom', api_token_template: `${name}: {TOKEN}` }
  }
  return pick(bundle.entry.credential_data)
}
/** Pinned to Core's environment whitelist and token/SA transforms. */
export function localBundle(id: string, input: ServiceCredentialInput, values: Record<string, unknown>): ServiceCredentialBundle {
  let data = { ...values }
  let serviceAccount: Record<string, unknown> | null = null
  let secretFile: ServiceCredentialSecretFile | null = null
  let localValues: Record<string, unknown> | null = null
  if (input.type === 'api_token') {
    // C2 exactly (header or query pair, `auth_scheme`, `params`, `secret_param_keys`); the values as
    // entered stay beside it for Replace and Reveal, never in `entry`.
    data = { ...deriveApiToken(values) }
    if (input.serviceUri) data.service_uri = input.serviceUri
    localValues = structuredClone(values)
  } else if (input.type === 'google_service_account') {
    serviceAccount = data
    data = { file_path: `credentials/${id}/credentials.json`, project_id: data.project_id, client_email: data.client_email }
  } else if (input.type === 'file') {
    // The content travels only as `secret_file`; `credential_data` carries Core's metadata, derived
    // here from the bytes. `file_path` is added when the file is rendered (none under the broker).
    const filename = typeof values.filename === 'string' ? values.filename : undefined
    const bytes = typeof values.content_base64 === 'string' ? decodeSecretFileContent(values.content_base64) : null
    data = filename === undefined ? {} : { filename, mime_type: typeof values.mime_type === 'string' ? values.mime_type : null,
      ...(bytes ? { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } : {}) }
    if (filename !== undefined && bytes) secretFile = { filename, content_base64: bytes.toString('base64') }
  }
  const entry: ServiceCredentialEntry = { id, name: input.name.trim(), type: input.type, notes: input.notes ?? null,
    service_uri: input.serviceUri || null, is_placeholder: !localComplete(input.type, values), credential_data: data }
  return { id, revision: '', entry, service_account_file: serviceAccount, ssh_key: null, ...(input.type === 'file' ? { secret_file: secretFile } : {}), ...(localValues ? { local_values: localValues } : {}) }
}
