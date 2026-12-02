import type { TaskScript } from './taskScript'
import type { TaskRuntimeInfo } from './taskRuntime'
/**
 * The Task — the unit of work that outlives a chat view.
 *
 * A task is a goal with a status, an assignee, a handoff note and artifacts. It
 * is stored in the desktop's SQLite **always**; a linked profile may carry it
 * further two independent ways:
 *
 *  - through the existing end-to-end-encrypted app-sync, to the user's other
 *    devices (a `task` collection — no server change; the server reads
 *    ciphertext);
 *  - as a record in a remote system, through a `RemoteTaskAdapter`
 *    (`src/main/tasks/adapters/`), when the task is meant to be seen or worked
 *    somewhere else.
 *
 * The DTO is shaped field-for-field like cinna-core's `InputTaskPublicExtended`
 * where the concepts coincide, plus the desktop's own three (`router`,
 * `executor`, `chatId`). That is deliberate: it is the shape with a server, a
 * web UI and a superset of the fields, so one component renders a local task, a
 * replica of a remote one, and — later — a managed agent's task.
 *
 * **Nothing here names a particular remote system.** `remote.adapter` is an
 * opaque id and `assignee.kind` says `remote_agent`, not the vendor. The one
 * place a vendor is named is its own file under `src/main/tasks/adapters/`.
 *
 * Pure type-only module plus constants: imported from main, preload and the
 * renderer alike.
 */
import { CHAT_ROUTERS, DEFAULT_CHAT_ROUTER, type ChatRouter } from './chatRouting'
import type { TaskStatus } from './taskStatus'

/**
 * Task priority, matching cinna-core's set (`input_task.py:128`). The jobs UI
 * already offers exactly these four for a cinna task; this is where the
 * vocabulary belongs now that a task is a first-class thing.
 */
export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent'

/** Every priority, lowest first. The order *is* semantic — it sorts. */
export const TASK_PRIORITIES: readonly TaskPriority[] = ['low', 'normal', 'high', 'urgent']

export const DEFAULT_TASK_PRIORITY: TaskPriority = 'normal'

export function isTaskPriority(value: unknown): value is TaskPriority {
  return (TASK_PRIORITIES as readonly unknown[]).includes(value)
}

/** A priority off the wire. An unknown value is `normal`, never a throw. */
export function parseTaskPriority(raw: string | null | undefined): TaskPriority {
  return isTaskPriority(raw) ? raw : DEFAULT_TASK_PRIORITY
}

/**
 * A value off the wire, narrowed to a known member of a union, or the fallback.
 *
 * The four unions below all cross app-sync, where the sender may be a peer
 * running a newer build. A value this build has never heard of must render as
 * *something* rather than reach a `switch` that has no case for it.
 */
function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  return (allowed as readonly unknown[]).includes(value) ? (value as T) : fallback
}

/**
 * Where the task came from. **Provenance, and it never changes.**
 *
 *  - `local` — created here (by a user, or by a job run).
 *  - `remote` — pulled in from a bound remote system: a task someone created on
 *    the web, an agent-initiated inbox task, a delegated subtask.
 *
 * The same split the plan already made for agents: `agents.source` says who
 * owns the row, `agents.driver` says how it runs. Here {@link TaskOrigin} says
 * where it came from and {@link TaskExecutor} says who is running it.
 */
export type TaskOrigin = 'local' | 'remote'

export const TASK_ORIGINS: readonly TaskOrigin[] = ['local', 'remote']

export function parseTaskOrigin(raw: unknown): TaskOrigin {
  return oneOf(raw, TASK_ORIGINS, 'local')
}

/**
 * Who is running the task **now**, and the field authority that follows from
 * it. Unlike {@link TaskOrigin} this moves: flipping it is how work changes
 * hands, in either direction.
 *
 *  - `desktop` — a driver on some device of the user's is running it. The
 *    desktop writes `status`, `assignee` and `handoffNote`, and pushes them
 *    through the adapter when the task is bound.
 *  - `remote` — the bound system is running it. It writes those fields; the
 *    desktop pulls them and never pushes them.
 *
 * `title`, `description` and `priority` are writable from either side whatever
 * the executor is, reconciled per field on `updatedAt`.
 */
