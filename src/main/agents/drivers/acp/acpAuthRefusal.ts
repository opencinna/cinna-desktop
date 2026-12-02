/**
 * **The one test for "the engine refused this request because its login is
 * gone"**, shared by every launcher's `authError` and by the connect's login
 * verify (`verifyEngineLogin`).
 *
 * All three engines say it the same way over ACP: JSON-RPC `-32000` with the
 * message `Authentication required`. Measured (drafts/auth_verify): Claude Code
 * answers a prompt on a revoked or expired login so (the agent's own text reads
 * "401 OAuth access token is invalid"), Codex answers `session/new` so on an
 * expired login, and Antigravity's server so when its home has no `auth.type`.
 * Antigravity also names two reasons in `data.reason`: `logged_out` (signed out,
 * "Logged out. Sign in again…") and `onboarding_failed` (the server signed the
 * user out after an identity failure).
 *
 * Structural, not `instanceof`: the SDK's `RequestError`, or anything shaped
 * like a JSON-RPC error. Anything else — a rate limit, a network failure, a
 * timeout — is not a refused login.
 */
export function isAcpAuthRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, message, data } = error as { code?: unknown; message?: unknown; data?: unknown }
  if (code !== -32000) return false
  if (typeof message === 'string' && /authentication required/i.test(message)) return true
  const reason = data && typeof data === 'object' ? (data as { reason?: unknown }).reason : undefined
  return reason === 'logged_out' || reason === 'onboarding_failed'
}
