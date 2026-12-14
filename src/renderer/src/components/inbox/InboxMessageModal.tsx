import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { ArchiveRestore, Bot, ChevronDown, Loader2, MessageSquare } from 'lucide-react'
import { DialogFooter, DialogShell } from '../agents/local/sharing/ShareDialogs'
import { MessageComposeCard, type MessageComposeEdits, type MessageComposeView } from '../messages/MessageComposeCard'
import { StableLabel } from '../chat/ComposerNoticePanel'
import { DIALOG_POPOVER_ATTR } from '../settings/SettingsLayout'
import { HEADER_BUTTON, MENU_ITEM_DISABLED, SPLIT_CHEVRON, SPLIT_MAIN, SPLIT_SHELL } from '../ui/buttonClasses'
import { MENU_ITEM, MENU_SURFACE } from '../ui/menuClasses'
import { usePopover } from '../ui/usePopover'
import { useMenuEscape } from '../ui/useMenuEscape'
import { INBOX_QUERY_KEY } from '../../hooks/useInbox'
import { MESSAGE_DELEGATIONS_KEY, MESSAGES_KEY, useMessageDelegations, useMessageThread } from '../../hooks/useMessages'
import { useChatStore } from '../../stores/chat.store'
import { useFilePreviewStore } from '../../stores/filePreview.store'
import { useToastStore } from '../../stores/toast.store'
import { navigate, useUIStore } from '../../stores/ui.store'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import { unwrapIpcError } from '../../utils/ipcError'
import { previewKindFor } from '../../../../shared/filePreview'
import { personLabel, personName, recipientLabel, type MessageAgentChoice, type MessageRecipient, type MessageResendInput, type UserMessage, type UserMessageFull, type UserMessagePerson } from '../../../../shared/messages'
import { MessageAgentPicker, UserMessageCardBody, landInChat } from './InboxUserMessageCard'
import { MESSAGE_ROW_BUTTON, MESSAGE_STATE_CHIP, MessageRowLine, historyState } from './MessageRowLine'

/**
 * A message of the Inbox's **Messages** history, opened from its row. A sent
 * one is drawn as the chat's send card (`MessageComposeCard` in `sent` mode):
 * **Open origin chat** where this computer knows the chat it was sent from,
 * and **Re-send**, which edits the message and sends it again as a new one. A
 * received one is drawn as the Inbox card (`UserMessageCardBody`, the
 * Inbox's own), with its body, its state on the footer's left, Open origin
 * chat and, for an archived one, **Unarchive** (`ux_rules.md` §13, one
 * object, one opened view). Unarchive puts it back in the Inbox: the modal
 * closes and a toast says where it went. Other messages of its thread follow
 * as the history's own one-line rows, oldest first; one opens in place of
 * this one. Above them, a received message lists the chats it was delegated
 * to (**Delegated to**, newest first); one opens that chat. The section is
 * left out while it loads and when there are none.
 *
 * Until the thread is read the modal holds a loading line of fixed height; a
 * refusal, and a thread that could not be read, stay in the card's error
 * slot and close nothing (§6). While Re-send's edit is open, neither Escape
 * nor a press outside closes it, and the thread's rows wait. Escape with a
 * chevron menu open closes the menu only.
 */

const LINE = 'text-[11px] text-[var(--color-text-muted)]'
const BODY_BOX =
  'mt-0.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono text-[11px] text-[var(--color-text)]'
const FILE_GONE = 'That file is no longer on Cinna.'

function recipientOf(person: UserMessagePerson | null): MessageRecipient | null {
  return person ? { id: person.id, email: person.email, fullName: person.name && person.name !== person.email ? person.name : null } : null
}

function useOpenChat(onClose: () => void): (chatId: string) => void {
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  return (chatId) => {
    onClose()
    navigate(() => {
      setActiveChatId(chatId)
      setActiveView('chat')
    })
  }
}

/**
 * The send card, bare: the dialog is the card. Read-only, with Open origin
 * chat and Re-send in the dialog's footer; its title and state (Sent,
 * Re-sending) are the dialog's heading (`InboxMessageModal`).
 */
