import { redactCredentialValues, redactCredentialText } from '../security/serviceCredentialRedaction'
/**
 * Accumulates A2A streaming text parts into a structured list, computing
 * per-part deltas and routing each delta to the renderer with its content kind.
 *
 * Each text Part may carry `metadata['cinna.content_kind']` ∈
 * {text, thinking, tool, tool_result, notice, command_result}.
 *
 * - `tool` parts also carry `cinna.tool_name`, optional `cinna.tool_input`,
 *   and `cinna.tool_id` (pairing key).
 * - `tool_result` parts carry `cinna.tool_id` (matching the originating tool
 *   part) and `cinna.tool_stream` ∈ {stdout, stderr}.
 * - `notice` parts are system-style transitions from the agent (e.g. the
 *   startup ping "Starting up the agent environment, this may take a
 *   moment..."). They are NEVER added to the assistant message's `parts[]`
 *   or `answerText` — instead, the caller iterates `snapshotNotices()` after
 *   the stream completes and persists each as a separate `agent_transition`
 *   row. Notice deltas still post to the port so the live UI can render
 *   them as streaming system messages.
 * - `command_result` parts carry the synchronous output of a platform
 *   slash-command (`/files`, `/agent-status`, `/run:<name>`, …). The agent
 *   stream did not run — the command_result IS the assistant turn — so it
 *   joins the assistant message's `parts[]` and contributes to `answerText()`
 *   so chat previews / titles / search show the command output.
 * - A2A `FilePart`s (`kind: 'file'`) are agent-authored file attachments. They
 *   carry no text — the file metadata lives on `cinna.file_*` — and are
 *   appended as `file` parts (deduped by `file_id`), rendered inline as a
 *   downloadable badge. They contribute nothing to `answerText()`.
 * - `message_draft` parts are a message the agent prepared for the owner to
 *   approve (`metadata['cinna.message_draft'] = {draft_id, status, to, title}`).
 *   Each is its own part (never merged), appended once per `draft_id` — history
 *   replay re-sends it, live it arrives once at the end of the turn — and
 *   contributes nothing to `answerText()`. A later copy of a draft already
 *   held updates its status in place, with no delta.
 * - `cinna.command_invocation` (any kind): verbatim slash invocation, e.g.
 *   "/files" or "/run:rotate_status". Always set on `command_result` parts;
 *   set on `tool` / `tool_result` parts only when the pair was synthesized to
 *   wrap a `/run:*` execution (absent for LLM-initiated tool calls). Used by
 *   the renderer to wrap the affected blocks in a "Command: <invocation>"
 *   frame so the user sees a slash-command UI instead of bare tool plumbing.
 *
 * Merge rules:
 * - Consecutive `text` / `thinking` / `command_result` parts merge into one
 *   entry when the kind matches.
 * - Consecutive `tool` parts merge only when `toolName` matches and they do
 *   not name two different `toolId`s (two calls are two parts).
 *
 * The rule lives in `shared/partMerge.ts`, shared with the renderer's live
 * blocks, so a transcript streams and reloads with the same parts.
 * - Consecutive `tool_result` parts merge only when `toolId` AND `toolStream`
 *   match — preserves interleaved stdout/stderr chronology as separate parts.
 * - `notice` parts never merge with surrounding parts; each unique
 *   `(messageId|artifactId, partIndex)` is one persisted notice row.
 *
 * `answerText()` returns concat of `text` and `command_result` parts — used as
 * the message preview/fallback content (`messages.content`). Parts of a
 * subagent's lane are left out of it.
 *
 * **Lanes.** A part with `cinna.parent_tool_id` is a subagent's work under that
 * Agent call. It carries the id as `parentToolId`, and "continue the last part"
 * looks only at the last part of the same lane, so a subagent's tool calls
 * landing between two of the agent's own text fragments do not split its
 * paragraph (`shared/partMerge.ts`). Skipping is allowed only for a fragment
 * of the same source part (`idPrefix:idx`) that last fed the target: a new
 * source part after other lanes' parts starts a part of its own, and its
 * delta says so with `newPart: true`, since the renderer cannot see sources.
 * The boundary below applies to every lane.
 *
 * **Replay.** A message ingested with `{ replay: true }` may repeat parts the
 * stream already delivered under another message id — the Cinna backend ends a
 * question turn with a final `input-required` status whose message carries the
 * question tool part streamed earlier. There a part that matches one already
 * accumulated is skipped (no append, no delta): by `toolId` when both have one,
 * else by kind, tool name, stream, text and (when both have it) tool input.
 * Each accumulated part answers at most one part of the replayed message. A
 * part that matches nothing is ingested as usual. Only the caller decides a
 * message is a replay; the merge rules above are unchanged, so an agent that
 * calls the same tool twice still gets two calls.
 */
