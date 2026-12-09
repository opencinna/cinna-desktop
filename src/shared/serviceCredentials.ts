/** Service values are write-only. Renderer reads metadata and attachment state. */
import type { HelperFlavor } from './vault/protocol'
export const SERVICE_CREDENTIALS_CHANGED = 'service-credentials:changed'
export const LOCAL_CREDENTIAL_TYPES = ['api_token', 'email_imap', 'email_smtp', 'odoo', 'google_service_account', 'file'] as const
export type LocalCredentialType = typeof LOCAL_CREDENTIAL_TYPES[number]
/**
 * The fields a local record of each type keeps (main's `validateLocal` drops the rest): the
 * filter a write-only form applies to a service account's pasted JSON, in main and the renderer.
 */
export const LOCAL_CREDENTIAL_FIELDS: Readonly<Record<LocalCredentialType, readonly string[]>> = {
  email_imap: ['host', 'port', 'login', 'password', 'is_ssl'],
  email_smtp: ['host', 'port', 'username', 'password', 'from_email', 'use_tls', 'use_ssl'],
  odoo: ['url', 'database_name', 'login', 'api_token'],
  google_service_account: ['type', 'project_id', 'private_key_id', 'private_key', 'client_email', 'client_id', 'auth_uri', 'token_uri', 'auth_provider_x509_cert_url', 'client_x509_cert_url', 'universe_domain'],
  api_token: ['api_token', 'api_token_type', 'api_token_template', 'basic_username', 'query_param_name'],
  file: ['filename', 'content_base64', 'mime_type']
}
/**
 * A `file` credential (a Secret file, kit contract 1.30.0): one file kept whole under its own
 * `filename` (a basename, {@link SECRET_FILE_NAME_RE}, never `.` or `..`), its decoded content at
 * most {@link SECRET_FILE_MAX_BYTES} and never empty. Core's limits, mirrored.
 */
export const SECRET_FILE_MAX_BYTES = 1_048_576
/** Decoded content of every `file` record one agent attaches, together (Core's per-agent total). */
export const SECRET_FILES_AGENT_TOTAL_MAX_BYTES = 10_485_760
export const SECRET_FILE_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/
export const isSecretFileName = (name: unknown): name is string => typeof name === 'string' && SECRET_FILE_NAME_RE.test(name) && name !== '.' && name !== '..'
/** A `file` record's non-secret facts, derived in main from the bytes (never taken from input). */
export interface ServiceCredentialFileInfo {
  filename: string; size: number; sha256: string; mimeType: string | null
  /** The content is UTF-8 text without a NUL byte (Credentials Lock Reveal shows it). Absent in metadata saved before it was derived. */
  text?: boolean
}
/**
 * Core's nine Google OAuth types (Google Tasks has no `_readonly` variant). Core holds the refresh token; Desktop only ever sees a short-lived
 * access token (in `credential_data.access_token` / `expires_at`) and gets a new one from Core.
 */
export const GOOGLE_OAUTH_TYPES = ['gmail_oauth', 'gmail_oauth_readonly', 'gdrive_oauth', 'gdrive_oauth_readonly', 'gcalendar_oauth', 'gcalendar_oauth_readonly', 'gmeet_oauth', 'gmeet_oauth_readonly', 'gtasks_oauth'] as const
export type GoogleOAuthType = typeof GOOGLE_OAUTH_TYPES[number]
export const isGoogleOAuthType = (type: string): type is GoogleOAuthType => (GOOGLE_OAUTH_TYPES as readonly string[]).includes(type)
/**
 * Core's `oauth2_app` type (contract 1.34.0): a record bound to one OAuth Application an administrator
 * registered on Cinna (e.g. a company Odoo). Authorized through Core exactly like a Google type.
 */
export const OAUTH_APP_TYPE = 'oauth2_app'
/** Every type authorized through Core's OAuth flow: the nine Google types and `oauth2_app`. */
export type OAuthAuthorizableType = GoogleOAuthType | typeof OAUTH_APP_TYPE
export const isOAuthAuthorizableType = (type: string): type is OAuthAuthorizableType => type === OAUTH_APP_TYPE || isGoogleOAuthType(type)
/**
 * Core's `oauth_status` for an OAuth-authorizable record; null for every other type. `app_disabled`
 * (`oauth2_app` only): an administrator turned its OAuth application off; reconnecting cannot fix it.
 */
