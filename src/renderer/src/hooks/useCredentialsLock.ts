import { useEffect } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CredentialsLockAfterMs,
  CredentialsLockErrorCode,
  CredentialsLockOnPreviewResult,
  CredentialsLockResult,
  CredentialsLockStatusDto,
  CredentialsProtectedResult,
  CredentialsRevealResult,
  ProtectedCredentialDto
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
    // An IPC read: never paused while the system reports offline, since the entry points to a
    // locked agent's credentials wait for this answer (`useEditCredentials`).
    networkMode: 'always',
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
    turn_in_progress: 'This agent is running. Nothing was changed; try again when the turn ends.',
    import_failed: 'Nothing was changed.',
    record_sealed: 'This credential is sealed: unlock it first, or enter every field it needs.',
    cancelled: 'Nothing was chosen.',
    not_supported: 'This needs Cinna’s desktop app.',
    file_too_large: 'The file is over 1 MiB. A secret file can be at most 1 MiB.',
    invalid_file_content: 'That file is empty or could not be read.',
    invalid_filename: 'Cinna can’t keep a file with this name.',
    file_credentials_total_too_large: 'An agent using it would have more than 10 MB of secret files.'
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

/** The Protected values list: under the status key, so every push for the agent reads it again. */
export function credentialsProtectedKey(agentId: string): readonly unknown[] {
  return ['credentials-lock', agentId, 'protected'] as const
}

/**
 * The agent's protected records (names, types, field names; never a value). Pass null for
 * none (the lock off). A refusal reads as no rows: the section says nothing then (rule 2).
 */
export function useProtectedCredentials(agentId: string | null) {
  return useQuery<ProtectedCredentialDto[]>({
    queryKey: credentialsProtectedKey(agentId ?? ''),
    queryFn: async () => {
      const result: CredentialsProtectedResult = await lockApi()!.listProtected(agentId!)
      return result.ok ? result.rows : []
    },
    enabled: !!agentId && !!lockApi(),
    staleTime: Infinity,
    refetchOnMount: 'always'
  })
}

/**
 * Replace… on a protected record: write-only, no prompt. A plain call, like Reveal, never a
 * mutation: the new values never sit in a mutation cache, and the caller (the list, which
 * outlives the form) owns its pending and error state.
 */
export async function replaceProtected(agentId: string, ref: string, values: Record<string, string>): Promise<CredentialsLockResult> {
  const api = lockApi()
  if (!api) throw new Error('Credentials Lock is not part of this build.')
  return api.replace(agentId, ref, values)
}

/**
 * Replace… for a protected Secret file: main opens the file picker and reads the file itself, so
 * no byte passes through the window (`cancelled` when the picker closed). No prompt. A plain call:
 * the caller (the list) owns its pending and error state.
 */
export async function replaceProtectedFile(agentId: string, ref: string): Promise<CredentialsLockResult> {
  const api = lockApi()
  if (!api) throw new Error('Credentials Lock is not part of this build.')
  return api.replaceFile(agentId, ref)
}

/** Save a copy… of a protected Secret file: main prompts, then writes it through its save dialog. The content never reaches the window. */
export async function saveProtectedCopy(agentId: string, ref: string): Promise<CredentialsLockResult> {
  const api = lockApi()
  if (!api) throw new Error('Credentials Lock is not part of this build.')
  return api.saveCopy(agentId, ref)
}

/** Remove a protected record: detached here, deleted unless another agent attaches it. */
export function useRemoveProtected() {
  const queryClient = useQueryClient()
  return useLockMutation(
    async (api, vars: { agentId: string; ref: string }) => {
      const result = await api.remove(vars.agentId, vars.ref)
      void queryClient.invalidateQueries({ queryKey: ['service-credentials'] })
      return result
    },
    (vars) => vars.agentId
  )
}

/**
 * Reveal: prompts in main first. Called directly, never through a query or mutation cache, so
 * the values live only in the caller's component state.
 */
export function revealProtected(agentId: string, ref: string): Promise<CredentialsRevealResult> {
  const api = lockApi()
  if (!api) return Promise.reject(new Error('Credentials Lock is not part of this build.'))
  return api.reveal(agentId, ref)
}

/** Dismiss the composer's notice of an automatic protection. */
export function useDismissProtectedNotice() {
  return useLockMutation((api, vars: { agentId: string; id: string }) => api.dismissProtected(vars.agentId, vars.id), (vars) => vars.agentId)
}

/** What turning the lock on would move (P3): read when the switch is clicked, so the confirm opens filled. */
export function useLockOnPreview() {
  return useMutation<CredentialsLockOnPreviewResult, Error, string>({
    mutationFn: async (agentId) => {
      const api = lockApi()
      if (!api) throw new Error('Credentials Lock is not part of this build.')
      return api.lockOnPreview(agentId)
    }
  })
}
