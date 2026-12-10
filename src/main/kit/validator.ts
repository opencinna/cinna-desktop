import { PUBLICATIONS_FILE, readPublications } from './publications'
import { isCoordinatorHandover } from '../../shared/kit/handovers'
/**
 * A TypeScript port of `kit.py validate`: is this folder a coherent, cloud-ready
 * agent?
 *
 * The rules come from `schema/cinna-agent.schema.json` plus the file-level
 * checks the kit's guides describe (prompt files exist, catalogued commands are
 * readable and uniquely named, every script is catalogued, no secret is
 * exposed). They are
 * hand-written rather than driven by a JSON-schema library: this app has no such
 * dependency and adding one to check eleven fields is not worth the weight.
 * When the schema changes, change the checks here in the same commit.
 *
 * Severity means something specific:
 *
 * * **error** — the folder is broken or would import wrong: a missing required
 *   field, a prompt file that is not there, an exposed secret, a `/run:` that
 *   resolves to nothing. The agent is not run.
 * * **warning** — it runs, but something is stale or not cloud-ready: no example
 *   prompts, a script missing from `scripts/README.md`, a credential `type`
 *   this build does not recognise (the platform's list grows independently, so
 *   an unknown one is reported, never rejected).
 * * **info** — worth knowing: the folder predates the active contract, or still
 *   carries the deprecated `cloud` stamp.
 *
 * **Never throws.** A half-written manifest, a truncated JSON file, an
 * unreadable folder — all come back as findings. Callers are a scanner and a
 * page, and neither may crash on a file someone is editing.
 *
 * **Deliberately not ported** from `kit.py validate`: `_validate_requirements`,
 * which reconciles an agent's `pyproject.toml` dependencies with the cloud
 * workspace's `requirements.txt` and can rewrite the latter with `--fix`. The
 * desktop has no Python at runtime, does not resolve dependency specs, and must
 * not rewrite a file an assistant owns; the kit tool stays the place that check
 * lives. This is a decision, not an omission. Likewise `_validate_setup_script`
 * (contract 1.32.0: `agent_env_setup.sh` symlink, CRLF and missing `set -e`
 * warnings): the script is cloud-only and the desktop never runs it.
 */

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { basename, join } from 'node:path'
import {
  MAX_EXAMPLE_PROMPTS,
  MAX_EXAMPLE_PROMPT_CHARS,
  ENV_PREFIX_PATTERN,
  MANIFEST_FILE,
  RUN_REFERENCE_PATTERN,
  SLUG_PATTERN,
  type CinnaAgentManifest,
  type McpServerAuth,
  type McpServerTransport
} from '../../shared/kit/manifest'
import { checkContractCompatibility, compareVersionStrings } from '../../shared/kit/contractVersion'
import { isWorkComplexity } from '../../shared/modelFamilies'
import { isAgentEngine } from '../../shared/engine'
import { isSkillFinding } from '../../shared/kit/findings'
import { KitError } from '../errors'
import { createLogger } from '../logger/logger'
import { matchesPattern, type LayoutView } from './layout'
import { parseFrontmatter, parseWithIssues, type MiniYamlValue } from './miniYaml'
import { readWithStamp } from './manifestIo'
import { SECURE_AGENTS_DIR } from '../../shared/vault/types'
import {
  MAX_VERSION_LENGTH as SKILL_MAX_VERSION_LENGTH,
  SKILL_FILE,
  SKILL_NAME_RE,
  catalogPinClashes,
  catalogPinNames,
  catalogSkillName,
  isCatalogPinName,
  marketplacePinClashes,
  scanAgentSkillDetails
} from './skills'

const logger = createLogger('kit-validator')

export type FindingSeverity = 'error' | 'warning' | 'info'

export interface Finding {
  /** Stable, dotted identifier — the UI keys messages off this, not the text. */
  code: string
  message: string
  /** Agent-relative path the finding is about, when there is one. */
  path?: string
}

export interface ValidationReport {
  errors: Finding[]
  warnings: Finding[]
  infos: Finding[]
}

export interface ValidateOptions {
  /** The contract's folder model. Needed for the export-exclusion checks. */
  layout?: LayoutView
  /**
   * The active contract version. Optional here because an in-memory manifest
   * can be checked before one is resolved; when it is absent the compatibility
   * gate cannot run and says so as `contract.unchecked`.
   */
  contractVersion?: string
  /** The folder name the slug must equal. Defaults to `basename(agentDir)`. */
  folderName?: string
}

/**
 * Options for validating a folder. `contractVersion` is **required** here: the
 * gate is the only thing standing between this build and a folder written
 * against a contract it does not understand, and a caller that forgot to pass
 * one used to disable it silently.
 */
export interface ValidateFolderOptions extends ValidateOptions {
  contractVersion: string
}

/** Credential types this build knows. An unknown one warns, never fails. */
const KNOWN_CREDENTIAL_TYPES = new Set([
  'email_imap',
  'email_smtp',
  'odoo',
  'gmail_oauth',
  'gmail_oauth_readonly',
  'gdrive_oauth',
  'gdrive_oauth_readonly',
  'gcalendar_oauth',
  'gcalendar_oauth_readonly',
  'gmeet_oauth',
  'gmeet_oauth_readonly',
  'gtasks_oauth',
  'oauth2_app',
  'google_service_account',
  'api_token',
  'ssh_key',
  'file'
])

const SCHEDULE_TYPES = new Set(['static_prompt', 'script_trigger'])
const CRON_PATTERN = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const COMMAND_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
/**
 * Shapes an API key takes. `runtime.credential` is a reference, never one of
 * these.
 *
 * Exported because `runtimeService` applies the identical test on the way *in*
 * — the Runtime card writes a credential reference into this same field, and a
 * writer using a different rule from the validator would let the desktop create
 * a manifest its own validator then rejects.
 */
export const SECRET_LOOKALIKE = /^(sk-|sk_|ghp_|gho_|xox[baprs]-|AIza|AKIA)/

class Report {
  readonly errors: Finding[] = []
  readonly warnings: Finding[] = []
  readonly infos: Finding[] = []

  error(code: string, message: string, path?: string): void {
    this.errors.push({ code, message, path })
  }

  warn(code: string, message: string, path?: string): void {
    this.warnings.push({ code, message, path })
  }

  info(code: string, message: string, path?: string): void {
    this.infos.push({ code, message, path })
  }

