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
   * A kit agent's `credentials/.env`, which the user writes and the lock does not cover:
   * how many names it assigns a non-empty value (the last assignment of a name decides,
   * as the kit reader reads it). 0 with the lock off, for a bare agent, or with no file.
   * `importable`: at least one declared slot can be imported from them (Import… is offered).
   */
  envValues: { count: number; importable: boolean }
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
  | 'env_changed'
  | 'nothing_to_import'
  | 'turn_in_progress'
  | 'import_failed'

export type CredentialsLockResult = { ok: true } | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** Why a name in `.env` stays in the file. */
export type CredentialsEnvUnmappedReason =
  /** Under no declared slot's prefix. */
  | 'no_slot'
  /** Its slot's type has no local record (an OAuth type, say). */
  | 'unsupported_type'
  /**
   * Its slot reads a name under its prefix that its type cannot keep (`unknownFields`), so the
   * slot is not imported: the kit would stop reading those names once a record covers it.
   */
  | 'unknown_field'
  /** Its slot's values would make an incomplete record, which delivers nothing. */
  | 'incomplete'
  /** Its slot already has a credential attached in Cinna: no second record is made. */
  | 'already_attached'

/** What Import… would do: never a value, only names. */
export interface CredentialsEnvImportPlanDto {
  /** Each becomes one encrypted local credential attached to the agent. */
  slots: { name: string; type: string; envNames: string[] }[]
  /** Names that stay in the file with their values. */
  unmapped: { name: string; reason: CredentialsEnvUnmappedReason; slot?: string; unknownFields?: string[] }[]
  /**
   * Handed back to import: main keeps, behind it, the file's stamp when this plan was read,
   * so the import refuses a file that changed since the dialog showed it.
   */
  token: string
}

export type CredentialsEnvImportPlanResult =
  | { ok: true; plan: CredentialsEnvImportPlanDto }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

export type CredentialsEnvImportResult =
  | { ok: true; imported: number }
  | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** Pushed (`{ agentId }`) on every change of an agent's lock state or pending reads. */
export const CREDENTIALS_LOCK_CHANGED = 'credentials-lock:changed'
export interface CredentialsLockChangedEvent { agentId: string }

/**
 * The oldest kit helper a locked agent may run (contract 1.29.1). 1.29.0 first read the broker, but
 * it recreated the scratch directory after a lock, so it could write a key file once locked.
 */
export const CREDENTIALS_LOCK_MIN_HELPER_VERSION = '1.29.1'
