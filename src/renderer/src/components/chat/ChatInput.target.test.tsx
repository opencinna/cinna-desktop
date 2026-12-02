import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { Info } from 'lucide-react'
import type { RunStartResult } from '../../../../shared/ipcPayloads'
import type { ComposerNotice } from './ComposerNoticePanel'

/**
 * A composer mounted away from the chat view (the task page) targets its own
 * chat, or a new one, and never the globally active chat: it shows and stops
 * only its own chat's turn, sends its errors to the caller's sink when given
 * one, tells the caller a send into its chat went, draws the caller's notice
 * rows, and leaves another composer's queued-edit state alone.
 */

const run = vi.hoisted(() => ({
  start: vi.fn(async (): Promise<RunStartResult> => ({ kind: 'started' } as RunStartResult)),
  cancel: vi.fn(),
  cancelChat: vi.fn(async () => undefined),
  queueList: vi.fn(async () => ({ items: [], held: false }))
}))

function namespace(methods: Record<string, unknown> = {}): unknown {
  return new Proxy(methods, {
    get: (target, method: string) =>
      method in target ? target[method] : method.startsWith('on') ? () => () => undefined : async () => []
  })
}
;(window as unknown as { api: unknown }).api = new Proxy(
  {},
  { get: (_t, ns: string) => (ns === 'run' ? namespace(run) : namespace()) }
)

const { ChatInput } = await import('./ChatInput')
const { useChatStore } = await import('../../stores/chat.store')
const { useAuthStore } = await import('../../stores/auth.store')
const { useComposerDraftStore } = await import('../../stores/composerDraft.store')

let draftCount = 0
const nextDraftKey = (): string => `target-${++draftCount}`

function chatRow(id: string, activeRunId: string | null): unknown {
  return { id, router: 'direct', agentId: null, modeId: null, providerId: null, modelId: null, messages: [], activeRunId }
}

function mount(props: Record<string, unknown>, chats: Record<string, string | null> = {}): { unmount: () => void } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  for (const [id, activeRunId] of Object.entries(chats)) client.setQueryData(['chat', id], chatRow(id, activeRunId))
  const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element =>
    createElement(QueryClientProvider, { client }, children)
  return render(createElement(ChatInput, { draftKey: nextDraftKey(), ...props } as never), { wrapper })
}

const box = (): HTMLTextAreaElement => screen.getByRole('combobox') as HTMLTextAreaElement

/** Chat A is on screen and its turn streams over the port, with a steered message. */
function streamChatA(): void {
  useChatStore.setState({
    activeChatId: 'chat-a', isStreaming: true, activeRequestId: 'req-a',
    streamingBlocks: [{ type: 'user', content: 'steered into A' } as never]
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  useChatStore.getState().reset()
  useAuthStore.setState({ currentUser: null })
  useComposerDraftStore.setState({ drafts: {} })
})

it("a composer for chat B shows no Stop for chat A's port stream, and Esc Esc stops nothing", () => {
  streamChatA()
  mount({ chatId: 'chat-b' }, { 'chat-b': null })
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  expect(box().placeholder).not.toContain('Esc Esc to stop')
  fireEvent.keyDown(box(), { key: 'Escape' })
  fireEvent.keyDown(box(), { key: 'Escape' })
  expect(run.cancel).not.toHaveBeenCalled()
  expect(run.cancelChat).not.toHaveBeenCalled()
  // A's steered message is not in B's history.
  fireEvent.keyDown(box(), { key: 'ArrowUp' })
  expect(box().value).toBe('')
})

it("chat B's own running turn is the one its Stop ends, never chat A's request", async () => {
  streamChatA()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mount({ chatId: 'chat-b' }, { 'chat-b': 'run-b' })
    vi.setSystemTime(Date.now() + 10_000)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  } finally {
    vi.useRealTimers()
  }
  await waitFor(() => expect(run.cancelChat).toHaveBeenCalledWith('chat-b'))
  expect(run.cancel).not.toHaveBeenCalled()
})

it("the chat's own port stream still shows Stop and stops that chat", () => {
  streamChatA()
  mount({ chatId: 'chat-a' }, { 'chat-a': null })
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  expect(run.cancelChat).toHaveBeenCalledWith('chat-a')
})

it("a failed new-chat send goes to onSendError, not the chat store's banner", async () => {
  const onSendError = vi.fn()
  const onNewChat = vi.fn(async () => { throw new Error('The agent is gone.') })
  mount({ chatId: null, onNewChat, onSendError, sendError: null })
  fireEvent.change(box(), { target: { value: 'Start it' } })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await waitFor(() => expect(onSendError).toHaveBeenCalledWith('The agent is gone.'))
  expect(useChatStore.getState().sendError).toBeNull()
})

it('without onSendError a failed new-chat send still lands in the chat store', async () => {
  const onNewChat = vi.fn(async () => { throw new Error('The agent is gone.') })
  mount({ chatId: null, onNewChat })
  fireEvent.change(box(), { target: { value: 'Start it' } })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await waitFor(() => expect(useChatStore.getState().sendError).toBe('The agent is gone.'))
})

