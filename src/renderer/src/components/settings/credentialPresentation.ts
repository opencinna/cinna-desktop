import type { OAuthConnectFlow, ServiceCredentialAttachmentDto, ServiceCredentialAttachmentState, ServiceCredentialDto } from '../../../../shared/serviceCredentials'
import type { HelperFlavor } from '../../../../shared/vault/protocol'
import { buildShortName } from '../../../../shared/vault/types'

/**
 * What the service-credential rows say about a record, as pure functions so the
 * three lists (local settings, remote settings, an agent's attachments) share one
 * vocabulary. The row renders these; it decides nothing itself. A settings row
 * describes the record; an attachment row carries main's delivery state, which
 * also knows the shared-credential refresh window the record DTO does not.
 */

export type CredentialTone = 'ok' | 'warning' | 'error'
export interface CredentialHealth { tone: CredentialTone; label: string }

const attachmentHealth: Record<ServiceCredentialAttachmentState, CredentialHealth> = {
  ready: { tone: 'ok', label: 'Ready' },
  incomplete: { tone: 'warning', label: 'Some values are missing' },
  expired: { tone: 'warning', label: 'Values expired' },
  not_cached: { tone: 'warning', label: 'Values not downloaded yet' },
  missing: { tone: 'error', label: 'This credential no longer exists' },
  local_use_not_allowed: { tone: 'error', label: 'The owner must allow use on your computer' },
  // Where the account is known, its reason-first label stands in ("Alice is signed out", composerAccountNotices).
  account_unavailable: { tone: 'warning', label: 'Account unavailable' },
  // The detail comes from the record's key status; this stands in when it is unknown.
  key_unavailable: { tone: 'error', label: 'Unavailable — open it on the remote for details' },
  pending_authorization: { tone: 'warning', label: 'Waiting for Google sign-in' },
  // No "reconnect" here: only the agent tab offers it, beside the label (rule 12).
  reauth_required: { tone: 'error', label: 'Google access expired' },
  // `oauth2_app`: only an administrator can fix it, so nothing to reconnect.
  app_disabled: { tone: 'error', label: 'Its OAuth application is turned off on Cinna. Ask an administrator to turn it back on.' },
  // Unseal… beside it asks for Touch ID or the password, then this agent gets it.
  sealed: { tone: 'warning', label: 'Sealed by Credentials Lock — not delivered here until unsealed' },
  // Named by the build when main knows it (`sealedOtherBuildHealth`); Enter again… beside a local one.
  sealed_other_build: sealedOtherBuildHealth(null)
}

/** A record another build of Cinna sealed: still saved, and that build can open it; this one can't. */
export function sealedOtherBuildHealth(sealedBy: HelperFlavor | null | undefined): CredentialHealth {
  return { tone: 'warning', label: `Sealed by ${buildShortName(sealedBy)} — can’t be opened here` }
}

/** An attachment's status as main judged it, naming the build for one another build sealed. */
export function attachmentDtoHealth(a: Pick<ServiceCredentialAttachmentDto, 'credential' | 'state' | 'sealedBy'>): CredentialHealth {
  return a.state === 'sealed_other_build' ? sealedOtherBuildHealth(a.sealedBy) : credentialHealth(a.credential, a.state)
}

type GrantFacts = Pick<ServiceCredentialDto, 'relation' | 'ownerEmail'> & Partial<Pick<ServiceCredentialDto, 'type' | 'oauthAppName'>>

/**
 * Who an OAuth record signs in with, for wording: "Google" for a Google type, else its OAuth application's
 * name, or null when it is not known yet (an `oauth2_app` record before its first delivery).
 */
export function oauthProvider(dto: Partial<Pick<ServiceCredentialDto, 'type' | 'oauthAppName'>> | null | undefined): string | null {
  if (!dto?.type || dto.type !== 'oauth2_app') return 'Google'
  return dto.oauthAppName || null
}

/**
 * An OAuth record's grant (Google, `oauth2_app`). Only its owner can sign in again, so a shared record
 * says whom to ask instead. Named by its provider; a neutral sentence when that is not known.
 */
function grantHealth(state: 'pending_authorization' | 'reauth_required', dto: GrantFacts | null): CredentialHealth {
  const provider = oauthProvider(dto)
  const shared = dto?.relation === 'shared', owner = dto?.ownerEmail ?? 'the owner'
  if (provider === 'Google' && !shared) return attachmentHealth[state]
  const expired = provider ? `${provider} access expired` : 'Access expired'
  const signIn = provider ? `${provider} sign-in` : 'sign-in'
  if (state === 'reauth_required') return { tone: 'error', label: shared ? `${expired} — ask ${owner} to reconnect` : expired }
  return { tone: 'warning', label: shared ? `Waiting for ${owner} to finish ${signIn}` : `Waiting for ${signIn}` }
}

