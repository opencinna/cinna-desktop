import type { QuickNavColumn } from '../stores/ui.store'
import { taskStatusText } from '../components/tasks/tasksViewModel'

/** At most this many rows per column. */
export const QUICK_NAV_LIMIT = 20

/** Left to right. Recent sessions hold the default focus. */
export const QUICK_NAV_COLUMNS: readonly QuickNavColumn[] = ['recent', 'tasks']

export const QUICK_NAV_COLUMN_TITLE: Record<QuickNavColumn, string> = {
  recent: 'Recent sessions',
  tasks: 'Tasks'
}

/** The controller's small screen gets the short form. */
export const QUICK_NAV_COLUMN_SHORT_TITLE: Record<QuickNavColumn, string> = {
  recent: 'Recent',
  tasks: 'Tasks'
}

export type QuickNavItemState = 'running' | 'held' | 'idle' | 'error'

/** One row of a column, as the overlay and the controller's screens show it. */
export interface QuickNavItem {
  id: string
  title: string
  state: QuickNavItemState
  /** The state in words: "Running", "Held", a task's status. */
  sub: string
}

export type QuickNavColumns = Record<QuickNavColumn, readonly QuickNavItem[]>

export const EMPTY_QUICK_NAV_COLUMNS: QuickNavColumns = { recent: [], tasks: [] }

type Stamp = Date | string | number | null | undefined

function time(value: Stamp): number {
  if (value === null || value === undefined) return 0
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(t) ? t : 0
}

/** The fields of a chat list row this reads. */
export interface QuickNavChat {
  id: string
  title: string
  hiddenFromList?: boolean
  activeRunId?: string | null
  taskHeld?: boolean
  updatedAt: Stamp
}

/** One row per id, the first of each: over rows sorted latest first, the latest. */
function uniqueById<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>()
  return rows.filter((row) => !seen.has(row.id) && seen.add(row.id))
}

/** Recent sessions: chats in the Chats list, latest first. */
export function sessionItems(chats: readonly QuickNavChat[] | undefined): QuickNavItem[] {
  const sorted = (chats ?? [])
    .filter((chat) => !chat.hiddenFromList)
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt))
  return uniqueById(sorted)
    .slice(0, QUICK_NAV_LIMIT)
    .map((chat) => {
      const state: QuickNavItemState = chat.activeRunId ? 'running' : chat.taskHeld ? 'held' : 'idle'
      return { id: chat.id, title: chat.title.trim() || 'New Chat', state, sub: state === 'running' ? 'Running' : state === 'held' ? 'Held by a task' : 'Idle' }
    })
}

/** The fields of a task this reads. */
export interface QuickNavTask {
  id: string
  title: string
  status: string
  statusLabel?: string | null
  chat?: { running: boolean } | null
  updatedAt: Stamp
}

/** Root tasks, latest first. Running: a turn is live in its chat; held: it waits (blocked). */
export function taskItems(tasks: readonly QuickNavTask[] | undefined): QuickNavItem[] {
  const sorted = [...(tasks ?? [])].sort((a, b) => time(b.updatedAt) - time(a.updatedAt))
  return uniqueById(sorted)
    .slice(0, QUICK_NAV_LIMIT)
    .map((task) => {
      const state: QuickNavItemState = task.chat?.running ? 'running' : task.status === 'error' ? 'error' : task.status === 'blocked' ? 'held' : 'idle'
      return { id: task.id, title: task.title.trim() || 'Untitled task', state, sub: state === 'running' ? 'Running' : taskStatusText(task) }
    })
}
