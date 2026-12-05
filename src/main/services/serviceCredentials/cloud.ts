import { cinnaFetch, cinnaSend, type CinnaSendResult } from '../cinna-http'
import type { OAuthAppDto, ServiceCredentialBundle, ServiceCredentialEntry } from '../../../shared/serviceCredentials'
/** Non-secret facts Core sends with an issued Agent API key. Every field is optional; producer fields are null once it is removed, issuer_email once the issuer is. */
export interface CloudAgentApiKeyFacts {
  producer_agent_id?: string | null; producer_name?: string | null; issuer_email?: string | null
  base_url?: string | null; spec_url?: string | null; expires_at?: number | string | null
}
/** Core's non-secret facts of a `file` credential's stored content (`DesktopFileFacts`); never the content. */
export interface CloudFileFacts { filename: string; size: number; sha256: string }
export interface CloudCredentialMetadata {
  id: string; name: string; type: string; notes: string | null; service_uri: string | null
  status: string; is_placeholder: boolean; relation: 'owned' | 'shared'; owner_email: string | null
  local_use_allowed: boolean; revision: string
  /** Epoch seconds, or an ISO-8601 UTC string for issued keys. */
  expires_at?: number | string | null
  /** Issued Agent API key status (`type: "agent_api"` only); null or absent for every other type. */
  key_status?: string | null
  agent_api?: CloudAgentApiKeyFacts | null
  /** OAuth types only (Google, `oauth2_app`): `pending_authorization` | `ready` | `reauth_required` | `app_disabled` (`oauth2_app`); null otherwise. */
  oauth_status?: string | null
  /** OAuth types only: the account it was authorized for (an `oauth2_app`'s identity email, else its username); null before consent. */
  granted_user_email?: string | null
  /** `oauth2_app` only (null for other types and for a record with no application yet); all three absent from an older Core. */
  oauth_app_id?: string | null
  oauth_app_name?: string | null
  /** Null before authorization and when local use is not allowed, like `granted_user_email`. */
  granted_user_name?: string | null
  /**
   * `file` type with content and local use allowed: its file's facts, so a slot's `filename` can
   * match a record before it is delivered. Null otherwise; absent from an older Core. Read through
   * `listedFileFacts` (`transforms.ts`).
   */
  file_facts?: CloudFileFacts | null
}
export interface CloudDelivery {
  items: ServiceCredentialBundle[]; refused: { id: string; reason: string; key_status?: string | null }[]
  current_user: ServiceCredentialEntry | null
  /** Always null and ignored: an issued Agent API key carries its identity in the key itself. Kept so the response still types. */
  owner_identity: ServiceCredentialEntry | null
}
/** Core's answer to `provision-local`, as sent; validated by the caller. */
export interface CloudSkillProvision {
  slots: { slot: string; type: string; provided_by: string; outcome: string; credential_id: string | null }[]
}
const OAUTH_APP_ID = /^[a-zA-Z0-9_-]{1,128}$/
/**
 * Core's `GET /api/v1/oauth-apps` body (`{data: [{id, name, description, api_base_url}], count}`), validated:
 * a row whose id is not an id, whose name is not a non-empty string of at most 255, or whose description
 * is neither a string nor null is dropped; `api_base_url` is not kept. Null when the body has no `data` array.
 */
