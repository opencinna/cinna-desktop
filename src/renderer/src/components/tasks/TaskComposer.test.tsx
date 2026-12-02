import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskDto, TaskSessionsDto } from '../../../../shared/tasks'
import type { AgentDispatchState, TaskDispatchRunResult } from '../../../../shared/taskDispatch'
import type { ComposerNotice } from '../chat/ComposerNoticePanel'

/**
 * The task page's composer, driven through a stub `ChatInput` that records
 * the props it was given and draws the notice rows it was handed, so each
 * row of the state table (start, queue, chat, none) is checked against what
 * the composer would be told to do.
 */

interface StubProps {
  chatId: string | null
  draftKey?: string
  extraNotices?: ComposerNotice[]
  pendingAgentIds?: string[]
  onTogglePendingAgent?: (id: string) => void
  onRemovePendingAgent?: (id: string) => void
  onNewChat?: (message: string, attachments?: unknown[], noteIds?: string[]) => Promise<boolean | void> | boolean | void
  onSent?: (chatId: string) => void
  onSendError?: (message: string | null) => void
  sendError?: string | null
  selectedAgent?: { id: string } | null
  pendingMcpIds?: string[]
  sendLabel?: string
  newChatAcceptsFilesOnly?: boolean
  ref?: { current: unknown }
}
const sendNow = vi.fn()
let props: StubProps | null = null

vi.mock('../chat/ChatInput', () => ({
  ChatInput: (p: StubProps) => {
    props = p
    if (p.ref) p.ref.current = { send: sendNow }
    return createElement('div', { 'data-testid': 'chat-input', 'data-chat-id': p.chatId ?? '' },
      createElement('ul', { 'data-testid': 'notices' },
        (p.extraNotices ?? []).map((n) => createElement('li', { key: n.key, 'data-notice-key': n.key, 'data-tone': n.tone }, n.text, n.action))))
  }
}))

const startTask = vi.fn()
const runNext = vi.fn<(agentId: string, taskId?: string, input?: unknown) => Promise<TaskDispatchRunResult>>()
const dispatchList = vi.fn<() => Promise<AgentDispatchState[]>>()
const taskSessions = vi.fn<(taskId: string) => Promise<TaskSessionsDto>>()
// No inbox read by default (an unread Inbox never clears the approval row).
const inboxList = vi.fn<() => Promise<unknown>>(() => new Promise(() => {}))

const AGENTS = [
  { id: 'a1', name: 'Invoice Checker', enabled: true, capabilities: {} },
  { id: 'folder:m1', name: 'Ledger Folder', enabled: true, source: 'folder', capabilities: { attachments: 'local' } },
  { id: 'folder:v1', name: 'Vaulted Payroll', enabled: true, source: 'vault', capabilities: {} },
  { id: 'off', name: 'Switched Off', enabled: false, capabilities: {} }
]

;(window as unknown as { api: Record<string, unknown> }).api = {
  tasks: {
    // Rest args: a start with no input is called with two arguments, as today's Continue.
    start: (...args: unknown[]) => startTask(...args),
    sessions: (taskId: string) => taskSessions(taskId),
    get: async () => null
  },
  agents: {
    list: async () => AGENTS,
    onRemoteSyncComplete: () => () => {},
    onReadinessChanged: () => () => {}
  },
  inbox: { list: () => inboxList() },
  chatModes: { list: async () => [] },
  providers: { onAccountConfigSynced: () => () => {} },
  settings: { getAll: async () => ({}), onChanged: () => () => {} },
  taskDispatch: {
    list: () => dispatchList(),
    runNext: (...args: [string, string?, unknown?]) => runNext(...args),
    onChanged: () => () => {}
  }
}

const { TaskComposer, QUEUE_GATE_TEXT, QUEUE_GATE_WAIT_TEXT } = await import('./TaskComposer')
const { useUIStore } = await import('../../stores/ui.store')
const { useChatStore } = await import('../../stores/chat.store')
const { useComposerDraftStore } = await import('../../stores/composerDraft.store')

