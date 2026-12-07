import type { ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ExternalLink, Laptop, User, Users, XCircle } from 'lucide-react'
import { describeOpenExternalFailure } from '../../hooks/useSystem'
import { unwrapIpcError } from '../../utils/ipcError'
import { secretFileSizeText, shortSha256 } from '../../utils/secretFile'
import { credentialTypeIcon, credentialTypeName } from './LocalCredentialForm'
import { SettingsBadge, SettingsIconButton } from './SettingsLayout'
import type { AccountReference, CredentialHealth, CredentialOwnership } from './credentialPresentation'

const toneIcon = { ok: CheckCircle2, warning: AlertTriangle, error: XCircle }
const toneColor = { ok: 'text-[var(--color-success)]', warning: 'text-[var(--color-warning)]', error: 'text-[var(--color-danger)]' }
const ownershipIcon = { owned: User, shared: Users, local: Laptop }

/** A glyph that carries a sentence: `title` for the pointer, `role="img"` + name for everyone else. */
function Glyph({ label, className, children }: { label: string; className: string; children: ReactNode }): React.JSX.Element {
  return <span role="img" aria-label={label} title={label} className={`inline-flex shrink-0 ${className}`}>{children}</span>
}

/** The row's status glyph, also used on the attach picker's cards. */
export function CredentialStatusGlyph({ health, size = 14 }: { health: CredentialHealth; size?: number }): React.JSX.Element {
  const Icon = toneIcon[health.tone]
  return <Glyph label={health.label} className={toneColor[health.tone]}><Icon size={size} aria-hidden /></Glyph>
}

/** Who holds the record, as an icon whose name is the sentence. */
export function CredentialOwnershipGlyph({ ownership, size = 14 }: { ownership: CredentialOwnership; size?: number }): React.JSX.Element {
  const Icon = ownershipIcon[ownership.kind]
  return <Glyph label={ownership.label} className="text-[var(--color-text-muted)]"><Icon size={size} aria-hidden /></Glyph>
}

/**
 * An account in its standard form, "Name <email> host", everywhere a
 * credential list names one: the remote settings header and the agent's
 * attachment groups. The host opens the server in the browser.
 *
 * `squeezeEmail` (a narrow line, such as Finish setup's held slot) truncates
 * the email first, so the name and the host stay readable; the name gives way
 * only once the email is gone, and the host never does.
 */
export function AccountReferenceLabel({ reference, onError, className = '', squeezeEmail = false }: {
  reference: AccountReference; onError: (message: string) => void; className?: string; squeezeEmail?: boolean
}): React.JSX.Element {
  if (squeezeEmail) {
    return <span className={`flex min-w-0 items-baseline gap-[0.25em] ${className}`}>
      {/* The spaces between parts are for the text (copy, a screen reader): a flex line drops them, the gap draws them. */}
      <span className="min-w-0 truncate text-[var(--color-text-secondary)]">{reference.name}</span>
      {reference.email && <>{' '}<span data-part="email" className="min-w-0 shrink-[1000] truncate">&lt;{reference.email}&gt;</span></>}
      {' '}<a href={reference.serverUrl} title={reference.serverUrl} className="shrink-0 text-[var(--color-accent)] hover:underline"
        onClick={e => { e.preventDefault(); void openExternalUrl(reference.serverUrl, onError) }}>{reference.host}</a>
    </span>
  }
  return <span className={`min-w-0 truncate ${className}`}>
    <span className="text-[var(--color-text-secondary)]">{reference.name}</span>
    {reference.email && <> &lt;{reference.email}&gt;</>}
    {' '}<a href={reference.serverUrl} title={reference.serverUrl} className="text-[var(--color-accent)] hover:underline"
      onClick={e => { e.preventDefault(); void openExternalUrl(reference.serverUrl, onError) }}>{reference.host}</a>
  </span>
}

/** Opens a URL in the browser, reporting a refused open (`{ success: false }`) or a thrown IPC error. True when it opened. */
export async function openExternalUrl(url: string, onError: (message: string) => void): Promise<boolean> {
  try {
    const result = await window.api.system.openExternal(url)
    if (!result.success) { onError(describeOpenExternalFailure(result.error)); return false }
    return true
  } catch (err) { onError(unwrapIpcError(err)); return false }
}

/** "Manage" for a cloud record: opens Core's page for that credential. */
export function ManageCredentialButton({ name, url, onError, disabled }: { name: string; url: string; onError: (message: string) => void; disabled?: boolean }): React.JSX.Element {
  return <SettingsIconButton disabled={disabled} aria-label={`Manage ${name}`} title="Manage on the remote" onClick={() => void openExternalUrl(url, onError)}>
    <ExternalLink size={14} />
  </SettingsIconButton>
}

/**
 * One service credential, the same in every list: type icon, name, type badge,
 * status, ownership, Service URI, then the row's actions on the right. Every
 * element is one line and fixed-size, so no state change moves a neighbour.
 * `typeTitle` carries facts about the type (an issued key's producer) as the
 * badge's and icon's tooltip, so every row keeps one line. A name that is the
 * type's own (Core names a Google record after its type) drops the badge rather
 * than say it twice; `account`, the Google account a record was granted for,
 * stands right after it, so it lands in the badge's place when there is none.
 *
 * `expandable` makes the header toggle a body below it (the local list's edit
 * form). The toggle is a real button for keyboard use; the whole header also
 * takes the click, and `actions` stop their clicks from reaching it.
 */
