import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AGENT_SESSIONS_KEY } from './useAgentSessions'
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
  const { data, refetch } = useQuery({
    queryKey: [...AGENT_SESSIONS_KEY, 'last-run', chatId, agentId],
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

  // The chat whose answer is out of date: set by a send or a turn, cleared by the read after it.
  const [heldChat, setHeldChat] = useState<string | null>(null)
  if (busy && chatId !== null && heldChat !== chatId) setHeldChat(chatId)
  const held = heldChat !== null && heldChat === chatId
  useEffect(() => {
    if (!held || busy || !enabled) return
    // Until a read has succeeded, counted on the query itself: `refetch` also
    // resolves for one that failed or that a push replaced with another.
    const reads = (): number => queryClient.getQueryState([...AGENT_SESSIONS_KEY, 'last-run', chatId, agentId])?.dataUpdateCount ?? 0
    const before = reads()
    const unsubscribe = queryClient.getQueryCache().subscribe(() => { if (reads() > before) setHeldChat(null) })
    void refetch()
    return unsubscribe
  }, [held, busy, enabled, refetch, queryClient, chatId, agentId])

  if (!enabled || busy || held || !data || data.running || !data.lastRun?.differs) return null
  return data.lastRun
}
