/**
 * A folder agent's per-agent addon switches and the context-size estimate
 * beside them (`src/shared/addons/agentOff.ts`). The switch itself lives in
 * `agent_addon_off`, never in `cinna-agent.json`: a local, temporary choice
 * that works on a team agent shared to use only. What "off" does is the
 * owners' business — `agentMcpService.setOff` for a connector the user
 * attached, `marketplacePluginService.setAgentOff` for a pinned plugin —
 * this module checks the key and the agent and routes.
 *
 * Every answer is data: a thrown error's code does not survive IPC.
 *
 * Core: no Electron.
 */

import { agentMcpRepo } from '../db/agentMcp'
import { agentAddonOffRepo } from '../db/agentAddonOff'
import { mcpProviderRepo } from '../db/mcpProviders'
import { mcpManager } from '../mcp/manager'
import { createLogger } from '../logger/logger'
import { agentMcpService, takesAddons } from './agentMcpService'
import { marketplacePluginService } from './marketplacePluginService'
import { estimateAddon } from '../../shared/addons/contextEstimate'
import {
  mcpOffKey,
  parseAddonOffKey,
  pluginOffKey,
  type AddonContextEstimate,
  type AddonContextEstimateResult,
  type AgentAddonOffResult,
  type SetAgentAddonOffResult
} from '../../shared/addons/agentOff'

/** Only folder agents take addons; an empty id is none. */
const takesAddonsHere = (ownerId: string, agentId: string): boolean => agentId !== '' && takesAddons(ownerId, agentId)

const logger = createLogger('agent-addon-switches')

export const AGENT_ADDON_OFF_TEXT = {
  notFound: 'This agent does not have that addon.',
  invalidKey: 'No addon was named.',
  pluginConnector: 'This connector comes with a plugin — turn the plugin off instead.',
  failed: 'The addon could not be switched.'
} as const

/** The connectors the user attached to the agent (not a plugin's sync), oldest first. */
function userConnectors(ownerId: string, agentId: string): string[] {
  return agentMcpRepo.listProviderIds(ownerId, agentId).filter((id) => agentMcpRepo.attachedBy(agentId, id) !== 'plugin')
}

export const agentAddonSwitches = {
  /** The keys turned off for the agent; empty for anything but a folder agent here. */
  list(ownerId: string, agentId: string): AgentAddonOffResult {
    try {
      return { ok: true, off: takesAddonsHere(ownerId, agentId) ? agentAddonOffRepo.list(agentId) : [] }
    } catch (error) {
      logger.warn('the agent’s addon switches could not be read', { agentId, error: String(error) })
      return { ok: true, off: [] }
    }
  },

  /**
   * Turn one addon off for the agent, or back on. The key must name a plugin
   * the agent pins or a connector the user attached to it; a connector a
   * plugin's sync attached is switched with its plugin, so it is refused.
   */
  async set(ownerId: string, agentId: string, key: string, off: boolean): Promise<SetAgentAddonOffResult> {
    const parsed = parseAddonOffKey(key)
    if (!parsed) return { ok: false, code: 'invalid_key', message: AGENT_ADDON_OFF_TEXT.invalidKey }
    try {
      if (!takesAddonsHere(ownerId, agentId)) return { ok: false, code: 'not_found', message: AGENT_ADDON_OFF_TEXT.notFound }
      if (parsed.kind === 'mcp') {
        const id = parsed.id
        if (!agentMcpRepo.listProviderIds(ownerId, agentId).includes(id)) return { ok: false, code: 'not_found', message: AGENT_ADDON_OFF_TEXT.notFound }
        if (agentMcpRepo.attachedBy(agentId, id) === 'plugin') return { ok: false, code: 'unsupported', message: AGENT_ADDON_OFF_TEXT.pluginConnector }
        const { starting } = await agentMcpService.setOff(ownerId, agentId, id, off)
        return { ok: true, ...(starting.length > 0 ? { starting } : {}) }
      }
      const result = await marketplacePluginService.setAgentOff(ownerId, agentId, parsed.id, off)
      if (!result.ok) {
        const missing = result.code === 'not_found' || result.code === 'not_kit_agent'
        return { ok: false, code: missing ? 'not_found' : 'write_failed', message: missing ? AGENT_ADDON_OFF_TEXT.notFound : result.message }
      }
      return { ok: true, ...(result.starting.length > 0 ? { starting: result.starting } : {}) }
    } catch (error) {
      logger.warn('an addon could not be switched', { agentId, key, error: String(error) })
      return { ok: false, code: 'write_failed', message: AGENT_ADDON_OFF_TEXT.failed }
    }
  },

  /**
   * The context-size estimate of every plugin the agent pins and every
   * connector the user attached to it, on or off. Empty for anything but a
   * folder agent here. Never throws.
   */
  async estimate(ownerId: string, agentId: string): Promise<AddonContextEstimateResult> {
    try {
      if (!takesAddonsHere(ownerId, agentId)) return { ok: true, items: [] }
      const plugins = (await marketplacePluginService.contextInputs(ownerId, agentId)).map(({ name, input }): AddonContextEstimate =>
        input ? estimateAddon(input) : { key: pluginOffKey(name), tokens: null, parts: { tools: null, skills: 0, commands: 0, agents: 0 }, notConnected: [] }
      )
      const connectors = userConnectors(ownerId, agentId).flatMap((id): AddonContextEstimate[] => {
        const row = mcpProviderRepo.getOwned(ownerId, id)
        if (!row) return []
        const connected = mcpManager.getConnection(id)?.status === 'connected'
        return [estimateAddon({ key: mcpOffKey(id), connectors: [{ name: row.name, tools: connected ? mcpManager.getToolsForProviders([id]) : null }] })]
      })
      return { ok: true, items: [...plugins, ...connectors] }
    } catch (error) {
      logger.warn('the agent’s addons could not be estimated', { agentId, error: String(error) })
      return { ok: true, items: [] }
    }
  }
}
