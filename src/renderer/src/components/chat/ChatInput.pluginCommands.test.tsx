import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliCommand } from '../../../../shared/cliCommands'

/**
 * A folder agent's plugin commands in the composer's `/` list: grouped under
 * their plugin after the agent's own `/run:` commands, Enter inserts the
 * command with a space for its arguments, and → opens the command's form,
 * whose Send goes out on the composer's own send path.
 */

const runStart = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ ok: true })))

const COMMANDS: CliCommand[] = [
  { slug: 'check', name: 'check', description: 'Check invoices.', command: '/run:check' },
  {
    slug: 'notion:search', name: 'search', description: 'Search the workspace.', command: '/notion:search',
    plugin: { name: 'notion', title: 'Notion', argumentHint: 'query terms', args: [] }
  },
  {
    slug: 'notion:tasks:build', name: 'tasks:build', description: 'Build a task from a Notion page URL', command: '/notion:tasks:build',
    plugin: { name: 'notion', title: 'Notion', argumentHint: null, args: ['task_url'] }
  },
  {
    slug: 'notion:sync', name: 'sync', description: 'Sync the workspace.', command: '/notion:sync',
    plugin: { name: 'notion', title: 'Notion', argumentHint: null, args: [] }
  }
]

function namespace(methods: Record<string, unknown>): unknown {
  return new Proxy(methods, {
    get: (target, method: string) =>
      method in target ? target[method] : method.startsWith('on') ? () => () => undefined : async () => []
  })
}
const agentList = [{
  id: 'agent-1', name: 'Connector tester', description: null, protocol: 'local-folder', cardUrl: null,
  endpointUrl: null, protocolInterfaceUrl: null, protocolInterfaceVersion: null, hasAccessToken: false,
  cardData: null, skills: null, enabled: true, source: 'local', remoteTargetType: null, remoteTargetId: null,
  remoteMetadata: null, localPath: null, localRootId: null, driver: 'acp',
  capabilities: { attachments: 'none', commands: 'catalog', auth: 'none' }, readiness: null, createdAt: new Date('2026-01-01T00:00:00Z')
}]
const chatDetail = { id: 'chat-1', agentId: 'agent-1', router: 'direct', modeId: null, providerId: null, modelId: null, messages: [] }
;(window as unknown as { api: unknown }).api = new Proxy({}, {
  get(_t, ns: string) {
    if (ns === 'agents') return namespace({ list: async () => agentList, checkReadiness: async () => null, listCliCommands: async () => ({ commands: COMMANDS }) })
    if (ns === 'chat') return namespace({ get: async () => chatDetail })
    if (ns === 'run') return namespace({ start: runStart })
    if (ns === 'localAgents') return namespace({ list: async () => ({ agents: [], errors: [] }) })
    if (ns === 'engine') return namespace({ defaultRuntime: async () => ({ engine: 'opencode' }) })
    if (ns === 'sessionTelemetry') return namespace({ get: async () => ({ ok: true, telemetry: null }) })
    return namespace({})
  }
})
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const { ChatInput } = await import('./ChatInput')
const { useComposerDraftStore } = await import('../../stores/composerDraft.store')

function mount(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['agents'], agentList)
  client.setQueryData(['chat', 'chat-1'], chatDetail)
  // Seeded, so the `/` gate does not wait on the list's fetch.
  client.setQueryData(['agents', 'cli-commands', 'agent-1'], COMMANDS)
  const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element => createElement(QueryClientProvider, { client }, children)
  render(createElement(ChatInput, { chatId: 'chat-1', onNewChatLike: vi.fn() } as unknown as Parameters<typeof ChatInput>[0]), { wrapper })
}
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const frame = (): Promise<void> => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))) })
const box = (): HTMLTextAreaElement => screen.getByRole('combobox') as HTMLTextAreaElement

/** Mount, wait for the command list, type `value` and wait for the popup. */
async function openSlash(value = '/'): Promise<HTMLElement> {
  mount()
  await settle()
  await waitFor(async () => {
    fireEvent.change(box(), { target: { value } })
    expect(screen.getByRole('listbox', { name: 'Agent commands' })).toBeTruthy()
  })
  return screen.getByRole('listbox', { name: 'Agent commands' })
}

beforeEach(() => {
  useComposerDraftStore.setState({ drafts: {} })
  runStart.mockClear()
})

