import { create } from 'zustand'

const KEY = 'cinna-agent-groups-collapsed'

function read(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : []
  } catch {
    return []
  }
}

interface AgentGroupsStore {
  /** Keys of the Agents sidebar groups the user collapsed; kept across launches. */
  collapsed: string[]
  /**
   * The selected agent whose group was last opened for it. Here, not in the
   * list, which unmounts on a tab switch: coming back must not reopen a group
   * the user closed over their selected agent.
   */
  revealedAgentId: string | null
  setCollapsed: (key: string, collapsed: boolean) => void
  /** An agent was selected: open its group, once per selection. */
  reveal: (agentId: string, key: string) => void
}

export const useAgentGroupsStore = create<AgentGroupsStore>((set, get) => ({
  collapsed: read(),
  revealedAgentId: null,
  setCollapsed: (key, collapsed) => {
    const current = get().collapsed
    if (current.includes(key) === collapsed) return
    const next = collapsed ? [...current, key] : current.filter((other) => other !== key)
    localStorage.setItem(KEY, JSON.stringify(next))
    set({ collapsed: next })
  },
  reveal: (agentId, key) => {
    if (get().revealedAgentId === agentId) return
    set({ revealedAgentId: agentId })
    get().setCollapsed(key, false)
  }
}))
