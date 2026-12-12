import { describe, expect, it } from 'vitest'
import { PLAN_USAGE_STALE_MS, mergePlanUsage, planWindowView, readPlanUsageResponse, readRateLimitEvent, storedPlanUsage, weeklyWindowFor } from './planUsage'
import type { PlanUsage, PlanWindow } from './liveSessions'

const AT = Date.parse('2026-12-10T10:00:00Z')
const RESET_S = AT / 1000 + 3_600
const RESET = RESET_S * 1000
const win = (patch: Partial<PlanWindow> = {}): PlanWindow => ({ used: 40, resetsAt: RESET, at: AT, ...patch })
const plan = (patch: Partial<PlanUsage> = {}): PlanUsage => ({ engine: 'claude', fiveHour: null, sevenDay: null, modelWeekly: [], ...patch })

describe('a pushed rate limit report', () => {
  it('reads both plan windows from unifiedWindows, a fraction as a percentage and seconds as milliseconds', () => {
    expect(readRateLimitEvent({
      status: 'allowed', rateLimitType: 'five_hour', resetsAt: RESET_S,
      unifiedWindows: {
        five_hour: { utilization: 0.57, resetsAt: RESET_S, status: 'allowed' },
        seven_day: { utilization: 1.2, resetsAt: RESET_S + 60, status: 'rejected', surpassedThreshold: 0.9 },
        seven_day_overage_included: { utilization: 0.99, status: 'rejected' }
      }
    }, AT)).toEqual({
      fiveHour: { used: 57, status: 'allowed', resetsAt: RESET, at: AT },
      sevenDay: { used: 100, status: 'rejected', resetsAt: RESET + 60_000, at: AT },
      modelWeekly: []
    })
  })

  it('takes the top level for the window unifiedWindows lacks, and never over one it has', () => {
    const event = { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.8, resetsAt: RESET_S }
    expect(readRateLimitEvent(event, AT)).toEqual({ fiveHour: null, sevenDay: { used: 80, status: 'allowed_warning', resetsAt: RESET, at: AT }, modelWeekly: [] })
    expect(readRateLimitEvent({ ...event, unifiedWindows: { five_hour: { utilization: 0.1 } } }, AT))
      .toEqual({ fiveHour: { used: 10, at: AT }, sevenDay: { used: 80, status: 'allowed_warning', resetsAt: RESET, at: AT }, modelWeekly: [] })
    expect(readRateLimitEvent({ ...event, unifiedWindows: { seven_day: { utilization: 0.2 } } }, AT)?.sevenDay).toEqual({ used: 20, at: AT })
  })

  it('files a model’s weekly window under the model', () => {
    expect(readRateLimitEvent({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: RESET_S }, AT))
      .toEqual({ fiveHour: null, sevenDay: null, modelWeekly: [{ model: 'opus', used: null, status: 'rejected', resetsAt: RESET, at: AT }] })
  })

  it('reads the passed threshold when the share used is missing, else leaves it unknown', () => {
    expect(readRateLimitEvent({ rateLimitType: 'five_hour', status: 'allowed_warning', surpassedThreshold: 0.75 }, AT)?.fiveHour?.used).toBe(75)
    expect(readRateLimitEvent({ rateLimitType: 'five_hour', status: 'allowed' }, AT)?.fiveHour?.used).toBeNull()
  })

  it.each([null, undefined, 'x', 7, [], {}, { rateLimitType: 'overage', utilization: 1 }, { rateLimitType: 'five_hour' },
    { rateLimitType: 'five_hour', utilization: 'lots', status: 'sure', resetsAt: 'soon' }, { unifiedWindows: 'x' }, { unifiedWindows: { five_hour: null, seven_day: [] } },
    { unifiedWindows: { five_hour: { utilization: Number.NaN } } }
  ])('answers null for %j', (raw) => {
    expect(readRateLimitEvent(raw, AT)).toBeNull()
  })
})