  toReport(): ValidationReport {
    return { errors: this.errors, warnings: this.warnings, infos: this.infos }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Required, non-empty, within `maxLength`. Returns the value when it passes. */
function checkString(
  report: Report,
  value: unknown,
  field: string,
  maxLength: number,
  { required }: { required: boolean }
): string | null {
  if (value === undefined || value === null) {
    if (required) report.error(`manifest.${field}.missing`, `\`${field}\` is required.`, MANIFEST_FILE)
    return null
  }
  if (typeof value !== 'string') {
    report.error(`manifest.${field}.type`, `\`${field}\` must be a string.`, MANIFEST_FILE)
    return null
  }
  if (required && value.trim() === '') {
    report.error(`manifest.${field}.empty`, `\`${field}\` must not be empty.`, MANIFEST_FILE)
    return null
  }
  if (value.length > maxLength) {
    report.error(
      `manifest.${field}.too_long`,
      `\`${field}\` is longer than ${maxLength} characters.`,
      MANIFEST_FILE
    )
    return null
  }
  return value
}

function checkIdentity(report: Report, manifest: CinnaAgentManifest, contractVersion?: string): void {
  const isLegacy =
    manifest.contract_version === undefined &&
    manifest.id === undefined &&
    manifest.schema_version !== undefined

  if (isLegacy) {
    // Coded under `schema_version`, the field that makes it legacy: the
    // conformance set matches this warning at that path.
    report.warn(
      'manifest.schema_version.restamp',
      `This agent predates contract 1.0.0: it has \`schema_version\` but no \`contract_version\` or \`id\`. Re-stamp it so moves, renames and publications stay attached.`,
      MANIFEST_FILE
    )
    return
  }

  const version = checkString(report, manifest.contract_version, 'contract_version', 64, {
    required: true
  })
  if (version !== null && contractVersion === undefined) {
    report.info(
      'contract.unchecked',
      `This manifest records contract ${version}, and no active contract version was supplied to compare it against.`,
      MANIFEST_FILE
    )
  } else if (version !== null) {
    const gate = checkContractCompatibility(version, contractVersion)
    if (gate.status === 'app_too_old') {
      report.error('contract.app_too_old', gate.reason, MANIFEST_FILE)
    } else if (gate.status === 'migratable') {
      report.warn('contract.migratable', gate.reason, MANIFEST_FILE)
    } else if (gate.status === 'unknown') {
      report.error('manifest.contract_version.invalid', gate.reason, MANIFEST_FILE)
    }
  }

  const id = checkString(report, manifest.id, 'id', 64, { required: true })
  if (id !== null && !UUID_PATTERN.test(id)) {
    report.error('manifest.id.invalid', '`id` must be a UUID.', MANIFEST_FILE)
  }

  if (manifest.schema_version !== undefined && manifest.contract_version !== undefined) {
    report.info(
      'manifest.schema_version.legacy',
      '`schema_version` is legacy and is ignored; `contract_version` is the gate.',
      MANIFEST_FILE
    )
  }
}

function checkPrompts(report: Report, manifest: CinnaAgentManifest): void {
  if (manifest.prompts === undefined) return
  if (!isRecord(manifest.prompts)) {
    report.error('manifest.prompts.type', '`prompts` must be an object.', MANIFEST_FILE)
    return
  }
  for (const [key, value] of Object.entries(manifest.prompts)) {
    if (!['workflow', 'entrypoint', 'refiner'].includes(key)) {
      report.error(
        'manifest.prompts.unknown_key',
        `\`prompts.${key}\` is not one of workflow, entrypoint, refiner.`,
        MANIFEST_FILE
      )
      continue
    }
    if (typeof value !== 'string' || value.trim() === '') {
      report.error(
        'manifest.prompts.type',
        `\`prompts.${key}\` must be a path relative to the agent folder.`,
        MANIFEST_FILE
      )
    }
  }
}

function checkExamplePrompts(report: Report, manifest: CinnaAgentManifest): void {
  const prompts = manifest.example_prompts
  if (prompts === undefined || (Array.isArray(prompts) && prompts.length === 0)) {
    report.warn(
      'cloud.example_prompts.missing',
      'No `example_prompts`. A cloud-ready agent needs at least one, and the router reads them.',
      MANIFEST_FILE
    )
  } else if (!Array.isArray(prompts)) {
    report.error('manifest.example_prompts.type', '`example_prompts` must be an array.', MANIFEST_FILE)
    return
  } else {
    if (prompts.length > MAX_EXAMPLE_PROMPTS) {
      report.error(
        'manifest.example_prompts.too_many',
        `\`example_prompts\` holds at most ${MAX_EXAMPLE_PROMPTS} entries.`,
        MANIFEST_FILE
      )
    }
    prompts.forEach((prompt, index) => {
      if (typeof prompt !== 'string' || prompt.trim() === '') {
        report.error(
          'manifest.example_prompts.item',
          `\`example_prompts[${index}]\` must be a non-empty string.`,
          MANIFEST_FILE
        )
      } else if (prompt.length > MAX_EXAMPLE_PROMPT_CHARS) {
        report.error(
          'manifest.example_prompts.item_too_long',
          `\`example_prompts[${index}]\` is longer than ${MAX_EXAMPLE_PROMPT_CHARS} characters.`,
          MANIFEST_FILE
        )
      }
    })
  }

  const hasTrigger =
    typeof manifest.router_trigger_prompt === 'string' && manifest.router_trigger_prompt.trim() !== ''
  const hasExamples = Array.isArray(manifest.example_prompts) && manifest.example_prompts.length > 0
  if (!hasTrigger && !hasExamples) {
    report.warn(
      'cloud.unroutable',
      'With neither `router_trigger_prompt` nor `example_prompts`, nothing can route a request to this agent once it reaches the cloud.',
      MANIFEST_FILE
    )
  }
}

function checkRuntime(report: Report, manifest: CinnaAgentManifest): void {
  const runtime = manifest.runtime
  if (runtime === undefined || runtime === null) return
  if (!isRecord(runtime)) {
    report.error('manifest.runtime.type', '`runtime` must be an object or null.', MANIFEST_FILE)
    return
  }
  for (const key of ['model', 'credential', 'engine'] as const) {
    const value = runtime[key]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      // The code names the field (`manifest.runtime.<key>.type`), as every
      // other type error here does: the contract's conformance set matches
      // findings by field path, and `runtime.type` names no field.
      report.error(`manifest.runtime.${key}.type`, `\`runtime.${key}\` must be a string or null.`, MANIFEST_FILE)
    }
  }
  // `runtime.engine` (contract 1.5.0): warnings for the same reason `complexity` warns: an error
  // here makes `scannerService` mark the folder `invalid`, which shows a finding
  // on every chat with it — the noise the "minor bumps are additive"
  // promise is against. Both cases have defined behaviour instead of a refusal:
  // an unrecognised engine runs on OpenCode (`effectiveEngine` in
  // `shared/engine`), and `engine: "claude"` with a credential ignores the
  // credential.
  const engine = runtime.engine
  if (typeof engine === 'string' && engine.trim() !== '') {
    if (!isAgentEngine(engine.trim())) {
      report.warn(
        'manifest.runtime.engine',
        '`runtime.engine` is not one this build recognises, so the agent runs on OpenCode instead.',
        MANIFEST_FILE
      )
    } else if (
      ['claude', 'codex', 'antigravity'].includes(engine.trim()) &&
      typeof runtime.credential === 'string' &&
      runtime.credential.trim() !== ''
    ) {
      report.warn(
        'manifest.runtime.engine',
        `Runtime engine ${engine.trim()} uses its own CLI login, so runtime.credential is ignored. Remove it.`,
        MANIFEST_FILE
      )
    }
  }
  // `runtime.complexity` (contract 1.5.0), and warnings rather than errors on purpose.
  //
  // An error here is not a quiet message: `scannerService` turns one into
  // readiness `invalid`, which the composer, the agent page and the sidebar all
  // report as a problem with the folder (it still runs — only an unparseable
  // manifest, a duplicate id or a newer contract stops a turn). So erroring on
  // a `complexity` this build does not recognise would flag a folder written by
  // a *newer 1.x tool* — precisely what the contract's
  // "minor bumps are additive and safe to ignore" promises against, and what
  // `checkContractCompatibility` returning `ok` for every same-major folder
  // says will not happen.
  //
  // Both cases have defined behaviour instead of a refusal to run: an
  // unrecognised tier reads as no tier (`isWorkComplexity` in `runtimeService`),
  // and a manifest carrying both falls to the model (`resolveRuntimeModel`
  // checks it first). Writing either is still refused — `applyToManifest` throws
  // — because tolerating what others wrote and being strict about what we write
  // are different jobs.
  const complexity = runtime.complexity
  if (complexity !== undefined && complexity !== null) {
    if (!isWorkComplexity(complexity)) {
      report.warn(
        'manifest.runtime.complexity',
        '`runtime.complexity` should be `simple`, `medium` or `complex`. This one is not recognised, so the agent runs on the host default instead.',
        MANIFEST_FILE
      )
    } else if (typeof runtime.model === 'string' && runtime.model.trim() !== '') {
      report.warn(
        'manifest.runtime.complexity',
        '`runtime.complexity` and `runtime.model` are both set — one names a model, the other asks the host to choose one. The model wins; remove whichever you did not mean.',
        MANIFEST_FILE
      )
    }
  }
  // `runtime.effort` — a desktop-side key (the schema allows unknown `runtime`
  // keys), and a warning for the reason `complexity` warns: it has defined
  // behaviour instead of a refusal. Without a model it is ignored, because an
  // effort is the effort *of* a model; the desktop never writes one alone.
  const effort = runtime.effort
  if (effort !== undefined && effort !== null) {
    if (typeof effort !== 'string') {
      report.warn('manifest.runtime.effort', '`runtime.effort` should be a string, such as `high`. This one is ignored.', MANIFEST_FILE)
    } else if (effort.trim() !== '' && !(typeof runtime.model === 'string' && runtime.model.trim() !== '')) {
      report.warn(
        'manifest.runtime.effort',
        '`runtime.effort` is set without `runtime.model`, so it is ignored. Choose a model beside it, or remove it.',
        MANIFEST_FILE
      )
    }
  }
  const credential = runtime.credential
  if (typeof credential === 'string' && (SECRET_LOOKALIKE.test(credential) || credential.length > 200)) {
    report.error(
      'manifest.runtime.credential_looks_like_secret',
      '`runtime.credential` must be a reference — a credential type or the name of a configured credential — never a key. Remove this value and rotate it.',
      MANIFEST_FILE
    )
  }
  if (runtime.permissions !== undefined && !isRecord(runtime.permissions)) {
    report.error(
      'manifest.runtime.permissions.type',
      '`runtime.permissions` must be an object.',
      MANIFEST_FILE
    )
  }
}

function checkCredentials(report: Report, manifest: CinnaAgentManifest): void {
  const slots = manifest.credentials
  if (slots === undefined) return
  if (!Array.isArray(slots)) {
    report.error('manifest.credentials.type', '`credentials` must be an array.', MANIFEST_FILE)
    return
  }
  const seen = new Set<string>()
  slots.forEach((raw, index) => {
    const label = `credentials[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.credentials.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    const name = raw.name
    if (typeof name !== 'string' || name.trim() === '' || name.length > 255) {
      report.error('manifest.credentials.name', `\`${label}.name\` must be a non-empty string.`, MANIFEST_FILE)
    } else if (seen.has(name)) {
      report.warn(
        'manifest.credentials.duplicate',
        `Two credential slots are both named "${name}".`,
        MANIFEST_FILE
      )
    } else {
      seen.add(name)
    }

    const type = raw.type
    if (typeof type !== 'string' || type.trim() === '') {
      report.error('manifest.credentials.type_missing', `\`${label}.type\` is required.`, MANIFEST_FILE)
    } else if (!KNOWN_CREDENTIAL_TYPES.has(type)) {
      report.warn(
        'manifest.credentials.type_unknown',
        `\`${label}.type\` is "${type}", which this build does not recognise. It will be sent to the platform as-is.`,
        MANIFEST_FILE
      )
    }

    if (raw.service_uri !== undefined && (typeof raw.service_uri !== 'string' || raw.service_uri.trim() === '')) {
      report.error('manifest.credentials.service_uri', `\`${label}.service_uri\` must be a non-empty string.`, MANIFEST_FILE)
    }

    if (raw.env_prefix !== undefined) {
      if (typeof raw.env_prefix !== 'string' || !ENV_PREFIX_PATTERN.test(raw.env_prefix)) {
        report.error(
          'manifest.credentials.env_prefix',
          `\`${label}.env_prefix\` must look like MY_SLOT_ — upper case, ending in an underscore.`,
          MANIFEST_FILE
        )
      }
    }

    if (raw.fields !== undefined) {
      if (!Array.isArray(raw.fields) || raw.fields.some((f) => typeof f !== 'string' || f === '')) {
        report.error(
          'manifest.credentials.fields',
          `\`${label}.fields\` must be an array of non-empty strings.`,
          MANIFEST_FILE
        )
      } else if (type === 'api_token' && raw.fields.includes('api_token_template') && !raw.fields.includes('api_token_type')) {
        // kit.py's contract 1.23.0 warning, word for word: without a type the token goes out as
        // `Authorization: Bearer <token>` and the template is never read.
        report.warn(
          'manifest.credentials.fields.template_without_type',
          `\`${label}.fields\` lists "api_token_template" without "api_token_type". Without a type the token is sent as ` +
            '`Authorization: Bearer <token>` and the template is never read. For a bearer token declare only "api_token"; ' +
            'for a custom header add "api_token_type" (set to custom).',
          MANIFEST_FILE
        )
      }
    }

    checkApiTokenDeclaration(report, raw, label, type)

    if (raw.optional !== undefined && typeof raw.optional !== 'boolean') {
      report.error('manifest.credentials.optional', `\`${label}.optional\` must be a boolean.`, MANIFEST_FILE)
    }

    if (raw.description !== undefined && typeof raw.description !== 'string') {
      report.error(
        'manifest.credentials.description',
        `\`${label}.description\` must be a string.`,
        MANIFEST_FILE
      )
    }
  })
}