function SentMessage({ message, now, canResend, readError, conversation, contentRef, onClose, onEditingChange }: {
  message: UserMessageFull
  now: Date
  /** The message was read whole: its brief is there to edit. */
  canResend: boolean
  /** Why the thread could not be read: in the footer's error slot. */
  readError: string | null
  /** The rest of the thread, under the message in the scrolling part. */
  conversation: React.ReactNode
  contentRef: React.RefObject<HTMLDivElement | null>
  onClose: () => void
  onEditingChange: (editing: boolean) => void
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const openChat = useOpenChat(onClose)
  const [editing, setEditing] = useState(false)
  // One per Re-send, reused on every retry of it, so a retry that already reached Cinna is one message.
  const clientRef = useRef<string | null>(null)
  const recipient = recipientOf(message.recipient)
  // A reply goes back to the person it answers; with that account gone there is no one to send it to.
  const resendable = canResend && !(message.replyTo && recipient === null)
  const view: MessageComposeView = {
    id: `history-${message.id}`,
    heading: editing ? 'Re-sending' : `You sent this · ${formatRelativeFromDate(new Date(message.createdAt), now)}`,
    to: personName(message.recipient),
    recipient,
    recipientUnsettled: editing && recipient === null,
    candidates: [],
    recipientNote: recipient === null ? 'That account no longer exists; pick who receives it.' : null,
    title: message.title,
    summary: message.summary,
    body: message.body,
    files: message.files.map((file) => ({ key: file.id, label: file.name, size: file.size, mimeType: file.mimeType })),
    replyTo: message.replyTo,
    busy: false,
    error: readError
  }

  const onDownloadFile = async (key: string): Promise<string | null> => {
    const name = message.files.find((file) => file.id === key)?.name ?? 'file'
    const result = await window.api.messages.saveFile({ messageId: message.id, fileId: key, name })
    return result.ok ? null : result.message
  }
  const onPreviewFile = async (key: string): Promise<string | null> => {
    const file = message.files.find((entry) => entry.id === key)
    if (!file) return FILE_GONE
    const kind = previewKindFor(file.name, file.mimeType)
    if (!kind) return onDownloadFile(key)
    await useFilePreviewStore.getState().openMessageFilePreview({ holder: 'message', id: message.id, fileId: file.id, filename: file.name, mimeType: file.mimeType }, kind)
    return null
  }

  const onAnswer = async (action: 'send' | 'cancel', edits: MessageComposeEdits | undefined): Promise<string | null> => {
    if (action !== 'send') return null
    clientRef.current ??= crypto.randomUUID()
    const input: MessageResendInput = {
      messageId: message.id,
      clientRef: clientRef.current,
      ...(edits?.recipient ? { recipientId: edits.recipient.id } : {}),
      ...(edits?.title !== undefined ? { title: edits.title } : {}),
      ...(edits?.summary !== undefined ? { summary: edits.summary } : {}),
      ...(edits?.body !== undefined ? { body: edits.body } : {}),
      ...(edits?.removedFiles ? { removedFileIds: edits.removedFiles } : {})
    }
    try {
      const result = await window.api.messages.resend(input)
      if (!result.ok) return result.message
    } catch (err) {
      return unwrapIpcError(err, 'The message couldn’t be sent.')
    }
    const to = edits?.recipient ? recipientLabel(edits.recipient) : personLabel(message.recipient)
    void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'history'] })
    useToastStore.getState().show(`Sent to ${to} again.`, { link: null, kind: 'success' })
    onClose()
    return null
  }

  return (
    <MessageComposeCard
      view={view}
      onAnswer={onAnswer}
      onPreviewFile={onPreviewFile}
      onDownloadFile={onDownloadFile}
      fill
      bare
      layout={(content, footer) => (
        <>
          <div ref={contentRef} tabIndex={-1} className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 focus:outline-none">
            {content}
            {conversation}
          </div>
          {footer}
        </>
      )}
      sent={{ onOpenOrigin: message.originChatId ? () => openChat(message.originChatId!) : null, canResend: resendable, when: formatRelativeFromDate(new Date(message.createdAt), now) }}
      onEditingChange={(next) => {
        setEditing(next)
        // A new Re-send is a new message: a fresh client_ref; leaving it (Revert) lets the old one go.
        clientRef.current = next ? crypto.randomUUID() : null
        onEditingChange(next)
      }}
      rootProps={{ 'data-testid': 'messages-history-sent-card', 'data-message-id': message.id }}
    />
  )
}