export function CredentialRow({ name, type, typeTitle, badge, serviceUri, account, slot, file, health, ownership, actions, expandable, compact = false, children }: {
  name: string
  type?: string
  /** A badge right after the type badge (a `SettingsBadge`: Protected, for a record Credentials Lock keeps). */
  badge?: ReactNode
  /** Tooltip and accessible name of the type icon, when it says more than the badge. */
  typeTitle?: string
  serviceUri?: string | null
  /** The account an OAuth record was granted for (`oauthAccountLabel`); null before consent and for other types. */
  account?: string | null
  /** The declared slot the record serves (Protected values), as inline code in the account's place; `title` says more. */
  slot?: { name: string; title?: string } | null
  /** A Secret file's facts (never its content): its size, and its SHA-256 as short code with the whole hash in `title`. */
  file?: { size: number; sha256: string } | null
  health: CredentialHealth
  ownership?: CredentialOwnership | null
  actions?: ReactNode
  /** `disabled` locks the toggle while another form holds unsaved input. */
  expandable?: { expanded: boolean; onToggle: () => void; disabled?: boolean }
  /**
   * The app-chrome scale, for a row inside a dialog on an agent page (Finish
   * setup): a `text-xs` name, `text-[11px]` Service URI, tighter padding and
   * 14px glyphs. Settings rows leave it off.
   */
  compact?: boolean
  children?: ReactNode
}): React.JSX.Element {
  const TypeIcon = type ? credentialTypeIcon(type) : null
  const typeName = type ? credentialTypeName(type) : '', titled = !!typeTitle && typeTitle !== typeName
  const content = <>
    {TypeIcon && (titled
      ? <Glyph label={typeTitle} className="text-[var(--color-accent)]"><TypeIcon size={compact ? 14 : 16} aria-hidden /></Glyph>
      : <TypeIcon size={compact ? 14 : 16} aria-hidden className="shrink-0 text-[var(--color-accent)]" />)}
    <span title={name} className={`min-w-0 shrink truncate font-medium ${compact ? 'text-xs' : 'text-[14px]'}`}>{name}</span>
    {type && typeName !== name && <SettingsBadge title={titled ? typeTitle : undefined}>{typeName}</SettingsBadge>}
    {badge}
    {account && <span title={account} className={`min-w-0 shrink-[2] truncate text-[var(--color-text-muted)] ${compact ? 'text-[11px]' : 'text-[12px]'}`}>{account}</span>}
    {slot && <code data-credential-slot title={slot.title ?? slot.name} className={`min-w-0 shrink-[2] truncate font-mono text-[var(--color-text-muted)] ${compact ? 'text-[11px]' : 'text-[12px]'}`}>{slot.name}</code>}
    {file && <>
      <span data-credential-file-size className={`shrink-0 tabular-nums text-[var(--color-text-muted)] ${compact ? 'text-[11px]' : 'text-[12px]'}`}>{secretFileSizeText(file.size)}</span>
      <code data-credential-sha256={file.sha256} title={`SHA-256 ${file.sha256}`} className={`min-w-0 shrink-[2] truncate font-mono text-[var(--color-text-muted)] ${compact ? 'text-[11px]' : 'text-[12px]'}`}>{shortSha256(file.sha256)}</code>
    </>}
    <CredentialStatusGlyph health={health} size={compact ? 12 : 14} />
    {ownership && <CredentialOwnershipGlyph ownership={ownership} size={compact ? 12 : 14} />}
    {serviceUri && <code title={`Service URI: ${serviceUri}`} className={`min-w-0 shrink-[2] truncate rounded bg-[var(--color-bg-tertiary)] px-1.5 py-px font-mono text-[var(--color-text-secondary)] ${compact ? 'text-[11px]' : 'text-[12px]'}`}>{serviceUri}</code>}
  </>
  const actionBox = actions ? <div className="flex shrink-0 items-center gap-1.5" onClick={e => e.stopPropagation()}>{actions}</div> : null
  return <div className="overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]">
    {expandable
      ? <div className={`flex items-center gap-2 px-4 py-2.5 transition-colors ${expandable.disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-[var(--color-bg-hover)]'}`} onClick={() => { if (!expandable.disabled) expandable.onToggle() }}>
        {/* No onClick of its own: its click (and Enter/Space) bubbles to the header. */}
        <button type="button" aria-expanded={expandable.expanded} disabled={expandable.disabled} className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]">{content}</button>
        {actionBox}
        <ChevronDown size={14} aria-hidden className={`shrink-0 text-[var(--color-text-muted)] transition-transform duration-200 ${expandable.expanded ? 'rotate-180' : ''}`} />
      </div>
      : <div className={`flex items-center gap-2 ${compact ? 'px-3 py-1.5' : 'px-4 py-2.5'}`}><div className="flex min-w-0 flex-1 items-center gap-2">{content}</div>{actionBox}</div>}
    {children}
  </div>
}
