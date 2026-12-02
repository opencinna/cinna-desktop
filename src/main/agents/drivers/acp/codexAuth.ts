import { execFile } from 'node:child_process'
import type { CodexAuthStatus } from '../../../../shared/engine'
import { createLogger } from '../../../logger/logger'
import { RejectedLoginMark, type LoginMarkSlot } from './loginMarkStore'

const UNKNOWN: CodexAuthStatus = { state: 'unknown' }
/** A login a real request refused ({@link CodexAuthProbe.markRejected}). */
const REJECTED: CodexAuthStatus = { state: 'logged_out' }
const logger = createLogger('codex-auth')
/** How long an answer (and a rejected mark's fingerprint read) is reused. */
const CODEX_AUTH_TTL_MS = 30_000

/** The CLI prints login status on stderr, including when it exits 1 logged out. */
export function parseCodexAuthStatus(output: string): CodexAuthStatus {
  const loggedIn = /^Logged in (?:using|with)\b(.*)$/im.exec(output.trim())
  if (loggedIn) {
    // "Logged in using ChatGPT" / "Logged in using an API key - sk-…": only the
    // method is kept, never what follows it.
    const how = loggedIn[1]
    const method = /\bChatGPT\b/i.test(how) ? 'chatgpt' as const : /\bAPI key\b/i.test(how) ? 'api_key' as const : undefined
    return method ? { state: 'logged_in', method } : { state: 'logged_in' }
  }
  // From 0.167.0 an API-key login prints "API key configured - sk-…" (and that
  // authentication is checked on the first request) instead of "Logged in using an API key".
  if (/^API key configured\b/im.test(output.trim())) return { state: 'logged_in', method: 'api_key' }
  if (/^Not logged in\s*$/im.test(output.trim())) return { state: 'logged_out' }
  return UNKNOWN
}

export function probeCodexAuth(input: {
  path: string
  env: Record<string, string>
  exec?: typeof execFile
  timeoutMs?: number
}): Promise<CodexAuthStatus> {
  return new Promise((resolve) => {
    const timeoutMs = input.timeoutMs ?? 5000
    const startedAt = Date.now()
    let settled = false
    const finish = (status: CodexAuthStatus, reason?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const details = { state: status.state, reason, durationMs: Date.now() - startedAt }
      if (status.state === 'unknown') logger.warn('Codex login probe gave no usable verdict', details)
      else logger.debug('Codex login probe completed', details)
      resolve(status)
    }
    const timer = setTimeout(() => finish(UNKNOWN, 'timeout'), timeoutMs + 500)
    timer.unref?.()
    try {
      (input.exec ?? execFile)(input.path, ['login', 'status'], {
        env: input.env, timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true,
        maxBuffer: 64 * 1024
      }, (error, stdout, stderr) => {
        // Never retain or log output: some CLI versions include API-key details.
        const status = error?.killed ? UNKNOWN : parseCodexAuthStatus(`${stdout}\n${stderr}`)
        finish(status, status.state === 'unknown' ? (error?.killed ? 'timeout' : 'unrecognized-response') : undefined)
      })
    } catch {
      finish(UNKNOWN, 'spawn-failed')
    }
  })
}

/** Shared, bounded and refreshable across readiness, turns and the renderer. */
export class CodexAuthProbe {
  private cached: { at: number; value: CodexAuthStatus } | null = null
  private inFlight: Promise<CodexAuthStatus> | null = null
  /** Bumped by {@link invalidate}: an answer asked of an earlier binary is neither shared nor kept. */
  private generation = 0
  /** Set by {@link markRejected}: a real request was refused, whatever the local status says. */
  private readonly rejected: RejectedLoginMark
  /** The method of the last answer that named one ({@link loginMethod}). */
  private method: 'chatgpt' | 'api_key' | null = null

  constructor(private readonly deps: {
    path(): Promise<string | null>
    /**
     * Asked only when {@link path} is null: the newest managed copy still on
     * disk from an earlier pin (`runtimes/codex-<version>/`), or null — the
     * login follows HOME, not the binary. Never downloads, never a PATH copy.
     */
    fallbackPath?(): Promise<string | null>
    env(): Promise<Record<string, string>>
    probe?: typeof probeCodexAuth
    now?: () => number
    /**
     * `auth.json`'s fingerprint (`loginFingerprint.ts`), or null when it
     * cannot be told. Read while the login is marked rejected, to notice a
     * login made again outside the app. Absent: only {@link clearRejected} ends the mark.
     */
    fingerprint?(): Promise<string | null>
    /** Where the rejected mark is kept across restarts (`loginMarkStore.ts`). Absent: memory only. */
    store?: LoginMarkSlot
  }) {
    this.rejected = new RejectedLoginMark({
      fingerprint: deps.fingerprint,
      store: deps.store,
      ttlMs: CODEX_AUTH_TTL_MS,
      now: () => (this.deps.now ?? Date.now)(),
      log: logger
    })
  }

