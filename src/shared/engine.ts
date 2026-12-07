/**
 * The wire contract for the **local engine** — the `opencode` binary folder
 * agents run on, and which engine each agent runs.
 *
 * Shared between main and renderer, so everything here is type-only or a plain
 * constant. The rule that shapes it is Invariant 4: **nothing key-shaped may be
 * in any of these types.** An engine is handed its credentials as environment
 * variables in the main process; what crosses to the renderer is which
 * credential a runtime *refers to*.
 *
 * Phase 3 of the agent runtime plan took the shared `opencode serve` away: an
 * agent's turn spawns its own child and speaks the Agent Client Protocol to it
 * over stdio. So there is no base URL, no loopback password and no server
 * state here any more — only {@link EngineBinaryState}, which is about a file on
 * disk rather than a process.
 */

import type { ModelOrigin } from './runtimeDefaults'
import type { WorkComplexity } from './modelFamilies'
import { RUNTIME_PINS } from './runtimePins'

/**
 * Where the running `opencode` binary came from.
 *
 * - `configured` — an explicit path in Settings. Whatever the user points at is
 *   what runs; no version pin applies.
 * - `path` — a user-installed `opencode` found on the login-shell PATH. The
 *   preferred source: a developer who already has one keeps their own install,
 *   their own auth and their own updates.
 * - `managed` — the pinned version this app downloaded into its data directory,
 *   verified against a recorded SHA-256.
 * - `path-pinned` — Claude Code and Codex only: the user's own install on PATH,
 *   used **because it reports exactly the pinned version**. As verified as a
 *   managed copy by version, and it saves the download; any other version on
 *   PATH is ignored for spawned sessions.
 */
export type EngineBinarySource = 'configured' | 'path' | 'managed' | 'path-pinned'

/** What the engine is doing right now. */
/**
 * Whether this machine has a usable `opencode`, and where it came from.
 *
 * All that is left of "the engine" as state the UI shows. Before phase 3 of the
 * agent runtime plan this was an `EngineState` about a **server** — stopped,
 * installing, starting, running, failed, with a pid — because one
 * `opencode serve` sat behind every folder agent. The ACP driver starts a child
 * per agent and reaps it when it goes idle, so there is nothing for a user to
 * start and nothing whose being up or down they can act on.
 *
 * What survives is the question that outlives every turn: is there a binary,
 * where is it from, and if there is not, why. `resolving` is worth a state of
 * its own because the answer can involve downloading and verifying 46 MB, and
 * `failed` because a path the user typed in Settings is a thing only they can
 * fix.
 *
 * No `baseUrl`, no password, no pid — deliberately, as before: nothing here is
 * a handle a renderer could act on.
 */
export type EngineBinaryState =
  /** Nobody has looked yet. The first turn, or Settings' *Check again*, looks. */
  | { state: 'unresolved'; assetBytes?: number }
  /**
   * Looking now — which may be a download, once, of about a minute.
   *
   * `received` / `total` are present only while bytes are actually arriving and
   * only for a resolution that reports them (the managed Codex CLI, at ~90 MB).
   * `total` is null when the server declared no length. Absent means "looking",
   * not "0%": a configured path resolves without downloading anything.
   *
   * `assetBytes`, here and on `unresolved`: the exact byte length of **this
   * platform's** pinned asset, when its pin row records one — what "about N MB"
   * is said from before any byte has arrived. It differs by platform (Claude
   * Code is 215 MB on darwin-arm64 and 232 MB on linux-x64), so it comes from
   * main, which knows the host, and is absent for a tool with no recorded size.
   */
  | { state: 'resolving'; received?: number; total?: number | null; assetBytes?: number }
  | {
      state: 'ready'
      /** Absolute path — shown in Settings, never fetched. */
      path: string
      source: EngineBinarySource
      /** `opencode --version`, or null when the probe failed but the file runs. */
      version: string | null
    }
  /**
   * One sentence explaining it. Never carries a secret.
   *
   * `pathError`, when present, is the same failure worded for the runtime's own
   * Path field in Settings → Local Development — without the redirect to that
   * tab that `error` carries for every other surface.
   */
  | { state: 'failed'; error: string; pathError?: string }

