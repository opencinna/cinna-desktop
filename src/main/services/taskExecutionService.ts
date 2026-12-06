import { isAbsolute } from 'path'
import { taskService } from './taskService'
import { handingOffTasks, taskOperationKey } from './taskOperationState'
import { taskHandoffRepo } from '../db/taskHandoffs'
import { taskRepo } from '../db/tasks'
import { taskFileService } from './taskFileService'
import { chatRepo, type ChatRow } from '../db/chats'
import { visibleChat } from '../auth/chatScope'
import { messageRepo } from '../db/messages'
import { chatMcpRepo } from '../db/chatMcp'
import { taskInputRequestRepo } from '../db/taskInputRequests'
import { agentOverrideRepo } from '../db/agents'
import { agentService } from './agentService'
import { driverFor } from '../agents/drivers'
import { runExecutionService, type RunOutcome, type RunScope } from './runExecutionService'
import { inboxService } from './inboxService'
import { resolveTaskModelConfig, type TaskModelConfig } from './taskModelConfig'
import { getProfileScopeUserId } from '../auth/scope'
import { userActivation } from '../auth/activation'
import { canTransition } from '../../shared/taskStatus'
import { readinessBlocksTurn } from '../../shared/agentDrivers'
import { TaskError } from '../errors'
import type { DesktopTaskTarget, TaskAssignee, TaskDto, TaskStartInput, TaskStartResult } from '../../shared/tasks'
import type { MessageAttachment } from '../../shared/attachments'
import { fileService } from './fileService'
import { notesService } from './notesService'
import { pathGuard } from './pathGuard'
import { chatHardDeleted } from './chatRemoval'
import { createLogger } from '../logger/logger'
import { isVaultAgent, VaultAgentRefused } from '../vault/isVaultAgent'

const logger = createLogger('task')
const starting = new Set<string>()

export function taskContinuationPrompt(task: Pick<TaskDto, 'goal' | 'description' | 'handoffNote'>): string {
  const sections = ['Continue this task.', `Goal:\n${task.goal}`]
  if (task.description?.trim() && task.description.trim() !== task.goal.trim()) {
    sections.push(`Current description:\n${task.description}`)
  }
  if (task.handoffNote?.trim()) sections.push(`Handoff note:\n${task.handoffNote}`)
  return sections.join('\n\n')
}

/**
 * The first turn's text: the task prompt, then what the user wrote in the task
 * page's composer, so the message comes after the goal and the handoff note.
 */
export function taskStartContent(task: Pick<TaskDto, 'goal' | 'description' | 'handoffNote'>, message?: string): string {
  const prompt = taskContinuationPrompt(task)
  return message?.trim() ? `${prompt}\n\n${message}` : prompt
}

/**
 * The composer's files and notes, ingested into the start's chat (local files
 * need it to exist). Paths go through the allowlist as `files:ingest-paths`
 * does, notes as `note:attach-as-files` does; a path the user never surfaced,
 * or a file that did not come through, refuses the start rather than starting
 * it without what the user attached. Both go under the scope main resolved
 * for the target (`scope`), never one the renderer names. Everything ingested
 * is pushed to `out` as it lands, so a refusal part-way can remove it.
 */
async function ingestStartAttachments(
  userId: string, chatId: string, input: TaskStartInput, scope: 'cinna' | 'local', out: MessageAttachment[]
): Promise<MessageAttachment[]> {
  const files = input.files
  if (files && files.paths.length > 0) {
    const absolute = files.paths.filter((path) => isAbsolute(path))
    const { allowed } = pathGuard.filterAllowed(absolute)
    if (allowed.length !== files.paths.length) {
      throw new TaskError('invalid_input', 'A file you attached is no longer available. Attach it again.')
    }
    const ingested = await fileService.ingest({ userId, scope, chatId, filePaths: allowed })
    out.push(...ingested)
    if (ingested.length !== allowed.length) {
      throw new TaskError('invalid_input', 'Not every file you attached could be added. Try again.')
    }
  }
  if (input.noteIds && input.noteIds.length > 0) {
    const notes = await notesService.materializeAsAttachments(userId, {
      chatId, scope, noteIds: input.noteIds
    })
    out.push(...notes)
    if (notes.length !== input.noteIds.length) {
      throw new TaskError('invalid_input', 'Not every note you attached could be added. Try again.')
    }
  }
  return out
}