/**
 * A received message, the dialog being its card: the Inbox card's lines
 * (`UserMessageCardBody`, bare) with the body, and Open origin chat and
 * Unarchive in the dialog's footer. Its title and state are the dialog's
 * heading (`InboxMessageModal`).
 */
function ReceivedMessage({ message, now, readError, delegated, conversation, contentRef, onClose }: {
  message: UserMessageFull
  now: Date
  /** Why the thread could not be read: in the footer's error slot. */
  readError: string | null
  /** The chats it was delegated to, under the message, above the conversation. */
  delegated: React.ReactNode
  /** The rest of the thread, under the message in the scrolling part. */
  conversation: React.ReactNode
  contentRef: React.RefObject<HTMLDivElement | null>
  onClose: () => void
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const openChat = useOpenChat(onClose)
  const menu = usePopover<HTMLButtonElement>('below-right')
  useMenuEscape(menu.open, () => menu.setOpen(false), menu.triggerRef)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const unarchive = async (): Promise<void> => {
    if (busy) return
    menu.setOpen(false)
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.messages.archive(message.id, false)
      if (!result.ok) {
        setError(result.message)
        return
      }
      void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'history'] })
      void queryClient.invalidateQueries({ queryKey: [...MESSAGES_KEY, 'thread'] })
      void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
      // It waits in the Inbox now, out of this history: the modal's work is done.
      useToastStore.getState().show('Back in your Inbox.', { link: null, kind: 'success' })
      onClose()
    } catch (err) {
      setError(unwrapIpcError(err, 'It couldn’t be unarchived.'))
    } finally {
      setBusy(false)
    }
  }
  // Delegate again, to another agent or the same one: always a new chat, as the Inbox card's Delegate.
  const [picking, setPicking] = useState(false)
  const [delegating, setDelegating] = useState(false)
  const delegate = async (agent: MessageAgentChoice): Promise<void> => {
    setPicking(false)
    setDelegating(true)
    setError(null)
    try {
      const result = await window.api.messages.openWithAgent({ messageId: message.id, agentId: agent.id })
      if (!result.ok) {
        setError(result.message)
        return
      }
      // Reopened later, the message lists this chat under Delegated to.
      void queryClient.invalidateQueries({ queryKey: MESSAGE_DELEGATIONS_KEY })
      onClose()
      landInChat(result)
    } catch (err) {
      setError(unwrapIpcError(err, 'That didn’t work; try again.'))
    } finally {
      setDelegating(false)
    }
  }
  const origin = message.originChatId
  const archived = message.archived
  const handled = !archived && message.handledAt !== null
  const shownError = error ?? readError
  const originButton = (className: string): React.JSX.Element => (
    <button type="button" data-testid="messages-history-origin" className={className} onClick={() => openChat(origin!)}>
      <MessageSquare size={13} aria-hidden="true" />
      Open origin chat
    </button>
  )
  const actions = origin && archived ? (
    <div className={SPLIT_SHELL}>
      {originButton(SPLIT_MAIN)}
      <button ref={menu.triggerRef} type="button" data-testid="messages-history-more" aria-haspopup="menu" aria-expanded={menu.open}
        aria-busy={busy || undefined} aria-label="More actions" title="More actions" onClick={() => menu.setOpen(!menu.open)} className={SPLIT_CHEVRON}>
        {busy ? <Loader2 size={12} className="animate-spin" /> : <ChevronDown size={12} />}
      </button>
    </div>
  ) : origin ? (
    originButton(HEADER_BUTTON)
  ) : archived ? (
    <button type="button" data-testid="messages-history-unarchive" className={HEADER_BUTTON} aria-disabled={busy || undefined} aria-busy={busy || undefined}
      onClick={() => void unarchive()}>
      <ArchiveRestore size={13} aria-hidden="true" />
      <StableLabel label="Unarchive" pending={busy} pendingLabel="Unarchiving…" />
    </button>
  ) : null
  const delegateButton = handled ? (
    <button type="button" data-testid="messages-history-delegate" className={HEADER_BUTTON} aria-disabled={delegating || undefined} aria-busy={delegating || undefined}
      onClick={() => { if (!delegating) setPicking(true) }}>
      <Bot size={13} aria-hidden="true" />
      <StableLabel label="Delegate" pending={delegating} pendingLabel="Delegating…" />
    </button>
  ) : null
  return (
    <>
      <div ref={contentRef} tabIndex={-1} className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 focus:outline-none">
        <UserMessageCardBody
          message={message}
          now={now}
          testId="messages-history-received-card"
          bare
          // The footer's Open origin chat is that step; the reply line would offer it twice.
          replyOrigin={false}
          onFileError={setError}
          content={message.body && (
            <>
              <div className={`mt-2 ${LINE}`}>Brief for your agent</div>
              <div data-testid="message-body" tabIndex={0} aria-label="Brief for your agent" className={BODY_BOX}>{message.body}</div>
            </>
          )}
        />
        {delegated}
        {conversation}
      </div>
      {(actions || delegateButton || shownError) && (
        <DialogFooter error={shownError} errorTestId="message-action-error">
          {actions}
          {delegateButton}
        </DialogFooter>
      )}
      {picking && <MessageAgentPicker title="Delegate to an agent" onClose={() => setPicking(false)} onPick={(agent) => void delegate(agent)} />}
      {menu.open && menu.style && createPortal(
        <div ref={menu.popoverRef} role="menu" aria-label="Message actions" style={menu.style} className={MENU_SURFACE} {...{ [DIALOG_POPOVER_ATTR]: '' }}>
          <button type="button" role="menuitem" data-testid="messages-history-unarchive" aria-disabled={busy || undefined}
            className={`${MENU_ITEM} ${MENU_ITEM_DISABLED}`} onClick={() => void unarchive()}>
            <ArchiveRestore size={12} />
            Unarchive
          </button>
        </div>,
        document.body
      )}
    </>
  )
}

