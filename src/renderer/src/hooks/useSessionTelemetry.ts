import { useCallback, useEffect, useRef } from 'react'
import { useQueries, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { SessionTelemetry, SessionTelemetryMeasureResult } from '../../../shared/sessionTelemetry'

export const sessionTelemetryKey = (chatId: string | null) => ['sessionTelemetry', chatId] as const

/**
 * When each chat last received a push, per query client — the same guard as
 * `useSessionActivity`: a `get` reply that resolves after a newer push must
 * not overwrite it. An entry lives while a mounted hook listens to that chat.
 */
interface PushEntry {
  holders: number
  lastPush: number
}
interface PushLog {
  entries: Map<string, PushEntry>
  /** The one listener on main's channel, held while any chat has an entry. */
  stop: (() => void) | null
}
const pushLog = new WeakMap<QueryClient, PushLog>()
let tick = 0

function pushesFor(client: QueryClient): PushLog {
  let log = pushLog.get(client)
  if (!log) {
    log = { entries: new Map(), stop: null }
    pushLog.set(client, log)
  }
  return log
}

/**
 * The query is returned whole, not spread: spreading reads every property of
 * TanStack's tracked result, which then re-renders the caller on changes it
 * never looks at (`isFetching` on each refetch).
 */
export interface UseSessionTelemetryResult {
  query: UseQueryResult<SessionTelemetry | null>
  /**
   * Measure the chat's context by category now (Claude, between turns). The
   * measurement lands in `query.data.context.categories` through the push; the
   * answer only says whether it was taken, or why not.
   */
  measureContext: () => Promise<SessionTelemetryMeasureResult>
}

/** Keep one chat's cache entry current from main's push; returns the release. */
function listenSessionTelemetry(queryClient: QueryClient, chatId: string): () => void {
  const log = pushesFor(queryClient)
  const entry = log.entries.get(chatId) ?? { holders: 0, lastPush: 0 }
  entry.holders += 1
  log.entries.set(chatId, entry)
  log.stop ??= window.api.sessionTelemetry.onChanged((payload) => {
    const held = log.entries.get(payload.chatId)
    if (!held) return
    held.lastPush = ++tick
    queryClient.setQueryData(sessionTelemetryKey(payload.chatId), payload.telemetry)
  })
  return () => {
    entry.holders -= 1
    if (entry.holders === 0 && log.entries.get(chatId) === entry) log.entries.delete(chatId)
    if (log.entries.size === 0) {
      log.stop?.()
      log.stop = null
    }
  }
}

/** One read, which a push that landed meanwhile beats. */
async function readSessionTelemetry(queryClient: QueryClient, chatId: string): Promise<SessionTelemetry | null> {
  const startedAt = tick
  const result = await window.api.sessionTelemetry.get(chatId)
  const lastPush = pushesFor(queryClient).entries.get(chatId)?.lastPush ?? 0
  if (lastPush > startedAt) {
    const pushed = queryClient.getQueryData<SessionTelemetry | null>(sessionTelemetryKey(chatId))
    if (pushed) return pushed
  }
  return result.ok ? result.telemetry : null
}

/**
 * What this chat's agent session reports it used: the model that answered,
 * tokens and cost so far, the context window, the login kind. `null` for a
 * chat with none yet, or one main does not recognise as this profile's.
 *
 * Read once, then kept current by main's push, which carries the whole state.
 */
export function useSessionTelemetry(chatId: string | null): UseSessionTelemetryResult {
  const queryClient = useQueryClient()
  useEffect(() => (chatId ? listenSessionTelemetry(queryClient, chatId) : undefined), [chatId, queryClient])
  const measureContext = useCallback(
    (): Promise<SessionTelemetryMeasureResult> =>
      chatId ? window.api.sessionTelemetry.measureContext(chatId) : Promise.resolve({ ok: false, code: 'chat_not_found' }),
    [chatId]
  )
  const query = useQuery({
    queryKey: sessionTelemetryKey(chatId),
    queryFn: () => readSessionTelemetry(queryClient, chatId!),
    enabled: !!chatId,
    // Pushes are heard only while a view of this chat is mounted.
    staleTime: 0
  })
  return { query, measureContext }
}

/** The telemetry of several chats at once, by chat id: read and kept current like one chat's. */
export function useSessionTelemetries(chatIds: readonly string[]): Record<string, SessionTelemetry | null> {
  const queryClient = useQueryClient()
  const key = JSON.stringify(chatIds)
  // A chat that stays keeps its listener, and with it what the last push said.
  const listening = useRef(new Map<string, () => void>())
  useEffect(() => {
    const wanted = new Set<string>(JSON.parse(key))
    for (const [chatId, stop] of listening.current) {
      if (wanted.has(chatId)) continue
      stop()
      listening.current.delete(chatId)
    }
    for (const chatId of wanted) {
      if (!listening.current.has(chatId)) listening.current.set(chatId, listenSessionTelemetry(queryClient, chatId))
    }
  }, [key, queryClient])
  useEffect(() => {
    const held = listening.current
    return () => {
      for (const stop of held.values()) stop()
      held.clear()
    }
  }, [queryClient])
  const combine = useCallback(
    (results: UseQueryResult<SessionTelemetry | null>[]): Record<string, SessionTelemetry | null> =>
      Object.fromEntries((JSON.parse(key) as string[]).map((chatId, i) => [chatId, results[i]?.data ?? null])),
    [key]
  )
  return useQueries({
    queries: chatIds.map((chatId) => ({
      queryKey: sessionTelemetryKey(chatId),
      queryFn: () => readSessionTelemetry(queryClient, chatId),
      staleTime: 0
    })),
    combine
  })
}