export type OAuthCredentialStatus = 'pending_authorization' | 'ready' | 'reauth_required' | 'app_disabled'
/** One enabled OAuth Application on the account's Cinna server (`GET /api/v1/oauth-apps`). */
export interface OAuthAppDto { id: string; name: string; description: string | null }
/**
 * The OAuth applications for one `oauth2_app` slot (`slotOAuthApps`). `matched`: `apps` are the enabled applications
 * whose match URIs cover the slot's Service URI, in Core's order (longest prefix first), possibly none — a plugin or
 * skill slot (`skill:<slot>`) on a Core that matches. Otherwise (an agent slot, another type, a Core that predates
 * matching or refused the URI) `apps` is the account's whole list, as `oauthApps`, and the user picks.
 */
export interface SlotOAuthAppsDto { apps: OAuthAppDto[]; matched: boolean }
/** `authorizeSlot`'s refusal when the account's Cinna serves no OAuth application for the slot's Service URI. */
export const NO_MATCHING_OAUTH_APP = 'no_matching_oauth_app'
/** Status of an issued Agent API key, as Core computes it. Only `active` delivers a token. */
export const AGENT_API_KEY_STATUSES = ['active', 'revoked_by_issuer', 'producer_removed', 'issuer_removed', 'expired', 'api_disabled', 'external_access_paused'] as const
export type AgentApiKeyStatus = typeof AGENT_API_KEY_STATUSES[number]
/** Statuses that recover by themselves (the key stays attachable and polled). */
export const AGENT_API_KEY_PAUSED_STATUSES: readonly string[] = ['api_disabled', 'external_access_paused']
/** Non-secret facts about an issued key, for display only. */
export interface AgentApiKeyInfo { producerName: string | null; issuerEmail: string | null }
export interface ServiceCredentialDto {
  id: string; origin: 'local' | 'cloud'; cloudId: string | null
  name: string; type: string; serviceUri: string | null; notes: string | null
  status: string; isPlaceholder: boolean; relation: 'owned' | 'shared'
  ownerEmail: string | null; localUseAllowed: boolean; revision: string | null
  hasValues: boolean; expiresAt: number | null
  /** Issued Agent API key status; null for every other type. Unknown future values pass through and read as unavailable. */
  keyStatus: AgentApiKeyStatus | (string & {}) | null
  /** Producer/issuer facts for an issued key when Core sends them; null otherwise. */
  agentApi: AgentApiKeyInfo | null
  /** Set when Desktop refused to store an issued key's delivery (`insecure_base_url`); null otherwise. Not secret. */
  keyBlocked: 'insecure_base_url' | (string & {}) | null
  /** OAuth-authorizable types only: Core's authorization status (a delivery refusal overrides it until the next list); null otherwise. */
  oauthStatus: OAuthCredentialStatus | null
  /** The account an OAuth record was authorized for (Google account, or the app's identity email / username); null before consent and for other types. */
  grantedUserEmail: string | null
  /** `oauth2_app` only: its OAuth application, from Core's list; null: none chosen yet. Absent: not known (older Core or cache, other types). */
  oauthAppId?: string | null
  /** `oauth2_app` only: its OAuth application's name, from Core's list or a delivery (`credential_data.oauth_app_name`); null when unknown and for other types. */
  oauthAppName: string | null
  /** `oauth2_app` only: the signed-in user's name, from Core's list or a delivery (`credential_data.granted_user_name`); null when unknown and for other types. */
  grantedUserName: string | null
  /** A `file` record: its file's name, size and SHA-256 (never the content); a cloud record's from its last delivery, null when none came. Absent for other types and before a delivery. */
  file?: ServiceCredentialFileInfo | null
  /** A local `api_token` record written since contract 1.39.0: its non-secret shape (no values). Absent for every other record. */
  apiToken?: ApiTokenShape
}
/** `api_token` auth schemes (contract 1.39.0, C1); a missing type is `bearer`. */
export const API_TOKEN_SCHEMES = ['bearer', 'custom', 'basic', 'query'] as const
export type ApiTokenScheme = typeof API_TOKEN_SCHEMES[number]
/** One stored parameter of an `api_token` record (C1 `params[]`). */
export interface ApiTokenParam { key: string; value: string; secret: boolean }
/**
 * A parameter a slot declares (C5 / C9: `cinna-agent.json` `declared_fields`, plugin.json `fields`), normalised:
 * `label` defaults to `key`, `required` to true, `secret` to false. A record keeps the copy it was created with.
 */
