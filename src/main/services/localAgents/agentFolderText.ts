/**
 * What an agent folder's text files say, from their text alone: the filled
 * variable names of `credentials/.env`, each declared credential slot's state,
 * and `STATUS.md`. No filesystem: the scanner reads a folder on this Mac, and
 * a vault agent's details are read from inside its vault
 * (`vault/vaultAgentDetails.ts`), and both parse the same way.
 */
import type { ApiTokenSlotDeclaration, ServiceCredentialDto } from '../../../shared/serviceCredentials'
import { normaliseDeclaredFields, normaliseSlotAuth } from '../../../shared/apiTokenAuth'
import type { HelperFlavor } from '../../../shared/vault/protocol'
import { slotEnvPrefix, type CinnaAgentManifest, type CredentialSlot } from '../../../shared/kit/manifest'
import { ACCOUNT_UNAVAILABLE, type LocalAgentCredentialState, type LocalAgentStatusSummary } from '../../../shared/localAgents'
import { parseFrontmatter } from '../../kit/miniYaml'
import { pySplitLines, pyStrip } from './envFile'

/** Local `.env` holding the credential values. Names are read; values never. */
export const ENV_FILE = 'credentials/.env'

/**
 * The variable **names** `credentials/.env` defines with a non-empty value.
 * Values are never returned and never logged (Invariant 4) — only whether a
 * slot is filled reaches the renderer.
 *
 * Emptiness is judged the way the kit's `scripts/cinna_credentials.py` reads
 * the file: the value trimmed, one pair of matching quotes stripped, and the
 * last assignment of a name winning. `KEY=`, `KEY=""` and `KEY=''` are absent —
 * the script skips them, so counting them would call the agent ready and then
 * fail its first run.
 */
export function parseEnvKeysText(text: string): Set<string> {
  const filled = new Map<string, boolean>()
  for (const raw of pySplitLines(text)) {
    const assignment = parseEnvLine(raw)
    if (assignment) filled.set(assignment.key, assignment.value !== '')
  }
  return new Set([...filled].filter(([, isFilled]) => isFilled).map(([key]) => key))
}

/**
 * One line of `credentials/.env` as `_parse_env_file` reads it, step for step
 * (Python's `strip`, not JS's): blank lines, `#` comments and lines with no
 * `=` are null; an `export ` prefix is dropped; the value is stripped and one
 * pair of matching quotes removed. The value is returned for the one caller
 * that moves it into an encrypted record (Credentials Lock's `.env` import);
 * it is never logged.
 */
export function parseEnvLine(raw: string): { key: string; value: string } | null {
  let line = pyStrip(raw)
  if (line === '' || line.startsWith('#') || !line.includes('=')) return null
  if (line.startsWith('export ')) line = pyStrip(line.slice('export '.length))
  const at = line.indexOf('=')
  const key = pyStrip(line.slice(0, at))
  let value = pyStrip(line.slice(at + 1))
  if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
    value = value.slice(1, -1)
  }
  return key ? { key, value } : null
}

/**
 * The `.env` names a slot expects, `<prefix><FIELD>` upper-cased, under the
 * prefix the kit reads it by (`slotEnvPrefix`: declared, else derived from the
 * name). A slot that declares no `fields` expects no particular name: see
 * `envFilledFor`.
 *
 * An `api_token` slot expects only its token. `api_token_type` and
 * `api_token_template` are the form's header shape, not secrets: absent, the
 * kit's reader sends `Authorization: Bearer <token>`, as Core and the local
 * transform do. Expecting them would hold a bearer slot unready, and Finish
 * setup would ask for both, until the user filled in values nothing needs.
 * A custom header still works: they are read when set. `basic_username` and
 * `query_param_name` (contract 1.39.0) are the same: the slot's `auth` says them.
 *
 * An `api_token` slot that declares `declared_fields` (C9) also expects
 * `<prefix>PARAM_<KEY>` for each required one (and its token, even with no
 * `fields`): core calls such a credential incomplete, so the slot stays unready
 * until they are filled.
 */
const OPTIONAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  api_token: ['api_token_type', 'api_token_template', 'basic_username', 'query_param_name']
}
function expectedKeysFor(slot: CredentialSlot, prefix: string | null, apiToken: ApiTokenSlotDeclaration | null): string[] {
  let fields = Array.isArray(slot.fields)
    ? slot.fields.filter((f): f is string => typeof f === 'string')
    : []
  const optional = typeof slot.type === 'string' ? OPTIONAL_FIELDS[slot.type] : undefined
  if (optional && fields.length > 0) {
    const kept = fields.filter((f) => !optional.includes(f.toLowerCase()))
    fields = kept.length > 0 ? kept : ['api_token']
  }
  if (prefix === null) return []
  const required = apiToken?.declaredFields.filter((field) => field.required).map((field) => `param_${field.key}`) ?? []
  if (required.length > 0) {
    if (!fields.some((f) => f.toLowerCase() === 'api_token')) fields = [...fields, 'api_token']
    fields = [...fields, ...required.filter((name) => !fields.some((f) => f.toLowerCase() === name))]
  }
  return fields.map((field) => `${prefix}${field.toUpperCase()}`)
}

/** An `api_token` slot's `auth` and `declared_fields`, normalised; null for another type or when it declares neither. */
export function slotApiToken(slot: CredentialSlot): ApiTokenSlotDeclaration | null {
  if (slot.type !== 'api_token') return null
  const auth = normaliseSlotAuth(slot.auth)
  const declaredFields = normaliseDeclaredFields(slot.declared_fields)
  return auth || declaredFields.length > 0 ? { auth, declaredFields } : null
}

