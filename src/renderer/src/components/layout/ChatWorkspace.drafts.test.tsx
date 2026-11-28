import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => {
  window.api = { app: { setTheme: async () => {} } } as never
  return {
    agents: [{ id: 'a1', name: 'First', skills: [] }, { id: 'a2', name: 'Second', skills: [] }],
    modes: [{ id: 'm1', name: 'Default', colorPreset: 'slate', mcpProviderIds: [] }, { id: 'm2', name: 'Chosen', colorPreset: 'rose', mcpProviderIds: [] }]
  }
})
// Minimal view reads the chat's pending handoff from the query cache; no client here.
vi.mock('../tasks/PendingHandoffControl', () => ({ useChatHandoffPending: () => false }))
vi.mock('../../hooks/useAppSettings', () => ({ useAppSettings: () => ({ data: { defaultMultiAgentRouting: 'human' } }) }))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ data: fixtures.agents }) }))
vi.mock('../../hooks/useChatModes', () => ({ useChatModes: () => ({ data: fixtures.modes }), useDefaultChatMode: () => ({ data: fixtures.modes[0] }) }))
vi.mock('../../hooks/useProviders', () => ({ useProviders: () => ({ data: [] }) }))
vi.mock('../../hooks/useModels', () => ({ useModels: () => ({ data: [] }) }))
vi.mock('../../hooks/useMcp', () => ({ useMcpProviders: () => ({ data: [] }) }))
vi.mock('../../hooks/useHintsEnabled', () => ({ useHintsEnabled: () => false }))
vi.mock('../../hooks/useNewChatFlow', () => ({ useNewChatFlow: () => ({ startNewChat: vi.fn() }), resolveModel: () => null }))
vi.mock('../../hooks/useApplyChatMode', () => ({ useApplyChatMode: () => vi.fn() }))
vi.mock('../../hooks/useNewChatLike', () => ({ useNewChatLike: () => vi.fn(async () => undefined) }))
vi.mock('../../hooks/useChat', () => ({ useChatDetail: () => ({ data: null }) }))
vi.mock('../chat/MessageStream', () => ({ MessageStream: () => <p>Existing chat</p> }))
vi.mock('../ui/HintBar', () => ({ HintBar: () => null }))
vi.mock('../chat/NoAiConnectionNotice', () => ({ NoAiConnectionNotice: () => null }))
vi.mock('../chat/ExamplePromptTags', () => ({ ExamplePromptTags: () => null }))
vi.mock('../chat/ComposerReadiness', () => ({ RefusableExamplePrompts: ({ children }: { children: React.ReactNode }) => children, readinessRefusal: () => null, usePickedFolder: () => ({ folder: null, pending: false }) }))
vi.mock('../chat/ChatInput', () => ({ ChatInput: (props: {
  chatModeMenu?: { activeId: string; onSelectMode: (mode: unknown) => void }
  pendingAgentIds?: string[]; pendingMcpIds?: string[]
  onTogglePendingAgent?: (id: string) => void; onTogglePendingMcp?: (id: string) => void
  sendHold?: string | null
}) => <div>
  <output data-testid="hold">{props.sendHold ?? ''}</output>
  <output data-testid="selections">{JSON.stringify({ mode: props.chatModeMenu?.activeId, agents: props.pendingAgentIds, mcps: props.pendingMcpIds })}</output>
  <button onClick={() => props.chatModeMenu?.onSelectMode(fixtures.modes[1])}>Choose mode</button>
  <button onClick={() => props.chatModeMenu?.onSelectMode(null)}>No mode</button>
  <button onClick={() => props.onTogglePendingAgent?.('a2')}>Toggle agent</button>
  <button onClick={() => props.onTogglePendingMcp?.('server')}>Toggle server</button>
</div> }))
const { ChatWorkspace } = await import('./ChatWorkspace')
const { useChatStore } = await import('../../stores/chat.store')
const { useAuthStore } = await import('../../stores/auth.store')
const { useUIStore, NO_CHAT_MODE } = await import('../../stores/ui.store')
beforeEach(() => {
  window.ResizeObserver = class { observe() {} disconnect() {} } as never
  useChatStore.getState().reset()
  useAuthStore.setState({ currentUser: { id: 'alice' } as never })
  useUIStore.setState({ activeView: 'chat', pendingAgentId: null, pendingModeId: null, draftingAgentIds: [] })
})
const selections = () => JSON.parse(screen.getByTestId('selections').textContent!)

