import { create } from 'zustand'
import type { AgentShareResult } from '../../../shared/agentSharing'
import type { AutoAttachedCredential } from '../../../shared/serviceCredentials'

/**
 * The key an attached-without-asking slot is remembered under: an agent slot by its name, a
 * skill slot as `skill:<service uri>`, so a skill slot never reads as an agent slot of that name.
 */
export function autoAttachedKey(item: Pick<AutoAttachedCredential, 'slot' | 'skill'>): string {
  return item.skill ? `skill:${item.slot}` : item.slot
}

/**
 * Hands "open Finish setup" from wherever a team library action ran to the
 * agent page that owns the dialog.
 *
 * Get runs from the catalog, Update from the catalog, the Inbox or the page
 * itself; only the page renders the dialog, and after a Get it is not even
 * mounted yet. So the sharing mutations record the request here (hook-level,
 * so it survives the caller unmounting), and it stays recorded until the
 * dialog for that agent is closed — a page that mounts twice (StrictMode) or
 * is left and come back to still shows it.
 */
interface FinishSetupStore {
  /** Slots main attached without asking ({@link autoAttachedKey}), per agent, for this app session. */
  autoAttached: Record<string, string[]>
  /** Agents whose page should show Finish setup until it is closed. */
  pending: string[]
  /**
   * Agents whose page should open Edit credentials (Finish setup in edit mode, Credentials Lock
   * round 3), with the slot to focus; `seq` tells two requests for one slot apart. Answered by
   * the page's `useFinishSetup` (the one that follows requests), which clears it at once.
   */
  editing: Record<string, { focus: string | null; seq: number }>
  /** Ask the agent's page to open Edit credentials, focused on `focus` when given. */
  requestEdit: (agentId: string, focus?: string | null) => void
  /** The page took the edit request for `agentId`. */
  clearEdit: (agentId: string) => void
  /** Record a Get / Update / Use the team's version result for `agentId`. */
  record: (agentId: string, result: Pick<AgentShareResult, 'done' | 'autoAttached' | 'setupNeeded'>) => void
  /** Remember slots main attached without asking for `agentId` (skill slots when Finish setup opens). */
  remember: (agentId: string, items: readonly AutoAttachedCredential[]) => void
  /** The dialog for `agentId` was closed. */
  clear: (agentId: string) => void
}

function merged(current: Record<string, string[]>, agentId: string, items: readonly AutoAttachedCredential[]): Record<string, string[]> {
  const keys = items.map(autoAttachedKey)
  return keys.length ? { ...current, [agentId]: [...new Set([...(current[agentId] ?? []), ...keys])] } : current
}

let editSeq = 0

export const useFinishSetupStore = create<FinishSetupStore>((set) => ({
  autoAttached: {},
  pending: [],
  editing: {},
  requestEdit: (agentId, focus = null) => set((state) => ({ editing: { ...state.editing, [agentId]: { focus: focus ?? null, seq: ++editSeq } } })),
  clearEdit: (agentId) => set((state) => {
    if (!(agentId in state.editing)) return state
    const editing = { ...state.editing }
    delete editing[agentId]
    return { editing }
  }),
  record: (agentId, result) => {
    if (!result.done) return
    set((state) => ({
      autoAttached: merged(state.autoAttached, agentId, result.autoAttached ?? []),
      pending: result.setupNeeded && !state.pending.includes(agentId) ? [...state.pending, agentId] : state.pending
    }))
  },
  remember: (agentId, items) => set((state) => ({ autoAttached: merged(state.autoAttached, agentId, items) })),
  clear: (agentId) => set((state) => {
    const editing = { ...state.editing }
    delete editing[agentId]
    return { pending: state.pending.filter((id) => id !== agentId), editing }
  })
}))
