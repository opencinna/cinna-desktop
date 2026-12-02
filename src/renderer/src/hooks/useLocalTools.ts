import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  DetectedTool,
  LocalToolId,
  LocalToolKind,
  OpenInRequest,
  RuntimeToolId,
  ToolInstallPlan,
  ToolInstallProgress
} from '../../../shared/localTools'
import type { EngineBinaryState, EngineLoginId, EngineLoginPhase, EngineLoginResult } from '../../../shared/engine'
import type { AppSettingsSchema } from '../../../shared/appSettings'
import { ANTIGRAVITY_BINARY_KEY, CLAUDE_BINARY_KEY, CODEX_BINARY_KEY, DEFAULT_RUNTIME_KEY } from './useEngine'
import { APP_SETTINGS_KEY, useAppSettings, useSetAppSetting } from './useAppSettings'
import { launchableTools, resolveDefaultTool } from '../utils/localAgents'
import { unwrapIpcError } from '../utils/ipcError'

export const LOCAL_TOOLS_KEY = ['local-tools'] as const
/**
 * A sibling of {@link LOCAL_TOOLS_KEY}, not a child of it.
 *
 * `['local-tools', 'claude-auth']` would be matched by any
 * `invalidateQueries({ queryKey: ['local-tools'] })`. Nothing does that today,
 * but detection is `staleTime: Infinity` while this one spawns a process, so
 * the first person to add an invalidation for detection would silently start
 * re-spawning `claude` with it.
 */
export const CODEX_AUTH_KEY = ['codex-auth'] as const

/** The Antigravity login answer (`window.api.localTools.antigravityAuth`). */
export const ANTIGRAVITY_AUTH_KEY = ['antigravity-auth'] as const

export function useCodexAuth({ enabled = true, poll = true }: { enabled?: boolean; poll?: boolean } = {}) {
  return useQuery({
    queryKey: CODEX_AUTH_KEY,
    enabled,
    queryFn: () => window.api.localTools.codexAuth(),
    staleTime: 30_000,
    refetchOnWindowFocus: 'always',
    refetchInterval: (query) => poll && query.state.data?.state === 'logged_out' ? 10_000 : false
  })
}

/**
 * Whether the user's Antigravity home is signed in to Google — the
 * {@link useCodexAuth} twin. Main answers from the home's settings and the
 * token's presence (never the token), so it is cheap, and it polls on the same
 * terms: only while the answer is one the user is being asked to change.
 */
export function useAntigravityAuth({ enabled = true, poll = true }: { enabled?: boolean; poll?: boolean } = {}) {
  return useQuery({
    queryKey: ANTIGRAVITY_AUTH_KEY,
    enabled,
    queryFn: () => window.api.localTools.antigravityAuth(),
    staleTime: 30_000,
    refetchOnWindowFocus: 'always',
    refetchInterval: (query) => poll && query.state.data?.state === 'logged_out' ? 10_000 : false
  })
}

export const CLAUDE_AUTH_KEY = ['claude-auth'] as const

/**
 * The developer tools detected on this machine. Detection is cached in the
 * main process for the app's lifetime, so this query is cheap after the first
 * call — `staleTime: Infinity` keeps the renderer from re-asking on every mount
 * of the agent page. {@link useRefreshLocalTools} is the only invalidation.
 */
export function useLocalTools() {
  return useQuery({
    queryKey: LOCAL_TOOLS_KEY,
    queryFn: () => window.api.localTools.list(),
    staleTime: Infinity
  })
}

