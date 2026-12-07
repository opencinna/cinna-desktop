import { jobRunsRepo } from '../db/jobs'
import { delegationRepo } from '../db/delegations'
import { handoverRepo } from '../db/handovers'
import { taskRepo } from '../db/tasks'
import { isHandoverSettled } from '../../shared/handovers'
import { createLogger } from '../logger/logger'

const logger = createLogger('chat-owned-work')

/**
 * Whether stopping this chat's turn would settle work someone else waits on: a
 * job run, a delegation, a file handover or a task the agent's queue started.
 * Each reads a `canceled` ending as the work being stopped, and the next turn
 * in the chat does not undo that. An unreadable store counts as owned.
 */
export function stopSettlesOwnedWork(userId: string, chatId: string): boolean {
  try {
    const run = jobRunsRepo.getByLocalChatId(chatId)
    if (run && (run.status === 'running' || run.status === 'pending')) return true
    if (delegationRepo.listOpenForExecutorChat(userId, chatId).length) return true
    const task = taskRepo.getByChatId(userId, chatId)
    if (!task) return false
    if (task.dispatchAgentId) return true
    const handover = handoverRepo.byTaskId(userId, task.id)
    return !!handover && !isHandoverSettled(handover.state)
  } catch (error) {
    logger.warn('could not read what a chat’s turn belongs to', { chatId, error: String(error) })
    return true
  }
}