/** Main → renderer push whenever {@link EngineBinaryState} changes. */
export const ENGINE_BINARY_CHANNEL = 'engine:binary-state'

/**
 * Main → renderer push for the **managed Codex CLI**'s state. The same
 * {@link EngineBinaryState} shape as the OpenCode binary, on its own channel so
 * neither row can be written with the other's state.
 */
export const CODEX_BINARY_CHANNEL = 'engine:codex-binary-state'

/** The same, for the **managed Claude Code CLI**. */
export const CLAUDE_BINARY_CHANNEL = 'engine:claude-binary-state'

/** The same, for the **managed Antigravity ACP server**. */
export const ANTIGRAVITY_BINARY_CHANNEL = 'engine:antigravity-binary-state'

/**
 * The pinned engine version this build downloads when it must manage one.
 * Read from the pin manifest, which is the only place the number lives.
 */
export const PINNED_ENGINE_VERSION: string = RUNTIME_PINS.opencode.cli

/**
 * The major version an `opencode --version` line names, or null when the line
 * names none. 2.x prints `opencode v2.0.27`; 1.x printed the bare `1.19.0`.
 * The one place that reads the line's shape.
 */
export function opencodeMajorVersion(probed: string | null): number | null {
  const major = probed ? /^(?:opencode\s+)?v?(\d+)\./i.exec(probed.trim())?.[1] : undefined
  return major === undefined ? null : Number(major)
}

/**
 * The version an `opencode --version` line names, for a label that already
 * says "opencode": `opencode v2.0.27` → `v2.0.27`. Any other line is kept as
 * it is (trimmed).
 */
export function opencodeVersionLabel(probed: string): string {
  return probed.trim().replace(/^opencode\s+/i, '')
}

/** The Codex CLI version every Cinna-spawned Codex session runs on. */
export const PINNED_CODEX_VERSION: string = RUNTIME_PINS.codex.cli

/** The Claude Code version every Cinna-spawned Claude session runs on. */
export const PINNED_CLAUDE_VERSION: string = RUNTIME_PINS.claude.cli

/**
 * The Antigravity ACP server version every Cinna-spawned Antigravity session
 * runs on. The server is never asked for its version, so this is never compared
 * with what the binary says — the verified managed install *is* this version.
 */
export const PINNED_ANTIGRAVITY_VERSION: string = RUNTIME_PINS.antigravity.cli

/**
 * What actually runs an agent's turn.
 *
 * - `opencode` — the desktop-managed `opencode serve` process. The default, and
 *   the only engine that existed before this axis; every agent that names no
 *   engine is one.
 * - `claude` and `codex` — ACP adapters driving the user's installed CLI and
 *   its own login. Neither uses a credential configured in this desktop.
 * - `antigravity` — Google Antigravity's own ACP server, on the user's Google
 *   login. Never chosen automatically: only a setting or a manifest names it.
 */
export type AgentEngine = 'opencode' | 'claude' | 'codex' | 'antigravity'

/** The engine an agent that names none runs on. */
export const DEFAULT_AGENT_ENGINE: AgentEngine = 'opencode'

/** Whether a value off a manifest is an engine this build knows. */
export function isAgentEngine(value: unknown): value is AgentEngine {
  return value === 'opencode' || value === 'claude' || value === 'codex' || value === 'antigravity'
}

