/**
 * What an agent's plugins need besides credentials, and where each need stands now: the MCP
 * servers and repositories their `.cinna-plugin/plugin.json` declares (kit contract 1.40.0).
 * Read from the plugins delivered on this computer (pinned, cached, not turned off); no
 * marketplace is asked. Never throws for what an agent is or holds.
 *
 * Core: no Electron.
 */
import { getProfileScopeUserId } from '../../auth/scope'
import { pluginsOffFor } from '../../db/agentAddonOff'
import { manifestPath, readManifest } from '../../kit/manifestIo'
import { createLogger } from '../../logger/logger'
import { mcpManager } from '../../mcp/manager'
import { isVaultAgent } from '../../vault/isVaultAgent'
import { changeability, locateKit } from '../catalogSkillService'
import { activeListing } from '../catalogSkillUpdates'
import { githubAuthService } from '../github/githubAuthService'
import { marketplacePluginService } from '../marketplacePluginService'
import { cachedPlugins } from '../pluginSkills'
import { pluginTitleOf } from '../pluginTree'
import { repositoriesOfPin, repositoryUrlOf } from './pin'
import { MAX_REPO_PREVIEWS, normalizeRepoUrl, repoUrlParts, type McpNeedStep, type PluginMcpNeed, type PluginMcpNeedDto, type PluginNeedsDto, type RepoPreview } from '../../../shared/pluginNeeds'
import type { PluginServerStatus } from '../../../shared/addons/plugins'

const logger = createLogger('plugin-needs')

export const PLUGIN_NEEDS_TEXT = {
  serverOff: 'Turned off in this plugin.',
  connectorOff: 'Turned off for this agent.',
  connectFailed: 'It could not connect.'
} as const

const STEPS: readonly McpNeedStep[] = ['oauth', 'bearer', 'env', 'enable']
const MAX_MESSAGE = 300

function mcpNeedOf(need: PluginMcpNeed, standing: { status: PluginServerStatus; connectorOff: boolean } | undefined): PluginMcpNeedDto {
  const base = { server: need.server, description: need.description }
  const status = standing?.status
  if (!standing || !status) return { ...base, state: 'ready' }
  const row = status.mcpProviderId ? { mcpProviderId: status.mcpProviderId } : {}
  if (status.disabled) return { ...base, state: 'blocked', message: PLUGIN_NEEDS_TEXT.serverOff }
  if (status.blocked) return { ...base, ...row, state: 'blocked', message: status.blocked }
  if (standing.connectorOff) return { ...base, ...row, state: 'blocked', message: PLUGIN_NEEDS_TEXT.connectorOff }
  const step = STEPS.find((known) => known === status.setup)
  if (step) return { ...base, ...row, state: 'needs_sign_in', step }
  const connection = status.mcpProviderId ? mcpManager.getConnection(status.mcpProviderId) : undefined
  if (connection?.status === 'error') return { ...base, ...row, state: 'error', message: (connection.error || PLUGIN_NEEDS_TEXT.connectFailed).slice(0, MAX_MESSAGE) }
  // Connecting or waiting for the person's authorization: not known to be ready yet, though nothing is asked either.
  if (status.mcpProviderId && (mcpManager.connecting(status.mcpProviderId) !== undefined || connection?.status === 'awaiting-auth')) return { ...base, ...row, state: 'ready', pending: true }
  return { ...base, ...row, state: 'ready' }
}

export const pluginNeedsService = {
  /**
   * The delivered plugins of a kit agent that declare repositories or MCP servers, in pin order.
   * Empty for a vault agent, a bare folder, an agent that is gone, and a pin not on this computer.
   * `userId`: the settings scope, where folder agents live; GitHub is asked for the active profile.
   */
  async forAgent(userId: string, agentId: string): Promise<PluginNeedsDto[]> {
    if (isVaultAgent(agentId)) return []
    const kit = locateKit(userId, agentId)
    if ('ok' in kit) return []
    const pluginsOff = pluginsOffFor(agentId)
    const plugins = cachedPlugins(readManifest(manifestPath(kit.dir)), pluginsOff)
      .filter((plugin) => plugin.tree !== null && plugin.tree.repositories.length + plugin.tree.mcp.length > 0)
    if (plugins.length === 0) return []
    const profile = getProfileScopeUserId()
    const roles = plugins.flatMap((plugin) => {
      const chosen = repositoriesOfPin(plugin.pin)
      return plugin.tree!.repositories.map((need) => ({ plugin, need, url: repositoryUrlOf(need, chosen) }))
    })
    const [access, states, standings] = await Promise.all([
      changeability(kit.dir, activeListing(profile)).catch((err) => {
        logger.warn('whether an agent may be changed could not be read', { agentId, error: err instanceof Error ? err.message : String(err) })
        return 'access_unknown' as const
      }),
      githubAuthService.repoStates(profile, roles.map(({ need, url }) => ({ url, access: need.access }))),
      marketplacePluginService.serverStandings(userId, agentId, plugins, pluginsOff)
    ])
    const repositories = roles.map(({ plugin, need, url }, index) => {
      const parts = repoUrlParts(url)
      return {
        plugin,
        dto: {
          role: need.role,
          declaredUrl: need.url,
          url,
          chosen: need.url === null,
          ownerHint: need.owner,
          owner: parts?.owner ?? null,
          name: parts?.name ?? null,
          access: need.access,
          description: need.description,
          ...states[index]
        }
      }
    })
    return plugins.map((plugin) => {
      const title = plugin.dir ? pluginTitleOf(plugin.dir) : null
      const servers = standings.get(plugin)
      return {
        plugin: plugin.pin.name,
        ...(title ? { title } : {}),
        entryUuid: plugin.pin.entry_uuid,
        canChoose: access === 'ok',
        ...(access === 'access_unknown' ? { chooseUnknown: true as const } : {}),
        mcp: plugin.tree!.mcp.map((need) => mcpNeedOf(need, servers?.get(need.server))),
        repositories: repositories.filter((item) => item.plugin === plugin).map((item) => item.dto)
      }
    })
  },

  /**
   * Where repositories a plugin would need stand for the profile, before it is added: `input` as a
   * renderer sent it, read defensively, at most {@link MAX_REPO_PREVIEWS}. Answers in order; an
   * entry that is no repository is `unknown`.
   */
  async previewRepos(profile: string, input: unknown): Promise<RepoPreview[]> {
    const asked = (Array.isArray(input) ? input : []).slice(0, MAX_REPO_PREVIEWS).map((raw: unknown) => {
      const entry = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
      const url = normalizeRepoUrl(entry.url)
      const access = entry.access === 'write' ? ('write' as const) : ('read' as const)
      return { bad: url === null && entry.url !== null, query: { url, access } }
    })
    const states = await githubAuthService.repoStates(profile, asked.map((item) => item.query))
    return asked.map((item, index): RepoPreview => (item.bad ? { state: 'unknown' } : states[index]))
  }
}
