/**
 * `api_token` credential data (contract 1.39.0, C1/C2/C5/C9): core's `api_token_auth.py` ported,
 * same rules, same check order and the same messages, so a local record is refused exactly as Core
 * refuses it. Pure: no Node or DOM-only API beyond `TextEncoder` and `btoa`, both in main and the renderer.
 *
 * Stored shape (all keys optional):
 * `{api_token, api_token_type, api_token_template, basic_username, query_param_name, params: [{key, value, secret}], declared_fields: [...]}`.
 * Messages name keys, types and parameter names only, never a value.
 */
import { API_TOKEN_SCHEMES, type ApiTokenDeclaredField, type ApiTokenParam, type ApiTokenScheme, type ApiTokenSlotAuth, type ApiTokenSlotDeclaration } from './serviceCredentials'

export const DEFAULT_API_TOKEN_TEMPLATE = 'Authorization: Bearer {TOKEN}'
export const API_TOKEN_PARAM_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/
export const API_TOKEN_QUERY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
export const API_TOKEN_MAX_PARAMS = 20
export const API_TOKEN_MAX_VALUE = 4096
const PLACEHOLDER_RE = /\{param\.([a-z][a-z0-9_]{0,39})\}/g
// One pass over both placeholder kinds, so a substituted value is never re-scanned.
const RENDER_RE = /\{TOKEN\}|\{param\.([a-z][a-z0-9_]{0,39})\}/g
const PARAMS_SHAPE_MESSAGE = 'params must be a list of {key, value, secret}'
const DEFAULT_HEADER_NAME = 'Authorization'
/** The flat field a param takes in the Credentials Lock (D6): `params.<key>`. */
export const API_TOKEN_PARAM_FIELD_PREFIX = 'params.'

/** C2: the delivered payload of an `api_token` record (without `service_uri`). */
export interface ApiTokenDerived {
  http_header_name: string | null
  http_header_value: string | null
  http_query_name: string | null
  http_query_value: string | null
  auth_scheme: ApiTokenScheme
  params: Record<string, string>
  secret_param_keys: string[]
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isBlank = (value: unknown): boolean => value === undefined || value === null || value === ''
const isScheme = (value: unknown): value is ApiTokenScheme => typeof value === 'string' && (API_TOKEN_SCHEMES as readonly string[]).includes(value)

function normaliseParams(raw: unknown): ApiTokenParam[] {
  if (!Array.isArray(raw)) throw new Error(PARAMS_SHAPE_MESSAGE)
  const entries: ApiTokenParam[] = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.key !== 'string') throw new Error(PARAMS_SHAPE_MESSAGE)
    const value = item.value, secret = item.secret ?? false
    if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(PARAMS_SHAPE_MESSAGE)
    if (secret !== null && typeof secret !== 'boolean') throw new Error(PARAMS_SHAPE_MESSAGE)
    entries.push({ key: item.key, value: (value as string | null | undefined) || '', secret: !!secret })
  }
  if (entries.length > API_TOKEN_MAX_PARAMS) throw new Error(`too many params (max ${API_TOKEN_MAX_PARAMS})`)
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!API_TOKEN_PARAM_KEY_RE.test(entry.key)) throw new Error(`invalid param key '${entry.key}'`)
    if (seen.has(entry.key)) throw new Error(`duplicate param key '${entry.key}'`)
    seen.add(entry.key)
    // Python's len counts code points.
    if ([...entry.value].length > API_TOKEN_MAX_VALUE) throw new Error(`param '${entry.key}' value is too long (max ${API_TOKEN_MAX_VALUE})`)
  }
  return entries
}

function declaredEntries(data: Record<string, unknown>): Record<string, unknown>[] {
  const declared = data.declared_fields
  return Array.isArray(declared) ? declared.filter((field): field is Record<string, unknown> => isObject(field) && typeof field.key === 'string') : []
}

function checkPlaceholders(fieldName: string, template: unknown, known: ReadonlySet<string>): void {
  if (typeof template !== 'string') return
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    if (!known.has(match[1])) throw new Error(`${fieldName} references unknown param '${match[1]}'`)
  }
}