/**
 * **This machine's Default runtime**, out of the setting and what is installed.
 *
 * The setting is written **once**, on the first launch that can answer it
 * (`defaultEngineService.lockIfUnset`), and the empty value means only "not
 * decided yet". So this function has two callers with two different jobs: the
 * lock, which passes `''` to ask *what should this machine get*, and every
 * ordinary read, which passes the stored value and gets it back.
 *
 * `claudeAvailable` is passed in rather than looked up, because the two sides
 * learn it differently — the main process from `toolDetectionService`, the
 * renderer from the main process — and this function must give the same answer
 * on both. It is the same rule every other resolution in this area follows: one
 * function, called twice, so a panel cannot predict a runtime the engine will
 * not build.
 *
 * The order is Claude, Codex, Antigravity, then OpenCode. Antigravity counts
 * like the other two: an installed one is a login this machine's owner set up.
 *
 * **The fallback is the OpenCode runner**, never "nothing": that runner is the
 * one this app installs for itself, so it is the only choice that is true on a
 * machine with no developer tooling at all. What it spends is the credential
 * named beside the picker.
 */
export function resolveDefaultEngine(
  setting: string,
  claudeAvailable: boolean,
  codexAvailable = false,
  antigravityAvailable = false
): AgentEngine {
  const pinned = setting.trim()
  if (isAgentEngine(pinned)) return pinned
  if (claudeAvailable) return 'claude'
  if (codexAvailable) return 'codex'
  return antigravityAvailable ? 'antigravity' : DEFAULT_AGENT_ENGINE
}

/**
 * The engine a folder agent runs on: what its manifest names, else what its
 * credential or model implies, else this machine's Default Runtime.
 *
 * `runtime.engine` is a *preference* (contract decision: fallback to OpenCode).
 * Absent or blank, the machine default applies. Named but not one this build
 * recognises, the agent runs on **OpenCode** — never on the user's default,
 * which could be a subscription the folder never asked for, and never refused,
 * which would brick a folder a newer tool wrote.
 */
export function effectiveEngine(
  runtime: { engine?: unknown; credential?: unknown; model?: unknown } | null | undefined,
  defaultEngine: AgentEngine
): AgentEngine {
  const declared = typeof runtime?.engine === 'string' ? runtime.engine.trim() : ''
  if (isAgentEngine(declared)) return declared
  if (declared !== '') return DEFAULT_AGENT_ENGINE
  const credential = typeof runtime?.credential === 'string' ? runtime.credential.trim() : ''
  const model = typeof runtime?.model === 'string' ? runtime.model.trim() : ''
  if (credential !== '' || model !== '') return DEFAULT_AGENT_ENGINE
  return defaultEngine
}

/**
 * What the renderer is told about the Default Runtime.
 *
 * Resolved in the **main process** and sent whole, rather than derived on each
 * side from the setting plus the detected tools. The renderer has both of those
 * facts and could do the sum — and that is exactly the arrangement that put a
 * label and an engine out of step in this area twice before. It also lands as
 * one value: a panel that derived it would render `AI credentials` for the
 * fraction of a second detection is in flight and then swap the picker under
 * the pointer (ux_rules rule 1), where one `undefined` is simply *not known
 * yet*.
 */
export interface DefaultEngineDto {
  /**
   * What an agent that names no engine of its own runs on.
   *
   * One field, deliberately. The picker in Settings needs a second fact —
   * whether each runtime is *installed* — and reads it from the detected-tools
   * list it already has, which is the same list this was derived from. A second
   * copy here would be one more thing for the two to disagree about, and this
   * type exists precisely so that "which engine" has exactly one answer.
   */
  engine: AgentEngine
}

/**
 * Who answers a Claude agent's permission asks before the desktop does.
 *
 * - `auto` — the CLI's own classifier, the same one a terminal `claude` runs
 *   in auto mode. It approves what it judges routine for what the user asked
 *   and the desktop is consulted only for what it will not approve. Watched
 *   against the binary (`claude_contract.md` §10): over seven probes, including
 *   a force push and a global git config rewrite, it approved everything and
 *   the desktop's callback never fired — so on this setting the permission
 *   block is a backstop, not a gate.
 * - `ask` — the SDK's `default` mode: every command, edit, write and fetch
 *   reaches the desktop, and a standing grant or the permission block answers
 *   it. Read-only tools never ask on either setting.
 *
 * Not the SDK's `PermissionMode`, on purpose. That type has six members and
 * two of them — `bypassPermissions` and `dontAsk` — would remove the desktop
 * from the decision entirely; this pair is the whole choice the desktop
 * offers, and the runner maps it onto the SDK's vocabulary in one place.
 */