export interface ApiTokenDeclaredField { key: string; label: string; required: boolean; secret: boolean; description?: string; placeholder?: string; default?: string }
/** A slot's `auth` (C5): `scheme` maps to `api_token_type`, `template`/`username`/`query_param` to the scheme's input. */
export interface ApiTokenSlotAuth { scheme: ApiTokenScheme; template?: string; username?: string; query_param?: string }
/**
 * A local `api_token` record's shape without a value: what the form needs to open Advanced parameters (UI-D1) and
 * lay out the declared inputs, and what the Credentials Lock lists as `params.<key>` fields.
 */
export interface ApiTokenShape { scheme: ApiTokenScheme; declaredFields: ApiTokenDeclaredField[]; /** `filled`: the param held a value when saved (absent on older metadata: treated as filled). */
  params: { key: string; secret: boolean; filled?: boolean }[] }
/** An `api_token` slot's declaration (C5), as the setup surfaces show it; absent when the slot declares neither key. */
export interface ApiTokenSlotDeclaration { auth: ApiTokenSlotAuth | null; declaredFields: ApiTokenDeclaredField[] }
export interface ServiceCredentialInput {
  id?: string; name: string; type: LocalCredentialType; serviceUri?: string; notes?: string
  /**
   * The record's fields; absent keeps the stored values. An `api_token` also takes `params` (`ApiTokenParam[]`, every
   * entry, declared and free-form) and, on create only, `declared_fields` (`ApiTokenDeclaredField[]`); on update the
   * stored `declared_fields` win (C9: server-owned).
   */
  values?: Record<string, unknown>
}
/**
 * One attached record. `auto` marks one auto-attach put there for a skill slot
 * (the slot's Service URI), so it can be detached when no skill declares the
 * slot any more; an entry without it was attached by hand. Main only.
 */
export interface ServiceCredentialAttachmentRef {
  ref: string
  auto?: { slot: string }
}
export interface ServiceCredentialAttachments {
  local: ServiceCredentialAttachmentRef[]
  accounts: Record<string, ServiceCredentialAttachmentRef[]>
}
export interface ServiceCredentialAttachmentDto {
  ref: string; origin: 'local' | 'cloud'
  /** `'local'` or the account key the reference is stored under. */
  group: string
  /** "This computer", the profile name, or "Signed-out account" when that account is not eligible. */
  groupLabel: string
  credential: ServiceCredentialDto | null
  state: ServiceCredentialAttachmentState
  /** The account's Cinna server, for the per-credential Manage link. Null for local references and unavailable accounts. */
  serverUrl: string | null
  /** The account the group belongs to, for its "Name <email> host" heading. Null for local references and unavailable accounts. */
  account: { name: string; email: string } | null
  /** `sealed_other_build` only: the build whose lock key sealed it, by helper flavor; null (or absent) when it cannot be told. */
  sealedBy?: HelperFlavor | null
}
export type ServiceCredentialAttachmentState = 'ready' | 'missing' | 'incomplete' | 'local_use_not_allowed' | 'not_cached' | 'expired' | 'account_unavailable' | 'key_unavailable'
  /** OAuth: consent not finished yet, or the provider rejected the grant and the owner must reconnect. */
  | 'pending_authorization' | 'reauth_required'
  /** `oauth2_app`: its OAuth application is turned off on Cinna; only an administrator can fix it. */
  | 'app_disabled'
  /**
   * Credentials Lock Phase 2: sealed to the lock key (only locked agents used it) and attached to
   * an agent without the lock, which it delivers nothing to until it is unsealed (an unlock).
   */
  | 'sealed'
  /**
   * Credentials Lock Phase 2: sealed to a lock key this build cannot open (another build of Cinna
   * sharing the profile, another Mac, a restored backup). The values are still saved and the build
   * that sealed them can open them; here they must be entered again.
   */
  | 'sealed_other_build'