export type TaskExecutor = 'desktop' | 'remote'

export const TASK_EXECUTORS: readonly TaskExecutor[] = ['desktop', 'remote']

export function parseTaskExecutor(raw: unknown): TaskExecutor {
  return oneOf(raw, TASK_EXECUTORS, 'desktop')
}

/**
 * How the task's chat decides who answers — the same routers a chat has, plus
 * `script`, which phase 6 adds and nothing in this phase writes.
 */
export type TaskRouter = ChatRouter | 'script'

export const TASK_ROUTERS: readonly TaskRouter[] = [...CHAT_ROUTERS, 'script']

/**
 * An unknown router falls back to `direct` — one counterparty, the safest of
 * the four, and the one `DEFAULT_CHAT_ROUTER` already names for the same reason.
 */
export function parseTaskRouter(raw: unknown): TaskRouter {
  return oneOf(raw, TASK_ROUTERS, DEFAULT_CHAT_ROUTER)
}

/**
 * Who the task is assigned to.
 *
 * `agentId` is an id **in the space `kind` names**:
 *
 *  - `agent` — an agent on this device; `agentId` is its `agents` row id.
 *  - `model` — the local LLM, or nobody in particular. `agentId` is null.
 *  - `remote_agent` — an agent that exists only in the bound remote system;
 *    `agentId` is *that system's* id for it, which is what a push sends as the
 *    assignee. An earlier version of this comment said the binding's own state
 *    held it, and that could never work: `remote.state` is opaque outside
 *    `src/main/tasks/adapters/` (§5.6 rule 1), so the code that builds the
 *    push — `taskSyncService`, which is outside — may not read it. A field the
 *    only possible writer cannot read is not a field.
 *
 * A `kind: 'agent'` id is device-local and therefore never syncs; a portable
 * descriptor (the `kind: 'agent'` arm of `JobDepDescriptor`, `shared/sync.ts`)
 * travels in its place and is resolved on arrival, exactly as a job's agent
 * already is.
 */
export interface TaskAssignee {
  agentId: string | null
  /** Display name. A hint, not an identity — it may be stale or absent. */
  name: string | null
  kind: TaskAssigneeKind
}

export type TaskAssigneeKind = 'agent' | 'model' | 'remote_agent' | 'script' | 'human'

export const TASK_ASSIGNEE_KINDS: readonly TaskAssigneeKind[] = ['agent', 'model', 'remote_agent', 'script', 'human']

export function parseTaskAssigneeKind(raw: unknown): TaskAssigneeKind {
  return oneOf(raw, TASK_ASSIGNEE_KINDS, 'model')
}

/**
 * Something the task produced, or something it needs, that lives outside the
 * transcript.
 *
 *  - `file` — a path under the app's storage, or an uploaded attachment on the
 *    bound remote. The handoff note export (§5.11) is one of these.
 *  - `link` — a URL. A PR, a deploy, a document.
 *
 * `ref` is interpreted by `kind` and by nothing else; it is a path for a file
 * and a URL for a link.
 */
export interface TaskArtifact {
  kind: 'file' | 'link'
  name: string
  ref: string
}

/**
 * The ceiling on an autonomous run of this task. Stored from this phase so a
 * task carries it across sync and handover; **read** by the headless task
 * runner in phase 6. Nothing enforces it yet, which is why every field is
 * optional — a budget nobody set must be expressible.
 */
export interface TaskBudget {
  maxRounds?: number
  maxMinutes?: number
  maxTokens?: number
}

/**
 * The task's binding to a remote system, as the renderer sees it.
 *
 * Deliberately **not** the full `RemoteBinding` the adapters pass around: the
 * opaque `state` never crosses to the renderer, because nothing outside
 * `src/main/tasks/adapters/` may read it.
 */
