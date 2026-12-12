import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxSnapshot } from '../../../../shared/inbox'
import type { UserMessage } from '../../../../shared/messages'

/**
 * A message someone sent, waiting in the Inbox (user messages, part B): the
 * card's actions, each through main and none of them sending anything to an
 * agent, and the Messages history behind the header toggle.
 */

const listMock = vi.fn<() => Promise<InboxSnapshot>>()
const api = {
  markRead: vi.fn(async (_id: string) => ({ ok: true })),
  archive: vi.fn(async (_id: string, _archived: boolean) => ({ ok: true })),
  mute: vi.fn(async (_userId: string, _muted: boolean) => ({ ok: true })),
  agents: vi.fn(async () => [
    { id: 'folder:builder', name: 'Builder', chats: [{ id: 'chat-old', title: 'Earlier work', updatedAt: '2026-12-10T10:00:00Z' }] },
    { id: 'folder:writer', name: 'Writer', chats: [] }
  ]),
  openWithAgent: vi.fn(async (_input: unknown) => ({
    ok: true as const, chatId: 'chat-old', prefill: 'Read the message from Ann Lee in message.md and tell me how you’d take it from here.',
    attachments: [{ id: 'att-1', filename: 'message.md', size: 10, mimeType: 'text/markdown', source: 'local' as const }]
  })),
  makeTask: vi.fn(async (_input: unknown) => ({ ok: true as const, taskId: 'task-1' })),
  reply: vi.fn(async (_input: { clientRef: string }): Promise<{ ok: true } | { ok: false; message: string }> => ({ ok: true })),
  saveFile: vi.fn(async () => ({ ok: true as const, saved: true })),
  history: vi.fn(async () => ({
    messages: [
      { ...message('h1'), title: 'Old handover', handledAt: '2026-12-10T10:00:00Z', readAt: '2026-12-10T10:00:00Z' },
      { ...message('h2'), title: 'Status update', direction: 'sent' as const, sender: null, recipient: { id: 'bob', name: 'Bob Ray', email: 'bob@x.com' }, readAt: null, originChatId: 'chat-sent' },
      { ...message('h3'), title: 'Archived note', archived: true }
    ],
    mutes: [{ user: { id: 'eve', name: 'Eve Stone', email: 'eve@x.com' }, createdAt: '' }],
    error: null
  })),
  thread: vi.fn(async () => ({ ok: true as const, messages: [{ ...message('h3'), title: 'Archived note', body: '' }] })),
  refresh: vi.fn(async () => {}),
  support: vi.fn(async () => ({ supported: true })),
  onChanged: () => () => {},
  onApprovalsChanged: () => () => {},
  onSupportChanged: () => () => {},
  approval: vi.fn(async (): Promise<unknown> => null),
  answerApproval: vi.fn(async () => ({ ok: true as const, status: 'sent' as const, message: 'Sent to Bob Ray (bob@x.com).' }))
}

;(window as unknown as { api: Record<string, unknown> }).api = {
  app: { setTheme: async () => undefined },
  inbox: { list: () => listMock(), answer: vi.fn() },
  tasks: { list: async () => [] },
  messages: api,
  agents: {
    list: async () => [],
    syncRemote: async () => ({ success: true }),
    onRemoteSyncComplete: () => () => {},
    onReadinessChanged: () => () => {}
  }
}

function message(id: string, over: Partial<UserMessage> = {}): UserMessage {
  return {
    id, threadId: `t-${id}`, replyTo: null,
    sender: { id: 'ann', name: 'Ann Lee', email: 'ann@x.com' },
    recipient: { id: 'me', name: 'Me', email: 'me@x.com' },
    title: 'Deployment handover', summary: 'Take over the deployment; staging is green.',
    files: [{ id: 'f1', name: 'plan.md', size: 2048, mimeType: 'text/markdown' }],
    createdAt: '2026-12-11T10:00:00Z', updatedAt: '2026-12-11T10:00:00Z', readAt: null, handledAt: null, archived: false,
    direction: 'received', originChatId: null, ...over
  }
}

const { InboxView } = await import('./InboxView')
const { useUIStore } = await import('../../stores/ui.store')
const { useChatStore } = await import('../../stores/chat.store')
const { useAuthStore } = await import('../../stores/auth.store')
const { useMessagesSupportStore } = await import('../../hooks/useMessages')
const { inboxWaitingCount } = await import('../../hooks/useInbox')
const { composerDraftKey, useComposerDraftStore } = await import('../../stores/composerDraft.store')

