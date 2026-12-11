import { useEffect, useMemo, useState } from 'react'
import { FileText, Search, Send, X } from 'lucide-react'
import { NoticeButton, StableLabel } from '../chat/ComposerNoticePanel'
import { ambientMeshStyle } from '../ui/ambientMesh'
import { unwrapIpcError } from '../../utils/ipcError'
import { useMessageApproval } from '../../hooks/useMessages'
import {
  MESSAGE_LIMITS,
  recipientLabel,
  utf8Length,
  type MessageApprovalEdits,
  type MessageApprovalSummary,
  type MessageRecipient
} from '../../../../shared/messages'

const LINE = 'text-[11px] text-[var(--color-text-secondary)]'
const MUTED = 'text-[var(--color-text-muted)]'
const FIELD =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[12px] text-[var(--color-text)] ' +
  'placeholder:text-[var(--color-text-muted)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]'

/** Code points, as core counts title and summary. */
const chars = (text: string): number => [...text].length

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`
}

/** A field's label with its counter, always in the same slot while editing, so typing moves nothing (UX rule 1). */
function FieldLabel({ htmlFor, label, count, max, unit }: { htmlFor: string; label: string; count: number; max: number; unit?: string }): React.JSX.Element {
  const over = count > max
  return (
    <div className="mb-0.5 mt-2 flex items-baseline justify-between">
      <label htmlFor={htmlFor} className={LINE}>{label}</label>
      <span data-testid={`${htmlFor}-count`} className={`tabular-nums text-[10px] ${over ? 'text-[var(--color-danger)]' : MUTED}`}>
        {count.toLocaleString('en-US')}/{max.toLocaleString('en-US')}{unit ? ` ${unit}` : ''}
      </span>
    </div>
  )
}

/**
 * The people core's search finds, in a box of fixed height: typing changes
 * what is in it, never its size (UX rule 1). Debounced; two characters at least.
 */
function RecipientPicker({ requestId, candidates, selected, onPick }: {
  requestId: string
  candidates: MessageRecipient[]
  selected: MessageRecipient | null
  onPick: (person: MessageRecipient) => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<MessageRecipient[] | null>(null)
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setFound(null)
      setNote(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      window.api.messages
        .searchUsers(q)
        .then((outcome) => {
          if (cancelled) return
          if (outcome.ok) {
            setFound(outcome.people)
            setNote(outcome.people.length ? null : `No one matches “${q}”.`)
          } else {
            setFound([])
            setNote(outcome.message)
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setFound([])
            setNote(unwrapIpcError(err, 'Could not search.'))
          }
        })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query])
  const people = found ?? candidates
  const inputId = `${requestId}-recipient-search`
  return (
    <div className="mt-1">
      <div className="relative">
        <Search size={12} aria-hidden="true" className={`pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 ${MUTED}`} />
        <input id={inputId} data-testid="message-recipient-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          aria-label="Search people by name or email" placeholder="Search by name or email" className={`${FIELD} pl-6`} />
      </div>
      <div role="listbox" aria-label="People" data-testid="message-recipient-results"
        className="mt-1 h-20 overflow-y-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] py-0.5">
        {people.map((person) => (
          <button key={person.id} type="button" role="option" aria-selected={selected?.id === person.id}
            data-testid="message-recipient-option" onClick={() => onPick(person)}
            className={`flex w-full items-center px-2 py-0.5 text-left text-[12px] hover:bg-[var(--color-bg-hover)] ${selected?.id === person.id ? 'text-[var(--color-accent)]' : 'text-[var(--color-text)]'}`}>
            <span className="truncate">{recipientLabel(person)}</span>
          </button>
        ))}
        {people.length === 0 && <div className={`px-2 py-0.5 ${LINE}`}>{note ?? 'Type at least two letters of a name or email.'}</div>}
      </div>
    </div>
  )
}

/**
 * An agent asks to send a message (user messages D2): who it goes to, the
 * title and summary, the brief for their agent in full, the files — and
 * Don't send / Edit / Send. The call waits on this card, in the transcript and in
 * the Inbox alike. Edit turns the text editable and lets files be removed,
 * never added. A refused send says why under the buttons and the card stays.
 */
export function MessageApprovalCard({ summary, onAnswered }: {
  summary: MessageApprovalSummary
  /** Sent, declined or failed for good: the sentence that settled it (the Inbox keeps its row with it). */
  onAnswered?: (sentence: string) => void
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [picked, setPicked] = useState<MessageRecipient | null>(null)
  const [title, setTitle] = useState(summary.title)
  const [text, setText] = useState(summary.summary)
  const [body, setBody] = useState(summary.body)
  const [removed, setRemoved] = useState<Set<string>>(new Set())
  const [changing, setChanging] = useState(false)
  const [pending, setPending] = useState<'send' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const recipient = picked ?? summary.recipient
  const busy = pending !== null || summary.busy
  const files = summary.files.filter((file) => !removed.has(file.path))
  const bodyBytes = useMemo(() => utf8Length(body), [body])
  const invalid = editing && (!title.trim() || chars(title) > MESSAGE_LIMITS.titleChars || !text.trim() || chars(text) > MESSAGE_LIMITS.summaryChars || bodyBytes > MESSAGE_LIMITS.bodyBytes)
  const canSend = recipient !== null && !invalid && !busy
  const shownError = error ?? summary.error
  const id = summary.requestId

  const edits = (): MessageApprovalEdits | undefined => {
    const next: MessageApprovalEdits = {}
    if (picked) next.recipient = picked
    if (editing) {
      if (title !== summary.title) next.title = title
      if (text !== summary.summary) next.summary = text
      if (body !== summary.body) next.body = body
      if (removed.size > 0) next.files = files.map((file) => file.path)
    }
    return Object.keys(next).length ? next : undefined
  }

  const revert = (): void => {
    if (busy) return
    setTitle(summary.title)
    setText(summary.summary)
    setBody(summary.body)
    setRemoved(new Set())
    setPicked(null)
    setChanging(false)
    setEditing(false)
  }

  const answer = async (action: 'send' | 'cancel'): Promise<void> => {
    if (busy || (action === 'send' && !canSend)) return
    setPending(action)
    setError(null)
    try {
      const result = await window.api.messages.answerApproval({ requestId: id, action, ...(action === 'send' ? { edits: edits() } : {}) })
      if (!result.ok) setError(result.message)
      else onAnswered?.(result.message)
    } catch (err) {
      setError(unwrapIpcError(err, 'Could not answer the request.'))
    } finally {
      setPending(null)
    }
  }

  return (
    <div role="group" aria-label={`Message to send: ${summary.title}`} data-message-approval={id} data-testid="message-approval-card"
      data-tone="ask" style={ambientMeshStyle(id)}
      className="ambient-block max-w-lg rounded-lg border border-[var(--color-accent)]/40 px-3.5 py-3">
      <div className="flex items-center gap-2">
        <Send size={14} aria-hidden="true" className="shrink-0 text-[var(--color-accent)]" />
        <div className={`min-w-0 flex-1 truncate ${LINE}`}>{summary.agentName} wants to send a message</div>
      </div>

      <div className="mt-2 flex items-baseline gap-1.5 text-[12px]">
        <span className={LINE}>To</span>
        <span data-testid="message-recipient" className={`min-w-0 truncate ${recipient ? 'font-medium text-[var(--color-text)]' : MUTED}`}>
          {recipient ? recipientLabel(recipient) : summary.to}
        </span>
        {editing && summary.recipient && !summary.replyTo && !changing && (
          <button type="button" data-testid="message-recipient-change" onClick={() => setChanging(true)}
            className="shrink-0 text-[11px] font-medium text-[var(--color-accent)] transition-colors hover:text-[var(--color-accent-hover)]">
            Change
          </button>
        )}
      </div>
      {/* Kept after a pick, unchanged, so nothing below it moves. */}
      {!summary.recipient && summary.recipientNote && <div data-testid="message-recipient-note" className={`mt-0.5 ${LINE}`}>{summary.recipientNote}</div>}
      {/* A reply goes to the sender of the opened message: no picker there. A resolved recipient shows it only on Change. */}
      {(!summary.recipient || (editing && !summary.replyTo && changing)) && (
        <RecipientPicker requestId={id} candidates={summary.candidates} selected={picked} onPick={setPicked} />
      )}

      {editing ? (
        <>
          <FieldLabel htmlFor={`${id}-title`} label="Title" count={chars(title)} max={MESSAGE_LIMITS.titleChars} />
          <input id={`${id}-title`} data-testid="message-edit-title" value={title} onChange={(event) => setTitle(event.target.value)} className={FIELD} />
          <FieldLabel htmlFor={`${id}-summary`} label="Summary" count={chars(text)} max={MESSAGE_LIMITS.summaryChars} />
          <textarea id={`${id}-summary`} data-testid="message-edit-summary" value={text} onChange={(event) => setText(event.target.value)} rows={3} className={`${FIELD} resize-none`} />
          <FieldLabel htmlFor={`${id}-body`} label="Brief for their agent" count={Math.ceil(bodyBytes / 1024)} max={MESSAGE_LIMITS.bodyBytes / 1024} unit="KB" />
          <textarea id={`${id}-body`} data-testid="message-edit-body" value={body} onChange={(event) => setBody(event.target.value)} rows={8} className={`${FIELD} resize-y font-mono text-[11px]`} />
        </>
      ) : (
        <>
          <div data-testid="message-title" className="mt-2 break-words text-[13px] font-medium text-[var(--color-text)]">{summary.title}</div>
          <p data-testid="message-summary" className="mt-0.5 whitespace-pre-wrap break-words text-[12px] text-[var(--color-text-secondary)]">{summary.summary}</p>
          {summary.body && (
            <>
              <div className={`mt-2 ${LINE}`}>Brief for their agent</div>
              <div data-testid="message-body" tabIndex={0} aria-label="Brief for their agent"
                className="mt-0.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono text-[11px] text-[var(--color-text)]">
                {summary.body}
              </div>
            </>
          )}
        </>
      )}

      {summary.files.length > 0 && (
        <div role="list" aria-label="Files to send" className="mt-2 max-h-28 overflow-y-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] py-1">
          {files.map((file) => (
            <div key={file.path} role="listitem" data-testid="message-file" className="flex items-center gap-2 px-2 py-px text-[11px]">
              <FileText size={11} aria-hidden="true" className={`shrink-0 ${MUTED}`} />
              <span className="min-w-0 flex-1 truncate font-mono text-[var(--color-text)]">{file.path}</span>
              <span className={`shrink-0 text-[10px] ${MUTED}`}>{formatBytes(file.size)}</span>
              {editing && (
                <button type="button" aria-label={`Remove ${file.path}`} title={`Remove ${file.path}`} data-testid="message-file-remove"
                  onClick={() => setRemoved(new Set([...removed, file.path]))}
                  className={`shrink-0 rounded p-0.5 ${MUTED} hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]`}>
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </div>
          ))}
          {files.length === 0 && <div className={`px-2 ${LINE}`}>No files</div>}
        </div>
      )}

      <p data-testid="message-storage-note" className={`mt-2 text-[10px] ${MUTED}`}>Messages are stored on your Cinna server and readable by it.</p>
      <div className="mt-1.5 flex justify-end gap-1.5">
        <NoticeButton data-testid="message-cancel" aria-disabled={busy || undefined} onClick={() => void answer('cancel')}>
          <StableLabel label="Don't send" pending={pending === 'cancel'} pendingLabel="Declining…" />
        </NoticeButton>
        {editing && (
          <NoticeButton data-testid="message-revert" aria-disabled={busy || undefined} onClick={revert}>
            Revert
          </NoticeButton>
        )}
        <NoticeButton data-testid="message-edit" aria-pressed={editing} aria-disabled={busy || editing || undefined} onClick={() => { if (!busy) setEditing(true) }}>
          Edit
        </NoticeButton>
        <NoticeButton data-testid="message-send" className="composer-notice-button-primary" aria-disabled={!canSend || undefined} aria-busy={pending === 'send' || summary.busy || undefined}
          title={recipient ? `Send to ${recipientLabel(recipient)}` : 'Pick who receives it first'} onClick={() => void answer('send')}>
          <StableLabel label="Send" pending={pending === 'send' || summary.busy} pendingLabel="Sending…" />
        </NoticeButton>
      </div>
      {shownError && <p role="alert" data-testid="message-error" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{shownError}</p>}
    </div>
  )
}

/**
 * The Inbox row of a `msg_…` ask: the same card as the transcript's, read by
 * its address. Once it no longer waits (another window answered, the turn
 * ended), the row's own rendering (`fallback`) stands until the row settles.
 */
export function MessageApprovalForRequest({ requestId, fallback, onAnswered }: {
  requestId: string
  fallback: React.ReactNode
  onAnswered?: (sentence: string) => void
}): React.JSX.Element {
  const { approval, loading } = useMessageApproval(requestId)
  if (approval) return <MessageApprovalCard summary={approval} onAnswered={onAnswered} />
  // Nothing while it loads, so the generic question never flashes before the card.
  return <>{loading ? null : fallback}</>
}
