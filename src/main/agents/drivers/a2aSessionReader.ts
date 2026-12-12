/**
 * Read (and cancel) the core task a chat's A2A session is bound to, outside a
 * send: the collector of the agent's answer to a `[Cinna]` row core posted
 * after a message draft was decided (`services/messages/draftFollowUp.ts`).
 *
 * The same resolution as relaunch recovery (`a2aTurnRecoverer.ts`): the
 * agent's row, its endpoint and token (injected — the production functions
 * name Electron), the chat's task id. Each poll builds its client with the
 * token resolved again after a refusal (`renewClient`).
 */
import type { A2AClient } from '@a2a-js/sdk/client'
import { A2aHttpError, createA2AClient } from '../a2a-client'
import { agentSessionRepo } from '../../db/agents'
import { agentService } from '../../services/agentService'
import { authRejectionStatus } from './a2aErrors'
import type { A2aRecovererDeps } from './a2aTurnRecoverer'
import type { TaskGetter } from '../a2aTaskCollect'

/** How long a cancel waits for its client and `tasks/cancel`. */
const CANCEL_TIMEOUT_MS = 30_000

/** A chat's core task, ready to read: a getter whose client is built on first use, and its task id. */
export interface A2aSessionTask {
  taskId: string
  client: TaskGetter
  /** Forget the client, so the next read resolves the token again (after a refusal). */
  renewClient(): void
  /** `tasks/cancel`, best effort: never rejects. */
  cancel(): Promise<void>
}

export type A2aSessionReader = (
  scope: { profileUserId: string; settingsUserId: string },
  chatId: string,
  agentId: string,
  signal: AbortSignal
) => A2aSessionTask | null

export function createA2aSessionReader(deps: Pick<A2aRecovererDeps, 'resolveEndpoint' | 'resolveAccessToken' | 'isReauthRequired'>): A2aSessionReader {
  return (scope, chatId, agentId, signal) => {
    const located = agentService.findAgent(scope.settingsUserId, scope.profileUserId, agentId)
    if (!located || !located.row.cardUrl) return null
    const taskId = agentSessionRepo.getByChatAndAgent(chatId, agentId)?.taskId
    if (!taskId) return null
    const { row: agent, userId: ownerId } = located
    const cardUrl = agent.cardUrl!
    let client: A2AClient | null = null
    const build = async (bound: AbortSignal): Promise<A2AClient> => {
      try {
        const endpoint = await deps.resolveEndpoint(ownerId, agent)
        if (!endpoint) throw new Error('The agent has no endpoint.')
        return await createA2AClient(endpoint, cardUrl, await deps.resolveAccessToken(ownerId, agent), bound)
      } catch (err) {
        // A token that cannot be had reads as a refusal (`collectTask` asks once more, then stops).
        if (deps.isReauthRequired(err) || authRejectionStatus(err) !== undefined) throw new A2aHttpError(401, 'Unauthorized', cardUrl)
        throw err
      }
    }
    /** Polls go through a client bound to the run's signal, so Stop ends a hung read. */
    const connect = async (): Promise<A2AClient> => (client ??= await build(signal))
    return {
      taskId,
      client: { getTask: async (params) => (await connect()).getTask(params) },
      renewClient: () => { client = null },
      async cancel() {
        try {
          // Its own bound: the run's signal is already aborted after a Stop.
          await (await build(AbortSignal.timeout(CANCEL_TIMEOUT_MS))).cancelTask({ id: taskId })
        } catch {
          // Best effort: the run ends either way.
        }
      }
    }
  }
}
