/**
 * Keeping a bound task and its remote copy in step — the only module that
 * talks to a {@link RemoteTaskAdapter} on a schedule.
 *
 * **The local write already happened.** `taskService` writes SQLite and returns;
 * everything here runs afterwards and may fail freely. That is what makes an
 * unlinked profile, an offline laptop, a 500 and a service this build does not
 * have the same code path: nothing the user did is undone by any of them, and
 * the markers in `tasks.remote_dirty` survive until the remote has actually
 * been told.
 *
 * Four jobs:
 *
 *  - **push** what this device knows and the remote does not — the dirty
 *    fields, the handoff note, and the status as a *path* rather than a
 *    destination;
 *  - **pull** what changed there, through the adapter's `updated_since` cursor;
 *  - **reconcile** periodically, because a delete is invisible to a cursor;
 *  - **hand the work across the seam**, in both directions (§5.10) — which is
 *    the only one of the four a person presses, and the reason it is here is
 *    that it is the only other code allowed to call an adapter. `taskService`
 *    owns the row and the two executor flips; everything that makes a flip
 *    *mean* something — create, note, assign, execute, and the refusal to race
 *    a live agent — is a network call, and lives on this side of that line.
 *
 * ## Three rules that are not obvious, each of which costs data if broken
 *
 * **The status goes up as a path.** cinna-core validates transitions, so a
 * desktop job that ran and finished between two polls has a local task at
 * `completed` and a remote copy still at `new` — and `new` to `completed` is
 * not a legal step. The push asks the remote where it is, walks
 * {@link taskStatusPath}, and sends each step. Sending the destination 400s on
 * every completed task, on a status code that also means "not your task".
 *
 * **The status is only ever pushed while `executor` is `desktop`.** §5.12 rule
 * 4: a task the remote is executing has its status recomputed from its own
 * sessions, so a write from here would be overwritten — correctly, because the
 * server has the last word where the server is doing the work.
 *
 * **A task missing from a pull is not a deleted task.** `list(userId, null)` is
 * the adapter's *active* set, and on cinna that excludes everything completed,
 * cancelled or archived. Dropping whatever the list omits would delete every
 * task the user ever finished. So the reconcile treats an absence as a
 * *question* and asks `fetch` about each one; only a `not_ours` — which an
 * adapter answers only when it is sure — removes the replica.
 *
 * ## What calls this
 *
 * Step 11 gave the loop its producers. `jobService.execute` hands a
 * `cinna_task` job's work over through {@link taskSyncService.handOff} — which
 * is what `executeCinnaTask` used to do by hand, against one hardcoded service
 * — and `jobService.refreshCinnaRun` is now {@link taskSyncService.pullOne}
 * with the run's status derived from the task's. `task:take-over` and
 * `task:remote-live` reach {@link taskSyncService.takeOver} and {@link
 * taskSyncService.liveSession}.
 *
 * `taskSyncScheduler` pushes then pulls at profile activation, focus, resume,
 * and five seconds after each completed pass. Profile changes, suspend and
 * stop invalidate in-flight generations without discarding account cursors;
 * account re-linking also resets cursors and bindings. Watched task reads use
 * `getWatched` to return SQLite immediately and refresh in the background.
 *
 * Full reads coalesce per profile, detail reads per task, and pushes serialize
 * per task. Binding revisions discard snapshots overtaken by another read or
 * push without comparing clocks across devices. Detail polling waits behind an
 * active full read; a contended full pass retains its cursor/history window.
 *
 * The cursor is deliberately in memory for the same reason §5.7 wants a full
 * reconcile on start: a restart costs one active-set pull, which is the pass
 * that would have to happen anyway, plus the bounded history window beside it.
 */

import { createHash } from 'node:crypto'
import { taskRepo, type TaskCreateInput, type TaskRow } from '../db/tasks'
import type { TaskBoardColumn } from '../../shared/folderTasks'
import { installTaskRunnerHooks } from './taskRunnerBridge'
import { taskService, hasUntrustedContent, outsideContentDigest, type RemoteSnapshotPatch } from './taskService'
import { taskStatusPath } from '../tasks/taskStatusPath'
import { resolveTaskFieldFiles } from '../tasks/taskFieldFiles.wiring'
import { adapterFor, allAdapters, localHomeFor } from '../tasks/adapters'
import {
  RemoteTaskError,
  isRemoteDirtyField,
  type RemoteAssignee,
  type RemoteBinding,
  type RemoteDirtyField,
  type RemoteTaskAdapter,
  type RemoteTaskFields,
  type RemoteTaskSnapshot,
  type RemoteWritableField
} from '../tasks/adapters/adapter'
import { parseTaskStatus, type TaskStatus } from '../../shared/taskStatus'
import {
  parseTaskAssigneeKind,
  parseTaskPriority,
  type TaskArtifact,
  type TaskAssignee,
  type TaskDeleteResult,
  type TaskDto,
  type TaskListSnapshot,
  type TaskLocalFile
} from '../../shared/tasks'
import { createLogger } from '../logger/logger'
import { TaskError } from '../errors'
import { taskHandoffRepo } from '../db/taskHandoffs'
import { delegationRepo } from '../db/delegations'
import { taskInputRequestRepo } from '../db/taskInputRequests'
import { messageRepo } from '../db/messages'
import { visibleChat } from '../auth/chatScope'
import { getDb } from '../db/client'
import { taskFileService } from './taskFileService'
import { activeRunsByChat } from './runExecutionState'
import { taskRunnersByChat } from './taskRunnerState'
import { taskRuntimeRepo } from '../db/taskRuntimes'
import { scriptRuntimeRepo } from '../db/scriptRuntimes'
import { handingOffChats, handingOffTasks, taskOperationKey } from './taskOperationState'
import { canTransition } from '../../shared/taskStatus'
import type { TaskHandoffOptions, TaskHandoffTarget, TaskHandoffReceipt } from '../../shared/taskHandoff'

const logger = createLogger('task-sync')

/**
 * How often a pull also reconciles.
 *
 * The first pull of a session always does, because that is §5.7's "on app
 * start" and because a fresh process has no cursor and is already asking for
 * the whole active set. After that it is every twentieth, which at the jobs
 * poll's cadence is often enough that a task deleted on the web does not linger
 * for a working day, and rare enough that the extra `fetch` per missing replica
 * is not a per-poll cost.
 */
const RECONCILE_EVERY = 20

/**
 * What a reason line on a remote status change says. It lands in an audit
 * trail — a `TaskStatusHistory` row and a `status_change` comment, per step.
 *
 * A catch-up of two steps therefore writes two lines, and writing the same
 * sentence twice would describe them as two things that happened rather than as
 * one thing reported late. Every step but the last says so.
 */
const PUSH_REASON = 'Reported by Cinna Desktop'
const CATCH_UP_REASON = 'Reported by Cinna Desktop (catching up)'

/**
 * How far back the cursor is rewound after each pull.
 *
 * The server filters `updated_at > updated_since`, strictly — so a change made
 * in the *same instant* as the newest row a pull saw is never returned again,
 * by any later pull, for ever. It is not a race that resolves itself: the row
 * simply falls into the gap between two passes and stays there.
 *
 * A second of overlap closes it, and costs nothing: an upsert of a row the
 * desktop already has is idempotent, and `applyRemoteSnapshot` skips any field
 * this device still owes the remote, so re-reading a boundary cannot undo a
 * local edit either.
 */
const CURSOR_OVERLAP_MS = 1_000

/**
 * How much finished history the first pull of a session brings in.
 *
 * The first pass has no cursor, so it asks for the adapter's *active* set —
 * which on cinna excludes `completed`, `cancelled` and `archived`. Without this
 * window, a task that finished before the profile linked (or before the app
 * last started) is unreachable by any route: filtered out by status on the
 * first pass, and absent from every later delta unless somebody touches it
 * again.
 *
 * A week, because the question this answers is "what did my agents finish
 * recently", and because the cost is paid per app start rather than per poll.
 * It is a cursored `list`, which carries no status filter and is therefore the
 * only route by which a terminal task arrives at all — and which is **paged**,
 * so it is one request per page rather than one request flat. A wider window is
 * not free: it is more pages, all awaited before the first upsert.
 *
 * **This number is a product decision, not a protocol one**, and nothing renders
 * the tasks it brings in yet. The screen that lists remote tasks is the right
 * place to revisit it — a longer window is one constant away, and an adapter
 * whose history is expensive should narrow it through its own `list` instead.
 */
const FIRST_PASS_BACKFILL_MS = 7 * 24 * 60 * 60 * 1_000

/**
 * The finished-history window, or an empty list if the service could not
 * produce it.
 *
 * **Isolated from the pass that needs it, deliberately.** The active set has
 * already been fetched by the time this runs, and letting a failure here escape
 * would discard it: nothing would be upserted, `state.pulls` would stay at zero,
 * and every later pass would repeat both requests and fail the same way — so a
 * service that answers the active set perfectly and times out on the larger
 * cursored one would sync **nothing at all**, indefinitely, logged as a plain
 * failed pull. A missing week of history is not a reason to lose the week that
 * is live.
 */
async function history(userId: string, adapter: RemoteTaskAdapter): Promise<RemoteTaskSnapshot[]> {
  const since = new Date(Date.now() - FIRST_PASS_BACKFILL_MS)
  try {
    return await adapter.list(userId, since)
  } catch (err) {
    logger.warn('could not read finished history; keeping the active set', {
      adapter: adapter.id,
      error: err instanceof Error ? err.message : String(err)
    })
    return []
  }
}

/**
 * Two lists of snapshots as one, keyed by the remote's id.
 *
 * The active set and the history window overlap by construction — anything
 * active *and* touched inside the window is in both — and upserting the same
 * task twice in one pass is a wasted write plus a duplicate in the parent
 * resolution batch.
 *
 * **The later list wins**, because the two are sequential round trips rather
 * than one instant: a task that changes between them appears in both with
 * different contents, and keeping the first-fetched copy would write the staler
 * one — a task that completed mid-pass recorded as still running. The Map keeps
 * the first insertion's *position*, so the ordering of `first` survives while
 * its values are overwritten.
 */
function mergeById(
  first: RemoteTaskSnapshot[],
  second: RemoteTaskSnapshot[]
): RemoteTaskSnapshot[] {
  const byId = new Map<string, RemoteTaskSnapshot>()
  for (const snapshot of [...first, ...second]) byId.set(snapshot.binding.id, snapshot)
  return [...byId.values()]
}

/** Per (profile, adapter) pull bookkeeping. In memory; a restart resets it. */
interface CursorState {
  cursor: Date | null
  pulls: number
}

const cursors = new Map<string, CursorState>()

/**
 * One push at a time per task.
 *
 * Two passes over the same task interleave at every `await`, and the damage is
 * specific: pass B's `fetch` can predate pass A's writes, so B computes the
 * path `in_progress → completed` for a remote A has already moved to
 * `completed`. `VALID_TRANSITIONS['completed']` is `{archived}`, so B's first
 * step is a 400, which is `rejected`, which **drops a status marker that was
 * legitimately owed**. The "clear only if the value has not moved" rule cannot
 * catch that one: the local value is innocent, and the conflict was
 * manufactured by this process. It also doubles the audit trail on the web,
 * where every step writes a history row and posts a `status_change` comment.
 *
 * Per **task**, not per profile: two tasks' statuses are independent on the
 * server, so there is nothing for them to race over, and a profile-wide lock
 * would serialise a whole `pushAll` behind one slow upload.
 */
const pushesInFlight = new Map<string, Promise<void>>()
const pullsInFlight = new Map<string, Promise<void>>()
const readsInFlight = new Map<string, Promise<TaskDto | null>>()
const childrenInFlight = new Map<string, Promise<TaskDto[]>>()
const childrenRefreshState = new Map<string, Omit<TaskListSnapshot, 'tasks'>>()
const handoffsInFlight = new Map<string, { intent: string; promise: Promise<TaskDto> }>()
const unboundCreates = new Map<string, number>()
let globalEpoch = 0
const profileEpochs = new Map<string, number>()
// Revisions order local read/write operations without comparing clocks across devices.
const revisions = new Map<string, number>()
const refreshErrors = new Map<string, string>()

function bindingKey(userId: string, binding: Pick<RemoteBinding, 'adapter' | 'id'>): string {
  return JSON.stringify([userId, binding.adapter, binding.id])
}

