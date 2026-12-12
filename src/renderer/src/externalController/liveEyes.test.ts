import { describe, expect, it } from 'vitest'
import { V1_SCREEN_KINDS } from '../../../shared/externalController/protocol'
import { liveTelemetryOf, type LiveActivity, type LiveSession, type LiveSessionsSnapshot, type PlanUsage } from '../../../shared/liveSessions'
import type { SessionTelemetry } from '../../../shared/sessionTelemetry'
import { buildLiveView, liveEye1, liveEye2, type LiveAgent, type LiveAgentStatus, type LiveChat, type LiveViewInput } from './liveEyes'

const NOW = 1_800_000_000_000
const claude = (over: Partial<NonNullable<LiveSession['telemetry']>> = {}): NonNullable<LiveSession['telemetry']> => ({
  engine: 'claude',
  auth: 'subscription',
  model: 'claude-opus-5',
  context: { used: 80_000, size: 200_000, sizeAuthoritative: true },
  ...over
})
const session = (chatId: string, since: number, over: Partial<LiveSession> = {}): LiveSession =>
  ({ chatId, since, activity: 'bash', waiting: false, ended: false, telemetry: claude(), ...over })
const chat = (id: string, over: Partial<LiveChat> = {}): LiveChat => ({ id, title: `Chat ${id}`, agentId: null, updatedAt: 1, ...over })
const unread = (status = 'completed'): Partial<LiveChat> =>
  ({ lastRunResult: { runId: 'r', status, unread: true } as LiveChat['lastRunResult'] })
const plan: PlanUsage = {
  engine: 'claude',
  fiveHour: { used: 91, status: 'allowed_warning', at: NOW },
  sevenDay: { used: 40, status: 'allowed', at: NOW },
  modelWeekly: [{ model: 'opus', used: 62, at: NOW }]
}
const agents: LiveAgent[] = [{ id: 'ag-a', name: 'Alpha' }, { id: 'ag-b', name: 'Beta' }, { id: 'ag-c', name: 'Hidden one', conductor: true }]
const live = (...sessions: LiveSession[]): LiveSessionsSnapshot => ({ sessions, plan })

const telemetryRecord = (): SessionTelemetry =>
  ({ engine: 'claude', auth: { kind: 'subscription' }, model: { resolved: 'claude-opus-5' }, context: { used: 1, size: 200_000, sizeAuthoritative: true }, updatedAt: NOW }) as SessionTelemetry

function view(over: Partial<LiveViewInput> = {}) {
  return buildLiveView({ live: live(), chats: [], agents, statuses: [], openChatId: null, shownChatId: null, now: NOW, ...over })
}
const one = (over: Partial<LiveSession> = {}) =>
  view({ live: live(session('a', 1, over)), chats: [chat('a')], shownChatId: 'a' })

describe('the gauge of an active session', () => {
  it('week (the higher of the model’s and the overall), 5h, then the context with its bands', () => {
    expect(one().gauge).toEqual({
      rings: [
        { id: 'week', v: 62, st: 'ok' },
        { id: '5h', v: 91, st: 'warn' },
        { id: 'ctx', v: 40, bands: [60, 80] }
      ],
      act: 'bash'
    })
  })

  it.each([
    [200_000, 130_000, [60, 80], 65],
    [1_000_000, 300_000, [25, 35], 30],
    [200_000, 400_000, [60, 80], 100]
  ])('a %i token window with %i used', (size, used, bands, v) => {
    expect(one({ telemetry: claude({ context: { used, size, sizeAuthoritative: true } }) }).gauge.rings[2]).toEqual({ id: 'ctx', v, bands })
  })

  it.each([
    { used: 5, size: 200_000, sizeAuthoritative: false },
    { used: 5, size: 0, sizeAuthoritative: true }
  ])('a guessed or missing window size has no reading: %o', (context) => {
    expect(one({ telemetry: claude({ context }) }).gauge.rings[2]).toEqual({ id: 'ctx', v: null })
  })

  it.each([
    claude({ auth: 'api_key' }),
    claude({ auth: 'gateway' }),
    claude({ auth: 'unknown' }),
    claude({ engine: 'codex' }),
    null
  ])('any other login has no plan rings (%#)', (telemetry) => {
    expect(one({ telemetry }).gauge.rings.slice(0, 2)).toEqual([{ id: 'week', v: null, st: 'ok' }, { id: '5h', v: null, st: 'ok' }])
  })
})