export type ClaudeApproval = 'auto' | 'ask'

/**
 * What a Claude agent that has not been told otherwise runs on.
 *
 * `auto`, because the alternative asked for every command the agent ran —
 * including the `ls` and `git status` a terminal `claude` runs without a
 * word — and a user who had never seen those prompts in the terminal read
 * the desktop as broken.
 */
export const DEFAULT_CLAUDE_APPROVAL: ClaudeApproval = 'auto'

/** Whether a value off disk or the wire is an approval setting this build knows. */
export function isClaudeApproval(value: unknown): value is ClaudeApproval {
  return value === 'auto' || value === 'ask'
}

/**
 * Work Complexity → the model alias the Claude engine asks for.
 *
 * A small table, deliberately **not** `modelFamilies.ts`. That module classifies
 * a live catalogue against a credential's `listModels()`, and on this path there
 * is no credential and no catalogue: a plan serves what the plan serves,
 * addressed by alias. Resolving a tier through a classifier with nothing to
 * classify would produce `null` for every agent.
 *
 * The Medium floor still applies in spirit — an agent that names no tier runs on
 * `sonnet`.
 */
export const CLAUDE_TIER_ALIAS: Readonly<Record<WorkComplexity, string>> = {
  simple: 'haiku',
  medium: 'sonnet',
  complex: 'opus'
}

/** The alias the Claude engine runs a tier on; `sonnet` when none is named. */
export function claudeModelForComplexity(complexity: WorkComplexity | null): string {
  return complexity ? CLAUDE_TIER_ALIAS[complexity] : CLAUDE_TIER_ALIAS.medium
}

/**
 * The Antigravity model a work complexity names: the login's model at the
 * matching thinking level (`-low` / `-medium` / `-high`, never `-xhigh`).
 * `complex` is the server's own default (`gemini-4-hydrogen-high`). Null (no
 * tier) is null: the server's default then stands, unset, as Codex's does. A
 * model named on the agent wins over this, as it does for every engine.
 *
 * **Checked against the last real-login listing.** Google retires models
 * under a login without a server update (3.6 Flash in 2026-10, 3.8 Flash by
 * 2026-12, when the login offered Gemini 4 Hydrogen alone);
 * `antigravityLoginModels.test.ts` fails when an id here is not in
 * `contracts/snapshots/antigravity-login-models.json`, which
 * `make antigravity-models` rewrites (promptless, nothing billed). A tier whose
 * id a session no longer offers still runs at its thinking level on the
 * session's own model (`acpDriver.ts` `applySetup`).
 */
export const ANTIGRAVITY_TIER_MODEL: Readonly<Record<WorkComplexity, string>> = Object.freeze({
  simple: 'gemini-4-hydrogen-low',
  medium: 'gemini-4-hydrogen-medium',
  complex: 'gemini-4-hydrogen-high'
})

/**
 * The same tiers for an Antigravity signed in with a Gemini API key, the only
 * sign-in a vault has: its list has no Hydrogen (2026-12-07). `complex` is that
 * server's default. Checked against `snapshots/antigravity-api-key-models.json`
 * (`make antigravity-models AUTH=api-key`).
 */
export const ANTIGRAVITY_API_KEY_TIER_MODEL: Readonly<Record<WorkComplexity, string>> = Object.freeze({
  simple: 'gemini-3.8-flash-low',
  medium: 'gemini-3.8-flash-medium',
  complex: 'gemini-3.8-flash-high'
})

/**
 * `gemini-4-hydrogen-high` → `Gemini 4 Hydrogen (high)`: a Gemini id with a
 * thinking level, as a person would say it. Anything else stays its id.
 */
export function antigravityModelName(id: string): string {
  const match = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)-(low|medium|high)$/.exec(id)
  if (!match) return id
  const [, version, family, level] = match
  return `Gemini ${version} ${family[0].toUpperCase()}${family.slice(1)} (${level})`
}

