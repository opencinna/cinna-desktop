/**
 * The per-agent turn lock — a readers-writer lock.
 *
 * Invariant 3 says the desktop never writes into an agent folder while a turn
 * is streaming (two small writes excepted, below). Three parties need to agree on that: the runner holds the lock
 * for the length of a turn, the page editors refuse to save while it is held,
 * and the folder watcher defers its rescan until it is released.
 *
 * **Turns share; the desktop's own writes are exclusive.** Model turns and
 * `/run:` commands take a *shared* hold ({@link TurnLock.acquireShared}), so
 * any number of them run on one agent at once — different chats, scheduled
 * jobs, task runs, delegations. What they may do to the folder between them is
 * the user's business (worktrees and the like). The desktop's own folder
 * writes — the page editors, credential materialization, the credential
 * helper, deleting the agent — take an *exclusive* hold
 * ({@link TurnLock.acquire}), which is refused while any holder exists, and
 * every shared acquisition is refused while an exclusive one is held — except
 * that {@link TurnLock.withSharedLock} waits a few seconds out a `credentials`
 * write, which is short and may be a background auto-attach the user never saw.
 * Two desktop writes are deliberately shared, each one atomic rename, so a
 * running turn does not refuse them: Finish setup filling the slots' values
 * into `credentials/.env`, and the Runs with panel's runtime (the manifest's
 * `runtime` block with its Runs-on choice, or a bare agent's own state). The
 * running turn keeps the engine and model its plan was built with; the save
 * applies from the next message.
 * A dashboard run's hold is *preemptible* (`onPreempt`): an exclusive
 * acquisition stops such runs and takes their place instead of refusing.
 *
 * **Reader preference.** A queued exclusive waiter is admitted only when no
 * holder at all remains; a steady stream of overlapping turns can therefore
 * keep it waiting indefinitely. Accepted: the exclusive owners are short
 * desktop housekeeping, and turns are bounded by their ceiling.
 *
 * In-memory and process-local on purpose — it coordinates this process with
 * itself, nothing more. A coding assistant editing the same folder from a
 * terminal is *not* covered by it; that is what the modified-underneath stamp
 * in `manifestIo.writeIfUnchanged` is for. The two guards are complementary.
 *
 * Every acquisition has an explicit release path: {@link TurnLock.withLock}
 * releases in a `finally`, and the handle {@link TurnLock.acquire} returns
 * releases idempotently and only its own hold, so a double release (error path
 * plus cleanup path) cannot free a hold someone else has since taken.
 */

import { LocalAgentError } from '../../errors'
import { createLogger } from '../../logger/logger'

const logger = createLogger('local-agent-lock')

type LockMode = 'shared' | 'exclusive'

/**
 * Who a shared hold works for, recorded with it: the profile that started it
 * (a chat turn's run profile, a schedule's or a command's starter) and, for a
 * hold no chat shows, which kind it is. Read by the loopback endpoint through
 * {@link TurnLock.latestOrigin}; never consulted by the lock itself.
 */
export interface HoldOrigin {
  /** Null or absent: nothing recorded, the reader falls back to the active profile. */
  userId?: string | null
  /** A kit command or a scheduled run no chat shows; absent for a chat's turn or `/run:`. */
  chatless?: 'command' | 'schedule'
  /**
   * A scheduled run's own id — a scheduled command's occurrence id, or the job run id of a
   * turn a scheduled prompt started (that turn's chat shows it, so it has no `chatless`) — so
   * what happens under this hold, a Credentials Lock refusal (`scheduledLockMisses`), is
   * attributed to that run only. Set on no other hold.
   */
  runId?: string
}

interface HeldLock {
  /** Who took it — `'turn'`, `'editor'`, … Logged, never shown to the user. */
  owner: string
  acquiredAt: number
  mode: LockMode
  /**
   * Set by a yielding shared hold (a dashboard run): an exclusive acquisition
   * that finds only such holders calls this and takes their place instead of
   * refusing. The holder must stop its run; its later release is a no-op.
   */
  onPreempt?: () => void
  origin?: HoldOrigin
}

export interface TurnLockHandle {
  /** Release the lock. Safe to call more than once. */
  release(): void
}

/** Per agent, every current holder by its monotonic token. An agent with no holder has no entry. */
const held = new Map<string, Map<number, HeldLock>>()
/** Called when an agent's last holder leaves: `whenFree` callbacks and queued acquisitions. */
const releaseWaiters = new Map<string, Array<() => void>>()
/**
 * Per agent, how many queued exclusive acquisitions ({@link TurnLock.withQueuedLock})
 * are waiting. A yielding shared hold ({@link TurnLock.tryAcquireSharedYielding})
 * stands back while any is, so a stream of dashboard runs cannot keep one out.
 */
const queuedExclusive = new Map<string, number>()
let nextToken = 1

