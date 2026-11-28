import { getRawSqlite } from './client'

/**
 * Credentials Lock, Phase 2: the install's lock key pair (L13) and the key the record
 * fingerprints are keyed with, as raw `app_settings` rows. Neither key is an
 * `AppSettingsSchema` setting, so `appSettingsRepo.getAll` (what Settings reads) never
 * returns them, and nothing here reaches the renderer.
 *
 * - `credentialsLock.key`: `{v:1, publicKey, wrapped, seKeyId, flavor, createdAt}`. The public
 *   half in the clear; the private half wrapped by the vault helper's Secure Enclave key, with
 *   the helper flavor and SE key id that wrapped it, so another build's key is told apart
 *   without a prompt.
 * - `credentialsLock.fingerprintKey`: 32 random bytes encrypted by the keystore, base64.
 */
export interface CredentialsLockKeyRecord {
  v: 1
  /** X9.63 uncompressed P-256 point, base64. */
  publicKey: string
  /** The private half wrapped by the SE key (ECIES, 124 bytes), base64. */
  wrapped: string
  seKeyId: string
  flavor: string
  createdAt: number
}

const KEY_ROW = 'credentialsLock.key'
const FINGERPRINT_ROW = 'credentialsLock.fingerprintKey'

function read(key: string): string | null {
  const row = getRawSqlite().prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
  return row ? row.value : null
}
function write(key: string, value: string): void {
  getRawSqlite().prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, unixepoch())
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, value)
}

function isRecord(value: unknown): value is CredentialsLockKeyRecord {
  const r = value as Partial<CredentialsLockKeyRecord> | null
  return !!r && r.v === 1 && typeof r.publicKey === 'string' && typeof r.wrapped === 'string' && typeof r.seKeyId === 'string' &&
    typeof r.flavor === 'string' && typeof r.createdAt === 'number'
}

export const credentialsLockKeyRepo = {
  /** The stored key pair, or null (none yet, or a row this build cannot read). */
  get(): CredentialsLockKeyRecord | null {
    const text = read(KEY_ROW)
    if (!text) return null
    try { const parsed: unknown = JSON.parse(text); return isRecord(parsed) ? parsed : null } catch { return null }
  },
  put(record: CredentialsLockKeyRecord): void { write(KEY_ROW, JSON.stringify(record)) },
  /** The keystore-encrypted fingerprint key (base64), or null. */
  fingerprintKey(): string | null { return read(FINGERPRINT_ROW) },
  /** Stores `encrypted` unless a key is there already; answers the one stored (the first writer wins). */
  putFingerprintKeyIfAbsent(encrypted: string): string {
    getRawSqlite().prepare('INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, unixepoch())').run(FINGERPRINT_ROW, encrypted)
    return read(FINGERPRINT_ROW) ?? encrypted
  }
}
