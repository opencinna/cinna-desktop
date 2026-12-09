import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SyncedAgentRow, SyncedAgentsResult } from '../../../../shared/syncOverview'
import { resetSyncOverviewForTests } from '../../hooks/useSyncOverview'
import { SyncedAgentsSection } from './SyncedAgentsSection'

function agent(patch: Partial<SyncedAgentRow> = {}): SyncedAgentRow {
  return {
    agentId: 'agent-1', name: 'Helper', workspacePath: '/w/agents/helper', state: 'paused', detail: null,
    lastSyncAt: null, heldBack: [], sizes: null, ...patch
  }
}

let release: (value: SyncedAgentsResult) => void
let syncedAgents: ReturnType<typeof vi.fn>
let freeSyncedAgentSpace: ReturnType<typeof vi.fn>
let removeSyncedAgentCopy: ReturnType<typeof vi.fn>

function show() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SyncedAgentsSection profileId="p-ada" workspacePath="/w" />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  release = () => {}
  syncedAgents = vi.fn(async (sizes: boolean) => sizes
    ? new Promise<SyncedAgentsResult>((resolve) => { release = resolve })
    : { supported: true, agents: [agent()] })
  freeSyncedAgentSpace = vi.fn(async () => ({ ok: true, freedBytes: 12 * 1024 ** 2, kept: [] }))
  removeSyncedAgentCopy = vi.fn(async () => ({ ok: true, kept: [] }))
  window.api = {
    localDev: {
      syncedAgents, freeSyncedAgentSpace, removeSyncedAgentCopy,
      openSyncedAgentFolder: vi.fn(async () => ({ ok: true })),
      stopSyncSession: vi.fn(async () => ({ ok: true })),
      getSyncOverview: vi.fn(async () => ({ available: true, connected: false, active: false, groups: [] })),
      refreshSyncOverview: vi.fn(),
      onSyncOverview: () => () => {}
    }
  } as unknown as typeof window.api
  resetSyncOverviewForTests()
})

describe('Synced agents', () => {
  it('lists the agents first, then fills in the sizes', async () => {
    show()
    const list = await screen.findByRole('list', { name: 'Synced agents' })
    expect(within(list).getByText('Helper')).toBeTruthy()
    expect(within(list).getByText('Paused, resumes on next use')).toBeTruthy()
    expect(within(list).getByText('Measuring…')).toBeTruthy()
    release({ supported: true, agents: [agent({ sizes: { workspace: 20 * 1024 ** 2, reclaimable: 5 * 1024 ** 2 } })] })
    expect(await within(list).findByText('20 MB on disk · 5 MB can be freed')).toBeTruthy()
    expect(syncedAgents).toHaveBeenNthCalledWith(1, false)
    expect(syncedAgents).toHaveBeenNthCalledWith(2, true)
  })

  it('asks before freeing space and says what was freed', async () => {
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Helper' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Free up space' }))
    expect(freeSyncedAgentSpace).not.toHaveBeenCalled()
    expect(screen.getByText('Free up space for Helper?')).toBeTruthy()
    expect(screen.getByText(/The cloud agent is not touched/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Free up space' }))
    expect((await screen.findByRole('status')).textContent).toBe('Freed 12 MB.')
    expect(freeSyncedAgentSpace).toHaveBeenCalledWith('agent-1')
  })

  it('explains unsynced changes on a refused removal, with no way to force it', async () => {
    removeSyncedAgentCopy.mockResolvedValue({ ok: false, code: 'unsynced_changes', error: 'x', files: ['a.txt', 'b.txt', 'c.txt', 'd.txt'], fileCount: 4 })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Helper' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove local copy' }))
    expect(removeSyncedAgentCopy).not.toHaveBeenCalled()
    expect(screen.getByText('Remove the local copy of Helper?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Nothing was removed: 4 files here are not in the cloud copy yet (a.txt, b.txt, c.txt…). Push them (cinna sync push) or resolve the conflicts, then try again.')
    expect(screen.queryByRole('button', { name: /force/i })).toBeNull()
    // The confirm's buttons stay where they were, disabled, so no other control lands under the pointer.
    expect((screen.getByRole('button', { name: 'Remove' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Open the folder of Helper' })).toBeNull()
    // After the hold the row's own controls are back.
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Helper' }, { timeout: 6000 }))
    expect(screen.queryByRole('menuitem', { name: /force/i })).toBeNull()
    expect(removeSyncedAgentCopy).toHaveBeenCalledTimes(1)
  }, 12000)

  it('says kept files in the singular and plural', async () => {
    freeSyncedAgentSpace.mockResolvedValue({ ok: true, freedBytes: 1024, kept: ['a'] })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Helper' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Free up space' }))
    fireEvent.click(screen.getByRole('button', { name: 'Free up space' }))
    expect((await screen.findByRole('status')).textContent).toBe('Freed 1 KB. Kept 1 file that exists only here.')
  })

  it('shows a failed read as data, with Retry', async () => {
    syncedAgents.mockResolvedValue({ supported: true, agents: null, error: 'No account workspace here.' })
    show()
    expect((await screen.findByRole('alert')).textContent).toContain('No account workspace here.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('is hidden entirely when the CLI cannot list synced agents', async () => {
    syncedAgents.mockResolvedValue({ supported: false })
    const { container } = show()
    await waitFor(() => expect(syncedAgents).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(container.textContent).toBe('')
    expect(screen.queryByText('Synced agents')).toBeNull()
  })
})