export function antigravityModelForComplexity(complexity: WorkComplexity | null): string | null {
  return complexity ? ANTIGRAVITY_TIER_MODEL[complexity] : null
}

/** Login readiness from the user's Codex CLI; no credentials cross IPC. */
export interface CodexAuthStatus {
  state: 'logged_in' | 'logged_out' | 'unknown'
  /** How a logged-in CLI is authenticated, when its status line says. Never the key itself. */
  method?: 'chatgpt' | 'api_key'
}

/**
 * Login readiness of the user's Antigravity home (`~/.gemini`, or the
 * `GEMINI_HOME` the child environment names): its `auth.type` and whether the
 * Google token exists. Never the token itself.
 */
export interface AntigravityAuthStatus {
  state: 'logged_in' | 'logged_out' | 'unknown'
}

/**
 * An engine whose vendor login Cinna can run for the user: the same binary and
 * child environment the turns use, so the login it leaves is the one every
 * turn and every `auth status` probe sees (the login follows `HOME`).
 * Antigravity's login is an ACP `authenticate` on its own server, not a CLI.
 */
export type EngineLoginId = 'claude' | 'codex' | 'antigravity'

export function isEngineLoginId(value: unknown): value is EngineLoginId {
  return value === 'claude' || value === 'codex' || value === 'antigravity'
}

/**
 * How one in-app login ended. Returned as data, never thrown: an error's code
 * does not survive IPC here.
 *
 * `logged_in` is decided by asking the binary afterwards, not by the exit code.
 * `command` is the absolute, shell-quoted command the user can run in a
 * terminal instead — null when the binary itself could not be resolved, in
 * which case `reason` says why, and always null for Antigravity, whose login
 * has no terminal form.
 */
export interface EngineLoginResult {
  outcome: 'logged_in' | 'cancelled' | 'timeout' | 'failed'
  command: string | null
  reason?: string
}

/**
 * Where a running login is: `preparing` while its binary resolves (or the
 * pinned copy downloads) and its environment is built, `waiting` once the CLI
 * runs and waits on the browser sign-in.
 */
export type EngineLoginPhase = 'preparing' | 'waiting'

/** Which engine logins the main process is running right now, and in which phase; null when none. */
export type EngineLoginRunning = Record<EngineLoginId, EngineLoginPhase | null>

/**
 * Where a **runtime setup** is — the chain a runtime card (or the agent page's
 * Runs-on pick) starts in main: `installing` while the pinned binary is fetched,
 * `checking` while the login probe is asked again, `signing_in` while the
 * engine's own in-app login runs.
 */
export type RuntimeSetupPhase = 'installing' | 'checking' | 'signing_in'

/** Which engines have a setup running now, and in which phase; null when none. */
export type RuntimeSetupRunning = Record<EngineLoginId, RuntimeSetupPhase | null>

/**
 * How one runtime setup ended. Data, never thrown.
 *
 * - `ready` — installed and signed in.
 * - `needs_install` — the binary is not on disk and the caller did not ask to install it; nothing was downloaded.
 * - `install_failed` — the install (or a configured path) did not resolve; `reason` is the sentence.
 * - `login_failed` — the in-app login ran and ended `timeout` or `failed` (never `cancelled`).
 * - `auth_unknown` — the probe could not say; no login is started on a guess (unless the user's Log in forced one).
 * - `cancelled` — cancelled: before the login started, or the login itself was cancelled.
 */
export type RuntimeSetupResult =
  | { outcome: 'ready' }
  | { outcome: 'needs_install' }
  | { outcome: 'install_failed'; reason: string }
  | { outcome: 'login_failed'; login: EngineLoginResult }
  | { outcome: 'auth_unknown' }
  | { outcome: 'cancelled' }

/**
 * Main → renderer push on every setup phase change: what is running now, and
 * — when one just ended — which engine and how, so every surface can refetch
 * that engine's login, the login-running query and the agent list.
 */