  status(): Promise<CodexAuthStatus> {
    return this.answer(false)
  }

  private async answer(force: boolean): Promise<CodexAuthStatus> {
    // A login made again outside the app changes `auth.json`: that ends the mark.
    if (this.rejected.active) await this.rejected.recheck(force)
    if (this.rejected.active) return REJECTED
    if (this.inFlight) return this.inFlight
    const now = (this.deps.now ?? Date.now)()
    if (!force && this.cached && now - this.cached.at < CODEX_AUTH_TTL_MS) return this.cached.value
    const generation = this.generation
    const run: Promise<CodexAuthStatus> = this.ask().catch(() => {
      logger.warn('Codex login probe inputs could not be prepared')
      return { value: UNKNOWN, asked: false }
    }).then(({ value, asked }) => {
      // **"There was nothing to ask" is not an answer worth keeping.** The
      // managed CLI is downloaded by the first turn that needs it, so a probe
      // taken a moment before that install would otherwise hold `unknown` for
      // thirty seconds — long enough for the launcher to skip the logged-out
      // refusal on the very turn that installed the binary.
      if (asked && generation === this.generation) this.cached = { at: (this.deps.now ?? Date.now)(), value }
      if (value.state === 'logged_in' && value.method) this.method = value.method
      return value
    }).finally(() => { if (this.inFlight === run) this.inFlight = null })
    this.inFlight = run
    return run
  }

  /**
   * The last answer kept, however old, or null — **never asks**. For a list
   * that may say "not logged in" from what is already known (runtime modes'
   * availability) without spawning a CLI to find out.
   */
  lastKnown(): CodexAuthStatus | null {
    return this.rejected.active ? REJECTED : this.cached?.value ?? null
  }

  /**
   * How the saved login signs in, from the last real answer that said —
   * **never asks**. Kept across {@link invalidate} and the rejected mark (the
   * login follows HOME, not the binary); replaced by each answer naming one.
   * For the launcher's `authError`: a refused API key is a key problem, not a
   * login to mark.
   */
  loginMethod(): 'chatgpt' | 'api_key' | null {
    return this.method
  }

  /**
   * **A real request was refused for authentication** — a turn, or the
   * connect's verify. `codex login status` reads only `auth.json`, so it goes
   * on answering "Logged in" for a login whose tokens expired long ago; from
   * now on {@link status} and {@link lastKnown} answer `logged_out` instead.
   * Survives {@link refresh}, the cache window, every poll, {@link invalidate}
   * and a restart (kept in the `store`). Ended only by {@link clearRejected}
   * (the in-app login, a `verified` login verify) or a changed `auth.json`
   * fingerprint. `ClaudeAuthProbe.markRejected`'s twin.
   */
  markRejected(): void {
    this.rejected.mark()
  }

  /** End {@link markRejected}: a new login was made in the app, or a real request proved this one. */
  clearRejected(): void {
    this.rejected.clear()
  }

  /**
   * Forget the answer **without asking again** — the binary it was asked of is
   * no longer the one in use (the Codex Path in Settings changed). The cache
   * holds for thirty seconds whatever the path, so without this the Runtime row
   * and the picker go on describing the old CLI's login. Not `refresh`: the new
   * path may still be resolving, and "nothing to ask" is answered on demand.
   * A probe already in flight finishes for its own caller and is dropped.
   *
   * **Never ends {@link markRejected}**: the login follows HOME, not the
   * binary, so a refused login is still refused.
   */
  invalidate(): void {
    this.generation++
    this.cached = null
    this.inFlight = null
  }

  /**
   * Ask again, skipping the cache window. The previous answer stays what
   * {@link lastKnown} and {@link status}'s joiners see until the new one lands:
   * clearing it first left a window in which a list read "ready" for a login
   * that was known to be gone.
   */
  refresh(): Promise<CodexAuthStatus> {
    return this.answer(true)
  }

  private async ask(): Promise<{ value: CodexAuthStatus; asked: boolean }> {
    const path = (await this.deps.path()) ?? (await this.deps.fallbackPath?.()) ?? null
    if (!path) return { value: UNKNOWN, asked: false }
    return { value: await (this.deps.probe ?? probeCodexAuth)({ path, env: await this.deps.env() }), asked: true }
  }
}
