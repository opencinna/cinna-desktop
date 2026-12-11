/**
 * Turning an ACP agent's `session/update` notifications into the A2A-shaped
 * message the rest of the pipeline already knows how to read.
 *
 * The successor to `turnStream.ts` (OpenCode over HTTP) and `claudeMessages.ts`
 * (the Claude Agent SDK in-process), both deleted with the runners they served:
 * one wire replaces both, and the same trap applies.
 * `StreamPartsAccumulator` was built for A2A, where every update carries each
 * part's **full text so far** and the accumulator computes the delta itself
 * (`text.slice(prior.length)`). ACP emits **true deltas**: one
 * `agent_message_chunk` per token-ish fragment. So this class does not
 * translate an update into a part — it maintains the *cumulative* message and
 * hands the whole thing back for re-ingestion. Feeding a raw ACP chunk to the
 * accumulator as if it were an A2A part looks right for one chunk and
 * duplicates every character after it.
 *
 * ## What the wire actually looks like
 *
 * Watched, not assumed. Every rule below is checkable against the spike
 * recordings in `../cinna-desktop-spike-acp/spike/acp/{opencode,claude}/
 * recordings/*.ndjson`, distilled into `__fixtures__/` beside this file. One
 * OpenCode turn that calls a tool:
 *
 * ```
 * available_commands_update                  at session/new and session/load
 * agent_thought_chunk  {messageId, content}  ~400 of them, one per fragment
 * tool_call            {toolCallId, title}   title IS the tool name: "write"
 * tool_call_update     status:in_progress    rawInput fills in
 * tool_call_update     status:completed      content[] + rawOutput.output
 * agent_thought_chunk  {messageId: NEW}      the reply after the call
 * agent_message_chunk  {messageId: same}
 *
 * From 1.18.31 a thought chunk's `messageId` is its reasoning *part* id
 * (`prt_…`, one per summary), never the reply's `msg_…`. Nothing persisted
 * depends on it: the turn's parts keep arrival order and only key on it.
 * usage_update                               telemetry only, never the transcript
 * ```
 *
 * Four consequences shape everything below.
 *
 * **1. Only a chunk names a message.** `tool_call` and `tool_call_update` carry
 * no `messageId` at all — in either launcher. So a tool call is filed under the
 * message that was current when it arrived, tracked here because nothing on the
 * wire repeats it. Under the Claude adapter the tool calls of a turn arrive
 * *before* its first chunk (`claude/s2-perms-turn.ndjson`: five tool calls,
 * then the reply), so they land in an anonymous message of their own — which is
 * fine, and far better than adopting the id of whatever message comes next.
 *
 * **2. The first title wins as the tool name.** OpenCode's `tool_call` titles
 * itself `"write"` and its *completed* update retitles the same call
 * `"private/tmp/…/notes.txt"` (`opencode/q2-permission.ndjson`); the Claude
 * adapter goes the other way, titling a Bash call `"Terminal"` and then the
 * command. Neither later title is a tool name. What is authoritative is
 * `_meta.claudeCode.toolName`, then the unstable `name` field, and only then
 * the first title — see {@link resolveToolName}.
 *
 * **3. A tool call ends a run of text.** A turn is text → tool → more text, and
 * the second run must not be appended to the first part: the renderer would
 * show the tool block after a paragraph it interrupted. Every text part is
 * therefore keyed by a generation that a new tool call bumps. Both launchers
 * happen to start a fresh `messageId` after a call as well, so no recording
 * *forces* this rule — it is here so the transcript does not depend on that
 * being true of every agent, which the protocol never promised.
 *
 * **Subagent lanes.** The Claude adapter streams a subagent's child session on
 * the same connection, each frame carrying `_meta.claudeCode.parentToolUseId`
 * = the Agent call that launched it (`claude/subagent_{sync,background}.json`),
 * and the parent keeps talking meanwhile. Those frames form a *lane* of that
 * call: their parts carry `cinna.parent_tool_id`, are filed under the message
 * that owns the Agent call, and touch neither the parent's `generation` nor
 * `currentMessageId` — a child tool call is not the parent's, and before this
 * one cut the parent's sentence mid-word. Each lane has a generation of its
 * own, so the child's text → tool → text still splits as rule 3 says.
 *
 * **4. The union is far wider than the kinds handled here**, and it grows.
 * `SessionUpdate` has 15 members at SDK 1.4.0 and four of them are marked
 * unstable. **Unknown kinds are ignored silently and by default**, and nothing
 * in this file throws: a turn that was going fine must not die because the
 * agent learned a new trick.
 *
 * ## What is deliberately not here
 *
 * No Electron, no filesystem, no process, no clock. Everything this class does
 * is a function of the notifications it has been given, which is what makes the
 * whole update→transcript mapping testable without a binary.
 */

import {
  describePermissionAction,
  describePermissionResource,
  PERMISSION_TOOL_NAME,
  QUESTION_TOOL_NAME,
  type LocalPermissionRequest
} from '../../../../shared/localAgentRequests'
import type { InputQuestion } from '../../../../shared/runEvents'
import { matchOfferedModel } from '../../../../shared/runtimeModelCatalog'
import {
  KIND_METADATA_KEY,
  NOTICE_TONE_METADATA_KEY,
  PARENT_TOOL_ID_METADATA_KEY,
  TOOL_ID_METADATA_KEY,
  TOOL_INPUT_METADATA_KEY,
  TOOL_NAME_METADATA_KEY,
  TOOL_STREAM_METADATA_KEY,
  type PartLike
} from '../../streamPartsAccumulator'
import { CINNA_FRAME_META, type AcpLauncherId, type AcpStreamUpdate, type AcpTelemetryFrame } from './types'
import { readSdkMessage, SDK_MESSAGE_METHOD } from './acpSdkTelemetry'
import type { SessionNotification } from '@agentclientprotocol/sdk'
import { BARE_MCP_TITLE, codeModeCinnaTools, isCodeModeCall, mcpCallOf } from './conductorToolPolicy'
import { ANTIGRAVITY_BUILTIN_TOOLS, ANTIGRAVITY_FILTER_TOOLS } from './antigravityLauncher'
import { codexWaitReports } from './acpActivity'

/** What Antigravity says on an approved ask whose work ran under another id (or was cancelled). */
export const ANTIGRAVITY_UNEXECUTED = 'Tool call was approved but never executed.'

/** The message a block belongs to when no chunk has named one yet. */
const ANON_MESSAGE_ID = 'anon:acp'

/** How much of a tool's most identifying argument a narration line shows. */
const NARRATION_LIMIT = 160
/**
 * A tool result kept in the transcript, in characters: the head and the tail of
 * a longer output, with the gap named. Codex sends a command's whole output, and
 * the part is re-saved on every update, so megabytes must not reach it.
 */
