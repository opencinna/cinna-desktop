import { readHandbackNote } from './handback'
/**
 * The `acp` driver: every local CLI agent, over the Agent Client Protocol.
 *
 * One implementation replaces two — `LocalAgentTurnRunner` (a shared
 * `opencode serve` reached over HTTP, with an SSE event bus, a durable cursor
 * and hole-and-heal recovery) and `ClaudeAgentTurnRunner` (the Claude Agent SDK
 * inside this process) — because with the transport standardised there is
 * nothing left for those two to disagree about. What differs between engines is
 * how a process is started, and that is a launcher (`acpLaunchers.ts`).
 *
 * ## What a turn is, here
 *
 * ```
 * read the folder → which launcher does it name now
 *   → plan the launch (or refuse, in a sentence)
 *     → withLock(agentId, 'turn') — a shared hold: other chats' turns on the
 *       same agent run beside it, in the same process
 *       → acquire the agent's process (started lazily, reaped when idle)
 *         → session/load(remembered) or session/new
 *           → set the mode / config options the launcher asked for
 *             → session/prompt, translating session/update into RunEvents
 *               → stopReason → RunAgentTurnResult
 * ```
 *
 * Every guarantee the two runners made is kept, and the ones that are easy to
 * lose in a rewrite are called out where they are implemented:
 *
 * - **The folder is the truth, the row is a cache** (Invariant 1). The stored
 *   launcher is what the scanner last read; the folder is re-read per turn.
 * - **`enabled` and a folder that `folderReadinessBlocksTurn` (unparseable
 *   manifest, duplicate id, `contract_too_new`) are refusals**, in the runners'
 *   own sentences, before any process is touched. Validation findings alone
 *   are not.
 * - **The turn lock is held for the streaming half only**, and a lock refusal
 *   is a `result.error` rather than a throw — `ipcMain.handle` drops the code
 *   off a rejection, and the renderer would stream forever.
 * - **A parked ask is announced once and released on every exit.** The `open`
 *   gate and the `parked` map are the same mechanism the Claude runner used,
 *   for the same reason.
 * - **An abort is not an error.** The parts collected so far are returned with
 *   no `error`, which is what the A2A path does too.
 * - **A session id reaches both stores** (`a2a_sessions.context_id` and the
 *   folder's `desktop.json`) through the injected `saveSession`.
 *
 * ## The one thing that is genuinely new
 *
 * `session/load` **replays the whole conversation** as `session/update`
 * notifications before it answers — verified on OpenCode 1.18.27
 * (`spike/acp/opencode/recordings/q4-sessions-second.ndjson`). Ingesting that
 * replay would append the entire history to this turn's message. So the driver
 * binds first (there is nowhere else to put the traffic) and drops every update
 * until `loadSession` resolves: see {@link AcpTurn.replaying}.
 */

import type {
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification
} from '@agentclientprotocol/sdk'
import { RequestError } from '@agentclientprotocol/sdk'
import { cinnaToolName } from './conductorToolPolicy'
import { createSessionTitles, type SessionTitleScope, type SessionTitleSink, type SessionTitles } from './acpSessionTitle'
import type { AgentRow } from '../../../db/agents'
import type { HoldOrigin } from '../../../services/localAgents/turnLock'
import type { TurnModelHandle, TurnModelStart } from '../../../services/agentTurnRegistry'
import type { RunAgentTurnResult, TurnIO, TurnSteer } from '../../../services/a2aStreamingService'
import type { InputQuestion, RunEvent } from '../../../../shared/runEvents'
import { describePermissionResourceLine, describeQuestionAnswers, REQUEST_PARK_TIMEOUT_MS } from '../../../../shared/localAgentRequests'
import type {
  LocalPermissionRequest,
  RequestResolution
} from '../../../../shared/localAgentRequests'
import type { AgentCapabilities, AgentReadiness } from '../../../../shared/agentDrivers'
import { StreamPartsAccumulator, TOOL_ID_METADATA_KEY, type MessageLike } from '../../streamPartsAccumulator'
import { createLogger } from '../../../logger/logger'
import { capabilitiesFor } from '../capabilities'
import { launcherOfFolder } from '../driverOf'
import { ENGINE_LOGIN_NAMES, isAgentEngine, isEngineLoginId, type AgentEngine, type EngineLoginId } from '../../../../shared/engine'
import type { AgentDriver, FollowUpOpener, FollowUpScope, ParkedAsk, RespondOutcome, RunInput, ReadinessOptions, SteerFn } from '../driver'
import { AcpMessageStream, resolveOfferedModel, selectedModelOf } from './acpMessages'
import {
  AUTH_STATUS_METHOD,
  connectionAuthOf,
  isSessionLive,
  readContextCategories,
  sessionFingerprint,
  noteConnectionAuth,
  noteSessionLive,
  telemetryAuthOf,
  telemetryEngineOf,
  TurnTelemetry,
  watchConnectionAuth,
  type TurnTelemetryOptions,
  type ConnectionAuth
} from './acpTelemetry'
import { CONTEXT_CATEGORIES_KNOWN, PLAN_USAGE_KNOWN, type ContextMeasurement, type SessionTelemetryReporter } from '../../../../shared/sessionTelemetry'
import { isRefusal, newSessionParams, type AcpLaunchPlan, type AcpLauncher } from './acpLaunchers'
import type { VaultEngine } from '../../../../shared/vault/protocol'
import { antigravityAutoApproves } from './antigravityAutoApproval'
import { codexAutoApproves } from './codexAutoApproval'
import { claudeToolName, mintAcpRequestId, pickPermissionOption, toAcpPermissionRequest, toConnectorPermissionRequest } from './acpPermissions'
import { permissionAsQuestion, permissionQuestionAnswer, toElicitationContent, toInputQuestions, type AcpPermissionQuestion } from './acpQuestions'
import type { AcpConnection, AcpLauncherId, AcpProcessPool, AcpSessionHandlers, AcpWaitReason } from './types'
import { withoutStderrTail } from './vaultAcpConnection'
import { backgroundTaskIds, createSessionActivityRegistry, spawnedSubagent, subagentTaskId, SubagentFrames, type SessionActivityRegistry } from './acpActivity'
import type { LiveActivity } from '../../../../shared/liveSessions'
import { createLiveActivityWatch } from './acpLiveActivity'
import type { SessionActivityReporter } from '../../../../shared/sessionActivity'
import { childUpdateOf, opencodeChildrenFor, trackedOpencodeChildren } from './opencodeChildren'
import type { SessionActivityStopper } from '../../../services/sessionActivityStop'
import type { SessionActivityHub } from '../../../services/sessionActivityHub'
import { isSlashCommand, turnContextBlock, turnPromptText } from '../../../services/threadContextService'
import { expandPluginCommand, type PluginCommandTemplate } from '../../../services/pluginCommandExpansion'
import { createAcpActivityStopper } from './acpActivityStop'
import { createToolStallWatch, TOOL_STALL_RETRY_NOTICE, TOOL_STALL_RETRY_PROMPT, toolStallMessage, type ToolStallWatch } from './acpToolStall'
import { ACP_SILENT_TURN_NOTICE_MS, createSilentTurnWatch, type SilentTurnWatch, silentTurnEngineName, silentTurnNotice } from './acpSilentTurn'
import { ANTIGRAVITY_SERVER_LOG_POLL_MS, classifyProviderError, createProviderErrorWatch, providerErrorNotice, readAntigravityProviderErrors, vaultProviderErrorReader, type AntigravityServerLogReader } from './antigravityServerLog'
import { antigravityHome } from './antigravityEnv'
import { createFollowUpGate, deliverHeld, type FollowUpGate, type HeldHandover, type HeldTraffic } from './acpFollowUp'
import {
  createSessionObservation,
  refusingSessionTrafficSink,
  type SessionObservation,
  type SessionTrafficScope,
  type SessionTrafficSink,
  type SessionTrafficSinkFactory
} from './acpSessionObserver'

import type { AcpFolderView, AcpRuntimeView } from './acpRuntime'
export type { AcpFolderView, AcpRuntimeView } from './acpRuntime'

const logger = createLogger('acp-driver')
// Servers without session/load still retain sessions on their current connection.
const remoteSessions = new WeakMap<AcpConnection, Set<string>>()

/**
 * The backstop, matching both runners'.
 *
 * A turn that never settles holds its per-agent lock for the life of the app.
 * Generous on purpose: a real agent doing real work takes minutes, and a
 * ceiling that fires on a working turn is worse than no ceiling. The ceiling
 * also ends a parked ask, so it is the park window plus twenty minutes of
 * work: a turn may wait the whole window for an answer and still finish.
 */
export const ACP_TURN_CEILING_MS = REQUEST_PARK_TIMEOUT_MS + 20 * 60 * 1000

/**
 * How long an aborted turn waits for the agent to answer its `session/cancel`.
 *
 * `session/cancel` is a notification: the pending `session/prompt` is supposed
 * to come back `cancelled` once the agent has unwound, and OpenCode answers
 * within milliseconds. But *supposed to* is the whole problem — an agent that
 * ignores the notification would hold this turn, and with it the agent's lock,
 * until the twenty-minute ceiling, for a stop the user asked for and watched do
 * nothing.
 *
 * So the wait is bounded, and a grace that expires **retires the process**: an
 * agent that did not acknowledge a cancel still has a turn running inside it,
 * and the next prompt on that session would interleave with work the user
 * stopped. Three seconds is far longer than an acknowledgement takes and far
 * shorter than a user's patience with a Stop button.
 */
export const ACP_CANCEL_GRACE_MS = 3_000

/** Shown when a folder agent's folder is gone — the runners' own sentence. */
export const ACP_FOLDER_NOT_FOUND = 'This agent’s folder could not be found on disk.'

/** Shown for a vault agent on a build with no vault launcher wired. */
export const ACP_VAULT_UNSUPPORTED = 'This agent is in a vault, which this build cannot run.'

/** Shown when a vault agent's turn finds its vault locked. */
export const ACP_VAULT_LOCKED = 'This agent is in a vault that is locked. Unlock it to send a message.'

/** Shown when the folder moved while a turn planned in it waited for the lock. */
export const ACP_FOLDER_MOVED = 'This agent’s folder was renamed while the turn was starting. Send the message again.'

/** Shown when a vault agent's engine was switched while a turn planned on the old one waited for the lock. */
export const ACP_VAULT_ENGINE_CHANGED = 'This agent’s engine changed while the message was being sent. Send it again.'

export interface ConductorOutcome { control?: import('../../../services/coordinatorToolProvider').CoordinatorControl; budget?: boolean; needsInput?: boolean }

export interface AcpDriverDeps {
  /**
   * The agent's marketplace plugin commands (`<plugin>:<command>` and its
   * template) and its OpenCode agent key, for the engines whose plugin slash
   * commands Cinna expands itself ({@link EXPANDS_PLUGIN_COMMANDS}). Null or
   * absent: none.
   */
  pluginCommands?(userId: string, agent: AgentRow): { agentKey: string; commands: readonly PluginCommandTemplate[] } | null
  prepareCredentials?(agent: AgentRow, plan: AcpLaunchPlan): Promise<AcpLaunchPlan>
  /** The `keyParts.credentials` {@link prepareCredentials} would give now, read only; null when that cannot be told. */
  credentialsKey?(agent: AgentRow): Promise<string | null>
  /**
   * Agent Vault: what an agent whose folder view names a vault
   * (`AcpFolderView.vault`) runs on instead of the host launchers. Absent:
   * such an agent is refused.
   */
  vault?: {
    /** The launcher for an engine inside a vault, or null when that engine cannot run in one yet. */
    launcher(engine: VaultEngine): AcpLauncher | null
    /** The vault agent's readiness (locked, runtime missing, signed out). Must not throw. */
    readiness(userId: string, agent: AgentRow): Promise<AgentReadiness>
    /**
     * Keep the vault unlocked for the turn (D13): resolves with the release,
     * which the driver calls when the turn ends. Rejects when the vault is locked.
     */
    hold(userId: string, agent: AgentRow): Promise<() => Promise<void>>
  }
  prepareConductor?(userId: string, agent: AgentRow, input: RunInput, plan: AcpLaunchPlan, stop: (outcome: ConductorOutcome) => void, wake: () => boolean): Promise<import('../../../services/conductorBridge').ConductorLease | undefined>
  /** A between-turn follow-up was dropped: conductor tool calls waiting for it must fail, not hang. */
  conductorAbandoned?(chatId: string, agentId: string, reason: string): void
  replayTranscript?(chatId: string, messageId: string | undefined, connection: AcpConnection, userId: string, agentId: string, turn: AcpPromptTurn): Promise<string | ContentBlock[]>
  buildPrompt?(userId: string, input: RunInput, connection: AcpConnection, turn: AcpPromptTurn): Promise<ContentBlock[]>
  /** `vaultId`: the session is inside that vault, whose sign-in may list other models than this computer's. */
  recordModelCatalog?(userId: string, launcher: AcpLauncherId, metadata: unknown, vaultId?: string): void
  /**
   * A turn of `agent` on `launcherId` was refused because the engine's login
   * is gone (the launcher's `authError` answered, and has already marked or
   * re-read its login). The login is the engine's, not the agent's, so the
   * wiring re-checks the readiness of every enabled agent that runs on the
   * same engine, and each one's Log in shows without waiting for a list read.
   * Must not throw.
   */
  loginLost?(agent: AgentRow, launcherId: AcpLauncherId): void
  pool: AcpProcessPool
  /** The launcher for an engine, or undefined when this build has none. */
  launcher(id: AcpLauncherId): AcpLauncher | undefined
  /**
   * Where a folder agent's folder is **now**: the path its row names, read
   * again under the turn lock. Undefined when the agent's folder is not one
   * that can move (a build workspace, the chat conductor), null when the agent
   * is gone. Absent: the planned path is trusted, as before folders could move.
   */
  currentFolderPath?(userId: string, agent: AgentRow): string | null | undefined
  /**
   * The engine a vault agent runs on **now**: its row's, read again under the
   * turn lock (a switch of engine holds the lock exclusively). Null when the
   * agent is no longer in a vault. Absent: the planned engine is trusted.
   */
  currentVaultEngine?(userId: string, agent: AgentRow): VaultEngine | null
  /** Resolve and capture the actual folder or external command and its state. */
  readRuntime(userId: string, agent: AgentRow, options?: ReadinessOptions): AcpRuntimeView | null | Promise<AcpRuntimeView | null>
  /** Park an ask in the pending-request registry. */
  registerRequest(input: {
    requestId: string
    chatId: string
    agentId: string
    kind: 'permission' | 'question'
    request?: LocalPermissionRequest
    validate?(): void
  }): { answered: Promise<RequestResolution>; cancel: () => void }
  /** Settle a parked ask; false when nothing waits on it. */
  resolveRequest(requestId: string, resolution: RequestResolution): boolean
  /**
   * This machine's Default Runtime — what a folder that names no engine runs
   * on.
   *
   * A dependency rather than an import, like everything else this driver needs
   * from the rest of the app: the golden suites build a driver with no settings
   * store behind it, and a direct read would make every one of them depend on
   * one. Absent means the historical default, which is what those suites assert.
   */
  defaultEngine?(): AgentEngine
  /**
   * Take the agent's turn lock **shared** for the streaming part of the turn:
   * sibling turns of the same agent (other chats) run beside it, and only an
   * exclusive holder (the desktop's own folder write) refuses or queues it.
   * `signal` is the turn's own: a Stop during a brief wait for a credential
   * write ends the wait, and a stopped turn never runs `fn`. `origin` is
   * recorded with the hold: the profile the turn runs for, which the GitHub
   * loopback answers for while this hold is the newest.
   */
  withLock<T>(agentId: string, owner: string, fn: () => Promise<T>, queuedSignal?: AbortSignal, signal?: AbortSignal, origin?: HoldOrigin): Promise<T>
  /**
   * Where a session's traffic goes between turns (see `acpSessionObserver.ts`).
   * One sink per observed session, built with the chat and agent it belongs
   * to. Default: count, log, and refuse asks at once.
   */
  sessionTraffic?: SessionTrafficSinkFactory
  /**
   * Where a turn the agent started on its own between turns is sent to be
   * opened as a run of the chat (`services/followUpTurnService.ts`). Absent:
   * nothing is opened, and between-turn traffic only reaches
   * {@link sessionTraffic}, as before follow-up turns existed.
   */
  openFollowUp?: FollowUpOpener
  /**
   * Where the subagents and background processes a session reports go (the
   * session activity hub). Fed from turns and from between them alike.
   * Absent: nothing is reported, and subagent frames are still routed.
   * Its `endAll`, when there, is the Claude turn-end safety net
   * ({@link endSubagentsLeftRunning}).
   */
  activity?: SessionActivityReporter & Partial<Pick<SessionActivityHub, 'endAll'>>
  /**
   * Where a session's usage goes (the session telemetry service): context
   * readings as they arrive, each turn's tokens and cost once, the login.
   * Absent, and for a nested turn: nothing is reported, and a turn's result
   * still carries its own telemetry.
   */
  telemetry?: SessionTelemetryReporter
  /**
   * Told what a root turn's tool call is (a command, an edit, a subagent…),
   * before the turn's own events for it, for whoever shows what a chat is
   * doing now (`services/liveSessionsService.ts`). Beside the transcript on
   * purpose: nothing here is kept or sent to a view. Absent: not read.
   */
  liveActivity?: (chatId: string, toolId: string, activity: LiveActivity) => void
  /**
   * Where the title a chat's root session gives itself goes (see
   * `acpSessionTitle.ts`: Codex only, placeholder dropped). Absent: titles are
   * not read.
   */
  sessionTitle?: SessionTitleSink
  /**
   * Told what each root turn runs on and while it waits for the agent's process
   * (`services/agentTurnRegistry.ts`). `begin` answers null for an agent whose
   * model is not followed. Absent: nothing is recorded.
   */
  turnModels?: { begin(turn: TurnModelStart): TurnModelHandle | null }
  /** Override how long a follow-up turn may stay silent before it is over. Tests only. */
  followUpQuietMs?: number
  /** Override the turn ceiling. Tests only. */
  turnCeilingMs?: number
  /** Override how long a new session waits for Cinna's MCP tools ({@link CINNA_TOOLS_WAIT_MS}). Tests only. */
  cinnaToolsWaitMs?: number
  /**
   * Override how long an input-less open tool call may stay silent, for an
   * engine whose launcher sets the watch (`AcpLauncher.toolStallMs`); it never
   * turns the watch on for one that does not. Tests only.
   */
  toolStallMs?: number
  /** Override the silence before a prompted turn's "no reply yet" notice ({@link ACP_SILENT_TURN_NOTICE_MS}). Tests only. */
  silentTurnNoticeMs?: number
  /** Override how often a silent host Antigravity turn's own transcript is read ({@link ANTIGRAVITY_SERVER_LOG_POLL_MS}). Tests only. */
  antigravityServerLogPollMs?: number
  /** Override the reader of a host Antigravity turn's transcript for provider errors (`antigravityServerLog.ts`). Tests only. */
  antigravityServerLog?: AntigravityServerLogReader
  /** Override the wait for a `session/cancel` acknowledgement. Tests only. */
  cancelGraceMs?: number
  /** Override the wait for a context measurement ({@link ACP_CONTEXT_USAGE_TIMEOUT_MS}). Tests only. */
  contextUsageTimeoutMs?: number
  /** Override the wait for the plan usage ({@link ACP_PLAN_USAGE_TIMEOUT_MS}). Tests only. */
  planUsageTimeoutMs?: number
}

/** How long a context measurement may take before it is given up as `failed`. */
export const ACP_CONTEXT_USAGE_TIMEOUT_MS = 30_000

/** How long the plan usage limits may take before the pull is given up. */
export const ACP_PLAN_USAGE_TIMEOUT_MS = 15_000

/**
 * A chat's root session as its last turn left it, for measuring its context
 * between turns without starting or reserving anything. `answered` is set
 * when a prompt was answered on it and cleared when a turn begins taking the
 * session again: a turn that then fails before its answer (a reload under
 * other params, a fresh session) leaves a session the runtime would stall on.
 */
interface MeasurableSession {
  connection: AcpConnection
  sessionId: string
  fingerprint: string
  agentId: string
  launcherId: AcpLauncherId
  specKey: string
  runtime: AcpRuntimeView
  answered: boolean
}

function fail(message: string, raw?: string): RunAgentTurnResult {
  return { text: '', parts: [], notices: [], error: { message, raw: raw ?? message } }
}

function canceled(): RunAgentTurnResult {
  return { text: '', parts: [], notices: [], taskState: 'canceled', stopReason: 'canceled' }
}

/**
 * Where an engine takes a slash command's wire-only context, so the command
 * still runs (`threadContextService.turnPromptText` builds the blocks):
 * - Codex: a plain text block after the command's — codex-acp parses a
 *   command from `prompt[0]` alone.
 * - OpenCode: a text block after it for the assistant only
 *   (`annotations.audience: ['assistant']`), which OpenCode leaves out of the
 *   command parse and sends as embedded context; a plain block would be
 *   joined into the command's arguments.
 * - Claude: one block, the context after the command. The CLI runs a command
 *   only from a single-block prompt, so the context lands in its
 *   `$ARGUMENTS`; the model still sees it.
 * Every other engine, and any message that is not a command: the context in
 * front, one block.
 */
const COMMAND_CONTEXT: Partial<Record<AcpLauncherId, 'block' | 'assistant-block' | 'after'>> = {
  codex: 'block',
  opencode: 'assistant-block',
  claude: 'after'
}

/**
 * The engines whose marketplace plugin commands Cinna expands into a plain
 * prompt (`pluginCommandExpansion`). OpenCode runs a configured command
 * detached — its turn ends at once and streams nothing — and Codex and
 * Antigravity take none. Claude runs them natively through the wrapper plugin
 * (`agentPluginWrappers.ts`); a custom launcher has no pins.
 */
const EXPANDS_PLUGIN_COMMANDS: ReadonlySet<AcpLauncherId> = new Set<AcpLauncherId>(['opencode', 'codex', 'antigravity'])

/**
 * The run input with a leading plugin command replaced by the prompt it
 * stands for, on an engine in {@link EXPANDS_PLUGIN_COMMANDS}; otherwise as
 * it was. Any other slash text — the engine's own commands, an unknown name —
 * is left for the engine. Expanded, the text is no longer a command, so
 * `placeTurnContext` puts the context in front as for any message.
 */
export function expandPluginCommandInput(
  launcherId: AcpLauncherId,
  input: RunInput,
  commands: () => { agentKey: string; commands: readonly PluginCommandTemplate[] } | null | undefined
): RunInput {
  if (!EXPANDS_PLUGIN_COMMANDS.has(launcherId) || !isSlashCommand(input.wireContent.trimStart())) return input
  const found = commands()
  if (!found || found.commands.length === 0) return input
  const expanded = expandPluginCommand(input.wireContent, found.commands, launcherId === 'opencode' ? { agentKey: found.agentKey } : {})
  return expanded === null ? input : { ...input, wireContent: expanded }
}

/**
 * The run input with its `turnContext` placed for this engine: kept apart,
 * marked `contextBlock`, only for an engine that takes a command's context as
 * a block of its own; otherwise folded into `wireContent` — in front, or
 * after a Claude command.
 */
export function placeTurnContext(launcherId: AcpLauncherId, input: RunInput): RunInput {
  const context = input.turnContext || null
  const layout = isSlashCommand(input.wireContent) ? COMMAND_CONTEXT[launcherId] : undefined
  if (layout === 'block' || layout === 'assistant-block') return { ...input, turnContext: context, contextBlock: layout === 'block' ? 'plain' : 'assistant' }
  const { contextBlock: _ignored, ...rest } = input
  if (!context) return { ...rest, turnContext: null }
  return { ...rest, wireContent: layout === 'after' ? `${input.wireContent}\n\n${context}` : `${context}\n\n${input.wireContent}`, turnContext: null }
}

/** The prompt without a `buildPrompt` dep: the turn's text, and a command's context block after it. */
function textPrompt(input: RunInput): ContentBlock[] {
  const { text, trailing } = turnPromptText(input)
  return [{ type: 'text', text }, ...(trailing ? [turnContextBlock(input, trailing)] : [])]
}

/**
 * The agent's credentials line, after the user's text — or, where a command's
 * context is a block of its own, at its end, so it never becomes the
 * command's arguments.
 */
function withCredentialPrompt(input: RunInput, credentialPrompt: string): RunInput {
  if (!input.contextBlock) return { ...input, wireContent: input.wireContent + '\n' + credentialPrompt }
  return { ...input, turnContext: input.turnContext ? input.turnContext + '\n' + credentialPrompt : credentialPrompt.trimStart() }
}