/**
 * Whether the user's own `claude` install is logged in.
 *
 * The sibling of {@link useLocalTools}, and deliberately **not** folded into
 * it: detection is one filesystem pass cached for the app's lifetime, while
 * this spawns a process and is cached behind a 30-second window, because it is
 * the answer that changes while the app is open — the user reads "log in with
 * `claude` in a terminal", goes and does it, and comes back.
 *
 * `staleTime` matches that window rather than `Infinity`. Undefined while it is
 * in flight, which the panel renders as *not knowing*, never as *no*.
 *
 * **It polls, but only while the answer is one the user is being asked to
 * change.** The in-app Log in refreshes it when it ends, but a user may still
 * log in from a terminal (the fallback command a failed sign-in shows), and
 * come back to a red alarm about a machine that is now fine — and nothing
 * re-asks while the agent page stays mounted. It clears only on a remount.
 *
 * Focus is the obvious trigger and **it does not work here**, which is worth
 * writing down because the option that looks like it does is a trap:
 * `refetchOnWindowFocus` is driven by `focusManager`, and
 * `@tanstack/query-core@5.99.0` (`focusManager.js`) registers exactly one
 * listener — `visibilitychange`. That fires when the page is hidden, occluded
 * or minimized; it does **not** fire when another application takes the
 * foreground over a still-visible Electron window, which is precisely the
 * ⌘-Tab-to-Terminal-and-back this exists for. Driven through the built app, the
 * line was unchanged after `blur/focus`, `hide/show` and `minimize/restore`
 * alike, with `document.visibilityState` never leaving `"visible"`.
 *
 * So the trigger is an interval, gated on the state that needs one. It is
 * `false` in every other state — no poll while logged in, none while the answer
 * is unknown, none before the first answer — so the cost exists only on a
 * machine displaying an alarm, and stops the moment the alarm is right to go.
 * One `claude auth status` is a bounded child process of about a quarter of a
 * second that runs no turn and bills nothing.
 *
 * `refetchOnWindowFocus: 'always'` is kept for the cases `visibilitychange`
 * genuinely does cover — minimize, occlude, switch Space — where it is a
 * faster answer than waiting out the interval. `'always'` and not `true`,
 * because `true` defers to `staleTime` and would hold the stale alarm for the
 * rest of the window.
 */
export const CLAUDE_AUTH_POLL_MS = 10_000

/*
 * `poll: false` (on all three login hooks) keeps this observer off the
 * interval while it still reads and focus-refetches the answer — for a surface
 * whose question another fact has already answered (`useWorkingRuntime`).
 * Another observer that polls still polls.
 */

export function useClaudeAuth({ enabled = true, poll = true }: { enabled?: boolean; poll?: boolean } = {}) {
  return useQuery({
    queryKey: CLAUDE_AUTH_KEY,
    enabled,
    queryFn: () => window.api.localTools.claudeAuth(),
    staleTime: 30_000,
    refetchOnWindowFocus: 'always',
    refetchInterval: (query) =>
      poll && query.state.data?.state === 'logged_out' ? CLAUDE_AUTH_POLL_MS : false
  })
}

export const ENGINE_LOGIN_RUNNING_KEY = ['engine-login-running'] as const

/** How often a surface mounted mid-login re-asks whether it has ended. */
export const ENGINE_LOGIN_RUNNING_POLL_MS = 2_000

/**
 * Which in-app logins main is running. Polled only while one is, so a surface
 * that mounted during a login (or outlived the one that started it) notices it
 * ending.
 */
export function useEngineLoginRunning(enabled = true) {
  return useQuery({
    queryKey: ENGINE_LOGIN_RUNNING_KEY,
    enabled,
    queryFn: () => window.api.localTools.engineLoginRunning(),
    // Polled while any login runs — which also carries it from `preparing`
    // (a download) to `waiting` (the browser) on every surface.
    refetchInterval: (query) =>
      query.state.data?.claude || query.state.data?.codex || query.state.data?.antigravity
        ? ENGINE_LOGIN_RUNNING_POLL_MS
        : false
  })
}

/** Each login's own auth answer — a table, not a branch on the engine id. */
export const ENGINE_AUTH_KEY: Record<EngineLoginId, readonly string[]> = {
  claude: CLAUDE_AUTH_KEY,
  codex: CODEX_AUTH_KEY,
  antigravity: ANTIGRAVITY_AUTH_KEY
}

/**
 * Each engine's managed binary, as the Settings rows read it — key and fetcher
 * both. An observer writes its options onto the shared query, so one that
 * observes without fetching still has to carry the real fetcher: a global
 * invalidate would otherwise run whatever it carried.
 */
const ENGINE_BINARY_QUERY: Record<
  EngineLoginId,
  { key: readonly string[]; fetch: () => Promise<EngineBinaryState> }