/**
 * Options no IPC payload carries — a caller *inside* main handing over state it
 * created for this very start.
 *
 * Deliberately not on `DesktopTaskTarget` and not on the `task:start` payload:
 * a renderer that could name a chat to reuse could point a task at somebody
 * else's conversation, and every guard below would then be checking the wrong
 * thing.
 */
export interface TaskStartOptions {
  /**
   * A chat created ahead of the start and not yet used — today, the chat a
   * handover gate had to create so its Inbox row could have a `chat_id`
   * (`handoverService`). It is adopted instead of creating a second one, so a
   * gate that was answered Run does not leave an empty chat behind.
   *
   * Verified below before it is touched: owned by this profile, bound to the
   * same agent by `direct` routing, no messages, not running, and the task
   * still has no chat of its own.
   */
  reuseChatId?: string
  /**
   * Continue a task that already has a conversation in that conversation —
   * the task dispatcher's path for a Ready task that ran before. The chat must
   * still be visible, bound to the same agent by `direct` routing, and idle;
   * a deleted chat is replaced by a new one as for any start. Never with
   * {@link reuseChatId}.
   */
  continueInChat?: boolean
  /**
   * Told the run's chat and id once the run is accepted, inside acceptance —
   * before any event of the turn, so before its end. The task dispatcher marks
   * its own run with it (`tasks/dispatchedTurns.ts`). Local bookkeeping only:
   * it runs in the message transaction.
   */
  onRunAccepted?: (run: { chatId: string; runId: string }) => void
  /**
   * `user` when the user started this run themselves: the task page's Start
   * (`task:start`) or Run next on the agent's queue. Recorded on the task as
   * `started_by_user` when the run is accepted, so its turns may raise a
   * desktop notification; any other start — the queue's own, a delegation, a
   * handover — clears it. Turns that continue the run (an Inbox answer, a
   * follow-up) do not come through here and leave it as it is.
   */
  startedBy?: 'user'
}

/** The task's own conversation, when it may take the continuation turn; null when it is gone. */
function ownChat(scope: RunScope, task: TaskDto, agentId: string | null): ChatRow | null {
  if (!task.chatId) return null
  const chat = visibleChat(scope.profileUserId, task.chatId)
  if (!chat || chat.deletedAt) return null
  if (chat.router !== 'direct' || chat.agentId !== agentId) {
    throw new TaskError('invalid_input', 'This task’s conversation belongs to another agent.')
  }
  if (runExecutionService.isRunning(chat.id)) {
    throw new TaskError('invalid_input', 'This task already has a turn running. Stop it before starting another.')
  }
  return chat
}

/**
 * Take over a chat somebody else created for this start, or refuse.
 *
 * Every condition is one the caller could otherwise get wrong in a way the
 * user would see: a chat with messages would replay a stranger's conversation
 * as this task's first turn; a chat bound to a different agent would send the
 * prompt to the wrong engine; a running one would collide with a live turn; and
 * a task that already has a chat does not need a second.
 */
function adoptChat(scope: RunScope, task: TaskDto, agentId: string | null, chatId: string): ChatRow {
  const refuse = (reason: string): never => {
    throw new TaskError('invalid_input', reason)
  }
  if (task.chatId) refuse('This task already has a conversation. Continue it there.')
  const chat = visibleChat(scope.profileUserId, chatId)
  if (!chat || chat.deletedAt) return refuse('That conversation is no longer available.')
  if (chat.router !== 'direct' || chat.agentId !== agentId) {
    refuse('That conversation belongs to another agent.')
  }
  if (messageRepo.lastId(chatId) !== null) refuse('That conversation has already been used.')
  if (runExecutionService.isRunning(chatId)) {
    refuse('That conversation already has a turn running.')
  }
  return chat
}

/**
 * What a start hands back **inside main**: the IPC result plus the turn's own
 * outcome.
 *
 * `completed` never crosses the bridge — a Promise is not structured-cloneable,
 * and `task:start` strips it for exactly that reason. It exists for a caller
 * that has to know how the turn ended without polling: a file handover whose
 * executor may finish without ever writing `report.md`
 * (`handoverService`, `drafts/file_handovers` §3.6).
 */
