import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The Drafts block and the pencil: which chats with an unsent message go where, and when. */

const list = vi.fn()
const removeFile = vi.fn()
;(window as unknown as { api: unknown }).api = {
  app: { setTheme: vi.fn().mockResolvedValue(undefined) },
  run: { cancelChat: vi.fn() },
  files: { remove: removeFile },
  chat: { list, setPinned: vi.fn().mockResolvedValue({ pinnedRank: 2 }), listSummaries: vi.fn().mockImplementation(async () => summaries), onTitleUpdated: () => () => {} }
}
vi.mock('../../hooks/useStartNewChat', () => ({ useStartNewChat: () => () => {} }))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ data: [] }) }))
vi.mock('../../hooks/useChatModes', () => ({ useChatModes: () => ({ data: [] }) }))
vi.mock('../../hooks/useLocalAgents', () => ({
  useLocalAgents: () => ({ data: { roots: [], agents: [] } }),
  useOpenAgentPath: () => ({ mutateAsync: vi.fn() })
}))

const { ChatList } = await import('./ChatList')
const { useUIStore } = await import('../../stores/ui.store')
const { useChatStore } = await import('../../stores/chat.store')
const { useAuthStore } = await import('../../stores/auth.store')
const { composerDraftKey, useComposerDraftStore } = await import('../../stores/composerDraft.store')

const base = Date.now()
const row = (id: string, title: string, ago: number, extra: object = {}) =>
  ({ id, title, agentId: null, modeId: null, pinnedRank: null, sortKey: null, updatedAt: new Date(base - ago * 60_000), createdAt: new Date(), ...extra })
const rows = [
  row('pin', 'Pinned', 0, { pinnedRank: 1 }),
  row('busy', 'Busy', 1, { activeRunId: 'run-1' }),
  row('a', 'Alpha', 2),
  row('b', 'Beta', 3),
  row('vault', 'Vault', 4, { vaultId: 'v-1' })
]
const plain = { with: { kind: 'none', name: '', color: null }, others: [], firstMessageAt: null, lastMessageAt: null, messageCount: 0 }
const summaries = Object.fromEntries(rows.map(({ id }) => [id, { ...plain, with: { kind: 'mode', name: 'Mode', color: null } }]))
summaries.b = plain as never
let client: QueryClient

beforeEach(() => {
  localStorage.clear()
  useUIStore.setState({ chatGroupByAgent: false, chatGroupByDate: false, chatShowActive: true, chatShowDrafts: true, chatGroupCollapsed: {}, revealChatId: null, activeView: 'chat' })
  useChatStore.setState({ activeChatId: null, isStreaming: false })
  useComposerDraftStore.setState({ drafts: {} })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  list.mockReset().mockResolvedValue(rows)
  removeFile.mockReset().mockResolvedValue({ success: true })
})
afterEach(() => client.clear())

const keyOf = (id: string): string => composerDraftKey(useAuthStore.getState().currentUser?.id, `chat:${id}`)
const type = (id: string, text: string): void => act(() => useComposerDraftStore.getState().update(keyOf(id), () => ({ text })))
const open = (id: string | null): void => act(() => useChatStore.setState({ activeChatId: id }))
const rowEl = (id: string): HTMLElement => document.querySelector(`[data-chat-row="${id}"]`) as HTMLElement
const ids = (root: ParentNode | null = document): (string | null)[] =>
  [...(root?.querySelectorAll('[data-chat-row]') ?? [])].map((el) => el.getAttribute('data-chat-row'))
