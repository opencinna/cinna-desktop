import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, CircleSlash, Download, FileText, Loader2, Pencil, Search, Send, Undo2, X } from 'lucide-react'
import { StableLabel } from '../chat/ComposerNoticePanel'
import { ambientMeshStyle } from '../ui/ambientMesh'
import { MENU_ITEM_DISABLED, SEPARATOR, SPLIT_PRIMARY_CHEVRON, SPLIT_PRIMARY_MAIN, SPLIT_PRIMARY_SHELL } from '../ui/buttonClasses'
import { CONTEXT_MENU_ITEM, ContextMenu } from '../ui/ContextMenu'
import { MENU_ITEM, MENU_SURFACE } from '../ui/menuClasses'
import { usePopover } from '../ui/usePopover'
import { unwrapIpcError } from '../../utils/ipcError'
import { previewKindFor } from '../../../../shared/filePreview'
import { MESSAGE_LIMITS, recipientLabel, utf8Length, type MessageRecipient } from '../../../../shared/messages'

const LINE = 'text-[11px] text-[var(--color-text-secondary)]'
const MUTED = 'text-[var(--color-text-muted)]'
/** A file pill: the Inbox card's file chip (`MessageFileChips`), so a file looks the same sent and received. */
const FILE_PILL =
  'inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-1.5 py-0.5 text-[11px] text-[var(--color-text)] transition-colors'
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

/** One file of the card: `key` addresses it in edits (a path, or core's file id), `label` is what is shown. */
export interface MessageComposeFile {
  key: string
  label: string
  size: number
  /** Its type where the holder knows it; otherwise whether it previews follows from `label`'s extension. */
  mimeType?: string
}

/** What a message to approve shows, whoever holds it: an agent's pending `messages_send`, or a draft on core. */
export interface MessageComposeView {
  /** Unique on screen: element ids and the mesh are derived from it. */
  id: string
  /** The line beside the icon ("Researcher wants to send a message"). */
  heading: string
  /** The agent's `to`, as written. */
  to: string
  recipient: MessageRecipient | null
  /** Who receives it is not settled: the picker shows (and stays after a pick, so nothing below it moves). */
  recipientUnsettled: boolean
  candidates: MessageRecipient[]
  recipientNote: string | null
  title: string
  summary: string
  body: string
  files: MessageComposeFile[]
  /** The opened message this answers: no picker, no Change. */
  replyTo: string | null
  /** A Send is under way somewhere else (another window). */
  busy: boolean
  /** The owner is saving something Send depends on (a recipient pick): Send and Don't send wait, in place and with their own labels. */
  holding?: boolean
  /** A sentence held by the owner of the card (the last refusal); the card's own wins while it has one. */
  error: string | null
}

/** Edit's changes, in the card's terms; the holder turns them into its own request. */
export interface MessageComposeEdits {
  recipient?: MessageRecipient
  title?: string
  summary?: string
  body?: string
  /** Keys of the files removed in Edit. */
  removedFiles?: string[]
}

/**
 * The look and the editing of a message waiting for its owner: who it goes
 * to, the title and summary, the brief for their agent in full, the files —
 * and one split button at the agent header's size: Send, with Edit, Revert
 * and Don't send behind its chevron. Edit
 * turns the text editable and lets files be removed, never added. A file row
 * previews a file the app can show and saves any other; its right-click menu
 * offers Download either way. The holder answers (`onAnswer`); a refusal is
 * said under the buttons and the card stays (UX rule 6).
 */
