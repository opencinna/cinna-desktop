import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * **A Cinna account's "no agents" waits for its first remote sync.** The local
 * rows are what the last launch left; the server's arrive when the pass that
 * activation fires without waiting ends. Until then `settled` is false.
 */

const machine = vi.hoisted(() => ({
  agents: [] as unknown[],
  syncedOnce: false,
  onSync: null as null | ((payload: object) => void)
}))

;(window as unknown as { api: unknown }).api = {
  agents: {
    list: async () => machine.agents,
    remoteSyncedOnce: async () => machine.syncedOnce,
    onRemoteSyncComplete: (handler: (payload: object) => void) => {
      machine.onSync = handler
      return () => {}
    },
    onReadinessChanged: () => () => {}
  },
  localAgents: { list: async () => ({ agents: [] }) },
  settings: { getAll: async () => ({}), onChanged: () => () => {} }
}

const { useAgentPresence } = await import('./useAgentPresence')
const { useAuthStore } = await import('../../../stores/auth.store')

function Probe(): React.JSX.Element {
  const p = useAgentPresence()
  return <div data-testid="presence">{p.settled ? (p.none ? 'none' : 'some') : 'unknown'}</div>
}

function mount(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>
  )
}

const text = (): string | null => screen.getByTestId('presence').textContent
const remoteAgent = { id: 'r1', source: 'remote', protocol: 'a2a', driver: 'a2a', enabled: true, capabilities: {} }

beforeEach(() => {
  machine.agents = []
  machine.syncedOnce = false
  machine.onSync = null
})

describe('useAgentPresence', () => {
  it('settles at once for a local profile', async () => {
    useAuthStore.setState({ currentUser: { id: 'local', type: 'local_user' } as never })
    mount()
    await waitFor(() => expect(text()).toBe('none'))
  })

  it('keeps a Cinna account unknown until its first sync ends, then reads the server’s agents', async () => {
    useAuthStore.setState({ currentUser: { id: 'u1', type: 'cinna_user' } as never })
    mount()
    await waitFor(() => expect(machine.onSync).not.toBeNull())
    // Both lists answered with nothing, and still unknown.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(text()).toBe('unknown')
    machine.agents = [remoteAgent]
    await act(async () => machine.onSync?.({}))
    await waitFor(() => expect(text()).toBe('some'))
  })

  it('settles a Cinna account whose sync ended before it mounted, after the agents are read again', async () => {
    useAuthStore.setState({ currentUser: { id: 'u1', type: 'cinna_user' } as never })
    machine.syncedOnce = true
    machine.agents = [remoteAgent]
    mount()
    await waitFor(() => expect(text()).toBe('some'))
  })
})
