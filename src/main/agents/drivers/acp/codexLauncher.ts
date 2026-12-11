import { createHash } from 'node:crypto'
import type { AgentReadiness } from '../../../../shared/agentDrivers'
import type { ClaudeApproval, CodexAuthStatus } from '../../../../shared/engine'
import type { ReadinessOptions } from '../driver'
import type { AcpLaunchContext, AcpLauncher } from './acpLaunchers'
import { ACP_PROTOCOL_VERSION, type AcpRuntimeMode } from './types'
import { airClientMeta } from './acpActivity'
import { codexTelemetryAuth } from './acpTelemetry'
import { createLogger } from '../../../logger/logger'
import { isAcpAuthRefusal } from './acpAuthRefusal'

const logger = createLogger('codex-launcher')

/**
 * Only ever a **failed install** now. Cinna downloads and verifies its own
 * pinned Codex CLI, so "not installed" stopped being a thing the user does
 * something about in a terminal: the CLI is either here, on its way (the turn
 * waits for it), or could not be fetched — and only the last one refuses.
 */
export const CODEX_NOT_INSTALLED = 'Codex could not be installed. Try again in Settings → Agents → Runtime.'
/**
 * The remedy is Cinna's own **Log in** (`codex login` on the binary the turns
 * use, which is usually Cinna's managed copy and not on PATH) — offered above
 * the message box and on the "Runs with" panel alike, so both read as one
 * instruction.
 */
export const CODEX_NOT_LOGGED_IN = "Codex is not logged in. Choose Log in above the message box or on the agent's Settings tab."
/**
 * A request refused while Codex runs on an **API-key login**: the key is the
 * problem, and a ChatGPT Log in is not the fix — so the login is not marked
 * rejected. `CLAUDE_API_TOKEN_REFUSED`'s twin.
 */
export const CODEX_API_KEY_REFUSED = 'Codex refused the API key. Check the key Codex is signed in with.'

/**
 * What is known about the Codex binary **without downloading anything**.
 *
 * - `ready` — the explicit Settings path or the managed pinned copy is on disk.
 * - `pending` — nobody has fetched it yet, or a fetch is running. Not a
 *   refusal: the turn that needs it resolves it, exactly as OpenCode's does.
 * - `failed` — the last attempt could not get one; `error` is its sentence.
 */
export type CodexBinaryKnown =
  | { state: 'ready' }
  | { state: 'pending' }
  | { state: 'failed'; error: string }

/**
 * {@link CodexLauncherDeps.binaryKnown} over the binary service, kept apart from
 * the wiring so its one promise is testable: **it never waits for a download.**
 *
 * *Check again* on a failed install is the user asking for another try, so
 * `fresh` starts one — and reports `pending` at once. Awaiting it put a ~90 MB
 * fetch with a ten-minute ceiling inside a readiness check that the agent card
 * and the build composer call while the user looks at them; its progress is
 * pushed to the UI by the service, which is where a wait that long belongs.
 */
export async function codexBinaryKnownFrom(deps: {
  state(): { state: 'unresolved' | 'resolving' | 'ready' } | { state: 'failed'; error: string }
  /** Starts a new resolution. Its promise is deliberately not awaited here. */
  refresh(): Promise<unknown>
  /** What would run without downloading — the binary service's memoised `peek`. */
  known(): Promise<string | null>
}, options?: ReadinessOptions): Promise<CodexBinaryKnown> {
  const state = deps.state()
  if (state.state === 'failed') {
    if (!options?.fresh) return { state: 'failed', error: state.error }
    void deps.refresh().catch(() => undefined)
    return { state: 'pending' }
  }
  if (state.state === 'ready') return { state: 'ready' }
  // Unresolved in this run is not "absent": a copy installed by an earlier
  // run is on disk, and saying so costs one stat.
  return (await deps.known()) ? { state: 'ready' } : { state: 'pending' }
}

