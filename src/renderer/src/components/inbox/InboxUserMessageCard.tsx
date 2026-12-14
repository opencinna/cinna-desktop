import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Archive, BellOff, Bot, ChevronDown, Download, FileText, ListTodo, Loader2, Reply } from 'lucide-react'
import { StableLabel } from '../chat/ComposerNoticePanel'
import { PersonName } from '../messages/PersonName'
import { AgentPickerModal, type AgentPickerItem } from '../agents/AgentPickerModal'
import { CANCEL, DIALOG_LABEL, DialogFooter, DialogShell, FIELD_BASE, PRIMARY } from '../agents/local/sharing/ShareDialogs'
import { CONTEXT_MENU_ITEM, ContextMenu } from '../ui/ContextMenu'
import { usePopover } from '../ui/usePopover'
import { MENU_ITEM, MENU_SURFACE } from '../ui/menuClasses'
import { CHEVRON_ONLY, HEADER_BUTTON, HEADER_PRIMARY, MENU_ITEM_DISABLED, SEPARATOR, SPLIT_CHEVRON, SPLIT_MAIN, SPLIT_SHELL } from '../ui/buttonClasses'
import { MESSAGE_DELEGATIONS_KEY, useMessageAgents } from '../../hooks/useMessages'
import { INBOX_QUERY_KEY } from '../../hooks/useInbox'
import { showUndoToast } from '../../stores/toast.store'
import { animateRowLeave, restoreRow } from '../ui/animateRowLeave'
import { useOpenTask } from '../../hooks/useTasks'
import { useAuthStore } from '../../stores/auth.store'
import { useChatStore } from '../../stores/chat.store'
import { composerDraftKey, useComposerDraftStore } from '../../stores/composerDraft.store'
import { useFilePreviewStore } from '../../stores/filePreview.store'
import { navigate, useUIStore } from '../../stores/ui.store'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import { unwrapIpcError } from '../../utils/ipcError'
import { previewKindFor } from '../../../../shared/filePreview'
import type { InboxSnapshot } from '../../../../shared/inbox'
import {
  REPLY_TEXT_MAX,
  personLabel,
  personName,
  type MessageAgentChoice,
  type OpenWithAgentResult,
  type UserMessage,
  type UserMessageFileInfo
} from '../../../../shared/messages'

/**
 * A message someone sent, waiting in the Inbox (user messages, part B): who
 * and when, the title and summary, its files, and a footer holding only a
 * split button on the right, drawn like the agent header's Quick actions.
 * Its main half, **Delegate**, picks an agent in the composer's agent picker
 * and opens the message with it in a new chat. Its chevron holds the rest:
 * **Make a task** (the same picker), **Archive**, **Reply** (a
 * dialog to write and send) and, apart, **Mute <name>**. A file chip
 * previews the file where the app can show it and saves it otherwise; its
 * right-click menu offers Download. The shell is every Inbox row's
 * (`InboxView`'s ask row, the dispatcher's cards). Mute's confirm, a note and
 * a refusal appear under the footer, so nothing above it moves
 * (`ux_rules.md` §1); a refusal closes nothing (§6). Once acted on, the row
 * stays with what it settled as (`InboxView` retains it).
 *
 * Nothing here sends a message to an agent: Delegate fills the composer of
 * the new chat and stops there (V5).
 */

