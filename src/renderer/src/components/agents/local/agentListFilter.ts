/** Where an agent runs, as the Agents sidebar's filter splits it. */
export type AgentPlace = 'local' | 'remote'

export interface AgentListFilter {
  place: 'all' | AgentPlace
  query: string
}

export const NO_AGENT_FILTER: AgentListFilter = { place: 'all', query: '' }

export function isAgentFilterOn(filter: AgentListFilter): boolean {
  return filter.place !== 'all' || filter.query.trim() !== ''
}

/**
 * Where a non-folder agent runs: only an ACP agent started as a command runs
 * on this computer. Cinna server, A2A, managed and WebSocket ACP agents are
 * reached over the network.
 */
export function externalAgentPlace(agent: { driver?: string | null; acpTransport?: string | null }): AgentPlace {
  return agent.driver === 'acp' && agent.acpTransport !== 'websocket' ? 'local' : 'remote'
}

/** By name only: the rows show nothing else, so any other match would look like a mistake. */
export function matchesAgentFilter(filter: AgentListFilter, name: string, place: AgentPlace): boolean {
  if (filter.place !== 'all' && filter.place !== place) return false
  return name.toLowerCase().includes(filter.query.trim().toLowerCase())
}