/** The rest of the thread, as the history's own rows; one opens in place of the current message. */
function Conversation({ messages, now, disabled, onOpen }: {
  messages: UserMessageFull[]
  now: Date
  /** Re-send's edit is open: another message would replace it. */
  disabled: boolean
  onOpen: (message: UserMessage) => void
}): React.JSX.Element {
  return (
    <section data-testid="messages-history-thread" className="mt-4">
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Conversation</h3>
      <ul className="space-y-0.5">
        {messages.map((item) => (
          <li key={item.id} data-testid="messages-history-thread-item" data-message-id={item.id}>
            <button type="button" disabled={disabled} title={disabled ? 'Send or revert the Re-send first' : undefined}
              onClick={() => onOpen(item)} className={MESSAGE_ROW_BUTTON}>
              <MessageRowLine message={item} now={now} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * The chats a received message was delegated to, newest first, as one-line
 * rows: the agent, the chat's title, when. Nothing while it loads, on a
 * refusal, or when there are none (no "none" sentence).
 */
function DelegatedTo({ messageId, now, disabled, onClose }: {
  messageId: string
  now: Date
  /** Re-send's edit is open: leaving for a chat would drop it. */
  disabled: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const { data } = useMessageDelegations(messageId)
  const openChat = useOpenChat(onClose)
  if (!data?.ok || data.chats.length === 0) return null
  return (
    <section data-testid="messages-history-delegations" className="mt-4">
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Delegated to</h3>
      <ul className="space-y-0.5">
        {data.chats.map((chat) => (
          <li key={chat.chatId} data-testid="messages-history-delegation" data-chat-id={chat.chatId}>
            <button type="button" disabled={disabled} title={disabled ? 'Send or revert the Re-send first' : undefined}
              onClick={() => openChat(chat.chatId)} className={MESSAGE_ROW_BUTTON}>
              <Bot size={12} aria-hidden="true" className="shrink-0 text-[var(--color-text-muted)]" />
              <span className="w-56 shrink-0 truncate text-[12px] text-[var(--color-text-secondary)]">{chat.agentName ?? 'Agent'}</span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text)]">{chat.title}</span>
              <span className="shrink-0 text-[11px] text-[var(--color-text-muted)]">{formatRelativeFromDate(new Date(chat.createdAt), now)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** A received message's state pill: archived or handled; none while it still waits in the Inbox. */
function receivedState(message: Pick<UserMessage, 'direction' | 'archived' | 'handledAt'>): string | null {
  return message.archived || message.handledAt ? historyState(message) : null
}

export function InboxMessageModal({ message, now, onOpen, onClose }: {
  message: UserMessage
  now: Date
  /** Another message of the thread was picked: it takes this one's place. */
  onOpen: (message: UserMessage) => void
  onClose: () => void
}): React.JSX.Element {
  const thread = useMessageThread(message.threadId)
  const [editing, setEditing] = useState(false)
  // A file preview opened from the modal lies over it: its presses and Escape are its own.
  const previewOpen = useFilePreviewStore((s) => s.target !== null)
  const contentRef = useRef<HTMLDivElement>(null)
  // Another message of the thread opened in place: from its top.
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0
  }, [message.id])
  const sent = message.direction === 'sent'
  const data = thread.data
  const found = data?.ok ? data.messages.find((item) => item.id === message.id) ?? null : null
  const readError = thread.isPending
    ? null
    : !data
      ? unwrapIpcError(thread.error, 'The conversation couldn’t be read.')
      : !data.ok
        ? data.message
        : found
          ? null
          : 'This message is no longer in its conversation on Cinna.'
  // The row's state (archived, origin), kept fresh by the history; the content as the thread read it,
  // or what the row has (no body) when the thread could not be read.
  const shown: UserMessageFull = found
    ? { ...message, title: found.title, summary: found.summary, files: found.files, body: found.body }
    : { ...message, body: '' }
  const others = data?.ok
    ? data.messages.filter((item) => item.id !== message.id).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    : []
  const openOther = (item: UserMessage): void => {
    if (editing) return
    onOpen(item)
  }
  const conversation = others.length > 0 ? <Conversation messages={others} now={now} disabled={editing} onOpen={openOther} /> : null
  // The dialog is the message's card: its title and state are the heading.
  const state = sent ? (editing ? 'Re-sending' : 'Sent') : receivedState(message)
  const loading = (
    <div ref={contentRef} tabIndex={-1} data-testid="messages-history-loading" className={`flex h-24 items-center justify-center gap-1.5 focus:outline-none ${LINE}`}>
      <Loader2 size={12} className="animate-spin" />
      Loading…
    </div>
  )
  return (
    <DialogShell
      title={shown.title}
      titleAside={state ? <span data-testid="messages-history-state" className={MESSAGE_STATE_CHIP}>{state}</span> : undefined}
      pending={false}
      onDismiss={onClose}
      initialFocusRef={contentRef}
      width="w-[36rem]"
      align="top"
      // Re-send's edits are the user's work: only Revert leaves them.
      dismissible={!editing && !previewOpen}
      testId="messages-history-modal"
    >
      {thread.isPending ? loading : sent ? (
        // Keyed by the message: one opened in its place starts with its own state (no Re-send, no refusal).
        <SentMessage key={message.id} message={shown} now={now} canResend={found !== null} readError={readError}
          conversation={conversation} contentRef={contentRef} onClose={onClose} onEditingChange={setEditing} />
      ) : (
        <ReceivedMessage key={message.id} message={shown} now={now} readError={readError}
          delegated={<DelegatedTo messageId={message.id} now={now} disabled={editing} onClose={onClose} />} conversation={conversation} contentRef={contentRef} onClose={onClose} />
      )}
    </DialogShell>
  )
}
