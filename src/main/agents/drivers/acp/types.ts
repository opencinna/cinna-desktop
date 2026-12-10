/**
 * The seams inside the ACP driver: how one agent's process is started, how a
 * turn talks to it, and what the translator hands back.
 *
 * Phase 3 of the agent runtime plan replaces the OpenCode runner (a shared
 * `opencode serve` over HTTP + SSE) and the Claude runner (the Claude Agent SDK
 * in this process) with one driver speaking the Agent Client Protocol to a
 * child process per agent, over stdio. What differs between engines is only how
 * that process is started — a launcher — so everything below is engine-neutral.
 *
 * Type-only, plus constants. The process, the pool and the translator each
 * implement one half of this file and are tested against it on their own.
 */

import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeRequest,
  InitializeResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse
} from '@agentclientprotocol/sdk'
import type { MessageLike } from '../../streamPartsAccumulator'

/**
 * Which engine an ACP agent runs. Re-exported from `shared/agentDrivers`, where
 * it lives because it is a **stored row value** (`driver_config.launcher`) and
 * the row model may not depend on this folder — which imports the ACP SDK.
 */
export type { AcpLauncherId } from '../../../../shared/agentDrivers'
export { ACP_LAUNCHER_IDS } from '../../../../shared/agentDrivers'

/**
 * How a folder's session is set up: sealed by the desktop, or the folder's own.
 *
 * **Derived once, where the folder view is built** (`drivers/index.ts`), never
 * re-derived from a kind inside a launcher. A kit folder is `isolated` because
 * the kit *is* its harness; a bare folder is `native` because it is somebody's
 * own repository and a turn in it should be the turn a terminal session there
 * would get. Cinna's own local-development build session runs in a workspace
 * the desktop synced and is `isolated` too, though its folder view says `bare`
 * — which is exactly why this is a field and not a comparison.
 */
export type AcpRuntimeMode = 'isolated' | 'native'

/** ACP protocol version this build speaks. Declares no `fs` and no `terminal` (v2-forward). */
export const ACP_PROTOCOL_VERSION = 1

/**
 * `_meta` key of the facts the driver writes onto a frame it rebuilt from an
 * engine extension (never on the wire): `parentToolCallId` is the subagent
 * call the frame's lane sits under, as `_meta.claudeCode.parentToolUseId` is
 * for Claude; `childSessionId` the child session that sent it (OpenCode's
 * child sessions, `opencodeChildren.ts`).
 */
export const CINNA_FRAME_META = 'cinna'

/** How long a started process may take to answer `initialize` before the start is a failure. */
export const ACP_START_TIMEOUT_MS = 30_000

/**
 * How long a process with no turn in progress is kept before it is stopped.
 *
 * Two minutes, and the number is the OpenCode measurement rather than a guess.
 * An idle `opencode acp` holding one session is **311 MB of physical
 * footprint** (499 MB RSS, of which the 144 MB binary is mapped) — three idle
 * folder agents are a gigabyte of a user's machine spent on nothing. The Claude
 * adapter is lighter: ~100 MB idle, ~400 MB once its `claude` child is up.
 *
 * What reaping costs is a cold start on the next turn, and that is about a
 * second either way: spawn → `initialize` is 631–695 ms for OpenCode and
 * 181–284 ms for the Claude adapter, plus ~300 ms to `session/new`. A second
 * of latency is a fair price for not holding a gigabyte idle, which is why this
 * is two minutes and not the five the plan first assumed.
 */
export const ACP_IDLE_REAP_MS = 2 * 60 * 1000

/**
 * How long a process that says it is still busy (background work running) may
 * go without an activity change before the idle reaper stops it anyway.
 *
 * Busy defers the reap because a background shell or subagent finishing after
 * the turn ended is real work the user is waiting for. The ceiling exists
 * because `tail -f` in the background is also "running", forever.
 */
export const ACP_BUSY_REAP_CEILING_MS = 30 * 60 * 1000

/** How many stderr lines a connection keeps for an error message. */
export const ACP_STDERR_TAIL_LINES = 40

