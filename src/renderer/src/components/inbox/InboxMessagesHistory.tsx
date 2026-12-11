import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ArrowDownLeft, ArrowUpRight, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { MESSAGES_KEY, useMessageHistory, useMessageThread } from '../../hooks/useMessages'
import { useChatStore } from '../../stores/chat.store'
import { navigate, useUIStore } from '../../stores/ui.store'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import { unwrapIpcError } from '../../utils/ipcError'
import { MessageFileChips } from './InboxUserMessageCard'
import { personName, type UserMessage, type UserMessageMute } from '../../../../shared/messages'

/**
 * The Inbox's **Messages** history (user messages, part B): messages received
 * and handled or archived, and messages sent (`box=sent` read as it opens),
 * newest first. A row expands in place into its thread, oldest first, with an
 * **Unarchive** for an archived one and the way back to the chat it was sent
 * from where this computer knows it. **Muted people** close the list.
 *
 * No read receipts: a sent message never says whether it was read.
 */

const LINE = 'text-[11px] text-[var(--color-text-muted)]'
const TEXT_ACTION = 'text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors disabled:opacity-60'
const CHIP = 'shrink-0 rounded px-1.5 py-px text-[10px] font-medium border border-[var(--color-border)] text-[var(--color-text-secondary)]'

/** The state a history row shows: sent, archived or handled. Never "read". */
export function historyState(message: Pick<UserMessage, 'direction' | 'archived' | 'handledAt'>): 'Sent' | 'Archived' | 'Handled' {
  if (message.archived) return 'Archived'
  return message.direction === 'sent' ? 'Sent' : 'Handled'
}

function OpenOriginChat({ chatId }: { chatId: string }): React.JSX.Element {
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  return (
    <button type="button" data-testid="messages-history-origin" className={TEXT_ACTION} onClick={() => navigate(() => {
      setActiveChatId(chatId)
      setActiveView('chat')
    })}>
      Open the chat it was sent from
    </button>
  )
}

function Thread({ message }: { message: UserMessage }): React.JSX.Element {
  const queryClient = useQueryClient()
  const thread = useMessageThread(message.threadId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const unarchive = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.messages.archive(message.id, false)
      if (!result.ok) setError(result.message)
      else void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'history'] })
    } catch (err) {
      setError(unwrapIpcError(err, 'It couldn’t be unarchived.'))
    } finally {
      setBusy(false)
    }
  }
  const data = thread.data
  return (
    <div data-testid="messages-history-thread" className="mt-1 border-l border-[var(--color-border)] pl-3">
      {thread.isPending ? (
        <div className={`flex items-center gap-1.5 py-1 ${LINE}`}><Loader2 size={12} className="animate-spin" />Loading…</div>
      ) : !data || !data.ok ? (
        <p role="alert" className="py-1 text-[11px] text-[var(--color-danger)]">
          {data && !data.ok ? data.message : unwrapIpcError(thread.error, 'The conversation couldn’t be read.')}
        </p>
      ) : (
        <ol className="space-y-2 py-1">
          {data.messages.map((item) => (
            <li key={item.id}>
              <div className={LINE}>
                {item.direction === 'sent' ? `You to ${personName(item.recipient)}` : `${personName(item.sender)} to you`}
                {' · '}{formatRelativeFromDate(new Date(item.createdAt), new Date())}
              </div>
              <div className="text-[12px] font-medium text-[var(--color-text)]">{item.title}</div>
              {/* A web reply's body is empty: its summary is the text. */}
              {item.summary && <div className="whitespace-pre-wrap break-words text-[12px] text-[var(--color-text)]">{item.summary}</div>}
              <MessageFileChips messageId={item.id} files={item.files} />
            </li>
          ))}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-x-3 pb-1">
        {message.archived && message.direction === 'received' && (
          <button type="button" data-testid="messages-history-unarchive" className={TEXT_ACTION} disabled={busy} onClick={() => void unarchive()}>
            {busy ? 'Unarchiving…' : 'Unarchive'}
          </button>
        )}
        {message.originChatId && <OpenOriginChat chatId={message.originChatId} />}
      </div>
      {error && <p role="alert" className="pb-1 text-[11px] text-[var(--color-danger)]">{error}</p>}
    </div>
  )
}

function HistoryRow({ message, now }: { message: UserMessage; now: Date }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const person = message.direction === 'sent' ? personName(message.recipient) : personName(message.sender)
  const Direction = message.direction === 'sent' ? ArrowUpRight : ArrowDownLeft
  return (
    <li data-testid="messages-history-row" data-message-id={message.id}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-[var(--color-bg-hover)]"
      >
        {open ? <ChevronDown size={12} className="shrink-0 text-[var(--color-text-muted)]" /> : <ChevronRight size={12} className="shrink-0 text-[var(--color-text-muted)]" />}
        <Direction size={12} aria-label={message.direction === 'sent' ? 'Sent' : 'Received'} className="shrink-0 text-[var(--color-text-muted)]" />
        <span className="w-28 shrink-0 truncate text-[12px] text-[var(--color-text-secondary)]">{person}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text)]">{message.title}</span>
        <span className={`${LINE} shrink-0`}>{formatRelativeFromDate(new Date(message.createdAt), now)}</span>
        <span className={CHIP}>{historyState(message)}</span>
      </button>
      {open && <Thread message={message} />}
    </li>
  )
}

