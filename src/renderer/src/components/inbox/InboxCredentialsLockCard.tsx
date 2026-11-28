import { useState } from 'react'
import { credentialsLockMissText, credentialsLockedInboxTitle, type CredentialsLockedInboxItem } from '../../../../shared/inbox'
import { useOpenAgentPage } from '../../hooks/useOpenAgentPage'
import { unwrapIpcError } from '../../utils/ipcError'
import { useCatalogType } from '../agents/catalogSurface'

/** Words of the card: a scheduled run of a locked agent that nobody unlocked. */
export const CREDENTIALS_LOCK_INBOX_TEXT = {
  title: credentialsLockedInboxTitle,
  body: (item: CredentialsLockedInboxItem): string => {
    const asked = item.credentialNames.length ? ` It asked for ${item.credentialNames.join(', ')}.` : ''
    // A prompt run's turn may have finished without them: it ran, not necessarily failed.
    return `“${item.scheduleName}” ${item.runKind === 'prompt' ? 'ran' : 'failed'} while they stayed locked: ${credentialsLockMissText(item.reason)}${asked}`
  },
  badge: 'Credentials Lock',
  dismiss: 'Dismiss',
  dismissed: 'Dismissed.',
  dismissFailed: 'The card could not be dismissed.'
} as const

const SECONDARY =
  'inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-2.5 py-1 text-[11px] font-medium ' +
  'text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)] aria-disabled:opacity-60'
const LINK = 'font-medium text-[var(--color-accent)] transition-colors hover:text-[var(--color-accent-hover)]'

/**
 * "<Agent>’s credentials stayed locked during a scheduled run": a scheduled command's
 * read of a locked agent's credentials was refused, missed its hold or was cut by a
 * lock, and the run then failed with nobody watching, or a scheduled prompt's turn had such
 * a read however it ended (Credentials Lock, L4). In the GitHub
 * card's shell: the agent's name opens its page, the body line says which schedule and
 * why, on one line whatever it says, and Dismiss puts it away. A refusal to dismiss
 * goes on its own line under the button (rule 6); a dismissed card stays, saying so,
 * while the Inbox is open (`InboxView` retains it).
 */
export function CredentialsLockedCard({
  item,
  onActed
}: {
  item: CredentialsLockedInboxItem
  onActed: (item: CredentialsLockedInboxItem) => void
}): React.JSX.Element {
  const type = useCatalogType()
  const openAgentPage = useOpenAgentPage()
  const [dismissed, setDismissed] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const title = CREDENTIALS_LOCK_INBOX_TEXT.title(item.agentName)
  const body = CREDENTIALS_LOCK_INBOX_TEXT.body(item)
  const dismiss = (): void => {
    if (dismissing) return
    onActed(item)
    setError(null)
    setDismissing(true)
    void window.api.credentialsLock.dismissInbox(item.id)
      // Gone already (another window dismissed it) is dismissed all the same.
      .then((result) => { if (result.ok || result.code === 'not_found') setDismissed(true); else setError(CREDENTIALS_LOCK_INBOX_TEXT.dismissFailed) })
      .catch((e) => setError(unwrapIpcError(e, CREDENTIALS_LOCK_INBOX_TEXT.dismissFailed)))
      .finally(() => setDismissing(false))
  }
  return (
    <article aria-label={title} className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/40 px-3 py-2.5">
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-[var(--color-text)]" title={title}>
            <button type="button" onClick={() => openAgentPage({ id: item.agentId })} title={`Open ${item.agentName}`} className={LINK}>
              {item.agentName}
            </button>
            ’s credentials stayed locked during a scheduled run
          </div>
          <p className="mt-0.5 truncate text-[11px] text-[var(--color-text-secondary)]" title={body}>{body}</p>
        </div>
        <span className={`inline-flex shrink-0 items-center rounded bg-[var(--color-bg-tertiary)] px-1.5 py-px ${type.meta} font-medium text-[var(--color-text-secondary)]`}>
          {CREDENTIALS_LOCK_INBOX_TEXT.badge}
        </span>
      </div>
      {dismissed ? (
        <p role="status" className="mt-2 text-[11px] text-[var(--color-text-secondary)]">{CREDENTIALS_LOCK_INBOX_TEXT.dismissed}</p>
      ) : (
        <div className="mt-2 flex items-center gap-2">
          <button type="button" className={SECONDARY} aria-disabled={dismissing || undefined} aria-busy={dismissing} onClick={dismiss}>
            {CREDENTIALS_LOCK_INBOX_TEXT.dismiss}
          </button>
        </div>
      )}
      {!dismissed && error && <p role="alert" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{error}</p>}
    </article>
  )
}