/** How to start one agent's ACP process. Built by a launcher; opaque to the pool beyond `key`. */
export interface AcpLaunchSpec {
  /** When set, connect remotely; command/env/cwd are unused. Credentials never enter key. */
  remote?: import('../../../../shared/customAgents').RemoteAcpConfig & { accessToken?: string }
  /**
   * When set, the engine runs inside an Agent Vault: `engine.spawn` in the
   * guest, ACP over the attached vaultd stream (`vaultAcpConnection.ts`).
   * command/args/env are unused; `cwd` is the guest's agent folder. Holds no
   * secret: vaultd adds the vault's own credentials inside.
   */
  vault?: AcpVaultLaunch
  command: string
  args: string[]
  /** The whole child environment — nothing is inherited that is not named here. */
  env: Record<string, string>
  cwd: string
  /**
   * Changes whenever anything the running process was started with changed —
   * the binary, the arguments, the environment, a config file it reads at
   * start. The pool replaces a process whose key moved before the next turn.
   * Never contains a secret: a digest, not the values.
   */
  key: string
  /**
   * Respawn a process that exited before answering `initialize` when its
   * stderr tail matches `stderr`, up to `attempts` spawns in all (the first
   * included), within the one start timeout. For an engine with a known
   * transient start failure only — OpenCode 2.x's `database is locked` on a
   * shared `OPENCODE_DB`. A timeout, a spawn error or a non-matching exit is
   * never retried. Not part of `key`.
   */
  earlyExitRetry?: { stderr: RegExp; attempts: number }
  /**
   * Which login or credential this process authenticates with, as a
   * non-secret digest (`ClaudeLaunchAuth.fingerprint`). Claude only. Already
   * covered by `key` through the environment; carried separately so an auth
   * change can retire idle processes before anyone asks
   * ({@link AcpProcessPool.retireStaleAuth}).
   */
  authFingerprint?: string
}

/** {@link AcpLaunchSpec.vault}: which vault, which engine, and the allowlisted env (`VAULT_ENGINE_EXTRA_ENV`). */
export interface AcpVaultLaunch {
  agentId: string
  vaultId: string
  engine: import('../../../../shared/vault/protocol').VaultEngine
  extraEnv: Partial<Record<import('../../../../shared/vault/protocol').VaultEngineExtraEnv, string>>
  /** The approval mode a new session opens in (the row's), so none starts in the engine's own default. */
  mode?: import('../../../../shared/vault/protocol').VaultEngineMode
  /**
   * An ACP `authenticate` method the connection sends right after `initialize`,
   * once per process (Antigravity's `gemini-api-key`, which reads the key vaultd
   * put in its environment). Absent: none.
   */
  authMethod?: string
}

/** The agent folder inside every vault guest (`/vault/agent`): the cwd of a vault agent's sessions. */
export const VAULT_AGENT_CWD = '/vault/agent'

/** What one process exit looked like. */
export interface AcpExit {
  code: number | null
  signal: string | null
  /** The last {@link ACP_STDERR_TAIL_LINES} lines of stderr. */
  stderrTail: string
}

/**
 * One turn's view of the process: the traffic for one session id.
 *
 * A process can hold several sessions (one per chat), so the connection routes
 * every notification and request by `sessionId` to whoever bound it.
 */
export interface AcpSessionHandlers {
  /** A `session/update` for this session, in arrival order. */
  onUpdate(notification: SessionNotification): void
  /** `session/request_permission` for this session. Must settle; the agent is blocked on it. */
  onPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  /** `elicitation/create` for this session, when the client declared elicitation. */
  onElicitation?(params: CreateElicitationRequest): Promise<CreateElicitationResponse>
  /** An extension notification naming this session (`_auth/status_update`, …). */
  onExtNotification?(method: string, params: Record<string, unknown>): void
}

/** An extension notification that names no session (`_auth/status_update`). */
export type ConnectionExtListener = (method: string, params: Record<string, unknown>) => void

/**
 * Who hears a session while no turn is bound to it.
 *
 * The same shape as {@link AcpSessionHandlers} on purpose: the requests return
 * promises, so an ask that arrives between turns can later be handed to a turn
 * started for it instead of being refused on the spot.
 */
export type AcpSessionObserver = AcpSessionHandlers

/** The steering extension's request method (Claude Code and Codex adapters). */
export const ACP_STEER_METHOD = '_session/steering'