export const TOOL_RESULT_LIMIT = 64 * 1024

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * What one `usage_update` said: `used`/`size` always (mid-turn too), `cost`
 * at the end of each model result, `_meta` for the origin and rate limit.
 */
function usageFrame(update: Record<string, unknown>): AcpTelemetryFrame {
  const frame: AcpTelemetryFrame = {}
  const used = finite(update.used)
  const size = finite(update.size)
  if (used !== undefined) frame.used = used
  if (size !== undefined) frame.size = size
  const cost = record(update.cost)
  const amount = finite(cost?.amount)
  if (amount !== undefined) frame.costUsd = amount
  const meta = record(update._meta)
  if (meta && meta['_claude/origin'] !== undefined) frame.origin = meta['_claude/origin']
  if (meta && meta['_claude/rateLimit'] !== undefined) frame.rateLimit = meta['_claude/rateLimit']
  return frame
}

/**
 * The session's model, out of a list of config options: the one whose
 * `category` is `model` (both adapters), or failing that the one with id
 * `model`. Its `currentValue` is an alias for Claude (`default`, `opus`).
 */
export function selectedModelOf(configOptions: unknown): string | undefined {
  if (!Array.isArray(configOptions)) return undefined
  for (const option of configOptions) {
    const o = record(option)
    if (!o || (o.category !== 'model' && o.id !== 'model')) continue
    const value = str(o.currentValue)
    if (value) return value
  }
  return undefined
}

/** Where a requested model lands among a session's offered model values ({@link resolveOfferedModel}). */
export interface OfferedModelMatch {
  /** The model option's id — what `session/set_config_option` names. */
  configId: string
  /** The option's `currentValue` as the session reported it. */
  current?: string
  /** The offered value the request resolved to, or null when none matches. */
  value: string | null
  /** Every value the session offered, for a log line when nothing matched. */
  offered: string[]
}

/**
 * The offered value a model the desktop chose resolves to, out of a session's
 * config options (`session/new` / `session/load`).
 *
 * The desktop names a Claude model by **alias** (`haiku`, from a work
 * complexity) or by a value the session itself once offered (a chat mode picks
 * from the recorded catalogue). So, in order: the exact value; the same value
 * ignoring case and a context hint (`opus` ↔ `opus[1m]`); then the first
 * offered value sharing a family word with the request (`claude-haiku-4-5` →
 * `haiku`) — never `default`, which names whatever the CLI would pick. That
 * last step keeps the adapter's own guards (`resolveModelPreference`): the
 * context tier must be the request's (`claude-sonnet-4-5` is `sonnet`, not
 * `sonnet[1m]`), and a version the request names must not differ from one
 * the candidate's value, name or description names (`claude-opus-4-1` is not
 * `opus` described as Opus 4.7). Nothing safe → null, and the session keeps
 * its own model. The rule itself is `matchOfferedModel` in
 * `shared/runtimeModelCatalog`, shared with the "no longer offered" warning.
 *
 * Null when the session offers no model option at all.
 */
export function resolveOfferedModel(configOptions: unknown, requested: string): OfferedModelMatch | null {
  if (!Array.isArray(configOptions)) return null
  const option = configOptions.map(record).find((o) => o && (o.id === 'model' || o.category === 'model'))
  const configId = option ? str(option.id) : undefined
  if (!option || !configId) return null
  const offered: { value: string; name: string; description: string }[] = []
  const collect = (items: unknown): void => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      const o = record(item)
      if (!o) continue
      // A grouped select nests its values one level down.
      if (Array.isArray(o.options)) collect(o.options)
      const value = str(o.value)
      if (value && !offered.some((known) => known.value === value)) {
        offered.push({ value, name: str(o.name) ?? '', description: str(o.description) ?? '' })
      }
    }
  }
  collect(option.options)
  const current = str(option.currentValue)
  // The matching rule is shared with the panel and composer's "no longer offered" check.
  const value = matchOfferedModel(offered, requested)
  return { configId, ...(current ? { current } : {}), value, offered: offered.map((o) => o.value) }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

interface MessageState {
  parts: PartLike[]
  /** Part key → index in `parts`. Assigned once, never reassigned. */
  index: Map<string, number>
}

export class AcpMessageStream {
  /**
   * Which engine is on the other end.
   *
   * Recorded rather than used: every rule in this file held for both launchers
   * across the spike recordings, so there is nothing to branch on today. It is
   * a constructor argument anyway because the first launcher-specific quirk —
   * Gemini and Codex are not even installed on the machine this was written on
   * — should land in one named place here rather than be discovered at a call
   * site that has no idea which agent it is talking to.
   */
  readonly launcher: AcpLauncherId | undefined

  private readonly messages = new Map<string, MessageState>()
  /**
   * The message id the current tool calls and notices belong to.
   *
   * Only a chunk carries one, so without this every tool call would be filed
   * under a key of its own and the renderer could not fold a call, its result
   * and the permission ask it raised into one block.
   */
  private currentMessageId: string | undefined
  /** `toolCallId` → the tool name, resolved once on first sight (see rule 2). */
  private readonly toolNames = new Map<string, string>()
  /**
   * `toolCallId` → what the **adapter** said about the call, as opposed to
   * what the model wrote into it. Read by {@link cinnaTool}, which may settle a
   * permission ask silently, so nothing a model can steer may count here.
   */
  private readonly toolEvidence = new Map<string, { adapterName?: string; firstTitle?: string; firstKind?: string; rawInput?: Record<string, unknown>; mcp?: { server: string; tool: string } }>()
  /** OpenCode 2 Code Mode calls (see {@link toolCall}). */
  private readonly codeMode = new Set<string>()
  /** Set by {@link deferCodeModeCalls}. */
  private deferCodeMode = false
  /** `toolCallId` → the message its call part lives in, so its result joins it. */
  private readonly toolMessage = new Map<string, string>()
  /** Which message each ask's block lives in, so its decision joins it. */
  private readonly requestMessage = new Map<string, string>()
  /**
   * `requestId` → the subagent lane of the tool call it is about. An ask a
   * subagent's tool raised is the subagent's, so it and its decision join
   * that lane instead of cutting the parent's sentence.
   */
  private readonly requestLane = new Map<string, string>()
  /** Bumped by every new tool call: what makes text after a call a new part. */
  private generation = 0
  /** Agent call id → its lane's own generation (see "Subagent lanes"). */
  private readonly laneGeneration = new Map<string, number>()
  /** Agent call id → the message its lane's parts are filed under, fixed on first sight. */
  private readonly laneMessage = new Map<string, string>()
  /** `toolCallId` → the lane it was first seen in, for an update that omits it. */
  private readonly toolLane = new Map<string, string>()
  /** One slot per note, so a turn that says two things says them twice. */
  private notes = 0
  /** The last plan rendered, to swallow a re-send that changed nothing. */
  private lastPlan: string | undefined
  /**
   * `toolCallId` → a command's output so far, from its
   * `_meta.terminal_output_delta` fragments (codex-acp 2.x; see
   * {@link toolOutputText}), capped as it grows ({@link appendCommandOutput}).
   * Read once the call completes or fails, then dropped; a call that never
   * ends goes with the stream, which lives for one turn.
   */
  private readonly commandOutput = new Map<string, CommandOutput>()