const BASE: TaskDto = {
  id: 't1',
  title: 'Check the invoices',
  goal: 'Look at every invoice from August.',
  description: null,
  status: 'new',
  priority: 'normal',
  router: 'direct',
  origin: 'local',
  executor: 'desktop',
  executorDevice: null,
  runsHere: true,
  chatId: null,
  chat: null,
  sessionOwned: false,
  assignee: { agentId: 'a1', name: 'Invoice Checker', kind: 'agent' },
  parentTaskId: null,
  subtaskCount: 0,
  subtaskCompletedCount: 0,
  remote: null,
  handoffNote: null,
  artifacts: [],
  budget: null,
  errorMessage: null,
  customFields: null,
  statusLabel: null,
  file: null,
  fromOutside: false,
  blockedBy: [],
  dispatchNote: null,
  jobId: null,
  jobRunId: null,
  createdAt: new Date('2026-09-11T09:00:00Z'),
  updatedAt: new Date('2026-09-11T09:30:00Z'),
  startedAt: null,
  finishedAt: null
}

const QUEUE: AgentDispatchState = { agentId: 'folder:m1', mode: 'manual', maxRuns: null, paused: null, running: [], next: null, waiting: null }
const READY: Partial<TaskDto> = { status: 'open', assignee: { agentId: 'folder:m1', name: 'Ledger Folder', kind: 'agent' } }

let client: QueryClient

function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return createElement(QueryClientProvider, { client }, children)
}

function renderComposer(task: Partial<TaskDto> = {}): ReturnType<typeof render> {
  return render(createElement(TaskComposer, { task: { ...BASE, ...task } }), { wrapper })
}

/** The composer once the agent list is in (it waits for it to rule out a vault assignee). */
async function ready(): Promise<StubProps> {
  await screen.findByTestId('chat-input')
  await waitFor(() => expect(props?.selectedAgent !== undefined || props?.chatId !== null).toBe(true))
  return props!
}

function row(key: string): HTMLElement | null {
  return document.querySelector(`[data-notice-key="${key}"]`)
}

beforeEach(() => {
  vi.clearAllMocks()
  props = null
  client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
  dispatchList.mockResolvedValue([])
  taskSessions.mockResolvedValue({ sessions: [], origin: null, otherProfiles: 0 })
  useComposerDraftStore.setState({ drafts: {} } as never)
  useUIStore.setState({ activeView: 'task', activeTaskId: 't1', taskQueueGates: {} } as never)
  useChatStore.setState({ activeChatId: null } as never)
})

afterEach(cleanup)

