import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AGENT_SESSIONS_KEY } from './useAgentSessions'
import { useReadAfter } from './useReadAfter'
import type { ChatLastRun } from '../../../shared/agentSessions'

/**
 * The chat's last run when it used another engine or model than its agent uses
 * now, or null. Main decides; this reads it and says when it may be shown.
 *
 * `busy`: a send is under way or a turn runs. Nothing is returned then, nor
 * afterwards until an answer asked for after it ended has arrived (a failed read is none): the one held
 * from before the turn still names the run before it. Kept fresh by main's
 * pushes alone (a turn opening, its prompt going out, a turn closing; the
 * agent's settings saved, which `useLocalAgentWatch` passes on).
 */
export function useChatLastRun(chatId: string | null, agentId: string | null, busy: boolean): ChatLastRun | null {
  const queryClient = useQueryClient()
  const enabled = chatId !== null && agentId !== null
  const queryKey = [...AGENT_SESSIONS_KEY, 'last-run', chatId, agentId]
  const { data, refetch } = useQuery({
    queryKey,
    queryFn: async () => {
      const result = await window.api.agentSessions.lastRun(chatId!, agentId!)
      return result.ok ? { running: result.running, lastRun: result.lastRun } : null
    },
    enabled,
    staleTime: 0,
    // An answer kept from the last visit to the chat would show before the new one.
    gcTime: 0,
    retry: 1
  })
  useEffect(() => {
    if (!enabled) return
    const refresh = (): void => { void queryClient.invalidateQueries({ queryKey: [...AGENT_SESSIONS_KEY, 'last-run'] }) }
    return window.api.agentSessions.onChanged(refresh)
  }, [queryClient, enabled])

  const outdated = useReadAfter(queryKey, enabled ? chatId : null, busy, refetch)
  if (!enabled || outdated || !data || data.running || !data.lastRun?.differs) return null
  return data.lastRun
}