const snapshot = (userMessages: UserMessage[]): InboxSnapshot =>
  ({ entries: [], unreadable: [], dispatch: [], updates: [], disconnected: [], github: [], credentialsLocked: [], userMessages })

let client: QueryClient
function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return createElement(QueryClientProvider, { client }, children)
}

function support(on: boolean): void {
  useMessagesSupportStore.setState({ profileId: 'p1', support: { supported: on } })
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  vi.clearAllMocks()
  listMock.mockReset()
  useAuthStore.setState({ currentUser: { id: 'p1' } } as never)
  support(true)
  useUIStore.setState({ activeView: 'inbox' } as never)
})
afterEach(() => client.clear())

async function card(): Promise<HTMLElement> {
  return screen.findByTestId('inbox-user-message')
}

describe('a waiting message in the Inbox', () => {
  it('shows sender, time, title, summary and files, counts it as waiting, and marks it read once', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    expect(within(el).getByText('Deployment handover')).toBeTruthy()
    expect(within(el).getByText(/^Ann Lee · /)).toBeTruthy()
    expect(within(el).getByText('Take over the deployment; staging is green.')).toBeTruthy()
    expect(within(el).getByTestId('message-file-chip').textContent).toContain('plan.md')
    expect(screen.getByText('1 waiting')).toBeTruthy()
    await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('m1'))
    expect(api.markRead).toHaveBeenCalledTimes(1)
    expect(inboxWaitingCount(snapshot([message('a'), message('b')]))).toBe(2)
  })

  it('Open with agent… fills the chosen chat’s composer with the attachments and prefill, opens the chat, and sends nothing', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-open-with-agent'))
    const chat = await within(el).findByTestId('message-chat-select')
    fireEvent.change(chat, { target: { value: 'chat-old' } })
    fireEvent.click(within(el).getByTestId('message-open-go'))
    await waitFor(() => expect(api.openWithAgent).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'folder:builder', chatId: 'chat-old' }))
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-old'))
    expect(useUIStore.getState().activeView).toBe('chat')
    const draft = useComposerDraftStore.getState().drafts[composerDraftKey('p1', 'chat:chat-old')]
    expect(draft.text).toBe('Read the message from Ann Lee in message.md and tell me how you’d take it from here.')
    expect(draft.files.attachments.map((a) => a.filename)).toEqual(['message.md'])
    expect(draft.sending).toBe(false)
  })

  it('Make a task… creates it for the chosen agent and says it waits for approval', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-make-task'))
    const agent = await within(el).findByTestId('message-agent-select')
    fireEvent.change(agent, { target: { value: 'folder:writer' } })
    fireEvent.click(within(el).getByTestId('message-task-go'))
    await waitFor(() => expect(api.makeTask).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'folder:writer' }))
    expect((await within(el).findByTestId('message-settled')).textContent).toContain('A Backlog task for Writer; it runs once you approve it.')
  })

  it('step 2: lists cloud agents apart from folder ones and opens into a cloud chat with cinna attachments, unsent', async () => {
    api.agents.mockResolvedValueOnce([
      { id: 'folder:builder', name: 'Builder', chats: [] },
      { id: 'row-c', name: 'Cloud Desk', kind: 'cloud', chats: [] } as never
    ])
    api.openWithAgent.mockResolvedValueOnce({
      ok: true as const, chatId: 'chat-cloud', prefill: 'Read the message from Ann Lee in message.md and tell me how you’d take it from here.',
      attachments: [{ id: 'cf-md', filename: 'message.md', size: 10, mimeType: 'text/markdown', source: 'cinna' as never }]
    })
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-open-with-agent'))
    const select = await within(el).findByTestId('message-agent-select')
    expect([...select.querySelectorAll('optgroup')].map((group) => group.getAttribute('label'))).toEqual(['On this computer', 'On Cinna'])
    expect(within(select).getByText('Cloud Desk (cloud)')).toBeTruthy()
    fireEvent.change(select, { target: { value: 'row-c' } })
    fireEvent.click(within(el).getByTestId('message-open-go'))
    await waitFor(() => expect(api.openWithAgent).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'row-c' }))
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-cloud'))
    const draft = useComposerDraftStore.getState().drafts[composerDraftKey('p1', 'chat:chat-cloud')]
    expect(draft.files.attachments).toEqual([{ id: 'cf-md', filename: 'message.md', size: 10, mimeType: 'text/markdown', source: 'cinna' }])
    expect(draft.sending).toBe(false)
  })

  it('step 2: a cloud task says it is confirmed on Cinna and offers no local task before the pull brought it', async () => {
    api.agents.mockResolvedValueOnce([{ id: 'row-c', name: 'Cloud Desk', kind: 'cloud', chats: [] } as never])
    api.makeTask.mockResolvedValueOnce({ ok: true as const, taskId: null as never })
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-make-task'))
    await within(el).findByTestId('message-agent-select')
    fireEvent.click(within(el).getByTestId('message-task-go'))
    await waitFor(() => expect(api.makeTask).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'row-c' }))
    const settled = await within(el).findByTestId('message-settled')
    expect(settled.textContent).toContain('A Backlog task for Cloud Desk on Cinna; it runs once you confirm it there.')
    expect(within(el).queryByText('Open the task')).toBeNull()
  })

  it('Reply sends with one client_ref per form, reused on a retry, and keeps a refusal on the card', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    api.reply.mockResolvedValueOnce({ ok: false, message: 'Too many messages this hour; try again later.' })
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-reply'))
    const text = within(el).getByTestId('message-reply-text')
    expect(within(el).getByTestId('message-reply-count').textContent).toBe('0/20,000')
    fireEvent.change(text, { target: { value: 'On it.' } })
    expect(within(el).getByTestId('message-reply-count').textContent).toBe('6/20,000')
    fireEvent.click(within(el).getByTestId('message-reply-send'))
    expect((await within(el).findByTestId('message-reply-error')).textContent).toBe('Too many messages this hour; try again later.')
    fireEvent.click(within(el).getByTestId('message-reply-send'))
    await waitFor(() => expect(api.reply).toHaveBeenCalledTimes(2))
    const [first, second] = api.reply.mock.calls.map(([input]) => input as { messageId: string; text: string; clientRef: string })
    expect(first).toMatchObject({ messageId: 'm1', text: 'On it.' })
    expect(second.clientRef).toBe(first.clientRef)
    expect((await within(el).findByTestId('message-settled')).textContent).toContain('Reply sent to Ann Lee.')
  })

  it('while the reply holds text the other triggers are disabled and only its Cancel closes it', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-reply'))
    fireEvent.change(within(el).getByTestId('message-reply-text'), { target: { value: 'draft' } })
    for (const id of ['message-open-with-agent', 'message-make-task', 'message-more', 'message-reply', 'message-archive']) {
      expect(within(el).getByTestId(id).getAttribute('aria-disabled')).toBe('true')
    }
    fireEvent.click(within(el).getByTestId('message-reply'))
    fireEvent.click(within(el).getByTestId('message-make-task'))
    expect(within(el).getByTestId('message-reply-form')).toBeTruthy()
    expect(api.archive).not.toHaveBeenCalled()
    fireEvent.click(within(el).getByTestId('message-reply-cancel'))
    expect(within(el).queryByTestId('message-reply-form')).toBeNull()
    expect(within(el).getByTestId('message-make-task').getAttribute('aria-disabled')).toBeNull()
  })

  it('Archive archives it and offers Undo in place', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-archive'))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('m1', true))
    expect((await within(el).findByTestId('message-settled')).textContent).toContain('Archived.')
    fireEvent.click(within(el).getByTestId('message-undo-archive'))
    await waitFor(() => expect(api.archive).toHaveBeenLastCalledWith('m1', false))
  })

  it('Mute is behind ⋯ and confirms inline before muting the sender', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-more'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Mute Ann Lee' }))
    expect(api.mute).not.toHaveBeenCalled()
    fireEvent.click(within(el).getByTestId('message-mute-go'))
    await waitFor(() => expect(api.mute).toHaveBeenCalledWith('ann', true))
    expect((await within(el).findByTestId('message-note')).textContent).toContain('Muted Ann Lee.')
  })

  it('names a deleted sender and offers no Reply or Mute; a reply links to the chat it answers', async () => {
    listMock.mockResolvedValue(snapshot([
      message('gone', { sender: null }),
      message('re', { title: 'Re: Q3 report', replyTo: 'orig', originChatId: 'chat-origin' })
    ]))
    render(createElement(InboxView), { wrapper })
    const [gone, re] = await screen.findAllByTestId('inbox-user-message')
    expect(within(gone).getByText(/^Deleted user · /)).toBeTruthy()
    expect(within(gone).getByTestId('message-reply').getAttribute('aria-disabled')).toBe('true')
    expect(within(gone).queryByTestId('message-more')).toBeNull()
    expect(within(re).queryByText(/Reply to your message/)).toBeNull()
    fireEvent.click(within(re).getByTestId('message-origin-chat'))
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-origin'))
  })
})

