import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { useAgents } from '../hooks/useAgents'
import { useAgentStatus } from '../hooks/useAgentStatus'
import { PLAN_USAGE_KNOWN } from '../../../shared/sessionTelemetry'
import { EMPTY_LIVE_SESSIONS, type LiveSessionsSnapshot } from '../../../shared/liveSessions'
import type { LiveAgent, LiveAgentStatus } from './liveEyes'

export const LIVE_SESSIONS_KEY = ['live-sessions'] as const

/** The plan usage limits are read again this often while a live Claude session uses them. */
export const PLAN_REFRESH_MS = 5 * 60_000

/**
 * After a turn ends the plan usage limits are asked for this much later: the
 * CLI makes a message sent meanwhile wait for the answer, so a pull right at
 * the end could hold up the user's next one.
 */
export const PLAN_AFTER_TURN_MS = 10_000

/** A plan window starts over, or its report goes stale, by the clock alone. */
export const CLOCK_MS = 30_000

/** What the controller's screens need beyond the chat list. */
export interface LiveFeed {
  live: LiveSessionsSnapshot
  agents: readonly LiveAgent[] | undefined
  /** Undefined while the list has not been read. */
  statuses: readonly LiveAgentStatus[] | undefined
  /** Part of the list could not be read. */
  statusesPartial: boolean
  /** Chats whose last turn was seen to end on a usage limit. */
  limited: ReadonlySet<string>
  now: number
}

/** Filled by {@link LiveSessionsFeed}: null while no controller is connected. */
export const useLiveFeedStore = create<{ feed: LiveFeed | null }>(() => ({ feed: null }))

/**
 * The live sessions: read once, then kept current by main's push, which
 * carries the whole snapshot. A push that lands while the read is in flight
 * is newer than its answer, so it stays.
 */
export function useLiveSessions(): LiveSessionsSnapshot {
  const queryClient = useQueryClient()
  const pushes = useRef(0)
  useEffect(
    () => window.api.liveSessions.onChanged((snapshot) => {
      pushes.current += 1
      queryClient.setQueryData(LIVE_SESSIONS_KEY, snapshot)
    }),
    [queryClient]
  )
  const { data } = useQuery({
    queryKey: LIVE_SESSIONS_KEY,
    queryFn: async (): Promise<LiveSessionsSnapshot> => {
      const before = pushes.current
      const result = await window.api.liveSessions.get()
      if (pushes.current === before) return result
      return queryClient.getQueryData<LiveSessionsSnapshot>(LIVE_SESSIONS_KEY) ?? result
    },
    staleTime: 0,
    // Pushes are heard only while this is mounted: what was last read is of no use later.
    gcTime: 0
  })
  return data ?? EMPTY_LIVE_SESSIONS
}

/** Main throttles this; a failure leaves the last known limits. */
function refreshPlan(): void {
  void Promise.resolve(window.api.liveSessions.refreshPlan()).catch(() => {})
}

/** Asks for the plan usage limits on connect, 10 s after every turn, and every few minutes of live Claude work. */
export function usePlanRefresh(live: LiveSessionsSnapshot): void {
  useEffect(refreshPlan, [])

  const planned = live.sessions.some((s) => !s.ended && s.telemetry !== null && PLAN_USAGE_KNOWN[s.telemetry.engine])
  useEffect(() => {
    if (!planned) return
    const timer = setInterval(refreshPlan, PLAN_REFRESH_MS)
    return () => clearInterval(timer)
  }, [planned])

  const working = useRef<ReadonlySet<string>>(new Set())
  const afterTurn = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancelAfterTurn = (): void => {
    clearTimeout(afterTurn.current)
    afterTurn.current = undefined
  }
  useEffect(() => {
    const now = new Set(live.sessions.filter((s) => !s.ended).map((s) => s.chatId))
    const ended = [...working.current].some((chatId) => !now.has(chatId))
    const started = [...now].some((chatId) => !working.current.has(chatId))
    working.current = now
    // A session working again is asked of no sooner than its own turn's end.
    if (started) cancelAfterTurn()
    if (ended) {
      cancelAfterTurn()
      afterTurn.current = setTimeout(() => { afterTurn.current = undefined; refreshPlan() }, PLAN_AFTER_TURN_MS)
    }
  }, [live])
  useEffect(() => cancelAfterTurn, [])
}

/**
 * Collects what the controller's screens show of the live sessions. Mounted
 * only while a controller is connected, so nothing polls for it otherwise.
 */
export function LiveSessionsFeed(): null {
  const live = useLiveSessions()
  usePlanRefresh(live)
  const { data: agents } = useAgents()
  // `data`, not `active`: a mute hides status reports in the UI, not from the controller.
  const { data, hasData, error } = useAgentStatus()
  const statuses = hasData ? data : undefined
  const statusesPartial = hasData && error !== null
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), CLOCK_MS)
    return () => clearInterval(timer)
  }, [])
  const limited = useRef(new Set<string>())
  useEffect(() => {
    for (const { chatId, activity } of live.sessions) {
      if (activity === 'limit') limited.current.add(chatId)
      else limited.current.delete(chatId)
    }
    useLiveFeedStore.setState({ feed: { live, agents, statuses, statusesPartial, limited: limited.current, now: Date.now() } })
  }, [live, agents, statuses, statusesPartial, tick])
  useEffect(() => () => useLiveFeedStore.setState({ feed: null }), [])
  return null
}