export interface TaskRemoteRef {
  /** Ephemeral watched-refresh failure; never persisted or synced. */
  refreshError?: string
  /** The adapter's id. Opaque — a caller asks the adapter for capabilities, never branches on this. */
  adapter: string
  /** The remote's id for this task. */
  id: string
  /** The remote's human-facing key: a short code, `ENG-421`, `#1234`. Display only. */
  key: string | null
  /** Deep link into the remote system, built by the adapter. */
  url: string | null
}

/**
 * A user-defined fact about a task — `estimate: 3`, `area: billing`,
 * `labels: [ui, docs]`. Scalars and flat lists only: the phase-2 task file
 * keeps these in frontmatter, where a nested value would not survive a
 * line-level patch.
 */
export type TaskCustomFieldValue = string | number | boolean | null | readonly (string | number | boolean)[]

export type TaskCustomFields = Record<string, TaskCustomFieldValue>

/** A custom field key: a letter, then letters, digits, `_` or `-`, at most 64 characters. */
export const TASK_CUSTOM_FIELD_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
export const TASK_CUSTOM_FIELDS_MAX = 50
export const TASK_CUSTOM_FIELD_STRING_MAX = 2000

/**
 * Keys a custom field may not take, because the task file format (phase 2)
 * owns them: a custom `status` would be read back as the task's status.
 */
export const TASK_RESERVED_FIELD_KEYS: readonly string[] = [
  'cinna_task', 'id', 'title', 'status', 'priority', 'parent', 'blocked_by',
  'origin', 'assignee', 'goal', 'description', 'created', 'updated'
]

function customScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * Custom fields off an untrusted boundary (IPC, a peer), rebuilt key by key.
 *
 * Returns the rebuilt object, or the first refusal as a sentence the user can
 * read. Pure, so main enforces it and the renderer may ask the same question
 * before sending. An empty object is returned as such; the caller decides
 * whether that means "clear".
 */
export function validateTaskCustomFields(input: unknown): { fields: TaskCustomFields } | { error: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Custom fields must be a set of named values.' }
  }
  const entries = Object.entries(input as Record<string, unknown>)
  if (entries.length > TASK_CUSTOM_FIELDS_MAX) {
    return { error: `A task can have at most ${TASK_CUSTOM_FIELDS_MAX} custom fields.` }
  }
  const fields: TaskCustomFields = {}
  for (const [key, value] of entries) {
    if (!TASK_CUSTOM_FIELD_KEY.test(key)) {
      return { error: `“${key.slice(0, 64)}” is not a field name: start with a letter, then letters, digits, - or _.` }
    }
    if (TASK_RESERVED_FIELD_KEYS.includes(key)) {
      return { error: `“${key}” is a built-in task field and cannot be a custom field.` }
    }
    const tooLong = (v: unknown): boolean => typeof v === 'string' && v.length > TASK_CUSTOM_FIELD_STRING_MAX
    if (value === null || customScalar(value)) {
      if (tooLong(value)) return { error: `“${key}” is longer than ${TASK_CUSTOM_FIELD_STRING_MAX} characters.` }
      fields[key] = value
    } else if (Array.isArray(value) && value.every(customScalar)) {
      if (value.some(tooLong)) return { error: `“${key}” is longer than ${TASK_CUSTOM_FIELD_STRING_MAX} characters.` }
      fields[key] = [...value]
    } else {
      return { error: `“${key}” must be text, a number, true/false or a list of those.` }
    }
  }
  return { fields }
}

/**
 * The file a task lives in when its home is a folder on this machine
 * (`.cinna/tasks/*.md`, the `folder` adapter). Display facts only, written by
 * the pull; absolute, because the path exists on one machine — which is also
 * why such a task never syncs.
 */
export interface TaskFileRef {
  /** Absolute path; the task page opens it in the preview through the assignee. */
  path: string
  /** Custom field keys that are nested or over-long in the file: shown, never written. */
  readOnlyFields: string[]
  /** The file's `blocked_by` ids, read-only in this phase. */
  blockedBy: string[]
}