/**
 * The filled `.env` names a slot counts. With `fields`, the expected ones that
 * are set. Without, every set name under the prefix: the kit's `_local_payload`
 * gathers each `<prefix><anything>` with a non-empty value and is satisfied by
 * one of them.
 */
function presentKeysFor(prefix: string | null, expectedKeys: string[], envKeys: ReadonlySet<string>, fieldless: boolean, apiToken: ApiTokenSlotDeclaration | null = null): string[] {
  if (!fieldless) {
    const present = expectedKeys.filter((key) => envKeys.has(key))
    // An optional declared field set in .env shows as set; it is never expected, so readiness is unchanged.
    const optional = prefix === null ? [] : (apiToken?.declaredFields ?? []).filter((field) => !field.required).map((field) => `${prefix}PARAM_${field.key.toUpperCase()}`)
    return [...present, ...optional.filter((key) => envKeys.has(key) && !present.includes(key))]
  }
  if (prefix === null) return []
  return [...envKeys].filter((key) => key.startsWith(prefix)).sort()
}

/** `.env` fills a slot: every expected name is present, or, for a slot with no expected names, any name is. Optional extras never count. */
export function envSlotFilled(slot: Pick<LocalAgentCredentialState, 'expectedKeys' | 'presentKeys'>): boolean {
  return slot.expectedKeys.length === 0 ? slot.presentKeys.length > 0 : slot.expectedKeys.every((key) => slot.presentKeys.includes(key))
}

export function credentialStates(
  manifest: CinnaAgentManifest,
  envKeys: ReadonlySet<string>,
  attached: (ServiceCredentialDto & { state: string; sealedBy?: HelperFlavor | null })[] = []
): LocalAgentCredentialState[] {
  const slots = Array.isArray(manifest.credentials) ? manifest.credentials : []
  return slots
    .filter((slot): slot is CredentialSlot => slot !== null && typeof slot === 'object')
    .map((slot) => {
      const prefix = slotEnvPrefix(slot)
      const apiToken = slotApiToken(slot)
      const expectedKeys = expectedKeysFor(slot, prefix, apiToken)
      const fieldless = expectedKeys.length === 0
      const presentKeys = presentKeysFor(prefix, expectedKeys, envKeys, fieldless, apiToken)
      const optional = slot.optional === true
      // The tiers `serviceCredentials/slotMatch.ts` attaches and offers by; change both together.
      const sameType = attached.filter(c => c.type === slot.type)
      const filename = slot.type === 'file' && typeof slot.filename === 'string' && slot.filename ? slot.filename : null
      const byFile = (records: typeof sameType) => filename ? records.filter(c => c.file?.filename === filename) : []
      const tiers = (records: typeof sameType) => (typeof slot.service_uri === 'string' && slot.service_uri
        ? [records.filter(c => c.serviceUri === slot.service_uri), byFile(records)]
        : [records.filter(c => c.name === slot.name), records.filter(c => c.serviceUri === slot.name), byFile(records)]).find(group => group.length) ?? []
      const envFilled = envSlotFilled({ expectedKeys, presentKeys })
      // A record of an account that cannot supply it now (`account_unavailable`) is never delivered,
      // so it decides nothing over a live attachment or a filled `.env`: the tiers are chosen over
      // live records first, so a held record matching by name never hides a live one matching by
      // Service URI. Alone, it holds the slot: unsatisfied, but not missing, since attaching
      // another would duplicate it.
      const live = tiers(sameType.filter(c => c.state !== ACCOUNT_UNAVAILABLE))
      const held = tiers(sameType.filter(c => c.state === ACCOUNT_UNAVAILABLE))
      const attachment = live.find(c => c.state === 'ready') ?? live[0] ?? (envFilled ? undefined : held[0])
      return {
        name: typeof slot.name === 'string' ? slot.name : '(unnamed)',
        type: typeof slot.type === 'string' ? slot.type : 'unknown',
        optional,
        envPrefix: prefix,
        serviceUri: typeof slot.service_uri === 'string' && slot.service_uri ? slot.service_uri : null,
        ...(filename ? { filename } : {}),
        expectedKeys,
        presentKeys,
        overlappingKeys: attachment && attachment.state !== ACCOUNT_UNAVAILABLE ? presentKeys : [],
        attachment: attachment ? { credentialId: attachment.id, state: attachment.state, ...(attachment.sealedBy !== undefined ? { sealedBy: attachment.sealedBy } : {}) } : null,
        // A matching attachment decides; without one, `.env` must hold every
        // expected name, or — for a slot with no `fields` — any name under its
        // prefix. A slot whose name yields no prefix can only be filled by an
        // attachment, so with none it is missing (a warning, not a block).
        satisfied:
          optional || (attachment ? attachment.state === 'ready' : envFilled),
        ...(apiToken ? { apiToken } : {})
      }
    })
}

/** A `STATUS.md`'s text as the Status card reads it: its frontmatter, else the whole text as the body. */
export function parseStatusText(text: string): LocalAgentStatusSummary {
  const parsed = parseFrontmatter(text)
  if (!parsed) {
    // No frontmatter is fine: the file is still the Status card's body.
    return { summary: null, state: null, updatedAt: null, body: text }
  }
  const pick = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = parsed.data[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
      if (typeof value === 'number') return String(value)
    }
    return null
  }
  return {
    summary: pick('summary', 'status_summary', 'headline'),
    state: pick('state', 'status', 'health'),
    // `timestamp` is first because it is what the contract's own
    // `scripts/update_status.py` writes (`render_status`, template
    // `scripts/update_status.py:59`) — every STATUS.md a scaffolded agent
    // produces uses that key, and without it the status the desktop shows has
    // no time on it at all. The rest are the synonyms a hand-written file uses.
    updatedAt: pick('timestamp', 'updated', 'updated_at', 'last_updated', 'generated_at'),
    body: parsed.body
  }
}
