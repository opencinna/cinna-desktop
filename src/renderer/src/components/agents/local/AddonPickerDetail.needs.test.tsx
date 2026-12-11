import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentDirectoryEntry } from '../../../../../shared/addons/directory'
import type { RepoPreviewInput } from '../../../../../shared/pluginNeeds'
import { AddonPickerDetail } from './AddonPickerDetail'

/** "What it needs" of a plugin that declares connectors and repositories, before and after Add. */

const preview = vi.fn(async (_repos: RepoPreviewInput[]): Promise<unknown> => ({ ok: true, value: [{ state: 'needs_access' }] }))
const list = vi.fn(async (_agentId: string): Promise<unknown> => ({ ok: true, value: [] }))
const requires = {
  credentials: [],
  mcp: [
    { server: 'tracker', description: 'Reads the issues', transport: 'http', url: 'https://mcp.tracker.example/mcp', auth: 'oauth' },
    { server: 'local', description: null, transport: 'stdio', url: null, auth: 'none' }
  ],
  repositories: [
    { role: 'shop', url: 'https://github.com/acme/shop', owner: null, access: 'write', description: 'The code' },
    { role: 'specs', url: null, owner: 'acme', access: 'read', description: null }
  ]
}
const entry = (over: Record<string, unknown> = {}): AgentDirectoryEntry => ({
  ref: { source: 'core-marketplace-plugin', id: 'E-1' }, kind: 'plugin', name: 'erp', title: 'ERP', summary: null, description: null, publisher: null, version: null,
  origin: { label: 'Acme', homepage: null, repositoryUrl: null }, runsCode: false, status: 'ready', unsupportedReason: null, install: null, requires,
  components: { skills: [], mcpServers: [{ name: 'tracker', transport: 'http', auth: 'oauth', env: [], runtime: null }], commands: [], agents: [], hooks: null, lspServers: [] }, ...over
}) as unknown as AgentDirectoryEntry
function show(state: 'addable' | 'added', over: Record<string, unknown> = {}): void {
  const noop = (): void => {}
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AddonPickerDetail entry={entry(over)} agentId="agent-1" agentName="Alpha" agentKit state={state} reason={null} flow={{ phase: 'idle' }}
        onBack={noop} onAdd={noop} onRemove={noop} onSetupDone={noop} onSetupLater={noop} onStepDirty={noop} onClose={noop} />
    </QueryClientProvider>
  )
}
const repository = (role: string): HTMLElement => document.querySelector<HTMLElement>(`[data-repository-need="${role}"]`)!
const connector = (name: string): HTMLElement => document.querySelector<HTMLElement>(`[data-mcp-need="${name}"]`)!

beforeEach(() => {
  vi.clearAllMocks()
  window.api = { pluginNeeds: { preview, list }, serviceCredentials: { list: vi.fn(), onChanged: () => () => {} } } as never
})

describe('What it needs: connectors and repositories', () => {
  it('before Add: where each connects, never a sign-in, and where the fixed repository stands once known', async () => {
    let answer: (value: unknown) => void = () => {}
    preview.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    show('addable')
    expect(connector('tracker').textContent).toContain('Connects to mcp.tracker.example')
    expect(connector('tracker').textContent).toContain('Reads the issues')
    expect(connector('local').textContent).toContain('Runs on this computer')
    expect(screen.queryByText(/sign in to tracker/i)).toBeNull()
    expect(repository('shop').textContent).toBe('shopacme/shop · writeThe code')
    expect(repository('specs').textContent).toBe('specsYou choose it after Add · read')
    expect(preview).toHaveBeenCalledWith([{ url: 'https://github.com/acme/shop', access: 'write' }])
    answer({ ok: true, value: [{ state: 'needs_access' }] })
    expect(await within(repository('shop')).findByText('Needs access on GitHub')).toBeTruthy()
    expect(list).not.toHaveBeenCalled()
  })

  it('a state that could not be read says nothing', async () => {
    preview.mockResolvedValueOnce({ ok: true, value: [{ state: 'unknown' }] })
    show('addable')
    await waitFor(() => expect(preview).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(repository('shop').textContent).toBe('shopacme/shop · writeThe code')
  })

  it('once added: where each stands for the agent', async () => {
    const at = { declaredUrl: null, ownerHint: null, access: 'read', description: null }
    list.mockResolvedValue({ ok: true, value: [{ plugin: 'erp', entryUuid: 'e-1', canChoose: true,
      mcp: [{ server: 'tracker', description: null, state: 'needs_sign_in', step: 'oauth' }, { server: 'local', description: null, state: 'ready' }],
      repositories: [{ ...at, role: 'shop', url: 'https://github.com/acme/shop', chosen: false, owner: 'acme', name: 'shop', state: 'ready' }, { ...at, role: 'specs', url: 'https://github.com/acme/specs', chosen: true, owner: 'acme', name: 'specs', state: 'ready' }] }] })
    show('added')
    expect(await within(connector('tracker')).findByText('Not set up yet')).toBeTruthy()
    expect(within(connector('local')).getByLabelText('Ready')).toBeTruthy()
    expect(within(repository('shop')).getByLabelText('Ready')).toBeTruthy()
    expect(repository('specs').textContent).toContain('acme/specs')
    expect(preview).not.toHaveBeenCalled()
  })

  it('a plugin that declares neither has neither, and asks nothing', () => {
    show('addable', { requires: { credentials: [] } })
    expect(document.querySelector('[data-repository-need], [data-mcp-need]')).toBeNull()
    expect(screen.getByText('You to sign in to tracker')).toBeTruthy()
    expect(preview).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
  })
})
