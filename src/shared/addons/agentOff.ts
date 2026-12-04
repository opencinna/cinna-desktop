/**
 * A folder agent's per-agent addon switches: the addons it has turned off on
 * this computer (`agent_addon_off`), and the context-size estimate the switch
 * surfaces show. Local, not in `cinna-agent.json`: a temporary choice that
 * works on a team agent shared to use only, whose manifest is read-only.
 *
 * Keys: `plugin:<pin name>` (a pinned marketplace plugin) and
 * `mcp:<mcp_provider_id>` (a connector the user attached; a connector a
 * plugin's sync attached is switched with its plugin, never on its own).
 *
 * Channels (`addons.ipc.ts`), every answer data:
 * * `addons:agent-off` {agentId} → {@link AgentAddonOffResult}
 * * `addons:set-agent-off` {agentId, key, off} → {@link SetAgentAddonOffResult}
 * * `addons:context-estimate` {agentId} → {@link AddonContextEstimateResult}
 */

export type AddonOffKind = 'plugin' | 'mcp'

export function pluginOffKey(name: string): string {
  return `plugin:${name}`
}

export function mcpOffKey(mcpProviderId: string): string {
  return `mcp:${mcpProviderId}`
}

/** A key's kind and the pin name or connector id it names; null for anything else. */
export function parseAddonOffKey(key: string): { kind: AddonOffKind; id: string } | null {
  const at = key.indexOf(':')
  if (at <= 0) return null
  const kind = key.slice(0, at)
  const id = key.slice(at + 1)
  if (id === '' || (kind !== 'plugin' && kind !== 'mcp')) return null
  return { kind, id }
}

export type AgentAddonOffResult = { ok: true; off: string[] }

export type AgentAddonOffRefusal = 'not_found' | 'invalid_key' | 'unsupported' | 'write_failed'

export type SetAgentAddonOffResult =
  /** `starting`: the connectors whose connect turning it on started. */
  | { ok: true; starting?: string[] }
  | { ok: false; code: AgentAddonOffRefusal; message: string }

/** What one addon puts in front of the model up front, in estimated tokens per part. */
export interface AddonContextParts {
  /** Tool definitions of its connected connectors; null when none of them is connected (unknown). */
  tools: number | null
  /** Its delivered skills' names and descriptions (bodies load only when used). */
  skills: number
  /** Its commands' names and descriptions, on an engine that lists them up front. */
  commands: number
  /** Its agents' names and descriptions, on an engine that lists them up front. */
  agents: number
}

export interface AddonContextEstimate {
  /** The addon's switch key (`plugin:<name>`, `mcp:<id>`). */
  key: string
  /** The whole estimate; null only when nothing at all is known. */
  tokens: number | null
  parts: AddonContextParts
  /** The connectors left out of `tools` because they are not connected, by name. */
  notConnected: string[]
}

export type AddonContextEstimateResult = { ok: true; items: AddonContextEstimate[] }