import type {
  ContentKind,
  MessagePart,
  MessagePartDraft,
  MessagePartFile,
  ToolStream
} from '../../shared/messageParts'
import type { RunDeltaEvent } from '../../shared/runEvents'
import { stripCinnaAttachTags } from '../../shared/cinnaAttach'
import { continuingPartIndex, mergedToolInput } from '../../shared/partMerge'

export const KIND_METADATA_KEY = 'cinna.content_kind'
export const TOOL_NAME_METADATA_KEY = 'cinna.tool_name'
export const TOOL_INPUT_METADATA_KEY = 'cinna.tool_input'
export const TOOL_ID_METADATA_KEY = 'cinna.tool_id'
export const TOOL_STREAM_METADATA_KEY = 'cinna.tool_stream'
export const COMMAND_INVOCATION_METADATA_KEY = 'cinna.command_invocation'
/** A notice's tone (`MessagePart.tone`): `'warning'`, or absent for info. */
export const NOTICE_TONE_METADATA_KEY = 'cinna.notice_tone'
/**
 * The Agent tool call a part runs under — set on a subagent's parts (ACP
 * child-session frames) so they form a lane of their own. See `partMerge.ts`.
 */
export const PARENT_TOOL_ID_METADATA_KEY = 'cinna.parent_tool_id'
// Agent-attachment FilePart metadata (see backend a2a_event_mapper.py).
export const FILE_ID_METADATA_KEY = 'cinna.file_id'
export const FILE_NAME_METADATA_KEY = 'cinna.file_name'
export const FILE_MIME_METADATA_KEY = 'cinna.file_mime'
export const FILE_SIZE_METADATA_KEY = 'cinna.file_size'
/** A `message_draft` part's draft (`{draft_id, status, to, title}`; see backend a2a_event_mapper.py). */
export const MESSAGE_DRAFT_METADATA_KEY = 'cinna.message_draft'

const VALID_KINDS: readonly ContentKind[] = [
  'text',
  'thinking',
  'tool',
  'tool_result',
  'notice',
  'command_result',
  'file',
  'message_draft'
] as const
const VALID_STREAMS: readonly ToolStream[] = ['stdout', 'stderr'] as const

export interface PartLike {
  kind: string
  text?: string
  /** Present on A2A FileParts (`kind: 'file'`); `name`/`mimeType` fall back
   *  when the `cinna.file_*` metadata is absent. */
  file?: { uri?: string; name?: string; mimeType?: string } | null
  metadata?: Record<string, unknown> | null
}

export interface MessageLike {
  messageId: string
  parts: PartLike[]
}

export interface ArtifactLike {
  artifactId: string
  parts: PartLike[]
}

/**
 * Sender-side narrow view of the agent stream port — accepts only delta
 * events (the only shape the accumulator emits). Any `StreamPort` typed with
 * the wider `RunEvent` union is assignable here.
 */
export interface DeltaPort {
  postMessage: (msg: RunDeltaEvent) => void
}

export function partKindOf(part: PartLike): ContentKind {
  const k = part.metadata?.[KIND_METADATA_KEY]
  if (typeof k === 'string' && (VALID_KINDS as readonly string[]).includes(k)) {
    return k as ContentKind
  }
  return 'text'
}

/** `'warning'` when the part says so; anything else (absent, unknown) reads as info. */
export function partNoticeToneOf(part: PartLike): 'warning' | undefined {
  return part.metadata?.[NOTICE_TONE_METADATA_KEY] === 'warning' ? 'warning' : undefined
}

export function partToolNameOf(part: PartLike): string | undefined {
  const n = part.metadata?.[TOOL_NAME_METADATA_KEY]
  return typeof n === 'string' ? n : undefined
}

