import { runtimeHost } from '../host/runtimeHost'
import crypto from 'node:crypto'
import os from 'node:os'
import { startOAuthCallback } from '../mcp/oauth-callback'
import { createLogger } from '../logger/logger'
import type { CinnaLocalDev } from '../../shared/localDevState'

const logger = createLogger('cinna-oauth')

export const CINNA_CLOUD_URL = 'https://opencinna.io'
const DISCOVERY_PATH = '/.well-known/cinna-desktop'

export interface CinnaEndpoints {
  authorization_endpoint: string
  token_endpoint: string
  userinfo_endpoint: string
  /**
   * Optional. Present only on instances that offer local development to
   * desktops; its absence is `unsupported/server` and not an error. Typed here
   * rather than re-fetched elsewhere because the discovery document is already
   * fetched and cached on this path, and a second fetch would be a second
   * chance for the two to disagree.
   *
   * The three required fields are validated above; everything else — this
   * block, `instance_name`, `version` — is read through and left alone, which
   * is what makes the block backward compatible in both directions.
   */
  local_dev?: CinnaLocalDev
  /** The instance's own name, as its users know it ("Everyone on <instance_name>"). */
  instance_name?: string
  /** Present (≥ 1) on instances that keep published artifacts; absent hides every artifact surface. */
  artifacts?: number
  /** Present (≥ 1) on instances that carry user messages; absent hides `messages_send` and every message surface. */
  messages?: number
  /** Present (≥ 1) on instances that serve Agent Details; absent hides every Details button. */
  agent_details?: number
  /**
   * Optional. The origin of the instance's web app, where a browser opens an
   * install link, when it differs from the origin a desktop signed in with
   * (`services/cinnaServerOrigins.ts`). Older cores do not send it.
   */
  web_origin?: string
}

export interface CinnaUserProfile {
  email: string
  displayName: string
  fullName?: string
}

export interface CinnaOAuthResult {
  clientId: string
  accessToken: string
  refreshToken: string
  expiresIn: number
  profile: CinnaUserProfile
}

export class CinnaReauthRequired extends Error {
  constructor(message = 'Cinna re-authentication required', options?: ErrorOptions) {
    super(message, options)
    this.name = 'CinnaReauthRequired'
  }
}

// Session-scoped cache for discovered endpoints
const endpointCache = new Map<string, CinnaEndpoints>()

// Active flow abort handle
let activeAbort: (() => void) | undefined

function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString('base64url')
}

function generateCodeChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url')
}

function generateState(): string {
  return crypto.randomBytes(16).toString('hex')
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const method = init?.method ?? 'GET'
  logger.debug(`${method} ${url}`)
  let resp: Response
  try {
    resp = await runtimeHost.http.fetch(url, init)
  } catch (err) {
    logger.error(`Network error on ${method} ${url}`, { error: String(err) })
    throw err
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    logger.error(`HTTP ${resp.status} from ${method} ${url}`, { body: body.slice(0, 2000) })
    throw new Error(`HTTP ${resp.status} from ${url}: ${body}`)
  }
  return resp.json()
}

/**
 * Discover Cinna server OAuth endpoints via .well-known/cinna-desktop.
 * Results are cached per server URL for the session. `signal` aborts the
 * request (a caller bounding its wait); a cached answer ignores it.
 */
export async function discoverCinnaEndpoints(serverUrl: string, signal?: AbortSignal): Promise<CinnaEndpoints> {
  const cached = endpointCache.get(serverUrl)
  if (cached) {
    logger.debug(`Using cached endpoints for ${serverUrl}`)
    return cached
  }

  const discoveryUrl = `${serverUrl.replace(/\/$/, '')}${DISCOVERY_PATH}`
  logger.info(`Discovering endpoints at ${discoveryUrl}`)
  const data = (await fetchJson(discoveryUrl, signal ? { signal } : undefined)) as CinnaEndpoints

  if (!data.authorization_endpoint || !data.token_endpoint || !data.userinfo_endpoint) {
    logger.error('Invalid discovery response: missing required endpoints', data)
    throw new Error('Invalid discovery response: missing required endpoints')
  }

  logger.debug('Discovered endpoints', data)
  endpointCache.set(serverUrl, data)
  return data
}