/**
 * One agent's Google connect in progress (New in Attach credential, or Reconnect), owned by main so it
 * survives the modal closing. `waiting`: the browser was opened and main polls Core's list. `failed`:
 * stopped with `error` (Core's refusal, `timeout`, `reauth_required`, …); Retry starts a new flow.
 * `attached`: the record is ready and attached; the renderer closes the modal and dismisses the flow.
 */
export interface OAuthConnectFlow {
  id: string
  agentId: string
  /** The account key the record lives in (an attach-options group key, never `'local'`). */
  group: string
  type: OAuthAuthorizableType
  /** The OAuth application an `oauth2_app` flow chose (a New, or renewing a record that had none; null for a record with its own, and for Google). */
  oauthAppId: string | null
  /** Who the user signs in with, for wording: "Google", or the OAuth application's name ("OAuth application" when unknown). */
  provider: string
  /** Core's record id once known (at once for a reconnect, after Core answers for a New). */
  credentialId: string | null
  /** True for a Reconnect of an existing record (attached, or the slot's not-ready owned record). */
  reconnect: boolean
  /**
   * The slot an Authorize from Finish setup or the composer started it for: an agent slot's name, or
   * `skill:<slot>` for a skill slot. Null for a flow started from the Credentials tab.
   */
  slot: string | null
  state: 'waiting' | 'failed' | 'attached'
  error: { code: string; message: string } | null
  /** Epoch ms: when polling gives up (Core's state expiry, at most 10 minutes). */
  expiresAt: number
}
/** One attach-picker section: local records, or one eligible account's cache. */
export interface ServiceCredentialAttachGroup {
  key: string; label: string; detail: string; error: string | null
  items: (ServiceCredentialDto & { attached: boolean })[]
}
export interface ServiceCredentialAttachOptions { groups: ServiceCredentialAttachGroup[] }
export interface ServiceCredentialEntry {
  id: string; name: string; type: string; notes: string | null; service_uri: string | null
  is_placeholder: boolean; credential_data: Record<string, unknown>
  /** Set on a token-less issued-key entry: `key_revoked` | `key_expired` | `key_paused`. */
  unavailable_reason?: string; key_status?: string
}
/** A `file` credential's content as Core's bundle and the broker carry it: never in `credential_data`. */
export interface ServiceCredentialSecretFile { filename: string; content_base64: string }
export interface ServiceCredentialBundle {
  id: string; revision: string; entry: ServiceCredentialEntry
  service_account_file: Record<string, unknown> | null; ssh_key: null
  /** A `file` credential's content (Core 1.30.0+); absent from an older Core's items and from every other type. */
  secret_file?: ServiceCredentialSecretFile | null
  /**
   * A local `api_token` record written since contract 1.39.0: its values as entered (template,
   * username template, params, declared fields), read back by Replace and Reveal. Main only, sealed
   * with the bundle; never rendered into a file or the broker's answer (they take `entry` only).
   */
  local_values?: Record<string, unknown>
}
/**
 * A credential the Finish setup dialog offers for a slot: a record in the active profile's account,
 * or one stored on this computer (only offered, never attached without asking).
 */
export interface CredentialSetupOption {
  /** The account key, or `'local'` for a record on this computer, as `setAttachments` takes it. */
  group: string
  /** Core's record id for an account record; the local record's id for `'local'`. */
  ref: string
  credential: ServiceCredentialDto
}
/**
 * One manifest credential slot, as the Finish setup dialog shows it. Names only, never a value.
 * `state` restates the scanner's verdict: `connected` and `env` are exactly the satisfied slots
 * (optional ones aside), so the dialog can never call ready what readiness calls missing.
 */
