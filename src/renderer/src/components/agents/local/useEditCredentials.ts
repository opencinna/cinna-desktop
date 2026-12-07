import { useQueryClient } from '@tanstack/react-query'
import type { LocalAgentDto } from '../../../../../shared/localAgents'
import { credentialsLockKey, useCredentialsLockStatus } from '../../../hooks/useCredentialsLock'
import { useFinishSetupStore } from '../../../stores/finishSetup.store'

export interface EditCredentials {
  /** The agent's Credentials Lock is on: its entry points read Edit credentials and open the dialog, never `credentials/.env`. */
  locked: boolean
  /**
   * The lock status is still being read for the first time: `locked` is not known yet, so each
   * entry point is inert (disabled) until it is, and a click before then never opens the file of a
   * locked agent. A failed read is known (unlocked, as before the lock existed).
   */
  pending: boolean
  /** Open Edit credentials (Finish setup in edit mode) on the agent's page, focused on the slot `focus` when given. */
  edit: (focus?: string | null) => void
  /**
   * Main's backstop answered `editCredentials` (the lock is on, this side's cached status said
   * otherwise): drop the stale lock status so every entry point catches up, then open Edit credentials.
   */
  backstop: (focus?: string | null) => void
}

/**
 * Every "Open credentials/.env" entry point of a locked agent becomes **Edit credentials**
 * (Credentials Lock round 3, R3-3 and R3-5): the Credentials card's header, the Quick actions menu,
 * the Folder tab's Files row and the runtime panel's secrets link. They all live on the agent
 * page, whose `useFinishSetup` answers the request (`finishSetup.store`'s `editing`). Never for a
 * vault agent: its credentials are inside the vault, not under the lock.
 */
export function useEditCredentials(agent: Pick<LocalAgentDto, 'id' | 'vault'>): EditCredentials {
  const status = useCredentialsLockStatus(agent.vault ? null : agent.id)
  const locked = !!status.data?.enabled
  // Pending and fetching: a disabled query (a vault agent, no lock API) is idle, so it is known.
  const pending = status.isPending && status.fetchStatus !== 'idle'
  const requestEdit = useFinishSetupStore((s) => s.requestEdit)
  const queryClient = useQueryClient()
  return {
    locked,
    pending,
    edit: (focus) => requestEdit(agent.id, focus ?? null),
    backstop: (focus) => {
      void queryClient.invalidateQueries({ queryKey: credentialsLockKey(agent.id) })
      requestEdit(agent.id, focus ?? null)
    }
  }
}

/** The Edit credentials entry points' tooltip. */
export const EDIT_CREDENTIALS_TITLE = 'Credentials Lock keeps this agent’s values: edit them in Cinna'
