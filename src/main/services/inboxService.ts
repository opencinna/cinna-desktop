import { takeAgentStatusReport } from '../tasks/agentStatusReports'
import { isDispatchedRun, settleDispatchOwnedTurn, wakeDispatcher } from '../tasks/dispatchedTurns'
import { dispatchQueuesFor, isDispatchableAgent, taskDispatchInboxItems } from './taskDispatchInbox'
import { DEFAULT_USER_ID } from '../../shared/userIds'
import { nanoid } from 'nanoid'
import { taskInputRequestRepo, type TaskInputRequestRow } from '../db/taskInputRequests'
import { taskRepo, type TaskRow } from '../db/tasks'
import { visibleChat } from '../auth/chatScope'
import { jobRunsRepo } from '../db/jobs'
import { delegationRepo } from '../db/delegations'
import { handoverRepo } from '../db/handovers'
import { parseHandoverState } from '../../shared/handovers'
import { messageRepo } from '../db/messages'
import { agentRepo } from '../db/agents'
import { routerOf } from '../../shared/chatRouting'
import { taskRunnerBridge } from './taskRunnerBridge'
import { taskService } from './taskService'
import { deliverAnswer, deliverAnswerWithCommit } from './askDelivery'
import { pendingRequests } from '../agents/drivers/pendingRequests'
import { remoteInboxService } from './remoteInboxService'
import { runExecutionService, type RunHandle, type RunScope } from './runExecutionService'
import { agentService } from './agentService'
import { completeNestedContinuation, nestedToolCallId } from './nestedContinuationService'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { libraryService } from './libraryService'
import { cloudUpdateItems } from './cloudUpdateNotices'
import { createLogger } from '../logger/logger'
import { scheduledLockMisses } from './credentialsLock/scheduledLockMisses'
import type { RequestResolution } from '../../shared/localAgentRequests'
import type { RunEvent, RunState } from '../../shared/runEvents'
import { ASK_NO_LONGER_WAITING, disconnectedKey } from '../../shared/inbox'
import type {
  InboxAnswerResult,
  InboxEntry,
  InboxQueuedFor,
  GithubNeedInboxItem,
  InboxSnapshot,
  SkillDisconnectedDismissal,
  SkillDisconnectedInboxItem,
  UpdateAvailableInboxItem
} from '../../shared/inbox'
import type { LocalAgentDto } from '../../shared/localAgents'
import type { MessageDraft, UserMessage } from '../../shared/messages'
import { inboxDismissalRepo } from '../db/inboxDismissals'
import type { TaskInputRequestStatus } from '../../shared/tasks'
import { isVaultAgent } from '../vault/isVaultAgent'

const logger = createLogger('inbox')

/**
 * Persistent human-input requests, answerable with the conversation closed.
 *
 * Reply requests mirror a live driver's pending address and expire at turn end
 * or boot. Next-message requests instead retain the A2A session in SQLite and
 * survive normal turn completion and restart. Their address includes the local
 * turn/child invocation, because a protocol task id may ask again later.
 *
 * Every attributable ask gets a task, creating one for a hand-opened chat when
 * needed. The shared execution service observes events before forwarding them
 * to an optional renderer. Inbox answers and typed messages use the same local
 * acceptance transaction: save the user message, settle this agent's prior
 * request, and validate that this device may continue the task. The driver then
 * runs independently of the view. A refused dispatch preserves the old ask.
 *
 * Stream observation must never throw into execution. The recorder catches
 * bookkeeping errors; explicit answer/admission methods report refusals to the
 * caller. One agent finishing does not consume another agent's next-message ask.
 */

/**
 * How a turn ended, in the run vocabulary.
 *
 * `stopReason` is optional and most drivers omit it, so `done` alone means the
 * turn finished — which is what `taskStatusForRunState` turns into `completed`.
 * A cancel is the one worth telling apart: a stopped turn is not a completed
 * one, and a task marked `completed` because the user pressed Stop is a lie the
 * task list would keep.
 */
function endedAs(event: Extract<RunEvent, { type: 'done' | 'error' }>): RunState {
  if (event.type === 'error' || event.stopReason === 'error' || event.stopReason === 'budget') return 'failed'
  return event.stopReason === 'canceled' ? 'canceled' : 'completed'
}

/** Where a settled ask stands, from what the user (or the registry) decided. */
function settledStatus(resolution: RequestResolution): Exclude<TaskInputRequestStatus, 'open'> {
  // A denied permission and a dismissed question are the user declining, which
  // is an answer. `{kind: 'rejected'}` is the registry settling an ask nobody
  // answered — the park timed out, or the turn ended underneath it — and that
  // is the expiry, not a decision.
  if (resolution.kind === 'rejected') return 'expired'
  if (resolution.kind === 'permission' && resolution.reply === 'reject') return 'rejected'
  return 'answered'
}

function toEntry(row: TaskInputRequestRow, taskTitle: string, queues: ReadonlyMap<string, InboxQueuedFor>): InboxEntry {
  const queued = row.queuedAnswer !== null && row.queuedAnswer !== undefined
  const queue = queued && row.agentId ? queues.get(row.agentId) : undefined
  return {
    ...(queued ? { queuedAnswer: row.queuedAnswer!, ...(row.queuedAt ? { queuedAt: row.queuedAt } : {}) } : {}),
    ...(queue ? { queuedFor: queue } : {}),
    ...(row.queuedError ? { queuedError: row.queuedError } : {}),
    requestId: row.id,
    source: 'local',
    deliveryOwner: row.deliveryOwner,
    taskId: row.taskId,
    taskTitle,
    chatId: row.chatId,
    agentId: row.agentId,
    request: row.request,
    resume: row.resume,
    createdAt: row.createdAt
  }
}

