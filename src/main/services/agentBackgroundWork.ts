import { acpDriver } from '../agents/drivers'
import { AGENT_PROCESS_KINDS } from '../../shared/sessionActivity'
import { AGENT_SESSIONS_CHANGED_CHANNEL } from '../../shared/agentSessions'
import { isDevelopmentAgent } from '../../shared/developmentSession'
import { publishEvent } from '../host/events'
import { agentService } from './agentService'
import { isChatConductor } from './chatConductorService'
import { activeRunsByChat, onRunClosed, onRunOpened } from './runExecutionState'
import { sessionActivityHub } from './sessionActivityHub'

/**
 * Whether the next message to an agent stops work it runs in the background:
 * its settings moved, so the message replaces the process that work runs in.
 * Hub core: the renderer only words it.
 */

/**
 * Work in any of the agent's chats that a replaced process takes with it. A
 * subagent of a turn still running is left out: usually the turn waits for it,
 * and the process is only replaced once that turn has ended.
 */
export function hasBackgroundWork(agentId: string): boolean {
  return sessionActivityHub.runningOf(agentId, AGENT_PROCESS_KINDS)
    .some(({ chatId, kind }) => kind !== 'subagent' || !activeRunsByChat.has(chatId))
}

/**
 * `chatId`: the open chat the message would go to, null on the new-chat screen.
 * False while a turn runs in it, which usually takes the message itself.
 */
export async function nextMessageStopsWork(scope: { profileUserId: string; settingsUserId: string }, agentId: string, chatId: string | null): Promise<boolean> {
  if (chatId !== null && activeRunsByChat.has(chatId)) return false
  if (!hasBackgroundWork(agentId)) return false
  const found = agentService.findAgent(scope.settingsUserId, scope.profileUserId, agentId)
  // Only a folder or vault runtime answers yes (`nextTurnRestarts`); chat runtimes and build sessions are the desktop's own.
  if (!found || isChatConductor(found.row) || isDevelopmentAgent(found.row)) return false
  // Read again after it: the work may have ended, or the chat's turn opened, meanwhile.
  return await acpDriver.nextTurnRestarts(found.userId, found.row) && hasBackgroundWork(agentId) && !(chatId !== null && activeRunsByChat.has(chatId))
}

/** Tells the windows when an agent starts or stops having such work, not on its progress. Returns the unsubscribe. */
export function installBackgroundWorkWatch(): () => void {
  const working = new Set<string>()
  const look = (chatId: string): void => {
    const agents = new Set([...working, ...sessionActivityHub.snapshot(chatId).items.map((item) => item.agentId)])
    let flipped = false
    for (const agentId of agents) {
      const now = hasBackgroundWork(agentId)
      if (now === working.has(agentId)) continue
      if (now) working.add(agentId)
      else working.delete(agentId)
      flipped = true
    }
    if (flipped) publishEvent(AGENT_SESSIONS_CHANGED_CHANNEL, { chatId })
  }
  // A turn opening or closing decides whether its chat's subagents count.
  const off = [sessionActivityHub.onChange(look), onRunOpened(look), onRunClosed(look)]
  return () => { for (const stop of off) stop() }
}