/**
 * A custom field whose value resolved to a file (`TaskDto.fieldFiles`).
 *
 * `value` is the field's raw string when main resolved it: the page uses the
 * entry only while the field still holds that value, so a stale map is
 * harmless. `path` is the realpath and always lies inside `agentId`'s own
 * folder, so opening it through that agent never needs the user's approval —
 * except for an entry that only exists to hide a duplicate of the File row
 * (`taskFile` true, outside every agent folder), which the page never links.
 */
export interface TaskFieldFile {
  value: string
  /** The agent whose `openAgentFile` opens it. */
  agentId: string
  path: string
  /**
   * The path relative to the linking agent's folder realpath (the form
   * `AgentFileRef.displayPath` has for an inside file), so the renderer's
   * credential-file rule sees `credentials/x`; the absolute path for an entry
   * linked through no agent.
   */
  displayPath: string
  /** The value is the task's own file (`file.path`), which the File row already shows. */
  taskFile: boolean
}

/** One `blocked_by` id of a file task, resolved (`TaskDto.blockedBy`). */
export interface TaskBlocker {
  /** The id as the file writes it. */
  id: string
  /** The task it names in the same folder, or null when it names none. */
  taskId: string | null
  /** That task's title, or null when the id names none. */
  title: string | null
  /** That task's status, or null when the id names none — so a page lists blockers without a fetch each. */
  status: TaskStatus | null
  /** That task is `completed`. */
  done: boolean
}

/** What the index keeps about that file: the DTO's half plus the content digest. */
export interface TaskLocalFile extends TaskFileRef {
  /** sha256 of the bytes last read. Compared with the trusted digest. */
  digest: string
}

/**
 * Who a user-created task is assigned to: an agent on this device, the default
 * chat model, or nobody yet (`null`). Stored as `kind: 'model'` either way —
 * the existing convention, where `model` means "the local LLM, or nobody in
 * particular" (see {@link TaskAssignee}).
 */
export type TaskAssigneeInput = { kind: 'agent'; agentId: string } | { kind: 'model' } | null

/** `task:create` — a task the user writes down by hand. */
export interface TaskCreateInput {
  title: string
  /** Immutable once created; main fills it with the title when omitted. */
  goal?: string
  description?: string
  priority?: TaskPriority
  /** Backlog (`new`, the default) or Ready (`open`). */
  status?: 'new' | 'open'
  assignee?: TaskAssigneeInput
  customFields?: TaskCustomFields
  /**
   * Make it a subtask of this task (the task page's Add subtask). Main
   * refuses a parent that is missing, deleted or archived, or whose assignee
   * is not the new task's — a folder subtask lives in its parent's folder.
   */
  parentTaskId?: string
}

/**
 * `task:update` — the fields a user edits. Title, description, priority and
 * router are writable whoever runs the task; `assignee` is an execution field
 * and main refuses it once the task has a chat, runs elsewhere, is bound to a
 * service, is a script, or a runtime owns it. `customFields: null` clears them.
 */
export interface TaskUpdateInput {
  title?: string
  description?: string | null
  priority?: TaskPriority
  router?: TaskRouter
  assignee?: TaskAssigneeInput
  customFields?: TaskCustomFields | null
}

/** The chat a task is bound to, as {@link TaskDto.chat} names it. */
export interface TaskChatRef {
  id: string
  title: string
  /** A turn (or an autonomous runner's turn) is live in the chat now. */
  running: boolean
}

/**
 * How a chat took part in a task (`task_chats.role`): it created the task
 * (`tasks_create`), was bound to it (a start), reported on it (a successful
 * `tasks_report`), or worked it as a delegation or handover executor. One per
 * chat, the strongest kept: created > delegated > started > reported.
 */
export type TaskChatRole = 'created' | 'started' | 'reported' | 'delegated'

/**
 * Where a session's chat stands for the active profile: openable here, in the
 * Trash, deleted for good, or a chat this profile cannot see.
 */