const LINE = 'text-[11px] text-[var(--color-text-muted)]'
const TEXT_ACTION = 'text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors'

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`
}

/** The title a reply answers: its own without the `Re: ` core's reply title starts with. */
export function repliedTitle(title: string): string {
  return title.replace(/^re:\s*/i, '')
}

/** The agent last chosen for a message, offered first next time (`ux_rules.md` §4). */
let lastAgentId: string | null = null

/**
 * A message's files: name and size. A click previews a file the app can show
 * and saves any other where the person chooses; the right-click menu's
 * Download saves it either way.
 */
export function MessageFileChips({ messageId, files, className = 'mt-2', listClassName = '', onError }: {
  messageId: string
  files: UserMessageFileInfo[]
  /** The wrapper's spacing; the card's footer sets its own. */
  className?: string
  /** Added to the chips' row (the card's footer gives it the button's height). */
  listClassName?: string
  /** Where an error goes instead of the chips' own line (the card has one error slot). */
  onError?: (message: string | null) => void
}): React.JSX.Element | null {
  const [ownError, setOwnError] = useState<string | null>(null)
  const error = onError ? null : ownError
  const setError = onError ?? setOwnError
  const [saving, setSaving] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ file: UserMessageFileInfo; x: number; y: number; anchor: HTMLElement } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  if (files.length === 0) return null
  const save = async (file: UserMessageFileInfo): Promise<void> => {
    setSaving(file.id)
    setError(null)
    try {
      const result = await window.api.messages.saveFile({ messageId, fileId: file.id, name: file.name })
      if (!result.ok) setError(result.message)
    } catch (err) {
      setError(unwrapIpcError(err, 'The file couldn’t be saved.'))
    } finally {
      setSaving(null)
    }
  }
  const open = (file: UserMessageFileInfo): void => {
    const kind = previewKindFor(file.name, file.mimeType)
    if (!kind) {
      void save(file)
      return
    }
    setError(null)
    void useFilePreviewStore.getState().openMessageFilePreview({ holder: 'message', id: messageId, fileId: file.id, filename: file.name, mimeType: file.mimeType }, kind)
  }
  return (
    <div className={className}>
      <div className={`flex flex-wrap items-center gap-1.5 ${listClassName}`}>
        {files.map((file) => {
          const verb = previewKindFor(file.name, file.mimeType) ? 'Preview' : 'Save'
          return (
            <button
              key={file.id}
              type="button"
              data-testid="message-file-chip"
              title={`${verb} ${file.name}`}
              aria-label={`${verb} ${file.name}`}
              onClick={() => open(file)}
              onContextMenu={(event) => {
                event.preventDefault()
                const rect = event.currentTarget.getBoundingClientRect()
                setMenu({ file, x: event.clientX || rect.left, y: event.clientY || rect.bottom, anchor: event.currentTarget })
              }}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-1.5 py-0.5 text-[11px] text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)]"
            >
              {saving === file.id ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <FileText size={11} className="shrink-0 text-[var(--color-text-muted)]" />}
              <span className="truncate">{file.name}</span>
              <span className="shrink-0 tabular-nums text-[var(--color-text-muted)]">{formatFileSize(file.size)}</span>
            </button>
          )
        })}
      </div>
      {error && <p role="alert" className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} anchor={menu.anchor} label={`${menu.file.name} actions`} onClose={closeMenu}>
          <button type="button" role="menuitem" data-testid="message-file-download" className={CONTEXT_MENU_ITEM} onClick={() => {
            const file = menu.file
            closeMenu()
            void save(file)
          }}>
            <Download size={12} />
            Download
          </button>
        </ContextMenu>
      )}
    </div>
  )
}

/** The way back to the chat it was sent from, where known. */
export function ReplyOrigin({ message }: { message: Pick<UserMessage, 'replyTo' | 'title' | 'originChatId'> }): React.JSX.Element | null {
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  if (!message.replyTo) return null
  const chatId = message.originChatId
  return (
    <div className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[11px] text-[var(--color-text-secondary)]">
      {chatId && (
        <button
          type="button"
          data-testid="message-origin-chat"
          className={TEXT_ACTION}
          onClick={() => navigate(() => {
            setActiveChatId(chatId)
            setActiveView('chat')
          })}
        >
          Open the chat it was sent from
        </button>
      )}
    </div>
  )
}

/** Put the opened message's attachments and prefill into the chat's composer, then open the chat. Never sends. */
export function landInChat(result: OpenWithAgentResult): void {
  const key = composerDraftKey(useAuthStore.getState().currentUser?.id, `chat:${result.chatId}`)
  useComposerDraftStore.getState().update(key, (draft) => ({
    text: draft.text.trim() === '' ? result.prefill : `${draft.text.replace(/\s+$/, '')}\n\n${result.prefill}`,
    files: { ...draft.files, attachments: [...draft.files.attachments, ...result.attachments] }
  }))
  // The user may have gone elsewhere while the chat was being made: the draft waits there, and they are not pulled away.
  if (useUIStore.getState().activeView !== 'inbox') return
  navigate(() => {
    useChatStore.getState().setActiveChatId(result.chatId)
    useUIStore.getState().setActiveView('chat')
  })
}

/** The composer's agent picker over the message's agents: folder ones, then those on Cinna. */
export function MessageAgentPicker({ title, onPick, onClose }: {
  title: string
  onPick: (agent: MessageAgentChoice) => void
  onClose: () => void
}): React.JSX.Element | null {
  const { agents, loading } = useMessageAgents(true)
  const mixed = agents.some((agent) => agent.kind === 'cloud')
  const items: AgentPickerItem[] = agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    ...(agent.description ? { description: agent.description } : {}),
    ...(agent.kind === 'cloud' ? { meta: 'Cinna' } : {}),
    ...(mixed ? { group: agent.kind === 'cloud' ? 'On Cinna' : 'On this computer' } : {})
  }))
  return (
    <AgentPickerModal
      open
      title={title}
      items={items}
      selectedId={lastAgentId}
      onClose={onClose}
      emptyLabel={loading ? 'Loading your agents…' : 'None of your agents can take a message.'}
      onSelect={(id) => {
        const agent = agents.find((choice) => choice.id === id)
        if (!agent) return
        lastAgentId = agent.id
        onPick(agent)
      }}
    />
  )
}

/** Write and send a reply: one textarea, its counter in a fixed slot. One `client_ref` per opened dialog, reused on every retry. */
function ReplyDialog({ messageId, to, onSent, onClose }: { messageId: string; to: string; onSent: () => void; onClose: () => void }): React.JSX.Element {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  // Made once per opened dialog and reused on every retry, so a retry that already reached Cinna is one message.
  const clientRef = useRef<string>(crypto.randomUUID())
  const length = [...text].length
  const over = length > REPLY_TEXT_MAX
  const send = async (): Promise<void> => {
    if (busy || !text.trim() || over) return
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.messages.reply({ messageId, text, clientRef: clientRef.current })
      if (result.ok) {
        onSent()
        return
      }
      setError(result.message)
    } catch (err) {
      setError(unwrapIpcError(err, 'The reply couldn’t be sent.'))
    }
    setBusy(false)
  }
  return (
    <DialogShell
      title={`Reply to ${to}`}
      pending={busy}
      onDismiss={onClose}
      initialFocusRef={textRef}
      // Text in the field is the user's work: neither Escape nor a press outside discards it; its Cancel does.
      dismissible={text.length === 0}
      testId="message-reply-dialog"
    >
      <div>
        <div className="mb-1 flex items-baseline justify-between gap-2">
          <label htmlFor={`reply-${messageId}`} className={DIALOG_LABEL}>Message</label>
          <span data-testid="message-reply-count" className={`tabular-nums text-[12px] ${over ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-muted)]'}`}>
            {length.toLocaleString('en-US')}/{REPLY_TEXT_MAX.toLocaleString('en-US')}
          </span>
        </div>
        <textarea
          ref={textRef}
          id={`reply-${messageId}`}
          data-testid="message-reply-text"
          rows={6}
          autoFocus
          value={text}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
          className={`w-full resize-y ${FIELD_BASE}`}
        />
      </div>
      <DialogFooter error={error} errorTestId="message-reply-error">
        <button type="button" data-testid="message-reply-cancel" className={CANCEL} disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" data-testid="message-reply-send" className={PRIMARY} disabled={busy || !text.trim() || over} aria-busy={busy || undefined} onClick={() => void send()}>
          <StableLabel label="Send" pending={busy} pendingLabel="Sending…" />
        </button>
      </DialogFooter>
    </DialogShell>
  )
}

