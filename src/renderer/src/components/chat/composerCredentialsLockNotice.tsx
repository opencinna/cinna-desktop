import { AlertTriangle, Loader2, Lock, LockOpen, MessageSquare, ShieldCheck } from 'lucide-react'
import { Fragment, useState, type ReactNode } from 'react'
import type { LocalAgentDto } from '../../../../shared/localAgents'
import type { CredentialsLockStatusDto, CredentialsOutsideItem } from '../../../../shared/credentialsLock'
import {
  credentialsLockErrorText,
  credentialsLockResultText,
  useCredentialsLockStatus,
  useDismissProtectedNotice,
  useUnlockCredentials
} from '../../hooks/useCredentialsLock'
import {
  agentCanFix,
  namesList,
  outsideCountText,
  outsideDetailsTitle,
  outsideItemText,
  outsideReasonText,
  shownNames,
  tellAgentOutsideItemsMessage,
  tellAgentProtectedMessage
} from '../../utils/credentialsLockText'
import { NoticeButton, StableLabel, type ComposerNotice } from './ComposerNoticePanel'

/** "Waiting for you to unlock Ledger’s credentials" (plan §3.2 step 3). */
export function credentialsLockWaitingText(agentName: string): string {
  return `Waiting for you to unlock ${agentName}’s credentials`
}

/**
 * The composer's row while a locked agent's script waits on the user: a read
 * is held in main (`pending`), and the system prompt may have been missed or
 * dismissed. **Unlock** raises it again; one already up is joined
 * (`prompt_open`), which is no failure: the sentence says where to confirm. A refusal
 * goes into the row's own sentence slot (rule 19). The row leaves when the
 * held reads are answered, whichever way.
 *
 * Built like the vault-locked row: a warning, the lock icon, one sentence and
 * one button whose label swaps in a fixed-width slot.
 */
export function useCredentialsLockNotice(folder: LocalAgentDto | null): ComposerNotice | null {
  const agentId = folder && !folder.vault ? folder.id : null
  const { data: status } = useCredentialsLockStatus(agentId)
  const unlock = useUnlockCredentials()
  // The wait the last Unlock was pressed for: its answer is said only against that wait,
  // and the mutation is never reset under a press still in flight.
  const [askedFor, setAskedFor] = useState<string | null>(null)
  const pending = !!status?.enabled && status.pending !== null
  if (!folder || !agentId || !pending) return null

  const wait = `${agentId}:${status!.pending!.since}`
  const busy = unlock.isPending && unlock.variables === agentId
  const current = askedFor === wait && !busy
  const result = current ? unlock.data : undefined
  const failure = current && unlock.error
    ? credentialsLockErrorText(unlock.error)
    : result && !result.ok && result.code !== 'prompt_open'
      ? result.code === 'denied' ? 'you did not confirm.' : credentialsLockResultText(result)
      : null
  const sentence = credentialsLockWaitingText(folder.name)
  // A prompt already up is joined, not an error: the row says where it is.
  const promptOpen = result && !result.ok && result.code === 'prompt_open'
    ? (status!.method === 'system' ? 'Confirm in the open Touch ID sheet.' : 'Confirm in the open Cinna dialog.')
    : null
  const text = failure ? `${sentence}. Couldn't unlock — ${failure}` : promptOpen ? `${sentence}. ${promptOpen}` : sentence
  const names = status?.pending?.credentialNames ?? []
  return {
    key: 'credentials-lock',
    tone: 'warning',
    icon: Lock,
    text,
    title: names.length ? `${text} (${names.join(', ')})` : text,
    action: (
      <NoticeButton
        aria-disabled={busy || undefined}
        aria-busy={busy}
        onClick={() => {
          if (busy) return
          setAskedFor(wait)
          unlock.mutate(agentId)
        }}
      >
        <StableLabel
          pending={busy}
          label={<><LockOpen size={12} aria-hidden="true" />Unlock</>}
          pendingLabel={<><Loader2 size={12} className="animate-spin" aria-hidden="true" />Unlocking…</>}
        />
      </NoticeButton>
    )
  }
}

/** Inline code for a name in a notice's sentence. */
function Name({ children }: { children: string }): React.JSX.Element {
  return <code className="font-mono">{children}</code>
}

