/**
 * Capability discovery: the addon directory's entries as the contract's rows
 * (core §10.1), and the checks a proposal is judged by — trust class (DD6),
 * policy (DD7), what may be remembered and installed automatically (DD13).
 *
 * Pure: no database, no services. Core — no Electron.
 */

import {
  CAPABILITY_AUTO_INSTALLS_MAX,
  capabilityRef,
  type CapabilityAction,
  type CapabilityCredentialNeed,
  type CapabilityInstalledState,
  type CapabilityItem,
  type CapabilityKind,
  type CapabilityMcpTransport,
  type CapabilityRow,
  type CapabilitySourceTrust
} from '../../../shared/capabilityDiscovery'
import type { AddonPolicy, AgentDirectoryEntry, DirectoryEntry } from '../../../shared/addons/directory'

export const LOCAL_SOURCE = 'this-computer'
export const MCP_REGISTRY_PREFIX = 'mcp-registry:'

/** DD6: who curates a directory source; null for a source that is never searchable (`this-computer`) or unknown. */
export function trustOfSource(source: string): CapabilitySourceTrust | null {
  if (source === 'core-marketplace' || source === 'core-marketplace-plugin') return 'admin'
  if (source === 'core-catalog') return 'catalog'
  if (source === 'core-mcp-directory' || source.startsWith(MCP_REGISTRY_PREFIX)) return 'public'
  return null
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function rec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/**
 * The source a row names, the contract's way (`marketplace|catalog|mcp_directory`).
 * The directory carries no marketplace uuid, so a marketplace's id here is only a
 * label-based stand-in: it is never what trust keys on. Core's own source id
 * (`marketplace:<uuid>`, from its resolve route) replaces it where core answers.
 */
export function sourceOfEntry(entry: DirectoryEntry): CapabilityRow['source'] | null {
  const trust = trustOfSource(entry.ref.source)
  if (!trust) return null
  const name = entry.origin.label || entry.ref.source
  const type = entry.origin.kind === 'marketplace' ? 'marketplace' : entry.origin.kind === 'catalog' ? 'catalog' : 'mcp_directory'
  const id = type === 'marketplace' ? `marketplace:${name}` : type === 'catalog' ? 'core-catalog' : entry.ref.source
  return { type, id, name, trust }
}

/** An MCP server's transport as the contract names it (`adds[].transport`); null when unknown. */
export function mcpTransportOf(value: unknown): CapabilityMcpTransport | null {
  if (value === 'stdio' || value === 'http' || value === 'sse') return value
  return value === 'streamable-http' ? 'http' : null
}

/** `adds[]` from the entry's parts (core derives it from `components` the same way); MCP servers carry their transport (D13a). */
export function addsOf(entry: DirectoryEntry): CapabilityRow['adds'] {
  const adds: CapabilityRow['adds'] = []
  const parts = entry.components
  if (parts) {
    for (const skill of parts.skills) adds.push({ type: 'skill', name: skill.name })
    for (const command of parts.commands) adds.push({ type: 'command', name: command })
    for (const agent of parts.agents) adds.push({ type: 'agent', name: agent })
    for (const server of parts.mcpServers) adds.push({ type: 'mcp_server', name: server.name, transport: mcpTransportOf(server.transport) })
    if (parts.hooks && parts.hooks.events.length > 0) adds.push({ type: 'hooks', name: parts.hooks.events.join(', ') })
  } else if (entry.kind === 'skill') adds.push({ type: 'skill', name: entry.name })
  else if (entry.kind === 'mcp') {
    const transport = entry.install && 'mcp' in entry.install ? mcpTransportOf(entry.install.mcp.transport) : null
    adds.push({ type: 'mcp_server', name: entry.name, transport })
  }
  return adds
}

/** `requires.credentials[]` from the source's records (core's snake_case, or a catalog's credential specs). */
export function credentialNeedsOf(entry: DirectoryEntry): CapabilityCredentialNeed[] {
  const needs: CapabilityCredentialNeed[] = []
  for (const raw of entry.requires.credentials) {
    const slot = str(raw.slot) ?? str(raw.service_uri) ?? str(raw.name)
    if (!slot) continue
    const app = rec(raw.oauth_app)
    const appId = str(app?.id)
    needs.push({
      slot,
      type: str(raw.type) ?? 'unknown',
      description: str(raw.description),
      oauth_app: appId ? { id: appId, name: str(app?.name) ?? appId } : null
    })
  }
  return needs
}

/** The card's item: everything a row says, from the directory entry alone. Null for an entry no search may show. */
export function itemOfEntry(entry: DirectoryEntry): CapabilityItem | null {
  const source = sourceOfEntry(entry)
  if (!source) return null
  return {
    ref: capabilityRef(entry.ref),
    kind: entry.kind as CapabilityKind,
    name: entry.name,
    title: entry.title || entry.name,
    summary: entry.summary,
    publisher: entry.publisher ? { name: entry.publisher.name, verified: entry.publisher.verified } : null,
    source,
    version: entry.version,
    digest: entry.digest,
    adds: addsOf(entry),
    requires: { credentials: credentialNeedsOf(entry) },
    runs_code: entry.runsCode === true || hasHooks(entry) || hasStdio(entry)
  }
}

/** Where the entry stands for the agent. `setupMissing`: an added plugin or skill whose credential slots are not all filled. */
export function installedStateOf(entry: AgentDirectoryEntry, setupMissing: boolean): CapabilityInstalledState {
  if (entry.state !== 'added') return 'not_installed'
  return entry.setupStep || setupMissing ? 'installed_needs_setup' : 'installed'
}

const ADDABLE = new Set(['addable', 'addable_with_setup', 'partly_compatible'])

export function actionsOf(entry: AgentDirectoryEntry, installed: CapabilityInstalledState): CapabilityAction[] {
  if (installed === 'installed_needs_setup') return ['finish_setup']
  if (installed === 'installed' || !ADDABLE.has(entry.state)) return []
  return [entry.kind === 'mcp' ? 'connect' : 'install']
}

export function rowOfEntry(entry: AgentDirectoryEntry, setupMissing: boolean): CapabilityRow | null {
  const item = itemOfEntry(entry)
  if (!item) return null
  const installed = installedStateOf(entry, setupMissing)
  return { ...item, installed_state: installed, actions: actionsOf(entry, installed) }
}

/** A plugin's hooks, or a local-process server a plugin or a directory entry runs. */
export function hasHooks(entry: DirectoryEntry): boolean {
  return !!entry.components?.hooks && entry.components.hooks.events.length > 0
}

export function hasStdio(entry: DirectoryEntry): boolean {
  if (entry.components?.mcpServers.some((server) => server.transport === 'stdio')) return true
  return entry.kind === 'mcp' && !!entry.install && 'mcp' in entry.install && entry.install.mcp.transport === 'stdio'
}

/** DD7 `not_runnable`: the server cannot prepare it, it does not fit the engine, or it is still being prepared. */
export function notRunnable(entry: AgentDirectoryEntry): boolean {
  return entry.status === 'unsupported' || entry.state === 'incompatible' || entry.state === 'preparing'
}

/** DD7 `not_allowed`: the admin's policy forbids what it runs, or Add cannot work here. */
export function notAllowed(entry: AgentDirectoryEntry, policy: AddonPolicy): boolean {
  if (!policy.pluginHooks && hasHooks(entry)) return true
  if (!policy.stdioMcp && hasStdio(entry)) return true
  return entry.state === 'blocked'
}

/** DD13: whether "Always install from this source" may be offered (and honoured) for this item. */
export function canRememberSource(policy: AddonPolicy, item: CapabilityItem | null, entry: Pick<DirectoryEntry, 'components' | 'kind' | 'install'> | null): boolean {
  if (!item || policy.agentProposals !== 'auto_allowed' || item.source.trust !== 'admin') return false
  if (item.kind !== 'plugin' && item.kind !== 'skill') return false
  if (item.adds.some((add) => add.type === 'hooks')) return false
  // D13a: a server it brings must be a remote one (http/sse); a local process, or one whose transport is unknown, is never remembered.
  if (item.adds.some((add) => add.type === 'mcp_server' && add.transport !== 'http' && add.transport !== 'sse')) return false
  if (entry && (hasHooks(entry as DirectoryEntry) || hasStdio(entry as DirectoryEntry))) return false
  return true
}

/** The auto-install guard that failed, by name, or null when every guard holds (core §6). */
export type AutoInstallGuard = 'policy' | 'unattended' | 'trust' | 'kind' | 'hooks' | 'stdio' | 'not_trusted' | 'auto_limit'

export function autoInstallGuard(input: {
  policy: AddonPolicy
  item: CapabilityItem
  entry: DirectoryEntry
  trusted: boolean
  autoInChat: number
  /** No person is in the turn: it only proposes. */
  unattended?: boolean
}): AutoInstallGuard | null {
  const { policy, item, entry } = input
  if (policy.agentProposals !== 'auto_allowed') return 'policy'
  if (input.unattended) return 'unattended'
  if (item.source.trust !== 'admin') return 'trust'
  if (item.kind !== 'plugin' && item.kind !== 'skill') return 'kind'
  if (hasHooks(entry)) return 'hooks'
  if (hasStdio(entry)) return 'stdio'
  if (!input.trusted) return 'not_trusted'
  if (input.autoInChat >= CAPABILITY_AUTO_INSTALLS_MAX) return 'auto_limit'
  return null
}

/** Lower-case words of a query, at most 12. */
export function queryWords(q: string): string[] {
  return q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 12)
}

/** How many of the query's words the entry mentions (name, title, summary, tags, publisher, source). */
export function matchScore(entry: DirectoryEntry, words: string[]): number {
  if (words.length === 0) return 1
  const hay = [entry.name, entry.title, entry.summary, entry.description, entry.category ?? '', ...entry.tags, entry.publisher?.name ?? '', entry.origin.label]
    .join(' ')
    .toLowerCase()
  return words.filter((word) => hay.includes(word)).length
}

const FOLDER_UUID = /^folder:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/**
 * D13b: the agent's `cinna-agent.json` id — what core's `local_agent` trust scope keys on — or null.
 * A folder agent is keyed `folder:<manifest id>`; one without a manifest id has none, and the
 * "for this agent" option is hidden. Never stamped here: stamping is the person's own act.
 */
export function localAgentIdOf(agentId: string): string | null {
  const match = typeof agentId === 'string' ? FOLDER_UUID.exec(agentId) : null
  return match ? match[1].toLowerCase() : null
}
