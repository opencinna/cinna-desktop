import { useEffect } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CredentialsEnvImportPlanResult,
  CredentialsEnvImportResult,
  CredentialsLockAfterMs,
  CredentialsLockErrorCode,
  CredentialsLockResult,
  CredentialsLockStatusDto
} from '../../../shared/credentialsLock'
import { unwrapIpcError } from '../utils/ipcError'

/**
 * Credentials Lock, as the renderer sees it (D2). Every call answers a
 * `CredentialsLockResult` (a code thrown in main does not survive IPC), so a
 * refusal stays data: the mutations resolve with it, and the surface says it
 * beside its control (ux_rules rule 6). A thrown error (IPC itself) is the
 * only rejection, read through `unwrapIpcError`.
 *
 * `window.api.credentialsLock` is read through `lockApi()`, which is undefined
 * in a renderer test that mocks only the parts it needs: a hook mounted by the
 * app shell must not crash every such test.
 */

export const CREDENTIALS_LOCK_KEY = ['credentials-lock'] as const
export function credentialsLockKey(agentId: string): readonly unknown[] {
  return ['credentials-lock', agentId] as const
}

type LockApi = Window['api']['credentialsLock']
function lockApi(): LockApi | undefined {
  return (window.api as Partial<Window['api']> | undefined)?.credentialsLock
}

/** One agent's lock status; kept live by {@link useCredentialsLockWatch}. Pass null for none (a vault agent). */
export function useCredentialsLockStatus(agentId: string | null, options: { refetchOnMount?: 'always' } = {}) {
  return useQuery<CredentialsLockStatusDto>({
    queryKey: credentialsLockKey(agentId ?? ''),
    queryFn: () => lockApi()!.status(agentId!),
    enabled: !!agentId && !!lockApi(),
    // The push is what moves it; a refetch on focus would only repeat the push. A
    // surface that also shows what no push announces (the helper's version) reads on mount.
    staleTime: Infinity,
    ...(options.refetchOnMount ? { refetchOnMount: options.refetchOnMount } : {})
  })
}

/** Whether the agent is unlocked right now (lock on, window running): the menus' and the sidebar's question. */
export function useCredentialsUnlocked(agentId: string | null): boolean {
  const { data } = useCredentialsLockStatus(agentId)
  return !!data?.enabled && data.state === 'unlocked'
}

/** App-wide: every `credentials-lock:changed` push re-reads that agent's status. */
export function useCredentialsLockWatch(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    const api = lockApi()
    if (!api?.onChanged) return
    return api.onChanged((event) => {
      void queryClient.invalidateQueries({ queryKey: credentialsLockKey(event.agentId) })
    })
  }, [queryClient])
}

/** The sentence for a refused call, beside the control that made it. */
export function credentialsLockResultText(result: { ok: false; code: CredentialsLockErrorCode; message?: string }): string {
  const byCode: Partial<Record<CredentialsLockErrorCode, string>> = {
    denied: 'Not changed: you did not confirm.',
    vault_agent: 'This agent is in a vault: its credentials are already inside it.',
    helper_outdated: 'Update the credential helper first: this one cannot read locked credentials.',
    not_found: 'This agent could not be found.',
    not_enabled: 'Credentials Lock is off for this agent.',
    invalid_input: 'That is not a setting this app knows.',
    env_changed: 'credentials/.env changed since this was opened. Nothing was imported.',
    nothing_to_import: 'credentials/.env holds nothing a credential of this agent can take.',
    turn_in_progress: 'This agent is running. Nothing was imported; try again when the turn ends.',
    import_failed: 'Nothing was imported.'
  }
  // `denied` is the user's answer, said as one; main's own sentence wins for the rest.
  if (result.code === 'denied') return byCode.denied!
  return result.message || byCode[result.code] || 'Credentials Lock did not answer.'
}

/** The sentence for a call that threw (IPC itself failed). */
export function credentialsLockErrorText(error: unknown): string {
  return unwrapIpcError(error, 'Credentials Lock did not answer.')
}

function useLockMutation<TVars>(run: (api: LockApi, vars: TVars) => Promise<CredentialsLockResult>, agentOf: (vars: TVars) => string) {
  const queryClient = useQueryClient()
  return useMutation<CredentialsLockResult, Error, TVars>({
    mutationFn: async (vars) => {
      const api = lockApi()
      if (!api) throw new Error('Credentials Lock is not part of this build.')
      return run(api, vars)
    },
    // Whatever the answer, the status is read again: a refusal may still have changed it.
    onSettled: (_data, _error, vars) => {
      void queryClient.invalidateQueries({ queryKey: credentialsLockKey(agentOf(vars)) })
    }
  })
}

/** On (with a window), a new window, or off (`lockAfterMs: null`). Off and a longer window prompt in main. */
export function useSetCredentialsLock() {
  return useLockMutation(
    (api, vars: { agentId: string; lockAfterMs: CredentialsLockAfterMs | null }) =>
      api.set(vars.agentId, vars.lockAfterMs === null ? null : { lockAfterMs: vars.lockAfterMs }),
    (vars) => vars.agentId
  )
}

export function useLockCredentialsNow() {
  return useLockMutation((api, agentId: string) => api.lockNow(agentId), (agentId) => agentId)
}

/** Raises the prompt (or joins the one up: `prompt_open`). */
export function useUnlockCredentials() {
  return useLockMutation((api, agentId: string) => api.unlock(agentId), (agentId) => agentId)
}

/** What Import… would move out of `credentials/.env`: read when the user clicks it, so the confirm opens filled. */
export function usePlanEnvImport() {
  return useMutation<CredentialsEnvImportPlanResult, Error, string>({
    mutationFn: async (agentId) => {
      const api = lockApi()
      if (!api) throw new Error('Credentials Lock is not part of this build.')
      return api.envImportPlan(agentId)
    }
  })
}

/** Import… confirmed: the values become encrypted local credentials, refused if the file changed since the plan (`token`) was read. */
export function useImportEnv() {
  const queryClient = useQueryClient()
  return useMutation<CredentialsEnvImportResult, Error, { agentId: string; token: string }>({
    mutationFn: async ({ agentId, token }) => {
      const api = lockApi()
      if (!api) throw new Error('Credentials Lock is not part of this build.')
      return api.envImport(agentId, token)
    },
    onSettled: (_data, _error, vars) => {
      void queryClient.invalidateQueries({ queryKey: credentialsLockKey(vars.agentId) })
      // The new records and their attachments: the Credentials tab and Settings lists.
      void queryClient.invalidateQueries({ queryKey: ['service-credentials'] })
    }
  })
}
