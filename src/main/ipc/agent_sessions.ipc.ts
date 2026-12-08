import { userActivation } from '../auth/activation'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { chatLastRun, describeActiveSessions } from '../services/agentRunModels'
import { nextMessageStopsWork } from '../services/agentBackgroundWork'
import { ipcHandle } from './_wrap'
import type { AgentActiveSessionsResult, AgentBackgroundWorkResult, ChatLastRunResult } from '../../shared/agentSessions'

/**
 * `agentSessions:*` — which agents are already running a session, for the
 * warning a surface shows before it starts one more, what a chat last ran on,
 * and whether a message stops an agent's background work. An adapter: the profile
 * is resolved here, the answer is the service's, and "not yet" comes
 * back as data rather than a thrown error.
 */
export function registerAgentSessionHandlers(): void {
  ipcHandle('agentSessions:active', async (): Promise<AgentActiveSessionsResult> => {
    if (!userActivation.isActivated()) {
      return { ok: false, code: 'not_activated', message: 'Sign in to see which agents are running.' }
    }
    return { ok: true, sessions: await describeActiveSessions({ profileUserId: getProfileScopeUserId(), settingsUserId: getSettingsScopeUserId() }) }
  })
  ipcHandle('agentSessions:last-run', async (_event, chatId: unknown, agentId: unknown): Promise<ChatLastRunResult> => {
    if (!userActivation.isActivated()) {
      return { ok: false, code: 'not_activated', message: 'Sign in to see what this chat last ran on.' }
    }
    if (typeof chatId !== 'string' || typeof agentId !== 'string') return { ok: true, running: false, lastRun: null }
    return { ok: true, ...await chatLastRun({ profileUserId: getProfileScopeUserId(), settingsUserId: getSettingsScopeUserId() }, chatId, agentId) }
  })
  ipcHandle('agentSessions:background-work', async (_event, agentId: unknown, chatId: unknown): Promise<AgentBackgroundWorkResult> => {
    if (!userActivation.isActivated()) {
      return { ok: false, code: 'not_activated', message: 'Sign in to see what this agent is running.' }
    }
    if (typeof agentId !== 'string') return { ok: true, stops: false }
    const scope = { profileUserId: getProfileScopeUserId(), settingsUserId: getSettingsScopeUserId() }
    return { ok: true, stops: await nextMessageStopsWork(scope, agentId, typeof chatId === 'string' ? chatId : null) }
  })
}
