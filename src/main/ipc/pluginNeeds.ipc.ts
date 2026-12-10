import { userActivation } from '../auth/activation'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { createLogger } from '../logger/logger'
import { marketplacePluginService } from '../services/marketplacePluginService'
import { pluginNeedsService } from '../services/pluginNeeds/pluginNeedsService'
import type { PluginActionResult } from '../../shared/addons/plugins'
import type { PluginNeedsDto, PluginNeedsResult, RepoPreview } from '../../shared/pluginNeeds'
import { ipcHandle } from './_wrap'

const logger = createLogger('plugin-needs')
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

async function outcome<T>(fn: () => Promise<T>, fallback: string): Promise<PluginNeedsResult<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    logger.warn(fallback, { error: error instanceof Error ? error.message : String(error) })
    return { ok: false, error: fallback }
  }
}

/**
 * What a folder agent's plugins need besides credentials (`src/shared/pluginNeeds.ts`). Thin:
 * activation gate, scope, delegate. Folder agents live in the settings scope; the GitHub
 * sign-in asked is the active profile's, which main resolves itself.
 */
export function registerPluginNeedsHandlers(): void {
  ipcHandle('plugin-needs:list', (_event, agentId: unknown): Promise<PluginNeedsResult<PluginNeedsDto[]>> => {
    userActivation.requireActivated()
    return outcome(() => pluginNeedsService.forAgent(getSettingsScopeUserId(), str(agentId)), 'What the plugins need could not be read.')
  })

  ipcHandle('plugin-needs:preview', (_event, repos: unknown): Promise<PluginNeedsResult<RepoPreview[]>> => {
    userActivation.requireActivated()
    return outcome(() => pluginNeedsService.previewRepos(getProfileScopeUserId(), repos), 'The repositories could not be checked.')
  })

  ipcHandle('plugin-needs:set-repository', async (_event, agentId: unknown, plugin: unknown, role: unknown, url: unknown): Promise<PluginActionResult> => {
    userActivation.requireActivated()
    if (url !== null && typeof url !== 'string') return { ok: false, code: 'unsupported', message: 'Choose a repository on GitHub.' }
    return marketplacePluginService.setRepository(getSettingsScopeUserId(), str(agentId), str(plugin), str(role), url)
  })
}
