import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TRUSTED_SOURCES_TEXT, TrustedSourcesSection } from './TrustedSourcesSection'
import type { CapabilityTrustedSourceDto } from '../../../../shared/capabilityDiscovery'

const trustedSources = vi.fn()
const revokeTrustedSource = vi.fn()

const SOURCES: CapabilityTrustedSourceDto[] = [
  { id: 't1', scope: 'user', agentId: null, localAgentId: null, agentName: null, sourceId: 's1', sourceName: 'Team marketplace', createdAt: 1 },
  { id: 't2', scope: 'agent', agentId: 'folder:a', localAgentId: null, agentName: 'Orders helper', sourceId: 's2', sourceName: 'Finance marketplace', createdAt: 2 }
]

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><TrustedSourcesSection /></QueryClientProvider>)
}

beforeEach(() => {
  trustedSources.mockReset().mockResolvedValue(SOURCES)
  revokeTrustedSource.mockReset().mockResolvedValue({ ok: true })
  window.api = { capabilities: { trustedSources, revokeTrustedSource } } as never
})

describe('Auto-install sources', () => {
  it('lists each source with its scope, newest first', async () => {
    const { container } = mount()
    expect(screen.getByRole('heading', { name: 'Auto-install sources' })).toBeTruthy()
    await screen.findByText('Team marketplace')
    const rows = [...container.querySelectorAll('[data-trusted-source]')].map((row) => row.textContent)
    expect(rows).toEqual(['Finance marketplaceOrders helper only', 'Team marketplaceAll my agents'])
  })

  it('stops auto-installing from one source and reads the list again', async () => {
    mount()
    const revoke = await screen.findByRole('button', { name: 'Stop auto-installing from Team marketplace (All my agents)' })
    trustedSources.mockResolvedValue([SOURCES[1]])
    fireEvent.click(revoke)
    expect(revokeTrustedSource).toHaveBeenCalledWith('t1')
    await waitFor(() => expect(screen.queryByText('Team marketplace')).toBeNull())
    expect(screen.getByText('Finance marketplace')).toBeTruthy()
  })

  it('says a refused revoke in that row and keeps it', async () => {
    revokeTrustedSource.mockResolvedValue({ ok: false, code: 'busy', message: 'Could not save.' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop auto-installing from Team marketplace (All my agents)' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save.')
    expect(screen.getByText('Team marketplace')).toBeTruthy()
  })

  it('names a desktop agent scope by its name, else by the start of its manifest id with the whole id in the tooltip', async () => {
    trustedSources.mockResolvedValue([
      { id: 't3', scope: 'local_agent', agentId: null, localAgentId: '0f3a9c2e-1111-2222-3333-444455556666', agentName: 'Orders helper', sourceId: 's3', sourceName: 'Ops marketplace', createdAt: 4 },
      { id: 't4', scope: 'local_agent', agentId: null, localAgentId: '7b1d00aa-1111-2222-3333-444455556666', agentName: null, sourceId: 's4', sourceName: 'Data marketplace', createdAt: 3 }
    ])
    const { container } = mount()
    await screen.findByText('Ops marketplace')
    const rows = [...container.querySelectorAll('[data-trusted-source]')].map((row) => row.textContent)
    expect(rows).toEqual(['Ops marketplaceOrders helper only', 'Data marketplaceA desktop agent 7b1d00aa'])
    const unnamed = container.querySelector('[data-trusted-source="t4"] code')!.parentElement!
    expect(container.querySelector('[data-trusted-source="t4"] code')!.textContent).toBe('7b1d00aa')
    expect(unnamed.getAttribute('title')).toContain('7b1d00aa-1111-2222-3333-444455556666')
    expect(screen.getByRole('button', { name: 'Stop auto-installing from Data marketplace (A desktop agent 7b1d00aa)' })).toBeTruthy()
  })

  it('says how a source gets here when there is none', async () => {
    trustedSources.mockResolvedValue([])
    mount()
    expect(await screen.findByText(TRUSTED_SOURCES_TEXT.empty)).toBeTruthy()
    expect(TRUSTED_SOURCES_TEXT.empty).toBe('No auto-install sources.')
  })
})