/** "`A` and `B`", "`A`, `B` and 2 more" as the sentence shows them. */
function namesNode(names: readonly string[]): ReactNode {
  const { shown, more } = shownNames(names)
  const parts: ReactNode[] = shown.map((name) => <Name key={name}>{name}</Name>)
  if (more > 0) return <>{parts[0]}, {parts[1]} and {more} more</>
  return parts.map((part, index) => (
    <Fragment key={index}>{index > 0 && (index === parts.length - 1 ? ' and ' : ', ')}{part}</Fragment>
  ))
}

/** The row's one action, sending the agent its ready-made message: "Tell agent", named in full for the pointer and a screen reader. */
function TellAgentButton({ title, onClick }: { title: string; onClick: () => void }): React.JSX.Element {
  return (
    <NoticeButton data-credentials-lock-tell title={title} aria-label={title} onClick={onClick}>
      <MessageSquare size={12} aria-hidden="true" />{TELL_AGENT_LABEL}
    </NoticeButton>
  )
}

/** The composer row's action label (rule 20: a verb and its object, short). */
export const TELL_AGENT_LABEL = 'Tell agent'

/** The outside row's sentence: one item with its reason, or how many with the list in `title`. */
export function outsideNoticeText(items: readonly CredentialsOutsideItem[]): { text: ReactNode; title: string } {
  if (items.length === 1) {
    const item = items[0]
    return { text: <><Name>{item.name}</Name> stays in credentials/.env: {outsideReasonText(item)}</>, title: outsideItemText(item) }
  }
  return { text: outsideCountText(items.length), title: `${outsideCountText(items.length)}:\n${outsideDetailsTitle(items)}` }
}

/**
 * Credentials Lock round 2 in the composer (§3.2): what the automatic protection did, or what it
 * could not protect. One row at a time, built like every row in the panel (rule 19): a sentence,
 * one labelled action (rule 20), and for the protection notice a dismiss icon. Something left
 * outside the lock (a warning) wins over a protection that already happened (an accent row, the
 * panel's tone for news that is not a problem).
 *
 * **Tell agent** hands `tellAgent` a ready-made message, which the composer sends as the
 * user's next message (or puts after a draft): offered where the agent can fix the cause (a slot
 * to declare, complete or fix) and after a protection; not for a slot that already has a
 * credential or a type Cinna does not store, which the agent cannot change.
 */
export function credentialsProtectionNotice(
  status: CredentialsLockStatusDto | null | undefined,
  tellAgent: ((text: string) => void) | null,
  onDismissProtected: (id: string) => void
): ComposerNotice | null {
  if (!status?.enabled) return null
  const outside = status.outside ?? []
  if (outside.length > 0) {
    const { text, title } = outsideNoticeText(outside)
    const fixable = outside.some(agentCanFix)
    return {
      key: 'credentials-lock-outside',
      tone: 'warning',
      icon: AlertTriangle,
      text: <span data-credentials-lock-notice="outside">{text}</span>,
      title,
      singleLine: true,
      action: fixable && tellAgent
        ? <TellAgentButton title="Tell the agent: send it a message asking it to fix this" onClick={() => tellAgent(tellAgentOutsideItemsMessage(outside))} />
        : undefined
    }
  }
  const notice = status.protectedNotice
  if (!notice || notice.names.length === 0) return null
  const title = `Protected ${namesList(notice.names)}`
  return {
    key: 'credentials-lock-protected',
    tone: 'accent',
    icon: ShieldCheck,
    panelLabel: 'Credentials Lock',
    text: <span data-credentials-lock-notice="protected">Protected {namesNode(notice.names)}</span>,
    title,
    singleLine: true,
    action: tellAgent
      ? <TellAgentButton title="Tell the agent: send it a message about the protected values" onClick={() => {
          tellAgent(tellAgentProtectedMessage(notice))
          // Said: the notice has done its job.
          onDismissProtected(notice.id)
        }} />
      : undefined,
    onDismiss: () => onDismissProtected(notice.id),
    dismissLabel: 'Dismiss the protection notice'
  }
}

/** {@link credentialsProtectionNotice} for the composer's folder agent. */
export function useCredentialsProtectionNotice(folder: LocalAgentDto | null, tellAgent: ((text: string) => void) | null): ComposerNotice | null {
  const agentId = folder && !folder.vault ? folder.id : null
  const { data: status } = useCredentialsLockStatus(agentId)
  const dismiss = useDismissProtectedNotice()
  if (!agentId) return null
  return credentialsProtectionNotice(status, tellAgent, (id) => dismiss.mutate({ agentId, id }))
}