export function oauthAppsOf(body: unknown): OAuthAppDto[] | null {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return null
  const out: OAuthAppDto[] = []
  for (const row of data as Record<string, unknown>[]) {
    if (!row || typeof row !== 'object') continue
    const { id, name, description } = row
    if (typeof id !== 'string' || !OAUTH_APP_ID.test(id) || typeof name !== 'string' || !name.trim() || name.length > 255) continue
    if (description !== null && description !== undefined && typeof description !== 'string') continue
    if (out.some(v => v.id === id)) continue
    out.push({ id, name, description: typeof description === 'string' && description.trim() ? description : null })
  }
  return out
}
/** What `createOAuth` sends besides the type: the slot's Service URI, and an `oauth2_app` record's OAuth application. */
export interface CreateOAuthOptions { serviceUri?: string; oauthAppId?: string }
/** Bounded like the other calls; `signal` (an account's or the app's) still aborts it first. */
const within = (ms: number, signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
export const serviceCredentialCloud = {
  /**
   * Ask Core to share a catalog skill revision's publisher-provided credentials with this account
   * for a local install (U11, C5). Idempotent, no credential data; a share then appears in `list`.
   */
  provisionLocal: (userId: string, packageUuid: string, revisionNumber: number, signal?: AbortSignal) => cinnaFetch<CloudSkillProvision>(userId,
    `/api/v1/skills/packages/${encodeURIComponent(packageUuid)}/revisions/${revisionNumber}/provision-local`, {
      method: 'POST', sensitive: true, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
    }),
  /** `include=agent_api_keys` opts in to issued keys on both calls (without it Core refuses them as unsupported_type); a Core that predates them ignores it. */
  list: (userId: string, signal?: AbortSignal) => cinnaFetch<{ items: CloudCredentialMetadata[] }>(userId, '/api/v1/external/credentials?include=agent_api_keys', { sensitive: true, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) }),
  materialize: (userId: string, ids: string[], signal?: AbortSignal) => cinnaFetch<CloudDelivery>(userId, '/api/v1/external/credentials/materialize?include=agent_api_keys', {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    method: 'POST', body: { credential_ids: ids, include_current_user: true }, sensitive: true
  }),
  /**
   * OAuth (Google, `oauth2_app`), Core-brokered. Each answers `{status, ok, body}` so Core's coded refusals
   * (`{detail: {code, message}}`) come back as data. Create sends no name: Core names the record
   * by its type ("Gmail (read-only)") or its OAuth application, and reuses the caller's newest pending
   * one of that type (and app) and Service URI. `serviceUri` (an Authorize for one slot) gives the record
   * that Service URI; `oauthAppId` is sent as `oauth_app_id` (an `oauth2_app` record). Absent ones are not sent.
   */
  createOAuth: (userId: string, type: string, signal?: AbortSignal, options: CreateOAuthOptions = {}) => cinnaSend(userId, '/api/v1/external/credentials/oauth', {
    method: 'POST', json: { type, ...(options.oauthAppId ? { oauth_app_id: options.oauthAppId } : {}), ...(options.serviceUri ? { service_uri: options.serviceUri } : {}) }, signal: within(30_000, signal)
  }),
  /**
   * The enabled OAuth Applications on the account's Cinna (`GET /api/v1/oauth-apps`, same bearer as the credentials list).
   * A refusal comes back as data; `apps` is the validated list (`oauthAppsOf`), null when refused or the body is not one.
   */
  oauthApps: async (userId: string, signal?: AbortSignal): Promise<CinnaSendResult & { apps: OAuthAppDto[] | null }> => {
    const answer = await cinnaSend(userId, '/api/v1/oauth-apps', { method: 'GET', signal: within(30_000, signal) })
    return { ...answer, apps: answer.ok ? oauthAppsOf(answer.body) : null }
  },
  /**
   * The enabled OAuth Applications whose `match_uris` cover a slot's Service URI (`GET /api/v1/oauth-apps/match?service_uri=`),
   * longest prefix first: `apps` keeps Core's order, validated as `oauthAppsOf` (`match_uris` is not kept). A refusal comes back as
   * data: a Core that predates the call answers 404, a malformed Service URI 422.
   */
  oauthAppsMatch: async (userId: string, serviceUri: string, signal?: AbortSignal): Promise<CinnaSendResult & { apps: OAuthAppDto[] | null }> => {
    const answer = await cinnaSend(userId, `/api/v1/oauth-apps/match?service_uri=${encodeURIComponent(serviceUri)}`, { method: 'GET', signal: within(30_000, signal) })
    return { ...answer, apps: answer.ok ? oauthAppsOf(answer.body) : null }
  },
  /** `oauthAppId`: only for an `oauth2_app` record with no application yet; no body otherwise. */
  authorizeOAuth: (userId: string, id: string, signal?: AbortSignal, oauthAppId?: string) => cinnaSend(userId, `/api/v1/external/credentials/${encodeURIComponent(id)}/oauth/authorize`, {
    method: 'POST', ...(oauthAppId ? { json: { oauth_app_id: oauthAppId } } : {}), signal: within(30_000, signal)
  }),
  accessToken: (userId: string, id: string, body: { min_ttl: number; known_expires_at: number | null }, signal?: AbortSignal) =>
    cinnaSend(userId, `/api/v1/external/credentials/${encodeURIComponent(id)}/access-token`, { method: 'POST', json: body, signal: within(25_000, signal) })
}
