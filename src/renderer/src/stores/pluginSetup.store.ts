import { create } from 'zustand'
import type { PluginNeedsDto, PluginNeedStep } from '../../../shared/pluginNeeds'

/**
 * The composer's plugin setup checklists, in renderer memory only: which steps each has shown (a
 * finished one keeps its line until the list ends), which the user put away, and which a chat saw
 * come to an end ("`plugin` is ready."). `scope` is one chat with one agent, or an agent's page.
 */

/** One line of a checklist: a credential step, which comes from the agent's own DTO, or one of the shared rule's. */
export type ChecklistStep = { kind: 'credentials'; key: 'credentials'; slots: string[] } | PluginNeedStep

const RANK: Record<ChecklistStep['kind'], number> = { credentials: 0, mcp: 1, github_account: 2, github_access: 3, choose: 4 }

/**
 * A checklist's lines: the steps left, and those shown earlier that are done, in one order. A step
 * whose subject is gone (or is no longer this person's to take) is dropped; a GitHub step stays
 * undone while a repository it is about cannot be read, and a connector's step while the
 * connector is still connecting. A GitHub account line that is done gives its place to the access
 * line that appears after it, so the list never grows by the sign-in.
 */
export function checklistLines(needs: PluginNeedsDto, current: readonly ChecklistStep[], seen: readonly ChecklistStep[]): Array<{ step: ChecklistStep; done: boolean }> {
  const unknownOwners = new Set(needs.repositories.filter((repo) => repo.state === 'unknown' && repo.owner !== null).map((repo) => repo.owner!.toLowerCase()))
  const anyUnknown = needs.repositories.some((repo) => repo.state === 'unknown')
  const now = new Map(current.map((step) => [step.key, step]))
  const belongs = (owner: string): boolean => needs.repositories.some((repo) => repo.owner?.toLowerCase() === owner.toLowerCase())
  const alive = (step: ChecklistStep): boolean =>
    step.kind === 'mcp' ? needs.mcp.some((mcp) => mcp.server === step.need.server && mcp.state !== 'blocked')
    : step.kind === 'choose' ? needs.canChoose && needs.repositories.some((repo) => repo.role === step.need.role && repo.chosen)
    : step.kind === 'github_access' ? belongs(step.owner)
    : step.kind === 'credentials' || needs.repositories.length > 0
  const kept = seen.filter((step) => now.has(step.key) || alive(step))
  const keys = new Set(kept.map((step) => step.key))
  const steps = [...kept.map((step) => now.get(step.key) ?? step), ...current.filter((step) => !keys.has(step.key))]
  const seenKeys = new Set(seen.map((step) => step.key))
  const arrives = current.some((step) => step.kind === 'github_access' && !seenKeys.has(step.key))
  const undoneWhileUnread = (step: ChecklistStep): boolean =>
    step.kind === 'github_account' ? anyUnknown
    : step.kind === 'github_access' ? unknownOwners.has(step.owner.toLowerCase())
    : step.kind === 'mcp' ? needs.mcp.some((mcp) => mcp.server === step.need.server && mcp.pending === true)
    : false
  return steps
    .sort((a, b) => RANK[a.kind] - RANK[b.kind])
    .map((step) => ({ step, done: !now.has(step.key) && !undoneWhileUnread(step) }))
    .filter((line) => !(arrives && line.done && line.step.kind === 'github_account'))
}

/** One plugin's checklist as the composer works it out, for {@link PluginSetupState.settle}. */
export interface ChecklistState {
  plugin: string
  steps: ChecklistStep[]
  /** Steps not done. */
  left: number
  /** Nothing is left, and every state could be read. */
  complete: boolean
  /** On screen: not put away. */
  shown: boolean
}