// Contract 1.39.0: an api_token slot's `auth` and `declared_fields` (kit.py `_validate_api_token_declaration`).
const API_TOKEN_AUTH_SCHEMES = ['bearer', 'custom', 'basic', 'query']
const API_TOKEN_FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/
const API_TOKEN_QUERY_PARAM = /^[A-Za-z0-9_.-]{1,64}$/
const API_TOKEN_PLACEHOLDER = /\{param\.([^}]*)\}/g
const API_TOKEN_MAX_FIELDS = 20
const API_TOKEN_TEXT_MAX = 255
const API_TOKEN_DESCRIPTION_MAX = 1024

/**
 * kit.py's `auth` / `declared_fields` checks, warnings only: a host that ignores both keys still
 * runs the slot as a plain token slot. Each code names the field it is about.
 */
function checkApiTokenDeclaration(report: Report, slot: Record<string, unknown>, label: string, type: unknown): void {
  const { auth, declared_fields: declared } = slot
  if (auth === undefined && declared === undefined) return
  if (type !== 'api_token') {
    for (const [name, value] of [['auth', auth], ['declared_fields', declared]] as const) {
      if (value !== undefined) {
        report.warn(`manifest.credentials.${name}.ignored`, `\`${label}.${name}\` is used only by an \`api_token\` slot; it is ignored for type ${JSON.stringify(type)}.`, MANIFEST_FILE)
      }
    }
    return
  }
  const keys = new Set<string>()
  if (declared !== undefined) {
    const where = `${label}.declared_fields`
    if (!Array.isArray(declared)) {
      report.warn('manifest.credentials.declared_fields.type', `\`${where}\` must be an array of field objects; it is ignored.`, MANIFEST_FILE)
    } else {
      if (declared.length > API_TOKEN_MAX_FIELDS) {
        report.warn('manifest.credentials.declared_fields.too_many', `\`${where}\` declares more than ${API_TOKEN_MAX_FIELDS} fields.`, MANIFEST_FILE)
      }
      declared.forEach((field, position) => {
        const at = `${where}[${position}]`
        if (!isRecord(field)) {
          report.warn('manifest.credentials.declared_fields.item', `\`${at}\` must be an object with a \`key\`.`, MANIFEST_FILE)
          return
        }
        const key = field.key
        if (typeof key !== 'string' || !API_TOKEN_FIELD_KEY.test(key)) {
          report.warn('manifest.credentials.declared_fields.key', `\`${at}.key\` must match ^[a-z][a-z0-9_]{0,39}$ (lowercase letters, digits and _, starting with a letter).`, MANIFEST_FILE)
          return
        }
        if (keys.has(key)) report.warn('manifest.credentials.declared_fields.key.duplicate', `\`${at}.key\` "${key}" is declared twice.`, MANIFEST_FILE)
        keys.add(key)
        for (const [name, limit] of [['label', API_TOKEN_TEXT_MAX], ['description', API_TOKEN_DESCRIPTION_MAX], ['placeholder', API_TOKEN_TEXT_MAX], ['default', API_TOKEN_TEXT_MAX]] as const) {
          const value = field[name]
          if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > limit)) {
            report.warn(`manifest.credentials.declared_fields.${name}`, `\`${at}.${name}\` must be text of at most ${limit} characters.`, MANIFEST_FILE)
          }
        }
        for (const name of ['required', 'secret'] as const) {
          const value = field[name]
          if (value !== undefined && value !== null && typeof value !== 'boolean') {
            report.warn(`manifest.credentials.declared_fields.${name}`, `\`${at}.${name}\` must be true or false.`, MANIFEST_FILE)
          }
        }
        if (field.secret === true && field.default !== undefined && field.default !== null) {
          report.warn('manifest.credentials.declared_fields.default', `\`${at}.default\` is set on a secret field; a secret never has a default in the manifest. Remove it.`, MANIFEST_FILE)
        }
      })
    }
  }
  if (auth === undefined) return
  const where = `${label}.auth`
  if (!isRecord(auth)) {
    report.warn('manifest.credentials.auth.type', `\`${where}\` must be an object with a \`scheme\`; it is ignored.`, MANIFEST_FILE)
    return
  }
  const scheme = auth.scheme
  if (typeof scheme !== 'string' || !API_TOKEN_AUTH_SCHEMES.includes(scheme)) {
    report.warn('manifest.credentials.auth.scheme', `\`${where}.scheme\` must be one of: ${API_TOKEN_AUTH_SCHEMES.join(', ')}.`, MANIFEST_FILE)
    return
  }
  for (const name of ['template', 'username', 'query_param'] as const) {
    const value = auth[name]
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > API_TOKEN_TEXT_MAX)) {
      report.warn(`manifest.credentials.auth.${name}`, `\`${where}.${name}\` must be text of at most ${API_TOKEN_TEXT_MAX} characters.`, MANIFEST_FILE)
    }
  }
  if (scheme === 'basic' && !(typeof auth.username === 'string' && auth.username.trim())) {
    report.warn('manifest.credentials.auth.username.required', `\`${where}.username\` is required for the scheme 'basic'.`, MANIFEST_FILE)
  }
  if (scheme === 'query') {
    const queryParam = auth.query_param
    if (!(typeof queryParam === 'string' && queryParam.trim())) {
      report.warn('manifest.credentials.auth.query_param.required', `\`${where}.query_param\` is required for the scheme 'query'.`, MANIFEST_FILE)
    } else if (!API_TOKEN_QUERY_PARAM.test(queryParam)) {
      report.warn('manifest.credentials.auth.query_param.pattern', `\`${where}.query_param\` must match ^[A-Za-z0-9_.\\-]{1,64}$.`, MANIFEST_FILE)
    }
  }
  // Only the scheme's own input is rendered: {TOKEN} and {param.<key>}, <key> a declared field.
  const rendered = scheme === 'custom' ? 'template' : scheme === 'basic' ? 'username' : null
  const template = rendered ? auth[rendered] : undefined
  if (rendered && typeof template === 'string') {
    const unknown = [...template.matchAll(API_TOKEN_PLACEHOLDER)].map((m) => m[1]).filter((key) => !keys.has(key))
    if (unknown.length) {
      report.warn(`manifest.credentials.auth.${rendered}.unknown_param`, `\`${where}.${rendered}\` references unknown param "${unknown[0]}"; declare it as a field of this slot's declared_fields.`, MANIFEST_FILE)
    }
  }
}

function checkSchedules(report: Report, manifest: CinnaAgentManifest): void {
  const schedules = manifest.schedules
  if (schedules === undefined) return
  if (!Array.isArray(schedules)) {
    report.error('manifest.schedules.type', '`schedules` must be an array.', MANIFEST_FILE)
    return
  }
  schedules.forEach((raw, index) => {
    const label = `schedules[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.schedules.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    if (typeof raw.name !== 'string' || raw.name.trim() === '' || raw.name.length > 255) {
      report.error('manifest.schedules.name', `\`${label}.name\` must be a non-empty string.`, MANIFEST_FILE)
    }
    if (typeof raw.cron_string !== 'string' || !CRON_PATTERN.test(raw.cron_string)) {
      report.error(
        'manifest.schedules.cron',
        `\`${label}.cron_string\` must be a five-field cron expression.`,
        MANIFEST_FILE
      )
    }
    const type = raw.schedule_type
    if (typeof type !== 'string' || !SCHEDULE_TYPES.has(type)) {
      report.error(
        'manifest.schedules.type_value',
        `\`${label}.schedule_type\` must be static_prompt or script_trigger.`,
        MANIFEST_FILE
      )
    } else if (type === 'static_prompt') {
      if (typeof raw.prompt !== 'string' || raw.prompt.trim() === '') {
        report.error(
          'manifest.schedules.prompt_required',
          `\`${label}\` is a static_prompt schedule, so it needs a \`prompt\`.`,
          MANIFEST_FILE
        )
      }
    } else if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      report.error(
        'manifest.schedules.command_required',
        `\`${label}\` is a script_trigger schedule, so it needs a \`command\`.`,
        MANIFEST_FILE
      )
    }
    if (raw.timezone !== undefined && raw.timezone !== null && typeof raw.timezone !== 'string') {
      report.error('manifest.schedules.timezone', `\`${label}.timezone\` must be a string or null.`, MANIFEST_FILE)
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      report.error('manifest.schedules.enabled', `\`${label}.enabled\` must be a boolean.`, MANIFEST_FILE)
    }
  })
}

