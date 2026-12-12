import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Archive, BellOff, Bot, FileText, ListTodo, Loader2, MoreHorizontal, Reply } from 'lucide-react'
import { NoticeButton, StableLabel } from '../chat/ComposerNoticePanel'
import { usePopover } from '../ui/usePopover'
import { MENU_ITEM, MENU_SURFACE } from '../ui/menuClasses'
import { useMessageAgents } from '../../hooks/useMessages'
import { INBOX_QUERY_KEY } from '../../hooks/useInbox'
import { useOpenTask } from '../../hooks/useTasks'
import { useAuthStore } from '../../stores/auth.store'
import { useChatStore } from '../../stores/chat.store'
import { composerDraftKey, useComposerDraftStore } from '../../stores/composerDraft.store'
import { navigate, useUIStore } from '../../stores/ui.store'
import { formatRelativeFromDate } from '../../utils/cinnaTime'
import { unwrapIpcError } from '../../utils/ipcError'
import {
  REPLY_TEXT_MAX,
  personName,
  type MessageAgentChoice,
  type OpenWithAgentResult,
  type UserMessage,
  type UserMessageFileInfo
} from '../../../../shared/messages'

/**
 * A message someone sent, waiting in the Inbox (user messages, part B): who
 * and when, the title and summary, its files, and what to do with it —
 * **Open with agent…**, **Make a task…**, **Reply**, **Archive**, and
 * **Mute <name>** behind ⋯. The shell is every Inbox row's (`InboxView`'s
 * ask row, the dispatcher's cards); its actions are the composer's
 * `NoticeButton`s. A form or a confirm opens under the actions, so nothing
 * above them moves (`ux_rules.md` §1); a refusal is said there and closes
 * nothing (§6). Once acted on, the row stays with what it settled as
 * (`InboxView` retains it).
 *
 * Nothing here sends a message to an agent: Open with agent fills the
 * composer of the chosen chat and stops there (V5).
 */

const LINE = 'text-[11px] text-[var(--color-text-muted)]'
const TEXT_ACTION = 'text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] transition-colors'
const FIELD =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[12px] text-[var(--color-text)] ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]'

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

/** A message's files: name and size; a click saves one where the person chooses. */
export function MessageFileChips({ messageId, files }: { messageId: string; files: UserMessageFileInfo[] }): React.JSX.Element | null {
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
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
  return (
    <div className="mt-2">
      <div className="flex flex-wrap gap-1.5">
        {files.map((file) => (
          <button
            key={file.id}
            type="button"
            data-testid="message-file-chip"
            title={`Save ${file.name}`}
            onClick={() => void save(file)}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-1.5 py-0.5 text-[11px] text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)]"
          >
            {saving === file.id ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <FileText size={11} className="shrink-0 text-[var(--color-text-muted)]" />}
            <span className="truncate">{file.name}</span>
            <span className="shrink-0 tabular-nums text-[var(--color-text-muted)]">{formatFileSize(file.size)}</span>
          </button>
        ))}
      </div>
      {error && <p role="alert" className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>}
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
function landInChat(result: OpenWithAgentResult): void {
  const key = composerDraftKey(useAuthStore.getState().currentUser?.id, `chat:${result.chatId}`)
  useComposerDraftStore.getState().update(key, (draft) => ({
    text: draft.text.trim() === '' ? result.prefill : `${draft.text.replace(/\s+$/, '')}\n\n${result.prefill}`,
    files: { ...draft.files, attachments: [...draft.files.attachments, ...result.attachments] }
  }))
  navigate(() => {
    useChatStore.getState().setActiveChatId(result.chatId)
    useUIStore.getState().setActiveView('chat')
  })
}

type Panel = null | 'open' | 'task' | 'reply' | 'mute'