it('keeps new-chat choices when visiting a chat and keeps each agent start page independent', () => {
  const first = render(<ChatWorkspace />)
  fireEvent.click(screen.getByText('Choose mode'))
  fireEvent.click(screen.getByText('Toggle agent'))
  fireEvent.click(screen.getByText('Toggle server'))
  act(() => useChatStore.getState().setActiveChatId('chat-1'))
  act(() => useChatStore.getState().setActiveChatId(null))
  expect(selections()).toEqual({ mode: 'm2', agents: ['a2'], mcps: ['server'] })
  first.unmount()
  const second = render(<ChatWorkspace agentId="a1" embedded />)
  expect(selections()).toEqual({ mode: 'm1', agents: ['a1'], mcps: [] })
  fireEvent.click(screen.getByText('No mode'))
  fireEvent.click(screen.getByText('Toggle agent'))
  second.unmount()
  const third = render(<ChatWorkspace agentId="a2" embedded />)
  expect(selections()).toEqual({ mode: 'm1', agents: ['a2'], mcps: [] })
  third.unmount()
  const fourth = render(<ChatWorkspace agentId="a1" embedded />)
  expect(selections()).toEqual({ mode: null, agents: ['a1', 'a2'], mcps: [] })
  fourth.unmount()
  render(<ChatWorkspace />)
  expect(selections()).toEqual({ mode: 'm2', agents: ['a2'], mcps: ['server'] })
})

it('opens the new-chat screen in a mode group\'s mode, or in none, with no agents, once', () => {
  act(() => useChatStore.getState().setActiveChatId('chat-1'))
  act(() => useUIStore.setState({ pendingModeId: 'm2' }))
  const view = render(<ChatWorkspace />)
  expect(useChatStore.getState().activeChatId).toBeNull()
  expect(useUIStore.getState().pendingModeId).toBeNull()
  expect(selections()).toEqual({ mode: 'm2', agents: [], mcps: [] })
  view.unmount()

  act(() => useUIStore.setState({ pendingModeId: NO_CHAT_MODE }))
  render(<ChatWorkspace />)
  expect(useUIStore.getState().pendingModeId).toBeNull()
  expect(selections()).toEqual({ mode: null, agents: [], mcps: [] })
})

it('lets a pending agent pick win over a pending mode, and drops the mode request', () => {
  act(() => useUIStore.setState({ pendingAgentId: 'a2', pendingModeId: 'm2' }))
  render(<ChatWorkspace />)
  expect(useUIStore.getState().pendingAgentId).toBeNull()
  expect(useUIStore.getState().pendingModeId).toBeNull()
  expect(selections().agents).toEqual(['a2'])
})

it('holds the send while a picked agent is still being drafted, on the main screen as on its page', () => {
  act(() => useUIStore.setState({ draftingAgentIds: ['a2'] }))
  const main = render(<ChatWorkspace />)
  expect(screen.getByTestId('hold').textContent).toBe('')
  fireEvent.click(screen.getByText('Toggle agent'))
  expect(screen.getByTestId('hold').textContent).toMatch(/drafting this agent/i)
  act(() => useUIStore.setState({ draftingAgentIds: [] }))
  expect(screen.getByTestId('hold').textContent).toBe('')
  main.unmount()

  act(() => useUIStore.setState({ draftingAgentIds: ['a1'] }))
  render(<ChatWorkspace agentId="a1" embedded />)
  expect(screen.getByTestId('hold').textContent).toMatch(/drafting this agent/i)
})