function checkHandovers(report: Report, manifest: CinnaAgentManifest, agentDir?: string): void {
  const handovers = manifest.handovers
  if (handovers === undefined) return
  if (!Array.isArray(handovers)) {
    report.error('manifest.handovers.type', '`handovers` must be an array.', MANIFEST_FILE)
    return
  }
  handovers.forEach((raw, index) => {
    const label = `handovers[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.handovers.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    const target = raw.target_slug
    if (typeof target !== 'string' || !SLUG_PATTERN.test(target)) {
      report.error(
        'manifest.handovers.target_slug',
        `\`${label}.target_slug\` must be the slug of a sibling agent.`,
        MANIFEST_FILE
      )
      return
    }
    if (raw.target_kind !== undefined && typeof raw.target_kind !== 'string') {
      report.error('manifest.handovers.target_kind', `\`${label}.target_kind\` must be a string.`, MANIFEST_FILE)
    }
    if (raw.target_kind === 'coordinator' && target !== 'coordinator') {
      // Under `target_kind`: the conformance set reports this pair error at
      // `handovers.target_kind`, the field that asked for a coordinator.
      report.error('manifest.handovers.target_kind.coordinator_target', 'A coordinator handover must name target_slug coordinator.', MANIFEST_FILE)
    }
    const coordinator = isCoordinatorHandover(raw)
    if (!coordinator && target === manifest.slug) {
      report.warn(
        'manifest.handovers.self',
        `\`${label}\` hands over to this same agent.`,
        MANIFEST_FILE
      )
    }
    if (raw.description !== undefined && typeof raw.description !== 'string') {
      report.error(
        'manifest.handovers.description',
        `\`${label}.description\` must be a string.`,
        MANIFEST_FILE
      )
    }
    if (agentDir && !coordinator && raw.target_kind === undefined) {
      // Siblings live next to this folder. Only checkable when the parent reads.
      const sibling = join(agentDir, '..', target)
      try {
        if (!statSync(sibling).isDirectory()) throw new Error('not a directory')
      } catch {
        report.warn(
          'manifest.handovers.target_missing',
          `\`${label}.target_slug\` names "${target}", which is not a folder next to this agent.`,
          MANIFEST_FILE
        )
      }
    }
  })
}

/**
 * `publications.json` → `skills[]` (contract 1.10.0): one entry per skill of
 * this agent published to a catalog — `kit.py`'s `_validate_skill_publications`,
 * at the same severity as `publications[]`. Only the sibling file carries it.
 */
function checkSkillPublications(report: Report, entries: unknown, source: string): void {
  if (entries === undefined || entries === null) return
  if (!Array.isArray(entries)) {
    report.error('publications.skills.type', '`skills` must be an array.', source)
    return
  }
  entries.forEach((raw: unknown, index) => {
    const label = `skills[${index}]`
    if (!isRecord(raw)) {
      report.error('publications.skills.item', `\`${label}\` must be an object.`, source)
      return
    }
    for (const key of ['platform_url', 'name', 'package_id', 'package_uuid', 'content_hash'] as const) {
      const value = raw[key]
      if (typeof value !== 'string' || value.trim() === '') {
        report.error('publications.skills.required', `\`${label}.${key}\` is required.`, source)
      }
    }
    const name = raw.name
    if (typeof name === 'string' && name.trim() !== '' && !SKILL_NAME_RE.test(name)) {
      report.error('publications.skills.name', `\`${label}.name\` must be a skill folder name under skills/.`, source)
    }
    if (!isRevisionNumber(raw.revision_number)) {
      report.error(
        'publications.skills.revision_number',
        `\`${label}.revision_number\` must be a whole number of 1 or more.`,
        source
      )
    }
  })
}

function checkPublications(report: Report, manifest: CinnaAgentManifest, agentDir?: string): void {
  if (manifest.cloud !== undefined) {
    report.info(
      'manifest.cloud.deprecated',
      'The `cloud` stamp is deprecated. It still reads, and publication history belongs in `publications.json`.',
      MANIFEST_FILE
    )
  }
  const { source, value: publications, skills, invalidJson } = readPublications(agentDir, manifest)
  if (invalidJson) { report.error('publications.invalid_json', 'The publication ledger is not readable JSON.', source); return }
  checkSkillPublications(report, skills, source)
  if (publications === undefined) {
    // `kit.py`: a file with no `publications` says nothing rather than something
    // wrong — likelier since 1.10.0, when a file may record only `skills[]`.
    if (source === PUBLICATIONS_FILE) {
      report.warn('publications.missing', `${PUBLICATIONS_FILE}: no \`publications\` array — nothing is recorded.`, source)
    }
    return
  }
  if (!Array.isArray(publications)) {
    report.error('manifest.publications.type', '`publications` must be an array.', source)
    return
  }
  publications.forEach((raw, index) => {
    const label = `publications[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.publications.item', `\`${label}\` must be an object.`, source)
      return
    }
    for (const key of ['platform_url', 'agent_id'] as const) {
      if (typeof raw[key] !== 'string' || (raw[key] as string).trim() === '') {
        report.error(
          'manifest.publications.required',
          `\`${label}.${key}\` is required.`,
          source
        )
      }
    }
    for (const key of ['workspace', 'imported_at', 'updated_at', 'contract_version', 'content_hash'] as const) {
      const value = raw[key]
      if (value !== undefined && value !== null && typeof value !== 'string') {
        report.error(
          'manifest.publications.field_type',
          `\`${label}.${key}\` must be a string or null.`,
          source
        )
      }
    }
  })
}

/** `catalog_skills[].package_id`: the shape the platform accepts (schema pattern). */
const CATALOG_PACKAGE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9.-]{1,253}$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

/**
 * Python's `str(uuid.UUID(value))`: `urn:` / `uuid:` and surrounding braces
 * dropped, hyphens anywhere ignored, 32 hex digits, canonical lower case. Null
 * where Python raises. (Python's `int()` also tolerates `_` and surrounding
 * whitespace inside; nobody writes those, and they are refused here.)
 */
function canonicalUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const hex = value.replaceAll('urn:', '').replaceAll('uuid:', '').replace(/^[{}]+|[{}]+$/g, '').replaceAll('-', '')
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null
  const lower = hex.toLowerCase()
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`
}

/** A JSON whole number of 1 or more. (`1.0` reads as `1` here; Python's JSON keeps it a float.) */
function isRevisionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

/**
 * `catalog_skills[]` (contract 1.10.0) — `kit.py`'s `_validate_catalog_skills`,
 * field by field. Every malformed field is an error of its own, coded under
 * the field so the conformance set's paths match; a pin whose `package_id`
 * reads as another skill's name is only a warning, because the pin's `name` is
 * what counts. Clashes with `skills/` and platform skills need the folder and
 * are {@link checkSkills}' job.
 */
function checkCatalogSkills(report: Report, manifest: CinnaAgentManifest): void {
  const pins = manifest.catalog_skills
  if (pins === undefined || pins === null) return
  if (!Array.isArray(pins)) {
    report.error('manifest.catalog_skills.type', '`catalog_skills` must be an array.', MANIFEST_FILE)
    return
  }
  const seenUuids = new Set<string>()
  const seenNames = new Set<string>()
  pins.forEach((raw: unknown, index) => {
    const label = `catalog_skills[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.catalog_skills.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    const packageId = raw.package_id
    if (typeof packageId !== 'string' || !CATALOG_PACKAGE_ID_PATTERN.test(packageId)) {
      report.error(
        'manifest.catalog_skills.package_id',
        `\`${label}.package_id\` must be the catalog's package id, e.g. io.example.team.skill.pdf-report.`,
        MANIFEST_FILE
      )
    }
    const name = raw.name
    if (!isCatalogPinName(name)) {
      report.error(
        'manifest.catalog_skills.name',
        `\`${label}.name\` must be the skill's name: lowercase words joined by single hyphens, at most 64 characters.`,
        MANIFEST_FILE
      )
    } else {
      if (seenNames.has(name)) {
        report.error(
          'manifest.catalog_skills.name.duplicate',
          `\`${label}.name\` pins a second skill named \`${name}\`; an agent holds one skill per name.`,
          MANIFEST_FILE
        )
      }
      seenNames.add(name)
      const derived = catalogSkillName(packageId)
      if (derived !== null && derived !== name) {
        report.warn(
          'manifest.catalog_skills.package_id.name_differs',
          `\`${label}.package_id\` reads as the skill \`${derived}\`, but the pin is named \`${name}\`. The name is what counts; check the pin.`,
          MANIFEST_FILE
        )
      }
    }
    const uuid = canonicalUuid(raw.package_uuid)
    if (uuid === null) {
      report.error('manifest.catalog_skills.package_uuid', `\`${label}.package_uuid\` must be a UUID.`, MANIFEST_FILE)
    } else if (seenUuids.has(uuid)) {
      report.error(
        'manifest.catalog_skills.package_uuid.duplicate',
        `\`${label}.package_uuid\` pins the same catalog skill twice.`,
        MANIFEST_FILE
      )
    } else {
      seenUuids.add(uuid)
    }
    if (!isRevisionNumber(raw.revision_number)) {
      report.error(
        'manifest.catalog_skills.revision_number',
        `\`${label}.revision_number\` must be a whole number of 1 or more.`,
        MANIFEST_FILE
      )
    }
    const version = raw.version
    if (version !== undefined && version !== null && (typeof version !== 'string' || [...version].length > SKILL_MAX_VERSION_LENGTH)) {
      report.error(
        'manifest.catalog_skills.version',
        `\`${label}.version\` must be a string of at most ${SKILL_MAX_VERSION_LENGTH} characters, or null.`,
        MANIFEST_FILE
      )
    }
    if (typeof raw.archive_sha256 !== 'string' || !SHA256_HEX_PATTERN.test(raw.archive_sha256)) {
      report.error(
        'manifest.catalog_skills.archive_sha256',
        `\`${label}.archive_sha256\` must be 64 lowercase hex characters.`,
        MANIFEST_FILE
      )
    }
  })
}

/**
 * `marketplace_skills[]` (contract 1.15.0) — `kit.py`'s
 * `_validate_marketplace_skills`, field by field, each malformed field an
 * error coded under the field. A pin's name may not be another marketplace
 * pin's or a `catalog_skills[]` pin's: the arrays share one name space.
 * Clashes with `skills/` and platform skills need the folder and are
 * {@link checkSkills}' job.
 */
