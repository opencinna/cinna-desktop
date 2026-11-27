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
 * **Update credential helper**: replaces a kit agent's `scripts/cinna_credentials.py`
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
  const queryClient = useQueryClient()
  const helper = useCredentialHelperStatus(agentId, true)
  const [pending, setPending] = useState(false)
  const stamp = helper.data?.stamp ?? null
  return (
    <SettingsButton
      disabled={disabled || pending || !stamp}
      aria-busy={pending || undefined}
      onClick={async () => {
        if (!stamp) return
        setPending(true)
        onStart?.()
        let failure: string | null = null
        try {
          credentialResult(await window.api.serviceCredentials.updateHelper(agentId, stamp))
        } catch (e) {
          failure = unwrapIpcError(e)
        } finally {
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: credentialHelperKey(agentId) }),
            queryClient.invalidateQueries({ queryKey: credentialsLockKey(agentId) })
          ])
          setPending(false)
          onFinish?.(failure)
        }
      }}
    >
      Update credential helper
    </SettingsButton>
  )
}