  constructor(options?: { launcher?: AcpLauncherId }) {
    this.launcher = options?.launcher
  }

  /**
   * Draw an OpenCode 2 `execute` only once it has finished — for a chat
   * runtime whose conductor hides one that ran Cinna's tools alone behind its
   * own blocks (`ConductorLease.ownsCodeModeCalls`). Which tools it ran is
   * known only at the end, and a part once drawn cannot be taken back. Every
   * other session draws the call while it runs.
   */
  deferCodeModeCalls(): void {
    this.deferCodeMode = true
  }

  /**
   * Fold one `session/update` in.
   *
   * Returns an empty update for anything it does not recognise, which is most
   * of the union and deliberately so. The `try` is the backstop behind the
   * structural checks, not a substitute for them: a translator that throws
   * takes down a turn that the agent itself was running perfectly well.
   */
  apply(notification: SessionNotification): AcpStreamUpdate {
    try {
      return this.applyUpdate(notification)
    } catch {
      return {}
    }
  }

  /**
   * An extension notification — `_auth/status_update`, `_session/steering`,
   * `_session/goal`, whatever the next adapter version invents.
   *
   * Nothing here reaches the transcript, and that is the whole point of the
   * method existing: the Claude adapter volunteers the account's **email
   * address** in `_auth/status_update` after every `session/new`, unasked and
   * with no way to switch it off short of refusing subscription use
   * (`claude/s2-perms-turn.ndjson`). Funnelling every extension through one
   * function that keeps nothing is what makes "the driver drops it" a fact
   * about the code rather than a promise about every call site.
   *
   * The one extension read is Claude's raw SDK stream (`_claude/sdkMessage`),
   * and only into the numbers telemetry wants (`readSdkMessage`): its frames
   * repeat the turn's content, which reaches the transcript the usual way.
   */
  applyExt(method: string, params: Record<string, unknown>): AcpStreamUpdate {
    if (method === SDK_MESSAGE_METHOD) {
      const sdk = readSdkMessage(params)
      return sdk ? { sdk } : {}
    }
    return {}
  }

  /**
   * Write a permission ask into the transcript.
   *
   * Filed under the message that owns the tool call the ask is about, so the
   * block sits beside the call that raised it rather than in a stray message of
   * its own. `callId` is what the driver read off `params.toolCall.toolCallId`;
   * an ask that names no call falls back to the current message, which is where
   * the agent was talking when it stopped to ask.
   *
   * Returns nothing when a block for this id already exists, so a re-ask cannot
   * duplicate it.
   */
  askPermission(requestId: string, request: LocalPermissionRequest): AcpStreamUpdate {
    const messageId =
      (request.callId ? this.toolMessage.get(request.callId) : undefined) ?? this.owner()
    this.requestMessage.set(requestId, messageId)
    const lane = this.laneOfRequest(requestId, request.callId)
    return this.writePart(
      messageId,
      `perm:${requestId}`,
      {
        [KIND_METADATA_KEY]: 'tool',
        [TOOL_NAME_METADATA_KEY]: PERMISSION_TOOL_NAME,
        [TOOL_ID_METADATA_KEY]: requestId,
        [TOOL_INPUT_METADATA_KEY]: request as unknown as Record<string, unknown>,
        ...(lane ? { [PARENT_TOOL_ID_METADATA_KEY]: lane } : {})
      },
      describeAcpPermission(request)
    )
  }

  /**
   * Record what was decided, paired to the ask by the same `cinna.tool_id`.
   *
   * The pairing is not cosmetic: the renderer folds the result into the request
   * block, so without it the persisted transcript shows a permission prompt
   * with no record of the answer — an approval nobody can later account for is
   * the worst kind of audit trail.
   */
  settlePermission(requestId: string, text: string): AcpStreamUpdate {
    return this.settle(requestId, text)
  }

  /**
   * Write a question into the transcript, under the reserved tool name the
   * renderer already pattern-matches to show its answer widget.
   *
   * OpenCode asks by calling its own `question` tool with the questions in
   * `rawInput` (`opencode/q3-question-enabled.ndjson`); the Claude adapter
   * would ask through `elicitation/create`, which never fired in the spike
   * because the probe declared no elicitation capability. Either way the driver
   * has already normalised them to {@link InputQuestion}, so this end of the
   * pipe writes the same shape the HTTP path used to.
   *
   * `callId` is the tool call the elicitation names, when it names one — the
   * Claude adapter sends its own `AskUserQuestion` call's id as `toolCallId`.
   * The question is filed beside that call, as a permission ask is, and the id
   * rides in the input: that call's result only restates the answer, and the
   * renderer needs the id to fold it into this block rather than show it twice.
   */
  askQuestion(requestId: string, questions: InputQuestion[], callId?: string): AcpStreamUpdate {
    if (questions.length === 0) return {}
    const messageId =
      (callId ? this.toolMessage.get(callId) : undefined) ??
      this.requestMessage.get(requestId) ??
      this.owner()
    this.requestMessage.set(requestId, messageId)
    const lane = this.laneOfRequest(requestId, callId)
    return this.writePart(
      messageId,
      `question:${requestId}`,
      {
        [KIND_METADATA_KEY]: 'tool',
        [TOOL_NAME_METADATA_KEY]: QUESTION_TOOL_NAME,
        [TOOL_ID_METADATA_KEY]: requestId,
        [TOOL_INPUT_METADATA_KEY]: callId ? { questions, callId } : { questions },
        ...(lane ? { [PARENT_TOOL_ID_METADATA_KEY]: lane } : {})
      },
      questions.length > 1 ? `Asked ${questions.length} questions.` : 'Asked a question.'
    )
  }

  /** The answer, paired to the question by the same id. See {@link settlePermission}. */
  settleQuestion(requestId: string, text: string): AcpStreamUpdate {
    return this.settle(requestId, text)
  }