describe('how far into its period a plan window is (p)', () => {
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  /** A reset that leaves `share` percent of a period `len` long gone. */
  const at = (share: number, len: number): number => NOW + len * (1 - share / 100)
  const usage = (fiveHour: object, sevenDay: object, modelWeekly: PlanUsage['modelWeekly'] = []): PlanUsage => ({
    engine: 'claude',
    fiveHour: { used: 41, at: NOW, ...fiveHour },
    sevenDay: { used: 40, at: NOW, ...sevenDay },
    modelWeekly
  })
  const running = (p: PlanUsage, now = NOW) =>
    view({ live: { sessions: [session('a', 1)], plan: p }, chats: [chat('a')], shownChatId: 'a', now }).gauge.rings
  const idle = (p: PlanUsage) => view({ live: { sessions: [], plan: p } }).gauge.rings

  it('of 5 hours and of 7 days, on running and on idle rings', () => {
    const p = usage({ resetsAt: at(63, 5 * HOUR) }, { resetsAt: at(25, 7 * DAY) })
    expect(running(p).slice(0, 2)).toStrictEqual([{ id: 'week', v: 40, st: 'ok', p: 25 }, { id: '5h', v: 41, st: 'ok', p: 63 }])
    expect(idle(p)).toStrictEqual([{ id: 'week', v: 40, st: 'ok', p: 25, dim: true }, { id: '5h', v: 41, st: 'ok', p: 63, dim: true }])
  })

  it('a whole number, within 0 and 100', () => {
    expect(running(usage({ resetsAt: NOW + 6 * HOUR }, { resetsAt: NOW + 1 }))).toMatchObject([{ p: 100 }, { p: 0 }, {}])
    expect(running(usage({ resetsAt: at(62.6, 5 * HOUR) }, {}))[1]).toMatchObject({ p: 63 })
  })

  it('the weekly one is of the window the ring shows', () => {
    const p = usage({}, { resetsAt: at(25, 7 * DAY) }, [{ model: 'opus', used: 90, at: NOW, resetsAt: at(75, 7 * DAY) }])
    expect(running(p)[0]).toStrictEqual({ id: 'week', v: 90, st: 'ok', p: 75 })
    expect(idle(p)[0]).toStrictEqual({ id: 'week', v: 40, st: 'ok', p: 25, dim: true })
  })

  it.each([
    ['a reset that is unknown', {}, 41],
    ['a reset that passed', { resetsAt: NOW }, 0],
    ['an unknown share', { used: null, resetsAt: NOW + HOUR }, null]
  ])('none for %s', (_label, window, v) => {
    const p = usage(window, window)
    const week = v === 41 ? 40 : v
    expect(running(p).slice(0, 2)).toStrictEqual([{ id: 'week', v: week, st: 'ok' }, { id: '5h', v, st: 'ok' }])
    expect(idle(p)).toStrictEqual([{ id: 'week', v: week, st: 'ok', dim: true }, { id: '5h', v, st: 'ok', dim: true }])
  })
})

