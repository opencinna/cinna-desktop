import { afterEach, describe, it, expect, vi } from 'vitest'
import { CodexAuthProbe } from './codexAuth'
import type { CodexAuthStatus } from '../../../../shared/engine'

vi.mock('../../../logger/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }) }))
afterEach(() => vi.clearAllMocks())

/**
 * **A saved Codex login a real request refused is not a login.** `codex login
 * status` reads `auth.json` only (drafts/auth_verify: "Logged in" for tokens
 * expired in Jan 2025), so a refused turn or verify marks it.
 */
describe('CodexAuthProbe — a refused login', () => {
  const IN: CodexAuthStatus = { state: 'logged_in', method: 'chatgpt' }

  function harness(over: Partial<{ path: string | null; fallbackPath: string | null }> = {}) {
    let now = 1_000_000
    const asked: string[] = []
    const probe = new CodexAuthProbe({
      path: async () => (over.path === undefined ? '/runtimes/codex-0.2.0/codex' : over.path),
      ...('fallbackPath' in over ? { fallbackPath: async () => over.fallbackPath ?? null } : {}),
      env: async () => ({}),
      now: () => now,
      probe: async ({ path }) => {
        asked.push(path)
        return IN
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

  it('clearRejected and invalidate end the mark; invalidate with keepRejected does not', async () => {
    const { probe } = harness()
    probe.markRejected()
    probe.clearRejected()
    expect(await probe.status()).toEqual(IN)
    probe.markRejected()
    probe.invalidate({ keepRejected: true })
    expect(await probe.refresh()).toEqual({ state: 'logged_out' })
    probe.invalidate()
    expect(await probe.refresh()).toEqual(IN)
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