describe('a pulled answer', () => {
  const answer = {
    subscription_type: 'max', rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 12.5, resets_at: '2026-12-10T11:00:00Z' },
      seven_day: { utilization: 130, resets_at: null },
      seven_day_opus: { utilization: 20, resets_at: null },
      seven_day_sonnet: null,
      model_scoped: [{ display_name: 'Opus', utilization: 60, resets_at: null }, { display_name: 'Claude Haiku 4.5', utilization: 5, resets_at: 'never' }, { display_name: ' ', utilization: 99, resets_at: null }, null]
    }
  }

  it('reads percentages and ISO resets, and one window per model', () => {
    expect(readPlanUsageResponse(answer, AT)).toEqual({
      fiveHour: { used: 12.5, resetsAt: RESET, at: AT },
      sevenDay: { used: 100, at: AT },
      modelWeekly: [{ model: 'opus', used: 60, at: AT }, { model: 'claude haiku 4.5', used: 5, at: AT }]
    })
  })

  it.each([null, undefined, 'x', {}, { ...answer, rate_limits_available: false }, { ...answer, rate_limits: null },
    { ...answer, rate_limits: {} }, { ...answer, rate_limits: { five_hour: { utilization: null, resets_at: null }, model_scoped: 'x' } }
  ])('answers null for %j', (raw) => {
    expect(readPlanUsageResponse(raw, AT)).toBeNull()
  })
})

describe('merging reports', () => {
  it('keeps each window’s own newest report', () => {
    const merged = mergePlanUsage(plan({ fiveHour: win({ used: 10, at: AT }), sevenDay: win({ used: 20, at: AT }), modelWeekly: [{ ...win({ used: 1 }), model: 'opus' }] }),
      { fiveHour: win({ used: 30, at: AT + 1 }), sevenDay: win({ used: 99, at: AT - 1 }), modelWeekly: [{ ...win({ used: 2, at: AT + 1 }), model: 'sonnet' }] })
    expect(merged.fiveHour?.used).toBe(30)
    expect(merged.sevenDay?.used).toBe(20)
    expect(merged.modelWeekly.map(({ model, used }) => [model, used])).toEqual([['opus', 1], ['sonnet', 2]])
    expect(mergePlanUsage(merged, { fiveHour: null, sevenDay: null, modelWeekly: [] })).toEqual(merged)
  })

  it('keeps the known share when a report names none, unless the window started over', () => {
    const unknown = { fiveHour: win({ used: null, status: 'allowed', resetsAt: RESET + 5 * 3_600_000, at: RESET + 1 }), sevenDay: null, modelWeekly: [] }
    expect(mergePlanUsage(plan({ fiveHour: win({ resetsAt: RESET + 2 }) }), unknown).fiveHour?.used).toBe(40)
    expect(mergePlanUsage(plan({ fiveHour: win() }), unknown).fiveHour?.used).toBeNull()
  })

  it('keeps a window’s time for the same report within a minute, and moves it after', () => {
    const again = (at: number) => ({ fiveHour: win({ at }), sevenDay: null, modelWeekly: [] })
    const known = plan({ fiveHour: win() })
    expect(mergePlanUsage(known, again(AT + 59_000)).fiveHour?.at).toBe(AT)
    expect(mergePlanUsage(known, again(AT + 60_000)).fiveHour?.at).toBe(AT + 60_000)
    expect(mergePlanUsage(known, { ...again(AT + 1_000), fiveHour: win({ at: AT + 1_000, used: 41 }) }).fiveHour?.at).toBe(AT + 1_000)
  })

  it('a pull does not end a limit or a warning of the same period', () => {
    const pulled = (patch: Partial<PlanWindow>) => ({ fiveHour: win({ at: AT + 1_000, ...patch }), sevenDay: null, modelWeekly: [] })
    const limited = plan({ fiveHour: win({ used: 100, status: 'rejected' }) })
    expect(mergePlanUsage(limited, pulled({ used: 99, resetsAt: RESET + 60_000 })).fiveHour).toMatchObject({ used: 99, status: 'rejected' })
    expect(mergePlanUsage(limited, pulled({ used: 99, resetsAt: undefined })).fiveHour).toMatchObject({ status: 'rejected', resetsAt: RESET })
    // Another period, a share that dropped, or one that is over.
    expect(mergePlanUsage(limited, pulled({ used: 99, resetsAt: RESET + 600_000 })).fiveHour?.status).toBeUndefined()
    expect(mergePlanUsage(limited, pulled({ used: 12 })).fiveHour?.status).toBeUndefined()
    expect(mergePlanUsage(limited, pulled({ used: 99, at: RESET + 1 })).fiveHour?.status).toBeUndefined()
    // A push that says it is allowed again does.
    expect(mergePlanUsage(limited, pulled({ status: 'allowed', used: 99 })).fiveHour?.status).toBe('allowed')
  })
})