function countQueuedExclusive(agentId: string, delta: 1 | -1): void {
  const next = (queuedExclusive.get(agentId) ?? 0) + delta
  if (next > 0) queuedExclusive.set(agentId, next)
  else queuedExclusive.delete(agentId)
}

function fireWaiters(agentId: string): void {
  const waiters = releaseWaiters.get(agentId)
  if (!waiters || waiters.length === 0) return
  releaseWaiters.delete(agentId)
  for (const waiter of waiters) {
    try {
      waiter()
    } catch (err) {
      // A waiter is a rescan; one that throws must not strand the others.
      logger.error('a lock-release waiter failed', { agentId, error: err })
    }
  }
}

function exclusiveHolder(agentId: string): HeldLock | undefined {
  for (const lock of held.get(agentId)?.values() ?? []) if (lock.mode === 'exclusive') return lock
  return undefined
}

/**
 * Whether a `mode` acquisition must wait (or be refused) right now, and whom it
 * would wait for. Preemptible holders never block an exclusive acquisition:
 * {@link preemptAll} evicts them when it takes the lock.
 */
function blocker(agentId: string, mode: LockMode): HeldLock | undefined {
  if (mode === 'shared') return exclusiveHolder(agentId)
  for (const lock of held.get(agentId)?.values() ?? []) if (!lock.onPreempt) return lock
  return undefined
}

/**
 * Evict every preemptible holder of `agentId` and tell each to stop. Called
 * only once nothing else holds it. Synchronous on purpose: the exclusive
 * callers (`acquire`) are synchronous, and a preempted run is a re-runnable
 * read whose result is discarded, so its process being killed a moment after
 * the write starts cannot leave the folder half-written by the desktop.
 */
function preemptAll(agentId: string): void {
  const holders = held.get(agentId)
  if (!holders) return
  const evicted = [...holders.values()]
  held.delete(agentId)
  for (const lock of evicted) {
    logger.debug('turn lock preempted', { agentId, owner: lock.owner, heldMs: Date.now() - lock.acquiredAt })
    try {
      lock.onPreempt?.()
    } catch (err) {
      logger.error('a preempted holder failed to stop', { agentId, error: err })
    }
  }
}

function take(agentId: string, owner: string, mode: LockMode, onPreempt?: () => void, origin?: HoldOrigin): TurnLockHandle {
  const existing = blocker(agentId, mode)
  if (existing) {
    throw new LocalAgentError(
      'turn_in_progress',
      'This agent is busy right now. Try again when the current run finishes.',
      `held by ${existing.owner} for ${Date.now() - existing.acquiredAt}ms`
    )
  }
  if (mode === 'exclusive') preemptAll(agentId)
  const token = nextToken++
  const holders = held.get(agentId) ?? new Map<number, HeldLock>()
  holders.set(token, { owner, acquiredAt: Date.now(), mode, ...(onPreempt ? { onPreempt } : {}), ...(origin ? { origin } : {}) })
  held.set(agentId, holders)
  logger.debug('turn lock acquired', { agentId, owner, mode })

  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      const current = held.get(agentId)
      const mine = current?.get(token)
      // Only release what this handle actually took.
      if (!current || !mine) return
      current.delete(token)
      logger.debug('turn lock released', { agentId, owner, mode, heldMs: Date.now() - mine.acquiredAt })
      if (current.size > 0) return
      held.delete(agentId)
      fireWaiters(agentId)
    }
  }
}

async function withQueued<T>(agentId: string, owner: string, mode: LockMode, signal: AbortSignal, fn: () => Promise<T> | T, origin?: HoldOrigin): Promise<T> {
  const handle = await new Promise<TurnLockHandle>((resolve, reject) => {
    let counted = false
    const remove = (): void => {
      if (counted) { counted = false; countQueuedExclusive(agentId, -1) }
      signal.removeEventListener('abort', abort)
      const waiters = releaseWaiters.get(agentId)?.filter((waiter) => waiter !== acquire)
      if (waiters?.length) releaseWaiters.set(agentId, waiters)
      else releaseWaiters.delete(agentId)
    }
    const abort = (): void => { remove(); reject(new Error('The task was stopped while waiting for its agent.')) }
    const acquire = (): void => {
      if (signal.aborted) { abort(); return }
      if (blocker(agentId, mode)) {
        if (mode === 'exclusive' && !counted) { counted = true; countQueuedExclusive(agentId, 1) }
        const waiters = releaseWaiters.get(agentId) ?? []
        waiters.push(acquire)
        releaseWaiters.set(agentId, waiters)
        return
      }
      remove()
      resolve(take(agentId, owner, mode, undefined, origin))
    }
    signal.addEventListener('abort', abort, { once: true })
    acquire()
  })
  try {
    if (signal.aborted) throw new Error('The task was stopped.')
    return await fn()
  } finally { handle.release() }
}