export interface DesktopTaskStart extends TaskStartResult {
  completed: Promise<RunOutcome>
}

/** Start the first local conversation after a task is brought to this device. */
export const taskExecutionService = {
  /**
   * `input`: the task page composer's message and attachments, already
   * validated (`parseTaskStartInput`); attachments are ingested into the
   * start's chat before its turn, and a refusal there deletes a chat this
   * call created, as any refused start does.
   */
  async start(scope: RunScope, taskId: string, target: DesktopTaskTarget, options: TaskStartOptions = {}, input: TaskStartInput = {}): Promise<DesktopTaskStart> {
    if (!target || (target.kind !== 'model' && target.kind !== 'agent') ||
      (target.kind === 'agent' && (typeof target.agentId !== 'string' || !target.agentId.trim())) ||
      (target.kind === 'model' && target.modeId !== undefined && typeof target.modeId !== 'string')) {
      throw new TaskError('invalid_input', 'Choose an agent or the model to continue this task.')
    }
    const key = JSON.stringify([scope.profileUserId, taskId])
    if (starting.has(key)) throw new TaskError('invalid_input', 'This task is already starting.')
    starting.add(key)
    let createdChatId: string | null = null
    let accepted = false
    const ingestedAttachments: MessageAttachment[] = []
    // Where the start's files and notes are stored, as the new-chat composer
    // resolves it: the model's own chat and a local-attachment agent read the
    // local store, every other agent the Cinna upload. Main's decision alone.
    let attachmentScope: 'cinna' | 'local' = 'local'
    // `acceptingChatId`: inside acceptance the run being accepted is already
    // registered on its chat, so that chat counts as running. Only another
    // running turn refuses the start.
    const assertTask = (acceptingChatId?: string): TaskDto => {
      if (handingOffTasks.has(taskOperationKey(scope.profileUserId, taskId)) || taskHandoffRepo.unresolved(scope.profileUserId, taskId)) {
        throw new TaskError('handoff_uncertain', 'Resolve this task’s remote handoff before starting it here.')
      }
      userActivation.requireActivated()
      if (getProfileScopeUserId() !== scope.profileUserId) {
        throw new TaskError('invalid_input', 'The active profile changed. Start this task from its profile.')
      }
      const task = taskService.getById(scope.profileUserId, taskId)
      if (task.executor !== 'desktop' || !task.runsHere) {
        throw new TaskError('running_elsewhere', 'Take over this task before starting it here.')
      }
      if (!canTransition(task.status, 'in_progress')) {
        throw new TaskError('invalid_transition', `A ${task.status} task cannot be started.`)
      }
      if (task.fromOutside) throw new TaskError('outside_content', 'This task’s file changed outside Cinna. Approve it in the Inbox to run it.')
      if (task.router === 'script' || task.script != null) throw new TaskError('invalid_input', 'This task needs its script runner.')
      if (task.chatId && task.chatId !== acceptingChatId && runExecutionService.isRunning(task.chatId)) {
        throw new TaskError('invalid_input', 'This task already has a turn running. Stop it before starting another.')
      }
      if (!options.continueInChat && task.chatId && visibleChat(scope.profileUserId, task.chatId)?.deletedAt === null) {
        throw new TaskError('invalid_input', 'This task already has a conversation. Continue it there.')
      }
      if (taskInputRequestRepo.listOpen(scope.profileUserId).some(({ row }) => row.taskId === taskId)) {
        throw new TaskError('invalid_input', 'Answer this task’s pending question in the Inbox first.')
      }
      return task
    }
    try {
      assertTask()
      let model: TaskModelConfig | null = null
      let assignee: TaskAssignee
      let assertAgentCurrent = (): void => {}
      if (target.kind === 'agent') {
        // An agent in a vault takes no tasks: its chat would be on this computer (D6).
        if (isVaultAgent(target.agentId)) throw new TaskError('invalid_input', new VaultAgentRefused('A task').message)
        const readAgent = () => {
          const located = agentService.findAgent(scope.settingsUserId, scope.profileUserId, target.agentId)
          const override = agentOverrideRepo.get(scope.profileUserId, target.agentId)
          return located && { ...located, row: { ...located.row, enabled: override?.enabled ?? located.row.enabled } }
        }
        const located = readAgent()
        if (!located || !located.row.enabled) throw new TaskError('invalid_input', 'That agent is unavailable. Choose another agent.')
        const fingerprint = JSON.stringify(located)
        assertAgentCurrent = () => {
          const current = readAgent()
          if (JSON.stringify(current) !== fingerprint) {
            throw new TaskError('invalid_input', 'The agent configuration changed while starting. Try again.')
          }
        }
        const driver = driverFor(located.row)
        const readiness = await driver.readiness(located.userId, located.row)
        if (readiness && readinessBlocksTurn(readiness, driver.capabilities(located.row))) {
          throw new TaskError('invalid_input', readiness.reason ?? 'This agent is not ready. Check its configuration.')
        }
        assignee = { kind: 'agent', agentId: located.row.id, name: located.row.name }
        attachmentScope = driver.capabilities(located.row).attachments === 'local' ? 'local' : 'cinna'
      } else {
        model = await resolveTaskModelConfig(scope, target.modeId)
        assignee = { kind: 'model', agentId: null, name: null }
      }
      const task = assertTask()
      assertAgentCurrent()
      model?.assertCurrent()
      if (options.reuseChatId && options.continueInChat) {
        throw new TaskError('invalid_input', 'A start either adopts a new chat or continues the task’s own.')
      }
      const reused = options.reuseChatId ? adoptChat(scope, task, assignee.agentId, options.reuseChatId)
        : options.continueInChat ? ownChat(scope, task, assignee.agentId) : null
      const chat = reused ?? chatRepo.create(scope.profileUserId, {
        title: task.title, router: 'direct', agentId: assignee.agentId,
        modeId: model?.modeId, providerId: model?.providerId, modelId: model?.modelId, origin: 'task'
      })
      // Only a chat *this* call created is deleted when the start is refused.
      // A reused one belongs to whoever handed it over, and it is that caller's
      // job to clean it up — deleting it here would take the gate's chat away
      // from a row that may still be settling.
      createdChatId = reused ? null : chat.id
      if (model) chatMcpRepo.replaceForChat(chat.id, model.mcpIds)
      await ingestStartAttachments(scope.profileUserId, chat.id, input, attachmentScope, ingestedAttachments)
      const attachments = ingestedAttachments
      const handle = runExecutionService.start(scope,
        { chatId: chat.id, content: taskStartContent(task, input.message),
          ...(attachments.length > 0 ? { attachments } : {}) }, {
          preserveOnRefusal: true,
          // Only the person's own Start has someone watching; a queue's, a delegation's or a handover's start has not.
          unattended: options.startedBy !== 'user',
          observe: (ctx, event) => inboxService.recordRunEvent(ctx, event),
          onAccepted: (ctx) => {
            assertTask(chat.id)
            assertAgentCurrent()
            model?.assertCurrent()
            taskService.beginDesktopChat(scope.profileUserId, taskId, chat.id, assignee)
            taskRepo.setStartedByUser(scope.profileUserId, taskId, options.startedBy === 'user')
            if (ctx.turnId) options.onRunAccepted?.({ chatId: chat.id, runId: ctx.turnId })
          }
        })
      await handle.accepted
      accepted = true
      const current = taskService.getById(scope.profileUserId, taskId)
      taskFileService.exportHandoff(current)
      return { task: current, chatId: chat.id, runId: handle.id, completed: handle.completed }
    } catch (error) {
      if (!accepted) {
        // A refused start leaves nothing it ingested behind, in a created chat or a reused one.
        for (const attachment of ingestedAttachments) {
          await fileService.remove({
            userId: scope.profileUserId, attachmentId: attachment.id, source: attachment.source ?? attachmentScope
          }).catch((cause) => logger.warn('start attachment could not be removed', {
            attachmentId: attachment.id, error: cause instanceof Error ? cause.message : String(cause)
          }))
        }
        if (createdChatId) {
          if (chatRepo.permanentDelete(scope.profileUserId, createdChatId)) chatHardDeleted(scope.profileUserId, createdChatId)
        }
      }
      throw error
    } finally {
      starting.delete(key)
    }
  }
}
