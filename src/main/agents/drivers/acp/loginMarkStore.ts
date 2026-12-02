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
 *
 * The refused CLI may still save its own credential after the fingerprint was
 * read (a token refresh written on the way out), and it cannot be waited for:
 * ACP processes outlive a refused turn. So for {@link LOGIN_MARK_SETTLE_MS}
 * after a mark a changed fingerprint is that same login and becomes the new
 * baseline; a timer re-reads it once at the window's end. Only a change after
 * that ends the mark.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from '../../../logger/logger'

const logger = createLogger('login-marks')

export const LOGIN_MARKS_FILE = 'engine-login-marks.json'

/** After a mark, a fingerprint change is the refused CLI's own write, not a new login. */
export const LOGIN_MARK_SETTLE_MS = 60_000

export type LoginMarkEngine = 'claude' | 'codex'

/** One engine's mark: the credential's fingerprint when it was refused (null: could not tell). */
export interface LoginMark {
  fingerprint: string | null
  markedAt: number
  /** False until the baseline was re-taken after the settle window; absent (older files) counts as settled. */
  settled?: boolean
}

/** One engine's slot in the file. Neither method throws. */
export interface LoginMarkSlot {
  load(): LoginMark | null
  save(mark: LoginMark | null): void
}

function isMark(value: unknown): value is LoginMark {
  if (!value || typeof value !== 'object') return false
  const mark = value as Record<string, unknown>
  return (mark.fingerprint === null || typeof mark.fingerprint === 'string') && typeof mark.markedAt === 'number' && (mark.settled === undefined || typeof mark.settled === 'boolean')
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
      if (isMark(mark)) out[engine] = { fingerprint: mark.fingerprint, markedAt: mark.markedAt, ...(mark.settled === undefined ? {} : { settled: mark.settled }) }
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
  /** Length of the settle window after a mark; default {@link LOGIN_MARK_SETTLE_MS}. */
  settleMs?: number
  /** Schedules the window-end re-read; default an unref'd `setTimeout`. */
  setTimer?(fn: () => void, ms: number): { unref?(): void } | void
  log: { warn(message: string): void; info(message: string): void }
}

/**
 * The rejected mark both CLI probes hold. Loaded lazily (the module-level
 * probes are built before userData is known in a test run). Ended only by
 * {@link clear} or a fingerprint that changed after the settle window
 * ({@link recheck}).
 */
export class RejectedLoginMark {
  private loaded = false
  private rejected = false
  /** The fingerprint taken when the mark was set; null until it is known, or when it could not be told. */
  private fingerprint: string | null = null
  /** Bumped by every mark and clear: a fingerprint read for an earlier one is neither stored nor compared. */
  private generation = 0
  private markedAt = 0
  /** False while a change of fingerprint is still taken as the refused CLI's own write. */
  private settled = true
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
      this.markedAt = mark.markedAt
      // Past the window the refused CLI is gone (it died with the app that quit): compare, so a
      // login made outside the app meanwhile still ends the mark. Inside it, adopt the first read.
      this.settled = mark.settled !== false || this.deps.now() - mark.markedAt >= this.settleMs()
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
    this.markedAt = markedAt
    this.settled = false
    this.checkedAt = markedAt
    const store = this.deps.store
    if (!store) return
    // Stored at once, so a quit before the fingerprint is read still keeps the mark.
    store.save({ fingerprint: null, markedAt, settled: false })
    if (!this.deps.fingerprint) return
    void this.read().then((fingerprint) => {
      // A clear (or a newer mark) landed first: it wins, nothing is resurrected.
      if (generation !== this.generation || !this.rejected) return
      this.fingerprint = fingerprint
      store.save({ fingerprint, markedAt, settled: false })
    })
    const settle = (): void => {
      void this.read().then((fingerprint) => {
        if (generation !== this.generation || !this.rejected) return
        // A null read keeps the previous baseline.
        if (fingerprint !== null) this.fingerprint = fingerprint
        this.settled = true
        store.save({ fingerprint: this.fingerprint, markedAt, settled: true })
      })
    }
    const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    try { setTimer(settle, this.settleMs())?.unref?.() } catch { /* the next recheck after the window settles it */ }
  }

  private settleMs(): number {
    return this.deps.settleMs ?? LOGIN_MARK_SETTLE_MS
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
      if (current === null) return
      const inWindow = this.deps.now() - this.markedAt < this.settleMs()
      if (inWindow || !this.settled) {
        // The refused CLI's own write (or a baseline not yet re-taken): adopt, keep the mark.
        if (current !== stored || (!inWindow && !this.settled)) {
          this.fingerprint = current
          if (!inWindow) this.settled = true
          this.deps.store?.save({ fingerprint: current, markedAt: this.markedAt, settled: this.settled })
        }
        return
      }
      if (current === stored) return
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