function MutedPeople({ mutes }: { mutes: UserMessageMute[] }): React.JSX.Element {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const unmute = async (userId: string): Promise<void> => {
    setBusy(userId)
    setError(null)
    try {
      const result = await window.api.messages.mute(userId, false)
      if (!result.ok) setError(result.message)
      else void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'history'] })
    } catch (err) {
      setError(unwrapIpcError(err, 'That person couldn’t be unmuted.'))
    } finally {
      setBusy(null)
    }
  }
  return (
    <section data-testid="messages-muted" className="pt-2">
      <h2 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Muted people</h2>
      {mutes.length === 0 ? (
        <p className={LINE}>Nobody is muted.</p>
      ) : (
        <ul className="space-y-0.5">
          {mutes.map((mute) => (
            <li key={mute.user.id} className="flex items-center justify-between gap-2 px-1.5 py-0.5">
              <span className="min-w-0 truncate text-[12px] text-[var(--color-text)]">
                {mute.user.name}{mute.user.name !== mute.user.email && <span className="text-[var(--color-text-muted)]"> {mute.user.email}</span>}
              </span>
              <button type="button" data-testid="messages-unmute" aria-label={`Unmute ${mute.user.name}`} className={TEXT_ACTION}
                disabled={busy !== null} onClick={() => void unmute(mute.user.id)}>
                {busy === mute.user.id ? 'Unmuting…' : 'Unmute'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>}
    </section>
  )
}

export function InboxMessagesHistory({ now }: { now: Date }): React.JSX.Element {
  const history = useMessageHistory(true)
  if (history.isPending) {
    return (
      <div data-testid="messages-history" className="flex items-center justify-center py-12 text-xs text-[var(--color-text-muted)]">
        <Loader2 size={14} className="animate-spin mr-2" />
        Loading…
      </div>
    )
  }
  if (!history.data) {
    return (
      <div data-testid="messages-history" role="alert" className="py-8 text-center text-xs text-[var(--color-text-muted)]">
        {unwrapIpcError(history.error, 'Messages couldn’t be read.')}
      </div>
    )
  }
  const { messages, mutes, error } = history.data
  return (
    <div data-testid="messages-history" className="space-y-2">
      {messages.length === 0 ? (
        <p className="py-6 text-center text-xs text-[var(--color-text-muted)]">No handled, archived or sent messages yet.</p>
      ) : (
        <ul className="space-y-0.5">
          {messages.map((message) => <HistoryRow key={message.id} message={message} now={now} />)}
        </ul>
      )}
      {error && (
        <div className="flex items-center gap-2 text-[11px] text-[var(--color-text-muted)]">
          <AlertTriangle size={12} className="shrink-0 text-[var(--color-warning)]" />
          <span>{error}</span>
        </div>
      )}
      {mutes.length > 0 && <MutedPeople mutes={mutes} />}
    </div>
  )
}