export interface RuntimeSetupEvent {
  running: RuntimeSetupRunning
  ended?: { engine: EngineLoginId; result: RuntimeSetupResult }
}

export const RUNTIME_SETUP_CHANNEL = 'engine:runtime-setup-state'

/**
 * An engine's login was found gone (a refused request, a rejected verify), its
 * probe already answering `logged_out`. Payload {@link EngineLoginChangedPayload}:
 * every surface that shows that login or a runtime's availability re-reads.
 */
export const ENGINE_LOGIN_CHANGED_CHANNEL = 'engine:login-changed'
export interface EngineLoginChangedPayload { engine: EngineLoginId }

/** The product name each login engine is shown under. */
export const ENGINE_LOGIN_NAMES: Record<EngineLoginId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity'
}

/**
 * The one sentence every surface opens a failed in-app login with — the agent
 * panel, the composer and the build page say the same thing. Null for a login
 * that worked, and for one the user cancelled (they know).
 */
export function loginFailureLead(result: EngineLoginResult | null): string | null {
  if (!result || result.outcome === 'logged_in' || result.outcome === 'cancelled') return null
  if (result.outcome === 'timeout') return 'Sign-in timed out.'
  return result.reason ? `Sign-in didn't finish: ${result.reason}` : "Sign-in didn't finish."
}

/** What a surface says while a login runs, by phase. */
export function loginPendingText(engine: EngineLoginId, phase: EngineLoginPhase | null): string {
  return phase === 'preparing' ? `Getting ${ENGINE_LOGIN_NAMES[engine]} ready…` : 'Waiting for sign-in in your browser…'
}

/** Codex keeps its configured model; complexity controls reasoning effort. */
export function codexEffortForComplexity(complexity: WorkComplexity | null): string {
  return complexity === 'simple' ? 'low' : complexity === 'complex' ? 'high' : 'medium'
}

/**
 * A runtime's declared reasoning effort (`runtime.effort`), only beside a
 * declared model — an effort is the effort *of* a model, so one written alone
 * (by hand, or by another tool) is ignored here as the validator says it is.
 */
export function declaredEffort(runtime: { model?: unknown; effort?: unknown } | null | undefined): string | null {
  const model = typeof runtime?.model === 'string' ? runtime.model.trim() : ''
  const effort = typeof runtime?.effort === 'string' ? runtime.effort.trim() : ''
  return model !== '' && effort !== '' ? effort : null
}

/** The effort a Codex turn runs at: the declared one beside a model, else the tier's. */
export function codexEffortForRuntime(runtime: { model?: unknown; effort?: unknown; complexity?: unknown } | null | undefined): string {
  const complexity = runtime?.complexity
  return declaredEffort(runtime) ??
    codexEffortForComplexity(complexity === 'simple' || complexity === 'medium' || complexity === 'complex' ? complexity : null)
}

/**
 * Whether the user's own `claude` install is logged in.
 *
 * `unknown` is a first-class answer, not a synonym for "no". The panel already
 * makes the same distinction for detection — "we have not asked yet" and "the
 * answer is no" are different states, and collapsing them is what put a red
 * alarm on every healthy first visit.
 */
export type ClaudeAuthState = 'logged_in' | 'logged_out' | 'unknown'

/**
 * What `claude auth status` says, reduced to what a caller may see.
 *
 * **The account's organisation id and organisation name are in that response and
 * are not in this type.** They are never lifted out of the CLI's JSON at all, so
 * they cannot reach a log line, this process boundary, or a screenshot — a field
 * that is never read cannot leak from a debug line somebody adds later, which is
 * a stronger defence than a rule about logging.
 *
 * The **email** and the plan do cross, because they are the answer to the
 * question the "Runs with" panel exists to ask: *which account pays for this?*
 * A tier alone says a subscription is paying and not which one, and a machine
 * with more than one Claude login is exactly where that matters. It is the
 * user's own account shown to the user on their own machine — no credential
 * crosses, and Invariant 4 is about keys.
 *
 * It stays out of the logs regardless. `claudeAuth.ts` logs states, methods and
 * durations, never the account.
 */