/** Stop waiting without canceling restoration that other turns may share. */
async function beforeStart<T>(signal: AbortSignal, operation: () => T | Promise<T>): Promise<T> {
  const stopped = new Error('The agent was stopped before its prompt started.')
  if (signal.aborted) throw stopped
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(stopped)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    // Both outcomes stay observed after cancellation, including a late failure
    // from shared setup. No continuation of the canceled turn can launch it.
    return await Promise.race([
      Promise.resolve().then(() => {
        if (signal.aborted) throw stopped
        return operation()
      }),
      aborted
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * The sessions a driver listens to between turns, per connection.
 *
 * One observer per session a turn created or loaded, armed after the turn
 * unbinds. It is dropped when the process exits (a retire or a reap ends in an
 * exit too), when a turn is about to start on the session — the load replay
 * and anything before the bind belong to that turn, and the connection's
 * pre-bind pen only keeps them for a session nobody observes — and when the
 * chat stops being that agent's ({@link SessionObservers.forgetChat}: the chat
 * was trashed or another agent answers there now), so a follow-up turn from
 * the old agent never lands in it.
 */
export interface SessionObservers {
  wake(chatId: string, agentId: string): boolean
  /**
   * Stop observing a session a turn is about to take. Null when nobody
   * observed it; otherwise what the observer held for a follow-up turn that
   * had not opened yet, which is the taking turn's now.
   */
  suspend(connection: AcpConnection, sessionId: string): HeldHandover | null
  arm(connection: AcpConnection, scope: SessionTrafficScope, armed?: ArmedTurn): void
  /**
   * Traffic a turn took from {@link suspend} and ended without replaying:
   * the updates go to the session's observer again (its gate may open a
   * follow-up for them), the asks are refused. False, and nothing done, when
   * the session is not observed.
   */
  giveBack(connection: AcpConnection, sessionId: string, held: HeldHandover): boolean
  /** Stop observing every session of the chat, or only the agent's in it. */
  forgetChat(chatId: string, agentId?: string): void
}

/**
 * What the turn that armed a session's observer leaves for the follow-up turns
 * of that session: the agent, runtime and plan it ran with, and the scope its
 * chat runs under.
 */
export interface ArmedTurn {
  userId: string
  agent: AgentRow
  runtime: AcpRuntimeView
  plan: AcpLaunchPlan
  launcherId: AcpLauncherId
  runScope?: FollowUpScope
  /** The arming turn ran with no person present; its follow-ups do too (capability discovery never switches mode or installs). */
  unattended?: boolean
  /** Tool call ids the arming turn saw. */
  toolCalls: Iterable<string>
}

/** Builds the follow-up gate for one observed session, or nothing when follow-ups are off. */
type FollowUpGateFactory = (input: {
  connection: AcpConnection
  scope: SessionTrafficScope
  armed: ArmedTurn
  activity: SessionTrafficSink
  knownToolCalls: Set<string>
  /** Stop observing this session. */
  forget(): void
}) => FollowUpGate | undefined

interface ObservedSession {
  scope: SessionTrafficScope
  observation: SessionObservation
  unobserve: () => void
  /** Where the observer hands traffic: the gate's sink, or the activity sink. */
  sink: SessionTrafficSink
  gate?: FollowUpGate
}

const NOTHING_HELD: HeldHandover = { replay: () => {}, refuse: () => {}, giveBack: () => {} }

function createSessionObservers(
  sinkFor: SessionTrafficSinkFactory,
  activity: SessionActivityRegistry,
  gateFor?: FollowUpGateFactory,
  titles?: SessionTitles
): SessionObservers {
  const activitySessions = activity
  const byConnection = new WeakMap<AcpConnection, Map<string, ObservedSession>>()
  /**
   * Tool call ids each session's turns used, per connection: a `tool_call`
   * repeating one of them between turns is a late update, not a new turn.
   */
  const toolCallsOf = new WeakMap<AcpConnection, Map<string, Set<string>>>()
  /** The same entries by chat, so a chat can be forgotten without knowing its connections. */
  const byChat = new Map<string, Map<ObservedSession, Map<string, ObservedSession>>>()
  const drop = (sessions: Map<string, ObservedSession>, sessionId: string): boolean => {
    const entry = sessions.get(sessionId)
    if (!entry) return false
    sessions.delete(sessionId)
    const chat = byChat.get(entry.scope.chatId)
    chat?.delete(entry)
    if (chat?.size === 0) byChat.delete(entry.scope.chatId)
    entry.unobserve()
    entry.observation.close()
    entry.gate?.close()
    return true
  }
  return {
    wake: (chatId, agentId) => {
      for (const entry of byChat.get(chatId)?.keys() ?? []) if (entry.scope.agentId === agentId && entry.gate?.wake()) return true
      return false
    },
    suspend: (connection, sessionId) => {
      const sessions = byConnection.get(connection)
      const entry = sessions?.get(sessionId)
      if (!sessions || !entry) return null
      const held = entry.gate?.handOver() ?? NOTHING_HELD
      drop(sessions, sessionId)
      return held
    },
    arm: (connection, scope, armed) => {
      if (!connection.alive) return
      let sessions = byConnection.get(connection)
      if (!sessions) {
        const created = new Map<string, ObservedSession>()
        sessions = created
        byConnection.set(connection, created)
        void connection.exited.then(() => {
          for (const sessionId of [...created.keys()]) drop(created, sessionId)
        })
      }
      drop(sessions, scope.sessionId)
      const activity = sinkFor(scope)
      let gate: FollowUpGate | undefined
      if (armed && gateFor) {
        let known = toolCallsOf.get(connection)
        if (!known) { known = new Map(); toolCallsOf.set(connection, known) }
        let ids = known.get(scope.sessionId)
        if (!ids) { ids = new Set(); known.set(scope.sessionId, ids) }
        for (const id of armed.toolCalls) ids.add(id)
        const owned = sessions
        gate = gateFor({ connection, scope, armed, activity, knownToolCalls: ids, forget: () => {
          if (owned.get(scope.sessionId) === entry) drop(owned, scope.sessionId)
        } })
      }
      const sink = gate?.sink ?? activity
      // Activity is read as it arrives, before the gate: what the gate holds
      // for a follow-up may yet be dropped, and a task's end must not be.
      // The turn that replays it skips what was already read.
      const feed = activitySessions.session(connection, scope.sessionId, { chatId: scope.chatId, agentId: scope.agentId })
      const heard: SessionTrafficSink = {
        update: (notification) => {
          feed.observe(notification)
          // Codex names its thread after the turn is over, so this is where
          // the title usually arrives.
          titles?.observe(scope, notification)
          sink.update(notification)
        },
        permission: (params) => sink.permission(params),
        elicitation: (params) => sink.elicitation(params),
        ext: (method, params) => {
          // A background OpenCode subagent reports after the prompt answered:
          // its items follow it here, its transcript does not (no turn is open).
          const child = childUpdateOf(method, params)
          if (!child) { sink.ext?.(method, params); return }
          for (const frame of opencodeChildrenFor(activitySessions, connection, child.rootSessionId, { chatId: scope.chatId, agentId: scope.agentId }).expand(child)) feed.observe(frame)
        }
      }
      const observation = createSessionObservation(scope, heard)
      const unobserve = connection.observeSession(scope.sessionId, observation.observer)
      const entry: ObservedSession = { scope, observation, unobserve, sink, ...(gate ? { gate } : {}) }
      sessions.set(scope.sessionId, entry)
      let chat = byChat.get(scope.chatId)
      if (!chat) { chat = new Map(); byChat.set(scope.chatId, chat) }
      chat.set(entry, sessions)
    },
    giveBack: (connection, sessionId, held) => {
      const entry = byConnection.get(connection)?.get(sessionId)
      if (!entry || !connection.alive) return false
      held.giveBack(entry.sink)
      return true
    },
    forgetChat: (chatId, agentId) => {
      activitySessions.forgetChat(chatId, agentId)
      const chat = byChat.get(chatId)
      if (!chat) return
      for (const [entry, sessions] of [...chat]) {
        if (agentId !== undefined && entry.scope.agentId !== agentId) continue
        if (sessions.get(entry.scope.sessionId) === entry) drop(sessions, entry.scope.sessionId)
      }
    }
  }
}

/** The ACP driver, plus the one thing the app asks of it outside a turn. */
export interface AcpDriver extends AgentDriver {
  /**
   * Stop listening between turns to the chat's sessions (only the agent's, if
   * named): the chat was trashed, or it no longer answers to that agent.
   */
  forgetChatSessions(chatId: string, agentId?: string): void
  /** Stop for the background tasks its sessions report (installed by the app). */
  readonly activityStopper: SessionActivityStopper
  /**
   * Measure the chat's context by category (Claude's patched adapter), on
   * the process and session its last turn left live — never starting,
   * reserving or holding one. Refused with a code when there is none, when a
   * turn or follow-up runs in the chat, for another engine, and for a session
   * no prompt has been answered on in this process.
   */
  measureContext(chatId: string): Promise<ContextMeasurement>
  /**
   * The plan usage limits of a Claude login, asked of the first live session
   * `accepts` lets through, on {@link measureContext}'s terms: between turns,
   * never starting anything, never a vault's or a remote agent. The runtime's
   * answer, unchecked; null when there was nobody to ask or it failed. Never
   * throws.
   */
  planUsage(accepts: (chatId: string) => boolean): Promise<unknown | null>
  /**
   * Whether a message sent now would replace the folder or vault agent's live
   * process because its settings moved since it started. Read only; false when
   * there is none, when the message would be refused, or when that cannot be
   * told. Never throws.
   */
  nextTurnRestarts(userId: string, agent: AgentRow): Promise<boolean>
}

/** What an agent's process was started with; stands while the pool's live key is `key`. */
interface LaunchedProcess {
  key: string
  engine: AcpLauncherId
  keyParts: { launcher: string; credentials: string | null }
}

export function createAcpDriver(deps: AcpDriverDeps): AcpDriver {
  const parkedRuntimes = new Map<string, AcpRuntimeView>()
  const measurable = new Map<string, MeasurableSession>()
  const launched = new Map<string, LaunchedProcess>()
  /** Turns and follow-up turns running (or queued) per chat. */
  const running = new Map<string, number>()
  /**
   * Bumped whenever a turn or follow-up starts in a chat, so a measurement
   * that awaited across one is discarded rather than saved as current.
   */
  const generations = new Map<string, number>()
  const enter = (chatId: string): (() => void) => {
    running.set(chatId, (running.get(chatId) ?? 0) + 1)
    generations.set(chatId, (generations.get(chatId) ?? 0) + 1)
    let left = false
    return () => {
      if (left) return
      left = true
      const count = (running.get(chatId) ?? 1) - 1
      if (count > 0) running.set(chatId, count)
      else running.delete(chatId)
    }
  }
  const openFollowUp = deps.openFollowUp
  const sessionActivity = createSessionActivityRegistry(deps.activity)
  const titles = createSessionTitles(deps.sessionTitle)
  const observers = createSessionObservers(
    deps.sessionTraffic ?? refusingSessionTrafficSink,
    sessionActivity,
    openFollowUp && (({ connection, scope, armed, activity, knownToolCalls, forget }) => {
      // A turn with no chat scope of its own (an orchestrated call) has no
      // chat to show a follow-up in.
      const runScope = armed.runScope
      if (!runScope) return undefined
      const gate: FollowUpGate = createFollowUpGate(scope, {
        activity,
        knownToolCalls,
        // From the trigger until the follow-up turn takes over (or is dropped):
        // the reaper must not stop the process the agent's turn runs in.
        // Pending on its chat: a turn of that same chat waiting to replace the
        // process is never kept waiting by it (the two would wait on each other).
        hold: () => deps.pool.hold(scope.agentId, scope.chatId),
        onAbandon: (reason) => deps.conductorAbandoned?.(scope.chatId, scope.agentId, reason),
        open: () => openFollowUp({
          chatId: scope.chatId,
          agentId: scope.agentId,
          driverId: 'acp',
          scope: runScope,
          run: (io) => {
            const leave = enter(scope.chatId)
            return runFollowUp(deps, {
              ...armed, chatId: scope.chatId, connection, sessionId: scope.sessionId, gate, knownToolCalls, parkedRuntimes, activity: sessionActivity, titles
            }, io).finally(leave)
          },
          wanted: () => gate.pending,
          abandon: (reason, options) => {
            if (options?.keepListening) {
              // The chat still answers to the agent: only this traffic is lost.
              gate.abandon(reason, 'warn')
              return
            }
            gate.abandon(reason)
            forget()
          }
        })
      })
      return gate
    }),
    titles
  )
  const driver: AcpDriver = {
    id: 'acp',

    capabilities(agent: AgentRow): AgentCapabilities {
      return capabilitiesFor(agent)
    },

    async readiness(userId, agent, options): Promise<AgentReadiness | null> {
      try {
        const runtime = await deps.readRuntime(userId, agent, options)
        if (runtime?.type === 'external') { runtime.validate(); return await runtime.readiness(options) }
        const folder = runtime?.folder ?? null
        if (folder?.vault) {
          return deps.vault ? await deps.vault.readiness(userId, agent) : { state: 'invalid', reason: ACP_VAULT_UNSUPPORTED }
        }
        const state = folderReadiness(folder)
        // Missing credentials only warn (`readinessBlocksTurn`), so the engine
        // is still asked: a logout it would refuse must not hide behind them.
        if (state.state !== 'ok' && state.state !== 'credentials_needed') return state
        // The engine's own rungs, asked about the launcher the **folder** names
        // rather than the one the row stores: a user who has just switched an
        // agent to Claude in the Runtime card is asking "can it run now", and
        // the row may not have been rescanned yet. `folder` is non-null here —
        // `folderReadiness` refused it above otherwise.
        const launcher = deps.launcher(launcherOfFolder(folder?.runtime, deps.defaultEngine?.()))
        if (!launcher) return { state: 'invalid', reason: 'This agent declares an unsupported engine. Choose a supported runtime.' }
        if (!launcher.readiness) return state
        const engine = await launcher.readiness(options)
        return engine.state !== 'ok' ? engine : state
      } catch (err) {
        // `readFolder` and the launcher rungs promise not to throw; this is the
        // backstop that keeps a list from failing on the day one does.
        logger.warn('an ACP agent’s readiness could not be read', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err)
        })
        return { state: 'invalid', reason: agent.driverConfig?.launcher === 'custom' && err instanceof Error ? err.message : ACP_FOLDER_NOT_FOUND }
      }
    },

    async run(userId, agent, input): Promise<RunAgentTurnResult> {
      if (input.signal.aborted) return canceled()
      let runtime: AcpRuntimeView | null
      try {
        runtime = await beforeStart(input.signal, () => deps.readRuntime(userId, agent))
        if (input.signal.aborted) return canceled()
        runtime?.validate(input.chatId)
      } catch (error) {
        return input.signal.aborted ? canceled() : fail(error instanceof Error ? error.message : 'This agent configuration is unavailable.')
      }
      if (input.signal.aborted) return canceled()
      if (!runtime) return fail(ACP_FOLDER_NOT_FOUND)
      const folder = runtime.type === 'folder' ? runtime.folder : null
      const name = folder?.name ?? (runtime.type === 'external' ? runtime.name : agent.name)
      const enabled = folder?.enabled ?? (runtime.type === 'external' && runtime.enabled)
      if (!enabled) return fail(`“${name}” is switched off. Turn it back on to chat with it.`)
      // Validation findings alone never refuse (`folderReadinessBlocksTurn`).
      if (folder?.blocksTurn) {
        return fail(folder.readinessReason ?? 'This agent’s folder is not in a state it can be run from.')
      }
      const launcherId =
        runtime.type === 'folder'
          ? launcherOfFolder(runtime.folder.runtime, deps.defaultEngine?.())
          : 'custom'
      const vault = folder?.vault
      const launcher = vault ? deps.vault?.launcher(vault.engine) ?? undefined : deps.launcher(launcherId)
      if (vault && !launcher) return fail(deps.vault ? `Agents in a vault cannot run on ${vault.engine} yet.` : ACP_VAULT_UNSUPPORTED)
      if (!launcher) {
        logger.warn('an agent names an engine this build cannot run', {
          agentId: agent.id,
          launcher: launcherId
        })
        return fail('This agent runs on an engine this version of Cinna does not support.')
      }
      // **One line per turn naming what it runs on and why** — the first
      // question of every "why is this agent on that engine" report.
      if (folder) {
        let described: { model: string | null; source: string } | null = null
        try {
          described = folder.describeRuntime?.() ?? null
        } catch {
          described = null
        }
        logger.info(`[runtime] turn agent=${agent.id} engine=${vault ? vault.engine : launcherId} model=${described?.model ?? 'default'} source=${vault ? 'vault' : (described?.source ?? 'unknown')}`)
      }
      // A prompt this engine must never be sent (Antigravity's `/logout`
      // signs out every home on the computer): refused in words, unsent —
      // asked of what the user typed, before a plugin command is expanded,
      // and of what goes on the wire.
      const refusedTyped = launcher.refusePrompt?.(input.wireContent) ?? null
      if (refusedTyped) return fail(refusedTyped)
      // A plugin's slash command, as the prompt it stands for, on the engines
      // that do not run it themselves.
      const readPluginCommands = (): ReturnType<NonNullable<AcpDriverDeps['pluginCommands']>> | null => {
        try {
          return deps.pluginCommands?.(userId, agent) ?? null
        } catch (err) {
          logger.warn('an agent’s plugin commands could not be read; sending the slash text as typed', {
            agentId: agent.id,
            error: err instanceof Error ? err.message : String(err)
          })
          return null
        }
      }
      // Logged by name only: which command went out expanded, never its text.
      const noteExpanded = (typed: string, wire: string, midTurn: boolean): void => {
        if (wire === typed) return
        logger.info('a plugin command was sent expanded', { agentId: agent.id, launcherId, command: /^\/(\S+)/.exec(typed.trim())?.[1] ?? null, midTurn })
      }
      const typedPrompt = input.wireContent
      input = expandPluginCommandInput(launcherId, input, readPluginCommands)
      noteExpanded(typedPrompt, input.wireContent, false)
      // A mid-turn message takes the same two steps on the wire (see `TurnContext.steerWire`).
      const steerWire = (text: string): string | null => {
        if (launcher.refusePrompt?.(text)) return null
        const wire = expandPluginCommandInput(launcherId, { ...input, wireContent: text }, readPluginCommands).wireContent
        if (launcher.refusePrompt?.(wire)) return null
        noteExpanded(text, wire, true)
        return wire
      }
      // Where this engine takes the turn's wire-only context, decided once.
      input = placeTurnContext(launcherId, input)
      const refusedPrompt = launcher.refusePrompt?.(input.wireContent) ?? null
      if (refusedPrompt) return fail(refusedPrompt)

      // **Planned before the lock is taken.** "There is no Claude Code on this
      // machine" and "this agent's credential is unavailable" are answerable
      // without spawning anything, and answering them here means a user reads a
      // sentence naming the remedy instead of queueing behind a folder write to
      // be told.
      const plan = await beforeStart(input.signal, () => launcher
        .plan({ userId, agentId: agent.id, ...(runtime.type === 'folder' ? { folder: runtime.folder, ...(input.guidedBuild !== undefined ? { guidedBuild: input.guidedBuild } : {}) } : { custom: runtime.config, binding: runtime.binding, accessToken: runtime.accessToken }) }))
        .catch((err: unknown) => {
          if (input.signal.aborted) return { error: 'The agent was stopped before its prompt started.' }
          logger.warn('a launcher failed to plan a turn', {
            agentId: agent.id,
            launcher: launcherId,
            error: err instanceof Error ? err.message : String(err)
          })
          return { error: 'This agent could not be started.' }
        })
      if (input.signal.aborted) return canceled()
      if (isRefusal(plan)) return fail(plan.error)

      const leave = enter(input.chatId)
      // From the plan, never re-read: a save can land before the prompt goes out.
      const turnModel = input.nested ? null : beginTurnModel(deps, { agent, chatId: input.chatId, plan, launcherId, followUp: false })
      try {
        return await deps.withLock(agent.id, 'turn', async () => {
          // The plan names the folder as it was before the lock: a rename that
          // held the lock meanwhile moved it, and the turn would spawn in a
          // path that is gone. Refused rather than replanned — a replan is the
          // whole plan step again, under the lock.
          if (runtime.type === 'folder' && deps.currentFolderPath) {
            const now = deps.currentFolderPath(userId, agent)
            if (now === null) return fail(ACP_FOLDER_NOT_FOUND)
            if (now !== undefined && now !== runtime.folder.path) return fail(ACP_FOLDER_MOVED)
          }
          // Likewise a vault agent's engine: a switch that held the lock meanwhile
          // changed it, and the plan would start the old engine in the vault.
          if (plan.spec.vault && deps.currentVaultEngine && deps.currentVaultEngine(userId, agent) !== plan.spec.vault.engine) {
            return fail(ACP_VAULT_ENGINE_CHANGED)
          }
          const prepared = deps.prepareCredentials ? await deps.prepareCredentials(agent, plan) : plan
          if (input.signal.aborted) return canceled()
          // A vault agent's turn keeps its vault unlocked until it ends (D13).
          // Only the turn: work the agent goes on with between turns does not
          // hold it, so the window closes a minute after the turn as promised.
          let release: (() => Promise<void>) | null = null
          if (vault) {
            try {
              release = await deps.vault!.hold(userId, agent)
            } catch (error) {
              logger.info('a vault turn could not hold its vault', { agentId: agent.id, error: error instanceof Error ? error.message : String(error) })
              return fail(ACP_VAULT_LOCKED)
            }
          }
          try {
            return await runTurn(deps, { userId, agent, runtime, launcherId, plan: prepared, input: prepared.credentialPrompt ? withCredentialPrompt(input, prepared.credentialPrompt) : input, parkedRuntimes, observers, launched, activity: sessionActivity, titles, steers: [], steerWire, savedSession: null, turnModel, ...(!input.nested ? { measurable } : {}) })
          } finally {
            await release?.()
          }
        }, input.queueWhenBusy ? input.signal : undefined, input.signal,
        // The profile this turn runs for (a chat shared across profiles is owned by the default
        // one, so never the chat row's owner): the GitHub loopback serves that profile's sign-in.
        // A scheduled run's turn records its run, for Credentials Lock attribution (`scheduledLockMisses`).
        { userId: input.runScope?.profileUserId ?? null, ...(input.scheduledRunId ? { runId: input.scheduledRunId } : {}) })
      } catch (err) {
        // `turnLock.acquire` throws rather than queueing, and its message is
        // already user-facing ("This agent is busy right now…"). Letting it
        // escape would break the never-throws contract at the one place the
        // renderer cannot recover: the port closes having posted neither `done`
        // nor `error`, and the chat streams forever.
        const message = err instanceof Error ? err.message : String(err)
        logger.warn('an ACP turn could not start', {
          agentId: agent.id,
          chatId: input.chatId,
          error: message
        })
        return input.signal.aborted ? { text: '', parts: [], notices: [], taskState: 'canceled', stopReason: 'canceled' } : fail(message, String(err))
      } finally {
        turnModel?.end()
        leave()
      }
    },

    respond(ask: ParkedAsk, resolution: RequestResolution): RespondOutcome {
      const runtime = parkedRuntimes.get(ask.requestId)
      if (!runtime) return { delivered: false }
      try { runtime.validate(ask.chatId) } catch { return { delivered: false } }
      return respondToAcpAsk({ resolveRequest: deps.resolveRequest, rememberGrant: (_agentId, request) => {
        try { return runtime.rememberGrant(request) } catch { return false }
      } }, ask, resolution)
    },

    forgetChatSessions(chatId, agentId) {
      observers.forgetChat(chatId, agentId)
      const known = measurable.get(chatId)
      if (known && (!agentId || known.agentId === agentId)) measurable.delete(chatId)
    },

    activityStopper: createAcpActivityStopper(sessionActivity),

    async nextTurnRestarts(userId, agent): Promise<boolean> {
      const live = launched.get(agent.id)
      const stands = (): boolean => !!live && deps.pool.liveKey?.(agent.id) === live.key
      if (!live || !stands()) return false
      try {
        const runtime = await deps.readRuntime(userId, agent)
        if (runtime?.type !== 'folder' || !runtime.folder.enabled || runtime.folder.blocksTurn) return false
        const { folder } = runtime
        const engine = folder.vault?.engine ?? launcherOfFolder(folder.runtime, deps.defaultEngine?.())
        const launcher = folder.vault ? deps.vault?.launcher(folder.vault.engine) : deps.launcher(engine)
        if (!launcher) return false
        // Another engine is another process, whatever its key: never planned here, which could download it.
        if (engine !== live.engine) return stands()
        const key = (await launcher.specKey?.({ userId, agentId: agent.id, folder })) ?? null
        if (key === null) return false
        if (key !== live.keyParts.launcher) return stands()
        const credentials = live.keyParts.credentials === null ? null : (await deps.credentialsKey?.(agent)) ?? null
        return credentials !== null && credentials !== live.keyParts.credentials && stands()
      } catch (err) {
        logger.warn('could not tell whether an agent’s next message restarts it', { agentId: agent.id, error: err instanceof Error ? err.message : String(err) })
        return false
      }
    },

    async measureContext(chatId): Promise<ContextMeasurement> {
      // A turn in the chat outranks everything: its first one has no session to name yet.
      if (running.has(chatId)) return { ok: false, code: 'busy' }
      const known = measurable.get(chatId)
      if (!known) return { ok: false, code: 'not_running' }
      // The renderer shows Measure from the same table, so the two cannot drift.
      const engine = telemetryEngineOf(known.launcherId)
      if (!engine || !CONTEXT_CATEGORIES_KNOWN[engine]) return { ok: false, code: 'unsupported' }
      const connection = deps.pool.peek?.(known.agentId, known.specKey)
      if (!connection || connection !== known.connection || !connection.alive) return { ok: false, code: 'not_running' }
      let current: string | null
      try {
        current = known.runtime.readSession(chatId)
      } catch {
        return { ok: false, code: 'not_running' }
      }
      if (!current) return { ok: false, code: 'not_running' }
      // Asked before the session's first answered prompt in this process, the
      // runtime stalls on the request for tens of seconds.
      if (current !== known.sessionId || !known.answered || !isSessionLive(connection, current, known.fingerprint)) {
        return { ok: false, code: 'not_ready' }
      }
      if (!connection.contextUsage) return { ok: false, code: 'unsupported' }
      const generation = generations.get(chatId) ?? 0
      let raw: unknown
      const timeoutMs = deps.contextUsageTimeoutMs ?? ACP_CONTEXT_USAGE_TIMEOUT_MS
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        raw = await Promise.race([
          connection.contextUsage({ sessionId: current }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ContextUsageTimeout()), timeoutMs)
            timer.unref?.()
          })
        ])
      } catch (err) {
        if (refusalReason(err) === 'busy') return { ok: false, code: 'busy' }
        // The session's SDK stream ended: there is nothing live to measure.
        if (refusalReason(err) === 'closed') return { ok: false, code: 'not_running' }
        // The code only: an answer or an error from here can carry the
        // user's paths.
        logger.warn('a context measurement failed', {
          agentId: known.agentId,
          chatId,
          ...(err instanceof ContextUsageTimeout ? { timedOutMs: timeoutMs } : { code: err instanceof RequestError ? err.code : 'error' })
        })
        return { ok: false, code: 'failed' }
      } finally {
        if (timer) clearTimeout(timer)
      }
      // A turn that started while the request was out makes the answer stale:
      // it describes the context before that turn, not the one now current.
      if (running.has(chatId) || (generations.get(chatId) ?? 0) !== generation) return { ok: false, code: 'busy' }
      const categories = readContextCategories(raw)
      if (!categories) {
        logger.warn('a context measurement could not be read', { agentId: known.agentId, chatId })
        return { ok: false, code: 'failed' }
      }
      return { ok: true, engine: 'claude', sessionId: current, categories }
    },

    async planUsage(accepts): Promise<unknown | null> {
      // The most recently answered session first: its runtime is the likeliest to answer.
      for (const [chatId, known] of [...measurable].reverse()) {
        let agentId = ''
        try {
          const { connection } = known
          // A message sent while the runtime answers waits for it, so a chat mid-turn is not asked.
          const engine = telemetryEngineOf(known.launcherId)
          if (!engine || !PLAN_USAGE_KNOWN[engine] || running.has(chatId) || !connection.alive || !connection.planUsage) continue
          if (deps.pool.peek?.(known.agentId, known.specKey) !== connection) continue
          const current = known.runtime.readSession(chatId)
          if (!current || current !== known.sessionId || !known.answered || !isSessionLive(connection, current, known.fingerprint)) continue
          if (!accepts(chatId)) continue
          agentId = known.agentId
          return await withinMs(deps.planUsageTimeoutMs ?? ACP_PLAN_USAGE_TIMEOUT_MS, connection.planUsage({ sessionId: current }))
        } catch (err) {
          // The code only, as for a context measurement.
          logger.info('the plan usage limits could not be read', {
            agentId,
            chatId,
            code: err instanceof PlanUsageTimeout ? 'timeout' : err instanceof RequestError ? err.code : 'error'
          })
          // An immediate refusal is that session's: the next may answer. A runtime that takes too long is not asked again.
          if (err instanceof RequestError) continue
          return null
        }
      }
      return null
    }
  }
  return driver
}