  /**
   * The desktop speaking in the transcript, as a notice under the current
   * message — a notice rather than text because it is not the agent talking,
   * and notices are the channel for that. `tone: 'warning'` marks a note the
   * user must not miss (a provider error, a turn gone silent): the transcript
   * draws it in the warning colour and never folds it to a dot.
   */
  note(text: string, options: { tone?: 'warning' } = {}): AcpStreamUpdate {
    if (!str(text)) return {}
    this.notes += 1
    return this.writePart(
      this.owner(),
      `note:${this.notes}`,
      {
        [KIND_METADATA_KEY]: 'notice',
        ...(options.tone === 'warning' ? { [NOTICE_TONE_METADATA_KEY]: 'warning' } : {})
      },
      text
    )
  }

  /**
   * The tool name recorded for a tool call id.
   *
   * The driver needs it because a permission ask often names no tool: OpenCode's
   * `session/request_permission` carries a `toolCall` whose `title` is by then
   * the *file path* and which has no `name` at all
   * (`opencode/q2-permission.ndjson` line 274), so the only place the word
   * "write" still exists is the `tool_call` this class already folded in.
   */
  toolName(toolCallId: string): string | undefined {
    return this.toolNames.get(toolCallId)
  }

  /**
   * The Cinna tool a call is for, or null — from what the adapter set, never
   * from a title a model can influence.
   *
   * Engine by engine, because each spells it in a different place, and in two
   * of them the place the others use is the model's own writing:
   *
   * - **Codex** puts `{server, tool, arguments}` in `rawInput` of an MCP call
   *   (contract `codex.mcp.tool-call-naming`); the model's arguments sit one
   *   level down. Its *title* is not enough: a shell call is titled with its
   *   command, and a command can be named `mcp.cinna.x`.
   * - **Claude** names the tool in `_meta.claudeCode.toolName`
   *   (`mcp__cinna__<tool>`). Its `rawInput` is the tool's input — model
   *   writing — so a `server: "cinna"` there means nothing.
   * - **OpenCode** titles a call's first update with the tool name
   *   (`cinna_<tool>`), a registered tool the model cannot invent; its
   *   `rawInput` is the arguments, as for Claude.
   * - **Antigravity** has two shapes (contract `antigravity.mcp.tool-call-naming`).
   *   A call that raises an ask (mode `default`) names server and tool in
   *   `_meta.mcp`, which the server sets: Cinna's when the server is `cinna`.
   *   One that does not (`yolo`) is titled `Running <tool>` with the bare name
   *   and `kind: "other"` — no server anywhere. A shell call's title is its
   *   command line (`execute`), so only the `other` kind counts, and the
   *   name is only a candidate: the permission gate also asks whether Cinna's
   *   server served it this session (`offersCinnaTool`), as it does for every
   *   engine.
   *
   * Anything else — a custom command, an engine this build does not know —
   * answers null, which leaves the ask to the user.
   */
  cinnaTool(toolCallId: string): string | null {
    const evidence = this.toolEvidence.get(toolCallId)
    if (!evidence) return null
    switch (this.launcher) {
      case 'codex': {
        const raw = evidence.rawInput
        return raw?.server === 'cinna' && typeof raw.tool === 'string' && raw.tool !== '' ? raw.tool : null
      }
      case 'claude':
        return withPrefix(evidence.adapterName, 'mcp__cinna__')
      case 'opencode':
        return withPrefix(evidence.firstTitle, 'cinna_')
      case 'antigravity': {
        if (evidence.mcp) return evidence.mcp.server === 'cinna' ? evidence.mcp.tool : null
        if (evidence.firstKind !== 'other') return null
        return (evidence.firstTitle ? BARE_MCP_TITLE.exec(evidence.firstTitle)?.[1] : undefined) ?? null
      }
      default:
        return null
    }
  }

  /**
   * The kind the call was **opened** with: its first sighting, when that was a
   * `tool_call`. Null for an unknown id, and for a call first met as an update.
   * Codex's ask about a command that already started carries no kind of its
   * own, so `codexAutoApproval` reads this one.
   */
  openingKind(toolCallId: string): string | null {
    return this.toolEvidence.get(toolCallId)?.firstKind ?? null
  }

  /** The call's last complete `rawInput`, for showing what an MCP call would send. */
  rawInputFor(toolCallId: string): Record<string, unknown> | undefined {
    return this.toolEvidence.get(toolCallId)?.rawInput
  }

  /**
   * Whether an Antigravity call is an MCP call, in either shape: `_meta.mcp`
   * (an asked call), or `Running <name>` of kind `other` where the name is no
   * built-in's (an unasked one — `Running edit_file` is a built-in's).
   */
  private isAntigravityMcpCall(toolCallId: string): boolean {
    if (this.launcher !== 'antigravity') return false
    const evidence = this.toolEvidence.get(toolCallId)
    if (!evidence) return false
    if (evidence.mcp) return true
    if (evidence.firstKind !== 'other' || !evidence.firstTitle) return false
    const name = BARE_MCP_TITLE.exec(evidence.firstTitle)?.[1]
    return !!name && !ANTIGRAVITY_BUILTIN_TOOLS.includes(name) && !ANTIGRAVITY_FILTER_TOOLS.includes(name)
  }

  /**
   * A call's `rawInput`. Antigravity replays a loaded session's calls with
   * `rawInput` as a JSON **string**; it is read as the object it encodes.
   */
  private rawInputOf(update: Record<string, unknown>): unknown {
    const raw = update.rawInput
    if (this.launcher !== 'antigravity' || typeof raw !== 'string') return raw
    try { return JSON.parse(raw) as unknown } catch { return undefined }
  }

  // ── translation ───────────────────────────────────────────────────────────