describe('the Messages history', () => {
  it('is offered only while the core carries messages', async () => {
    support(false)
    listMock.mockResolvedValue(snapshot([]))
    render(createElement(InboxView), { wrapper })
    await screen.findByText('Nothing is waiting on you.')
    expect(screen.queryByTestId('inbox-messages-toggle')).toBeNull()
  })

  it('lists handled, archived and sent messages with their state, expands a thread, unarchives, and unmutes', async () => {
    listMock.mockResolvedValue(snapshot([]))
    render(createElement(InboxView), { wrapper })
    const toggle = await screen.findByTestId('inbox-messages-toggle')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const rows = await screen.findAllByTestId('messages-history-row')
    expect(rows.map((row) => within(row).getByText(/^(Handled|Sent|Archived)$/).textContent)).toEqual(['Handled', 'Sent', 'Archived'])
    // No read receipts.
    expect(screen.queryByText(/read/i)).toBeNull()
    expect(within(rows[1]).getByText('Bob Ray')).toBeTruthy()
    fireEvent.click(within(rows[2]).getByRole('button', { name: /Archived note/ }))
    await waitFor(() => expect(api.thread).toHaveBeenCalledWith('t-h3'))
    fireEvent.click(await within(rows[2]).findByTestId('messages-history-unarchive'))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('h3', false))
    const muted = screen.getByTestId('messages-muted')
    fireEvent.click(within(muted).getByRole('button', { name: 'Unmute Eve Stone' }))
    await waitFor(() => expect(api.mute).toHaveBeenCalledWith('eve', false))
    fireEvent.click(toggle)
    expect(screen.queryByTestId('messages-history')).toBeNull()
  })
})

