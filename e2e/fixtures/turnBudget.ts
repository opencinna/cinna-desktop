/**
 * The turn budget of a billed live lane, as a pure module so it can be tested without a turn.
 *
 * A lane calls {@link TurnBudget.begin} before it sends anything and {@link TurnBudget.finish} when the turn ended.
 * `begin` is the only door: it throws, and nothing is sent, when
 *
 *  - the lane is a PREFLIGHT run (no turn may ever be sent),
 *  - the previous turn never finished (it timed out: the run ends there),
 *  - the previous turn's cost could not be read (fail closed),
 *  - `maxTurns` turns were already begun (the 7th throws), or
 *  - the cost reported so far is at or above `capUsd` (a lane takes it from {@link costCapFromEnv}).
 *
 * Cost is the chat's **cumulative** figure: `sessionTelemetry.get(chatId).totals.costUsd`, which main builds by adding
 * each turn's growth of the runtime's running total (see the header of `acpTelemetry.ts`). A turn's own cost is the
 * difference between two readings. A reading that went down, is missing or is not a finite number is unreadable.
 */

export const MAX_TURNS = 6
export const COST_CAP_USD = 0.025
export const COST_CAP_ENV = 'CINNA_E2E_COST_CAP_USD'
/** The highest cap the environment may ask for. */
export const COST_CAP_MAX_USD = 0.5

/** The run's cost stop: {@link COST_CAP_USD}, or the environment's. Throws on a value no run may use. */
export function costCapFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const given = (env[COST_CAP_ENV] ?? '').trim()
  if (given === '') return COST_CAP_USD
  const value = Number(given)
  if (!Number.isFinite(value) || value <= 0 || value > COST_CAP_MAX_USD) {
    throw new TurnBudgetError(`${COST_CAP_ENV} must be a number above 0 and at most ${COST_CAP_MAX_USD}`)
  }
  return value
}

export class TurnBudgetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TurnBudgetError'
  }
}

export interface TurnBudgetOptions {
  /** A PREFLIGHT run: `begin` always throws. */
  preflight: boolean
  maxTurns?: number
  capUsd?: number
}

export interface TurnBudgetSnapshot {
  /** Turns begun (a turn that threw in `begin` is not one). */
  turns: number
  /** Cumulative cost after the last readable turn; null when nothing was read yet or a reading failed. */
  costUsd: number | null
  /** Per begun turn: its cost, or null when the turn is unfinished or its cost was unreadable. */
  perTurnUsd: Array<number | null>
  labels: string[]
}

export class TurnBudget {
  private readonly maxTurns: number
  private readonly capUsd: number
  private readonly labels: string[] = []
  private readonly perTurn: Array<number | null> = []
  private lastTotal = 0
  private total: number | null = null
  private open = false
  private unreadable = false

  constructor(private readonly options: TurnBudgetOptions) {
    this.maxTurns = options.maxTurns ?? MAX_TURNS
    this.capUsd = options.capUsd ?? COST_CAP_USD
  }

  /** Throws a {@link TurnBudgetError} unless one more turn may be sent now; otherwise counts it. */
  begin(label: string): void {
    if (this.options.preflight) throw new TurnBudgetError('PREFLIGHT=1: no turn may be sent')
    if (this.open) throw new TurnBudgetError(`the previous turn (${this.labels[this.labels.length - 1]}) never finished`)
    if (this.unreadable) throw new TurnBudgetError('the previous turn finished but its cost could not be read')
    if (this.labels.length >= this.maxTurns) throw new TurnBudgetError(`turn ${this.labels.length + 1} would exceed the budget of ${this.maxTurns} turns`)
    if (this.total !== null && this.total >= this.capUsd) {
      throw new TurnBudgetError(`the cost so far (${this.total.toFixed(4)} USD) has reached the cap of ${this.capUsd} USD`)
    }
    this.labels.push(label)
    this.perTurn.push(null)
    this.open = true
  }

  /**
   * The turn ended; `cumulativeUsd` is the chat's cumulative cost now, or null/undefined when the app reported none.
   * Never throws: an unreadable cost closes the budget for the next `begin`.
   */
  finish(cumulativeUsd: number | null | undefined): void {
    if (!this.open) return
    this.open = false
    const readable = typeof cumulativeUsd === 'number' && Number.isFinite(cumulativeUsd) && cumulativeUsd >= this.lastTotal
    if (!readable) {
      this.unreadable = true
      this.total = null
      return
    }
    this.perTurn[this.perTurn.length - 1] = cumulativeUsd - this.lastTotal
    this.lastTotal = cumulativeUsd
    this.total = cumulativeUsd
  }

  /**
   * Turns the app ran that the lane did not send (it opens a follow-up turn when a background shell ends): they
   * consume the budget like a sent one. Their cost is already in the chat's cumulative figure, so their own entry is
   * null. Returns the turns counted now; above `maxTurns` the caller must stop and fail.
   */
  addUnsent(count: number, label: string): number {
    for (let i = 0; i < count; i++) {
      this.labels.push(`${label} (not sent by the lane)`)
      this.perTurn.push(null)
    }
    return this.labels.length
  }

  snapshot(): TurnBudgetSnapshot {
    return { turns: this.labels.length, costUsd: this.unreadable ? null : this.total, perTurnUsd: [...this.perTurn], labels: [...this.labels] }
  }
}
