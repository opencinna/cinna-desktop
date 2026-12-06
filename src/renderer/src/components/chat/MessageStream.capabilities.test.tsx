vi.hoisted(() => { Object.assign(window, { api: { app: { setTheme: async () => {} } } }) })
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { MessageStream } from './MessageStream'
import { CAPABILITIES_PROPOSE_TOOL, CAPABILITIES_PROVIDER_NAME, CAPABILITIES_SEARCH_TOOL } from '../../../../shared/capabilityDiscovery'

/**
 * Capability discovery in the transcript: the propose row is a card (or a
 * one-line row that shows none of the agent's input), a search refused for
 * the chat's mode carries Switch to building, and a `[Cinna]` continuation
 * is a blue dot whose line is drawn from its notice, not from its content.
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

const api = {
  list: vi.fn(),
  buildingMode: vi.fn(),
  switchToBuilding: vi.fn(),
  onUpdated: vi.fn(() => () => {}),
  onBuildingChanged: vi.fn(() => () => {})
}

const REASON = '**secret** [x](http://a.example)'
const proposeRow = (over: Record<string, unknown> = {}) => ({
  id: 'm2', role: 'tool_call', toolCallId: 'call-1', toolName: CAPABILITIES_PROPOSE_TOOL, toolProvider: CAPABILITIES_PROVIDER_NAME,
  toolInput: { ref: 'core-marketplace:erp', reason: REASON }, content: '{"status":"proposed"}', toolError: false, ...over
})

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><MessageStream chatId="chat" /></QueryClientProvider>)
}

beforeEach(() => {
  data.messages = []
  api.list.mockReset().mockResolvedValue([])
  api.buildingMode.mockReset().mockResolvedValue(false)
  api.switchToBuilding.mockReset().mockResolvedValue({ ok: true })
  Object.assign(window, { api: { app: { setTheme: async () => {} }, capabilities: api } })
  useUIStore.setState({ verboseMode: false })
  useChatStore.setState({ streamingBlocks: [], isStreaming: false, liveBaselineMessageIds: null, inputRequests: [], settledInputRequestIds: [], pendingUserMessage: null })
})

describe('capability rows in the transcript', () => {
  it('asks main nothing for a chat without a capabilities call', () => {
    data.messages = [{ id: 'm1', role: 'user', content: 'hi' }]
    mount()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('draws a propose call with no proposal as Not recorded, showing none of its input', async () => {
    data.messages = [proposeRow()]
    const { container } = mount()
    expect(await screen.findByText('· Not recorded — there is nothing to act on.')).toBeTruthy()
    expect(api.list).toHaveBeenCalledWith('chat')
    expect(container.textContent).not.toContain('secret')
    expect(container.querySelector('a, strong')).toBeNull()
  })

  it('keeps an invalid propose call to one line, showing none of its input', () => {
    data.messages = [proposeRow({ toolError: true, content: '{"error":{"code":"invalid_input"}}' })]
    const { container } = mount()
    expect(screen.getByText(/nothing was proposed/)).toBeTruthy()
    expect(container.textContent).not.toContain('secret')
    expect(container.querySelector('a, strong')).toBeNull()
  })

  it('offers Switch to building on a search the chat’s mode refused', async () => {
    data.messages = [{
      id: 'm3', role: 'tool_call', toolCallId: 'call-2', toolName: CAPABILITIES_SEARCH_TOOL, toolProvider: CAPABILITIES_PROVIDER_NAME,
      toolInput: { query: 'erp' }, toolError: false,
      content: JSON.stringify({ status: 'refused', refusal: { code: 'conversation_mode', message: 'Switch to building mode first.' } })
    }]
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to building' }))
    expect(api.switchToBuilding).toHaveBeenCalledWith('chat')
    expect(await screen.findByText('Building mode is on.')).toBeTruthy()
  })

  it('keeps an ordinary search result as a tool row', async () => {
    data.messages = [{
      id: 'm3', role: 'tool_call', toolCallId: 'call-2', toolName: CAPABILITIES_SEARCH_TOOL, toolProvider: CAPABILITIES_PROVIDER_NAME,
      toolInput: { query: 'erp' }, toolError: false, content: JSON.stringify({ data: [], count: 0 })
    }]
    mount()
    await waitFor(() => expect(api.list).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Switch to building' })).toBeNull()
  })
})

describe('a continuation', () => {
  const expand = (): void => { fireEvent.click(screen.getByRole('button', { name: /^Expand \d+ steps?$/ })) }

  it('is one blue dot, then a line from its notice with what was sent behind the chevron', () => {
    data.messages = [{
      id: 'm4', role: 'system',
      content: '[Cinna] The user installed Something Else 2.0 (plugin). Continue the task.',
      parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'capability_proposal', proposalId: 'p1', state: 'ready', title: 'Company ERP' } }]
    }]
    const { container } = mount()
    expect(screen.queryByText('Told the agent: Company ERP is installed')).toBeNull()
    expect(container.querySelector('[data-cinna-notice-dot="ready"] .bg-\\[var\\(--color-severity-info\\)\\]\\/70')).toBeTruthy()
    expand()
    expect(screen.getByText('Told the agent: Company ERP is installed')).toBeTruthy()
    // Not the system-turn block, and not the content.
    expect(screen.queryByRole('button', { name: /^Cinna Desktop · / })).toBeNull()
    expect(container.textContent).not.toContain('Something Else')
    fireEvent.click(screen.getByRole('button', { name: 'Told the agent: Company ERP is installed' }))
    expect(container.textContent).toContain('Sent to the agent: [Cinna] The user installed Something Else 2.0 (plugin). Continue the task.')
  })

  it('says each outcome, and the building switch', () => {
    const row = (id: string, notice: Record<string, unknown>) => ({ id, role: 'system', content: '[Cinna] x', parts: [{ kind: 'cinna_notice', text: '', notice }] })
    data.messages = [
      row('a', { kind: 'capability_proposal', proposalId: 'p', state: 'failed', title: 'Company ERP' }),
      row('b', { kind: 'capability_proposal', proposalId: 'p', state: 'dismissed', title: 'Company ERP' }),
      row('c', { kind: 'capability_proposal', proposalId: 'p', state: 'undone', title: 'Company ERP' }),
      row('d', { kind: 'building_mode' })
    ]
    const { container } = mount()
    // A failure is red, every other outcome blue.
    const red = (id: string): boolean => container.querySelector(`[data-cinna-notice-dot="${id}"]`)!.innerHTML.includes('--color-danger')
    expect(['failed', 'dismissed', 'undone', 'building_mode'].map(red)).toEqual([true, false, false, false])
    expand()
    expect(screen.getByText('Told the agent: installing Company ERP failed')).toBeTruthy()
    expect(screen.getByText('Told the agent: you dismissed Company ERP')).toBeTruthy()
    expect(screen.getByText('Told the agent: Company ERP was removed')).toBeTruthy()
    expect(screen.getByText('Switched this chat to building mode')).toBeTruthy()
  })

  it('says each phase-2 action by its own verb, and keeps the phase-1 words when the notice names none', () => {
    const row = (id: string, state: string, action: string | null, title = 'Pricing FAQ') =>
      ({ id, role: 'system', content: '[Cinna] x', parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'capability_proposal', proposalId: 'p', state, title, ...(action ? { action } : {}) } }] })
    data.messages = [
      row('a', 'ready', 'use_in_chat'),
      row('b', 'ready', 'delegate', 'Research agent'),
      row('c', 'ready', 'install_agent', 'Invoice bot'),
      row('d', 'ready', 'connect', 'Linear'),
      row('e', 'ready', 'install', 'Company ERP'),
      row('f', 'failed', 'use_in_chat'),
      row('g', 'failed', 'delegate', 'Research agent'),
      row('h', 'failed', 'install_agent', 'Invoice bot'),
      row('i', 'failed', 'connect', 'Linear'),
      row('j', 'ready', 'use_in_chat', ''),
      row('k', 'dismissed', 'delegate', 'Research agent')
    ]
    mount()
    expand()
    for (const text of [
      'Told the agent: you shared Pricing FAQ',
      'Told the agent: you approved delegating to Research agent',
      'Told the agent: Invoice bot is installed as a new agent',
      'Told the agent: Linear is connected',
      'Told the agent: Company ERP is installed',
      'Told the agent: sharing Pricing FAQ failed',
      'Told the agent: delegating to Research agent failed',
      'Told the agent: installing Invoice bot as a new agent failed',
      'Told the agent: connecting Linear failed',
      'Told the agent: you shared the item',
      'Told the agent: you dismissed Research agent'
    ]) expect(screen.getByText(text)).toBeTruthy()
  })

  it('joins the tool steps around it in one group, and previews what was sent', async () => {
    data.messages = [
      { id: 't', role: 'tool_call', toolCallId: 'c', toolName: 'read_file', toolInput: {}, content: 'ok', toolError: false },
      { id: 'n', role: 'system', content: '[Cinna] Building mode.', parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'building_mode' } }] }
    ]
    const { container } = mount()
    expect(screen.getByRole('button', { name: 'Expand 2 steps' })).toBeTruthy()
    fireEvent.mouseEnter(container.querySelector('[data-cinna-notice-dot="building_mode"]')!)
    const tip = await screen.findByRole('tooltip')
    expect(tip.textContent).toBe('Switched this chat to building mode[Cinna] Building mode.')
  })

  it('is a line of its own in verbose mode', () => {
    useUIStore.setState({ verboseMode: true })
    data.messages = [{ id: 'n', role: 'system', content: '[Cinna] x', parts: [{ kind: 'cinna_notice', text: '', notice: { kind: 'building_mode' } }] }]
    const { container } = mount()
    expect(screen.getByText('Switched this chat to building mode')).toBeTruthy()
    expect(container.querySelector('[data-step-dot]')).toBeNull()
  })

  it('leaves a system row without a notice to the system-turn block', () => {
    data.messages = [{ id: 'm5', role: 'system', content: 'Task prompt' }]
    mount()
    expect(screen.getByRole('button', { name: 'Cinna Desktop · Task prompt' })).toBeTruthy()
  })
})
