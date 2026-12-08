import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'

/**
 * Whether a query's answer is out of date: while `busy`, and afterwards until
 * a read asked for after it ended has succeeded (a failed read is none).
 * `scope` is what the answer is about; null reads nothing.
 */
export function useReadAfter(queryKey: readonly unknown[], scope: string | null, busy: boolean, refetch: () => Promise<unknown>): boolean {
  const queryClient = useQueryClient()
  // The scope whose answer is out of date: set while busy, cleared by the read after it.
  const [heldScope, setHeldScope] = useState<string | null>(null)
  if (busy && scope !== null && heldScope !== scope) setHeldScope(scope)
  const held = scope !== null && heldScope === scope
  const key = JSON.stringify(queryKey)
  useEffect(() => {
    if (!held || busy) return
    // Until a read has succeeded, counted on the query itself: `refetch` also
    // resolves for one that failed or that a push replaced with another.
    const reads = (): number => queryClient.getQueryState(JSON.parse(key) as unknown[])?.dataUpdateCount ?? 0
    const before = reads()
    const unsubscribe = queryClient.getQueryCache().subscribe(() => { if (reads() > before) setHeldScope(null) })
    void refetch()
    return unsubscribe
  }, [held, busy, refetch, queryClient, key])
  return busy || held
}