export interface CodexLauncherDeps {
  /**
   * The binary this session runs on: the explicit path from Settings
   * (unpinned), else the managed pinned copy — **downloading and verifying it
   * if this machine has none**. Never the user's PATH copy. A failure is
   * returned as its user-facing sentence rather than thrown, because the
   * launcher's catch-all below deliberately discards thrown messages.
   */
  binary(): Promise<{ path: string } | { error: string }>
  /** What {@link binary} would answer without resolving anything, or null ({@link AcpLauncher.specKey}). */
  binaryResolved?(): Promise<{ path: string } | null>
  /** Free, and never starts a download. `fresh` retries a failed install. */
  binaryKnown(options?: ReadinessOptions): Promise<CodexBinaryKnown>
  auth(options?: ReadinessOptions): Promise<CodexAuthStatus>
  /**
   * A request was refused for authentication: the saved login is dead whatever
   * `codex login status` reads locally. Marks the login rejected
   * (`CodexAuthProbe.markRejected`) so readiness asks for a Log in. Must not throw.
   */
  authLost?(): void
  /**
   * Whether the saved login is an API key (`CodexAuthProbe.loginMethod`),
   * synchronously, for {@link AcpLauncher.authError}: a refused key is
   * neither marked nor described as a login. Absent: a ChatGPT login. Must not throw.
   */
  apiKeyLogin?(): boolean
  adapterEntry(): string
  nodeRuntime(): { command: string; args: string[]; env: Record<string, string> }
  env(): Promise<Record<string, string>>
  /**
   * The system prompt for this turn, chosen by the folder's runtime mode: an
   * **isolated** folder's whole assembled document, or a **native** folder's
   * desktop context alone, because Codex reads that folder's `AGENTS.md`
   * itself. Read on every plan, so an edited folder takes effect on the next
   * turn. `readOnly`: starts no fetch of a missing pinned skill.
   */
  systemPrompt(userId: string, agentId: string, mode: AcpRuntimeMode, readOnly?: boolean): string
  settings(userId: string, agentId: string): {
    model: string | null; effort: string; approval: ClaudeApproval
    /**
     * Outbound network for the session's sandboxed commands. A folder agent
     * (kit or bare, both modes) and a build session set it: the agent's
     * scripts call live APIs and a build's `cinna` commands call Cinna Core,
     * and the `workspace-write` sandbox has the network off. Writes stay
     * confined to the workspace and approval stays as it is.
     */
    network?: boolean
    /**
     * Set only for a folder agent (kit or bare) on `ask`: the pinned skills'
     * folders and the kit and dashboards paths whose own-command rule settles
     * an escalated command without asking (`codexAutoApproval.ts`). The plan
     * carries it with the agent's folder; absent everywhere else.
     */
    autoApprove?: { scriptRoots: string[]; workshopKit?: string; dashboardsCheckScript?: string; dashboardsDesign?: string }
  }
}

/**
 * The `CODEX_CONFIG` entries for {@link CodexLauncherDeps.settings}'s
 * `network`: `sandbox_workspace_write.network_access`, which the pinned CLI
 * honours under the adapter's `workspace-write` mode
 * (`codex.sandbox.network-access`). Nothing when it is off, so every other
 * launch's config, and its pooled-process key, is what it was.
 */
export function codexSandboxConfig(network: boolean | undefined): { sandbox_workspace_write?: { network_access: true } } {
  return network ? { sandbox_workspace_write: { network_access: true } } : {}
}

/**
 * Every host launch's shell setting (`codex.launch.login-shell`). Commands run
 * as `zsh -c`, not Codex's default `zsh -lc`: a login shell sources
 * /etc/zprofile, whose `path_helper` moves the PATH entries we prepend
 * (`git-shim/`, `tool-shims/`) behind `/usr/bin`. On a Mac without the Command
 * Line Tools every `git` or `python3` a turn ran then reached the xcrun stub
 * and raised the install dialog. The environment we pass is already the
 * resolved login-shell one (`getShellEnv`), so nothing from `.zprofile` is lost.
 */
export const CODEX_SHELL_CONFIG = { allow_login_shell: false } as const

