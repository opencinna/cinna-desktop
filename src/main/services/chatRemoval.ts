import { taskRunnerBridge } from './taskRunnerBridge'
import { chatConductorService } from './chatConductorService'
import { taskRunnersByChat } from './taskRunnerState'
import { activeRunsByChat } from './runExecutionState'
import { sessionActivityHub } from './sessionActivityHub'
import { sessionTelemetryService } from '../agents/telemetry/sessionTelemetryService'
import { liveSessionsService } from './liveSessionsService'
import { forgetChatSessions } from './chatSessionRelease'
import { userCommandService } from './userCommands'

/**
 * The turn or autonomous runner currently working in a chat, if any. A chat
 * with one must not be deleted: the turn would keep writing into rows that are
 * gone. Shared by every path that removes a chat — `chatService.delete`, and
 * the job-run deletes (`jobService.deleteRun`, `taskService.removeWithJobRun`)
 * that hard-delete a run's chat.
 *
 * Lives here rather than in `chatService` so the task and job services can use
 * it without importing chatService's agent and routing graph.
 */
export function activeChatRunId(chatId: string): string | null {
  const runner = taskRunnersByChat.get(chatId)
  return activeRunsByChat.get(chatId)?.id ?? (runner?.working ? runner.id : null)
}

/**
 * Everything held in memory for a chat, released once its row is hard-deleted:
 * a waiting script's gates, the chat's agent sessions, the commands run from it, activity and telemetry, and its
 * conductor runtime. Call after the delete has committed, never before.
 */
export function chatHardDeleted(userId: string, chatId: string, ownerUserId = userId): void {
  // Tasks and runners belong to the profile; the conductor row to the chat's
  // owner, which is the default profile for a chat shared across profiles.
  taskRunnerBridge.chatRemoved(userId, chatId)
  forgetChatSessions(chatId)
  // Commands the user ran from the chat are killed and their logs deleted.
  userCommandService.chatRemoved(chatId)
  sessionActivityHub.clear(chatId)
  sessionTelemetryService.forget(chatId)
  liveSessionsService.forget(chatId)
  chatConductorService.remove(ownerUserId, chatId)
}