export interface CredentialSetupSlot {
  name: string
  /** The Service URI the manifest declares for it, if any. */
  serviceUri?: string
  type: string
  optional: boolean
  envPrefix: string | null
  /**
   * `connected`: its matching attachment is ready; `env`: no attachment and `.env` fills it (every name, or any name under `envPrefix` for a slot with no `fields`);
   * `account_unavailable`: its only matching attachment is stored under a Cinna account that cannot supply it now (named in `account`):
   * not missing, so nothing attaches another unasked; `other_build`: its attachment is sealed by another build of Cinna
   * (`sealed_other_build`): not missing either (nothing attaches a second record), not connected (the agent cannot read it);
   * else `missing`.
   */
  state: 'connected' | 'env' | 'account_unavailable' | 'other_build' | 'missing'
  /**
   * The attached record the slot is judged by — ready when `connected`, otherwise the reason it does not count.
   * `sealedBy`: as `ServiceCredentialAttachmentDto.sealedBy`, for `sealed_other_build`.
   */
  attached: { credential: ServiceCredentialDto; state: ServiceCredentialAttachmentState; sealedBy?: HelperFlavor | null } | null
  /** An `api_token` slot's `auth` / `declared_fields` (contract 1.39.0); absent when it declares neither. */
  apiToken?: ApiTokenSlotDeclaration
  /** `<envPrefix><FIELD>` names the slot reads from `credentials/.env`; empty when it declares no `fields`. */
  expectedKeys: string[]
  /** As `LocalAgentCredentialState.presentKeys`: for a slot with no `fields`, every set name under `envPrefix`. */
  presentKeys: string[]
  /** The active account's and this computer's records that fit, best first (the account's first within a tier); empty when connected. */
  options: CredentialSetupOption[]
  /**
   * When no usable record is offered: the best record that fits but would not be ready once attached
   * (values missing, a Google grant to redo, a refused key delivery), so the dialog can say why.
   */
  notReady: ServiceCredentialDto | null
  /**
   * `account_unavailable` only: the account the slot's credential comes from, as the composer's account row names it.
   * Never the record itself (`attached` is null then): an unavailable account's credential metadata stays in main.
   */
  account: UnavailableCredentialAccount | null
  /**
   * A missing (or held) Google OAuth slot: what `authorizeSlot` would do for it — `reconnect` an owned record that
   * fits it but whose grant is not ready (attached, or `notReady`), else `authorize` (create one with the
   * slot's Service URI). Null for any other slot, or one that is not missing.
   */
  oauth: SlotOAuthAction | null
  /**
   * Set when `authorizeSlot` would renew an `oauth2_app` record that has an application: its name (else the
   * record's). Nothing is chosen from the account's list then.
   */
  renewsApp?: string
  /**
   * The Service URI, when a skill or plugin of the agent declares a slot of the same type and this slot's declared
   * `service_uri`: one credential, listed in `skillSlots` too. An `oauth2_app` sign-in from either is matched alike.
   */
  skillSlot?: string
}
/** What Authorize does for a missing Google OAuth slot (see `CredentialSetupSlot.oauth`). */
export type SlotOAuthAction = 'authorize' | 'reconnect'
/**
 * Per slot answer of Core's `POST /skills/packages/{uuid}/revisions/{n}/provision-local`.
 * `shared` / `already_shared`: the publisher's credential is now listed for this account;
 * `user_provides`: the user brings their own; `not_shareable` / `not_allowed_locally`: the
 * publisher provides it, but not for this computer.
 */
export type SkillProvisionOutcome = 'shared' | 'already_shared' | 'user_provides' | 'not_shareable' | 'not_allowed_locally'
export interface SkillProvisionSlot { slot: string; type: string; providedBy: string; outcome: SkillProvisionOutcome; credentialId: string | null }
/**
 * A credential slot the agent's skills declare (`credentials:` in a deliverable skill's SKILL.md),
 * one per `(slot, type)`. The slot is the Service URI the skill finds its credential by; only an
 * attached record of that type with exactly that Service URI fills it (strict, as Core's).
 * Never blocks the agent: a script fails at call time instead.
 */
