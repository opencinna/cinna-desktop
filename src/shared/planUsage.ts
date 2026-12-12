/**
 * The plan usage limits of a Claude subscription login: parsed from what the
 * adapter pushes (`usage_update._meta["_claude/rateLimit"]`) and from what a
 * pull answers (`_cinna/planUsage`), merged per window, and read for display.
 *
 * Pure: no clock and no I/O, the caller passes the time. Neither shape is a
 * documented contract, so every field is optional and anything unreadable is
 * skipped rather than refused.
 */
import type { PlanModelWindow, PlanUsage, PlanWindow, PlanWindowStatus } from './liveSessions'
import type { TelemetryEngine } from './sessionTelemetry'

/** One report of the windows. A window it says nothing about is null or absent. */
export type PlanReading = Pick<PlanUsage, 'fiveHour' | 'sevenDay' | 'modelWeekly'>

/** A window as shown: its share used (null: unknown) and how to read it. */
export interface PlanWindowView {
  /** 0–100, whole. */
  v: number | null
  st: 'ok' | 'warn' | 'limit' | 'stale'
  /** When the window starts over, when that is known and still ahead. */
  resetsAt?: number
}

/** A report older than this says little about now. */
export const PLAN_USAGE_STALE_MS = 30 * 60_000
/** Two reports whose resets are this close name one period of the window. */
const SAME_PERIOD_MS = 2 * 60_000
/** A drop in the share used past this means the window started over, whatever its reset says. */
const USED_DROP = 5
/** Above this an epoch is already in milliseconds. */
const EPOCH_MS_FLOOR = 100_000_000_000

type Json = Record<string, unknown>

const record = (value: unknown): Json | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
/** Two decimals: a fraction times 100 is rarely exact. */
const percent = (value: number): number => Math.round(Math.min(100, Math.max(0, value)) * 100) / 100

function fraction(value: unknown): number | null {
  const read = finite(value)
  return read === undefined || read < 0 ? null : percent(read * 100)
}

function epoch(value: unknown): number | undefined {
  const read = finite(value)
  if (read === undefined || read <= 0) return undefined
  return Math.round(read < EPOCH_MS_FLOOR ? read * 1000 : read)
}

function status(value: unknown): PlanWindowStatus | undefined {
  return value === 'allowed' || value === 'allowed_warning' || value === 'rejected' ? value : undefined
}

function window(used: number | null, state: PlanWindowStatus | undefined, resetsAt: number | undefined, at: number): PlanWindow | null {
  if (used === null && state === undefined) return null
  return { used, ...(state ? { status: state } : {}), ...(resetsAt !== undefined ? { resetsAt } : {}), at }
}

/** A window of a pushed report: the share used, else the threshold it passed. */
function pushedWindow(raw: unknown, at: number): PlanWindow | null {
  const w = record(raw)
  if (!w) return null
  return window(fraction(w.utilization) ?? fraction(w.surpassedThreshold), status(w.status), epoch(w.resetsAt), at)
}

/** A model-scoped weekly window, or null when the model has no name to find. */
function modelWindow(name: unknown, w: PlanWindow | null): PlanModelWindow | null {
  if (!w || typeof name !== 'string') return null
  const model = name.trim().toLowerCase()
  return modelKey(model) ? { ...w, model } : null
}

const isEmpty = (reading: PlanReading): boolean => !reading.fiveHour && !reading.sevenDay && reading.modelWeekly.length === 0

/**
 * A pushed rate limit report. `unifiedWindows` (undocumented) carries both
 * plan windows in every report; the documented top level covers one window,
 * `rateLimitType`, and fills in what the former lacks. Null when it names none.
 */
export function readRateLimitEvent(raw: unknown, at: number): PlanReading | null {
  const event = record(raw)
  if (!event) return null
  const unified = record(event.unifiedWindows) ?? {}
  // Any other key there (a per-model bucket of paid overage) is not a plan window.
  const reading: PlanReading = {
    fiveHour: pushedWindow(unified.five_hour, at),
    sevenDay: pushedWindow(unified.seven_day, at),
    modelWeekly: []
  }
  switch (event.rateLimitType) {
    case 'five_hour':
      reading.fiveHour ??= pushedWindow(event, at)
      break
    case 'seven_day':
      reading.sevenDay ??= pushedWindow(event, at)
      break
    case 'seven_day_opus':
    case 'seven_day_sonnet': {
      const scoped = modelWindow(event.rateLimitType.slice('seven_day_'.length), pushedWindow(event, at))
      if (scoped) reading.modelWeekly.push(scoped)
    }
  }
  return isEmpty(reading) ? null : reading
}

/** A window of a pulled answer: a percentage and an ISO date. It carries no status. */
function pulledWindow(raw: unknown, at: number): PlanWindow | null {
  const w = record(raw)
  if (!w) return null
  const used = finite(w.utilization)
  const resets = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN
  return window(used === undefined || used < 0 ? null : percent(used), undefined, Number.isFinite(resets) ? resets : undefined, at)
}