describe('a window on screen', () => {
  it.each([
    ['no window', null, AT, { v: null, st: 'ok' }],
    ['a share', win({ used: 41.6 }), AT, { v: 42, st: 'ok', resetsAt: RESET }],
    ['an unknown share', win({ used: null, status: 'allowed' }), AT, { v: null, st: 'ok', resetsAt: RESET }],
    ['a warning', win({ status: 'allowed_warning' }), AT, { v: 40, st: 'warn', resetsAt: RESET }],
    ['a limit', win({ status: 'rejected' }), AT, { v: 100, st: 'limit', resetsAt: RESET }],
    ['a share with no reset', win({ resetsAt: undefined }), AT, { v: 40, st: 'ok' }],
    ['a reset passed', win({ status: 'rejected' }), RESET, { v: 0, st: 'ok' }],
    ['thirty minutes', win({ status: 'allowed_warning' }), AT + PLAN_USAGE_STALE_MS, { v: 40, st: 'warn', resetsAt: RESET }],
    ['longer', win({ status: 'allowed_warning' }), AT + PLAN_USAGE_STALE_MS + 1, { v: 40, st: 'stale', resetsAt: RESET }],
    ['an old limit, until its reset', win({ status: 'rejected' }), RESET - 1, { v: 100, st: 'limit', resetsAt: RESET }],
    ['an old limit with no reset', win({ status: 'rejected', resetsAt: undefined }), AT + PLAN_USAGE_STALE_MS + 1, { v: 40, st: 'stale' }]
  ] as const)('reads %s', (_label, window, now, view) => {
    expect(planWindowView(window, now)).toEqual(view)
  })

  it('takes the fullest weekly window that binds the session’s model', () => {
    const weekly = plan({ sevenDay: win({ used: 30 }), modelWeekly: [{ ...win({ used: 80, status: 'allowed_warning' }), model: 'opus' }, { ...win({ used: 10 }), model: 'sonnet' }, { ...win({ used: 99 }), model: 'haiku 4.5' }] })
    expect(weeklyWindowFor(weekly, 'claude-Opus-4-7[1m]', AT)).toEqual({ v: 80, st: 'warn', resetsAt: RESET })
    expect(weeklyWindowFor(weekly, 'claude-sonnet-5', AT)).toEqual({ v: 30, st: 'ok', resetsAt: RESET })
    expect(weeklyWindowFor(weekly, 'claude-haiku-4-5', AT)).toEqual({ v: 99, st: 'ok', resetsAt: RESET })
    expect(weeklyWindowFor(weekly, null, AT)).toEqual({ v: 30, st: 'ok', resetsAt: RESET })
    expect(weeklyWindowFor({ ...weekly, sevenDay: null }, 'opus', AT).v).toBe(80)
    expect(weeklyWindowFor(null, 'opus', AT)).toEqual({ v: null, st: 'ok' })
    // Equal shares: the one that stops the user.
    expect(weeklyWindowFor(plan({ sevenDay: win({ used: 100 }), modelWeekly: [{ ...win({ status: 'rejected' }), model: 'opus' }] }), 'opus', AT)).toEqual({ v: 100, st: 'limit', resetsAt: RESET })
  })

  it('says the reset of the window it picked', () => {
    const weekly = plan({ sevenDay: win({ used: 30 }), modelWeekly: [{ ...win({ used: 80, resetsAt: RESET + 5 }), model: 'opus' }] })
    expect(weeklyWindowFor(weekly, 'opus', AT).resetsAt).toBe(RESET + 5)
    expect(weeklyWindowFor(weekly, 'sonnet', AT).resetsAt).toBe(RESET)
  })
})

describe('a stored rate limit', () => {
  it('reads the windows back, and a legacy row’s raw report as of the row', () => {
    const stored = plan({ fiveHour: win(), modelWeekly: [{ ...win(), model: 'opus' }] })
    expect(storedPlanUsage(JSON.parse(JSON.stringify(stored)), 1)).toEqual({ fiveHour: win(), sevenDay: null, modelWeekly: [{ ...win(), model: 'opus' }] })
    expect(storedPlanUsage({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.3 } } }, AT)).toEqual({ fiveHour: { used: 30, at: AT }, sevenDay: null, modelWeekly: [] })
  })

  it.each([undefined, null, 'x', [], { status: 'allowed' }])('answers null for %j', (stored) => {
    expect(storedPlanUsage(stored, AT)).toBeNull()
  })

  it('drops what is not a window', () => {
    expect(storedPlanUsage({ fiveHour: { used: 'x' }, sevenDay: 4, modelWeekly: [{ used: 1, at: 2 }, null] }, AT)).toEqual({ fiveHour: null, sevenDay: null, modelWeekly: [] })
  })
})
