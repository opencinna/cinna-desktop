import type { ServiceCredentialAttachmentState } from './serviceCredentials'
import type { HelperFlavor } from './vault/protocol'
/**
 * Credentials Lock: a per-agent setting under which a folder agent's credentials are
 * never written to disk. Scripts read them from Cinna's loopback broker, and the first
 * read in each unlock window needs the user's presence. Pure contracts: no runtime
 * imports from main.
 */

/** Lock after: 30 seconds, 5 minutes (the default), or 0 = until Cinna quits. */
export const CREDENTIALS_LOCK_AFTER_MS = [30_000, 300_000, 0] as const
export type CredentialsLockAfterMs = (typeof CREDENTIALS_LOCK_AFTER_MS)[number]
export const DEFAULT_CREDENTIALS_LOCK_AFTER_MS: CredentialsLockAfterMs = 300_000

/** The setting as Desktop State keeps it; present means on. */
export interface CredentialsLockSetting { lockAfterMs: CredentialsLockAfterMs }

export function isCredentialsLockAfterMs(value: unknown): value is CredentialsLockAfterMs {
  return typeof value === 'number' && (CREDENTIALS_LOCK_AFTER_MS as readonly number[]).includes(value)
}

/** How long a window lasts, for comparing two settings: 0 (until Cinna quits) is the longest. */
export function credentialsLockWindowRank(lockAfterMs: CredentialsLockAfterMs): number {
  return lockAfterMs === 0 ? Number.POSITIVE_INFINITY : lockAfterMs
}

/** How an unlock is confirmed: the system's own prompt (Touch ID or password), or a dialog in Cinna. */
export type CredentialsLockMethod = 'system' | 'in-app'

/**
 * Phase 2, sealed storage (Apple silicon, macOS 15+, through the vault helper): `on` — records
 * only locked agents use are sealed to this install's lock key, which the Secure Enclave keeps;
 * `unavailable` — the lock is a policy Cinna enforces (Phase 1), nothing is sealed;
 * `other-build` — a lock key is stored that this build cannot open (another build or Mac, a
 * restored backup): nothing new is sealed, and sealed local records must be entered again;
 * `temporarily-unavailable` — a lock key is stored but the vault helper is not answering now:
 * nothing is dropped, sealed records wait, and it is asked again shortly.
 */
export type CredentialsLockSealing = 'on' | 'unavailable' | 'other-build' | 'temporarily-unavailable'

export interface CredentialsLockStatusDto {
  enabled: boolean
  /** The setting's window; the default when the lock is off. */
  lockAfterMs: CredentialsLockAfterMs
  state: 'locked' | 'unlocked'
  /** When an unlocked agent locks again (epoch ms); null while locked or with Until Cinna quits. */
  until: number | null
  method: CredentialsLockMethod
  /** Reads waiting for the user right now: the credentials they asked for, and since when. */
  pending: { credentialNames: string[]; since: number } | null
  /** A kit agent whose credential helper predates the broker floor (< 1.35.1): it cannot run locked. */
  helperOutdated: boolean
  /**
   * What is in a kit agent's `credentials/` and stays outside the lock, computed from the
   * files as they are now: names only, never a value. `[]` with the lock off or for a bare agent.
   * What can be protected is not listed: auto-protection moves it within a few seconds.
   */
  outside: CredentialsOutsideItem[]
  /**
   * The last automatic protection of this agent in this app session (kept in main memory,
   * names only) until dismissed (`credentials-lock:dismiss-protected` with its `id`); null when none.
   */
  protectedNotice: CredentialsProtectedNotice | null
  /** Phase 2 for this install ({@link CredentialsLockSealing}); `unavailable` with the lock off. */
  sealing: CredentialsLockSealing
  /**
   * The lock key was made in this app session (the lock was first turned on with sealing):
   * the section says once that sealed local records do not move to another Mac.
   */
  sealingNew: boolean
  /**
   * `other-build` only: the build whose lock key sealed this profile's protected values, by its
   * helper flavor; null in every other state, or when it cannot be told (unknown, or this build's own flavor).
   */
  sealedBy: HelperFlavor | null
}