  private applyUpdate(notification: SessionNotification): AcpStreamUpdate {
    const update = record(notification?.update)
    if (!update) return {}

    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return this.chunk(update, 'text')
      case 'agent_thought_chunk':
        return this.chunk(update, 'thinking')
      case 'user_message_chunk':
        // The desktop's own message coming back during a `session/load` replay
        // — it is already in the transcript. Dropped **including its
        // `messageId`**: adopting it would file the replayed tool calls under
        // the user's message (`claude/s2-load-after-restart.ndjson`, where the
        // user chunk leads and five tool calls follow).
        return {}
      case 'tool_call':
      case 'tool_call_update':
        return this.toolCall(update)
      case 'plan':
        return this.plan(update)
      case 'current_mode_update': {
        const modeId = str(update.currentModeId)
        return modeId ? { modeId } : {}
      }
      case 'config_option_update':
        return this.configOptions(update)
      case 'usage_update':
        // Telemetry only: a context reading, and at the end of each model
        // result its cost. Nothing reaches the transcript, and whether it
        // ends a turn the agent started is the driver's call (`endsFollowUp`).
        return { telemetry: usageFrame(update) }
      case 'async_task_spawned':
      case 'async_task_progress':
      case 'async_task_state_update':
      case 'subagent_spawned':
      case 'subagent_state_update':
        // Session activity, not transcript content: background processes and
        // subagents are read by `acpActivity.ts` and shown beside the composer.
        return {}
      default:
        // `compaction_*`, `plan_update`, `plan_removed` and
        // whatever comes next. Silence is the contract, not an oversight.
        return {}
    }
  }

  private chunk(update: Record<string, unknown>, kind: 'text' | 'thinking'): AcpStreamUpdate {
    const content = record(update.content)
    // Only text has a transcript representation. An image or an embedded
    // resource in a message chunk is dropped rather than announced, because a
    // `[image]` placeholder spliced into a sentence reads worse than the gap.
    const text = content?.type === 'text' ? str(content.text) : undefined
    const lane = laneOf(update)
    if (lane) {
      // A subagent speaking: its own lane, never the parent's current message.
      if (text === undefined) return {}
      const messageId = this.messageOfLane(lane)
      const state = this.messageState(messageId)
      const key = `${kind}:lane:${lane}:${str(update.messageId) ?? ''}:${this.laneGeneration.get(lane) ?? 0}`
      const idx = this.slot(state, key, () => ({
        kind: 'text',
        text: '',
        metadata: { [KIND_METADATA_KEY]: kind, [PARENT_TOOL_ID_METADATA_KEY]: lane }
      }))
      state.parts[idx] = { ...state.parts[idx], text: (state.parts[idx].text ?? '') + text }
      return { message: { messageId, parts: state.parts } }
    }
    const messageId = str(update.messageId) ?? this.owner()
    this.currentMessageId = messageId
    if (text === undefined) return {}

    const state = this.messageState(messageId)
    const key = `${kind}:${messageId}:${this.generation}`
    const idx = this.slot(state, key, () => ({
      kind: 'text',
      text: '',
      metadata: { [KIND_METADATA_KEY]: kind }
    }))
    state.parts[idx] = { ...state.parts[idx], text: (state.parts[idx].text ?? '') + text }
    return { message: { messageId, parts: state.parts } }
  }

  /** Fold one update's adapter-set facts into {@link toolEvidence}. */
  private recordEvidence(toolCallId: string, update: Record<string, unknown>): void {
    let evidence = this.toolEvidence.get(toolCallId)
    if (!evidence) {
      // Only the `tool_call` that opens a call carries the adapter's title.
      // A later update's title can be model-written (OpenCode titles a bash
      // call with its command), so a call first met as an update — a follow-up
      // stream joining mid-call — gets no title at all.
      evidence = update.sessionUpdate === 'tool_call'
        ? { firstTitle: str(update.title), firstKind: str(update.kind) }
        : {}
      this.toolEvidence.set(toolCallId, evidence)
    }
    const adapterName = str(record(record(update._meta)?.claudeCode)?.toolName)
    if (adapterName && !evidence.adapterName) evidence.adapterName = adapterName
    const mcp = mcpCallOf(update._meta)
    if (mcp && !evidence.mcp) evidence.mcp = mcp
    // Streams in as the call is written; the last complete one stands.
    const raw = nonEmptyRecord(this.rawInputOf(update))
    if (raw) evidence.rawInput = raw
  }

  /**
   * One tool call, folded from however many updates describe it.
   *
   * `tool_call` and `tool_call_update` are handled by the same code on purpose:
   * a `session/load` replay collapses a whole call into a single already-
   * completed `tool_call` (`claude/s2-load-after-restart.ndjson`), so a reader
   * that only produced results from `tool_call_update` would replay a session
   * as a list of calls with no outputs.
   */
  private toolCall(update: Record<string, unknown>): AcpStreamUpdate {
    const toolCallId = str(update.toolCallId)
    if (!toolCallId) return {}
    // Antigravity closes an approved ask's own id as failed while the work
    // runs (and completes) under another id; on a cancel it says the same.
    // The call did not fail, so no failed card is drawn for it.
    if (this.launcher === 'antigravity' && update.status === 'failed' && update.rawOutput === ANTIGRAVITY_UNEXECUTED) return {}

    const fresh = !this.toolNames.has(toolCallId)
    this.recordEvidence(toolCallId, update)
    const lane = this.toolLane.get(toolCallId) ?? (fresh ? laneOf(update) : undefined)
    if (fresh) {
      this.toolNames.set(toolCallId, resolveToolName(update, this.launcher))
      // Rule 3: whatever text was streaming has ended. The next chunk opens a
      // new part instead of continuing the paragraph this call interrupted —
      // in the call's own lane: a subagent's call ends only the subagent's text.
      if (lane) {
        this.toolLane.set(toolCallId, lane)
        this.laneGeneration.set(lane, (this.laneGeneration.get(lane) ?? 0) + 1)
      } else {
        this.generation += 1
      }
    }
    let name = this.toolNames.get(toolCallId) ?? 'tool'
    // **An OpenCode 2 `execute` (Code Mode) is drawn as it runs, like any
    // tool**: its code as the input, so a long call, an ask raised inside it
    // and a call the engine never finished all have a card. Only when it has
    // finished does it say which tools its code ran; one first drawn then that
    // ran a single Cinna tool is named for that tool (`cinna_<tool>`) — a card already drawn keeps `execute`, since a drawn
    // part's name cannot change. A chat runtime defers the card to the end
    // (`deferCodeModeCalls`), where its conductor hides one that ran Cinna's
    // tools alone behind its own blocks, as it hid the direct call.
    if (this.launcher === 'opencode' && name === 'execute' && (this.codeMode.has(toolCallId) || (fresh && isCodeModeCall(update)))) {
      this.codeMode.add(toolCallId)
      const status = str(update.status)
      const finished = status === 'completed' || status === 'failed'
      if (!this.toolMessage.has(toolCallId)) {
        if (!finished && this.deferCodeMode) return {}
        if (finished) {
          const cinna = codeModeCinnaTools(update.rawOutput)
          const distinct = cinna ? [...new Set(cinna)] : []
          if (distinct.length === 1) name = `cinna_${distinct[0]}`
        }
      }
    }
    const messageId =
      this.toolMessage.get(toolCallId) ?? (lane ? this.messageOfLane(lane) : this.owner())
    this.toolMessage.set(toolCallId, messageId)

    const state = this.messageState(messageId)
    const input = nonEmptyRecord(this.rawInputOf(update)) ??
      (this.codeMode.has(toolCallId) ? this.toolEvidence.get(toolCallId)?.rawInput : undefined)
    const idx = this.slot(state, `tool:${toolCallId}`, () => ({
      kind: 'text',
      // The accumulator drops a part with empty text, so a tool call needs a
      // narration line to exist at all; the structured call rides on metadata.
      text: '',
      metadata: {
        [KIND_METADATA_KEY]: 'tool',
        [TOOL_NAME_METADATA_KEY]: name,
        [TOOL_ID_METADATA_KEY]: toolCallId,
        ...(lane ? { [PARENT_TOOL_ID_METADATA_KEY]: lane } : {})
      }
    }))

    let changed = false
    if (input) {
      // `rawInput` streams in as the model writes it — `{}`, then `{file_path}`,
      // then the whole call (`claude/s2-perms-turn.ndjson` lines 28-30). The
      // last one seen is the complete one, so it replaces rather than merges.
      const prior = state.parts[idx].metadata?.[TOOL_INPUT_METADATA_KEY]
      if (prior !== input) {
        state.parts[idx] = {
          ...state.parts[idx],
          metadata: { ...state.parts[idx].metadata, [TOOL_INPUT_METADATA_KEY]: input }
        }
        changed = true
      }
    }
    const narration = describeAcpToolCall(name, input)
    if ((state.parts[idx].text ?? '').length < narration.length) {
      state.parts[idx] = { ...state.parts[idx], text: narration }
      changed = true
    }
    if (this.toolResult(update, toolCallId, state, lane)) changed = true

    return changed ? { message: { messageId, parts: state.parts } } : {}
  }

  /**
   * The tool's output, as a `tool_result` part paired to the call by id.
   *
   * **Only a terminal status produces one.** An in-progress update carries
   * `content` too, but it is a preview of the *input* — the Write call in
   * `claude/s2-perms-turn.ndjson` sends the diff it is about to apply while it
   * is still waiting for permission, and reading that as output would put the
   * result of a tool into the transcript before the user had allowed it to run.
   * A command's streamed fragments are collected on every update, though, and
   * become its result only here.
   */
  private toolResult(
    update: Record<string, unknown>,
    toolCallId: string,
    state: MessageState,
    lane: string | undefined
  ): boolean {
    const status = str(update.status)
    const delta = record(record(update._meta)?.terminal_output_delta)
    if (typeof delta?.data === 'string' && delta.data) {
      this.commandOutput.set(toolCallId, appendCommandOutput(this.commandOutput.get(toolCallId), delta.data))
    }
    if (status !== 'completed' && status !== 'failed') return false
    const streamed = this.commandOutput.get(toolCallId)
    this.commandOutput.delete(toolCallId)
    // Antigravity never sends an MCP tool's result to the client: a completed
    // MCP call's `rawOutput` and `content` are the model's own one-line
    // `toolSummary` (contract `antigravity.mcp.result-not-delivered`), which
    // is not what the tool returned. Such a call completes with no output.
    if (status === 'completed' && this.isAntigravityMcpCall(toolCallId)) return false
    const given = toolOutputText(update.content) || toolOutputText(update.rawOutput) || this.codexWaitOutput(update, toolCallId)
    const text = given ? capToolResult(given) : streamedCommandText(streamed, update)
    if (!text) return false

    const idx = this.slot(state, `result:${toolCallId}`, () => ({
      kind: 'text',
      text: '',
      metadata: {
        [KIND_METADATA_KEY]: 'tool_result',
        [TOOL_ID_METADATA_KEY]: toolCallId,
        // The renderer always wants a stream label. A tool that failed is
        // `stderr` so it reads as the error it is — which is also how a refused
        // permission arrives ("User refused permission to run tool").
        [TOOL_STREAM_METADATA_KEY]: status === 'failed' ? 'stderr' : 'stdout',
        ...(lane ? { [PARENT_TOOL_ID_METADATA_KEY]: lane } : {})
      }
    }))
    if ((state.parts[idx].text ?? '').length >= text.length) return false
    state.parts[idx] = { ...state.parts[idx], text }
    return true
  }

  /**
   * A Codex `wait` call's output: the reports of the agents it waited on.
   * codex-acp sends no `content` or `rawOutput` for a collaboration call; a
   * finished agent's last message is only in `rawInput.agentsStates[id].message`
   * (recorded, CLI 0.162.1 / codex-acp 2.2.2). Not for `sendInput` or
   * `resumeAgent`, whose states repeat the previous run's message.
   */
  private codexWaitOutput(update: Record<string, unknown>, toolCallId: string): string {
    if (this.launcher !== 'codex' || this.toolNames.get(toolCallId) !== 'wait') return ''
    return codexWaitReports(update.rawInput).join('\n\n')
  }

  /**
   * The agent's plan, as a notice.
   *
   * A plan is **replace** semantics — every update is the whole list again —
   * but the accumulator can only ever append to a part (it computes deltas as
   * `text.slice(prior.length)`), so a plan that changed cannot rewrite its own
   * block. Each distinct plan therefore gets a notice of its own, and a re-send
   * that renders identically is swallowed so a plan restated ten times without
   * moving does not fill the transcript with ten copies of itself.
   *
   * No spike recording contains a `plan`: the OpenCode model never produced one
   * and the Claude adapter reports its todo list as a `TodoWrite` tool call.
   * The shape here is the SDK's `Plan`, and the fixture says so.
   */
  private plan(update: Record<string, unknown>): AcpStreamUpdate {
    const entries = Array.isArray(update.entries) ? update.entries : []
    const lines = entries.flatMap((entry): string[] => {
      const e = record(entry)
      const content = e ? str(e.content) : undefined
      if (!content) return []
      const status = e ? str(e.status) : undefined
      const mark = status === 'completed' ? 'x' : status === 'in_progress' ? '~' : ' '
      return [`- [${mark}] ${content}`]
    })
    if (lines.length === 0) return {}
    const text = `Plan:\n${lines.join('\n')}`
    if (text === this.lastPlan) return {}
    this.lastPlan = text
    this.notes += 1
    const metadata = { [KIND_METADATA_KEY]: 'notice' }
    return this.writePart(this.owner(), `note:${this.notes}`, metadata, text)
  }

  /**
   * The session mode, out of a config option.
   *
   * The Claude adapter answers `session/set_mode` with `{}` and reports the new
   * mode only here (`claude/s6-load-set-mode-noturn.ndjson`); it emits no
   * `current_mode_update` at all. The same notification also carries the model
   * option (`category: "model"`), whose value is kept for session telemetry;
   * the thinking-level options are ignored.
   */
  private configOptions(update: Record<string, unknown>): AcpStreamUpdate {
    const options = Array.isArray(update.configOptions) ? update.configOptions : []
    const out: AcpStreamUpdate = {}
    for (const option of options) {
      const o = record(option)
      if (!o) continue
      if (o.id === 'mode' && !out.modeId) {
        const modeId = str(o.currentValue)
        if (modeId) out.modeId = modeId
      }
      const selected = selectedModelOf([o])
      if (selected && !out.selectedModel) out.selectedModel = selected
    }
    return out
  }

  // ── message bookkeeping ───────────────────────────────────────────────────

  private owner(): string {
    return this.currentMessageId ?? ANON_MESSAGE_ID
  }

  /** The lane of the tool call an ask is about (none for the parent's own), remembered for its decision. */
  private laneOfRequest(requestId: string, callId: string | undefined): string | undefined {
    const lane = (callId ? this.toolLane.get(callId) : undefined) ?? this.requestLane.get(requestId)
    if (lane) this.requestLane.set(requestId, lane)
    return lane
  }

  /**
   * Where a subagent lane's parts go: the message that owns its Agent call, or
   * — for a call announced in an earlier turn — the parent's current message
   * when the lane first speaks. Fixed then, so the lane stays in one message.
   */
  private messageOfLane(lane: string): string {
    let messageId = this.laneMessage.get(lane)
    if (!messageId) {
      messageId = this.toolMessage.get(lane) ?? this.owner()
      this.laneMessage.set(lane, messageId)
    }
    return messageId
  }

  private messageState(id: string): MessageState {
    let state = this.messages.get(id)
    if (!state) {
      state = { parts: [], index: new Map() }
      this.messages.set(id, state)
    }
    return state
  }

  private slot(state: MessageState, key: string, make: () => PartLike): number {
    const existing = state.index.get(key)
    if (existing !== undefined) return existing
    const idx = state.parts.length
    state.parts.push(make())
    state.index.set(key, idx)
    return idx
  }

  /**
   * A desktop-authored block: created once, and its text only ever grows.
   *
   * Grow-only rather than overwrite because the accumulator computes deltas by
   * slicing off the prior text — a part whose text shrank or diverged would
   * post a delta that is neither.
   */
  private writePart(
    messageId: string,
    key: string,
    metadata: Record<string, unknown>,
    text: string
  ): AcpStreamUpdate {
    const state = this.messageState(messageId)
    const idx = this.slot(state, key, () => ({ kind: 'text', text: '', metadata }))
    if ((state.parts[idx].text ?? '').length >= text.length) return {}
    state.parts[idx] = { ...state.parts[idx], text }
    return { message: { messageId, parts: state.parts } }
  }

  private settle(requestId: string, text: string): AcpStreamUpdate {
    const messageId = this.requestMessage.get(requestId)
    if (!messageId || !str(text)) return {}
    const lane = this.requestLane.get(requestId)
    return this.writePart(
      messageId,
      `decision:${requestId}`,
      {
        [KIND_METADATA_KEY]: 'tool_result',
        [TOOL_ID_METADATA_KEY]: requestId,
        [TOOL_STREAM_METADATA_KEY]: 'stdout',
        ...(lane ? { [PARENT_TOOL_ID_METADATA_KEY]: lane } : {})
      },
      text
    )
  }
}

