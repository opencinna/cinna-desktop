import { Loader2, Lock, LockOpen } from 'lucide-react'
import { useState } from 'react'
import type { LocalAgentDto } from '../../../../shared/localAgents'
import {
  credentialsLockErrorText,
  credentialsLockResultText,
  useCredentialsLockStatus,
  useUnlockCredentials
} from '../../hooks/useCredentialsLock'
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