describe('start: a task with no chat that runs here', () => {
  it('addresses the assignee by default, and sends the text, files and notes with the start', async () => {
    startTask.mockResolvedValue({ task: { ...BASE, chatId: 'new-chat' }, chatId: 'new-chat', runId: 'turn1' })
    renderComposer()
    const p = await ready()
    expect(p.chatId).toBeNull()
    expect(p.draftKey).toBe(JSON.stringify([null, 'task:t1']))
    expect(p.pendingAgentIds).toEqual(['a1'])
    expect(p.onTogglePendingAgent).toBeTypeOf('function')
    expect(p.onRemovePendingAgent).toBeTypeOf('function')
    expect(p.selectedAgent?.id).toBe('a1')
    // No MCP picks: a start takes none.
    expect(p.pendingMcpIds).toBeUndefined()
    expect(row('task-reassign')).toBeNull()
    let sent: unknown
    await act(async () => {
      sent = await p.onNewChat!('Only the August ones', [{ id: '/x/a.pdf', filename: 'a.pdf', size: 1, mimeType: 'application/pdf', source: 'pending' }], ['n1'])
    })
    expect(sent).toBe(true)
    expect(startTask).toHaveBeenCalledExactlyOnceWith('t1', { kind: 'agent', agentId: 'a1' },
      { message: 'Only the August ones', files: { paths: ['/x/a.pdf'] }, noteIds: ['n1'] })
    expect(useChatStore.getState().activeChatId).toBe('new-chat')
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('a start answered with an Inbox gate keeps the draft and shows the approval row, saying "not sent" only with content', async () => {
    startTask.mockResolvedValue({ gate: 'g-3' })
    renderComposer()
    const p = await ready()
    let sent: unknown
    await act(async () => { sent = await p.onNewChat!('hi') })
    expect(sent).toBe(false)
    expect(useUIStore.getState().activeView).not.toBe('chat')
    await waitFor(() => expect(row('task-gate')).not.toBeNull())
    expect(row('task-gate')!.querySelector('[data-task-gate]')!.textContent).toBe(QUEUE_GATE_TEXT)
    expect(row('task-error')).toBeNull()
    act(() => useUIStore.getState().setTaskQueueGate('t1', null))
    await waitFor(() => expect(row('task-gate')).toBeNull())
    // The Start button with an empty draft: the row waits, and does not say a message was lost.
    fireEvent.click(document.querySelector('[data-task-start]')!)
    await waitFor(() => expect(row('task-gate')).not.toBeNull())
    expect(startTask).toHaveBeenLastCalledWith('t1', { kind: 'agent', agentId: 'a1' })
    expect(row('task-gate')!.querySelector('[data-task-gate]')!.textContent).toBe(QUEUE_GATE_WAIT_TEXT)
    expect(QUEUE_GATE_TEXT).toBe('This task waits for your approval in the Inbox. Your message was not sent.')
  })

  it('a pick replaces the agent and says the task will be reassigned; its files go with it', async () => {
    startTask.mockResolvedValue({ task: BASE, chatId: 'c9', runId: 'r' })
    renderComposer()
    const p = await ready()
    act(() => p.onTogglePendingAgent!('folder:m1'))
    await waitFor(() => expect(props!.pendingAgentIds).toEqual(['folder:m1']))
    expect(row('task-reassign')!.textContent).toBe('Starting reassigns this task to Ledger Folder.')
    await act(async () => { await props!.onNewChat!('go', [{ id: '/x/b.txt', filename: 'b.txt', size: 1, mimeType: 'text/plain', source: 'pending' }]) })
    expect(startTask).toHaveBeenCalledWith('t1', { kind: 'agent', agentId: 'folder:m1' }, { message: 'go', files: { paths: ['/x/b.txt'] } })
  })

  it('removing the agent leaves the default chat model, and says so', async () => {
    startTask.mockResolvedValue({ task: BASE, chatId: 'c9', runId: 'r' })
    renderComposer()
    const p = await ready()
    act(() => p.onRemovePendingAgent!('a1'))
    await waitFor(() => expect(props!.pendingAgentIds).toEqual([]))
    expect(row('task-reassign')!.textContent).toBe('Starting reassigns this task to the default chat model.')
    await act(async () => { await props!.onNewChat!('hi') })
    expect(startTask).toHaveBeenCalledWith('t1', { kind: 'model' }, { message: 'hi' })
  })

  it('refuses a vault or switched-off pick in the error row and keeps the selection', async () => {
    renderComposer()
    const p = await ready()
    act(() => p.onTogglePendingAgent!('folder:v1'))
    await waitFor(() => expect(row('task-error')).not.toBeNull())
    expect(row('task-error')!.textContent).toBe('Vaulted Payroll is in an Agent Vault and cannot take tasks.')
    expect(row('task-error')!.getAttribute('data-tone')).toBe('danger')
    expect(props!.pendingAgentIds).toEqual(['a1'])
    // Last, under the strip.
    expect([...document.querySelectorAll('[data-notice-key]')].map((li) => li.getAttribute('data-notice-key'))).toEqual(['task-strip', 'task-error'])
    act(() => props!.onTogglePendingAgent!('off'))
    await waitFor(() => expect(row('task-error')!.textContent).toBe('Switched Off is turned off and cannot take this task.'))
  })

  it('does not start with an assignee that cannot take it: the default is the chat model', async () => {
    renderComposer({ assignee: { agentId: 'off', name: 'Switched Off', kind: 'agent' } })
    await screen.findByTestId('chat-input')
    await waitFor(() => expect(row('task-reassign')).not.toBeNull())
    expect(props!.pendingAgentIds).toEqual([])
    expect(row('task-reassign')!.textContent).toBe('Starting reassigns this task to the default chat model.')
  })

  it('keeps the draft when main refuses: the reason goes to the error row', async () => {
    startTask.mockRejectedValue(new Error("Error invoking remote method 'task:start': Error: Choose a default chat mode"))
    renderComposer()
    const p = await ready()
    // ChatInput keeps the draft on a throw and hands the reason to onSendError.
    let thrown: unknown
    await act(async () => { await Promise.resolve(p.onNewChat!('hi')).catch((error: unknown) => { thrown = error }) })
    expect((thrown as Error).message).toBe('Choose a default chat mode')
    act(() => props!.onSendError!((thrown as Error).message))
    await waitFor(() => expect(row('task-error')!.textContent).toBe('Choose a default chat mode'))
    expect(props!.sendError).toBe('Choose a default chat mode')
    expect(useUIStore.getState().activeView).toBe('task')
  })

  it('Start with an empty box starts with no input at all, exactly as Continue did', async () => {
    startTask.mockResolvedValue({ task: BASE, chatId: 'c5', runId: 'r' })
    renderComposer()
    await ready()
    const start = within(row('task-strip')!).getByRole('button', { name: 'Start' })
    await act(async () => { fireEvent.click(start) })
    expect(startTask).toHaveBeenCalledExactlyOnceWith('t1', { kind: 'agent', agentId: 'a1' })
    expect(useChatStore.getState().activeChatId).toBe('c5')
  })
})

describe('queue: a Ready agent task whose queue Cinna works', () => {
  it('fixes the agent and starts through runNext with the input; a start opens its chat', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    runNext.mockResolvedValue({ ok: true, taskId: 't1', chatId: 'c42' })
    renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    expect(props!.pendingAgentIds).toEqual(['folder:m1'])
    expect(props!.onTogglePendingAgent).toBeUndefined()
    expect(props!.onRemovePendingAgent).toBeUndefined()
    let sent: unknown
    await act(async () => { sent = await props!.onNewChat!('Use the new ledger') })
    expect(sent).toBe(true)
    expect(runNext).toHaveBeenCalledWith('folder:m1', 't1', { message: 'Use the new ledger' }, { approveContent: true })
    expect(startTask).not.toHaveBeenCalled()
    expect(useChatStore.getState().activeChatId).toBe('c42')
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('an approval keeps the draft (false), stays on the page, and says so in a row that survives a remount', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    runNext.mockResolvedValue({ ok: true, gate: 'g-9' })
    const first = renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    let sent: unknown
    await act(async () => { sent = await props!.onNewChat!('hi') })
    expect(sent).toBe(false)
    expect(runNext).toHaveBeenCalledWith('folder:m1', 't1', { message: 'hi' }, { approveContent: true })
    expect(useUIStore.getState().activeView).toBe('task')
    expect(row('task-gate')!.textContent).toContain(QUEUE_GATE_TEXT)
    expect(QUEUE_GATE_TEXT).toBe('This task waits for your approval in the Inbox. Your message was not sent.')
    expect(row('task-error')).toBeNull()
    first.unmount()
    renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    expect(row('task-gate')).not.toBeNull()
    expect(useUIStore.getState().activeView).toBe('task')
    fireEvent.click(within(row('task-gate')!).getByRole('button', { name: 'Open the Inbox' }))
    expect(useUIStore.getState().activeView).toBe('inbox')
    expect(useUIStore.getState().revealInboxGateId).toBe('g-9')
  })

  it('an empty-draft Run next that goes to an approval does not claim a message was lost', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    runNext.mockResolvedValue({ ok: true, gate: 'g-9' })
    renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    await act(async () => { await props!.onNewChat!('') })
    await waitFor(() => expect(row('task-gate')).not.toBeNull())
    expect(row('task-gate')!.querySelector('[data-task-gate]')!.textContent).toBe(QUEUE_GATE_WAIT_TEXT)
  })

  it('the approval row goes when the task has started, and on the next successful start', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    useUIStore.setState({ taskQueueGates: { t1: { gateId: 'g-9', withMessage: true } } } as never)
    runNext.mockResolvedValue({ ok: true, taskId: 't1', chatId: 'c42' })
    renderComposer(READY)
    await waitFor(() => expect(row('task-gate')).not.toBeNull())
    await act(async () => { await props!.onNewChat!('hi') })
    expect(useUIStore.getState().taskQueueGates.t1).toBeUndefined()
    cleanup()
    useUIStore.setState({ taskQueueGates: { t1: { gateId: 'g-9', withMessage: true } } } as never)
    renderComposer({ ...READY, status: 'in_progress', chatId: 'c1', chat: { id: 'c1', title: 'x', running: false } })
    await waitFor(() => expect(useUIStore.getState().taskQueueGates.t1).toBeUndefined())
  })

  it('the approval row goes once the Inbox no longer holds its gate, and stays while it does', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    useUIStore.setState({ taskQueueGates: { t1: { gateId: 'g-9', withMessage: true } } } as never)
    const gate = { kind: 'dispatch_gate', gateId: 'g-9', taskId: 't1', taskTitle: 'x', agentId: 'folder:m1', filePath: null, body: '', createdAt: new Date() }
    inboxList.mockResolvedValue({ entries: [], unreadable: [], dispatch: [gate] })
    renderComposer(READY)
    await waitFor(() => expect(inboxList).toHaveBeenCalled())
    await waitFor(() => expect(row('task-gate')).not.toBeNull())
    expect(useUIStore.getState().taskQueueGates.t1?.gateId).toBe('g-9')
    cleanup()
    inboxList.mockResolvedValue({ entries: [], unreadable: [], dispatch: [] })
    renderComposer(READY)
    await waitFor(() => expect(useUIStore.getState().taskQueueGates.t1).toBeUndefined())
    inboxList.mockImplementation(() => new Promise(() => {}))
  })

  it('a refusal keeps the draft and shows the queue’s sentence; Start goes through the queue with no input', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    runNext.mockResolvedValue({ ok: false, code: 'slot', message: 'Every task runner slot is busy. Try again when a run finishes.' })
    renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    await act(async () => { fireEvent.click(within(row('task-strip')!).getByRole('button', { name: 'Start' })) })
    expect(runNext).toHaveBeenCalledExactlyOnceWith('folder:m1', 't1', undefined, { approveContent: true })
    expect(row('task-error')!.textContent).toBe('Every task runner slot is busy. Try again when a run finishes.')
    expect(useUIStore.getState().activeView).toBe('task')
  })

  it('a not-eligible refusal falls back to a start by hand, with the refusal as the strip’s sentence', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    runNext.mockResolvedValue({ ok: false, code: 'not_eligible', message: 'This task is not ready to run.' })
    renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    await act(async () => { await props!.onNewChat!('x') })
    await waitFor(() => expect(document.querySelector('[data-task-composer="start"]')).not.toBeNull())
    expect(within(row('task-strip')!).getByRole('status').textContent).toBe('This task is not ready to run.')
    expect(row('task-error')).toBeNull()
    expect(props!.onTogglePendingAgent).toBeTypeOf('function')
  })

  it('open blockers make it a start by hand that says what it waits on', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    renderComposer({ ...READY, blockedBy: [
      { id: 't-4', taskId: 't7', title: 'Draft the notice', status: 'in_progress', done: false },
      { id: 't-3', taskId: null, title: null, status: null, done: false }
    ] })
    await waitFor(() => expect(document.querySelector('[data-task-composer="start"]')).not.toBeNull())
    expect((row('task-strip')!.querySelector('[data-task-waits-on]') as HTMLElement).textContent).toBe('Waits on Draft the notice, t-3 (not found)')
  })

  it('no queue for the agent: a start by hand', async () => {
    dispatchList.mockResolvedValue([])
    renderComposer(READY)
    await waitFor(() => expect(dispatchList).toHaveBeenCalled())
    await waitFor(() => expect(document.querySelector('[data-task-composer="start"]')).not.toBeNull())
  })
})