export function MessageComposeCard({ view, onAnswer, onPickRecipient, onPreviewFile, onDownloadFile, compact, fill, rootProps }: {
  view: MessageComposeView
  /** Send (with the edits) or Don't send. Resolves to the sentence to show under the buttons, or null. Never rejects on purpose. */
  onAnswer: (action: 'send' | 'cancel', edits: MessageComposeEdits | undefined) => Promise<string | null>
  /** Someone was picked while the recipient was unsettled (not a Change in Edit). */
  onPickRecipient?: (person: MessageRecipient) => void
  /**
   * A previewable file's row opens the in-app preview. Resolves to why it
   * couldn't, or null. Absent (with {@link onDownloadFile}): rows are plain text.
   */
  onPreviewFile?: (key: string) => Promise<string | null>
  /** Any other file's row, and the row menu's Download: a copy saved where the person chooses. Resolves to why it couldn't, or null. */
  onDownloadFile?: (key: string) => Promise<string | null>
  /** Leaves out the brief until Edit (a list row). */
  compact?: boolean
  /** The card fills its container instead of stopping at a reading width (inside a row that sets the width). */
  fill?: boolean
  /** The root's test id and data attributes. */
  rootProps: { 'data-testid': string } & Record<`data-${string}`, string>
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [picked, setPicked] = useState<MessageRecipient | null>(null)
  // What the user typed, or null for a field they have not touched: an untouched field follows the
  // card's view, so when the holder swaps in a newer version of the draft the edits stay and the rest updates.
  const [titleEdit, setTitle] = useState<string | null>(null)
  const [textEdit, setText] = useState<string | null>(null)
  const [bodyEdit, setBody] = useState<string | null>(null)
  const title = titleEdit ?? view.title
  const text = textEdit ?? view.summary
  const body = bodyEdit ?? view.body
  const [removed, setRemoved] = useState<Set<string>>(new Set())
  const [changing, setChanging] = useState(false)
  const [pending, setPending] = useState<'send' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The file being opened, and why the last one couldn't be; neither touches the card's own answer. */
  const [opening, setOpening] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const actions = usePopover<HTMLButtonElement>('below-right')
  const [menu, setMenu] = useState<{ file: MessageComposeFile; x: number; y: number; anchor: HTMLElement } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const fileActions = onPreviewFile !== undefined && onDownloadFile !== undefined
  const previewable = (file: MessageComposeFile): boolean => previewKindFor(file.label, file.mimeType) !== null

  const recipient = picked ?? view.recipient
  const busy = pending !== null || view.busy || view.holding === true
  const files = view.files.filter((file) => !removed.has(file.key))
  const bodyBytes = useMemo(() => utf8Length(body), [body])
  const invalid = editing && (!title.trim() || chars(title) > MESSAGE_LIMITS.titleChars || !text.trim() || chars(text) > MESSAGE_LIMITS.summaryChars || bodyBytes > MESSAGE_LIMITS.bodyBytes)
  const canSend = recipient !== null && !invalid && !busy
  const shownError = error ?? view.error
  const id = view.id

  const edits = (): MessageComposeEdits | undefined => {
    const next: MessageComposeEdits = {}
    if (picked) next.recipient = picked
    if (editing) {
      if (titleEdit !== null && titleEdit !== view.title) next.title = titleEdit
      if (textEdit !== null && textEdit !== view.summary) next.summary = textEdit
      if (bodyEdit !== null && bodyEdit !== view.body) next.body = bodyEdit
      const gone = view.files.filter((file) => removed.has(file.key)).map((file) => file.key)
      if (gone.length > 0) next.removedFiles = gone
    }
    return Object.keys(next).length ? next : undefined
  }

  const revert = (): void => {
    if (busy) return
    setTitle(null)
    setText(null)
    setBody(null)
    setRemoved(new Set())
    setFileError(null)
    setPicked(null)
    setChanging(false)
    setEditing(false)
  }

  const pick = (person: MessageRecipient): void => {
    setPicked(person)
    if (view.recipientUnsettled) onPickRecipient?.(person)
  }

  const answer = async (action: 'send' | 'cancel'): Promise<void> => {
    if (busy || (action === 'send' && !canSend)) return
    setPending(action)
    setError(null)
    setFileError(null)
    try {
      setError(await onAnswer(action, action === 'send' ? edits() : undefined))
    } catch (err) {
      setError(unwrapIpcError(err, 'Could not answer the request.'))
    } finally {
      setPending(null)
    }
  }

  // One at a time: a click while any file is on its way is ignored.
  const fileStep = async (file: MessageComposeFile, step: 'preview' | 'download'): Promise<void> => {
    const handler = step === 'preview' ? onPreviewFile : onDownloadFile
    if (!handler || opening !== null) return
    setOpening(file.key)
    setFileError(null)
    const failed = (why: string): void => setFileError(`${file.label}: ${why}`)
    try {
      const why = await handler(file.key)
      if (why) failed(why)
    } catch (err) {
      failed(unwrapIpcError(err, step === 'preview' ? 'The preview couldn’t be opened.' : 'The file couldn’t be saved.'))
    } finally {
      setOpening(null)
    }
  }

  const showBody = !compact

  return (
    <div role="group" aria-label={`Message to send: ${view.title}`} {...rootProps}
      data-tone="ask" style={ambientMeshStyle(id)}
      className={`ambient-block ${fill ? '' : 'max-w-lg '}rounded-lg border border-[var(--color-accent)]/40 px-3.5 py-3`}>
      <div className="flex items-center gap-2">
        <Send size={14} aria-hidden="true" className="shrink-0 text-[var(--color-accent)]" />
        <div className={`min-w-0 flex-1 truncate ${LINE}`}>{view.heading}</div>
      </div>

      <div className="mt-2 flex items-baseline gap-1.5 text-[12px]">
        <span className={LINE}>To</span>
        <span data-testid="message-recipient" className={`min-w-0 truncate ${recipient ? 'font-medium text-[var(--color-text)]' : MUTED}`}>
          {recipient ? recipientLabel(recipient) : view.to}
        </span>
        {editing && !view.recipientUnsettled && view.recipient && !view.replyTo && !changing && (
          <button type="button" data-testid="message-recipient-change" onClick={() => setChanging(true)}
            className="shrink-0 text-[11px] font-medium text-[var(--color-accent)] transition-colors hover:text-[var(--color-accent-hover)]">
            Change
          </button>
        )}
      </div>
      {/* Kept after a pick, unchanged, so nothing below it moves. */}
      {view.recipientUnsettled && view.recipientNote && <div data-testid="message-recipient-note" className={`mt-0.5 ${LINE}`}>{view.recipientNote}</div>}
      {/* A reply goes to the sender of the opened message: no picker there. A resolved recipient shows it only on Change. */}
      {(view.recipientUnsettled || (editing && !view.replyTo && changing)) && (
        <RecipientPicker requestId={id} candidates={view.candidates} selected={picked} onPick={pick} />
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
          <div data-testid="message-title" className="mt-2 break-words text-[13px] font-medium text-[var(--color-text)]">{view.title}</div>
          <p data-testid="message-summary" className="mt-0.5 whitespace-pre-wrap break-words text-[12px] text-[var(--color-text-secondary)]">{view.summary}</p>
          {showBody && view.body && (
            <>
              <div className={`mt-2 ${LINE}`}>Brief for their agent</div>
              <div data-testid="message-body" tabIndex={0} aria-label="Brief for their agent"
                className="mt-0.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono text-[11px] text-[var(--color-text)]">
                {view.body}
              </div>
            </>
          )}
        </>
      )}

      {/* The files as pills, as a received message's chips and a chat's attachments show them. */}
      {view.files.length > 0 && (
        <div role="list" aria-label="Files to send" className="mt-2 flex flex-wrap gap-1.5">
          {files.map((file) => {
            const icon = opening === file.key
              ? <Loader2 size={11} aria-hidden="true" data-testid="message-file-busy" className={`shrink-0 animate-spin ${MUTED}`} />
              : <FileText size={11} aria-hidden="true" className={`shrink-0 ${MUTED}`} />
            const body = (
              <>
                {icon}
                <span className="truncate">{file.label}</span>
                <span className={`shrink-0 tabular-nums ${MUTED}`}>{formatBytes(file.size)}</span>
              </>
            )
            const verb = previewable(file) ? 'Preview' : 'Save'
            return (
              <div key={file.key} role="listitem" data-testid="message-file" className={`${FILE_PILL} ${fileActions ? 'hover:bg-[var(--color-bg-hover)]' : ''}`}>
                {fileActions ? (
                  <button type="button" aria-label={`${verb} ${file.label}`} title={`${verb} ${file.label}`} data-testid="message-draft-file-open" aria-busy={opening === file.key || undefined}
                    onClick={() => void fileStep(file, verb === 'Preview' ? 'preview' : 'download')}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      const rect = event.currentTarget.getBoundingClientRect()
                      setMenu({ file, x: event.clientX || rect.left, y: event.clientY || rect.bottom, anchor: event.currentTarget })
                    }}
                    className="inline-flex min-w-0 items-center gap-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]">
                    {body}
                  </button>
                ) : (
                  <span className="inline-flex min-w-0 items-center gap-1">{body}</span>
                )}
                {editing && (
                  <button type="button" aria-label={`Remove ${file.label}`} title={`Remove ${file.label}`} data-testid="message-file-remove"
                    onClick={() => {
                      setRemoved(new Set([...removed, file.key]))
                      setFileError(null)
                    }}
                    className={`-mr-0.5 shrink-0 rounded p-px ${MUTED} hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]`}>
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
            )
          })}
          {files.length === 0 && <div className={LINE}>No files</div>}
        </div>
      )}

      <p data-testid="message-storage-note" className={`mt-2 text-[10px] ${MUTED}`}>Messages are stored on your Cinna server and readable by it.</p>
      <div className="mt-1.5 flex justify-end">
        <div className={SPLIT_PRIMARY_SHELL}>
          <button type="button" data-testid="message-send" className={SPLIT_PRIMARY_MAIN} aria-disabled={!canSend || undefined} aria-busy={pending === 'send' || view.busy || undefined}
            title={recipient ? `Send to ${recipientLabel(recipient)}` : 'Pick who receives it first'} onClick={() => void answer('send')}>
            <StableLabel label="Send" pending={pending === 'send' || view.busy} pendingLabel="Sending…" />
          </button>
          <button ref={actions.triggerRef} type="button" data-testid="message-more-actions" aria-haspopup="menu" aria-expanded={actions.open}
            aria-busy={pending === 'cancel' || undefined} aria-label="More actions" title="More actions"
            onClick={() => actions.setOpen(!actions.open)} className={SPLIT_PRIMARY_CHEVRON}>
            {pending === 'cancel' ? <Loader2 size={12} className="animate-spin" /> : <ChevronDown size={12} />}
          </button>
        </div>
      </div>
      {/* The chevron's menu: the steps other than Send. A busy card takes none (the items stay, refusing the click). */}
      {actions.open && actions.style && createPortal(
        <div ref={actions.popoverRef} role="menu" aria-label="Message actions" style={actions.style} className={MENU_SURFACE}>
          <button type="button" role="menuitem" data-testid="message-edit" aria-pressed={editing} aria-disabled={busy || editing || undefined}
            className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => {
              if (busy || editing) return
              actions.setOpen(false)
              setEditing(true)
            }}>
            <Pencil size={12} />
            Edit
          </button>
          {editing && (
            <button type="button" role="menuitem" data-testid="message-revert" aria-disabled={busy || undefined}
              className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => {
                if (busy) return
                actions.setOpen(false)
                revert()
              }}>
              <Undo2 size={12} />
              Revert
            </button>
          )}
          <div role="separator" className={SEPARATOR} />
          <button type="button" role="menuitem" data-testid="message-cancel" aria-disabled={busy || undefined}
            className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => {
              if (busy) return
              actions.setOpen(false)
              void answer('cancel')
            }}>
            <CircleSlash size={12} />
            Don't send
          </button>
        </div>,
        document.body
      )}
      {shownError && <p role="alert" data-testid="message-error" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{shownError}</p>}
      {/* Last in the card: a failed download never pushes the buttons down. */}
      {fileError && <p role="alert" data-testid="message-file-error" className="mt-1.5 break-words text-[11px] text-[var(--color-danger)]">{fileError}</p>}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} anchor={menu.anchor} label={`${menu.file.label} actions`} onClose={closeMenu}>
          <button type="button" role="menuitem" data-testid="message-file-download" className={CONTEXT_MENU_ITEM} onClick={() => {
            const file = menu.file
            closeMenu()
            void fileStep(file, 'download')
          }}>
            <Download size={12} />
            Download
          </button>
        </ContextMenu>
      )}
    </div>
  )
}
