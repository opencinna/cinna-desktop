import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../logger/logger', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }), setLogValueRedactor: () => {} }))

import { createLiveRunHub } from './liveRunHub'
import { createSessionActivityHub } from './sessionActivityHub'
import { createLiveSessionsService, PLAN_REFRESH_MS, type LiveSessionsDeps } from './liveSessionsService'
import { LIVE_SESSION_ENDED_MS } from '../../shared/liveSessions'
import { planWindowView } from '../../shared/planUsage'
import type { SessionTelemetry } from '../../shared/sessionTelemetry'
import type { RunEvent } from '../../shared/runEvents'

const T0 = Date.parse('2026-12-10T10:00:00Z')
const USER = 'u'

function telemetry(chatId: string, patch: Partial<SessionTelemetry> = {}): SessionTelemetry {
  return {
    chatId, engine: 'claude', auth: { kind: 'subscription', label: 'Max' }, model: { selected: 'opus', resolved: 'claude-opus-4-7', source: 'init' },
    context: { used: 50_000, size: 200_000, sizeAuthoritative: true },
    totals: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costSource: 'runtime', turns: 0, tokenScope: 'turn', byModel: {}, bySession: {} },
    cache: { ttlSource: 'assumed' }, updatedAt: T0, ...patch
  }
}
const limits = (used: number, at = Date.now()): SessionTelemetry['rateLimit'] =>
  ({ engine: 'claude', fiveHour: { used, at }, sevenDay: null, modelWeekly: [] })

function world(patch: Partial<LiveSessionsDeps> = {}) {
  const hub = createLiveRunHub()
  const activity = createSessionActivityHub()
  const told = new Map<string, SessionTelemetry>()
  const listening = new Set<(chatId: string, t: SessionTelemetry) => void>()
  const hidden = new Set<string>()
  const vaulted = new Set<string>()
  const asks: { chatId: string; since: number }[] = []
  const stored: SessionTelemetry[] = []
  const service = createLiveSessionsService({
    runs: hub, subagents: activity,
    telemetry: { onChange: (l) => { listening.add(l); return () => { listening.delete(l) } }, get: (id) => told.get(id) ?? null },
    listed: (userId, chatId) => userId === USER && !hidden.has(chatId),
    unlisted: (userId, chatId) => userId === USER && hidden.has(chatId),
    openAsks: () => asks,
    inVault: (chatId) => vaulted.has(chatId),
    recentTelemetry: () => stored,
    ...patch
  })
  service.start()
  worlds.push(service)
  return {
    service, hub, activity, told, hidden, vaulted, asks, stored,
    report(t: SessionTelemetry) { told.set(t.chatId, t); for (const l of listening) l(t.chatId, t) },
    begin: (chatId: string) => hub.begin(USER, chatId, `run-${chatId}`, []),
    listed: () => service.snapshot(USER).sessions.map(({ chatId, activity: act, waiting, ended }) => [chatId, act, ...(waiting ? ['waiting'] : []), ...(ended ? ['ended'] : [])].join(' '))
  }
}
const worlds: ReturnType<typeof createLiveSessionsService>[] = []

const text: RunEvent = { type: 'delta', kind: 'text', text: 'x' }
const thinking: RunEvent = { type: 'delta', kind: 'thinking', text: 'x' }
const tool = (toolName: string, toolId?: string): RunEvent => ({ type: 'delta', kind: 'tool', text: 'x', toolName, ...(toolId ? { toolId } : {}) })
const ask = (requestId: string, resume: 'reply' | 'next_message' = 'reply'): RunEvent =>
  ({ type: 'needs_input', requestId, resume, request: { kind: 'permission', action: 'bash', resources: [] } })
