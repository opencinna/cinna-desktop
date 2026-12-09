import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SyncOverview, SyncSessionRow } from '../../../../shared/syncOverview'
import { useLocalDevStore } from '../../stores/localDev.store'
import { useUIStore } from '../../stores/ui.store'
import { resetSyncOverviewForTests } from '../../hooks/useSyncOverview'
import { LocalDevStatusButton } from './LocalDevStatusButton'

function sessionRow(patch: Partial<SyncSessionRow> = {}): SyncSessionRow {
  return {
    identifier: 'sync_1', label: 'Helper', kind: 'cinna', agentId: 'agent-1', state: 'connected', mode: 'background',
    folder: 'helper', server: 'cinna.example.com', lastSyncAt: null, conflictCount: 0, ...patch
  }
}

function overviewWith(sessions: SyncSessionRow[]): SyncOverview {
  return {
    available: true,
    connected: sessions.some((s) => s.state === 'connected'),
    active: sessions.length > 0,
    groups: sessions.length ? [{ key: 'p-ada', profileId: 'p-ada', label: 'Ada · cinna.example.com', active: true, builds: [], sessions }] : []
  }
}

let overview: SyncOverview
let stopSyncSession: ReturnType<typeof vi.fn>
let push: (next: SyncOverview) => void = () => {}

beforeEach(() => {
  overview = overviewWith([])
  stopSyncSession = vi.fn(async () => ({ ok: true }))
  window.api = {
    localDev: {
      getSyncOverview: vi.fn(async () => overview),
      refreshSyncOverview: vi.fn(async () => overview),
      onSyncOverview: (cb: (next: SyncOverview) => void) => { push = cb; return () => {} },
      stopSyncSession
    },
    logger: { log: vi.fn().mockResolvedValue(undefined) }
  } as unknown as typeof window.api
  resetSyncOverviewForTests()
  useLocalDevStore.setState({ state: { phase: 'ready', workspacePath: '/w', cliVersion: '0.9.0', cinnaBinPath: '/b', protocol: 'json' }, subscribed: true })
  useUIStore.setState({ activeView: 'chat' })
})

const dot = (container: HTMLElement): string | null => container.querySelector('[data-dot]')?.getAttribute('data-dot') ?? null

describe('LocalDevStatusButton sync overview', () => {
  it('shows a green dot while a session is connected', async () => {
    overview = overviewWith([sessionRow()])
    const { container } = render(<LocalDevStatusButton />)
    await waitFor(() => expect(dot(container)).toBe('connected'))
    expect(container.querySelector('[data-dot]')?.className).toContain('--color-success')
  })

  it('lets the attention dot win over the green one', async () => {
    overview = overviewWith([sessionRow()])
    useLocalDevStore.setState({ state: { phase: 'attention', reason: 'network', detail: 'offline' } })
    const { container } = render(<LocalDevStatusButton />)
    await screen.findByRole('button', { name: 'Local development needs attention' })
    await act(async () => {})
    expect(dot(container)).toBe('warning')
  })

  it('has a native tooltip only when nothing is listed', async () => {
    const { unmount } = render(<LocalDevStatusButton />)
    expect(screen.getByRole('button', { name: /Local development is ready/ }).getAttribute('title')).toBe('Local development is ready — start building')
    unmount()
    overview = overviewWith([sessionRow()])
    resetSyncOverviewForTests()
    render(<LocalDevStatusButton />)
    const button = screen.getByRole('button', { name: /Local development is ready/ })
    await waitFor(() => expect(button.getAttribute('title')).toBeNull())
    fireEvent.mouseEnter(button)
    const panel = await screen.findByRole('dialog', { name: 'Sync sessions' })
    // The status sentence moved into the popover's first line.
    expect(panel.textContent).toContain('Local development is ready — start building')
    expect(panel.textContent).toContain('Helper')
  })

  it('shows for a local profile while something syncs, and a click pins the popover', async () => {
    useLocalDevStore.setState({ state: { phase: 'idle' } })
    const { unmount } = render(<LocalDevStatusButton />)
    await act(async () => {})
    expect(screen.queryByRole('button')).toBeNull()
    unmount()
    overview = overviewWith([sessionRow()])
    resetSyncOverviewForTests()
    render(<LocalDevStatusButton />)
    const button = await screen.findByRole('button', { name: 'Sync sessions' })
    fireEvent.click(button)
    expect(await screen.findByRole('dialog', { name: 'Sync sessions' })).toBeTruthy()
    expect(useUIStore.getState().activeView).toBe('chat')
  })

  it('shows a refused Stop under its row', async () => {
    overview = overviewWith([sessionRow()])
    stopSyncSession.mockResolvedValue({ ok: false, error: 'pause failed: daemon busy' })
    render(<LocalDevStatusButton />)
    const button = screen.getByRole('button', { name: /Local development is ready/ })
    await waitFor(() => expect(button.getAttribute('title')).toBeNull())
    fireEvent.mouseEnter(button)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop syncing Helper' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Could not stop syncing Helper: pause failed: daemon busy')
    expect(stopSyncSession).toHaveBeenCalledWith('sync_1')
  })

  it('keeps a stopped row in place reading Stopped, and says nothing of a healthy state', async () => {
    overview = overviewWith([sessionRow({ identifier: 'sync_1' }), sessionRow({ identifier: 'sync_2', label: 'Second' })])
    render(<LocalDevStatusButton />)
    const button = screen.getByRole('button', { name: /Local development is ready/ })
    await waitFor(() => expect(button.getAttribute('title')).toBeNull())
    fireEvent.mouseEnter(button)
    const stop = await screen.findByRole('button', { name: 'Stop syncing Helper' })
    expect(screen.queryByText('Connected')).toBeNull()
    // The overview that follows the stop no longer lists it.
    overview = overviewWith([sessionRow({ identifier: 'sync_2', label: 'Second' })])
    stopSyncSession.mockImplementation(async () => {
      act(() => push(overview))
      return { ok: true }
    })
    fireEvent.click(stop)
    expect(await screen.findByText('Stopped')).toBeTruthy()
    expect(screen.getByText('Helper')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop syncing Helper' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop syncing Second' })).toBeTruthy()
  })
})
