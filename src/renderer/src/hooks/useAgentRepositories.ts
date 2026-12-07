import { useEffect } from 'react'
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query'
import type { AgentRepositoryDto } from '../../../shared/agentRepositories'
import type { LocalAgentDto } from '../../../shared/localAgents'

export function agentRepositoriesKey(agentId: string): readonly unknown[] {
  return ['agent-repositories', agentId] as const
}

/**
 * The GitHub clones in a kit agent's folder. Never asked for a bare agent or one in a vault.
 *
 * The folder watcher ignores `app-data/`, so no change event comes: every mount of a caller (the
 * tab, its count in the tab row) and every window focus reads the folder again. The window's own
 * `focus` event, not `refetchOnWindowFocus`: that one listens for
 * `visibilitychange`, which does not fire when the user comes back from
 * another app to a window that stayed visible (`useClaudeAuth.test.tsx`).
 */
export function useAgentRepositories(agent: LocalAgentDto | null | undefined): UseQueryResult<AgentRepositoryDto[]> {
  const agentId = agent && agent.kind !== 'bare' && agent.vault == null ? agent.id : null
  const query = useQuery({
    queryKey: agentRepositoriesKey(agentId ?? ''),
    queryFn: () => window.api.localAgents.listRepositories(agentId!),
    enabled: agentId !== null,
    staleTime: 0,
    refetchOnMount: 'always',
    // A local read: offline does not pause it, and a refusal is shown at once.
    networkMode: 'always',
    retry: false
  })
  const { refetch } = query
  useEffect(() => {
    if (agentId === null) return
    // Several callers are mounted at once: they share the read already running.
    const onFocus = (): void => void refetch({ cancelRefetch: false })
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [agentId, refetch])
  return query
}

/**
 * Reveal one clone. The list is not read again on failure: a clone that is gone is told to the
 * row, and a refetch would remove the row and its message at once. The next focus reads it.
 */
export function useOpenAgentRepository() {
  return useMutation({
    mutationFn: (input: { agentId: string; relPath: string }) =>
      window.api.localAgents.openRepository(input.agentId, input.relPath)
  })
}