export type TaskSessionState = 'open' | 'trash' | 'gone' | 'other_profile'

/** One chat that worked on a task, as the task page shows it (`task:sessions`). */
export interface TaskSessionDto {
  /** Only when `state` is `open`: the renderer never gets a chat id it cannot open. */
  chatId: string | null
  /** The chat's title for `open` and `trash`; null when blank (the page says "New Chat") or not visible. */
  title: string | null
  /** A turn is live in it now; false unless `open`. */
  running: boolean
  state: TaskSessionState
  role: TaskChatRole
  /** Epoch milliseconds. */
  firstAt: number
  lastAt: number
}

/** `task:sessions`: the task's sessions in this profile, newest first, and where it started. */
export interface TaskSessionsDto {
  sessions: TaskSessionDto[]
  /** The `created` session if any, else the earliest; null when the task has none. */
  origin: TaskSessionDto | null
  /** Sessions recorded on the same task file's rows in other profiles (0 for a non-folder task). */
  otherProfiles: number
}

/** One task, as every surface sees it. */
export interface TaskDto {
  /** Portable definition; execution checkpoints stay on the executing device. */
  script?: TaskScript | null
  /** Device-local checkpoint state, absent on ordinary or remote tasks. */
  runtime?: TaskRuntimeInfo
  id: string
  title: string
  /** The original ask, immutable once created (cinna's `original_message`). */
  goal: string
  /** The working description, edited as the task is understood. Null until someone edits it. */
  description: string | null
  status: TaskStatus
  priority: TaskPriority
  router: TaskRouter

  origin: TaskOrigin
  executor: TaskExecutor
  /**
   * The sync device id running this task while `executor === 'desktop'`; null
   * means *this* device (and is also what a profile with sync off always has).
   *
   * This is the claim that keeps two devices from both believing they own a
   * run. A peer showing a task whose `executorDevice` is not itself renders it
   * read-only with a Take over action — and taking over is a write that syncs,
   * so the claim is explicit rather than raced.
   */
  executorDevice: string | null
  /**
   * Is **this** device the one running the task — {@link taskRunsHere} already
   * applied, by the main process that knows this device's sync id.
   *
   * Derived rather than stored, and derived *here* rather than in the renderer,
   * because the renderer has no way to ask which device it is: there is no IPC
   * channel for the sync device id and adding one would put a second copy of
   * the rule on the other side of the bridge. A task page showing a replica
   * claimed by another device has to tell that apart from one it may write to,
   * and `executorDevice` alone cannot — both a foreign id and a null read the
   * same way without the local id to compare against.
   */
  runsHere: boolean

  /** The chat this task runs in, on this device. Never syncs — chats are not a synced collection. */
  chatId: string | null
  /**
   * The bound chat as a row shows it: its title, and whether a turn is live
   * there now. Null when the task has no chat, or the chat is not visible
   * here or is in the trash (`chatId` still names it).
   */
  chat: TaskChatRef | null
  /**
   * The bound conversation took this task on itself (`tasks_create` with
   * `category: active`, or an attaching `tasks_report`). Only a report, an
   * answered ask or a person's move changes its status; a turn's end never does.
   */
  sessionOwned: boolean
  assignee: TaskAssignee
  parentTaskId: string | null
  /** cinna's computed pair, mirrored: how many subtasks, how many of them are done. */
  subtaskCount: number
  subtaskCompletedCount: number

  /** Null for a desktop-only task. */
  remote: TaskRemoteRef | null

