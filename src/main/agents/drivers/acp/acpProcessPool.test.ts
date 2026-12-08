/**
 * The pool, with the process replaced by a stub.
 *
 * The pool's job is bookkeeping — one process per agent, who is holding it,
 * whether what it was started with still matches, when it may be reaped — and
 * none of that needs a real child. `acpConnection.test.ts` owns the process
 * facts; here `start` is a stub, and the clock and the timers are injected so
 * the five-minute reap can be proven in a millisecond and asserted against
 * `ACP_IDLE_REAP_MS` rather than against a number copied into the test.
 */
import { describe, expect, it, vi } from 'vitest'
import type { InitializeRequest, InitializeResponse } from '@agentclientprotocol/sdk'
import { createAcpProcessPool, type AcpProcessPoolDeps, type TimerHandle } from './acpProcessPool'
import {
  ACP_BUSY_REAP_CEILING_MS,
  ACP_IDLE_REAP_MS,
  ACP_PROTOCOL_VERSION,
  type AcpConnection,
  type AcpExit,
  type AcpLaunchSpec,
  type StartAcpConnection
} from './types'

/** Lets every pending promise chain run. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const INIT: InitializeRequest = { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} }
const INITIALIZED: InitializeResponse = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }

function spec(key: string): AcpLaunchSpec {
  return { command: '/bin/agent', args: [], env: {}, cwd: '/tmp', key }
}

interface StubConnection extends AcpConnection {
  disposals: number
  /** Make the process exit on its own, as a crash does. */
  die(exit?: Partial<AcpExit>): void
}

function stubConnection(pid: number): StubConnection {
  let settle!: (exit: AcpExit) => void
  const exited = new Promise<AcpExit>((resolve) => {
    settle = resolve
  })
  const stub: StubConnection = {
    pid,
    initialized: INITIALIZED,
    alive: true,
    exited,
    disposals: 0,
    newSession: async () => ({ sessionId: 'ses' }),
    loadSession: async () => ({}),
    setSessionMode: async () => ({}),
    setSessionConfigOption: async () => ({ configOptions: [] }),
    prompt: async () => ({ stopReason: 'end_turn' }),
    cancel: async () => undefined,
    steer: async () => ({ outcome: 'promptRequired' }),
    stopAsyncTask: async () => ({ stopped: false }),
    bindSession: () => () => undefined,
    observeSession: () => () => undefined,
    aliasSession: () => () => undefined,
    stderrTail: () => '',
    dispose: async () => {
      stub.disposals += 1
      ;(stub as { alive: boolean }).alive = false
      settle({ code: null, signal: 'SIGTERM', stderrTail: '' })
    },
    die: (exit) => {
      ;(stub as { alive: boolean }).alive = false
      settle({ code: 1, signal: null, stderrTail: '', ...exit })
    }
  }
  return stub
}

/** A `setTimer` that never fires on its own, so a test decides when time passes. */
function fakeTimers(): {
  setTimer: (fn: () => void, ms: number) => TimerHandle
  clearTimer: (handle: TimerHandle) => void
  pending: { fn: () => void; ms: number; cleared: boolean }[]
  fire(): void
} {
  const pending: { fn: () => void; ms: number; cleared: boolean }[] = []
  return {
    pending,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cleared: false }
      pending.push(entry)
      return entry
    },
    clearTimer: (handle) => {
      ;(handle as { cleared: boolean }).cleared = true
    },
    fire: () => {
      const live = pending.filter((entry) => !entry.cleared)
      for (const entry of live) {
        entry.cleared = true
        entry.fn()
      }
    }
  }
}

function poolWith(
  connections: StubConnection[],
  extra: { start?: StartAcpConnection } & Pick<AcpProcessPoolDeps, 'now' | 'isBusy' | 'lastActivityAt'> = {}
): {
  pool: ReturnType<typeof createAcpProcessPool>
  timers: ReturnType<typeof fakeTimers>
  start: ReturnType<typeof vi.fn>
} {
  const timers = fakeTimers()
  let next = 0
  const start = vi.fn(async () => connections[next++] ?? stubConnection(900 + next))
  const pool = createAcpProcessPool({
    start: (extra.start ?? start) as StartAcpConnection,
    now: extra.now ?? (() => 1_000),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    isBusy: extra.isBusy,
    lastActivityAt: extra.lastActivityAt
  })
  return { pool, timers, start }
}

