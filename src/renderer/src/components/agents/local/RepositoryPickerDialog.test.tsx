import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginRepoNeedDto } from '../../../../../shared/pluginNeeds'
import { useRepositoryPicker } from './RepositoryPickerDialog'

/** The repository picker: the declared owner's first, a search, what went wrong, and the save. */

const all = [
  { fullName: 'acme/site', url: 'https://github.com/acme/site', private: false },
  { fullName: 'acme/specs', url: 'https://github.com/acme/specs', private: true },
  { fullName: 'me/notes', url: 'https://github.com/me/notes', private: false }
]
const listRepos = vi.fn(async (owner: string | null): Promise<unknown> => ({ ok: true, value: { repos: all.filter((r) => owner === null || r.fullName.startsWith(`${owner}/`)), truncated: false } }))
const openAccess = vi.fn(async (_owner: string | null): Promise<unknown> => ({ ok: true, value: null }))
const setRepository = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }))
const need = (over: Partial<PluginRepoNeedDto> = {}): PluginRepoNeedDto => ({
  role: 'specs', declaredUrl: null, url: null, chosen: true, ownerHint: 'acme', owner: null, name: null, access: 'read', description: 'Where the specs live', state: 'needs_choice', ...over
})

function Owner({ target }: { target: PluginRepoNeedDto }): React.JSX.Element {
  const picker = useRepositoryPicker('agent-1')
  return <><button onClick={() => picker.open('erp', target)}>Open</button>{picker.dialog}</>
}
async function open(target = need()): Promise<HTMLElement> {
  render(<QueryClientProvider client={new QueryClient()}><Owner target={target} /></QueryClientProvider>)
  fireEvent.click(screen.getByText('Open'))
  return screen.getByRole('dialog')
}
const names = (): (string | undefined)[] => [...document.querySelectorAll<HTMLElement>('[data-repo]')].map((item) => item.dataset.repo)

beforeEach(() => {
  vi.clearAllMocks()
  window.api = { github: { listRepos, openAccess }, pluginNeeds: { setRepository } } as never
})

describe('RepositoryPickerDialog', () => {
  it('starts with the declared owner’s repositories, with the others a click away, marking the private ones and the chosen one', async () => {
    const dialog = await open(need({ url: 'https://github.com/acme/Specs' }))
    await within(dialog).findByText('acme/specs')
    expect(listRepos).toHaveBeenCalledWith('acme')
    expect(names()).toEqual(['acme/site', 'acme/specs'])
    expect(within(dialog).getByText('Where the specs live')).toBeTruthy()
    const specs = dialog.querySelector<HTMLElement>('[data-repo="acme/specs"]')!
    expect(within(specs).getByText('Private')).toBeTruthy()
    expect(within(specs).getByLabelText('Chosen now')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'All' }))
    await within(dialog).findByText('me/notes')
    expect(listRepos).toHaveBeenCalledWith(null)
  })

  it('searches, in a list of one height', async () => {
    const dialog = await open(need({ ownerHint: null }))
    await within(dialog).findByText('me/notes')
    expect(within(dialog).queryByRole('button', { name: 'All' })).toBeNull()
    const search = within(dialog).getByRole('textbox', { name: 'Search repositories' })
    expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: 'SPEC' } })
    expect(names()).toEqual(['acme/specs'])
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(within(dialog).getByText('No repository matches.')).toBeTruthy()
    expect(dialog.querySelector('[data-repo-list]')!.className).toContain('h-64')
  })

  it('a choice saves and closes', async () => {
    const dialog = await open()
    fireEvent.click(await within(dialog).findByText('acme/site'))
    await waitFor(() => expect(setRepository).toHaveBeenCalledWith('agent-1', 'erp', 'specs', 'https://github.com/acme/site'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('a refused choice keeps it open, with main’s sentence', async () => {
    setRepository.mockResolvedValueOnce({ ok: false, code: 'read_only', message: 'You can only use this agent.' })
    const dialog = await open()
    fireEvent.click(await within(dialog).findByText('acme/site'))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('You can only use this agent.')
    expect(names()).toEqual(['acme/site', 'acme/specs'])
  })

  it('a list that cannot be read says so, and tries again', async () => {
    listRepos.mockResolvedValueOnce({ ok: false, error: 'GitHub could not be reached. Try again.' })
    const dialog = await open()
    expect((await within(dialog).findByRole('alert')).textContent).toBe('GitHub could not be reached. Try again.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByText('acme/specs')).toBeTruthy()
  })

  it('Allow more repositories opens the owner’s page, and the list is read again on focus', async () => {
    const dialog = await open()
    await within(dialog).findByText('acme/specs')
    fireEvent.click(within(dialog).getByRole('button', { name: /Allow more repositories/ }))
    expect(openAccess).toHaveBeenCalledWith('acme')
    const reads = listRepos.mock.calls.length
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(listRepos.mock.calls.length).toBe(reads + 1)
  })
})