describe('where', () => {
  it('active ones by since, input where one waits, then unseen; the shown one highlighted', () => {
    const v = view({
      live: live(session('b', 2, { waiting: true, activity: 'input' }), session('a', 1), session('gone', 0)),
      chats: [chat('a', unread()), chat('b', { title: ' ', agentId: 'ag-b' }), chat('c', unread('failed')), chat('d', unread('canceled')),
        chat('e', { ...unread(), activeRunId: 'run' }), chat('f', { ...unread(), hiddenFromList: true }), chat('g')],
      shownChatId: 'b',
      openChatId: 'a'
    })
    expect(v.sessions.map((s) => s.chatId)).toEqual(['a', 'b', 'c'])
    expect(v.where).toEqual({ title: 'New Chat', sub: 'Beta', dots: ['run', 'input', 'unseen'], cur: 1 })
    expect(v.gauge.act).toBe('input')
  })

  it('no agent line without an agent, or for the conductor', () => {
    expect(one().where).toEqual({ title: 'Chat a', dots: ['run'], cur: 0 })
    const conductor = view({ live: live(session('a', 1)), chats: [chat('a', { agentId: 'ag-c' })], shownChatId: 'a' })
    expect(conductor.where).not.toHaveProperty('sub')
  })

  it('at most 12 dots, and cur among them', () => {
    const ids = Array.from({ length: 14 }, (_, i) => `s${i}`)
    const many = view({ live: live(...ids.map((id, i) => session(id, i))), chats: [...ids.map((id) => chat(id)), chat('u', unread())], shownChatId: 's11' })
    expect(many.where).toMatchObject({ title: 'Chat s11', cur: 11 })
    expect(many.where.dots).toEqual(Array(12).fill('run'))
    expect(many.sessions.map((s) => s.chatId)).toEqual(ids.slice(0, 12))
    const mixed = view({ live: live(...ids.slice(0, 10).map((id, i) => session(id, i))), chats: ids.slice(0, 10).map((id) => chat(id)).concat(ids.map((id) => chat(`u-${id}`, unread()))), shownChatId: 's0' })
    expect(mixed.where.dots).toEqual([...Array(10).fill('run'), 'unseen', 'unseen'])
  })

  it('with nothing open, active or unseen: no title, no dots, no cur', () => {
    expect(view({ chats: [chat('a')] }).where).toEqual({ title: '', dots: [], cur: null })
  })
})

describe('the gauge when idle', () => {
  const status = (agentId: string, severity: LiveAgentStatus['severity'], name = agentId): LiveAgentStatus => ({ agentId, name, severity })
  const gauge = (statuses: LiveAgentStatus[], openAgent?: string) =>
    view({ statuses, chats: openAgent ? [chat('a', { agentId: openAgent })] : [], openChatId: 'a' }).gauge

  it('week and 5h dimmed, no context; no values without a plan', () => {
    expect(gauge([])).toEqual({
      rings: [{ id: 'week', v: 40, st: 'ok', dim: true }, { id: '5h', v: 91, st: 'warn', dim: true }],
      act: 'status',
      sev: 'ok'
    })
    expect(view({ live: undefined }).gauge.rings).toEqual([{ id: 'week', v: null, st: 'ok', dim: true }, { id: '5h', v: null, st: 'ok', dim: true }])
  })

  it('an error wins over a warning, and over the open chat’s agent', () => {
    expect(gauge([status('ag-a', 'warning'), status('ag-b', 'error')], 'ag-a')).toMatchObject({ sev: 'error', title: 'Beta' })
    expect(gauge([status('ag-a', 'ok'), status('ag-b', 'warning')], 'ag-a')).toMatchObject({ sev: 'warning', title: 'Beta' })
  })

  it('a tie: the open chat’s agent, else by name', () => {
    const both = [status('ag-b', 'error'), status('ag-a', 'error'), status('z', 'error', 'Aardvark')]
    expect(gauge(both, 'ag-b')).toMatchObject({ title: 'Beta' })
    expect(gauge(both)).toMatchObject({ title: 'Aardvark' })
  })

  it('else the open chat’s agent, with no name', () => {
    const statuses = [status('ag-a', 'ok'), status('ag-b', 'info')]
    expect(gauge(statuses, 'ag-b').sev).toBe('info')
    expect(gauge(statuses, 'ag-b')).not.toHaveProperty('title')
    expect(gauge([status('ag-a', 'ok')], 'ag-a').sev).toBe('ok')
    expect(gauge([status('ag-a', null)], 'ag-a').sev).toBe('ok')
    expect(gauge([status('ag-a', 'unknown')], 'ag-a').sev).toBe('unknown')
    expect(gauge(statuses).sev).toBe('ok')
  })

  const open = (over: Partial<LiveViewInput> = {}) =>
    view({ chats: [chat('a', { agentId: 'ag-a' })], openChatId: 'a', shownChatId: 'a', ...over }).gauge

  it('after a restart, the open chat’s agent that reported nothing is ok', () => {
    expect(open({ statuses: [] }).sev).toBe('ok')
    expect(view({ chats: [chat('a')], openChatId: 'a' }).gauge.sev).toBe('ok')
  })

  it('unknown while the statuses are not read, open chat or not', () => {
    expect(open({ statuses: undefined }).sev).toBe('unknown')
    expect(view({ statuses: undefined }).gauge.sev).toBe('unknown')
  })

  it('a list read in part: unknown only for a remote agent with no entry', () => {
    const remote: LiveAgent[] = [{ id: 'ag-a', name: 'Alpha', remoteTargetId: 'srv-a' }]
    const folder: LiveAgent[] = [{ id: 'ag-a', name: 'Alpha', remoteTargetId: null }]
    expect(open({ agents: remote, statusesPartial: true }).sev).toBe('unknown')
    expect(open({ agents: remote }).sev).toBe('ok')
    expect(open({ agents: undefined, statusesPartial: true }).sev).toBe('unknown')
    expect(open({ agents: folder, statusesPartial: true }).sev).toBe('ok')
    expect(open({ agents: remote, statusesPartial: true, statuses: [status('ag-a', 'info')] }).sev).toBe('info')
    expect(open({ agents: remote, statusesPartial: true, statuses: [status('ag-b', 'warning', 'Beta')] })).toMatchObject({ sev: 'warning', title: 'Beta' })
  })
})