function bump(key: string): void {
  revisions.set(key, (revisions.get(key) ?? 0) + 1)
}

function readIsCurrent(userId: string, binding: RemoteBinding, revision: number): boolean {
  const row = taskRepo.getByRemote(userId, binding.adapter, binding.id)
  return (revisions.get(bindingKey(userId, binding)) ?? 0) === revision &&
    (!row || !pushesInFlight.has(cursorKey(userId, row.id)))
}

function generation(userId: string): string {
  return `${globalEpoch}:${profileEpochs.get(userId) ?? 0}`
}

function bindingIsCurrent(userId: string, taskId: string, binding: RemoteBinding, started: string): boolean {
  const current = taskRepo.getById(userId, taskId)
  return generation(userId) === started && !!current && !current.deletedAt &&
    current.remoteAdapter === binding.adapter && current.remoteId === binding.id
}

/**
 * A profile id never contains a space (nanoid's alphabet, or `__default__`), so
 * the prefix up to the first one is the profile and `resetCursors(userId)` can
 * select a profile's keys without a second map.
 */
function cursorKey(userId: string, adapterId: string): string {
  return `${userId} ${adapterId}`
}

function stateFor(userId: string, adapterId: string): CursorState {
  const key = cursorKey(userId, adapterId)
  const existing = cursors.get(key)
  if (existing) return existing
  const created: CursorState = { cursor: null, pulls: 0 }
  cursors.set(key, created)
  return created
}

/** The binding a row carries, or null when it is not bound to anything. */
function bindingOf(row: TaskRow): RemoteBinding | null {
  if (!row.remoteAdapter || !row.remoteId) return null
  return {
    adapter: row.remoteAdapter,
    id: row.remoteId,
    key: row.remoteKey,
    url: row.remoteUrl,
    state: row.remoteState ?? {}
  }
}

/**
 * What a failed call means for the marker that caused it.
 *
 * The distinction the whole taxonomy turns on is `not_ours` against
 * `rejected` — one drops the binding for ever and the other keeps it — and on
 * cinna-core both arrive as a 400. Telling them apart is the adapter's job;
 * acting on the answer is this one's.
 */
type Consequence = 'retry' | 'drop' | 'unbind'

function consequenceOf(err: unknown, what: string): Consequence {
  if (err instanceof RemoteTaskError) {
    switch (err.code) {
      case 'unavailable':
        return 'retry'
      case 'not_ours':
        return 'unbind'
      case 'rejected':
      case 'invalid_request':
      case 'unsupported':
        // Understood and refused, or a call that does not make sense. Retrying
        // it unchanged fails the same way for ever, and a marker that can never
        // clear makes every later push do the same doomed work first.
        logger.warn('a change will not be sent', { what, code: err.code, detail: err.detail })
        return 'drop'
    }
  }
  // An adapter that threw something that is not a `RemoteTaskError` has broken
  // its own contract (`failure.is_domain`). Loud, and retried — losing a user's
  // edit over an adapter bug is the worse of the two mistakes.
  logger.error('a remote call failed in a way its adapter does not describe', {
    what,
    error: err instanceof Error ? err.message : String(err)
  })
  return 'retry'
}

/**
 * Would writing this patch change anything the user or a peer could see?
 *
 * Asked because the cursor is deliberately rewound a second on every pass, so
 * the newest row falls inside the window **for ever** — and without this the
 * steady state of an idle profile is a database write and a filesystem write,
 * per poll, per task at the boundary, describing a change that did not happen.
 *
 * It compares the *outcome* rather than the timestamps, and that is not
 * fussiness. Every timestamp column here is drizzle
 * `integer({ mode: 'timestamp' })`, which is **seconds**: a `Date` carrying
 * milliseconds comes back rounded down, so `stored.getTime() === fresh.getTime()`
 * can never be true and the guard would silently never fire. Comparing at
 * second resolution instead swaps that for the opposite fault — a real edit
 * made within the same second as the last one is discarded as "nothing to say".
 * Neither is a trade worth making when the question being asked is simply
 * whether the write is a no-op, which is directly checkable.
 *
 * The `owed` skips mirror {@link taskService.applyRemoteSnapshot}: a field this
 * device still has to push is not one the pull would write, so a difference
 * there is not a reason to write.
 */
function wouldChange(row: TaskRow, patch: RemoteSnapshotPatch): boolean {
  const owed = new Set<string>(row.remoteDirty ?? [])
  if (patch.title !== undefined && !owed.has('title') && patch.title !== row.title) return true
  if (
    patch.description !== undefined &&
    !owed.has('description') &&
    patch.description !== row.description
  ) {
    return true
  }
  if (patch.priority !== undefined && !owed.has('priority') && patch.priority !== row.priority) {
    return true
  }
  if (!owed.has('status')) {
    if (patch.status !== undefined && patch.status !== row.status) return true
    if (patch.errorMessage !== undefined && patch.errorMessage !== row.errorMessage) return true
  }
  if (patch.assignee !== undefined && !owed.has('assignee')) {
    if (patch.assignee.agentId !== row.assigneeAgentId) return true
    if (patch.assignee.name !== row.assigneeName) return true
    if (patch.assignee.kind !== row.assigneeKind) return true
  }
  if (patch.parentTaskId !== undefined && patch.parentTaskId !== row.parentTaskId) return true
  if (patch.binding !== undefined) {
    if (patch.binding.key !== row.remoteKey) return true
    if (patch.binding.url !== row.remoteUrl) return true
  }
  if (patch.statusLabel !== undefined && !owed.has('status') && patch.statusLabel !== row.statusLabel) return true
  if (patch.customFields !== undefined && !owed.has('customFields') &&
    JSON.stringify(patch.customFields) !== JSON.stringify(row.customFields ?? null)) return true
  if (patch.localFile !== undefined && JSON.stringify(patch.localFile) !== JSON.stringify(row.localFile ?? null)) return true
  if (patch.trustedDigest !== undefined && patch.trustedDigest !== row.trustedDigest) return true
  return false
}

/** A task that has stopped. Nobody is waiting on one, which is what makes it cheap to skip. */
function isTerminalStatus(status: TaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'error' ||
    status === 'cancelled' ||
    status === 'archived'
  )
}

const WRITABLE: readonly RemoteWritableField[] = ['title', 'description', 'priority', 'assignee', 'customFields']

function isWritableField(field: RemoteDirtyField): field is RemoteWritableField {
  return (WRITABLE as readonly string[]).includes(field)
}

/** The writable fields, as a patch the adapter takes. */
function fieldPatch(
  row: TaskRow,
  fields: readonly RemoteWritableField[]
): Partial<RemoteTaskFields> {
  const patch: Partial<RemoteTaskFields> = {}
  for (const field of fields) {
    if (field === 'title') patch.title = row.title
    if (field === 'description') patch.description = row.description
    if (field === 'priority') patch.priority = parseTaskPriority(row.priority)
    if (field === 'assignee') patch.assignee = toRemoteAssignee(row)
    if (field === 'customFields') patch.customFields = row.customFields ?? null
  }
  return patch
}

/**
 * The task's assignee as the remote can understand it, or null.
 *
 * **Only an assignee the remote could possibly know.** `assigneeAgentId` is an
 * id in the space its `kind` names — a local `agents` row for `agent`, and the
 * remote's own id for `remote_agent` — so a `remote_agent` is the one kind that
 * has a reference to send. A local agent's id on a remote would name nothing,
 * or worse, name something else.
 *
 * Not read out of `remoteState`, which is opaque outside `tasks/adapters/` by
 * §5.6 rule 1; `shared/tasks.ts` used to say the binding state held this, which
 * no caller outside the adapters could ever have honoured. Corrected there.
 *
 * Null means two things and the callers want them treated differently, which is
 * why this answers with the value rather than the distinction: in a dirty-field
 * push it is "clear the assignee", because the marker says the user changed it;
 * in a hand-over it is "there is nobody to send", and {@link
 * taskSyncService.handOff} skips the call rather than clearing what the remote
 * already has.
 */
function toRemoteAssignee(row: TaskRow): RemoteAssignee | null {
  const kind = parseTaskAssigneeKind(row.assigneeKind)
  return kind === 'remote_agent' && row.assigneeAgentId
    ? { ref: row.assigneeAgentId, name: row.assigneeName, kind }
    : null
}

/**
 * The adapter a hand-over goes to when the task does not already name one.
 *
 * The first registered adapter this profile can actually use. With one
 * implementation in the build that is "cinna, if this profile is linked to a
 * Cinna account" — and the point is that `jobService` gets to that answer
 * without the word: §5.8 originally wrote `job.type === 'cinna_task' ? 'cinna'
 * : null` straight into the job path, which is the phase's own exit criterion
 * broken in the one file most likely to be read as precedent.
 *
 * `null` when the profile can use none of them, which a caller turns into a
 * sentence. Registration order decides between two ready adapters; the day
 * there are two, the choice belongs to the user and this becomes an argument
 * rather than a default — which is why it is one function and not a rule spread
 * over the callers.
 */
async function preferredAdapter(userId: string): Promise<RemoteTaskAdapter | null> {
  for (const adapter of allAdapters()) {
    // A task's home by construction (a folder) is never where work is handed.
    if (!adapter.capabilities().handoffTarget) continue
    if ((await adapter.availability(userId)).ready) return adapter
  }
  return null
}

/**
 * Does the field a marker stands for still hold what it held when the push read
 * it?
 *
 * Rendered rather than compared field by field so `null` and the string
 * `"null"` cannot collide, and so the assignee — three columns behind one
 * marker — is one comparison.
 */
function sameValue(before: TaskRow, after: TaskRow, field: RemoteDirtyField): boolean {
  return render(before, field) === render(after, field)
}

function render(row: TaskRow, field: RemoteDirtyField): string {
  switch (field) {
    case 'title':
      return JSON.stringify(row.title)
    case 'description':
      return JSON.stringify(row.description)
    case 'priority':
      return JSON.stringify(row.priority)
    case 'assignee':
      return JSON.stringify([row.assigneeAgentId, row.assigneeName, row.assigneeKind])
    case 'status':
      return JSON.stringify(row.status)
    case 'handoffNote':
      return JSON.stringify(row.handoffNote)
    case 'customFields':
      return JSON.stringify(row.customFields ?? null)
  }
}

/**
 * The assignee's id in the space its kind names: the remote's own id for a
 * `remote_agent`, a local `agents` row for an `agent` (a folder home's agent).
 */
function assigneeAgentId(snapshot: RemoteTaskSnapshot): string | null {
  const kind = snapshot.assignee?.kind
  return kind === 'remote_agent' || kind === 'agent' ? (snapshot.assignee?.ref ?? null) : null
}

/** The file a snapshot came from, as the index keeps it; null when it is none. */
function localFileOf(snapshot: RemoteTaskSnapshot): TaskLocalFile | null {
  const file = snapshot.file
  if (!file) return null
  return { path: file.path, digest: file.digest, readOnlyFields: [...file.readOnlyFields], blockedBy: [...file.blockedBy] }
}

/**
 * The binding state a snapshot leaves on `row`: the snapshot's own, unless the
 * row still owes the remote some fields and the adapter keeps part of its
 * state for those ({@link RemoteTaskAdapter.stateWhileOwed}). Read with the
 * row as it is at the moment of writing — no await between this and the write.
 */
function owedStateOf(adapter: RemoteTaskAdapter, row: TaskRow | null | undefined, snapshot: RemoteTaskSnapshot): Record<string, unknown> {
  const owed = (row?.remoteDirty ?? []).filter(isRemoteDirtyField)
  if (!row || !adapter.stateWhileOwed || owed.length === 0 || !row.remoteState) return snapshot.binding.state
  return adapter.stateWhileOwed(row.remoteState, snapshot.binding.state, owed)
}

