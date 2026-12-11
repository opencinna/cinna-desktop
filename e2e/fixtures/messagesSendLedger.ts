import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * The billing ledger of `live-messages-send.spec.ts`: a file, so its limits
 * hold across restarts. A turn is written down before it is sent, so one that
 * fails, is retried or never ends still counts.
 */
export const LEDGER_LIMITS = { perEngine: 10, total: 40, usd: 10 } as const
/** Charged for a turn until (or unless) its cost is known. Deliberately high. */
export const UNKNOWN_TURN_USD = 0.2

export interface LedgerEntry { engine: string; id: string; usd: number; known: boolean; at: string }

export class Ledger {
  readonly entries: LedgerEntry[]

  constructor(private readonly file: string) {
    // An unreadable ledger throws: it must never read as an empty one.
    this.entries = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as LedgerEntry[]) : []
  }

  usd(): number { return this.entries.reduce((sum, entry) => sum + entry.usd, 0) }
  has(engine: string, id: string): boolean { return this.entries.some((entry) => entry.engine === engine && entry.id === id) }

  /** Why one more turn may not be sent, or null. */
  refusal(engine: string): string | null {
    const mine = this.entries.filter((entry) => entry.engine === engine).length
    if (mine >= LEDGER_LIMITS.perEngine) return `${engine} has used its ${LEDGER_LIMITS.perEngine} turns`
    if (this.entries.length >= LEDGER_LIMITS.total) return `all ${LEDGER_LIMITS.total} turns are used`
    if (this.usd() + UNKNOWN_TURN_USD > LEDGER_LIMITS.usd) return `the next turn could pass $${LEDGER_LIMITS.usd}`
    return null
  }

  /** Count a turn. Throws, so that nothing is sent, when it may not be. */
  begin(engine: string, id: string): LedgerEntry {
    const refused = this.refusal(engine)
    if (refused) throw new Error(`ledger: ${refused}`)
    return this.add(engine, id)
  }

  /** A turn that ran without being sent (the app opened a follow-up): counted whatever the limits say. */
  add(engine: string, id: string): LedgerEntry {
    const entry = { engine, id, usd: UNKNOWN_TURN_USD, known: false, at: new Date().toISOString() }
    this.entries.push(entry)
    this.save()
    return entry
  }

  settle(entry: LedgerEntry, usd: number | null): void {
    if (usd === null || !Number.isFinite(usd) || usd < 0) return
    entry.usd = usd
    entry.known = true
    this.save()
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.entries, null, 1))
    renameSync(`${this.file}.tmp`, this.file)
  }
}