/**
 * A received message's card, as the Inbox draws it and the Messages history
 * opens it (`ux_rules.md` §13, one object, one opened view): the shell, the
 * title (one line, whole in its tooltip) over "sender · time", the way back
 * to the chat a reply was sent from, the summary, `content` (the history's
 * brief), the files, and a footer of fixed height whose items sit on the
 * right. `children` follow the footer: confirms, notes and the error slot,
 * so nothing above the footer moves (§1), and portaled menus and dialogs.
 */
export function UserMessageCardBody({ message, now, cardRef, testId, replyOrigin = true, bare = false, content, footer, onFileError, children }: {
  message: Pick<UserMessage, 'id' | 'title' | 'sender' | 'createdAt' | 'replyTo' | 'originChatId' | 'summary' | 'files'>
  now: Date
  cardRef?: React.Ref<HTMLElement>
  testId: string
  /** False where the footer holds Open origin chat itself (the history's modal): the same step once. */
  replyOrigin?: boolean
  /**
   * The dialog is the card (the history's modal): no border or padding of its
   * own, the title in the dialog's heading, the actions in the dialog's footer.
   */
  bare?: boolean
  /** Between the summary and the files. */
  content?: React.ReactNode
  /** The actions' row; absent in a {@link bare} card, whose dialog holds them. */
  footer?: React.ReactNode
  /** Where a file chip's error goes (the card's one error slot, among `children`). */
  onFileError?: (message: string | null) => void
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <article
      ref={cardRef}
      data-testid={testId}
      data-message-id={message.id}
      aria-label={`Message from ${personName(message.sender)}: ${message.title}`}
      className={bare ? '' : 'rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/40 px-3 py-2.5'}
    >
      <div className="min-w-0 flex items-start justify-between gap-3">
        <div className="min-w-0">
          {!bare && <div className="text-[13px] font-medium text-[var(--color-text)] truncate" title={message.title}>{message.title}</div>}
          <div data-testid="message-sender-line" className={`${LINE} truncate`}>
            <PersonName person={message.sender} /> · {formatRelativeFromDate(new Date(message.createdAt), now)}
          </div>
        </div>
      </div>
      {replyOrigin && <ReplyOrigin message={message} />}
      {message.summary && (
        <div className="mt-1.5 whitespace-pre-wrap break-words text-[12px] text-[var(--color-text)]">{message.summary}</div>
      )}
      {content}

      <MessageFileChips messageId={message.id} files={message.files} onError={onFileError} />

      {/*
        One footer for every state, the actions alone on it, on the right: a
        sentence (settled, or the history's state) takes or shares the slot,
        right-anchored and growing leftwards, so the card keeps its height.
      */}
      {footer !== undefined && (
        <div data-testid="message-footer" className="mt-2 flex min-h-[28px] items-stretch justify-end gap-2">
          {footer}
        </div>
      )}
      {children}
    </article>
  )
}