export interface ClaudeAuthStatus {
  state: ClaudeAuthState
  /**
   * How that install authenticates, as the CLI words it — `claude.ai` for a
   * subscription login, `none` when logged out. Passed through, never mapped:
   * this app does not own the value set.
   */
  authMethod: string | null
  /**
   * The plan, when the CLI reports one (`max`, `pro`, …). Null otherwise, and
   * **never inferred** — a subscription this app asserts because it stripped an
   * environment variable is a claim about an environment it does not fully
   * control.
   */
  subscriptionType: string | null
  /**
   * The account that will pay, as the CLI reports it. Null when it names none —
   * a logged-out install has no `email` field at all, and one authenticated some
   * other way may not either.
   */
  email: string | null
}

/** Which of the two resolution steps produced a runtime. */
export type RuntimeSource =
  /** The manifest's own `runtime` block. */
  | 'manifest'
  /** The Default runtime, derived from the user's default chat mode. */
  | 'default'
  /** Neither — there is nothing to run on. {@link ResolvedRuntime.reason} says so. */
  | 'none'

/**
 * A resolved runtime: which engine, which credential, which model.
 *
 * The manifest stores a credential **reference** (`credentialRef`) and a model
 * id; `credentialId` is that reference resolved against the credentials this
 * machine actually has, and is null when it resolves to nothing.
 *
 * `engine` is a field here and **not** a synthetic credential row, which is the
 * tempting alternative — one list, one uniform consumer. It is rejected because
 * `isCredentialUsable`, `findCredentialByReference`, `collectEngineProviders`
 * and every skip reason are written about a row with a key, an `enabled` flag
 * and a catalogue behind it. A synthetic row satisfies none of those and would
 * lie to each differently — worst at "the user switched this credential off",
 * which has no meaning for an engine that bills nobody's key.
 *
 * `engine` and {@link RuntimeSource} answer different questions: *which* engine,
 * and *where the choice came from*.
 */
export interface ResolvedRuntime {
  source: RuntimeSource
  /**
   * The launcher resolved from this folder's authoring configuration. Always `opencode` unless the manifest
   * says otherwise, so an agent written before the axis existed is unchanged.
   */
  launcher: AgentEngine
  /** Verbatim from the manifest, when it declares one. Never a key. */
  credentialRef: string | null
  /** The provider row the reference resolved to. */
  credentialId: string | null
  credentialName: string | null
  credentialType: string | null
  modelId: string | null
  /**
   * How {@link modelId} was arrived at — a manifest model, a Work Complexity
   * tier resolved against the credential's catalogue, the Default runtime, or the
   * Medium floor. Separate from {@link reason} on purpose: a substitution is not
   * a failure, and folding it into the failure sentence would make every caller
   * that tests `reason !== null` treat a working agent as a broken one.
   */
  modelSource: ModelOrigin
  /**
   * For `modelSource === 'substituted'`: the model the manifest still names,
   * which the credential no longer lists. The manifest is never rewritten from
   * this — the substitution is reported, so the file keeps saying what the user
   * wrote.
   */
  replacedModelId: string | null
  /** One sentence when this runtime cannot run. Null when it can. */
  reason: string | null
}

/**
 * `LocalAgentRuntimeInput.engine`'s "leave the file's engine as it is" value.
 * Not an engine name (`isAgentEngine` rejects it), so it cannot be confused
 * with a choice.
 */
export const KEEP_ENGINE = 'keep' as const

/**
 * The Runs-on choice the app records for a kit agent, beside its other
 * per-machine state in `app-data/desktop.json` (`runsOn`).
 *
 * **The app decides what a session starts on, not the file.** A stored choice
 * outranks the manifest's `runtime` block for the engine and the credential;
 * complexity and model stay the file's. No choice recorded (null, or no key at
 * all) means "follow the file", which is what every agent did before this.
 *
 * - `default` — this machine's Default runtime, whatever it is now: changing
 *   the default moves the agent.
 * - `engine` — that engine. `opencode` is OpenCode on its fallback credential.
 * - `credential` — OpenCode on the credential of that **name** (what the file
 *   would carry; the key never leaves main).
 */
