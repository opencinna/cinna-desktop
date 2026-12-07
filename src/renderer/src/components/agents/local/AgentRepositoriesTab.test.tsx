import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRepositoryDto } from '../../../../../shared/agentRepositories'
import type { LocalAgentDto } from '../../../../../shared/localAgents'

/** The Repositories tab: the clones main read from the agent's folder, and the two ways out of a row. */

const listRepositories = vi.fn<(agentId: string) => Promise<AgentRepositoryDto[]>>()
const openRepository = vi.fn()
const openExternal = vi.fn()
window.api = { app: { setTheme: async () => undefined }, localAgents: { listRepositories, openRepository }, system: { openExternal } } as never

const { AgentRepositoriesTab } = await import('./AgentRepositoriesTab')

const repository = (repo: string, folder: string, branch: string | null = 'main'): AgentRepositoryDto => ({
  repo, branch, relPath: `app-data/repos/${folder}`, url: `https://github.com/${repo}`
})
const AGENT = { id: 'folder:alpha', kind: 'kit' } as LocalAgentDto
const EMPTY = 'No repositories yet. Ask the agent to connect to one.'

function renderTab(client = new QueryClient()): ReturnType<typeof render> {
  return render(createElement(QueryClientProvider, { client }, createElement(AgentRepositoriesTab, { agent: AGENT })))
}
const row = (folder: string): HTMLElement => document.querySelector<HTMLElement>(`[data-repository-row="app-data/repos/${folder}"]`)!

beforeEach(() => {
  vi.resetAllMocks()
  openRepository.mockResolvedValue({ success: true })
  openExternal.mockResolvedValue({ success: true })
})

describe('AgentRepositoriesTab', () => {
  it('lists each clone with its branch; two of one repository are two rows told apart by folder', async () => {
    listRepositories.mockResolvedValue([repository('acme/api', 'acme__api', 'fix/a/b'), repository('acme/web', 'one'), repository('acme/web', 'two', null)])
    renderTab()
    expect(await screen.findAllByRole('listitem')).toHaveLength(3)
    expect(within(row('acme__api')).getByText('fix/a/b')).toBeTruthy()
    expect(within(row('two')).getByText('No branch')).toBeTruthy()
    expect(within(row('one')).getByText('acme/web').title).toContain('app-data/repos/one')
    expect(within(row('two')).getByText('acme/web').title).toContain('app-data/repos/two')
    expect(screen.queryByText(EMPTY)).toBeNull()
  })

  it('says how to add one only once the folder was read and holds none', async () => {
    let answer: (list: AgentRepositoryDto[]) => void = () => {}
    listRepositories.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderTab()
    expect(screen.getByText('Repositories')).toBeTruthy()
    expect(screen.queryByText(EMPTY)).toBeNull()
    await act(async () => answer([]))
    expect(await screen.findByText(EMPTY)).toBeTruthy()
  })

  it('shows a read error in plain words instead of the empty text, also after an empty read', async () => {
    const client = new QueryClient()
    client.setQueryData(['agent-repositories', 'folder:alpha'], [])
    listRepositories.mockRejectedValue(new Error("Error invoking remote method 'local-agent:list-repositories': LocalAgentError: Could not read app-data/repos in the agent’s folder (EACCES)."))
    renderTab(client)
    expect((await screen.findByRole('alert')).textContent).toBe('Could not read app-data/repos in the agent’s folder (EACCES).')
    expect(screen.queryByText(EMPTY)).toBeNull()
    expect(listRepositories).toHaveBeenCalledTimes(1)
  })

  it('opens the clone’s folder and its GitHub page', async () => {
    listRepositories.mockResolvedValue([repository('acme/web', 'one')])
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder app-data/repos/one' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open acme/web on GitHub' }))
    await act(async () => {})
    expect(openRepository).toHaveBeenCalledWith('folder:alpha', 'app-data/repos/one')
    expect(openExternal).toHaveBeenCalledWith('https://github.com/acme/web')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows a failed action in its own card, until the next action there', async () => {
    listRepositories.mockResolvedValue([repository('acme/api', 'one'), repository('acme/web', 'two')])
    openRepository.mockRejectedValueOnce(new Error("Error invoking remote method 'local-agent:open-repository': LocalAgentError: This folder is no longer there."))
    openExternal.mockResolvedValueOnce({ success: false, error: 'open_failed' })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder app-data/repos/one' }))
    expect((await within(row('one')).findByRole('alert')).textContent).toBe('This folder is no longer there.')
    fireEvent.click(screen.getByRole('button', { name: 'Open acme/web on GitHub' }))
    expect((await within(row('two')).findByRole('alert')).textContent).toBe('Your system could not open that link.')
    fireEvent.click(screen.getByRole('button', { name: 'Open acme/api on GitHub' }))
    await act(async () => {})
    expect(within(row('one')).queryByRole('alert')).toBeNull()
    expect(within(row('two')).getByRole('alert')).toBeTruthy()
  })

  it('shows the folder name only where two clones share a repository, in any case', async () => {
    listRepositories.mockResolvedValue([repository('acme/api', 'solo'), repository('acme/web', 'one'), repository('Acme/Web', 'two')])
    renderTab()
    await screen.findAllByRole('listitem')
    expect(within(row('one')).getByText('one', { selector: 'code' })).toBeTruthy()
    expect(within(row('two')).getByText('two', { selector: 'code' })).toBeTruthy()
    expect(row('solo').querySelector('code')).toBeNull()
  })

  it('keeps a failed action’s message while it is tried again, and clears it on success', async () => {
    listRepositories.mockResolvedValue([repository('acme/web', 'one')])
    openRepository.mockRejectedValueOnce(new Error('LocalAgentError: This folder is no longer there.'))
    renderTab()
    const button = await screen.findByRole('button', { name: 'Open folder app-data/repos/one' })
    fireEvent.click(button)
    await within(row('one')).findByRole('alert')
    let release: (v: unknown) => void = () => {}
    openRepository.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    fireEvent.click(button)
    await act(async () => {})
    expect(within(row('one')).getByRole('alert').textContent).toBe('This folder is no longer there.')
    await act(async () => release({ success: true }))
    expect(within(row('one')).queryByRole('alert')).toBeNull()
  })

  it('keeps the read error shown while the next read runs, until one succeeds', async () => {
    listRepositories.mockRejectedValueOnce(new Error('LocalAgentError: Could not read app-data/repos in the agent’s folder (EACCES).'))
    renderTab()
    await screen.findByRole('alert')
    let answer: (list: AgentRepositoryDto[]) => void = () => {}
    listRepositories.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    act(() => { window.dispatchEvent(new Event('focus')) })
    await act(async () => {})
    expect(screen.getByRole('alert').textContent).toContain('Could not read')
    await act(async () => answer([]))
    expect(await screen.findByText(EMPTY)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reads the folder again on opening the tab and on window focus', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 5000, refetchOnWindowFocus: false } } })
    listRepositories.mockResolvedValue([])
    const first = renderTab(client)
    await screen.findByText(EMPTY)
    first.unmount()
    listRepositories.mockResolvedValue([repository('acme/web', 'one')])
    renderTab(client)
    expect(await screen.findByText('acme/web')).toBeTruthy()
    listRepositories.mockResolvedValue([repository('acme/api', 'two')])
    // Not `visibilitychange`: coming back from another app does not fire it (`useClaudeAuth.test.tsx`).
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(await screen.findByText('acme/api')).toBeTruthy()
  })
})