describe('an agent’s send waiting in the Inbox (msg_)', () => {
  it('keeps its row after Send from the card, with what it settled as, and re-reads the Inbox at once', async () => {
    // Mutation: drop the card's onAnswered → the row is not retained and vanishes at the next read.
    const ask = {
      requestId: 'msg_call-1', source: 'local' as const, taskId: 't1', taskTitle: 'Q3 report', chatId: 'c1', agentId: 'a1',
      request: { kind: 'question' as const, questions: [{ question: 'Builder wants to send “Q3” to Bob.', multiSelect: false, options: [{ label: 'Send' }, { label: 'Cancel' }] }] },
      resume: 'reply' as const, createdAt: new Date('2026-12-11T09:00:00Z')
    }
    api.approval.mockResolvedValue({
      requestId: 'msg_call-1', chatId: 'c1', toolCallId: 'call-1', agentId: 'a1', agentName: 'Builder', to: 'Bob',
      recipient: { id: 'bob', email: 'bob@x.com', fullName: 'Bob Ray' }, candidates: [], recipientNote: null,
      title: 'Q3', summary: 'Numbers attached.', body: '', files: [], replyTo: null, busy: false, error: null
    })
    listMock.mockResolvedValue({ ...snapshot([]), entries: [ask] })
    render(createElement(InboxView), { wrapper })
    const send = await screen.findByRole('button', { name: /^Send/ })
    listMock.mockResolvedValue(snapshot([]))
    api.approval.mockResolvedValue(null)
    const reads = listMock.mock.calls.length
    fireEvent.click(send)
    await waitFor(() => expect(api.answerApproval).toHaveBeenCalled())
    expect(await screen.findByText('Sent to Bob Ray (bob@x.com).')).toBeTruthy()
    await waitFor(() => expect(listMock.mock.calls.length).toBeGreaterThan(reads))
    expect(screen.getByText('Sent to Bob Ray (bob@x.com).')).toBeTruthy()
  })
})
