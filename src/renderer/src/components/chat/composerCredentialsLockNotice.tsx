import { AlertTriangle, Loader2, Lock, LockOpen, MessageSquare, RefreshCw, ShieldCheck } from 'lucide-react'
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
  credentialFileCall,
  namesList,
  needsHelperUpdate,
  outsideCountNoun,
  outsideNoticeSentence,
  outsideReasonText,
  outsideStaysText,
  shownNames,
  tellAgentOutsideItemsMessage,
  tellAgentProtectedMessage,
  tellAgentTitle
} from '../../utils/credentialsLockText'
import { UPDATE_CREDENTIAL_HELPER_TITLE, UPDATE_HELPER_LABEL, useUpdateCredentialHelper } from '../agents/local/UpdateCredentialHelperButton'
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
    holdDismiss: true,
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

/**
 * The row's one action, sending the agent its ready-made message: "Tell agent". Its name says it
 * sends the agent a message; its tooltip shows that message, so the user reads it before it goes.
 */
function TellAgentButton({ name, message, onClick }: { name: string; message: string; onClick: () => void }): React.JSX.Element {
  return (
    <NoticeButton data-credentials-lock-tell title={tellAgentTitle(message)} aria-label={name} onClick={onClick}>
      <MessageSquare size={12} aria-hidden="true" />{TELL_AGENT_LABEL}
    </NoticeButton>
  )
}

/** The composer row's action label (rule 20: a verb and its object, short). */
export const TELL_AGENT_LABEL = 'Tell agent'
/** The buttons' accessible names: the label first, then what it does. */
export const TELL_AGENT_OUTSIDE_NAME = 'Tell agent: send the agent a message asking it to fix this'
export const TELL_AGENT_PROTECTED_NAME = 'Tell agent: send the agent a message about the protected values'

/**
 * The outside row's sentence, a message for the user: what is outside the lock and why, in the
 * row itself (the names as code). Several items name up to two with their reasons and how many
 * more; the title ({@link outsideNoticeSentence}) lists every one in the same words.
 */
export function outsideNoticeText(items: readonly CredentialsOutsideItem[]): { text: ReactNode; title: string } {
  const title = outsideNoticeSentence(items)
  if (items.length === 1) {
    const item = items[0]
    return { text: <><Name>{item.name}</Name> is outside the Credentials Lock: {outsideReasonText(item)}, {outsideStaysText(item)}.</>, title }
  }
  const { shown, more } = shownNames(items.map((item) => item.name))
  const parts = shown.map((name, index) => <Fragment key={index}>{index > 0 && ', '}{more === 0 && index === shown.length - 1 && 'and '}<Name>{name}</Name> because {outsideReasonText(items[index])}</Fragment>)
  return { text: <>{outsideCountNoun(items)} are outside the Credentials Lock: {parts}{more > 0 && `, and ${more} more`}.</>, title }
}

/** The outside row's opening alone, "`FOO` is outside the Credentials Lock." (names as code): the sentence a failure follows. */
function outsideLeadNode(items: readonly CredentialsOutsideItem[]): ReactNode {
  return items.length === 1
    ? <><Name>{items[0].name}</Name> is outside the Credentials Lock.</>
    : <>{outsideCountNoun(items)} are outside the Credentials Lock.</>
}

/** The composer's way to update the credential helper (P4): {@link useUpdateCredentialHelper}'s state, offered only where a file needs it. */
export interface NoticeHelperUpdate {
  ready: boolean
  pending: boolean
  failure: string | null
  run: () => void
}

/**
 * "`signing.pem` is outside the Credentials Lock. Couldn't update the credential helper — <why>": a
 * failed update said in the row's own sentence (rule 19), after the short opening, so it fits the
 * row's two lines instead of landing on a clipped third. The title keeps the full account.
 */
function withHelperFailure(items: readonly CredentialsOutsideItem[], base: { text: ReactNode; title: string }, failure: string | null): { text: ReactNode; title: string } {
  if (!failure) return base
  const tail = ` Couldn't update the credential helper — ${failure}`
  return { text: <>{outsideLeadNode(items)}{tail}</>, title: `${base.title}\n${tail.trim()}` }
}

/**
 * What a protected Secret file adds to the sentence: ": read it with credential_file_path()" ("them"
 * for several files, "files" beside values). The call is said without its argument, so the line keeps
 * it whole (rule 20); the title names each file's full call.
 */
function fileReadText(names: readonly string[], files: readonly string[]): { node: ReactNode; plain: string } {
  const what = files.length < names.length ? 'files' : files.length === 1 ? 'it' : 'them'
  const reads = files.map((name) => `${name} with ${credentialFileCall(name)}`)
  return {
    node: <>: read {what} with <Name>credential_file_path()</Name></>,
    plain: `. Scripts read ${namesList(reads)}`
  }
}

