import { describe, expect, it } from 'vitest'
import { COST_CAP_ENV, COST_CAP_USD, costCapFromEnv, MAX_TURNS, TurnBudget, TurnBudgetError } from './turnBudget'

const run = (budget: TurnBudget, label: string, cumulative: number | null | undefined): void => {
  budget.begin(label)
  budget.finish(cumulative)
}

describe('TurnBudget', () => {
  it('lets a PREFLIGHT run send nothing, ever', () => {
    const budget = new TurnBudget({ preflight: true })
    expect(() => budget.begin('prompt')).toThrow(TurnBudgetError)
    expect(budget.snapshot().turns).toBe(0)
  })

  it('refuses the seventh turn, not the sixth', () => {
    const budget = new TurnBudget({ preflight: false })
    for (let i = 1; i <= MAX_TURNS; i++) run(budget, `turn ${i}`, i * 0.001)
    expect(budget.snapshot().turns).toBe(6)
    expect(() => budget.begin('turn 7')).toThrow(/budget of 6 turns/)
    expect(budget.snapshot().turns).toBe(6)
  })

  it('refuses a turn once the cost so far reaches the cap, and allows one just under it', () => {
    const under = new TurnBudget({ preflight: false })
    run(under, 'prompt', COST_CAP_USD - 0.0001)
    expect(() => under.begin('continue')).not.toThrow()

    const at = new TurnBudget({ preflight: false })
    run(at, 'prompt', COST_CAP_USD)
    expect(() => at.begin('continue')).toThrow(/cap/)
  })

  it('fails closed when a finished turn’s cost could not be read', () => {
    for (const reading of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const budget = new TurnBudget({ preflight: false })
      run(budget, 'prompt', reading)
      expect(() => budget.begin('continue')).toThrow(/could not be read/)
      expect(budget.snapshot().costUsd).toBeNull()
    }
  })

  it('treats a cumulative reading that went down as unreadable', () => {
    const budget = new TurnBudget({ preflight: false })
    run(budget, 'prompt', 0.01)
    run(budget, 'continue', 0.005)
    expect(() => budget.begin('again')).toThrow(/could not be read/)
  })

  it('ends the run when a turn never finished (a timeout)', () => {
    const budget = new TurnBudget({ preflight: false })
    budget.begin('prompt')
    expect(() => budget.begin('continue')).toThrow(/never finished/)
  })

  it('reports per-turn cost as the growth of the cumulative figure', () => {
    const budget = new TurnBudget({ preflight: false })
    run(budget, 'prompt', 0.01)
    run(budget, 'continue', 0.016)
    const snapshot = budget.snapshot()
    expect(snapshot.perTurnUsd[0]).toBeCloseTo(0.01, 6)
    expect(snapshot.perTurnUsd[1]).toBeCloseTo(0.006, 6)
    expect(snapshot.costUsd).toBeCloseTo(0.016, 6)
    expect(snapshot.labels).toEqual(['prompt', 'continue'])
  })

  it('counts turns the app ran on its own against the budget', () => {
    const budget = new TurnBudget({ preflight: false })
    run(budget, 'prompt', 0.01)
    expect(budget.addUnsent(2, 'follow-up')).toBe(3)
    expect(budget.snapshot().turns).toBe(3)
    expect(budget.snapshot().labels[1]).toMatch(/follow-up/)
    run(budget, 'continue', 0.012)
    expect(budget.snapshot().turns).toBe(4)
    expect(budget.addUnsent(3, 'follow-up')).toBe(7)
    expect(() => budget.begin('again')).toThrow(/exceed the budget/)
  })
})

describe('costCapFromEnv', () => {
  const from = (value?: string): number => costCapFromEnv(value === undefined ? {} : { [COST_CAP_ENV]: value })

  it('keeps the default when unset, and takes a value above 0 up to 0.5', () => {
    expect(from()).toBe(0.025)
    expect(from('')).toBe(COST_CAP_USD)
    expect(from('0.1')).toBe(0.1)
    expect(from('0.5')).toBe(0.5)
  })

  it('refuses anything else', () => {
    for (const bad of ['0', '-0.1', '0.51', '5', 'abc', '0,1', 'NaN', 'Infinity', '$0.1']) {
      expect(() => from(bad), bad).toThrow(TurnBudgetError)
    }
  })

  it('is the cap the budget stops at', () => {
    const budget = new TurnBudget({ preflight: false, capUsd: from('0.1') })
    run(budget, 'prompt', 0.05)
    expect(() => budget.begin('continue')).not.toThrow()
    budget.finish(0.1)
    expect(() => budget.begin('again')).toThrow(/cap of 0.1 USD/)
  })
})
