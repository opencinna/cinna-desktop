/**
 * Which session just started waiting for the user, for the controller's
 * `attention` sound. A wait is one per chat: it opens when the live session
 * turns `waiting` or a new `needs_input` result appears, and the other of the
 * two joins it. It closes when the session is seen working again, or a newer
 * result says the run ended otherwise.
 */
import type { LiveSessionsSnapshot } from '../../../shared/liveSessions'
import type { ChatRunResult } from '../../../shared/chatRunResult'

/** Waits that start this close together sound once. */
export const ATTENTION_GAP_MS = 1_000

export interface AttentionChat {
  id: string
  lastRunResult?: ChatRunResult | null
}

export interface AttentionInput {
  live: LiveSessionsSnapshot
  chats: readonly AttentionChat[]
  openChatId: string | null
  /** The open chat's own record when the Chats list leaves it out. */
  openUnlisted?: AttentionChat | null
}

interface Wait {
  /** The chat's result when the wait opened, of any status. */
  before: string | null
  /** The `needs_input` result that belongs to this wait, once there is one. */
  result: string | null
}

export interface AttentionState {
  waits: ReadonlyMap<string, Wait>
  /** The last `needs_input` result seen of each chat. */
  seen: ReadonlyMap<string, string>
  /** Chats whose live session was working (not waiting, not ended). */
  working: ReadonlySet<string>
  /** The unlisted chat whose record was read: what it said when first read is old. */
  opened: string | null
}

/**
 * The next state, and whether some session started to wait. With no previous
 * state (a controller just came, or the data was just read) whatever waits is
 * taken as already known.
 */
export function observeAttention(
  prev: AttentionState | null,
  { live, chats, openChatId, openUnlisted }: AttentionInput
): { state: AttentionState; started: boolean } {
  const waits = new Map(prev?.waits)
  const seen = new Map(prev?.seen)
  const waiting = new Set<string>()
  const working = new Set<string>()
  for (const s of live.sessions) {
    if (s.waiting) waiting.add(s.chatId)
    else if (!s.ended) working.add(s.chatId)
  }
  // A hidden chat sounds only while it is open; closed, its waits are followed silently.
  const unlisted = new Set<string>()
  for (const s of live.unlisted ?? []) {
    unlisted.add(s.chatId)
    ;(s.waiting ? waiting : working).add(s.chatId)
  }
  const byId = new Map(chats.map((c) => [c.id, c]))
  const opened = openUnlisted && !byId.has(openUnlisted.id) ? openUnlisted.id : null
  if (opened) byId.set(opened, openUnlisted!)
  let started = false

  for (const id of new Set([...byId.keys(), ...waiting, ...waits.keys()])) {
    const chat = byId.get(id)
    const result = chat?.lastRunResult ?? null
    const asked = result?.status === 'needs_input' ? result.runId : null
    const fresh = asked !== null && seen.get(id) !== asked && (id !== opened || prev?.opened === id)
    if (asked !== null) seen.set(id, asked)

    let wait = waits.get(id)
    // Answered: it was seen to go back to work, or its run ended some other way.
    const resumed = working.has(id) && !prev?.working.has(id)
    const over = result !== null && result.status !== 'needs_input' && !waiting.has(id) && result.runId !== wait?.before
    if (wait && (resumed || over)) {
      waits.delete(id)
      wait = undefined
    }

    const audible = !unlisted.has(id) || id === openChatId
    const heard = waiting.has(id) || fresh
    if (wait && fresh && wait.result !== null) {
      // A second question: the run was answered and ended asking again.
      wait = undefined
    }
    if (wait) {
      if (fresh) waits.set(id, { ...wait, result: asked })
    } else if (heard) {
      waits.set(id, { before: result?.runId ?? null, result: asked })
      if (audible) started = true
    }
  }
  return { state: { waits, seen, working, opened }, started: prev !== null && started }
}
