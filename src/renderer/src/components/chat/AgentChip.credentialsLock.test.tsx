import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialsLockStatusDto } from '../../../../shared/credentialsLock'
import { credentialsLockKey } from '../../hooks/useCredentialsLock'

/**
 * A folder agent's chip menu while its credentials are unlocked (Credentials
 * Lock): **Lock Credentials Now**, read like its Title Case siblings; absent
 * while locked or with the lock off.
 */

const folders = vi.hoisted(() => ({ agents: [] as unknown[] }))
vi.mock('../../hooks/useLocalAgents', () => ({
  useLocalAgents: () => ({ data: { agents: folders.agents, errors: [] } }),
  useOpenAgentPath: () => ({ mutateAsync: vi.fn() }),
  useOpenAgentUploads: () => ({ mutateAsync: vi.fn() }),
  LOCAL_AGENTS_KEY: ['local-agents'],
  localAgentKey: (id: string) => ['local-agent', id]
}))

const lockNow = vi.fn(async (_agentId: string): Promise<unknown> => ({ ok: true }))
const { AgentChip } = await import('./AgentChip')

const status = (over: Partial<CredentialsLockStatusDto>): CredentialsLockStatusDto => ({
  enabled: true, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false, sealedBy: null, ...over
})

function openMenu(lock: CredentialsLockStatusDto): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  client.setQueryData(credentialsLockKey('folder:a'), lock)
  render(
    <QueryClientProvider client={client}>
      <AgentChip name="Alpha" label="Alpha" colors={{ border: 'red', bg: 'blue' }} menu={{ agent: { id: 'folder:a', name: 'Alpha', source: 'folder' } }} />
    </QueryClientProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
}

beforeEach(() => {
  lockNow.mockClear()
  folders.agents = [{ id: 'folder:a', name: 'Alpha' }]
  Object.assign(window, { api: { credentialsLock: { lockNow, status: vi.fn(async () => status({})), onChanged: () => () => {} } } })
})

describe('agent chip menu — Credentials Lock', () => {
  it('offers Lock Credentials Now while unlocked, and locks', async () => {
    openMenu(status({ state: 'unlocked', until: Date.now() + 60_000 }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Lock Credentials Now' }))
    await waitFor(() => expect(lockNow).toHaveBeenCalledWith('folder:a'))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })

  it('offers nothing while locked, or with the lock off', () => {
    openMenu(status({}))
    expect(screen.queryByRole('menuitem', { name: 'Lock Credentials Now' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Open Agent Folder' })).toBeTruthy()
  })

  it('offers nothing for an agent with the lock off', () => {
    openMenu(status({ enabled: false, state: 'unlocked' }))
    expect(screen.queryByRole('menuitem', { name: 'Lock Credentials Now' })).toBeNull()
  })
})