interface PluginSetupState {
  /** Steps shown so far, per {@link setupKey}; gone when the list ends. */
  seen: Record<string, ChecklistStep[]>
  /**
   * Put away by ×, per {@link setupKey}. Message ids are per chat, so the turn that was waiting
   * (if one was) is kept per scope in `waiting`; a scope not seen at the ×, or not yet, records its
   * current one as already known. A later waiting message in that scope brings the list back there,
   * and `back` keeps it shown in the scopes where it did.
   */
  dismissed: Record<string, { waiting: Record<string, string | null>; back: string[] }>
  /** Plugins whose checklist each scope has shown, still with steps left. */
  outstanding: Record<string, string[]>
  /** Plugins whose checklist came to an end in each scope. */
  ready: Record<string, string[]>
  settle: (scope: string, holder: string, rows: readonly ChecklistState[]) => void
  dismiss: (scope: string, holder: string, plugin: string, waitingId: string | null) => void
  /** A later turn waits for it: it is shown again. */
  bringBack: (scope: string, holder: string, plugin: string) => void
  /** A scope that did not see the ×: its current waiting message is not news. */
  know: (scope: string, holder: string, plugin: string, waitingId: string | null) => void
  /** × on one ready row, or (no plugin) a turn started. */
  clearReady: (scope: string, plugin?: string) => void
  /** The agent's page was left. */
  forget: (scope: string) => void
}

/** `holder`: the Cinna profile and the agent (see {@link setupHolder}), so another profile never inherits a ×. */
export function setupKey(holder: string, plugin: string): string {
  return `${holder}\n${plugin}`
}

export function setupHolder(profileId: string | null | undefined, agentId: string): string {
  return `${profileId ?? ''}\n${agentId}`
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const { [key]: _gone, ...rest } = record
  return rest
}

export const usePluginSetupStore = create<PluginSetupState>((set) => ({
  seen: {},
  dismissed: {},
  outstanding: {},
  ready: {},
  settle: (scope, holder, rows) => set((state) => {
    const here = new Set(rows.map((row) => setupKey(holder, row.plugin)))
    const seen = Object.fromEntries(Object.entries(state.seen).filter(([key]) => !key.startsWith(`${holder}\n`) || here.has(key)))
    const names = new Set(rows.map((row) => row.plugin))
    const outstanding = new Set((state.outstanding[scope] ?? []).filter((name) => names.has(name)))
    const ready = new Set((state.ready[scope] ?? []).filter((name) => names.has(name)))
    for (const row of rows) {
      const key = setupKey(holder, row.plugin)
      if (row.left > 0) {
        seen[key] = row.steps
        ready.delete(row.plugin)
        if (row.shown) outstanding.add(row.plugin)
      } else if (row.complete) {
        delete seen[key]
        if (outstanding.delete(row.plugin)) ready.add(row.plugin)
      }
    }
    const next = { seen, outstanding: { ...state.outstanding, [scope]: [...outstanding] }, ready: { ...state.ready, [scope]: [...ready] } }
    const before = { seen: state.seen, outstanding: state.outstanding, ready: state.ready }
    return JSON.stringify(next) === JSON.stringify(before) ? state : next
  }),
  dismiss: (scope, holder, plugin, waitingId) => set((state) => ({
    dismissed: {
      ...state.dismissed,
      [setupKey(holder, plugin)]: {
        waiting: { ...state.dismissed[setupKey(holder, plugin)]?.waiting, [scope]: waitingId },
        back: (state.dismissed[setupKey(holder, plugin)]?.back ?? []).filter((name) => name !== scope)
      }
    },
    // Put away by hand: its end is not told here.
    outstanding: { ...state.outstanding, [scope]: (state.outstanding[scope] ?? []).filter((name) => name !== plugin) }
  })),
  bringBack: (scope, holder, plugin) => set((state) => {
    const mark = state.dismissed[setupKey(holder, plugin)]
    if (!mark || mark.back.includes(scope)) return state
    return { dismissed: { ...state.dismissed, [setupKey(holder, plugin)]: { ...mark, back: [...mark.back, scope] } } }
  }),
  know: (scope, holder, plugin, waitingId) => set((state) => {
    const mark = state.dismissed[setupKey(holder, plugin)]
    if (!mark || scope in mark.waiting) return state
    return { dismissed: { ...state.dismissed, [setupKey(holder, plugin)]: { ...mark, waiting: { ...mark.waiting, [scope]: waitingId } } } }
  }),
  clearReady: (scope, plugin) => set((state) => {
    if (!state.ready[scope]?.length) return state
    return { ready: plugin === undefined ? without(state.ready, scope) : { ...state.ready, [scope]: state.ready[scope].filter((name) => name !== plugin) } }
  }),
  forget: (scope) => set((state) => ({ outstanding: without(state.outstanding, scope), ready: without(state.ready, scope) }))
}))