export interface AcpSteerRequest {
  sessionId: string
  prompt: { type: 'text'; text: string }[]
  /** `promptRequired`: with no turn running, start nothing and say so. */
  _meta?: { steering: { idleBehavior: 'promptRequired' } }
}

/**
 * `injected` — taken into the running turn. `promptRequired` — no turn was
 * running. `failed` — refused. `startedNewTurn` — the agent started a turn of
 * its own (Codex ignores `idleBehavior`). Anything else is a newer adapter.
 */
export interface AcpSteerResponse {
  outcome?: string
  [key: string]: unknown
}

/**
 * The AIR extension's request to stop one background task
 * (`drafts/session_activity/phase0_findings.md` Q4). Both adapters send the
 * task's `stopped` state update before they answer; an unknown session or task
 * answers `stopped: false`.
 */
export const ACP_ASYNC_TASK_STOP_METHOD = '_session/async_task/stop'

export interface AcpAsyncTaskStopRequest {
  sessionId: string
  asyncTaskId: string
}

export interface AcpAsyncTaskStopResponse {
  stopped?: boolean
  [key: string]: unknown
}

/**
 * Cinna's own extension on the patched Claude adapter
 * (`scripts/patch-claude-agent-acp.cjs`): the SDK's `getContextUsage()` for
 * one session, trimmed. Refused mid-turn (`data.reason: "busy"`), and it
 * stalls before the session's first prompt, so it is asked only of a session
 * a prompt has been answered on in this process.
 */
export const ACP_CONTEXT_USAGE_METHOD = '_cinna/contextUsage'

export interface AcpContextUsageRequest {
  sessionId: string
}

/**
 * Cinna's own extension on the patched Claude adapter, beside
 * {@link ACP_CONTEXT_USAGE_METHOD} and on the same terms: the login's plan
 * usage limits, or null when the CLI's answer could not be read. Refused
 * mid-turn: a message sent while the CLI answers waits for it.
 */
export const ACP_PLAN_USAGE_METHOD = '_cinna/planUsage'

export interface AcpPlanUsageRequest {
  sessionId: string
}

export interface AcpConnection {
  readonly pid: number | undefined
  /** The agent's `initialize` answer. */
  readonly initialized: InitializeResponse
  /** True until the process exits or the stream closes. */
  readonly alive: boolean
  /** Settles once, when the process has exited or the stream closed. Never rejects. */
  readonly exited: Promise<AcpExit>

  newSession(params: NewSessionRequest): Promise<NewSessionResponse>
  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse>
  setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse>
  setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse>
  prompt(params: PromptRequest): Promise<PromptResponse>
  /** `session/cancel` — a notification; the pending `prompt` then answers `cancelled`. */
  cancel(sessionId: string): Promise<void>
  /**
   * `_session/steering` — the steering extension an agent advertises with
   * `initialize._meta.steering.supported`. Rejects like any request when the
   * agent does not implement it.
   */
  steer(params: AcpSteerRequest): Promise<AcpSteerResponse>
  /** `_session/async_task/stop` ({@link ACP_ASYNC_TASK_STOP_METHOD}). Rejects like any request. */
  stopAsyncTask(params: AcpAsyncTaskStopRequest): Promise<AcpAsyncTaskStopResponse>
  /**
   * `_cinna/contextUsage` ({@link ACP_CONTEXT_USAGE_METHOD}). The answer is
   * the adapter's, unchecked. Optional: a test double may not implement it.
   */
  contextUsage?(params: AcpContextUsageRequest): Promise<unknown>
  /**
   * `_cinna/planUsage` ({@link ACP_PLAN_USAGE_METHOD}). The answer is the
   * adapter's, unchecked. Only on an agent process of this computer: an agent
   * in a vault or behind a web socket is never asked.
   */
  planUsage?(params: AcpPlanUsageRequest): Promise<unknown>

  /**
   * Route one session's traffic to `handlers` until the returned function runs.
   *
   * **Traffic that arrives before the bind is kept, not dropped**: a response
   * and the notifications right behind it can be delivered in one read, so a
   * turn that binds on `newSession`'s answer would otherwise miss them. Up to
   * 500 notifications per unbound session id, for 10 s, delivered in order on
   * bind. A permission or elicitation request for a session nobody has bound
   * (and that is not bound within that window) is answered `cancelled`.
   */
  bindSession(sessionId: string, handlers: AcpSessionHandlers): () => void