/**
 * Exclusive owners a turn's shared hold waits out, briefly, instead of refusing:
 * a credential write (`writeAttachments`, a materialization) holds the agent for
 * well under a second, and the background auto-attach after a pinned-skill fetch
 * can land on the very moment the user sends. Every other exclusive owner — the
 * page editors, sharing verbs, deleting the agent — keeps refusing at once.
 *
 * Known limit: a `credentials` hold is usually a short local write, but
 * `writeAttachments` (`serviceCredentials/service.ts`) can materialize a newly
 * attached record with a network fetch to cinna-core under the lock. On a slow
 * core the turn then waits the full {@link BRIEF_EXCLUSIVE_WAIT_MS} and is
 * refused as before. Moving that fetch outside the lock is a possible follow-up.
 */
const BRIEF_EXCLUSIVE_OWNERS: ReadonlySet<string> = new Set(['credentials'])
/** The longest a shared hold waits for brief exclusive holders before refusing as before. */
export const BRIEF_EXCLUSIVE_WAIT_MS = 3000

/** What a turn stopped during the wait (or before its body) rejects with; the caller maps it to its canceled ending. */
const STOPPED_WHILE_WAITING = 'The turn was stopped while waiting for its agent.'

/**
 * A shared hold now, or after the brief exclusive holders ahead of it are gone
 * (bounded by {@link BRIEF_EXCLUSIVE_WAIT_MS}). Refuses as {@link take} does
 * when the holder is not brief, or the wait runs out. An abort of `signal`
 * ends the wait at once, removing its waiter, and rejects.
 */
async function takeSharedWaitingOutBrief(agentId: string, owner: string, signal?: AbortSignal, origin?: HoldOrigin): Promise<TurnLockHandle> {
  const deadline = Date.now() + BRIEF_EXCLUSIVE_WAIT_MS
  for (;;) {
    if (signal?.aborted) throw new Error(STOPPED_WHILE_WAITING)
    const existing = blocker(agentId, 'shared')
    const left = deadline - Date.now()
    if (!existing || !BRIEF_EXCLUSIVE_OWNERS.has(existing.owner) || left <= 0) return take(agentId, owner, 'shared', undefined, origin)
    await new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        const waiters = releaseWaiters.get(agentId)?.filter((waiter) => waiter !== wake)
        if (waiters?.length) releaseWaiters.set(agentId, waiters)
        else releaseWaiters.delete(agentId)
      }
      const wake = (): void => { settle(); resolve() }
      const abort = (): void => { settle(); reject(new Error(STOPPED_WHILE_WAITING)) }
      const timer = setTimeout(() => { settle(); resolve() }, left)
      const waiters = releaseWaiters.get(agentId) ?? []
      waiters.push(wake)
      releaseWaiters.set(agentId, waiters)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }
}

async function withHeld<T>(handle: TurnLockHandle, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn()
  } finally {
    handle.release()
  }
}

/**
 * The owner of Credentials Lock's own shared hold (auto-protection, Finish setup into the lock,
 * Replace, Remove). It runs no agent code, so it never makes the agent's token bearer live, keeps
 * an unlock window open, or counts as a scheduled run's company.
 */
export const CREDENTIALS_PROTECT_OWNER = 'credentials-protect'

