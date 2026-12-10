import { describe, expect, it } from 'vitest'
import { V1_SCREEN_KINDS } from '../../../shared/externalController/protocol'
import type { LiveActivity, LiveSession, LiveSessionsSnapshot, PlanUsage } from '../../../shared/liveSessions'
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

describe('where', () => {
  it('active ones by since, input where one waits, then unseen; the shown one highlighted', () => {
    const v = view({
      live: live(session('b', 2, { waiting: true, activity: 'input' }), session('a', 1), session('gone', 0)),
      chats: [chat('a', unread()), chat('b', { title: ' ', agentId: 'ag-b' }), chat('c', unread('failed')), chat('d', unread('canceled')),
        chat('e', { ...unread(), activeRunId: 'run' }), chat('f', { ...unread(), hiddenFromList: true }), chat('g')],
      shownChatId: 'b',
      openChatId: 'a'
    })
    expect(v.active.map((s) => s.chatId)).toEqual(['a', 'b'])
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
    const many = view({ live: live(...ids.map((id, i) => session(id, i))), chats: [...ids.map((id) => chat(id)), chat('u', unread())], shownChatId: 's13' })
    expect(many.where.dots).toEqual(Array(12).fill('run'))
    expect(many.where).toMatchObject({ title: 'Chat s13', cur: 11 })
    const mixed = view({ live: live(...ids.slice(0, 10).map((id, i) => session(id, i))), chats: ids.slice(0, 10).map((id) => chat(id)).concat(ids.map((id) => chat(`u-${id}`, unread()))), shownChatId: 's0' })
    expect(mixed.where.dots).toEqual([...Array(10).fill('run'), 'unseen', 'unseen'])
  })

  it('idle: the open chat and its agent, unseen dots, no cur', () => {
    const chats = [chat('a', { agentId: 'ag-a' }), chat('b', unread())]
    expect(view({ chats, openChatId: 'a' }).where).toEqual({ title: 'Chat a', sub: 'Alpha', dots: ['unseen'], cur: null })
    expect(view({ chats }).where).toEqual({ title: '', dots: ['unseen'], cur: null })
  })
})

describe('the gauge when idle', () => {
  const status = (agentId: string, severity: LiveAgentStatus['severity'], name = agentId): LiveAgentStatus => ({ agentId, name, severity })
  const gauge = (statuses: LiveAgentStatus[], openAgent?: string) =>
    view({ statuses, chats: openAgent ? [chat('a', { agentId: openAgent })] : [], openChatId: 'a' }).gauge

  it('week and 5h dimmed, no context; unknown without a plan', () => {
    expect(gauge([])).toEqual({
      rings: [{ id: 'week', v: 40, st: 'ok', dim: true }, { id: '5h', v: 91, st: 'warn', dim: true }],
      act: 'status',
      sev: 'unknown'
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
    expect(gauge([status('ag-a', null)], 'ag-a').sev).toBe('unknown')
    expect(gauge(statuses).sev).toBe('unknown')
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