export interface CredentialSetupSkillSlot {
  /** The Service URI the skill asks for (`by_slot` / `require_slot`). */
  slot: string
  type: string
  /** The skills that declare it, by name. */
  skills: string[]
  /**
   * The delivered marketplace plugins that declare it (their `.cinna-plugin/plugin.json` or one of
   * their skills), by pin name; `[]` when only the agent's skills do.
   */
  plugins: string[]
  /** A marketplace plugin or a marketplace skill is among the declaring ones (`collectSkillSlots`). */
  marketplace: boolean
  /** The first declaring skill's (else plugin's) description of it, if any. */
  description: string | null
  /** An `api_token` slot's `auth` / declared fields from a plugin manifest (contract 1.39.0, C5), merged; absent when none declares them. */
  apiToken?: ApiTokenSlotDeclaration
  /** `connected`: a strictly matching attachment is ready; `env`: only authored skills declare it and `credentials/.env` fills the agent's own slot for it (that slot's state stands for it); `account_unavailable`: held, and `other_build`: sealed by another build, as `CredentialSetupSlot.state`. */
  state: 'connected' | 'env' | 'account_unavailable' | 'other_build' | 'missing'
  /** The strictly matching attachment the slot is judged by, ready when `connected`; `sealedBy` as `CredentialSetupSlot.attached`. */
  attached: { credential: ServiceCredentialDto; state: ServiceCredentialAttachmentState; sealedBy?: HelperFlavor | null } | null
  /** An attached record with this Service URI but another type: the skill's `by_slot` would find it, and it does not fit. */
  typeMismatch: ServiceCredentialDto | null
  /** As `CredentialSetupSlot.account`. */
  account: UnavailableCredentialAccount | null
  /**
   * When nothing fits: an account record of the slot's type and Service URI that this
   * computer may not use (Allow local use is off), so the dialog can say why it is not offered.
   */
  notLocal: ServiceCredentialDto | null
  /**
   * When no usable record is offered: the best record that fits but would not be ready once attached
   * (values missing, a Google grant to redo, a refused key delivery), so the dialog can say why.
   */
  notReady: ServiceCredentialDto | null
  /** The active account's and this computer's records that fit strictly, best first (the account's first within a tier); empty when connected. */
  options: CredentialSetupOption[]
  /** What the last `provision-local` call this app session answered for this slot, if any. */
  provision: SkillProvisionOutcome | null
  /** As `CredentialSetupSlot.renewsApp`. */
  renewsApp?: string
  /** As `CredentialSetupSlot.oauth`, for this skill slot (`authorizeSlot` takes it as `skill:<slot>`). */
  oauth: SlotOAuthAction | null
}
export interface CredentialSetupDto {
  slots: CredentialSetupSlot[]
  /** The skills' slots, apart from the agent's own: they never decide `setupNeeded`. */
  skillSlots: CredentialSetupSkillSlot[]
  /** A required slot is still unsatisfied (the agent reads `credentials_needed`). */
  setupNeeded: boolean
  /** The active profile has an eligible Cinna account, so a Google OAuth slot can be authorized from here. */
  oauthAccount: boolean
}
/** The skill or plugin slot that is the same credential as this agent slot (`CredentialSetupSlot.skillSlot`), or null. */
export function pairedSkillSlot(setup: Pick<CredentialSetupDto, 'skillSlots'>, slot: Pick<CredentialSetupSlot, 'type' | 'skillSlot'>): CredentialSetupSkillSlot | null {
  return slot.skillSlot ? setup.skillSlots.find((s) => s.type === slot.type && s.slot === slot.skillSlot) ?? null : null
}
/**
 * The key an agent slot signs in under (`authorizeSlot`, and the flow's `slot`): its skill or plugin slot's when it has
 * one, so a sign-in started from any surface is the same one; else its name. Its name too when skills declare that
 * Service URI with several OAuth types, where `skill:<slot>` could mean another type.
 */
export function slotSignInKey(setup: Pick<CredentialSetupDto, 'skillSlots'>, slot: Pick<CredentialSetupSlot, 'name' | 'type' | 'skillSlot'>): string {
  const paired = pairedSkillSlot(setup, slot)
  return paired && setup.skillSlots.filter((s) => s.slot === paired.slot && isOAuthAuthorizableType(s.type)).length === 1 ? `skill:${paired.slot}` : slot.name
}
/**
 * Every key a sign-in for this agent slot may run under: {@link slotSignInKey} first, then the ones it had or takes when
 * a plugin declaring it too is added or removed while the sign-in waits.
 */