export const turnLock = {
  /** True while anything — a turn, a command, an editor write — holds this agent. */
  isLocked(agentId: string): boolean {
    return held.has(agentId)
  },

  /** True while an exclusive holder (the desktop's own folder write) holds this agent. */
  isExclusivelyLocked(agentId: string): boolean {
    return exclusiveHolder(agentId) !== undefined
  },

  /**
   * Take the lock exclusively, or refuse — while any holder, shared or
   * exclusive, exists. Never queues: a page edit that arrives mid-turn should
   * tell the user "the agent is running", not silently land seconds later. (A
   * runtime save is not one: it takes {@link acquireShared} and lands at once.)
   *
   * @throws LocalAgentError `turn_in_progress`
   */
  acquire(agentId: string, owner: string): TurnLockHandle {
    return take(agentId, owner, 'exclusive')
  },

  /**
   * Take a shared hold, or refuse while an exclusive holder exists. Any number
   * of shared holders coexist: this is what a turn or a command takes.
   *
   * @throws LocalAgentError `turn_in_progress`
   */
  acquireShared(agentId: string, owner: string, origin?: HoldOrigin): TurnLockHandle {
    return take(agentId, owner, 'shared', undefined, origin)
  },

  /**
   * A shared hold that yields: taken at once, or refused (`null`, never a
   * throw) while an exclusive holder exists **or an exclusive acquisition is
   * queued** for this agent. A dashboard run takes this (owner `'dashboard'`):
   * refused, the tile keeps its data and skips the tick. Reader preference
   * would otherwise let a steady stream of tile refreshes keep an editor save
   * or a credential write out for as long as a dashboard is open. Turns and
   * `/run:` keep {@link withSharedLock}.
   *
   * `onPreempt` makes the hold preemptible: an exclusive acquisition that
   * finds only preemptible holders evicts them (calling each `onPreempt`, which
   * must abort the run) and proceeds instead of refusing.
   */
  tryAcquireSharedYielding(agentId: string, owner: string, onPreempt?: () => void, origin?: HoldOrigin): TurnLockHandle | null {
    if (exclusiveHolder(agentId) || (queuedExclusive.get(agentId) ?? 0) > 0) return null
    return take(agentId, owner, 'shared', onPreempt, origin)
  },

  /** Run `fn` under the exclusive lock, releasing it however `fn` ends. */
  async withLock<T>(agentId: string, owner: string, fn: () => Promise<T> | T): Promise<T> {
    return withHeld(take(agentId, owner, 'exclusive'), fn)
  },

  /**
   * Run `fn` under a shared hold, releasing it however `fn` ends. Refuses while
   * an exclusive holder exists, except a brief credential write, which it waits
   * out for up to {@link BRIEF_EXCLUSIVE_WAIT_MS}. An abort of `signal` during
   * that wait rejects at once, and a signal already aborted once the hold is
   * taken releases it without running `fn`.
   *
   * @throws LocalAgentError `turn_in_progress`
   */
  async withSharedLock<T>(agentId: string, owner: string, fn: () => Promise<T> | T, signal?: AbortSignal, origin?: HoldOrigin): Promise<T> {
    return withHeld(await takeSharedWaitingOutBrief(agentId, owner, signal, origin), () => {
      if (signal?.aborted) throw new Error(STOPPED_WHILE_WAITING)
      return fn()
    })
  },

  /** Exclusive, queued: acquires atomically once no holder remains; cancellation removes its waiter. */
  withQueuedLock<T>(agentId: string, owner: string, signal: AbortSignal, fn: () => Promise<T> | T): Promise<T> {
    return withQueued(agentId, owner, 'exclusive', signal, fn)
  },

  /** Shared, queued: waits only while an exclusive holder exists; cancellation removes its waiter. */
  withQueuedSharedLock<T>(agentId: string, owner: string, signal: AbortSignal, fn: () => Promise<T> | T, origin?: HoldOrigin): Promise<T> {
    return withQueued(agentId, owner, 'shared', signal, fn, origin)
  },

  /**
   * The origin each shared hold on `agentId` recorded (null for one that recorded none), oldest
   * first. Holds share one bearer per agent, so a loopback request cannot say which of several
   * concurrent holds its child belongs to: the reader decides (the GitHub loopback refuses when
   * they work for different profiles, and otherwise answers for the newest). `exceptOwner`
   * leaves out the holds of that owner (Credentials Lock's own protection,
   * {@link CREDENTIALS_PROTECT_OWNER}, which runs no agent code).
   */
  sharedOrigins(agentId: string, exceptOwner?: string): Array<HoldOrigin | null> {
    // A Map iterates in insertion order and tokens only grow: oldest first.
    return [...held.get(agentId)?.values() ?? []]
      .filter((lock) => lock.mode === 'shared' && (exceptOwner === undefined || lock.owner !== exceptOwner))
      .map((lock) => lock.origin ?? null)
  },

  /** The origin the newest shared hold on `agentId` recorded; null when it recorded none or nothing holds it. */
  latestOrigin(agentId: string): HoldOrigin | null {
    return turnLock.sharedOrigins(agentId).at(-1) ?? null
  },

  /**
   * True while **any** agent is held.
   *
   * For the one guard whose blast radius is not a single agent: the local
   * engine is one process shared by every folder agent, so restarting it to
   * pick up a new config would end every conversation in flight, not just the
   * one whose folder changed. `isLocked` cannot answer that question — a
   * per-agent check would happily restart the engine out from under a turn
   * running in a different folder.
   */
  anyHeld(): boolean {
    return held.size > 0
  },

  /**
   * Call `fn` once the agent has no holder at all — immediately when it already
   * has none. Used by the watcher to defer a rescan it must not run mid-turn.
   */
  whenFree(agentId: string, fn: () => void): void {
    if (!held.has(agentId)) {
      fn()
      return
    }
    const waiters = releaseWaiters.get(agentId) ?? []
    waiters.push(fn)
    releaseWaiters.set(agentId, waiters)
  },

  /**
   * Drop everything. Only for shutdown and tests — a lock outliving the thing
   * that took it would block every later write for the life of the process.
   */
  releaseAll(): void {
    const ids = [...held.keys()]
    held.clear()
    for (const agentId of ids) fireWaiters(agentId)
    releaseWaiters.clear()
    queuedExclusive.clear()
  }
}