/** The scheme {@link deriveApiToken} uses: missing is bearer, an unknown (legacy, null included) one custom. */
export function effectiveScheme(data: Record<string, unknown>): ApiTokenScheme {
  const scheme = data.api_token_type === undefined ? 'bearer' : data.api_token_type
  return isScheme(scheme) ? scheme : 'custom'
}

/**
 * Validate stored `api_token` data and return a normalised copy (core's `validate_api_token_data`).
 * Checks in order, the first failure throws an `Error` with core's message: `api_token_type`; `params`
 * shape, count, key, duplicate and value length; the scheme's required input; unknown placeholders in
 * `api_token_template` (custom), then `basic_username` (basic). A declared secret field forces its
 * param secret. Another scheme's inputs are kept unvalidated; unknown keys are kept. `{}` passes.
 */
export function validateApiTokenData(data: Record<string, unknown>): Record<string, unknown> {
  const normalised: Record<string, unknown> = { ...data }
  if (Object.keys(normalised).length === 0) return normalised
  const rawScheme = normalised.api_token_type === undefined ? 'bearer' : normalised.api_token_type
  if (rawScheme !== null && rawScheme !== undefined && !isScheme(rawScheme)) throw new Error(`invalid api_token_type '${String(rawScheme)}'`)
  const scheme = effectiveScheme(normalised)
  if (normalised.params !== undefined && normalised.params !== null) normalised.params = normaliseParams(normalised.params)
  else if (Object.hasOwn(normalised, 'params')) normalised.params = []
  const params = (normalised.params as ApiTokenParam[] | undefined) ?? []
  const secretKeys = new Set(declaredEntries(normalised).filter(field => field.secret === true).map(field => field.key as string))
  for (const entry of params) if (secretKeys.has(entry.key)) entry.secret = true
  if (scheme === 'basic' && isBlank(normalised.basic_username)) throw new Error("basic_username is required for api_token_type 'basic'")
  if (scheme === 'query') {
    const name = normalised.query_param_name
    if (isBlank(name)) throw new Error("query_param_name is required for api_token_type 'query'")
    if (typeof name !== 'string' || !API_TOKEN_QUERY_NAME_RE.test(name)) throw new Error(`invalid query_param_name '${String(name)}'`)
  }
  const known = new Set([...params.map(entry => entry.key), ...declaredEntries(normalised).map(field => field.key as string)])
  if (scheme === 'custom') checkPlaceholders('api_token_template', normalised.api_token_template, known)
  if (scheme === 'basic') checkPlaceholders('basic_username', normalised.basic_username, known)
  return normalised
}

/** Replace `{TOKEN}` and `{param.<key>}` in `template`; an unknown or absent param renders as `""`. */
export function renderApiTokenTemplate(template: string, token: string, params: Readonly<Record<string, string>>): string {
  return template.replace(RENDER_RE, (_match, key: string | undefined) => key === undefined ? token : (Object.hasOwn(params, key) ? params[key] : ''))
}

function paramsDict(data: Record<string, unknown>): { params: Record<string, string>; secretKeys: string[] } {
  const params: Record<string, string> = {}, secretKeys: string[] = []
  const raw = data.params
  if (!Array.isArray(raw)) return { params, secretKeys }
  for (const item of raw) {
    if (!isObject(item) || typeof item.key !== 'string') continue
    params[item.key] = item.value === undefined || item.value === null ? '' : String(item.value)
    if (item.secret === true && !secretKeys.includes(item.key)) secretKeys.push(item.key)
  }
  return { params, secretKeys }
}

function splitHeader(header: string): [string, string] {
  const colon = header.indexOf(':')
  return colon < 0 ? [DEFAULT_HEADER_NAME, header] : [header.slice(0, colon).trim(), header.slice(colon + 1).trim()]
}