export function slotSignInKeys(setup: Pick<CredentialSetupDto, 'skillSlots'>, slot: Pick<CredentialSetupSlot, 'name' | 'type' | 'skillSlot' | 'serviceUri'>): string[] {
  return [...new Set([slotSignInKey(setup, slot), slot.name, ...(slot.serviceUri ? [`skill:${slot.serviceUri}`] : [])])]
}
/**
 * Why an account a local agent's credentials come from cannot supply them now:
 * `signed_out` (logged out this session; a non-current Cinna profile with no stored tokens, from a
 * Sign Out that kept this device's data or a session revoked while it was current and then switched
 * away from, since Switch + sign in is the action either way; or no identity it can be read as), `locked` (a password
 * profile not unlocked this session), `session_expired` (its stored tokens name no account; on the
 * current profile, re-authentication fixes it), `removed` (the profile was deleted), `other_profile`
 * (an AI credential provisioned to a profile that is not the current one: those follow the profile)
 * and `unknown` (no profile on this computer is known to hold that account).
 */
export type UnavailableAccountReason = 'signed_out' | 'locked' | 'session_expired' | 'removed' | 'other_profile' | 'unknown'
/**
 * One account a local folder agent takes credentials from that cannot supply them now. Counts only:
 * the names and types of an unavailable account's credentials are never sent (a locked profile's
 * credential metadata stays hidden).
 */
export interface UnavailableCredentialAccount {
  /** The account key (`sha256(origin + "\n" + sub)[:16]`), or `user:<id>` for a profile whose key is not known. */
  key: string
  /** The profile behind it; null when none is known. A `removed` profile's id no longer exists. */
  userId: string | null
  /** As accounts are named elsewhere: the Cinna full name, else the profile's display name; null when unknown. */
  name: string | null
  /** The profile's username (the email it signs in with); null when unknown. */
  email: string | null
  /** The server's host, for "Name (email · host)"; null when unknown. */
  host: string | null
  reason: UnavailableAccountReason
  /** The profile is the current one (its session expired): Re-authenticate, not Switch. */
  current: boolean
  /** How many of the agent's attached Core credentials are stored under this account. */
  credentials: number
  /** The agent's AI credential (OpenCode runtime, the machine pin, Claude API Token mode) was provisioned to this account's profile. */
  aiCredential: boolean
}
export interface AgentCredentialAccounts { accounts: UnavailableCredentialAccount[] }
/**
 * A credential attached without asking after a Get, Update or Use the team's version.
 * `skill: true` for a skill slot, whose `slot` is a Service URI and may equal an agent slot's name.
 */
export interface AutoAttachedCredential { slot: string; credentialName: string; skill?: true }
/**
 * `SERVICE_CREDENTIALS_CHANGED`'s payload. A credential change carries the current profile's sync
 * state; `autoAttached` is set when main filled an agent's skill slots without asking in the background
 * (after Add to agent or Update of a catalog skill, or a sharing verb's pinned-skill fetch), for
 * Finish setup's "Connected automatically".
 */
export interface ServiceCredentialsChangedPayload {
  lastSync?: number | null
  error?: string | null
  autoAttached?: { agentId: string; items: AutoAttachedCredential[] }
  /**
   * After Add to agent or Update of a skill or a marketplace plugin: main's background fill of the
   * agent's skill slots has settled (attached something, nothing, or was refused). The renderer
   * reads what is still missing from the agent's own DTO; main only names what to prompt for —
   * skill names, or `plugin:<pin name>` for a plugin (its `LocalAgentDto.pluginCredentials` entry).
   * A skill name never holds a `:`, so the two cannot collide.
   */
  skillSlotsSettled?: { agentId: string; skills: string[] }
}
/** `skillSlotsSettled.skills`' name for a marketplace plugin: `plugin:<pin name>`. */
export const PLUGIN_SETTLE_PREFIX = 'plugin:'
export function pluginSettleKey(pluginName: string): string { return `${PLUGIN_SETTLE_PREFIX}${pluginName}` }
export type ServiceCredentialResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string }