function checkMarketplaceSkills(report: Report, manifest: CinnaAgentManifest): void {
  const pins = manifest.marketplace_skills
  if (pins === undefined || pins === null) return
  if (!Array.isArray(pins)) {
    report.error('manifest.marketplace_skills.type', '`marketplace_skills` must be an array.', MANIFEST_FILE)
    return
  }
  const catalogNames = catalogPinNames(manifest.catalog_skills)
  const seenEntries = new Set<string>()
  const seenNames = new Set<string>()
  pins.forEach((raw: unknown, index) => {
    const label = `marketplace_skills[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.marketplace_skills.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    for (const [key, what] of [['entry_uuid', 'marketplace entry'], ['marketplace_uuid', 'marketplace']] as const) {
      const canonical = canonicalUuid(raw[key])
      if (canonical === null) {
        report.error(`manifest.marketplace_skills.${key}`, `\`${label}.${key}\` must be the ${what}'s UUID.`, MANIFEST_FILE)
      } else if (key === 'entry_uuid') {
        if (seenEntries.has(canonical)) {
          report.error(
            'manifest.marketplace_skills.entry_uuid.duplicate',
            `\`${label}.entry_uuid\` pins the same marketplace skill twice.`,
            MANIFEST_FILE
          )
        }
        seenEntries.add(canonical)
      }
    }
    if (typeof raw.marketplace_name !== 'string') {
      report.error('manifest.marketplace_skills.marketplace_name', `\`${label}.marketplace_name\` must be a string.`, MANIFEST_FILE)
    }
    const name = raw.name
    if (!isCatalogPinName(name)) {
      report.error(
        'manifest.marketplace_skills.name',
        `\`${label}.name\` must be the skill's name: lowercase words joined by single hyphens, at most 64 characters.`,
        MANIFEST_FILE
      )
    } else {
      if (seenNames.has(name)) {
        report.error(
          'manifest.marketplace_skills.name.duplicate',
          `\`${label}.name\` pins a second marketplace skill named \`${name}\`; an agent holds one skill per name.`,
          MANIFEST_FILE
        )
      } else if (catalogNames.has(name)) {
        report.error(
          'manifest.marketplace_skills.name.catalog_clash',
          `\`${label}.name\` is \`${name}\`, which is also the name of a catalog_skills[] pin; an agent holds one skill per name.`,
          MANIFEST_FILE
        )
      }
      seenNames.add(name)
    }
    if (typeof raw.archive_sha256 !== 'string' || !SHA256_HEX_PATTERN.test(raw.archive_sha256)) {
      report.error(
        'manifest.marketplace_skills.archive_sha256',
        `\`${label}.archive_sha256\` must be 64 lowercase hex characters.`,
        MANIFEST_FILE
      )
    }
    for (const key of ['commit_hash', 'version'] as const) {
      const value = raw[key]
      if (value !== undefined && value !== null && typeof value !== 'string') {
        report.error(`manifest.marketplace_skills.${key}`, `\`${label}.${key}\` must be a string or null.`, MANIFEST_FILE)
      }
    }
  })
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * `marketplace_plugins[]` (contract 1.17.0) — `kit.py`'s
 * `_validate_marketplace_plugins`, field by field, each malformed field an
 * error coded under the field. One pin per marketplace entry and one per
 * plugin name. A plugin is not a skill, so its name is not checked against the
 * skill name space (`skills/`, `catalog_skills[]`, `marketplace_skills[]`).
 */
function checkMarketplacePlugins(report: Report, manifest: CinnaAgentManifest): void {
  const pins = manifest.marketplace_plugins
  if (pins === undefined || pins === null) return
  if (!Array.isArray(pins)) {
    report.error('manifest.marketplace_plugins.type', '`marketplace_plugins` must be an array.', MANIFEST_FILE)
    return
  }
  const seenEntries = new Set<string>()
  const seenNames = new Set<string>()
  pins.forEach((raw: unknown, index) => {
    const label = `marketplace_plugins[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.marketplace_plugins.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    for (const [key, what] of [['entry_uuid', 'marketplace entry'], ['marketplace_uuid', 'marketplace']] as const) {
      const canonical = canonicalUuid(raw[key])
      if (canonical === null) {
        report.error(`manifest.marketplace_plugins.${key}`, `\`${label}.${key}\` must be the ${what}'s UUID.`, MANIFEST_FILE)
      } else if (key === 'entry_uuid') {
        if (seenEntries.has(canonical)) {
          report.error(
            'manifest.marketplace_plugins.entry_uuid.duplicate',
            `\`${label}.entry_uuid\` pins the same marketplace plugin twice.`,
            MANIFEST_FILE
          )
        }
        seenEntries.add(canonical)
      }
    }
    if (typeof raw.marketplace_name !== 'string') {
      report.error('manifest.marketplace_plugins.marketplace_name', `\`${label}.marketplace_name\` must be a string.`, MANIFEST_FILE)
    }
    const name = raw.name
    if (!isCatalogPinName(name)) {
      report.error(
        'manifest.marketplace_plugins.name',
        `\`${label}.name\` must be the plugin's name: lowercase words joined by single hyphens, at most 64 characters.`,
        MANIFEST_FILE
      )
    } else {
      if (seenNames.has(name)) {
        report.error(
          'manifest.marketplace_plugins.name.duplicate',
          `\`${label}.name\` pins a second marketplace plugin named \`${name}\`; an agent holds one plugin per name.`,
          MANIFEST_FILE
        )
      }
      seenNames.add(name)
    }
    if (typeof raw.archive_sha256 !== 'string' || !SHA256_HEX_PATTERN.test(raw.archive_sha256)) {
      report.error(
        'manifest.marketplace_plugins.archive_sha256',
        `\`${label}.archive_sha256\` must be 64 lowercase hex characters.`,
        MANIFEST_FILE
      )
    }
    for (const key of ['commit_hash', 'version'] as const) {
      const value = raw[key]
      if (value !== undefined && value !== null && typeof value !== 'string') {
        report.error(`manifest.marketplace_plugins.${key}`, `\`${label}.${key}\` must be a string or null.`, MANIFEST_FILE)
      }
    }
    const repositories = raw.repositories
    if (repositories !== undefined && !(isRecord(repositories) && Object.values(repositories).every((url) => typeof url === 'string'))) {
      report.error(
        'manifest.marketplace_plugins.repositories',
        `\`${label}.repositories\` must be an object of repository roles and URLs.`,
        MANIFEST_FILE
      )
    }
    const disabled = raw.disabled
    if (disabled === undefined || disabled === null) return
    if (!isRecord(disabled)) {
      report.error('manifest.marketplace_plugins.disabled', `\`${label}.disabled\` must be an object.`, MANIFEST_FILE)
      return
    }
    if (Object.hasOwn(disabled, 'hooks') && typeof disabled.hooks !== 'boolean') {
      report.error('manifest.marketplace_plugins.disabled.hooks', `\`${label}.disabled.hooks\` must be true or false.`, MANIFEST_FILE)
    }
    for (const key of ['mcp_servers', 'skills'] as const) {
      if (Object.hasOwn(disabled, key) && !isStringList(disabled[key])) {
        report.error(
          `manifest.marketplace_plugins.disabled.${key}`,
          `\`${label}.disabled.${key}\` must be an array of names.`,
          MANIFEST_FILE
        )
      }
    }
  })
}

const MCP_TRANSPORTS: readonly McpServerTransport[] = ['stdio', 'http', 'sse']
const MCP_AUTH_KINDS: readonly McpServerAuth[] = ['none', 'oauth', 'bearer', 'env']
const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MCP_SERVER_NAME_MAX_LENGTH = 64
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * `mcp_servers[]` (contract 1.17.0) — `kit.py`'s `_validate_mcp_servers`,
 * field by field. An entry says what a server needs, never a secret: an `env`
 * item that carries a `value` is an error whatever the value (coded
 * `mcp_servers.env.value`). `url` belongs to http and sse, `command` and
 * `args` to stdio, and each transport needs its own; an explicit null, and an
 * empty `args`, are the same as the key being absent.
 */
