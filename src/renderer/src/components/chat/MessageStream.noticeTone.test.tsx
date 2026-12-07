vi.hoisted(() => { Object.assign(window, { api: { app: { setTheme: async () => {} }, system: { openExternal: async () => ({ success: true }) } } }) })
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { MessageStream } from './MessageStream'

/**
 * A saved `agent_transition` row whose `parts` mark it a warning stays an
 * expanded warning row in compact mode; a row without that part (every row
 * from before the tone) is the info dot it always was.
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

const WARNING = 'Gemini answered an error (503): The model is currently unreachable.'

beforeEach(() => {
  data.messages = []
  useUIStore.setState({ verboseMode: false })
  useChatStore.setState({ streamingBlocks: [], isStreaming: false, liveBaselineMessageIds: null, inputRequests: [], settledInputRequestIds: [], pendingUserMessage: null })
})

describe('a saved notice row in compact mode', () => {
  it('shows a warning row expanded, and an old info row as the dot', () => {
    // Mutation: drop the `tone` read in MessageStream → both rows are dots.
    data.messages = [
      { id: 'u1', role: 'user', content: 'hi', parts: null },
      { id: 'n1', role: 'agent_transition', content: 'Starting up', parts: null },
      { id: 'n2', role: 'agent_transition', content: WARNING, parts: [{ kind: 'notice', text: WARNING, tone: 'warning' }] }
    ]
    const { container } = render(<MessageStream chatId="chat" />)
    const warnings = container.querySelectorAll('[data-notice-tone="warning"]')
    expect(warnings).toHaveLength(1)
    expect(warnings[0].textContent).toBe(WARNING)
    expect(container.querySelectorAll('[data-dot-kind="agent_notice"]')).toHaveLength(1)
    expect(screen.queryByText('Starting up')).toBeNull()
  })

  const groups = (): (string | null)[] =>
    screen.getAllByRole('button', { name: /^Expand \d+ steps?$/ }).map((b) => b.getAttribute('aria-label'))
  const cinnaRow = { id: 's1', role: 'system', content: '[Cinna] x', parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'building_mode' } }] }

  it('puts a [Cinna] message, the notice after it and the turn’s steps in one group', async () => {
    data.messages = [
      cinnaRow,
      { id: 'n1', role: 'agent_transition', content: 'Starting up', parts: null },
      { id: 'a1', role: 'assistant', content: 'Done.', parts: [
        { kind: 'tool', text: '', toolId: 't1', toolName: 'Read' },
        { kind: 'tool_result', text: 'out', toolId: 't1', toolStream: 'stdout' },
        { kind: 'text', text: 'Done.' }
      ] }
    ]
    const { container } = render(<MessageStream chatId="chat" />)
    expect(groups()).toEqual(['Expand 4 steps'])
    fireEvent.mouseEnter(container.querySelector('[data-dot-kind="agent_notice"]')!)
    expect((await screen.findByRole('tooltip')).textContent).toBe('Starting up')
    fireEvent.click(screen.getByRole('button', { name: 'Expand 4 steps' }))
    expect(container.querySelector('[data-notice-text]')!.textContent).toBe('Starting up')
  })

  it('keeps a live notice readable until something follows it, then folds it into the same group', () => {
    data.messages = [cinnaRow]
    const notice = { type: 'text' as const, kind: 'notice' as const, content: 'Starting up' }
    useChatStore.setState({ isStreaming: true, streamingBlocks: [notice] })
    render(<MessageStream chatId="chat" />)
    expect(screen.getByText('Starting up')).toBeTruthy()
    expect(groups()).toEqual(['Expand 1 step'])
    act(() => useChatStore.setState({ streamingBlocks: [notice, { type: 'text', kind: 'text', content: 'Hello' }] }))
    expect(screen.queryByText('Starting up')).toBeNull()
    expect(groups()).toEqual(['Expand 2 steps'])
  })

  it('keeps every notice a readable row of its own in verbose mode', () => {
    useUIStore.setState({ verboseMode: true })
    data.messages = [{ id: 'n1', role: 'agent_transition', content: 'Starting up', parts: null }]
    const { container } = render(<MessageStream chatId="chat" />)
    expect(screen.getByText('Starting up').closest('button')).toBeNull()
    expect(container.querySelector('[data-step-dot]')).toBeNull()
  })
})
