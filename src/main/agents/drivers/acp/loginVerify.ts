/**
 * **Prove a saved login with one real request** — the core of
 * `verifyEngineLogin` (`drivers/index.ts`), which owns the probe profile, the
 * folder, shutdown and the probe marks; this owns the exchange and its verdict.
 *
 * Why: `claude auth status` and `codex login status` read local files. Both
 * answer "logged in" with the network routed to a dead proxy, and for a login
 * whose tokens expired a year ago (drafts/auth_verify). Only the server can say.
 *
 * - `session/new` (60 s). Codex refuses an expired login here already; Claude
 *   Code does not (a prompt-free session succeeds on a dead login, offline
 *   too). Antigravity stops here: its free tier's quota is not spent on a check.
 * - Claude and Codex: the cheapest offered model ({@link verifyModelChoice}) and
 *   the lowest effort ({@link verifyEffortChoice}), then one `Reply with OK.`
 *   (45 s). Any permission ask is cancelled.
 *
 * `rejected` only on the engine's authentication refusal ({@link isAcpAuthRefusal})
 * or the launcher's own not-logged-in sentence. `verified` when the prompt
 * ended with a stop reason (Antigravity: when the session opened). Everything
 * else — a timeout, no network, a rate limit, a start failure — is
 * `inconclusive`, which must never block a connect. The reason is a fixed
 * class: never stderr, the agent's text or an error body.
 */

import type { AcpLaunchPlan, AcpPlanResult } from './acpLaunchers'
import { newSessionParams } from './acpLaunchers'
import { isAcpAuthRefusal } from './acpAuthRefusal'
import type { AcpConnection } from './types'

/** What one real request said about a saved login. */
export type EngineLoginVerdict = 'verified' | 'rejected' | 'inconclusive'

export const VERIFY_SESSION_TIMEOUT_MS = 60_000
/** Measured ~2.6 s for Claude Code's refusal of a dead login. */
export const VERIFY_PROMPT_TIMEOUT_MS = 45_000
/** The verify's whole prompt: the cheapest real request an engine answers. */
export const VERIFY_PROMPT = 'Reply with OK.'
/** Effort levels, lowest first; an offered value not listed ranks after them. */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
/** The ids that name a reasoning-effort option, as `runtimeModelCatalog` reads them. */
const EFFORT_IDS = new Set(['effort', 'reasoning_effort', 'thought_level'])

export interface LoginVerifyInput {
  engine: 'claude' | 'codex' | 'antigravity'
  /** The engine launcher's plan for the probe profile. */
  plan(): Promise<AcpPlanResult>
  /** The launcher's own sentence for a login it already knows is gone. */
  notLoggedIn: string
  /** Spawn and `initialize` (`startAcpConnection`). */
  start(plan: AcpLaunchPlan): Promise<AcpConnection>
  /** The session folder when the plan names none. */
  cwd: string
  /** The app is closing: give up at once. */
  signal: AbortSignal
  sessionTimeoutMs?: number
  promptTimeoutMs?: number
}

export interface LoginVerifyResult {
  verdict: EngineLoginVerdict
  /** A fixed class for the log line, never error text. */
  reason: string
}

/** The values a session config option offers, groups flattened, in order. */
function configValues(option: unknown): string[] {
  const values: string[] = []
  const collect = (items: unknown): void => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const entry = item as { value?: unknown; options?: unknown }
      collect(entry.options)
      if (typeof entry.value === 'string' && !values.includes(entry.value)) values.push(entry.value)
    }
  }
  if (option && typeof option === 'object') collect((option as { options?: unknown }).options)
  return values
}

interface ConfigOptionView { id: string; category?: unknown; currentValue?: unknown; options?: unknown }

function configOptionsOf(answer: unknown): ConfigOptionView[] {
  const options = answer && typeof answer === 'object' ? (answer as { configOptions?: unknown }).configOptions : undefined
  return Array.isArray(options)
    ? options.filter((o): o is ConfigOptionView => !!o && typeof o === 'object' && typeof (o as { id?: unknown }).id === 'string')
    : []
}

/**
 * The cheapest model the session offers: Claude's Haiku, Codex's mini or nano
 * when it has one. Null keeps the current model.
 */
export function verifyModelChoice(engine: 'claude' | 'codex', offered: readonly string[]): string | null {
  const pattern = engine === 'claude' ? /haiku/i : /mini|nano/i
  return offered.find((value) => pattern.test(value)) ?? null
}

/** The lowest effort offered, by {@link EFFORT_ORDER}; null when none is. */
export function verifyEffortChoice(offered: readonly string[]): string | null {
  if (offered.length === 0) return null
  const rank = (value: string): number => {
    const at = EFFORT_ORDER.indexOf(value.toLowerCase())
    return at < 0 ? EFFORT_ORDER.length : at
  }
  return [...offered].sort((a, b) => rank(a) - rank(b))[0]
}