/** Pinned app-server adapter, always driving Cinna's managed (or explicitly configured) Codex executable. */
export function createCodexLauncher(deps: CodexLauncherDeps): AcpLauncher {
  const loggedOut = async (options?: ReadinessOptions): Promise<boolean> => {
    const auth = await deps.auth(options).catch(() => {
      logger.warn('Codex authentication readiness check failed')
      return null
    })
    return auth?.state === 'logged_out'
  }
  const readiness = async (options?: ReadinessOptions): Promise<AgentReadiness> => {
    const known = await deps.binaryKnown(options).catch((): CodexBinaryKnown => {
      logger.warn('Codex executable state could not be read')
      return { state: 'pending' }
    })
    // Only a *failed* install refuses. `pending` stays `ok` on purpose: a send
    // joins the install at the top of its turn, and a readiness that refused
    // while the CLI was merely on its way would block the one action that
    // fetches it. The resolver's own sentence rides along as the detail.
    if (known.state === 'failed') {
      return { state: 'not_installed', reason: CODEX_NOT_INSTALLED, detail: known.error }
    }
    return (await loggedOut(options))
      ? { state: 'not_logged_in', reason: CODEX_NOT_LOGGED_IN, login: 'codex' }
      : { state: 'ok', reason: null }
  }
  /** The process a launch starts and its key; `at` names the step, for the log of one that throws. */
  const processOf = async (ctx: AcpLaunchContext, folder: NonNullable<AcpLaunchContext['folder']>, path: string, at: (phase: string) => void, readOnly = false) => {
    at('readiness')
    if (await loggedOut()) return { error: CODEX_NOT_LOGGED_IN }
    let adapter: string
    try { adapter = deps.adapterEntry() } catch {
      logger.error('The Codex ACP adapter is missing from this installation', { agentId: ctx.agentId })
      return { error: 'The Codex adapter is missing from this installation. Reinstall Cinna Desktop.' }
    }
    at('settings')
    const settings = deps.settings(ctx.userId, ctx.agentId)
    // Ask for approval is `workspace-write`: edit the folder, ask before
    // writing outside it. codex-acp 2.0 made `read-only` a real read-only
    // sandbox; `workspace-write` is what `read-only` was before.
    const modeId = settings.approval === 'auto' ? 'agent' : 'workspace-write'
    at('instructions')
    const config = {
      // An isolated folder's whole assembled prompt; on the native branch
      // the desktop's context only, since Codex loads that folder's
      // `AGENTS.md` and the user's `~/.codex/config.toml` by itself,
      // exactly as it does for a terminal session there.
      developer_instructions: deps.systemPrompt(ctx.userId, ctx.agentId, folder.runtimeMode, ...(readOnly ? [true] : [])),
      ...(settings.model ? { model: settings.model } : {}),
      model_reasoning_effort: settings.effort,
      ...CODEX_SHELL_CONFIG,
      ...codexSandboxConfig(settings.network)
    }
    at('runtime')
    const runtime = deps.nodeRuntime()
    at('environment')
    const env = {
      ...await deps.env(), ...runtime.env,
      CODEX_PATH: path, CODEX_CONFIG: JSON.stringify(config), INITIAL_AGENT_MODE: modeId
    }
    // A changed prompt/model/effort must replace the pooled process, including on resume.
    const key = createHash('sha256').update(JSON.stringify([
      runtime.command, runtime.args, adapter, folder.path,
      Object.entries(env).sort(([a], [b]) => a.localeCompare(b))
    ])).digest('hex').slice(0, 32)
    return { settings, modeId, runtime, adapter, env, key }
  }
  return {
    id: 'codex', readiness,
    async specKey(ctx) {
      const binary = ctx.folder ? await deps.binaryResolved?.() : null
      if (!binary) return null
      try {
        const launch = await processOf(ctx, ctx.folder!, binary.path, () => {}, true)
        return launch.error === undefined ? launch.key : null
      } catch {
        return null
      }
    },
    authError(error) {
      if (!isAcpAuthRefusal(error)) return null
      let apiKey = false
      try { apiKey = deps.apiKeyLogin?.() ?? false } catch { /* a ChatGPT login */ }
      if (apiKey) return CODEX_API_KEY_REFUSED
      try { deps.authLost?.() } catch { /* the sentence still stands */ }
      return CODEX_NOT_LOGGED_IN
    },
    // A dead ChatGPT login is not refused over ACP: `session/new` fails with
    // `Internal error` after the CLI has dropped the login it could not
    // refresh (seen live on codex-cli 0.167.0, lane B4). The status command,
    // read fresh, is then the one thing that says so. No mark: the CLI's own
    // answer is already "not logged in" on every surface.
    async loginGoneAfter() {
      try {
        return (await loggedOut({ fresh: true })) ? CODEX_NOT_LOGGED_IN : null
      } catch {
        return null
      }
    },
    // Codex reports no login over ACP: the CLI's own status line says which.
    async telemetryAuth() {
      const auth = await deps.auth().catch(() => null)
      return auth ? codexTelemetryAuth(auth) : null
    },
    async plan(ctx) {
      if (!ctx.folder) return { error: 'This launcher requires a local agent folder.' }
      let phase = 'executable'
      try {
        // The binary first — this is the step that may download — and the login
        // after it, because the login is asked *of that binary*. A failure here
        // is not remembered: the next turn simply tries again.
        const binary = await deps.binary()
        if ('error' in binary) return { error: binary.error }
        const launch = await processOf(ctx, ctx.folder, binary.path, (at) => { phase = at })
        if (launch.error !== undefined) return { error: launch.error }
        const { settings, modeId, runtime, adapter, env, key } = launch
        return {
          spec: { command: runtime.command, args: [...runtime.args, adapter], env, cwd: ctx.folder.path, key },
          init: { protocolVersion: ACP_PROTOCOL_VERSION,
            // Background terminals only. Native subagent sessions would make
            // codex-acp swallow the spawn call, and nothing would link the
            // child to the chat; its subagents are read off the root session.
            clientCapabilities: { elicitation: { form: {} }, _meta: airClientMeta(['asyncTasks']) },
            clientInfo: { name: 'cinna-desktop', version: '1' } },
          session: { mcpServers: [] },
          requestedModel: settings.model || null,
          sessionToolsFixed: true,
          // Enforce on both new and loaded sessions, before any prompt. A
          // guided first build asks in Plan collaboration mode, the one where
          // `request_user_input` is usable (it is answered "unavailable in
          // Default mode" otherwise, `codex.question.unavailable-in-default-mode`).
          // `session/load` keeps the mode a session was left in
          // (`codex.session.load`), so once that chat's agent is built its
          // turns set Default again — every turn of that chat, so a `/plan`
          // typed there later lasts one message. A chat that was never guided
          // says nothing, and a user's own `/plan` lasts as Codex means it to. Never in the `key`:
          // the pooled process is shared by the agent's chats.
          setup: { modeId, ...(ctx.guidedBuild === undefined ? {} : { configOptions: [{ configId: 'collaboration_mode', value: ctx.guidedBuild ? 'plan' : 'default' }] }) },
          // Read Cinna-side per ask by the driver's permission gate, from this
          // turn's plan (rebuilt every turn, so a changed set of pinned skills
          // applies on the next one); it never reaches the process, so it stays
          // out of the `key`, as Antigravity's does. Under `auto` nothing is settled here.
          ...(settings.approval === 'ask' ? { asksConnectorTools: true as const } : {}),
          ...(settings.approval === 'ask' && settings.autoApprove
            ? { autoApprove: { folder: ctx.folder.path, scriptRoots: [...settings.autoApprove.scriptRoots],
              ...(settings.autoApprove.workshopKit ? { workshopKit: settings.autoApprove.workshopKit } : {}),
              ...(settings.autoApprove.dashboardsCheckScript ? { dashboardsCheckScript: settings.autoApprove.dashboardsCheckScript } : {}),
              ...(settings.autoApprove.dashboardsDesign ? { dashboardsDesign: settings.autoApprove.dashboardsDesign } : {}) } }
            : {})
        }
      } catch {
        // Errors from CLI/config readers can contain credentials or instructions.
        logger.warn('Codex could not be prepared', { agentId: ctx.agentId, phase })
        return { error: 'Codex could not be prepared. Check the agent folder and Codex CLI installation.' }
      }
    }
  }
}
