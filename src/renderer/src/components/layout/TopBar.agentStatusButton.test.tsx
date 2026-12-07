import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Exercise the real status query and button so local-account availability,
// header placement and opening's cache refresh are checked together.
vi.mock('../../hooks/useStartNewChat', () => ({ useStartNewChat: () => vi.fn() }))
vi.mock('../chat/JobOriginBanner', () => ({ JobOriginBanner: () => null }))
vi.mock('../updater/UpdateStatusButton', () => ({ UpdateStatusButton: () => null }))

;(window as unknown as { api: Record<string, unknown> }).api = {
  app: { setTheme: async () => undefined }
}

const { TopBar } = await import('./TopBar')
const { useAuthStore } = await import('../../stores/auth.store')
const { useUIStore } = await import('../../stores/ui.store')

const list = vi.fn()

function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return createElement(QueryClientProvider, { client }, children)
}

beforeEach(() => {
  useUIStore.setState({ activeView: 'chat', sidebarOpen: true, agentStatusOpen: false, showTasksButton: true })
  list.mockReset().mockResolvedValue({
    success: true,
    remoteError: null,
    items: [{ agentId: 'folder:alpha', name: 'Alpha', severity: 'error' }]
  })
  ;(window as unknown as { api: Record<string, unknown> }).api = {
    app: { setTheme: async () => undefined },
    agentStatus: { list },
    inbox: { list: async () => ({ entries: [], unreadable: [] }) }
  }
})

describe('TopBar — agent status', () => {
  it.each(['local_user', 'cinna_user'] as const)(
    'sits between the Tasks button and Inbox for a %s account',
    async (type) => {
      useAuthStore.setState({
        currentUser: {
          id: 'u1', type, username: 'u', displayName: 'U',
          hasPassword: false, createdAt: new Date()
        }
      } as never)
      render(createElement(TopBar), { wrapper })

      const status = await screen.findByRole('button', { name: 'Agent status — 1 agent · worst: error' })
      expect(status.previousElementSibling).toBe(screen.getByRole('button', { name: 'Tasks' }))
      expect(status.nextElementSibling).toBe(screen.getByRole('button', { name: 'Inbox' }))
      expect(status.querySelector('span')?.className).toContain('bg-[var(--color-severity-error)]')
    }
  )

  it('remains available after collapsing the sidebar and refetches only when opening status', async () => {
    render(createElement(TopBar), { wrapper })
    const status = await screen.findByRole('button', { name: /worst: error/ })
    expect(list).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTitle('Collapse sidebar'))
    expect(useUIStore.getState().sidebarOpen).toBe(false)
    expect(status.previousElementSibling?.previousElementSibling).toBe(screen.getByTitle('Open sidebar'))
    fireEvent.click(status)
    expect(useUIStore.getState().agentStatusOpen).toBe(true)
    expect(status.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))

    fireEvent.click(status)
    expect(useUIStore.getState().agentStatusOpen).toBe(false)
    expect(status.getAttribute('aria-pressed')).toBe('false')
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('still opens status when no agents have reported, without a severity dot', async () => {
    list.mockResolvedValue({ success: true, remoteError: null, items: [] })
    render(createElement(TopBar), { wrapper })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    const status = screen.getByRole('button', { name: 'Agent status' })
    expect(status.querySelector('span')).toBeNull()
    fireEvent.click(status)
    expect(useUIStore.getState().agentStatusOpen).toBe(true)
  })

  it('stops the header wave and future waves with the shared animation setting or reduced motion', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const media = new EventTarget()
    let reduced = false
    vi.stubGlobal('matchMedia', () => ({
      get matches() { return reduced },
      addEventListener: media.addEventListener.bind(media),
      removeEventListener: media.removeEventListener.bind(media)
    }))
    useUIStore.setState({ extraUIAnimation: true })
    const { container, unmount } = render(createElement(TopBar), { wrapper })
    try {
      await act(async () => vi.advanceTimersByTime(13000))
      expect(container.querySelector('[data-header-wave]')).not.toBeNull()
      expect(container.querySelectorAll('.ambient-header-button')).toHaveLength(5)
      act(() => useUIStore.getState().setExtraUIAnimation(false))
      expect(container.querySelector('[data-header-wave]')).toBeNull()
      await act(async () => vi.advanceTimersByTime(60000))
      expect(container.querySelector('[data-header-wave]')).toBeNull()

      act(() => useUIStore.getState().setExtraUIAnimation(true))
      await act(async () => vi.advanceTimersByTime(13000))
      expect(container.querySelector('[data-header-wave]')).not.toBeNull()
      act(() => { reduced = true; media.dispatchEvent(new Event('change')) })
      expect(container.querySelector('[data-header-wave]')).toBeNull()
      await act(async () => vi.advanceTimersByTime(60000))
      expect(container.querySelector('[data-header-wave]')).toBeNull()
    } finally {
      unmount()
      vi.useRealTimers()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })
})

it('leaves muted agents out of the status dot and count', async () => {
  list.mockResolvedValue({
    success: true,
    remoteError: null,
    mutedAgentIds: ['folder:alpha'],
    items: [{ agentId: 'folder:alpha', name: 'Alpha', severity: 'error' }, { agentId: 'folder:beta', name: 'Beta', severity: 'ok' }]
  })
  render(createElement(TopBar), { wrapper })
  const status = await screen.findByRole('button', { name: 'Agent status — 1 agent · worst: ok' })
  expect(status.querySelector('span')?.className).toContain('severity-ok')
})

describe('TopBar — Tasks button', () => {
  it('sits right of the sidebar toggle and left of Agent Status, and opens the Tasks view', async () => {
    render(createElement(TopBar), { wrapper })
    const tasks = screen.getByRole('button', { name: 'Tasks' })
    expect(tasks.previousElementSibling).toBe(screen.getByTitle('Collapse sidebar'))
    expect(tasks.nextElementSibling).toBe(await screen.findByRole('button', { name: /^Agent status/ }))
    expect(tasks.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(tasks)
    expect(useUIStore.getState().activeView).toBe('tasks')
    expect(tasks.getAttribute('aria-pressed')).toBe('true')
  })

  it('is absent while the preference is off, and turning it off leaves the open Tasks view', async () => {
    useUIStore.setState({ activeView: 'tasks' })
    render(createElement(TopBar), { wrapper })
    expect(screen.getByRole('button', { name: 'Tasks' })).toBeTruthy()
    act(() => useUIStore.getState().setShowTasksButton(false))
    expect(screen.queryByRole('button', { name: 'Tasks' })).toBeNull()
    expect(useUIStore.getState().activeView).toBe('chat')
    expect(localStorage.getItem('cinna-show-tasks-button')).toBe('0')
    await screen.findByRole('button', { name: /^Agent status/ })
    expect(screen.getByTitle('Collapse sidebar').nextElementSibling).toBe(screen.getByRole('button', { name: /^Agent status/ }))
  })
})
