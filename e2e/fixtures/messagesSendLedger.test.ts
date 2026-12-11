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
