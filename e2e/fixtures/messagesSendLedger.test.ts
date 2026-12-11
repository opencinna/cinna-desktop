import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Ledger, UNKNOWN_TURN_USD } from './messagesSendLedger'

const file = (): string => join(mkdtempSync(join(tmpdir(), 'ledger-')), 'l.json')

it('counts unfinished turns per engine across restarts and refuses the 11th', () => {
  const path = file()
  for (let i = 0; i < 10; i++) new Ledger(path).begin('claude', `p${i}`)
  const again = new Ledger(path)
  expect(again.usd()).toBeCloseTo(10 * UNKNOWN_TURN_USD)
  expect(() => again.begin('claude', 'p10')).toThrow(/10 turns/)
  expect(again.refusal('codex')).toBeNull()
})

it('stops at 40 turns and at the dollar limit', () => {
  const all = new Ledger(file())
  for (const engine of ['a', 'b', 'c', 'd']) for (let i = 0; i < 10; i++) all.settle(all.begin(engine, `${i}`), 0)
  expect(() => all.begin('e', 'x')).toThrow(/40 turns/)
  const dear = new Ledger(file())
  dear.settle(dear.begin('a', 'x'), 9.9)
  expect(() => dear.begin('a', 'y')).toThrow(/\$10/)
})

it('holds the limits it is given, the retest set: 5 an engine, 10 in all, $1', () => {
  const limits = { perEngine: 5, total: 10, usd: 1, unknownTurnUsd: 0.05 }
  const path = file()
  for (let i = 0; i < 5; i++) new Ledger(path, limits).begin('claude', `p${i}`)
  const again = new Ledger(path, limits)
  expect(again.usd()).toBeCloseTo(0.25)
  expect(() => again.begin('claude', 'p5')).toThrow(/5 turns/)
  for (let i = 0; i < 5; i++) again.begin('opencode', `p${i}`)
  expect(() => again.begin('codex', 'x')).toThrow(/10 turns/)
  const dear = new Ledger(file(), limits)
  dear.settle(dear.begin('a', 'x'), 0.96)
  expect(() => dear.begin('a', 'y')).toThrow(/\$1/)
})

it('counts toward the turn limits only what `counts` names, and every turn toward the dollars', () => {
  const path = file()
  const old = new Ledger(path)
  old.settle(old.begin('claude', 'old'), 0.9)
  const ledger = new Ledger(path, { perEngine: 1, total: 2, usd: 1, unknownTurnUsd: 0.05, counts: (id) => id !== 'old' })
  ledger.settle(ledger.begin('claude', 'new'), 0.01)
  expect(() => ledger.begin('claude', 'more')).toThrow(/1 turns/)
  ledger.settle(ledger.begin('codex', 'new'), 0.05)
  expect(() => ledger.begin('opencode', 'new')).toThrow(/2 turns/)
  expect(ledger.usd()).toBeCloseTo(0.96)
})
