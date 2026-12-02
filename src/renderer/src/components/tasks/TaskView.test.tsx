import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, within, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxEntry, InboxSnapshot, InboxUnreadableSource } from '../../../../shared/inbox'
import type { DelegationDto, TaskDelegationsDto } from '../../../../shared/delegations'
import type { HandoverDto } from '../../../../shared/handovers'
import { isCredentialFileRef, type AgentFileRef } from '../../../../shared/agentFiles'
import type { TaskCommentDto, TaskDto, TaskSessionDto, TaskSessionsDto } from '../../../../shared/tasks'
import type { TaskStatus } from '../../../../shared/taskStatus'
import type { TaskBoardColumn } from '../../../../shared/folderTasks'
import type { AgentDispatchState, TaskDispatchRunResult, TaskDispatchUpdateResult } from '../../../../shared/taskDispatch'
import type { AgentActiveSession, AgentActiveSessionsResult } from '../../../../shared/agentSessions'

/**
 * The task page, driven.
 *
 * What is worth a test here is the state no other surface can see: a task that
 * is **`blocked` with nothing waiting on it**. The ask it stopped on expired
 * with the process holding it — the app restarted, the driver child was reaped
 * — so the inbox has no row, nothing is running, and no other screen in the app
 * can move the task out of `blocked`. `blocked` alone does not say which of the
 * two it is, which is why this page reads the inbox as well as the task, and
 * why the two branches below are the ones that matter.
 */

const getTask = vi.fn<(taskId?: string) => Promise<TaskDto>>()
const listInbox = vi.fn<() => Promise<InboxSnapshot>>()

/** One inbox read: what is waiting, and which services could not be asked. */
function inbox(entries: InboxEntry[], unreadable: InboxUnreadableSource[] = []): InboxSnapshot {
  return { entries, unreadable }
}
const getChat = vi.fn()
const getJob = vi.fn<(jobId: string) => Promise<unknown>>()
const setStatus = vi.fn<(taskId: string, status: TaskStatus, label?: string | null) => Promise<TaskDto>>()
const folderBoard = vi.fn<(agentId: string) => Promise<TaskBoardColumn[] | null>>()
const revealFile = vi.fn<(input: { agentId: string; path: string }) => Promise<{ success: true } | { success: false; code: string; error: string }>>()
const reopenForRerun = vi.fn<(taskId: string) => Promise<TaskDto>>()
const takeOver = vi.fn<(taskId: string, force?: boolean) => Promise<TaskDto>>()
const remoteLive = vi.fn<(taskId: string) => Promise<boolean | null>>()
const runSend = vi.fn().mockResolvedValue('run-1')
const startTask = vi.fn()
const openExternal = vi.fn<(url: string) => Promise<{ success: boolean; error?: string }>>()
const delegationLinks = vi.fn<(taskId: string) => Promise<TaskDelegationsDto>>()
const forTask = vi.fn<(taskId: string) => Promise<HandoverDto | null>>()
const taskComments = vi.fn<(taskId: string) => Promise<TaskCommentDto[]>>()
const taskSessions = vi.fn<(taskId: string) => Promise<TaskSessionsDto>>()
const dispatchList = vi.fn<() => Promise<AgentDispatchState[]>>()
/** Main's `taskDispatch:changed` subscribers. */
const dispatchListeners = new Set<() => void>()
const runNext = vi.fn<(agentId: string, taskId?: string) => Promise<TaskDispatchRunResult>>()
const resumeQueue = vi.fn<(agentId: string) => Promise<TaskDispatchUpdateResult>>()
const createTask = vi.fn<(input: unknown) => Promise<TaskDto>>()
const activeSessions = vi.fn<() => Promise<AgentActiveSessionsResult>>(async () => ({ ok: true, sessions: [] }))
const sessionListeners = new Set<() => void>()
/** Main's `agentSessions:changed`: a run started or ended somewhere. */
async function sessionsChanged(sessions: AgentActiveSession[]): Promise<void> {
  activeSessions.mockResolvedValue({ ok: true, sessions })
  const before = activeSessions.mock.calls.length
  await act(async () => { for (const listener of sessionListeners) listener() })
  await waitFor(() => expect(activeSessions.mock.calls.length).toBeGreaterThan(before))
  await act(async () => {})
}

;(window as unknown as { api: Record<string, unknown> }).api = {
  app: { setTheme: async () => undefined },
  tasks: {
    list: async () => [],
    children: async () => ({ tasks: [], refreshed: true }),
    start: (taskId: string, target: unknown) => startTask(taskId, target),
    get: (taskId: string) => getTask(taskId),
    setStatus: (...args: [string, TaskStatus, (string | null)?]) => setStatus(...args),
    folderBoard: (agentId: string) => folderBoard(agentId),
    reopenForRerun: (taskId: string) => reopenForRerun(taskId),
    takeOver: (taskId: string, force?: boolean) => takeOver(taskId, force),
    remoteLive: (taskId: string) => remoteLive(taskId),
    comments: (taskId: string) => taskComments(taskId),
    sessions: (taskId: string) => taskSessions(taskId),
    create: (input: unknown) => createTask(input)
  },
  inbox: { list: () => listInbox() },
  agents: {
    list: async () => [
      { id: 'a1', name: 'Invoice Checker', enabled: true },
      { id: 'folder:m1', name: 'Ledger Folder', enabled: true, source: 'folder' },
      // An Agent Vault agent: never offered to continue a task.
      { id: 'folder:v1', name: 'Vaulted Payroll', enabled: true, source: 'vault' }
    ],
    onRemoteSyncComplete: () => () => {},
    onReadinessChanged: () => () => {},
    checkReadiness: async () => undefined
  },
  jobs: { get: (jobId: string) => getJob(jobId) },
  delegations: { forTask: (taskId: string) => delegationLinks(taskId) },
  handovers: { forTask: (taskId: string) => forTask(taskId) },
  chat: { get: (chatId: string) => getChat(chatId), onTitleUpdated: () => () => {} },
  agentSessions: {
    active: () => activeSessions(),
    onChanged: (listener: () => void) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener) } }
  },
  run: {
    start: runSend
  },
  system: { openExternal: (url: string) => openExternal(url) },
  agentFiles: { reveal: (input: { agentId: string; path: string }) => revealFile(input) },
  taskDispatch: {
    list: () => dispatchList(),
    runNext: (agentId: string, taskId?: string) => runNext(agentId, taskId),
    resume: (agentId: string) => resumeQueue(agentId),
    onChanged: (listener: () => void) => {
      dispatchListeners.add(listener)
      return () => { dispatchListeners.delete(listener) }
    }
  }
}

const { TaskView } = await import('./TaskView')
const { useUIStore } = await import('../../stores/ui.store')
const { useChatStore } = await import('../../stores/chat.store')
const { useFilePreviewStore } = await import('../../stores/filePreview.store')

const BASE: TaskDto = {
  id: 't1',
  title: 'Check the invoices',
  goal: 'Look at every invoice from August.',
  description: null,
  status: 'blocked',
  priority: 'normal',
  router: 'direct',
  origin: 'local',
  executor: 'desktop',
  executorDevice: null,
  runsHere: true,
  chatId: 'c1',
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
  jobId: 'j1',
  jobRunId: 'r1',
  createdAt: new Date('2026-09-11T09:00:00Z'),
  updatedAt: new Date('2026-09-11T09:30:00Z'),
  startedAt: new Date('2026-09-11T09:05:00Z'),
  finishedAt: null
}

const WAITING: InboxEntry = {
  requestId: 'per_1',
  source: 'local',
  taskId: 't1',
  taskTitle: 'Check the invoices',
  chatId: 'c1',
  agentId: 'a1',
  request: { kind: 'permission', action: 'bash', resources: ['rm -rf build'] },
  resume: 'reply',
  createdAt: new Date('2026-09-11T10:00:00Z')
}

let client: QueryClient

function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return createElement(QueryClientProvider, { client }, children)
}

async function renderTask(task: Partial<TaskDto> = {}): Promise<void> {
  getTask.mockResolvedValue({ ...BASE, ...task })
  render(createElement(TaskView), { wrapper })
  await screen.findByRole('heading', { level: 1 })
}

beforeEach(() => {
  vi.clearAllMocks()
  // No `gcTime: 0` — a fresh client per test already isolates them, and zero
  // would collect `['chat', …]` the instant `fetchQuery` wrote it, which is the
  // one thing the re-run below relies on surviving to the next statement.
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchInterval: false } }
  })
  listInbox.mockResolvedValue(inbox([]))
  getJob.mockImplementation(async (jobId) => ({ id: jobId, title: 'Nightly check' }))
  getChat.mockResolvedValue({
    id: 'c1',
    messages: [
      { id: 'm1', role: 'user', content: 'Check August', addressedAgentId: 'a1' },
      { id: 'm2', role: 'assistant', content: 'Working on it' }
    ]
  })
  setStatus.mockResolvedValue(BASE)
  reopenForRerun.mockResolvedValue(BASE)
  takeOver.mockResolvedValue({ ...BASE, runsHere: true, executorDevice: null })
  remoteLive.mockResolvedValue(false)
  openExternal.mockResolvedValue({ success: true })
  forTask.mockResolvedValue(null)
  taskComments.mockResolvedValue([])
  taskSessions.mockResolvedValue({ sessions: [], origin: null, otherProfiles: 0 })
  delegationLinks.mockResolvedValue({ from: null, to: [] })
  dispatchList.mockResolvedValue([])
  useUIStore.setState({ activeView: 'task', activeTaskId: 't1', activeJobId: null } as never)
  useChatStore.setState({ activeChatId: null } as never)
})

describe('a blocked task with nothing waiting on it', () => {
  it('offers a re-run, because nothing else in the app can move it', async () => {
    await renderTask()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Re-run from the last message/ })
      ).toBeTruthy()
    )
    expect(screen.queryByRole('button', { name: 'Open the Inbox' })).toBeNull()
  })

  it('sends the last user message again and lands the user in the conversation', async () => {
    await renderTask()
    const button = await screen.findByRole('button', { name: /Re-run from the last message/ })
    await act(async () => {
      button.click()
    })

    // The task is re-opened *before* the send: a turn must never stream into a
    // task that still reads as blocked, and a refusal here has to stop the run.
    expect(reopenForRerun).toHaveBeenCalledWith('t1')
    expect(setStatus).not.toHaveBeenCalled()
    // The last **user** message, not the last message.
    expect(runSend).toHaveBeenCalledWith({ chatId: 'c1', content: 'Check August',
      attachments: undefined,
      addressedAgentId: 'a1'
    })
    expect(useChatStore.getState().activeChatId).toBe('c1')
    expect(useUIStore.getState().activeView).toBe('chat')
    // Read through the cache the chat view itself uses, so `startRun`'s
    // optimistic bubble has a real baseline to retire against and the screen we
    // just navigated to is already warm.
    expect(client.getQueryData(['chat', 'c1'])).toBeTruthy()
  })

  it('keeps the control and says why when there is no message to send again', async () => {
    getChat.mockResolvedValue({ id: 'c1', messages: [] })
    await renderTask()
    const button = await screen.findByRole('button', { name: /Re-run from the last message/ })
    await act(async () => {
      button.click()
    })
    // `ux_rules.md` §6: the reason lands beside the control that produced it,
    // and the control stays — the surface closes on success only.
    await screen.findByText(/no message in this conversation to send again/)
    expect(screen.getByRole('button', { name: /Re-run from the last message/ })).toBeTruthy()
    expect(runSend).not.toHaveBeenCalled()
    // Nothing was started, so nothing claimed the task either.
    expect(reopenForRerun).not.toHaveBeenCalled()
  })

  it('does not start the run when the task refuses to re-open', async () => {
    reopenForRerun.mockRejectedValue(
      new Error("Error invoking remote method 'task:reopen-for-rerun': This task is running on a connected service")
    )
    await renderTask()
    const button = await screen.findByRole('button', { name: /Re-run from the last message/ })
    await act(async () => {
      button.click()
    })
    await screen.findByText(/running on a connected service/)
    expect(runSend).not.toHaveBeenCalled()
    expect(useUIStore.getState().activeView).toBe('task')
  })
})

