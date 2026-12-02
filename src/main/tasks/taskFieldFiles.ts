/**
 * Which of a task's custom field values name a file the task page can open
 * (`TaskDto.fieldFiles`).
 *
 * Resolved on the single-task read only, never in `toTaskDto`: it realpaths
 * and stats every candidate, and the list reads run on every poll.
 *
 * A link never widens what `openAgentFile` authorises. An entry is linked
 * through an agent only when the file's realpath lies inside that agent's own
 * folder realpath — the same canonical realpath and `isWithin` test
 * `hostFolderSource` uses for `inside` — so opening it never asks for consent:
 *
 * - inside the assignee's folder → the assignee;
 * - else, a `.cinna/handovers/<id>/` path → the profile's handover rows with
 *   that id, linked through the row's agent whose current folder holds it;
 * - else no entry, and the value stays text.
 *
 * The one exception is the task's own file seen through a field: the page
 * hides that field (the File row already shows it), so an entry is kept even
 * when the file sits outside every agent folder. It names the assignee, or ''
 * when there is none, and is never rendered as a link.
 */

import { stat as statFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { TaskDto, TaskFieldFile } from '../../shared/tasks'
import { createPathCanonicalizer } from '../services/agentFiles/canonicalPath'
import { isWithin } from '../services/localAgents/pathRules'

/** Fields past this many are not looked at. */
export const FIELD_FILES_MAX_FIELDS = 50
/** A longer value is prose, not a path. */
export const FIELD_FILE_MAX_VALUE = 1024

const HANDOVER_SEGMENT = /(?:^|\/)\.cinna\/handovers\/([^/]+)\//

export interface TaskFieldFileDeps {
  /** The agent's folder, or null for a vault agent, a missing one or anything not a folder agent. */
  locateAgentDir: (agentId: string) => string | null | Promise<string | null>
  /** The profile's handover rows for one handover id — never another profile's. */
  handoversById: (userId: string, handoverId: string) => readonly { agentId: string; folderPath: string }[]
  /** Canonical realpath; rejects when the path is missing. */
  realpath?: (path: string) => Promise<string>
  isFile?: (path: string) => Promise<boolean>
  home?: () => string
}

export function createTaskFieldFileResolver(deps: TaskFieldFileDeps) {
  const paths = createPathCanonicalizer()
  const realpath = deps.realpath ?? ((path: string) => paths.realpath(path))
  const isFile = deps.isFile ?? (async (path: string) => (await statFile(path)).isFile())
  const home = deps.home ?? homedir

  return async function resolveFieldFiles(userId: string, task: TaskDto): Promise<Record<string, TaskFieldFile>> {
    const out: Record<string, TaskFieldFile> = {}
    const fields = task.customFields
    if (!fields) return out
    const candidates = Object.entries(fields)
      .slice(0, FIELD_FILES_MAX_FIELDS)
      .filter((entry): entry is [string, string] => {
        const value = entry[1]
        return typeof value === 'string' && value.trim() !== '' && value.length <= FIELD_FILE_MAX_VALUE && !/[\r\n]/.test(value)
      })
    if (candidates.length === 0) return out

    const folders = new Map<string, Promise<string | null>>()
    const folderOf = (agentId: string): Promise<string | null> => {
      let found = folders.get(agentId)
      if (!found) {
        found = (async () => {
          try {
            const dir = await deps.locateAgentDir(agentId)
            return dir ? await realpath(dir) : null
          } catch {
            return null
          }
        })()
        folders.set(agentId, found)
      }
      return found
    }

    const assigneeId = task.assignee.kind === 'agent' ? task.assignee.agentId : null
    const assigneeDir = assigneeId ? await folderOf(assigneeId) : null
    const taskFileReal = task.file ? await realpath(task.file.path).catch(() => null) : null

    for (const [key, value] of candidates) {
      let candidate: string
      if (value.startsWith('~/')) candidate = join(home(), value.slice(2))
      else if (isAbsolute(value)) candidate = value
      else if (assigneeDir) candidate = resolve(assigneeDir, value)
      else continue

      let real: string
      try {
        real = await realpath(candidate)
        if (!(await isFile(real))) continue
      } catch {
        continue
      }
      const taskFile = taskFileReal !== null && real === taskFileReal

      let owner: string | null = null
      let ownerDir: string | null = null
      if (assigneeId && assigneeDir && isWithin(assigneeDir, real)) {
        owner = assigneeId
        ownerDir = assigneeDir
      } else {
        const handoverId = HANDOVER_SEGMENT.exec(real)?.[1] ?? HANDOVER_SEGMENT.exec(candidate)?.[1]
        if (handoverId) {
          for (const row of deps.handoversById(userId, handoverId)) {
            const dir = await folderOf(row.agentId)
            if (dir && isWithin(dir, real)) {
              owner = row.agentId
              ownerDir = dir
              break
            }
          }
        }
      }

      if (owner !== null && ownerDir !== null) {
        out[key] = { value, agentId: owner, path: real, displayPath: relative(ownerDir, real).split(sep).join('/'), taskFile }
      } else if (taskFile) out[key] = { value, agentId: assigneeId ?? '', path: real, displayPath: real, taskFile }
    }
    return out
  }
}

export type TaskFieldFileResolver = ReturnType<typeof createTaskFieldFileResolver>