describe('chat: a task with a bound chat', () => {
  it('sends into that chat and then opens it', async () => {
    renderComposer({ status: 'in_progress', chatId: 'c1', chat: { id: 'c1', title: 'August', running: true } })
    await screen.findByTestId('chat-input')
    await waitFor(() => expect(props!.chatId).toBe('c1'))
    expect(props!.onNewChat).toBeUndefined()
    expect(props!.pendingAgentIds).toBeUndefined()
    // No Start and no reassignment once a chat is bound (D2).
    expect(within(row('task-strip')!).queryByRole('button', { name: 'Start' })).toBeNull()
    act(() => props!.onSent!('c1'))
    expect(useChatStore.getState().activeChatId).toBe('c1')
    expect(useUIStore.getState().activeView).toBe('chat')
  })
})

describe('chat composer on unfinished tasks', () => {
  it.each(['blocked', 'error'] as const)('a %s task with a chat keeps the chat composer', async (status) => {
    renderComposer({ status, chatId: 'c1', chat: { id: 'c1', title: 'August', running: false } })
    await screen.findByTestId('chat-input')
    await waitFor(() => expect(props!.chatId).toBe('c1'))
  })
})

describe('no composer', () => {
  it.each([
    ['a script-routed task', { router: 'script' as const }],
    ['a task run by a service', { executor: 'remote' as const }],
    ['a task held on another device', { runsHere: false }],
    ['a vault assignee', { assignee: { agentId: 'folder:v1', name: 'Vaulted Payroll', kind: 'agent' as const } }],
    ['a completed task with no chat', { status: 'completed' as const }],
    ['a cancelled task with no chat', { status: 'cancelled' as const }],
    ['a done task with a live chat', { status: 'completed' as const, chatId: 'c1', chat: { id: 'c1', title: 'August', running: false } }],
    ['a cancelled task with a live chat', { status: 'cancelled' as const, chatId: 'c1', chat: { id: 'c1', title: 'August', running: false } }],
    ['an archived task with a live chat', { status: 'archived' as const, chatId: 'c1', chat: { id: 'c1', title: 'August', running: false } }],
    ['a chat this profile cannot see', { status: 'in_progress' as const, chatId: 'c-hidden', chat: null }],
    ['a runtime task', { runtime: {} as TaskDto['runtime'] }]
  ])('renders nothing for %s', async (_label, overrides) => {
    const { container } = renderComposer(overrides)
    // Long enough for the agent list (and a queue read) to have come in.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(container.innerHTML).toBe('')
    expect(props).toBeNull()
  })
})