/**
 * **Never a paid request**: whether the saved login is a subscription, the
 * only kind a prompt may prove — Claude's `claude.ai`, Codex's ChatGPT. A
 * key-based login (an `ANTHROPIC_API_KEY` or `apiKeyHelper` in Claude's own
 * settings, a Codex API key), or one whose method is not reported, would bill
 * the user's key. Antigravity's check opens a session only, so it always may.
 */
export function mayVerifyLogin(
  engine: 'claude' | 'codex' | 'antigravity',
  status: { state?: string; authMethod?: string | null; method?: string } | null
): boolean {
  if (engine === 'antigravity') return true
  if (!status || status.state !== 'logged_in') return false
  return engine === 'claude' ? status.authMethod === 'claude.ai' : status.method === 'chatgpt'
}

export async function runLoginVerify(input: LoginVerifyInput): Promise<LoginVerifyResult> {
  const result = (verdict: EngineLoginVerdict, reason: string): LoginVerifyResult => ({ verdict, reason })
  let connection: AcpConnection | undefined
  let unbind: (() => void) | undefined
  // Rejects after `ms`, or when the app closes; never unhandled. The timer and
  // the abort listener go as soon as the race settles, so a verify of several
  // steps leaves nothing registered on the app-wide signal.
  const bounded = <T>(work: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      timer.unref?.()
      if (input.signal.aborted) { reject(new Error('aborted')); return }
      onAbort = () => reject(new Error('aborted'))
      input.signal.addEventListener('abort', onAbort, { once: true })
    })
    limit.catch(() => undefined)
    return Promise.race([work, limit]).finally(() => {
      clearTimeout(timer)
      if (onAbort) input.signal.removeEventListener('abort', onAbort)
    })
  }
  const sessionMs = input.sessionTimeoutMs ?? VERIFY_SESSION_TIMEOUT_MS
  try {
    const plan = await input.plan()
    if ('error' in plan) {
      return plan.error === input.notLoggedIn ? result('rejected', 'plan-not-logged-in') : result('inconclusive', 'plan-error')
    }
    if (input.signal.aborted) return result('inconclusive', 'closing')
    try {
      connection = await input.start(plan)
    } catch {
      return result('inconclusive', 'start-failed')
    }
    let created: Awaited<ReturnType<AcpConnection['newSession']>>
    try {
      created = await bounded(connection.newSession(newSessionParams(plan, plan.sessionCwd ?? input.cwd)), sessionMs, 'session/new')
    } catch (err) {
      return isAcpAuthRefusal(err) ? result('rejected', 'session-new-refused') : result('inconclusive', 'session-new-failed')
    }
    if (input.engine === 'antigravity') return result('verified', 'session-new')
    const engine = input.engine
    const sessionId = created.sessionId
    unbind = connection.bindSession(sessionId, {
      onUpdate: () => undefined,
      // Nothing is allowed: the verify needs no tool.
      onPermission: async () => ({ outcome: { outcome: 'cancelled' } })
    })
    // The cheapest model, then the lowest effort that model offers. A set that
    // fails leaves the session as it was: the prompt still runs.
    let options = configOptionsOf(created)
    const modelOption = options.find((o) => o.category === 'model' || o.id === 'model')
    const model = modelOption ? verifyModelChoice(engine, configValues(modelOption)) : null
    if (modelOption && model && model !== modelOption.currentValue) {
      try {
        const answer = await bounded(connection.setSessionConfigOption({ sessionId, configId: modelOption.id, value: model }), sessionMs, 'set model')
        const next = configOptionsOf(answer)
        if (next.length > 0) options = next
      } catch (err) {
        if (isAcpAuthRefusal(err)) return result('rejected', 'set-model-refused')
      }
    }
    const effortOption = options.find((o) => o.id !== modelOption?.id && o.category !== 'model' &&
      (o.category === 'thought_level' || EFFORT_IDS.has(o.id)))
    const effort = effortOption ? verifyEffortChoice(configValues(effortOption)) : null
    if (effortOption && effort && effort !== effortOption.currentValue) {
      try {
        await bounded(connection.setSessionConfigOption({ sessionId, configId: effortOption.id, value: effort }), sessionMs, 'set effort')
      } catch (err) {
        if (isAcpAuthRefusal(err)) return result('rejected', 'set-effort-refused')
      }
    }
    try {
      const answer = await bounded(
        connection.prompt({ sessionId, prompt: [{ type: 'text', text: VERIFY_PROMPT }] }),
        input.promptTimeoutMs ?? VERIFY_PROMPT_TIMEOUT_MS,
        'prompt'
      )
      return typeof answer?.stopReason === 'string' ? result('verified', 'prompt-answered') : result('inconclusive', 'prompt-no-stop-reason')
    } catch (err) {
      return isAcpAuthRefusal(err) ? result('rejected', 'prompt-refused') : result('inconclusive', 'prompt-failed')
    }
  } catch {
    return result('inconclusive', 'unexpected')
  } finally {
    try { unbind?.() } catch { /* the connection is going anyway */ }
    await connection?.dispose().catch(() => undefined)
  }
}