/** Standard base64 of the UTF-8 bytes of `text` (Python's `base64.b64encode(text.encode())`). */
export function utf8Base64(text: string): string {
  let binary = ''
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * The delivered payload (C2) for stored `api_token` data, without `service_uri` (core's `derive`).
 * Bearer and custom header pairs are byte-identical to the derivation before params.
 */
export function deriveApiToken(data: Record<string, unknown>): ApiTokenDerived {
  const scheme = effectiveScheme(data)
  const token = data.api_token === undefined || data.api_token === null ? '' : String(data.api_token)
  const { params, secretKeys } = paramsDict(data)
  let headerName: string | null = null, headerValue: string | null = null, queryName: string | null = null, queryValue: string | null = null
  if (scheme === 'bearer') { headerName = DEFAULT_HEADER_NAME; headerValue = `Bearer ${token}` }
  else if (scheme === 'custom') {
    const template = data.api_token_template === undefined || data.api_token_template === null ? DEFAULT_API_TOKEN_TEMPLATE : String(data.api_token_template)
    ;[headerName, headerValue] = splitHeader(renderApiTokenTemplate(template, token, params))
  } else if (scheme === 'basic') {
    const username = renderApiTokenTemplate(String(data.basic_username || ''), token, params)
    headerName = DEFAULT_HEADER_NAME; headerValue = `Basic ${utf8Base64(`${username}:${token}`)}`
  } else {
    queryName = (data.query_param_name as string | undefined) || null
    queryValue = token
  }
  return { http_header_name: headerName, http_header_value: headerValue, http_query_name: queryName, http_query_value: queryValue, auth_scheme: scheme, params, secret_param_keys: secretKeys }
}

/** Required `declared_fields` keys whose `params` value is empty, in order (core's `missing_declared`). */
export function missingDeclaredFields(data: Record<string, unknown>): string[] {
  if (!Array.isArray(data.declared_fields)) return []
  const { params } = paramsDict(data)
  return declaredEntries(data).filter(field => field.required === true && isBlank(params[field.key as string])).map(field => field.key as string)
}

/**
 * Every input an `api_token` record still needs (core's `missing_fields`): `api_token`; the scheme's
 * input (template, username or query name); then the required declared fields. A missing type is bearer.
 */
export function missingApiTokenFields(data: Record<string, unknown>): string[] {
  const missing: string[] = []
  if (isBlank(data.api_token)) missing.push('api_token')
  const scheme = data.api_token_type === undefined ? 'bearer' : data.api_token_type
  const input = typeof scheme === 'string' ? ({ custom: 'api_token_template', basic: 'basic_username', query: 'query_param_name' } as Record<string, string>)[scheme] : undefined
  if (input && isBlank(data[input])) missing.push(input)
  missing.push(...missingDeclaredFields(data))
  return missing
}

const optionalText = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

/**
 * A slot's or a record's `declared_fields` (C5 / C9; plugin.json calls them `fields`), normalised:
 * `label` defaults to `key`, `required` to true, `secret` to false; `description`, `placeholder` and
 * `default` (a non-secret field only) kept when text. Malformed entries (no valid key, a repeated
 * key) are dropped; anything but a list is `[]`.
 */
export function normaliseDeclaredFields(raw: unknown): ApiTokenDeclaredField[] {
  if (!Array.isArray(raw)) return []
  const out: ApiTokenDeclaredField[] = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.key !== 'string' || !API_TOKEN_PARAM_KEY_RE.test(item.key) || out.some(field => field.key === item.key)) continue
    const secret = item.secret === true
    const field: ApiTokenDeclaredField = { key: item.key, label: optionalText(item.label) ?? item.key, required: item.required !== false, secret }
    const description = optionalText(item.description), placeholder = optionalText(item.placeholder)
    if (description !== undefined) field.description = description
    if (placeholder !== undefined) field.placeholder = placeholder
    if (!secret && typeof item.default === 'string') field.default = item.default
    out.push(field)
  }
  return out
}

/** A slot's `auth` (C5) normalised, or null when absent, malformed or of an unknown scheme. */
export function normaliseSlotAuth(raw: unknown): ApiTokenSlotAuth | null {
  if (!isObject(raw) || !isScheme(raw.scheme)) return null
  const auth: ApiTokenSlotAuth = { scheme: raw.scheme }
  const template = optionalText(raw.template), username = optionalText(raw.username), queryParam = optionalText(raw.query_param)
  if (template !== undefined) auth.template = template
  if (username !== undefined) auth.username = username
  if (queryParam !== undefined) auth.query_param = queryParam
  return auth
}