describe('a controller without gauge and where', () => {
  it.each<[LiveActivity, string, boolean, string]>([
    ['thinking', 'Thinking', false, 'running'], ['typing', 'Typing', false, 'running'], ['bash', 'Running command', false, 'running'],
    ['read', 'Reading', false, 'running'], ['edit', 'Editing', false, 'running'], ['search', 'Searching', false, 'running'],
    ['web', 'Browsing', false, 'running'], ['agent', 'Subagent', false, 'running'], ['compact', 'Compacting', false, 'running'],
    ['input', 'Needs input', true, 'held'], ['limit', 'Limit reached', false, 'error'], ['error', 'Error', false, 'error'],
    ['done', 'Done', false, 'running'], ['work', 'Working', false, 'running']
  ])('%s reads as "%s"', (activity, title, waiting, state) => {
    const v = one({ activity, waiting })
    expect(liveEye1(v, V1_SCREEN_KINDS)).toEqual({ t: 'scr', eye: 1, kind: 'status', title, value: 91, unit: '%', state })
    expect(liveEye2(v, V1_SCREEN_KINDS)).toEqual({ t: 'scr', eye: 2, kind: 'status', title: 'Chat a', sub: '1 active', state })
  })

  it('no value when no ring is known; nothing of its own when idle', () => {
    expect(liveEye1(one({ telemetry: null }), V1_SCREEN_KINDS)).toEqual({ t: 'scr', eye: 1, kind: 'status', title: 'Running command', state: 'running' })
    expect(liveEye1(view(), V1_SCREEN_KINDS)).toBeNull()
    expect(liveEye2(view(), V1_SCREEN_KINDS)).toBeNull()
  })
})