/**
 * Credentials Lock round 2 in the composer (§3.2): what the automatic protection did, or what it
 * could not protect. One row at a time, built like every row in the panel (rule 19): a sentence,
 * one labelled action (rule 20), and for the protection notice a dismiss icon, whose slot every
 * credentials-lock row holds (`holdDismiss`) so their actions line up. Something left
 * outside the lock (a warning) wins over a protection that already happened (an accent row, the
 * panel's tone for news that is not a problem).
 *
 * Nothing is sent, and no chat is made, until the user presses **Tell agent**: the row is a
 * message for the user, and the button's tooltip shows the message it would send. Pressed, it
 * hands `tellAgent` that ready-made message, which the composer sends as the
 * user's next message (or puts after a draft): offered where the agent can fix the cause (a slot
 * to declare, complete or fix; a file to shrink, rename or put in place of a link) and after a
 * protection; not for a slot that already has a credential or a type Cinna does not store, which
 * the agent cannot change. A file the old credential helper cannot serve (P4) offers **Update
 * helper** instead, which wins over Tell agent when both apply: until it runs, nothing the agent
 * does gets that file protected.
 */
export function credentialsProtectionNotice(
  status: CredentialsLockStatusDto | null | undefined,
  tellAgent: ((text: string) => void) | null,
  onDismissProtected: (id: string) => void,
  helper: NoticeHelperUpdate | null = null
): ComposerNotice | null {
  if (!status?.enabled) return null
  const outside = status.outside ?? []
  if (outside.length > 0) {
    const fixable = outside.some(agentCanFix)
    const update = needsHelperUpdate(outside) && helper ? helper : null
    const base = outsideNoticeText(outside)
    const { text, title } = withHelperFailure(outside, base, update?.failure ?? null)
    return {
      key: 'credentials-lock-outside',
      tone: 'warning',
      icon: AlertTriangle,
      holdDismiss: true,
      text: <span data-credentials-lock-notice="outside">{text}</span>,
      title,
      // A message for the user: it wraps to a second line rather than cut what or why (two at most).
      action: update
        ? (
          <NoticeButton
            data-credentials-lock-update-helper
            title={UPDATE_CREDENTIAL_HELPER_TITLE}
            aria-label={UPDATE_HELPER_LABEL}
            aria-disabled={update.pending || !update.ready || undefined}
            aria-busy={update.pending}
            onClick={() => { if (!update.pending && update.ready) update.run() }}
          >
            <StableLabel
              pending={update.pending}
              label={<><RefreshCw size={12} aria-hidden="true" />{UPDATE_HELPER_LABEL}</>}
              pendingLabel={<><Loader2 size={12} className="animate-spin" aria-hidden="true" />Updating…</>}
            />
          </NoticeButton>
        )
        : fixable && tellAgent
          ? <TellAgentButton name={TELL_AGENT_OUTSIDE_NAME} message={tellAgentOutsideItemsMessage(outside)} onClick={() => tellAgent(tellAgentOutsideItemsMessage(outside))} />
          : undefined
    }
  }
  const notice = status.protectedNotice
  if (!notice || notice.names.length === 0) return null
  const files = (notice.files ?? []).filter((name) => notice.names.includes(name))
  const read = files.length > 0 ? fileReadText(notice.names, files) : null
  const title = `Protected ${namesList(notice.names)}${read?.plain ?? ''}`
  return {
    key: 'credentials-lock-protected',
    tone: 'accent',
    icon: ShieldCheck,
    panelLabel: 'Credentials Lock',
    text: <span data-credentials-lock-notice="protected">Protected {namesNode(notice.names)}{read?.node}</span>,
    title,
    singleLine: true,
    action: tellAgent
      ? <TellAgentButton name={TELL_AGENT_PROTECTED_NAME} message={tellAgentProtectedMessage(notice)} onClick={() => {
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
  // The helper's state is read only while a file waits on it (P4).
  const wantsHelper = !!agentId && !!status?.enabled && needsHelperUpdate(status.outside ?? [])
  const update = useUpdateCredentialHelper(agentId ?? '', wantsHelper)
  if (!agentId) return null
  const helper: NoticeHelperUpdate | null = wantsHelper
    ? { ready: update.ready, pending: update.pending, failure: update.failure, run: () => { void update.run() } }
    : null
  return credentialsProtectionNotice(status, tellAgent, (id) => dismiss.mutate({ agentId, id }), helper)
}
