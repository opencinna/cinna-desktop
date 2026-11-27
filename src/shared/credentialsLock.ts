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
  /** A kit agent whose credential helper predates the broker (< 1.29.0): it cannot run locked. */
  helperOutdated: boolean
}

export type CredentialsLockErrorCode =
  | 'denied'
  | 'vault_agent'
  | 'helper_outdated'
  | 'not_found'
  | 'invalid_input'
  | 'not_enabled'
  | 'prompt_open'

export type CredentialsLockResult = { ok: true } | { ok: false; code: CredentialsLockErrorCode; message?: string }

/** Pushed (`{ agentId }`) on every change of an agent's lock state or pending reads. */
export const CREDENTIALS_LOCK_CHANGED = 'credentials-lock:changed'
export interface CredentialsLockChangedEvent { agentId: string }

/** The kit helper version that first reads the broker (contract 1.29.0). */
export const CREDENTIALS_LOCK_MIN_HELPER_VERSION = '1.29.0'