function checkMcpServers(report: Report, manifest: CinnaAgentManifest): void {
  const servers = manifest.mcp_servers
  if (servers === undefined || servers === null) return
  if (!Array.isArray(servers)) {
    report.error('manifest.mcp_servers.type', '`mcp_servers` must be an array.', MANIFEST_FILE)
    return
  }
  const seenNames = new Set<string>()
  servers.forEach((raw: unknown, index) => {
    const label = `mcp_servers[${index}]`
    if (!isRecord(raw)) {
      report.error('manifest.mcp_servers.item', `\`${label}\` must be an object.`, MANIFEST_FILE)
      return
    }
    const name = raw.name
    if (typeof name !== 'string' || name.length > MCP_SERVER_NAME_MAX_LENGTH || !MCP_SERVER_NAME_PATTERN.test(name)) {
      report.error(
        'manifest.mcp_servers.name',
        `\`${label}.name\` must be the server's name: letters, digits, dots, _ and -, starting with a letter or digit, at most ${MCP_SERVER_NAME_MAX_LENGTH} characters.`,
        MANIFEST_FILE
      )
    } else {
      if (seenNames.has(name)) {
        report.error(
          'manifest.mcp_servers.name.duplicate',
          `\`${label}.name\` is a second MCP server named \`${name}\`; an agent holds one server per name.`,
          MANIFEST_FILE
        )
      }
      seenNames.add(name)
    }

    const ref = raw.ref
    if (ref !== undefined && ref !== null) {
      if (!isRecord(ref)) {
        report.error(
          'manifest.mcp_servers.ref',
          `\`${label}.ref\` must be an object with a source and an id, or null for a custom server.`,
          MANIFEST_FILE
        )
      } else {
        for (const key of ['source', 'id'] as const) {
          const value = ref[key]
          if (typeof value !== 'string' || value === '') {
            report.error(`manifest.mcp_servers.ref.${key}`, `\`${label}.ref.${key}\` must be a non-empty string.`, MANIFEST_FILE)
          }
        }
      }
    }

    const transport = raw.transport
    if (typeof transport !== 'string' || !(MCP_TRANSPORTS as readonly string[]).includes(transport)) {
      report.error('manifest.mcp_servers.transport', `\`${label}.transport\` must be one of ${MCP_TRANSPORTS.join(', ')}.`, MANIFEST_FILE)
    }
    const { url, command, args } = raw
    const hasUrl = url !== undefined && url !== null
    const hasCommand = command !== undefined && command !== null
    const hasArgs = args !== undefined && args !== null && !(Array.isArray(args) && args.length === 0)
    if (hasUrl && (typeof url !== 'string' || url === '')) {
      report.error('manifest.mcp_servers.url.type', `\`${label}.url\` must be a non-empty string or null.`, MANIFEST_FILE)
    }
    if (hasCommand && (typeof command !== 'string' || command === '')) {
      report.error('manifest.mcp_servers.command.type', `\`${label}.command\` must be a non-empty string or null.`, MANIFEST_FILE)
    }
    if (hasArgs && !isStringList(args)) {
      report.error('manifest.mcp_servers.args.type', `\`${label}.args\` must be an array of strings or null.`, MANIFEST_FILE)
    }
    if (transport === 'stdio') {
      if (!hasCommand) {
        report.error(
          'manifest.mcp_servers.command.missing',
          `\`${label}.command\` is required: a stdio server is started locally.`,
          MANIFEST_FILE
        )
      }
      if (hasUrl) {
        report.error(
          'manifest.mcp_servers.url.wrong_transport',
          `\`${label}.url\` belongs to an http or sse server; a stdio server has a command instead.`,
          MANIFEST_FILE
        )
      }
    } else if (transport === 'http' || transport === 'sse') {
      if (!hasUrl) {
        report.error(
          'manifest.mcp_servers.url.missing',
          `\`${label}.url\` is required: an ${transport} server is reached over the network.`,
          MANIFEST_FILE
        )
      }
      for (const [key, present] of [['command', hasCommand], ['args', hasArgs]] as const) {
        if (present) {
          report.error(
            `manifest.mcp_servers.${key}.wrong_transport`,
            `\`${label}.${key}\` belongs to a stdio server; an ${transport} server has a url instead.`,
            MANIFEST_FILE
          )
        }
      }
    }

    const auth = raw.auth
    if (auth !== undefined && auth !== null && (typeof auth !== 'string' || !(MCP_AUTH_KINDS as readonly string[]).includes(auth))) {
      report.error('manifest.mcp_servers.auth', `\`${label}.auth\` must be one of ${MCP_AUTH_KINDS.join(', ')}.`, MANIFEST_FILE)
    }

    const env = raw.env
    if (env === undefined || env === null) return
    if (!Array.isArray(env)) {
      report.error('manifest.mcp_servers.env.type', `\`${label}.env\` must be an array.`, MANIFEST_FILE)
      return
    }
    const seenEnv = new Set<string>()
    env.forEach((item: unknown, envIndex) => {
      const envLabel = `${label}.env[${envIndex}]`
      if (!isRecord(item)) {
        report.error('manifest.mcp_servers.env.item', `\`${envLabel}\` must be an object with a name.`, MANIFEST_FILE)
        return
      }
      if (Object.hasOwn(item, 'value')) {
        report.error(
          'manifest.mcp_servers.env.value',
          `\`${envLabel}.value\` must not be written: an MCP server entry names what it needs and never carries a value. Remove it; each user enters the value on their own computer.`,
          MANIFEST_FILE
        )
      }
      const envName = item.name
      if (typeof envName !== 'string' || !ENV_VAR_NAME_PATTERN.test(envName)) {
        report.error('manifest.mcp_servers.env.name', `\`${envLabel}.name\` must be an environment variable name.`, MANIFEST_FILE)
      } else if (seenEnv.has(envName)) {
        report.error('manifest.mcp_servers.env.name.duplicate', `\`${envLabel}.name\` names \`${envName}\` twice.`, MANIFEST_FILE)
      } else {
        seenEnv.add(envName)
      }
      if (Object.hasOwn(item, 'secret') && typeof item.secret !== 'boolean') {
        report.error('manifest.mcp_servers.env.secret', `\`${envLabel}.secret\` must be true or false.`, MANIFEST_FILE)
      }
    })
  })
}

/**
 * Validate the manifest object alone — every check that needs no filesystem.
 * Exported so a caller holding a manifest in memory (an editor, a scaffolder)
 * can check it before writing.
 */
export function validateManifest(
  manifest: unknown,
  options: ValidateOptions & { agentDir?: string } = {}
): ValidationReport {
  const report = new Report()
  if (!isRecord(manifest)) {
    report.error('manifest.not_object', `${MANIFEST_FILE} must contain a JSON object.`, MANIFEST_FILE)
    return report.toReport()
  }
  const doc = manifest as CinnaAgentManifest

  checkIdentity(report, doc, options.contractVersion)
  checkString(report, doc.name, 'name', 255, { required: true })
  checkString(report, doc.description, 'description', 2000, { required: true })

  const slug = checkString(report, doc.slug, 'slug', 63, { required: true })
  if (slug !== null) {
    if (!SLUG_PATTERN.test(slug)) {
      report.error(
        'manifest.slug.pattern',
        '`slug` must be lower case, hyphenated, 2–63 characters, starting with a letter or digit.',
        MANIFEST_FILE
      )
    } else if (options.folderName !== undefined && slug !== options.folderName) {
      report.error(
        'manifest.slug.folder_mismatch',
        `\`slug\` is "${slug}" but the folder is named "${options.folderName}". They must match.`,
        MANIFEST_FILE
      )
    }
  }

  if (doc.router_trigger_prompt !== undefined && doc.router_trigger_prompt !== null) {
    checkString(report, doc.router_trigger_prompt, 'router_trigger_prompt', 2000, { required: false })
  }
  if (doc.status_refresh_command !== undefined && doc.status_refresh_command !== null) {
    checkString(report, doc.status_refresh_command, 'status_refresh_command', 1024, { required: false })
  }
  if (doc.kit_version !== undefined && doc.kit_version !== null && typeof doc.kit_version !== 'string') {
    report.error('manifest.kit_version.type', '`kit_version` must be a string or null.', MANIFEST_FILE)
  }
  if (doc.features !== undefined) {
    if (!isRecord(doc.features)) {
      report.error('manifest.features.type', '`features` must be an object.', MANIFEST_FILE)
    } else {
      for (const [key, value] of Object.entries(doc.features)) {
        if (value !== undefined && typeof value !== 'boolean') {
          report.warn(
            'manifest.features.type',
            `\`features.${key}\` should be a boolean.`,
            MANIFEST_FILE
          )
        }
      }
    }
  }

  checkPrompts(report, doc)
  checkExamplePrompts(report, doc)
  checkRuntime(report, doc)
  checkCredentials(report, doc)
  checkSchedules(report, doc)
  checkHandovers(report, doc, options.agentDir)
  checkCatalogSkills(report, doc)
  checkMarketplaceSkills(report, doc)
  checkMarketplacePlugins(report, doc)
  checkMcpServers(report, doc)
  checkPublications(report, doc, options.agentDir)

  return report.toReport()
}

/** One command from `docs/CLI_COMMANDS.yaml`. */
export interface CatalogCommand {
  name: string
  description: string
  /** As written in the catalog: cloud-first, e.g. `python scripts/x.py`. */
  command: string
}

export interface CommandCatalog {
  /** Commands read exactly as written. Safe to localize and execute. */
  commands: CatalogCommand[]
  /**
   * Entries dropped because the reader is known to mis-read a line inside them.
   * A command that parses to something *shorter* runs a different program, so
   * these are refused rather than corrected.
   */
  unreadable: { name: string | null; line: number; message: string }[]
}

/**
 * Line span of each `- ` entry in a top-level sequence, so a parser issue can be
 * blamed on the entry it falls inside. The catalog is a flat list of maps, which
 * makes this exact rather than a guess.
 */
function sequenceEntrySpans(text: string, key: string): { start: number; end: number }[] {
  const lines = text.split(/\r?\n/)
  const spans: { start: number; end: number }[] = []
  let inKey = false
  let itemIndent = -1
  lines.forEach((raw, index) => {
    const line = index + 1
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) return
    const indent = raw.length - raw.trimStart().length
    if (!inKey) {
      if (indent === 0 && trimmed.startsWith(`${key}:`)) inKey = true
      return
    }
    if (trimmed.startsWith('- ') && (itemIndent === -1 || indent === itemIndent)) {
      itemIndent = indent
      spans.push({ start: line, end: line })
      return
    }
    if (indent <= itemIndent && !trimmed.startsWith('-')) {
      inKey = false
      return
    }
    if (spans.length > 0) spans[spans.length - 1].end = line
  })
  return spans
}

/**
 * Read `docs/CLI_COMMANDS.yaml`. Returns an empty catalog when the file is
 * absent or holds nothing usable — the command rung is optional.
 *
 * Anything the YAML reader flags as outside its subset takes its whole entry
 * with it: these strings are executed later, and a silently truncated command
 * is a *different* command, not a cosmetic defect.
 */
