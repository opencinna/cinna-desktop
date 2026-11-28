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
  /** A kit agent whose credential helper predates the broker floor (< 1.29.1): it cannot run locked. */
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

export type CredentialsLockResult = { ok: true } | { ok: false; code: CredentialsLockErrorCode; message?: string }

/**
 * Why something in `credentials/` stays outside the lock. R2-D2 adds `'too_large' | 'symlink' |
 * 'helper_outdated'` for files.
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

/** One thing outside the lock: a `.env` name (R2-D2 adds files). Never a value. */
export interface CredentialsOutsideItem {
  name: string
  where: 'env'
  reason: CredentialsOutsideReason
  /** The declared slot the name falls under: set for every reason but `undeclared`. */
  slot?: string
  /** For `unknown_field`: the names under the slot's prefix its type cannot keep. */
  unknownFields?: string[]
}

/** What one automatic protection moved under the lock: the `.env` names, never a value. */
export interface CredentialsProtectedNotice { id: string; names: string[]; at: number }

/**
 * One credential the lock keeps for an agent (the Security tab's Protected values): a local
 * record attached to the agent. Cloud records are managed on the server and are not listed.
 * Never a value: `fields` are the type's field names, for the Replace form.
 */
export interface ProtectedCredentialDto {
  /** The attachment ref (the local record's id), as `replace` / `reveal` / `remove` take it. */
  ref: string
  kind: 'value' // R2-D2: | 'file'
  /** The declared slot the record serves, or null when none matches it. */
  slot: string | null
  /** The record's name. */
  name: string
  type: string
  /** The record's Service URI (not secret), or null. */
  serviceUri: string | null
  /** When its values were last protected or replaced (epoch ms). */
  protectedAt: number
  /** Every field the type keeps. */
  fields: string[]
  /** The fields among them that are secret (mask them in a form). */
  secretFields: string[]
}

export type CredentialsProtectedResult =
  | { ok: true; rows: ProtectedCredentialDto[] }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** Reveal: the record's fields as text, after a presence check. The only path a value reaches a window. */
export type CredentialsRevealResult =
  | { ok: true; values: Record<string, string> }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** What turning the lock on would move into Cinna, for its confirmation (P3). R2-D2 adds `files`. */
export type CredentialsLockOnPreviewResult =
  | { ok: true; values: { names: string[] } }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** Pushed (`{ agentId }`) on every change of an agent's lock state or pending reads. */
export const CREDENTIALS_LOCK_CHANGED = 'credentials-lock:changed'
export interface CredentialsLockChangedEvent { agentId: string }

/**
 * The oldest kit helper a locked agent may run (contract 1.29.1). 1.29.0 first read the broker, but
 * it recreated the scratch directory after a lock, so it could write a key file once locked.
 */
export const CREDENTIALS_LOCK_MIN_HELPER_VERSION = '1.29.1'