/** Choose a folder agent (and, for Open with agent, a chat), then go. */
function AgentPicker({ kind, busy, onGo, onCancel }: {
  kind: 'open' | 'task'
  busy: boolean
  onGo: (agent: MessageAgentChoice, chatId: string | null) => void
  onCancel: () => void
}): React.JSX.Element {
  const { agents, loading } = useMessageAgents(true)
  const [agentId, setAgentId] = useState<string | null>(null)
  const [chatId, setChatId] = useState<string>('')
  const chosen = agents.find((agent) => agent.id === agentId) ?? agents.find((agent) => agent.id === lastAgentId) ?? agents[0] ?? null
  const chats = chosen?.chats ?? []
  if (loading) {
    return <div className={`mt-2 flex items-center gap-1.5 ${LINE}`}><Loader2 size={12} className="animate-spin" />Loading your agents…</div>
  }
  if (!chosen) {
    return (
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className={LINE}>None of your agents on this computer can take a message.</span>
        <NoticeButton onClick={onCancel}>Close</NoticeButton>
      </div>
    )
  }
  return (
    <div data-testid={`message-${kind}-picker`} className="mt-2 flex flex-wrap items-end gap-2">
      <label className="min-w-[10rem] flex-1">
        <span className={LINE}>Agent</span>
        <select
          aria-label="Agent"
          data-testid="message-agent-select"
          className={FIELD}
          value={chosen.id}
          disabled={busy}
          onChange={(event) => {
            setAgentId(event.target.value)
            setChatId('')
          }}
        >
          {agents.some((agent) => agent.kind === 'cloud') ? (
            <>
              <optgroup label="On this computer">
                {agents.filter((agent) => agent.kind !== 'cloud').map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </optgroup>
              <optgroup label="On Cinna">
                {agents.filter((agent) => agent.kind === 'cloud').map((agent) => <option key={agent.id} value={agent.id}>{agent.name} (cloud)</option>)}
              </optgroup>
            </>
          ) : agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
      </label>
      {kind === 'open' && (
        <label className="min-w-[10rem] flex-1">
          <span className={LINE}>Chat</span>
          <select aria-label="Chat" data-testid="message-chat-select" className={FIELD} value={chatId} disabled={busy} onChange={(event) => setChatId(event.target.value)}>
            <option value="">New chat</option>
            {chats.map((chat) => <option key={chat.id} value={chat.id}>{chat.title}</option>)}
          </select>
        </label>
      )}
      <div className="flex items-center gap-1.5 pb-0.5">
        <NoticeButton data-testid={`message-${kind}-cancel`} aria-disabled={busy || undefined} onClick={() => { if (!busy) onCancel() }}>Cancel</NoticeButton>
        <NoticeButton data-testid={`message-${kind}-go`} className="composer-notice-button-primary" aria-disabled={busy} onClick={() => {
          if (busy) return
          lastAgentId = chosen.id
          onGo(chosen, kind === 'open' && chatId ? chatId : null)
        }}>
          <StableLabel label={kind === 'open' ? 'Open' : 'Make task'} pending={busy} pendingLabel={kind === 'open' ? 'Opening…' : 'Making…'} />
        </NoticeButton>
      </div>
    </div>
  )
}

/** One textarea, its counter in a fixed slot, Send / Cancel. One `client_ref` per opened form. */
function ReplyForm({ messageId, to, onSent, onCancel, onText }: { messageId: string; to: string; onSent: () => void; onCancel: () => void; onText: (hasText: boolean) => void }): React.JSX.Element {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Made once per opened form and reused on every retry, so a retry that already reached Cinna is one message.
  const clientRef = useRef<string>(crypto.randomUUID())
  const length = [...text].length
  const over = length > REPLY_TEXT_MAX
  const send = async (): Promise<void> => {
    if (busy || !text.trim() || over) return
    setBusy(true)
    setError(null)
    try {
      const result = await window.api.messages.reply({ messageId, text, clientRef: clientRef.current })
      if (result.ok) onSent()
      else setError(result.message)
    } catch (err) {
      setError(unwrapIpcError(err, 'The reply couldn’t be sent.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div data-testid="message-reply-form" className="mt-2">
      <div className="mb-0.5 flex items-baseline justify-between">
        <label htmlFor={`reply-${messageId}`} className={LINE}>Reply to {to}</label>
        <span data-testid="message-reply-count" className={`tabular-nums text-[10px] ${over ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-muted)]'}`}>
          {length.toLocaleString('en-US')}/{REPLY_TEXT_MAX.toLocaleString('en-US')}
        </span>
      </div>
      <textarea
        id={`reply-${messageId}`}
        data-testid="message-reply-text"
        rows={4}
        autoFocus
        value={text}
        disabled={busy}
        onChange={(event) => {
          setText(event.target.value)
          onText(event.target.value.length > 0)
        }}
        className={`${FIELD} resize-y`}
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <NoticeButton data-testid="message-reply-cancel" aria-disabled={busy || undefined} onClick={() => { if (!busy) onCancel() }}>Cancel</NoticeButton>
        <NoticeButton data-testid="message-reply-send" className="composer-notice-button-primary" aria-disabled={busy || !text.trim() || over} onClick={() => void send()}>
          <StableLabel label="Send" pending={busy} pendingLabel="Sending…" />
        </NoticeButton>
      </div>
      {error && <p role="alert" data-testid="message-reply-error" className="mt-1 text-[11px] text-[var(--color-danger)]">{error}</p>}
    </div>
  )
}

export function InboxUserMessageCard({ message, now, onActed }: {
  message: UserMessage
  now: Date
  /** Acted on here: the Inbox keeps the row while it is on screen. */
  onActed: (message: UserMessage) => void
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const openTask = useOpenTask()
  const menu = usePopover<HTMLButtonElement>('below-right')
  const [panel, setPanel] = useState<Panel>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The reply form holds text: nothing else on the card may close it (only its Cancel or a sent reply). */
  const [replyDraft, setReplyDraft] = useState(false)
  /** What a step that leaves the message waiting did (Mute). */
  const [note, setNote] = useState<string | null>(null)
  const [settled, setSettled] = useState<{ text: string; taskId?: string; archived?: boolean } | null>(null)
  const sender = personName(message.sender)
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

  const choose = (next: Panel): void => {
    if (replyDraft) return
    setError(null)
    setNote(null)
    setPanel((current) => (current === next ? null : next))
  }

  return (
    <article
      data-testid="inbox-user-message"
      data-message-id={message.id}
      aria-label={`Message from ${sender}: ${message.title}`}
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)]/40 px-3 py-2.5"
    >
      <div className="min-w-0 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--color-text)] truncate" title={message.title}>{message.title}</div>
          <div className={`${LINE} truncate`}>{[sender, formatRelativeFromDate(new Date(message.createdAt), now)].join(' · ')}</div>
        </div>
        {!senderGone && message.sender && (
          <>
            <button
              ref={menu.triggerRef}
              type="button"
              data-testid="message-more"
              aria-haspopup="menu"
              aria-expanded={menu.open}
              aria-label="More actions"
              title="More actions"
              aria-disabled={replyDraft || undefined}
              onClick={() => { if (!replyDraft) menu.setOpen(!menu.open) }}
              className="shrink-0 rounded-md p-1 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)]"
            >
              <MoreHorizontal size={14} />
            </button>
            {menu.open && menu.style && createPortal(
              <div ref={menu.popoverRef} role="menu" aria-label="Message actions" style={menu.style} className={MENU_SURFACE}>
                <button type="button" role="menuitem" data-testid="message-mute" className={MENU_ITEM} onClick={() => {
                  menu.setOpen(false)
                  choose('mute')
                }}>
                  <BellOff size={12} />
                  Mute {sender}
                </button>
              </div>,
              document.body
            )}
          </>
        )}
      </div>
      <ReplyOrigin message={message} />
      {message.summary && (
        <div className="mt-1.5 whitespace-pre-wrap break-words text-[12px] text-[var(--color-text)]">{message.summary}</div>
      )}
      <MessageFileChips messageId={message.id} files={message.files} />

      {settled ? (
        <div data-testid="message-settled" className="mt-2 flex min-h-[26px] flex-wrap items-center gap-x-2 text-[11px] text-[var(--color-text-secondary)]">
          <span>{settled.text}</span>
          {settled.taskId && (
            <button type="button" className={TEXT_ACTION} onClick={() => openTask(settled.taskId!)}>Open the task</button>
          )}
          {settled.archived && (
            <button type="button" data-testid="message-undo-archive" className={TEXT_ACTION} onClick={() => void run('unarchive',
              () => window.api.messages.archive(message.id, false), () => setSettled(null))}>
              Undo
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <NoticeButton data-testid="message-open-with-agent" className="composer-notice-button-primary" aria-disabled={replyDraft || undefined} aria-expanded={panel === 'open'} onClick={() => choose('open')}>
              <Bot size={12} />
              Open with agent…
            </NoticeButton>
            <NoticeButton data-testid="message-make-task" aria-disabled={replyDraft || undefined} aria-expanded={panel === 'task'} onClick={() => choose('task')}>
              <ListTodo size={12} />
              Make a task…
            </NoticeButton>
            <NoticeButton
              data-testid="message-reply"
              aria-expanded={panel === 'reply'}
              aria-disabled={senderGone || replyDraft || undefined}
              title={senderGone ? 'The person who sent this no longer has an account' : undefined}
              onClick={() => { if (!senderGone) choose('reply') }}
            >
              <Reply size={12} />
              Reply
            </NoticeButton>
            <NoticeButton data-testid="message-archive" title="Archive" aria-label="Archive" aria-busy={busy === 'archive' || undefined} aria-disabled={busy !== null || replyDraft || undefined}
              onClick={() => { if (!replyDraft) void run('archive',
                () => window.api.messages.archive(message.id, true), () => setSettled({ text: 'Archived.', archived: true })) }}>
              {busy === 'archive' ? <Loader2 size={12} className="animate-spin" /> : <Archive size={12} />}
            </NoticeButton>
          </div>

          {panel === 'open' && (
            <AgentPicker kind="open" busy={busy === 'open'} onCancel={() => setPanel(null)} onGo={(agent, chatId) => void run('open',
              () => window.api.messages.openWithAgent({ messageId: message.id, agentId: agent.id, ...(chatId ? { chatId } : {}) }),
              (result: OpenWithAgentResult) => {
                setSettled({ text: `Opened with ${agent.name}.` })
                landInChat(result)
              })} />
          )}
          {panel === 'task' && (
            <AgentPicker kind="task" busy={busy === 'task'} onCancel={() => setPanel(null)} onGo={(agent) => void run('task',
              () => window.api.messages.makeTask({ messageId: message.id, agentId: agent.id }),
              (result: { taskId: string | null }) => {
                void queryClient.invalidateQueries({ queryKey: ['tasks'] })
                setSettled({
                  text: agent.kind === 'cloud'
                    ? `A Backlog task for ${agent.name} on Cinna; it runs once you confirm it there.`
                    : `A Backlog task for ${agent.name}; it runs once you approve it.`,
                  ...(result.taskId ? { taskId: result.taskId } : {})
                })
              })} />
          )}
          {panel === 'reply' && message.sender && (
            <ReplyForm
              messageId={message.id}
              to={sender}
              onText={setReplyDraft}
              onCancel={() => {
                setReplyDraft(false)
                setPanel(null)
              }}
              onSent={() => {
                setReplyDraft(false)
                onActed(message)
                setSettled({ text: `Reply sent to ${sender}.` })
                void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
              }}
            />
          )}
          {panel === 'mute' && message.sender && (
            <div data-testid="message-mute-confirm" className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--color-text-secondary)]">
                Mute {sender}? Their messages will arrive archived, without a notification. They aren’t told.
              </span>
              <div className="flex items-center gap-1.5">
                <NoticeButton data-testid="message-mute-cancel" aria-disabled={busy !== null} onClick={() => { if (busy === null) setPanel(null) }}>Cancel</NoticeButton>
                <NoticeButton data-testid="message-mute-go" className="composer-notice-button-primary" aria-disabled={busy !== null} onClick={() => void run('mute',
                  () => window.api.messages.mute(message.sender!.id, true),
                  () => {
                    setPanel(null)
                    setNote(`Muted ${sender}. Their next messages arrive archived.`)
                  })}>
                  <StableLabel label="Mute" pending={busy === 'mute'} pendingLabel="Muting…" />
                </NoticeButton>
              </div>
            </div>
          )}
          {note && !error && <p data-testid="message-note" className="mt-1.5 text-[11px] text-[var(--color-text-secondary)]">{note}</p>}
          {error && <p role="alert" data-testid="message-action-error" className="mt-1.5 text-[11px] text-[var(--color-danger)]">{error}</p>}
        </>
      )}
    </article>
  )
}