  /**
   * Hear one session's traffic while no turn is bound to it, until the returned
   * function runs. Routing is: the bound turn, else this observer, else the
   * pre-bind pen. Whatever the pen holds for the session when the observer
   * arrives is handed to it.
   *
   * **The pen does not outrank an observer**, so a caller about to send a
   * request whose traffic belongs to a turn (`session/load`'s replay, a
   * prompt) must unobserve and bind first.
   */
  observeSession(sessionId: string, observer: AcpSessionObserver): () => void

  /**
   * Route a child session's traffic (a subagent's own session) to whoever
   * hears `parentSessionId`, until the returned function runs or the
   * connection closes. The frames are delivered unchanged — they still name
   * the child. A child that is itself bound or observed keeps its own traffic.
   */
  aliasSession(childSessionId: string, parentSessionId: string): () => void

  /**
   * Hear the extension notifications that name no session, until the returned
   * function runs. The first listener also gets what arrived before it — the
   * latest per method. Optional: a test double may not route any.
   */
  onConnectionExt?(listener: ConnectionExtListener): () => void

  /**
   * A vault Antigravity engine only: vaultd's `engine.providerErrors` for this
   * engine's stream — the raw answer, which the caller checks
   * (`antigravityServerLog.ts`). Null once the guest answered "Method not
   * found" (an older guest): it is not asked again on this connection. Any
   * other failure answers no errors.
   */
  providerErrors?(sessionId: string, since: number): Promise<unknown>

  /** The last stderr lines, for an error message. */
  stderrTail(): string
  /** Kill the process tree. Idempotent; resolves once it has exited. */
  dispose(): Promise<void>
}

/** Start a process and complete `initialize`. Rejects with a readable message on failure. */
export type StartAcpConnection = (spec: AcpLaunchSpec, init: InitializeRequest, options?: { signal?: AbortSignal }) => Promise<AcpConnection>

/** Where one agent's process is, for the agent page. */
export type AcpProcessState =
  | { state: 'stopped' }
  | { state: 'starting' }
  | { state: 'running'; pid: number | undefined; since: number }
  | { state: 'exited'; exit: AcpExit; at: number }

/**
 * Why an acquire waits for other turns to let go of the agent's process:
 * `changed` — what it was started with moved (the spec key); `restart` — it was
 * marked to be stopped, with nothing about the launch changed.
 */
export type AcpWaitReason = 'changed' | 'restart'
export type AcpWaitListener = (reason: AcpWaitReason | null) => void

/** One process per agent id, started lazily, reaped when idle, replaced when its spec moved. */
export interface AcpProcessPool {
  /** Bind a synthetic chat to a compatible process group before taking its hold. */
  share?(agentId: string, poolKey: string): void
  /**
   * A direct process kill would also affect another logical session owner.
   * `ownHolds` is how many holds the caller itself has on the process (a
   * turn: one, until it releases); every other hold counts as another owner,
   * including a concurrent turn of the same agent. Absent: all of `agentId`'s.
   */
  hasOtherOwners?(agentId: string, ownHolds?: number): boolean
  /** Read-only warm lookup: never starts/replaces a process for a background utility. */
  peek?(agentId: string, specKey: string): AcpConnection | undefined
  /**
   * The spec key of the agent's live process, or null. Null too for one a
   * retire marked: it stops on its last release, whatever is sent next.
   */
  liveKey?(agentId: string): string | null
  /**
   * The live connection for an agent: the running one when its spec key still
   * matches, else a fresh start. Concurrent calls for one agent share one start.
   * A live process that cannot serve the call (its key moved, or a retire marked
   * it) is replaced once every other turn holding it has released; the call
   * waits for that, so take the {@link hold} first — a waiter's own hold is how
   * the pool tells it from a turn still using the process.
   * A process that exited is restarted here, on the next turn — never on its own.
   * `onWait` hears that wait: why, when it begins, and null when it is over for
   * this caller (the start went on, failed, or `signal` aborted). Never called
   * for an acquire that did not wait. `chatId` is the chat whose turn asks: while
   * it waits, that chat's pending work ({@link hold}) does not keep it waiting.
   */
  acquire(agentId: string, spec: AcpLaunchSpec, init: InitializeRequest, signal?: AbortSignal, onWait?: AcpWaitListener, chatId?: string): Promise<AcpConnection>
  /**
   * A turn is in progress on this agent: no reaping until the returned release
   * runs. `pendingChatId`: not a turn yet, but work that goes on only once that
   * chat is free (a follow-up waiting to open). It holds like any other, except
   * against a turn of the same chat waiting in {@link acquire}.
   */
  hold(agentId: string, pendingChatId?: string): () => void
  /** Stop an agent's process — now if nothing holds it, else when the last hold releases. */
  retire(agentId: string): void
  /**
   * Stop every **idle** process started with an auth fingerprint other than
   * `current` — no hold, no start in flight, no running background work. A
   * busy one is left alone: its turns finish on the login they started with,
   * and the next acquire replaces it because the spec key moved. Processes
   * started with no fingerprint (every engine but Claude) are never touched.
   * Returns the pool keys stopped.
   */
  retireStaleAuth?(current: string): string[]
  /**
   * Some turn holds the agent's process, or a start is in flight: a retire now
   * would wait for it. Any turn of the agent — not necessarily the caller's.
   */
  held(agentId: string): boolean
  status(agentId: string): AcpProcessState
  /** Called with the agent id whenever its state changes. Returns unsubscribe. */
  onStatus(listener: (agentId: string, state: AcpProcessState) => void): () => void
  /** Kill every process (app quit). */
  shutdown(): Promise<void>
}