  /** Markdown, rewritten at each handoff. Exported to a file so a folder agent can read it. */
  handoffNote: string | null
  artifacts: TaskArtifact[]
  budget: TaskBudget | null
  errorMessage: string | null
  /** User-defined fields (`validateTaskCustomFields`); null when the task has none. */
  customFields: TaskCustomFields | null
  /**
   * Custom field values that name an existing file the page can open, keyed
   * by field key ({@link TaskFieldFile}). Resolved in main on the single-task
   * read (`task:get`) only — it touches the disk — so list reads and write
   * results omit it, and a page keeps the last read's map across a write.
   */
  fieldFiles?: Record<string, TaskFieldFile>
  /**
   * The status as the task's home spells it — a folder's own word (`doing`,
   * `Up Next`) — or null when it has none. `status` stays the canonical value
   * Cinna reacts to.
   */
  statusLabel: string | null
  /** The file this task lives in (`.cinna/tasks/`), or null for every other task. */
  file: TaskFileRef | null
  /**
   * The file's current content was not written by Cinna — it appeared or
   * changed outside the app (an editor, a script, `git pull`). Always false
   * for a task with no file.
   */
  fromOutside: boolean
  /**
   * The file's `blocked_by` ids, each resolved against the tasks in the same
   * folder: `done` only when it names a task there whose status is
   * `completed`. An id that names nothing (`taskId` null) blocks. Empty for a
   * task with no file or no `blocked_by`. The dispatcher starts a task only
   * when every entry is done.
   */
  blockedBy: TaskBlocker[]
  /**
   * Why the dispatcher left this task blocked (`Ended without reporting`,
   * `Interrupted when Cinna quit`), or null. Device-local; cleared when the
   * task leaves `blocked`.
   */
  dispatchNote: string | null

  /** Which job run created this task, when one did. Provenance only — the rows may be gone. */
  jobId: string | null
  jobRunId: string | null

  createdAt: Date
  updatedAt: Date
  startedAt: Date | null
  finishedAt: Date | null
}

/**
 * What a surface may ask a task list for.
 *
 * The renderer-facing subset of the repo's own filter: no `remoteAdapter` arm,
 * because which service a task is bound to is a question only the adapters and
 * `taskSyncService` ask, and nothing outside `src/main/tasks/adapters/` may
 * branch on the answer.
 */
export interface TaskListQuery {
  /** Only these statuses. Omitted = every status the other filters allow. */
  statuses?: readonly TaskStatus[]
  executor?: TaskExecutor
  /** Children of this task. Mutually exclusive with `rootOnly`. */
  parentTaskId?: string
  /** Only tasks with no parent. */
  rootOnly?: boolean
  /** Only tasks whose `chatId` is this chat (the composer's Tasks badge). */
  chatId?: string
  /** Archived tasks are excluded unless asked for — they are the filed-away pile. */
  includeArchived?: boolean
}

/**
 * A comment on a task, as the task page lists it (`task:comments`). Written by
 * an agent's `tasks_comment` (a person's own comments come later). The author's
 * name is resolved in main: the agent's current name, or null for a person.
 */
export interface TaskCommentDto {
  id: string
  authorKind: 'agent' | 'user'
  authorAgentId: string | null
  /** The agent's name; null for a person ("You") or an agent this device no longer has. */
  authorName: string | null
  body: string
  createdAt: Date
  /**
   * The best-effort copy to the task's home (its file, or the connected
   * service): `failed` when it did not land there, null when the task has no
   * home to copy to; `pending` while the copy is under way.
   */
  remoteStatus: 'pending' | 'sent' | 'failed' | null
}

/** The longest comment `tasks_comment` accepts. */
export const TASK_COMMENT_MAX = 8000

export interface TaskListSnapshot {
  tasks: TaskDto[]
  /** False until the first remote child refresh; saved rows are always present. */
  refreshed: boolean
  refreshError?: string
}

/** Explicit desktop continuation target; remote assignee ids are not accepted. */
export type DesktopTaskTarget =
  | { kind: 'agent'; agentId: string }
  | { kind: 'model'; modeId?: string }

/**
 * What the task page's composer adds to a start (`task:start`, and the queue's
 * Run next for a named task): the first turn is the task prompt, then this.
 * Validated in main (`parseTaskStartInput`); every field optional.
 */
export interface TaskStartInput {
  /** The user's text from the task page composer, appended after the task prompt in the first turn. */
  message?: string
  /** Files picked/dropped in the composer, still on disk (the composer's `pending` attachments' paths). Main picks the storage scope from the target. */
  files?: { paths: string[] }
  /** Notes to attach as .md files. */
  noteIds?: string[]
}