it('onSent fires with the chat id once a send into that chat is dispatched, not for a new chat', async () => {
  const onSent = vi.fn()
  mount({ chatId: 'chat-b', onSent }, { 'chat-b': null })
  fireEvent.change(box(), { target: { value: 'Hello B' } })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await waitFor(() => expect(onSent).toHaveBeenCalledWith('chat-b'))
  expect(run.start).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'chat-b', content: 'Hello B' }))
})

it('onSent is not fired by a new-chat send', async () => {
  const onSent = vi.fn()
  const onNewChat = vi.fn(async () => true)
  mount({ chatId: null, onNewChat, onSent })
  fireEvent.change(box(), { target: { value: 'New one' } })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await waitFor(() => expect(onNewChat).toHaveBeenCalled())
  expect(onSent).not.toHaveBeenCalled()
})

it("draws the caller's notice rows last, in the flow when no reach is reserved", () => {
  const extraNotices: ComposerNotice[] = [{ key: 'reassign', tone: 'accent', icon: Info, text: 'This task will be reassigned to Invoices' }]
  mount({ chatId: null, onNewChat: vi.fn(), extraNotices })
  const row = screen.getByText('This task will be reassigned to Invoices')
  expect(row).toBeTruthy()
  // No `onNoticePanelHeight`: nothing reserves room above the box, so the panel is not drawn out of the flow.
  expect(screen.queryByTestId('composer-notice-anchor')).toBeNull()
})

it("draws the caller's notice rows in an open chat too", async () => {
  const extraNotices: ComposerNotice[] = [{ key: 'sessions', tone: 'accent', icon: Info, text: 'Sessions (2)' }]
  mount({ chatId: 'chat-b', extraNotices }, { 'chat-b': null })
  expect(screen.getByText('Sessions (2)')).toBeTruthy()
})

it("a second composer mounting or unmounting leaves another composer's queued edit alone", () => {
  act(() => useChatStore.getState().setEditingQueued({ chatId: 'chat-a', id: 'q-1' }))
  const second = mount({ chatId: 'chat-b', onNewChat: vi.fn() }, { 'chat-b': null })
  expect(useChatStore.getState().editingQueued).toEqual({ chatId: 'chat-a', id: 'q-1' })
  second.unmount()
  expect(useChatStore.getState().editingQueued).toEqual({ chatId: 'chat-a', id: 'q-1' })
})

const NOTE = { id: 'n1', title: 'Plan' }

it('a new chat takes a draft of only files or notes when newChatAcceptsFilesOnly, and not otherwise', async () => {
  const onNewChat = vi.fn(async () => true)
  const key = nextDraftKey()
  useComposerDraftStore.getState().update(key, () => ({ notes: [NOTE] }))
  const first = mount({ chatId: null, onNewChat, draftKey: key })
  expect((screen.queryByRole('button', { name: 'Send' }) as HTMLButtonElement | null)?.disabled ?? true).toBe(true)
  fireEvent.keyDown(box(), { key: 'Enter' })
  await act(async () => { await Promise.resolve() })
  expect(onNewChat).not.toHaveBeenCalled()
  first.unmount()
  mount({ chatId: null, onNewChat, draftKey: key, newChatAcceptsFilesOnly: true })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await waitFor(() => expect(onNewChat).toHaveBeenCalledWith('', undefined, ['n1']))
})

it('the send button is named by sendLabel, and the handle’s send runs the composer’s own send', async () => {
  const onNewChat = vi.fn(async () => true)
  const ref = { current: null as { send: () => void } | null }
  mount({ chatId: null, onNewChat, sendLabel: 'Start the task', ref })
  fireEvent.change(box(), { target: { value: 'Go ahead' } })
  const button = screen.getByRole('button', { name: 'Start the task' })
  expect(button.getAttribute('title')).toBe('Start the task')
  await act(async () => { ref.current!.send() })
  await waitFor(() => expect(onNewChat).toHaveBeenCalledWith('Go ahead', undefined, undefined))
})

it('the handle’s send keeps the composer’s refusals: a held send goes nowhere', async () => {
  const onNewChat = vi.fn(async () => true)
  const ref = { current: null as { send: () => void } | null }
  mount({ chatId: null, onNewChat, sendHold: 'Still drafting the agent', ref })
  fireEvent.change(box(), { target: { value: 'Go ahead' } })
  await act(async () => { ref.current!.send() })
  expect(onNewChat).not.toHaveBeenCalled()
})

it('removes its attach-target registration when it unmounts, but not a newer composer’s', async () => {
  const { useComposerAttachTargetStore } = await import('../../stores/composerAttachTarget.store')
  const first = mount({ chatId: 'chat-b', draftKey: 'draft-first' }, { 'chat-b': null })
  expect(useComposerAttachTargetStore.getState().targets['chat-b']?.draftKey).toBe('draft-first')
  const second = mount({ chatId: 'chat-b', draftKey: 'draft-second' }, { 'chat-b': null })
  expect(useComposerAttachTargetStore.getState().targets['chat-b']?.draftKey).toBe('draft-second')
  first.unmount()
  expect(useComposerAttachTargetStore.getState().targets['chat-b']?.draftKey).toBe('draft-second')
  second.unmount()
  expect(useComposerAttachTargetStore.getState().targets['chat-b']).toBeUndefined()
})