describe('the way back to a list of tasks', () => {
  it('goes back to the job from a job task, named after the job once it loads', async () => {
    await renderTask()
    const back = await screen.findByRole('button', { name: 'Back to Nightly check' })
    await act(async () => { back.click() })
    expect(useUIStore.getState().activeView).toBe('job-detail')
    expect(useUIStore.getState().activeJobId).toBe('j1')
  })

  it('gives a subtask with a job one arrow, to its parent, and the job in Details', async () => {
    await renderTask({ parentTaskId: 'p1' })
    expect(screen.getByRole('button', { name: 'Parent task' })).toBeTruthy()
    const details = screen.getByRole('complementary', { name: 'Details' })
    await waitFor(() => expect(within(details).getByRole('button', { name: 'Nightly check' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Back to Nightly check' })).toBeNull()
  })

  it('offers the Inbox to a task with neither a parent nor a job', async () => {
    // Mutation: drop the arm and this fails — with the sidebar's Tasks section
    // gone, a task a conversation minted at its first ask has no named route
    // back to a list of tasks at all. The only escape left is the top-bar icon,
    // which announces "Inbox" and nothing about tasks.
    await renderTask({ jobId: null, jobRunId: null })
    await act(async () => {
      screen.getByRole('button', { name: 'Back to the Inbox' }).click()
    })
    expect(useUIStore.getState().activeView).toBe('inbox')
  })

  it('leaves it off when the header already has one', async () => {
    // One arm each, most specific first. BASE carries a job, so the job link is
    // the way back and a second arrow beside it would be two controls for one
    // noun — the thing this header rejected once already.
    await renderTask()
    expect(screen.queryByRole('button', { name: 'Back to the Inbox' })).toBeNull()
  })

  it('leaves it off for a subtask, which goes up instead', async () => {
    await renderTask({ jobId: null, jobRunId: null, parentTaskId: 'p1' })
    expect(screen.getByRole('button', { name: 'Parent task' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Back to the Inbox' })).toBeNull()
  })
})

describe('a blocked task that is genuinely waiting', () => {
  it('points at the inbox instead of offering a re-run', async () => {
    listInbox.mockResolvedValue(inbox([WAITING]))
    await renderTask()
    await screen.findByText(/waiting on an answer from you/)
    expect(screen.getByRole('button', { name: 'Open the Inbox' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
  })

  it('counts only the asks that belong to this task', async () => {
    listInbox.mockResolvedValue(inbox([WAITING, { ...WAITING, requestId: 'per_2', taskId: 'other' }]))
    await renderTask()
    await screen.findByText(/waiting on an answer from you\./)
  })
})

describe('a blocked task whose inbox cannot be read', () => {
  it('offers no re-run, because an unread inbox is not an empty one', async () => {
    // Mutation: count `inbox.data ?? []` and drop `known`, and this fails — the
    // page offers to send a second message into a turn that may be parked and
    // waiting for an answer, which is the one thing a re-run must never do.
    listInbox.mockRejectedValue(new Error('database is locked'))
    await renderTask()
    // `useInboxList` retries once before it reports the failure, so this waits
    // past the default window.
    await screen.findByText(/What it is waiting on could not be read/, undefined, {
      timeout: 4000
    })
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()

    listInbox.mockResolvedValue(inbox([]))
    screen.getByRole('button', { name: 'Try again' }).click()
    await screen.findByRole('button', { name: /Re-run from the last message/ })
  })
})

describe('a blocked task while one service could not be read', () => {
  it('offers no re-run for a bound task, whose ask may be on the service that went quiet', async () => {
    // Mutation: leave `known` at `inbox.isSuccess` and this fails — the read
    // succeeded, so the page would treat an inbox with a known hole in it as
    // proof nothing is waiting and offer to send a second message into a task
    // that may be parked on a question in the other system.
    listInbox.mockResolvedValue(inbox([], [{ adapter: 'cinna', reason: 'offline' }]))
    await renderTask({
      remote: { adapter: 'cinna', id: 'task-there', key: null, url: null }
    })
    await screen.findByText(/This task is blocked\./)
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
    // Mutation: leave `failed` at `inbox.isError` and these two fail — the page
    // knows the read had a hole in it, says nothing about it, and offers no way
    // to ask again. It is the same sentence the rejected read earns, because it
    // is the same thing from where the user is standing.
    await screen.findByText(/What it is waiting on could not be read/)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('still offers the re-run for a task with no remote binding at all', async () => {
    // The other half of the gate: a task bound to nothing can only have local
    // asks, and those came out of this device's database — complete the moment
    // the query resolved, whatever a service somewhere else did. Mutation: drop
    // the `|| !task.remote` arm and this fails, and one unreachable service
    // freezes the recovery action on every unrelated desktop task.
    listInbox.mockResolvedValue(inbox([], [{ adapter: 'cinna', reason: 'offline' }]))
    await renderTask()
    await screen.findByRole('button', { name: /Re-run from the last message/ })
  })
})

describe('a blocked task whose inbox went stale under it', () => {
  it('offers no re-run once the read starts failing, even with rows still cached', async () => {
    // The shape that actually happens. TanStack keeps the last good `data`
    // across a failed refetch, and `InboxButton` shares this key and keeps it
    // primed — so testing for `data === undefined` would have caught almost
    // nothing. Mutation: `known: inbox.data !== undefined` and this fails, and
    // the page offers to send a second message into a turn that may be parked.
    listInbox.mockResolvedValueOnce(inbox([]))
    await renderTask()
    await screen.findByRole('button', { name: /Re-run from the last message/ })

    listInbox.mockRejectedValue(new Error('database is locked'))
    await act(async () => {
      await client.refetchQueries({ queryKey: ['inbox'] })
    })
    await screen.findByText(/What it is waiting on could not be read/, undefined, {
      timeout: 4000
    })
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
  })
})

describe('a failed task', () => {
  it('offers the same re-run, because a refused re-run lands here', async () => {
    // `error → in_progress` is the retry the transition table exists for, and
    // since a refused turn now reports itself as an ending, this is where a
    // re-run that could not start ends up. Without the arm, the one press that
    // can fail would have no second press.
    await renderTask({ status: 'error', errorMessage: 'Agent not found or not configured' })
    await screen.findByText('Agent not found or not configured')
    const button = await screen.findByRole('button', { name: /Re-run from the last message/ })
    await act(async () => {
      button.click()
    })
    expect(reopenForRerun).toHaveBeenCalledWith('t1')
    expect(setStatus).not.toHaveBeenCalled()
    expect(runSend).toHaveBeenCalledWith({ chatId: 'c1', content: 'Check August',
      attachments: undefined,
      addressedAgentId: 'a1'
    })
  })
})

describe('a task whose conversation is gone', () => {
  it('does not offer an agent in an Agent Vault', async () => {
    await renderTask({ chatId: null })
    await screen.findByRole('option', { name: 'Ledger Folder' })
    expect(screen.queryByRole('option', { name: 'Vaulted Payroll' })).toBeNull()
  })

  it('starts through main once and navigates only after acceptance', async () => {
    await renderTask({ chatId: null })
    await screen.findByRole('option', { name: 'Invoice Checker' })
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
    fireEvent.change(screen.getByRole('combobox', { name: 'Continue with' }), { target: { value: 'a1' } })
    startTask.mockResolvedValueOnce({ task: { ...BASE, chatId: 'new-chat' }, chatId: 'new-chat', runId: 'turn1' })
    await act(async () => { screen.getByRole('button', { name: 'Continue' }).click() })
    expect(startTask).toHaveBeenCalledExactlyOnceWith('t1', { kind: 'agent', agentId: 'a1' })
    expect(runSend).not.toHaveBeenCalled()
    expect(useChatStore.getState().activeChatId).toBe('new-chat')
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('warns about the agent chosen in the picker, not the task’s assignee, and nothing for the chat model', async () => {
    // Mutation: name `task.assignee` in the picker's notice → Invoice Checker's
    // session is named before anything is chosen, and Ledger Folder's never is.
    activeSessions.mockResolvedValue({ ok: true, sessions: [
      { agentId: 'a1', chatId: 'c-inv', title: 'Invoices run' },
      { agentId: 'folder:m1', chatId: 'c-ledger', title: 'Month end' }
    ] })
    try {
      await renderTask({ chatId: null })
      await screen.findByRole('option', { name: 'Ledger Folder' })
      // Long enough for a notice reading the sessions to have shown them.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
      const picker = screen.getByRole('region', { name: 'Continue this task' })
      expect(picker.querySelector('[data-agent-active-session]')).toBeNull()
      fireEvent.change(screen.getByRole('combobox', { name: 'Continue with' }), { target: { value: 'folder:m1' } })
      const notice = await waitFor(() => {
        const found = picker.querySelector('[data-agent-active-session]') as HTMLElement | null
        expect(found).not.toBeNull()
        return found!
      })
      expect(notice.textContent).toBe('Ledger Folder is already running in “Month end”. Make sure this request won’t conflict with it. Open')
      // Last in the section, with no empty error slot above it.
      expect(picker.lastElementChild).toBe(notice)
      expect(within(picker).queryByRole('alert')).toBeNull()
      fireEvent.change(screen.getByRole('combobox', { name: 'Continue with' }), { target: { value: 'model' } })
      expect(picker.querySelector('[data-agent-active-session]')).toBeNull()
    } finally {
      activeSessions.mockResolvedValue({ ok: true, sessions: [] })
    }
  })

  it('reserves no space for an error until there is one', async () => {
    // Mutation: bring back the `min-h-8` slot → an empty div sits under the picker.
    await renderTask({ chatId: null })
    await screen.findByRole('option', { name: 'Ledger Folder' })
    const picker = screen.getByRole('region', { name: 'Continue this task' })
    expect(picker.lastElementChild?.querySelector('select, button')).not.toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })) })
    expect((await within(picker).findByRole('alert')).textContent).toBe('Choose who will continue this task.')
  })

  it('keeps the selection and control when main refuses to start', async () => {
    await renderTask({ chatId: null })
    fireEvent.change(screen.getByRole('combobox', { name: 'Continue with' }), { target: { value: 'model' } })
    startTask.mockRejectedValueOnce(new Error("Error invoking remote method 'task:start': Error: Choose a default chat mode"))
    await act(async () => { screen.getByRole('button', { name: 'Continue' }).click() })
    expect((await screen.findByText('Choose a default chat mode')).textContent).not.toContain('Error invoking')
    expect((screen.getByRole('combobox', { name: 'Continue with' }) as HTMLSelectElement).value).toBe('model')
    fireEvent.change(screen.getByRole('combobox', { name: 'Continue with' }), { target: { value: 'a1' } })
    expect(screen.queryByText('Choose a default chat mode')).toBeNull()
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false)
    expect(runSend).not.toHaveBeenCalled()
  })
})

describe('the other states', () => {
  it('says the task could not be refreshed rather than passing a stale read off as current', async () => {
    // Mutation: drop `isStale` and this fails — a task that was deleted, or a
    // read that broke, keeps rendering its last status as if it were current
    // (`ux_rules.md` §6).
    await renderTask()
    getTask.mockRejectedValue(new Error('gone'))
    await act(async () => {
      await client.refetchQueries({ queryKey: ['task', 't1'] })
    })
    await screen.findByText('Showing the last read — this task could not be refreshed.')
    // And the last good read is still on screen, because it is still what is known.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Check the invoices')
  })

  it('shows a remote refresh failure while the cached task IPC read succeeds', async () => {
    await renderTask({
      remote: { adapter: 'fake', id: 'x1', key: null, url: null, refreshError: 'Offline' }
    })
    await screen.findByText('Showing the last read — this task could not be refreshed.')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Check the invoices')
  })

  it('shows no banner at all when the task is healthy', async () => {
    await renderTask({ status: 'completed', finishedAt: new Date('2026-09-11T10:00:00Z') })
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('reports the error a failed run left behind, and one that recorded nothing', async () => {
    await renderTask({ status: 'error', errorMessage: 'The agent folder is gone' })
    await screen.findByText('The agent folder is gone')
    cleanup()
    await renderTask({ status: 'error', errorMessage: null })
    await screen.findByText('This task ended with an error.')
  })

  it('says a replica blocked in its own service is waiting there, not here', async () => {
    // Not the re-run sentence: the ask is over there, and so is the answer.
    // Offering to send a message into a conversation this device does not hold
    // would be a control that cannot do what it says.
    await renderTask({
      status: 'blocked',
      executor: 'remote',
      origin: 'remote',
      remote: { adapter: 'fake', id: 'x1', key: 'ENG-421', url: null }
    })
    await screen.findByText(/waiting on something in the service that is running it/)
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
  })

  describe('taking a task back from the service running it', () => {
    /**
     * The banner's content block — the status sentence's own parent, because
     * the sentence is the one row every arm always has text in.
     */
    const STATUS_SENTENCES = [
      'This task is running in the service that holds it.',
      'Listed as running, but nothing is working on it there.',
      'This task is waiting on something in the service that is running it.',
      'This task ended with an error in the service running it.'
    ]

    async function bannerBlock(): Promise<HTMLElement> {
      // Matched against the whole set rather than a fragment: a fragment finds
      // the liveness sub-line too, which lives in the same block, and two hits
      // is an error rather than an answer.
      const sentence = await screen.findByText((text) => STATUS_SENTENCES.includes(text))
      return sentence.parentElement as HTMLElement
    }

    const REMOTE: Partial<TaskDto> = {
      status: 'in_progress',
      executor: 'remote',
      origin: 'remote',
      remote: { adapter: 'fake', id: 'x1', key: 'ENG-421', url: null }
    }

    it('opens the inbox for a blocked remote task even while its agent is live', async () => {
      remoteLive.mockResolvedValue(true)
      listInbox.mockResolvedValue(inbox([{ ...WAITING, source: 'remote', chatId: null }]))
      await renderTask({ ...REMOTE, status: 'blocked', chatId: null })
      const button = await screen.findByRole('button', { name: 'Open the Inbox' })
      await act(async () => button.click())
      expect(useUIStore.getState().activeView).toBe('inbox')
      expect(takeOver).not.toHaveBeenCalled()
      expect(runSend).not.toHaveBeenCalled()
    })

    /**
     * §5.10, and the twin of decision 8's refusal for another device. The claim
     * does not stop the agent, so the two outcomes of pressing it are two
     * runners on one task and a claim the service's next status recompute
     * undoes. A button with those two outcomes is not a button.
     *
     * **`blocked` is the case that matters**, and it is the reason this asks
     * the adapter instead of reading `status`. cinna recomputes a task's status
     * *from* its sessions, so the status lags what the sessions are doing in
     * one direction and leads it in the other: a task can read `blocked` — an
     * agent parked on a question — with that same agent's session still very
     * much alive. Inferring "live" from `status === 'in_progress'` offers the
     * take-over on exactly that task, which is the race the rule exists to
     * prevent.
     */
    it.each(['in_progress', 'blocked'] as const)(
      'offers no take-over while an agent is working on it there (%s)',
      async (status) => {
        remoteLive.mockResolvedValue(true)
        await renderTask({ ...REMOTE, status })

        await waitFor(() => expect(remoteLive).toHaveBeenCalledWith('t1'))
        await waitFor(() =>
          expect(screen.queryByRole('button', { name: /Take over/ })).toBeNull()
        )
      }
    )

    it('offers it once nothing is working on it there', async () => {
      remoteLive.mockResolvedValue(false)
      await renderTask(REMOTE)

      const button = await screen.findByRole('button', { name: 'Take over' })
      await act(async () => {
        button.click()
      })
      expect(takeOver).toHaveBeenCalledWith('t1', false)
    })

    it('says so and names what it will do when the service cannot tell', async () => {
      // Not a refusal: refusing here strands the task on a service that cannot
      // answer for it. The confirmation is the sentence plus the label, because
      // a take-over claims and does not run — nothing starts here and nothing
      // stops there.
      remoteLive.mockResolvedValue(null)
      await renderTask(REMOTE)

      await screen.findByText(/could not say whether anything is working on it/)
      const button = await screen.findByRole('button', { name: 'Take over anyway' })
      await act(async () => {
        button.click()
      })
      expect(takeOver).toHaveBeenCalledWith('t1', true)
    })

    it('offers a way out of a task whose service is no longer connected', async () => {
      // `unbindRemote` fires when a service answers "not yours" and does not
      // move the executor, so a replica can be `executor: 'remote'` with no
      // binding at all. Gated on `task.remote`, the probe never ran, the banner
      // read that as still in flight, and the page offered nothing for ever.
      remoteLive.mockResolvedValue(false)
      await renderTask({ ...REMOTE, remote: null })

      await screen.findByRole('button', { name: 'Take over' })
      expect(remoteLive).toHaveBeenCalledWith('t1')
    })

    /**
     * **The three liveness states each say exactly one thing about liveness.**
     *
     * This exists because of a defect no other test here could see: the fix
     * that stopped an errored probe being read as "not live" was written as
     * `live !== false`, which is also true for `true` — so the live arm
     * rendered "That service could not say…" *underneath* a sentence saying an
     * agent was working on it. Two statements contradicting each other one line
     * apart, and the second is the one that decides whether the control
     * appears. Every test around it asked what the **button** said, and the
     * button was right; only a re-measure of the screen caught it.
     *
     * **What this actually holds down**, checked rather than assumed: the fix
     * restructured the sub-line so `live === true` is tested *first*, which
     * makes the original `live !== false` mutation no longer reachable through
     * it — reverting that alone leaves these tests green, because the button is
     * still absent and the sentence is still chosen by the earlier branch. What
     * they do catch is the branch **order**: put `unknown` first, and the live
     * arm contradicts itself again. That is the shape the defect would take
     * next, so that is the one worth pinning.
     */
    it.each([
      [true, /An agent is working on it there now/, /could not say/],
      [false, /Listed as running, but nothing is working on it there/, /could not say|An agent is working/],
      [null, /could not say whether anything is working/, /An agent is working on it there now/]
    ] as const)('says one thing about liveness when the probe answers %s', async (
      answer,
      present,
      absent
    ) => {
      remoteLive.mockResolvedValue(answer)
      await renderTask(REMOTE)

      await screen.findByText(present)
      expect(screen.queryByText(absent)).toBeNull()
    })

    /**
     * **Exhaustive, not "is the expected thing present".**
     *
     * N1 was invisible to every assertion in this file because each one asked
     * whether something expected was there, and nothing asked whether anything
     * *unexpected* was — so a live arm carrying both "an agent is working on
     * it" and "the service could not say" passed them all. A screenshot is
     * exhaustive by construction, which is why the screen caught it and the
     * suite did not; asserting the banner's whole text is the cheap version of
     * the same property. The UX reviewer asked for this one by name.
     *
     * **What it does not catch**, checked rather than claimed: reverting
     * `unknown` to `live !== false`. The reviewer predicted it would, and that
     * prediction was made against the shape before the rework — the sub-line
     * now tests `live === true` first, so `unknown` is no longer reachable in
     * the live arm at all. What these do catch is the branch **order**, which
     * is the form the same defect would take next.
     */
    it.each([
      [
        true,
        'This task is running in the service that holds it.' +
          'An agent is working on it there now, so it cannot be taken over yet.'
      ],
      [false, 'Listed as running, but nothing is working on it there.' + 'Take over'],
      [
        null,
        'This task is running in the service that holds it.' +
          'That service could not say whether anything is working on it right now.' +
          'Take over anyway'
      ]
    ] as const)('says all and only what it means when the probe answers %s', async (
      answer,
      expected
    ) => {
      remoteLive.mockResolvedValue(answer)
      await renderTask(REMOTE)

      const block = await bannerBlock()
      await waitFor(() => expect(block.textContent).toBe(expected))
    })

    /**
     * **N2's actual property, which nothing else holds down.**
     *
     * The banner does not move when the probe resolves because every arm
     * renders the same rows in flight as resolved — sentence, liveness
     * sub-line, control row — with the sub-line's slot present whether or not
     * it has anything in it. A pixel `min-h` was the first attempt and could
     * not survive a wrap; this is the shape that can.
     *
     * It breaks the moment somebody renders the sub-line conditionally, which
     * is the natural tidy-up a future reader will want, because an empty `div`
     * looks like a mistake. jsdom has no layout, so this counts rows rather
     * than measuring them — the wrapping half was measured on the built app.
     */
    it.each([
      ['in_progress', null, 3],
      ['in_progress', false, 3],
      ['in_progress', true, 3],
      ['error', null, 4],
      ['error', false, 4]
    ] as const)(
      'holds the same rows in flight as resolved (%s, probe answers %s)',
      async (status, answerWith, rows) => {
        // **`false` is the case that matters**, and a first version of this
        // test used only `null`. With `null` the sub-line has something to say
        // either way, so rendering it conditionally — the tidy-up above — keeps
        // the row count identical and the test passes against the mutation it
        // was written for. `false` is the arm whose slot is *empty* once the
        // answer lands, which is exactly when a conditional render drops a row.
        let answer: (live: boolean | null) => void = () => {}
        remoteLive.mockImplementation(
          () => new Promise<boolean | null>((resolve) => (answer = resolve))
        )
        await renderTask({ ...REMOTE, status, errorMessage: 'The agent gave up.' })

        const block = await bannerBlock()
        expect(block.children).toHaveLength(rows)

        await act(async () => {
          answer(answerWith)
        })
        await waitFor(() =>
          expect(screen.queryByText(/Checking whether an agent is working/)).toBeNull()
        )
        expect(block.children).toHaveLength(rows)
      }
    )

    it('treats a probe that failed as “cannot tell”, not as “nothing is running”', async () => {
      // The least cautious reading of the three, and a dead end: the plain
      // label sent `force: false`, main refused with `remote_unknown`, the
      // label did not change, and the next press refused identically.
      remoteLive.mockRejectedValue(new Error('socket hang up'))
      await renderTask(REMOTE)

      const button = await screen.findByRole('button', { name: 'Take over anyway' })
      await act(async () => {
        button.click()
      })
      expect(takeOver).toHaveBeenCalledWith('t1', true)
    })

    it('asks the service again when a take-over is refused', async () => {
      // The same dead end reached with no error anywhere: the answer is cached
      // for a minute, so a `false` that has gone stale gets refused and the
      // label stays *Take over*. A re-read makes the next press the one that
      // works.
      remoteLive.mockResolvedValue(false)
      takeOver.mockRejectedValueOnce(new Error('could not say whether anything is working on it'))
      await renderTask(REMOTE)

      const button = await screen.findByRole('button', { name: 'Take over' })
      remoteLive.mockResolvedValue(null)
      await act(async () => {
        button.click()
      })

      await screen.findByRole('button', { name: 'Take over anyway' })
      expect(remoteLive).toHaveBeenCalledTimes(2)
    })

    it('asks the service nothing about a task this device is already running', async () => {
      // One request, for one question, and only where that question exists.
      await renderTask({ status: 'blocked', executor: 'desktop', remote: null })
      await screen.findByRole('button', { name: /Re-run from the last message/ })
      expect(remoteLive).not.toHaveBeenCalled()
    })
  })

  it('says why a blocked task with nothing waiting stopped, when it recorded a reason', async () => {
    await renderTask({ status: 'blocked', executor: 'desktop', remote: null, errorMessage: 'The active profile changed before launch.' })
    await screen.findByText('The active profile changed before launch.')
    expect(screen.queryByText(/the request it stopped on expired/)).toBeNull()
  })

  it('falls back to the expired-request sentence for a blocked task with no recorded reason', async () => {
    await renderTask({ status: 'blocked', executor: 'desktop', remote: null, errorMessage: null })
    await screen.findByText(/the request it stopped on expired/)
  })

  it('renders a replica running in a connected service read-only', async () => {
    // Nothing produces one yet — the adapters land in steps 8–9 — but the page
    // binds to the shape rather than to what happens to fill it today. There is
    // no re-run here: the work is somewhere this device cannot start a turn.
    await renderTask({
      executor: 'remote',
      origin: 'remote',
      remote: { adapter: 'fake', id: 'x1', key: 'ENG-421', url: 'https://example.test/t/x1' }
    })
    await screen.findByText('ENG-421')
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Open this task in the service it is connected to' })
    ).toBeTruthy()
  })

  it('says why a link was refused, in words rather than in the wire\'s code', async () => {
    // `app:open-external` answers `unsupported_protocol` / `invalid_url`, which
    // is right for a main-process result and is not a sentence. A task's
    // artifacts are strings an agent wrote, so this is the surface that will
    // actually meet one (`ux_rules.md` §6).
    openExternal.mockResolvedValue({ success: false, error: 'unsupported_protocol' })
    await renderTask({
      artifacts: [{ kind: 'link', name: 'The pull request', ref: 'ftp://example.test/pr' }]
    })
    await act(async () => {
      screen.getByRole('button', { name: 'The pull request' }).click()
    })
    await screen.findByText('Only web (http, https) and mailto links can be opened.')
    expect(screen.queryByText('unsupported_protocol')).toBeNull()
  })

  it('says a task could not be read rather than showing an empty page', async () => {
    getTask.mockRejectedValue(new Error("Error invoking remote method 'task:get': Task not found"))
    render(createElement(TaskView), { wrapper })
    // `useTask` retries once before it gives up (the page polls anyway, so
    // three would only delay the sentence) — hence a window past the default.
    await screen.findByText('This task could not be opened.', undefined, { timeout: 4000 })
    await screen.findByText('Task not found')
  })
})

/**
 * A task another of the user's devices is running.
 *
 * Reachable only now that tasks sync. Everything the page would otherwise offer
 * — the re-run, the pointer at the Inbox — is something this device cannot do
 * to a run it does not hold: main refuses the write, and the ask is in the
 * inbox of the device that raised it, because `task_input_requests` never
 * syncs. So the only control here is the one that changes that.
 */
describe('a task running on another device', () => {
  const ELSEWHERE: Partial<TaskDto> = { runsHere: false, executorDevice: 'device-b' }

  it('offers to take it over instead of to re-run it', async () => {
    await renderTask({ ...ELSEWHERE, status: 'blocked' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Take over' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
    expect(screen.getByText(/stopped on another of your devices/)).toBeTruthy()
  })

  /**
   * The one shape with no control at all, and the reason is not tidiness.
   * Taking over a live run does not stop it: the other device keeps streaming,
   * and its `reportRunCompletion` is then refused by `requireRunsHere` and
   * swallowed, leaving the task `in_progress` for ever — or it finishes first
   * and its whole record wins last-writer-wins, undoing the claim. Neither
   * outcome is one a button should offer.
   */
  it('reports a live run elsewhere and offers nothing to press', async () => {
    await renderTask({ ...ELSEWHERE, status: 'in_progress' })
    await waitFor(() =>
      expect(screen.getByText(/running on another of your devices/)).toBeTruthy()
    )
    expect(screen.queryByRole('button', { name: 'Take over' })).toBeNull()
    // And nothing else this device cannot do, either.
    expect(screen.queryByRole('button', { name: /Re-run from the last message/ })).toBeNull()
  })

  /**
   * Every task a peer created carries that peer's `executor_device` from the
   * moment it was created, and nothing clears it. So a rule written as "say
   * something unless the work is over" put this banner on every task the user
   * had ever made on their other machine — on statuses where this page offers
   * nothing anyway, which is `ux_rules.md` §2's definition of noise.
   */
  it.each(['new', 'open', 'refining'] as const)(
    'says nothing about a claim on a %s task, which offers nothing anyway',
    async (status) => {
      await renderTask({ ...ELSEWHERE, status })
      await screen.findByRole('heading', { level: 1 })
      expect(screen.queryByRole('status')).toBeNull()
    }
  )

  /**
   * The measured defect: left-aligned, Take over overlapped *Re-run from the
   * last message* — which sends a message — by 5.66 px at an identical x, and
   * the two arms replace each other on a poll. jsdom has no layout, so what is
   * pinned here is the structural fact the fix turns on: the two buttons sit on
   * opposite edges of their rows.
   */
  it('keeps Take over off the edge Re-run uses', async () => {
    await renderTask({ ...ELSEWHERE, status: 'blocked' })
    const takeOverButton = await screen.findByRole('button', { name: 'Take over' })
    expect(takeOverButton.parentElement?.className).toContain('justify-end')
  })

  /**
   * The other measured one: the peer reports a failure on a poll, so this line
   * appears with no gesture. Above the button it moved it by 7.83 px.
   */
  it('puts a failure reason below the control, never above it', async () => {
    await renderTask({
      ...ELSEWHERE,
      status: 'error',
      errorMessage: 'The ledger file was missing.'
    })
    const reason = await screen.findByText('The ledger file was missing.')
    const button = screen.getByRole('button', { name: 'Take over' })
    // `DOCUMENT_POSITION_FOLLOWING` — the reason comes after the button.
    expect(button.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  /**
   * Even with an ask sitting in this device's inbox for the same task id. That
   * combination cannot happen through sync — the rows do not travel — but the
   * page must not *depend* on that, because the banner it would otherwise show
   * points at a list whose controls answer a driver on another machine.
   */
  it('does not point at the Inbox for a task it does not hold', async () => {
    listInbox.mockResolvedValue(inbox([WAITING]))
    await renderTask({ ...ELSEWHERE, status: 'blocked' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Take over' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Open the Inbox' })).toBeNull()
  })

  it('claims the task and leaves the second press to the user', async () => {
    // The claim is a real write, so the next read returns the claimed task —
    // modelled here, because the hook seeds the cache *and* re-reads, and a
    // mock that kept answering "elsewhere" would test the seed alone.
    takeOver.mockImplementation(async () => {
      const claimed: TaskDto = { ...BASE, status: 'blocked', runsHere: true }
      getTask.mockResolvedValue(claimed)
      return claimed
    })
    await renderTask({ ...ELSEWHERE, status: 'blocked' })
    const button = await screen.findByRole('button', { name: 'Take over' })
    await act(async () => {
      button.click()
    })

    // `force` is false: this is another *device*, and a device claim asks
    // nothing of a network, so there is never anything to confirm.
    expect(takeOver).toHaveBeenCalledWith('t1', false)
    // The claim alone — nothing was run.
    expect(runSend).not.toHaveBeenCalled()
    // And the page now shows what the task's own status makes possible.
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Re-run from the last message/ })
      ).toBeTruthy()
    )
  })

  it('keeps the control and says why when the claim is refused', async () => {
    takeOver.mockRejectedValue(new Error('Error invoking remote method: Task not found'))
    await renderTask({ ...ELSEWHERE, status: 'blocked' })
    const button = await screen.findByRole('button', { name: 'Take over' })
    await act(async () => {
      button.click()
    })

    await waitFor(() => expect(screen.getByText(/Task not found/)).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Take over' })).toBeTruthy()
  })

  /**
   * A finished task keeps the claim of whichever device ran it — nothing clears
   * `executorDevice` on completion — so the banner has to be about what is
   * still possible rather than about who holds the row. There is nothing to
   * take over from a task that is over.
   */
  it.each(['completed', 'cancelled', 'archived'] as const)('says nothing when the work is %s', async (status) => {
    await renderTask({ ...ELSEWHERE, status })
    await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByRole('button', { name: 'Take over' })).toBeNull()
  })
})

describe('autonomous task attention', () => {
  it('offers the Inbox for a live agent approval even though the owner turn has not ended', async () => {
    listInbox.mockResolvedValue(inbox([WAITING]))
    await renderTask({ runtime: { state: 'running', reason: null, ownerTurns: 1, elapsedMs: 100,
      budget: { maxRounds: 20, maxMinutes: 60 } } })
    expect(screen.getByText('Waiting for your answer')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open the Inbox' }))
    expect(useUIStore.getState().activeView).toBe('inbox')
    expect(screen.queryByRole('button', { name: 'Re-run from the last message' })).toBeNull()
    expect(runSend).not.toHaveBeenCalled()
  })

  it('uses checkpoint recovery rather than replay when an interrupted task has no Inbox rows', async () => {
    listInbox.mockResolvedValue(inbox([]))
    await renderTask({ runtime: { state: 'interrupted', reason: 'App closed', ownerTurns: 1, elapsedMs: 100,
      budget: { maxRounds: 20, maxMinutes: 60 } } })
    expect(screen.getByRole('button', { name: 'Resume task' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Re-run from the last message' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open the Inbox' })).toBeNull()
  })
})

it.each([
  ['script', 'Defined script steps'],
  ['human', 'You (via the Inbox)']
] as const)('identifies the %s assignee without claiming a model runs the task', async (kind, label) => {
  await renderTask({ assignee: { kind, agentId: null, name: null } })
  expect(screen.getByText(label)).toBeTruthy()
  expect(screen.queryByText('The local model')).toBeNull()
})

it('shows the exact time when a relative one is clicked, and goes back on a second click', async () => {
  await renderTask()
  const details = screen.getByRole('complementary', { name: 'Details' })
  const exact = BASE.updatedAt.toLocaleString()
  const updated = within(details).getAllByRole('button', { pressed: false })[0]
  expect(updated.textContent).not.toBe(exact)
  fireEvent.click(updated)
  expect(updated.textContent).toBe(exact)
  fireEvent.click(updated)
  expect(updated.textContent).not.toBe(exact)
})

it('keeps a long title on one line and puts the whole of it in the tooltip', async () => {
  const title = 'Reconcile '.repeat(30).trim()
  await renderTask({ title })
  const heading = screen.getByRole('heading', { level: 1 })
  expect(heading.className).toContain('truncate')
  expect(heading.getAttribute('title')).toBe(title)
})

/** Click an agent chip in Details and pick Go to Agent from the menu it opens. */
async function goToAgentFromChip(name: string, found?: HTMLElement): Promise<void> {
  const details = screen.getByRole('complementary', { name: 'Details' })
  const chip = found ?? await within(details).findByRole('button', { name })
  expect(chip.getAttribute('aria-haspopup')).toBe('menu')
  await act(async () => { fireEvent.click(chip) })
  const menu = await screen.findByRole('menu', { name: `Agent ${name}` })
  await act(async () => { within(menu).getByRole('menuitem', { name: 'Go to Agent' }).click() })
}

it('shows the assigned agent as its chip in Details, whose menu opens the agent’s page', async () => {
  await renderTask()
  await goToAgentFromChip('Invoice Checker')
  expect(useUIStore.getState().activeView).toBe('external-agent')
  expect(useUIStore.getState().activeExternalAgentId).toBe('a1')
  expect(useUIStore.getState().sidebarTab).toBe('agents')
})

it('leaves an agent that is no longer listed as plain text', async () => {
  await renderTask({ assignee: { kind: 'agent', agentId: 'gone', name: 'Old Checker' } })
  const details = screen.getByRole('complementary', { name: 'Details' })
  await within(details).findByText('Old Checker')
  expect(within(details).queryByRole('button', { name: 'Old Checker' })).toBeNull()
})

it('opens a folder agent’s page on its local route', async () => {
  await renderTask({ assignee: { kind: 'agent', agentId: 'folder:m1', name: 'Ledger Folder' } })
  await goToAgentFromChip('Ledger Folder')
  expect(useUIStore.getState().activeView).toBe('local-agent')
  expect(useUIStore.getState().activeLocalAgentId).toBe('folder:m1')
})

it('sends a task whose job was deleted back to the Inbox, with no Job row', async () => {
  // `tasks.job_id` outlives its job; the job page would load for ever.
  getJob.mockRejectedValue(new Error('Job not found'))
  await renderTask({ parentTaskId: null })
  const back = await screen.findByRole('button', { name: 'Back to the Inbox' }, { timeout: 4000 })
  expect(screen.queryByRole('button', { name: /^Back to (the job|Nightly)/ })).toBeNull()
  const details = screen.getByRole('complementary', { name: 'Details' })
  expect(within(details).queryByText('Job')).toBeNull()
  await act(async () => { back.click() })
  expect(useUIStore.getState().activeView).toBe('inbox')
})

/**
 * A task that came from a file handover.
 *
 * The page's other rows describe a task the user created. These three describe
 * work that arrived from *somewhere else* — a brief dropped into a folder by an
 * agent, a script or a person — and the question they answer is the one no
 * other surface can: who asked, how far it has got, and where the files are.
 * They are rows in the panel that already exists, never a banner
 * (`ux_rules.md` §2), and an ordinary task must grow none of them.
 */
const HANDOVER: HandoverDto = {
  id: 'hov_1',
  agentId: 'folder:m1',
  folderPath: '/Users/dev/projects/uploader',
  handoverId: '20260917-2000-add-retry',
  taskId: 't1',
  originAgentId: 'a1',
  originChatId: 'c9',
  originTaskId: null,
  depth: 1,
  groupId: null,
  execution: 'ask',
  state: 'running',
  refusalReason: null,
  warning: null,
  reportStatus: 'in_progress',
  runId: 'run_1',
  wokeAt: null,
  briefMissingAt: null,
  lastScannedAt: Date.now(),
  createdAt: Date.now(),
  updatedAt: Date.now()
}

/** The value of the Details row with this label, or null when there is no such row. */
function detail(label: string): string | null {
  const dt = [...document.querySelectorAll('dt')].find((node) => node.textContent === label)
  return dt?.parentElement?.querySelector('dd')?.textContent ?? null
}

describe('a task that came from a handover', () => {
  it('adds no handover rows to an ordinary task', async () => {
    await renderTask()
    await waitFor(() => expect(forTask).toHaveBeenCalledWith('t1'))
    expect(detail('Requested by')).toBeNull()
    expect(detail('Handover')).toBeNull()
    expect(detail('Folder')).toBeNull()
  })

  it('names the agent that asked, where the work is, and the folder it is in', async () => {
    forTask.mockResolvedValue(HANDOVER)
    await renderTask()
    // The name alone under a label that says what it is: "Handover from
    // Planner" sat directly above a row labelled Handover (§7).
    await waitFor(() => expect(detail('Requested by')).toBe('Invoice Checker'))
    expect(detail('Handover')).toBe('Running')
    // One line, the handover id intact, the whole path on hover: `break-all`
    // put it on five lines and made the row beside it as tall (§1).
    expect(detail('Folder')).toBe('20260917-2000-add-retry')
    const path = [...document.querySelectorAll('dd span')].find((node) =>
      node.getAttribute('title')?.includes('.cinna/handovers')
    )
    expect(path?.getAttribute('title')).toBe(
      '/Users/dev/projects/uploader/.cinna/handovers/20260917-2000-add-retry'
    )
  })

  it('shows the requester as its chip, whose menu opens its page', async () => {
    /*
      The Assignee row above it is the same chip, and a requester rendered as
      prose is a control the user never finds (§11). Mutation: render
      `originName` as text and there is no button to press.
    */
    forTask.mockResolvedValue(HANDOVER)
    await renderTask()
    await waitFor(() => expect(detail('Requested by')).toBe('Invoice Checker'))
    const dt = [...document.querySelectorAll('dt')].find(
      (node) => node.textContent === 'Requested by'
    )
    const button = dt?.parentElement?.querySelector('dd button')
    expect(button?.textContent).toBe('Invoice Checker')
    await goToAgentFromChip('Invoice Checker', button as HTMLElement)
    expect(useUIStore.getState().activeView).toBe('external-agent')
    expect(useUIStore.getState().activeExternalAgentId).toBe('a1')
  })

  it('says a brief nobody signed came from outside the app', async () => {
    forTask.mockResolvedValue({ ...HANDOVER, originAgentId: null })
    await renderTask()
    await waitFor(() => expect(detail('Requested by')).toBe('Outside the app'))
    // Plain text: there is no page for a person with a text editor.
    expect(screen.queryByRole('button', { name: 'Outside the app' })).toBeNull()
  })

  it('stops naming a folder the requester has deleted', async () => {
    /*
      §9: a row that prints `.cinna/handovers/<id>` is asserting that directory
      is there. Withdrawing a handover is deleting the brief, and the row went
      on naming the folder afterwards. Mutation: drop the `briefMissingAt`
      guard and the Folder row comes back over a directory that is gone.
    */
    forTask.mockResolvedValue({ ...HANDOVER, state: 'skipped', briefMissingAt: Date.now() })
    await renderTask()
    await waitFor(() => expect(detail('Handover')).toBe('Withdrawn'))
    expect(detail('Folder')).toBeNull()
    expect(detail('Note')).toBe(
      'The requester removed the brief, so the handover was withdrawn'
    )
  })

  it('keeps a plain Skip plain', async () => {
    // The user answered Skip in the Inbox: nothing was withdrawn, and the
    // brief is still on disk.
    forTask.mockResolvedValue({ ...HANDOVER, state: 'skipped' })
    await renderTask()
    await waitFor(() => expect(detail('Handover')).toBe('Skipped'))
    expect(detail('Folder')).toBe('20260917-2000-add-retry')
    expect(detail('Note')).toBeNull()
  })

  it('never says "outside the app" while it is still finding out who asked', async () => {
    /*
      The trap the assignee row already documents, from the other side: an
      origin that *is* named must not read as anonymous for the round trip it
      takes to resolve the name. Mutation: drop the `agentsPending` guard and
      the row renders "Outside the app" first and the agent's
      name a moment later — a retraction on the one row that says who is
      accountable for the work.
    */
    let release: (value: unknown) => void = () => {}
    const held = new Promise((resolve) => {
      release = resolve
    })
    const api = (window as unknown as { api: { agents: { list: () => Promise<unknown> } } }).api
    const listed = api.agents.list
    api.agents.list = async () => {
      await held
      return listed()
    }
    try {
      forTask.mockResolvedValue(HANDOVER)
      await renderTask()
      await waitFor(() => expect(detail('Handover')).toBe('Running'))
      expect(detail('Requested by')).not.toBe('Outside the app')
      await act(async () => {
        release(undefined)
        await held
      })
      await waitFor(() => expect(detail('Requested by')).toBe('Invoice Checker'))
    } finally {
      api.agents.list = listed
    }
  })

  it('keeps the requester’s value box the same while the agents load and once the chip is there', async () => {
    let release: (value: unknown) => void = () => {}
    const held = new Promise((resolve) => {
      release = resolve
    })
    const api = (window as unknown as { api: { agents: { list: () => Promise<unknown> } } }).api
    const listed = api.agents.list
    api.agents.list = async () => {
      await held
      return listed()
    }
    try {
      forTask.mockResolvedValue(HANDOVER)
      await renderTask()
      await waitFor(() => expect(detail('Handover')).toBe('Running'))
      const pendingClass = document.querySelector('[data-task-agent-value]')!.className
      expect(pendingClass).toMatch(/min-h-/)
      await act(async () => {
        release(undefined)
        await held
      })
      await waitFor(() => expect(detail('Requested by')).toBe('Invoice Checker'))
      const boxes = Array.from(document.querySelectorAll('[data-task-agent-value]'))
      expect(boxes.length).toBeGreaterThan(0)
      for (const box of boxes) expect(box.className).toBe(pendingClass)
    } finally {
      api.agents.list = listed
    }
  })

  it('says a handover being run by somebody else is running outside the app', async () => {
    // §3.9: a terminal session claimed the brief by writing `in_progress`
    // before Cinna could start one. Nothing is wrong, and nothing is ours.
    forTask.mockResolvedValue({ ...HANDOVER, state: 'waiting_external' })
    await renderTask()
    // Short enough for one line of a 19rem column, whatever the state (§1).
    await waitFor(() => expect(detail('Handover')).toBe('Outside the app'))
  })

  it('gives a refusal its reason in the same row', async () => {
    forTask.mockResolvedValue({
      ...HANDOVER,
      state: 'refused',
      refusalReason: 'depth_exceeded'
    })
    await renderTask()
    // "Refused" alone sends the user looking for a cause this page would then
    // not show (§6).
    await waitFor(() => expect(detail('Handover')).toBe('Refused: too deep'))
  })

  it('reports a warning as a note, last, in the user’s words', async () => {
    forTask.mockResolvedValue({ ...HANDOVER, state: 'done', warning: 'brief_edited' })
    await renderTask()
    await waitFor(() =>
      expect(detail('Note')).toBe(
        'The brief was edited after it was picked up; the task keeps the original'
      )
    )
    // Last in the panel: a note about work that already happened may lengthen
    // the list, never move a row above it (§1).
    const labels = [...document.querySelectorAll('dt')].map((node) => node.textContent)
    expect(labels[labels.length - 1]).toBe('Note')
  })

  it('spells out a refused automatic run, reason and all', async () => {
    forTask.mockResolvedValue({ ...HANDOVER, warning: 'auto_not_allowed:tracked' })
    await renderTask()
    await waitFor(() =>
      expect(detail('Note')).toBe(
        'Automatic run was not allowed: .cinna/handovers is tracked by git'
      )
    )
  })

  it('shows no note when there is nothing to warn about', async () => {
    forTask.mockResolvedValue(HANDOVER)
    await renderTask()
    await waitFor(() => expect(detail('Handover')).toBe('Running'))
    expect(detail('Note')).toBeNull()
  })
})

describe('delegated work links', () => {
  it('lets the user retry a failed requester lookup without losing the relation', async () => {
    delegationLinks.mockResolvedValue({ from: { id: 'from', taskId: 't1', originTaskId: 'root-task', targetKind: 'kit', state: 'running' } as DelegationDto, to: [] })
    let readable = false
    getTask.mockImplementation(async (taskId) => {
      if (taskId === 'root-task') {
        if (!readable) throw new Error('Temporary read failure')
        return { ...BASE, id: 'root-task', title: 'Plan the audit' }
      }
      return BASE
    })
    client.setQueryDefaults(['task', 'root-task'], { retryDelay: 0 })
    render(createElement(TaskView), { wrapper })
    const details = await screen.findByRole('complementary', { name: 'Details' })
    expect(await within(details).findByText('Could not read the requester task.')).not.toBeNull()
    expect(within(details).getByText('Delegated from')).not.toBeNull()
    expect(within(details).queryByText('Requester task unavailable')).toBeNull()
    readable = true
    fireEvent.click(within(details).getByRole('button', { name: 'Try again' }))
    expect(await within(details).findByRole('button', { name: 'Plan the audit' })).not.toBeNull()
    expect(within(details).queryByText('Could not read the requester task.')).toBeNull()
  })

  it('explains an uncertain follow-up without exposing its internal warning or reply identifier', async () => {
    delegationLinks.mockResolvedValue({ from: { id: 'from', taskId: 't1', targetKind: 'kit', state: 'running', warning: 'reply_uncertain:opaque-reply-id:Error: Interrupted admission' } as DelegationDto, to: [] })
    await renderTask()
    await waitFor(() => expect(detail('Note')).toContain('Check the executor’s conversation before sending it again.'))
    expect(detail('Note')).not.toContain('reply_uncertain')
    expect(detail('Note')).not.toContain('opaque-reply-id')
  })

  it('explains a delegation that needs review under its Delegated-to row, on one line', async () => {
    const to = { id: 'to', taskId: 'cloud-task', title: 'Audit remotely', targetKind: 'cloud', targetAgentId: 'cloud-agent', state: 'uncertain', waitingOnUser: false, warning: null, refusalReason: null, dispatchError: 'The previous dispatch was interrupted. Check the remote task before retrying.' } as DelegationDto
    delegationLinks.mockImplementation(async (taskId) => taskId === 't1' ? { from: null, to: [to] } : { from: null, to: [] })
    render(createElement(TaskView), { wrapper })
    const details = await screen.findByRole('complementary', { name: 'Details' })
    const note = await within(details).findByText('The previous dispatch was interrupted. Check the remote task before retrying.')
    expect(note.className).toContain('truncate')
    expect(note.getAttribute('title')).toBe(note.textContent)
  })

  it('shows requester and executor task links with cloud user attention separately from the task tree', async () => {
    const from = { id: 'from', taskId: 't1', originTaskId: 'root-task', originAgentId: 'a1', targetKind: 'kit', targetAgentId: 'folder:m1', state: 'running', waitingOnUser: false } as DelegationDto
    const to = { id: 'to', taskId: 'cloud-task', title: 'Audit remotely', targetKind: 'cloud', targetAgentId: 'cloud-agent', state: 'waiting_user', waitingOnUser: true } as DelegationDto
    delegationLinks.mockImplementation(async (taskId) => taskId === 't1' ? { from, to: [to] } : { from: null, to: [] })
    getTask.mockImplementation(async (taskId) => taskId === 'root-task' ? { ...BASE, id: 'root-task', title: 'Plan the audit' } : { ...BASE, status: 'in_progress' })
    render(createElement(TaskView), { wrapper })
    const details = await screen.findByRole('complementary', { name: 'Details' })
    const source = await within(details).findByRole('button', { name: 'Plan the audit' })
    expect(within(details).getByText('Delegated from')).not.toBeNull()
    expect(within(details).getByText('Delegated to')).not.toBeNull()
    // The separator lives in its own span so a wrap keeps it with the state.
    expect(within(details).getByText('· Waiting on you').parentElement?.textContent).toBe('Cloud agent · Waiting on you')
    fireEvent.click(source)
    expect(useUIStore.getState().activeTaskId).toBe('root-task')
  })

  it('opens the delegated executor task without changing its parent hierarchy', async () => {
    delegationLinks.mockResolvedValue({ from: null, to: [{ id: 'to', taskId: 'worker-task', title: 'Review the patch', targetKind: 'kit', targetAgentId: 'folder:m1', state: 'done', waitingOnUser: false } as DelegationDto] })
    await renderTask({ status: 'completed', parentTaskId: null })
    const details = screen.getByRole('complementary', { name: 'Details' })
    fireEvent.click(await within(details).findByRole('button', { name: 'Review the patch' }))
    expect(useUIStore.getState().activeTaskId).toBe('worker-task')
  })
})

describe('reached from the Tasks view, and edited in place', () => {
  const updateTask = vi.fn<(taskId: string, patch: unknown) => Promise<TaskDto>>()
  beforeEach(() => {
    updateTask.mockReset()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.update =
      (taskId: string, patch: unknown) => updateTask(taskId, patch)
    useUIStore.setState({ taskOpenedFromTasks: false })
  })

  it('goes back to Tasks when opened from there', async () => {
    useUIStore.setState({ taskOpenedFromTasks: true })
    await renderTask({ jobId: null, jobRunId: null })
    await act(async () => { screen.getByRole('button', { name: 'Back to Tasks' }).click() })
    expect(useUIStore.getState().activeView).toBe('tasks')
  })

  it('goes back to Tasks rather than to the job when opened from Tasks; the job stays in Details', async () => {
    useUIStore.setState({ taskOpenedFromTasks: true })
    await renderTask({ jobId: 'j1' })
    expect(screen.getByRole('button', { name: 'Back to Tasks' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Back to Nightly check' })).toBeNull()
    expect(await within(screen.getByRole('complementary', { name: 'Details' })).findByRole('button', { name: 'Nightly check' })).toBeTruthy()
  })

  it('goes back to the job when not opened from Tasks', async () => {
    await renderTask({ jobId: 'j1' })
    expect(await screen.findByRole('button', { name: 'Back to Nightly check' })).toBeTruthy()
  })

  it('keeps Parent task for a subtask opened from Tasks', async () => {
    useUIStore.setState({ taskOpenedFromTasks: true })
    await renderTask({ jobId: null, jobRunId: null, parentTaskId: 'p1' })
    expect(screen.getByRole('button', { name: 'Parent task' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Back to Tasks' })).toBeNull()
  })

  it('lists custom fields as Details rows after the built-in ones', async () => {
    await renderTask({ customFields: { area: 'billing', estimate: 3, labels: ['ui', 'docs'], empty: null } })
    expect(detail('area')).toBe('billing')
    expect(detail('estimate')).toBe('3')
    expect(detail('labels')).toBe('ui, docs')
    expect(detail('empty')).toBeNull()
    const labels = [...document.querySelectorAll('dt')].map((node) => node.textContent)
    expect(labels.indexOf('area')).toBeGreaterThan(labels.indexOf('Created'))
    // Under their own heading, keys as written: a field named Status is not the built-in row.
    const fields = screen.getByRole('region', { name: 'Fields' })
    expect(within(fields).getByRole('heading', { name: 'Fields' })).toBeTruthy()
    expect(within(fields).getByText('area').className).not.toMatch(/uppercase/)
    expect(within(fields).queryByText('empty')).toBeNull()
  })

  it('shows no Fields heading when every custom field is empty', async () => {
    await renderTask({ customFields: { empty: null } })
    expect(screen.queryByRole('region', { name: 'Fields' })).toBeNull()
  })

  it.each([
    ['new', 'Backlog'], ['refining', 'Backlog'], ['open', 'Ready'], ['in_progress', 'In progress'], ['blocked', 'Waiting'],
    ['completed', 'Done'], ['error', 'Failed'], ['cancelled', 'Cancelled'], ['archived', 'Archived']
  ] as const)('names a %s task’s status %s, as the Tasks view does', async (status, label) => {
    await renderTask({ status })
    expect(detail('Status')).toBe(label)
  })

  it('calls a model task with no conversation Unassigned, and keeps the model wording once it has one', async () => {
    await renderTask({ assignee: { kind: 'model', agentId: null, name: null }, chatId: null })
    expect(detail('Assignee')).toBe('Unassigned')
    fresh()
    await renderTask({ assignee: { kind: 'model', agentId: null, name: null }, chatId: 'c1' })
    expect(detail('Assignee')).toBe('The local model')
  })

  async function openEdit(task: Partial<TaskDto>): Promise<HTMLElement> {
    await renderTask(task)
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(within(await screen.findByRole('menu', { name: 'Task actions' })).getByRole('menuitem', { name: 'Edit task…' }))
    return screen.getByRole('dialog', { name: 'Edit task' })
  }
  /** A second render in one test: a fresh client, so the first task's cache cannot answer for it. */
  function fresh(): void {
    cleanup()
    client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
  }
  function statusOptions(dialog: HTMLElement): (string | null)[] {
    return within(within(dialog).getByLabelText('Status')).getAllByRole('option').map((o) => o.textContent)
  }

  it('writes the status first, and says what was kept when the other edits are refused', async () => {
    const editable = { chatId: null, jobId: null, jobRunId: null, status: 'new' as const, customFields: { area: 'billing', estimate: 3 } }
    // The write's reply is also what the invalidated page read returns afterwards.
    setStatus.mockImplementation(async () => {
      const written = { ...BASE, ...editable, status: 'open' } as TaskDto
      getTask.mockResolvedValue(written)
      return written
    })
    updateTask.mockRejectedValueOnce(new Error("Error invoking remote method 'task:update': Error: Title is required"))
    updateTask.mockResolvedValue({ ...BASE, ...editable, status: 'open' })
    await renderTask(editable)
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    const menu = await screen.findByRole('menu', { name: 'Task actions' })
    const items = within(menu).getAllByRole('menuitem').map((item) => item.textContent)
    expect(items.indexOf('Edit task…')).toBeLessThan(items.indexOf('Delete task…'))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit task…' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit task' })
    expect(within(dialog).getByText(BASE.goal)).toBeTruthy()
    expect(statusOptions(dialog)).toEqual(['Backlog', 'Ready', 'Done'])
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Renamed' } })
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'open' } })
    fireEvent.change(within(dialog).getByLabelText('Field 1 value'), { target: { value: 'ops' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect((await within(dialog).findByRole('alert')).textContent)
      .toBe('Status changed; the other edits were not saved: Title is required')
    expect(setStatus).toHaveBeenCalledTimes(1)
    expect(setStatus.mock.invocationCallOrder[0]).toBeLessThan(updateTask.mock.invocationCallOrder[0])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit task' })).toBeNull())
    // The status is not written twice; the untouched number keeps its type and only the changed fields travel.
    expect(setStatus).toHaveBeenCalledTimes(1)
    expect(setStatus).toHaveBeenCalledWith('t1', 'open')
    expect(updateTask).toHaveBeenLastCalledWith('t1', { title: 'Renamed', customFields: { area: 'ops', estimate: 3 } })
  })

  it('writes nothing else when the status is refused, and says only main’s sentence', async () => {
    setStatus.mockRejectedValueOnce(new Error("Error invoking remote method 'task:set-status': Error: Another device holds this task."))
    const dialog = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'open' })
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Renamed' } })
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'completed' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Another device holds this task.')
    expect(updateTask).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Edit task' })).toBe(dialog)
  })

  it('offers only the moves this task can make', async () => {
    const dialog = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'open', remote: null })
    expect(statusOptions(dialog)).toEqual(['Ready', 'Backlog', 'Done'])
    fresh()
    // A bound task keeps the remote table: Backlog → Ready only, and nothing by hand from Ready.
    const remote = { adapter: 'cinna', id: 'r-1', key: 'T-1', url: null } as unknown as TaskDto['remote']
    const bound = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'new', remote })
    expect(statusOptions(bound)).toEqual(['Backlog', 'Ready'])
    fresh()
    const boundReady = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'open', remote })
    expect((within(boundReady).getByLabelText('Status') as HTMLSelectElement).disabled).toBe(true)
    expect(within(boundReady).getByText('Moved by the service this task is connected to.')).toBeTruthy()
    fresh()
    const failed = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'error' })
    expect(statusOptions(failed)).toEqual(['Failed', 'Backlog'])
  })

  it.each([
    ['in_progress', {}, 'In progress', 'Set by the run working on it.'],
    ['blocked', {}, 'Waiting', 'Set by the question waiting on you.'],
    ['completed', {}, 'Done', 'A finished task stays where it is.'],
    ['open', { runtime: { state: 'running', reason: null, ownerTurns: 1, elapsedMs: 0, budget: { maxRounds: 20, maxMinutes: 60 } } },
      'Ready', 'Moved by the runtime that owns this task.']
  ] as const)('locks the status of a %s task with one line saying why', async (status, extra, label, reason) => {
    const dialog = await openEdit({ chatId: null, jobId: null, jobRunId: null, status, ...(extra as Partial<TaskDto>) })
    const select = within(dialog).getByLabelText('Status') as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(statusOptions(dialog)).toEqual([label])
    expect(within(dialog).getByText(reason)).toBeTruthy()
  })

  it('disables the assignee with the reason main would give', async () => {
    const dialog = await openEdit({ status: 'in_progress' })
    expect((within(dialog).getByLabelText('Assignee') as HTMLSelectElement).disabled).toBe(true)
    expect(within(dialog).getByText('Fixed once the task has a conversation.')).toBeTruthy()
  })

  it('closes on Escape or an outside click only while nothing was changed', async () => {
    let dialog = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'new' })
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }) })
    expect(screen.queryByRole('dialog', { name: 'Edit task' })).toBeNull()
    fresh()

    dialog = await openEdit({ chatId: null, jobId: null, jobRunId: null, status: 'new' })
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Half typed' } })
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }) })
    await act(async () => { fireEvent.mouseDown(document.body) })
    expect(screen.getByRole('dialog', { name: 'Edit task' })).toBe(dialog)
    expect((within(dialog).getByLabelText('Title') as HTMLInputElement).value).toBe('Half typed')
    // Cancel still discards on purpose.
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' })) })
    expect(screen.queryByRole('dialog', { name: 'Edit task' })).toBeNull()
    expect(updateTask).not.toHaveBeenCalled()
  })
})

