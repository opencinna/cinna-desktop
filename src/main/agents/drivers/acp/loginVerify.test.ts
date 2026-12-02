import { describe, expect, it, vi } from 'vitest'
import { mayVerifyLogin, runLoginVerify, verifyEffortChoice, verifyModelChoice, VERIFY_PROMPT, type LoginVerifyInput } from './loginVerify'
import type { AcpLaunchPlan, AcpPlanResult } from './acpLaunchers'
import type { AcpConnection } from './types'

/**
 * **A saved login is proved by one real request**, because the local status
 * commands read files (drafts/auth_verify). The exchanges below are the ones
 * the free probe measured: Claude Code refuses the *prompt* of a dead login
 * with `-32000 Authentication required`, Codex refuses `session/new`.
 */

const AUTH = Object.assign(new Error('Authentication required'), { code: -32000 })
const PLAN = { spec: {}, init: {}, session: { mcpServers: [] } } as unknown as AcpLaunchPlan

interface Script {
  newSession?: () => Promise<unknown>
  prompt?: () => Promise<unknown>
  setConfig?: (configId: string, value: string) => Promise<unknown>
}

function fakeConnection(script: Script = {}) {
  const calls = { prompt: [] as unknown[], set: [] as Array<[string, string]>, permission: null as null | ((p: unknown) => Promise<unknown>), disposed: 0 }
  const connection = {
    newSession: () => (script.newSession ?? (async () => ({
      sessionId: 's1',
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'default', options: [{ value: 'default' }, { value: 'sonnet' }, { value: 'haiku' }] },
        { id: 'effort', currentValue: 'high', options: [{ value: 'high' }, { value: 'low' }, { value: 'medium' }] }
      ]
    })))(),
    setSessionConfigOption: (params: { configId: string; value: string }) => {
      calls.set.push([params.configId, params.value])
      return (script.setConfig ?? (async () => ({})))(params.configId, params.value)
    },
    prompt: (params: unknown) => {
      calls.prompt.push(params)
      return (script.prompt ?? (async () => ({ stopReason: 'end_turn' })))()
    },
    bindSession: (_id: string, handlers: { onPermission: (p: unknown) => Promise<unknown> }) => {
      calls.permission = handlers.onPermission
      return () => undefined
    },
    dispose: async () => { calls.disposed++ }
  }
  return { connection: connection as unknown as AcpConnection, calls }
}

function input(engine: LoginVerifyInput['engine'], connection: AcpConnection, over: Partial<LoginVerifyInput> = {}): LoginVerifyInput {
  return {
    engine,
    plan: async (): Promise<AcpPlanResult> => PLAN,
    notLoggedIn: 'not logged in',
    start: async () => connection,
    cwd: '/tmp/probe',
    signal: new AbortController().signal,
    ...over
  }
}

