import { afterEach, describe, it, expect, vi } from 'vitest'
import type { LoginMark, LoginMarkSlot } from './loginMarkStore'
import {
  ClaudeAuthProbe,
  parseClaudeAuthStatus,
  probeClaudeAuth,
  type ClaudeAuthStatus
} from './claudeAuth'

const log = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }))
vi.mock('../../../logger/logger', () => ({ createLogger: () => log }))
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

/**
 * The readiness probe, driven with no binary.
 *
 * What is asserted here is the pair of rules that came out of watching the real
 * `claude` 2.1.266 and that nothing in a type or a man page would have given
 * us: **a logged-out install exits non-zero and still answers on stdout**, so
 * the exit code must not gate the parse; and **an unreadable answer is
 * `unknown`, never `logged_out`**, so a CLI whose output shape moves cannot
 * lock every user out of an engine that still works.
 *
 * The second half of the verification is not here and cannot be: whether the
 * command behaves this way is a fact about the binary, recorded in
 * `docs/agents/local_agents/claude_contract.md` §5 and re-checked by hand.
 *
 * The third rule is about what leaves this module: the account's email is read,
 * because the panel's whole question is which login pays; the organisation id
 * and name are not, because nothing asked. The test below pins both halves, so
 * a later "while we are here" widening has to argue with a named assertion.
 */

const LOGGED_IN = JSON.stringify({
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  subscriptionType: 'max',
  analyticsDisabled: false,
  projectsDirectory: '/Users/x/.claude/projects',
  // The three fields this module must never surface. Present here precisely so
  // a test can assert they do not come back out.
  email: 'someone@example.com',
  orgId: 'org_abc123',
  orgName: 'Example Org'
})

/** What the CLI prints when it is logged out: fewer keys, and no account at all. */
const LOGGED_OUT = JSON.stringify({
  loggedIn: false,
  authMethod: 'none',
  apiProvider: 'firstParty',
  analyticsDisabled: false,
  projectsDirectory: '/Users/x/.claude/projects'
})

describe('parseClaudeAuthStatus', () => {
  it('reads a logged-in install as logged in, with its plan', () => {
    expect(parseClaudeAuthStatus(LOGGED_IN)).toEqual({
      state: 'logged_in',
      authMethod: 'claude.ai',
      subscriptionType: 'max',
      email: 'someone@example.com'
    })
  })

  it('carries the account, and never the organisation', () => {
    // Not a formality, and the asymmetry is the point. The email answers the
    // question the panel exists to ask — which login pays for this turn — and a
    // tier alone cannot, on a machine holding more than one Claude login. The
    // organisation fields answer nothing anybody asked, so nothing reads them,
    // and a field nothing reads cannot leak from a debug line added later.
    const status = parseClaudeAuthStatus(LOGGED_IN) as unknown as Record<string, unknown>
    expect(Object.keys(status).sort()).toEqual(['authMethod', 'email', 'state', 'subscriptionType'])
    expect(status.email).toBe('someone@example.com')
    expect(JSON.stringify(status)).not.toMatch(/org_abc123|Example Org/)
  })

  it('reads a logged-out install as logged out, and asserts no plan for it', () => {
    expect(parseClaudeAuthStatus(LOGGED_OUT)).toEqual({
      state: 'logged_out',
      authMethod: 'none',
      subscriptionType: null,
      // A logged-out install has no `email` field at all — there is no account.
      email: null
    })
  })

  it.each([
    ['nothing at all', ''],
    ['a sentence rather than JSON', 'Usage: claude auth status'],
    ['valid JSON that is not an object', '"logged in"'],
    ['null', 'null'],
    ['an object with no verdict in it', '{"authMethod":"claude.ai"}'],
    // The dangerous one: a CLI that starts reporting a string would otherwise
    // be read as a definite "no" by any truthiness test.
    ['a verdict that is not a boolean', '{"loggedIn":"true"}']
  ])('%s is unknown, not logged out', (_label, stdout) => {
    expect(parseClaudeAuthStatus(stdout)).toEqual({
      state: 'unknown',
      authMethod: null,
      subscriptionType: null,
      email: null
    })
  })
})