> = {
  claude: { key: CLAUDE_BINARY_KEY, fetch: () => window.api.engine.claudeBinary() },
  codex: { key: CODEX_BINARY_KEY, fetch: () => window.api.engine.codexBinary() },
  antigravity: { key: ANTIGRAVITY_BINARY_KEY, fetch: () => window.api.engine.antigravityBinary() }
}

/** Each engine's Path setting. */
const ENGINE_PATH_SETTING: Record<EngineLoginId, keyof AppSettingsSchema & `localAgents${string}Path`> = {
  claude: 'localAgentsClaudePath',
  codex: 'localAgentsCodexPath',
  antigravity: 'localAgentsAntigravityPath'
}

/**
 * The engine a login ended against: its Path setting and where its binary was
 * ready (`null`: known, not ready). `undefined` is "not known then", which
 * nothing later can be compared with.
 */
interface SettledEngine {
  path: string | undefined
  binary: string | null | undefined
  /** Latched: a failure hidden once is not shown again by a change back. */
  outdated: boolean
}

function pathSettingOf(settings: AppSettingsSchema | undefined, engine: EngineLoginId): string | undefined {
  return settings ? (settings[ENGINE_PATH_SETTING[engine]] ?? '').trim() : undefined
}

function readyPathOf(binary: EngineBinaryState | undefined): string | null | undefined {
  return binary ? (binary.state === 'ready' ? binary.path : null) : undefined
}

export interface EngineLoginControl {
  /** Start the login, or join the one main is already running for this engine. */
  start: () => void
  cancel: () => void
  /** A login for this engine is running — started here, or anywhere else. */
  pending: boolean
  /**
   * Where a pending login is — `preparing` (binary, maybe a download) or
   * `waiting` (the browser). Null when not pending; `preparing` until main has
   * said otherwise.
   */
  phase: EngineLoginPhase | null
  /** The last outcome here that was not `logged_in`; null otherwise. */
  failure: EngineLoginResult | null
  /** Forget `failure` — the surface's subject changed. */
  reset: () => void
}

/**
 * The in-app **Log in** for one CLI engine.
 *
 * **What happens when it ends is in the `useMutation` options**, not in a
 * `mutate` callback: a login takes minutes in a browser, the surface that
 * started it may well be gone by then, and a mutate-level callback is dropped
 * with it. The auth answers, the running flag and the agent list (whose
 * refusals re-ask readiness on every read) are all re-read.
 *
 * `null` is "no engine to log in to" — the hook is called unconditionally by a
 * surface that only sometimes offers the button; it then asks main nothing.
 */