/** The `_cinna/planUsage` answer, or null when the login has no plan limits or the answer cannot be read. */
export function readPlanUsageResponse(raw: unknown, at: number): PlanReading | null {
  const answer = record(raw)
  const limits = record(answer?.rate_limits)
  if (!answer || answer.rate_limits_available !== true || !limits) return null
  const scoped = [
    modelWindow('opus', pulledWindow(limits.seven_day_opus, at)),
    modelWindow('sonnet', pulledWindow(limits.seven_day_sonnet, at)),
    ...(Array.isArray(limits.model_scoped) ? limits.model_scoped : []).map((each) => modelWindow(record(each)?.display_name, pulledWindow(each, at)))
  ].filter((each): each is PlanModelWindow => each !== null)
  // `seven_day_opus` and a scoped "Opus" are one window: the fuller reading counts.
  const modelWeekly: PlanModelWindow[] = []
  for (const each of scoped) {
    const index = modelWeekly.findIndex((other) => other.model === each.model)
    if (index < 0) modelWeekly.push(each)
    else if ((each.used ?? -1) > (modelWeekly[index]!.used ?? -1)) modelWeekly[index] = each
  }
  const reading: PlanReading = { fiveHour: pulledWindow(limits.five_hour, at), sevenDay: pulledWindow(limits.seven_day, at), modelWeekly }
  return isEmpty(reading) ? null : reading
}

/** A report equal to the last, this soon after it, keeps the last's `at`. */
const SAME_REPORT_MS = 60_000

/** The newer of two reports of a window, keeping from the older what still holds. */
function mergeWindow<W extends PlanWindow>(prev: W | null | undefined, next: W | null | undefined): W | null {
  if (!prev || !next) return next ?? prev ?? null
  if (next.at < prev.at) return prev
  const over = prev.resetsAt !== undefined && prev.resetsAt <= next.at
  const merged: W = { ...next, used: next.used ?? (over ? null : prev.used) }
  if (over) return merged
  if (merged.resetsAt === undefined && prev.resetsAt !== undefined) merged.resetsAt = prev.resetsAt
  // A pull names no status. It must not end a limit or a warning that the same
  // period of the window is still under, unless the share used dropped.
  const samePeriod = prev.resetsAt !== undefined && Math.abs(merged.resetsAt! - prev.resetsAt) <= SAME_PERIOD_MS
  const dropped = prev.used !== null && next.used !== null && next.used < prev.used - USED_DROP
  if (next.status === undefined && prev.status !== undefined && samePeriod && !dropped) merged.status = prev.status
  // The same report again within a minute is no news: it keeps its time, so what stores it compares equal.
  if (next.at - prev.at < SAME_REPORT_MS && merged.used === prev.used && merged.resetsAt === prev.resetsAt && merged.status === prev.status) merged.at = prev.at
  return merged
}

/** Folds a report into what is known: per window, the newer one wins. */
export function mergePlanUsage(prev: PlanUsage | null, reading: PlanReading, engine: TelemetryEngine = 'claude'): PlanUsage {
  const models = new Map((prev?.modelWeekly ?? []).map((each) => [each.model, each]))
  for (const each of reading.modelWeekly) models.set(each.model, mergeWindow(models.get(each.model), each)!)
  return {
    engine,
    fiveHour: mergeWindow(prev?.fiveHour, reading.fiveHour),
    sevenDay: mergeWindow(prev?.sevenDay, reading.sevenDay),
    modelWeekly: [...models.values()]
  }
}

function isWindow(value: unknown): value is PlanWindow {
  const w = record(value)
  return !!w && typeof w.at === 'number' && (w.used === null || typeof w.used === 'number')
}

/**
 * A chat's stored `SessionTelemetry.rateLimit`: the windows, or — in a row
 * written before they were kept apart — the last raw report, read as of
 * `at`. Null when it is neither.
 */
export function storedPlanUsage(stored: unknown, at: number): PlanReading | null {
  const value = record(stored)
  if (!value) return null
  if (!('fiveHour' in value) && !('sevenDay' in value)) return readRateLimitEvent(value, at)
  return {
    fiveHour: isWindow(value.fiveHour) ? value.fiveHour : null,
    sevenDay: isWindow(value.sevenDay) ? value.sevenDay : null,
    modelWeekly: (Array.isArray(value.modelWeekly) ? value.modelWeekly : [])
      .filter((each): each is PlanModelWindow => isWindow(each) && typeof (each as Partial<PlanModelWindow>).model === 'string')
  }
}

/** A window as it reads at `now`. */
export function planWindowView(w: PlanWindow | null, now: number): PlanWindowView {
  if (!w) return { v: null, st: 'ok' }
  if (w.resetsAt !== undefined && w.resetsAt <= now) return { v: 0, st: 'ok' }
  const old = now - w.at > PLAN_USAGE_STALE_MS
  const reset = w.resetsAt === undefined ? {} : { resetsAt: w.resetsAt }
  // A limit stands until its window starts over, however long ago it was reported.
  if (w.status === 'rejected' && (w.resetsAt !== undefined || !old)) return { v: 100, st: 'limit', ...reset }
  const v = w.used === null ? null : Math.round(Math.min(100, Math.max(0, w.used)))
  return { v, st: old ? 'stale' : w.status === 'allowed_warning' ? 'warn' : 'ok', ...reset }
}

/** A model's name or id, so that "Opus 4.5" is found in `claude-opus-4-5`. */
function modelKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

const SEVERITY: Record<PlanWindowView['st'], number> = { limit: 3, warn: 2, ok: 1, stale: 0 }

/**
 * The weekly window that binds `model` first: the fullest of the plan's own
 * and those that count only models like it. No model: the plan's own.
 */
export function weeklyWindowFor(plan: PlanUsage | null, model: string | null, now: number): PlanWindowView {
  let best = planWindowView(plan?.sevenDay ?? null, now)
  if (!plan || !model) return best
  const key = modelKey(model)
  for (const each of plan.modelWeekly) {
    const name = modelKey(each.model)
    if (!name || !key.includes(name)) continue
    const view = planWindowView(each, now)
    if (view.v === null) continue
    if (best.v === null || view.v > best.v || (view.v === best.v && SEVERITY[view.st] > SEVERITY[best.st])) best = view
  }
  return best
}