/** The Agent call a child-session frame runs under, when it is one. */
export function laneOf(update: Record<string, unknown>): string | undefined {
  const meta = record(update._meta)
  return str(record(meta?.claudeCode)?.parentToolUseId) ?? str(record(meta?.[CINNA_FRAME_META])?.parentToolCallId)
}

/** The rest of `name` after `prefix`, or null. */
function withPrefix(name: string | undefined, prefix: string): string | null {
  return name?.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null
}

/**
 * What to call a tool, in the order the recordings say is trustworthy.
 *
 * `_meta.claudeCode.toolName` is the adapter telling us the real name and it is
 * always right. `name` is ACP's own field for it, marked unstable and absent
 * from every `session/update` in the spike — carried because it is the field
 * the protocol intends for this and a newer agent may start sending it. `title`
 * is a **human sentence** that only happens to be the tool name in OpenCode,
 * and only on the first update; `kind` (`edit`, `execute`, `other`) is the last
 * resort, because a transcript saying "edit" is still better than one saying
 * "Preparing file…".
 *
 * codex-acp 2.x sends `name` too, but it is the model's function
 * (`exec_command` for every shell command) while its `title` says what the
 * call does (`Read file '…'`, the command line, `mcp.cinna.<tool>`), which
 * is what Codex calls were named by before. So for Codex the title comes first.
 */