/**
 * Start the full Cinna OAuth 2.0 Authorization Code + PKCE flow.
 *
 * Opens the user's browser to the combined bootstrap/authorize endpoint
 * which handles login + client registration + authorization in one flow.
 * The callback returns both an auth code and client_id.
 */
/** The browser came back with `error=access_denied`: the sign-in was declined on the consent page. */
export class CinnaAuthorizationDenied extends Error {
  constructor() {
    super('Cinna authorization was declined.')
    this.name = 'CinnaAuthorizationDenied'
  }
}

/**
 * The authorize URL, with `login_hint` when an expected account is given (re-auth only): core shows
 * that account on its consent page and refuses an approval by another one. Old cores ignore it.
 */
export function cinnaAuthorizeUrl(endpoint: string, params: URLSearchParams, loginHint?: string | null): string {
  const query = new URLSearchParams(params)
  const hint = loginHint?.trim()
  if (hint) query.set('login_hint', hint)
  return `${endpoint}?${query.toString()}`
}

/** `url` with its `login_hint` value replaced, for logs: the expected account's email is not logged. */
export function redactAuthorizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (!parsed.searchParams.has('login_hint')) return url
    parsed.searchParams.set('login_hint', 'redacted')
    return parsed.toString()
  } catch {
    return url.replace(/([?&]login_hint=)[^&#]*/g, '$1redacted')
  }
}

/**
 * Sign in to a Cinna server in the browser. `expectedEmail` (re-auth of an existing profile only)
 * is sent as `login_hint`; first sign-in and add-account send none.
 */
export async function startCinnaOAuthFlow(serverUrl: string, options: { expectedEmail?: string | null } = {}): Promise<CinnaOAuthResult> {
  logger.info(`Starting OAuth flow against ${serverUrl}`)
  const endpoints = await discoverCinnaEndpoints(serverUrl)

  const codeVerifier = generateCodeVerifier()
  const codeChallenge = generateCodeChallenge(codeVerifier)
  const state = generateState()

  const { promise, abort, redirectUrl: redirectUri } = await startOAuthCallback(state)
  activeAbort = abort

  // Suppress unhandled rejection if abort fires before anyone awaits
  promise.catch(() => {})

  const params = new URLSearchParams({
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
    device_name: os.hostname(),
    platform: process.platform,
    app_version: runtimeHost.getVersion()
  })

  const authorizeUrl = cinnaAuthorizeUrl(endpoints.authorization_endpoint, params, options.expectedEmail)
  logger.info('Opening browser for authorization', { authorizeUrl: redactAuthorizeUrl(authorizeUrl) })
  let result: Awaited<typeof promise>
  try {
    await runtimeHost.shell.openExternal(authorizeUrl)
    result = await promise
    logger.debug('Received OAuth callback', { hasCode: !!result.code, state: result.state })
  } catch (err) {
    logger.error('OAuth callback failed or was aborted', { error: String(err) })
    throw err
  } finally {
    abort()
    activeAbort = undefined
  }

  // Validate state
  if (result.state !== state) {
    logger.error('OAuth state mismatch', { expected: state, got: result.state })
    throw new Error('OAuth state mismatch — possible CSRF attack')
  }

  if (result.params.error === 'access_denied') throw new CinnaAuthorizationDenied()
  if (result.params.error || !result.code) throw new Error('Cinna authorization was not completed.')

  // Server includes client_id as an extra query parameter in the callback URL
  const clientId = result.params.client_id
  if (!clientId) {
    logger.error('OAuth callback missing client_id parameter', { params: result.params })
    throw new Error('OAuth callback missing client_id parameter')
  }
  logger.debug('Callback validated', { clientId })

  // Exchange authorization code for tokens
  logger.info('Exchanging authorization code for tokens')
  const tokenData = (await fetchJson(endpoints.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: result.code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier
    }).toString()
  })) as { access_token: string; refresh_token: string; expires_in: number }
  logger.debug('Token exchange succeeded', { expiresIn: tokenData.expires_in })

  // Fetch user profile using the new access token
  logger.info('Fetching user profile')
  const profile = await fetchCinnaUserInfo(
    endpoints.userinfo_endpoint,
    tokenData.access_token
  )
  logger.info('OAuth flow complete', { email: profile.email })

  return {
    clientId,
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresIn: tokenData.expires_in,
    profile
  }
}