const settled = (requestId: string): RunEvent => ({ type: 'input_resolved', requestId, resolution: { kind: 'permission', decision: 'once' } as never })
const child = (event: RunEvent): RunEvent => ({ type: 'child', toolCallId: 'c', agentId: 'a', event })

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => {
  for (const each of worlds.splice(0)) each.dispose()
  // Everything the service armed is gone with it.
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('what a running chat is doing', () => {
  it('follows the run’s events, then holds its end for a moment', () => {
    const w = world()
    const run = w.begin('a')
    expect(w.listed()).toEqual(['a thinking'])
    const steps: [RunEvent, string][] = [
      [text, 'typing'], [thinking, 'thinking'], [tool('Bash'), 'bash'], [{ type: 'delta', kind: 'tool_result', text: 'out' }, 'bash'],
      [tool('Read'), 'read'], [tool('MultiEdit'), 'edit'], [tool('Grep'), 'search'], [tool('WebSearch'), 'web'], [tool('mcp__x__read'), 'work'], [tool('Agent'), 'agent'],
      [text, 'typing'], [{ ...text, parentToolId: 'p' }, 'agent'], [text, 'typing'], [child(text), 'agent'],
      [{ type: 'tool_use', id: '1', name: 'helper', input: {}, providerType: 'agent' }, 'agent'], [{ type: 'tool_use', id: '2', name: 'notes', input: {}, providerType: 'mcp' }, 'work'],
      [{ type: 'tool_result', id: '2', result: 1 }, 'work'], [{ type: 'status', state: 'working' }, 'work'],
      [{ type: 'delta', kind: 'tool', text: '', commandInvocation: '/run:x' }, 'bash']
    ]
    for (const [event, activity] of steps) {
      run.push(event)
      expect(w.listed(), JSON.stringify(event)).toEqual([`a ${activity}`])
    }
    run.push({ type: 'done', stopReason: 'end_turn' })
    run.close()
    expect(w.listed()).toEqual(['a done ended'])
    vi.advanceTimersByTime(LIVE_SESSION_ENDED_MS - 1)
    expect(w.listed()).toEqual(['a done ended'])
    vi.advanceTimersByTime(1)
    expect(w.listed()).toEqual([])
  })

  it('takes the driver’s word for what a tool call is, over its name', () => {
    const w = world()
    w.service.toolActivity('a', 't0', 'bash')
    expect(w.listed()).toEqual([])
    const run = w.begin('a')
    w.service.toolActivity('a', 't1', 'compact')
    expect(w.listed()).toEqual(['a compact'])
    w.service.toolActivity('a', 't2', 'web')
    run.push(tool('Read', 't1'))
    expect(w.listed()).toEqual(['a compact'])
    run.push({ type: 'tool_use', id: 't2', name: 'Read', input: {} })
    expect(w.listed()).toEqual(['a web'])
    run.push({ type: 'done' })
    w.service.toolActivity('a', 't3', 'bash')
    expect(w.listed()).toEqual(['a done'])
  })

  it.each([
    ['a rate limit', { type: 'error', error: 'x', code: 'rate_limit' }, ['a limit ended']],
    ['a spent budget', { type: 'done', stopReason: 'budget' }, ['a limit ended']],
    ['any other error', { type: 'error', error: 'x' }, ['a error ended']],
    ['a Stop', { type: 'done', stopReason: 'canceled' }, []]
  ] as const)('ends on %s', (_label, event, listed) => {
    const w = world()
    const run = w.begin('a')
    run.push(event)
    // A later ending only closes the stream.
    run.push({ type: 'done' })
    run.close()
    expect(w.listed()).toEqual(listed)
  })

  it('keeps its place through the next run, and lists chats in the order they became active', () => {
    const w = world()
    const first = w.begin('b')
    vi.advanceTimersByTime(1_000)
    w.begin('a')
    expect(w.listed()).toEqual(['b thinking', 'a thinking'])
    first.close()
    vi.advanceTimersByTime(1_000)
    w.begin('b')
    vi.advanceTimersByTime(LIVE_SESSION_ENDED_MS)
    expect(w.listed()).toEqual(['b thinking', 'a thinking'])
  })

  it('stays an agent while subagents outlive the run, but not for a background command', () => {
    const w = world()
    const run = w.begin('a')
    w.activity.report('a', 'ag', { type: 'upsert', id: 's', kind: 'subagent', title: 's' })
    w.activity.report('b', 'ag', { type: 'upsert', id: 'x', kind: 'background', title: 'x' })
    run.push({ type: 'done' })
    run.close()
    expect(w.listed()).toEqual(['a agent'])
    vi.advanceTimersByTime(LIVE_SESSION_ENDED_MS)
    expect(w.listed()).toEqual(['a agent'])
    w.activity.report('a', 'ag', { type: 'end', id: 's', state: 'completed' })
    expect(w.listed()).toEqual([])
  })
})

describe('a chat that waits for the user', () => {
  it.each([['its own ask', (e: RunEvent) => e], ['a nested agent’s', child]])('is at input while %s is open, whatever streams', (_label, wrap) => {
    const w = world()
    const run = w.begin('a')
    run.push(wrap(ask('1')))
    run.push(wrap(ask('2')))
    run.push(text)
    expect(w.listed()).toEqual(['a input waiting'])
    run.push(wrap(settled('1')))
    expect(w.listed()).toEqual(['a input waiting'])
    run.push(wrap(settled('2')))
    run.push(thinking)
    expect(w.listed()).toEqual(['a thinking'])
  })

  it('drops a nested agent’s ask when the tool call it sits under resolves', () => {
    const w = world()
    const run = w.begin('a')
    run.push(child(ask('1')))
    run.push(child(child(ask('2'))))
    run.push({ type: 'tool_result', id: 'other', result: null })
    expect(w.listed()).toEqual(['a input waiting'])
    run.push({ type: 'tool_result', id: 'c', result: null })
    run.push(thinking)
    expect(w.listed()).toEqual(['a thinking'])
    run.push(child(ask('3')))
    run.push({ type: 'tool_error', id: 'c', error: 'x' })
    run.push(thinking)
    expect(w.listed()).toEqual(['a thinking'])
  })

  it('does not outlive the turn it parked', () => {
    const w = world()
    const run = w.begin('a')
    run.push(ask('1'))
    run.push({ type: 'done', stopReason: 'end_turn' })
    run.close()
    expect(w.listed()).toEqual(['a done ended'])
  })

  it('waits on through the end of the turn when the ask outlives it, in the same place, until it is settled', () => {
    const w = world()
    const run = w.begin('a')
    vi.advanceTimersByTime(1_000)
    w.begin('b')
    w.listed()
    run.push(ask('q', 'next_message'))
    w.asks.push({ chatId: 'a', since: T0 + 900_000 })
    run.push({ type: 'done' })
    run.close()
    expect(w.listed()).toEqual(['a input waiting', 'b thinking'])
    vi.advanceTimersByTime(LIVE_SESSION_ENDED_MS)
    expect(w.listed()).toEqual(['a input waiting', 'b thinking'])
    w.asks.length = 0
    expect(w.listed()).toEqual(['b thinking'])
  })

  it('looks again by itself while only a stored ask holds a chat', () => {
    const w = world()
    const told = vi.fn()
    w.service.onChange(told)
    w.asks.push({ chatId: 'a', since: T0 })
    w.listed()
    vi.advanceTimersByTime(15_100)
    expect(told).toHaveBeenCalledTimes(1)
    w.asks.length = 0
    w.listed()
    vi.advanceTimersByTime(60_000)
    expect(told).toHaveBeenCalledTimes(1)
  })
})

describe('who is listed', () => {
  it('only the chats the profile sees', () => {
    const w = world()
    w.begin('a')
    w.begin('b')
    w.hidden.add('b')
    expect(w.listed()).toEqual(['a thinking'])
    expect(w.service.snapshot('other').sessions).toEqual([])
    // The hidden one is only named, with whether it waits.
    expect(w.service.snapshot(USER).unlisted).toEqual([{ chatId: 'b', waiting: false }])
    w.asks.push({ chatId: 'b', since: 0 })
    expect(w.service.snapshot(USER).unlisted).toEqual([{ chatId: 'b', waiting: true }])
    expect(w.service.snapshot('other').unlisted).toEqual([])
  })

  it('drops a deleted chat and, with the profile, what was held for it', () => {
    const w = world()
    w.begin('a').close()
    w.service.forget('a')
    expect(w.listed()).toEqual([])
    w.begin('b').close()
    w.begin('c')
    w.service.reset()
    expect(w.listed()).toEqual(['c thinking'])
  })

  it('carries the chat’s telemetry, and no account', () => {
    const w = world()
    w.begin('a')
    w.begin('b')
    w.report(telemetry('a'))
    const [a, b] = w.service.snapshot(USER).sessions
    expect(a!.telemetry).toEqual({ engine: 'claude', auth: 'subscription', model: 'claude-opus-4-7', context: { used: 50_000, size: 200_000, sizeAuthoritative: true } })
    expect(b!.telemetry).toBeNull()
  })

  it('tells changes together, and nothing when nothing changed', () => {
    const w = world()
    const told = vi.fn()
    w.service.onChange(told)
    const run = w.begin('a')
    run.push(text)
    run.push(tool('Bash'))
    expect(told).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    expect(told).toHaveBeenCalledTimes(1)
    run.push(tool('Bash'))
    vi.advanceTimersByTime(1_000)
    expect(told).toHaveBeenCalledTimes(1)
  })
})

describe('the plan usage limits', () => {
  const used = (w: ReturnType<typeof world>): number | null => planWindowView(w.service.snapshot(USER).plan?.fiveHour ?? null, Date.now()).v

  it('start from the newest stored report of a subscription chat, legacy rows included', () => {
    const w = world()
    w.stored.push(
      telemetry('k', { auth: { kind: 'api_key' }, rateLimit: limits(99, T0) }),
      telemetry('x', { engine: 'codex', rateLimit: limits(98, T0) }),
      telemetry('a', { updatedAt: T0 - 1_000, rateLimit: { unifiedWindows: { five_hour: { utilization: 0.42 } } } }),
      telemetry('b', { rateLimit: limits(7, T0 - 60_000) })
    )
    expect(used(w)).toBe(42)
  })

  it('follow a subscription chat’s reports, never an API key’s or a chat the profile does not see', () => {
    const w = world()
    expect(used(w)).toBeNull()
    w.report(telemetry('a', { rateLimit: limits(30) }))
    expect(used(w)).toBe(30)
    vi.advanceTimersByTime(1_000)
    w.report(telemetry('k', { auth: { kind: 'api_key' }, rateLimit: limits(90) }))
    w.hidden.add('h')
    w.report(telemetry('h', { rateLimit: limits(91) }))
    expect(used(w)).toBe(30)
  })

  it('never come from or show for a chat in a vault', async () => {
    const w = world()
    w.vaulted.add('v')
    w.stored.push(telemetry('v', { rateLimit: limits(77, T0) }))
    expect(used(w)).toBeNull()
    w.report(telemetry('v', { rateLimit: limits(80) }))
    expect(used(w)).toBeNull()
    w.begin('v')
    expect(w.service.snapshot(USER).sessions[0]!.telemetry!.auth).toBe('unknown')
    w.told.set('v', telemetry('v'))
    w.service.installPlanPuller(async (accepts) => { expect(accepts('v')).toBe(false); return null })
    await w.service.refreshPlan(USER)
  })

  it('count a minute only when a session was asked, and never ask twice at once', async () => {
    const w = world()
    w.told.set('a', telemetry('a'))
    let answer!: (value: unknown) => void
    const puller = vi.fn((accepts: (chatId: string) => boolean) => {
      if (puller.mock.calls.length > 1) accepts('a')
      return new Promise((resolve) => { answer = resolve })
    })
    w.service.installPlanPuller(puller)
    // Nobody to ask: the next call may try at once.
    const first = w.service.refreshPlan(USER)
    answer(null)
    await first
    const second = w.service.refreshPlan(USER)
    expect(puller).toHaveBeenCalledTimes(2)
    // The second asked a session; the first call's twin, while it waits, must not ask again.
    void w.service.refreshPlan(USER)
    expect(puller).toHaveBeenCalledTimes(2)
    answer(null)
    await second
    await w.service.refreshPlan(USER)
    expect(puller).toHaveBeenCalledTimes(2)
  })

  it('never asks twice while a pull is in flight', async () => {
    const w = world()
    let answer!: (value: unknown) => void
    const puller = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    w.service.installPlanPuller(puller)
    const first = w.service.refreshPlan(USER)
    void w.service.refreshPlan(USER)
    expect(puller).toHaveBeenCalledTimes(1)
    answer(null)
    await first
  })

  it('count a Claude chat of an unknown login as a subscription only once it carries a rate limit', () => {
    const w = world()
    w.begin('a')
    w.begin('b')
    w.service.snapshot(USER)
    w.report(telemetry('a', { auth: { kind: 'unknown' }, rateLimit: limits(35) }))
    w.report(telemetry('b', { auth: { kind: 'unknown' } }))
    const [a, b] = w.service.snapshot(USER).sessions
    expect(a!.telemetry!.auth).toBe('subscription')
    expect(b!.telemetry!.auth).toBe('unknown')
    expect(used(w)).toBe(35)
  })

  it('are asked for through a subscription chat of the profile, at most once a minute', async () => {
    const w = world()
    w.told.set('a', telemetry('a'))
    w.told.set('k', telemetry('k', { auth: { kind: 'api_key' } }))
    w.told.set('h', telemetry('h'))
    w.hidden.add('h')
    const puller = vi.fn(async (accepts: (chatId: string) => boolean) => {
      expect(['a', 'k', 'h', 'none'].filter(accepts)).toEqual(['a'])
      return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 64, resets_at: null } } }
    })
    await w.service.refreshPlan(USER)
    w.service.installPlanPuller(puller)
    await w.service.refreshPlan(USER)
    expect(used(w)).toBe(64)
    vi.advanceTimersByTime(PLAN_REFRESH_MS - 1)
    await w.service.refreshPlan(USER)
    expect(puller).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await w.service.refreshPlan(USER)
    expect(puller).toHaveBeenCalledTimes(2)
  })

  it('stand when a pull fails, has nobody to ask or answers nonsense', async () => {
    const w = world()
    w.service.snapshot(USER)
    w.report(telemetry('a', { rateLimit: limits(30) }))
    const puller = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new Error('/home/x')).mockResolvedValueOnce(null).mockResolvedValueOnce({ rate_limits: 3 })
    w.service.installPlanPuller(puller)
    for (let i = 0; i < 3; i++) {
      await w.service.refreshPlan(USER)
      vi.advanceTimersByTime(PLAN_REFRESH_MS)
      expect(w.service.snapshot(USER).plan?.fiveHour?.used).toBe(30)
    }
    expect(puller).toHaveBeenCalledTimes(3)
  })

  it('of a profile left during the pull are dropped', async () => {
    const w = world()
    let answer!: (value: unknown) => void
    w.service.installPlanPuller(() => new Promise((resolve) => { answer = resolve }))
    const pulling = w.service.refreshPlan(USER)
    w.service.reset()
    answer({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 64, resets_at: null } } })
    await pulling
    expect(used(w)).toBeNull()
  })
})