function resolveToolName(update: Record<string, unknown>, launcher?: AcpLauncherId): string {
  const claudeCode = record(record(update._meta)?.claudeCode)
  const named = launcher === 'codex' ? str(update.title) ?? str(update.name) : str(update.name) ?? str(update.title)
  return str(claudeCode?.toolName) ?? named ?? str(update.kind) ?? 'tool'
}

/** `rawInput` when it says something. An empty object is the model still writing. */
function nonEmptyRecord(value: unknown): Record<string, unknown> | undefined {
  const r = record(value)
  return r && Object.keys(r).length > 0 ? r : undefined
}

/**
 * A tool's output flattened to text, from either place it can arrive.
 *
 * Both launchers use both. OpenCode puts it in `content[].content.text` and
 * again in `rawOutput.output`; the Claude adapter sends a bare string
 * `rawOutput` for Bash and Write, an array of blocks for an MCP tool, and a
 * fenced copy in `content[]`. A reader that knew only one of those would render
 * `[object Object]` — or nothing — for half the tools in a turn.
 *
 * codex-acp (2.2.2, to a client that is not the JetBrains AIR UI) sends a
 * command's output in neither: only as `_meta.terminal_output_delta` fragments
 * (`{data, terminal_id}`), streamed on in-progress updates while it runs, and
 * whatever did not stream on the completing update. That update carries the
 * exit code as `rawOutput: {exit_code}` for a read/search/list command and as
 * `_meta.terminal_exit` for one shown as a terminal (whose opening `tool_call`'s
 * `content[]` is only a `{type:'terminal'}` reference). The CLI never streams
 * what a command prints before its first output poll, so the reviewed adapter
 * patch also puts the whole output on the completing update as
 * `rawOutput: {exit_code, formatted_output}` — the shape 1.11.0 sent, and
 * Antigravity's. That whole output is what is stored. The stream still
 * collects the fragments per call ({@link streamedCommandText}), but reads
 * them only when nothing here had text, so the result never holds the output
 * twice and an unpatched adapter still stores what streamed. A
 * non-zero exit code is kept as a trailing line, since a tool_result has no
 * field for it.
 * A Codex function-call output (`rawOutput.output`) may be a list of
 * `{type:'input_text', text}` items rather than a string, so it is flattened too,
 * and a Codex MCP call's `rawOutput: {result, error}` is read by {@link mcpOutputText}.
 */