/**
 * Stored-data keys a slot's `auth` fills (core's `prefill_from_slot`, the `auth` half): `api_token_type`,
 * the scheme's input; a `custom` scheme without a template takes the default one.
 */
export function apiTokenAuthValues(auth: ApiTokenSlotAuth | null): Record<string, string> {
  if (!auth) return {}
  const out: Record<string, string> = { api_token_type: auth.scheme }
  if (auth.template) out.api_token_template = auth.template
  else if (auth.scheme === 'custom') out.api_token_template = DEFAULT_API_TOKEN_TEMPLATE
  if (auth.username) out.basic_username = auth.username
  if (auth.query_param) out.query_param_name = auth.query_param
  return out
}

/**
 * A record's values in the Credentials Lock's flat form (D6): every scalar field as it is, each
 * param as `params.<key>`; `params` and `declared_fields` themselves are left out.
 */
export function flattenApiTokenValues(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) if (key !== 'params' && key !== 'declared_fields') out[key] = value
  if (Array.isArray(values.params)) {
    for (const item of values.params) if (isObject(item) && typeof item.key === 'string') out[API_TOKEN_PARAM_FIELD_PREFIX + item.key] = item.value ?? ''
  }
  return out
}

/**
 * Flat values (D6) back into a record's values, over `base` (the record's own values, or `{}`): the
 * scalar fields of `flat` win; each `params.<key>` sets that param's value, keeping its secret flag,
 * and a key `base` does not have yet comes in secret (the lock keeps it protected) unless `base` declares it `secret: false`; a declared
 * secret field is always secret. `base`'s `declared_fields` are kept.
 */
export function unflattenApiTokenValues(flat: Record<string, unknown>, base: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(base)) if (key !== 'params') out[key] = value
  const params: ApiTokenParam[] = Array.isArray(base.params)
    ? base.params.filter((item): item is Record<string, unknown> => isObject(item) && typeof item.key === 'string')
      .map(item => ({ key: item.key as string, value: item.value === undefined || item.value === null ? '' : String(item.value), secret: item.secret === true }))
    : []
  // A new param is secret unless its declared field says `secret: false` (C6: non-secret params show in clear).
  const clearKeys = new Set(declaredEntries(base).filter(field => field.secret !== true).map(field => field.key as string))
  for (const [key, value] of Object.entries(flat)) {
    if (!key.startsWith(API_TOKEN_PARAM_FIELD_PREFIX)) { if (key !== 'params' && key !== 'declared_fields') out[key] = value; continue }
    const paramKey = key.slice(API_TOKEN_PARAM_FIELD_PREFIX.length)
    const text = value === undefined || value === null ? '' : String(value)
    const kept = params.find(param => param.key === paramKey)
    if (kept) kept.value = text
    else params.push({ key: paramKey, value: text, secret: !clearKeys.has(paramKey) })
  }
  const secretKeys = new Set(declaredEntries(out).filter(field => field.secret === true).map(field => field.key as string))
  for (const param of params) if (secretKeys.has(param.key)) param.secret = true
  if (params.length || Array.isArray(base.params)) out.params = params
  return out
}

/**
 * Two declarations of the same `(type, slot)` merged (C5, core's `merged_credential_slots`): the
 * first one's `auth` wins (the plugin manifest comes first), `declaredFields` are unioned by key,
 * the first occurrence winning. Undefined when neither declares anything.
 */
export function mergeApiTokenDeclarations(first: ApiTokenSlotDeclaration | undefined, second: ApiTokenSlotDeclaration | undefined): ApiTokenSlotDeclaration | undefined {
  if (!first || !second) return first ?? second
  return { auth: first.auth ?? second.auth, declaredFields: [...first.declaredFields, ...second.declaredFields.filter(field => !first.declaredFields.some(kept => kept.key === field.key))] }
}