/** What folding one update (or writing one desktop-authored block) produced. */
export interface AcpStreamUpdate {
  /** The cumulative message to re-ingest into `StreamPartsAccumulator`, when this changed one. */
  message?: MessageLike
  /** `current_mode_update`, or a `config_option_update` for the `mode` option. */
  modeId?: string
  /** A `config_option_update` naming the session's model option (`category: "model"`). */
  selectedModel?: string
  /** A `usage_update`: a context reading, and at the end of a model result its cost. */
  telemetry?: AcpTelemetryFrame
  /** A `_claude/sdkMessage` (Claude's raw SDK stream), read for telemetry only (`acpSdkTelemetry.ts`). */
  sdk?: AcpSdkFrame
}

/** Token counts of one raw SDK usage block. */
export interface AcpSdkUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** `cache_creation.ephemeral_5m_input_tokens` / `…_1h_…`, when the block splits them. */
  cacheWrite5m?: number
  cacheWrite1h?: number
}

/** One model's row of a raw `result.modelUsage`. Running totals over the session's query. */
export interface AcpSdkModelUsage {
  costUsd?: number
  contextWindow?: number
  maxOutputTokens?: number
  /** `list`, `managed` or `unknown` (the CLI's own price guess). */
  costBasis?: string
}

/**
 * What a `_claude/sdkMessage` said that telemetry reads — never its content.
 * `bytes` is the JSON length of the whole notification, for the traffic count,
 * measured only while debug detail is on (`isDebugEnabled`).
 */
export type AcpSdkFrame =
  | { kind: 'init'; sessionId: string; bytes?: number; model?: string; cliVersion?: string; betas?: string[]; effort?: string | null; fastMode?: string; apiKeySource?: string }
  | { kind: 'assistant'; sessionId: string; bytes?: number; main: boolean; messageId?: string; model?: string; usage?: AcpSdkUsage }
  | { kind: 'result'; sessionId: string; bytes?: number; usage?: AcpSdkUsage; models: Record<string, AcpSdkModelUsage>; durationMs?: number; apiDurationMs?: number; numTurns?: number; fastMode?: string }
  | { kind: 'compact'; sessionId: string; bytes?: number }
  | { kind: 'other'; sessionId: string; bytes?: number; label: string }

/** What one `usage_update` said. Absent fields were not on the wire. */
export interface AcpTelemetryFrame {
  used?: number
  size?: number
  /** `cost.amount` — for Claude, the adapter's running total for its query() (see `acpTelemetry.ts`). */
  costUsd?: number
  /** `_meta["_claude/origin"]`: set when the result belonged to a turn the agent started. */
  origin?: unknown
  /** `_meta["_claude/rateLimit"]`, raw. */
  rateLimit?: unknown
}