const drafts = () => ids(screen.queryByRole('group', { name: 'Drafts' }) ?? document.createElement('div'))
const pencils = () => [...document.querySelectorAll('[data-chat-draft]')].map((el) => el.closest('[data-chat-row]')!.getAttribute('data-chat-row'))
const pointerOnList = () => fireEvent.mouseMove(rowEl('a').closest('.overflow-y-auto')!)
const pointerOffList = () => fireEvent.mouseMove(document.body)
/** What ChatInput does around a dispatched message. */
const send = (id: string): void => act(() => {
  const store = useComposerDraftStore.getState()
  store.beginSend(keyOf(id))
  store.update(keyOf(id), () => ({ text: '' }))
  store.endSend(keyOf(id))
})
async function poll(next: typeof rows): Promise<void> {
  list.mockResolvedValue(next)
  await act(async () => {
    client.setQueryData(['chats'], next)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
async function shown(): Promise<void> {
  render(<QueryClientProvider client={client}><ChatList /></QueryClientProvider>)
  await waitFor(() => expect(rowEl('a')).toBeTruthy())
  await waitFor(() => expect(client.getQueryData(['chats', 'summaries'])).toBeTruthy())
}

it('moves a chat to Drafts, below Pinned, when the user leaves it — not while they type', async () => {
  await shown()
  open('b')
  type('b', 'half a thought')
  expect(drafts()).toEqual([])
  expect(pencils()).toEqual([])
  open('a')
  expect(drafts()).toEqual(['b'])
  expect(pencils()).toEqual([])
  expect(ids()).toEqual(['busy', 'pin', 'b', 'a', 'vault'])
})

it('leaves pinned and active chats in their blocks, marked with a pencil', async () => {
  await shown()
  type('pin', 'x')
  type('busy', 'x')
  expect(drafts()).toEqual([])
  expect(pencils()).toEqual(['busy', 'pin'])
  // With no Active block, nothing outranks Drafts for a running chat.
  act(() => useUIStore.setState({ chatShowActive: false }))
  expect(drafts()).toEqual(['busy'])
  expect(pencils()).toEqual(['pin'])
})

it('moves a chat at once with the pointer resting on the list, both ways', async () => {
  await shown()
  open('b')
  type('b', 'x')
  pointerOnList()
  fireEvent.click(rowEl('a'))
  expect(drafts()).toEqual(['b'])
  fireEvent.click(rowEl('b'))
  send('b')
  expect(drafts()).toEqual([])
})

it('does not pass a running chat through Drafts on its way to Active', async () => {
  useChatStore.setState({ activeChatId: 'busy' })
  await shown()
  type('busy', 'x')
  pointerOnList()
  fireEvent.click(rowEl('a'))
  expect(drafts()).toEqual([])
  expect(pencils()).toEqual(['busy'])
  pointerOffList()
  expect(ids(screen.getByRole('group', { name: 'Active' }))).toEqual(['busy'])
})

it('keeps a chat opened from the block while it is rewritten, and lets it go once sent or left empty', async () => {
  await shown()
  type('b', 'x')
  fireEvent.click(rowEl('b'))
  type('b', '')
  expect(drafts()).toEqual(['b'])
  type('b', 'rewritten')
  expect(drafts()).toEqual(['b'])
  send('b')
  expect(drafts()).toEqual([])

  type('a', 'x')
  fireEvent.click(rowEl('a'))
  type('a', '')
  expect(drafts()).toEqual(['a'])
  open(null)
  expect(drafts()).toEqual([])
})

it('does not take an emptied composer for a sent one while a run is going', async () => {
  useUIStore.setState({ chatShowActive: false })
  await shown()
  // An earlier message went out; this draft was written since.
  send('busy')
  type('busy', 'x')
  fireEvent.click(rowEl('busy'))
  type('busy', '')
  expect(drafts()).toEqual(['busy'])
})

it('does not move the open chat from Active to Drafts while a follow-up is typed', async () => {
  await shown()
  fireEvent.click(rowEl('busy'))
  type('busy', 'and then')
  await poll(rows.map((r) => ({ ...r, activeRunId: null })) as typeof rows)
  expect(screen.queryByRole('group', { name: 'Active' })).toBeNull()
  expect(drafts()).toEqual([])
  open('a')
  expect(drafts()).toEqual(['busy'])
})

it('moves a drafted chat to Pinned as soon as it is pinned, pencil and all', async () => {
  await shown()
  type('b', 'x')
  pointerOnList()
  list.mockResolvedValue(rows.map((r) => (r.id === 'b' ? { ...r, pinnedRank: 2 } : r)))
  fireEvent.contextMenu(rowEl('b'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }))
  await waitFor(() => expect(drafts()).toEqual([]))
  await waitFor(() => expect(ids(screen.getByRole('group', { name: 'Pinned' }))).toEqual(['b', 'pin']))
  expect(pencils()).toEqual(['b'])
})

it('gives way to pencils when switched off in the menu, and the choice is kept', async () => {
  await shown()
  type('b', 'x')
  expect(drafts()).toEqual(['b'])
  fireEvent.click(screen.getByRole('button', { name: 'Chats list options' }))
  const item = screen.getByRole('menuitemcheckbox', { name: 'Show Drafts group' })
  expect(item.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(item)
  expect(localStorage.getItem('cinna-chat-show-drafts')).toBe('0')
  expect(drafts()).toEqual([])
  expect(pencils()).toEqual(['b'])
  fireEvent.click(item)
  expect(drafts()).toEqual(['b'])
  expect(pencils()).toEqual([])
})

describe('the fade', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
    useUIStore.setState({ extraUIAnimation: true })
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const leaving = () => [...document.querySelectorAll('[data-leaving]')].map((el) => el.getAttribute('data-chat-row'))

  it('keeps a leaving row in place while it fades, then draws the list as it is by then', async () => {
    await shown()
    type('b', 'x')
    expect(leaving()).toEqual(['b'])
    expect(ids()).toEqual(['busy', 'pin', 'a', 'b', 'vault'])
    // Another one goes during the fade: one redraw takes both.
    type('a', 'x')
    expect(leaving()).toEqual(['a', 'b'])
    await waitFor(() => expect(drafts().sort()).toEqual(['a', 'b']))
    expect(leaving()).toEqual([])
    expect(ids()).toHaveLength(5)
  })

  it('reveals a chat at the row it went to, not at the one fading out', async () => {
    useUIStore.setState({ chatGroupByDate: true, chatGroupCollapsed: { today: true } })
    render(<QueryClientProvider client={client}><ChatList /></QueryClientProvider>)
    await waitFor(() => expect(rowEl('pin')).toBeTruthy())
    type('b', 'x')
    await waitFor(() => expect(drafts()).toEqual(['b']))
    fireEvent.click(rowEl('b'))
    send('b')
    expect(leaving()).toEqual(['b'])
    expect(rowEl('b').hasAttribute('data-revealed')).toBe(false)
    await waitFor(() => expect(drafts()).toEqual([]))
    await waitFor(() => expect(rowEl('b')?.hasAttribute('data-revealed')).toBe(true))
  })

  it('moves at once with Extra UI animation off', async () => {
    useUIStore.setState({ extraUIAnimation: false })
    await shown()
    type('b', 'x')
    expect(leaving()).toEqual([])
    expect(drafts()).toEqual(['b'])
  })
})

it('does not count blank text, picks or a message on its way out', async () => {
  await shown()
  type('a', '  \n')
  act(() => useComposerDraftStore.getState().update(keyOf('a'), () => ({ modeSelection: 'none' })))
  type('b', 'going')
  act(() => { useComposerDraftStore.getState().beginSend(keyOf('b')) })
  expect(drafts()).toEqual([])
  // A refused send leaves the message to come back to.
  act(() => useComposerDraftStore.getState().endSend(keyOf('b')))
  expect(drafts()).toEqual(['b'])
})

it('shows the draft in the tooltip, also for a row with nothing else to say, but never a vault chat\'s', async () => {
  await shown()
  type('b', 'check\n\nthe numbers')
  type('vault', 'secret words')
  fireEvent.mouseEnter(rowEl('b'))
  expect(screen.getByRole('tooltip').textContent).toContain('Draftcheck the numbers')
  fireEvent.mouseEnter(rowEl('vault'))
  expect(screen.getByRole('tooltip').textContent).not.toContain('secret')
})

it('discards a draft from the row menu at once, with its uploaded files, and offers it only where there is one', async () => {
  await shown()
  act(() => useComposerDraftStore.getState().update(keyOf('b'), (draft) => ({
    text: 'x', files: { ...draft.files, attachments: [{ id: 'f-1', filename: 'a.txt', size: 1, mimeType: 'text/plain', source: 'local' }] as never }
  })))
  fireEvent.contextMenu(rowEl('a'))
  expect(screen.queryByRole('menuitem', { name: 'Discard draft' })).toBeNull()
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

  pointerOnList()
  fireEvent.contextMenu(rowEl('b'))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Discard draft' }))
  expect(drafts()).toEqual([])
  expect(useComposerDraftStore.getState().drafts[keyOf('b')].text).toBe('')
  expect(removeFile).toHaveBeenCalledWith({ id: 'f-1', source: 'local' })
})