function toolOutputText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const block = record(item)
        if (!block) return ''
        // A `ToolCallContent` wrapper (`{type:'content', content:{…}}`) or a
        // bare content block; both appear, so unwrap one level when it is there.
        const inner = record(block.content) ?? block
        if (typeof inner.text === 'string') return inner.text
        // codex-acp's pointer to a terminal it never asks the client to run;
        // the output arrives as `_meta.terminal_output_delta` fragments instead.
        if (block.type === 'terminal') return ''
        if (block.type === 'diff') return `[diff] ${str(block.path) ?? ''}`.trim()
        // Naming the type beats inventing a representation for it.
        return typeof block.type === 'string' ? `[${block.type}]` : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  const r = record(value)
  if (!r) return ''
  if (typeof r.formatted_output === 'string') return commandOutputText(r.formatted_output, r.exit_code)
  return toolOutputText(r.output) || str(r.error) || mcpOutputText(r.result, r.error)
}

/**
 * A command's streamed output, held to {@link TOOL_RESULT_LIMIT} as it
 * arrives: all of it while it fits, then its first and last half-limit
 * characters and how many fell between them — exactly what
 * {@link capToolResult} would keep of the whole, so a command that prints
 * without end costs no more than one stored result.
 */
export interface CommandOutput {
  head: string
  tail: string
  /** Characters dropped between `head` and `tail`; 0 while the whole output is `head + tail`. */
  dropped: number
}

/** `output` with `data` appended, capped (see {@link CommandOutput}). */
export function appendCommandOutput(output: CommandOutput | undefined, data: string): CommandOutput {
  const half = Math.floor(TOOL_RESULT_LIMIT / 2)
  if (!output || output.dropped === 0) {
    const whole = (output ? output.head + output.tail : '') + data
    if (whole.length <= TOOL_RESULT_LIMIT) return { head: whole, tail: '', dropped: 0 }
    return { head: whole.slice(0, half), tail: whole.slice(whole.length - half), dropped: whole.length - 2 * half }
  }
  const tail = output.tail + data
  return { head: output.head, tail: tail.slice(tail.length - half), dropped: output.dropped + Math.max(0, tail.length - half) }
}

/**
 * A command's collected `_meta.terminal_output_delta` output (see
 * {@link toolOutputText}), with its exit code from the completing update's
 * `rawOutput.exit_code` or `_meta.terminal_exit.exit_code`, capped as
 * {@link capToolResult} caps the whole output and its exit line.
 */
function streamedCommandText(streamed: CommandOutput | undefined, update: Record<string, unknown>): string {
  const exitCode = record(update.rawOutput)?.exit_code ?? record(record(update._meta)?.terminal_exit)?.exit_code
  if (streamed === undefined && exitCode === undefined) return ''
  if (!streamed || streamed.dropped === 0) return capToolResult(commandOutputText(streamed ? streamed.head + streamed.tail : '', exitCode))
  // The dropped middle is gone, so the cap is applied here: the head, the
  // gap (the exit line's growth counted), and the tail with its exit line.
  const half = Math.floor(TOOL_RESULT_LIMIT / 2)
  const ending = commandOutputText(streamed.tail, exitCode)
  const omitted = streamed.dropped + ending.length - streamed.tail.length
  return `${streamed.head}\n… ${omitted} characters left out …\n${ending.slice(ending.length - half)}`
}

/**
 * A Codex MCP call's output: codex-acp passes the app-server item through as
 * `rawOutput: { result: { content, structuredContent, _meta } | null, error: { message } | null }`.
 * A tool that answered `isError` arrives as `status: failed` with its message
 * in `result.content` and `error: null` (watched on the pinned CLI); `error` is
 * the call itself failing. `structuredContent` stands in only when there is no content.
 */
function mcpOutputText(result: unknown, error: unknown): string {
  const r = record(result)
  let text = r ? toolOutputText(r.content) : ''
  if (!text && r && r.structuredContent !== undefined && r.structuredContent !== null) {
    text = JSON.stringify(r.structuredContent)
  }
  const failure = str(record(error)?.message)
  return [text, failure].filter(Boolean).join('\n')
}

/** The head and tail of an output over {@link TOOL_RESULT_LIMIT}, with the gap named. */
export function capToolResult(text: string): string {
  if (text.length <= TOOL_RESULT_LIMIT) return text
  const half = Math.floor(TOOL_RESULT_LIMIT / 2)
  const omitted = text.length - 2 * half
  return `${text.slice(0, half)}\n… ${omitted} characters left out …\n${text.slice(text.length - half)}`
}

/**
 * A Codex command's output, with a non-zero exit code as its last line. A
 * negative code is a command the user stopped (`-1`, watched), not a failure
 * worth a line of its own.
 */
function commandOutputText(output: string, exitCode: unknown): string {
  if (typeof exitCode !== 'number' || exitCode <= 0) return output
  const tail = `Exit code ${exitCode}`
  if (!output) return tail
  return `${output}${output.endsWith('\n') ? '' : '\n'}${tail}`
}

/**
 * A one-line narration for a tool call, since a part with no text is dropped.
 *
 * The narration names the tool and its most identifying argument, because a
 * transcript reading "Read" ten times tells the user nothing about what the
 * agent actually did. The key list is the **union** of both vocabularies —
 * OpenCode writes `filePath`, Claude writes `file_path` — rather than a mapping
 * per launcher, because the two never collide and a tool from an agent nobody
 * has run yet still gets a chance at a useful line.
 */
export function describeAcpToolCall(name: string, input?: Record<string, unknown>): string {
  const first = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = input?.[key]
      if (typeof value === 'string' && value !== '') return value
    }
    return undefined
  }
  const detail = first(
    'command',
    // Claude's Skill tool: `{skill: "<plugin>:<name>", args?}`, filled in by a
    // `tool_call_update` after the call opened with `rawInput: {}`.
    'skill',
    'filePath',
    'file_path',
    'path',
    'notebook_path',
    'url',
    'pattern',
    'query',
    'prompt',
    'description'
  )
  if (!detail) return name
  const trimmed =
    detail.length > NARRATION_LIMIT ? `${detail.slice(0, NARRATION_LIMIT - 1)}…` : detail
  return `${name}: ${trimmed}`
}

/**
 * The one line a permission block leads with.
 *
 * Through the shared `describePermissionAction`, which knows every engine's
 * vocabulary, so the user reads the same sentence whichever agent asked —
 * `PermissionRequestBlock` calls the same function on the other side of the
 * bridge, and the two must not be able to disagree.
 */
export function describeAcpPermission(request: LocalPermissionRequest): string {
  const what = request.resources.length > 0
    ? request.resources.map((resource) => {
      const shown = describePermissionResource(request.action, resource)
      return shown.note ? `${shown.text} (${shown.note})` : shown.text
    }).join(', ')
    : request.action
  return `Permission needed to ${describePermissionAction(request.action)}: ${what}`
}
