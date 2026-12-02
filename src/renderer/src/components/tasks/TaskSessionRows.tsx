import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Detail } from './DetailParts'
import type { TaskChatRole, TaskSessionDto, TaskSessionsDto } from '../../../../shared/tasks'

/**
 * The task page's Started in and Sessions rows (`task:sessions`): the chats
 * that worked on the task, in this profile. The page puts both last in the
 * Details list and they render only once the read has data, so their arrival
 * adds rows below what is already there rather than moving anything, and a poll
 * that changes a word changes text in a slot that is already laid out
 * (`ux_rules.md` §1). `ChatSessionValue` is the one drawing of a chat link with
 * its Running/Idle slot, shared with the Chat row.
 */

/** What a chat did on the task, as the Sessions list and the composer's menu name it. */
export const ROLE_WORDS: Record<TaskChatRole, string> = {
  created: 'Created',
  started: 'Picked up',
  reported: 'Reported',
  delegated: 'Delegated here'
}

/**
 * A chat's title as a link, with its Running/Idle word in a fixed-width slot, so
 * a poll that flips the word moves nothing (§1). The Chat row and every session
 * entry draw it here (§13); only the Chat row carries `data-task-session-state`.
 * `running` undefined (not openable) leaves the slot blank.
 */
export function ChatSessionValue({ title, running, onOpen, chatRow = false }: {
  title: string
  running: boolean
  onOpen: () => void
  chatRow?: boolean
}): React.JSX.Element {
  const text = title.trim() || 'New Chat'
  return (
    <span className="flex min-w-0 items-start justify-end gap-1.5">
      <button
        type="button"
        onClick={onOpen}
        title={text}
        className="min-w-0 text-right font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
      >
        {/* Clamped on an inner span: Chromium does not reliably clamp a button's own box. */}
        <span className="line-clamp-2 break-words">{text}</span>
      </button>
      <span {...(chatRow ? { 'data-task-session-state': '' } : {})} className="w-[3.25rem] shrink-0 text-right text-[var(--color-text-muted)]">
        {running ? 'Running' : 'Idle'}
      </span>
    </span>
  )
}

/** A session's name as text (the composer strip's menu, and a session that cannot be opened from here). Only `open` sessions carry a chat id. */
export function sessionText(session: TaskSessionDto): string {
  switch (session.state) {
    case 'open':
      return session.title ?? 'New Chat'
    case 'trash':
      return `${session.title ?? 'New Chat'} (in the Trash)`
    case 'gone':
      return 'A deleted chat'
    case 'other_profile':
      return 'Another profile'
  }
}

/** A session's name: the shared chat link when it can be opened here, else its text with a blank slot. */
function SessionName({ session, onOpen }: { session: TaskSessionDto; onOpen: (chatId: string) => void }): React.JSX.Element {
  if (session.state === 'open' && session.chatId) {
    const chatId = session.chatId
    return <ChatSessionValue title={session.title ?? ''} running={session.running} onOpen={() => onOpen(chatId)} />
  }
  const text = sessionText(session)
  return (
    <span className="flex min-w-0 items-start justify-end gap-1.5">
      <span className="line-clamp-2 min-w-0 break-words text-right" title={text}>{text}</span>
      <span className="w-[3.25rem] shrink-0" aria-hidden="true" />
    </span>
  )
}

/**
 * Started in: the chat the task came from — the one that created it, else the
 * earliest that worked it. Absent (not a dash) when the task has none here and
 * none in another profile.
 */
export function StartedInRow({ data, originChatId, onOpen }: {
  data: TaskSessionsDto | undefined
  /** The chat the Chat row already shows: Started in says nothing when it is the same one (§7). */
  originChatId?: string
  onOpen: (chatId: string) => void
}): React.JSX.Element | null {
  if (!data) return null
  if (data.origin?.chatId && data.origin.chatId === originChatId) return null
  if (!data.origin) {
    return data.otherProfiles > 0 ? <Detail label="Started in">Another profile</Detail> : null
  }
  return (
    <Detail label="Started in" wide>
      <span data-task-started-in className="flex min-w-0 justify-end">
        <SessionName session={data.origin} onOpen={onOpen} />
      </span>
    </Detail>
  )
}

/**
 * Sessions (n): every chat that worked on the task, collapsed by default. The
 * list opens under the row on the user's click — the one way it grows — and
 * each entry has the Chat row's Running/Idle slot, fixed in width.
 */
export function SessionsRow({ taskId, data, onOpen }: {
  taskId: string
  data: TaskSessionsDto | undefined
  onOpen: (chatId: string) => void
}): React.JSX.Element | null {
  // Per task: the page stays mounted across tasks, and another task opens collapsed.
  const [openFor, setOpenFor] = useState<string | null>(null)
  const sessions = data?.sessions ?? []
  if (sessions.length === 0) return null
  const expanded = openFor === taskId
  const count = `${sessions.length} ${sessions.length === 1 ? 'chat' : 'chats'}`
  return (
    <div data-task-sessions className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
      <dt className="shrink-0 text-[10px] uppercase tracking-wide text-[var(--color-text-muted)]">Sessions</dt>
      <dd className="m-0 min-w-0 text-right text-xs text-[var(--color-text-secondary)]">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setOpenFor(expanded ? null : taskId)}
          className="inline-flex items-center justify-end gap-1 font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors"
        >
          {count}
          <ChevronDown size={12} aria-hidden="true" className={`shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </dd>
      {expanded && (
        <dd className="m-0 mt-1.5 basis-full min-w-0 text-xs text-[var(--color-text-secondary)]">
          <ul aria-label="Sessions" className="m-0 list-none space-y-1.5 p-0">
            {sessions.map((session, index) => (
              <li key={session.chatId ?? `${session.state}-${index}`} data-task-session className="flex min-w-0 flex-col items-end">
                <SessionName session={session} onOpen={onOpen} />
                <span className="pr-[calc(3.25rem+0.375rem)] text-[var(--color-text-muted)]">{ROLE_WORDS[session.role]}</span>
              </li>
            ))}
          </ul>
        </dd>
      )}
    </div>
  )
}