describe('runLoginVerify', () => {
  it('verifies a login whose prompt ends, on the cheapest model and lowest effort, with one "Reply with OK."', async () => {
    const { connection, calls } = fakeConnection()
    expect(await runLoginVerify(input('claude', connection))).toEqual({ verdict: 'verified', reason: 'prompt-answered' })
    expect(calls.set).toEqual([['model', 'haiku'], ['effort', 'low']])
    expect(calls.prompt).toEqual([{ sessionId: 's1', prompt: [{ type: 'text', text: VERIFY_PROMPT }] }])
    expect(await calls.permission!({})).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(calls.disposed).toBe(1)
  })

  it('rejects a login whose prompt is refused for authentication — Claude Code on a dead saved login', async () => {
    const { connection, calls } = fakeConnection({ prompt: () => Promise.reject(AUTH) })
    expect(await runLoginVerify(input('claude', connection))).toEqual({ verdict: 'rejected', reason: 'prompt-refused' })
    expect(calls.disposed).toBe(1)
  })

  it('rejects a login whose session/new is refused — Codex on an expired saved login — and sends no prompt', async () => {
    const { connection, calls } = fakeConnection({ newSession: () => Promise.reject(AUTH) })
    expect((await runLoginVerify(input('codex', connection))).verdict).toBe('rejected')
    expect(calls.prompt).toEqual([])
  })

  it('rejects on the launcher’s own not-logged-in sentence, and is inconclusive on any other plan error', async () => {
    const { connection } = fakeConnection()
    expect((await runLoginVerify(input('codex', connection, { plan: async () => ({ error: 'not logged in' }) }))).verdict).toBe('rejected')
    expect((await runLoginVerify(input('codex', connection, { plan: async () => ({ error: 'Codex could not be installed.' }) }))).verdict).toBe('inconclusive')
  })

  it('is inconclusive, never rejected, on a timeout, a network failure, a rate limit or a start failure', async () => {
    const hang = fakeConnection({ prompt: () => new Promise(() => undefined) })
    expect(await runLoginVerify(input('claude', hang.connection, { promptTimeoutMs: 20 }))).toEqual({ verdict: 'inconclusive', reason: 'prompt-failed' })
    expect(hang.calls.disposed).toBe(1)
    const offline = fakeConnection({ prompt: () => Promise.reject(new Error('fetch failed')) })
    expect((await runLoginVerify(input('claude', offline.connection))).verdict).toBe('inconclusive')
    const limited = fakeConnection({ prompt: () => Promise.reject(Object.assign(new Error('Rate limit'), { code: -32000, data: { errorKind: 'rate_limit' } })) })
    expect((await runLoginVerify(input('codex', limited.connection))).verdict).toBe('inconclusive')
    const { connection } = fakeConnection()
    expect(await runLoginVerify(input('claude', connection, { start: () => Promise.reject(new Error('spawn')) }))).toEqual({ verdict: 'inconclusive', reason: 'start-failed' })
  })

  it('stops at session/new for Antigravity: its quota is not spent on a check', async () => {
    const { connection, calls } = fakeConnection()
    expect(await runLoginVerify(input('antigravity', connection))).toEqual({ verdict: 'verified', reason: 'session-new' })
    expect(calls.prompt).toEqual([])
    expect(calls.set).toEqual([])
  })

  it('still prompts when a model set fails, and keeps the current model when no cheap one is offered', async () => {
    const failing = fakeConnection({ setConfig: () => Promise.reject(new Error('no')) })
    expect((await runLoginVerify(input('claude', failing.connection))).verdict).toBe('verified')
    expect(failing.calls.prompt).toHaveLength(1)
    const codex = fakeConnection({ newSession: async () => ({ sessionId: 's', configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-5', options: [{ value: 'gpt-5' }] }] }) })
    await runLoginVerify(input('codex', codex.connection))
    expect(codex.calls.set).toEqual([])
  })

  it('leaves no abort listener on the signal once each step settles', async () => {
    // Mutation: keep `bounded`'s listener after its race, and the four steps
    // (session/new, two config sets, the prompt) leave four behind.
    const abort = new AbortController()
    const add = vi.spyOn(abort.signal, 'addEventListener')
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    const { connection } = fakeConnection()
    expect((await runLoginVerify(input('claude', connection, { signal: abort.signal }))).verdict).toBe('verified')
    const added = add.mock.calls.filter(([type]) => type === 'abort').map(([, listener]) => listener)
    const removed = remove.mock.calls.filter(([type]) => type === 'abort').map(([, listener]) => listener)
    expect(added).toHaveLength(4)
    expect(removed).toEqual(added)
  })

  it('gives up at once when the app is closing', async () => {
    const abort = new AbortController()
    const { connection } = fakeConnection({ prompt: () => new Promise(() => undefined) })
    const running = runLoginVerify(input('claude', connection, { signal: abort.signal }))
    await vi.waitFor(() => undefined)
    abort.abort()
    expect((await running).verdict).toBe('inconclusive')
  })
})

describe('the verify’s cheap choices', () => {
  it('picks Haiku for Claude, a mini or nano for Codex, else nothing', () => {
    expect(verifyModelChoice('claude', ['default', 'opus', 'claude-haiku-4-5'])).toBe('claude-haiku-4-5')
    expect(verifyModelChoice('codex', ['gpt-5.5', 'gpt-5.4-mini'])).toBe('gpt-5.4-mini')
    expect(verifyModelChoice('codex', ['gpt-5.5'])).toBeNull()
  })

  it('picks the lowest effort offered', () => {
    expect(verifyEffortChoice(['high', 'medium', 'low', 'xhigh'])).toBe('low')
    expect(verifyEffortChoice(['medium', 'minimal'])).toBe('minimal')
    expect(verifyEffortChoice([])).toBeNull()
  })
})

describe('mayVerifyLogin — never a paid request', () => {
  it('proves only a subscription login with a prompt', () => {
    expect(mayVerifyLogin('claude', { state: 'logged_in', authMethod: 'claude.ai' })).toBe(true)
    // A key in Claude's own settings, an apiKeyHelper, or a method not reported.
    expect(mayVerifyLogin('claude', { state: 'logged_in', authMethod: 'api_key' })).toBe(false)
    expect(mayVerifyLogin('claude', { state: 'logged_in', authMethod: null })).toBe(false)
    expect(mayVerifyLogin('codex', { state: 'logged_in', method: 'chatgpt' })).toBe(true)
    expect(mayVerifyLogin('codex', { state: 'logged_in', method: 'api_key' })).toBe(false)
    expect(mayVerifyLogin('codex', { state: 'logged_in' })).toBe(false)
    expect(mayVerifyLogin('claude', { state: 'unknown', authMethod: 'claude.ai' })).toBe(false)
    expect(mayVerifyLogin('codex', null)).toBe(false)
    // Antigravity's check opens a session and sends nothing.
    expect(mayVerifyLogin('antigravity', null)).toBe(true)
  })
})
