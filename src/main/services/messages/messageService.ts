import { getProfileScopeUserId } from '../../auth/scope'
import { discoverCinnaEndpoints } from '../../auth/cinna-oauth'
import { userRepo } from '../../db/users'
import { messageSupportRepo } from '../../db/userMessages'
import { publishEvent } from '../../host/events'
import { CinnaApiError } from '../../errors'
import { cinnaSend } from '../cinna-http'
import { installTaskRunnerHooks } from '../taskRunnerBridge'
import type { MessageSearchOutcome } from '../../../shared/messages'
import { createMessagesSupport } from './messagesSupport'
import { createMessageApprovals, messageApprovalInboxHook } from './messageApprovals'
import { USER_SEARCH_PATH, peopleOf } from './messageSend'
import { installMessagesPromptGate } from './messagesPromptGate'

const supportListeners = new Set<(profileId: string) => void>()

/** Main's support answer for a profile changed (part B's sync follows it). Returns the unsubscribe. */
export function onMessagesSupportChanged(listener: (profileId: string) => void): () => void {
  supportListeners.add(listener)
  return () => supportListeners.delete(listener)
}

/**
 * The production wiring of user messages, part A: the support answer for the
 * active profile's Cinna account, the pending approvals of `messages_send`,
 * core's user search, and the agent tool for a folder agent's own session.
 * Core service: no Electron; the token only goes to the profile's own API.
 */
export const messagesSupport = createMessagesSupport({
  profileId: getProfileScopeUserId,
  account: (profileId) => {
    const user = userRepo.get(profileId)
    if (!user || user.type !== 'cinna_user' || !user.cinnaServerUrl) return null
    const tokens = userRepo.getCinnaTokenState(profileId)
    return { serverUrl: user.cinnaServerUrl.replace(/\/$/, ''), signedIn: Boolean(tokens?.accessTokenEnc || tokens?.refreshTokenEnc) }
  },
  discover: (serverUrl) => discoverCinnaEndpoints(serverUrl),
  publishEvent: (channel, payload) => {
    publishEvent(channel, payload, 'all')
    const profileId = (payload as { profileId?: unknown } | null)?.profileId
    if (typeof profileId !== 'string') return
    for (const listener of supportListeners) {
      try {
        listener(profileId)
      } catch {
        // A listener's failure is its own; the answer was published.
      }
    }
  },
  memory: messageSupportRepo
})

/** Pending sends of agents' `messages_send` calls, and the Inbox's way back to them. */
export const messageApprovals = createMessageApprovals({
  publishEvent: (channel, payload) => publishEvent(channel, payload, 'all')
})
installTaskRunnerHooks(messageApprovalInboxHook(messageApprovals), 'messages')

// The prompt's `messages_send` line follows the same answer that offers the tool.
installMessagesPromptGate(() => messagesSupport.supportedNow().supported)

/** Core's user search for `profileUserId`: people other than the caller, by name or email. Never throws. */
export async function searchMessageRecipients(profileUserId: string, query: unknown): Promise<MessageSearchOutcome> {
  const q = typeof query === 'string' ? query.trim() : ''
  if (q.length < 2) return { ok: true, people: [] }
  if (q.length > 200) return { ok: false, message: 'Search for a shorter name or email.' }
  try {
    const answer = await cinnaSend(profileUserId, `${USER_SEARCH_PATH}?q=${encodeURIComponent(q)}&limit=10`, { method: 'GET' })
    const people = answer.ok ? peopleOf(answer.body) : null
    if (people) return { ok: true, people }
    return { ok: false, message: `Cinna didn’t answer the search (HTTP ${answer.status}).` }
  } catch (error) {
    if (error instanceof CinnaApiError && error.code === 'reauth_required') return { ok: false, message: 'Sign in to Cinna again to search.' }
    return { ok: false, message: 'Couldn’t reach Cinna to search.' }
  }
}
