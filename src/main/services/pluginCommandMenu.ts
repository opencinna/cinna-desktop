/**
 * The composer's `/` list entries for a folder agent's pinned plugins'
 * commands: `/<plugin>:<command>`, grouped by plugin, with each command's
 * argument hint for the composer's command form.
 *
 * The same set the engines get (`kitAgentPluginCommands` → OpenCode's config,
 * Cinna's expansion on OpenCode/Codex/Antigravity, Claude's wrapper plugin):
 * only plugins on this computer (`cachedPlugins`), minus those the agent turned
 * off here (`pluginsOffFor`). A command listed here is one a send will run.
 */
import type { CliCommand } from '../../shared/cliCommands'
import { pluginsOffFor } from '../db/agentAddonOff'
import { createLogger } from '../logger/logger'
import { cachedPlugins, type CachedPlugin } from './pluginSkills'
import { pluginTitleOf, readPluginCommand } from './pluginTree'
import { localAgentService } from './localAgents/localAgentService'
import { isVaultAgent } from '../vault/isVaultAgent'

const logger = createLogger('plugin-command-menu')

const DESC_MAX = 140

function oneLine(text: string): string {
  const head = text.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return head.length <= DESC_MAX ? head : head.slice(0, DESC_MAX - 1).trimEnd() + '…'
}

/** The plugins' commands as `/` list entries, in pin order, each plugin's sorted by name. Pure over its input. */
export function pluginCommandEntries(plugins: readonly CachedPlugin[]): CliCommand[] {
  const out: CliCommand[] = []
  for (const plugin of plugins) {
    if (!plugin.dir || !plugin.tree) continue
    const title = pluginTitleOf(plugin.dir) ?? plugin.pin.name
    const commands = [...plugin.tree.commands].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const command of commands) {
      const read = readPluginCommand(command.path)
      if (!read) continue
      const slug = `${plugin.pin.name}:${command.name}`
      out.push({
        slug,
        name: command.name,
        description: read.description ? oneLine(read.description) : '',
        command: `/${slug}`,
        plugin: { name: plugin.pin.name, title, argumentHint: read.argumentHint, args: read.args }
      })
    }
  }
  return out
}

/**
 * A folder agent's plugin commands for the `/` list. [] for anything that is
 * not a kit agent with pins (a bare agent has no `skills` on its DTO) and on
 * any read failure — this backs a popup, never an error. The caller has
 * already decided the agent takes catalog commands
 * (`capabilitiesFor(...).commands === 'catalog'`, which a custom launcher is
 * not) and is not the development agent.
 */
export function listPluginCommandEntries(userId: string, agentId: string): CliCommand[] {
  // A vault agent's folder is inside its vault: `get` refuses it, and no engine is handed its plugins from here.
  if (isVaultAgent(agentId)) return []
  try {
    const agent = localAgentService.get(userId, agentId)
    if (!agent.skills) return []
    return pluginCommandEntries(cachedPlugins(agent.manifest, pluginsOffFor(agent.id)))
  } catch (err) {
    logger.warn('plugin commands could not be listed', { agentId, error: String(err) })
    return []
  }
}