describe('a task kept in its agent’s folder', () => {
  const FILE_PATH = '/Users/me/agents/ledger/.cinna/tasks/fix-login.md'
  const FOLDER: Partial<TaskDto> = {
    chatId: null, jobId: null, jobRunId: null, status: 'new', statusLabel: 'Todo',
    assignee: { kind: 'agent', agentId: 'folder:m1', name: 'Ledger Folder' },
    remote: { adapter: 'folder', id: 'folder:m1:t-1', key: 't-1', url: null } as unknown as TaskDto['remote'],
    file: { path: FILE_PATH, readOnlyFields: [], blockedBy: [] }
  }
  const COLUMNS: TaskBoardColumn[] = [
    { label: 'Todo', category: 'backlog', status: 'new', droppable: true },
    { label: 'Up Next', category: 'ready', status: 'open', droppable: true },
    { label: 'Doing', category: 'active', status: 'in_progress', droppable: false },
    { label: 'Shipped', category: 'done', status: 'completed', droppable: true },
    { label: 'Someday', category: null, status: 'new', droppable: false }
  ]
  const updateTask = vi.fn<(taskId: string, patch: unknown) => Promise<TaskDto>>()
  const listTasks = vi.fn<() => Promise<TaskDto[]>>()
  const tasksApi = (): Record<string, unknown> => (window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks
  const originalList = tasksApi().list

  beforeEach(() => {
    folderBoard.mockReset().mockResolvedValue(COLUMNS)
    revealFile.mockReset().mockResolvedValue({ success: true })
    updateTask.mockReset()
    listTasks.mockReset().mockResolvedValue([])
    tasksApi().update = (taskId: string, patch: unknown) => updateTask(taskId, patch)
    tasksApi().list = () => listTasks()
  })
  afterEach(() => {
    tasksApi().list = originalList
  })

  async function openEdit(task: Partial<TaskDto>): Promise<HTMLElement> {
    await renderTask(task)
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(within(await screen.findByRole('menu', { name: 'Task actions' })).getByRole('menuitem', { name: 'Edit task…' }))
    return screen.getByRole('dialog', { name: 'Edit task' })
  }
  function statusOptions(dialog: HTMLElement): (string | null)[] {
    return within(within(dialog).getByLabelText('Status')).getAllByRole('option').map((o) => o.textContent)
  }

  it('names the status in the folder’s own word, as written, and the category word without one', async () => {
    await renderTask({ ...FOLDER, statusLabel: 'Up next', status: 'open' })
    expect(detail('Status')).toBe('Up next')
    expect(screen.getByText('Up next').className).not.toMatch(/uppercase/)
    expect(screen.getByTitle('Up next')).toBeTruthy()
    cleanup()
    client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    await renderTask({ ...FOLDER, statusLabel: null, status: 'open' })
    expect(detail('Status')).toBe('Ready')
  })

  it('opens the file in the preview through its agent, the whole path on hover; no Key row, no Reveal, no pencil', async () => {
    const openAgentFile = vi.fn(async () => undefined)
    useFilePreviewStore.setState({ openAgentFile })
    // `fromOutside` stays in the DTO for the outside-content approval; the page no longer marks it.
    await renderTask({ ...FOLDER, fromOutside: true })
    const file = document.querySelector('[data-task-file]') as HTMLElement
    expect(file.tagName).toBe('BUTTON')
    expect(file.textContent).toBe('fix-login.md')
    expect(file.getAttribute('title')).toBe(FILE_PATH)
    // The file id is the binding's key; the File row already names the task's home.
    expect(detail('Key')).toBeNull()
    expect(detail('File')).toBe('fix-login.md')
    expect(screen.queryByRole('button', { name: 'Reveal' })).toBeNull()
    expect(document.querySelector('[data-task-from-outside]')).toBeNull()
    await act(async () => { fireEvent.click(file) })
    expect(openAgentFile).toHaveBeenCalledWith('folder:m1', expect.objectContaining({ path: FILE_PATH, kind: 'file' }))
    expect(revealFile).not.toHaveBeenCalled()
    expect(detail('Blocked by')).toBeNull()
  })

  it('names the file as text when the task has no agent to open it through', async () => {
    await renderTask({ ...FOLDER, assignee: { kind: 'model', agentId: null, name: null } })
    const file = document.querySelector('[data-task-file]') as HTMLElement
    expect(file.tagName).toBe('SPAN')
    expect(file.getAttribute('title')).toBe(FILE_PATH)
  })

  it('shows a folder task’s priority as the file’s word, with who sets it, and no menu', async () => {
    await renderTask({ ...FOLDER, priority: 'high' })
    const priority = document.querySelector('[data-task-priority]') as HTMLElement
    expect(priority.tagName).toBe('SPAN')
    expect(priority.getAttribute('title')).toBe('Kept in the task file. Change it with Edit task… or ask Ledger Folder.')
    expect(priority.textContent).toContain('High')
    expect(screen.queryByRole('button', { name: /^Priority/ })).toBeNull()
  })

  it('hides a field whose value is the task’s own file, matched by value and not by key', async () => {
    await renderTask({
      ...FOLDER,
      customFields: { source: FILE_PATH, file: 'notes.md', owner: 'ops' },
      fieldFiles: { source: { value: FILE_PATH, agentId: 'folder:m1', path: FILE_PATH, displayPath: FILE_PATH, taskFile: true } }
    })
    const fields = screen.getByRole('region', { name: 'Fields' })
    expect(within(fields).queryByText('source')).toBeNull()
    // A key called `file` is not special: its value is not the task file.
    expect(within(fields).getByText('file')).toBeTruthy()
    expect(within(fields).getByText('owner')).toBeTruthy()
  })

  it('lists one blocker per line with its task’s status icon, and says which id names nothing', async () => {
    const STATUSES: Record<string, TaskStatus> = { t9: 'completed', t7: 'in_progress' }
    getTask.mockImplementation(async (id?: string): Promise<TaskDto> => id === 't1'
      ? {
        ...BASE, ...FOLDER,
        file: { path: FILE_PATH, readOnlyFields: [], blockedBy: ['t-2', 't-4', 't-3'] },
        blockedBy: [
          { id: 't-2', taskId: 't9', title: 'Rotate the keys', status: 'completed', done: true },
          { id: 't-4', taskId: 't7', title: 'Draft the notice', status: 'in_progress', done: false },
          { id: 't-3', taskId: null, title: null, status: null, done: false }
        ]
      } as TaskDto
      : { ...BASE, id: id ?? '', status: STATUSES[id ?? ''] ?? 'open' })
    render(createElement(TaskView), { wrapper })
    await screen.findByRole('heading', { level: 1 })
    const row = document.querySelector('[data-task-blocked-by]') as HTMLElement
    // One per line, no commas.
    expect(row.className).toContain('flex-col')
    expect(row.textContent).not.toContain(',')
    const items = [...row.children] as HTMLElement[]
    expect(items).toHaveLength(3)
    // Each found blocker: its task's own status icon and a link to it.
    await waitFor(() => expect(items[1].getAttribute('data-blocker-status')).toBe('in_progress'))
    expect(items[0].getAttribute('data-blocker-status')).toBe('completed')
    expect(items[0].querySelector('svg')).not.toBeNull()
    expect(within(items[0]).getByRole('button', { name: 'Rotate the keys' })).toBeTruthy()
    expect(within(items[1]).getByRole('button', { name: 'Draft the notice' }).className).toContain('truncate')
    // Missing: the id truncates, "— not found" stays whole beside it, with the warning glyph.
    expect(items[2].textContent).toBe('t-3— not found')
    const notFound = [...items[2].children].find((child) => child.textContent === '— not found') as HTMLElement
    expect(notFound.className).not.toContain('truncate')
    expect(notFound.className).toContain('shrink-0')
    expect(within(items[2]).getByRole('img', { name: 'Not found' })).toBeTruthy()
    expect(within(items[2]).queryByRole('button')).toBeNull()
    // The statuses came with the task: no blocker was fetched on its own.
    expect(getTask.mock.calls.map(([id]) => id).filter((id) => id !== 't1')).toEqual([])
    fireEvent.click(within(items[1]).getByRole('button', { name: 'Draft the notice' }))
    expect(useUIStore.getState().activeTaskId).toBe('t7')
  })

  it('shows “Paused <agent>’s queue” with Resume on the task the queue paused on, and refreshes the page', async () => {
    const PAUSED: AgentDispatchState = {
      agentId: 'folder:m1', mode: 'one', maxRuns: null, running: [], next: null, waiting: null,
      paused: { reason: 'unreported', taskId: 't1', taskTitle: 'Check the invoices', at: 1 }
    }
    dispatchList.mockResolvedValue([PAUSED])
    resumeQueue.mockResolvedValueOnce({ ok: false, code: 'not_dispatchable', message: 'This agent is disabled.' })
    await renderTask({ ...FOLDER, status: 'blocked', statusLabel: null, dispatchNote: 'Ended without reporting' })
    const line = await waitFor(() => {
      const found = document.querySelector('[data-task-dispatch-paused]') as HTMLElement | null
      expect(found).not.toBeNull()
      return found!
    })
    // Beside the dispatch note, in the Status row.
    expect(line.previousElementSibling?.hasAttribute('data-task-dispatch-note')).toBe(true)
    expect(line.textContent).toContain('Paused Ledger Folder’s queue')
    await act(async () => { fireEvent.click(within(line).getByRole('button', { name: 'Resume' })) })
    expect(resumeQueue).toHaveBeenCalledWith('folder:m1')
    expect(within(line).getByRole('alert').textContent).toBe('This agent is disabled.')

    // A resume that lands re-reads this page at once (['task', id]), not on its poll.
    resumeQueue.mockResolvedValueOnce({ ok: true, state: { ...PAUSED, paused: null } })
    const reads = getTask.mock.calls.length
    await act(async () => { fireEvent.click(within(line).getByRole('button', { name: 'Resume' })) })
    await waitFor(() => expect(getTask.mock.calls.length).toBeGreaterThan(reads))
  })

  it('reads the queues again on main’s push, not on a timer', async () => {
    // Mutation: put a refetchInterval back on the dispatch queries → the queues are re-read while nothing changed.
    dispatchList.mockResolvedValue([])
    // Before the render, so a query's interval would be a fake timer too.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await renderTask({ ...FOLDER, status: 'blocked', statusLabel: null })
      await waitFor(() => expect(dispatchList).toHaveBeenCalled())
      const reads = dispatchList.mock.calls.length
      await act(async () => { vi.advanceTimersByTime(12_000) })
      expect(dispatchList.mock.calls.length).toBe(reads)
      expect(dispatchListeners.size).toBeGreaterThan(0)
      await act(async () => { for (const listener of dispatchListeners) listener() })
      await waitFor(() => expect(dispatchList.mock.calls.length).toBeGreaterThan(reads))
    } finally {
      vi.useRealTimers()
    }
  })

  it('has no paused line on a task another queue paused on, or none did', async () => {
    dispatchList.mockResolvedValue([{
      agentId: 'folder:m1', mode: 'one', maxRuns: null, running: [], next: null, waiting: null,
      paused: { reason: 'error', taskId: 'other', taskTitle: 'Other', at: 1 }
    }])
    await renderTask({ ...FOLDER, status: 'blocked', statusLabel: null })
    await waitFor(() => expect(dispatchList).toHaveBeenCalled())
    expect(document.querySelector('[data-task-dispatch-paused]')).toBeNull()
  })

  it('says why the dispatcher left a task blocked, under the status, only while blocked', async () => {
    await renderTask({ ...FOLDER, status: 'blocked', statusLabel: null, dispatchNote: 'Ended without reporting' })
    const note = document.querySelector('[data-task-dispatch-note]') as HTMLElement
    expect(note.textContent).toBe('Ended without reporting')
    expect(note.closest('dd')).toBe([...document.querySelectorAll('dt')].find((dt) => dt.textContent === 'Status')!.parentElement!.querySelector('dd'))
    cleanup()
    client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    await renderTask({ ...FOLDER, status: 'open', statusLabel: null, dispatchNote: 'Ended without reporting' })
    expect(document.querySelector('[data-task-dispatch-note]')).toBeNull()
  })

  describe('Start on a Ready task of a folder agent whose queue Cinna works', () => {
    const QUEUE: AgentDispatchState = { agentId: 'folder:m1', mode: 'manual', maxRuns: null, paused: null, running: [], next: null, waiting: null }
    const READY: Partial<TaskDto> = { ...FOLDER, status: 'open', statusLabel: null }
    /** The section once the queue read is in (it remounts from its loading shape). */
    async function startSection(): Promise<HTMLElement> {
      return waitFor(() => {
        const section = screen.getByRole('region', { name: 'Start this task' })
        expect((within(section).getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(false)
        return section
      })
    }

    it('starts through the queue and opens the chat it started', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      runNext.mockResolvedValue({ ok: true, taskId: 't1', chatId: 'c42' })
      await renderTask(READY)
      const section = await startSection()
      expect(screen.queryByRole('combobox', { name: 'Continue with' })).toBeNull()
      await act(async () => { fireEvent.click(within(section).getByRole('button', { name: 'Start' })) })
      expect(runNext).toHaveBeenCalledWith('folder:m1', 't1')
      expect(startTask).not.toHaveBeenCalled()
      expect(useChatStore.getState().activeChatId).toBe('c42')
      expect(useUIStore.getState().activeView).toBe('chat')
    })

    it('opens the Inbox on the approval its file needs', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      runNext.mockResolvedValue({ ok: true, gate: 'g-9' })
      await renderTask(READY)
      const section = await startSection()
      await act(async () => { fireEvent.click(within(section).getByRole('button', { name: 'Start' })) })
      expect(useUIStore.getState().activeView).toBe('inbox')
      expect(useUIStore.getState().revealInboxGateId).toBe('g-9')
    })

    it('shows a refusal beside the button and stays', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      runNext.mockResolvedValue({ ok: false, code: 'slot', message: 'Every task runner slot is busy. Try again when a run finishes.' })
      await renderTask(READY)
      const section = await startSection()
      await act(async () => { fireEvent.click(within(section).getByRole('button', { name: 'Start' })) })
      expect(within(section).getByRole('alert').textContent).toBe('Every task runner slot is busy. Try again when a run finishes.')
      expect(useUIStore.getState().activeView).toBe('task')
    })

    it('warns under Start when the task’s agent already runs a session, and Open goes to it', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      activeSessions.mockResolvedValue({ ok: true, sessions: [{ agentId: 'folder:m1', chatId: 'c-live', title: 'Month end' }] })
      try {
        await renderTask(READY)
        const section = await startSection()
        const notice = await within(section).findByRole('status')
        expect(notice.textContent).toContain('is already running in “Month end”. Make sure this request won’t conflict with it.')
        // Last in the section, below the Start button.
        expect(section.lastElementChild?.hasAttribute('data-agent-active-session')).toBe(true)
        fireEvent.click(within(notice).getByRole('button', { name: 'Open' }))
        expect(useChatStore.getState().activeChatId).toBe('c-live')
        expect(useUIStore.getState().activeView).toBe('chat')
      } finally {
        activeSessions.mockResolvedValue({ ok: true, sessions: [] })
      }
    })

    it('keeps the notice as it stood when the page opened: a run starting or ending elsewhere neither adds nor removes it', async () => {
      // Mutation: render the task page's notice live → the pushes below add
      // and remove it, moving Goal and Details under the cursor.
      dispatchList.mockResolvedValue([QUEUE])
      try {
        await renderTask(READY)
        const section = await startSection()
        await waitFor(() => expect(activeSessions).toHaveBeenCalled())
        await act(async () => {})
        expect(section.querySelector('[data-agent-active-session]')).toBeNull()
        await sessionsChanged([{ agentId: 'folder:m1', chatId: 'c-live', title: 'Month end' }])
        expect(section.querySelector('[data-agent-active-session]')).toBeNull()

        cleanup()
        client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
        await renderTask(READY)
        const reopened = await startSection()
        const notice = await within(reopened).findByRole('status')
        expect(notice.textContent).toContain('“Month end”')
        await sessionsChanged([])
        expect(within(reopened).getByRole('status')).toBe(notice)
        // Open still goes to the chat it named.
        fireEvent.click(within(notice).getByRole('button', { name: 'Open' }))
        expect(useChatStore.getState().activeChatId).toBe('c-live')
      } finally {
        activeSessions.mockResolvedValue({ ok: true, sessions: [] })
      }
    })

    it('says nothing standing beside Start', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      await renderTask(READY)
      const section = await startSection()
      expect(section.textContent).toBe('Start')
    })

    it('keeps the picker when blockers are open, and says which it waits on', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      await renderTask({
        ...READY,
        blockedBy: [
          { id: 't-2', taskId: 't9', title: 'Rotate the keys', status: 'completed', done: true },
          { id: 't-4', taskId: 't7', title: 'Draft the notice', status: 'in_progress', done: false },
          { id: 't-3', taskId: null, title: null, status: null, done: false }
        ]
      })
      const picker = await screen.findByRole('region', { name: 'Continue this task' })
      expect(screen.queryByRole('region', { name: 'Start this task' })).toBeNull()
      const waits = picker.querySelector('[data-task-waits-on]') as HTMLElement
      // The done one is not named; the open one is a link; the missing one is its id.
      expect(waits.textContent).toBe('Waits on Draft the notice, t-3 (not found)')
      fireEvent.click(within(waits).getByRole('button', { name: 'Draft the notice' }))
      expect(useUIStore.getState().activeTaskId).toBe('t7')
    })

    it('keeps the picker for a script-routed task', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      await renderTask({ ...READY, router: 'script' })
      expect(await screen.findByRole('combobox', { name: 'Continue with' })).toBeTruthy()
      await waitFor(() => expect(dispatchList).toHaveBeenCalled())
      expect(screen.queryByRole('region', { name: 'Start this task' })).toBeNull()
    })

    it('falls back to the picker, with the queue’s sentence, when the queue refuses the task as not eligible', async () => {
      dispatchList.mockResolvedValue([QUEUE])
      runNext.mockResolvedValue({ ok: false, code: 'not_eligible', message: 'This task is not ready to run.' })
      await renderTask(READY)
      const section = await startSection()
      await act(async () => { fireEvent.click(within(section).getByRole('button', { name: 'Start' })) })
      const picker = await screen.findByRole('region', { name: 'Continue this task' })
      expect(within(picker).getByRole('status').textContent).toBe('This task is not ready to run.')
      expect(within(picker).getByRole('combobox', { name: 'Continue with' })).toBeTruthy()
      expect(screen.queryByRole('region', { name: 'Start this task' })).toBeNull()
    })

    it('keeps the Continue-with picker for a folder agent with no queue, and for a task that is not Ready', async () => {
      dispatchList.mockResolvedValue([])
      await renderTask(READY)
      expect(await screen.findByRole('combobox', { name: 'Continue with' })).toBeTruthy()
      expect(screen.queryByRole('region', { name: 'Start this task' })).toBeNull()
      cleanup()
      client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
      dispatchList.mockResolvedValue([QUEUE])
      await renderTask({ ...FOLDER, status: 'new', statusLabel: null })
      expect(await screen.findByRole('combobox', { name: 'Continue with' })).toBeTruthy()
      // The page reads the queues (for a pause on this task), but a task that is not Ready never starts through one.
      await waitFor(() => expect(dispatchList).toHaveBeenCalledTimes(2))
      expect(screen.queryByRole('region', { name: 'Start this task' })).toBeNull()
    })
  })

  it('has no File row for a task with no file', async () => {
    await renderTask({ chatId: null })
    expect(document.querySelector('[data-task-file]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reveal' })).toBeNull()
  })

  it('locks the assignee in the edit dialog with the reason', async () => {
    const dialog = await openEdit(FOLDER)
    expect((within(dialog).getByLabelText('Assignee') as HTMLSelectElement).disabled).toBe(true)
    expect(within(dialog).getByText('Fixed while the task lives in its agent’s folder.')).toBeTruthy()
  })

  it('offers the folder board’s droppable columns as statuses, and sends the word with the status', async () => {
    setStatus.mockResolvedValue({ ...BASE, ...FOLDER, status: 'open', statusLabel: 'Up Next' })
    const dialog = await openEdit(FOLDER)
    await waitFor(() => expect(statusOptions(dialog)).toEqual(['Todo', 'Up Next', 'Shipped']))
    expect(folderBoard).toHaveBeenCalledWith('folder:m1')
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'label:Up Next' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit task' })).toBeNull())
    expect(setStatus).toHaveBeenCalledWith('t1', 'open', 'Up Next')
    expect(updateTask).not.toHaveBeenCalled()
  })

  it('falls back to the category moves when the folder board cannot be read', async () => {
    folderBoard.mockRejectedValue(new Error('The task folder could not be read.'))
    const dialog = await openEdit(FOLDER)
    // Unbound: a file keeps no transition table, so Backlog reaches Ready and Done.
    // After the hook's one retry, about a second.
    await waitFor(() => expect(statusOptions(dialog)).toEqual(['Todo', 'Ready', 'Done']), { timeout: 3000 })
  })

  it('offers where the task is only while its board is read, so no choice is swapped under the user', async () => {
    let answer!: (columns: TaskBoardColumn[]) => void
    folderBoard.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const dialog = await openEdit(FOLDER)
    const select = within(dialog).getByLabelText('Status') as HTMLSelectElement
    expect(statusOptions(dialog)).toEqual(['Todo'])
    expect(select.disabled).toBe(true)
    // No lock sentence for a wait that ends on its own.
    expect(within(dialog).queryByText('Nothing to move it to from here.')).toBeNull()
    await act(async () => { answer(COLUMNS) })
    await waitFor(() => expect(statusOptions(dialog)).toEqual(['Todo', 'Up Next', 'Shipped']))
    expect(select.disabled).toBe(false)
  })

  it('says a task file’s agent sets the status a file says is in progress', async () => {
    const dialog = await openEdit({ ...FOLDER, status: 'in_progress', statusLabel: 'Doing' })
    await waitFor(() => expect(within(dialog).getByText('Set in the task file by its agent.')).toBeTruthy())
    expect(within(dialog).queryByText('Set by the run working on it.')).toBeNull()
    expect((within(dialog).getByLabelText('Status') as HTMLSelectElement).disabled).toBe(true)
  })

  it('explains read-only fields behind a tip that opens inside the dialog, with keys as the Fields panel writes them', async () => {
    const dialog = await openEdit({
      ...FOLDER,
      customFields: { meta: 'owner: ann' },
      file: { path: FILE_PATH, readOnlyFields: ['meta'], blockedBy: [] }
    })
    const readOnly = dialog.querySelector('[data-read-only-fields]') as HTMLElement
    expect(within(readOnly).getByText('meta').className).not.toMatch(/font-mono/)
    expect(readOnly.querySelector('[title^="Nested"]')).toBeNull()
    await act(async () => { fireEvent.click(within(readOnly).getByRole('button', { name: 'About read-only fields' })) })
    const tip = await screen.findByRole('dialog', { name: 'About read-only fields' })
    expect(tip.textContent).toBe('Nested or long values in the task file. Edit them in the file.')
    // A click in the tip and Escape are the tip's: the untouched form stays open.
    await act(async () => { fireEvent.mouseDown(tip) })
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }) })
    expect(screen.queryByRole('dialog', { name: 'About read-only fields' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Edit task' })).toBe(dialog)
  })

  it('shows read-only fields apart, never as editable rows, and carries them through a save', async () => {
    updateTask.mockResolvedValue({ ...BASE, ...FOLDER })
    const dialog = await openEdit({
      ...FOLDER,
      customFields: { area: 'billing', meta: 'owner: ann' },
      file: { path: FILE_PATH, readOnlyFields: ['meta'], blockedBy: [] }
    })
    const readOnly = dialog.querySelector('[data-read-only-fields]') as HTMLElement
    expect(within(readOnly).getByText('meta')).toBeTruthy()
    expect(within(readOnly).getByText('owner: ann')).toBeTruthy()
    expect(within(dialog).getAllByLabelText(/^Field \d+ name$/).map((input) => (input as HTMLInputElement).value)).toEqual(['area'])
    // Reusing a read-only name is refused before main is asked.
    fireEvent.click(within(dialog).getByRole('button', { name: /Add field/ }))
    fireEvent.change(within(dialog).getByLabelText('Field 2 name'), { target: { value: 'meta' } })
    fireEvent.change(within(dialog).getByLabelText('Field 2 value'), { target: { value: 'x' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('“meta” is read-only in the task file.')
    expect(updateTask).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove field meta' }))
    fireEvent.change(within(dialog).getByLabelText('Field 1 value'), { target: { value: 'ops' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledWith('t1', { customFields: { meta: 'owner: ann', area: 'ops' } }))
  })

  it('sends no custom fields when only the read-only ones exist and nothing changed', async () => {
    updateTask.mockResolvedValue({ ...BASE, ...FOLDER })
    const dialog = await openEdit({
      ...FOLDER,
      customFields: { meta: 'owner: ann', area: 'billing' },
      file: { path: FILE_PATH, readOnlyFields: ['meta'], blockedBy: [] }
    })
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Renamed' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateTask).toHaveBeenCalledWith('t1', { title: 'Renamed' }))
  })
})

describe('comments', () => {
  function comment(id: string, overrides: Partial<TaskCommentDto> = {}): TaskCommentDto {
    return { id, authorKind: 'agent', authorAgentId: 'gone', authorName: null, body: `Body ${id}.`, createdAt: new Date(), remoteStatus: null, ...overrides }
  }
  async function commentsSection(timeout = 1000): Promise<HTMLElement> {
    return (await screen.findByRole('heading', { name: 'Comments' }, { timeout })).closest('section')!
  }

  it('lists each comment with its author and body, oldest first, and shows nothing when there are none', async () => {
    taskComments.mockResolvedValue([
      { id: 'c1', authorKind: 'agent', authorAgentId: 'a1', authorName: 'Uploader', body: 'Started on the retry.', createdAt: new Date(Date.now() - 60_000), remoteStatus: 'sent' },
      { id: 'c2', authorKind: 'agent', authorAgentId: 'gone', authorName: null, body: 'Line one\nline two', createdAt: new Date(), remoteStatus: null }
    ])
    await renderTask()
    const heading = await screen.findByRole('heading', { name: 'Comments' })
    const section = heading.closest('section')!
    const items = within(section).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Uploader.*Started on the retry\.$/),
      expect.stringMatching(/^Agent.*Line one\nline two$/)
    ])
    expect(taskComments).toHaveBeenCalledWith('t1')
  })

  it('renders the body as markdown, with the agent or person glyph before the author', async () => {
    taskComments.mockResolvedValue([
      comment('c1', { body: 'Found **two** bad rows in `ledger.csv`.' }),
      comment('c2', { authorKind: 'user', authorAgentId: null, body: 'Thanks.' })
    ])
    await renderTask()
    const section = await commentsSection()
    expect(within(section).getByText('two').tagName).toBe('STRONG')
    expect(within(section).getByText('ledger.csv').tagName).toBe('CODE')
    const [agentItem, userItem] = within(section).getAllByRole('listitem')
    expect(agentItem.querySelector('.lucide-bot')).not.toBeNull()
    expect(userItem.querySelector('.lucide-user')).not.toBeNull()
    expect(userItem.textContent).toMatch(/^You/)
  })

  it('keeps the section when the read fails, says so, and reads again on Try again', async () => {
    taskComments.mockRejectedValue(new Error('database is locked'))
    await renderTask()
    // One retry (`useTaskComments`), then the failure is shown.
    const section = await commentsSection(4000)
    expect(within(section).getByRole('alert').textContent).toBe('Could not read the comments.')
    taskComments.mockResolvedValue([comment('c1', { body: 'Back again.' })])
    fireEvent.click(within(section).getByRole('button', { name: 'Try again' }))
    expect(await within(await commentsSection()).findByText('Back again.')).toBeTruthy()
  })

  it('comes last on the page, after the Details panel and the Subtasks list, so a polled comment moves nothing above it', async () => {
    taskComments.mockResolvedValue([comment('c1')])
    await renderTask({ subtaskCount: 2 })
    const section = await commentsSection()
    const details = screen.getByRole('complementary', { name: 'Details' })
    const subtasks = await screen.findByRole('region', { name: 'Subtasks' })
    expect(details.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(subtasks.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the latest five, adds a polled one at the bottom without dropping any, and shows the rest in place', async () => {
    taskComments.mockResolvedValue(Array.from({ length: 7 }, (_, i) => comment(`c${i + 1}`)))
    await renderTask()
    const section = await commentsSection()
    const bodies = (): string[] => within(section).getAllByRole('listitem').map((item) => item.textContent!.match(/Body (c\d+)/)![1])
    expect(bodies()).toEqual(['c3', 'c4', 'c5', 'c6', 'c7'])

    taskComments.mockResolvedValue(Array.from({ length: 8 }, (_, i) => comment(`c${i + 1}`)))
    await act(async () => { await client.refetchQueries({ queryKey: ['task', 't1', 'comments'] }) })
    await waitFor(() => expect(bodies()).toEqual(['c3', 'c4', 'c5', 'c6', 'c7', 'c8']))

    const earlier = within(section).getByRole('button', { name: 'Show earlier comments (2)' })
    fireEvent.click(earlier)
    expect(bodies()).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'])
    expect(within(section).queryByRole('button', { name: /Show earlier/ })).toBeNull()

    // The same control in the same slot, so nothing lands under the pointer.
    const fewer = within(section).getByRole('button', { name: 'Show fewer comments' })
    expect(fewer).toBe(earlier)
    expect(fewer.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(fewer)
    expect(bodies()).toEqual(['c4', 'c5', 'c6', 'c7', 'c8'])
    expect(within(section).getByRole('button', { name: 'Show earlier comments (3)' })).toBe(earlier)
  })

  it('clamps a long body behind Show more', async () => {
    taskComments.mockResolvedValue([comment('c1', { body: Array.from({ length: 20 }, (_, i) => `Line ${i}.`).join('\n\n') }), comment('c2')])
    await renderTask()
    const section = await commentsSection()
    const more = within(section).getByRole('button', { name: 'Show more' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(more.previousElementSibling?.className).toContain('comment-clamp')
    fireEvent.click(more)
    expect(within(section).getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true')
    expect(within(section).getAllByRole('button', { name: /Show (more|less)/ })).toHaveLength(1)
  })

  it('marks a comment that was not copied to the task’s file or connected service', async () => {
    taskComments.mockResolvedValue([comment('c1', { remoteStatus: 'failed' }), comment('c2', { remoteStatus: 'sent' })])
    await renderTask({ file: { path: '/x/.cinna/tasks/a.md', readOnlyFields: [], blockedBy: [] } })
    const section = await commentsSection()
    const mark = within(section).getByRole('img', { name: 'Not copied to the task’s file' })
    expect(mark.getAttribute('title')).toBe('Not copied to the task’s file')
    expect(within(section).getAllByRole('img')).toHaveLength(1)
    cleanup()

    await renderTask({ remote: { adapter: 'fake', id: 'x1', key: null, url: null } })
    expect(within(await commentsSection()).getByRole('img', { name: 'Not copied to the connected service' })).toBeTruthy()
    cleanup()

    // No file and no service: no claim about where it should have gone (§9).
    await renderTask()
    const mark2 = within(await commentsSection()).getByRole('img', { name: 'Not copied' })
    expect(mark2.getAttribute('title')).toBe('Not copied')
  })

  it('draws a comment’s markdown headings at body size, and Goal’s at full size', async () => {
    taskComments.mockResolvedValue([comment('c1', { body: '## Findings\n\nTwo rows.' })])
    await renderTask({ goal: '## Plan\n\nDo it.' })
    const heading = within(await commentsSection()).getByRole('heading', { name: 'Findings' })
    expect(heading.closest('.markdown-body')!.classList.contains('markdown-compact')).toBe(true)
    expect(screen.getByRole('heading', { name: 'Plan' }).closest('.markdown-body')!.classList.contains('markdown-compact')).toBe(false)
  })

  it('opens the author’s agent page when the app lists that agent, and leaves anyone else as plain text', async () => {
    taskComments.mockResolvedValue([comment('c1', { authorAgentId: 'a1', authorName: 'Invoice Checker' }), comment('c2', { authorAgentId: 'gone', authorName: 'Old Agent' })])
    await renderTask({ assignee: { agentId: null, name: 'Someone', kind: 'human' } })
    const section = await commentsSection()
    const link = await within(section).findByRole('button', { name: 'Invoice Checker' })
    expect(within(section).queryByRole('button', { name: 'Old Agent' })).toBeNull()
    expect(within(section).getByText('Old Agent')).toBeTruthy()
    fireEvent.click(link)
    expect(useUIStore.getState().activeView).toBe('external-agent')
  })

  it('has no Comments heading for a task without comments', async () => {
    await renderTask()
    await waitFor(() => expect(taskComments).toHaveBeenCalled())
    expect(screen.queryByRole('heading', { name: 'Comments' })).toBeNull()
  })
})

describe('Add subtask', () => {
  it('shows the Subtasks heading with Add subtask on a task with none', async () => {
    await renderTask()
    const subtasks = await screen.findByRole('region', { name: 'Subtasks' })
    expect(within(subtasks).getByRole('button', { name: 'Add subtask' })).toBeTruthy()
    // Nothing under the heading that could come and go (§1).
    expect(within(subtasks).queryByText(/Loading subtasks|No subtasks/)).toBeNull()
  })

  it.each([
    ['a subtask', { parentTaskId: 'p0' }],
    ['an archived task', { status: 'archived' as const }],
    ['a remote agent’s task', { assignee: { kind: 'remote_agent' as const, agentId: 'r1', name: 'Cloud' } }]
  ])('offers no Add subtask on %s', async (_label, overrides) => {
    await renderTask(overrides)
    expect(screen.queryByRole('button', { name: 'Add subtask' })).toBeNull()
  })

  it('opens New task naming the parent, with its assignee locked, and lands on the subtask it made', async () => {
    createTask.mockResolvedValue({ ...BASE, id: 't-child', title: 'Child', parentTaskId: 't1' })
    await renderTask()
    fireEvent.click(await screen.findByRole('button', { name: 'Add subtask' }))
    const dialog = screen.getByRole('dialog', { name: 'New subtask' })
    // Who it goes to is said under the title, not behind More options.
    const line = dialog.querySelector('[data-subtask-parent]') as HTMLElement
    expect(line.textContent).toBe('Under Check the invoices · assigned to Invoice Checker')
    expect(dialog.textContent).not.toContain('goes to its parent’s assignee')
    fireEvent.click(within(dialog).getByRole('button', { name: 'More options' }))
    expect(dialog.textContent).not.toContain('goes to its parent’s assignee')
    const assignee = within(dialog).getByRole('combobox', { name: 'Assignee' }) as HTMLSelectElement
    expect(assignee.value).toBe('a1')
    expect(assignee.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Title' }), { target: { value: 'Child' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(useUIStore.getState().activeTaskId).toBe('t-child'))
    expect(createTask).toHaveBeenCalledWith({ title: 'Child', assignee: { kind: 'agent', agentId: 'a1' }, parentTaskId: 't1' })
    expect(screen.queryByRole('dialog', { name: 'New subtask' })).toBeNull()
  })

  it('sends an unassigned parent’s subtask as unassigned, and keeps main’s refusal in the dialog', async () => {
    createTask.mockRejectedValue(new Error('A subtask is assigned to its parent’s assignee.'))
    await renderTask({ assignee: { kind: 'model', agentId: null, name: null }, chatId: null })
    fireEvent.click(await screen.findByRole('button', { name: 'Add subtask' }))
    const dialog = screen.getByRole('dialog', { name: 'New subtask' })
    expect((dialog.querySelector('[data-subtask-parent]') as HTMLElement).textContent).toBe('Under Check the invoices · unassigned')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Title' }), { target: { value: 'Child' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    expect(await within(dialog).findByRole('alert')).toBeTruthy()
    expect(within(dialog).getByRole('alert').textContent).toContain('parent’s assignee')
    expect(createTask).toHaveBeenCalledWith({ title: 'Child', assignee: null, parentTaskId: 't1' })
    expect(screen.getByRole('dialog', { name: 'New subtask' })).toBeTruthy()
  })
})

describe('the Chat row in Details', () => {
  afterEach(cleanup)

  function details(): HTMLElement {
    return screen.getByRole('complementary', { name: 'Details' })
  }

  it('names the chat and says Running while a turn is live there', async () => {
    await renderTask({ chat: { id: 'c1', title: 'August invoices', running: true } })
    const box = details()
    expect(within(box).getByText('Chat')).toBeTruthy()
    expect(within(box).queryByText('Session')).toBeNull()
    const link = within(box).getByRole('button', { name: 'August invoices' })
    // Wraps to two lines beside the fixed state slot rather than cutting short.
    // Clamped on an inner span: Chromium does not reliably clamp a button's own box.
    expect(link.className).not.toContain('line-clamp-2')
    expect(link.className).not.toContain('truncate')
    expect(link.querySelector('span.line-clamp-2.break-words')?.textContent).toBe('August invoices')
    expect(box.querySelector('[data-task-session-state]')?.textContent).toBe('Running')
  })

  it('says Idle when nothing is running', async () => {
    await renderTask({ chat: { id: 'c1', title: 'August invoices', running: false } })
    expect(details().querySelector('[data-task-session-state]')?.textContent).toBe('Idle')
  })

  it('calls a chat with a blank title New Chat, as the sidebar does, so the link is never empty', async () => {
    await renderTask({ chat: { id: 'c1', title: '  ', running: false } })
    // The words themselves, not only the tooltip a nameless button would borrow its name from.
    expect(within(details()).getByRole('button', { name: 'New Chat' }).textContent).toBe('New Chat')
  })

  it('is not there for a task without a chat', async () => {
    await renderTask({ chat: null })
    expect(within(details()).queryByText('Chat')).toBeNull()
  })

  it('opens the chat the way the header’s Open the chat does', async () => {
    await renderTask({ chat: { id: 'c1', title: 'August invoices', running: false } })
    await act(async () => { screen.getByRole('button', { name: 'Open the chat' }).click() })
    const viaHeader = { chat: useChatStore.getState().activeChatId, view: useUIStore.getState().activeView }
    cleanup()
    useUIStore.setState({ activeView: 'task', activeTaskId: 't1', activeJobId: null } as never)
    useChatStore.setState({ activeChatId: null } as never)

    await renderTask({ chat: { id: 'c1', title: 'August invoices', running: false } })
    await act(async () => { within(details()).getByRole('button', { name: 'August invoices' }).click() })
    expect({ chat: useChatStore.getState().activeChatId, view: useUIStore.getState().activeView }).toEqual(viaHeader)
    expect(viaHeader).toEqual({ chat: 'c1', view: 'chat' })
  })
})

describe('Details: Started in and Sessions', () => {
  afterEach(cleanup)

  function details(): HTMLElement {
    return screen.getByRole('complementary', { name: 'Details' })
  }

  function session(over: Partial<TaskSessionDto>): TaskSessionDto {
    return { chatId: null, title: null, running: false, state: 'open', role: 'started', firstAt: 1, lastAt: 1, ...over }
  }

  async function renderWith(data: TaskSessionsDto, task: Partial<TaskDto> = {}): Promise<void> {
    taskSessions.mockResolvedValue(data)
    await renderTask(task)
    await waitFor(() => expect(taskSessions).toHaveBeenCalledWith('t1'))
    await act(async () => {})
  }

  it('links the origin chat, and a click opens it as the Chat row does', async () => {
    const origin = session({ chatId: 'c-origin', title: 'Plan the August run', role: 'created' })
    await renderWith({ sessions: [origin], origin, otherProfiles: 0 })
    expect(within(details()).getByText('Started in')).toBeTruthy()
    await act(async () => { within(details()).getByRole('button', { name: 'Plan the August run' }).click() })
    expect(useChatStore.getState().activeChatId).toBe('c-origin')
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('leaves Started in out when the origin is the chat the Chat row already shows', async () => {
    const origin = session({ chatId: 'c1', title: 'August invoices', role: 'created' })
    await renderWith({ sessions: [origin], origin, otherProfiles: 0 },
      { chat: { id: 'c1', title: 'August invoices', running: false } })
    expect(within(details()).queryByText('Started in')).toBeNull()
    expect(within(details()).getByText('Sessions')).toBeTruthy()
    cleanup()
    await renderWith({ sessions: [origin], origin, otherProfiles: 0 },
      { chat: { id: 'c2', title: 'Other', running: false } })
    expect(within(details()).getByText('Started in')).toBeTruthy()
  })

  it('puts Started in and Sessions after every other row, so their arrival moves nothing', async () => {
    const origin = session({ chatId: 'c-origin', title: 'Plan', role: 'created' })
    await renderWith({ sessions: [origin], origin, otherProfiles: 0 })
    const labels = Array.from(details().querySelectorAll('dl dt')).map((dt) => dt.textContent)
    expect(labels.indexOf('Priority')).toBeGreaterThan(-1)
    expect(labels.slice(-2)).toEqual(['Started in', 'Sessions'])
  })

  it.each([
    [session({ state: 'trash', title: 'Old plan' }), 'Old plan (in the Trash)'],
    [session({ state: 'trash', title: null }), 'New Chat (in the Trash)'],
    [session({ state: 'gone' }), 'A deleted chat'],
    [session({ state: 'other_profile' }), 'Another profile']
  ])('says where it started as text when the chat cannot be opened here (%#)', async (origin, text) => {
    await renderWith({ sessions: [origin], origin, otherProfiles: 0 })
    const row = details().querySelector('[data-task-started-in]')
    expect(row?.textContent).toBe(text)
    expect(row?.querySelector('button')).toBeNull()
  })

  it('says Another profile when only another profile has sessions, and leaves the row out when none has', async () => {
    await renderWith({ sessions: [], origin: null, otherProfiles: 2 })
    expect(within(details()).getByText('Started in')).toBeTruthy()
    expect(within(details()).getByText('Another profile')).toBeTruthy()
    cleanup()
    await renderWith({ sessions: [], origin: null, otherProfiles: 0 })
    expect(within(details()).queryByText('Started in')).toBeNull()
    expect(within(details()).queryByText('Sessions')).toBeNull()
  })

  it('lists the sessions under a collapsed disclosure, each with its role and state', async () => {
    const created = session({ chatId: 'c-a', title: 'Planning', role: 'created', firstAt: 1, lastAt: 1 })
    const sessions = [
      session({ chatId: 'c-b', title: 'Doing it', role: 'started', running: true, lastAt: 3 }),
      session({ state: 'gone', role: 'reported', lastAt: 2 }),
      created
    ]
    await renderWith({ sessions, origin: created, otherProfiles: 0 })
    const toggle = within(details()).getByRole('button', { name: '3 chats' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(details()).queryByRole('list', { name: 'Sessions' })).toBeNull()
    await act(async () => { toggle.click() })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const items = within(within(details()).getByRole('list', { name: 'Sessions' })).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Doing itRunningPicked up', 'A deleted chatReported', 'PlanningIdleCreated'
    ])
    // Only an openable session is a link.
    expect(items[1].querySelector('button')).toBeNull()
    await act(async () => { within(items[0]).getByRole('button', { name: 'Doing it' }).click() })
    expect(useChatStore.getState().activeChatId).toBe('c-b')
  })
})

describe('Details: priority and fields', () => {
  const updateTask = vi.fn<(taskId: string, patch: unknown) => Promise<TaskDto>>()
  const openAgentFile = vi.fn(async () => undefined)
  const BRIEF = '/Users/me/projects/app/.cinna/handovers/h-1/brief.md'
  beforeEach(() => {
    updateTask.mockReset()
    openAgentFile.mockClear()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.update =
      (taskId: string, patch: unknown) => updateTask(taskId, patch)
    useFilePreviewStore.setState({ openAgentFile })
  })

  async function pickPriority(word: string): Promise<void> {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Priority: Normal' })) })
    const menu = await screen.findByRole('menu', { name: 'Priority' })
    expect(within(menu).getByRole('menuitemradio', { name: 'Normal' }).getAttribute('aria-checked')).toBe('true')
    expect(within(menu).getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual(['Low', 'Normal', 'High', 'Urgent'])
    await act(async () => { within(menu).getByRole('menuitemradio', { name: word }).click() })
  }

  it('changes the priority from its menu, and keeps the field links the write result lacks', async () => {
    updateTask.mockImplementation(async () => {
      const written = { ...BASE, priority: 'high', customFields: { brief: BRIEF } } as TaskDto
      // The invalidated page read sees the write, and still carries the field's file entry.
      getTask.mockResolvedValue({ ...written, fieldFiles: { brief: { value: BRIEF, agentId: 'folder:owner', path: BRIEF, displayPath: '.cinna/handovers/h-1/brief.md', taskFile: false } } })
      return written
    })
    await renderTask({
      customFields: { brief: BRIEF },
      fieldFiles: { brief: { value: BRIEF, agentId: 'folder:owner', path: BRIEF, displayPath: '.cinna/handovers/h-1/brief.md', taskFile: false } }
    })
    expect(document.querySelector('[data-task-field-link]')).not.toBeNull()
    await pickPriority('High')
    expect(updateTask).toHaveBeenCalledWith('t1', { priority: 'high' })
    await screen.findByRole('button', { name: 'Priority: High' })
    expect(screen.queryByRole('menu', { name: 'Priority' })).toBeNull()
    // `task:update` returns no `fieldFiles`; the page keeps the read's map.
    expect(document.querySelector('[data-task-field-link]')).not.toBeNull()
  })

  it('opens a credentials field through a ref the credential rule recognises', async () => {
    const SECRET = '/Users/me/projects/app/credentials/token.json'
    await renderTask({
      customFields: { secret: SECRET },
      fieldFiles: { secret: { value: SECRET, agentId: 'folder:owner', path: SECRET, displayPath: 'credentials/token.json', taskFile: false } }
    })
    await act(async () => { fireEvent.click(document.querySelector('[data-task-field-link]') as HTMLElement) })
    const ref = (openAgentFile.mock.calls[0] as unknown as [string, AgentFileRef])[1]
    expect(ref).toMatchObject({ displayPath: 'credentials/token.json', inside: true })
    expect(isCredentialFileRef(ref)).toBe(true)
  })

  it('says a refused priority in the one-line slot under the header', async () => {
    updateTask.mockRejectedValue(new Error('Task not found'))
    await renderTask()
    await pickPriority('Urgent')
    const slot = document.querySelector('header')!.nextElementSibling as HTMLElement
    await waitFor(() => expect(slot.textContent).toContain('Task not found'))
    expect(screen.getByRole('button', { name: 'Priority: Normal' })).toBeTruthy()
  })

  it('stacks a long key with a path value, and keeps a short pair on one line with its key whole', async () => {
    await renderTask({ customFields: { handover_file: BRIEF, env: 'prod' } })
    const long = document.querySelector('[data-task-field="handover_file"]') as HTMLElement
    expect(long.hasAttribute('data-stacked')).toBe(true)
    expect(long.querySelector('dt')!.textContent).toBe('handover_file')
    expect(long.querySelector('dt')!.className).not.toMatch(/truncate/)
    // Cut in the middle on one line, the whole value on hover.
    expect(long.querySelector(`[title="${BRIEF}"]`)).not.toBeNull()
    expect(long.querySelector('dd')!.textContent).toBe(BRIEF)
    const short = document.querySelector('[data-task-field="env"]') as HTMLElement
    expect(short.hasAttribute('data-stacked')).toBe(false)
    expect(short.querySelector('dt')!.className).toMatch(/shrink-0/)
    expect(short.querySelector('dt')!.className).not.toMatch(/truncate/)
    expect(short.querySelector('dd')!.textContent).toBe('prod')
  })

  it('opens a field’s file through the agent main named, and leaves a stale entry as text', async () => {
    await renderTask({
      customFields: { brief: BRIEF },
      fieldFiles: { brief: { value: BRIEF, agentId: 'folder:owner', path: BRIEF, displayPath: '.cinna/handovers/h-1/brief.md', taskFile: false } }
    })
    const link = document.querySelector('[data-task-field-link]') as HTMLElement
    expect(link.getAttribute('title')).toBe(BRIEF)
    await act(async () => { fireEvent.click(link) })
    expect(openAgentFile).toHaveBeenCalledWith('folder:owner', expect.objectContaining({ path: BRIEF, kind: 'file' }))

    cleanup()
    client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    await renderTask({
      customFields: { brief: '/Users/me/projects/app/notes.md' },
      fieldFiles: { brief: { value: BRIEF, agentId: 'folder:owner', path: BRIEF, displayPath: '.cinna/handovers/h-1/brief.md', taskFile: false } }
    })
    expect(document.querySelector('[data-task-field-link]')).toBeNull()
    expect(screen.getByText('brief')).toBeTruthy()
  })
})