describe('the strip', () => {
  it('is there from the first render and keeps its row when the sessions arrive late', async () => {
    let resolveSessions: (value: TaskSessionsDto) => void = () => {}
    taskSessions.mockReturnValue(new Promise((resolve) => { resolveSessions = resolve }))
    renderComposer({ status: 'in_progress', chatId: 'c1', chat: { id: 'c1', title: 'August', running: true } })
    await screen.findByTestId('chat-input')
    const strip = row('task-strip')!
    expect(strip).not.toBeNull()
    expect(document.querySelectorAll('[data-notice-key]')[0]).toBe(strip)
    expect(strip.querySelector('[data-task-composer-strip]')).not.toBeNull()
    await act(async () => {
      resolveSessions({
        sessions: [
          { chatId: 'c1', title: 'August', running: true, state: 'open', role: 'started', firstAt: 2, lastAt: 3 },
          { chatId: 'c0', title: 'Planning', running: false, state: 'open', role: 'created', firstAt: 1, lastAt: 1 }
        ],
        origin: null,
        otherProfiles: 0
      })
    })
    const menu = await within(strip).findByRole('button', { name: 'Sessions: 2 chats' })
    // The same row, still first: only its text changed.
    expect(row('task-strip')).toBe(strip)
    expect(document.querySelectorAll('[data-notice-key]')[0]).toBe(strip)
    expect(strip.querySelector('[data-task-strip-state]')!.textContent).toBe('Running')
    expect(strip.textContent).not.toContain('August')
    expect(menu.textContent).toBe('2 chats')
    fireEvent.click(menu)
    const entry = await screen.findByRole('menuitem', { name: /Planning/ })
    fireEvent.click(entry)
    expect(useChatStore.getState().activeChatId).toBe('c0')
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('says what Start does when the task has no session', async () => {
    renderComposer()
    await ready()
    await waitFor(() => expect(row('task-strip')!.querySelector('[data-task-starts]')!.textContent).toBe('Starts with Invoice Checker'))
    expect(row('task-strip')!.getAttribute('data-tone')).toBe('neutral')
  })

  it('says Starts with the default chat model once the agent is removed, and through the queue for a queued task', async () => {
    renderComposer()
    const p = await ready()
    act(() => p.onRemovePendingAgent!('a1'))
    await waitFor(() => expect(row('task-strip')!.querySelector('[data-task-starts]')!.textContent).toBe('Starts with the default chat model'))
    cleanup()
    dispatchList.mockResolvedValue([QUEUE])
    renderComposer(READY)
    await waitFor(() => expect(row('task-strip')!.querySelector('[data-task-starts]')!.textContent).toBe('Starts through Ledger Folder’s queue'))
  })

  it('names one session as 1 chat, with its Running or Idle word', async () => {
    taskSessions.mockResolvedValue({
      sessions: [{ chatId: 'c1', title: 'August', running: false, state: 'open', role: 'started', firstAt: 2, lastAt: 3 }],
      origin: null, otherProfiles: 0
    })
    renderComposer({ status: 'in_progress', chatId: 'c1', chat: { id: 'c1', title: 'August', running: false } })
    const menu = await within(await screen.findByTestId('notices')).findByRole('button', { name: 'Sessions: 1 chat' })
    expect(menu.textContent).toBe('1 chat')
    expect(row('task-strip')!.querySelector('[data-task-strip-state]')!.textContent).toBe('Idle')
  })
})

describe('Start with a draft', () => {
  it('sends the draft through the composer when it holds content, and starts bare when it does not', async () => {
    startTask.mockResolvedValue({ task: BASE, chatId: 'c5', runId: 'r' })
    renderComposer()
    const p = await ready()
    expect(p.sendLabel).toBe('Start the task')
    expect(p.newChatAcceptsFilesOnly).toBe(true)
    const key = p.draftKey!
    const clickStart = async (): Promise<void> => { await act(async () => { fireEvent.click(within(row('task-strip')!).getByRole('button', { name: 'Start' })) }) }
    await clickStart()
    expect(sendNow).not.toHaveBeenCalled()
    expect(startTask).toHaveBeenCalledTimes(1)
    for (const draft of [{ text: 'use staging' }, { notes: [{ id: 'n1', title: 'N' }] }, { pastes: [{ id: 'p', text: 'x' }] },
      { files: { attachments: [{ id: '/x/a.pdf', source: 'pending' }], uploading: false, error: null, token: null } }]) {
      sendNow.mockClear(); startTask.mockClear()
      useComposerDraftStore.getState().update(key, () => ({ text: '', notes: [], pathRefs: [], pastes: [], files: { attachments: [], uploading: false, error: null, token: null }, ...draft }) as never)
      await clickStart()
      expect(sendNow).toHaveBeenCalledTimes(1)
      expect(startTask).not.toHaveBeenCalled()
    }
  })

  it('a queued Start with a draft sends it too', async () => {
    dispatchList.mockResolvedValue([QUEUE])
    renderComposer(READY)
    await waitFor(() => expect(document.querySelector('[data-task-composer="queue"]')).not.toBeNull())
    useComposerDraftStore.getState().update(props!.draftKey!, () => ({ text: 'go' }))
    await act(async () => { fireEvent.click(within(row('task-strip')!).getByRole('button', { name: 'Start' })) })
    expect(sendNow).toHaveBeenCalledTimes(1)
    expect(runNext).not.toHaveBeenCalled()
  })
})