export function partToolInputOf(part: PartLike): Record<string, unknown> | undefined {
  const v = part.metadata?.[TOOL_INPUT_METADATA_KEY]
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, unknown>
  }
  return undefined
}

export function partToolIdOf(part: PartLike): string | undefined {
  const v = part.metadata?.[TOOL_ID_METADATA_KEY]
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export function partToolStreamOf(part: PartLike): ToolStream | undefined {
  const v = part.metadata?.[TOOL_STREAM_METADATA_KEY]
  if (typeof v === 'string' && (VALID_STREAMS as readonly string[]).includes(v)) {
    return v as ToolStream
  }
  return undefined
}

export function partCommandInvocationOf(part: PartLike): string | undefined {
  const v = part.metadata?.[COMMAND_INVOCATION_METADATA_KEY]
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export function partParentToolIdOf(part: PartLike): string | undefined {
  const v = part.metadata?.[PARENT_TOOL_ID_METADATA_KEY]
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

/**
 * Read the agent-attachment metadata off an A2A FilePart. Returns `undefined`
 * (so the part is skipped) when there's no `cinna.file_id` — without it the
 * renderer can't route to the OAuth download path, and a bare signed URI isn't
 * something we surface. Name/mime fall back to the `file` field, then to
 * sensible defaults; size defaults to 0 when the backend omits it.
 */
export function partFileOf(part: PartLike): MessagePartFile | undefined {
  const meta = part.metadata ?? undefined
  const rawId = meta?.[FILE_ID_METADATA_KEY]
  if (typeof rawId !== 'string' || !rawId) return undefined
  const nameMeta = meta?.[FILE_NAME_METADATA_KEY]
  const mimeMeta = meta?.[FILE_MIME_METADATA_KEY]
  const sizeMeta = meta?.[FILE_SIZE_METADATA_KEY]
  const filename =
    (typeof nameMeta === 'string' && nameMeta) ||
    (typeof part.file?.name === 'string' && part.file.name) ||
    'attachment'
  const mimeType =
    (typeof mimeMeta === 'string' && mimeMeta) ||
    (typeof part.file?.mimeType === 'string' && part.file.mimeType) ||
    'application/octet-stream'
  const size = typeof sizeMeta === 'number' && sizeMeta >= 0 ? sizeMeta : 0
  return { fileId: rawId, filename, mimeType, size }
}

/**
 * The draft a `message_draft` part names, or `undefined` (the part is then
 * dropped) without a `draft_id`. `to` and `title` default to empty, `status`
 * to `pending`.
 */
export function partDraftOf(part: PartLike): MessagePartDraft | undefined {
  const raw = part.metadata?.[MESSAGE_DRAFT_METADATA_KEY]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const draft = raw as Record<string, unknown>
  if (typeof draft.draft_id !== 'string' || !draft.draft_id) return undefined
  const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback)
  return { draftId: draft.draft_id, status: str(draft.status, 'pending') || 'pending', to: str(draft.to, ''), title: str(draft.title, '') }
}

/**
 * Outcome of routing one A2A `FilePart`. Surfaced via
 * {@link StreamPartsAccumulatorOptions.onFile} so the host can trace agent
 * attachments — including the *dropped* ones, which otherwise leave no signal
 * for "my agent attached a file but nothing showed up" debugging.
 */
export interface AccumulatedFileEvent {
  status: 'attached' | 'duplicate' | 'skipped'
  fileId?: string
  filename?: string
  /** Set on `'skipped'` — why the part was dropped (e.g. missing file id). */
  reason?: string
}

export interface StreamPartsAccumulatorOptions {
  /**
   * Called once per (part, name+input) pair the first time a tool part is
   * received with structured input metadata. Lets the host (IPC handler) log
   * a friendly tool-call summary alongside the raw event dump.
   */
  onToolCall?: (call: { partKey: string; name: string; input: Record<string, unknown> }) => void
  /**
   * Called for every A2A `FilePart` the accumulator routes — `attached` (new
   * download badge), `duplicate` (deduped by file id; expected on replay), or
   * `skipped` (no usable `cinna.file_id`). Lets the host log attachment
   * outcomes since the accumulator itself stays logger-free.
   */
  onFile?: (event: AccumulatedFileEvent) => void
}

export interface IngestOptions {
  /** The message may repeat parts already accumulated; see "Replay" in the module note. */
  replay?: boolean
}

export interface AccumulatedNotice {
  /** Stable identifier per notice part — `(messageId|artifactId, partIndex)`. */
  partKey: string
  /** Final accumulated text for the notice. */
  text: string
  /** Set only for a warning notice (see `MessagePart.tone`). */
  tone?: 'warning'
}

export class StreamPartsAccumulator {
  private seenPartText = new Map<string, string>()
  private loggedToolCalls = new Set<string>()
  /**
   * File ids already appended as `file` parts. The backend may emit the same
   * attachment more than once (the same path declared twice shares one
   * `file_id`, and history replay re-sends every part), so we attach each
   * `file_id` exactly once — mirrors the backend's per-message dedup rule.
   */
  private seenFileIds = new Set<string>()
  private parts: MessagePart[] = []
  /**
   * Accumulated part index → the source key (`idPrefix:idx`) that last fed it.
   * Lets the lane-skip continue a part only from the source part it was built
   * from (see "Lanes" in the module note).
   */
  private partSource = new Map<number, string>()
  /** Parts below this index are closed to "continue the last part" merging. */
  private boundary = 0
  private answer = ''
  /**
   * Per-part-key accumulated text for `notice`-kind parts. Insertion order is
   * the stream-arrival order of each distinct notice part, which is what
   * `snapshotNotices()` returns — callers persist notices in that order to
   * keep transcript chronology stable.
   */
  private notices = new Map<string, { text: string; tone?: 'warning' }>()
  private readonly opts: StreamPartsAccumulatorOptions

  constructor(opts: StreamPartsAccumulatorOptions = {}) {
    this.opts = opts
  }

  ingestMessage(message: MessageLike, port: DeltaPort, options: IngestOptions = {}): void {
    this.ingest(`msg:${message.messageId}`, message.parts, port, options.replay === true)
  }

  ingestArtifact(artifact: ArtifactLike, port: DeltaPort): void {
    this.ingest(`art:${artifact.artifactId}`, artifact.parts, port)
  }

  private ingest(idPrefix: string, parts: PartLike[] | undefined, port: DeltaPort, replay = false): void {
    if (!Array.isArray(parts)) return
    // Accumulated parts (and notice keys) a replayed part already matched.
    const matched = new Set<MessagePart | string>()
    parts.forEach((part, idx) => {
      // A2A FileParts (agent attachments) carry no text — the payload is on
      // `metadata['cinna.file_*']`. Route them through the file path and bail
      // before the text-delta logic, which assumes a growing `text` string.
      if (part.kind === 'file') {
        this.ingestFilePart(part, port)
        return
      }
      if (part.kind !== 'text' || typeof part.text !== 'string' || !part.text) return
      const key = `${idPrefix}:${idx}`
      const prior = this.seenPartText.get(key) ?? ''
      const text = part.text
      const delta = text.startsWith(prior) ? text.slice(prior.length) : text
      if (!delta) {
        // A tool call's input can arrive after its narration stopped growing:
        // Claude's adapter opens a Skill call with `rawInput: {}` and names the
        // skill in a later `tool_call_update`. Kept, though there is no text.
        if (this.seenPartText.has(key) && !replay) this.refreshToolInput(key, part, port)
        return
      }
      this.seenPartText.set(key, text)
      const kind = partKindOf(part)
      // A draft is one part per draft id, whatever message repeats it.
      if (kind === 'message_draft') {
        this.ingestDraftPart(part, text, port)
        return
      }
      if (replay && this.replayMatch(part, kind, matched)) return

      // Notice parts are agent-side system messages (startup pings, env
      // transitions). They never become part of the assistant message — the
      // streaming service persists each notice as its own `agent_transition`
      // row after the stream completes. Live deltas still post to the port
      // so the renderer can show a streaming system block during startup.
      if (kind === 'notice') {
        // The tone is the part's own; a later fragment of the same part keeps it.
        const earlier = this.notices.get(key)
        const tone = earlier ? earlier.tone : partNoticeToneOf(part)
        this.notices.set(key, { text: (earlier?.text ?? '') + delta, ...(tone ? { tone } : {}) })
        // Each notice part is its own row once saved, so its first fragment
        // opens a live block of its own too: without `newPart` the renderer's
        // and the live cache's merge rule would join two notices in a row.
        port.postMessage({ type: 'delta', kind, text: delta, ...(tone ? { tone } : {}), ...(earlier ? {} : { newPart: true as const }) })
        return
      }

      const isTool = kind === 'tool'
      const isToolResult = kind === 'tool_result'
      const toolName = isTool ? partToolNameOf(part) : undefined
      const toolInput = isTool ? partToolInputOf(part) : undefined
      const toolId = isTool || isToolResult ? partToolIdOf(part) : undefined
      // Backend coerces unknown values to 'stdout' server-side; default here
      // covers the absent-metadata case so the renderer always has a stream label.
      const toolStream: ToolStream | undefined = isToolResult
        ? partToolStreamOf(part) ?? 'stdout'
        : undefined
      // Presence flags this part as originating from a cinna-core slash
      // command (`/run:*` synthesized tool calls; all `command_result` parts).
      // Absent → LLM-initiated tool call, unchanged routing.
      const commandInvocation = partCommandInvocationOf(part)
      // A subagent's part: its own lane, never the answer (see the module note).
      const parentToolId = partParentToolIdOf(part)
      const newPart = this.appendToList(key, kind, delta, toolName, toolInput, toolId, toolStream, commandInvocation, parentToolId)
      port.postMessage({
        type: 'delta',
        kind,
        text: delta,
        toolName,
        toolInput,
        toolId,
        toolStream,
        commandInvocation,
        ...(parentToolId ? { parentToolId } : {}),
        ...(newPart ? { newPart } : {})
      })

      if (toolName && toolInput) this.logToolCall(key, toolName, toolInput)
    })
  }

  private logToolCall(key: string, name: string, input: Record<string, unknown>): void {
    if (this.loggedToolCalls.has(key)) return
    this.loggedToolCalls.add(key)
    this.opts.onToolCall?.({ partKey: key, name, input })
  }

  /**
   * Store a tool part's later input when its text did not grow (see `ingest`).
   * The part is found by tool id, else by the source key that last fed it; a
   * later non-empty input replaces an earlier one, since the last one seen is
   * the complete call (`mergedToolInput`). The change goes out as a delta with
   * no text, so the live block shows the new input; only for a call with an
   * id, since that is what the renderer's merge replaces an input by.
   */
  private refreshToolInput(key: string, part: PartLike, port: DeltaPort): void {
    if (partKindOf(part) !== 'tool') return
    const toolInput = partToolInputOf(part)
    if (!toolInput) return
    const toolId = partToolIdOf(part)
    let index = toolId ? this.parts.findIndex((p) => p.kind === 'tool' && p.toolId === toolId) : -1
    if (index < 0) {
      for (const [at, source] of this.partSource) if (source === key && this.parts[at]?.kind === 'tool') index = at
    }
    const target = this.parts[index]
    if (!target) return
    // Found by its source key, the part is this same call even when the
    // fragment repeats no id.
    const next = mergedToolInput(target, { toolInput, toolId: toolId ?? target.toolId })
    if (!next || (target.toolInput && JSON.stringify(target.toolInput) === JSON.stringify(next))) return
    target.toolInput = next
    const toolName = partToolNameOf(part) ?? target.toolName
    if (toolName) this.logToolCall(key, toolName, next)
    if (!target.toolId) return
    port.postMessage({
      type: 'delta',
      kind: 'tool',
      text: '',
      toolName: target.toolName,
      toolInput: next,
      toolId: target.toolId,
      ...(target.parentToolId ? { parentToolId: target.parentToolId } : {})
    })
  }

  /**
   * Whether a replayed part repeats one already accumulated (see "Replay" in
   * the module note). Marks the match in `matched` so it answers only once.
   */
  private replayMatch(part: PartLike, kind: ContentKind, matched: Set<MessagePart | string>): boolean {
    const text = part.text ?? ''
    if (kind === 'notice') {
      for (const [noticeKey, notice] of this.notices) {
        if (matched.has(noticeKey) || notice.text !== text) continue
        matched.add(noticeKey)
        return true
      }
      return false
    }
    const isTool = kind === 'tool'
    const isToolResult = kind === 'tool_result'
    const toolId = isTool || isToolResult ? partToolIdOf(part) : undefined
    const toolName = isTool ? partToolNameOf(part) : undefined
    const toolInput = isTool ? partToolInputOf(part) : undefined
    const toolStream = isToolResult ? partToolStreamOf(part) ?? 'stdout' : undefined
    const found = this.parts.find((existing) => {
      if (matched.has(existing) || existing.kind !== kind) return false
      if (toolId && existing.toolId) return existing.toolId === toolId
      if (existing.toolName !== toolName || existing.toolStream !== toolStream || existing.text !== text) return false
      return !toolInput || !existing.toolInput || JSON.stringify(toolInput) === JSON.stringify(existing.toolInput)
    })
    if (!found) return false
    matched.add(found)
    return true
  }

  /**
   * Append an agent-attached file as a `file` part and emit a `file` delta.
   * Deduped by `file_id` (see {@link seenFileIds}). File parts never merge —
   * each is a discrete attachment — and contribute nothing to `answerText`.
   */
  private ingestFilePart(part: PartLike, port: DeltaPort): void {
    const file = partFileOf(part)
    if (!file) {
      this.opts.onFile?.({ status: 'skipped', reason: 'missing cinna.file_id' })
      return
    }
    if (this.seenFileIds.has(file.fileId)) {
      this.opts.onFile?.({ status: 'duplicate', fileId: file.fileId, filename: file.filename })
      return
    }
    this.seenFileIds.add(file.fileId)
    this.parts.push({ kind: 'file', text: '', file })
    port.postMessage({ type: 'delta', kind: 'file', text: '', file })
    this.opts.onFile?.({ status: 'attached', fileId: file.fileId, filename: file.filename })
  }

  /**
   * Append a `message_draft` part and post it as one whole delta, once per
   * draft id; a repeat only refreshes the held part's status (no delta: the
   * card reads the draft's current state itself). Never merged, never part
   * of `answerText`.
   */
  private ingestDraftPart(part: PartLike, text: string, port: DeltaPort): void {
    const draft = partDraftOf(part)
    if (!draft) return
    const held = this.parts.find((p) => p.kind === 'message_draft' && p.draft?.draftId === draft.draftId)
    if (held) {
      if (held.draft) held.draft.status = draft.status
      return
    }
    this.parts.push({ kind: 'message_draft', text, draft })
    port.postMessage({ type: 'delta', kind: 'message_draft', text, draft: { ...draft }, newPart: true })
  }

  /**
   * Returns `true` only when a new part was started where the lane-skip would
   * have continued an earlier one — the renderer's merge cannot see source
   * keys, so the delta carries the decision (`RunDeltaEvent.newPart`).
   */
  private appendToList(
    source: string,
    kind: ContentKind,
    delta: string,
    toolName?: string,
    toolInput?: Record<string, unknown>,
    toolId?: string,
    toolStream?: ToolStream,
    commandInvocation?: string,
    parentToolId?: string
  ): true | undefined {
    let index = continuingPartIndex(this.parts, { kind, toolName, toolId, toolStream, parentToolId })
    // Past a boundary only a tool call named by id may still grow (its input
    // can fill in later); text on the far side starts a part of its own.
    if (index >= 0 && index < this.boundary && !(kind === 'tool' && toolId)) index = -1
    // Skipping another lane's parts continues a part only from the source part
    // that built it: two of the agent's messages with only subagent work
    // between them are two parts, not one glued sentence. With no lanes
    // nothing is ever skipped, so this never fires.
    let newPart: true | undefined
    if (
      index >= 0 &&
      !(kind === 'tool' && toolId) &&
      this.partSource.get(index) !== source &&
      this.parts.slice(index + 1).some((part) => part.parentToolId !== parentToolId)
    ) {
      index = -1
      newPart = true
    }
    const last = this.parts[index]
    if (last) {
      last.text += delta
      // Backend may attach `tool_input` / `tool_id` / `command_invocation` only
      // on the first frame of a part — preserve once captured rather than
      // overwriting with undefined.
      // The same call's later input replaces its earlier one (`mergedToolInput`).
      const mergedInput = mergedToolInput(last, { toolInput, toolId })
      if (mergedInput) last.toolInput = mergedInput
      if (toolId && !last.toolId) last.toolId = toolId
      if (commandInvocation && !last.commandInvocation) last.commandInvocation = commandInvocation
      this.partSource.set(index, source)
    } else {
      const next: MessagePart = { kind, text: delta }
      if (toolName) next.toolName = toolName
      if (toolInput) next.toolInput = toolInput
      if (toolId) next.toolId = toolId
      if (toolStream) next.toolStream = toolStream
      if (commandInvocation) next.commandInvocation = commandInvocation
      if (parentToolId) next.parentToolId = parentToolId
      this.partSource.set(this.parts.length, source)
      this.parts.push(next)
    }
    // `command_result` is the substantive answer for slash-command turns
    // (the agent stream did not run), so it joins `text` in the preview
    // string used for chat list snippets and title generation. A subagent's
    // text is its report to the agent, not the agent's answer.
    if (!parentToolId && (kind === 'text' || kind === 'command_result')) this.answer += delta
    return newPart
  }

  /** How many parts the turn has so far — the position a mid-turn user message lands at. */
  partCount(): number {
    return this.parts.length
  }

  /**
   * End the current run of text here: the next fragment starts a new part even
   * when it is the same kind. A user message taken into the running turn sits
   * between the two, so they must persist as two parts.
   */
  breakContinuation(): void {
    this.boundary = this.parts.length
  }

  /** The last part's text when it is the agent's own `text` (not a subagent's), else null. */
  trailingText(): string | null {
    const last = this.parts.at(-1)
    return last && last.kind === 'text' && !last.parentToolId ? last.text : null
  }

  /**
   * Cut the trailing `text` part back to `keep`, a prefix of its text; an
   * empty `keep` removes the part. The answer text loses the same tail. For an
   * engine's own notice the driver turns into the turn's error: nothing is
   * posted, since the turn's rows are written from {@link snapshotParts}.
   */
  cutTrailingText(keep: string): void {
    const index = this.parts.length - 1
    const last = this.parts[index]
    if (!last || last.kind !== 'text' || last.parentToolId || !last.text.startsWith(keep)) return
    const removed = last.text.slice(keep.length)
    if (!removed) return
    if (keep.trim()) {
      last.text = keep
    } else {
      this.parts.pop()
      this.partSource.delete(index)
      this.boundary = Math.min(this.boundary, this.parts.length)
    }
    if (this.answer.endsWith(removed)) this.answer = this.answer.slice(0, this.answer.length - removed.length)
  }

  /**
   * `streaming` is for a read taken while the stream is still open — the quit
   * flush. It also hides an attach tag that has opened but not closed, as the
   * live view does; a part saved then is never revisited, so a tag's first
   * half would otherwise stay in the transcript for good.
   */
  snapshotParts(opts?: { streaming?: boolean }): MessagePart[] {
    // Strip `<cinna_attach>` tags from text the agent streamed raw — the file
    // itself rides a separate `file` part / FilePart, so the literal tag must
    // not persist in the visible text. Only `text`-kind parts can carry it.
    return redactCredentialValues(this.parts.map((p) =>
      p.kind === 'text' ? { ...p, text: stripCinnaAttachTags(p.text, opts) } : p
    ))
  }

  answerText(): string {
    // Cleaned for the `messages.content` column (chat preview / title / search).
    return redactCredentialText(stripCinnaAttachTags(this.answer))
  }

  /**
   * Notices ingested during this stream, in arrival order. Each entry is one
   * persisted `agent_transition` row. Returns an empty array when the agent
   * sent no notice-kind parts (the common case for non-Cinna agents and for
   * Cinna agents that don't emit startup pings).
   */
  snapshotNotices(): AccumulatedNotice[] {
    const out: AccumulatedNotice[] = []
    for (const [partKey, { text, tone }] of this.notices) {
      if (text) out.push({ partKey, text: redactCredentialText(text), ...(tone ? { tone } : {}) })
    }
    return out
  }
}
