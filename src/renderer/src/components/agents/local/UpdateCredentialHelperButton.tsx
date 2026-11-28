import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { credentialResult } from '../../../hooks/useServiceCredentials'
import { credentialsLockKey } from '../../../hooks/useCredentialsLock'
import { unwrapIpcError } from '../../../utils/ipcError'
import { SettingsButton } from '../../settings/SettingsLayout'

/** The kit helper's state: whether the bundled reader is newer, and the stamp an update is checked against. */
export function credentialHelperKey(agentId: string): readonly unknown[] {
  return ['credential-helper', agentId] as const
}

export function useCredentialHelperStatus(agentId: string, enabled: boolean) {
  return useQuery({
    queryKey: credentialHelperKey(agentId),
    queryFn: async () => credentialResult(await window.api.serviceCredentials.helper(agentId)),
    enabled
  })
}

/**
 * The update's visible label, wherever it is offered (rule 13: one label per action; rule 20: a
 * verb and one short word). It is also the accessible name (rule 10); the full name is its title.
 */
export const UPDATE_HELPER_LABEL = 'Update helper'
/** The update named in full, as the button's `title`. */
export const UPDATE_CREDENTIAL_HELPER_TITLE = 'Update credential helper'

/**
 * The update itself, for a button of any size: the Settings-scale button below and the composer's
 * notice row (a file the old helper cannot serve, P4). `enabled` reads the helper's state (its
 * stamp) only where it is offered. `failure` is the last run's refusal, cleared by the next run;
 * the helper's and the lock's status are read again after every run.
 */
export function useUpdateCredentialHelper(agentId: string, enabled = true): {
  ready: boolean
  pending: boolean
  failure: string | null
  run: (hooks?: { onStart?: () => void; onFinish?: (error: string | null) => void }) => Promise<void>
} {
  const queryClient = useQueryClient()
  const helper = useCredentialHelperStatus(agentId, enabled)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const stamp = helper.data?.stamp ?? null
  const run = async (hooks?: { onStart?: () => void; onFinish?: (error: string | null) => void }): Promise<void> => {
    if (!stamp || pending) return
    setPending(true)
    setFailure(null)
    hooks?.onStart?.()
    let error: string | null = null
    try {
      credentialResult(await window.api.serviceCredentials.updateHelper(agentId, stamp))
    } catch (e) {
      error = unwrapIpcError(e)
    } finally {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: credentialHelperKey(agentId) }),
        queryClient.invalidateQueries({ queryKey: credentialsLockKey(agentId) })
      ])
      setPending(false)
      setFailure(error)
      hooks?.onFinish?.(error)
    }
  }
  return { ready: !!stamp, pending, failure, run }
}

/**
 * **Update helper** (the credential helper): replaces a kit agent's `scripts/cinna_credentials.py`
 * with the bundled reader. One button for the Credentials tab and the Security tab's
 * Credentials Lock (whose switch waits on it), so both offer the same action.
 * The caller says what is going on around it (`onStart`, `onFinish` with the
 * failure, or null); the helper's and the lock's status are read again after.
 */
export function UpdateCredentialHelperButton({
  agentId,
  disabled = false,
  onStart,
  onFinish
}: {
  agentId: string
  disabled?: boolean
  onStart?: () => void
  onFinish?: (error: string | null) => void
}): React.JSX.Element {
  const update = useUpdateCredentialHelper(agentId, true)
  return (
    <SettingsButton
      disabled={disabled || update.pending || !update.ready}
      aria-busy={update.pending || undefined}
      title={UPDATE_CREDENTIAL_HELPER_TITLE}
      aria-label={UPDATE_HELPER_LABEL}
      onClick={() => { void update.run({ onStart, onFinish }) }}
    >
      {UPDATE_HELPER_LABEL}
    </SettingsButton>
  )
}
