import { ArrowDownLeft, ArrowUpRight } from 'lucide-react'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import type { UserMessage } from '../../../../shared/messages'
import { PersonName } from '../messages/PersonName'

/**
 * A user message as one line (`ux_rules.md` §13, one row per object type):
 * direction, the other person (name and email), the title and when. The Messages history's
 * rows and the opened message's Conversation are drawn with it; the button
 * around it opens the message.
 */

/** The row's button: the whole line opens the message. */
export const MESSAGE_ROW_BUTTON =
  'flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-[var(--color-bg-hover)] disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent'

/** A message's state as a pill: the history row's trailing chip and the opened message's header. */
export const MESSAGE_STATE_CHIP =
  'shrink-0 rounded px-1.5 py-px text-[10px] font-medium border border-[var(--color-border)] text-[var(--color-text-secondary)]'

/** The state a history row shows: sent, archived or handled. Never "read". */
export function historyState(message: Pick<UserMessage, 'direction' | 'archived' | 'handledAt'>): 'Sent' | 'Archived' | 'Handled' {
  if (message.archived) return 'Archived'
  return message.direction === 'sent' ? 'Sent' : 'Handled'
}

export function MessageRowLine({ message, now, trailing }: {
  message: Pick<UserMessage, 'direction' | 'sender' | 'recipient' | 'title' | 'createdAt'>
  now: Date
  /** After the time (the history's state chip). */
  trailing?: React.ReactNode
}): React.JSX.Element {
  const sent = message.direction === 'sent'
  const person = sent ? message.recipient : message.sender
  const Direction = sent ? ArrowUpRight : ArrowDownLeft
  return (
    <>
      <Direction size={12} aria-label={sent ? 'Sent' : 'Received'} className="shrink-0 text-[var(--color-text-muted)]" />
      <PersonName person={person} className="w-56 shrink-0 truncate text-[12px] text-[var(--color-text-secondary)]" />
      <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text)]">{message.title}</span>
      <span className="shrink-0 text-[11px] text-[var(--color-text-muted)]">{formatRelativeFromDate(new Date(message.createdAt), now)}</span>
      {trailing}
    </>
  )
}
