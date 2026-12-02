/**
 * **A saved login a real request refused stays refused across restarts** —
 * until the in-app Log in, a `verified` login verify, or a changed credential
 * says otherwise.
 *
 * `claude auth status` and `codex login status` read local files only, so a
 * login the server revoked reads "logged in" for ever. The probes therefore
 * hold a mark ({@link RejectedLoginMark}) once a turn or a verify was refused;
 * this module keeps it in `engine-login-marks.json` beside the profile, with a
 * fingerprint of the credential (`loginFingerprint.ts`) taken when it was set.
 * A login made again outside the app changes the fingerprint and ends the mark;
 * a fingerprint that cannot be read (either side) keeps it.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from '../../../logger/logger'

const logger = createLogger('login-marks')

export const LOGIN_MARKS_FILE = 'engine-login-marks.json'

export type LoginMarkEngine = 'claude' | 'codex'

/** One engine's mark: the credential's fingerprint when it was refused (null: could not tell). */
export interface LoginMark {
  fingerprint: string | null
  markedAt: number
}

/** One engine's slot in the file. Neither method throws. */
export interface LoginMarkSlot {
  load(): LoginMark | null
  save(mark: LoginMark | null): void
}

function isMark(value: unknown): value is LoginMark {
  if (!value || typeof value !== 'object') return false
  const mark = value as Record<string, unknown>
  return (mark.fingerprint === null || typeof mark.fingerprint === 'string') && typeof mark.markedAt === 'number'
}

function readAll(path: string): Partial<Record<LoginMarkEngine, LoginMark>> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') logger.warn('the login marks could not be read; none are kept', { code: String((error as NodeJS.ErrnoException)?.code ?? 'unknown') })
    return {}
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    const out: Partial<Record<LoginMarkEngine, LoginMark>> = {}
    for (const engine of ['claude', 'codex'] as const) {
      const mark = (parsed as Record<string, unknown>)[engine]
      if (isMark(mark)) out[engine] = { fingerprint: mark.fingerprint, markedAt: mark.markedAt }
    }
    return out
  } catch {
    logger.warn('the login marks file is corrupt; none are kept')
    return {}
  }
}

/**
 * The slot for `engine` in the file at `path()` — read on each call, so the
 * path (userData) is resolved only when the probe first needs it. Written
 * atomically (temporary file, then rename), owner-only.
 */
export function loginMarkSlot(path: () => string, engine: LoginMarkEngine): LoginMarkSlot {
  return {
    load() {
      try {
        return readAll(path())[engine] ?? null
      } catch {
        return null
      }
    },
    save(mark) {
      try {
        const file = path()
        const all = readAll(file)
        if (mark) all[engine] = mark
        else delete all[engine]
        mkdirSync(dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
        renameSync(tmp, file)
      } catch (error) {
        logger.warn('the login marks could not be saved', { engine, code: String((error as NodeJS.ErrnoException)?.code ?? 'unknown') })
      }
    }
  }
}

export interface RejectedLoginMarkDeps {
  /** The credential's fingerprint now, or null when it cannot be told. Must not throw (a throw is null). */
  fingerprint?(): Promise<string | null>
  store?: LoginMarkSlot
  /** How often, at most, {@link RejectedLoginMark.recheck} reads the fingerprint unforced. */
  ttlMs: number
  now: () => number
  log: { warn(message: string): void; info(message: string): void }
}

/**
 * The rejected mark both CLI probes hold. Loaded lazily (the module-level
 * probes are built before userData is known in a test run). Ended only by
 * {@link clear} or a changed fingerprint ({@link recheck}).
 */
export class RejectedLoginMark {
  private loaded = false
  private rejected = false
  /** The fingerprint taken when the mark was set; null until it is known, or when it could not be told. */
  private fingerprint: string | null = null
  /** Bumped by every mark and clear: a fingerprint read for an earlier one is neither stored nor compared. */
  private generation = 0
  private checkedAt: number | null = null
  private checking: Promise<void> | null = null

  constructor(private readonly deps: RejectedLoginMarkDeps) {}

  get active(): boolean {
    this.load()
    return this.rejected
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    const mark = this.deps.store?.load() ?? null
    if (mark) {
      this.rejected = true
      this.fingerprint = mark.fingerprint
    }
  }

  /** Set the mark now; the fingerprint is taken and stored behind it. Sync. */
  mark(): void {
    this.load()
    if (!this.rejected) this.deps.log.warn('a request was refused for authentication; the saved login is marked rejected')
    this.rejected = true
    this.fingerprint = null
    const generation = ++this.generation
    const markedAt = this.deps.now()
    this.checkedAt = markedAt
    const store = this.deps.store
    if (!store) return
    // Stored at once, so a quit before the fingerprint is read still keeps the mark.
    store.save({ fingerprint: null, markedAt })
    if (!this.deps.fingerprint) return
    void this.read().then((fingerprint) => {
      // A clear (or a newer mark) landed first: it wins, nothing is resurrected.
      if (generation !== this.generation || !this.rejected) return
      this.fingerprint = fingerprint
      store.save({ fingerprint, markedAt })
    })
  }

  /** End the mark: the in-app login, or a `verified` login verify. */
  clear(): void {
    this.loaded = true
    this.rejected = false
    this.fingerprint = null
    this.generation++
    this.checkedAt = null
    this.deps.store?.save(null)
  }

  /**
   * While marked, compare the credential's fingerprint with the stored one —
   * at most once per TTL window unless `force` — and end the mark when both
   * are known and differ: a login made again outside the app.
   */
  async recheck(force: boolean): Promise<void> {
    if (!this.active || !this.deps.fingerprint) return
    if (this.checking) return this.checking
    const at = this.deps.now()
    if (!force && this.checkedAt !== null && at - this.checkedAt < this.deps.ttlMs) return
    this.checkedAt = at
    const stored = this.fingerprint
    // Nothing to compare with: only the in-app Log in ends this mark.
    if (stored === null) return
    const generation = this.generation
    const run = this.read().then((current) => {
      if (generation !== this.generation || !this.rejected) return
      if (current === null || current === stored) return
      this.rejected = false
      this.fingerprint = null
      this.generation++
      this.checkedAt = null
      this.deps.store?.save(null)
      this.deps.log.info('the saved login changed since a request refused it; the rejected mark is cleared')
    }).finally(() => { if (this.checking === run) this.checking = null })
    this.checking = run
    return run
  }

  private async read(): Promise<string | null> {
    try {
      return (await this.deps.fingerprint?.()) ?? null
    } catch {
      return null
    }
  }
}