/** A snapshot, in the desktop's words, with the parent already resolved. */
function patchFrom(
  snapshot: RemoteTaskSnapshot,
  parentTaskId: string | null,
  /** The adapter and the row it lands on, when that row may still owe fields. */
  onto?: { adapter: RemoteTaskAdapter; row: TaskRow | null | undefined }
): RemoteSnapshotPatch {
  const extra: Pick<RemoteSnapshotPatch, 'statusLabel' | 'customFields' | 'localFile' | 'trustedDigest'> = {}
  if (snapshot.statusLabel !== undefined) extra.statusLabel = snapshot.statusLabel
  if (snapshot.customFields !== undefined) extra.customFields = snapshot.customFields
  if (snapshot.file !== undefined) extra.localFile = localFileOf(snapshot)
  if (snapshot.file?.ours) extra.trustedDigest = snapshot.file.digest
  const assignee: TaskAssignee | undefined = snapshot.assignee
    ? {
        // `agentId` is an id **in the space `kind` names**, so the remote's own
        // `ref` belongs here for a `remote_agent` and nowhere else. Dropping it
        // — which the first version did — is what left a replica unable to push
        // an assignee at all: the only place the remote's agent id ever arrives
        // is this snapshot, and a pull is the only way a replica gets one.
        agentId: assigneeAgentId(snapshot),
        name: snapshot.assignee.name,
        kind: snapshot.assignee.kind
      }
    : undefined
  return {
    ...extra,
    title: snapshot.title,
    description: snapshot.description,
    priority: snapshot.priority,
    status: snapshot.status,
    assignee,
    parentTaskId,
    errorMessage: snapshot.errorMessage,
    updatedAt: snapshot.updatedAt,
    binding: {
      key: snapshot.binding.key,
      url: snapshot.binding.url,
      state: onto ? owedStateOf(onto.adapter, onto.row, snapshot) : snapshot.binding.state
    }
  }
}

/**
 * One push pass. Serialised per task by {@link taskSyncService.push}, which is
 * the only caller — see {@link pushesInFlight} for what two of these
 * interleaving costs.
 */
async function pushOne(userId: string, taskId: string): Promise<void> {
  if (taskHandoffRepo.unresolved(userId, taskId)) return
  const started = generation(userId)
  const row = taskRepo.getById(userId, taskId)
  if (!row || row.deletedAt) return
  const bound = bindingOf(row)
  if (!bound) return
  const valid = (): boolean => {
    const current = taskRepo.getById(userId, taskId)
    return bindingIsCurrent(userId, taskId, bound, started) &&
      current?.executor === row.executor && current?.executorDevice === row.executorDevice
  }
  const stale = new Error('The task binding changed during sync')
  const call = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (!valid()) throw stale
    const value = await operation()
    if (!valid()) throw stale
    return value
  }

  const owed = (row.remoteDirty ?? []).filter(isRemoteDirtyField)
  if (owed.length === 0) return

  const adapter = adapterFor(bound.adapter)
  const availability = await adapter.availability(userId)
  if (!availability.ready || !valid()) return

  const caps = adapter.capabilities()
  const remaining = new Set<RemoteDirtyField>(owed)
  let binding = bound
  /**
   * Did the service answer, about anything? A refusal counts — the server
   * spoke. Only "it did not answer" leaves the binding as stale as it was.
   */
  let contacted = false

  /** Returns false when the binding is gone and there is nothing left to do. */
  const settle = (err: unknown, what: string, markers: RemoteDirtyField[]): boolean => {
    if (err === stale || !valid()) return false
    const consequence = consequenceOf(err, what)
    if (consequence !== 'retry') contacted = true
    if (consequence === 'unbind') {
      taskService.unbindRemote(userId, taskId, `${what}: ${describe(err)}`, { confirmedMissing: true })
      return false
    }
    if (consequence === 'drop') for (const marker of markers) remaining.delete(marker)
    return true
  }

  // The writable fields, in one patch.
  //
  // A field the remote cannot take is not owed to it. Dropping the marker
  // rather than retrying is the difference between "this service has no
  // priority" and "this service is down".
  const writable = owed.filter(isWritableField)
  for (const field of writable) {
    if (!caps.writeFields.includes(field)) remaining.delete(field)
  }
  const fields = writable.filter((field) => caps.writeFields.includes(field))
  if (fields.length > 0) {
    /** One PATCH. `refused` means the remote understood it and said no. */
    const attemptFields = async (
      batch: RemoteWritableField[]
    ): Promise<'sent' | 'refused' | 'retry' | 'unbound'> => {
      try {
        binding = await call(() => adapter.pushFields(userId, binding, fieldPatch(row, batch)))
        contacted = true
        for (const field of batch) remaining.delete(field)
        return 'sent'
      } catch (err) {
        if (err === stale || !valid()) return 'unbound'
        const consequence = consequenceOf(err, 'pushing fields')
        if (consequence !== 'retry') contacted = true
        if (consequence === 'unbind') {
          taskService.unbindRemote(userId, taskId, `pushing fields: ${describe(err)}`, { confirmedMissing: true })
          return 'unbound'
        }
        return consequence === 'drop' ? 'refused' : 'retry'
      }
    }

    const outcome = await attemptFields(fields)
    if (outcome === 'unbound') return
    if (outcome === 'refused') {
      // **A refusal is about one field, but a PATCH is refused as a unit.**
      // Dropping the whole batch's markers would silently discard the user's
      // other edits — rename a task and assign an agent it will not take, and
      // the rename is lost with it, with nothing on screen to say so and the
      // next pull overwriting the local title because nothing is owed any
      // more. So the batch is taken apart and each field asked on its own;
      // only what is individually refused is given up.
      if (fields.length === 1) {
        remaining.delete(fields[0])
      } else {
        for (const field of fields) {
          const single = await attemptFields([field])
          if (single === 'unbound') return
          if (single === 'refused') remaining.delete(field)
        }
      }
    }
  }

  // The handoff note.
  if (remaining.has('handoffNote')) {
    if (!caps.handoffNote || (row.handoffNote === null && !caps.clearHandoffNote)) {
      // A cleared note has nothing to post. Comment streams are append-only
      // and there is no unposting, so the marker goes rather than queueing a
      // write whose body would be empty. A remote that can empty the note's
      // place (`clearHandoffNote`) is told instead.
      remaining.delete('handoffNote')
    } else {
      try {
        const refreshed = await call(() => adapter.putHandoffNote(userId, binding, row.handoffNote))
        if (refreshed) binding = refreshed
        contacted = true
        remaining.delete('handoffNote')
      } catch (err) {
        if (!settle(err, 'posting the handoff note', ['handoffNote'])) return
      }
    }
  }

  // The status, as a path.
  if (remaining.has('status')) {
    const status = parseTaskStatus(row.status)
    if (row.executor !== 'desktop') {
      // §5.12 rule 4. The remote recomputes the status of a task it is
      // executing from its own sessions, so a write from here is overwritten
      // — correctly. Nothing is owed.
      remaining.delete('status')
    } else if (status === 'archived') {
      if (!caps.archive) remaining.delete('status')
      else {
        try {
          binding = await call(() => adapter.archive(userId, binding))
          contacted = true
          remaining.delete('status')
        } catch (err) {
          if (!settle(err, 'archiving', ['status'])) return
        }
      }
    } else if (!caps.writeStatus) {
      remaining.delete('status')
    } else if (!caps.transitionTable) {
      // A remote that keeps no table — a file's `status:` line — takes the
      // destination as it is, in the word the task carries if it has one.
      try {
        binding = await call(() => adapter.pushStatus(userId, binding, status, PUSH_REASON, { label: row.statusLabel }))
        contacted = true
        remaining.delete('status')
      } catch (err) {
        if (!settle(err, 'pushing the status', ['status'])) return
      }
    } else {
      try {
        // What the remote thinks, asked rather than remembered: it may have
        // moved on its own, and the path depends on where it actually is.
        const there = await call(() => adapter.fetch(userId, binding))
        contacted = true
        binding = there.binding
        const path = taskStatusPath(there.status, status)
        if (path === null) {
          // No sequence of legal steps gets there — a local `error` to
          // `in_progress` retry on a remote that is `completed`, say. The
          // local task is right; the remote copy stays where it is. Queueing
          // it would be a 400 per poll for ever.
          logger.info('no way to tell the service about this status', {
            taskId,
            from: there.status,
            to: status
          })
          remaining.delete('status')
        } else {
          for (const [index, step] of path.entries()) {
            const reason = index === path.length - 1 ? PUSH_REASON : CATCH_UP_REASON
            binding = await call(() => adapter.pushStatus(userId, binding, step, reason))
          }
          remaining.delete('status')
        }
      } catch (err) {
        if (!settle(err, 'pushing the status', ['status'])) return
      }
    }
  }

  // **Clear a marker only if the value it stands for has not moved since the
  // attempt.**
  //
  // Every adapter call is an await, and a local write can land in any of
  // them. Writing `remaining` back wholesale would erase a marker added
  // while the push was in flight; clearing by name alone would erase the
  // marker for a field the user changed *after* the old value had already
  // gone up — and that one is worse than losing the push, because the field
  // is then no longer dirty and the next pull overwrites the user's newer
  // value with the older one the remote was given. Comparing the value
  // closes both.
  const attempted = owed.filter((field) => !remaining.has(field))
  const current = taskRepo.getById(userId, taskId)
  if (!current || current.deletedAt || !valid()) return
  const stillOwed = (current.remoteDirty ?? [])
    .filter(isRemoteDirtyField)
    .filter((field) => !(attempted.includes(field) && sameValue(row, current, field)))

  taskService.markRemoteSynced(userId, taskId, stillOwed, {
    binding: { key: binding.key, url: binding.url, state: binding.state },
    contacted
  })
}

