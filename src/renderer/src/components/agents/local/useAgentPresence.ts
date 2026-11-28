import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocalAgents } from '../../../hooks/useLocalAgents'
import { useAuthStore } from '../../../stores/auth.store'
import { useSidebarExternalAgents } from './useSidebarExternalAgents'

export interface AgentPresence {
  loaded: boolean
  failed: boolean
  none: boolean
  refreshing: boolean
  /**
   * `none` can be acted on as "this user has no agent". Always `loaded` for a
   * local profile; for a Cinna account also the first remote agent sync of
   * this launch has finished and the agents were re-read after it — before
   * that, the server's agents may still be on their way.
   */
  settled: boolean
}

/**
 * **Whether the user has an agent of any kind**: a folder agent, or anything in
 * the sidebar's Cinna, A2A, command-line or managed groups. The one test behind
 * every "first agent" surface — the empty pane's Create a local agent card, the
 * New agent name's `My Personal Assistant` prefill, and the redirect into
 * creating one at the end of first run — so they never disagree.
 *
 * `loaded` is false until both lists have answered, and `none` means nothing
 * until then. `refreshing` says one of them is being re-read (after a sign-in
 * or a connect), so the answer may be about to change. The prefill and the
 * redirect act on `none` only once it is `settled`.
 */
export function useAgentPresence(): AgentPresence {
  const local = useLocalAgents()
  const external = useSidebarExternalAgents()
  const isCinna = useAuthStore((state) => state.currentUser?.type === 'cinna_user')
  const remoteSynced = useFirstRemoteSync(isCinna)
  const loaded = local.data !== undefined && external.loaded
  return {
    loaded,
    failed: local.isError || external.failed,
    none: loaded && (local.data?.agents.length ?? 0) === 0 && external.count === 0,
    refreshing: local.isFetching || external.refreshing,
    settled: loaded && (!isCinna || remoteSynced)
  }
}

/**
 * True once this Cinna profile's first remote agent sync of the launch has
 * finished — already, when main says so, or on `agents:remote-sync-complete` —
 * **and** the agents list has been read again after that moment, so the rows
 * are the server's. "Read again" is the query's `dataUpdatedAt`, not an
 * awaited invalidation: another `useAgents` listener invalidating on the same
 * push cancels and restarts the fetch, and a cancelled fetch's promise settles
 * before the rows arrive.
 */
function useFirstRemoteSync(isCinna: boolean): boolean {
  const queryClient = useQueryClient()
  const [syncedAt, setSyncedAt] = useState<number | null>(null)
  // Re-renders once the re-read ends, so the check below runs on its result
  // even when no other observer of the list renders this component again.
  const [, setReread] = useState(0)
  useEffect(() => {
    if (!isCinna) return
    let live = true
    const finish = (): void => {
      if (!live) return
      // Taken here, not in the updater, which runs at the next render — possibly
      // after the re-read below has already landed.
      const now = Date.now()
      setSyncedAt((at) => at ?? now)
      // Cancels a read already in flight, which may predate the sync.
      void queryClient.invalidateQueries({ queryKey: ['agents'] }).finally(() => {
        if (live) setReread((n) => n + 1)
      })
    }
    // Listening first, so a pass that ends while the ask is in flight is not missed.
    const off = window.api.agents.onRemoteSyncComplete(finish)
    window.api.agents.remoteSyncedOnce().then(
      (yes) => {
        if (yes) finish()
      },
      () => {}
    )
    return () => {
      live = false
      off()
    }
  }, [isCinna, queryClient])
  if (syncedAt === null) return false
  const agents = queryClient.getQueryState(['agents'])
  return !!agents && agents.dataUpdatedAt >= syncedAt && agents.fetchStatus === 'idle'
}