export function useEngineLogin(engine: EngineLoginId | null): EngineLoginControl {
  const queryClient = useQueryClient()
  const running = useEngineLoginRunning(engine !== null)
  const settledEngine = useRef<SettledEngine | null>(null)
  const mutation = useMutation<EngineLoginResult, Error, void>({
    mutationKey: ['engine-login', engine],
    mutationFn: () => {
      if (!engine) return Promise.resolve({ outcome: 'failed', command: null, reason: 'Nothing to log in to.' })
      // **The login is asked for first, then the running flag.** Both are IPC
      // invokes, queued in order, so main has registered the login by the time
      // it answers the re-read — and every other surface's `pending` agrees.
      // (Invalidating from `start()` instead ran before this: TanStack awaits
      // `onMutate` before calling `mutationFn`.)
      const result = window.api.localTools.engineLogin(engine)
      void queryClient.invalidateQueries({ queryKey: ENGINE_LOGIN_RUNNING_KEY })
      return result
    },
    onSettled: () => {
      // Runs before the outcome is rendered, so the failure is never shown
      // against anything but the engine as it stood when the login ended.
      settledEngine.current = engine
        ? {
            path: pathSettingOf(queryClient.getQueryData<AppSettingsSchema>(APP_SETTINGS_KEY), engine),
            binary: readyPathOf(queryClient.getQueryData<EngineBinaryState>(ENGINE_BINARY_QUERY[engine].key)),
            outdated: false
          }
        : null
      if (engine) void queryClient.invalidateQueries({ queryKey: ENGINE_AUTH_KEY[engine] })
      void queryClient.invalidateQueries({ queryKey: ENGINE_LOGIN_RUNNING_KEY })
      void queryClient.invalidateQueries({ queryKey: ['agents'] })
      // A plain chat's composer reads the runtime mode's needs-login from the chat-mode list.
      void queryClient.invalidateQueries({ queryKey: ['chat-modes'] })
      // The build page's blocker is its own readiness read, not the agent list.
      void queryClient.invalidateQueries({ queryKey: ['local-development-context'] })
    }
  })
  const { mutate, reset } = mutation
  const runningPhase = engine !== null ? (running.data?.[engine] || null) : null
  const pending = mutation.isPending || runningPhase !== null
  /**
   * **A failure is forgotten once the engine it failed on is a different one**:
   * a new Path in Settings, or the binary ready at a path it was not at when
   * the login ended (an *Install now* that worked). Otherwise "Sign-in didn't
   * finish: … could not be installed" outlives the fix until the page reloads,
   * on every surface.
   *
   * The engine is noted in `onSettled`, from the cache, rather than compared
   * to a `reset()` fired on change: the login moves the binary itself, and a
   * reset of a pending login drops its outcome. A binary that is resolving,
   * failed or unknown is no evidence either way, so a *Check again* that lands
   * on the same path keeps the line; once hidden, it stays hidden.
   */
  const { data: settings } = useAppSettings()
  const { data: binary } = useQuery<EngineBinaryState>({
    queryKey: engine ? ENGINE_BINARY_QUERY[engine].key : ['engine-binary-none'],
    queryFn: engine ? ENGINE_BINARY_QUERY[engine].fetch : () => Promise.reject(new Error('no engine')),
    enabled: false
  })
  const settled = mutation.isPending ? null : settledEngine.current
  if (settled && engine && !settled.outdated) {
    const path = pathSettingOf(settings, engine)
    const ready = readyPathOf(binary)
    settled.outdated =
      (settled.path !== undefined && path !== undefined && path !== settled.path) ||
      (settled.binary !== undefined && ready !== undefined && ready !== null && ready !== settled.binary)
  }
  const outdated = settled?.outdated === true
  const data = mutation.data
  const failure = mutation.error
    ? { outcome: 'failed' as const, command: null, reason: unwrapIpcError(mutation.error, 'the login could not start') }
    : data && data.outcome !== 'logged_in'
      ? data
      : null
  return {
    start: () => {
      if (engine) mutate()
    },
    cancel: () => {
      if (!engine) return
      void window.api.localTools
        .engineLoginCancel(engine)
        .catch(() => false)
        .finally(() => queryClient.invalidateQueries({ queryKey: ENGINE_LOGIN_RUNNING_KEY }))
    },
    pending,
    phase: pending ? (runningPhase ?? 'preparing') : null,
    failure: mutation.isPending || outdated ? null : failure,
    reset
  }
}

/** Only the installed tools of a given kind — what the Open-in row renders. */
export function useAvailableTools(kind: LocalToolKind): DetectedTool[] {
  const { data } = useLocalTools()
  return (data ?? []).filter((tool) => tool.available && tool.kind === kind)
}

/** Settings → Local Agents "Refresh" — re-detects after the user installs something. */
export function useRefreshLocalTools() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => window.api.localTools.refresh(),
    onSuccess: (tools) => {
      queryClient.setQueryData<DetectedTool[]>(LOCAL_TOOLS_KEY, tools)
      // The main process re-asks the login on this same call, so the cached
      // answer here is stale the moment detection comes back.
      void queryClient.invalidateQueries({ queryKey: CLAUDE_AUTH_KEY })
      void queryClient.invalidateQueries({ queryKey: CODEX_AUTH_KEY })
      void queryClient.invalidateQueries({ queryKey: ANTIGRAVITY_AUTH_KEY })
      // Detection is half of what the Default Runtime is derived from: on
      // Automatic, finding a `claude` that was not there a moment ago *is* the
      // change of runtime. Left stale, Settings would report the new install in
      // one card and the old default in the one above it.
      void queryClient.invalidateQueries({ queryKey: DEFAULT_RUNTIME_KEY })
    }
  })
}

export const TOOL_INSTALL_PLANS_KEY = ['tool-install-plans'] as const