export const taskSyncService = {
  /** Captures the same connection lifecycle used by pending task synchronization. */
  captureConnection(userId: string): () => boolean {
    const captured = generation(userId)
    return () => generation(userId) === captured
  },

  pendingHandoffForChat(userId: string, chatId: string): TaskHandoffReceipt | null {
    if (!visibleChat(userId, chatId)) throw new TaskError('not_found', 'Conversation not found')
    return taskHandoffRepo.pendingForChat(userId, chatId)
  },
  async resolveHandoff(userId: string, taskId: string): Promise<void> {
    const receipt = taskHandoffRepo.get(userId, taskId)
    if (!receipt || !taskHandoffRepo.unresolved(userId, taskId)) return
    if (handoffsInFlight.has(cursorKey(userId, taskId))) throw new TaskError('remote_busy', 'Wait for the current handoff to finish.')
    const row = taskRepo.getById(userId, taskId)
    if (row && !row.deletedAt) { await this.takeOver(userId, taskId, { force: true }); return }
    const started = generation(userId)
    if (receipt.remote) {
      const live = await adapterFor(receipt.adapterId).liveSession(userId, {
        adapter: receipt.adapterId, ...receipt.remote, state: {}
      }).catch(() => null)
      if (live === true) throw new TaskError('remote_busy', 'An agent is working on this task in the service. Wait until it stops.')
    }
    if (generation(userId) !== started || handoffsInFlight.has(cursorKey(userId, taskId)) ||
      JSON.stringify(taskHandoffRepo.get(userId, taskId)) !== JSON.stringify(receipt)) {
      throw new TaskError('invalid_input', 'The handoff changed. Check it again.')
    }
    taskHandoffRepo.put(userId, { ...receipt, state: 'dismissed', message: 'Handoff explicitly resolved after task deletion.', updatedAt: Date.now() })
  },
  handoffReceipt(userId: string, taskId: string): TaskHandoffReceipt | null {
    return taskHandoffRepo.get(userId, taskId)
  },
  async handoffOptions(userId: string, taskId: string): Promise<TaskHandoffOptions> {
    const task = taskService.getById(userId, taskId)
    const started = generation(userId)
    const adapter = task.remote ? adapterFor(task.remote.adapter) : await preferredAdapter(userId)
    if (!adapter) return { adapterId: null, assignees: [], reason: 'This profile is not connected to a task service.', receipt: taskHandoffRepo.get(userId, taskId) }
    const ready = await adapter.availability(userId)
    const assignees = ready.ready && adapter.capabilities().assigneeDirectory ? await adapter.listAssignees(userId) : []
    if (generation(userId) !== started) throw new TaskError('invalid_input', 'The connection changed. Open the handoff again.')
    return { adapterId: adapter.id, assignees, receipt: taskHandoffRepo.get(userId, taskId),
      reason: !ready.ready ? ready.reason ?? 'The task service is unavailable.' :
        !adapter.capabilities().assigneeDirectory ? 'This service does not offer an agent directory.' : null }
  },
  getChildren(userId: string, taskId: string): TaskListSnapshot {
    const task = taskService.getById(userId, taskId)
    const key = cursorKey(userId, taskId)
    const local = (): TaskDto[] => taskService.list(userId, { parentTaskId: taskId })
    if (!task.remote || task.parentTaskId || !adapterFor(task.remote.adapter).capabilities().subtasks) {
      return { tasks: local(), refreshed: true }
    }
    if (!childrenInFlight.has(key)) {
      const started = generation(userId)
      void this.listChildren(userId, taskId).then(() => {
        if (generation(userId) === started) childrenRefreshState.set(key, { refreshed: true })
      }).catch(() => {
        if (generation(userId) === started) childrenRefreshState.set(key, {
          refreshed: childrenRefreshState.get(key)?.refreshed ?? false,
          refreshError: 'Subtasks could not be refreshed.'
        })
      })
    }
    return { tasks: local(), ...(childrenRefreshState.get(key) ?? { refreshed: false }) }
  },

  /** A parent's full child list includes finished work omitted by active discovery. */
  async listChildren(userId: string, taskId: string): Promise<TaskDto[]> {
    taskService.getById(userId, taskId)
    const key = cursorKey(userId, taskId)
    const pending = childrenInFlight.get(key)
    if (pending) return pending
    const work = (async () => {
      const row = taskRepo.getById(userId, taskId)!
      const binding = bindingOf(row)
      const adapter = binding && adapterFor(binding.adapter)
      if (!binding || !adapter?.capabilities().subtasks || row.parentTaskId) {
        return taskService.list(userId, { parentTaskId: taskId })
      }
      const started = generation(userId)
      // Discovery and watched child reads share revision ordering.
      await Promise.allSettled([
        pullsInFlight.get(userId), readsInFlight.get(key), pushesInFlight.get(key)
      ])
      if (!bindingIsCurrent(userId, taskId, binding, started)) {
        throw new TaskError('invalid_input', 'The task connection changed. Refresh its subtasks.')
      }
      const beforeRead = new Map(revisions)
      const children = await adapter.listSubtasks(userId, binding)
      if (!bindingIsCurrent(userId, taskId, binding, started) || taskRepo.getById(userId, taskId)?.parentTaskId) {
        throw new TaskError('invalid_input', 'The task changed while reading its subtasks. Try again.')
      }
      if ((unboundCreates.get(cursorKey(userId, adapter.id)) ?? 0) > 0 ||
        taskHandoffRepo.unboundCreatePending(userId, adapter.id)) {
        throw new TaskError('handoff_uncertain', 'Subtasks will refresh once the pending handoff is resolved.')
      }
      for (const child of children) {
        if (child.binding.adapter !== adapter.id || child.parentId !== binding.id) continue
        const childKey = bindingKey(userId, child.binding)
        if (!readIsCurrent(userId, child.binding, beforeRead.get(childKey) ?? 0)) continue
        bump(childKey)
        upsert(userId, adapter, child)
      }
      return taskService.list(userId, { parentTaskId: taskId })
    })()
    childrenInFlight.set(key, work)
    try { return await work } finally {
      if (childrenInFlight.get(key) === work) childrenInFlight.delete(key)
    }
  },

  /**
   * Read SQLite immediately; refresh a watched binding without blocking its
   * page. The one read that carries `fieldFiles`: the field values that name a
   * file the page can open, resolved on disk here and never in a list read.
   */
  async getWatched(userId: string, taskId: string): Promise<TaskDto> {
    const task = taskService.getById(userId, taskId)
    if (task.remote) {
      const error = refreshErrors.get(bindingKey(userId, task.remote))
      if (error) task.remote.refreshError = error
      void this.pullOne(userId, taskId).catch((error) => {
        logger.warn('watched task could not be refreshed', { taskId, error: describe(error) })
      })
    }
    task.fieldFiles = await resolveTaskFieldFiles(userId, task).catch((error: unknown) => {
      logger.warn('task field files could not be resolved', { taskId, error: describe(error) })
      return {}
    })
    return task
  },
  /**
   * Which service this profile would hand a task to, by id, or null for none.
   *
   * The registry's answer, exported so a caller that has to *record* the choice
   * — rather than make it — can do so without naming an implementation. The one
   * caller is a job run from before step 11 being given the task it never had:
   * it knows the remote's id and needs to say which service that id belongs to.
   */
  async preferredAdapterId(userId: string): Promise<string | null> {
    return (await preferredAdapter(userId))?.id ?? null
  },

  /**
   * A task written straight into its home — a bare agent's `.cinna/tasks/` —
   * and bound to the file it now is.
   *
   * The row is created first (device-local, so it never syncs even for the
   * instant it is unbound), then the adapter writes the file, then the row is
   * bound and read back once through `fetch` so it carries the file's word for
   * its status, its path and the digest of what Cinna wrote — which is what
   * makes it trusted. A file that could not be written takes the row with it:
   * the user sees the refusal, not a task that lives nowhere.
   */
  async createInHome(userId: string, adapter: RemoteTaskAdapter, input: TaskCreateInput): Promise<TaskDto> {
    const created = taskService.create(userId, { ...input, deviceLocal: true })
    // The file exists before the row is bound to it: a pull that lists the
    // folder in between would index it as a second task. Discovery for this
    // adapter waits until the bind, as it does for a hand-off's create.
    const createKey = cursorKey(userId, adapter.id)
    unboundCreates.set(createKey, (unboundCreates.get(createKey) ?? 0) + 1)
    let binding: RemoteBinding
    try {
      try {
        // A subtask is written beside its parent, which the adapter finds by the parent's binding.
        const parentRow = created.parentTaskId ? taskRepo.getById(userId, created.parentTaskId) : undefined
        binding = await adapter.create(userId, created, parentRow ? bindingOf(parentRow) : null)
      } catch (err) {
        taskService.remove(userId, created.id)
        throw new TaskError('invalid_input', err instanceof RemoteTaskError ? err.message : 'The task file could not be written.',
          describe(err))
      }
      try {
        taskService.bindRemote(userId, created.id, binding)
      } catch (err) {
        // The row went while the file was being written (deleted from another
        // window). Left on disk, the file would be indexed by the next pull as
        // a task nobody created; it goes the way the row went.
        await adapter.localHome?.discard(userId, binding).catch((discardErr: unknown) =>
          logger.warn('a task file whose row was deleted during its create could not be removed',
            { taskId: created.id, error: describe(discardErr) }))
        throw err
      }
    } finally {
      const remaining = (unboundCreates.get(createKey) ?? 1) - 1
      if (remaining) unboundCreates.set(createKey, remaining); else unboundCreates.delete(createKey)
    }
    try {
      const snapshot = await adapter.fetch(userId, binding)
      return taskService.applyRemoteSnapshot(userId, created.id,
        patchFrom(snapshot, created.parentTaskId ?? resolveParent(userId, adapter.id, snapshot.parentId),
          { adapter, row: taskRepo.getById(userId, created.id) }))
    } catch (err) {
      // Written and bound; the next pull reads it. Not a failure of the create.
      logger.warn('a new task file could not be read back', { taskId: created.id, error: describe(err) })
      return taskService.getById(userId, created.id)
    }
  },

  /**
   * `task:delete`: the task (and the job run that produced it, as
   * `removeWithJobRun` decides), then — for a task kept in a local home, a
   * bare agent's `.cinna/tasks/` — its file. The row is deleted first and
   * stays deleted whatever the home answers: a file that cannot be removed is
   * a warning, and its tombstone keeps a later pull from indexing it again.
   * A device-sync tombstone never comes here, so it never touches a file.
   */
  async removeTask(userId: string, taskId: string): Promise<Omit<TaskDeleteResult, 'success'>> {
    const before = taskRepo.getById(userId, taskId)
    const result = taskService.removeWithJobRun(userId, taskId)
    const binding = before ? bindingOf(before) : null
    const home = binding ? adapterFor(binding.adapter).localHome : undefined
    if (!binding || !home) return result
    // A push already on its way finishes first, so it cannot land after the delete.
    await pushesInFlight.get(cursorKey(userId, taskId))?.catch(() => {})
    try {
      await home.discard(userId, binding)
    } catch (err) {
      logger.warn('a deleted task’s file could not be removed', { taskId, adapter: binding.adapter, error: describe(err) })
    }
    return result
  },

  /**
   * Copy a comment to the task's home: a local home's file gets `logEntry` in
   * its log section ({@link taskSyncService.appendLog}); a bound service that
   * keeps comments gets `remoteBody` as a note. False when the task has
   * nowhere to copy it (native, or a home without comments); throws when the
   * copy failed — best effort, so the caller keeps its own record either way.
   */
  async copyComment(userId: string, taskId: string, comment: { logEntry: string; remoteBody: string }): Promise<boolean> {
    const row = taskRepo.getById(userId, taskId)
    const binding = row && !row.deletedAt ? bindingOf(row) : null
    if (!binding) return false
    const adapter = adapterFor(binding.adapter)
    if (adapter.localHome?.appendLog) {
      await this.appendLog(userId, taskId, comment.logEntry)
      return true
    }
    if (!adapter.capabilities().comments) return false
    await adapter.addComment(userId, binding, { type: 'note', body: comment.remoteBody })
    return true
  },

  /**
   * Whether files can be attached to this task (`tasks_comment.files`): it is
   * bound to a service that stores uploaded files. A local home (a task file)
   * and an unbound task have nowhere to put them.
   */
  canAttachFiles(userId: string, taskId: string): boolean {
    const row = taskRepo.getById(userId, taskId)
    const binding = row && !row.deletedAt ? bindingOf(row) : null
    if (!binding) return false
    const adapter = adapterFor(binding.adapter)
    return !adapter.localHome && adapter.capabilities().writeArtifactKinds.includes('file')
  },

  /** Upload files to the task's service, one by one; throws on the first that fails. Ask {@link canAttachFiles} first. */
  async attachFiles(userId: string, taskId: string, files: TaskArtifact[]): Promise<void> {
    const row = taskRepo.getById(userId, taskId)
    const binding = row && !row.deletedAt ? bindingOf(row) : null
    if (!binding) throw new TaskError('invalid_input', 'This task has no service to attach files to.')
    const adapter = adapterFor(binding.adapter)
    for (const file of files) await adapter.putArtifact(userId, binding, file)
  },

  /**
   * Append a comment entry to the log section of a task kept in a local home
   * (a bare agent's task file). Queued behind any push of the same task, so
   * the two writes never interleave, and stored like a push's result: the new
   * written digest keeps Cinna's own write trusted, and the base of every
   * field still owed is kept (`stateWhileOwed`), so the pending push still
   * lets a file's own change win. Throws when the file could not be written;
   * the caller decides what that costs.
   */
  async appendLog(userId: string, taskId: string, entry: string): Promise<void> {
    const key = `${userId} ${taskId}`
    const queued = (pushesInFlight.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const row = taskRepo.getById(userId, taskId)
        const binding = row && !row.deletedAt ? bindingOf(row) : null
        const adapter = binding ? adapterFor(binding.adapter) : null
        if (!binding || !adapter?.localHome?.appendLog) throw new TaskError('invalid_input', 'This task has no file to log comments in.')
        // Bumped around the write as `push` does: a pull that read the file
        // before the append must not store its pre-append digest afterwards,
        // or Cinna's own entry reads as an outside change on the next pass.
        const revisionKey = bindingKey(userId, binding)
        bump(revisionKey)
        let written: Awaited<ReturnType<NonNullable<typeof adapter.localHome.appendLog>>>
        try { written = await adapter.localHome.appendLog(userId, binding, entry) } finally { bump(revisionKey) }
        const current = taskRepo.getById(userId, taskId)
        if (!current || current.deletedAt || bindingOf(current)?.id !== binding.id) return
        const owed = (current.remoteDirty ?? []).filter(isRemoteDirtyField)
        const state = adapter.stateWhileOwed && current.remoteState
          ? adapter.stateWhileOwed(current.remoteState, written.state, owed)
          : written.state
        taskService.markRemoteSynced(userId, taskId, owed, { binding: { key: written.key, url: written.url, state }, contacted: true })
      })
      .finally(() => {
        if (pushesInFlight.get(key) === queued) pushesInFlight.delete(key)
      })
    pushesInFlight.set(key, queued)
    return queued
  },

  /**
   * The user approved this exact content of a task kept in a local home (the
   * dispatcher's outside-content gate): the task and its binding both trust
   * `digest`, so the next pull keeps it trusted. Queued behind the task's
   * pushes, and the revision bumped as for a push, so a pull that read the
   * old binding cannot store it back over this one. A task with no local
   * home only gets its trusted digest.
   */
  async trustLocalContent(userId: string, taskId: string, digest: string): Promise<void> {
    const key = `${userId} ${taskId}`
    const queued = (pushesInFlight.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        const row = taskRepo.getById(userId, taskId)
        if (!row || row.deletedAt) return
        const binding = bindingOf(row)
        const adapter = binding ? adapterFor(binding.adapter) : null
        if (binding && adapter?.localHome?.trust) {
          const revisionKey = bindingKey(userId, binding)
          bump(revisionKey)
          const trusted = adapter.localHome.trust(userId, binding, digest)
          const owed = (row.remoteDirty ?? []).filter(isRemoteDirtyField)
          taskService.markRemoteSynced(userId, taskId, owed, { binding: { key: trusted.key, url: trusted.url, state: trusted.state } })
          bump(revisionKey)
        }
        taskRepo.setTrustedDigest(userId, taskId, digest)
      })
      .finally(() => {
        if (pushesInFlight.get(key) === queued) pushesInFlight.delete(key)
      })
    pushesInFlight.set(key, queued)
    return queued
  },

  /**
   * The status columns of the board of a local agent whose tasks live in its
   * folder, left to right; null when that agent's tasks are native.
   */
  async folderBoard(userId: string, agentId: string): Promise<TaskBoardColumn[] | null> {
    const home = await localHomeFor(agentId)
    if (!home?.localHome) return null
    // Every task the board shows for this agent, file or not: a status with no
    // column of the folder's own still gets one.
    const shown = taskRepo.list(userId)
      .filter((row) => row.assigneeAgentId === agentId)
      .map((row) => ({ status: parseTaskStatus(row.status), statusLabel: row.statusLabel ?? null }))
    try {
      return await home.localHome.board(userId, agentId, shown)
    } catch (err) {
      throw new TaskError('invalid_input', err instanceof RemoteTaskError ? err.message : 'The task folder could not be read.', describe(err))
    }
  },

  /**
   * Is something running on this task in the service that holds it?
   *
   * Three answers, and `null` is one of them: "nobody here can tell". A
   * **failed** probe collapses onto it, because unknown and unknowable are the
   * same answer to the only question anybody asks of this — may I take the task
   * over — and an unreachable service is exactly when a user most wants to be
   * allowed to pull work back to their own machine.
   *
   * An unbound task, or one this device is already executing, is `false` rather
   * than `null`: there is no remote agent that could be working on it, which is
   * a real answer and not an absence of one.
   */
  async liveSession(userId: string, taskId: string): Promise<boolean | null> {
    const row = taskRepo.getById(userId, taskId)
    if (!row || row.deletedAt) return false
    if (row.executor !== 'remote') return false
    const binding = bindingOf(row)
    if (!binding) return false

    const adapter = adapterFor(binding.adapter)
    if (!(await adapter.availability(userId)).ready) return null
    try {
      return await adapter.liveSession(userId, binding)
    } catch (err) {
      logger.warn('could not tell whether work is live on the remote', {
        taskId,
        adapter: adapter.id,
        error: describe(err)
      })
      return null
    }
  },

  /**
   * Continue the task **here** — §5.10's remote → desktop direction, and the
   * one call behind `task:take-over` whichever kind of elsewhere the task is in.
   *
   * A task held by another of the user's *devices* needs no network and falls
   * straight through to {@link taskService.takeOver}; the claim is the whole
   * mechanism there and step 10 built it.
   *
   * A task held by a bound *service* gets the refusal §5.10 specifies, and it
   * is deliberately shaped like the device-to-device one decision 8 settled:
   * **while work is live over there, a take-over is not offered at all.** The
   * reasoning is the same on both sides of the seam. Claiming the task does not
   * stop the agent that is working it — cinna recomputes the status from its
   * own sessions, so the run that finishes second writes over whatever the
   * first one decided — and the two outcomes of pressing it are "two runners on
   * one task" and "nothing happened". This is the authority, not the control
   * that hides itself: the probe the renderer makes to shape the banner is one
   * round trip older than the press, and an agent can start in between.
   *
   * `force` is the third answer's other half. When nobody can tell — an adapter
   * that does not know, a service this build has no adapter for, an unreachable
   * server — §5.10 asks for a confirmation rather than a refusal, because
   * refusing would strand the task on a service that cannot answer for it. The
   * renderer confirms; this takes `force` and says so in the log, so a
   * take-over that raced a live agent can be read back afterwards.
   *
   * **Nothing is pushed to the remote.** Neither direction of §5.10 tells the
   * other side to stop, and this one has nothing it *could* say: cinna has no
   * "the desktop has this now" state (that is the core plan's deferred item D).
   * What the flip changes is who may write the status from here on, which
   * `taskSyncService.push` reads on the next pass.
   */
  async takeOver(
    userId: string,
    taskId: string,
    opts: { force?: boolean } = {}
  ): Promise<TaskDto> {
    const row = taskRepo.getById(userId, taskId)
    if (!row || row.deletedAt) throw new TaskError('not_found', 'Task not found')

    if (handoffsInFlight.has(cursorKey(userId, taskId))) {
      throw new TaskError('remote_busy', 'Wait for the current handoff to finish.')
    }
    const started = generation(userId)
    const receipt = taskHandoffRepo.get(userId, taskId)
    const unresolved = taskHandoffRepo.unresolved(userId, taskId)
    if (unresolved && !opts.force) {
      throw new TaskError('handoff_uncertain', 'Check the service, then explicitly take over if work should continue here.')
    }
    const binding = bindingOf(row) ?? (receipt?.remote ? {
      adapter: receipt.adapterId, ...receipt.remote, state: {}
    } : null)
    if ((row.executor === 'remote' || unresolved) && binding) {
      const live = await adapterFor(binding.adapter).liveSession(userId, binding).catch(() => null)
      if (live === true) throw new TaskError('remote_busy', 'An agent is working on this task in the service. Wait until it stops.')
      if (live === null && !opts.force) throw new TaskError('remote_unknown', 'The service could not say whether anything is working on this task.')
    }
    const current = taskRepo.getById(userId, taskId)
    if (!current || current.deletedAt || generation(userId) !== started ||
      current.executor !== row.executor || current.executorDevice !== row.executorDevice ||
      current.remoteAdapter !== row.remoteAdapter || current.remoteId !== row.remoteId ||
      JSON.stringify(taskHandoffRepo.get(userId, taskId)) !== JSON.stringify(receipt) ||
      handoffsInFlight.has(cursorKey(userId, taskId))) {
      throw new TaskError('invalid_input', 'The task or connection changed. Review it and try again.')
    }
    const result = taskService.takeOver(userId, taskId)
    if (unresolved && receipt) taskHandoffRepo.put(userId, {
      ...receipt, state: 'dismissed', message: 'Explicitly taken over on this device.', updatedAt: Date.now()
    })
    return result
  },

  /**
   * Hand the task to the service behind its binding — §5.10's desktop → remote
   * direction, and the whole of what `jobService.executeCinnaTask` used to do
   * inline against one hardcoded server.
   *
   * The sequence is §5.10's, and **every step is gated on the capability that
   * covers it**, which is what makes the same call mean "run this" on a service
   * that executes and "assign this" on one that does not — handing a task to
   * Linear is exactly the second, and it is not a degraded version of the first.
   *
   *  1. `create`, if the task is not bound yet. The only call allowed to invent
   *     a binding (§5.6 rule 4), and it carries the desktop's own id as
   *     `external_ref`, so a create retried after a lost response returns the
   *     first task rather than making a second one.
   *  2. the handoff note, so whatever picks the task up reads what happened here
   *     before it did.
   *  3. the assignee — **only when the task was already bound**. A create
   *     carries it, and pushing it again immediately afterwards is a second
   *     request to say what the first one said.
   *  4. `execute`.
   *  5. and only then the executor flip.
   *
   * **The flip is last, and it is the one ordering decision in here that
   * matters.** `executor` is what {@link taskSyncService.push} reads to decide
   * whether this device may still write the status (§5.12 rule 4) and what the
   * task page reads to decide whether to offer a re-run. Flipping it first and
   * then failing to `execute` would leave the task marked as running on a
   * service that never picked it up: no agent there, no controls here, and
   * nothing on either side that would ever notice. Failing *before* the flip
   * leaves an ordinary desktop task with a binding, which is a state the pull
   * and the push both already understand.
   */
  async handOff(userId: string, taskId: string, target?: TaskHandoffTarget, note?: string | null): Promise<TaskDto> {
    const key = cursorKey(userId, taskId)
    const intent = JSON.stringify([target ?? null, note])
    const existing = handoffsInFlight.get(key)
    if (existing) return existing.intent === intent ? existing.promise : Promise.reject(
      new TaskError('invalid_input', 'This task is already being handed to another agent.'))
    const row = taskService.getById(userId, taskId)
    const started = generation(userId)
    const reservation = taskOperationKey(userId, taskId)
    handingOffTasks.add(reservation)
    if (row.chatId) handingOffChats.add(row.chatId)
    const work = (pushesInFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(() =>
      performHandoff(userId, taskId, started, target, note))
    const writer = work.then(() => {}, () => {})
    pushesInFlight.set(key, writer)
    const promise = work.finally(() => {
      handingOffTasks.delete(reservation)
      if (row.chatId) handingOffChats.delete(row.chatId)
      if (pushesInFlight.get(key) === writer) pushesInFlight.delete(key)
      if (handoffsInFlight.get(key)?.promise === promise) handoffsInFlight.delete(key)
    })
    handoffsInFlight.set(key, { intent, promise })
    return promise
  },

  /**
   * Send what this device owes the remote for one task.
   *
   * Order matters only in that the status goes last: a field push that fails
   * should not stop the status from being reported, because the status is what
   * a person is looking at in a list somewhere else.
   */
  async push(userId: string, taskId: string): Promise<void> {
    const key = `${userId} ${taskId}`
    const started = generation(userId)
    // Chained rather than rejected: a caller that asked for a push wants one,
    // and the second pass starting from the first's finished state is exactly
    // right. `catch` before chaining so one failure does not poison the queue.
    const queued = (pushesInFlight.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (generation(userId) !== started) return
        const row = taskRepo.getById(userId, taskId)
        const binding = row && bindingOf(row)
        if (!binding) return
        const revisionKey = bindingKey(userId, binding)
        bump(revisionKey)
        try { await pushOne(userId, taskId) } finally { bump(revisionKey) }
      })
      .finally(() => {
        if (pushesInFlight.get(key) === queued) pushesInFlight.delete(key)
      })
    pushesInFlight.set(key, queued)
    return queued
  },


  /**
   * Every bound task with something outstanding.
   *
   * Each task is isolated, for the same reason {@link taskSyncService.pull}
   * isolates each service: one failure must not cancel everyone else's pass.
   * It does not take an adapter bug to reach — `push` awaits the network and
   * then writes, and if the user deleted *that* task while it was in flight the
   * write throws `not_found`, which without this would silently skip every task
   * after it in the list.
   */
  async pushAll(userId: string): Promise<void> {
    const started = generation(userId)
    const rows = taskRepo
      .list(userId, { includeArchived: true })
      .filter((row) => row.remoteAdapter && (row.remoteDirty ?? []).length > 0)
    for (const row of rows) {
      if (generation(userId) !== started) return
      try {
        await this.push(userId, row.id)
      } catch (err) {
        logger.warn('push failed for a task', {
          taskId: row.id,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  },

  /**
   * Bring one task up to date from its remote.
   *
   * This is what a task page open on a remote replica asks for, and what
   * `refreshCinnaRun` becomes in step 11.
   */
  pullOne(userId: string, taskId: string): Promise<TaskDto | null> {
    const key = cursorKey(userId, taskId)
    const existing = readsInFlight.get(key)
    if (existing) return existing
    const pending = pullSingleTask(userId, taskId).finally(() => {
      if (readsInFlight.get(key) === pending) readsInFlight.delete(key)
    })
    readsInFlight.set(key, pending)
    return pending
  },

  /**
   * {@link pullOne}, but a read that **starts now**: one already in flight
   * began before the caller's moment and may miss what changed since, so it is
   * waited out rather than shared. A read the revision check discards (another
   * read or write landed meanwhile) is tried once more. The task dispatcher's
   * re-read at a turn's end, which must see the status word the agent just
   * wrote.
   */
  async pullFresh(userId: string, taskId: string): Promise<TaskDto | null> {
    const key = cursorKey(userId, taskId)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Loop: another caller may take the slot between the wait and our read.
      for (let existing = readsInFlight.get(key); existing; existing = readsInFlight.get(key)) {
        await existing.catch(() => null)
      }
      const pending = pullSingleTask(userId, taskId).finally(() => {
        if (readsInFlight.get(key) === pending) readsInFlight.delete(key)
      })
      readsInFlight.set(key, pending)
      const read = await pending
      if (read) return read
    }
    return null
  },

  /**
   * One pass over every bound service: what changed there since last time.
   *
   * A service that fails is logged and skipped — one unreachable remote must
   * not stop another from syncing — and its cursor is left where it was, so
   * nothing is missed when it comes back.
   */
  pull(userId: string): Promise<void> {
    const existing = pullsInFlight.get(userId)
    if (existing) return existing
    const pending = pullRemoteTasks(userId).finally(() => {
      if (pullsInFlight.get(userId) === pending) pullsInFlight.delete(userId)
    })
    pullsInFlight.set(userId, pending)
    return pending
  },

  /**
   * Drop replicas of tasks that are no longer on the service.
   *
   * Separate from {@link taskSyncService.pull} because a delete is invisible to
   * an `updated_since` cursor: the row simply stops being returned, and no
   * amount of polling will ever mention it again.
   */
  async reconcile(userId: string): Promise<void> {
    const started = generation(userId)
    for (const adapter of allAdapters()) {
      if (generation(userId) !== started) return
      try {
        if (!(await adapter.availability(userId)).ready) continue
        if (generation(userId) !== started) return
        await dropMissing(userId, adapter, null, started)
      } catch (err) {
        logger.warn('reconcile failed for a service', {
          adapter: adapter.id,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  },

  /**
   * Forget a profile's cursors, or every cursor when no profile is named.
   *
   * A cursor is the claim "for this profile, I have seen everything on this
   * service up to time T". `authService` calls this from the two places that
   * can falsify it, and only one of them is a live bug:
   *
   * 1. **A profile is re-linked to a different account** — the real one. A
   *    profile id is *this device's*, not the account's. `registerCinna`'s
   *    rebind branch finds the row by **email** and refreshes `cinnaServerUrl`
   *    from the flow that just completed, so the same address on a different
   *    cinna server (cloud to self-hosted, or between two self-hosted ones)
   *    lands on the same profile row, keeping its id, its tasks *and* its
   *    cursor. The next pull is then a **delta rather than the active set**:
   *    nothing on the new account older than T is ever fetched, and the
   *    reconcile does not run either because the pass count is no longer zero.
   *    The profile looks half-empty with nothing on screen to explain it, and
   *    stays that way until the app restarts.
   * 2. **The profile's tasks are deleted** (`deleteAccount`, both branches).
   *    Hygiene, not a fix: `deleteWithCascade` drops the `users` row too, so a
   *    later sign-in mints a fresh id and nothing could read the stale entry
   *    anyway. Resetting there keeps "a cursor never outlives the tasks it
   *    describes" an invariant rather than a consequence of how ids are minted.
   *
   * A profile *switch* is on neither list and deliberately does not reset: the
   * data is still there, the claim is still true, and re-pulling the whole
   * active set on every switch would cost a request to learn nothing.
   *
   * Called with no argument by tests that want two passes to be two first
   * passes.
   */
  /**
   * This profile now answers to a different account: forget every binding it
   * holds, and its cursors with them.
   *
   * `registerCinna`'s rebind branch finds a profile row by **email** and
   * refreshes its server URL, so signing in with the same address on a
   * different cinna server keeps the row — its id, its tasks, its cursors and
   * every `remote_*` column on them. Resetting the cursor alone fixes only the
   * half that governs what arrives next. The bindings are the other half, and
   * they are worse, because they are *written down*: a replica of the previous
   * account's task keeps a short code and a deep link into a server this
   * profile can no longer see, and a mirror keeps a remote id that now belongs
   * to somebody else's account.
   *
   * The reconcile cannot clean this up. It skips mirrors by design (a task
   * created here is this device's work, and a missing remote copy means a stale
   * binding, not a dead task) and it skips **terminal** replicas as a permanent
   * per-poll cost it refuses to pay — which is exactly the set that would
   * otherwise survive for ever.
   *
   * **Unbind, not delete** (the user's call, 2026-09-11). Nothing is destroyed:
   * a replica degrades into an ordinary local task, which is an honest record
   * of work that really happened, and the wrong deep links and wrong push
   * targets are gone. Deleting instead would be a destructive write on a
   * sign-in path — and once the `task` collection syncs, a soft delete carries
   * a tombstone to the user's other devices, which is a far larger claim than
   * "this profile changed accounts".
   *
   * Every adapter is included because every adapter authenticates *as the
   * profile* — `availability(userId)` is the seam's own way of asking "is this
   * profile linked to you" — so a profile that is now a different account is a
   * different caller to all of them.
   */
  forgetBindings(userId: string): void {
    let unbound = 0
    for (const adapter of allAdapters()) {
      for (const row of taskRepo.list(userId, {
        remoteAdapter: adapter.id,
        includeArchived: true
      })) {
        taskService.unbindRemote(userId, row.id, 'the profile was linked to a different account')
        unbound += 1
      }
    }
    if (unbound > 0) logger.info('unbound every task after a profile re-link', { unbound })
    this.resetCursors(userId)
  },

  /** Cancel pending work without discarding a valid account cursor. */
  invalidatePending(userId: string): void {
    profileEpochs.set(userId, (profileEpochs.get(userId) ?? 0) + 1)
    pullsInFlight.delete(userId)
    for (const key of readsInFlight.keys()) {
      if (key.startsWith(`${userId} `)) readsInFlight.delete(key)
    }
    for (const key of childrenInFlight.keys()) {
      if (key.startsWith(`${userId} `)) childrenInFlight.delete(key)
    }
    for (const key of childrenRefreshState.keys()) {
      if (key.startsWith(`${userId} `)) childrenRefreshState.delete(key)
    }
  },

  resetCursors(userId?: string): void {
    if (userId === undefined) {
      globalEpoch += 1
      profileEpochs.clear()
      pullsInFlight.clear()
      readsInFlight.clear()
      childrenInFlight.clear()
      childrenRefreshState.clear()
      cursors.clear()
      revisions.clear()
      refreshErrors.clear()
      return
    }
    this.invalidatePending(userId)
    for (const key of refreshErrors.keys()) {
      if (JSON.parse(key)[0] === userId) refreshErrors.delete(key)
    }
    for (const key of [...cursors.keys()]) {
      if (key.startsWith(`${userId} `)) cursors.delete(key)
    }
  }
}

/**
 * Write a snapshot into the local store, creating a replica if there is none.
 *
 * Returns the local task id, or null when the snapshot was deliberately
 * skipped — which the caller needs so it can come back for a parent that had
 * not arrived yet.
 */
function upsert(
  userId: string,
  adapter: RemoteTaskAdapter,
  snapshot: RemoteTaskSnapshot
): string | null {
  taskService.reconcileRemoteReplicas(userId, adapter.id, snapshot.binding.id)
  const existing = taskRepo.getByRemote(userId, adapter.id, snapshot.binding.id)
  if (existing?.deletedAt) {
    // The user deleted it here. `getByRemote` deliberately returns soft-deleted
    // rows so this case is *reachable*: without it the next pull would create a
    // second local task for the same remote one.
    return null
  }
  const parentTaskId = resolveParent(userId, adapter.id, snapshot.parentId)
  if (existing) {
    // Nothing new to say, so nothing is written — see {@link wouldChange}.
    const patch = patchFrom(snapshot, parentTaskId, { adapter, row: existing })
    if (!wouldChange(existing, patch)) return existing.id
    taskService.applyRemoteSnapshot(userId, existing.id, patch)
    return existing.id
  }
  // A remote copy that is a file on this machine is worked here and stays
  // here: executed by the desktop, never carried by device sync.
  const local = !!snapshot.file
  return taskService.create(userId, {
    title: snapshot.title,
    // A remote with no notion of an original ask falls back to the title —
    // deliberately, and visibly: `taskRepo.create` requires a goal and
    // `TaskPatch` refuses to update one, so this is a decision that can never
    // be revisited for this row. It is why `goal` is on the snapshot at all.
    goal: snapshot.goal ?? snapshot.title,
    description: snapshot.description,
    status: snapshot.status,
    priority: snapshot.priority,
    origin: 'remote',
    executor: local ? 'desktop' : 'remote',
    deviceLocal: local,
    statusLabel: snapshot.statusLabel ?? null,
    customFields: snapshot.customFields ?? null,
    localFile: localFileOf(snapshot),
    trustedDigest: snapshot.file?.ours ? snapshot.file.digest : null,
    // Made on the remote from someone's message: the local outside-content
    // gate applies before any local run of it (a take-over included).
    outsideDigest: snapshot.outsideOrigin ? outsideOriginDigest(snapshot) : null,
    assigneeAgentId: assigneeAgentId(snapshot),
    assigneeName: snapshot.assignee?.name ?? null,
    assigneeKind: snapshot.assignee?.kind ?? 'model',
    parentTaskId,
    remoteAdapter: adapter.id,
    remoteId: snapshot.binding.id,
    remoteKey: snapshot.binding.key,
    remoteUrl: snapshot.binding.url,
    remoteState: snapshot.binding.state,
    updatedAt: snapshot.updatedAt
  }).id
}

/** What the outside-content approval is about for a pulled task made from someone's message. */
function outsideOriginDigest(snapshot: RemoteTaskSnapshot): string {
  return createHash('sha256').update(`${snapshot.title}\n${snapshot.goal ?? ''}\n${snapshot.description ?? ''}`).digest('hex')
}

/**
 * The local id of a remote parent, if the desktop has it and may nest under it.
 *
 * Two ways this is null. One is correct: the parent is itself a subtask, and
 * the desktop keeps one level — §5.7 shows a deeper tree as a flat list with a
 * depth badge rather than pretending it can nest, and `taskService.create`
 * would refuse it anyway.
 *
 * The other is temporary and **the caller has to come back for it**: the parent
 * has not been written yet, because an uncursored cinna list arrives
 * `created_at DESC` and a subtask is younger than its parent. An earlier
 * version of this comment claimed the next pull would fix it; it would not, and
 * would not have to, because the next pull is a delta that only carries rows
 * that changed on the server. {@link taskSyncService.pull} makes a second pass
 * for exactly this.
 */
function resolveParent(userId: string, adapterId: string, parentId: string | null): string | null {
  if (!parentId) return null
  const parent = taskRepo.getByRemote(userId, adapterId, parentId)
  if (!parent || parent.deletedAt || parent.parentTaskId) return null
  return parent.id
}

/**
 * Remove replicas the service no longer has.
 *
 * `active` is the adapter's own active set when the caller already has it. The
 * central point is that being absent from it is a **question**, not an answer:
 * on cinna that list excludes everything completed, cancelled and archived, so
 * treating an absence as a delete would remove every task the user finished.
 * Each candidate is confirmed with a `fetch`, and only a `not_ours` — which an
 * adapter answers only when it is sure — removes anything.
 *
 * **Only replicas the desktop still believes are live are candidates**, and
 * that is a cost decision with a consequence worth stating. Every finished
 * replica is absent from the active set *by construction*, so confirming them
 * all would mean two requests each (`fetch` is `/detail` plus `/sessions`) at
 * every app start and every twentieth pull, for ever — four hundred requests
 * for two hundred finished tasks, none of which the user is waiting on. The
 * consequence is that a replica which finished here and was *then* deleted on
 * the service stays as local history. That is the better of the two wrongs: it
 * is a record of work that really happened, and nothing about it is stale.
 *
 * The confirming `fetch` is not thrown away either. A replica the desktop still
 * calls live, which the service does not list as active, has usually finished
 * there and the delta was missed — so the snapshot that proves it exists also
 * brings it up to date, and the request buys two answers instead of one.
 */
async function dropMissing(
  userId: string,
  adapter: RemoteTaskAdapter,
  active: RemoteTaskSnapshot[] | null,
  started = generation(userId),
  /** Only device-local rows: the per-pass check a file's disappearance gets. */
  deviceLocalOnly = false
): Promise<void> {
  const live = active ?? (await adapter.list(userId, null))
  if (generation(userId) !== started) return
  const seen = new Set(live.map((snapshot) => snapshot.binding.id))
  const locals = taskRepo.list(userId, { remoteAdapter: adapter.id, includeArchived: true })

  for (const row of locals) {
    // Remote execution can originate here. Confirm missing active work for
    // those tasks too, but preserve locally authored tasks when unbinding.
    // Desktop-owned mirrors retain the existing lazy confirmation policy.
    //
    // A device-local row is a file on this machine: whatever its origin and
    // status, a confirmed absence means the file is gone, and so is the task.
    // Confirming one is a directory listing, so it is checked every pass.
    if (deviceLocalOnly && !row.deviceLocal) continue
    if (!row.remoteId || seen.has(row.remoteId)) continue
    if (!row.deviceLocal) {
      if (row.origin !== 'remote' && row.executor !== 'remote') continue
      // Terminal replicas are absent from the active set by construction, so
      // confirming them is a permanent per-poll cost for tasks nobody is
      // waiting on. See the method comment.
      if (isTerminalStatus(parseTaskStatus(row.status))) continue
    }
    const binding = bindingOf(row)
    if (!binding) continue
    if (!bindingIsCurrent(userId, row.id, binding, started)) continue
    const revisionKey = bindingKey(userId, binding)
    const revision = revisions.get(revisionKey) ?? 0
    if (!readIsCurrent(userId, binding, revision)) continue
    try {
      const snapshot = await adapter.fetch(userId, binding)
      if (!bindingIsCurrent(userId, row.id, binding, started) ||
        !readIsCurrent(userId, binding, revision)) continue
      bump(revisionKey)
      // It is still there, and the desktop's copy said otherwise. The delta
      // that would have told us was missed; this request tells us instead.
      taskService.applyRemoteSnapshot(
        userId,
        row.id,
        patchFrom(snapshot, resolveParent(userId, adapter.id, snapshot.parentId), { adapter, row: taskRepo.getById(userId, row.id) })
      )
    } catch (err) {
      if (!bindingIsCurrent(userId, row.id, binding, started) ||
        !readIsCurrent(userId, binding, revision)) continue
      if (err instanceof RemoteTaskError && err.code === 'not_ours') {
        dropConfirmedMissing(userId, row, revisionKey, 'the service no longer has this task')
      }
    }
  }
}

/**
 * Something is working on this task here right now: a runtime owns it, its
 * chat has a turn or an autonomous runner going, or it has an open Inbox ask.
 */
function busyHere(userId: string, row: TaskRow): boolean {
  if (taskRuntimeRepo.get(userId, row.id) || scriptRuntimeRepo.owner(userId, row.id)) return true
  if (row.chatId && (activeRunsByChat.has(row.chatId) || taskRunnersByChat.has(row.chatId))) return true
  return taskInputRequestRepo.listOpenForTask(row.id).length > 0
}

/**
 * The remote confirmed it no longer has this task (`not_ours`): unbind it, and
 * remove it when it was only ever the remote's (`origin: remote`) or a file on
 * this machine (device-local).
 *
 * A device-local task something is working on is **kept, bound**: a file that
 * vanished under a running task is more often a branch switch or a stash than
 * a delete, and removing it would pull the task out from under its runtime,
 * its turn or its Inbox ask. It stays as it is — its reads answer the absence
 * again — and goes on a later pass once the work has stopped.
 */
function dropConfirmedMissing(userId: string, row: TaskRow, revisionKey: string, reason: string): boolean {
  if (row.deviceLocal && busyHere(userId, row)) {
    logger.info('keeping a task whose file is gone while it is being worked on', { taskId: row.id, adapter: row.remoteAdapter })
    return false
  }
  logger.info('dropping a replica the service no longer has', { taskId: row.id, adapter: row.remoteAdapter })
  bump(revisionKey)
  taskService.unbindRemote(userId, row.id, reason, { confirmedMissing: true })
  if (row.origin === 'remote' || row.deviceLocal) taskService.remove(userId, row.id)
  return true
}

function describe(err: unknown): string {
  if (err instanceof RemoteTaskError) return err.detail ?? err.message
  return err instanceof Error ? err.message : String(err)
}

/** One serialized adapter pull pass for a profile. */
async function pullRemoteTasks(userId: string): Promise<void> {
  const started = generation(userId)
  for (const adapter of allAdapters()) {
    if (generation(userId) !== started) return
    try {
      if (!(await adapter.availability(userId)).ready) continue
      if (generation(userId) !== started) return
      const state = stateFor(userId, adapter.id)
      const firstPass = state.pulls === 0
      const beforeRead = new Map(revisions)
      let contended = false
      const active = await adapter.list(userId, state.cursor)
      if (generation(userId) !== started) return
      // On the first pass there is no cursor, so `active` is the adapter's
      // *active* set — which on cinna excludes everything completed,
      // cancelled and archived. Left at that, a task that had already
      // finished when this profile linked would never arrive by any route:
      // the first pass filters it out by status, and every later pass is a
      // delta that mentions it only if somebody touches it again. The result
      // is a visible seam at the moment of linking — work finished ten
      // minutes before is missing while work finished ten minutes after is
      // there — so the first pass also asks for a bounded window of recent
      // history, where a cursor carries no status filter at all.
      const snapshots = firstPass ? mergeById(active, await history(userId, adapter)) : active
      // An unacknowledged create has no local binding yet. Retry discovery
      // without advancing the cursor rather than manufacturing a duplicate.
      if ((unboundCreates.get(cursorKey(userId, adapter.id)) ?? 0) > 0 || taskHandoffRepo.unboundCreatePending(userId, adapter.id) ||
        delegationRepo.unboundCreatePending(userId, adapter.id)) continue
      if (generation(userId) !== started) return

      // Two passes, and the second one is not belt-and-braces.
      //
      // A parent is resolved by looking it up **locally**, and cinna returns
      // an uncursored list `created_at DESC` — newest first — so a subtask
      // arrives *before* the parent it hangs off and there is nothing to
      // resolve against yet. One pass leaves every pulled subtask at top
      // level, reading as unrelated work nobody asked for, with the parent's
      // counts at zero. Nor does it heal: the next pass is a delta, and the
      // child is only in it if it changed on the server.
      const orphaned: { taskId: string; parentId: string }[] = []
      for (const snapshot of snapshots) {
        const revisionKey = bindingKey(userId, snapshot.binding)
        if (!readIsCurrent(userId, snapshot.binding, beforeRead.get(revisionKey) ?? 0)) {
          contended = true
          continue
        }
        bump(revisionKey)
        const taskId = upsert(userId, adapter, snapshot)
        if (taskId && snapshot.parentId) orphaned.push({ taskId, parentId: snapshot.parentId })
      }
      // Depth is decided from the **batch**, not from the rows as they are
      // being written. `resolveParent` refuses a parent that is itself a
      // subtask, but in the second pass the parent's own link may not have
      // been written yet — so a grandchild consulted a parent that still
      // looked like a root and produced the two-level tree the one-level rule
      // exists to prevent. Whether the parent is a child is a fact about the
      // remote's tree, and the snapshots carry it.
      const childrenOfChildren = new Set(
        snapshots.filter((s) => s.parentId !== null).map((s) => s.binding.id)
      )
      for (const { taskId, parentId } of orphaned) {
        if (childrenOfChildren.has(parentId)) continue
        const row = taskRepo.getById(userId, taskId)
        if (!row || row.parentTaskId) continue
        const resolved = resolveParent(userId, adapter.id, parentId)
        if (resolved) {
          // `updatedAt` carried over deliberately: re-parenting is this
          // device catching up with what the remote already said, not a
          // change to the task, and `taskRepo.list` orders by that column.
          taskService.applyRemoteSnapshot(userId, taskId, {
            parentTaskId: resolved,
            updatedAt: row.updatedAt
          })
        }
      }
      const newest = snapshots.reduce<Date | null>(
        (latest, snapshot) =>
          latest === null || snapshot.updatedAt > latest ? snapshot.updatedAt : latest,
        state.cursor
      )
      // A skipped row may precede another row's maximum timestamp. Retain the
      // cursor (and first-pass history) until every result can be consumed.
      if (!contended) state.pulls += 1
      // **Before the reconcile, not after.** The pull's own work — every
      // upsert — is finished at this point, and the reconcile below is a
      // separate concern that can throw (`dropMissing`'s `taskService.remove`
      // is not individually guarded). With the order reversed, that throw
      // landed after `pulls` had been incremented and before the cursor was
      // written: the session was then never a first pass again, so it got no
      // history window and no reconcile until pass twenty, while still
      // holding a null cursor — which means re-fetching the entire active set
      // on every poll for the life of the process.
      //
      // **Only on a new maximum.** Applying the rewind unconditionally has
      // two costs that are invisible until they are not: an idle profile
      // widens its own window by a second per poll, because `newest` falls
      // back to the cursor it is about to move; and the newest row is
      // re-read on every single pass for ever, which is an upsert that ends
      // in `written(row)` and therefore a **filesystem write per poll**. An
      // idle cursor stays parked instead.
      if (!contended && newest !== null && (state.cursor === null || newest > state.cursor)) {
        state.cursor = new Date(newest.getTime() - CURSOR_OVERLAP_MS)
      }
      if (firstPass || state.pulls % RECONCILE_EVERY === 0) {
        // `active`, not `snapshots`: on the first pass the cursor was null, so
        // `active` *is* the active set and asking for it again would be the
        // same request twice — but the history merged into `snapshots` is
        // mostly terminal tasks, and handing those to `dropMissing` as "still
        // listed as active" is a claim about the service that is not true.
        await dropMissing(userId, adapter, firstPass ? active : null, started)
      } else if (!contended && taskRepo.list(userId, { remoteAdapter: adapter.id, includeArchived: true }).some((row) => row.deviceLocal)) {
        // A deleted task file should leave the list on the next pass, not on
        // the twentieth. Only device-local rows are looked at, and each absent
        // one is still confirmed by a `fetch` before it goes.
        await dropMissing(userId, adapter, active, started, true)
      }
    } catch (err) {
      logger.warn('pull failed for a service', {
        adapter: adapter.id,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
}

async function pullSingleTask(userId: string, taskId: string): Promise<TaskDto | null> {
  const started = generation(userId)
  // Let an already-running discovery pass finish before another watched read.
  // Otherwise a five-second page poll can repeatedly invalidate a slow history
  // pass and keep its cursor at the first window indefinitely.
  await pullsInFlight.get(userId)?.catch(() => {})
  await pushesInFlight.get(cursorKey(userId, taskId))?.catch(() => {})
  if (generation(userId) !== started) return null
  const row = taskRepo.getById(userId, taskId)
  if (!row || row.deletedAt) return null
  const binding = bindingOf(row)
  if (!binding) return null
  const key = bindingKey(userId, binding)
  const revision = revisions.get(key) ?? 0
  const valid = (): boolean => bindingIsCurrent(userId, taskId, binding, started) &&
    readIsCurrent(userId, binding, revision)
  const adapter = adapterFor(binding.adapter)
  try {
    const availability = await adapter.availability(userId)
    if (!valid()) return null
    if (!availability.ready) {
      refreshErrors.set(key, 'The remote service is unavailable. Showing the saved task.')
      return null
    }
    const snapshot = await adapter.fetch(userId, binding)
    if (!valid()) return null
    bump(key)
    refreshErrors.delete(key)
    return taskService.applyRemoteSnapshot(
      userId,
      taskId,
      patchFrom(snapshot, resolveParent(userId, adapter.id, snapshot.parentId), { adapter, row: taskRepo.getById(userId, taskId) })
    )
  } catch (err) {
    if (!valid()) return null
    if (consequenceOf(err, 'fetching the task') === 'unbind') {
      const current = taskRepo.getById(userId, taskId) ?? row
      if (current.deviceLocal) {
        // A file on this machine that is gone takes its task with it, as on a
        // pull pass — unless something is working on it, which keeps it.
        if (dropConfirmedMissing(userId, current, key, `fetching the task: ${describe(err)}`)) refreshErrors.delete(key)
        else refreshErrors.set(key, 'This task’s file is not in its folder right now. Showing the saved task.')
        return null
      }
      bump(key)
      refreshErrors.delete(key)
      taskService.unbindRemote(userId, taskId, `fetching the task: ${describe(err)}`, { confirmedMissing: true })
    } else {
      refreshErrors.set(key, 'Could not refresh from the remote service. Showing the saved task.')
    }
    return null
  }
}

/** One remote writer; local execution stays reserved until every awaited call settles. */
async function performHandoff(
  userId: string, taskId: string, started: string, target?: TaskHandoffTarget, noteOverride?: string | null
): Promise<TaskDto> {
  const original = taskRepo.getById(userId, taskId)
  if (!original || original.deletedAt) throw new TaskError('not_found', 'Task not found')
  let binding = bindingOf(original)
  let receipt: TaskHandoffReceipt | null = null
  let accepted = false
  let createdUnbound = false
  let ambiguousStage: 'create' | 'execute' | null = null
  const assertCurrent = (context = false): TaskRow => {
    const row = taskRepo.getById(userId, taskId)
    if (!row || row.deletedAt) throw new TaskError('not_found', 'Task not found')
    const task = taskService.getById(userId, taskId)
    if (generation(userId) !== started || row.executorDevice !== original.executorDevice ||
      row.chatId !== original.chatId || row.parentTaskId !== original.parentTaskId || row.remoteAdapter !== (binding?.adapter ?? null) || row.remoteId !== (binding?.id ?? null)) {
      throw new TaskError('invalid_input', 'The task or connection changed during handoff. Try again.')
    }
    if (task.executor === 'remote') throw new TaskError('remote_busy', 'That task is already with the service running it.')
    if (!task.runsHere) throw new TaskError('running_elsewhere', 'Take over this task before handing it off.')
    if (!canTransition(task.status, 'in_progress')) throw new TaskError('invalid_transition', 'This task cannot be handed off in its current state.')
    if (task.chatId && activeRunsByChat.has(task.chatId)) throw new TaskError('remote_busy', 'Stop this task’s current turn before handing it off.')
    if (task.chatId && taskRunnersByChat.has(task.chatId)) throw new TaskError('remote_busy', 'Stop this task’s autonomous execution before handing it off.')
    if (taskInputRequestRepo.listOpen(userId).some(({ row: ask }) => ask.taskId === taskId)) {
      throw new TaskError('remote_busy', 'Answer this task’s pending question before handing it off.')
    }
    if (context && (row.status !== original.status ||
      (['title', 'description', 'priority', 'handoffNote', 'assignee'] as RemoteDirtyField[]).some((field) => !sameValue(original, row, field)))) {
      throw new TaskError('invalid_input', 'The task context changed during handoff. Review it and try again.')
    }
    return row
  }
  assertCurrent()
  if (taskHandoffRepo.unresolved(userId, taskId)) throw new TaskError('handoff_uncertain', 'Check the previous handoff before starting it again.')
  if (target && (typeof target.adapterId !== 'string' || typeof target.ref !== 'string' || !target.ref.trim())) {
    throw new TaskError('invalid_input', 'Choose a remote agent.')
  }
  if (noteOverride !== undefined && noteOverride !== null && (typeof noteOverride !== 'string' || noteOverride.length > 64_000)) {
    throw new TaskError('invalid_input', 'The handoff note must be text under 64,000 characters.')
  }
  const adapter = binding ? adapterFor(binding.adapter) : target ? adapterFor(target.adapterId) : await preferredAdapter(userId)
  if (!adapter) throw new TaskError('no_service', 'This profile is not connected to a service that can take a task.')
  if (target && target.adapterId !== adapter.id) throw new TaskError('invalid_input', 'This task is bound to a different service.')
  const availability = await adapter.availability(userId)
  assertCurrent(true)
  if (!availability.ready) throw new TaskError('no_service', availability.reason ?? 'That service is unavailable.')
  const caps = adapter.capabilities()
  // A folder's queue is a task's home, not somewhere work is handed. Moving a
  // task out of one is a later phase's.
  if (!caps.handoffTarget) {
    throw new TaskError('unsupported', binding
      ? 'This task lives in its agent’s folder and can’t be handed off.'
      : 'That service does not take handed-off work.')
  }
  let assignee = toRemoteAssignee(original)
  if (target) {
    if (!caps.assigneeDirectory) throw new TaskError('unsupported', 'This service does not offer an agent directory.')
    assignee = (await adapter.listAssignees(userId)).find((candidate) => candidate.ref === target.ref) ?? null
    assertCurrent(true)
    if (!assignee) throw new TaskError('invalid_input', 'That remote agent is no longer available.')
  }
  if (binding) {
    const live = await adapter.liveSession(userId, binding).catch(() => null)
    assertCurrent(true)
    if (live !== false) throw new TaskError(live ? 'remote_busy' : 'remote_unknown', live
      ? 'An agent is already working on this task in the service.' : 'The service could not confirm that this task is idle. Try again when it is reachable.')
  }
  const note = noteOverride === undefined ? original.handoffNote : noteOverride
  receipt = { taskId, chatId: original.chatId, adapterId: adapter.id, bindingPending: !binding, assignee: { ref: assignee?.ref ?? '', name: assignee?.name ?? null },
    remote: binding ? { id: binding.id, key: binding.key, url: binding.url } : null,
    state: 'preparing', message: null, updatedAt: Date.now() }
  const saveReceipt = (state: TaskHandoffReceipt['state'], message: string | null = null): void => {
    receipt = { ...receipt!, state, message, remote: binding ? { id: binding.id, key: binding.key, url: binding.url } : receipt!.remote, updatedAt: Date.now() }
    taskHandoffRepo.put(userId, receipt)
  }
  const fieldsSent = new Set<RemoteDirtyField>()
  if (binding) bump(bindingKey(userId, binding))
  try {
    saveReceipt('preparing')
    if (!binding) {
      if (!caps.create) throw new TaskError('unsupported', 'That service cannot be given a new task.')
      const parent = original.parentTaskId ? taskRepo.getById(userId, original.parentTaskId) : null
      const parentBinding = parent ? bindingOf(parent) : null
      assertCurrent(true)
      const createKey = cursorKey(userId, adapter.id)
      unboundCreates.set(createKey, (unboundCreates.get(createKey) ?? 0) + 1)
      try {
        saveReceipt('creating')
        ambiguousStage = 'create'
        const draft = taskService.getById(userId, taskId)
        binding = await adapter.create(userId, { ...draft, handoffNote: note,
          assignee: assignee ? { agentId: assignee.ref, kind: assignee.kind, name: assignee.name } : draft.assignee }, parentBinding)
        ambiguousStage = null
        createdUnbound = true
        // Validate the original identity before publishing the returned binding.
        const created = binding
        receipt = { ...receipt!, remote: { id: created.id, key: created.key, url: created.url } }
        binding = null
        try { assertCurrent(true) } catch {
          saveReceipt('uncertain', 'The service created the task, but its local context changed. Work was not started. Check the service before trying again.')
          throw new TaskError('handoff_uncertain', receipt!.message!)
        }
        binding = created
        bump(bindingKey(userId, binding))
        const owed = taskRepo.getById(userId, taskId)!.remoteDirty ?? []
        taskService.bindRemote(userId, taskId, binding)
        createdUnbound = false
        receipt = { ...receipt!, bindingPending: false }
        // Create does not carry every mutable field; preserve all unpaid edits.
        taskService.markRemoteSynced(userId, taskId, owed.filter(isRemoteDirtyField))
        saveReceipt('preparing')
      } finally {
        const remaining = (unboundCreates.get(createKey) ?? 1) - 1
        if (remaining) unboundCreates.set(createKey, remaining); else unboundCreates.delete(createKey)
      }
    }
    if (!binding) throw new TaskError('invalid_input', 'The service did not return a task binding.')
    assertCurrent(true)
    const fields: Partial<RemoteTaskFields> = {}
    for (const field of ['title', 'description', 'priority'] as const) {
      if (caps.writeFields.includes(field)) {
        if (bindingOf(original) || (field === 'description' && original.description !== null)) fields[field] = original[field] as never
        fieldsSent.add(field)
      }
    }
    if (assignee && caps.writeFields.includes('assignee')) {
      if (bindingOf(original) || original.parentTaskId) fields.assignee = assignee
      fieldsSent.add('assignee')
    }
    else if (target && bindingOf(original)) throw new TaskError('unsupported', 'This service cannot change the task’s assignee.')
    if (Object.keys(fields).length) { binding = await adapter.pushFields(userId, binding, fields); assertCurrent(true) }
    if (note && caps.handoffNote) { await adapter.putHandoffNote(userId, binding, note); fieldsSent.add('handoffNote'); assertCurrent(true) }
    if (caps.execute) {
      saveReceipt('executing')
      ambiguousStage = 'execute'
      // Only content approved on this computer is vouched for to the remote; the row is read now, not at the start.
      const trusted = taskRepo.getById(userId, taskId)
      binding = await adapter.execute(userId, binding, trusted && outsideContentDigest(trusted) !== null && !hasUntrustedContent(trusted) ? { approvedOutsideContent: true } : undefined)
      ambiguousStage = null
    }
    accepted = true
    saveReceipt('accepted_pending', 'The service accepted this task. Check its state before continuing here.')
    const current = assertCurrent(true)
    const remaining = (current.remoteDirty ?? []).filter(isRemoteDirtyField)
      .filter((field) => !fieldsSent.has(field) || !sameValue(original, current, field))
      .filter((field) => field !== 'status')
    const acceptedBinding = binding
    const task = getDb().transaction(() => {
      const updated = taskService.handOffToRemote(userId, taskId, {
      assignee: assignee ? { kind: assignee.kind, agentId: assignee.ref, name: assignee.name } : null,
      executed: caps.execute, note, remaining, binding: acceptedBinding, deferExport: true
      })
      saveReceipt('accepted')
      return updated
    })
    taskFileService.exportHandoff(task)
    if (original.chatId && visibleChat(userId, original.chatId)) {
      try { messageRepo.saveTransition({ chatId: original.chatId,
        content: `Handed off to ${assignee?.name ?? 'the connected service'}${binding.key ? ` (${binding.key})` : ''}.` }) }
      catch (error) { logger.warn('could not write handoff chat receipt', { taskId, error: describe(error) }) }
    }
    return task
  } catch (error) {
    if (accepted) throw new TaskError('handed_over', 'The service accepted this task, but its local record changed. Check the service before continuing.', describe(error))
    if (error instanceof TaskError && error.code === 'handoff_uncertain') throw error
    if (createdUnbound || (ambiguousStage && (!(error instanceof RemoteTaskError) || error.code === 'unavailable'))) {
      saveReceipt('uncertain', `The service may have ${createdUnbound || ambiguousStage === 'create' ? 'created this task' : 'started work'}. Check it before trying again.`)
      throw new TaskError('handoff_uncertain', receipt!.message!)
    }
    saveReceipt('dismissed', describe(error))
    throw error
  } finally {
    if (binding) bump(bindingKey(userId, binding))
  }
}

/**
 * **A local write to a folder task is pushed now**, not on the next pass.
 *
 * The file is what the agent, an editor and `git` see, and five seconds of it
 * disagreeing with the screen is five seconds in which somebody reads the old
 * word. Every `taskService` write ends in `taskRunnerBridge.taskChanged`; this
 * listens there — `taskService` itself stays free of the sync stack, because
 * the device-sync apply path imports it.
 *
 * Keyed on `deviceLocal` (a file on this machine is cheap to write), never on
 * which adapter the task is bound to. A push already in flight for the task is
 * left alone: its own bookkeeping write lands here too, and a push that failed
 * keeps its markers for the scheduled pass rather than retrying in a loop.
 */
const pushSoon = new Set<string>()
installTaskRunnerHooks({
  answer: () => null,
  taskChanged(userId, taskId) {
    const key = `${userId} ${taskId}`
    if (pushSoon.has(key) || pushesInFlight.has(key)) return
    pushSoon.add(key)
    setImmediate(() => {
      pushSoon.delete(key)
      try {
        const row = taskRepo.getById(userId, taskId)
        if (!row || row.deletedAt || !row.deviceLocal || !row.remoteAdapter || !(row.remoteDirty ?? []).length) return
        if (pushesInFlight.has(key)) return
        void taskSyncService.push(userId, taskId).catch((error) => {
          logger.warn('an immediate folder push failed', { taskId, error: describe(error) })
        })
      } catch (error) {
        logger.debug('an immediate folder push was skipped', { taskId, error: describe(error) })
      }
    })
  },
  chatRemoved: () => {},
  profileRemoved: () => {}
}, 'device-local-push')