type Dialog = null | 'delegate' | 'task' | 'reply'

export function InboxUserMessageCard({ message, now, onActed, onRemoved }: {
  message: UserMessage
  now: Date
  /** Acted on here: the Inbox keeps the row while it is on screen. */
  onActed: (message: UserMessage) => void
  /** Archived here: the Inbox lets go of the row even if an earlier step (Mute) had it kept. */
  onRemoved?: (message: UserMessage) => void
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const openTask = useOpenTask()
  const menu = usePopover<HTMLButtonElement>('below-right')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [muteConfirm, setMuteConfirm] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** What a step that leaves the message waiting did (Mute). */
  const [note, setNote] = useState<string | null>(null)
  const [settled, setSettled] = useState<{ text: string; taskId?: string } | null>(null)
  const cardRef = useRef<HTMLElement>(null)
  const sender = personName(message.sender)
  // In sentences and dialog titles the person is named with the email: a name alone can be changed on the server.
  const senderLabel = personLabel(message.sender)
  const senderGone = message.sender === null

  // Opening the card marks it read, once.
  const marked = useRef(false)
  useEffect(() => {
    if (marked.current || message.readAt) return
    marked.current = true
    void window.api.messages.markRead(message.id).catch(() => {})
  }, [message.id, message.readAt])

  const run = async <T extends object>(name: string, call: () => Promise<({ ok: true } & T) | { ok: false; message: string }>, done: (result: T) => void): Promise<void> => {
    if (busy) return
    setBusy(name)
    setError(null)
    setNote(null)
    try {
      const result = await call()
      if (!result.ok) {
        setError(result.message)
        return
      }
      onActed(message)
      done(result)
      void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
    } catch (err) {
      setError(unwrapIpcError(err, 'That didn’t work; try again.'))
    } finally {
      setBusy(null)
    }
  }

  const closeDialog = useCallback(() => setDialog(null), [])

  /** A menu item: the menu closes and the step starts; a busy card takes none. */
  const pick = (step: () => void): void => {
    menu.setOpen(false)
    if (busy) return
    setError(null)
    setNote(null)
    step()
  }

  const delegate = (agent: MessageAgentChoice): void => void run('delegate',
    // Always a new chat: no chat id.
    () => window.api.messages.openWithAgent({ messageId: message.id, agentId: agent.id }),
    (result: OpenWithAgentResult) => {
      setSettled({ text: `Delegated to ${agent.name}.` })
      // The Messages history lists this chat under the message's Delegated to.
      void queryClient.invalidateQueries({ queryKey: MESSAGE_DELEGATIONS_KEY })
      landInChat(result)
    })

  const makeTask = (agent: MessageAgentChoice): void => void run('task',
    () => window.api.messages.makeTask({ messageId: message.id, agentId: agent.id }),
    (result: { taskId: string | null }) => {
      void queryClient.invalidateQueries({ queryKey: ['tasks'] })
      setSettled({
        text: agent.kind === 'cloud'
          ? `A Backlog task for ${agent.name} on Cinna; it runs once you confirm it there.`
          : `A Backlog task for ${agent.name}; it runs once you approve it.`,
        ...(result.taskId ? { taskId: result.taskId } : {})
      })
    })

  /**
   * Archive fades the card out and then takes it out of the list (the cached
   * read loses it, so the sidebar count drops with it), and the Undo is the
   * toast's: the card is held only for the fade, not kept like the other
   * steps, since it would only say "Archived." where the message used to be. Undo brings it back in its old place — the
   * Inbox keeps the order a row was first seen in.
   */
  const archive = async (): Promise<void> => {
    if (busy) return
    setBusy('archive')
    setError(null)
    setNote(null)
    try {
      const result = await window.api.messages.archive(message.id, true)
      if (!result.ok) {
        setError(result.message)
        return
      }
      // Held by the Inbox while it fades, so a read landing mid-fade cannot
      // pull it out before it has folded away; released once it has.
      onActed(message)
      // The toast comes up as the card fades, so Undo is there from the start;
      // one that lands mid-fade must not be overwritten by the removal below.
      let undone = false
      showUndoToast(`Archived “${message.title}”.`, async () => {
        const result = await window.api.messages.archive(message.id, false)
        if (!result.ok) throw new Error(result.message)
        undone = true
        await queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
      }, 'It couldn’t be unarchived; it is in Messages.')
      await animateRowLeave(cardRef.current)
      if (undone) {
        restoreRow(cardRef.current)
        return
      }
      await queryClient.cancelQueries({ queryKey: INBOX_QUERY_KEY })
      queryClient.setQueryData<InboxSnapshot>(INBOX_QUERY_KEY, (prev) =>
        prev ? { ...prev, userMessages: (prev.userMessages ?? []).filter((m) => m.id !== message.id) } : prev)
      onRemoved?.(message)
      void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
    } catch (err) {
      setError(unwrapIpcError(err, 'That didn’t work; try again.'))
    } finally {
      setBusy(null)
    }
  }

  // The chevron's menu: the message's steps until it settles, then only Mute.
  const steps = !settled
  const menuShown = steps || message.sender !== null
  // A step behind the chevron in flight: its spinner takes the chevron's place.
  const menuBusy = busy === 'task' || busy === 'archive'

  const chevron = (className: string): React.JSX.Element => (
    <button
      ref={menu.triggerRef}
      type="button"
      data-testid="message-more"
      aria-haspopup="menu"
      aria-expanded={menu.open}
      aria-busy={menuBusy || undefined}
      aria-label="More actions"
      title="More actions"
      onClick={() => menu.setOpen(!menu.open)}
      className={className}
    >
      {menuBusy ? <Loader2 size={12} className="animate-spin" /> : <ChevronDown size={12} />}
    </button>
  )

  return (
    <UserMessageCardBody
      message={message}
      now={now}
      cardRef={cardRef}
      testId="inbox-user-message"
      onFileError={setError}
      footer={settled ? (
        <>
        <div data-testid="message-settled" className="flex min-w-0 items-center justify-end gap-x-2 text-right text-[11px] text-[var(--color-text-secondary)]">
          <span className="min-w-0 truncate" title={settled.text}>{settled.text}</span>
          {settled.taskId && (
            <button type="button" className={`${TEXT_ACTION} shrink-0`} onClick={() => openTask(settled.taskId!)}>Open the task</button>
          )}
        </div>
        {menuShown && chevron(CHEVRON_ONLY)}
        </>
      ) : (
        <div className={SPLIT_SHELL}>
          <button
            type="button"
            data-testid="message-delegate"
            aria-disabled={busy !== null || undefined}
            aria-busy={busy === 'delegate' || undefined}
            onClick={() => { if (!busy) pick(() => setDialog('delegate')) }}
            className={SPLIT_MAIN}
          >
            <Bot size={13} />
            <StableLabel label="Delegate" pending={busy === 'delegate'} pendingLabel="Delegating…" />
          </button>
          {chevron(SPLIT_CHEVRON)}
        </div>
      )}
    >
      {/* The split button's menu (its chevron half, or the chevron alone once settled). */}
      {menu.open && menu.style && createPortal(
        <div ref={menu.popoverRef} role="menu" aria-label="Message actions" style={menu.style} className={MENU_SURFACE}>
          {steps && (
            <>
              <button type="button" role="menuitem" data-testid="message-menu-make-task" aria-disabled={busy !== null || undefined} className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => pick(() => setDialog('task'))}>
                <ListTodo size={12} />
                Make a task
              </button>
              <button type="button" role="menuitem" data-testid="message-menu-archive" aria-disabled={busy !== null || undefined} className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => pick(() => void archive())}>
                <Archive size={12} />
                Archive
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="message-menu-reply"
                aria-disabled={senderGone || busy !== null || undefined}
                title={senderGone ? 'The person who sent this no longer has an account' : undefined}
                className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`}
                onClick={() => { if (!senderGone && !busy) pick(() => setDialog('reply')) }}
              >
                <Reply size={12} />
                Reply
              </button>
            </>
          )}
          {message.sender && (
            <>
              {steps && <div role="separator" className={SEPARATOR} />}
              <button type="button" role="menuitem" data-testid="message-mute" aria-disabled={busy !== null || undefined} className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => pick(() => setMuteConfirm(true))}>
                <BellOff size={12} />
                Mute {sender}
              </button>
            </>
          )}
        </div>,
        document.body
      )}
      {muteConfirm && message.sender && (
        <div data-testid="message-mute-confirm" className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-[var(--color-text-secondary)]">
            Mute {senderLabel}? Their messages will arrive archived, without a notification. They aren’t told.
          </span>
          <div className="flex items-center gap-1.5">
            <button type="button" data-testid="message-mute-cancel" className={HEADER_BUTTON} aria-disabled={busy !== null || undefined} onClick={() => { if (busy === null) setMuteConfirm(false) }}>Cancel</button>
            <button type="button" data-testid="message-mute-go" className={HEADER_PRIMARY} aria-disabled={busy !== null || undefined} onClick={() => void run('mute',
              () => window.api.messages.mute(message.sender!.id, true),
              () => {
                setMuteConfirm(false)
                setNote(`Muted ${senderLabel}. Their next messages arrive archived.`)
              })}>
              <StableLabel label="Mute" pending={busy === 'mute'} pendingLabel="Muting…" />
            </button>
          </div>
        </div>
      )}
      {note && !error && <p data-testid="message-note" className="mt-1.5 text-[11px] text-[var(--color-text-secondary)]">{note}</p>}
      {error && <p role="alert" data-testid="message-action-error" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{error}</p>}

      {dialog === 'delegate' && <MessageAgentPicker title="Delegate to an agent" onClose={closeDialog} onPick={delegate} />}
      {dialog === 'task' && <MessageAgentPicker title="Make a task for an agent" onClose={closeDialog} onPick={makeTask} />}
      {dialog === 'reply' && message.sender && (
        <ReplyDialog
          messageId={message.id}
          to={senderLabel}
          onClose={closeDialog}
          onSent={() => {
            setDialog(null)
            onActed(message)
            setSettled({ text: `Reply sent to ${senderLabel}.` })
            void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
          }}
        />
      )}
    </UserMessageCardBody>
  )
}