/** The turn this event belongs to, as much of it as the send path knows. */
export interface RunEventContext {
  userId: string
  chatId: string
  /** Who is answering. Null on the model's own turn; a `child` event names its own. */
  agentId: string | null
  /** Main-owned turn identity, independent of any protocol task id. */
  turnId?: string
  rootRunId?: string
  completionOwner?: 'turn' | 'runner'
}

/**
 * Move a task to where a run state says it is, swallowing anything that goes
 * wrong.
 *
 * Through `applyRunState` rather than `setStatus` on purpose: the run
 * vocabulary and the task vocabulary do not step in lockstep, and a status this
 * task cannot legally reach must be a no-op here rather than a throw inside the
 * stream (see `taskService.applyRunState`). The catch is for everything else —
 * a task claimed by another device, a task deleted mid-turn.
 */
function markTask(userId: string, taskId: string, state: RunState): void {
  try {
    taskService.applyRunState(userId, taskId, state)
  } catch (err) {
    logger.warn('could not record an ask on its task', {
      taskId,
      state,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

function markAfterAskChange(userId: string, taskId: string): void {
  markTask(userId, taskId, taskInputRequestRepo.listOpenForTask(taskId).length ? 'needs_input' : 'working')
}

/**
 * The task an ask lands on, for a chat that had none — created here, at the
 * first ask, and this is the phase's exit criterion (§5.9).
 *
 * **Why lazily, and why at all.** `task_input_requests.task_id` is `NOT NULL`
 * and it is the scope every read of that table goes through, so until step 11
 * only a job run's chat could hold an ask: one raised in a chat the user opened
 * by hand was answerable in the transcript and **in no list at all**. That is
 * the commonest way a person meets an agent in this app, and "every open ask is
 * in one list" was untrue for exactly it.
 *
 * The three alternatives, and why this one (the user's call, 2026-09-11). A
 * task per *chat* is the plan's eventual target model, but it changes what the
 * word means to a user and multiplies the synced `task` collection by the size
 * of the chats table — a phase 6/7 shape change, not a step. A nullable
 * `task_id` is the smallest change and breaks the one rule the whole phase is
 * built on. Moving the criterion to phase 6 leaves the phase's headline claim
 * untrue.
 *
 * **It is created started.** A fresh task is `new`, and `new → blocked` is not
 * in the transition table — so a task created and left alone would stay `new`
 * while `applyRunState` no-ops, and the row would hang off a task that does not
 * say it is waiting on anybody. `start` takes the legal step through
 * `in_progress`, which is also true: a turn is running, and it is this one.
 *
 * **The goal is the first thing the user said**, not the chat's title. `goal`
 * is the original ask and is immutable once written (`TaskPatch` refuses it),
 * and the title is a forty-character truncation of the same message — so
 * writing the title into both would make the permanent field the lossy one.
 *
 * Null when the chat is gone, which is not a fault: a chat deleted underneath a
 * parked turn leaves an ask nobody can attribute, and the ask itself is still
 * answerable in the transcript that is also gone. Nothing is thrown from here —
 * see this module's header — and the caller treats null exactly as it treated a
 * missing task before.
 */
function taskForChat(ctx: RunEventContext): TaskRow | null {
  const chat = visibleChat(ctx.userId, ctx.chatId)
  if (!chat) {
    logger.debug('an ask arrived in a chat that is not there; it stays in the transcript', {
      chatId: ctx.chatId
    })
    return null
  }
  // A vault chat's ask stays in the vault: no task row would carry its words to the host (D23).
  if (chat.vaultId || isVaultAgent(ctx.agentId)) {
    logger.debug('an ask in a vault chat makes no task', { chatId: ctx.chatId })
    return null
  }
  const firstUserMessage = messageRepo.firstByRole(ctx.chatId, 'user')?.content?.trim()
  const agent = ctx.agentId ? (agentRepo.getOwned(ctx.userId, ctx.agentId) ?? agentRepo.getOwned(DEFAULT_USER_ID, ctx.agentId)) : null
  const created = taskService.create(ctx.userId, {
    title: chat.title,
    // A chat with no user message at all is reachable — an agent can speak
    // first — and an empty goal is refused by `taskRepo.create`.
    goal: firstUserMessage && firstUserMessage.length > 0 ? firstUserMessage : chat.title,
    // The chat's own router, read through the one helper that knows about the
    // `orchestrated` mirror. A `TaskRouter` is a `ChatRouter` plus `script`,
    // which nothing writes yet (phase 6).
    router: routerOf(chat),
    origin: 'local',
    executor: 'desktop',
    chatId: ctx.chatId,
    // Who is actually answering, which for a `child` event is the nested agent
    // the wrapper named rather than the chat's own root.
    assigneeAgentId: ctx.agentId,
    assigneeName: agent?.name ?? null,
    assigneeKind: ctx.agentId ? 'agent' : 'model',
    // The one kind of task that gives way to one the conversation takes on
    // itself (`taskToolService.givesWay`).
    askBorn: true
  })
  taskService.start(ctx.userId, created.id, { chatId: ctx.chatId })
  logger.info('a chat raised its first ask, so it has a task now', {
    chatId: ctx.chatId,
    taskId: created.id
  })
  return taskService.getRow(ctx.userId, created.id)
}

/**
 * The task an ask in this chat lands on: the chat's task, or — when it has
 * none, or only one the conversation took on itself (`session_owned`) and
 * has since settled — a new lazy one ({@link taskForChat}), when the ask
 * writes a row. A settled session-owned task is reopened by a person's move
 * or the agent's report only, never by a message (see `resumeChat`), so an
 * ask parked on it could never be answered: the typed answer would be refused
 * as no longer awaited, and every later message in the chat with it. A
 * settled task the chat made lazily is still the chat's: a message reopens it.
 * `getByChatId` puts an unsettled task first, so a settled one here means the
 * chat has nothing in hand.
 */
function openChatTask(ctx: RunEventContext, writesRow: boolean): TaskRow | null {
  const current = taskRepo.getByChatId(ctx.userId, ctx.chatId)
  const settledOwn = !!current && current.sessionOwned &&
    ['completed', 'error', 'cancelled', 'archived'].includes(current.status)
  if (current && !settledOwn) return current
  return writesRow ? taskForChat(ctx) : null
}

/**
 * "Update available" for desktop agents: shared agents (machine-local,
 * settings scope) the active profile's cached catalog listing is ahead of.
 * Imported lazily, because the sharing service sits on top of the local-agent
 * services this module's own dependencies reach; a failure is an empty list,
 * never a failed Inbox.
 */
async function desktopUpdateItems(): Promise<UpdateAvailableInboxItem[] | null> {
  try {
    // Nothing listed, nothing to compare: the common case costs no import and no git.
    if (!libraryService.cached(getProfileScopeUserId())?.agents.length) return []
    const { sharingService } = await import('./localAgents/sharingService')
    return await sharingService.teamChanges(getSettingsScopeUserId())
  } catch (err) {
    logger.warn('team change notices could not be read', { error: err instanceof Error ? err.message : String(err) })
    // Null, not empty: the Disconnected cards of tracked agents must not read a failure as "not behind".
    return null
  }
}

/**
 * This machine's kit agents (settings scope) as `localAgentService.list`
 * answers them, catalog skill rows folded with the cached listing — read once
 * per Inbox read for both kinds of skill card. Null without a cached listing
 * (no skill card can be derived then) or when the list could not be read.
 */
async function kitAgentsForSkillCards(): Promise<LocalAgentDto[] | null> {
  try {
    if (!libraryService.cached(getProfileScopeUserId())) return null
    const { localAgentService } = await import('./localAgents/localAgentService')
    return localAgentService.list(getSettingsScopeUserId()).agents
  } catch (err) {
    logger.warn('local agents could not be read for skill notices', { error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/**
 * "Update available" for catalog skills: pins in this machine's kit agents
 * (settings scope) the active profile's cached listing has a newer version
 * of, where the person may change the agent. Read from the scanner's cached
 * folders; imported lazily for the same reason as {@link desktopUpdateItems}.
 * A failure is an empty list, never a failed Inbox.
 */
async function skillUpdateItems(agentsPending: Promise<LocalAgentDto[] | null>): Promise<UpdateAvailableInboxItem[]> {
  try {
    // No skill in the listing, nothing to compare.
    if (!libraryService.cached(getProfileScopeUserId())?.items.some((item) => item.kind === 'skill')) return []
    const agents = await agentsPending
    if (!agents) return []
    const { catalogSkillUpdateItems } = await import('./catalogSkillUpdates')
    return catalogSkillUpdateItems(agents)
  } catch (err) {
    logger.warn('catalog skill update notices could not be read', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/**
 * "Disconnected" for catalog skills: pins the catalog no longer gives this
 * person (`catalogSkillDisconnectedItems`), minus the ones this profile
 * dismissed in that state — and the dismissals whose state is over are
 * forgotten here, so a later disconnect shows a new card. A team-tracked
 * agent's card needs the desktop agents' "Update available" read (`behind`).
 * A failure is an empty list, never a failed Inbox.
 */
async function skillDisconnectedItems(
  userId: string,
  agentsPending: Promise<LocalAgentDto[] | null>,
  desktopUpdatesPending: Promise<UpdateAvailableInboxItem[] | null>
): Promise<SkillDisconnectedInboxItem[]> {
  try {
    const agents = await agentsPending
    if (!agents) return []
    const desktopUpdates = await desktopUpdatesPending
    const behind = desktopUpdates === null ? null : new Set(desktopUpdates.filter((item) => item.target === 'desktop_agent').map((item) => item.agentId))
    const { catalogSkillDisconnectedItems } = await import('./catalogSkillUpdates')
    const { items, clear } = catalogSkillDisconnectedItems(agents, {
      behind,
      dismissed: inboxDismissalRepo.keys(userId, 'skill_disconnected')
    })
    inboxDismissalRepo.clear(userId, 'skill_disconnected', clear)
    return items
  } catch (err) {
    logger.warn('catalog skill disconnected notices could not be read', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/**
 * GitHub needs a run no chat shows hit, for this profile (`githubAuthService.chatlessNeeds`), with
 * the agents named. Imported lazily like the skill cards; a failure is an empty list.
 */
async function githubNeedItems(userId: string): Promise<GithubNeedInboxItem[]> {
  try {
    const { githubAuthService } = await import('./github/githubAuthService')
    const settingsUserId = getSettingsScopeUserId()
    return githubAuthService.chatlessNeeds(userId).map((need) => ({
      kind: 'github_need' as const,
      need,
      agents: (need.chatlessAgentIds ?? []).map((id) => ({ id, name: agentRepo.getOwned(settingsUserId, id)?.name ?? agentRepo.getOwned(userId, id)?.name ?? 'an agent' }))
    }))
  } catch (err) {
    logger.warn('GitHub notices could not be read', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/**
 * Messages waiting on this profile, from main's in-memory copy (empty unless
 * its core carries messages). Imported lazily like the skill cards; a failure
 * is an empty list.
 */
async function waitingUserMessages(userId: string): Promise<UserMessage[]> {
  try {
    const { messageSync } = await import('./messages/messageInbox')
    return messageSync.waiting(userId)
  } catch (err) {
    logger.warn('waiting messages could not be read', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/** Drafts waiting on this profile's Send (step 2), from main's in-memory copy; empty unless its core says `messages >= 2`. */
async function pendingMessageDrafts(userId: string): Promise<MessageDraft[]> {
  try {
    const { messageSync } = await import('./messages/messageInbox')
    return messageSync.drafts(userId)
  } catch (err) {
    logger.warn('message drafts could not be read', { error: err instanceof Error ? err.message : String(err) })
    return []
  }
}

export const inboxService = {
  /**
   * Mirror one run event into the inbox. Called for every event on the send
   * path, before it reaches the renderer. Never throws.
   *
   * Only ask and terminal events change rows; deltas pass through without
   * database work, since they arrive by the thousand.
   */
  recordRunEvent(ctx: RunEventContext, event: RunEvent): void {
    try {
      // A nested agent's ask is still an ask, and the wrapper is the only thing
      // that knows which agent raised it. The orchestrator's own `agentId` (the
      // model, so null) would be the wrong answer.
      if (event.type === 'child') {
        // Only ask and terminal events need the invocation context this allocates:
        // a nested agent's deltas come through here by the thousand.
        const inner = event.event
        if (inner.type === 'needs_input' || inner.type === 'input_resolved' ||
          (ctx.rootRunId && (inner.type === 'done' || inner.type === 'error'))) {
          this.recordRunEvent({ ...ctx, agentId: event.agentId, completionOwner: 'runner',
            turnId: `${ctx.turnId ?? ctx.chatId}:${event.toolCallId}` }, inner)
        }
        return
      }
      if (event.type === 'needs_input') this.openAsk(ctx, event)
      else if (event.type === 'input_resolved') this.closeAsk(ctx, event.requestId, event.resolution)
      // Driver.run has no terminal event. The model's tool pair is the real
      // child ending, including a driver that silently released its parks.
      else if (ctx.rootRunId && (event.type === 'tool_result' || event.type === 'tool_error')) {
        this.endTurn({ ...ctx, turnId: `${ctx.turnId ?? ctx.chatId}:${event.id}`, completionOwner: 'runner' },
          event.type === 'tool_error' ? { type: 'error', error: event.error } : { type: 'done', stopReason: 'end_turn' })
      }
      // A terminal event is the turn saying every address it held is gone —
      // including the ones it abandoned without saying so — and, for a chat
      // that owns its task outright, how the work ended.
      else if (event.type === 'done' || event.type === 'error') this.endTurn(ctx, event)
    } catch (err) {
      logger.warn('an ask could not be recorded', {
        chatId: ctx.chatId,
        type: event.type,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  },

  /** A run parked on a human. The row first, then the task's status. */
  openAsk(ctx: RunEventContext, event: Extract<RunEvent, { type: 'needs_input' }>): void {
    // An attributable ask always has a delivery path: a parked driver address
    // or a new message to the same agent through the main execution service.
    const writesRow = !!ctx.agentId
    const task = openChatTask(ctx, writesRow)
    if (!task) return
    // A runtime conductor has an agent identity, but its main-owned ask_user
    // gate still belongs to the runner. Do not overwrite it as a live driver park.
    if (event.resume === 'reply') {
      const gate = taskInputRequestRepo.getById(event.requestId)
      if (gate?.deliveryOwner === 'runner' && gate.taskId === task.id && gate.chatId === ctx.chatId && gate.rootRunId === ctx.rootRunId) {
        markTask(ctx.userId, task.id, 'needs_input')
        return
      }
    }

    // The row before the status, deliberately. The ask is the thing the user
    // has to act on; a `blocked` task whose ask was never recorded is a dead
    // end, while a recorded ask on a task that is still `in_progress` is merely
    // a status one beat behind.
    if (ctx.agentId) {
      const requestId = event.resume === 'next_message'
        ? `next-message:${JSON.stringify([ctx.chatId, ctx.agentId, ctx.turnId ?? nanoid(), event.requestId])}`
        : event.requestId
      // A status frame may repeat during a turn. A later turn has a fresh
      // address, so answering an old retained card cannot answer its new ask.
      if (event.resume === 'next_message' && taskInputRequestRepo.getById(requestId)) return
      taskInputRequestRepo.open({
        requestId,
        taskId: task.id,
        chatId: ctx.chatId,
        agentId: ctx.agentId,
        rootRunId: ctx.rootRunId,
        invocationId: ctx.turnId,
        request: event.request,
        resume: event.resume
      })
    } else if (event.resume === 'reply') {
      // An address with nobody to send an answer to. The model does not park,
      // so this is a driver emitting an ask outside a turn the send path could
      // attribute — worth a warning rather than a row nothing can answer.
      logger.warn('a parked ask named no agent; it is not in the inbox', {
        chatId: ctx.chatId,
        requestId: event.requestId
      })
    }

    markTask(ctx.userId, task.id, 'needs_input')
  },

  /**
   * An ask was settled — by the user here, from the transcript, by the engine
   * itself, or by the park timing out.
   *
   * Idempotent: `settle` only touches an open row, so whichever of the two
   * paths (this one, or {@link inboxService.answer} writing directly) lands
   * first wins and the other does nothing.
   */
  closeAsk(ctx: RunEventContext, requestId: string, resolution: RequestResolution): void {
    if (!visibleChat(ctx.userId, ctx.chatId)) return
    const row = taskInputRequestRepo.settle(requestId, settledStatus(resolution), resolution,
      { chatId: ctx.chatId, rootRunId: ctx.rootRunId, invocationId: ctx.turnId })
    // Missing/settled rows are harmless. Next-message requests settle through
    // message acceptance, rather than a driver's input_resolved frame.
    if (!row) return
    markAfterAskChange(ctx.userId, row.taskId)
  },

  /**
   * A normal ending expires only live reply addresses; next-message requests
   * survive. Failure/stop also abandons this agent's continuation ask, while
   * another agent's waiting question keeps the enclosing task blocked. A root
   * model cancellation abandons its child asks along with the enclosing turn.
   */
  endTurn(
    ctx: RunEventContext,
    event: Extract<RunEvent, { type: 'done' | 'error' }>
  ): void {
    const normalEnd = event.type === 'done' && (!event.stopReason || event.stopReason === 'end_turn')
    if (!visibleChat(ctx.userId, ctx.chatId)) return
    const expired = ctx.rootRunId
      ? taskInputRequestRepo.expireOpenForRun(ctx.chatId, ctx.rootRunId, normalEnd,
          ctx.turnId !== ctx.rootRunId ? ctx.turnId : undefined)
      : taskInputRequestRepo.expireOpenForChat(ctx.chatId, normalEnd, ctx.agentId ?? undefined)
    const task = taskRepo.getByChatId(ctx.userId, ctx.chatId)
    if (expired > 0) {
      logger.info('a turn ended while it was still parked; its asks are expired', {
        chatId: ctx.chatId,
        taskId: task?.id
      })
    }
    if (!task) return
    if (taskInputRequestRepo.listOpenForTask(task.id).length) {
      markTask(ctx.userId, task.id, 'needs_input')
      return
    }

    if (ctx.completionOwner === 'runner') {
      if (expired > 0) markAfterAskChange(ctx.userId, task.id)
      return
    }

    // **A dispatched turn is settled by the dispatcher**, from whether the
    // agent reported (`taskDispatchService.settle`), never from how the turn
    // ended: a normal end with no report flags the task rather than completing
    // it. Its asks were handled above like any turn's. Only that run: another
    // turn on the same task (the user's own Start or chat) ends as any turn does.
    if (isDispatchedRun(ctx.chatId, ctx.turnId)) {
      if (expired > 0) markAfterAskChange(ctx.userId, task.id)
      return
    }
    // **So is any turn on a task the dispatcher still owns**: a dispatched
    // turn that stopped on a `next_message` ask leaves the task its queue's
    // (`dispatch_agent_id`), and the turn an Inbox answer or a typed message
    // resumes then ends by the same report rule. Ownership ends once the
    // dispatcher settles it or the task leaves Active and Waiting.
    if (task.dispatchAgentId && task.chatId === ctx.chatId) {
      const state = endedAs(event)
      if (settleDispatchOwnedTurn({
        userId: ctx.userId,
        chatId: ctx.chatId,
        taskId: task.id,
        agentId: task.dispatchAgentId,
        state: state === 'failed' ? 'failed' : state === 'canceled' ? 'canceled' : 'completed',
        ...(event.type === 'error' ? { error: { message: event.error } } : {})
      })) {
        if (expired > 0) markAfterAskChange(ctx.userId, task.id)
        return
      }
    }

    // **A task this conversation took on itself is settled by reports only**
    // (`session_owned`: `tasks_create` with `category: active`, or an attaching
    // `tasks_report`): a done, an error and a stop all leave its status, and
    // only the agent's report, an answered ask or a person's move change it.
    // An ask that expired here still lets it out of Waiting — unless the agent
    // reported `blocked` in this very run, whose word stands; any other report
    // in the run (an `in_progress` note) does not hold it there.
    if (task.sessionOwned && task.chatId === ctx.chatId) {
      const reported = takeAgentStatusReport(task.id, ctx.turnId)
      if (expired > 0 && reported !== 'blocked') markAfterAskChange(ctx.userId, task.id)
      return
    }

    // **A task a job run owns is finished by the job run**, and must be left in
    // `in_progress` for it to find: `jobService.reportRunCompletion` knows the
    // outcome this event cannot — a stop, a refusal, a budget ceiling — and
    // writes it a beat later through the same `applyRunState`. Writing a
    // terminal status here would be a second, worse answer racing the real one.
    const currentJobRun = task.jobRunId ? jobRunsRepo.getByLocalChatId(ctx.chatId) : null
    if (currentJobRun?.taskId === task.id) {
      if (expired > 0) markAfterAskChange(ctx.userId, task.id)
      return
    }

    // **A handover's task is finished by its report**, and one whose turn ended
    // without a report is settled by the handover service from the outcome
    // (`applyOutcome`, or the lost-run sweep), so a `running` row is left to it.
    // A `blocked` row is waiting on the requester whatever the task says — an
    // answered ask moves the task back to `in_progress` without any report — so
    // it goes back to `blocked` and is left for the revision that reopens it.
    // Completing either here was the live bug: the revision was then refused as
    // arriving on finished work. Otherwise a task that is no longer `in_progress`
    // already says what a report said (`error`, which a revision may retry).
    // Everything else falls through: a task the user started by hand from its
    // page (a claimed brief, a gate never answered) or reopened by talking on in
    // a finished executor chat has nobody else to end it.
    const delegation = delegationRepo.byTaskId(ctx.userId, task.id)
    const handover = handoverRepo.byTaskId(ctx.userId, task.id)
    const handoverState = delegation?.state ?? (handover ? parseHandoverState(handover.state) : null)
    if (handoverState === 'running') {
      if (expired > 0) markAfterAskChange(ctx.userId, task.id)
      return
    }
    if (handoverState === 'blocked' || handoverState === 'waiting_user') {
      if (task.status === 'in_progress') markTask(ctx.userId, task.id, 'needs_input')
      return
    }
    if (handoverState && task.status !== 'in_progress') return

    // **A task this chat made for itself has no such hook, and without this it
    // never ends.** `reportRunCompletion` is keyed on
    // `jobRunsRepo.getByLocalChatId`, which answers nothing for a chat the user
    // opened by hand — so a lazily created task went `in_progress → blocked →
    // in_progress` and stopped there for the life of the profile: listed as
    // running, holding this device's claim, and *synced*, so the user's second
    // device offered Take over on it for ever. One per hand-opened chat that
    // ever raises an ask.
    //
    // The agent said how its work ended (`tasks_report` on this chat's task:
    // done, blocked or failed) during this very run, and the task already
    // says so: a normal ending must not overwrite a `blocked` or an `error`
    // with `completed`.
    if (takeAgentStatusReport(task.id, ctx.turnId) && task.status !== 'in_progress') return

    // The turn's own ending is the outcome here, because for this chat the turn
    // *is* the work. A child ending carries runner ownership, so it can clean up its
    // requests without finishing the coordinator's task.
    markTask(ctx.userId, task.id, endedAs(event))
  },

  /**
   * Start the turn that answers a `next_message` ask: `content` goes to the
   * agent that asked, as the chat's next message, and the ask is settled
   * inside that message's acceptance ({@link inboxService.resumeChat}).
   * `onAccepted` runs after it, still inside acceptance and before any of the
   * turn's events. A nested agent's ask continues inside its wrapper's tool
   * call. Shared by an Inbox answer and the task dispatcher sending an answer
   * it stored; the caller checks first that the chat is not running.
   */
  startNextMessageTurn(scope: RunScope, row: TaskInputRequestRow, content: string,
    onAccepted?: (ctx: RunEventContext) => void): RunHandle {
    const toolCallId = nestedToolCallId(row)
    const handle = runExecutionService.start(scope, {
      chatId: row.chatId, content, addressedAgentId: row.agentId
    }, {
      observe: (ctx, event) => this.recordRunEvent(ctx, toolCallId
        ? { type: 'child', toolCallId, agentId: row.agentId!, event }
        : event),
      preserveOnRefusal: true,
      ...(row.agentId ? { agentId: row.agentId } : {}),
      ...(toolCallId ? { nested: { toolCallId } } : {}),
      onAccepted: (ctx) => {
        this.resumeChat(ctx, content)
        onAccepted?.(ctx)
      }
    })
    if (toolCallId) {
      void handle.accepted.then(() => completeNestedContinuation(scope, row, handle, toolCallId), () => {})
    }
    return handle
  },

  hasNextMessage(userId: string, chatId: string): boolean {
    return !!visibleChat(userId, chatId) && taskInputRequestRepo.listOpenForChat(chatId)
      .some((row) => row.resume === 'next_message')
  },

  /** A typed chat message and an Inbox answer resume the same waiting turn. */
  resumeChat(ctx: RunEventContext, content: string): void {
    if (!visibleChat(ctx.userId, ctx.chatId)) return
    const linked = taskRepo.getByChatId(ctx.userId, ctx.chatId)
    if (linked && ['new', 'refining', 'open', 'in_progress', 'blocked'].includes(linked.status)) {
      const task = taskService.getById(ctx.userId, linked.id)
      if (task.executor !== 'desktop' || !task.runsHere) {
        throw new Error('This task is running elsewhere. Take it over before continuing here.')
      }
    }
    // A task the conversation took on itself is reopened by a person's move or
    // the agent's report, never by a message.
    if (linked && !linked.sessionOwned && ctx.completionOwner !== 'runner' && linked.origin === 'local' &&
      !linked.jobId && !linked.jobRunId && !linked.remoteAdapter && linked.router !== 'script' &&
      ['completed', 'cancelled', 'error'].includes(linked.status)) {
      taskService.resumeFinishedChat(ctx.userId, linked.id, ctx.chatId)
    }
    for (const row of taskInputRequestRepo.listOpenForChat(ctx.chatId)) {
      if (row.resume !== 'next_message' || row.agentId !== ctx.agentId) continue
      const task = taskService.getById(ctx.userId, row.taskId)
      if (!['blocked', 'in_progress'].includes(task.status) || task.executor !== 'desktop' || !task.runsHere) {
        throw new Error('This task is no longer waiting for this answer.')
      }
      taskInputRequestRepo.settle(row.id, 'answered', { kind: 'question', answers: [[content]] })
      markAfterAskChange(ctx.userId, row.taskId)
    }
  },

  /**
   * Everything waiting on this profile, newest first, with whatever could not
   * be read named beside it.
   *
   * **The local rows are returned whatever the remote answered.** A bound
   * service being unreachable used to reject the whole list, so an ask parked
   * on this machine — which no network was needed to find — vanished from the
   * one list it is in for the length of somebody else's outage. A SQLite
   * failure still throws: that is this device being broken, not a source it
   * could not reach, and there is no partial list to hand back.
   */
  async list(userId: string): Promise<InboxSnapshot> {
    /*
      Started here and awaited at the bottom, so the sentence above is true of
      the *code* and not only of the error handling. Awaiting the remote first
      made the local rows wait out the remote's latency as surely as they used
      to wait out its failures: a black-holed service has no abort of its own
      short of the transport's thirty seconds, so every poll took the full
      ten-second deadline and a cold Inbox sat on `Loading…` for all of it,
      with a permission ask parked on this machine the whole time. The local
      read is synchronous SQLite, so overlapping them costs nothing.
    */
    const pending = remoteInboxService.list(userId)
    const open = taskInputRequestRepo.listOpen(userId)
    // Only an answer waiting for its queue names the queue it waits on.
    const queues = open.some(({ row }) => row.queuedAnswer != null)
      ? await dispatchQueuesFor(userId)
      : new Map<string, InboxQueuedFor>()
    const local = open
      .filter(({ row }) => {
        // An allowlist, not `!== 'runner'`: a reply address the user can answer
        // with the chat closed. A runner gate is resumed by its runner and is
        // listed through the task branch below instead — and the next owner
        // added to the union must be classified here deliberately rather than
        // inheriting "everything that is not a runner".
        if (row.resume === 'reply' && ['driver', 'handover'].includes(row.deliveryOwner)) return true
        const task = taskService.getById(userId, row.taskId)
        return task.executor === 'desktop' && task.runsHere && ['blocked', 'in_progress'].includes(task.status)
      })
      .map(({ row, taskTitle }) => toEntry(row, taskTitle, queues))
    const dispatchPending = taskDispatchInboxItems(userId)
    const desktopUpdatesPending = desktopUpdateItems()
    const kitAgentsPending = kitAgentsForSkillCards()
    const skillUpdatesPending = skillUpdateItems(kitAgentsPending)
    const disconnectedPending = skillDisconnectedItems(userId, kitAgentsPending, desktopUpdatesPending)
    const githubPending = githubNeedItems(userId)
    const messagesPending = waitingUserMessages(userId)
    const draftsPending = pendingMessageDrafts(userId)
    const remote = await pending
    const dispatch = await dispatchPending
    const updates = [...((await desktopUpdatesPending) ?? []), ...cloudUpdateItems(), ...(await skillUpdatesPending)]
    return {
      entries: [...local, ...remote.entries].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      unreadable: remote.unreadable,
      dispatch,
      updates,
      disconnected: await disconnectedPending,
      github: await githubPending,
      credentialsLocked: scheduledLockMisses.list(userId),
      userMessages: await messagesPending,
      drafts: await draftsPending
    }
  },

  /**
   * Dismiss a "Disconnected" card: hidden for this profile until that pin is
   * connected again (or removed), when the next read forgets the dismissal.
   * A malformed address is ignored.
   */
  dismissDisconnected(userId: string, input: SkillDisconnectedDismissal): void {
    const agentId = typeof input?.agentId === 'string' ? input.agentId : ''
    const packageUuid = typeof input?.packageUuid === 'string' ? input.packageUuid.trim() : ''
    const revision = typeof input?.revision === 'number' && Number.isInteger(input.revision) ? input.revision : null
    if (agentId === '' || packageUuid === '') return
    inboxDismissalRepo.put(userId, 'skill_disconnected', disconnectedKey(agentId, packageUuid, revision))
  },

  /**
   * Answer an ask from the inbox.
   *
   * The row is settled **here** rather than left to the `input_resolved` event
   * the driver emits: that event rides the turn's port, and the whole point of
   * the inbox is that it is answered when nobody is watching that port. The
   * event still arrives and still settles — at an already-settled row, where it
   * does nothing.
   *
   * Returns data, never throws (see {@link InboxAnswerResult}).
   */
  /** Both answer surfaces use the same durable reply commitment. */
  answerFromTranscript(userId: string, requestId: string, resolution: RequestResolution): InboxAnswerResult | Promise<InboxAnswerResult> {
    if (taskInputRequestRepo.getById(requestId)) return this.answer(userId, requestId, resolution)
    const runner = taskRunnerBridge.answer(userId, requestId, resolution)
    if (runner) return runner
    if (pendingRequests.registration(requestId)?.origin !== 'acp') {
      return { ok: false, code: 'no_longer_waiting', reason: ASK_NO_LONGER_WAITING }
    }
    return deliverAnswer(userId, requestId, resolution)
  },

  async answer(userId: string, requestId: string, resolution: RequestResolution): Promise<InboxAnswerResult> {
    if (remoteInboxService.isRemoteAddress(requestId)) {
      return remoteInboxService.answer(userId, requestId, resolution)
    }
    const row = taskInputRequestRepo.getById(requestId)
    if (!row) return { ok: false, reason: ASK_NO_LONGER_WAITING, code: 'no_longer_waiting' }
    // Scoped through the task, because that is where the user id lives — and a
    // soft-deleted task is not a task, so its asks are nobody's.
    const task = taskRepo.getById(userId, row.taskId)
    if (!task || task.deletedAt) {
      return { ok: false, reason: ASK_NO_LONGER_WAITING, code: 'no_longer_waiting' }
    }
    // **`expired` is not `answered`, and the difference is the whole sentence.**
    // A row settled by `endTurn`, by the park timing out or by the boot sweep
    // was never decided by anybody; reporting it as answered over an ask to run
    // `rm -rf build` tells the user somebody allowed it. Both are refusals, and
    // only one of them is a claim about what happened.
    if (row.status === 'expired') {
      return { ok: false, reason: ASK_NO_LONGER_WAITING, code: 'no_longer_waiting' }
    }
    if (row.status !== 'open') {
      return {
        ok: false,
        reason: 'This request has already been answered.',
        code: 'already_answered'
      }
    }
    const runnerAnswer = taskRunnerBridge.answer(userId, requestId, resolution)
    if (runnerAnswer) return runnerAnswer
    if (row.deliveryOwner === 'runner' || !row.agentId) {
      return { ok: false, code: 'unavailable', reason: 'This task must be resumed by its local runner.' }
    }
    if (row.resume === 'next_message') {
      if (!['blocked', 'in_progress'].includes(task.status)) {
        taskInputRequestRepo.settle(requestId, 'expired')
        return { ok: false, reason: ASK_NO_LONGER_WAITING, code: 'no_longer_waiting' }
      }
      if (resolution.kind !== 'question' || resolution.answers.length === 0 ||
        !resolution.answers.some((answers) => answers.some((text) => text.trim().length > 0))) {
        return { ok: false, reason: 'Enter an answer before sending.', code: 'malformed' }
      }
      if (!taskService.getById(userId, task.id).runsHere || task.executor !== 'desktop') {
        return { ok: false, reason: 'This task is now running elsewhere.', code: 'not_here' }
      }
      const settingsUserId = getSettingsScopeUserId()
      if (!visibleChat(userId, row.chatId) ||
        !agentService.findAgent(settingsUserId, userId, row.agentId)) {
        return { ok: false, reason: 'The conversation or its agent is no longer available.', code: 'not_here' }
      }
      const content = resolution.answers.map((answers) => answers.join(', ')).join('\n')
      // **A task a dispatcher queue owns is answered as a dispatched run.**
      // The answer is stored on the ask, which stays open and listed, and the
      // queue sends it as a flight: with a runner slot, once the agent has
      // room in its queue's count, in any mode and while paused (the answer is the
      // user's explicit act, like Run next). Its turn then ends by the report
      // rule. A message typed in the chat still goes at once, and supersedes it.
      // Not for an agent that can no longer work a queue (disabled, its folder
      // gone): nothing would ever send it, so it goes to the chat at once.
      if (task.dispatchAgentId && await isDispatchableAgent(userId, task.dispatchAgentId)) {
        if (!taskInputRequestRepo.queueAnswer(requestId, content)) {
          return { ok: false, reason: 'An answer to this question is already waiting to be sent.', code: 'already_answered' }
        }
        logger.info('an answer waits for its task’s queue', { requestId, taskId: row.taskId, agentId: task.dispatchAgentId })
        wakeDispatcher()
        return { ok: true, queued: true }
      }
      // Check the active owner before consuming the ask. A simultaneous typed
      // answer or another card must not launch a second turn in this chat.
      if (runExecutionService.isRunning(row.chatId)) {
        return { ok: false, reason: 'This conversation is still finishing its turn. Try again shortly.', code: 'unavailable' }
      }
      try {
        const handle = this.startNextMessageTurn({ profileUserId: userId, settingsUserId }, row, content)
        await handle.accepted
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : 'The answer could not be sent.', code: 'unavailable' }
      }
    }

    const validateDelivery = (): void => {
      const currentTask = taskService.getById(userId, row.taskId)
      if (!currentTask.runsHere || currentTask.executor !== 'desktop' ||
        !['blocked', 'in_progress'].includes(currentTask.status)) throw new Error('This task is no longer running here.')
      taskInputRequestRepo.assertReplyCurrent(userId, row)
    }
    const outcome = await deliverAnswerWithCommit(userId, requestId, resolution, (effective) => {
      // Strict here: a remote acceptance must not release its park if the
      // durable answer or aggregate task write fails.
      validateDelivery()
      taskInputRequestRepo.commitReply(userId, row, settledStatus(effective), effective, (taskId) => {
        taskService.applyRunState(userId, taskId, taskInputRequestRepo.listOpenForTask(taskId).length ? 'needs_input' : 'working')
      })
    }, validateDelivery)
    if (!outcome.ok) {
      // The address is gone — the app restarted under it, the turn was
      // cancelled, the park timed out. The row says so, so the entry stops
      // offering a button whose only outcome is this same message.
      if (outcome.code === 'no_longer_waiting' && !pendingRequests.registration(requestId)) {
        taskInputRequestRepo.settle(requestId, 'expired', null, { chatId: row.chatId, rootRunId: row.rootRunId ?? undefined, invocationId: row.invocationId ?? undefined, createdAt: row.createdAt })
        markAfterAskChange(userId, row.taskId)
      }
      return outcome
    }

    logger.info('an ask was answered from the inbox', {
      requestId,
      taskId: row.taskId,
      kind: resolution.kind
    })
    return outcome
  }
}
