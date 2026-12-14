import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxSnapshot } from '../../../../shared/inbox'
import type { UserMessage } from '../../../../shared/messages'
import { useToastStore } from '../../stores/toast.store'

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
    ok: true as const, chatId: 'chat-old', prefill: 'Read the message from Ann Lee <ann@x.com> in message.md and tell me how you’d take it from here.',
    attachments: [{ id: 'att-1', filename: 'message.md', size: 10, mimeType: 'text/markdown', source: 'local' as const }]
  })),
  makeTask: vi.fn(async (_input: unknown) => ({ ok: true as const, taskId: 'task-1' })),
  reply: vi.fn(async (_input: { clientRef: string }): Promise<{ ok: true } | { ok: false; message: string }> => ({ ok: true })),
  resend: vi.fn(async (_input: Record<string, unknown>): Promise<{ ok: true } | { ok: false; message: string }> => ({ ok: true })),
  saveFile: vi.fn(async (_input: unknown) => ({ ok: true as const, saved: true })),
  readFilePreview: vi.fn(async (_input: unknown) => ({ ok: true as const, kind: 'text' as const, text: '# Plan', truncated: false })),
  delegations: vi.fn(async (_messageId: string): Promise<{ ok: true; chats: Array<{ chatId: string; title: string; agentId: string | null; agentName: string | null; createdAt: string }> } | { ok: false; message: string }> =>
    ({ ok: true as const, chats: [] })),
  history: vi.fn(async () => ({
    messages: [
      { ...message('h1'), title: 'Old handover', handledAt: '2026-12-10T10:00:00Z', readAt: '2026-12-10T10:00:00Z' },
      { ...message('h2'), title: 'Status update', direction: 'sent' as const, sender: null, recipient: { id: 'bob', name: 'Bob Ray', email: 'bob@x.com' }, readAt: null, originChatId: 'chat-sent' },
      { ...message('h3'), title: 'Archived note', archived: true }
    ],
    mutes: [{ user: { id: 'eve', name: 'Eve Stone', email: 'eve@x.com' }, createdAt: '' }],
    error: null
  })),
  thread: vi.fn(async (_threadId: string): Promise<{ ok: true; messages: Array<UserMessage & { body: string }> } | { ok: false; message: string }> =>
    ({ ok: true as const, messages: [{ ...message('h3'), title: 'Archived note', body: '' }] })),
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
const { useFilePreviewStore } = await import('../../stores/filePreview.store')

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
    // The sender with the email (a name alone can be changed on the server), the full form in the tooltip.
    const senderLine = within(el).getByTestId('message-sender-line')
    expect(senderLine.textContent).toMatch(/^Ann Lee ann@x\.com · /)
    expect(within(senderLine).getByTitle('Ann Lee <ann@x.com>')).toBeTruthy()
    expect(within(el).getByText('Take over the deployment; staging is green.')).toBeTruthy()
    expect(within(el).getByTestId('message-file-chip').textContent).toContain('plan.md')
    expect(screen.getByText('1 waiting')).toBeTruthy()
    await waitFor(() => expect(api.markRead).toHaveBeenCalledWith('m1'))
    expect(api.markRead).toHaveBeenCalledTimes(1)
    expect(inboxWaitingCount(snapshot([message('a'), message('b')]))).toBe(2)
  })

  async function openMenu(el: HTMLElement): Promise<HTMLElement> {
    fireEvent.click(within(el).getByTestId('message-more'))
    return screen.findByRole('menu', { name: 'Message actions' })
  }

  async function pickAgent(title: string, name: string): Promise<void> {
    const dialog = await screen.findByRole('dialog', { name: title })
    fireEvent.click(await within(dialog).findByRole('button', { name: new RegExp(`^${name}`) }))
  }

  it('Delegate picks an agent in the agent picker and opens the message with it in a new chat: composer filled, nothing sent', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    // The card body's one button besides the file chips and the chevron.
    expect(within(el).queryByTestId('message-open-with-agent')).toBeNull()
    expect(within(el).queryByTestId('message-archive')).toBeNull()
    fireEvent.click(within(el).getByTestId('message-delegate'))
    await pickAgent('Delegate to an agent', 'Builder')
    // Mutation: pass a chat id from the picker → the call carries one.
    await waitFor(() => expect(api.openWithAgent).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'folder:builder' }))
    expect(screen.queryByRole('dialog', { name: 'Delegate to an agent' })).toBeNull()
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-old'))
    expect(useUIStore.getState().activeView).toBe('chat')
    const draft = useComposerDraftStore.getState().drafts[composerDraftKey('p1', 'chat:chat-old')]
    expect(draft.text).toBe('Read the message from Ann Lee <ann@x.com> in message.md and tell me how you’d take it from here.')
    expect(draft.files.attachments.map((a) => a.filename)).toEqual(['message.md'])
    expect(draft.sending).toBe(false)
    expect((await within(el).findByTestId('message-settled')).textContent).toContain('Delegated to Builder.')
    expect(within(el).queryByTestId('message-delegate')).toBeNull()
  })

  it('Delegate fills the new chat’s composer but does not navigate when the user has left the Inbox meanwhile', async () => {
    let resolveOpen!: (value: never) => void
    api.openWithAgent.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve as never }))
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-delegate'))
    await pickAgent('Delegate to an agent', 'Builder')
    await waitFor(() => expect(api.openWithAgent).toHaveBeenCalled())
    act(() => useUIStore.setState({ activeView: 'tasks' } as never))
    await act(async () => {
      resolveOpen({ ok: true, chatId: 'chat-away', prefill: 'Read it.', attachments: [] } as never)
    })
    // Mutation: navigate unconditionally → the view flips to chat.
    expect(useUIStore.getState().activeView).toBe('tasks')
    expect(useChatStore.getState().activeChatId).not.toBe('chat-away')
    expect(useComposerDraftStore.getState().drafts[composerDraftKey('p1', 'chat:chat-away')].text).toBe('Read it.')
  })

  it('a refused Delegate says why under the footer and closes nothing', async () => {
    api.openWithAgent.mockResolvedValueOnce({ ok: false, message: 'This message is no longer on Cinna.' } as never)
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-delegate'))
    await pickAgent('Delegate to an agent', 'Writer')
    expect((await within(el).findByTestId('message-action-error')).textContent).toBe('This message is no longer on Cinna.')
    expect(within(el).getByTestId('message-delegate')).toBeTruthy()
    expect(within(el).queryByTestId('message-settled')).toBeNull()
  })

  it('Make a task, from the chevron, creates it for the agent picked and says it waits for approval', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    const menu = await openMenu(el)
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Make a task', 'Archive', 'Reply', 'Mute Ann Lee'])
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1)
    fireEvent.click(within(menu).getByTestId('message-menu-make-task'))
    await pickAgent('Make a task for an agent', 'Writer')
    await waitFor(() => expect(api.makeTask).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'folder:writer' }))
    expect((await within(el).findByTestId('message-settled')).textContent).toContain('A Backlog task for Writer; it runs once you approve it.')
  })

  it('step 2: the picker lists cloud agents apart from folder ones and opens into a cloud chat with cinna attachments, unsent', async () => {
    api.agents.mockResolvedValueOnce([
      { id: 'folder:builder', name: 'Builder', chats: [] },
      { id: 'row-c', name: 'Cloud Desk', kind: 'cloud', chats: [] } as never
    ])
    api.openWithAgent.mockResolvedValueOnce({
      ok: true as const, chatId: 'chat-cloud', prefill: 'Read the message from Ann Lee <ann@x.com> in message.md and tell me how you’d take it from here.',
      attachments: [{ id: 'cf-md', filename: 'message.md', size: 10, mimeType: 'text/markdown', source: 'cinna' as never }]
    })
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(el).getByTestId('message-delegate'))
    const dialog = await screen.findByRole('dialog', { name: 'Delegate to an agent' })
    await within(dialog).findByText('On Cinna')
    expect(within(dialog).getByText('On this computer')).toBeTruthy()
    expect(within(within(dialog).getByRole('button', { name: /^Cloud Desk/ })).getByText('Cinna')).toBeTruthy()
    await pickAgent('Delegate to an agent', 'Cloud Desk')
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
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-make-task'))
    await pickAgent('Make a task for an agent', 'Cloud Desk')
    await waitFor(() => expect(api.makeTask).toHaveBeenCalledWith({ messageId: 'm1', agentId: 'row-c' }))
    const settled = await within(el).findByTestId('message-settled')
    expect(settled.textContent).toContain('A Backlog task for Cloud Desk on Cinna; it runs once you confirm it there.')
    expect(within(el).queryByText('Open the task')).toBeNull()
  })

  it('Reply opens a dialog that sends with one client_ref, reused on a retry, and keeps a refusal inside it', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    api.reply.mockResolvedValueOnce({ ok: false, message: 'Too many messages this hour; try again later.' })
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-reply'))
    const dialog = await screen.findByTestId('message-reply-dialog')
    expect(dialog.getAttribute('aria-label')).toBe('Reply to Ann Lee <ann@x.com>')
    const text = within(dialog).getByTestId('message-reply-text')
    await waitFor(() => expect(document.activeElement).toBe(text))
    expect(within(dialog).getByTestId('message-reply-count').textContent).toBe('0/20,000')
    expect((within(dialog).getByTestId('message-reply-send') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(text, { target: { value: 'On it.' } })
    expect(within(dialog).getByTestId('message-reply-count').textContent).toBe('6/20,000')
    fireEvent.click(within(dialog).getByTestId('message-reply-send'))
    expect((await within(dialog).findByTestId('message-reply-error')).textContent).toBe('Too many messages this hour; try again later.')
    expect(screen.getByTestId('message-reply-dialog')).toBe(dialog)
    fireEvent.click(within(dialog).getByTestId('message-reply-send'))
    await waitFor(() => expect(api.reply).toHaveBeenCalledTimes(2))
    const [first, second] = api.reply.mock.calls.map(([input]) => input as { messageId: string; text: string; clientRef: string })
    expect(first).toMatchObject({ messageId: 'm1', text: 'On it.' })
    expect(second.clientRef).toBe(first.clientRef)
    expect((await within(el).findByTestId('message-settled')).textContent).toContain('Reply sent to Ann Lee <ann@x.com>.')
    expect(screen.queryByTestId('message-reply-dialog')).toBeNull()
  })

  it('Send is disabled over the limit', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-reply'))
    const dialog = await screen.findByTestId('message-reply-dialog')
    fireEvent.change(within(dialog).getByTestId('message-reply-text'), { target: { value: 'x'.repeat(20_001) } })
    expect((within(dialog).getByTestId('message-reply-send') as HTMLButtonElement).disabled).toBe(true)
  })

  it('a reply holding text survives a press outside and Escape; only Cancel closes it, and Escape closes an empty one', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-reply'))
    let dialog = await screen.findByTestId('message-reply-dialog')
    fireEvent.change(within(dialog).getByTestId('message-reply-text'), { target: { value: 'draft' } })
    // Mutation: let the backdrop dismiss with text → the dialog is gone here.
    fireEvent.mouseDown(document.body)
    expect(screen.getByTestId('message-reply-dialog')).toBe(dialog)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('message-reply-dialog')).toBe(dialog)
    expect(api.reply).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByTestId('message-reply-cancel'))
    expect(screen.queryByTestId('message-reply-dialog')).toBeNull()

    // Empty, a press outside closes it, and so does Escape.
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-reply'))
    await screen.findByTestId('message-reply-dialog')
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('message-reply-dialog')).toBeNull()

    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-reply'))
    dialog = await screen.findByTestId('message-reply-dialog')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('message-reply-dialog')).toBeNull()

    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-reply'))
    dialog = await screen.findByTestId('message-reply-dialog')
    fireEvent.change(within(dialog).getByTestId('message-reply-text'), { target: { value: 'draft' } })
    fireEvent.click(within(dialog).getByTestId('message-reply-cancel'))
    expect(screen.queryByTestId('message-reply-dialog')).toBeNull()
  })

  it('Archive, from the chevron, takes the card out and offers Undo on the toast', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    listMock.mockResolvedValue(snapshot([]))
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-archive'))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('m1', true))
    await waitFor(() => expect(screen.queryByTestId('inbox-user-message')).toBeNull())
    const toast = useToastStore.getState().toast
    expect(toast?.message).toContain('Archived')
    expect(toast?.action?.label).toBe('Undo')
    expect(toast?.durationMs).toBeGreaterThanOrEqual(5000)
    listMock.mockResolvedValue(snapshot([message('m1')]))
    await act(async () => { await toast!.action!.run() })
    expect(api.archive).toHaveBeenLastCalledWith('m1', false)
    expect(await card()).toBeTruthy()
  })

  it('Archive after Mute still takes the card out, though Mute had it kept', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(await openMenu(el)).getByRole('menuitem', { name: 'Mute Ann Lee' }))
    fireEvent.click(within(el).getByTestId('message-mute-go'))
    await waitFor(() => expect(api.mute).toHaveBeenCalled())
    listMock.mockResolvedValue(snapshot([]))
    fireEvent.click(within(await openMenu(el)).getByTestId('message-menu-archive'))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('m1', true))
    await waitFor(() => expect(screen.queryByTestId('inbox-user-message')).toBeNull())
  })

  it('a card kept for a step taken here is let go once the Messages history opens', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(await openMenu(el)).getByRole('menuitem', { name: 'Mute Ann Lee' }))
    fireEvent.click(within(el).getByTestId('message-mute-go'))
    await waitFor(() => expect(api.mute).toHaveBeenCalled())
    listMock.mockResolvedValue(snapshot([]))
    await act(async () => { await client.refetchQueries({ queryKey: ['inbox'] }) })
    expect(screen.getByTestId('inbox-user-message')).toBeTruthy()
    fireEvent.click(screen.getByTestId('inbox-messages-toggle'))
    fireEvent.click(screen.getByTestId('inbox-messages-toggle'))
    await waitFor(() => expect(screen.queryByTestId('inbox-user-message')).toBeNull())
  })

  it('Mute is behind the chevron and confirms inline before muting the sender', async () => {
    listMock.mockResolvedValue(snapshot([message('m1')]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    fireEvent.click(within(await openMenu(el)).getByRole('menuitem', { name: 'Mute Ann Lee' }))
    expect(api.mute).not.toHaveBeenCalled()
    fireEvent.click(within(el).getByTestId('message-mute-go'))
    await waitFor(() => expect(api.mute).toHaveBeenCalledWith('ann', true))
    expect((await within(el).findByTestId('message-note')).textContent).toContain('Muted Ann Lee <ann@x.com>.')
  })

  it('names a deleted sender, keeps the chevron with Reply disabled and no Mute; a reply links to the chat it answers', async () => {
    listMock.mockResolvedValue(snapshot([
      message('gone', { sender: null }),
      message('re', { title: 'Re: Q3 report', replyTo: 'orig', originChatId: 'chat-origin' })
    ]))
    render(createElement(InboxView), { wrapper })
    const [gone, re] = await screen.findAllByTestId('inbox-user-message')
    expect(within(gone).getByTestId('message-sender-line').textContent).toMatch(/^Deleted user · /)
    const menu = await openMenu(gone)
    const reply = within(menu).getByTestId('message-menu-reply')
    expect(reply.getAttribute('aria-disabled')).toBe('true')
    expect(reply.getAttribute('title')).toBe('The person who sent this no longer has an account')
    expect(within(menu).queryByTestId('message-mute')).toBeNull()
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(0)
    fireEvent.click(reply)
    expect(screen.queryByTestId('message-reply-dialog')).toBeNull()
    expect(within(re).queryByText(/Reply to your message/)).toBeNull()
    fireEvent.click(within(re).getByTestId('message-origin-chat'))
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-origin'))
  })

  it('a file chip previews a file the app can show and saves any other; its right-click Download saves', async () => {
    useFilePreviewStore.getState().close()
    listMock.mockResolvedValue(snapshot([message('m1', {
      files: [
        { id: 'f1', name: 'plan.md', size: 2048, mimeType: 'text/markdown' },
        { id: 'f2', name: 'bundle.zip', size: 4096, mimeType: 'application/zip' }
      ]
    })]))
    render(createElement(InboxView), { wrapper })
    const el = await card()
    const [plan, bundle] = within(el).getAllByTestId('message-file-chip')
    expect(plan.getAttribute('aria-label')).toBe('Preview plan.md')
    expect(bundle.getAttribute('aria-label')).toBe('Save bundle.zip')
    fireEvent.click(plan)
    await waitFor(() => expect(api.readFilePreview).toHaveBeenCalledWith({ messageId: 'm1', fileId: 'f1', name: 'plan.md', mimeType: 'text/markdown' }))
    expect(useFilePreviewStore.getState().target).toEqual({ type: 'messageFile', holder: 'message', id: 'm1', fileId: 'f1', filename: 'plan.md', mimeType: 'text/markdown' })
    await waitFor(() => expect(useFilePreviewStore.getState().text).toBe('# Plan'))
    expect(api.saveFile).not.toHaveBeenCalled()
    useFilePreviewStore.getState().close()

    fireEvent.click(bundle)
    await waitFor(() => expect(api.saveFile).toHaveBeenCalledWith({ messageId: 'm1', fileId: 'f2', name: 'bundle.zip' }))
    expect(api.readFilePreview).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(plan, { clientX: 10, clientY: 10 })
    fireEvent.click(await screen.findByTestId('message-file-download'))
    await waitFor(() => expect(api.saveFile).toHaveBeenLastCalledWith({ messageId: 'm1', fileId: 'f1', name: 'plan.md' }))
    expect(screen.queryByTestId('message-file-download')).toBeNull()
    expect(api.readFilePreview).toHaveBeenCalledTimes(1)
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

  const SENT = { ...message('h2'), title: 'Status update', direction: 'sent' as const, sender: null, recipient: { id: 'bob', name: 'Bob Ray', email: 'bob@x.com' }, readAt: null, originChatId: 'chat-sent' }
  const sentFull = (over: Partial<UserMessage> = {}) => ({ ...SENT, body: 'Deploy notes for your agent.', ...over })

  function historyWith(messages: UserMessage[]): void {
    api.history.mockResolvedValue({ messages, mutes: [], error: null } as never)
  }

  async function openRow(title: RegExp): Promise<HTMLElement> {
    listMock.mockResolvedValue(snapshot([]))
    render(createElement(InboxView), { wrapper })
    fireEvent.click(await screen.findByTestId('inbox-messages-toggle'))
    const rows = await screen.findAllByTestId('messages-history-row')
    const row = rows.find((el) => title.test(el.textContent ?? ''))!
    const button = within(row).getByRole('button')
    expect(button.getAttribute('aria-haspopup')).toBe('dialog')
    fireEvent.click(button)
    const modal = await screen.findByTestId('messages-history-modal')
    await waitFor(() => expect(within(modal).queryByTestId('messages-history-loading')).toBeNull())
    return modal
  }

  async function chevronMenu(modal: HTMLElement): Promise<HTMLElement> {
    fireEvent.click(within(modal).getByTestId('messages-history-more'))
    return screen.findByRole('menu', { name: 'Message actions' })
  }

  async function startResend(modal: HTMLElement): Promise<void> {
    const menu = await chevronMenu(modal)
    // Every row was sent: Re-send, never a plain Send, Edit or Don't send.
    expect(within(menu).queryByTestId('message-edit')).toBeNull()
    expect(within(menu).queryByTestId('message-cancel')).toBeNull()
    fireEvent.click(within(menu).getByTestId('messages-history-resend'))
    await within(modal).findByTestId('message-edit-title')
  }

  it('lists handled, archived and sent messages with their state; a row opens its message, which unarchives; and unmutes', async () => {
    listMock.mockResolvedValue(snapshot([]))
    // Unarchived, the message waits in the Inbox again: the history's next read no longer has it.
    const defaultHistory = api.history.getMockImplementation()!
    api.history.mockImplementation(async () => {
      const read = await defaultHistory()
      return api.archive.mock.calls.length ? { ...read, messages: read.messages.filter((m) => m.id !== 'h3') } : read
    })
    render(createElement(InboxView), { wrapper })
    const toggle = await screen.findByTestId('inbox-messages-toggle')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const rows = await screen.findAllByTestId('messages-history-row')
    expect(rows.map((row) => within(row).getByText(/^(Handled|Sent|Archived)$/).textContent)).toEqual(['Handled', 'Sent', 'Archived'])
    // No read receipts.
    expect(screen.queryByText(/read/i)).toBeNull()
    expect(within(rows[1]).getByText('Bob Ray')).toBeTruthy()
    // Every row names the person with the email, the full form in the tooltip.
    expect(within(rows[1]).getByText('bob@x.com')).toBeTruthy()
    expect(within(rows[1]).getByTitle('Bob Ray <bob@x.com>')).toBeTruthy()
    fireEvent.click(within(rows[2]).getByRole('button', { name: /Archived note/ }))
    const modal = await screen.findByTestId('messages-history-modal')
    await waitFor(() => expect(api.thread).toHaveBeenCalledWith('t-h3'))
    // The dialog is the card: its heading is the title with the state pill; the Inbox card's "sender · time" under it.
    const received = await within(modal).findByTestId('messages-history-received-card')
    expect(modal.getAttribute('aria-label')).toBe('Archived note')
    expect(within(received).getByTestId('message-sender-line').textContent).toMatch(/^Ann Lee ann@x\.com · /)
    expect(within(received).queryByTestId('message-footer')).toBeNull()
    expect(within(modal).getByTestId('messages-history-state').textContent).toBe('Archived')
    // No origin chat: Unarchive alone, a plain button.
    expect(within(modal).queryByTestId('messages-history-more')).toBeNull()
    // None of the Inbox card's steps belong here.
    expect(within(modal).queryByTestId('message-delegate')).toBeNull()
    fireEvent.click(await within(modal).findByTestId('messages-history-unarchive'))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('h3', false))
    // It waits in the Inbox now: the modal closes and says where it went; the row leaves the history.
    await waitFor(() => expect(screen.queryByTestId('messages-history-modal')).toBeNull())
    expect(useToastStore.getState().toast?.message).toBe('Back in your Inbox.')
    await waitFor(() => expect(screen.queryByRole('button', { name: /Archived note/ })).toBeNull())
    expect(api.markRead).not.toHaveBeenCalled()
    api.history.mockImplementation(defaultHistory)
    const muted = screen.getByTestId('messages-muted')
    fireEvent.click(within(muted).getByRole('button', { name: 'Unmute Eve Stone' }))
    await waitFor(() => expect(api.mute).toHaveBeenCalledWith('eve', false))
    fireEvent.click(toggle)
    expect(screen.queryByTestId('messages-history')).toBeNull()
  })

  it('a received, archived message with an origin chat: Open origin chat, and Unarchive behind the chevron; the body shows', async () => {
    historyWith([message('h4', { title: 'Re: Plan', archived: true, originChatId: 'chat-re', replyTo: 'orig' })])
    api.thread.mockResolvedValueOnce({ ok: true, messages: [{ ...message('h4', { title: 'Re: Plan', archived: true, originChatId: 'chat-re' }), body: 'The full brief.' }] })
    const modal = await openRow(/Re: Plan/)
    expect(within(modal).getByTestId('message-body').textContent).toBe('The full brief.')
    expect(within(modal).getAllByTestId('message-file-chip')).toHaveLength(1)
    // The footer's Open origin chat is the reply's way back: no second link for it.
    expect(within(modal).queryByTestId('message-origin-chat')).toBeNull()
    // Escape with the menu open closes the menu, not the modal.
    let menu = await chevronMenu(modal)
    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'Message actions' })).toBeNull())
    expect(screen.getByTestId('messages-history-modal')).toBeTruthy()
    // A refusal stays in the card's error slot, under its buttons, and closes nothing.
    api.archive.mockResolvedValueOnce({ ok: false, message: 'Couldn’t reach Cinna.' } as never)
    menu = await chevronMenu(modal)
    fireEvent.click(within(menu).getByTestId('messages-history-unarchive'))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('h4', false))
    expect((await within(modal).findByTestId('message-action-error')).textContent).toBe('Couldn’t reach Cinna.')
    expect(screen.getByTestId('messages-history-modal')).toBeTruthy()
    fireEvent.click(within(modal).getByTestId('messages-history-origin'))
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-re'))
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('a sent message opens as its send card; Open origin chat closes it and goes to the chat; other messages of its thread follow', async () => {
    historyWith([SENT])
    api.thread.mockResolvedValueOnce({ ok: true, messages: [sentFull(), { ...message('h9'), title: 'Re: Status update', summary: 'Thanks.', body: '' }] })
    const modal = await openRow(/Status update/)
    // The dialog is the card: its title is the heading, with the Sent pill; the time is on the To line; no inner title line.
    expect(modal.getAttribute('aria-label')).toBe('Status update')
    expect(within(modal).getByTestId('messages-history-state').textContent).toBe('Sent')
    expect(within(modal).queryByText('Sent message')).toBeNull()
    const sentCard = within(modal).getByTestId('messages-history-sent-card')
    expect(within(sentCard).queryByText(/You sent this/)).toBeNull()
    expect(within(sentCard).queryByTestId('message-title')).toBeNull()
    expect(within(sentCard).getByTestId('message-sent-when').textContent).toMatch(/^· /)
    // The buttons are the dialog's footer, outside the scrolling card.
    expect(within(sentCard).queryByTestId('messages-history-origin')).toBeNull()
    expect(within(sentCard).getByTestId('message-body').textContent).toBe('Deploy notes for your agent.')
    expect(within(sentCard).getByTestId('message-storage-note')).toBeTruthy()
    expect(within(sentCard).queryByTestId('message-send')).toBeNull()
    const thread = within(modal).getByTestId('messages-history-thread')
    expect(within(thread).getByText('Conversation')).toBeTruthy()
    // The history's own one-line rows; the open message is not one of them.
    const items = within(thread).getAllByTestId('messages-history-thread-item')
    expect(items.map((item) => item.getAttribute('data-message-id'))).toEqual(['h9'])
    expect(within(items[0]).getByLabelText('Received')).toBeTruthy()
    expect(within(items[0]).getByText('Ann Lee')).toBeTruthy()
    expect(within(thread).getByText('Re: Status update')).toBeTruthy()
    fireEvent.click(within(modal).getByTestId('messages-history-origin'))
    await waitFor(() => expect(screen.queryByTestId('messages-history-modal')).toBeNull())
    expect(useChatStore.getState().activeChatId).toBe('chat-sent')
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('Re-send edits the message and sends it with the edits; a refusal stays on the card, the retry reuses its client_ref; then it closes with a toast', async () => {
    historyWith([SENT])
    api.thread.mockResolvedValue({ ok: true, messages: [sentFull()] })
    api.resend.mockResolvedValueOnce({ ok: false, message: 'Cinna had a problem (HTTP 503); send again in a moment.' })
    const modal = await openRow(/Status update/)
    await startResend(modal)
    fireEvent.change(within(modal).getByTestId('message-edit-title'), { target: { value: 'Status update, again' } })
    fireEvent.change(within(modal).getByTestId('message-edit-body'), { target: { value: 'New notes.' } })
    fireEvent.click(within(modal).getByTestId('message-file-remove'))
    // Editing: neither Escape nor a press outside closes it.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.mouseDown(document.body)
    expect(screen.getByTestId('messages-history-modal')).toBeTruthy()
    fireEvent.click(within(modal).getByTestId('message-send'))
    expect((await within(modal).findByTestId('message-error')).textContent).toContain('HTTP 503')
    expect(screen.getByTestId('messages-history-modal')).toBeTruthy()
    fireEvent.click(within(modal).getByTestId('message-send'))
    await waitFor(() => expect(screen.queryByTestId('messages-history-modal')).toBeNull())
    expect(api.resend).toHaveBeenCalledTimes(2)
    const [first, second] = api.resend.mock.calls.map(([input]) => input)
    expect(first).toEqual({ messageId: 'h2', clientRef: expect.any(String), title: 'Status update, again', body: 'New notes.', removedFileIds: ['f1'] })
    expect(second.clientRef).toBe(first.clientRef)
    expect(useToastStore.getState().toast?.message).toBe('Sent to Bob Ray <bob@x.com> again.')
    await waitFor(() => expect(api.history.mock.calls.length).toBeGreaterThan(1))
  })

  it('Revert leaves Re-send, discarding the edits, back to the sent view; the next Re-send has a new client_ref', async () => {
    historyWith([SENT])
    api.thread.mockResolvedValue({ ok: true, messages: [sentFull()] })
    const modal = await openRow(/Status update/)
    await startResend(modal)
    fireEvent.change(within(modal).getByTestId('message-edit-title'), { target: { value: 'Changed' } })
    fireEvent.click(within(modal).getByTestId('message-more-actions'))
    const menu = await screen.findByRole('menu', { name: 'Message actions' })
    expect(within(menu).queryByTestId('message-edit')).toBeNull()
    expect(within(menu).queryByTestId('message-cancel')).toBeNull()
    fireEvent.click(within(menu).getByTestId('message-revert'))
    await waitFor(() => expect(within(modal).queryByTestId('message-edit-title')).toBeNull())
    expect(within(modal).queryByTestId('message-edit-title')).toBeNull()
    expect(within(modal).getByTestId('messages-history-state').textContent).toBe('Sent')
    expect(within(modal).getByTestId('messages-history-origin')).toBeTruthy()
    await startResend(modal)
    expect((within(modal).getByTestId('message-edit-title') as HTMLInputElement).value).toBe('Status update')
    fireEvent.click(within(modal).getByTestId('message-send'))
    await waitFor(() => expect(api.resend).toHaveBeenCalledWith({ messageId: 'h2', clientRef: expect.any(String) }))
  })

  it('a message of the Conversation opens in place of the current one, as the history has it; the rows wait while Re-send is open', async () => {
    const reply = message('h9', { title: 'Re: Status update', summary: 'Thanks.', threadId: SENT.threadId })
    historyWith([SENT, { ...reply, archived: true, originChatId: 'chat-reply' }])
    api.thread.mockResolvedValue({ ok: true, messages: [sentFull(), { ...reply, body: 'Reply brief.' }] })
    const modal = await openRow(/^.*Status update.*Sent/)
    fireEvent.click(within(within(modal).getByTestId('messages-history-thread')).getByRole('button', { name: /Re: Status update/ }))
    // The same modal, now the reply as its Inbox card, with the history's state (archived, its origin chat).
    const received = await within(modal).findByTestId('messages-history-received-card')
    expect(received.getAttribute('data-message-id')).toBe('h9')
    expect(modal.getAttribute('aria-label')).toBe('Re: Status update')
    expect(within(received).getByTestId('message-body').textContent).toBe('Reply brief.')
    expect(within(modal).getByTestId('messages-history-state').textContent).toBe('Archived')
    expect(within(modal).getByTestId('messages-history-origin')).toBeTruthy()
    expect(within(modal).queryByTestId('messages-history-sent-card')).toBeNull()
    const back = within(within(modal).getByTestId('messages-history-thread')).getByRole('button', { name: /Status update/ })
    fireEvent.click(back)
    await within(modal).findByTestId('messages-history-sent-card')
    await startResend(modal)
    expect(within(modal).getByTestId('messages-history-state').textContent).toBe('Re-sending')
    const row = within(within(modal).getByTestId('messages-history-thread')).getByRole('button', { name: /Re: Status update/ }) as HTMLButtonElement
    expect(row.disabled).toBe(true)
  })

  it('a Re-send being edited outlives its row leaving the history', async () => {
    historyWith([SENT])
    api.thread.mockResolvedValue({ ok: true, messages: [sentFull()] })
    const modal = await openRow(/Status update/)
    await startResend(modal)
    fireEvent.change(within(modal).getByTestId('message-edit-title'), { target: { value: 'Kept edit' } })
    historyWith([])
    await act(async () => { await client.invalidateQueries() })
    await waitFor(() => expect(screen.queryAllByTestId('messages-history-row')).toHaveLength(0))
    expect(screen.getByTestId('messages-history-modal')).toBeTruthy()
    expect((within(modal).getByTestId('message-edit-title') as HTMLInputElement).value).toBe('Kept edit')
  })

  it('Revert clears a Re-send refusal; Escape with the chevron menu open closes only the menu', async () => {
    historyWith([SENT])
    api.thread.mockResolvedValue({ ok: true, messages: [sentFull()] })
    api.resend.mockResolvedValueOnce({ ok: false, message: 'Too many messages this hour; try again later.' })
    const modal = await openRow(/Status update/)
    // Read-only: Escape on the open menu leaves the modal open.
    let menu = await chevronMenu(modal)
    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'Message actions' })).toBeNull())
    expect(screen.getByTestId('messages-history-modal')).toBeTruthy()
    await startResend(modal)
    fireEvent.click(within(modal).getByTestId('message-send'))
    expect((await within(modal).findByTestId('message-error')).textContent).toContain('Too many messages')
    fireEvent.click(within(modal).getByTestId('message-more-actions'))
    menu = await screen.findByRole('menu', { name: 'Message actions' })
    fireEvent.click(within(menu).getByTestId('message-revert'))
    await waitFor(() => expect(within(modal).queryByTestId('message-edit-title')).toBeNull())
    expect(within(modal).queryByTestId('message-error')).toBeNull()
  })

  it('without an origin chat, Re-send is the one button; a deleted recipient is picked again before Send', async () => {
    const gone = { ...SENT, originChatId: null, recipient: null }
    historyWith([gone])
    api.thread.mockResolvedValue({ ok: true, messages: [{ ...gone, body: 'b' }] })
    const modal = await openRow(/Status update/)
    expect(modal.getAttribute('aria-label')).toBe('Status update')
    expect(within(modal).getByTestId('message-recipient').textContent).toBe('Deleted user')
    expect(within(modal).queryByTestId('messages-history-more')).toBeNull()
    expect(within(modal).queryByTestId('messages-history-origin')).toBeNull()
    fireEvent.click(within(modal).getByTestId('messages-history-resend'))
    await within(modal).findByTestId('message-edit-title')
    expect(within(modal).getByTestId('message-recipient-note').textContent).toBe('That account no longer exists; pick who receives it.')
    expect(within(modal).getByTestId('message-recipient-search')).toBeTruthy()
    expect(within(modal).getByTestId('message-send').getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(within(modal).getByTestId('message-send'))
    expect(api.resend).not.toHaveBeenCalled()
  })

  it('a reply offers no Change of recipient in Re-send', async () => {
    const reply = { ...SENT, replyTo: 'orig', title: 'Re: Q3' }
    historyWith([reply])
    api.thread.mockResolvedValue({ ok: true, messages: [{ ...reply, body: '' }] })
    const modal = await openRow(/Re: Q3/)
    await startResend(modal)
    expect(within(modal).queryByTestId('message-recipient-change')).toBeNull()
  })

  const HANDLED = message('h5', { title: 'Old handover', handledAt: '2026-12-10T10:00:00Z', readAt: '2026-12-10T10:00:00Z' })

  it('a handled received message offers Delegate: the picked agent opens it in a new chat and the modal closes', async () => {
    historyWith([HANDLED])
    api.thread.mockResolvedValueOnce({ ok: true, messages: [{ ...HANDLED, body: 'The brief.' }] })
    const modal = await openRow(/Old handover/)
    // None delegated yet: no section, no "none" sentence.
    await waitFor(() => expect(api.delegations).toHaveBeenCalledWith('h5'))
    expect(within(modal).queryByTestId('messages-history-delegations')).toBeNull()
    expect(within(modal).queryByText('Delegated to')).toBeNull()
    fireEvent.click(within(modal).getByTestId('messages-history-delegate'))
    const picker = await screen.findByRole('dialog', { name: 'Delegate to an agent' })
    fireEvent.click(await within(picker).findByRole('button', { name: /^Builder/ }))
    // Always a new chat: no chat id.
    await waitFor(() => expect(api.openWithAgent).toHaveBeenCalledWith({ messageId: 'h5', agentId: 'folder:builder' }))
    await waitFor(() => expect(screen.queryByTestId('messages-history-modal')).toBeNull())
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-old'))
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('lists the chats a received message was delegated to, newest first, under Delegated to; a row opens its chat', async () => {
    historyWith([HANDLED])
    api.thread.mockResolvedValueOnce({ ok: true, messages: [{ ...HANDLED, body: 'The brief.' }] })
    api.delegations.mockResolvedValueOnce({ ok: true, chats: [
      { chatId: 'chat-b', title: 'Second take', agentId: 'folder:writer', agentName: 'Writer', createdAt: '2026-12-11T09:00:00Z' },
      { chatId: 'chat-a', title: 'First take', agentId: 'folder:builder', agentName: null, createdAt: '2026-12-10T09:00:00Z' }
    ] })
    const modal = await openRow(/Old handover/)
    const section = await within(modal).findByTestId('messages-history-delegations')
    expect(within(section).getByRole('heading').textContent).toBe('Delegated to')
    const rows = within(section).getAllByTestId('messages-history-delegation')
    expect(rows.map((row) => row.getAttribute('data-chat-id'))).toEqual(['chat-b', 'chat-a'])
    expect(within(rows[0]).getByText('Writer')).toBeTruthy()
    expect(within(rows[0]).getByText('Second take')).toBeTruthy()
    // An agent that is gone keeps its row under a generic name.
    expect(within(rows[1]).getByText('Agent')).toBeTruthy()
    // Above the conversation, in the same scroll area as the message.
    const card = within(modal).getByTestId('messages-history-received-card')
    expect(card.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(within(rows[1]).getByRole('button'))
    await waitFor(() => expect(screen.queryByTestId('messages-history-modal')).toBeNull())
    await waitFor(() => expect(useChatStore.getState().activeChatId).toBe('chat-a'))
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('an archived received message offers no Delegate', async () => {
    const archived = message('h6', { title: 'Shelved note', archived: true, handledAt: '2026-12-10T10:00:00Z' })
    historyWith([archived])
    api.thread.mockResolvedValueOnce({ ok: true, messages: [{ ...archived, body: '' }] })
    const modal = await openRow(/Shelved note/)
    expect(within(modal).getByTestId('messages-history-unarchive')).toBeTruthy()
    expect(within(modal).queryByTestId('messages-history-delegate')).toBeNull()
  })

  it('says when the conversation could not be read, shows what the row has, and offers no Re-send', async () => {
    historyWith([SENT])
    api.thread.mockResolvedValue({ ok: false, message: 'Couldn’t reach Cinna.' })
    const modal = await openRow(/Status update/)
    // In the dialog footer's error line, under its buttons.
    expect(within(modal).getByTestId('message-error').textContent).toBe('Couldn’t reach Cinna.')
    expect(modal.getAttribute('aria-label')).toBe('Status update')
    expect(within(modal).queryByTestId('messages-history-more')).toBeNull()
    expect(within(modal).queryByTestId('messages-history-resend')).toBeNull()
    expect(within(modal).getByTestId('messages-history-origin')).toBeTruthy()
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