export type RunsOnChoice =
  | { kind: 'default' }
  | { kind: 'engine'; engine: AgentEngine }
  | { kind: 'credential'; name: string }

/** Longest credential name a stored choice may carry; the manifest's own ceiling. */
const MAX_RUNS_ON_CREDENTIAL = 200

/**
 * Whatever is on disk (or arrived over IPC), as a {@link RunsOnChoice}, or null.
 *
 * Total, like every desktop-state read: a value another build wrote, a hand
 * edit or an engine this build does not know reads as **no choice** — follow
 * the file — never as some other choice by accident.
 */
export function coerceRunsOnChoice(raw: unknown): RunsOnChoice | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (value.kind === 'default') return { kind: 'default' }
  if (value.kind === 'engine') {
    const engine = typeof value.engine === 'string' ? value.engine.trim() : ''
    return isAgentEngine(engine) ? { kind: 'engine', engine } : null
  }
  if (value.kind === 'credential') {
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    return name !== '' && name.length <= MAX_RUNS_ON_CREDENTIAL ? { kind: 'credential', name } : null
  }
  return null
}

/**
 * What the user picked in the Runtime card, on its way to the manifest.
 *
 * Both nullable: clearing them removes the `runtime` block and the agent falls
 * back to the Default runtime. Neither may ever hold a key — `runtimeService`
 * rejects a value that looks like one rather than trusting the caller, because
 * this is a renderer-supplied string that lands in a file the user may commit.
 */
export interface LocalAgentRuntimeInput {
  /**
   * Which engine to run on: an engine replaces what the file names, `null`
   * removes it (clearing every field removes the `runtime` block), and
   * {@link KEEP_ENGINE} leaves the file's value exactly as it is.
   *
   * **"Keep" is its own value, not `null` and not an absent key.** Every save
   * that is not an engine pick — a model, a tier, a credential — must leave the
   * engine alone, including one this build does not recognise (`gemini` from a
   * newer tool): the renderer cannot write such a value back, because it is not
   * an `AgentEngine`, and treating it as `null` erased the user's preference
   * from a file they commit. An absent key also keeps (main treats `undefined`
   * as keep), but the field stays required so every caller says which it
   * means, and the explicit string survives any serialisation on the way.
   *
   * `claude` and {@link credential} are refused together — see
   * `runtimeService.validate`. They are not mutually meaningful: there is no
   * credential on the Claude path, and a manifest carrying one would make the
   * Runs-with panel name a key that pays for nothing.
   */
  engine: AgentEngine | null | typeof KEEP_ENGINE
  /** A credential **name** — what the manifest carries, so it travels. */
  credential: string | null
  /** A concrete model id — the Advanced picker's answer. */
  modelId: string | null
  /**
   * A Work Complexity tier — the plain picker's answer, and the portable one.
   * Mutually exclusive with {@link modelId}: `runtimeService` refuses both at
   * once rather than inventing a precedence nobody would remember.
   */
  complexity: WorkComplexity | null
  /**
   * The reasoning effort to run {@link modelId} at — a value the runtime's own
   * catalogue offers (Claude's `effort`, Codex's `reasoning_effort`). Meaningful
   * only beside a model, so it is written only with one; absent or null leaves
   * the runtime's default. Ignored by Antigravity and OpenCode.
   */
  effort?: string | null
  /**
   * Set by a **Runs-on pick** only (kit agents): the choice main records in the
   * agent's desktop state in the same call, after the manifest write lands.
   * Complexity, model and effort edits leave it out and so never touch the
   * stored choice. Ignored for a bare agent, whose runtime already lives in
   * its desktop state.
   */
  runsOn?: RunsOnChoice
}