describe('createAcpProcessPool', () => {
  it('shares a process across chat aliases while preserving independent holds and retirement', async () => {
    const connection = stubConnection(42)
    const { pool, start, timers } = poolWith([connection])
    const changes = vi.fn()
    pool.onStatus(changes)
    pool.share?.('chat-one', 'mode')
    pool.share?.('chat-two', 'mode')
    const releaseOne = pool.hold('chat-one')
    const releaseTwo = pool.hold('chat-two')
    const [one, two] = await Promise.all([pool.acquire('chat-one', spec('same'), INIT), pool.acquire('chat-two', spec('same'), INIT)])
    expect(one).toBe(two)
    expect(start).toHaveBeenCalledOnce()
    expect(changes).toHaveBeenCalledWith('chat-one', expect.objectContaining({ state: 'running' }))
    expect(changes).toHaveBeenCalledWith('chat-two', expect.objectContaining({ state: 'running' }))
    expect(pool.hasOtherOwners?.('chat-one')).toBe(true)
    pool.retire('chat-one')
    expect(pool.status('chat-one')).toEqual({ state: 'stopped' })
    expect(pool.status('chat-two').state).toBe('running')
    expect(connection.disposals).toBe(0)
    releaseOne()
    timers.fire()
    expect(connection.disposals).toBe(0)
    releaseTwo()
    timers.fire()
    expect(connection.disposals).toBe(1)
  })

  it('reads the live process’s key: none before a start, after an exit, or once a retire marked it', async () => {
    const { pool } = poolWith([stubConnection(1)])
    expect(pool.liveKey?.('a')).toBeNull()
    const release = pool.hold('a')
    await pool.acquire('a', spec('one'), INIT)
    expect(pool.liveKey?.('a')).toBe('one')
    pool.retire('a')
    expect(pool.status('a').state).toBe('running')
    expect(pool.liveKey?.('a')).toBeNull()
    release()
    expect(pool.liveKey?.('a')).toBeNull()
  })

  it('keeps a utility hold alive after the last chat owner leaves', async () => {
    const connection = stubConnection(42)
    const { pool } = poolWith([connection])
    pool.share?.('chat', 'mode')
    await pool.acquire('chat', spec('same'), INIT)
    const releaseUtility = pool.hold('mode')
    expect(pool.hasOtherOwners?.('chat')).toBe(true)
    pool.retire('chat')
    expect(connection.disposals).toBe(0)
    expect(pool.status('chat').state).toBe('stopped')
    releaseUtility()
    expect(connection.disposals).toBe(1)
  })

  it('fans a process exit out to all remaining chat owners', async () => {
    const connection = stubConnection(42)
    const { pool } = poolWith([connection])
    const changes = vi.fn()
    pool.onStatus(changes)
    pool.share?.('chat-one', 'mode')
    pool.share?.('chat-two', 'mode')
    await pool.acquire('chat-one', spec('same'), INIT)
    connection.die()
    await Promise.resolve()
    expect(changes).toHaveBeenCalledWith('chat-one', expect.objectContaining({ state: 'exited' }))
    expect(changes).toHaveBeenCalledWith('chat-two', expect.objectContaining({ state: 'exited' }))
  })

  it('does not cancel a shared startup when its first chat is canceled', async () => {
    const connection = stubConnection(42)
    let finish!: (connection: AcpConnection) => void
    const start = vi.fn(() => new Promise<AcpConnection>((resolve) => { finish = resolve }))
    const { pool } = poolWith([], { start })
    pool.share?.('chat-one', 'mode')
    pool.share?.('chat-two', 'mode')
    const releaseOne = pool.hold('chat-one')
    const releaseTwo = pool.hold('chat-two')
    const canceled = new AbortController()
    const first = pool.acquire('chat-one', spec('same'), INIT, canceled.signal)
    const second = pool.acquire('chat-two', spec('same'), INIT)
    canceled.abort()
    pool.retire('chat-one')
    releaseOne()
    finish(connection)
    expect(await second).toBe(connection)
    await first
    expect(start).toHaveBeenCalledWith(spec('same'), INIT)
    expect(connection.disposals).toBe(0)
    releaseTwo()
  })

  it('waits for the other chat to finish before replacing a shared process whose key moved', async () => {
    const [old, fresh] = [stubConnection(42), stubConnection(43)]
    const { pool, start } = poolWith([old, fresh])
    pool.share?.('chat-one', 'mode')
    pool.share?.('chat-two', 'mode')
    const releaseOne = pool.hold('chat-one')
    await pool.acquire('chat-one', spec('same'), INIT)
    const releaseTwo = pool.hold('chat-two')
    let got: AcpConnection | undefined
    void pool.acquire('chat-two', spec('new-environment'), INIT).then((conn) => { got = conn })
    await flush()
    expect(got).toBeUndefined()
    expect(old.disposals).toBe(0)
    expect(pool.peek?.('chat-one', 'same')).toBe(old)
    releaseOne()
    await flush()
    expect(got).toBe(fresh)
    expect(old.disposals).toBe(1)
    expect(start).toHaveBeenCalledTimes(2)
    releaseTwo()
  })

  it('rebinds one idle chat to another runtime without changing its former peers', async () => {
    const { pool, start } = poolWith([stubConnection(1), stubConnection(2)])
    pool.share?.('chat-one', 'mode')
    pool.share?.('chat-two', 'mode')
    const first = await pool.acquire('chat-one', spec('same'), INIT)
    pool.share?.('chat-one', 'other-mode')
    const second = await pool.acquire('chat-one', spec('different'), INIT)
    expect(first).not.toBe(second)
    expect(pool.peek?.('chat-two', 'same')).toBe(first)
    expect(first.alive).toBe(true)
    expect(start).toHaveBeenCalledTimes(2)
  })
  it('only peeks a matching live non-retired process and never starts one', async () => {
    const connection = stubConnection(42)
    const { pool, start } = poolWith([connection])
    expect(pool.peek?.('a', 'one')).toBeUndefined()
    expect(start).not.toHaveBeenCalled()
    await pool.acquire('a', spec('one'), INIT)
    expect(pool.peek?.('a', 'one')).toBe(connection)
    expect(pool.peek?.('a', 'two')).toBeUndefined()
    const release = pool.hold('a')
    pool.retire('a')
    expect(pool.peek?.('a', 'one')).toBeUndefined()
    release()
    expect(start).toHaveBeenCalledOnce()
  })
  it('starts nothing until a turn asks, then reports the running process', async () => {
    const conn = stubConnection(101)
    const { pool, start } = poolWith([conn])

    expect(pool.status('a')).toEqual({ state: 'stopped' })
    expect(start).not.toHaveBeenCalled()

    const acquired = await pool.acquire('a', spec('k1'), INIT)

    expect(acquired).toBe(conn)
    expect(pool.status('a')).toEqual({ state: 'running', pid: 101, since: 1_000 })
  })

  it('hands the same process to the next turn while the spec key holds', async () => {
    const { pool, start } = poolWith([stubConnection(1), stubConnection(2)])

    const first = await pool.acquire('a', spec('k1'), INIT)
    const second = await pool.acquire('a', spec('k1'), INIT)

    expect(second).toBe(first)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('shares one start between concurrent turns on one agent', async () => {
    const conn = stubConnection(1)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const start = vi.fn(async () => {
      await gate
      return conn
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })

    const both = Promise.all([
      pool.acquire('a', spec('k1'), INIT),
      pool.acquire('a', spec('k1'), INIT)
    ])
    expect(pool.status('a')).toEqual({ state: 'starting' })
    release()

    expect(await both).toEqual([conn, conn])
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('lets one turn stop during a joined start without failing the other turn', async () => {
    const conn = stubConnection(1)
    let finish!: (connection: AcpConnection) => void
    let startSignal: AbortSignal | undefined
    const start = vi.fn((_spec: AcpLaunchSpec, _init: InitializeRequest, options?: { signal?: AbortSignal }) => {
      startSignal = options?.signal
      // Like the real start: an abort kills the process being started.
      return new Promise<AcpConnection>((resolve, reject) => {
        finish = resolve
        options?.signal?.addEventListener('abort', () => reject(new Error('The ACP start was canceled.')))
      })
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })
    const stopA = new AbortController()
    const stopB = new AbortController()
    const a = pool.acquire('a', spec('k1'), INIT, stopA.signal)
    const b = pool.acquire('a', spec('k1'), INIT, stopB.signal)

    stopA.abort()
    await expect(a).rejects.toThrow('canceled')
    expect(startSignal?.aborted).toBe(false)

    finish(conn)
    expect(await b).toBe(conn)
    expect(start).toHaveBeenCalledTimes(1)
    expect(conn.disposals).toBe(0)
    expect(pool.status('a')).toEqual({ state: 'running', pid: 1, since: 1_000 })
  })

  it('cancels a joined start once every turn waiting on it has stopped', async () => {
    const conn = stubConnection(1)
    let finish!: (connection: AcpConnection) => void
    let startSignal: AbortSignal | undefined
    const start = vi.fn((_spec: AcpLaunchSpec, _init: InitializeRequest, options?: { signal?: AbortSignal }) => {
      startSignal = options?.signal
      // Like the real start: an abort kills the process being started.
      return new Promise<AcpConnection>((resolve, reject) => {
        finish = resolve
        options?.signal?.addEventListener('abort', () => reject(new Error('The ACP start was canceled.')))
      })
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })
    const stopA = new AbortController()
    const stopB = new AbortController()
    const a = pool.acquire('a', spec('k1'), INIT, stopA.signal)
    const b = pool.acquire('a', spec('k1'), INIT, stopB.signal)

    stopA.abort()
    await expect(a).rejects.toThrow('canceled')
    expect(startSignal?.aborted).toBe(false)
    stopB.abort()
    await expect(b).rejects.toThrow('canceled')
    expect(startSignal?.aborted).toBe(true)

    await vi.waitFor(() => expect(pool.status('a')).toEqual({ state: 'stopped' }))
    finish(conn)
    expect(conn.disposals).toBe(0)
  })

  it('still cancels a start whose only caller stops', async () => {
    let startSignal: AbortSignal | undefined
    const start = vi.fn((_spec: AcpLaunchSpec, _init: InitializeRequest, options?: { signal?: AbortSignal }) => {
      startSignal = options?.signal
      return new Promise<AcpConnection>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('The ACP start was canceled.')))
      })
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })
    const stop = new AbortController()
    const only = pool.acquire('a', spec('k1'), INIT, stop.signal)
    stop.abort()
    await expect(only).rejects.toThrow('canceled')
    expect(startSignal?.aborted).toBe(true)
  })

  it('keeps one process per agent', async () => {
    const [one, two] = [stubConnection(1), stubConnection(2)]
    const { pool, start } = poolWith([one, two])

    expect(await pool.acquire('a', spec('k1'), INIT)).toBe(one)
    expect(await pool.acquire('b', spec('k1'), INIT)).toBe(two)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('retires and replaces a process whose spec key moved', async () => {
    const [one, two] = [stubConnection(1), stubConnection(2)]
    const { pool } = poolWith([one, two])

    await pool.acquire('a', spec('k1'), INIT)
    const replacement = await pool.acquire('a', spec('k2'), INIT)

    expect(replacement).toBe(two)
    expect(one.disposals).toBe(1)
    expect(pool.status('a')).toEqual({ state: 'running', pid: 2, since: 1_000 })
  })

  it('replaces a process that is no longer alive, key or no key', async () => {
    const [one, two] = [stubConnection(1), stubConnection(2)]
    const { pool } = poolWith([one, two])

    await pool.acquire('a', spec('k1'), INIT)
    one.die()
    await Promise.resolve()

    expect(await pool.acquire('a', spec('k1'), INIT)).toBe(two)
  })

  it('does not restart an exited process on its own, and says so', async () => {
    const [one, two] = [stubConnection(1), stubConnection(2)]
    const { pool, start } = poolWith([one, two])

    await pool.acquire('a', spec('k1'), INIT)
    one.die({ code: 9 })
    await one.exited

    expect(pool.status('a')).toEqual({
      state: 'exited',
      exit: { code: 9, signal: null, stderrTail: '' },
      at: 1_000
    })
    expect(start).toHaveBeenCalledTimes(1)

    await pool.acquire('a', spec('k1'), INIT)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('reaps an idle process after exactly the idle window', async () => {
    const conn = stubConnection(1)
    const { pool, timers } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    const reap = timers.pending.find((entry) => !entry.cleared)

    expect(reap?.ms).toBe(ACP_IDLE_REAP_MS)
    timers.fire()

    expect(conn.disposals).toBe(1)
    expect(pool.status('a')).toEqual({ state: 'stopped' })
  })

  it('does not reap while a turn holds the process', async () => {
    const conn = stubConnection(1)
    const { pool, timers } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    const release = pool.hold('a')
    timers.fire()

    expect(conn.disposals).toBe(0)
    expect(pool.status('a')).toEqual({ state: 'running', pid: 1, since: 1_000 })

    release()
    timers.fire()
    expect(conn.disposals).toBe(1)
  })

  it('waits for the last hold before the clock starts', async () => {
    const conn = stubConnection(1)
    const { pool, timers } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    const first = pool.hold('a')
    const second = pool.hold('a')

    first()
    timers.fire()
    expect(conn.disposals).toBe(0)

    second()
    timers.fire()
    expect(conn.disposals).toBe(1)
  })

  it('ignores a release that runs twice', async () => {
    const conn = stubConnection(1)
    const { pool, timers } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    const first = pool.hold('a')
    const second = pool.hold('a')
    first()
    first()

    timers.fire()
    expect(conn.disposals).toBe(0)
    second()
  })

  it('cancels a pending reap when the next turn acquires', async () => {
    const conn = stubConnection(1)
    const { pool, timers } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    await pool.acquire('a', spec('k1'), INIT)

    // One armed timer, not two: a stale one left behind by the first acquire
    // would fire in the middle of a later turn and take its process away.
    expect(timers.pending.filter((entry) => !entry.cleared)).toHaveLength(1)
    timers.fire()
    expect(conn.disposals).toBe(1)
  })

  it('lets an in-flight start finish before replacing it for a moved key', async () => {
    const [one, two] = [stubConnection(1), stubConnection(2)]
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let call = 0
    const start = vi.fn(async () => {
      if (call++ === 0) {
        await gate
        return one
      }
      return two
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })

    const first = pool.acquire('a', spec('k1'), INIT)
    const second = pool.acquire('a', spec('k2'), INIT)
    release()

    expect(await first).toBe(one)
    expect(await second).toBe(two)
    // The first process is not leaked: the second acquire owns retiring it.
    expect(one.disposals).toBe(1)
    expect(pool.status('a')).toEqual({ state: 'running', pid: 2, since: 1_000 })
  })

  it('stops a retired process at once when nothing holds it', async () => {
    const conn = stubConnection(1)
    const { pool } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    pool.retire('a')
    await Promise.resolve()

    expect(conn.disposals).toBe(1)
    expect(pool.status('a')).toEqual({ state: 'stopped' })
  })

  it('defers a retire that lands mid-turn to the last release', async () => {
    const conn = stubConnection(1)
    const { pool } = poolWith([conn])

    await pool.acquire('a', spec('k1'), INIT)
    const release = pool.hold('a')
    pool.retire('a')

    expect(conn.disposals).toBe(0)

    release()
    await Promise.resolve()
    expect(conn.disposals).toBe(1)
  })

  it('never hands a retired live process to a new turn: it waits for the drain and gets a fresh one', async () => {
    const [conn, fresh] = [stubConnection(1), stubConnection(2)]
    const { pool, start } = poolWith([conn, fresh])

    const releaseFirst = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    // The first turn's orphaned cancel (or its ceiling) asks for a retire.
    pool.retire('a')
    // Another chat's turn on the same agent arrives while it still runs.
    const releaseSecond = pool.hold('a')
    let got: AcpConnection | undefined
    void pool.acquire('a', spec('k1'), INIT).then((c) => { got = c })
    await flush()
    expect(got).toBeUndefined()
    expect(conn.disposals).toBe(0)
    expect(start).toHaveBeenCalledOnce()

    releaseFirst()
    await flush()
    expect(conn.disposals).toBe(1)
    expect(got).toBe(fresh)
    expect(start).toHaveBeenCalledTimes(2)
    // The mark was the old process's; the fresh one outlives its turn.
    releaseSecond()
    await flush()
    expect(fresh.disposals).toBe(0)
    expect(pool.peek?.('a', 'k1')).toBe(fresh)
  })

  it('starts nothing for a turn waiting out a drain once the app is shutting down', async () => {
    const [old, fresh] = [stubConnection(1), stubConnection(2)]
    const { pool, start } = poolWith([old, fresh])
    pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    pool.hold('a')
    const waiting = pool.acquire('a', spec('k2'), INIT, new AbortController().signal)
    await flush()
    await pool.shutdown()
    await expect(waiting).rejects.toThrow('The ACP start was canceled.')
    expect(start).toHaveBeenCalledOnce()
    expect(old.disposals).toBe(1)
  })

  it('waits for a sibling turn before replacing a process whose key moved, instead of refusing', async () => {
    const [old, fresh] = [stubConnection(1), stubConnection(2)]
    const { pool } = poolWith([old, fresh])
    const releaseSibling = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    const releaseOwn = pool.hold('a')
    let got: AcpConnection | undefined
    void pool.acquire('a', spec('k2'), INIT, new AbortController().signal).then((c) => { got = c })
    await flush()
    expect(got).toBeUndefined()
    expect(old.disposals).toBe(0)
    releaseSibling()
    await flush()
    expect(old.disposals).toBe(1)
    expect(got).toBe(fresh)
    expect(pool.status('a')).toEqual({ state: 'running', pid: 2, since: 1_000 })
    releaseOwn()
  })

  it('lets two turns waiting for the same new key share one start, without waiting on each other', async () => {
    const [old, fresh] = [stubConnection(1), stubConnection(2)]
    const { pool, start } = poolWith([old, fresh])
    const releaseSibling = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    const releaseX = pool.hold('a')
    const x = pool.acquire('a', spec('k2'), INIT, new AbortController().signal)
    const releaseY = pool.hold('a')
    const y = pool.acquire('a', spec('k2'), INIT)
    await flush()
    releaseSibling()
    expect(await x).toBe(fresh)
    expect(await y).toBe(fresh)
    expect(start).toHaveBeenCalledTimes(2)
    expect(old.disposals).toBe(1)
    releaseX()
    releaseY()
  })

  it('serves two waiting turns with different keys one after the other, without deadlock', async () => {
    const [old, two, three] = [stubConnection(1), stubConnection(2), stubConnection(3)]
    const { pool } = poolWith([old, two, three])
    const releaseSibling = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    const releaseX = pool.hold('a')
    const x = pool.acquire('a', spec('k2'), INIT)
    const releaseY = pool.hold('a')
    let gotY: AcpConnection | undefined
    void pool.acquire('a', spec('k3'), INIT).then((c) => { gotY = c })
    await flush()
    releaseSibling()
    expect(await x).toBe(two)
    await flush()
    // Y's process is not X's: it waits for X's turn to end.
    expect(gotY).toBeUndefined()
    expect(two.disposals).toBe(0)
    releaseX()
    await flush()
    expect(two.disposals).toBe(1)
    expect(gotY).toBe(three)
    releaseY()
  })

  it('lets a turn waiting for the drain stop at once, without holding up the others', async () => {
    const [old, fresh] = [stubConnection(1), stubConnection(2)]
    const { pool, start } = poolWith([old, fresh])
    const releaseSibling = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    const releaseX = pool.hold('a')
    const stopX = new AbortController()
    const x = pool.acquire('a', spec('k2'), INIT, stopX.signal)
    const releaseY = pool.hold('a')
    let gotY: AcpConnection | undefined
    void pool.acquire('a', spec('k2'), INIT).then((c) => { gotY = c })
    await flush()
    stopX.abort()
    await expect(x).rejects.toThrow('The ACP start was canceled.')
    releaseX()
    await flush()
    // X left; the sibling still runs, so nothing is replaced yet.
    expect(gotY).toBeUndefined()
    expect(old.disposals).toBe(0)
    releaseSibling()
    await flush()
    expect(gotY).toBe(fresh)
    expect(start).toHaveBeenCalledTimes(2)
    releaseY()
  })

  it('reports the wait to every caller of the start, and its end: on the drain, and on a caller’s own Stop', async () => {
    // Mutation: drop `setWaiting` from the drain loop and nothing is ever said.
    const { pool } = poolWith([stubConnection(1), stubConnection(2)])
    const releaseOld = pool.hold('a')
    const heard: Record<string, unknown[]> = { old: [], x: [], joined: [], later: [] }
    const on = (who: string) => (reason: unknown): void => { heard[who].push(reason) }
    await pool.acquire('a', spec('k1'), INIT, undefined, on('old'))
    const releaseX = pool.hold('a')
    const stopX = new AbortController()
    const x = pool.acquire('a', spec('k2'), INIT, stopX.signal, on('x'))
    pool.hold('a')
    const joined = pool.acquire('a', spec('k2'), INIT, new AbortController().signal, on('joined'))
    // Queued behind that start, on a key of its own: it waits for the same turn.
    pool.hold('a')
    void pool.acquire('a', spec('k3'), INIT, new AbortController().signal, on('later')).catch(() => undefined)
    await flush()
    expect(heard).toEqual({ old: [], x: ['changed'], joined: ['changed'], later: ['changed'] })
    stopX.abort()
    await expect(x).rejects.toThrow('canceled')
    expect(heard.x).toEqual(['changed', null])
    expect(heard.joined).toEqual(['changed'])
    releaseX()
    releaseOld()
    await joined
    expect(heard.joined).toEqual(['changed', null])
    expect(heard.x).toEqual(['changed', null])
    expect(heard.old).toEqual([])
  })

  it('tells a restart from changed settings, and says nothing for a swap with nobody on the process', async () => {
    const { pool } = poolWith([stubConnection(1), stubConnection(2), stubConnection(3)])
    const heard: unknown[] = []
    const release = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    release()
    const releaseSecond = pool.hold('a')
    await pool.acquire('a', spec('k2'), INIT, undefined, (reason) => heard.push(reason))
    expect(heard).toEqual([])
    pool.retire('a')
    pool.hold('a')
    const next = pool.acquire('a', spec('k2'), INIT, undefined, (reason) => heard.push(reason))
    await flush()
    expect(heard).toEqual(['restart'])
    releaseSecond()
    await next
    expect(heard).toEqual(['restart', null])
  })

  it('stops waiting, and starts nothing, once the only waiting turn stops', async () => {
    const old = stubConnection(1)
    const { pool, start } = poolWith([old])
    const releaseSibling = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    const releaseX = pool.hold('a')
    const stopX = new AbortController()
    const x = pool.acquire('a', spec('k2'), INIT, stopX.signal)
    await flush()
    stopX.abort()
    await expect(x).rejects.toThrow('The ACP start was canceled.')
    releaseX()
    releaseSibling()
    await flush()
    expect(start).toHaveBeenCalledOnce()
    expect(old.disposals).toBe(0)
  })

  it('lets a waiting turn proceed when a retired process exits on its own', async () => {
    const [conn, fresh] = [stubConnection(1), stubConnection(2)]
    const { pool } = poolWith([conn, fresh])
    const releaseFirst = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    pool.retire('a')
    const releaseSecond = pool.hold('a')
    let got: AcpConnection | undefined
    void pool.acquire('a', spec('k1'), INIT).then((c) => { got = c })
    await flush()
    expect(got).toBeUndefined()
    conn.die()
    await flush()
    expect(got).toBe(fresh)
    // The mark died with the process it was aimed at.
    releaseFirst()
    releaseSecond()
    await flush()
    expect(fresh.disposals).toBe(0)
    expect(pool.peek?.('a', 'k1')).toBe(fresh)
  })

  it('keeps a retire aimed at a start in flight when a sibling turn joins that start', async () => {
    const conn = stubConnection(1)
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const start = vi.fn(async () => { await gate; return conn })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })

    const releaseFirst = pool.hold('a')
    const first = pool.acquire('a', spec('k1'), INIT)
    pool.retire('a')
    const releaseSecond = pool.hold('a')
    const second = pool.acquire('a', spec('k1'), INIT)
    finish()
    expect(await first).toBe(conn)
    expect(await second).toBe(conn)
    expect(start).toHaveBeenCalledOnce()

    releaseFirst()
    await Promise.resolve()
    expect(conn.disposals).toBe(0)
    releaseSecond()
    await Promise.resolve()
    expect(conn.disposals).toBe(1)
  })

  it('does not let a retire aimed at a failed start doom the next fresh process', async () => {
    const fresh = stubConnection(2)
    let fail!: (err: Error) => void
    let calls = 0
    const start = vi.fn(() => {
      calls += 1
      if (calls === 1) return new Promise<AcpConnection>((_resolve, reject) => { fail = reject })
      return Promise.resolve(fresh as AcpConnection)
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })

    const first = pool.acquire('a', spec('k1'), INIT)
    pool.retire('a')
    fail(new Error('spawn failed'))
    await expect(first).rejects.toThrow('spawn failed')

    expect(await pool.acquire('a', spec('k1'), INIT)).toBe(fresh)
    await Promise.resolve()
    expect(fresh.disposals).toBe(0)
    expect(pool.status('a').state).toBe('running')
  })

  it('counts a sibling turn of the same agent as another owner, but not the caller’s own hold', async () => {
    const { pool } = poolWith([stubConnection(1)])
    const own = pool.hold('a')
    await pool.acquire('a', spec('k1'), INIT)
    expect(pool.hasOtherOwners?.('a', 1)).toBe(false)
    const sibling = pool.hold('a')
    expect(pool.hasOtherOwners?.('a', 1)).toBe(true)
    sibling()
    own()
  })

  it('stops a process that was still starting when it was retired', async () => {
    const conn = stubConnection(1)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const start = vi.fn(async () => {
      await gate
      return conn
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })

    const acquiring = pool.acquire('a', spec('k1'), INIT)
    pool.retire('a')
    release()
    await acquiring
    await Promise.resolve()

    expect(conn.disposals).toBe(1)
    expect(pool.status('a')).toEqual({ state: 'stopped' })
  })

  it('waits out a start in flight before declaring shutdown done', async () => {
    const conn = stubConnection(1)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const start = vi.fn(async () => {
      await gate
      return conn
    })
    const { pool } = poolWith([], { start: start as unknown as StartAcpConnection })

    const acquiring = pool.acquire('a', spec('k1'), INIT)
    const done = pool.shutdown()
    release()
    await acquiring
    await done

    // Nothing survives quit: a process that finished starting after the window
    // closed would otherwise hold a session open with nobody to stop it.
    expect(conn.disposals).toBe(1)
  })

  it('retiring an agent nobody ever started is a no-op', () => {
    const { pool } = poolWith([])
    expect(() => pool.retire('never')).not.toThrow()
    expect(pool.status('never')).toEqual({ state: 'stopped' })
  })

  it('reports every state change until the listener unsubscribes', async () => {
    const conn = stubConnection(1)
    const { pool } = poolWith([conn])
    const seen: string[] = []
    const off = pool.onStatus((agentId, state) => seen.push(`${agentId}:${state.state}`))

    await pool.acquire('a', spec('k1'), INIT)
    off()
    pool.retire('a')
    await Promise.resolve()

    expect(seen).toEqual(['a:starting', 'a:running'])
  })

  it('kills a running process before it yields, because nobody awaits shutdown', async () => {
    // Electron does not await a `will-quit` handler, so **anything `shutdown`
    // does after its first await may simply not happen** — and that makes the
    // ordering inside it a property worth pinning rather than a style. A start
    // in flight has nothing to kill yet and has to be waited out; a process
    // that is already running does not, and must not end up behind that wait.
    //
    // This holds today whichever way the two passes are written, because
    // `stopNow` reaches `killTree` before its own first await. What it guards
    // is the edit that puts an await in front of the kill.
    const running = stubConnection(1)
    let stuck = false
    const { pool } = poolWith([running], {
      start: (async (spec) => {
        if (spec.key === 'never') {
          stuck = true
          return new Promise<never>(() => {})
        }
        return running
      }) as unknown as StartAcpConnection
    })

    await pool.acquire('a', spec('k1'), INIT)
    void pool.acquire('b', spec('never'), INIT)
    expect(stuck).toBe(true)

    // No await between the call and the assertion: the kill has to have already
    // happened by the time `shutdown` first yields.
    void pool.shutdown()
    expect(running.disposals).toBe(1)
  })

  it('leaves nothing running after shutdown', async () => {
    const [one, two] = [stubConnection(1), stubConnection(2)]
    const { pool } = poolWith([one, two])

    await pool.acquire('a', spec('k1'), INIT)
    await pool.acquire('b', spec('k1'), INIT)
    pool.hold('a')
    await pool.shutdown()

    expect([one.disposals, two.disposals]).toEqual([1, 1])
    expect(pool.status('a')).toEqual({ state: 'stopped' })
    expect(pool.status('b')).toEqual({ state: 'stopped' })
  })

  it('reports a failed start as stopped, and lets the next turn try again', async () => {
    const conn = stubConnection(1)
    const start = vi
      .fn<StartAcpConnection>()
      .mockRejectedValueOnce(new Error('/bin/agent exited (code 1) before answering initialize'))
      .mockResolvedValueOnce(conn)
    const { pool } = poolWith([], { start })

    await expect(pool.acquire('a', spec('k1'), INIT)).rejects.toThrow(/before answering initialize/)
    expect(pool.status('a')).toEqual({ state: 'stopped' })

    expect(await pool.acquire('a', spec('k1'), INIT)).toBe(conn)
  })

  describe('the reaper and running background work', () => {
    it('defers the reap while the agent is busy, and reaps once it is not', async () => {
      const conn = stubConnection(1)
      let busy = true
      let clock = 0
      const { pool, timers } = poolWith([conn], {
        now: () => clock,
        isBusy: () => busy,
        lastActivityAt: () => clock
      })

      await pool.acquire('a', spec('k1'), INIT)
      clock += ACP_IDLE_REAP_MS
      timers.fire()

      expect(conn.disposals).toBe(0)
      expect(pool.status('a').state).toBe('running')
      // Rescheduled, not stopped: the next check is one idle window away.
      expect(timers.pending.filter((entry) => !entry.cleared).map((entry) => entry.ms)).toEqual([ACP_IDLE_REAP_MS])

      busy = false
      clock += ACP_IDLE_REAP_MS
      timers.fire()

      expect(conn.disposals).toBe(1)
      expect(pool.status('a')).toEqual({ state: 'stopped' })
    })

    it('reaps a busy agent anyway once its last activity is older than the ceiling', async () => {
      const conn = stubConnection(1)
      let clock = 0
      const lastActivity = 0
      const { pool, timers } = poolWith([conn], {
        now: () => clock,
        isBusy: () => true,
        lastActivityAt: () => lastActivity
      })

      await pool.acquire('a', spec('k1'), INIT)
      clock = ACP_BUSY_REAP_CEILING_MS - 1
      timers.fire()
      expect(conn.disposals).toBe(0)

      clock = ACP_BUSY_REAP_CEILING_MS
      timers.fire()
      expect(conn.disposals).toBe(1)
      expect(pool.status('a')).toEqual({ state: 'stopped' })
    })

    it('measures the ceiling from the release when nobody reports activity', async () => {
      const conn = stubConnection(1)
      let clock = 5_000
      const { pool, timers } = poolWith([conn], { now: () => clock, isBusy: () => true })

      await pool.acquire('a', spec('k1'), INIT)
      pool.hold('a')()
      clock = 5_000 + ACP_BUSY_REAP_CEILING_MS - 1
      timers.fire()
      expect(conn.disposals).toBe(0)

      clock = 5_000 + ACP_BUSY_REAP_CEILING_MS
      timers.fire()
      expect(conn.disposals).toBe(1)
    })

    it('measures the ceiling from the last turn when that is later than the last activity', async () => {
      // A background process started long ago and has been quiet since; the
      // user kept chatting. Pausing now must not be reaped at once.
      const conn = stubConnection(1)
      let clock = 0
      const { pool, timers } = poolWith([conn], {
        now: () => clock,
        isBusy: () => true,
        lastActivityAt: () => 0
      })

      await pool.acquire('a', spec('k1'), INIT)
      const release = pool.hold('a')
      clock = ACP_BUSY_REAP_CEILING_MS + 60_000
      release()
      clock += ACP_IDLE_REAP_MS
      timers.fire()
      expect(conn.disposals).toBe(0)

      clock = ACP_BUSY_REAP_CEILING_MS + 60_000 + ACP_BUSY_REAP_CEILING_MS
      timers.fire()
      expect(conn.disposals).toBe(1)
    })

    it('still reaps a not-busy agent after exactly the idle window', async () => {
      const conn = stubConnection(1)
      const isBusy = vi.fn(() => false)
      const { pool, timers } = poolWith([conn], { isBusy })

      await pool.acquire('a', spec('k1'), INIT)
      expect(timers.pending.find((entry) => !entry.cleared)?.ms).toBe(ACP_IDLE_REAP_MS)
      timers.fire()

      expect(isBusy).toHaveBeenCalledWith('a')
      expect(conn.disposals).toBe(1)
    })

    it('does not ask whether a held agent is busy: a turn outranks the question', async () => {
      const conn = stubConnection(1)
      const isBusy = vi.fn(() => true)
      const { pool, timers } = poolWith([conn], { isBusy })

      await pool.acquire('a', spec('k1'), INIT)
      pool.hold('a')
      timers.fire()

      expect(isBusy).not.toHaveBeenCalled()
      expect(conn.disposals).toBe(0)
    })
  })

  describe('a process leaving running reaches the listeners once', () => {
    // The wiring marks what a process was doing as lost on these; each exit
    // path has to be heard, and heard once.
    const leftRunning = (seen: string[]): string[] => seen.filter((s) => s !== 'a:starting' && s !== 'a:running')

    it('on an exit', async () => {
      const conn = stubConnection(1)
      const { pool } = poolWith([conn])
      const seen: string[] = []
      pool.onStatus((agentId, state) => seen.push(`${agentId}:${state.state}`))

      await pool.acquire('a', spec('k1'), INIT)
      conn.die()
      await conn.exited
      await Promise.resolve()

      expect(leftRunning(seen)).toEqual(['a:exited'])
    })

    it('on a retire', async () => {
      const conn = stubConnection(1)
      const { pool } = poolWith([conn])
      const seen: string[] = []
      pool.onStatus((agentId, state) => seen.push(`${agentId}:${state.state}`))

      await pool.acquire('a', spec('k1'), INIT)
      pool.retire('a')
      await conn.exited
      await Promise.resolve()

      expect(leftRunning(seen)).toEqual(['a:stopped'])
    })

    it('on a reap, including one past the busy ceiling', async () => {
      const conn = stubConnection(1)
      let clock = 0
      const { pool, timers } = poolWith([conn], { now: () => clock, isBusy: () => true })
      const seen: string[] = []
      pool.onStatus((agentId, state) => seen.push(`${agentId}:${state.state}`))

      await pool.acquire('a', spec('k1'), INIT)
      clock = ACP_BUSY_REAP_CEILING_MS
      timers.fire()
      await conn.exited
      await Promise.resolve()

      expect(leftRunning(seen)).toEqual(['a:stopped'])
    })
  })
})

/**
 * Claude's auth mode, credential or key changed (Settings, or an account sync
 * rotating a key): idle processes started under the old fingerprint stop now,
 * busy ones finish their turn and are replaced by the next acquire.
 */
describe('retireStaleAuth', () => {
  const authSpec = (key: string, authFingerprint?: string): AcpLaunchSpec => ({ ...spec(key), authFingerprint })

  it('stops an idle process started under another fingerprint, and leaves a current one', async () => {
    const stale = stubConnection(1)
    const current = stubConnection(2)
    const { pool } = poolWith([stale, current])
    await pool.acquire('old', authSpec('k1', 'subscription'), INIT)
    await pool.acquire('fresh', authSpec('k2', 'api_key:abc'), INIT)
    expect(pool.retireStaleAuth!('api_key:abc')).toEqual(['old'])
    await flush()
    expect(stale.disposals).toBe(1)
    expect(current.disposals).toBe(0)
    expect(pool.status('old').state).toBe('stopped')
    expect(pool.status('fresh').state).toBe('running')
  })

  it('never touches a process that named no fingerprint (every engine but Claude)', async () => {
    const other = stubConnection(1)
    const { pool } = poolWith([other])
    await pool.acquire('codex', spec('k'), INIT)
    expect(pool.retireStaleAuth!('api_key:abc')).toEqual([])
    expect(other.disposals).toBe(0)
  })

  it('lets a held process finish its turn; the next acquire replaces it because its key moved', async () => {
    const stale = stubConnection(1)
    const replacement = stubConnection(2)
    const { pool } = poolWith([stale, replacement])
    const release = pool.hold('agent')
    await pool.acquire('agent', authSpec('k-sub', 'subscription'), INIT)
    expect(pool.retireStaleAuth!('api_key:abc')).toEqual([])
    await flush()
    expect(stale.disposals).toBe(0)
    release()
    // The new environment carries the key, so the spec key differs.
    const release2 = pool.hold('agent')
    const conn = await pool.acquire('agent', authSpec('k-api', 'api_key:abc'), INIT)
    expect(conn).toBe(replacement)
    expect(stale.disposals).toBe(1)
    release2()
  })

  it('leaves a process with background work running', async () => {
    const busy = stubConnection(1)
    const { pool } = poolWith([busy], { isBusy: (id) => id === 'agent' })
    await pool.acquire('agent', authSpec('k', 'subscription'), INIT)
    expect(pool.retireStaleAuth!('api_key:abc')).toEqual([])
    expect(busy.disposals).toBe(0)
  })
})
