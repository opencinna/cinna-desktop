import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '../../stores/chat.store'
import type { InboxSnapshot } from '../../../../shared/inbox'
import type { MessageDraftDetail } from '../../../../shared/messages'

/** A draft a cloud agent prepared on core, waiting in the Inbox under "To approve" (user messages step 2). */

const listMock = vi.fn<() => Promise<InboxSnapshot>>()
const draft: MessageDraftDetail = {
  id: 'd1', status: 'pending', source: 'agent', agent: { id: 'ag1', name: 'Researcher' }, sessionId: 's1',
  sourceLabel: 'Researcher', to: 'Ann', recipient: { id: 'ann', email: 'ann@x.com', fullName: 'Ann Lee' }, recipientState: 'resolved',
  replyTo: null, title: 'Weekly numbers', callTitle: 'Weekly numbers', summary: 'Here they are.', body: 'B', files: [],
  edited: false, messageId: null, agentMessageId: null, createdAt: '2026-12-11T10:00:00Z', updatedAt: '2026-12-11T10:00:00Z',
  expiresAt: '2026-12-18T10:00:00Z', candidates: []
}
const api = {
  draft: vi.fn(async () => ({ ok: true as const, draft })),
  sendDraft: vi.fn(async () => ({ ok: true as const, draft: { ...draft, status: 'sent' as const } })),
  declineDraft: vi.fn(),
  pickDraftRecipient: vi.fn(),
  searchUsers: vi.fn(async () => ({ ok: true, people: [] })),
  refresh: vi.fn(async () => {}),
  support: vi.fn(async () => ({ supported: true, level: 2 })),
  onChanged: () => () => {},
  onDraftChanged: () => () => {},
  onApprovalsChanged: () => () => {},
  onSupportChanged: () => () => {}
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

const { InboxView } = await import('./InboxView')
const { useUIStore } = await import('../../stores/ui.store')
const { useAuthStore } = await import('../../stores/auth.store')
const { useMessagesSupportStore, messageDraftKey } = await import('../../hooks/useMessages')
const { INBOX_QUERY_KEY } = await import('../../hooks/useInbox')

const snapshot = (drafts: MessageDraftDetail[]): InboxSnapshot =>
  ({ entries: [], unreadable: [], dispatch: [], updates: [], disconnected: [], github: [], credentialsLocked: [], userMessages: [], drafts })

let client: QueryClient
function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return createElement(QueryClientProvider, { client }, children)
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  vi.clearAllMocks()
  listMock.mockReset()
  useAuthStore.setState({ currentUser: { id: 'p1' } } as never)
  useMessagesSupportStore.setState({ profileId: 'p1', support: { supported: true, level: 2 } })
  useUIStore.setState({ activeView: 'inbox' } as never)
})
afterEach(() => client.clear())

describe('a draft waiting in the Inbox', () => {
  it('shows "To approve" and the source once, counts it as waiting, and keeps the row with its settled line after Send', async () => {
    listMock.mockResolvedValue(snapshot([draft]))
    render(createElement(InboxView), { wrapper })
    const row = await screen.findByTestId('inbox-draft-row')
    expect(row.getAttribute('data-draft-id')).toBe('d1')
    // The ask rows' shell: a title, "source · time" (the source once), and no link without a bound chat.
    expect(within(row).getByText('Message to approve')).toBeTruthy()
    expect(within(row).getByText(/^Researcher · /)).toBeTruthy()
    await within(row).findByTestId('message-draft-card')
    expect(within(row).getAllByText(/Researcher/)).toHaveLength(1)
    expect(within(row).queryByText('Open the chat')).toBeNull()
    expect(screen.getByText('1 waiting')).toBeTruthy()

    // The next read no longer holds it: the row stays, settled, where it was.
    listMock.mockResolvedValue(snapshot([]))
    await act(async () => fireEvent.click(within(row).getByTestId('message-send')))
    await act(async () => { await client.invalidateQueries({ queryKey: INBOX_QUERY_KEY }) })
    expect((await screen.findByTestId('message-draft-status')).textContent).toBe('Sent to Ann Lee <ann@x.com>: Weekly numbers')
    expect(screen.getByTestId('inbox-draft-row')).toBeTruthy()
    expect(client.getQueryData(messageDraftKey('d1'))).toMatchObject({ ok: true, draft: { status: 'sent' } })
  })

  it('offers "Open the chat" when main bound the draft to a local chat', async () => {
    listMock.mockResolvedValue(snapshot([{ ...draft, chatId: 'chat-9' }]))
    render(createElement(InboxView), { wrapper })
    const row = await screen.findByTestId('inbox-draft-row')
    await act(async () => fireEvent.click(await within(row).findByText('Open the chat')))
    expect(useChatStore.getState().activeChatId).toBe('chat-9')
    expect(useUIStore.getState().activeView).toBe('chat')
  })
})
