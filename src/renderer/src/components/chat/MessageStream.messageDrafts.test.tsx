vi.hoisted(() => { Object.assign(window, { api: { app: { setTheme: async () => {} } } }) })
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { useAuthStore } from '../../stores/auth.store'
import { useMessagesSupportStore } from '../../hooks/useMessages'
import { MessageStream } from './MessageStream'
import type { MessageDraftDetail } from '../../../../shared/messages'

/**
 * A cloud agent's message draft in the transcript (user messages step 2,
 * D-b): its card where the profile's core offers drafts (`messages >= 2`),
 * otherwise the part's own line — in the saved transcript and live — and a
 * decided draft's `[Cinna]` continuation drawn as a line from its notice.
 */

const data = vi.hoisted(() => ({ messages: [] as unknown[] }))
vi.mock('../../hooks/useChat', () => ({ useChatDetail: () => ({ data: { messages: data.messages } }) }))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ data: [] }) }))
vi.mock('../../hooks/useAgentRequests', () => ({ useAgentRequests: () => ({ isPending: () => false }) }))
vi.mock('../../hooks/useStickToBottom', () => ({ useStickToBottom: () => ({ containerRef: { current: null }, contentRef: { current: null }, pinned: true, scrollToBottom: () => {} }) }))
vi.mock('./MessageMetaFooter', () => ({ MessageMetaFooter: () => null }))
vi.mock('./transcriptAnchor', () => ({ holdCollapseAnchor: () => () => {} }))
vi.mock('./QueuedMessages', () => ({
  QueuedMessages: () => null,
  useQueuedMessages: () => ({ chatId: 'chat', bubbles: [], holdsSent: false, handsOver: () => false, cancel: () => {} })
}))
vi.mock('../../stores/logger.store', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

const DRAFT: MessageDraftDetail = {
  id: 'd1', status: 'pending', source: 'agent', agent: { id: 'ag1', name: 'Researcher' }, sessionId: 'sess-1',
  sourceLabel: 'Researcher', to: 'Ann', recipient: { id: 'u-ann', email: 'ann@x.com', fullName: 'Ann Lee' }, recipientState: 'resolved', replyTo: null,
  title: 'Weekly numbers', callTitle: 'Weekly numbers', summary: 'Here they are.', body: 'All up.',
  files: [], edited: false, messageId: null, agentMessageId: null,
  createdAt: '2026-12-11T10:00:00Z', updatedAt: '2026-12-11T10:00:00Z', expiresAt: '2026-12-18T10:00:00Z', candidates: []
}
const PART = {
  kind: 'message_draft', text: 'Message to approve: Weekly numbers',
  draft: { draftId: 'd1', status: 'pending', to: 'Ann', title: 'Weekly numbers' }
}

const draft = vi.fn()

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><MessageStream chatId="chat" /></QueryClientProvider>)
}

function level(value: number): void {
  useMessagesSupportStore.setState({ profileId: 'alice', support: { supported: value > 0, level: value } })
}

beforeEach(() => {
  data.messages = []
  draft.mockReset().mockResolvedValue({ ok: true, draft: DRAFT })
  Object.assign(window, { api: { app: { setTheme: async () => {} }, messages: { draft }, capabilities: { list: vi.fn().mockResolvedValue([]), onUpdated: () => () => {}, onBuildingChanged: () => () => {} } } })
  useAuthStore.setState({ currentUser: { id: 'alice' } as never })
  useUIStore.setState({ verboseMode: false })
  useChatStore.setState({ streamingBlocks: [], isStreaming: false, liveBaselineMessageIds: null, inputRequests: [], settledInputRequestIds: [], pendingUserMessage: null })
  level(2)
})

const saved = (): void => {
  data.messages = [
    { id: 'm1', role: 'user', content: 'Send Ann the numbers' },
    { id: 'm2', role: 'assistant', content: 'Drafted it.', parts: [{ kind: 'text', text: 'Drafted it.' }, PART] }
  ]
}

describe('a message_draft part', () => {
  it.each([false, true])('is the draft’s card in a saved turn where core offers drafts (verbose %s)', async (verbose) => {
    // Mutation: drop the `message_draft` branch in either saved branch → a bubble with the line.
    useUIStore.setState({ verboseMode: verbose })
    saved()
    mount()
    const card = await screen.findByTestId('message-draft-card')
    expect(card.getAttribute('data-message-draft')).toBe('d1')
    expect(draft).toHaveBeenCalledWith('d1')
    expect(screen.queryByTestId('message-draft-line')).toBeNull()
  })

  it.each([false, true])('is a plain line on a core without drafts (verbose %s)', (verbose) => {
    useUIStore.setState({ verboseMode: verbose })
    level(1)
    saved()
    mount()
    expect(screen.getByTestId('message-draft-line').textContent).toBe('Message to approve: Weekly numbers')
    expect(screen.queryByTestId('message-draft-card')).toBeNull()
    expect(draft).not.toHaveBeenCalled()
  })

  it('is the card live, and the line live on a core without drafts', async () => {
    data.messages = [{ id: 'm1', role: 'user', content: 'Send Ann the numbers' }]
    useChatStore.setState({
      isStreaming: true,
      liveBaselineMessageIds: ['m1'],
      streamingBlocks: [
        { type: 'text', kind: 'text', content: 'Drafted it.' },
        { type: 'text', kind: 'message_draft', content: PART.text, draft: PART.draft }
      ]
    } as never)
    const view = mount()
    expect((await screen.findByTestId('message-draft-card')).getAttribute('data-message-draft')).toBe('d1')
    view.unmount()
    level(1)
    mount()
    expect(screen.getByTestId('message-draft-line').textContent).toBe('Message to approve: Weekly numbers')
  })
})

describe('a decided draft’s [Cinna] continuation', () => {
  it.each([
    ['sent', 'Told the agent: you sent it.'],
    ['declined', "Told the agent: you didn't send it."],
    ['expired', 'Told the agent: it expired unsent.']
  ])('reads %s from its notice, never from the words the agent got', (state, sentence) => {
    data.messages = [{
      id: 'm5', role: 'system',
      content: '[Cinna] The user sent your message "Weekly numbers" to Ann Lee.',
      parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'message_draft', draftId: 'd1', state, title: 'Weekly numbers' } }]
    }]
    const { container } = mount()
    fireEvent.click(screen.getByRole('button', { name: /^Expand \d+ steps?$/ }))
    expect(screen.getByText(sentence)).toBeTruthy()
    expect(container.querySelector(`[data-cinna-notice="message_draft:${state}"]`)).toBeTruthy()
  })
})
