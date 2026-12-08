import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AGENT_SESSIONS_KEY } from './useAgentSessions'
import { useReadAfter } from './useReadAfter'

/**
 * Whether a message to the agent now, in this chat (null: the new-chat
 * screen), restarts it and stops work it runs in the background. Main decides.
 *
 * `quiet`: a send is under way, a turn runs in the chat, or Send is refused.
 * False then, and afterwards until a newer answer has arrived. Kept fresh by
 * the same pushes as `useChatLastRun`, plus main's when that work starts or ends.
 */
export function useStopsBackgroundWork(chatId: string | null, agentId: string | null, quiet: boolean): boolean {
  const queryClient = useQueryClient()
  const enabled = agentId !== null
  const queryKey = [...AGENT_SESSIONS_KEY, 'background-work', chatId, agentId]
  const { data, refetch } = useQuery({
    queryKey,
    queryFn: async () => {
      const result = await window.api.agentSessions.backgroundWork(agentId!, chatId)
      return result.ok && result.stops
    },
    enabled,
    // Without data, a push during the first read would not start another, and
    // the older answer would stay.
    initialData: false,
    staleTime: 0,
    gcTime: 0,
    retry: 1
  })
  useEffect(() => {
    if (!enabled) return
    const refresh = (): void => { void queryClient.invalidateQueries({ queryKey: [...AGENT_SESSIONS_KEY, 'background-work'] }) }
    return window.api.agentSessions.onChanged(refresh)
  }, [queryClient, enabled])
  const outdated = useReadAfter(queryKey, enabled ? `${chatId ?? ''}\n${agentId}` : null, quiet, refetch)
  return enabled && !outdated && data
}