export function readCommandCatalog(agentDir: string, relPath = 'docs/CLI_COMMANDS.yaml'): CommandCatalog {
  let text: string
  try {
    text = readFileSync(join(agentDir, relPath), 'utf8')
  } catch {
    return { commands: [], unreadable: [] }
  }
  const { data, issues } = parseWithIssues(text)
  const raw = data.commands
  if (!Array.isArray(raw)) {
    return {
      commands: [],
      unreadable: issues.map((i) => ({ name: null, line: i.line, message: i.message }))
    }
  }

  const spans = sequenceEntrySpans(text, 'commands')
  const commands: CatalogCommand[] = []
  const unreadable: CommandCatalog['unreadable'] = []

  ;(raw as MiniYamlValue[]).forEach((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return
    const entry = item as Record<string, MiniYamlValue>
    if (typeof entry.name !== 'string' || typeof entry.command !== 'string') return
    const span = spans[index]
    const touching = span
      ? issues.filter((i) => i.line >= span.start && i.line <= span.end)
      : []
    if (touching.length > 0) {
      for (const issue of touching) {
        unreadable.push({ name: entry.name, line: issue.line, message: issue.message })
      }
      return
    }
    commands.push({
      name: entry.name,
      description: typeof entry.description === 'string' ? entry.description : '',
      command: entry.command
    })
  })

  // An issue outside every entry still means the file is not read as written.
  const claimed = new Set(unreadable.map((u) => u.line))
  for (const issue of issues) {
    if (!claimed.has(issue.line) && !spans.some((s) => issue.line >= s.start && issue.line <= s.end)) {
      unreadable.push({ name: null, line: issue.line, message: issue.message })
    }
  }
  return { commands, unreadable }
}

/** Directories a validator never needs to walk into, whatever they contain. */
const UNWALKED_DIRS = new Set(['app-data', 'node_modules', '__pycache__', 'venv', 'dist', 'build', SECURE_AGENTS_DIR])

function listFilesRecursively(dir: string, relBase = '', includeDotfiles = false): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    // Dotfiles are skipped unless asked for: only the secret check wants them
    // (every dotenv shape — `.env`, `.env.<suffix>` — is a dotfile). Dot
    // directories (`.git`, `.venv`, `.claude`) are never walked.
    if (UNWALKED_DIRS.has(entry.name)) continue
    if (entry.name.startsWith('.') && (entry.isDirectory() || !includeDotfiles)) continue
    const rel = relBase === '' ? entry.name : `${relBase}/${entry.name}`
    if (entry.isDirectory()) out.push(...listFilesRecursively(join(dir, entry.name), rel, includeDotfiles))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

/**
 * The `.gitignore` files that can cover a file inside an agent folder, and how
 * an agent-relative path looks from each one. Ordered outermost first, so the
 * deepest file wins the way git resolves it.
 *
 * **Scope matters and is easy to get wrong.** `credentials/.gitignore` governs
 * `credentials/` and nothing else: a `credentials.json` at the *agent root* is
 * not covered by the `credentials.json` line inside it. Reading every ignore
 * file into one flat set — which this did before — reports such a file as safe
 * when it is committable. That is a false negative in a secret check, so paths
 * are re-based per source and a source that cannot see the file is skipped.
 */
const IGNORE_SOURCES: { file: string; pathFrom: (rel: string, agentDir: string) => string | null }[] = [
  {
    file: '../../.gitignore',
    pathFrom: (rel, agentDir) => `${basename(join(agentDir, '..'))}/${basename(agentDir)}/${rel}`
  },
  { file: '../.gitignore', pathFrom: (rel, agentDir) => `${basename(agentDir)}/${rel}` },
  { file: '.gitignore', pathFrom: (rel) => rel },
  {
    file: 'credentials/.gitignore',
    pathFrom: (rel) => (rel.startsWith('credentials/') ? rel.slice('credentials/'.length) : null)
  }
]

/**
 * Match one `.gitignore` pattern against a path relative to the directory that
 * ignore file sits in. Covers the subset git users actually write here: a
 * pattern containing a slash is anchored to that directory; one without matches
 * any path segment at any depth; a trailing slash restricts it to directories.
 * Character classes and `**` inside a segment are left to `matchesPattern`.
 */