/**
 * The longest message a start takes. A chat message has no limit of its own;
 * this bounds the payload at five of the composer's largest pastes
 * (`PASTE_MAX_CHARS`).
 */
export const TASK_START_MESSAGE_MAX = 1_000_000
/** The most files, and the most notes, one start attaches. */
export const TASK_START_ATTACHMENTS_MAX = 50

export interface TaskStartResult {
  task: TaskDto
  chatId: string
  /** Main turn identity, not a new job attempt. */
  runId: string
}

/**
 * What `task:start` answers: the start, or `{ gate }` when the task's file
 * changed outside Cinna and the start opened the Inbox approval instead
 * (nothing ran; a thrown code would not survive IPC, so it is data).
 */
export type TaskStartOutcome = TaskStartResult | { gate: string }

/**
 * What `task:delete` removed. A task a job run produced goes together with that
 * run and the run's chat, the way Delete run always removed them; any other
 * task goes alone and its chat stays. Returned as data so the renderer knows
 * which caches to drop.
 */
export interface TaskDeleteResult {
  success: true
  /** The run deleted with the task, or null when no live run produced it. */
  jobRunId: string | null
  jobId: string | null
  chatId: string | null
  chatDeleted: boolean
}

/**
 * What `task:delete` would remove, read before the confirm dialog opens so its
 * copy is final when it appears and matches what the delete does
 * (`ux_rules.md` §5). Answered in main from the same predicate the delete uses
 * — a live run whose `taskId` points back at the task.
 */
export interface TaskDeletePreview {
  /** A live job run produced the task, and is deleted with it. */
  deletesRun: boolean
  /**
   * The chat the task ran in: hard-deleted with the run, left in the Chats
   * list, already in the Trash (left there), or none at all.
   */
  chat: 'deleted_with_run' | 'kept' | 'in_trash' | 'none'
  /** The task came from a job that still exists; the job is never deleted with it. */
  jobStays: boolean
}

/**
 * Where an entry in the inbox stands.
 *
 *  - `open` — waiting for a human. This is what the badge counts.
 *  - `answered` — a resolution was posted back to the driver.
 *  - `rejected` — the user declined (a permission denied, a question dismissed).
 *  - `expired` — the address died before anyone answered: the app restarted,
 *    or the driver process was reaped. Never an error; the row says so and the
 *    task offers a re-run.
 */
export type TaskInputRequestStatus = 'open' | 'answered' | 'rejected' | 'expired'

/**
 * Is this device the one running the task?
 *
 * The rule lives here because two surfaces need the same answer and would
 * otherwise each re-derive it: the renderer, to decide whether to show controls
 * or a read-only "running on <device>" with a Take over action, and the main
 * process, to refuse a write that belongs to another device.
 *
 * Two nulls, and they mean different things:
 *
 *  - A null `executorDevice` means the task was claimed by a device that had no
 *    sync identity — so nobody in particular holds it, which is correct: there
 *    is no other device that could disagree.
 *  - A null `thisDeviceId` means **this** device has no sync identity, and it
 *    therefore owns every desktop-executed task it can see. Sync being off is
 *    the obvious case; the one that bites is `syncService.disconnect`, which
 *    keeps the `sync_state` row and nulls its `deviceId`, and reconnecting
 *    enrols a *new* id. Without this arm, turning sync off would lock the only
 *    device there is out of every task it had already claimed — a run would
 *    never be able to report that it finished.
 *
 * It is a claim, not a lock — taking over is an explicit write that syncs, so
 * two devices cannot both believe they own a run without one of them saying so.
 */
export function taskRunsHere(
  task: Pick<TaskDto, 'executor' | 'executorDevice'>,
  thisDeviceId: string | null
): boolean {
  if (task.executor !== 'desktop') return false
  if (thisDeviceId === null) return true
  return task.executorDevice === null || task.executorDevice === thisDeviceId
}