export type CredentialsLockErrorCode =
  | 'denied'
  | 'vault_agent'
  | 'helper_outdated'
  | 'not_found'
  | 'invalid_input'
  | 'not_enabled'
  | 'prompt_open'
  | 'turn_in_progress'
  /** A protection, Replace or Remove could not be completed (main's sentence, never a value). */
  | 'import_failed'
  /** Replace on a sealed record while its key is not in memory, without every field given. */
  | 'record_sealed'
  /** A file dialog (Replace…, Save a copy…) was closed without a choice. */
  | 'cancelled'
  /** This host has no file dialogs (the plain-Node hub). */
  | 'not_supported'
  /** Replace… for a file: the chosen file is over 1 MiB. */
  | 'file_too_large'
  /** Replace… for a file: the chosen file is empty, a link, not a regular file, or could not be read. */
  | 'invalid_file_content'
  /** Replace… for a file: the record's filename is not one a secret file may have. */
  | 'invalid_filename'
  /** Replace… for a file: an agent attaching it would go over 10 MiB of secret files. */
  | 'file_credentials_total_too_large'

export type CredentialsLockResult = { ok: true } | { ok: false; code: CredentialsLockErrorCode; message?: string }

/**
 * Why something in `credentials/` stays outside the lock. The first six are for `.env` names
 * (`protect_failed` for files too); `too_large`, `symlink`, `helper_outdated`, `total_too_large`
 * and `invalid_filename` are for files (`where: 'file'`).
 */
export type CredentialsOutsideReason =
  /** Under no declared slot's prefix: no reader could serve it, so it is not moved (P1). */
  | 'undeclared'
  /**
   * Its slot reads a name under its prefix that its type cannot keep (`unknownFields`), so the
   * slot is not moved: the kit would stop reading those names once a record covers it.
   */
  | 'unknown_field'
  /** Its slot's values would make an incomplete record, which delivers nothing. */
  | 'incomplete'
  /** Its slot's type has no local record (an OAuth type, say). */
  | 'unsupported_type'
  /** Its slot already has a credential attached in Cinna, which the broker serves instead. */
  | 'already_attached'
  /**
   * Its slot could have been protected, but the last try failed (the credentials folder was
   * refused, the keychain was unavailable, …): the value stays in the file until a later scan succeeds.
   */
  | 'protect_failed'
  /** A file over 1 MiB (`SECRET_FILE_MAX_BYTES`): a secret file cannot be that large. */
  | 'too_large'
  /** A symbolic link: never followed, never protected. */
  | 'symlink'
  /** The kit credential helper predates 1.30.0 ({@link CREDENTIALS_FILE_MIN_HELPER_VERSION}): it cannot serve a file (P4). */
  | 'helper_outdated'
  /** Protecting it would take the agent's secret files over 10 MiB together. */
  | 'total_too_large'
  /** Its name is not one a secret file may have (letters, digits, `.`, `_`, `-`; at most 128). */
  | 'invalid_filename'

/** One thing outside the lock: a `.env` name or a file directly in `credentials/`. Never a value. */
export interface CredentialsOutsideItem {
  /** The `.env` name, or the file's name (`where: 'file'`). */
  name: string
  where: 'env' | 'file'
  reason: CredentialsOutsideReason
  /** The declared slot the name falls under: set for every `.env` reason but `undeclared`; never for a file. */
  slot?: string
  /** For `unknown_field`: the names under the slot's prefix its type cannot keep. */
  unknownFields?: string[]
}

/**
 * What one automatic protection moved under the lock, never a value: `names` are the `.env` names
 * and the filenames of every file it moved (a service-account JSON included); `files` are the
 * filenames among them kept as a Secret file (`file` type), which scripts read with
 * `credential_file_path("<filename>")`.
 */
export interface CredentialsProtectedNotice { id: string; names: string[]; files: string[]; at: number }

/** A protected Secret file's non-secret facts (Protected values row). */
export interface ProtectedFileInfo {
  filename: string
  size: number
  sha256: string
  mimeType: string | null
  /** The content is UTF-8 text without a NUL byte: Reveal shows it; otherwise Reveal gives size and SHA-256. */
  text: boolean
}