function ignorePatternMatches(pattern: string, path: string): boolean {
  const isDirOnly = pattern.endsWith('/')
  const trimmed = pattern.replace(/\/+$/, '')
  // Anchoring is decided from the pattern *as written*: git anchors on a leading
  // slash as well as an interior one. Deciding it after stripping the leading
  // slash makes `/credentials.json` unanchored, so it would report a nested
  // `scripts/credentials.json` as ignored when git would happily commit it — a
  // false negative in a secret check, which is the direction that leaks.
  const anchored = trimmed.includes('/')
  const body = trimmed.replace(/^\//, '')
  if (body === '') return false
  if (anchored) {
    return matchesPattern(isDirOnly ? `${body}/` : body, path)
  }
  const segments = path.split('/')
  // An unanchored pattern matches a file name, or a directory anywhere above it.
  const candidates = isDirOnly ? segments.slice(0, -1) : segments
  return candidates.some((segment) => matchesPattern(body, segment))
}

/**
 * Whether git would ignore an agent-relative path, decided from the ignore
 * files rather than by shelling out to git (the folder may not be a repository
 * at all, and a validator must not depend on one). Last match wins, deepest
 * ignore file last, negations honoured.
 */
export function isIgnoredPath(agentDir: string, rel: string): boolean {
  let ignored = false
  for (const source of IGNORE_SOURCES) {
    const path = source.pathFrom(rel, agentDir)
    if (path === null) continue
    let text: string
    try {
      text = readFileSync(join(agentDir, source.file), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      const rule = line.trim()
      if (rule === '' || rule.startsWith('#')) continue
      const negated = rule.startsWith('!')
      const pattern = negated ? rule.slice(1) : rule
      if (ignorePatternMatches(pattern, path)) ignored = !negated
    }
  }
  return ignored
}

/** `secret_files`' dotenv rule, as core's contract (1.5.0) states it. */
const DOTENV_EXCEPTIONS = ['.example', '.sample', '.template']

/**
 * Files that can hold a credential *value*. This rule has copies that must not
 * drift, and all but this one come from core's contract (`make kit-sync`):
 * `secret_files` and `cloud_import_excludes` in `layout.json` (what never
 * travels), `templates/agent/gitignore` (what an agent never commits) and
 * `templates/root/gitignore` (the workshop-wide net). `contractBundle.test.ts`
 * checks this function against the bundled copies. `credentials.json` in
 * particular is what the platform injects at the agent root and what
 * `scripts/cinna_credentials.py` reads in the cloud, so a folder that has ever
 * run there can carry live values home.
 *
 * The dotenv half mirrors `secret_files` so the check holds without a layout;
 * with one, the contract's own rules are applied as well.
 */
export function isSecretFile(rel: string, layout?: LayoutView): boolean {
  const name = basename(rel)
  if (name === 'credentials.json' || name.endsWith('.pem') || name.endsWith('.key') || name.endsWith('.p12')) {
    return true
  }
  const dotenv = name === '.env' || name.startsWith('.env.') || name.endsWith('.env')
  if (dotenv && !DOTENV_EXCEPTIONS.some((suffix) => name.endsWith(suffix))) return true
  return layout?.isSecretFile(rel) ?? false
}

/**
 * The secret shapes the agent `.gitignore` template has always covered
 * (`credentials.json`, `.env`, `*.env`, `*.pem`, `*.key`, `*.p12`). An
 * uncovered one of these is an ERROR — the folder was scaffolded ignoring it,
 * so someone removed the rule.
 *
 * `.env.<suffix>` is not among them: templates before contract 1.5.0 did not
 * ignore it, so an agent scaffolded then, with a `.env.local` beside it, would
 * turn `invalid` over its own template's gap and drop out of the engine. That
 * shape is a WARNING that names the rule to add; export withholds it either way.
 */
function isTemplateCoveredSecret(rel: string): boolean {
  const name = basename(rel)
  return (
    name === 'credentials.json' ||
    (name.endsWith('.env') && !name.endsWith('.env.example')) ||
    name.endsWith('.pem') ||
    name.endsWith('.key') ||
    name.endsWith('.p12')
  )
}

function checkSecrets(report: Report, agentDir: string, layout?: LayoutView): void {
  const secretFiles = listFilesRecursively(agentDir, '', true).filter((rel) => isSecretFile(rel, layout))
  if (secretFiles.length === 0) return

  for (const rel of secretFiles) {
    if (!isIgnoredPath(agentDir, rel)) {
      if (isTemplateCoveredSecret(rel)) {
        report.error(
          'secrets.not_ignored',
          `${rel} can hold credential values and no .gitignore rule covers it. Add it to the agent's .gitignore before committing anything.`,
          rel
        )
      } else {
        // Beyond `.env.<suffix>`, only a shape a newer contract's
        // `secret_files` adds lands here — equally not the folder's fault.
        const rule = basename(rel).startsWith('.env.') ? '`.env.*`' : 'it'
        report.warn(
          'secrets.not_ignored',
          `${rel} can hold credential values and no .gitignore rule covers it. Add ${rule} to the agent's .gitignore before committing anything.`,
          rel
        )
      }
    }
    if (layout && !layout.isExcludedFromExport(rel)) {
      report.error(
        'secrets.exported',
        `${rel} can hold credential values and would travel to the cloud. The contract's exclude list must drop it.`,
        rel
      )
    }
  }
}

function checkFiles(
  report: Report,
  agentDir: string,
  manifest: CinnaAgentManifest,
  options: ValidateOptions
): void {
  // 1. Prompt files the manifest points at must exist and say something.
  const prompts = isRecord(manifest.prompts) ? manifest.prompts : {}
  for (const [key, value] of Object.entries(prompts)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const abs = join(agentDir, value)
    if (!existsSync(abs)) {
      report.error(
        'files.prompt_missing',
        `\`prompts.${key}\` points at ${value}, which does not exist.`,
        value
      )
      continue
    }
    try {
      if (readFileSync(abs, 'utf8').trim() === '') {
        report.warn('files.prompt_empty', `${value} is empty.`, value)
      }
    } catch (err) {
      report.error('files.prompt_unreadable', `${value} could not be read.`, value)
      logger.warn('prompt file unreadable', { agentDir, value, error: err })
    }
  }

  // 2. Every catalogued command must be readable, named as a /run: name, and
  //    unique. Since contract 1.18.0 there is no Makefile mirror: commands run
  //    through layout.json `local_command_runner`, and a legacy Makefile is
  //    neither read nor reported.
  const catalogPath = options.layout?.layout.agent.command_catalog ?? 'docs/CLI_COMMANDS.yaml'
  const { commands, unreadable } = readCommandCatalog(agentDir, catalogPath)
  for (const entry of unreadable) {
    // An ERROR, not a warning: a host would otherwise offer a /run: button that
    // executes a command this app read differently from what is written.
    report.error(
      'commands.unparseable',
      entry.name === null
        ? `${catalogPath} line ${entry.line}: ${entry.message}`
        : `Command "${entry.name}" cannot be read as written and will not be offered. ${catalogPath} line ${entry.line}: ${entry.message}`,
      catalogPath
    )
  }
  const names = new Set<string>()
  if (commands.length > 0) {
    for (const command of commands) {
      if (!COMMAND_NAME_PATTERN.test(command.name)) {
        report.error(
          'commands.name_invalid',
          `Command "${command.name}" is not a usable /run: name.`,
          catalogPath
        )
      }
      if (names.has(command.name)) {
        report.error('commands.duplicate', `Two commands are both named "${command.name}".`, catalogPath)
      }
      names.add(command.name)
    }
  }

  // 3. `/run:<name>` in status_refresh_command must resolve to one of them.
  const refresh = manifest.status_refresh_command
  if (typeof refresh === 'string' && refresh.trim() !== '') {
    const reference = RUN_REFERENCE_PATTERN.exec(refresh.trim())
    if (reference && !names.has(reference[1])) {
      report.error(
        'commands.run_reference_unresolved',
        `\`status_refresh_command\` refers to /run:${reference[1]}, which is not in ${catalogPath}.`,
        MANIFEST_FILE
      )
    }
  }

  // 4. Every script is catalogued, or the agent tells users to run what is gone.
  const scripts = listFilesRecursively(join(agentDir, 'scripts')).filter((rel) =>
    // `cinna_repos.py` may have been put there by Cinna (an agent made before it existed), not by the author.
    rel.endsWith('.py') && basename(rel) !== '__init__.py' && rel !== 'cinna_repos.py'
  )
  if (scripts.length > 0) {
    let catalog: string | null = null
    try {
      catalog = readFileSync(join(agentDir, 'scripts/README.md'), 'utf8')
    } catch {
      catalog = null
    }
    if (catalog === null) {
      report.warn(
        'scripts.catalog_missing',
        'scripts/ has scripts but no scripts/README.md cataloguing them.',
        'scripts/README.md'
      )
    } else {
      for (const rel of scripts) {
        if (!catalog.includes(basename(rel))) {
          report.warn(
            'scripts.uncatalogued',
            `scripts/${rel} is not mentioned in scripts/README.md.`,
            `scripts/${rel}`
          )
        }
      }
    }
  }

  // 5. STATUS.md, when the agent writes one, must be readable as frontmatter.
  const statusPath = options.layout?.layout.agent.status_file ?? 'app-data/storage/STATUS.md'
  const statusAbs = join(agentDir, statusPath)
  if (existsSync(statusAbs)) {
    let frontmatter: ReturnType<typeof parseFrontmatter> = null
    try {
      frontmatter = parseFrontmatter(readFileSync(statusAbs, 'utf8'))
    } catch {
      frontmatter = null
    }
    if (!frontmatter) {
      report.warn(
        'status.frontmatter_missing',
        `${statusPath} has no YAML frontmatter, so no host can read a status from it.`,
        statusPath
      )
    } else if (typeof frontmatter.data.status !== 'string') {
      report.warn('status.field_missing', `${statusPath} has no \`status\` field.`, statusPath)
    }
  }

  // 6. Nothing secret is exposed.
  checkSecrets(report, agentDir, options.layout)

  // 7. Informational: this folder predates the contract in use.
  if (
    typeof manifest.contract_version === 'string' &&
    options.contractVersion !== undefined &&
    compareVersionStrings(manifest.contract_version, options.contractVersion) < 0
  ) {
    report.info(
      'contract.older',
      `This agent was scaffolded against contract ${manifest.contract_version}; the app is on ${options.contractVersion}. That is information, not a defect.`,
      MANIFEST_FILE
    )
  }
}

export { isSkillFinding }

/**
 * `skills/<name>/SKILL.md` by the platform's rules, then the budget, then the
 * catalog and marketplace pins against authored and platform skills — `kit.py`'s
 * `_validate_skills`, read from the same scan the Addons tab and the engines
 * use ({@link scanAgentSkillDetails}) so the three cannot disagree. A skill's
 * error is an error under `skills.<core issue code>`; the body over 64 KB and
 * a `version` the platform would not keep are warnings. The scanner's
 * `secrets`, `links` and `shadowed` warnings are the Addons tab's: `kit.py`
 * does not report them (credential-looking files are {@link checkSecrets}' anyway).
 */
function checkSkills(report: Report, agentDir: string, manifest: CinnaAgentManifest): void {
  const entries = scanAgentSkillDetails(agentDir)
  for (const { skill, versionProblem } of entries) {
    const folder = `skills/${skill.name}`
    for (const issue of skill.issues) {
      if (issue.code === 'not_a_directory') {
        report.error('skills.not_a_directory', `${folder}: only folders directly under skills/ are read as skills.`, folder)
      } else if (issue.code === 'budget') {
        report.error(
          'skills.budget',
          `${folder}: excluded — the agent is over its skill budget (50 skills, 16 MB across skills/).`,
          folder
        )
      } else if (issue.code === 'oversized') {
        report.warn(
          'skills.oversized',
          `${skill.path}: the body is larger than 64 KB — move long material into references/.`,
          skill.path
        )
      } else if (issue.severity === 'error') {
        report.error(`skills.${issue.code}`, `${folder}/${SKILL_FILE}: ${issue.message}`, `${folder}/${SKILL_FILE}`)
      }
    }
    if (versionProblem !== null) report.warn('skills.version', `${skill.path}: ${versionProblem}`, skill.path)
  }

  const authored = new Set(entries.map((entry) => entry.skill.name))
  for (const [index, clashes] of catalogPinClashes(manifest.catalog_skills, authored)) {
    const name = (manifest.catalog_skills as Record<string, unknown>[])[index].name as string
    // `duplicate` is checkCatalogSkills' finding; the folder adds the other two.
    if (clashes.includes('authored')) {
      report.error(
        'manifest.catalog_skills.name.authored_clash',
        `\`catalog_skills[${index}]\` is the catalog skill \`${name}\`, and skills/${name}/ is a skill of the same name written here. Remove the pin or rename the folder — a catalog skill never lives under skills/.`,
        MANIFEST_FILE
      )
    } else if (clashes.includes('platform')) {
      report.error(
        'manifest.catalog_skills.name.platform_clash',
        `\`catalog_skills[${index}]\` is named \`${name}\`, which is a skill the platform provides.`,
        MANIFEST_FILE
      )
    }
  }
  for (const [index, clashes] of marketplacePinClashes(manifest.marketplace_skills, new Set(), authored)) {
    const name = (manifest.marketplace_skills as Record<string, unknown>[])[index].name as string
    // `duplicate` and `catalog` are checkMarketplaceSkills' findings; the folder adds the other two.
    if (clashes.includes('authored')) {
      report.error(
        'manifest.marketplace_skills.name.authored_clash',
        `\`marketplace_skills[${index}]\` is the marketplace skill \`${name}\`, and skills/${name}/ is a skill of the same name written here. Remove the pin or rename the folder — a marketplace skill never lives under skills/.`,
        MANIFEST_FILE
      )
    } else if (clashes.includes('platform')) {
      report.error(
        'manifest.marketplace_skills.name.platform_clash',
        `\`marketplace_skills[${index}]\` is named \`${name}\`, which is a skill the platform provides.`,
        MANIFEST_FILE
      )
    }
  }
}

function merge(into: Report, from: ValidationReport): void {
  into.errors.push(...from.errors)
  into.warnings.push(...from.warnings)
  into.infos.push(...from.infos)
}

/**
 * Validate an agent folder: the manifest, then everything about it that only
 * the folder can answer.
 *
 * @param agentDir absolute path of the agent folder
 */
export function validateAgentFolder(
  agentDir: string,
  options: ValidateFolderOptions
): ValidationReport {
  const report = new Report()
  try {
    const folderName = options.folderName ?? basename(agentDir)

    let manifest: CinnaAgentManifest
    try {
      manifest = readWithStamp(join(agentDir, MANIFEST_FILE)).manifest
    } catch (err) {
      if (err instanceof KitError) {
        report.error(`manifest.${err.code}`, err.message, MANIFEST_FILE)
      } else {
        logger.error('unexpected failure reading a manifest', { agentDir, error: err })
        report.error(
          'manifest.unreadable',
          `${MANIFEST_FILE} could not be read.`,
          MANIFEST_FILE
        )
      }
      return report.toReport()
    }

    merge(report, validateManifest(manifest, { ...options, folderName, agentDir }))
    checkFiles(report, agentDir, manifest, options)
    checkSkills(report, agentDir, manifest)
  } catch (err) {
    // A validator that throws takes the scanner with it. Report and move on.
    logger.error('validation failed unexpectedly', { agentDir, error: err })
    report.error(
      'validator.failed',
      'This folder could not be validated.',
      undefined
    )
  }
  return report.toReport()
}

/** True when nothing blocks running or publishing this agent. */
export function isValid(report: ValidationReport): boolean {
  return report.errors.length === 0
}