describe('probeClaudeAuth', () => {
  /** `execFile`'s shape, with the arguments captured. */
  function stubExec(
    answer: { code: number | null; stdout: string; stderr?: string },
    seen?: { path?: string; args?: readonly string[]; env?: Record<string, string> }
  ): Parameters<typeof probeClaudeAuth>[0]['exec'] {
    return ((
      path: string,
      args: readonly string[],
      options: { env?: Record<string, string> },
      cb: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      if (seen) {
        seen.path = path
        seen.args = args
        seen.env = options.env
      }
      const err = answer.code === 0 ? null : Object.assign(new Error('Command failed'), { code: answer.code })
      setTimeout(() => cb(err, answer.stdout, answer.stderr ?? ''), 0)
      return undefined as never
    }) as unknown as Parameters<typeof probeClaudeAuth>[0]['exec']
  }

  it.each([true, false])('cancels the fallback timeout after a valid loggedIn=%s answer', async (loggedIn) => {
    vi.useFakeTimers()
    const pending = probeClaudeAuth({ claudePath: '/opt/claude', env: {},
      exec: stubExec({ code: loggedIn ? 0 : 1, stdout: JSON.stringify({ loggedIn }) }) })
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).state).toBe(loggedIn ? 'logged_in' : 'logged_out')
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(6000)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('still reports a genuine timeout when the process never completes its callback', async () => {
    vi.useFakeTimers()
    const pending = probeClaudeAuth({ claudePath: '/opt/claude', env: {}, timeoutMs: 5,
      exec: (() => undefined) as unknown as Parameters<typeof probeClaudeAuth>[0]['exec'] })
    await vi.advanceTimersByTimeAsync(505)
    expect((await pending).state).toBe('unknown')
    expect(log.warn).toHaveBeenCalledWith('claude auth status did not answer in time', { timeoutMs: 5 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reads a logged-out answer that exited 1 — the exit code is not the signal', async () => {
    // Measured against claude 2.1.266: exit 0 logged in, exit **1** logged out,
    // valid JSON and an empty stderr in both. Branching on the error here is
    // the whole defect this module exists to avoid — it would turn the one
    // state worth detecting back into "we could not tell".
    const status = await probeClaudeAuth({
      claudePath: '/usr/local/bin/claude',
      env: { PATH: '/usr/bin', HOME: '/Users/x', USER: 'x' },
      exec: stubExec({ code: 1, stdout: LOGGED_OUT })
    })
    expect(status.state).toBe('logged_out')
  })

  it('asks the resolved path, with `auth status`, in the environment it was given', async () => {
    const seen: { path?: string; args?: readonly string[]; env?: Record<string, string> } = {}
    // The environment matters more than it looks: withholding `USER` makes a
    // logged-in install report itself logged out, so a probe run under a
    // different environment than the turn answers about a different process.
    const env = { PATH: '/usr/bin', HOME: '/Users/x', USER: 'x' }
    await probeClaudeAuth({ claudePath: '/opt/claude', env, exec: stubExec({ code: 0, stdout: LOGGED_IN }, seen) })

    expect(seen.path).toBe('/opt/claude')
    expect(seen.args).toEqual(['auth', 'status'])
    expect(seen.env).toEqual(env)
  })

  it('a probe that never calls back is unknown rather than a hang', async () => {
    vi.useFakeTimers()
    try {
      const pending = probeClaudeAuth({
        claudePath: '/usr/local/bin/claude',
        env: {},
        timeoutMs: 50,
        // A shim whose grandchild holds stdout open: `execFile`'s own timeout
        // fires on close, so the callback never comes.
        exec: (() => undefined as never) as unknown as Parameters<typeof probeClaudeAuth>[0]['exec']
      })
      await vi.advanceTimersByTimeAsync(600)
      expect((await pending).state).toBe('unknown')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a binary that cannot be spawned at all is unknown, not logged out', async () => {
    const status = await probeClaudeAuth({
      claudePath: '/nope/claude',
      env: {},
      exec: stubExec({ code: 127, stdout: '' })
    })
    expect(status.state).toBe('unknown')
  })
})

describe('ClaudeAuthProbe', () => {
  function harness(
    over: Partial<{ answers: ClaudeAuthStatus[]; claudePath: string | null; ttlMs: number }> = {}
  ): { probe: ClaudeAuthProbe; calls: () => number; tick: (ms: number) => void } {
    const answers = over.answers ?? [{ state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com' }]
    let n = 0
    let now = 1_000_000
    const probe = new ClaudeAuthProbe({
      claudePath: async () => (over.claudePath === undefined ? '/usr/local/bin/claude' : over.claudePath),
      env: async () => ({ PATH: '/usr/bin', HOME: '/Users/x', USER: 'x' }),
      ttlMs: over.ttlMs,
      now: () => now,
      probe: async () => answers[Math.min(n++, answers.length - 1)]
    })
    return { probe, calls: () => n, tick: (ms) => void (now += ms) }
  }

  it('API mode answers logged in with an API key without asking the binary, and the mode is read on every call', async () => {
    let apiMode = true
    let n = 0
    const probe = new ClaudeAuthProbe({
      claudePath: async () => '/usr/local/bin/claude',
      env: async () => ({}),
      probe: async () => {
        n++
        return { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      },
      fixed: () => (apiMode ? { state: 'logged_in', authMethod: 'api_key', subscriptionType: null, email: null } : null)
    })
    expect(await probe.status()).toEqual({ state: 'logged_in', authMethod: 'api_key', subscriptionType: null, email: null })
    expect(await probe.refresh()).toMatchObject({ authMethod: 'api_key' })
    expect(n).toBe(0)
    apiMode = false
    expect((await probe.status()).state).toBe('logged_out')
    expect(n).toBe(1)
  })

  it('asks once and reuses the answer inside its window', async () => {
    const { probe, calls } = harness({ ttlMs: 30_000 })
    expect((await probe.status()).state).toBe('logged_in')
    await probe.status()
    await probe.status()
    expect(calls()).toBe(1)
  })

  it('asks again once the window has passed — a user who has just logged in must not stay locked out', async () => {
    const { probe, calls, tick } = harness({
      ttlMs: 30_000,
      answers: [
        { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null },
        { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com' }
      ]
    })
    expect((await probe.status()).state).toBe('logged_out')
    tick(30_001)
    expect((await probe.status()).state).toBe('logged_in')
    expect(calls()).toBe(2)
  })

  it('`refresh` drops the answer immediately, for the user who acted on the remedy', async () => {
    const { probe, tick } = harness({
      ttlMs: 30_000,
      answers: [
        { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null },
        { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com' }
      ]
    })
    await probe.status()
    tick(10)
    expect((await probe.refresh()).state).toBe('logged_in')
  })

  it('a panel render and a turn starting together spawn one child, not two', async () => {
    const { probe, calls } = harness()
    const [a, b] = await Promise.all([probe.status(), probe.status()])
    expect(calls()).toBe(1)
    expect(a).toEqual(b)
  })

  it('never rejects, whichever of its dependencies throws', async () => {
    // Both do real work — detection walks the login-shell PATH, `getShellEnv`
    // sources a profile — and `runTurn` awaits this *outside* its own `try`, so
    // a rejection would escape as a thrown turn: the never-throws contract
    // broken by the check that exists to make turns fail less.
    for (const deps of [
      { claudePath: async () => { throw new Error('PATH walk failed') }, env: async () => ({}) },
      { claudePath: async () => '/usr/local/bin/claude', env: async () => { throw new Error('no shell env') } }
    ]) {
      const probe = new ClaudeAuthProbe({ ...deps, probe: async () => ({ state: 'logged_in', authMethod: null, subscriptionType: null, email: 'someone@example.com' }) })
      await expect(probe.status()).resolves.toMatchObject({ state: 'unknown', email: null })
    }
  })

  it('no install on this machine is unknown, and nothing is spawned to find out', async () => {
    const { probe, calls } = harness({ claudePath: null })
    // "There is no Claude Code here" is a different sentence, and it outranks
    // this one everywhere it is read — so it stays the caller's to say.
    expect((await probe.status()).state).toBe('unknown')
    expect(calls()).toBe(0)
  })

  it('does not keep "nothing to ask": the turn that installs the CLI is asked about its login', async () => {
    let path: string | null = null
    let asked = 0
    const probe = new ClaudeAuthProbe({
      claudePath: async () => path, env: async () => ({}), ttlMs: 30_000, now: () => 1,
      probe: async () => { asked++; return { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null } }
    })
    expect((await probe.status()).state).toBe('unknown')
    path = '/runtimes/claude-2.1.276/claude' // the first turn's install landed
    expect((await probe.status()).state).toBe('logged_out')
    expect(asked).toBe(1)
  })

  it('`invalidate` forgets an answer asked of another binary, and drops one still in flight', async () => {
    let release = (): void => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    const answers: ClaudeAuthStatus[] = [
      { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'old@example.com' },
      { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
    ]
    let n = 0
    const probe = new ClaudeAuthProbe({
      claudePath: async () => '/a/claude', env: async () => ({}), ttlMs: 30_000, now: () => 1,
      probe: async () => { const answer = answers[n++]; if (n === 1) await held; return answer }
    })
    const stale = probe.status()
    probe.invalidate() // the Claude Path changed while the old binary was being asked
    const current = probe.status()
    release()
    expect((await stale).state).toBe('logged_in') // its own caller still hears it
    expect((await current).state).toBe('logged_out')
    // …and the late, stale answer was not written over the current one.
    expect((await probe.status()).state).toBe('logged_out')
    expect(n).toBe(2)
  })
})

/**
 * **A saved login a real request refused is not a login.** `claude auth status`
 * reads the local credential only (drafts/auth_verify: "logged in" offline and
 * for a login expired a year ago), so a refused turn or verify marks it.
 */
describe('ClaudeAuthProbe — a refused login', () => {
  const IN: ClaudeAuthStatus = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com' }
  const OUT: ClaudeAuthStatus = { state: 'logged_out', authMethod: null, subscriptionType: null, email: null }

  /** The file's slot, in memory: what one probe saves, the next one loads. */
  function memoryStore(initial: LoginMark | null = null): LoginMarkSlot & { mark: LoginMark | null } {
    const store = {
      mark: initial,
      load: () => store.mark,
      save: (next: LoginMark | null) => { store.mark = next }
    }
    return store
  }

  function harness(over: Partial<{
    fixed: () => ClaudeAuthStatus | null
    claudePath: string | null
    fallbackPath: string | null
    fingerprint: () => Promise<string | null>
    store: LoginMarkSlot
  }> = {}) {
    let now = 1_000_000
    const asked: string[] = []
    const probe = new ClaudeAuthProbe({
      claudePath: async () => (over.claudePath === undefined ? '/managed/claude-2.0.0/claude' : over.claudePath),
      ...('fallbackPath' in over ? { fallbackPath: async () => over.fallbackPath ?? null } : {}),
      env: async () => ({}),
      ttlMs: 30_000,
      now: () => now,
      fixed: over.fixed,
      ...(over.fingerprint ? { fingerprint: over.fingerprint } : {}),
      ...(over.store ? { store: over.store } : {}),
      probe: async ({ claudePath }) => {
        asked.push(claudePath)
        return IN
      }
    })
    return { probe, asked, tick: (ms: number) => void (now += ms) }
  }

  it('answers logged out once marked, with no account, through refresh, the window and lastKnown', async () => {
    const { probe, tick } = harness()
    expect(await probe.status()).toEqual(IN)
    probe.markRejected()
    expect(await probe.status()).toEqual(OUT)
    expect(await probe.refresh()).toEqual(OUT)
    tick(60_000)
    expect(await probe.status()).toEqual(OUT)
    expect(probe.lastKnown()).toEqual(OUT)
  })

  it('only clearRejected ends the mark: invalidate (a new path, a new auth mode) keeps it', async () => {
    // Mutation: let `invalidate` clear the mark, and saving the Claude Path or
    // switching auth mode turns a refused login green again.
    const { probe } = harness()
    probe.markRejected()
    probe.invalidate()
    expect(await probe.refresh()).toEqual(OUT)
    expect(probe.lastKnown()).toEqual(OUT)
    probe.clearRejected()
    expect(await probe.status()).toEqual(IN)
  })

  it('keeps the mark across a restart, with the credential fingerprint taken when it was set', async () => {
    const store = memoryStore()
    const first = harness({ store, fingerprint: async () => 'fp-1' })
    first.probe.markRejected()
    await vi.waitFor(() => expect(store.mark).toEqual({ fingerprint: 'fp-1', markedAt: 1_000_000, settled: false }))
    // A new process: the mark is read from the store on first use, and nothing is asked.
    const second = harness({ store, fingerprint: async () => 'fp-1' })
    expect(second.probe.lastKnown()).toEqual(OUT)
    expect(await second.probe.refresh()).toEqual(OUT)
    expect(second.asked).toEqual([])
    second.probe.clearRejected()
    expect(store.mark).toBeNull()
    expect(await harness({ store }).probe.status()).toEqual(IN)
  })

  it('drops the mark when the credential changed outside the app, and keeps it when either side is unknown', async () => {
    const changed = memoryStore({ fingerprint: 'fp-1', markedAt: 1 })
    const relogged = harness({ store: changed, fingerprint: async () => 'fp-2' })
    expect(await relogged.probe.status()).toEqual(IN)
    expect(changed.mark).toBeNull()
    expect(log.info).toHaveBeenCalledTimes(1)

    const unreadable = memoryStore({ fingerprint: 'fp-1', markedAt: 1 })
    expect(await harness({ store: unreadable, fingerprint: async () => null }).probe.refresh()).toEqual(OUT)
    expect(unreadable.mark).not.toBeNull()

    const unknownAtMark = memoryStore({ fingerprint: null, markedAt: 1 })
    const fingerprint = vi.fn(async () => 'fp-2')
    expect(await harness({ store: unknownAtMark, fingerprint }).probe.refresh()).toEqual(OUT)
    expect(unknownAtMark.mark).not.toBeNull()
  })

  it('reads the fingerprint at most once per window while marked, and always on refresh', async () => {
    const store = memoryStore({ fingerprint: 'fp-1', markedAt: 1 })
    const fingerprint = vi.fn(async () => 'fp-1')
    const { probe, tick } = harness({ store, fingerprint })
    await probe.status()
    await probe.status()
    expect(fingerprint).toHaveBeenCalledTimes(1)
    tick(30_000)
    await probe.status()
    expect(fingerprint).toHaveBeenCalledTimes(2)
    await probe.refresh()
    expect(fingerprint).toHaveBeenCalledTimes(3)
  })

  it('a clear landing before the mark’s fingerprint is stored wins: no mark comes back', async () => {
    const store = memoryStore()
    let release!: (value: string) => void
    const { probe } = harness({ store, fingerprint: () => new Promise<string>((resolve) => { release = resolve }) })
    probe.markRejected()
    probe.clearRejected()
    release('fp-1')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(store.mark).toBeNull()
    expect(await probe.status()).toEqual(IN)
  })

  it('API mode still wins over the mark — the refusal was not a claude login', async () => {
    const api: ClaudeAuthStatus = { state: 'logged_in', authMethod: 'api_key', subscriptionType: null, email: null }
    const { probe } = harness({ fixed: () => api, store: memoryStore({ fingerprint: 'fp', markedAt: 1 }) })
    expect(probe.lastKnown()).toEqual(api)
    probe.markRejected()
    expect(await probe.status()).toEqual(api)
    expect(probe.lastKnown()).toEqual(api)
  })

  it('asks the newest superseded managed copy when the running binary is not ready', async () => {
    const { probe, asked } = harness({ claudePath: null, fallbackPath: '/runtimes/claude-1.9.0/claude' })
    expect(await probe.status()).toEqual(IN)
    expect(asked).toEqual(['/runtimes/claude-1.9.0/claude'])
  })

  it('prefers the running binary over the fallback, and is unknown (not kept) with neither', async () => {
    const running = harness({ fallbackPath: '/runtimes/claude-1.9.0/claude' })
    await running.probe.status()
    expect(running.asked).toEqual(['/managed/claude-2.0.0/claude'])
    const none = harness({ claudePath: null, fallbackPath: null })
    expect((await none.probe.status()).state).toBe('unknown')
    expect(none.probe.lastKnown()).toBeNull()
  })
})

describe('ClaudeAuthProbe — refresh keeps the last answer', () => {
  it('lastKnown still answers logged_out while a refresh is in flight, then the new answer replaces it', async () => {
    const OUT: ClaudeAuthStatus = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
    const IN: ClaudeAuthStatus = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.com' }
    let release!: () => void
    let held = false
    let next: ClaudeAuthStatus = OUT
    const probe = new ClaudeAuthProbe({
      claudePath: async () => '/usr/local/bin/claude',
      env: async () => ({}),
      probe: async () => {
        if (held) await new Promise<void>((resolve) => { release = resolve })
        return next
      }
    })
    await probe.status()
    expect(probe.lastKnown()).toEqual(OUT)
    held = true
    next = IN
    const refreshing = probe.refresh()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(probe.lastKnown()).toEqual(OUT)
    release()
    expect(await refreshing).toEqual(IN)
    expect(probe.lastKnown()).toEqual(IN)
  })
})
