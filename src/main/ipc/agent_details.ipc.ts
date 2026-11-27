import { userActivation } from '../auth/activation'
import { getProfileScopeUserId } from '../auth/scope'
import { agentDetailsService } from '../services/agentDetails/agentDetails'
import { agentDetailsFrameServer } from '../host/desktop/htmlPreview'
import { isAgentDetailsTheme, type AgentDetailsFrameResult, type AgentDetailsResult } from '../../shared/agentDetails'
import { ipcHandle } from './_wrap'

/**
 * Agent Details. Thin controllers over the core service: `get` returns the
 * renderer's view (never the HTML), `open-frame` registers the publisher's
 * HTML with the `det-` frame server for the profile that asked, in the
 * app's resolved theme (`light`|`dark`, C6), and
 * `release-frame` forgets the token. Targets are checked by the service;
 * failures are returned as data.
 */
export function registerAgentDetailsHandlers(): void {
  ipcHandle('agent-details:get', async (_event, target: unknown): Promise<AgentDetailsResult> => {
    userActivation.requireActivated()
    return agentDetailsService.get(target, { profileId: getProfileScopeUserId() })
  })

  ipcHandle('agent-details:open-frame', async (_event, target: unknown, theme: unknown): Promise<AgentDetailsFrameResult> => {
    userActivation.requireActivated()
    if (!isAgentDetailsTheme(theme)) return { ok: false, code: 'unavailable', message: 'Details could not be shown: unknown theme.' }
    // Read once: a profile switch during the call must not bind this page to the next profile.
    const profileUserId = getProfileScopeUserId()
    const html = await agentDetailsService.htmlFor(target, profileUserId)
    if (!html.ok) return html
    // A folder agent's own page never went through core's C4 rewrite: it gets the viewport tag here.
    const local = !!target && typeof target === 'object' && (target as { kind?: unknown }).kind === 'local'
    // C6: the page in the app's theme, after the viewport tag.
    const { token, url, colorScheme } = agentDetailsFrameServer.register(html.html, profileUserId, { addViewport: local, theme })
    return { ok: true, token, url, colorScheme }
  })

  ipcHandle('agent-details:release-frame', (_event, token: unknown): { success: true } => {
    agentDetailsFrameServer.release(token)
    return { success: true }
  })
}