class ContextUsageTimeout extends Error {}
class PlanUsageTimeout extends Error {}

/** `work`, or a {@link PlanUsageTimeout} after `ms`. */
async function withinMs<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PlanUsageTimeout()), ms)
      timer.unref?.()
    })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The turn's tool calls, named for whoever shows what its chat is doing; nothing without a listener. */
function liveActivityWatch(deps: AcpDriverDeps, chatId: string): (frame: SessionNotification) => void {
  const report = deps.liveActivity
  if (!report) return () => {}
  const observe = createLiveActivityWatch((toolId, activity) => report(chatId, toolId, activity))
  return (frame) => {
    // A status shown on the side never costs a turn.
    try { observe(frame) } catch (err) { logger.debug('a tool call’s activity was not told', { chatId, error: String(err) }) }
  }
}

/**
 * Why the patched adapter refused a measurement (`data.reason`): `busy` while
 * a turn runs or is queued, `closed` once the session's query has ended.
 */
function refusalReason(err: unknown): unknown {
  const data = (err as { data?: unknown } | null)?.data
  return typeof data === 'object' && data !== null ? (data as { reason?: unknown }).reason : undefined
}

/* --------------------------------------------------------------------- turn */

/** What a prompt builder needs to know about the turn: where it runs and for whom. */
export interface AcpPromptTurn {
  agent: AgentRow
  runtime: AcpRuntimeView
  plan: AcpLaunchPlan
  /** The cwd the session was opened in. */
  cwd: string
}

interface TurnContext {
  conductorOutcome?: ConductorOutcome
  /**
   * Set when the session has a conductor lease — Cinna's MCP server is attached
   * and answers for this chat, for a chat-owned runtime and a user's agent
   * conducting a chat alike: whether that server offered this session a tool
   * (the lease's `offers`). Absent without a lease.
   */
  offersCinnaTool?: (toolName: string) => boolean
  /** The lease's record of who serves each offered tool, and what was allowed. */
  cinnaTools?: Pick<import('../../../services/conductorBridge').ConductorLease, 'offered' | 'allow'>
  userId: string
  agent: AgentRow
  runtime: AcpRuntimeView
  parkedRuntimes: Map<string, AcpRuntimeView>
  observers: SessionObservers
  /** By agent id; see {@link AcpDriver.nextTurnRestarts}. */
  launched?: Map<string, LaunchedProcess>
  /** The sessions' activity feeds, shared with the between-turn listener. */
  activity: SessionActivityRegistry
  /** The titles a chat's root session gives itself, shared with the between-turn listener. */
  titles?: SessionTitles
  launcherId: AcpLauncherId
  plan: AcpLaunchPlan
  input: RunInput
  /** User messages the agent took into this turn, where they landed. */
  steers: TurnSteer[]
  /**
   * What a mid-turn message puts on the wire: a plugin command expanded as a
   * turn's own prompt is (`expandPluginCommandInput`), or null for a text the
   * launcher refuses (`refusePrompt`), which then waits for a turn of its own
   * and is refused there in words. Absent: the text as typed. The transcript
   * keeps what the user typed either way.
   */
  steerWire?: (text: string) => string | null
  /** What this root turn runs on, reported as its prompt goes out; see `AcpDriverDeps.turnModels`. */
  turnModel?: TurnModelHandle | null
  /** The turn's usage, for an engine whose reports are read; settled by `finish`. */
  telemetry?: TurnTelemetry
  /**
   * The session id this turn already handed to `saveSession`, so the exit does
   * not write the same id twice. See {@link rememberSession}.
   */
  savedSession: string | null
  /**
   * A new session that is not saved yet because its first prompt carries the
   * plan's `firstPromptPreamble` (Antigravity's instructions) and the engine
   * has not taken that prompt. A loaded session is never sent the preamble
   * again, so saving one whose prompt was never accepted — a Stop or a setup
   * failure before the prompt, a prompt refused as logged out — would run every
   * later turn of the chat with no instructions. Saved by {@link primeSession}
   * on the agent's first turn content or the prompt's answer; never by `finish`.
   */
  withheldSession?: string | null
  /**
   * Where this turn's session id is read and saved instead of the runtime's
   * (chat, agent) slot: a nested lease that forced a fresh session keeps its
   * own (see `ConductorLease.session`). Absent: the runtime's slot.
   */
  sessionSlot?: { read(): string | null; save(sessionId: string): void }
  /** Where a root turn leaves its session for a context measurement between turns. Absent for a nested turn. */
  measurable?: Map<string, MeasurableSession>
}

/**
 * State one turn carries that a handler has to see, in one object.
 *
 * `replaying` is the load-replay gate described in the header; `open` gates the
 * two ask events; `parked` is what every exit releases.
 */
interface AcpTurn {
  replaying: boolean
  open: boolean
  parked: Map<string, () => void>
  /**
   * A stop is in progress, so a park released from here was **not** abandoned.
   *
   * The registry settles a released park as `rejected`, which is also what an
   * expiry looks like — and this file argues at length that a decision nobody
   * made must not be recorded as one. "Denied" is not written for an expiry;
   * by the same standard "no answer in time" must not be written for a turn the
   * user deliberately stopped.
   */
  stopping: boolean
  /**
   * The asks Cinna refused while the turn was running and not stopping, since
   * the current `session/prompt` went out: what {@link DENIAL_CONTINUE_PROMPT}
   * tells the agent when an engine ends its prompt on a refusal. A refusal sent
   * because the turn is stopping or ending is not one. Read only by a prompted
   * turn; a follow-up records into it and never reads it. An ask that
   * expired is not recorded: an hour has passed, and a continuation would only
   * run on into the turn's ceiling.
   */
  denials: AcpDenial[]
  /**
   * Parks a prompted turn released because the engine ended its prompt and the
   * turn goes on ({@link DENIAL_CONTINUE_PROMPT}): the engine abandoned those
   * requests. Each settles as not answered, is not recorded as a refusal, and
   * is removed from here as it settles.
   */
  released: Set<string>
}

/** One ask Cinna refused, for the continuation prompt. */
export interface AcpDenial {
  /** What was asked, in the engine's own words (the call's title), shortened. */
  what: string
  /** The tool call it was about, when the engine named one. */
  callId?: string
  reason: 'denied' | 'failed' | 'not_allowed'
}

/**
 * How many times one Cinna turn re-prompts after an engine ended its prompt on
 * a refused permission (see {@link DENIAL_CONTINUE_PROMPT}). Past this the turn
 * ends as a cancelled prompt always has.
 */
export const DENIAL_CONTINUE_LIMIT = 3

/**
 * The prompt sent on the same session, inside the same Cinna turn, when an
 * engine answered Cinna's refusal by ending its prompt `cancelled` — Codex
 * (whose only reject option is "No, and tell Codex what to do differently") and
 * OpenCode 2 (which turns any decline into an interrupt). Claude Code answers a
 * refusal with a tool result and keeps going; this makes every engine do that.
 * It says plainly that nothing was stopped: Codex otherwise tells the model on
 * its next prompt that "the user interrupted the previous turn on purpose".
 */
export function DENIAL_CONTINUE_PROMPT(denials: readonly AcpDenial[]): string {
  const lines = denials.map((denial) => {
    const what = `“${denial.what}”`
    switch (denial.reason) {
      case 'denied': return `- The user denied ${what}.`
      case 'not_allowed': return `- ${what} is not allowed in this chat, so it was refused.`
      default: return `- ${what} could not be answered, so it was refused.`
    }
  })
  return [
    `Your request${denials.length === 1 ? ' was' : 's were'} refused:`,
    ...lines,
    'This was not a request to stop: do not retry that action; continue the task without it, or explain what you need from the user.'
  ].join('\n')
}

/** A refused call's result, written in when the engine left the call open. */
const DENIAL_TOOL_RESULT: Record<AcpDenial['reason'], string> = {
  denied: 'Denied by the user.',
  not_allowed: 'Not allowed in this chat.',
  failed: 'No decision was recorded.'
}

/** The settled note of an ask whose prompt the engine ended while it waited (`AcpTurn.released`). */
const ABANDONED_ASK_NOTE = 'Not answered — the agent moved on without it.'