/**
 * What this machine would run to install each runtime.
 *
 * Fetched rather than written in the renderer, because the command the confirm
 * dialog shows has to be the command that will actually run: main owns the
 * table, resolves it for this platform, and the dialog quotes what came back.
 * A copy here would be a second version of a string whose whole job is to be
 * exactly what happens next.
 */
export function useToolInstallPlans() {
  return useQuery({
    queryKey: TOOL_INSTALL_PLANS_KEY,
    queryFn: () => window.api.localTools.installPlans(),
    staleTime: Infinity
  })
}

/**
 * Run a vendor's installer for one runtime.
 *
 * **Owned above the dialog that triggers it** (ux_rules rule 5): the dialog
 * closes on success, and a `mutate`-level `onSuccess` would be dropped by that
 * unmount. The caller passes what closing means.
 *
 * It resolves for a *failed* install too — main returns the outcome rather than
 * rejecting, so the sentence survives the bridge — which is why `onDone` is
 * handed the outcome instead of being treated as a success callback.
 */
export function useInstallRuntimeTool(options: { onDone?: (result: ToolInstallProgress) => void } = {}) {
  const queryClient = useQueryClient()
  return useMutation<ToolInstallProgress, Error, RuntimeToolId>({
    mutationFn: (toolId) => window.api.localTools.install(toolId),
    onSuccess: (result) => {
      if (result.state === 'done') {
        // Main has already re-detected by the time this resolves, so these are
        // reads of a fresh answer rather than a second detection pass.
        void queryClient.invalidateQueries({ queryKey: LOCAL_TOOLS_KEY })
        void queryClient.invalidateQueries({ queryKey: CLAUDE_AUTH_KEY })
      void queryClient.invalidateQueries({ queryKey: CODEX_AUTH_KEY })
        void queryClient.invalidateQueries({ queryKey: DEFAULT_RUNTIME_KEY })
      }
      options.onDone?.(result)
    }
  })
}

/**
 * The installer's last output line, while it runs.
 *
 * A subscription rather than a query: there is nothing to fetch, and the line
 * changes several times a second. Scoped to one tool so a dialog cannot show
 * another install's output, and dropped when the subscriber unmounts.
 */
export function useToolInstallProgress(toolId: RuntimeToolId | null): ToolInstallProgress | null {
  const [progress, setProgress] = useState<ToolInstallProgress | null>(null)
  useEffect(() => {
    setProgress(null)
    if (!toolId) return
    return window.api.localTools.onInstallProgress((next) => {
      if (next.id === toolId) setProgress(next)
    })
  }, [toolId])
  return progress
}

/** The install plan for one runtime, or null when this build has none for it. */
export function useToolInstallPlan(toolId: RuntimeToolId | null): ToolInstallPlan | null {
  const { data } = useToolInstallPlans()
  return toolId ? ((data ?? []).find((plan) => plan.id === toolId) ?? null) : null
}

/**
 * Launch a tool against an agent folder. The main process re-validates the
 * folder against the registered agents roots, so a rejection here is expected
 * and must be surfaced, not swallowed.
 */
export function useOpenIn() {
  return useMutation({
    mutationFn: (request: OpenInRequest) => window.api.localTools.openIn(request)
  })
}

/**
 * The tool a folder opens in by default, resolved against what is installed.
 *
 * `tool` is null both when nothing is set and when the set tool is no longer
 * detected — either way the page has to ask. `launchable` is every installed
 * assistant and editor, in the order the Open-in menu lists them.
 */
export function useDefaultTool(): {
  tool: DetectedTool | null
  launchable: DetectedTool[]
} {
  const { data: tools } = useLocalTools()
  const { data: settings } = useAppSettings()
  return useMemo(() => {
    const launchable = launchableTools(tools ?? [])
    const tool = resolveDefaultTool(launchable, settings?.localAgentsDefaultTool ?? '')
    return { tool, launchable }
  }, [tools, settings?.localAgentsDefaultTool])
}

/**
 * Remember a tool as the default. Called from the Open-in menu on every pick —
 * the last choice is the default — and from Settings, where `null` clears it
 * back to "ask".
 */
export function useSetDefaultTool(): (toolId: LocalToolId | null) => void {
  const setSetting = useSetAppSetting()
  return (toolId) => {
    setSetting.mutate({ key: 'localAgentsDefaultTool', value: toolId ?? '' })
  }
}