describe('plugin commands in the `/` list', () => {
  it('groups them under their plugin after the agent’s own, and shows the key hints', async () => {
    const list = await openSlash()
    expect(within(list).getByText('This agent')).toBeTruthy()
    expect(within(list).getByText('Notion plugin')).toBeTruthy()
    const options = within(list).getAllByRole('option').map((o) => o.textContent)
    expect(options[0]).toContain('/run:check')
    expect(options[1]).toContain('/notion:search')
    expect(screen.getByText('Commands')).toBeTruthy()
    expect(screen.getByText('Fill in arguments')).toBeTruthy()
  })

  it('Enter inserts a plugin command with a space for its arguments, and sends nothing', async () => {
    await openSlash('/sea')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await settle()
    expect(box().value).toBe('/notion:search ')
    expect(runStart).not.toHaveBeenCalled()
  })

  it('the row’s Fill in arguments button opens the form for the mouse', async () => {
    const list = await openSlash('/sea')
    fireEvent.click(within(list.parentElement!).getByRole('button', { name: 'Fill in arguments for /notion:search' }))
    expect(screen.getByRole('dialog', { name: '/notion:search' })).toBeTruthy()
  })

  it('→ on the agent’s own command opens no form', async () => {
    await openSlash('/run')
    fireEvent.keyDown(box(), { key: 'ArrowRight' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('→ opens the form; Send sends the composed command on the composer’s path', async () => {
    await openSlash('/sea')
    fireEvent.keyDown(box(), { key: 'ArrowRight' })
    const dialog = screen.getByRole('dialog', { name: '/notion:search' })
    expect(within(dialog).getByText('Search the workspace.')).toBeTruthy()
    const field = within(dialog).getByLabelText('Arguments') as HTMLTextAreaElement
    expect(field.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe('query terms')
    fireEvent.change(field, { target: { value: 'Q1 roadmap' } })
    expect(within(dialog).getByText('/notion:search Q1 roadmap')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(runStart.mock.calls[0][0])).toContain('/notion:search Q1 roadmap')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Insert puts the command and its named argument in the composer, caret after it, unsent', async () => {
    await openSlash('/build')
    fireEvent.keyDown(box(), { key: 'ArrowRight' })
    const dialog = screen.getByRole('dialog', { name: '/notion:tasks:build' })
    fireEvent.change(within(dialog).getByLabelText('Task url'), { target: { value: 'https://notion.so/x' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Insert' }))
    await settle()
    await frame()
    expect(box().value).toBe('/notion:tasks:build https://notion.so/x ')
    expect(box().selectionStart).toBe(box().value.length)
    expect(runStart).not.toHaveBeenCalled()
  })

  it('Run again on a sent command opens its form pre-filled; Send sends it from an empty composer', async () => {
    const { usePluginCommandRunStore } = await import('../../stores/pluginCommandRun.store')
    mount()
    await settle()
    // The composer published what it offers: the agent's own commands and its plugins'.
    await waitFor(() => expect(usePluginCommandRunStore.getState().commandsByChat['chat-1']?.map((c) => c.slug)).toEqual(['check', 'notion:search', 'notion:tasks:build', 'notion:sync']))
    act(() => usePluginCommandRunStore.getState().open('chat-1', '/notion:tasks:build https://notion.so/y'))
    const dialog = await screen.findByRole('dialog', { name: '/notion:tasks:build' })
    expect((within(dialog).getByLabelText('Task url') as HTMLInputElement).value).toBe('https://notion.so/y')
    expect(usePluginCommandRunStore.getState().request).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(runStart.mock.calls[0][0])).toContain('/notion:tasks:build https://notion.so/y')
  })

  it('Run again with a draft keeps it: Send puts the command after the draft and sends nothing', async () => {
    const { usePluginCommandRunStore } = await import('../../stores/pluginCommandRun.store')
    mount()
    await settle()
    fireEvent.change(box(), { target: { value: 'half-written' } })
    act(() => usePluginCommandRunStore.getState().open('chat-1', '/notion:search Q1'))
    const dialog = await screen.findByRole('dialog', { name: '/notion:search' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await settle()
    await frame()
    expect(box().value).toBe('half-written\n\n/notion:search Q1')
    expect(runStart).not.toHaveBeenCalled()
  })

  it('a request for another chat is not taken', async () => {
    const { usePluginCommandRunStore } = await import('../../stores/pluginCommandRun.store')
    mount()
    await settle()
    act(() => usePluginCommandRunStore.getState().open('chat-2', '/notion:search Q1'))
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(usePluginCommandRunStore.getState().request?.chatId).toBe('chat-2')
    act(() => usePluginCommandRunStore.setState({ request: null }))
  })

  it('Send with nothing to add still sends when the composer already holds the command', async () => {
    // The popup stays open on a fully typed command; → and Send compose the same text.
    await openSlash('/notion:search')
    fireEvent.keyDown(box(), { key: 'ArrowRight' })
    const dialog = screen.getByRole('dialog', { name: '/notion:search' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(runStart.mock.calls[0][0])).toContain('/notion:search')
  })

  it('with other text around the /token the form offers Insert only: the command would not lead the message', async () => {
    await openSlash('please run /sea')
    fireEvent.keyDown(box(), { key: 'ArrowRight' })
    const dialog = screen.getByRole('dialog', { name: '/notion:search' })
    expect(within(dialog).queryByRole('button', { name: 'Send' })).toBeNull()
    const field = within(dialog).getByLabelText('Arguments')
    fireEvent.change(field, { target: { value: 'Q1' } })
    // Enter in the last field inserts instead of sending.
    fireEvent.keyDown(field, { key: 'Enter' })
    await settle()
    expect(box().value).toBe('please run /notion:search Q1 ')
    expect(runStart).not.toHaveBeenCalled()
  })

  it('→ with the caret mid-token replaces the whole token', async () => {
    mount()
    await settle()
    // The value lands with the caret after `/sea` (filter `sea`), the token running on to `rch`.
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await waitFor(() => {
      setValue.call(box(), '/search')
      box().setSelectionRange(4, 4)
      fireEvent.input(box())
      expect(screen.getByRole('listbox', { name: 'Agent commands' })).toBeTruthy()
    })
    expect(box().selectionStart).toBe(4)
    fireEvent.keyDown(box(), { key: 'ArrowRight' })
    const dialog = screen.getByRole('dialog', { name: '/notion:search' })
    fireEvent.change(within(dialog).getByLabelText('Arguments'), { target: { value: 'x' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Insert' }))
    await settle()
    expect(box().value).toBe('/notion:search x ')
  })
})

/** The payload of the one `run.start` call so far. */
function startPayload(): { content: string; command?: CliCommand | null } {
  expect(runStart).toHaveBeenCalledTimes(1)
  return runStart.mock.calls[0][0] as { content: string; command?: CliCommand | null }
}

describe('Enter on a command typed out exactly', () => {
  it('sends a plugin command that takes no arguments at once, with its command', async () => {
    await openSlash('/notion:sync')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(startPayload()).toMatchObject({ content: '/notion:sync', command: { slug: 'notion:sync', plugin: { title: 'Notion' } } })
  })

  it('sends an agent’s own /run: command at once', async () => {
    await openSlash('/run:check')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(startPayload()).toMatchObject({ content: '/run:check', command: { slug: 'check', command: '/run:check' } })
  })

  it('inserts, and sends nothing, when a note is attached: Enter would send it along', async () => {
    await openSlash('/notion:sync')
    await act(async () => {
      const store = useComposerDraftStore.getState()
      for (const key of Object.keys(store.drafts)) store.update(key, () => ({ notes: [{ id: 'n1', title: 'A note' }] }))
    })
    await settle()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await settle()
    expect(box().value).toBe('/notion:sync ')
    expect(runStart).not.toHaveBeenCalled()
  })

  it('inserts a command that takes arguments, with a space for them', async () => {
    await openSlash('/notion:search')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await settle()
    expect(box().value).toBe('/notion:search ')
    expect(runStart).not.toHaveBeenCalled()
  })

  it('inserts on a partial token, on Tab, and with other text in the composer', async () => {
    await openSlash('/notion:syn')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await settle()
    expect(box().value).toBe('/notion:sync ')

    await waitFor(() => {
      fireEvent.change(box(), { target: { value: '/notion:sync' } })
      expect(screen.getByRole('listbox', { name: 'Agent commands' })).toBeTruthy()
    })
    fireEvent.keyDown(box(), { key: 'Tab' })
    await settle()
    expect(box().value).toBe('/notion:sync ')

    await waitFor(() => {
      fireEvent.change(box(), { target: { value: 'please /notion:sync' } })
      expect(screen.getByRole('listbox', { name: 'Agent commands' })).toBeTruthy()
    })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await settle()
    expect(box().value).toBe('please /notion:sync ')
    expect(runStart).not.toHaveBeenCalled()
  })
})

describe('the command a send carries', () => {
  it('is the offered command the message opens with', async () => {
    mount()
    await settle()
    fireEvent.change(box(), { target: { value: '/notion:search Q1 roadmap' } })
    fireEvent.keyDown(box(), { key: 'Escape' })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(startPayload()).toMatchObject({ content: '/notion:search Q1 roadmap', command: { slug: 'notion:search' } })
  })

  it('is absent for a message that does not open with one', async () => {
    mount()
    await settle()
    fireEvent.change(box(), { target: { value: 'please /notion:search Q1' } })
    fireEvent.keyDown(box(), { key: 'Escape' })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(startPayload().command).toBeUndefined()
  })
})
