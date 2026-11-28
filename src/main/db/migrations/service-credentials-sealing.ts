import type Database from 'better-sqlite3'
import { hasColumn } from './helpers'

/**
 * Credentials Lock, Phase 2 (sealed storage) on `service_credentials`:
 *
 * * `sealed` — 1 while the row's bundle is sealed to the install's lock key
 *   (ECIES to its public half, inside the keystore layer), which happens while
 *   every agent attaching the row is locked. The bundle's own envelope is the
 *   truth; this column is what lets the rule be checked without decrypting.
 * * `fingerprint` — JSON computed when the bundle was written: the entry's
 *   non-secret shape and a keyed MAC of it with Google token fields stripped,
 *   so an agent's credential generation is computable while a row is sealed
 *   and stays the same across lock, unlock and token renewal.
 *
 * Idempotent column adds; no DML.
 */
export function migrateServiceCredentialsSealing(sqlite: Database.Database): void {
  if (!hasColumn(sqlite, 'service_credentials', 'sealed')) {
    sqlite.exec('ALTER TABLE service_credentials ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(sqlite, 'service_credentials', 'fingerprint')) {
    sqlite.exec('ALTER TABLE service_credentials ADD COLUMN fingerprint TEXT')
  }
}