/**
 * One credential the lock keeps for an agent (the Security tab's Protected values): a local
 * record attached to the agent, or (`source: 'cloud'`) a cloud record attached from an account,
 * which is managed on the server: listed so the user sees everything the lock serves, with no
 * Replace, Reveal or Remove (main refuses each for a cloud ref). Never a value: `fields` are the
 * type's field names, for the Replace form.
 */
export interface ProtectedCredentialDto {
  /** The attachment ref (the local record's id, or a cloud record's id), as `replace` / `reveal` / `remove` take a local one. */
  ref: string
  /** `cloud`: attached from an account and managed on the server; only listed. */
  source: 'local' | 'cloud'
  /** `file`: a Secret file (Replace… is a file picker, Reveal shows text or size and SHA-256, Save a copy…). */
  kind: 'value' | 'file'
  /** The declared slot the record serves, or null when none matches it. */
  slot: string | null
  /** The record's name. */
  name: string
  type: string
  /** The record's Service URI (not secret), or null. */
  serviceUri: string | null
  /** An `api_token`'s declared fields' labels by flat field name (`params.<key>`); absent when it has none. */
  fieldLabels?: Record<string, string>
  /** When its values were last protected or replaced (epoch ms); null for a cloud record. */
  protectedAt: number | null
  /** Every field the type keeps. */
  fields: string[]
  /** The fields among them that are secret (mask them in a form). */
  secretFields: string[]
  /** Set exactly when `kind` is `file` (for a cloud file, from its last delivery). */
  file?: ProtectedFileInfo
  /**
   * Set exactly when `source` is `cloud`: whose record it is, for the row's ownership glyph and its
   * sentence, and its attachment state (`ready`, or why it is not delivered: expired, incomplete…).
   */
  cloud?: { account: string; relation: 'owned' | 'shared'; ownerEmail: string | null; state: ServiceCredentialAttachmentState }
}

export type CredentialsProtectedResult =
  | { ok: true; rows: ProtectedCredentialDto[] }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/**
 * Reveal, after a presence check: a value record's fields as text (`kind: 'values'`); a Secret
 * file's content when it is text (`kind: 'text'`); for a binary file only its size and SHA-256
 * (`kind: 'binary'`: the bytes never reach a window; Save a copy… writes them). The only path a
 * value reaches a window.
 */
export type CredentialsRevealResult =
  | { ok: true; kind: 'values'; values: Record<string, string> }
  | { ok: true; kind: 'text'; filename: string; text: string }
  | { ok: true; kind: 'binary'; filename: string; size: number; sha256: string }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/**
 * What turning the lock on would move into Cinna, for its confirmation (P3): the `.env` names and
 * the filenames of the files directly in `credentials/`.
 */
export type CredentialsLockOnPreviewResult =
  | { ok: true; values: { names: string[] }; files: { names: string[] } }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** Pushed (`{ agentId }`) on every change of an agent's lock state or pending reads. */
export const CREDENTIALS_LOCK_CHANGED = 'credentials-lock:changed'
export interface CredentialsLockChangedEvent { agentId: string }

/**
 * The oldest kit helper a locked agent may run: the first that reads the `CINNA_SLOTS_*` names.
 * An older one reads only `CINNA_CREDENTIALS_*`, which an engine may scrub, so it can miss the
 * broker and report a slot as missing instead of locked. (Contract 1.29.0 first read the broker;
 * 1.29.1 stopped it recreating the scratch directory after a lock.)
 */
export const CREDENTIALS_LOCK_MIN_HELPER_VERSION = '1.35.1'
/**
 * The oldest kit helper whose agent gets files in `credentials/` protected (contract 1.30.0, P4):
 * an older one has no `credential_file_path`, so a file moved into the lock could not be read.
 * Not raised to the lock floor: a locked read already needs 1.35.1, and unlocked the helper finds
 * the delivered file through `credentials/credentials.json` at its default path, not by an env
 * name the API Token scrub strips.
 */
export const CREDENTIALS_FILE_MIN_HELPER_VERSION = '1.30.0'