/**
 * An `oauth2_app` skill or plugin slot that no OAuth application on the account's Cinna serves (Core matched none to its
 * Service URI): only an administrator can add one. `slot` names it where nothing around the sentence does.
 */
export function noMatchingOAuthAppText(slot?: string): string {
  return `No OAuth application on this Cinna server serves ${slot ?? 'it'}. Ask an admin.`
}

/** A failed connect flow's reason in the user's words; main's message for anything else. `provider`: who it signed in with. */
export const oauthFlowErrorText = (error: OAuthConnectFlow['error'], provider = 'Google'): string => {
  if (!error) return `${provider} sign-in did not finish.`
  if (error.code === 'timeout') return `${provider} sign-in was not finished in time.`
  if (error.code === 'oauth_not_configured') return `${provider} sign-in is not set up on this Cinna server.`
  if (error.code === 'reauth_required') return 'Sign in to this Cinna account again.'
  return error.message
}

/** A connect flow in progress, as the health of the row that stands for it. */
export function oauthFlowHealth(flow: Pick<OAuthConnectFlow, 'state' | 'error'> & Partial<Pick<OAuthConnectFlow, 'provider'>>): CredentialHealth {
  const provider = flow.provider ?? 'Google'
  return flow.state === 'failed' ? { tone: 'error', label: oauthFlowErrorText(flow.error, provider) } : { tone: 'warning', label: `Waiting for ${provider} sign-in` }
}

/**
 * The account an OAuth record was authorized for, as its row names it: an `oauth2_app` record's
 * "Name <email>" once a delivery named the user, else the email (or username); null before consent.
 */
export function oauthAccountLabel(dto: Pick<ServiceCredentialDto, 'type' | 'grantedUserEmail'> & Partial<Pick<ServiceCredentialDto, 'grantedUserName'>> | null | undefined): string | null {
  if (!dto?.grantedUserEmail) return dto?.type === 'oauth2_app' && dto.grantedUserName ? dto.grantedUserName : null
  return dto.type === 'oauth2_app' && dto.grantedUserName && dto.grantedUserName !== dto.grantedUserEmail ? `${dto.grantedUserName} <${dto.grantedUserEmail}>` : dto.grantedUserEmail
}

type KeyFacts = Pick<ServiceCredentialDto, 'keyStatus' | 'agentApi'> & Partial<Pick<ServiceCredentialDto, 'keyBlocked'>>

/** Desktop refused to store the key's delivery: Core reports it active, but no agent can use it. */
const keyBlockedHealth: CredentialHealth = { tone: 'error', label: 'Blocked — this key’s API address isn’t secure (https); ask your Cinna server’s admin to fix it' }

/**
 * An issued Agent API key's status in plain words, with what to do next. The
 * producer and issuer are named when Core sent them; otherwise the wording is
 * generic. A status this build does not know reads as unavailable (fail closed).
 * A delivery Desktop blocked outranks an active or unknown status, never a dead key's.
 */
export function agentApiKeyHealth(dto: KeyFacts | null | undefined): CredentialHealth {
  const producer = dto?.agentApi?.producerName || null, issuer = dto?.agentApi?.issuerEmail || null
  switch (dto?.keyStatus) {
    case 'active': return dto.keyBlocked ? keyBlockedHealth : attachmentHealth.ready
    case 'api_disabled': return { tone: 'warning', label: producer ? `${producer}’s API is turned off — works again when its owner turns it back on` : 'API turned off by producer — works again when its owner turns it back on' }
    case 'external_access_paused': return { tone: 'warning', label: producer ? `External access to ${producer} is paused — works again when its owner resumes it` : 'External access paused — works again when its owner resumes it' }
    case 'expired': return { tone: 'error', label: issuer ? `Expired — ask ${issuer} for a new key` : 'Expired — ask the issuer for a new key' }
    case 'revoked_by_issuer': return { tone: 'error', label: issuer ? `Revoked by ${issuer} — ask them for a new key` : 'Revoked by issuer — ask the issuer for a new key' }
    case 'producer_removed': return { tone: 'error', label: producer ? `${producer} was removed — this key no longer calls anything` : 'Producer removed — the agent this key called no longer exists' }
    case 'issuer_removed': return { tone: 'error', label: 'Issuer account removed — ask the producer’s owner for a new key' }
    default: return dto?.keyBlocked ? keyBlockedHealth : attachmentHealth.key_unavailable
  }
}