/** The ask's description for {@link AcpDenial.what}: the call's title, else its tool, else the action. */
function denialSubject(params: RequestPermissionRequest, toolName: string | undefined, action: string): string {
  const title = typeof params.toolCall.title === 'string' ? params.toolCall.title.trim() : ''
  const text = (title || toolName || action).replace(/\s+/g, ' ')
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/**
 * An Agent Vault session: nothing it says or does may reach this computer's
 * log (D23), so a tool call is logged by name only.
 */
function vaultSession(runtime: AcpRuntimeView): boolean {
  return runtime.type === 'folder' && !!runtime.folder.vault
}

async function runTurn(deps: AcpDriverDeps, ctx: TurnContext): Promise<RunAgentTurnResult> {
  const { agent, runtime, plan, input } = ctx
  const sessionCwd = plan.sessionCwd ?? (runtime.type === 'folder' ? runtime.folder.path : runtime.config.cwd)
  const chatId = input.chatId
  let conductor: import('../../../services/conductorBridge').ConductorLease | undefined
  let freshSession = false
  const stream = new AcpMessageStream({ launcher: ctx.launcherId })
  const accumulator = new StreamPartsAccumulator({
    onToolCall: ({ name, input: toolInput }) =>
      logger.info(`tool call → ${name}`, vaultSession(runtime) ? {} : { input: toolInput })
  })
  // What the turn has streamed so far, for a caller that has to persist it
  // before the turn ends — the app quitting mid-turn. Copies, read on demand.
  input.registerSnapshot?.(() => ({
    parts: accumulator.snapshotParts({ streaming: true }),
    notices: accumulator.snapshotNotices(),
    steers: ctx.steers.slice()
  }))
  const deltaPort = { postMessage: (event: RunEvent): void => input.onEvent?.(event) }
  const emit: EmitMessage = (message) => {
    if (message) accumulator.ingestMessage({ ...message, parts: message.parts?.map((part) => {
      const id = part.metadata?.[TOOL_ID_METADATA_KEY]
      return typeof id === 'string' && conductor?.owns?.(id) ? { kind: 'text' as const, text: '' } : part
    }) }, deltaPort)
  }

  const turn: AcpTurn = { replaying: false, open: true, parked: new Map(), stopping: false, denials: [], released: new Set() }
  let connection: AcpConnection | undefined
  let sessionId: string | null = null
  let hitCeiling = false
  /** The stall watchdog stopped the turn (see `acpToolStall.ts`); `hitCeiling` is set with it. */
  let stalled = false
  /** The turn already spent its one automatic retry after a stall (see `acpToolStall.ts`). */
  let retried = false
  /** The real ceiling fired, not the stall watch: a turn out of time is never retried. */
  let ceilingReached = false
  const telemetryEngine = telemetryEngineOf(ctx.launcherId)
  if (telemetryEngine) {
    ctx.telemetry = new TurnTelemetry({
      engine: telemetryEngine,
      chatId,
      ...(!input.nested ? telemetrySink(deps) : {})
    })
  }
  /**
   * The mode the session says it is in, when it says anything.
   *
   * Watched because the desktop's approval setting is a promise to the user and
   * the agent can quietly not keep it. The in-process Claude runner learned the
   * same thing from the SDK's `init` message — asked for `auto` on a model with
   * no classifier, the CLI ran `default` and said so nowhere else — and told the
   * user in a notice. Over ACP the equivalent signal is a `current_mode_update`
   * (or a `config_option_update` for `mode`) naming a mode other than the one
   * `session/set_mode` was given. Without this line, "automatic approvals are
   * on" and "I was asked for every command" are indistinguishable from a bug.
   */
  let reportedMode: string | null = null
  /**
   * The config options `session/new` or `session/load` answered with: what the
   * setup resolves the launcher's model against ({@link applySetup}).
   */
  let offeredConfig: unknown

  /**
   * Mid-turn messages, over the steering extension.
   *
   * **Open only while this turn's `session/prompt` is in flight, and not before
   * the agent has started the turn.** The window opens at the first turn
   * content — a message or thought chunk, a tool call or its update — that
   * arrives after the prompt was sent, not when it is sent. An agent can take a
   * steer only into a turn it has already registered: codex-acp answers one
   * that arrives earlier only once the whole turn is over, with
   * `startedNewTurn`, and the Claude adapter answers it `promptRequired`. A mode
   * or command update is not the turn starting, nor is a plan: the Claude
   * adapter republishes the plan an earlier turn left before it registers the
   * new turn. A turn that streams no content before its prompt settles never
   * offers steering: a message sent meanwhile queues and drains when the turn
   * ends.
   *
   * It closes synchronously — before anything awaits — the moment the prompt
   * settles or a stop is asked for, and a window closed before it opened stays
   * closed. A message offered after that is `unavailable`, and the caller waits
   * for the next turn instead: otherwise it could land in a turn whose result
   * has already been read, and belong to no row. A request already sent is
   * awaited before the turn finishes, for the same reason.
   *
   * **And only while no tool call is in flight.** The Claude adapter steers at
   * `priority: "now"`, and the CLI aborts the running cycle for a `now` command:
   * a message sent while `Bash` ran killed the command, and the agent answered
   * the message instead. A call is in flight from its `tool_call`, or from a
   * `tool_call_update` that says `pending` or `in_progress`, until one says
   * `completed` or `failed`; a status-less update for a call never announced
   * does not start one. A call that never ends keeps steering withdrawn for the
   * rest of the turn, and a message sent meanwhile queues and drains when the
   * turn ends. Every engine gets the rule, not only Claude: waiting for the tool
   * boundary costs Codex nothing, and it protects against any adapter that
   * pre-empts. The window and the tools are separate state, so a tool finishing
   * after the window closed never re-offers.
   */
  let steerWindow: 'waiting' | 'armed' | 'open' | 'closed' = 'waiting'
  /** Tool calls the agent has started and not yet reported `completed` or `failed`. */
  const toolsInFlight = new Set<string>()
  /**
   * Tool calls already reported `completed` or `failed`. **An update after that
   * does not reopen one**: the Claude adapter sends status-less updates past
   * completion — the PostToolUse `toolResponse`, a compaction's enriched
   * result — and reading those as a call starting would withdraw steering for
   * the rest of the turn.
   */
  const toolsDone = new Set<string>()
  /** Every tool call id this turn saw, for the between-turn listener. */
  const toolCallsSeen = new Set<string>()
  /** This turn's session as a chat's title source: only a root turn, which has a chat of its own. */
  const titleScope = (): SessionTitleScope => ({
    launcherId: ctx.launcherId, chatId, agentId: agent.id, sessionId: sessionId ?? '',
    ...(!input.nested && input.runScope ? { profileUserId: input.runScope.profileUserId } : {})
  })
  /** The function the window offers, while it exists; `offered` is whether the caller holds it now. */
  let steerOffer: SteerFn | null = null
  let offered = false
  /** Set once the turn stopped waiting for steers: its result no longer takes one. */
  let steeringSettled = false
  /**
   * Whether this turn still holds its process. Not `pool.held`: another chat's
   * turn on the same agent holds the same process concurrently.
   */
  let holdingProcess = false
  const steering = new Set<Promise<'injected' | 'late' | 'unavailable'>>()
  const steerable = (): boolean => steerWindow === 'open' && toolsInFlight.size === 0 && !conductor?.hasCalls()
  /** Closed for good, from whichever state; only a window that was open had anything to withdraw. */
  const closeSteering = (): void => {
    const wasOpen = steerWindow === 'open'
    steerWindow = 'closed'
    if (!wasOpen) return
    offered = false
    input.registerSteer?.(null)
  }
  /** Offer or withdraw after a tool call started or ended; the window itself is untouched. */
  const reofferSteering = (): void => {
    const want = steerable() && !!steerOffer
    if (want === offered) return
    offered = want
    input.registerSteer?.(want ? steerOffer : null)
  }
  const trackToolCall = (notification: SessionNotification): void => {
    // Not before this turn's prompt went out: a re-bound session flushes the
    // pen, which can hold the tail of a stopped turn — a call that never ends,
    // and would keep steering withdrawn for the whole of this one.
    if (steerWindow === 'waiting') return
    const update = notification.update
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    stallWatch.track(update)
    if (update.status === 'completed' || update.status === 'failed') {
      toolsInFlight.delete(update.toolCallId)
      toolsDone.add(update.toolCallId)
    } else if (!toolsDone.has(update.toolCallId) &&
      (update.sessionUpdate === 'tool_call' || update.status === 'pending' || update.status === 'in_progress')) {
      // A status-less update for a call never announced is not a call starting:
      // reading it as one would withdraw steering for the rest of the turn.
      toolsInFlight.add(update.toolCallId)
    }
    reofferSteering()
  }
  const deliverSteer = async (to: AcpConnection, session: string, text: string, wire: string): Promise<'injected' | 'late' | 'unavailable'> => {
    let outcome: unknown
    try {
      outcome = (await to.steer({
        sessionId: session,
        prompt: [{ type: 'text', text: wire }],
        _meta: { steering: { idleBehavior: 'promptRequired' } }
      }))?.outcome
    } catch (err) {
      logger.info('an ACP agent did not take a mid-turn message', {
        agentId: agent.id,
        chatId,
        error: err instanceof Error ? err.message : String(err)
      })
      return 'unavailable'
    }
    if (outcome === 'injected') {
      if (steeringSettled) {
        // The turn gave up waiting and its result is already built: this
        // message belongs to no row of it. The caller saves it on its own.
        logger.warn('an ACP agent took a mid-turn message after the turn was finished', { agentId: agent.id, chatId })
        return 'late'
      }
      ctx.steers.push({ afterPart: accumulator.partCount(), text })
      logger.info('a mid-turn message was steered into the turn', { agentId: agent.id, chatId })
      accumulator.breakContinuation()
      try { input.onEvent?.({ type: 'user_message', text }) } catch { /* a lost subscriber, not a lost message */ }
      return 'injected'
    }
    if (outcome === 'startedNewTurn') {
      // Codex ignores `promptRequired`: the turn had ended underneath, and it
      // started a turn of its own that nobody here is reading. Stop it; the
      // message goes to the next turn instead.
      logger.warn('an ACP agent started an unowned turn for a mid-turn message; cancelling it', {
        agentId: agent.id,
        chatId
      })
      void to.cancel(session).catch(() => {})
      // The patched adapter interrupts every child on that cancel, and none
      // reports again: end their items as an owned turn's Stop does, now,
      // since no prompt of ours answers for this one.
      stopCodexSubagents(ctx.activity, ctx.launcherId, to, session)
      if (holdingProcess || !deps.pool.held(agent.id)) {
        // Retired too, as an unacknowledged cancel retires it: nothing confirms
        // the orphan has stopped, and the next prompt on this session would run
        // beside it. While this turn still holds the process, the retire waits
        // for its hold (and any sibling turn's), so the next turn starts clean.
        deps.pool.retire(agent.id)
      } else {
        // This turn has let go, so the hold is someone else's — the next turn,
        // a drained one, or another chat on this agent. A retire would wait for
        // it and then kill the process under that turn. Left running, and said.
        logger.warn('an ACP agent’s unowned turn may still be running beside another turn; its process was left up', {
          agentId: agent.id,
          chatId
        })
      }
    }
    return 'unavailable'
  }
  /** The prompt is on the wire: the agent's first turn content opens the window. */
  const armSteering = (): void => {
    if (steerWindow === 'waiting') steerWindow = 'armed'
  }
  /** The agent has started the turn: open the window, when this turn can offer one at all. */
  const openSteering = (): void => {
    if (steerWindow !== 'armed') return
    const to = connection
    const session = sessionId
    if (!to || !session || !turn.open || !input.registerSteer || !advertisesSteering(to)) {
      steerWindow = 'closed'
      return
    }
    steerWindow = 'open'
    steerOffer = (text) => {
      if (!steerable()) return Promise.resolve('unavailable')
      const wire = ctx.steerWire ? ctx.steerWire(text) : text
      if (wire === null) return Promise.resolve('unavailable')
      const request = deliverSteer(to, session, text, wire)
      steering.add(request)
      void request.finally(() => steering.delete(request))
      return request
    }
    reofferSteering()
  }
  const settleSteering = async (): Promise<void> => {
    closeSteering()
    if (steering.size) {
      await Promise.race([
        Promise.allSettled([...steering]),
        new Promise<void>((resolve) => { const timer = setTimeout(resolve, deps.cancelGraceMs ?? ACP_CANCEL_GRACE_MS); timer.unref?.() })
      ])
    }
    steeringSettled = true
  }

  // The "no reply yet" notice: only the first prompt's first response, never
  // stopping anything (see `acpSilentTurn.ts`).
  const silentMs = deps.silentTurnNoticeMs ?? ACP_SILENT_TURN_NOTICE_MS
  // Set once a provider error from Antigravity's own transcript was shown: the
  // generic notice would only repeat it, vaguer.
  let providerErrorShown = false
  const noReplyWatch = createSilentTurnWatch({
    ms: silentMs,
    onSilent: () => {
      if (!turn.open || input.signal.aborted || providerErrorShown) return
      const engine = silentTurnEngineName(ctx.launcherId, plan.spec.vault?.engine, runtime.type === 'external' ? runtime.name : agent.name)
      logger.warn('an ACP agent has sent nothing since its prompt', { agentId: agent.id, chatId, sessionId, launcher: ctx.launcherId, afterMs: silentMs })
      emit(stream.note(silentTurnNotice(engine, silentMs), { tone: 'warning' }).message)
    }
  })
  // Over the same silence, an Antigravity turn reads the server's own
  // transcript: a provider error (a Gemini 503) never reaches the ACP wire, it
  // only lands there (see `antigravityServerLog.ts`). A host agent's is read
  // here; a vault agent's is inside the guest, so vaultd reads it as the agent
  // user (`engine.providerErrors`, asked over the engine's own vault
  // connection). An older guest without the method answers nothing: the watch
  // stops and the generic notice stays.
  // A vault turn's connection is the vault's (`vaultAcpConnection.ts`); one without
  // `providerErrors` makes the reader answer null, which ends the watch.
  const vaultAntigravity = (plan.spec.vault?.engine ?? (runtime.type === 'folder' ? runtime.folder.vault?.engine : undefined)) === 'antigravity'
  const hostAntigravity = !plan.spec.vault && !vaultSession(runtime)
  const providerErrorWatch = ctx.launcherId === 'antigravity' && !plan.spec.remote && (hostAntigravity || vaultAntigravity)
    ? createProviderErrorWatch({
        pollMs: deps.antigravityServerLogPollMs ?? ANTIGRAVITY_SERVER_LOG_POLL_MS,
        read: vaultAntigravity ? vaultProviderErrorReader(() => connection) : deps.antigravityServerLog ?? readAntigravityProviderErrors,
        home: vaultAntigravity ? '' : antigravityHome(plan.spec.env),
        sessionId: () => sessionId,
        onError: (error) => {
          if (!turn.open || input.signal.aborted) return
          providerErrorShown = true
          logger.info('surfaced a provider error from Antigravity’s transcript', { agentId: agent.id, chatId, sessionId, kind: classifyProviderError(error).kind, code: error.code ?? null })
          // The raw string (a transport chain names the endpoint, never a key) only at debug.
          logger.debug('the provider error as Antigravity logged it', { sessionId, error: error.message })
          emit(stream.note(providerErrorNotice(error), { tone: 'warning' }).message)
        },
        onRepeat: (error) => logger.debug('Antigravity logged the same provider error again', { sessionId, step: error.stepIndex, code: error.code ?? null })
      })
    : null
  const silentWatch: SilentTurnWatch = {
    start() { noReplyWatch.start(); providerErrorWatch?.start() },
    heard() { noReplyWatch.heard(); providerErrorWatch?.heard() },
    stop() { noReplyWatch.stop(); providerErrorWatch?.stop() }
  }
  /**
   * Both ways a turn is told to stop, in one signal.
   *
   * The user's Stop and the ceiling do the same two things — send
   * `session/cancel` and start the grace that bounds the wait for an
   * acknowledgement — and they have to share the second one. A grace armed only
   * by the user's abort would leave the ceiling with no way out of a prompt the
   * agent never answers: the timer would fire, the notification would go
   * unheard, and the turn would hold its lock for the life of the app. Which is
   * the failure the ceiling exists to prevent.
   */
  const startupController = new AbortController()
  let startingSession = true
  let requestCancel: () => void = () => {}
  /** Replaced, with its resolver, when a stall retry sends a second prompt: each prompt has its own grace. */
  let cancelRequested = new Promise<void>((resolve) => {
    requestCancel = resolve
  })
  /** A `session/cancel` went out for the prompt in flight; read, and reset, when it answers. */
  let cancelSent = false
  /**
   * Tell the agent to stop, in the order that lets it stop cleanly.
   *
   * **The parked asks go first.** An agent blocked on
   * `session/request_permission` cannot act on a `session/cancel` it has not
   * read: it is inside a request, waiting for us. Releasing the parks answers
   * that request with a refusal, the agent unwinds, and the pending
   * `session/prompt` then comes back `cancelled` inside the grace — so a Stop
   * pressed while a permission block is on screen ends the turn instead of
   * timing out and killing a perfectly good process. The old OpenCode runner
   * posted the same refusal from its teardown, for the same reason.
   *
   * `open` is closed first, before the release: an ask the turn's own ending
   * settles was answered by nobody, and the terminal event posted above this
   * driver already says the park is gone. The `finally` closes it again and
   * sweeps whatever a later ask parked.
   *
   * `session/cancel` is a notification, so nothing here waits. A connection
   * that has already died has nothing to tell, which is why the rejection is
   * swallowed rather than reported.
   */
  const askAgentToStop = (): void => {
    silentWatch.stop()
    closeSteering()
    turn.open = false
    // **Only the user's Stop, not the ceiling.** The ceiling shares this
    // function, and a park it releases genuinely *was* never answered in time —
    // which is what the expiry wording says. Claiming the user stopped a turn
    // they left running for twenty minutes is the same kind of wrong this note
    // exists to avoid.
    if (!hitCeiling) turn.stopping = true
    for (const [, cancel] of turn.parked) cancel()
    turn.parked.clear()
    if (sessionId) {
      cancelSent = true
      void connection?.cancel(sessionId).catch(() => {})
    }
    startupController.abort()
    if (startingSession) {
      // This turn's own hold is not another owner; a sibling turn's is.
      // A process other turns are using is left as it is: at worst it keeps a
      // session nobody resumes. Retiring it would make every new turn on this
      // agent wait for those other turns to drain (see the pool's `acquire`).
      const shared = deps.pool.hasOtherOwners?.(agent.id, holdingProcess ? 1 : 0)
      if (!shared) {
        deps.pool.retire(agent.id)
        void connection?.dispose()
      }
    }
    requestCancel()
  }

  let ceiling: ReturnType<typeof setTimeout> | undefined
  const startCeiling = (): void => {
    clearTimeout(ceiling)
    ceiling = setTimeout(
      () => {
        hitCeiling = !input.signal.aborted
        ceilingReached = hitCeiling
        askAgentToStop()
      },
      deps.turnCeilingMs ?? ACP_TURN_CEILING_MS
    )
    ceiling.unref?.()
  }
  startCeiling()
  /** The wait for the agent's process outlasted its own limit. */
  let waitedTooLong = false
  /**
   * Time spent waiting for other chats' turns is theirs, not this turn's: the
   * ceiling starts over after it. The wait has a limit of its own, a minute past
   * the ceiling of the turns it waits for (they stop and let go first), so
   * turns waiting on each other across agents end too.
   */
  const onProcessWait = (reason: AcpWaitReason | null): void => {
    if (reason !== null) {
      clearTimeout(ceiling)
      ceiling = setTimeout(() => {
        waitedTooLong = true
        askAgentToStop()
      }, deps.turnCeilingMs ?? ACP_TURN_CEILING_MS + 60_000)
      ceiling.unref?.()
    } else if (!startupController.signal.aborted) startCeiling()
    ctx.turnModel?.waiting(reason)
  }
  // Stopped the ceiling's way, and failed with its own sentence. Only on an
  // engine whose launcher asks for it (see `acpToolStall.ts`).
  const stallMs = toolStallMsFor(deps, ctx.launcherId)
  /** The call the watch fired on, for the retry's log line. */
  let stalledCall: string | null = null
  const watchStalls = (): ToolStallWatch => createToolStallWatch({
    ms: stallMs,
    waiting: () => turn.parked.size > 0 || conductor?.hasCalls() === true,
    onStall: (call) => {
      if (!turn.open || input.signal.aborted) return
      logger.warn('an ACP agent stalled preparing a tool call; the turn was stopped', {
        agentId: agent.id, chatId, sessionId, toolCallId: call.toolCallId, kind: call.kind, retried
      })
      stalled = true
      stalledCall = call.toolCallId
      hitCeiling = true
      askAgentToStop()
    }
  })
  /** A fresh watch for the retry's prompt: a watch that fired never fires again. */
  let stallWatch = watchStalls()
  /**
   * Close, as failed, the refused tool calls a prompt that ended `cancelled`
   * left open (Codex leaves its refused `apply_patch` `in_progress`): that
   * prompt will never report them, and the turn goes on. **Only those**: any
   * other call still open — a subagent, a Codex async task, an OpenCode child
   * session, a Cinna tool the conductor runs — may still be running, and its
   * own update closes it.
   */
  const closeRefusedTools = (denied: readonly AcpDenial[]): void => {
    for (const denial of denied) {
      const toolCallId = denial.callId
      if (!toolCallId || !toolsInFlight.has(toolCallId)) continue
      const frame = {
        sessionId: sessionId ?? '',
        update: {
          sessionUpdate: 'tool_call_update' as const, toolCallId, status: 'failed' as const,
          rawOutput: DENIAL_TOOL_RESULT[denial.reason]
        }
      }
      trackToolCall(frame)
      emit(stream.apply(frame).message)
    }
  }
  /**
   * Release the asks still parked when the engine ended its prompt and the
   * turn goes on: the engine abandoned those requests, so they must not stay
   * answerable (an answer would land in the next prompt's refusals) or keep
   * the stall watch waiting. Released as {@link askAgentToStop} releases them,
   * and marked `released` so each settles as not answered rather than as a
   * refusal or an expiry.
   */
  const releaseAbandonedAsks = (): void => {
    turn.open = false
    for (const [requestId, cancel] of turn.parked) {
      turn.released.add(requestId)
      cancel()
    }
    turn.parked.clear()
    turn.open = true
  }
  /**
   * The error of a turn the stall watch or the ceiling stopped, or none. **The
   * user's Stop wins**: one pressed after either fired, while the agent still
   * had its grace to answer the cancel, ends the turn canceled as any Stop does.
   */
  const stopError = (): string | undefined =>
    input.signal.aborted || !hitCeiling ? undefined : ceilingMessage(stalled ? stallMs : null, retried)

  const startCanceled = cancelRequested.then(() => { throw new Error('The agent was stopped before its prompt started.') })
  // The rejection is also observed when a completed turn never needed it.
  void startCanceled.catch(() => {})
  const duringStart = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, startCanceled])
  const releaseHold = deps.pool.hold(agent.id)
  holdingProcess = true
  const release = (): void => {
    holdingProcess = false
    releaseHold()
  }
  const onAbort = (): void => askAgentToStop()
  input.signal.addEventListener('abort', onAbort, { once: true })
  let unbind: (() => void) | undefined
  /**
   * Arm the between-turn listener for the session this turn ends on (the one
   * it created or loaded) and for the remembered one it took the observer
   * from, unless that one turned out to be gone. A remembered session this
   * turn replaced — an engine that cannot load sessions starts a fresh one —
   * still lives in the process and may still be running background work, so
   * it is listened to until the process goes, under the same chat, which is
   * what lets forgetting the chat drop it too.
   */
  const listenBetweenTurns = (): void => {
    if (!connection || input.nested) return
    const keep = new Set<string>()
    if (sessionId) keep.add(sessionId)
    if (suspended && !rememberedGone) keep.add(suspended)
    for (const id of keep) {
      try {
        ctx.observers.arm(connection, {
          agentId: agent.id,
          chatId,
          sessionId: id,
          launcherId: ctx.launcherId,
          ...(input.runScope ? { profileUserId: input.runScope.profileUserId, settingsUserId: input.runScope.settingsUserId } : {})
        }, {
          userId: ctx.userId,
          agent,
          runtime,
          plan,
          launcherId: ctx.launcherId,
          ...(input.runScope ? { runScope: input.runScope } : {}),
          ...(input.unattended ? { unattended: true } : {}),
          toolCalls: toolCallsSeen
        })
      } catch (err) {
        logger.warn('could not listen to an ACP session between turns', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }
  /** The remembered session whose between-turn observer this turn took down. */
  let suspended: string | null = null
  /** From the first `session/prompt` on: what arrives is this turn's prompt's, not the load's or the held traffic's. */
  let promptInFlight = false
  /**
   * Sends what unmatched OpenCode children still hold; set once the prompt is
   * about to go out. `answered`: only those no running child's calls may name yet.
   */
  let drainOpencodeChildren = (_answered?: boolean): void => {}
  /**
   * The hub items (`<root session>:<child session>`) of the subagents a
   * `subagent_spawned` announced while this turn's prompt was in flight, at any
   * depth and resumed generations included: the only ones the Claude turn-end
   * safety net may end ({@link endSubagentsLeftRunning}).
   */
  const spawnedThisTurn = new Set<string>()
  /**
   * The session's live background tasks as the last `background_tasks_changed`
   * this turn saw (held ones replayed into it included) listed them; null when
   * none came. The safety net never ends a subagent still listed.
   */
  let liveBackground: ReadonlySet<string> | null = null
  /**
   * What that observer held for a follow-up turn that had not opened yet.
   * It is this turn's: replayed once the session is this turn's again (after
   * the load, so the replay gate does not drop it), refused if the session
   * turned out to be gone.
   */
  let held: HeldHandover | null = null
  /** The remembered session turned out to be gone; nothing to listen to. */
  let rememberedGone = false

  try {
    conductor = await deps.prepareConductor?.(ctx.userId, agent, { ...input, flush: () => { accumulator.breakContinuation(); input.flush?.() } }, plan, (outcome) => {
      if (ctx.conductorOutcome) return
      ctx.conductorOutcome = outcome
      setTimeout(() => { if (turn.open) askAgentToStop() }, 0)
    }, () => ctx.observers.wake(chatId, agent.id))
    ctx.offersCinnaTool = conductor?.offers ? (toolName) => conductor?.offers?.(toolName) === true : undefined
    ctx.cinnaTools = conductor
    // A chat runtime's conductor hides a Code Mode call that ran its tools alone.
    if (conductor?.ownsCodeModeCalls) stream.deferCodeModeCalls()
    if (conductor?.session) ctx.sessionSlot = conductor.session
    /**
     * **A listener added to an already-aborted signal never fires**, and
     * everything before this point can await — planning walks the login-shell
     * PATH and may write a config. A cancellation in that window used to be
     * dropped entirely, and the turn ran to completion on the user's plan
     * after they had stopped it.
     */
    if (input.signal.aborted) {
      logger.info('an ACP turn was stopped before it started', { agentId: agent.id, chatId })
      return { text: '', parts: [], notices: [], taskState: 'canceled', stopReason: 'canceled' }
    }

    try {
      runtime.validate(chatId)
      connection = await duringStart(deps.pool.acquire(agent.id, plan.spec, plan.init, startupController.signal, onProcessWait, chatId))
      ctx.launched?.set(agent.id, { key: plan.spec.key, engine: ctx.launcherId, keyParts: plan.keyParts ?? { launcher: plan.spec.key, credentials: null } })
      watchConnectionAuth(connection)
      // The session is this turn's until it answers again (see `MeasurableSession`).
      const known = ctx.measurable?.get(chatId)
      if (known) known.answered = false
      try { runtime.validate(chatId) } catch (error) { deps.pool.retire(agent.id); throw error }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // A vault engine's stderr is the vault's: it goes only into the error
      // row's details (`raw`), which a vault chat journals into the vault —
      // never into this computer's log, the sentence or the job run (D23).
      const said = plan.spec.vault ? withoutStderrTail(message) : message
      logger.warn('an ACP agent’s process would not start', { agentId: agent.id, error: said })
      if (waitedTooLong && !input.signal.aborted) return fail('This agent’s other work did not finish, so your message was not sent. Stop that work, then send it again.')
      return input.signal.aborted ? finish(ctx, accumulator, sessionId, undefined) : fail(plan.spec.remote ? `Could not connect to the remote ACP agent: ${said}` : startFailureMessage(ctx.launcherId, said), message)
    }

    const live = connection
    const frames = new SubagentFrames((id) => ctx.activity.lookup(live, id))
    // A nested turn's chat is doing one thing, running an agent, and its own run says so.
    const tellActivity = input.nested ? () => {} : liveActivityWatch(deps, chatId)
    /**
     * The load replay's own subagent sessions (Claude names them
     * `<session>:replay-subagent:<call>`), routed to the bound session for the
     * replay only: their traffic is then dropped with the rest of the replay,
     * instead of waiting in the pre-bind pen and being reported as traffic
     * nobody bound. No activity item is made for them.
     */
    const replayAliases: (() => void)[] = []
    const aliasReplayChild = (notification: SessionNotification): void => {
      const child = spawnedSubagent(notification)
      if (!child || child.sessionId === notification.sessionId) return
      try {
        replayAliases.push(live.aliasSession(child.sessionId, notification.sessionId))
      } catch (err) {
        logger.warn('a replayed subagent session could not be routed to its parent', { error: String(err) })
      }
    }
    const handlers = {
      onUpdate: (notification: SessionNotification): void => {
        deps.recordModelCatalog?.(input.runScope?.profileUserId ?? ctx.userId, ctx.launcherId, notification.update, plan.spec.vault?.vaultId)
        // The load replay, dropped whole: see the header. Not even the mode
        // it reports is read, and that is deliberate rather than an oversight —
        // the mode a *loaded* session comes back in is the one it was left in,
        // and the setup that follows overwrites it before the first prompt, so
        // reading it here would only give the fallback notice a stale value to
        // compare against.
        if (turn.replaying) { aliasReplayChild(notification); return }
        stallWatch.heard()
        silentWatch.heard()
        // OpenCode child frames held for want of a lane, released by this one: folded after it.
        const released = ctx.launcherId === 'opencode'
          ? opencodeChildrenFor(ctx.activity, live, notification.sessionId, { chatId, agentId: agent.id }).observe(notification)
          : []
        observeActivity(ctx.activity, live, notification, { chatId, agentId: agent.id })
        if (promptInFlight) noteSpawned(ctx.activity, live, notification, spawnedThisTurn)
        ctx.titles?.observe(titleScope(), notification)
        // A subagent's call the agent no longer announces is written in first.
        conductor?.observe?.(notification)
        for (const frame of frames.expand(notification)) {
          if (frame.update.sessionUpdate === 'tool_call' || frame.update.sessionUpdate === 'tool_call_update') {
            toolCallsSeen.add(frame.update.toolCallId)
          }
          trackToolCall(frame)
          tellActivity(frame)
          const update = stream.apply(frame)
          if (update.modeId) reportedMode = update.modeId
          ctx.telemetry?.model(update.selectedModel)
          // Only the session's own readings: a child session's (a subagent's)
          // context is not this one's.
          if (update.telemetry && sessionId && frame.sessionId === sessionId) ctx.telemetry?.frame(live, sessionId, update.telemetry)
          emit(update.message)
          // After the call is tracked, so a turn that starts with a tool call
          // opens its window withdrawn rather than offering and withdrawing.
          if (TURN_CONTENT.has(frame.update.sessionUpdate)) { primeSession(ctx); openSteering() }
        }
        for (const frame of released) handlers.onUpdate(frame)
      },
      onPermission: (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
        stallWatch.heard()
        silentWatch.heard()
        return answerPermission(deps, ctx, { stream, emit, turn }, params).finally(stallWatch.heard)
      },
      onElicitation: (params: CreateElicitationRequest): Promise<CreateElicitationResponse> => {
        stallWatch.heard()
        silentWatch.heard()
        return answerElicitation(deps, ctx, { stream, emit, turn }, params).finally(stallWatch.heard)
      },
      onExtNotification: (method: string, params: Record<string, unknown>): void => {
        if (turn.replaying) return
        // An OpenCode subagent's traffic: folded as the root session's own frames, in the spawning call's lane.
        const child = childUpdateOf(method, params)
        if (child) {
          for (const frame of opencodeChildrenFor(ctx.activity, live, child.rootSessionId, { chatId, agentId: agent.id }).expand(child)) handlers.onUpdate(frame)
          return
        }
        if (method === AUTH_STATUS_METHOD) noteConnectionAuth(live, params)
        if (sessionId && params.sessionId === sessionId) {
          silentWatch.heard()
          liveBackground = backgroundTaskIds(method, params) ?? liveBackground
        }
        const update = stream.applyExt(method, params)
        // Claude's raw stream: the session's own frames only (a subagent's
        // arrive under the parent's id and say so themselves).
        if (update.sdk && sessionId && update.sdk.sessionId === sessionId) ctx.telemetry?.sdk(live, sessionId, update.sdk)
        emit(update.message)
      }
    }

    const remembered = conductor?.freshSession ? null : ctx.sessionSlot ? ctx.sessionSlot.read() : runtime.readSession(chatId)
    const sessionParams = newSessionParams(plan, sessionCwd)
    // Marked live once this connection holds the session's query under these params (see `isSessionLive`).
    const fingerprint = sessionFingerprint(sessionParams)
    const canLoad = connection.initialized.agentCapabilities?.loadSession === true
    // Taken before `session/load` or `session/new` can make the engine list:
    // only a list after this mark is this session's (`awaitCinnaTools`).
    const cinnaUrl = cinnaDescriptorUrl(plan.session.mcpServers)
    // A remote agent cannot reach the loopback server, so it is never waited on.
    const toolsMark = cinnaUrl !== null && plan.awaitMcpTools && !plan.spec.remote && conductor?.toolsListings ? conductor.toolsListings() : null
    // Before anything that can produce traffic for it: from here the session's
    // traffic is this turn's (the load replay included), and the pen only
    // keeps it for the bind while nobody observes the session.
    if (remembered) {
      held = ctx.observers.suspend(connection, remembered)
      if (held) suspended = remembered
    }

    if (plan.spec.remote && remembered && remoteSessions.get(connection)?.has(remembered)) {
      sessionId = remembered
      unbind = connection.bindSession(remembered, handlers)
    } else if (plan.spec.remote && remembered && !canLoad) {
      return fail('This ACP server cannot reload sessions after disconnecting. Start a new chat.')
    }

    if (!sessionId && remembered && canLoad) {
      // **The gate closes before the bind, not after it.** `bindSession`
      // flushes the pre-bind pen *synchronously*, and the pen for this very
      // session id can be holding the tail of the previous turn — a stop, then
      // a resend in the same chat inside the pen's window, and the last chunks
      // of the turn the user stopped would be folded into this one's message.
      turn.replaying = true
      unbind = connection.bindSession(remembered, handlers)
      try {
        runtime.validate(chatId)
        const loaded = await duringStart(connection.loadSession({
          sessionId: remembered,
          ...sessionParams
        }))
        deps.recordModelCatalog?.(input.runScope?.profileUserId ?? ctx.userId, ctx.launcherId, loaded, plan.spec.vault?.vaultId)
        runtime.validate(chatId)
        sessionId = remembered
        // Not prompted on this connection yet, or loaded under other params: the
        // adapter started a fresh query over the restored history, and every
        // running total (cost, per-model cost, API time) starts at 0 — not
        // restored, as observed on 2026-09-30 with claude 2.1.276 and
        // claude-agent-acp 0.76.0 (see `TurnTelemetry.session`).
        ctx.telemetry?.session(remembered, false, fingerprint, connection, !isSessionLive(connection, remembered, fingerprint))
        // From here this connection's readings describe the adapter's query for
        // the session, zeroed or not: a turn that fails after taking a reading
        // must not have the next turn zero it again and count it twice.
        noteSessionLive(connection, remembered, fingerprint)
        offeredConfig = (loaded as { configOptions?: unknown } | null)?.configOptions
        ctx.telemetry?.model(selectedModelOf(offeredConfig))
      } catch (err) {
        // **A remembered session is verified by use, not by a probe** — there
        // is nothing to ask. A load against a session the engine has forgotten
        // fails, and the right answer is to start a fresh one and carry on
        // without explaining: the user asked a question, not to be told about
        // our bookkeeping. Nothing has streamed yet, because the replay gate
        // was closed for exactly this window.
        if (plan.spec.remote) { rememberedGone = true; unbind(); throw err }
        // **A load refused for the login is not a session that is gone.** The
        // turn fails with the launcher's sentence, as a refused `session/new`
        // does, and the remembered session stays the chat's: after the Log in
        // the next turn loads it again instead of starting over.
        const signedOut = startupController.signal.aborted ? null : await turnLoginGone(deps, ctx, plan, err)
        if (signedOut) {
          logger.warn('the remembered ACP session could not be loaded: the login is gone', { agentId: agent.id, chatId })
          reportLoginLost(deps, agent, ctx.launcherId, plan)
          unbind()
          unbind = undefined
          return fail(signedOut, err instanceof Error ? err.message : String(err))
        }
        logger.info('the remembered ACP session was gone; starting a fresh one', {
          agentId: agent.id,
          chatId,
          error: err instanceof Error ? err.message : String(err)
        })
        // A Stop during the load lands here too; that session is not gone.
        if (!startupController.signal.aborted) rememberedGone = true
        unbind()
        unbind = undefined
      } finally {
        turn.replaying = false
        for (const unalias of replayAliases.splice(0)) unalias()
      }
    }

    if (startupController.signal.aborted) throw new Error('The agent was stopped before its prompt started.')
    if (!sessionId) {
      freshSession = true
      // A session recreated under an unchanged digest (its load failed) is as
      // empty as any other: only taking its prompt marks it current again.
      conductor?.sessionLost?.()
      try {
        runtime.validate(chatId)
        const created = await duringStart(connection.newSession(sessionParams))
        deps.recordModelCatalog?.(input.runScope?.profileUserId ?? ctx.userId, ctx.launcherId, created, plan.spec.vault?.vaultId)
        runtime.validate(chatId)
        sessionId = created.sessionId
        noteSessionLive(connection, sessionId, fingerprint)
        ctx.telemetry?.session(sessionId, true, fingerprint, connection)
        offeredConfig = (created as { configOptions?: unknown }).configOptions
        ctx.telemetry?.model(selectedModelOf(offeredConfig))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logger.warn('an ACP session could not be created', { agentId: agent.id, error: message, code: acpErrorCode(err) })
        if (input.signal.aborted) return finish(ctx, accumulator, sessionId, undefined)
        // A login that is gone is not a start failure: say what to do about it.
        const signedOut = plan.spec.remote ? null : await turnLoginGone(deps, ctx, plan, err)
        if (signedOut) reportLoginLost(deps, agent, ctx.launcherId, plan)
        return fail(signedOut ?? (plan.spec.remote ? `Could not connect to the remote ACP agent: ${message}` : startFailureMessage(ctx.launcherId, message)), message)
      }
      // Bound on the response, which is why the connection buffers what
      // arrived before the bind: `available_commands_update` lands in the same
      // read as the answer often enough that a turn binding here would
      // otherwise never see it.
      unbind = connection.bindSession(sessionId, handlers)
      // **Saved now, not at the exit.** A direct chat sends no catch-up packet,
      // so this id is the only thing that carries the conversation into the
      // next turn — and a turn the app is quit under (parked on a question,
      // minutes into its tool calls) never reaches `finish`. Without this the
      // next turn opened a fresh session and the agent remembered nothing.
      // A session whose first prompt carries the instructions is saved as soon
      // as the agent starts on that prompt instead (`primeSession`), which is
      // still before any tool call or question it could be quit under.
      if (plan.firstPromptPreamble) ctx.withheldSession = sessionId
      else rememberSession(ctx, sessionId)
    }

    if (held) {
      const taken = held
      held = null
      if (sessionId === suspended) taken.replay(handlers)
      else taken.refuse()
    }

    if (plan.spec.remote) {
      const known = remoteSessions.get(connection) ?? new Set<string>()
      known.add(sessionId)
      remoteSessions.set(connection, known)
    }

    /**
     * **The baseline is dropped here, before anything is set.**
     *
     * A session reports the mode it *starts* in — `session/new` answers with it,
     * and a loaded session comes back in whatever it was left in — and comparing
     * that against the mode we are about to ask for would put the fallback
     * notice on every single turn: asked for `auto`, told `default` by a
     * notification that predates the request. Measured exactly that way. Only a
     * mode reported from the setup onwards is evidence about the setup, and the
     * reset is before the call rather than after it because the acknowledging
     * notification can race its own response.
     */
    reportedMode = null

    try {
      runtime.validate(chatId)
      const fallback = await duringStart(
        applySetup(connection, sessionId, plan, offeredConfig, agent.id, (config) =>
          ctx.telemetry?.model(selectedModelOf(config)), ctx.launcherId
        )
      )
      runtime.validate(chatId)
      if (plan.setup.modelDeclared) noteModelFallback(fallback, ctx.launcherId, connection, chatId, stream, emit)
    } catch (err) {
      if (input.signal.aborted || hitCeiling) {
        unbind?.()
        return finish(ctx, accumulator, sessionId, stopError())
      }
      // **A refusal, not a warning.** The launcher's setup is what makes the
      // desktop's own choices true: OpenCode's `mode` selects the agent
      // definition (without it the turn runs the engine's stock coding agent in
      // the user's folder), and Claude's `session/set_mode` is the only thing
      // that overrides a `defaultMode` from the user's settings — which can be
      // `bypassPermissions`. Running the turn anyway would run it under a
      // policy nobody chose.
      const message = err instanceof Error ? err.message : String(err)
      logger.error('an ACP session would not accept its setup', {
        agentId: agent.id,
        launcher: ctx.launcherId,
        error: message
      })
      unbind?.()
      // Through `finish`, so the session this turn *did* create is recorded.
      // A bare failure leaves it behind engine-side and mints another on every
      // retry, and the chat never gets a `contextId` to continue from.
      return finish(
        ctx,
        accumulator,
        sessionId,
        'This agent could not be set up for the turn.',
        message
      )
    }

    if (toolsMark !== null && cinnaUrl !== null && conductor) {
      try {
        await duringStart(awaitCinnaTools(connection, cinnaUrl, conductor, toolsMark, {
          waitMs: deps.cinnaToolsWaitMs ?? CINNA_TOOLS_WAIT_MS, settleMs: plan.awaitMcpTools?.settleMs ?? 0, agentId: agent.id, chatId,
          refreshMark: conductor.freshSession ? conductor.toolsRefreshMark ?? null : null, signal: input.signal
        }))
      } catch {
        // Stopped, or the ceiling, while waiting: the same as during the setup.
        unbind?.()
        return finish(ctx, accumulator, sessionId, stopError())
      }
    }

    // **Checked again here.** Everything since the first check awaited — a
    // spawn, `session/new`, the setup calls — and that is one to two seconds in
    // which a Stop lands with `sessionId` still null, so `askAgentToStop` had
    // nothing to cancel. Sending the prompt anyway would start the agent on work
    // the user cancelled and then kill its process three seconds later, leaving
    // an empty reply and a cold start for the next turn.
    if (input.signal.aborted) {
      logger.info('an ACP turn was stopped before its prompt was sent', {
        agentId: agent.id,
        chatId
      })
      unbind?.()
      return finish(ctx, accumulator, sessionId, undefined)
    }

    try {
      runtime.validate(chatId)
      startingSession = false
      const promptTurn: AcpPromptTurn = { agent, runtime, plan, cwd: sessionCwd }
      const prompt = deps.buildPrompt ? await deps.buildPrompt(ctx.userId, input, connection, promptTurn) : textPrompt(input)
      if (freshSession && !input.nested && input.runScope && deps.replayTranscript) {
        const transcript = await deps.replayTranscript(chatId, input.messageId, connection, input.runScope.profileUserId, agent.id, promptTurn)
        if (typeof transcript === 'string') { if (transcript) prompt.unshift({ type: 'text', text: transcript }) }
        else prompt.unshift(...transcript)
      }
      // A new session's instructions, for an engine whose only channel is the
      // first prompt. Never on a loaded session: its history already holds them,
      // because only a session that took this prompt is saved (`withheldSession`).
      if (freshSession && plan.firstPromptPreamble) prompt.unshift({ type: 'text', text: plan.firstPromptPreamble })
      ctx.titles?.prompted(titleScope(), prompt)
      void reportLauncherAuth(deps, ctx)
      if (ctx.launcherId === 'opencode') endOpencodeChildrenLeftRunning(deps, ctx.activity, connection, { chatId, agentId: agent.id, sessionId })
      // Taken now, not when the prompt ends: a process that exits closes its
      // feed, and the lookup would find nothing to drain.
      const opencodeChildren = ctx.launcherId === 'opencode'
        ? opencodeChildrenFor(ctx.activity, connection, sessionId, { chatId, agentId: agent.id })
        : undefined
      // No call names an OpenCode child any more: what one still holds goes out
      // in a lane of its own. On every end of the prompt — an answer, a cancel
      // the agent never acknowledged, a failure — while the transcript can
      // still take it; a repeat drains nothing.
      drainOpencodeChildren = (answered = false) => {
        try {
          for (const frame of opencodeChildren?.drain(answered) ?? []) handlers.onUpdate(frame)
        } catch (err) {
          logger.warn('the held updates of an OpenCode subagent could not be written', { agentId: agent.id, chatId, error: String(err) })
        }
      }
      promptInFlight = true
      let answer = await promptWithCancelGrace(
        deps,
        connection,
        { sessionId, prompt },
        cancelRequested,
        agent.id,
        () => { ctx.turnModel?.sent(); ctx.telemetry?.started(); armSteering(); silentWatch.start() }
      ).finally(() => { silentWatch.stop(); return settleSteering() })
      const answered = (reply: NonNullable<typeof answer>, on: AcpConnection, session: string): void => {
        if (cancelSent) {
          cancelSent = false
          stopCodexSubagents(ctx.activity, ctx.launcherId, on, session)
        }
        // A background child still running may yet name its own children: those stay held.
        drainOpencodeChildren(true)
        ctx.telemetry?.answered(reply)
        noteSessionLive(on, session, fingerprint)
        // Re-inserted, so the map runs oldest answer first (`planUsage` asks the newest first).
        ctx.measurable?.delete(chatId)
        ctx.measurable?.set(chatId, {
          connection: on, sessionId: session, fingerprint, agentId: agent.id, launcherId: ctx.launcherId, specKey: plan.spec.key, runtime, answered: true
        })
      }
      if (answer) { primeSession(ctx); answered(answer, connection, sessionId) }
      // Only a session that took its prompt — the transcript replay with it —
      // is marked current. One that failed before that must be replaced and
      // replayed again, not loaded empty on the next turn.
      if (answer) conductor?.sessionReady?.()
      /**
       * **After every prompt, at most one of two follow-ups** on the same
       * session, inside the same Cinna turn: its events keep streaming into
       * this turn's message, and the last prompt's outcome is the turn's. One
       * loop, so a prompt either sends — the first or any follow-up — gets the
       * same checks; the stall retry is looked at first, and a prompt that
       * stalled is never also continued (a stall sets `hitCeiling`).
       *
       * **One automatic retry after a stall** (see `acpToolStall.ts`), once per
       * turn, only when the session ended its prompt inside the grace — so the
       * session and its process are still good; `end_turn` after our cancel
       * counts as the same acknowledgement as `cancelled` — and nothing else
       * ended the turn: not the user's Stop, not the real ceiling (whose clock
       * keeps running from the turn's start), not a trusted task control. What
       * a stopped prompt changed is put back for the retry — the turn is open
       * again for asks, the cancel and its grace are armed afresh, and a new
       * stall watch runs (a watch that fired never fires again). The retry's
       * prompt is only the retry sentence; nothing queued goes into it.
       *
       * **A refusal is not a stop.** Codex and OpenCode 2 end their prompt
       * `cancelled` when Cinna refuses an ask, where Claude Code tells the model
       * and keeps going; read as it stands, one Deny would end the turn as if
       * the user had pressed Stop. So a prompt that came back `cancelled` when
       * Cinna asked for no cancel — no Stop, no ceiling or stall (`hitCeiling`),
       * no trusted task control — and during which Cinna refused at least one
       * ask (`AcpTurn.denials`; an expiry is not one) is followed by
       * {@link DENIAL_CONTINUE_PROMPT}, at most {@link DENIAL_CONTINUE_LIMIT}
       * times; past that the turn ends as a cancelled prompt does. Asks the
       * engine left parked are released first (it abandoned them), and the
       * refused calls it left open are closed as failed, so they do not run on
       * in the transcript. Nothing was cancelled, so the turn is still open and
       * its cancel unarmed; the cancel and stall watch are re-armed anyway.
       *
       * **Steering is not reopened** for either: its window closed with the
       * first prompt, `onSent` is not called again, and a message sent during a
       * follow-up queues and drains after the turn, as one sent while a call is
       * in flight does.
       */
      let continued = 0
      for (;;) {
        if (!answer) break
        let followUp: string
        if (stalled && !retried && (answer.stopReason === 'cancelled' || answer.stopReason === 'end_turn') && !ceilingReached &&
          !input.signal.aborted && !ctx.conductorOutcome) {
          retried = true
          logger.info('stalled tool call, retrying once', { agentId: agent.id, chatId, sessionId, toolCallId: stalledCall })
          emit(stream.note(TOOL_STALL_RETRY_NOTICE).message)
          stalled = false
          hitCeiling = false
          turn.open = true
          turn.stopping = false
          followUp = TOOL_STALL_RETRY_PROMPT
        } else if (answer.stopReason === 'cancelled' && turn.denials.length > 0 && continued < DENIAL_CONTINUE_LIMIT &&
          !turn.stopping && !hitCeiling && !ceilingReached && !input.signal.aborted && !ctx.conductorOutcome) {
          continued++
          const denied = turn.denials
          logger.info('an ACP prompt ended on a refused ask; continuing the turn', {
            agentId: agent.id, chatId, sessionId, denials: denied.length, continuation: continued
          })
          releaseAbandonedAsks()
          closeRefusedTools(denied)
          followUp = DENIAL_CONTINUE_PROMPT(denied)
        } else break
        turn.denials = []
        cancelRequested = new Promise<void>((resolve) => { requestCancel = resolve })
        stallWatch.stop()
        stallWatch = watchStalls()
        answer = await promptWithCancelGrace(
          deps,
          connection,
          { sessionId, prompt: [{ type: 'text', text: followUp }] },
          cancelRequested,
          agent.id
        )
        if (answer) answered(answer, connection, sessionId)
      }
      if (!answer) {
        drainOpencodeChildren()
        // The grace expired: the agent never acknowledged the cancel. What was
        // streamed is kept, and a stop the user asked for is not an error — but
        // a *ceiling* that had to give up this way is, because nobody asked.
        logger.warn('an ACP agent did not acknowledge a cancel; its process was retired', {
          agentId: agent.id,
          chatId,
          ceiling: hitCeiling
        })
        if (runtime.type === 'external') emit(stream.note('The local command was closed without confirmation that the remote agent stopped. Check its remote workspace before starting more work.').message)
        return finish(ctx, accumulator, sessionId, stopError())
      }
      noteModeFallback(plan, reportedMode, stream, emit)
      /**
       * What the agent said it authenticated with, when it says anything.
       *
       * The in-process Claude runner read this off the SDK's `init` message as
       * `apiKeySource` and put a **notice** in the transcript whenever it was not
       * `'none'` — because a turn billed to an account the user did not choose
       * looks exactly like a turn billed to the right one, and a log line is no use
       * to somebody who does not already suspect it. That notice was briefly lost
       * with the runner; the ACP equivalent is the adapter's `_auth/status_update`,
       * whose `authStatus.kind` is `'account'` for a subscription login (recorded:
       * `{kind:'account', label:'Claude Max', account:{plan:'max', …}}`).
       *
       * Only the kind, the label and the plan are kept. The same payload carries
       * the account's **email address**, unasked and with no way to switch it off
       * short of refusing subscription use, and `scrubbed` (`acpTelemetry.ts`) is
       * what keeps a future adapter from smuggling one into the label.
       *
       * It names no session and arrives right after `initialize`, so it is heard
       * per connection (`watchConnectionAuth`) and read from there when the turn
       * ends; one that does name this session is recorded the same way.
       */
      const reportedAuth = connectionAuthOf(connection)
      noteForeignAuth(reportedAuth, plan.expectedAuth ?? 'account', connection, chatId, stream, emit)
      if (reportedAuth) ctx.telemetry?.auth(telemetryAuthOf(reportedAuth))
      logger.info('ACP turn complete', {
        agentId: agent.id,
        chatId,
        launcher: ctx.launcherId,
        sessionId,
        stopReason: answer.stopReason
      })
      if (answer.stopReason === 'end_turn' && !turn.stopping && sessionId) {
        endSubagentsLeftRunning(deps, ctx.launcherId, { chatId, agentId: agent.id, sessionId }, spawnedThisTurn, liveBackground)
      }
      const ending = engineTurnEndError(deps, ctx, accumulator,
        turnEnding({ aborted: input.signal.aborted, hitCeiling, stopError, stopReason: answer.stopReason }))
      return finish(ctx, accumulator, sessionId, ending.error, undefined, ending.completed, ending.canceled)
    } catch (err) {
      drainOpencodeChildren()
      const message = err instanceof Error ? err.message : String(err)
      // Abort first, and the order is the point: a stop that lands mid-turn
      // takes the connection down with it, and reporting that as an error would
      // call something the user did deliberately a failure.
      if (input.signal.aborted) {
        logger.info('an ACP turn was stopped by the user', { agentId: agent.id, chatId })
        return finish(ctx, accumulator, sessionId, undefined)
      }
      if (hitCeiling) {
        logger.error('an ACP turn hit the ceiling without ending', { agentId: agent.id, chatId })
        return finish(ctx, accumulator, sessionId, ceilingMessage(stalled ? stallMs : null, retried))
      }
      logger.warn('an ACP turn failed', { agentId: agent.id, chatId, error: message })
      const signedOut = plan.spec.remote ? null : turnAuthError(deps, ctx, plan, err)
      if (signedOut) {
        reportLoginLost(deps, agent, ctx.launcherId, plan)
        return finish(ctx, accumulator, sessionId, signedOut, message)
      }
      const result = finish(ctx, accumulator, sessionId, message)
      // The adapter's structured category is authoritative. Text mentioning
      // a rate limit (for example, a tool error) must not pause the whole chat.
      if (err instanceof RequestError && err.data && typeof err.data === 'object' &&
        'errorKind' in err.data && err.data.errorKind === 'rate_limit' && !ctx.conductorOutcome) {
        return { ...result, stopReason: 'budget', error: { message, raw: message, code: 'rate_limit' } }
      }
      return result
    } finally {
      unbind?.()
    }
  } catch (error) {
    if (input.signal.aborted) return finish(ctx, accumulator, sessionId, undefined)
    return finish(ctx, accumulator, sessionId, hitCeiling ? ceilingMessage(stalled ? stallMs : null, retried) : error instanceof Error ? error.message : 'The agent could not start.')
  } finally {
    conductor?.close()
    clearTimeout(ceiling)
    stallWatch.stop()
    silentWatch.stop()
    startupController.abort()
    input.signal.removeEventListener('abort', onAbort)
    try { runtime.validate(chatId) } catch { deps.pool.retire(agent.id) }
    // Every path that bound, including a throw between the bind and the
    // prompt. Before the observer is armed: a bound turn outranks it.
    unbind?.()
    listenBetweenTurns()
    // A path that left before the session was this turn's again (a failed
    // start, a Stop during it): what the observer held goes back to it, now
    // re-armed, and may open a follow-up; the asks are refused. Refused whole
    // when the session is not listened to any more.
    if (held) {
      const left = held
      held = null
      const back = suspended !== null && !rememberedGone && connection !== undefined &&
        ctx.observers.giveBack(connection, suspended, left)
      if (!back) left.refuse()
    }
    release()
    // Every exit releases what this turn parked on. A request left registered
    // keeps `isPending` true, so a persisted block goes on rendering as
    // answerable and answering it reports success into a turn that has ended.
    turn.open = false // first, so the release below reports nothing
    for (const [, cancel] of turn.parked) cancel()
    turn.parked.clear()
  }
}

/* ---------------------------------------------------------------- follow-up */

/**
 * How long a follow-up turn may go without traffic, with no tool call open and
 * no ask parked, before it is over — the end for an engine that sends no
 * end marker (a launcher without `endsTurnsWithCostedUsage`).
 */
export const ACP_FOLLOW_UP_QUIET_MS = 10_000

/** Shown when the agent's process ends under a follow-up turn. */
export const ACP_FOLLOW_UP_EXITED = 'The agent’s process ended before it finished this work.'

/**
 * Exit listeners per connection, detachable: one `exited.then` per
 * connection, however many follow-up turns ran on it. A listener attached
 * straight to `exited` could not be removed, and would keep every finished
 * follow-up's closure alive until the process exits.
 */
const exitListeners = new WeakMap<AcpConnection, Set<() => void>>()

function onConnectionExit(connection: AcpConnection, listener: () => void): () => void {
  let listeners = exitListeners.get(connection)
  if (!listeners) {
    const created = new Set<() => void>()
    listeners = created
    exitListeners.set(connection, created)
    void connection.exited.then(() => {
      exitListeners.delete(connection)
      for (const each of [...created]) each()
      created.clear()
    })
  }
  const own = listeners
  own.add(listener)
  return () => { own.delete(listener) }
}

/** Tests only: how many exit listeners a connection still has. */
export function exitListenerCount(connection: AcpConnection): number {
  return exitListeners.get(connection)?.size ?? 0
}

/** The observers a follow-up turn's context carries: it arms and suspends nothing. */
const NO_OBSERVERS: SessionObservers = {
  wake: () => false, suspend: () => null, arm: () => {}, giveBack: () => false, forgetChat: () => {} }

/**
 * The turn-end safety net for Claude subagents. claude-agent-acp holds a
 * prompt open until the subagents spawned or resumed during that prompt have
 * settled — a turn only waits on its own subagents — so when it answers
 * `end_turn` none of those can still run. Any of them the hub still shows
 * running missed its end on the wire: it is ended `lost`, and the warn is how
 * that gets noticed. Only the subagents this turn saw spawned (`spawned`:
 * `<root session>:<child session>`, nested children and resumed generations
 * included); one an earlier prompt or a follow-up turn started may well still
 * run, and ending it would also let the idle reaper take the process. Never a
 * background shell, which legitimately outlives the turn. Never one the CLI
 * still lists live (`liveBackground`, the turn's last `background_tasks_changed`):
 * a cycle the adapter had not yet made this turn's can spawn a background
 * subagent the prompt does not wait on. Not for a Stop,
 * whose cancel the adapter answers by ending the tree itself, and not for the
 * other engines, whose prompts do not wait for their subagents.
 */
function endSubagentsLeftRunning(
  deps: Pick<AcpDriverDeps, 'activity'>,
  launcherId: AcpLauncherId,
  scope: { chatId: string; agentId: string; sessionId: string },
  spawned: ReadonlySet<string>,
  liveBackground: ReadonlySet<string> | null
): void {
  if (launcherId !== 'claude' || !deps.activity?.endAll) return
  // The item id is `<root session>:<child session>`; the child session is the task id, or a resumed run of it.
  const ids = liveBackground
    ? new Set([...spawned].filter((id) => !liveBackground.has(subagentTaskId(id.slice(id.indexOf(':') + 1)))))
    : spawned
  if (ids.size === 0) return
  try {
    const ended = deps.activity.endAll(
      { chatId: scope.chatId, agentId: scope.agentId, kind: 'subagent', ids },
      'lost'
    )
    if (ended > 0) {
      logger.warn('subagents still shown running when Claude ended its turn; ended as lost', { ...scope, count: ended })
    }
  } catch (err) {
    logger.warn('the subagents left running could not be ended', { ...scope, error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * A cancelled Codex prompt ends the session's subagents as `stopped`. Our
 * codex-acp patch passes `session/cancel` on to every subagent thread of the
 * session, at any depth, and none of them reports again on the wire — the
 * root's `wait` call is left without an update — so nothing else would end
 * them. Only after a cancel Cinna sent: a prompt Codex ends `cancelled` on a
 * refused ask stopped none of them.
 */
function stopCodexSubagents(
  registry: SessionActivityRegistry,
  launcherId: AcpLauncherId,
  connection: AcpConnection,
  sessionId: string
): void {
  if (launcherId !== 'codex') return
  try {
    registry.lookup(connection, sessionId)?.stopCodexSubagents()
  } catch (err) {
    logger.warn('the Codex subagents of a stopped turn could not be ended', { sessionId, error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * The safety net for OpenCode subagents. OpenCode reports a child session
 * (`opencode/session/child_update`) only until the next prompt on its root:
 * the new prompt replaces the watcher that sent them, so a child still open
 * then — a background one, or one whose end a Stop never brought — would show
 * running for good, and keep the idle reaper off the process. Each is ended
 * `lost` as the prompt goes out, and the warn is how that gets noticed. A
 * late end that does still arrive corrects it.
 */
function endOpencodeChildrenLeftRunning(
  deps: Pick<AcpDriverDeps, 'activity'>,
  registry: SessionActivityRegistry,
  connection: AcpConnection,
  scope: { chatId: string; agentId: string; sessionId: string }
): void {
  const children = trackedOpencodeChildren(registry, connection, scope.sessionId)
  const running = children?.running() ?? []
  if (!children || running.length === 0) return
  children.forget(running)
  if (!deps.activity?.endAll) return
  try {
    const ids = new Set(running.map((child) => `${children.rootSessionId}:${child}`))
    const ended = deps.activity.endAll({ chatId: scope.chatId, agentId: scope.agentId, kind: 'subagent', ids }, 'lost')
    if (ended > 0) {
      logger.warn('OpenCode subagents still shown running when a new prompt started; ended as lost', { ...scope, count: ended })
    }
  } catch (err) {
    logger.warn('the OpenCode subagents left running could not be ended', { ...scope, error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Note the hub item of the subagent a `subagent_spawned` announces, under the
 * feed that owns the session it arrived on (a nested child's is its root
 * session's, as in {@link observeActivity}).
 */
function noteSpawned(
  registry: SessionActivityRegistry,
  connection: AcpConnection,
  notification: SessionNotification,
  into: Set<string>
): void {
  const child = spawnedSubagent(notification)
  if (!child) return
  const owner = registry.lookup(connection, notification.sessionId)
  if (owner) into.add(`${owner.sessionId}:${child.sessionId}`)
}

/** Hand one update to the activity feed of the session it belongs to (a child's goes to its parent's). */
function observeActivity(
  registry: SessionActivityRegistry,
  connection: AcpConnection,
  notification: SessionNotification,
  scope: { chatId: string; agentId: string }
): void {
  try {
    const feed = registry.lookup(connection, notification.sessionId) ??
      registry.session(connection, notification.sessionId, scope)
    feed.observe(notification)
  } catch (err) {
    logger.warn('an activity update could not be handed on', { error: err instanceof Error ? err.message : String(err) })
  }
}

interface FollowUpWorld extends ArmedTurn {
  chatId: string
  connection: AcpConnection
  sessionId: string
  gate: FollowUpGate
  knownToolCalls: Set<string>
  parkedRuntimes: Map<string, AcpRuntimeView>
  activity: SessionActivityRegistry
  titles?: SessionTitles
}

/**
 * The end of a turn nobody prompted: a `usage_update` that carries `cost`.
 * `claude-agent-acp` sends one at every SDK result, the unprompted ones
 * included; the cost-less ones arrive two to four times inside every turn
 * (`phase0_findings.md`, C3). No prompt is in flight during a follow-up by
 * construction, so the marker cannot be a prompted turn's.
 */
function endsFollowUp(notification: SessionNotification): boolean {
  const update = notification.update as { sessionUpdate?: string; cost?: unknown }
  return update.sessionUpdate === 'usage_update' && update.cost !== undefined && update.cost !== null
}

/**
 * A turn the agent started on its own, driven to its end: the ACP half of a
 * follow-up turn (`services/followUpTurnService.ts` opens it).
 *
 * Binds handlers to the session, replays what the gate held since the
 * trigger, and folds everything through the same stream, accumulator and
 * parked-ask path as {@link runTurn} — so its rows, its asks (transcript and
 * Inbox, answered through `respond`) and its quit-time snapshot are a normal
 * turn's. There is no `session/prompt`, so the end is read off the traffic:
 * {@link endsFollowUp}, the process exiting, or the ceiling — and, only for a
 * launcher that sends no such marker, {@link ACP_FOLLOW_UP_QUIET_MS} of silence
 * with no tool call open and no ask parked. A Stop releases the parks and sends
 * `session/cancel`; an agent that does not end the turn within the cancel grace
 * ends it canceled **without** retiring the process — the process runs every
 * chat's background work, and nothing here is blocked on the agent. The
 * ceiling that has to give up that way retires it, as in a prompted turn. Holds the process against the reaper, not the turn lock: the engine
 * runs this turn whether or not we listen, and another chat's prompt on the
 * same agent is not ours to refuse for it.
 *
 * Traffic the gate held past the end marker goes back to it, and may open the
 * next follow-up. Never throws.
 */
async function runFollowUp(deps: AcpDriverDeps, world: FollowUpWorld, io: TurnIO): Promise<RunAgentTurnResult> {
  const { agent, connection, sessionId, gate, chatId } = world
  // An engine with an end marker is not ended by silence: its model may think
  // for minutes between two updates of one turn.
  const endsOnQuiet = deps.launcher(world.launcherId)?.endsTurnsWithCostedUsage !== true
  const input: RunInput = {
    chatId,
    wireContent: '',
    signal: io.signal,
    onEvent: io.onEvent,
    flush: io.flush,
    runScope: world.runScope,
    ...(world.unattended ? { unattended: true } : {})
  }
  let conductor: import('../../../services/conductorBridge').ConductorLease | undefined
  const ctx: TurnContext = {
    userId: world.userId,
    agent,
    runtime: world.runtime,
    parkedRuntimes: world.parkedRuntimes,
    observers: NO_OBSERVERS,
    activity: world.activity,
    launcherId: world.launcherId,
    plan: world.plan,
    input,
    steers: [],
    savedSession: sessionId,
    ...(world.titles ? { titles: world.titles } : {})
  }
  const telemetryEngine = telemetryEngineOf(world.launcherId)
  if (telemetryEngine) {
    ctx.telemetry = new TurnTelemetry({ engine: telemetryEngine, chatId, ...telemetrySink(deps) })
    ctx.telemetry.started()
  }
  const stream = new AcpMessageStream({ launcher: world.launcherId })
  const accumulator = new StreamPartsAccumulator({
    onToolCall: ({ name, input: toolInput }) =>
      logger.info(`tool call → ${name}`, vaultSession(world.runtime) ? {} : { input: toolInput })
  })
  io.registerSnapshot?.(() => ({
    parts: accumulator.snapshotParts({ streaming: true }),
    notices: accumulator.snapshotNotices()
  }))
  const deltaPort = { postMessage: (event: RunEvent): void => io.onEvent(event) }
  const emit: EmitMessage = (message) => {
    if (message) accumulator.ingestMessage({ ...message, parts: message.parts?.map((part) => {
      const id = part.metadata?.[TOOL_ID_METADATA_KEY]
      return typeof id === 'string' && conductor?.owns?.(id) ? { kind: 'text' as const, text: '' } : part
    }) }, deltaPort)
  }
  const turn: AcpTurn = { replaying: false, open: true, parked: new Map(), stopping: false, denials: [], released: new Set() }
  const askWorld: AskWorld = { stream, emit, turn }
  const toolsOpen = new Set<string>()
  const toolsDone = new Set<string>()

  let ended = false
  type EndedBy = 'marker' | 'quiet' | 'grace' | 'closed' | 'exited'
  // Set from the handlers; declared this way so the checks below are not narrowed away.
  let endedBy = 'marker' as EndedBy
  let hitCeiling = false as boolean
  let stalled = false as boolean
  let unbind: (() => void) | undefined
  let signalEnd!: () => void
  const over = new Promise<void>((resolve) => { signalEnd = resolve })
  // Taken now: a process that exits closes its feed before the end is heard.
  const opencodeChildren = world.launcherId === 'opencode'
    ? opencodeChildrenFor(world.activity, connection, sessionId, { chatId, agentId: agent.id })
    : undefined
  let draining = false
  const end = (why: EndedBy): void => {
    if (ended) return
    // What an unmatched OpenCode child still holds goes out in a lane of its
    // own, while the turn still takes it — as a prompt's end does. Not when
    // the traffic went elsewhere: a user turn's calls may yet name a child.
    if (opencodeChildren && why !== 'closed' && !draining) {
      draining = true
      try {
        for (const frame of opencodeChildren.drain()) handlers.onUpdate(frame)
      } catch (err) {
        logger.warn('the held updates of an OpenCode subagent could not be written', { agentId: agent.id, chatId, error: String(err) })
      } finally {
        draining = false
      }
      if (ended) return
    }
    ended = true
    endedBy = why
    // Now, not in the `finally`: what the agent sends from here on is the
    // observer's again, and may be the next follow-up.
    unbind?.()
    unbind = undefined
    signalEnd()
  }

  let quiet: NodeJS.Timeout | undefined
  const armQuiet = (): void => {
    if (ended || !endsOnQuiet) return
    if (quiet) clearTimeout(quiet)
    quiet = setTimeout(() => {
      quiet = undefined
      // A tool still running or an ask still waiting is not silence; the next
      // update (or the ask settling) starts the clock again.
      if (toolsOpen.size === 0 && turn.parked.size === 0 && !conductor?.hasCalls()) end('quiet')
      else armQuiet()
    }, deps.followUpQuietMs ?? ACP_FOLLOW_UP_QUIET_MS)
    quiet.unref?.()
  }

  let grace: NodeJS.Timeout | undefined
  let cancelSent = false
  const askAgentToStop = (ceiling: boolean): void => {
    if (ended) return
    cancelSent = true
    if (ceiling) hitCeiling = true
    else turn.stopping = true
    turn.open = false
    for (const [, cancel] of turn.parked) cancel()
    turn.parked.clear()
    void connection.cancel(sessionId).catch(() => {})
    if (grace) return
    grace = setTimeout(() => {
      if (ended) return
      if (hitCeiling && stalled) {
        // The stall watch: the turn fails here, but the process stays — other
        // chats' background work runs in it, and one stalled tool call is not
        // reason enough to take that down with it.
        logger.warn('an ACP agent did not end a stalled follow-up turn; the turn failed, the process was left running', {
          agentId: agent.id,
          chatId
        })
      } else if (hitCeiling) {
        logger.warn('an ACP agent did not end a follow-up turn at the ceiling; its process was retired', {
          agentId: agent.id,
          chatId
        })
        deps.pool.retire(agent.id)
      } else {
        // A Stop: the turn ends here, canceled. The process stays — other
        // chats' background work runs in it.
        logger.warn('an ACP agent did not end a follow-up turn after a Stop; the turn ended, the process was left running', {
          agentId: agent.id,
          chatId
        })
      }
      end('grace')
    }, deps.cancelGraceMs ?? ACP_CANCEL_GRACE_MS)
    grace.unref?.()
  }

  const stallMs = toolStallMsFor(deps, world.launcherId)
  const stallWatch = createToolStallWatch({
    ms: stallMs,
    waiting: () => turn.parked.size > 0 || conductor?.hasCalls() === true,
    onStall: (call) => {
      if (ended || io.signal.aborted) return
      logger.warn('an ACP agent stalled preparing a tool call in a follow-up turn; the turn was stopped', {
        agentId: agent.id, chatId, sessionId, toolCallId: call.toolCallId, kind: call.kind
      })
      stalled = true
      askAgentToStop(true)
    }
  })

  const frames = new SubagentFrames((id) => world.activity.lookup(connection, id))
  const tellActivity = liveActivityWatch(deps, chatId)
  const handlers: AcpSessionHandlers = {
    onUpdate: (notification) => {
      if (ended) return
      armQuiet()
      stallWatch.heard()
      conductor?.observe?.(notification)
      const released = world.launcherId === 'opencode'
        ? opencodeChildrenFor(world.activity, connection, notification.sessionId, { chatId, agentId: agent.id }).observe(notification)
        : []
      observeActivity(world.activity, connection, notification, { chatId, agentId: agent.id })
      ctx.titles?.observe({ launcherId: world.launcherId, chatId, agentId: agent.id, sessionId,
        ...(world.runScope ? { profileUserId: world.runScope.profileUserId } : {}) }, notification)
      for (const frame of frames.expand(notification)) {
        const update = frame.update
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const id = update.toolCallId
          world.knownToolCalls.add(id)
          stallWatch.track(update)
          if (update.status === 'completed' || update.status === 'failed') {
            toolsOpen.delete(id)
            toolsDone.add(id)
          } else if (!toolsDone.has(id) &&
            (update.sessionUpdate === 'tool_call' || update.status === 'pending' || update.status === 'in_progress')) {
            toolsOpen.add(id)
          }
        }
        tellActivity(frame)
        const folded = stream.apply(frame)
        ctx.telemetry?.model(folded.selectedModel)
        // No prompt response here: the costed reading is all a follow-up has.
        if (folded.telemetry && frame.sessionId === sessionId) ctx.telemetry?.frame(connection, sessionId, folded.telemetry)
        emit(folded.message)
      }
      for (const frame of released) handlers.onUpdate(frame)
      if (endsFollowUp(notification)) end('marker')
    },
    onPermission: (params) => {
      if (ended) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      armQuiet()
      stallWatch.heard()
      return answerPermission(deps, ctx, askWorld, params).finally(() => { armQuiet(); stallWatch.heard() })
    },
    onElicitation: (params) => {
      if (ended) return Promise.resolve({ action: 'cancel' })
      armQuiet()
      stallWatch.heard()
      return answerElicitation(deps, ctx, askWorld, params).finally(() => { armQuiet(); stallWatch.heard() })
    },
    onExtNotification: (method, params) => {
      if (ended) return
      const child = childUpdateOf(method, params)
      if (child) {
        for (const frame of opencodeChildrenFor(world.activity, connection, child.rootSessionId, { chatId, agentId: agent.id }).expand(child)) handlers.onUpdate(frame)
        return
      }
      const folded = stream.applyExt(method, params)
      // The raw result is where a follow-up's tokens come from.
      if (folded.sdk && folded.sdk.sessionId === sessionId) ctx.telemetry?.sdk(connection, sessionId, folded.sdk)
      emit(folded.message)
    }
  }

  const release = deps.pool.hold(agent.id)
  // It runs on the live session, so on what that session's turn was started on.
  const turnModel = beginTurnModel(deps, { agent, chatId, plan: world.plan, launcherId: world.launcherId, followUp: true })
  const ceiling = setTimeout(() => askAgentToStop(!io.signal.aborted), deps.turnCeilingMs ?? ACP_TURN_CEILING_MS)
  ceiling.unref?.()
  const onAbort = (): void => askAgentToStop(false)
  // The observers close the gate when the process exits, too, and they may
  // hear the exit first.
  const stopWatchingClose = gate.onClose(() => end(connection.alive ? 'closed' : 'exited'))
  const stopWatchingExit = onConnectionExit(connection, () => end('exited'))
  let leftover: HeldTraffic[] = []
  try {
    conductor = await deps.prepareConductor?.(world.userId, agent, { ...input, flush: () => { accumulator.breakContinuation(); input.flush?.() } }, world.plan, (outcome) => { if (ctx.conductorOutcome) return; ctx.conductorOutcome = outcome; setTimeout(() => { if (!ended) askAgentToStop(false) }, 0) }, () => gate.wake())
    ctx.offersCinnaTool = conductor?.offers ? (toolName) => conductor?.offers?.(toolName) === true : undefined
    ctx.cinnaTools = conductor
    if (conductor?.ownsCodeModeCalls) stream.deferCodeModeCalls()
    if (!connection.alive) {
      end('exited')
    } else if (!gate.pending) {
      // The traffic went elsewhere (a user turn took it) or the session is no
      // longer observed since the turn was asked for: nothing will arrive.
      end('closed')
    } else {
      // Bound before the held traffic is taken, and both synchronously:
      // nothing can arrive between them, so nothing is delivered out of order.
      unbind = connection.bindSession(sessionId, handlers)
      const items = gate.take()
      for (let i = 0; i < items.length; i++) {
        if (ended) {
          leftover = items.slice(i)
          break
        }
        try {
          deliverHeld(items[i], handlers)
        } catch (err) {
          logger.warn('a follow-up turn threw on held traffic', { agentId: agent.id, chatId, error: String(err) })
        }
      }
      if (!ended) {
        armQuiet()
        if (io.signal.aborted) askAgentToStop(false)
        else io.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    await over
  } finally {
    conductor?.close()
    clearTimeout(ceiling)
    stallWatch.stop()
    if (quiet) clearTimeout(quiet)
    if (grace) clearTimeout(grace)
    io.signal.removeEventListener('abort', onAbort)
    stopWatchingClose()
    stopWatchingExit()
    unbind?.()
    // As every turn's exit: nothing this turn parked outlives it.
    turn.open = false
    for (const [, cancel] of turn.parked) cancel()
    turn.parked.clear()
    turnModel?.end()
    release()
    gate.release(leftover)
  }

  const canceled = io.signal.aborted
  logger.info('ACP follow-up turn complete', {
    agentId: agent.id,
    chatId,
    launcher: world.launcherId,
    sessionId,
    endedBy,
    canceled,
    ceiling: hitCeiling,
    stalled
  })
  /*
    The prompted turn's order (`turnEnding`), with no prompt answer to read:
    the end marker or a quiet spell after we asked the agent to stop is its
    acknowledgement — what `cancelled`, or `end_turn` answered to our cancel,
    is for a prompted turn — and a process that exited is a stop reason of
    its own. So a Stop wins over a stall or the ceiling that fired before it,
    and a stall or the ceiling still fails a turn the agent ended cleanly.
  */
  const stopReason = endedBy === 'exited' ? 'exited' : turn.stopping ? 'cancelled' : 'end_turn'
  if (cancelSent && endedBy !== 'exited') stopCodexSubagents(world.activity, world.launcherId, connection, sessionId)
  const ending = engineTurnEndError(deps, ctx, accumulator, turnEnding({
    aborted: canceled,
    hitCeiling,
    stopError: () => ceilingMessage(stalled ? stallMs : null),
    stopReason,
    reasonError: (reason) => reason === 'exited' ? ACP_FOLLOW_UP_EXITED : undefined
  }))
  // No session to record: it is the one the chat already remembers. Its
  // telemetry is that session's, reported once, here.
  ctx.telemetry?.settle(sessionId)
  // Never `completed`: that flag only reads a handback note, and a turn
  // nobody prompted carries none.
  return finish(ctx, accumulator, null, ending.error, undefined, false, ending.canceled)
}

/**
 * `session/prompt`, with the bounded wait an abort turns it into.
 *
 * Null means the grace expired with no answer — see {@link ACP_CANCEL_GRACE_MS}
 * for why that retires the process rather than merely giving up on the promise.
 */
async function promptWithCancelGrace(
  deps: AcpDriverDeps,
  connection: AcpConnection,
  params: Parameters<AcpConnection['prompt']>[0],
  cancelRequested: Promise<void>,
  agentId: string,
  /**
   * Called once the prompt is on the wire. It arms the window mid-turn messages
   * use; the agent's first turn content, not this call, opens it.
   */
  onSent?: () => void
): Promise<Awaited<ReturnType<AcpConnection['prompt']>> | null> {
  const prompt = connection.prompt(params)
  onSent?.()
  // Nothing is bounded while the turn is simply running: an agent that takes
  // twenty minutes to think is working, and the ceiling is what covers one that
  // never finishes. The clock starts only once a cancel has been asked for.
  const grace = cancelRequested.then(
    () =>
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), deps.cancelGraceMs ?? ACP_CANCEL_GRACE_MS)
        timer.unref?.()
        // The prompt settling first makes the timer irrelevant; clearing it
        // keeps a cancelled turn from holding a handle for three seconds after
        // it has already ended.
        void prompt.then(
          () => clearTimeout(timer),
          () => clearTimeout(timer)
        )
      })
  )
  const answer = await Promise.race([prompt, grace])
  if (answer !== null) return answer
  // A promise nobody awaits still rejects; swallow it so the process does not
  // report an unhandled rejection for a turn we deliberately stopped reading.
  void prompt.catch(() => {})
  deps.pool.retire(agentId)
  return null
}

/**
 * Say, in the transcript, that the agent did not run in the mode it was given.
 *
 * Only for the mode the desktop actually promises something about: `auto` is
 * "you will not be asked", and an agent that ran in anything else asked. The
 * other direction — asked for `default`, ran in `auto` — would be far worse,
 * and is why this does not check for equality only in one direction: any
 * disagreement is reported, in the words of whichever way it went.
 *
 * A notice, not a status line, because it belongs beside the turn it describes:
 * a panel would say it once, about whichever turn ran last, on a screen the
 * user may not be looking at.
 */
function noteModeFallback(
  plan: AcpLaunchPlan,
  reportedMode: string | null,
  stream: AcpMessageStream,
  emit: EmitMessage
): void {
  const asked = plan.setup.modeId
  if (!asked || !reportedMode || asked === reportedMode) return
  emit(
    stream.note(
      asked === 'auto'
        ? `Automatic approvals are not available here, so this turn asked before each action instead (the agent ran in “${reportedMode}”).`
        : `This agent asked to run in “${asked}” and the engine ran it in “${reportedMode}” instead.`
    ).message
  )
}

/**
 * The `session/update` kinds that mean the agent has started the turn, and so
 * open its steering window. A mode, command or usage update can precede a turn
 * the agent has not registered yet, and a steer sent then finds no turn to join.
 * So can a plan: `claude-agent-acp` (0.76.0) `prompt()` republishes the tasks an
 * earlier turn left before it queues the new turn.
 */
const TURN_CONTENT: ReadonlySet<string> = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'])

/**
 * Whether the agent advertised the steering extension: top-level
 * `initialize._meta.steering.supported` (the Claude Code and Codex adapters).
 */
function advertisesSteering(connection: AcpConnection): boolean {
  const steering = connection.initialized._meta?.steering
  return !!steering && typeof steering === 'object' && (steering as { supported?: unknown }).supported === true
}

/** The chat and login pairs each connection already told about ({@link noteForeignAuth}). */
const foreignAuthNoted = new WeakMap<AcpConnection, Set<string>>()

/**
 * Say, in the transcript, that the turn was not paid for by the login the user
 * chose.
 *
 * **`expected` is the one kind that means "the login the user picked"**:
 * `account` (the install's own subscription) by default, `api_key` when
 * Claude Agent is set to an API token in Settings (`plan.expectedAuth`).
 * Anything else — an API key the environment carried in on the subscription, a
 * subscription answering in API mode, a gateway — means the person is being
 * billed somewhere they did not pick. Silence when the agent reported nothing:
 * this app never asserts a login, it only reports when the agent says otherwise.
 */
function noteForeignAuth(
  auth: ConnectionAuth | null,
  expected: 'account' | 'api_key',
  connection: AcpConnection,
  chatId: string,
  stream: AcpMessageStream,
  emit: EmitMessage
): void {
  if (!auth || auth.kind === expected) return
  // Once per chat per connection and login: the login is the connection's,
  // heard once after `initialize`, and a notice on every turn stops being
  // read. A different foreign login later (a provider update) is news again.
  let noted = foreignAuthNoted.get(connection)
  if (!noted) {
    noted = new Set()
    foreignAuthNoted.set(connection, noted)
  }
  const what = auth.label ?? auth.kind
  const key = JSON.stringify([chatId, auth.kind, what])
  if (noted.has(key)) return
  noted.add(key)
  emit(
    stream.note(
      (expected === 'api_key'
        ? `This turn did not run on the API token chosen in Settings — it reported “${what}”. `
        : `This turn did not run on the agent’s own login — it reported “${what}”. `) +
        'It may be billed to that account instead.'
    ).message
  )
}

/**
 * `session/set_mode` and `session/set_config_option`, in the order the launcher
 * gave — the model the launcher chose first, so the mode is asked of the model
 * the turn will actually run on (Claude downgrades `auto` on a model without
 * the classifier, and the fallback notice must see that).
 *
 * `onConfig` gets the config options each accepted set answers with: the model
 * a set chose is the session's from then on, and the `session/new` answer only
 * knew the server's default (Antigravity's is always its first model).
 */
async function applySetup(
  connection: AcpConnection,
  sessionId: string,
  plan: AcpLaunchPlan,
  offeredConfig: unknown,
  agentId: string,
  onConfig: (configOptions: unknown) => void,
  launcherId?: AcpLauncherId
): Promise<ModelFallback | null> {
  let fallback: ModelFallback | null = null
  // The session's config as of the last accepted set: what a model change left
  // offered (Claude rebuilds its effort levels for the model it switched to).
  let latestConfig = offeredConfig
  const noteConfig = (configOptions: unknown): void => {
    if (Array.isArray(configOptions)) latestConfig = configOptions
    onConfig(configOptions)
  }
  if (plan.setup.model) {
    fallback = await assertModel(connection, sessionId, plan.setup.model, offeredConfig, agentId, noteConfig, plan.setup.modelDeclared === true)
  }
  if (plan.setup.modeId) {
    await connection.setSessionMode({ sessionId, modeId: plan.setup.modeId })
  }
  for (const option of plan.setup.configOptions ?? []) {
    // A reset (Claude's effort `default`) only where the session offers it and is not on it already.
    if (option.reset && (!Array.isArray(latestConfig) || !configValueOffered(latestConfig, option.configId, option.value) ||
      configCurrentValue(latestConfig, option.configId) === option.value)) continue
    // An optional option the session is already on needs no call (a vault Codex
    // sends its effort every turn; a warm session usually has it already).
    if (option.optional && Array.isArray(latestConfig) && configCurrentValue(latestConfig, option.configId) === option.value) continue
    // Antigravity names its model as an optional config option rather than
    // through `setup.model`. On a runtime with a real catalogue, a model the
    // session does not offer is the same stale model `assertModel` reports.
    // Never for OpenCode: its catalogue fills in after `session/new`, so an
    // unlisted model there is the documented race, not a stale choice.
    const offered = launcherId && isStaleCheckedLauncher(launcherId) ? resolveOfferedModel(offeredConfig, option.value) : null
    const isModel = offered !== null && offered.configId === option.configId
    if (isModel && !offered.value && !fallback) {
      fallback = { requested: option.value, ranOn: ranOnLabel(offeredConfig, offered.current), kind: 'not_offered' }
    }
    // **An Antigravity tier keeps its thinking level.** A tier's id
    // (`gemini-4-hydrogen-low`) the login no longer offers is refused by the
    // server, which then runs its default level — the dearest but one. So the
    // stale id is not sent, and the session's own model is set to the tier's
    // level instead, when its thinking-level option offers it. Only for an
    // undeclared model (a declared one is the user's choice, and the chat
    // notice asks for another), and only against a non-empty list.
    if (isModel && !offered.value && offered.offered.length > 0 && launcherId === 'antigravity' && plan.setup.modelDeclared !== true) {
      await assertTierThinkingLevel(connection, sessionId, option.value, latestConfig, agentId, noteConfig)
      continue
    }
    // **After a fallback, only what the session still offers.** A declared
    // effort was chosen for the declared model; the default the turn fell back
    // to may not offer it, and it is the desktop's preference, not a policy.
    if (fallback && !isModel && option.optional && !configValueOffered(latestConfig, option.configId, option.value)) {
      logger.info('the session’s fallback model does not offer the agent’s option; leaving it to the session', {
        agentId,
        configId: option.configId,
        value: option.value
      })
      continue
    }
    const set = connection.setSessionConfigOption({
      sessionId,
      configId: option.configId,
      value: option.value
    })
    if (!option.optional) {
      noteConfig((await set)?.configOptions)
      continue
    }
    try {
      noteConfig((await set)?.configOptions)
    } catch (err) {
      if (isModel && !fallback) fallback = { requested: option.value, ranOn: ranOnLabel(offeredConfig, offered.current), kind: 'declined' }
      // See `AcpSessionSetup.configOptions`: an optional option is one the
      // session has already been told through its config, and refusing a turn
      // over a race about something already true is worse than proceeding.
      logger.info('an ACP session declined an optional config option', {
        configId: option.configId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
  return fallback
}

/**
 * Set the session's thinking-level option (category `thought_level`) to the
 * level a tier's model id ends in (`-low` / `-medium` / `-high` / `-xhigh`),
 * when the session offers that level and is not on it. Never a reason to
 * refuse the turn: a refusal or an option with no such level is logged and the
 * session keeps its own.
 */
async function assertTierThinkingLevel(
  connection: AcpConnection,
  sessionId: string,
  requested: string,
  config: unknown,
  agentId: string,
  onConfig: (configOptions: unknown) => void
): Promise<void> {
  const level = /-(low|medium|high|xhigh)$/i.exec(requested.trim())?.[1]?.toLowerCase()
  const option = Array.isArray(config)
    ? config.find((o) => o && typeof o === 'object' && (o as { category?: unknown }).category === 'thought_level') as { id?: unknown } | undefined
    : undefined
  const configId = typeof option?.id === 'string' ? option.id : null
  if (!level || !configId || !configValueOffered(config, configId, level)) {
    logger.info('a tier’s model is not offered and its thinking level cannot be set; running on the session’s own', {
      agentId, requested, level: level ?? null, configId
    })
    return
  }
  if (configCurrentValue(config, configId) === level) return
  try {
    onConfig((await connection.setSessionConfigOption({ sessionId, configId, value: level }))?.configOptions)
    logger.info('a tier’s model is not offered; set its thinking level on the session’s own model', { agentId, requested, level })
  } catch (err) {
    logger.warn('an ACP session declined a tier’s thinking level; running on the session’s own', {
      agentId,
      requested,
      level,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

/**
 * Re-assert the model the desktop chose through the session's own `model`
 * config option ({@link AcpSessionSetup.model}).
 *
 * **Never a reason to refuse the turn.** A model the session does not offer, a
 * session with no model option, or a set the adapter declines is logged and the
 * turn runs on what the session has — the model is the desktop's preference,
 * not a policy like the mode, and an answer on another model beats no answer.
 *
 * **A declared model the session does not offer re-asserts the session's own
 * current value.** The launcher also passed the model in `session/new`'s
 * options, so the CLI was started with `--model <stale>` while the adapter
 * reports its default as current — and Claude Code 2.1.296 answers a prompt on
 * an unknown `--model` with "There's an issue with the selected model". The
 * adapter accepts its own `currentValue` as a target and `setModel`s it, which
 * moves the CLI onto the default the notice names. Not for an undeclared model
 * (a tier alias or chat mode): nothing tells the user about it either way.
 */
async function assertModel(
  connection: AcpConnection,
  sessionId: string,
  requested: string,
  offeredConfig: unknown,
  agentId: string,
  onConfig: (configOptions: unknown) => void,
  declared = false
): Promise<ModelFallback | null> {
  const match = resolveOfferedModel(offeredConfig, requested)
  if (!match || !match.value) {
    logger.warn('the agent’s model is not offered by its session; running on the session’s own', {
      agentId,
      requested,
      current: match?.current ?? null,
      offered: match?.offered ?? []
    })
    // A session with no model option at all says nothing about this model.
    if (!match) return null
    if (!declared) return { requested, ranOn: ranOnLabel(offeredConfig, match.current), kind: 'not_offered' }
    // A loaded session reports its transcript's model as current, which can be
    // the very model that is gone — so the target is an offered one: the
    // current value when offered, else the session's `default`, else its first.
    const target = match.current && match.offered.includes(match.current)
      ? match.current
      : match.offered.includes('default') ? 'default' : match.offered[0] ?? match.current
    if (!target) return { requested, ranOn: null, kind: 'unchanged' }
    const ranOn = ranOnLabel(offeredConfig, target)
    try {
      onConfig((await connection.setSessionConfigOption({ sessionId, configId: match.configId, value: target }))?.configOptions)
      logger.info('re-asserted an offered model over a model the session does not offer', {
        agentId,
        requested,
        value: target
      })
    } catch (err) {
      logger.warn('an ACP session would not move off a model it does not offer', {
        agentId,
        requested,
        value: target,
        error: err instanceof Error ? err.message : String(err)
      })
      return { requested, ranOn: null, kind: 'unchanged' }
    }
    return { requested, ranOn, kind: 'not_offered' }
  }
  if (match.current === match.value) return null
  try {
    onConfig((await connection.setSessionConfigOption({ sessionId, configId: match.configId, value: match.value }))?.configOptions)
    logger.info('re-asserted the agent’s model over the session’s own choice', {
      agentId,
      requested,
      value: match.value,
      was: match.current ?? null
    })
  } catch (err) {
    logger.warn('an ACP session declined the agent’s model; running on the session’s own', {
      agentId,
      requested,
      value: match.value,
      error: err instanceof Error ? err.message : String(err)
    })
    return { requested, ranOn: ranOnLabel(offeredConfig, match.current), kind: 'declined' }
  }
  return null
}

/**
 * Whether a session's config offers `value` for the option `configId`: false
 * when the option is gone, true for an option with no list of values (a
 * boolean), else whether the value is among its (possibly grouped) options.
 */
function configValueOffered(config: unknown, configId: string, value: string): boolean {
  if (!Array.isArray(config)) return true
  const option = config.find((o) => o && typeof o === 'object' && (o as { id?: unknown }).id === configId) as { options?: unknown } | undefined
  if (!option) return false
  if (!Array.isArray(option.options)) return true
  const has = (items: unknown[]): boolean => items.some((item) => {
    if (!item || typeof item !== 'object') return false
    const o = item as { value?: unknown; options?: unknown }
    return o.value === value || (Array.isArray(o.options) && has(o.options))
  })
  return has(option.options)
}

/** The current value of a session's config option `configId`, or undefined when it reports none. */
function configCurrentValue(config: unknown, configId: string): unknown {
  if (!Array.isArray(config)) return undefined
  const option = config.find((o) => o && typeof o === 'object' && (o as { id?: unknown }).id === configId) as { currentValue?: unknown } | undefined
  return option?.currentValue
}

/** What the session's current model is called, for the notice: its offered name, else its value, else null. */
function ranOnLabel(offeredConfig: unknown, current: string | undefined): string | null {
  if (!current) return null
  const options = Array.isArray(offeredConfig) ? offeredConfig : []
  const model = options.find((o) => o && typeof o === 'object' && ((o as { id?: unknown }).id === 'model' || (o as { category?: unknown }).category === 'model')) as { options?: unknown } | undefined
  const find = (items: unknown): string | undefined => {
    if (!Array.isArray(items)) return undefined
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const o = item as { value?: unknown; name?: unknown; options?: unknown }
      if (o.value === current && typeof o.name === 'string' && o.name) return o.name
      const nested = find(o.options)
      if (nested) return nested
    }
    return undefined
  }
  return find(model?.options) ?? current
}

/** A model the desktop asked for that the turn did not run on, and what it ran on instead (a name or id, or null when unknown). */
export interface ModelFallback {
  requested: string
  ranOn: string | null
  /**
   * `not_offered`: the session does not list it, and the turn runs on the
   * session's own. `declined`: it does, and refused the switch. `unchanged`:
   * it does not list it, and the session could not be moved off it either.
   */
  kind: 'not_offered' | 'declined' | 'unchanged'
}

/** The runtimes whose session catalogue is the tool's own list, so an unlisted model is a stale one. */
function isStaleCheckedLauncher(launcherId: AcpLauncherId): launcherId is EngineLoginId {
  return isEngineLoginId(launcherId)
}

/** The chat and model pairs each connection already told about ({@link noteModelFallback}). */
const modelFallbackNoted = new WeakMap<AcpConnection, Set<string>>()

/**
 * Say, in the chat, that the agent's model is no longer offered and the turn
 * ran on the runtime's default instead. **The turn keeps running** — an answer
 * on another model beats none — but the user chose that model, so a log line is
 * not enough. Once per chat per connection and model, like the login notice:
 * a notice on every turn stops being read.
 */
export function noteModelFallback(
  fallback: ModelFallback | null,
  launcherId: AcpLauncherId,
  connection: AcpConnection,
  chatId: string,
  stream: AcpMessageStream,
  emit: EmitMessage
): void {
  if (!fallback || !isStaleCheckedLauncher(launcherId)) return
  let noted = modelFallbackNoted.get(connection)
  if (!noted) {
    noted = new Set()
    modelFallbackNoted.set(connection, noted)
  }
  const key = JSON.stringify([chatId, fallback.requested])
  if (noted.has(key)) return
  noted.add(key)
  emit(stream.note(modelFallbackNotice(launcherId, fallback)).message)
}

/**
 * The chat notice for a model the turn did not run on. A model no longer
 * offered asks for another choice; one the session lists but would not switch
 * to is the runtime's refusal this once, not a stale choice, so it only says
 * what happened.
 */
export function modelFallbackNotice(engine: EngineLoginId, fallback: ModelFallback): string {
  const name = ENGINE_LOGIN_NAMES[engine]
  const ran = fallback.ranOn ? `“${fallback.ranOn}”` : `${name}’s default model`
  if (fallback.kind === 'declined') return `${name} did not switch to “${fallback.requested}”, so this turn ran on ${ran}.`
  if (fallback.kind === 'unchanged') {
    return `This agent’s model “${fallback.requested}” is no longer offered by ${name}, and the session could not be moved to ${name}’s default. ` +
      'Choose another model in the agent’s Runs with panel.'
  }
  return `This agent’s model “${fallback.requested}” is no longer offered by ${name}, so this turn ran on ${ran}. ` +
    'Choose another model in the agent’s Runs with panel.'
}

/* ------------------------------------------------------------- Cinna's tools */

/** How long a session waits for its engine to list Cinna's MCP tools before prompting anyway. */
export const CINNA_TOOLS_WAIT_MS = 10_000

/**
 * The connections whose engine has already listed a Cinna endpoint (by URL): a
 * session there, loaded or new, prompts with no wait. Probed on OpenCode
 * 2.0.27: a `session/load` on a warm process lists nothing, since
 * the engine keeps its client; a load in a fresh process lists again.
 */
const cinnaToolsHeld = new WeakMap<AcpConnection, Set<string>>()

/** The URL of the Cinna MCP descriptor a session is given, or null. */
function cinnaDescriptorUrl(servers: readonly McpServer[]): string | null {
  const cinna = servers.find((server) => server.name === 'cinna')
  return cinna && 'url' in cinna && typeof cinna.url === 'string' ? cinna.url : null
}

/**
 * **No first prompt before the engine holds Cinna's tools**, for a launcher
 * that says its engine needs it ({@link AcpLaunchPlan.awaitMcpTools}). OpenCode
 * 2 connects a session's MCP servers after `session/new` has answered, so a
 * prompt sent at once ran without them (probed on 2.0.27: the model's
 * `execute` got "Unknown tool 'cinna.probe'"). So until Cinna's server has answered a `tools/list` since the
 * session was asked for, and the plan's `settleMs` since, the prompt waits.
 * Bounded: after {@link CINNA_TOOLS_WAIT_MS} the turn goes on and says so in
 * the log. No wait when this connection has listed the endpoint before —
 * unless the lease starts a fresh session because the tools changed
 * (`refreshMark`, see {@link awaitHeldCinnaTools}). A Stop ends the wait
 * quietly: the turn is over, and the engine was not slow.
 */
async function awaitCinnaTools(
  connection: AcpConnection,
  url: string,
  lease: Pick<import('../../../services/conductorBridge').ConductorLease, 'toolsListed'>,
  mark: number,
  options: { waitMs: number; settleMs: number; agentId: string; chatId: string; refreshMark: number | null; signal: AbortSignal }
): Promise<void> {
  const held = cinnaToolsHeld.get(connection) ?? new Set<string>()
  cinnaToolsHeld.set(connection, held)
  if (!lease.toolsListed) return
  if (held.has(url)) {
    if (options.refreshMark !== null) await awaitHeldCinnaTools(lease.toolsListed, options.refreshMark, options)
    return
  }
  const listedAt = await lease.toolsListed(mark, options.waitMs, options.signal)
  if (options.signal.aborted) return
  // Remembered either way: an engine that did not list in time will not on
  // this connection's next turn either, and must not cost that turn the wait.
  held.add(url)
  if (listedAt === null) {
    logger.warn('the engine had not listed Cinna’s tools; prompting without waiting longer', {
      agentId: options.agentId, chatId: options.chatId, waitedMs: options.waitMs
    })
    return
  }
  const remaining = listedAt + options.settleMs - Date.now()
  if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining))
}

/**
 * A fresh session, started because its tools changed, on a process that has
 * listed Cinna's endpoint before. OpenCode's Code Mode catalog holds a tool
 * only `settleMs` after the listing that carried it, and is fixed for the
 * session once its first prompt has run: a prompt sent at once (the re-list
 * ~40 ms before) told the model no tools were available. The bridge announced
 * the turn's tools after binding it (`ConductorLease.toolsRefreshMark`); only a
 * listing after that mark counts — an earlier one predates the binding's own
 * tools, or still names a tool detached since. So: wait, bounded by `waitMs`,
 * for that listing, then the settle from it. None in time: a warning, and the
 * prompt goes.
 */
async function awaitHeldCinnaTools(
  toolsListed: NonNullable<import('../../../services/conductorBridge').ConductorLease['toolsListed']>,
  refreshMark: number,
  options: { waitMs: number; settleMs: number; agentId: string; chatId: string; signal: AbortSignal }
): Promise<void> {
  const listedAt = await toolsListed(refreshMark, options.waitMs, options.signal)
  if (options.signal.aborted) return
  if (listedAt === null) {
    logger.warn('the engine had not listed the fresh session’s Cinna tools; prompting without waiting longer', {
      agentId: options.agentId, chatId: options.chatId, waitedMs: options.waitMs
    })
    return
  }
  const remaining = listedAt + options.settleMs - Date.now()
  if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining))
}

/* ---------------------------------------------------------------------- asks */

/** Hand one folded message to the accumulator, or nothing when the fold changed none. */
type EmitMessage = (message: MessageLike | undefined) => void

interface AskWorld {
  stream: AcpMessageStream
  emit: EmitMessage
  turn: AcpTurn
}

/** The adapter's Plan-mode review: `implement_plan` / `revise_plan` (codex-acp `PlanReviewReporter`). */
export function isCodexPlanReview(launcherId: AcpLauncherId, params: Pick<RequestPermissionRequest, 'options'>): boolean {
  return launcherId === 'codex' && params.options.some((option) => option.optionId === 'implement_plan')
}

/** Whether an ask is for a Cinna tool, in whichever spelling the engine uses. */
export function isCinnaToolAsk(toolName: string | undefined, params: Pick<RequestPermissionRequest, 'toolCall'>, offers?: (name: string) => boolean): boolean {
  // The adapter's own name is authoritative; the title, which a model can
  // influence, speaks only for an engine that reports no name. A bare name
  // (Antigravity) counts only when Cinna's server served it this session.
  return cinnaToolName(toolName ?? params.toolCall.title, params.toolCall.rawInput,
    offers ? { offers, kind: params.toolCall.kind } : undefined, params.toolCall._meta) !== null
}

/**
 * The permission gate.
 *
 * The promise **is** the park: the agent is blocked on this JSON-RPC request
 * until it settles, so there is no out-of-band reply to post and no id for the
 * agent to correlate — the same shape the Claude SDK's `canUseTool` had, now
 * true for OpenCode as well, which used to need a POST back to a URL.
 *
 * Note what is never selected: `allow_always`. See {@link pickPermissionOption}.
 */
async function answerPermission(
  deps: AcpDriverDeps,
  ctx: TurnContext,
  world: AskWorld,
  params: RequestPermissionRequest
): Promise<RequestPermissionResponse> {
  const { agent, runtime, input } = ctx
  try { runtime.validate(input.chatId) } catch { return { outcome: { outcome: 'cancelled' } } }
  const toolName = world.stream.toolName(params.toolCall.toolCallId)
  const parsed = toAcpPermissionRequest(ctx.launcherId, params, toolName)
  // A chat runtime's grants are the chat's, and the block says so.
  let request: LocalPermissionRequest = runtime.rememberScope === 'chat' ? { ...parsed, rememberScope: 'chat' as const } : parsed

  /** Set when this is a connected MCP server's tool the user is asked about. */
  let connector = false
  /** Tells Cinna's server what was allowed, so the call runs on that server or not at all. */
  let allowed: (() => void) | undefined
  const selected = (decision: 'allow' | 'reject'): RequestPermissionResponse => {
    if (decision === 'allow') allowed?.()
    const optionId = pickPermissionOption(params.options, decision)
    // An agent that offered no usable option gets `cancelled`, which every
    // implementation understands as "no decision" — better than selecting an
    // `always` we refuse to send or inventing an id it never offered.
    return optionId
      ? { outcome: { outcome: 'selected', optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }
  /**
   * A refusal the agent has to be told is not a stop (`AcpTurn.denials`): only
   * while the turn runs and no stop is under way. A park the Stop or the
   * ceiling released was refused because the turn is ending.
   */
  const refused = (reason: AcpDenial['reason']): RequestPermissionResponse => {
    if (world.turn.open && !world.turn.stopping) {
      world.turn.denials.push({
        what: connector ? describePermissionResourceLine(request.action, request.resources[0]) : denialSubject(params, toolName, request.action), reason,
        ...(params.toolCall.toolCallId ? { callId: params.toolCall.toolCallId } : {})
      })
    }
    return selected('reject')
  }

  // **Answered before anything is written.** A standing grant settles the ask
  // silently: no block, no wait. A block that appeared and answered itself
  // milliseconds later would be a widget the user cannot act on, in the middle
  // of streaming text.
  // A chat-owned runtime may only ever be asked about Cinna's own tools —
  // unless its mode's policy is `workspace`, whose native tools ask the user.
  const chatOwned = typeof agent.driverConfig?.conductorChatId === 'string'
  const workspaceChat = chatOwned && agent.driverConfig?.conductorToolPolicy === 'workspace'
  if (chatOwned && !workspaceChat && !isCinnaToolAsk(toolName, params, ctx.offersCinnaTool)) return refused('not_allowed')
  // Codex's Plan-mode review ("Implement this plan?") in a guided first build:
  // approving it switches the session to Default and builds the agent in the
  // guided chat, past the brief and Start building. The guided chat is in Plan
  // mode only to ask, so the review is declined unseen; a person's own `/plan`
  // outside a guided chat still gets the card.
  if (input.guidedBuild === true && isCodexPlanReview(ctx.launcherId, params)) {
    logger.info('a guided chat declined Codex’s plan review', { agentId: agent.id, chatId: input.chatId })
    return selected('reject')
  }
  // A question in a permission request's clothes (Antigravity's `ask_question`).
  const question = permissionAsQuestion(ctx.launcherId, params)
  if (question) return answerPermissionQuestion(deps, ctx, world, params, question)
  // And a session conducting a chat is not asked about them (but for the one case below): Cinna's
  // tools are the conductor's whole job, the user attached them, and an ask per
  // call is an opaque widget with nothing to decide (Codex raises one for every
  // MCP call, `codex.permission.mcp-call-asks`). Identified from what the
  // adapter set for the call (`AcpMessageStream.cinnaTool`), never from a
  // title; nothing is recorded, so no grant outlives the turn. **And only a
  // tool Cinna's server offered this session**: OpenCode spells an MCP tool
  // `<server>_<tool>`, so a user's own server named `cinna_x` reads as Cinna's
  // `x_y` there. Without a lease — even on a chat-owned runtime — nothing is
  // allowed here. On OpenCode a Cinna call runs inside Code Mode's `execute`
  // and its inner ask is settled by the engine's own `cinna_*` allow
  // (`CINNA_TOOL_PERMISSIONS`), so it never comes here.
  // An Antigravity ask names the call's server and tool in its own `_meta.mcp`
  // too, which the server sets: read when the call's `tool_call` was not seen.
  const cinnaTool = world.stream.cinnaTool(params.toolCall.toolCallId) ??
    (ctx.launcherId === 'antigravity' ? cinnaToolName(undefined, undefined, undefined, params.toolCall._meta)
      // Claude's ask carries the adapter's own name too: read on an agent that
      // asks every time, so a call a follow-up's stream never saw open is
      // still asked about as that server's.
      : ctx.launcherId === 'claude' && ctx.plan.asksConnectorTools ? cinnaToolName(claudeToolName(params)) : null)
  if (cinnaTool !== null && ctx.offersCinnaTool) {
    const served = ctx.offersCinnaTool(cinnaTool)
    if (chatOwned || !ctx.plan.asksConnectorTools) {
      if (served) return selected('allow')
    } else {
      // **Except a connected MCP server's tool, on an agent that asks every
      // time**: that is work outside Cinna, and the user said to ask. Whose it
      // is comes from Cinna's own record of who serves it; one the record does
      // not place is asked about too. From here the ordinary path: the grants,
      // then the block.
      const offered = ctx.cinnaTools?.offered?.(cinnaTool) ?? null
      if (offered) allowed = () => ctx.cinnaTools?.allow?.(offered.tool, offered.source)
      if (served && offered?.source?.kind === 'cinna') return selected('allow')
      connector = true
      request = toConnectorPermissionRequest(ctx.launcherId, params, cinnaTool, offered, world.stream.rawInputFor(params.toolCall.toolCallId))
    }
  }
  // An Antigravity folder agent on Ask: an edit inside its folder, its own
  // script or a read-only command there is settled like a standing grant —
  // silently, with nothing written. Only where the launcher put the policy on
  // the plan; the rule fails closed, so anything else falls through to the
  // grants and then to the user.
  if (!connector && ctx.launcherId === 'antigravity' && ctx.plan.autoApprove &&
    antigravityAutoApproves(ctx.plan.autoApprove, params.toolCall)) {
    logger.debug('settled an Antigravity ask from the folder policy', { agentId: agent.id, kind: params.toolCall.kind ?? null })
    return selected('allow')
  }
  // A Codex folder agent on Ask: an escalated command that is its own script or
  // a read-only command in its folder, asking for no extra permissions or
  // network host, is settled the same way, by the same rule — allow once,
  // nothing written. Edits are not: the sandbox already writes in the folder.
  if (!connector && ctx.launcherId === 'codex' && ctx.plan.autoApprove &&
    codexAutoApproves(ctx.plan.autoApprove, params.toolCall, world.stream.openingKind(params.toolCall.toolCallId))) {
    logger.debug('settled a Codex ask from the folder policy', { agentId: agent.id, kind: params.toolCall.kind ?? null })
    return selected('allow')
  }
  let granted = false
  try {
    runtime.validate(input.chatId)
    granted = request.allowRemember !== false && runtime.isGranted(request)
  } catch (err) {
    // An unreadable store means "ask the user" — the safe direction.
    logger.warn('could not read this agent’s permission grants', {
      agentId: agent.id,
      error: err instanceof Error ? err.message : String(err)
    })
  }
  if (granted) return selected('allow')

  const requestId = mintAcpRequestId('permission')
  const handle = deps.registerRequest({
    requestId,
    validate: () => ctx.runtime.validate(input.chatId),
    chatId: input.chatId,
    agentId: agent.id,
    kind: 'permission',
    // The ask travels with the registration so the answer path can scope a
    // grant to what was actually named, without a second parse.
    request
  })
  ctx.parkedRuntimes.set(requestId, ctx.runtime)
  world.turn.parked.set(requestId, handle.cancel)
  world.emit(world.stream.askPermission(requestId, request).message)
  // After the registration and the block, so an answer posted the moment this
  // arrives finds both.
  if (world.turn.open) {
    input.onEvent?.({
      type: 'needs_input',
      requestId,
      request: {
        kind: 'permission',
        action: request.action,
        resources: request.resources,
        ...(request.callId ? { callId: request.callId } : {}),
        ...(request.rememberScope ? { rememberScope: request.rememberScope } : {}),
        ...(request.allowRemember === false ? { allowRemember: false } : {}),
        ...(request.toolInput ? { toolInput: request.toolInput } : {})
      },
      resume: 'reply'
    })
  }

  const settle = (note: string, answer: RequestPermissionResponse): RequestPermissionResponse => {
    world.emit(world.stream.settlePermission(requestId, note).message)
    return answer
  }

  try {
    const resolution = await handle.answered
    // Read once, before the kind: an answer that settled the park a microtask
    // before the turn released it still reaches an engine that abandoned the
    // request, so it is neither a refusal to report nor an allow to record.
    const abandoned = world.turn.released.delete(requestId)
    ctx.runtime.validate(input.chatId)
    // Before the decision line, so the renderer stops offering the block before
    // it reads what was decided.
    if (world.turn.open) input.onEvent?.({ type: 'input_resolved', requestId, resolution })
    if (abandoned) return settle(ABANDONED_ASK_NOTE, selected('reject'))

    // **`rejected` is not a user saying no.** The registry settles with it when
    // the park times out or the turn ends underneath, and it *resolves* rather
    // than rejecting — so this is the expiry path, not the `catch` below.
    // Denying is the only safe answer either way, but the transcript must not
    // record "Denied" for a decision nobody made. Nor is it a refusal the
    // agent is re-prompted about (`AcpTurn.denials`): an expiry comes an hour
    // in, and a park the turn released was abandoned by the engine.
    if (resolution.kind === 'rejected') {
      return settle(
        world.turn.stopping ? 'Not answered — the turn was stopped.' : 'No answer — the request expired.',
        selected('reject')
      )
    }
    if (resolution.kind === 'permission' && resolution.reply !== 'reject') {
      // `always` is answered by the desktop and never sent onward — the grant
      // was written beside the folder, and what the agent is told is a plain
      // allow-once. The transcript says which of the two happened.
      return settle(
        resolution.remembered ? `Allowed, and remembered for this ${request.rememberScope === 'chat' ? 'chat' : 'agent'}.` : 'Allowed once.',
        selected('allow')
      )
    }
    return settle('Denied.', refused('denied'))
  } catch (err) {
    // Not the timeout — that resolves, above. This is the registry itself
    // failing, which has never been seen. Denying is the only safe answer:
    // nobody approved anything.
    logger.warn('a permission request failed to settle', {
      agentId: agent.id,
      error: err instanceof Error ? err.message : String(err)
    })
    return settle('No decision was recorded.', refused('failed'))
  } finally {
    world.turn.parked.delete(requestId)
    world.turn.released.delete(requestId)
    ctx.parkedRuntimes.delete(requestId)
  }
}

/**
 * A question, which over ACP is an elicitation.
 *
 * This is the one capability the transport *adds*: the in-process Claude runner
 * had no question path at all, and the adapter enables its `AskUserQuestion`
 * tool because the launcher declares `elicitation.form`. OpenCode bridges its
 * `question` tool here for the same declaration. A declined question ends an
 * OpenCode prompt `cancelled`, and it is not a denial the turn continues past.
 */
async function answerElicitation(
  deps: AcpDriverDeps,
  ctx: TurnContext,
  world: AskWorld,
  params: CreateElicitationRequest
): Promise<CreateElicitationResponse> {
  const { agent, input } = ctx
  try { ctx.runtime.validate(input.chatId) } catch { return { action: 'cancel' } }
  const form = toInputQuestions(params)
  if (!form) {
    // `decline` rather than `cancel`: declining tells the model the user
    // skipped and lets the turn continue, where cancelling aborts the tool call
    // — and what happened here is that *this build* could not render the form,
    // which is not the user refusing.
    logger.info('an elicitation arrived in a shape this build cannot ask', {
      agentId: agent.id,
      mode: params.mode
    })
    return { action: 'decline' }
  }

  // The call the question belongs to. The Claude adapter names its own
  // `AskUserQuestion` call here; the field is optional in the schema and an MCP
  // server's elicitation may name its tool call or nothing.
  const callId = (params as { toolCallId?: unknown }).toolCallId
  const answers = await askQuestions(deps, ctx, world, form.questions, typeof callId === 'string' && callId !== '' ? callId : undefined)
  return answers ? { action: 'accept', content: toElicitationContent(form, answers) } : { action: 'decline' }
}

/**
 * Antigravity's `ask_question`, which arrives as a permission request whose
 * options are the answers (see {@link permissionAsQuestion}): asked as a
 * question, answered with the chosen option's id. No answer is `cancelled` —
 * the server reads it as the user declining, and nothing is selected for them.
 */
async function answerPermissionQuestion(
  deps: AcpDriverDeps,
  ctx: TurnContext,
  world: AskWorld,
  params: RequestPermissionRequest,
  question: AcpPermissionQuestion
): Promise<RequestPermissionResponse> {
  const answers = await askQuestions(deps, ctx, world, question.questions, params.toolCall.toolCallId)
  const optionId = answers ? permissionQuestionAnswer(question, answers) : null
  return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } }
}

/**
 * Park a question, show it, and wait for the user: their answers (one label
 * list per question), or null when nobody answered — expired, stopped, or the
 * registry failed. The transcript records which.
 */
async function askQuestions(
  deps: AcpDriverDeps,
  ctx: TurnContext,
  world: AskWorld,
  questions: InputQuestion[],
  callId: string | undefined
): Promise<string[][] | null> {
  const { agent, input } = ctx
  const requestId = mintAcpRequestId('question')
  const handle = deps.registerRequest({
    requestId,
    validate: () => ctx.runtime.validate(input.chatId),
    chatId: input.chatId,
    agentId: agent.id,
    kind: 'question'
  })
  ctx.parkedRuntimes.set(requestId, ctx.runtime)
  world.turn.parked.set(requestId, handle.cancel)
  world.emit(world.stream.askQuestion(requestId, questions, callId).message)
  if (world.turn.open) {
    input.onEvent?.({
      type: 'needs_input',
      requestId,
      request: { kind: 'question', questions },
      resume: 'reply'
    })
  }

  try {
    const resolution = await handle.answered
    // As for a permission: read once, before the kind (`AcpTurn.released`).
    const abandoned = world.turn.released.delete(requestId)
    ctx.runtime.validate(input.chatId)
    if (world.turn.open) input.onEvent?.({ type: 'input_resolved', requestId, resolution })
    if (abandoned) {
      world.emit(world.stream.settleQuestion(requestId, ABANDONED_ASK_NOTE).message)
      return null
    }
    if (resolution.kind === 'question') {
      // The old OpenCode runner's own sentence, now shared with the inbox,
      // which renders the same record on a row answered with this chat closed.
      world.emit(world.stream.settleQuestion(requestId, describeQuestionAnswers(resolution.answers)).message)
      return resolution.answers
    }
    world.emit(
      world.stream.settleQuestion(
        requestId,
        world.turn.stopping ? 'Not answered — the turn was stopped.' : 'No answer — the request expired.'
      ).message
    )
    return null
  } catch (err) {
    logger.warn('a question failed to settle', {
      agentId: agent.id,
      error: err instanceof Error ? err.message : String(err)
    })
    world.emit(world.stream.settleQuestion(requestId, 'No decision was recorded.').message)
    return null
  } finally {
    world.turn.parked.delete(requestId)
    world.turn.released.delete(requestId)
    ctx.parkedRuntimes.delete(requestId)
  }
}

/**
 * Answer a parked ask: write an *Always allow* first, then settle the park.
 *
 * **Synchronous, and the order is only safe because it is.** The rule is
 * written before the answer is delivered, and `resolveRequest` can still answer
 * false — the turn was cancelled between the caller's registry lookup and here
 * — in which case a grant exists for an answer the user is told did not land.
 * Nothing can interleave today; an `await` inserted anywhere between the lookup
 * and the resolve makes it real, and the write cannot simply move after the
 * resolve because the resolution has to carry `remembered` into the transcript.
 */
export function respondToAcpAsk(
  deps: { rememberGrant(agentId: string, request: LocalPermissionRequest): boolean; resolveRequest: AcpDriverDeps['resolveRequest'] },
  ask: ParkedAsk,
  resolution: RequestResolution
): RespondOutcome {
  const settled = rememberIfAlways(deps, ask, resolution)
  if (!deps.resolveRequest(ask.requestId, settled)) return { delivered: false }
  return resolution.kind === 'permission' &&
    resolution.reply === 'always' &&
    settled.kind === 'permission'
    ? { delivered: true, remembered: settled.remembered === true }
    : { delivered: true }
}

/**
 * Turn a user's *Always allow* into a rule stored beside the agent, and into
 * the `once` the engine is actually told.
 *
 * `remembered` is deliberately allowed to be false: the user allowed this
 * action, so a store that refused the write must not cancel the action they
 * approved. They are asked again next time, and the block and the transcript
 * both say "allowed once" rather than claiming a rule that does not exist.
 */
function rememberIfAlways(
  deps: { rememberGrant(agentId: string, request: LocalPermissionRequest): boolean },
  ask: ParkedAsk,
  resolution: RequestResolution
): RequestResolution {
  if (resolution.kind !== 'permission' || resolution.reply !== 'always') return resolution
  // An ask that offered no *Always allow* (Cinna could not tell whose tool it is).
  if (ask.request?.allowRemember === false) return { kind: 'permission', reply: 'once', remembered: false }
  if (!ask.request) {
    logger.warn('an always answer arrived for a request with no recorded ask', {
      agentId: ask.agentId
    })
    return { kind: 'permission', reply: 'once', remembered: false }
  }
  return {
    kind: 'permission',
    reply: 'once',
    remembered: deps.rememberGrant(ask.agentId, ask.request)
  }
}

/* -------------------------------------------------------------------- exits */

/**
 * One exit for every path, so a turn that failed after streaming still keeps
 * what it streamed — an error should not blank a partial answer, and every
 * other driver behaves the same way.
 */
function finish(
  ctx: TurnContext,
  accumulator: StreamPartsAccumulator,
  sessionId: string | null,
  error: string | undefined,
  /** The underlying detail, when the sentence above is not it. Kept apart, as `fail` keeps them. */
  raw?: string,
  completed = false,
  canceled = ctx.input.signal.aborted
): RunAgentTurnResult {
  if (sessionId) rememberSession(ctx, sessionId)
  // A withheld session's id is not this chat's to continue from: see `withheldSession`.
  const contextId = sessionId && ctx.withheldSession !== sessionId ? sessionId : null
  if (ctx.conductorOutcome && !ctx.input.signal.aborted) { canceled = false; error = undefined }
  const control = ctx.conductorOutcome?.control
  if (control?.kind === 'finish' && !ctx.input.signal.aborted && !accumulator.answerText().trimEnd().endsWith(control.summary.trim())) {
    // finish ends the engine immediately, so it may never produce a final
    // assistant message. The trusted control owns that final summary.
    accumulator.breakContinuation()
    accumulator.ingestMessage({ messageId: 'conductor-finish', parts: [{ kind: 'text', text: control.summary }] }, {
      postMessage: (event) => ctx.input.onEvent?.(event)
    })
  }
  const parts = accumulator.snapshotParts()
  const answer = accumulator.answerText()
  // Settled once: a follow-up settled it above with its own session.
  const telemetry = ctx.telemetry?.settle(sessionId)
  const note = completed && !error && !ctx.input.signal.aborted && ctx.input.handbackEligible &&
    ctx.runtime.type === 'folder' && ctx.runtime.folder.kind === 'kit' && ctx.runtime.folder.coordinatorHandback ? readHandbackNote(answer) : null
  return {
    ...(canceled ? { taskState: 'canceled' as const, stopReason: 'canceled' as const } : {}),
    ...(note ? { handback: { note } } : {}),
    ...(ctx.conductorOutcome && !ctx.input.signal.aborted ? {
      control: ctx.conductorOutcome.control,
      stopReason: ctx.conductorOutcome.budget ? 'budget' as const : 'end_turn' as const,
      taskState: ctx.conductorOutcome.needsInput ? 'input-required' : 'completed'
    } : {}),
    // A subagent's parts are its report to the agent, never the agent's text (as `sliceText`).
    text: answer || parts.filter((part) => !part.parentToolId).map((part) => part.text).join(''),
    parts,
    notices: accumulator.snapshotNotices(),
    ...(ctx.steers.length ? { steers: ctx.steers.slice() } : {}),
    ...(contextId ? { contextId } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(error ? { error: { message: error, raw: raw ?? error } } : {})
  }
}

/** {@link AcpDriverDeps.turnModels} for one root turn, or null where there is nothing to follow. */
function beginTurnModel(
  deps: AcpDriverDeps,
  turn: { agent: AgentRow; chatId: string; plan: AcpLaunchPlan; launcherId: AcpLauncherId; followUp: boolean }
): TurnModelHandle | null {
  const { plan, launcherId, ...rest } = turn
  const engine = plan.spec.vault?.engine ?? launcherId
  if (!deps.turnModels || plan.requestedModel === undefined || !isAgentEngine(engine)) return null
  return deps.turnModels.begin({ ...rest, engine, model: plan.requestedModel })
}

/** Where a turn's telemetry goes: the reporter. Empty without a telemetry service. */
function telemetrySink(deps: AcpDriverDeps): Pick<TurnTelemetryOptions, 'reporter'> {
  const reporter = deps.telemetry
  return reporter ? { reporter } : {}
}

/**
 * Report the login of an engine that does not say so over ACP (Codex), in
 * parallel with the turn. Never throws, never holds the turn beyond its prompt.
 */
async function reportLauncherAuth(deps: AcpDriverDeps, ctx: TurnContext): Promise<void> {
  const collector = ctx.telemetry
  if (!collector) return
  try {
    const launcher = deps.launcher(ctx.launcherId)
    if (!launcher?.telemetryAuth) return
    collector.auth(await launcher.telemetryAuth())
  } catch (err) {
    logger.debug('the engine’s login could not be read for telemetry', { error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Hand the turn's session id to the runtime, once per id per turn — a fresh
 * session is saved the moment it exists and `finish` then has nothing to add,
 * while a loaded one is saved at the exit as it always was.
 */
function rememberSession(ctx: TurnContext, sessionId: string): void {
  if (ctx.savedSession === sessionId || ctx.withheldSession === sessionId) return
  try {
    ctx.runtime.validate(ctx.input.chatId)
    if (ctx.sessionSlot) ctx.sessionSlot.save(sessionId)
    else ctx.runtime.saveSession(ctx.input.chatId, sessionId)
    ctx.savedSession = sessionId
  } catch (err) {
    // Continuity is a convenience; losing it must not fail a turn that
    // otherwise worked.
    logger.warn('could not record the ACP session', {
      agentId: ctx.agent.id,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

/** The engine took the first prompt of a session saved late (`withheldSession`): save it now. */
function primeSession(ctx: TurnContext): void {
  const withheld = ctx.withheldSession
  if (!withheld) return
  ctx.withheldSession = null
  rememberSession(ctx, withheld)
}

/** The ceiling's sentence, or the stall watch's when it stopped the turn after `stalledAfterMs`. */
function ceilingMessage(stalledAfterMs: number | null = null, retried = false): string {
  if (stalledAfterMs !== null) return toolStallMessage(stalledAfterMs, retried)
  return 'The agent stopped responding and the turn was ended.'
}

/**
 * The stall watch's silence for this engine, or null for none: the launcher
 * decides (`AcpLauncher.toolStallMs`), and the test override only shortens a
 * watch that is on.
 */
function toolStallMsFor(deps: AcpDriverDeps, launcherId: AcpLauncherId): number | null {
  const ms = deps.launcher(launcherId)?.toolStallMs
  return ms == null ? null : deps.toolStallMs ?? ms
}

/**
 * Why a turn ended, when the reason is not "it finished".
 *
 * `max_tokens` and `max_turn_requests` are the agent's own limits and are
 * reported as text rather than swallowed: a reply that stops mid-sentence with
 * no explanation reads as a bug in this app. `refusal` is the model declining,
 * which it will usually also have said in the transcript.
 */
/** How a turn ended, in the terms `finish` takes. */
interface TurnEnding {
  error: string | undefined
  /** Ended by the agent finishing (`end_turn`); only this reads a handback note. */
  completed: boolean
  canceled: boolean
}

/**
 * The end-of-turn order, shared by a prompted turn ({@link runTurn}) and one
 * the agent started on its own ({@link runFollowUp}). **In this order:**
 *
 * 1. The user's Stop, even after a stall or the ceiling fired: the turn ends
 *    canceled with no error, as any Stop does.
 * 2. A stall or the ceiling, before the stop reason: an agent may answer our
 *    cancel `end_turn` rather than `cancelled`, and that turn was still
 *    stopped, not finished. `stopError` is read only here.
 * 3. `cancelled`: an acknowledged cancel (ours, or a trusted task control's).
 * 4. Anything else maps through the stop reason.
 */
function turnEnding(input: {
  aborted: boolean
  hitCeiling: boolean
  stopError: () => string | undefined
  stopReason: string
  /** The sentence for a stop reason; {@link stopReasonError} when absent. */
  reasonError?: (stopReason: string) => string | undefined
}): TurnEnding {
  if (input.aborted) return { error: undefined, completed: false, canceled: true }
  if (input.hitCeiling) return { error: input.stopError(), completed: false, canceled: false }
  if (input.stopReason === 'cancelled') return { error: undefined, completed: false, canceled: true }
  return {
    error: (input.reasonError ?? stopReasonError)(input.stopReason),
    completed: input.stopReason === 'end_turn',
    canceled: false
  }
}

/**
 * An error the engine reported as the turn's last text instead of on the wire
 * ({@link AcpLauncher.turnEndError} — Antigravity's exhausted quota). Only for
 * a turn that ended `end_turn` cleanly: the notice leaves the trailing part
 * (and the answer text), and becomes the turn's error. Earlier parts stay, as
 * {@link finish} keeps them for any error. No longer `completed`, so no
 * handback note is read; never a rate limit (no `budget`, no `rate_limit`
 * code), since a quota's reset can be days away. Left alone under a trusted
 * task control, whose outcome `finish` reports instead of any error.
 */
function engineTurnEndError(deps: AcpDriverDeps, ctx: TurnContext, accumulator: StreamPartsAccumulator, ending: TurnEnding): TurnEnding {
  if (!ending.completed || ending.error || ending.canceled || ctx.conductorOutcome) return ending
  const read = deps.launcher(ctx.launcherId)?.turnEndError
  const text = read ? accumulator.trailingText() : null
  if (!read || text === null) return ending
  let found: { error: string; before: string } | null
  try { found = read(text) } catch { return ending }
  if (!found) return ending
  logger.info('an ACP turn ended on an error the engine reported as text', { agentId: ctx.agent.id, launcher: ctx.launcherId })
  accumulator.cutTrailingText(found.before)
  return { error: found.error, completed: false, canceled: false }
}

function stopReasonError(stopReason: string): string | undefined {
  switch (stopReason) {
    case 'max_tokens':
      return 'The agent reached its output limit before finishing this reply.'
    case 'max_turn_requests':
      return 'The agent reached its limit for how much work one turn may do.'
    case 'refusal':
      return 'The agent declined to answer.'
    default:
      return undefined
  }
}

/**
 * A process that would not start, in a sentence.
 *
 * The underlying message is a spawn error or a protocol timeout — accurate and
 * unreadable — so it is carried as `raw` while the sentence names the engine,
 * which is the part a user can act on.
 */
function startFailureMessage(launcher: AcpLauncherId, detail: string): string {
  return `${ENGINE_DISPLAY_NAMES[launcher] ?? 'the local engine'} could not be started for this agent: ${detail}`
}

/** The engine a start failure names; OpenCode, Gemini and custom commands say "the local engine". */
const ENGINE_DISPLAY_NAMES: Partial<Record<AcpLauncherId, string>> = {
  claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity'
}

/** A JSON-RPC error's numeric code, for the log; never its `data`. */
function acpErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'number' ? code : null
}

/**
 * {@link turnAuthError} for a session that could not be **started** (`session/load`,
 * `session/new`): the launcher's sentence for an auth refusal, else — on the
 * host only — its {@link AcpLauncher.loginGoneAfter}, for an engine that fails
 * the start without saying the login is why. Never for a prompt's error: a
 * turn that ran and failed is not explained by a status read.
 */
async function turnLoginGone(
  deps: AcpDriverDeps,
  ctx: { launcherId: AcpLauncherId },
  plan: { spec: { vault?: { engine: string } | null } },
  error: unknown
): Promise<string | null> {
  const refused = turnAuthError(deps, ctx, plan, error)
  if (refused || plan.spec.vault) return refused
  try {
    return (await deps.launcher(ctx.launcherId)?.loginGoneAfter?.(error)) ?? null
  } catch {
    return null
  }
}

/** The launcher's sentence for a login that is gone, or null. Never throws. */
function turnAuthError(
  deps: AcpDriverDeps,
  ctx: { launcherId: AcpLauncherId },
  plan: { spec: { vault?: { engine: string } | null } },
  error: unknown
): string | null {
  try {
    // A vault turn ran on the vault's launcher: ask that one, never the host's
    // (whose authError marks the host login rejected).
    const vault = plan.spec.vault
    const launcher = vault ? deps.vault?.launcher(vault.engine as never) : deps.launcher(ctx.launcherId)
    return launcher?.authError?.(error) ?? null
  } catch {
    return null
  }
}

/** Tell the wiring a turn was refused for its login ({@link AcpDriverDeps.loginLost}). Never throws. */
function reportLoginLost(
  deps: AcpDriverDeps,
  agent: AgentRow,
  launcherId: AcpLauncherId,
  plan: { spec: { vault?: unknown } }
): void {
  // The host login was not involved in a vault turn.
  if (plan.spec.vault) return
  try {
    deps.loginLost?.(agent, launcherId)
  } catch {
    // The turn's sentence still stands; readiness catches up on the next list read.
  }
}

/** The folder half of readiness, in the scanner's own words. */
export function folderReadiness(folder: AcpFolderView | null): AgentReadiness {
  if (!folder) return { state: 'invalid', reason: ACP_FOLDER_NOT_FOUND }
  switch (folder.readiness) {
    case 'ok':
      return { state: 'ok', reason: null }
    case 'invalid':
      // A folder that only fails validation still runs: its findings are the
      // composer's to show, from the folder itself, not a refusal of the turn.
      if (!folder.blocksTurn) return { state: 'ok', reason: null }
      return {
        state: 'invalid',
        reason:
          folder.readinessReason ?? 'This agent’s folder is not in a state it can be run from.'
      }
    case 'credentials_needed':
    case 'contract_too_new':
      return {
        state: folder.readiness,
        reason:
          folder.readinessReason ?? 'This agent’s folder is not in a state it can be run from.'
      }
    default:
      // A readiness this build does not know is not one it can vouch for.
      return {
        state: 'invalid',
        reason:
          folder.readinessReason ?? 'This agent’s folder is not in a state it can be run from.'
      }
  }
}
