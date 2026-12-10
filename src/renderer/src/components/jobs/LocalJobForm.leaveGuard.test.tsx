import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The local job form's leave guard against ways out that set the active chat
 * as well as the view. Each one is a single navigation: while the guard asks,
 * nothing it would change has changed, Keep editing leaves the chat behind the
 * form as it was, and Discard applies all of it.
 */

const createLocal = vi.hoisted(() => ({ mutateAsync: vi.fn(), isPending: false }))
vi.hoisted(() => {
  ;(window as unknown as { api: unknown }).api = {
    app: { setTheme: async () => undefined },
    localSchedules: { preview: async () => ({ nextDueAt: Date.UTC(2027, 0, 4, 8) }) }
  }
})

vi.mock('../../hooks/useJobs', () => ({
  useCreateLocalJob: () => createLocal
}))
vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({
    data: [{ id: 'folder:a', name: 'Ledger', source: 'folder', enabled: true, protocol: 'local-folder' }]
  })
}))
vi.mock('../../hooks/useMcp', () => ({
  useMcpProviders: () => ({ data: [] })
}))
vi.mock('../../hooks/useCapabilities', () => ({
  useCapabilities: () => ({ notesEnabled: true, dashboardsEnabled: true, loaded: true })
}))
vi.mock('../../hooks/useChat', () => ({
  useChatList: () => ({ data: [{ id: 'chat-behind' }] })
}))

const { NewJobPage } = await import('./NewJobPage')
const { useUIStore } = await import('../../stores/ui.store')
const { useChatStore } = await import('../../stores/chat.store')
const { useStartNewChat } = await import('../../hooks/useStartNewChat')
const { startAgentChat } = await import('../../utils/startAgentChat')
const { SidebarTabs } = await import('../layout/SidebarTabs')
const { useOpenTask } = await import('../../hooks/useTasks')

const discardDialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Discard changes?' })
const answer = (name: 'Keep editing' | 'Discard'): void => {
  act(() => {
    fireEvent.click(within(discardDialog()).getByRole('button', { name }))
  })
}

function openDirtyDraft(): void {
  render(<NewJobPage />)
  fireEvent.change(screen.getByPlaceholderText('What does this job do?'), { target: { value: 'Half a thought' } })
}

beforeEach(() => {
  createLocal.mutateAsync.mockReset()
  useUIStore.setState({ activeJobId: 'job-9', activeView: 'job-new', sidebarTab: 'jobs', pendingAgentId: null, activeTaskId: null, activeNoteId: null })
  useChatStore.setState({ activeChatId: 'chat-behind' })
})

describe('New chat over a typed job draft', () => {
  it('asks first and changes nothing, not even the open chat, until Discard', () => {
    const { result } = renderHook(() => useStartNewChat())
    openDirtyDraft()

    act(() => result.current())
    expect(discardDialog()).toBeTruthy()
    expect(useChatStore.getState().activeChatId).toBe('chat-behind')
    expect(useUIStore.getState().activeView).toBe('job-new')
    expect(useUIStore.getState().activeJobId).toBe('job-9')

    answer('Keep editing')
    expect(useChatStore.getState().activeChatId).toBe('chat-behind')
    expect(useUIStore.getState().activeView).toBe('job-new')
    expect((screen.getByPlaceholderText('What does this job do?') as HTMLInputElement).value).toBe('Half a thought')

    act(() => result.current())
    answer('Discard')
    expect(useChatStore.getState().activeChatId).toBeNull()
    expect(useUIStore.getState().activeView).toBe('chat')
    expect(useUIStore.getState().activeJobId).toBeNull()
  })

  it('leaves at once over an untouched draft', () => {
    const { result } = renderHook(() => useStartNewChat())
    render(<NewJobPage />)
    act(() => result.current())
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull()
    expect(useChatStore.getState().activeChatId).toBeNull()
    expect(useUIStore.getState().activeView).toBe('chat')
  })
})

describe('a chat with an agent (shortcut, mention, skill link) over a typed job draft', () => {
  it('holds the cleared chat, the sidebar tab and the pending agent behind the same question', () => {
    openDirtyDraft()

    act(() => startAgentChat(null))
    expect(discardDialog()).toBeTruthy()
    expect(useChatStore.getState().activeChatId).toBe('chat-behind')
    expect(useUIStore.getState().sidebarTab).toBe('jobs')

    answer('Keep editing')
    expect(useChatStore.getState().activeChatId).toBe('chat-behind')
    expect(useUIStore.getState().sidebarTab).toBe('jobs')
    expect(useUIStore.getState().activeView).toBe('job-new')

    act(() => startAgentChat('folder:a'))
    expect(useUIStore.getState().pendingAgentId).toBeNull()
    answer('Discard')
    expect(useUIStore.getState().pendingAgentId).toBe('folder:a')
    expect(useUIStore.getState().sidebarTab).toBe('chats')
    expect(useUIStore.getState().activeView).toBe('chat')
  })
})

describe('a sidebar tab over a typed job draft', () => {
  it('keeps the Jobs tab selected under the form until Discard', () => {
    openDirtyDraft()
    render(<SidebarTabs />)

    act(() => screen.getByRole('button', { name: 'Notes' }).click())
    expect(discardDialog()).toBeTruthy()
    expect(useUIStore.getState().sidebarTab).toBe('jobs')

    answer('Keep editing')
    expect(useUIStore.getState().sidebarTab).toBe('jobs')
    expect(useUIStore.getState().activeView).toBe('job-new')

    act(() => screen.getByRole('button', { name: 'Notes' }).click())
    answer('Discard')
    expect(useUIStore.getState().sidebarTab).toBe('notes')
    expect(useUIStore.getState().activeView).toBe('note-detail')
  })
})

describe('opening a task over a typed job draft', () => {
  it('holds the task with the view', () => {
    const { result } = renderHook(() => useOpenTask())
    openDirtyDraft()

    act(() => result.current('task-1'))
    expect(discardDialog()).toBeTruthy()
    answer('Keep editing')
    expect(useUIStore.getState().activeTaskId).toBeNull()
    expect(useUIStore.getState().activeView).toBe('job-new')

    act(() => result.current('task-1'))
    answer('Discard')
    expect(useUIStore.getState().activeTaskId).toBe('task-1')
    expect(useUIStore.getState().activeView).toBe('task')
  })
})
