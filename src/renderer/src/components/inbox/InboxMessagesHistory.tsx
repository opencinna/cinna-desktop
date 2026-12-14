import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { MESSAGES_KEY, useMessageHistory } from '../../hooks/useMessages'
import { unwrapIpcError } from '../../utils/ipcError'
import { InboxMessageModal } from './InboxMessageModal'
import { MESSAGE_ROW_BUTTON, MESSAGE_STATE_CHIP, MessageRowLine, historyState } from './MessageRowLine'
import { type UserMessage, type UserMessageMute } from '../../../../shared/messages'

/**
 * The Inbox's **Messages** history (user messages, part B): messages received
 * and handled or archived, and messages sent (`box=sent` read as it opens),
 * newest first. A row opens the message in a modal (`InboxMessageModal`): a
 * sent one as its send card, with **Open origin chat** and **Re-send**; a
 * received one as its Inbox card, with Open origin chat and **Unarchive**.
 * **Muted people** close the list. The opened message is held here, not by
 * its row, so it stays open when its row leaves the list (Unarchive, or a
 * sent message falling out of the box while a Re-send is being edited).
 *
 * No read receipts: a sent message never says whether it was read.
 */

const LINE = 'text-[11px] text-[var(--color-text-muted)]'
const TEXT_ACTION = 'text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors disabled:opacity-60'
export { historyState }

function HistoryRow({ message, now, onOpen }: { message: UserMessage; now: Date; onOpen: (message: UserMessage) => void }): React.JSX.Element {
  return (
    <li data-testid="messages-history-row" data-message-id={message.id}>
      <button type="button" aria-haspopup="dialog" onClick={() => onOpen(message)} className={MESSAGE_ROW_BUTTON}>
        <MessageRowLine message={message} now={now} trailing={<span className={MESSAGE_STATE_CHIP}>{historyState(message)}</span>} />
      </button>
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
  const messages = history.data?.messages
  // The opened message: kept as the history last had it, so the modal outlives its row.
  const [opened, setOpened] = useState<UserMessage | null>(null)
  const fresh = opened ? messages?.find((message) => message.id === opened.id) : undefined
  useEffect(() => {
    if (fresh && fresh !== opened) setOpened(fresh)
  }, [fresh, opened])
  const current = fresh ?? opened
  // A message of the opened one's thread opens as the history has it, where it has it (archived, origin).
  const open = (message: UserMessage): void => setOpened(messages?.find((row) => row.id === message.id) ?? message)
  const modal = current && <InboxMessageModal message={current} now={now} onOpen={open} onClose={() => setOpened(null)} />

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
      <>
        <div data-testid="messages-history" role="alert" className="py-8 text-center text-xs text-[var(--color-text-muted)]">
          {unwrapIpcError(history.error, 'Messages couldn’t be read.')}
        </div>
        {modal}
      </>
    )
  }
  const { mutes, error } = history.data
  return (
    <div data-testid="messages-history" className="space-y-2">
      {history.data.messages.length === 0 ? (
        <p className="py-6 text-center text-xs text-[var(--color-text-muted)]">No handled, archived or sent messages yet.</p>
      ) : (
        <ul className="space-y-0.5">
          {history.data.messages.map((message) => <HistoryRow key={message.id} message={message} now={now} onOpen={open} />)}
        </ul>
      )}
      {error && (
        <div className="flex items-center gap-2 text-[11px] text-[var(--color-text-muted)]">
          <AlertTriangle size={12} className="shrink-0 text-[var(--color-warning)]" />
          <span>{error}</span>
        </div>
      )}
      {mutes.length > 0 && <MutedPeople mutes={mutes} />}
      {modal}
    </div>
  )
}
