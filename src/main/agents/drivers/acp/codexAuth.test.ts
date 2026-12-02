import { afterEach, describe, it, expect, vi } from 'vitest'
import { CodexAuthProbe } from './codexAuth'
import type { CodexAuthStatus } from '../../../../shared/engine'
import { LOGIN_MARK_SETTLE_MS, type LoginMark, type LoginMarkSlot } from './loginMarkStore'

vi.mock('../../../logger/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }) }))
afterEach(() => vi.clearAllMocks())

/**
 * **A saved Codex login a real request refused is not a login.** `codex login
 * status` reads `auth.json` only (drafts/auth_verify: "Logged in" for tokens
 * expired in Jan 2025), so a refused turn or verify marks it.
 */
describe('CodexAuthProbe — a refused login', () => {
  const IN: CodexAuthStatus = { state: 'logged_in', method: 'chatgpt' }

  function memoryStore(initial: LoginMark | null = null): LoginMarkSlot & { mark: LoginMark | null } {
    const store = {
      mark: initial,
      load: () => store.mark,
      save: (next: LoginMark | null) => { store.mark = next }
    }
    return store
  }

  function harness(over: Partial<{
    path: string | null
    fallbackPath: string | null
    answer: () => CodexAuthStatus
    fingerprint: () => Promise<string | null>
    store: LoginMarkSlot
  }> = {}) {
    let now = 1_000_000
    const asked: string[] = []
    const probe = new CodexAuthProbe({
      path: async () => (over.path === undefined ? '/runtimes/codex-0.2.0/codex' : over.path),
      ...('fallbackPath' in over ? { fallbackPath: async () => over.fallbackPath ?? null } : {}),
      env: async () => ({}),
      now: () => now,
      ...(over.fingerprint ? { fingerprint: over.fingerprint } : {}),
      ...(over.store ? { store: over.store } : {}),
      probe: async ({ path }) => {
        asked.push(path)
        return over.answer?.() ?? IN
      }
    })
    return { probe, asked, tick: (ms: number) => void (now += ms) }
  }

  it('answers logged out once marked, through refresh, the window and lastKnown', async () => {
    const { probe, tick } = harness()
    expect(await probe.status()).toEqual(IN)
    probe.markRejected()
    expect(await probe.status()).toEqual({ state: 'logged_out' })
    expect(await probe.refresh()).toEqual({ state: 'logged_out' })
    tick(60_000)
    expect(await probe.status()).toEqual({ state: 'logged_out' })
    expect(probe.lastKnown()).toEqual({ state: 'logged_out' })
  })

  it('only clearRejected ends the mark: invalidate (a new Codex Path) keeps it', async () => {
    // Mutation: let `invalidate` clear the mark, and saving the Codex Path
    // turns a refused login green again.
    const { probe } = harness()
    probe.markRejected()
    probe.invalidate()
    expect(await probe.refresh()).toEqual({ state: 'logged_out' })
    probe.clearRejected()
    expect(await probe.status()).toEqual(IN)
  })

  it('keeps the mark across a restart until auth.json changes; an unknown fingerprint keeps it', async () => {
    const store = memoryStore()
    const first = harness({ store, fingerprint: async () => 'fp-1' })
    first.probe.markRejected()
    await vi.waitFor(() => expect(store.mark?.fingerprint).toBe('fp-1'))
    const same = harness({ store, fingerprint: async () => 'fp-1' })
    expect(await same.probe.refresh()).toEqual({ state: 'logged_out' })
    expect(same.asked).toEqual([])
    const unknown = harness({ store, fingerprint: async () => null })
    expect(await unknown.probe.refresh()).toEqual({ state: 'logged_out' })
    // The settle window has passed (the window-end timer stored the baseline).
    store.mark = { ...store.mark!, settled: true }
    const relogged = harness({ store, fingerprint: async () => 'fp-2' })
    relogged.tick(LOGIN_MARK_SETTLE_MS)
    expect(await relogged.probe.status()).toEqual(IN)
    expect(store.mark).toBeNull()
  })

  it('a clear landing before the mark’s fingerprint is stored wins', async () => {
    const store = memoryStore()
    let release!: (value: string) => void
    const { probe } = harness({ store, fingerprint: () => new Promise<string>((resolve) => { release = resolve }) })
    probe.markRejected()
    probe.clearRejected()
    release('fp-1')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(store.mark).toBeNull()
  })

  it('remembers the login method of the last answer that named one, across invalidate and the mark', async () => {
    let answer: CodexAuthStatus = { state: 'logged_in', method: 'api_key' }
    const { probe } = harness({ answer: () => answer })
    expect(probe.loginMethod()).toBeNull()
    await probe.status()
    expect(probe.loginMethod()).toBe('api_key')
    probe.invalidate()
    probe.markRejected()
    expect(probe.loginMethod()).toBe('api_key')
    probe.clearRejected()
    answer = { state: 'logged_in' }
    await probe.refresh()
    expect(probe.loginMethod()).toBe('api_key')
    answer = { state: 'logged_in', method: 'chatgpt' }
    await probe.refresh()
    expect(probe.loginMethod()).toBe('chatgpt')
  })

  it('asks the newest superseded managed copy when the running binary is not ready', async () => {
    const { probe, asked } = harness({ path: null, fallbackPath: '/runtimes/codex-0.1.0/codex' })
    expect(await probe.status()).toEqual(IN)
    expect(asked).toEqual(['/runtimes/codex-0.1.0/codex'])
  })

  it('prefers the running binary, and is unknown (not kept) with neither', async () => {
    const running = harness({ fallbackPath: '/runtimes/codex-0.1.0/codex' })
    await running.probe.status()
    expect(running.asked).toEqual(['/runtimes/codex-0.2.0/codex'])
    const none = harness({ path: null, fallbackPath: null })
    expect((await none.probe.status()).state).toBe('unknown')
    expect(none.probe.lastKnown()).toBeNull()
  })
})

describe('CodexAuthProbe — refresh keeps the last answer', () => {
  it('lastKnown still answers logged_out while a refresh is in flight, then the new answer replaces it', async () => {
    let release!: () => void
    let next: CodexAuthStatus = { state: 'logged_out' }
    let held = false
    const probe = new CodexAuthProbe({
      path: async () => '/runtimes/codex/codex',
      env: async () => ({}),
      probe: async () => {
        if (held) await new Promise<void>((resolve) => { release = resolve })
        return next
      }
    })
    await probe.status()
    expect(probe.lastKnown()).toEqual({ state: 'logged_out' })
    held = true
    next = { state: 'logged_in', method: 'chatgpt' }
    const refreshing = probe.refresh()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(probe.lastKnown()).toEqual({ state: 'logged_out' })
    release()
    expect(await refreshing).toEqual({ state: 'logged_in', method: 'chatgpt' })
    expect(probe.lastKnown()).toEqual({ state: 'logged_in', method: 'chatgpt' })
  })
})