/**
 * The row's status. An attachment state, when given, is authoritative (main has
 * already resolved it); otherwise it is derived from the record itself, most
 * blocking condition first.
 */
export function credentialHealth(dto: ServiceCredentialDto | null, attachmentState?: ServiceCredentialAttachmentState, now = Date.now()): CredentialHealth {
  if (attachmentState === 'key_unavailable') return dto?.keyStatus === 'active' && !dto.keyBlocked ? attachmentHealth.key_unavailable : agentApiKeyHealth(dto)
  if (attachmentState === 'pending_authorization' || attachmentState === 'reauth_required') return grantHealth(attachmentState, dto)
  if (attachmentState) return attachmentHealth[attachmentState]
  if (!dto) return attachmentHealth.missing
  // An issued key's own status says more than anything below it.
  if ((dto.keyStatus != null && dto.keyStatus !== 'active') || dto.keyBlocked) return agentApiKeyHealth(dto)
  // A Google record's grant, likewise: until consent is finished its values say nothing.
  if (dto.oauthStatus === 'pending_authorization' || dto.oauthStatus === 'reauth_required') return grantHealth(dto.oauthStatus, dto)
  if (dto.oauthStatus === 'app_disabled') return attachmentHealth.app_disabled
  if (!dto.localUseAllowed) return attachmentHealth.local_use_not_allowed
  if (dto.isPlaceholder || dto.status !== 'complete') return attachmentHealth.incomplete
  if (dto.expiresAt !== null && dto.expiresAt <= now) return attachmentHealth.expired
  // Values are downloaded only for attached records, so a remote record without
  // them is usable, not broken: it is fetched when an agent first needs it.
  if (!dto.hasValues) return { tone: 'ok', label: 'Available — values download when an agent uses it' }
  return attachmentHealth.ready
}

export type CredentialOwnershipKind = 'owned' | 'shared' | 'local'
export interface CredentialOwnership { kind: CredentialOwnershipKind; label: string }

export function credentialOwnership(dto: Pick<ServiceCredentialDto, 'origin' | 'relation' | 'ownerEmail'> & Partial<Pick<ServiceCredentialDto, 'type' | 'agentApi'>>): CredentialOwnership {
  if (dto.origin === 'local') return { kind: 'local', label: 'Stored on this computer' }
  // An issued key is owned by its recipient but was given by someone: say who.
  if (dto.type === 'agent_api') return { kind: 'owned', label: dto.agentApi?.issuerEmail ? `Issued to you by ${dto.agentApi.issuerEmail}` : 'Issued to you' }
  return dto.relation === 'shared'
    ? { kind: 'shared', label: `Shared by ${dto.ownerEmail ?? 'owner'}` }
    : { kind: 'owned', label: 'Owned by you' }
}

/** Core's page for one credential, or null when either half is unknown or the server URL is unusable. */
export function credentialManageUrl(cloudId: string | null | undefined, serverUrl: string | null | undefined): string | null {
  if (!cloudId || !serverUrl) return null
  // Suffix-joined like the catalog's link, so a Core served under a path prefix keeps it.
  try { new URL(serverUrl) } catch { return null }
  return serverUrl.replace(/\/+$/, '') + '/credential/' + encodeURIComponent(cloudId)
}

export interface AccountReference { name: string; email: string | null; serverUrl: string; host: string }

/**
 * An account in its standard on-screen form, "Name <email> host". The email is
 * dropped when it would repeat the name; the host is shown as stored when the
 * URL does not parse.
 */
export function accountReference(account: { name: string; email: string | null; serverUrl: string }): AccountReference {
  let host = account.serverUrl
  try { host = new URL(account.serverUrl).host || host } catch { /* shown as stored */ }
  return { name: account.name, email: account.email && account.email !== account.name ? account.email : null, serverUrl: account.serverUrl, host }
}

/** The signed-in profile as an {@link accountReference}; null without a server. */
export function profileReference(user: { username: string; displayName: string; cinnaFullName?: string; cinnaServerUrl?: string }): AccountReference | null {
  if (!user.cinnaServerUrl) return null
  return accountReference({ name: user.cinnaFullName?.trim() || user.displayName, email: user.username || null, serverUrl: user.cinnaServerUrl })
}
