import { getRawSqlite } from './client'
import type { ServiceCredentialDto } from '../../shared/serviceCredentials'
export interface ServiceCredentialRow {
  id: string; user_id: string; origin: 'local' | 'cloud'; cloud_id: string | null
  server_origin: string | null; metadata: string; payload_enc: Buffer | null
  payload_fetched_at: number | null; expires_at: number | null; created_at: number; updated_at: number
  /**
   * Credentials Lock Phase 2: 1 while the bundle is sealed to the lock key (absent: 0), and the
   * fingerprint written with the bundle (`credentialsLock/sealing.ts`). Both go with the payload.
   */
  sealed?: number; fingerprint?: string | null
}
export function credentialDto(row: ServiceCredentialRow): ServiceCredentialDto {
  // `keyStub` (an issued key's non-secret file fields) is main-only; the renderer never gets credential data.
  // `keyBlocked` (a delivery Desktop refused to store) is not secret and is what the row shows.
  // `fileListed` (a Secret file's facts taken from Core's list, not a delivery) is main-only bookkeeping.
  const { keyStub: _stub, fileListed: _listed, ...metadata } = JSON.parse(row.metadata) as ServiceCredentialDto & { keyStub?: unknown; fileListed?: unknown }
  return { ...metadata, keyStatus: metadata.keyStatus ?? null, agentApi: metadata.agentApi ?? null, keyBlocked: metadata.keyBlocked ?? null, oauthStatus: metadata.oauthStatus ?? null, grantedUserEmail: metadata.grantedUserEmail ?? null, oauthAppName: metadata.oauthAppName ?? null, grantedUserName: metadata.grantedUserName ?? null, id: row.id, origin: row.origin, cloudId: row.cloud_id,
    hasValues: !!row.payload_enc, expiresAt: row.expires_at }
}
export const serviceCredentialRepo = {
  list(userId: string): ServiceCredentialRow[] {
    return getRawSqlite().prepare('SELECT * FROM service_credentials WHERE user_id = ? ORDER BY created_at, id').all(userId) as ServiceCredentialRow[]
  },
  get(id: string): ServiceCredentialRow | undefined {
    return getRawSqlite().prepare('SELECT * FROM service_credentials WHERE id = ?').get(id) as ServiceCredentialRow | undefined
  },
  put(row: ServiceCredentialRow): void {
    // No payload, nothing sealed and nothing to fingerprint.
    const sealed = row.payload_enc ? (row.sealed === 1 ? 1 : 0) : 0
    const fingerprint = row.payload_enc ? row.fingerprint ?? null : null
    getRawSqlite().prepare(`INSERT INTO service_credentials (id,user_id,origin,cloud_id,server_origin,metadata,payload_enc,payload_fetched_at,expires_at,created_at,updated_at,sealed,fingerprint)
      VALUES (@id,@user_id,@origin,@cloud_id,@server_origin,@metadata,@payload_enc,@payload_fetched_at,@expires_at,@created_at,@updated_at,@sealed,@fingerprint)
      ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,payload_enc=excluded.payload_enc,payload_fetched_at=excluded.payload_fetched_at,expires_at=excluded.expires_at,updated_at=excluded.updated_at,sealed=excluded.sealed,fingerprint=excluded.fingerprint`)
      .run({ id: row.id, user_id: row.user_id, origin: row.origin, cloud_id: row.cloud_id, server_origin: row.server_origin, metadata: row.metadata, payload_enc: row.payload_enc,
        payload_fetched_at: row.payload_fetched_at, expires_at: row.expires_at, created_at: row.created_at, updated_at: row.updated_at, sealed, fingerprint })
  },
  /** Every cached row of every profile that holds values (the seal reconciliation's scan). */
  listWithValues(): ServiceCredentialRow[] {
    return getRawSqlite().prepare('SELECT * FROM service_credentials WHERE payload_enc IS NOT NULL ORDER BY created_at, id').all() as ServiceCredentialRow[]
  },
  remove(id: string): void { getRawSqlite().prepare('DELETE FROM service_credentials WHERE id = ?').run(id) },
  clearProfile(userId: string): void { getRawSqlite().prepare('DELETE FROM service_credentials WHERE user_id = ? AND origin = ?').run(userId, 'cloud') }
}