describe('the rotation (active, unseen, the open chat)', () => {
  const ids = (v: ReturnType<typeof view>): string[] => v.sessions.map((s) => s.chatId)
  const own = claude({ context: { used: 100_000, size: 200_000, sizeAuthoritative: true } })
  const stored = new Map([['a', own]])
  const bright = [
    { id: 'week', v: 62, st: 'ok' },
    { id: '5h', v: 91, st: 'warn' },
    { id: 'ctx', v: 50, bands: [60, 80] }
  ]

  it('active oldest first, then unseen latest first, then the open one; each once', () => {
    const v = view({
      live: live(session('b', 2), session('a', 1)),
      chats: [chat('a'), chat('b'), chat('old', { ...unread(), updatedAt: 1 }), chat('new', { ...unread(), updatedAt: 9 }), chat('open')],
      openChatId: 'open'
    })
    expect(ids(v)).toEqual(['a', 'b', 'new', 'old', 'open'])
    expect(v.where.dots).toEqual(['run', 'run', 'unseen', 'unseen', 'idle'])
    expect(ids(view({ live: live(session('a', 1)), chats: [chat('a', unread())], openChatId: 'a' }))).toEqual(['a'])
    expect(view({ chats: [chat('a', unread())], openChatId: 'a' }).where.dots).toEqual(['unseen'])
  })

  it('at most 12: unseen are cut first, never the open or an active one', () => {
    const run = Array.from({ length: 5 }, (_, i) => `r${i}`)
    const done = Array.from({ length: 10 }, (_, i) => `u${i}`)
    const chats = [...run.map((id) => chat(id)), ...done.map((id, i) => chat(id, { ...unread(), updatedAt: 100 - i })), chat('open')]
    const v = view({ live: live(...run.map((id, i) => session(id, i))), chats, openChatId: 'open' })
    expect(ids(v)).toEqual([...run, ...done.slice(0, 6), 'open'])
    const many = Array.from({ length: 14 }, (_, i) => `s${i}`)
    const all = view({ live: live(...many.map((id, i) => session(id, i))), chats: many.map((id) => chat(id)), openChatId: 's13' })
    expect(ids(all)).toEqual([...many.slice(0, 11), 's13'])
  })

  it('the open chat, idle: its own rings at full brightness, the agent status, an idle dot', () => {
    const v = view({
      chats: [chat('a', { agentId: 'ag-a' })],
      openChatId: 'a',
      shownChatId: 'a',
      stored,
      statuses: [{ agentId: 'ag-a', name: 'x', severity: 'warning' }]
    })
    expect(v.gauge).toEqual({ rings: bright, act: 'status', sev: 'warning', title: 'Alpha' })
    expect(v.where).toEqual({ title: 'Chat a', sub: 'Alpha', dots: ['idle'], cur: 0 })
  })

  it('without telemetry yet the rings are null, not dim', () => {
    expect(view({ live: { sessions: [], plan: null }, chats: [chat('a')], openChatId: 'a' }).gauge.rings).toEqual([
      { id: 'week', v: null, st: 'ok' },
      { id: '5h', v: null, st: 'ok' },
      { id: 'ctx', v: null }
    ])
  })

  it('a vault chat that is not running shows no plan rings', () => {
    const vault = new Map([['a', liveTelemetryOf(telemetryRecord(), true)]])
    const rings = view({ chats: [chat('a', { vaultId: 'v' })], openChatId: 'a', stored: vault }).gauge.rings
    expect(rings.slice(0, 2)).toEqual([{ id: 'week', v: null, st: 'ok' }, { id: '5h', v: null, st: 'ok' }])
    expect(view({ chats: [chat('a')], openChatId: 'a', stored: new Map([['a', liveTelemetryOf(telemetryRecord(), false)]]) }).gauge.rings[0]).toMatchObject({ v: 62 })
  })

  it.each([
    ['completed', [], 'done'],
    ['failed', [], 'error'],
    ['failed', ['a'], 'limit'],
    ['completed', ['a'], 'done'],
    ['needs_input', [], 'input']
  ])('unseen after %s (limited %j): %s, its own bright rings', (status, limited, act) => {
    const v = view({ chats: [chat('a', unread(status))], stored, limited: new Set(limited), statuses: [{ agentId: 'x', name: 'X', severity: 'error' }] })
    expect(v.gauge).toEqual({ rings: bright, act })
    expect(v.where.dots).toEqual(['unseen'])
  })

  it('the dim idle screen only when the set is empty; a deleted chat leaves it', () => {
    const v = view({ chats: [chat('a')] })
    expect(v.shown).toBeNull()
    expect(v.gauge.rings).toHaveLength(2)
    expect(v.gauge.rings.every((r) => 'dim' in r && r.dim)).toBe(true)
    expect(view({ chats: [], openChatId: 'gone' }).sessions).toEqual([])
  })

  it('a hidden chat is in it only while open and not running', () => {
    expect(ids(view({ chats: [chat('h', { hiddenFromList: true })], openChatId: 'h' }))).toEqual(['h'])
    expect(ids(view({ chats: [chat('h', { hiddenFromList: true, activeRunId: 'r' })], openChatId: 'h' }))).toEqual([])
  })

  it('a controller without the kinds rotates the active ones only', () => {
    const v = view({ live: live(session('a', 1)), chats: [chat('a'), chat('u', unread()), chat('o')], openChatId: 'o', activeOnly: true })
    expect(ids(v)).toEqual(['a'])
  })
})