/**
 * Fetch user profile from the Cinna userinfo endpoint.
 * The server returns: { email, full_name, username }
 */
async function fetchCinnaUserInfo(
  userinfoEndpoint: string,
  accessToken: string
): Promise<CinnaUserProfile> {
  const data = (await fetchJson(userinfoEndpoint, {
    headers: { Authorization: `Bearer ${accessToken}` }
  })) as { email?: string; full_name?: string; username?: string }

  if (!data.email) {
    logger.error('Userinfo response missing email', data)
    throw new Error('Userinfo response missing email')
  }

  return {
    email: data.email,
    fullName: data.full_name || undefined,
    displayName: data.username || data.full_name || data.email
  }
}

/**
 * Whether a browser authorization is in flight right now.
 *
 * Read by `connectIntentService`: a deep link that arrives mid-flow is buffered
 * rather than raised, because the confirm step it would open sits on top of the
 * screen the user is waiting on, and connecting a second server while the first
 * one is half-authorized is not a state worth having.
 */
export function isCinnaOAuthInProgress(): boolean {
  return activeAbort !== undefined
}

/**
 * Abort an in-progress OAuth flow.
 */
export function abortCinnaOAuthFlow(): void {
  if (activeAbort) {
    logger.info('OAuth flow aborted by user')
    activeAbort()
    activeAbort = undefined
  }
}

/**
 * Refresh Cinna tokens using a refresh token.
 * The server rotates refresh tokens — always store the new one.
 *
 * Throws CinnaReauthRequired if the server indicates replay detection
 * or the refresh token is revoked.
 */
export async function refreshCinnaTokens(
  serverUrl: string,
  clientId: string,
  refreshToken: string
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  logger.debug(`Refreshing tokens at ${serverUrl}`)
  const endpoints = await discoverCinnaEndpoints(serverUrl)

  const resp = await runtimeHost.http.fetch(endpoints.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken
    }).toString()
  })

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    logger.warn(`Token refresh HTTP ${resp.status}`, { body: body.slice(0, 1000) })

    // A 400/401 on a refresh_token grant means the stored refresh token is
    // dead — revoked, expired, rotated away, or replay-detected — and the only
    // recovery is a full re-auth. The reason field differs by server version:
    // the OAuth standard uses `error`, but the Cinna (FastAPI) server returns
    // `{"detail":"invalid_grant"}`. Parse both purely for the message; the
    // status alone decides reauth, so a field mismatch can't downgrade this to
    // a generic error that never reaches the reauth flow.
    if (resp.status === 400 || resp.status === 401) {
      let reason = 'unknown'
      try {
        const parsed = JSON.parse(body) as { error?: string; detail?: unknown }
        reason = parsed.error ?? (typeof parsed.detail === 'string' ? parsed.detail : reason)
      } catch {
        // non-JSON body — keep 'unknown'
      }
      logger.error(`Re-auth required: ${reason}`)
      throw new CinnaReauthRequired(
        `Token refresh rejected (${reason}). Full re-authentication required.`
      )
    }

    throw new Error(`Token refresh failed: HTTP ${resp.status} — ${body}`)
  }
  logger.debug('Token refresh succeeded')

  const data = (await resp.json()) as {
    access_token: string
    refresh_token: string
    expires_in: number
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in
  }
}

/**
 * Clear the endpoint cache (useful for testing or server changes).
 */
export function clearEndpointCache(): void {
  endpointCache.clear()
}
