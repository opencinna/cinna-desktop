/**
 * `task:sessions` — the chats that worked on a task, as the task page shows
 * them: its Started in row and its Sessions list (`db/taskChats.ts`).
 *
 * Only the active profile's rows, on a task row of that profile. Each chat is
 * resolved as the profile sees it (`visibleChat`): a chat it can open is
 * `open` with its id and title; one in the Trash is `trash`, titled but with no
 * id; a chat row this profile cannot see (another account's, or a shared one
 * with the setting off) is `other_profile`; no row at all is `gone`. The
 * renderer never receives a chat id it cannot open.
 */

import { visibleChat } from '../auth/chatScope'
import { taskChatRepo, type TaskChatRow } from '../db/taskChats'
import { activeChatRunId } from '../services/chatRemoval'
import { taskService } from '../services/taskService'
import type { TaskSessionDto, TaskSessionsDto } from '../../shared/tasks'

function sessionOf(profileUserId: string, row: TaskChatRow, existing: Set<string>): TaskSessionDto {
  const base = { role: row.role, firstAt: row.firstAt.getTime(), lastAt: row.lastAt.getTime() }
  const chat = visibleChat(profileUserId, row.chatId)
  if (chat && !chat.deletedAt) {
    return { ...base, chatId: chat.id, title: chat.title.trim() || null, running: activeChatRunId(chat.id) !== null, state: 'open' }
  }
  if (chat) return { ...base, chatId: null, title: chat.title.trim() || null, running: false, state: 'trash' }
  return { ...base, chatId: null, title: null, running: false, state: existing.has(row.chatId) ? 'other_profile' : 'gone' }
}

/**
 * The task's sessions in `profileUserId`, newest `lastAt` first, its origin
 * (the `created` session, else the earliest), and how many sessions the same
 * task file holds in other profiles. Throws `not_found` for a task this
 * profile does not have, as `task:get` does.
 */
export function readTaskSessions(profileUserId: string, taskId: string): TaskSessionsDto {
  taskService.getRow(profileUserId, taskId)
  const rows = taskChatRepo.listForTask(profileUserId, taskId)
  const existing = taskChatRepo.existingChatIds(rows.map((row) => row.chatId))
  const sessions = rows.map((row) => sessionOf(profileUserId, row, existing))
    .sort((a, b) => b.lastAt - a.lastAt)
  const origin = sessions.find((session) => session.role === 'created') ??
    sessions.reduce<TaskSessionDto | null>((earliest, session) => (!earliest || session.firstAt < earliest.firstAt ? session : earliest), null)
  return { sessions, origin, otherProfiles: taskChatRepo.countOnSiblings(profileUserId, taskId) }
}
