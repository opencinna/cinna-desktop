import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A folder agent's chip menu, Addons: an item with the count of what is on,
 * a cascading submenu beside the menu listing the on plugins and the connectors the user attached
 * (plugins first, each by name, with the size estimate), turning one off only
 * after a confirm owned outside the menu, and the way to the agent's tab.
 */

const folders = vi.hoisted(() => ({ agents: [] as unknown[] }))
vi.mock('../../hooks/useLocalAgents', () => ({
  useLocalAgents: () => ({ data: { agents: folders.agents, errors: [] } }),
  useOpenAgentPath: () => ({ mutateAsync: vi.fn() }),
  useOpenAgentUploads: () => ({ mutateAsync: vi.fn() }),
  LOCAL_AGENTS_KEY: ['local-agents'],
  localAgentKey: (id: string) => ['local-agent', id]
}))
const navigation = vi.hoisted(() => ({ openAgentTab: vi.fn() }))
vi.mock('../../utils/agentNavigation', () => navigation)

const data = vi.hoisted(() => ({
  ids: [] as string[],
  providers: [] as unknown[],
  plugins: [] as unknown[],
  off: [] as string[],
  estimates: [] as unknown[],
  /** The chat's mode baseline and on-demand connector ids. */
  baseline: [] as string[],
  onDemand: [] as string[],
  /** Holds the plugin status answer back until released. */
  holdStatus: null as Promise<void> | null
}))
const setAgentOff = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }))

const { AgentChip, AgentChipMenuHost } = await import('./AgentChip')

const provider = (id: string, name: string, over: Record<string, unknown> = {}): unknown => ({
  id, name, transportType: 'stdio', enabled: true, hasAuth: false, authType: 'none', status: 'connected', tools: [], ...over
})
const plugin = (name: string, title: string, over: Record<string, unknown> = {}): unknown => ({
  name, title, entryUuid: `uuid-${name}`, marketplaceName: 'M', version: null, archiveSha256: 'x', availability: 'current', availabilityText: null,
  cache: 'ready', engine: 'claude', compatibility: { level: 'compatible', reason: null }, skills: [], commands: [], hasAgents: false, agents: [],
  hasHooks: false, hooksDisabled: false, hooksDelivered: false, hooksBlockedByPolicy: false, hookEvents: [], mcpServers: [], ...over
})

function openMenu(chatId?: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <AgentChipMenuHost>
        <AgentChip
          name="Alpha"
          label="Alpha"
          colors={{ border: 'red', bg: 'blue' }}
          menu={{ agent: { id: 'folder:a', name: 'Alpha', source: 'folder' }, ...(chatId ? { chat: { chatId } } : {}) }}
        />
      </AgentChipMenuHost>
    </QueryClientProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
}

const parent = (): HTMLElement => screen.getByRole('menu', { name: 'Agent Alpha' })
const menu = (): HTMLElement => screen.getByRole('menu', { name: 'Addons for Alpha' })

async function openAddons(count: string, chatId?: string): Promise<void> {
  openMenu(chatId)
  const item = await waitFor(() => within(parent()).getByRole('menuitem', { name: `Addons ${count}` }))
  fireEvent.click(item)
  await waitFor(() => expect(item.getAttribute('aria-expanded')).toBe('true'))
}

beforeEach(() => {
  folders.agents = [{ id: 'folder:a', name: 'Alpha' }]
  data.ids = ['m1', 'm2', 'm3']
  data.providers = [provider('m1', 'Linear'), provider('m2', 'Plugin server', { managedBy: 'plugin:uuid-zeta@x' }), provider('m3', 'Asana')]
  data.plugins = [plugin('zeta', 'Zeta', { mcpServers: [{ name: 'srv', transport: 'stdio', disabled: false, mcpProviderId: 'm2' }] }), plugin('beta', 'Beta', { off: true })]
  data.off = ['plugin:beta']
  data.estimates = [
    { key: 'plugin:zeta', tokens: 2412, parts: { tools: 2000, skills: 412, commands: 0, agents: 0 }, notConnected: [] },
    { key: 'mcp:m1', tokens: null, parts: { tools: null, skills: 0, commands: 0, agents: 0 }, notConnected: ['Linear'] }
  ]
  data.baseline = []
  data.onDemand = []
  data.holdStatus = null
  setAgentOff.mockReset().mockResolvedValue({ ok: true })
  navigation.openAgentTab.mockClear()
  Object.assign(window, {
    api: {
      credentialsLock: { status: vi.fn(async () => ({ enabled: false, state: 'locked' })), onChanged: () => () => {} },
      localAgents: { listMcpProviders: vi.fn(async () => data.ids) },
      mcp: { list: vi.fn(async () => data.providers) },
      chat: {
        getMcpProviders: vi.fn(async () => data.baseline.map((mcpProviderId) => ({ mcpProviderId }))),
        listOnDemandMcps: vi.fn(async () => data.onDemand.map((mcpProviderId) => ({ mcpProviderId })))
      },
      addons: {
        pluginStatus: vi.fn(async () => {
          await data.holdStatus
          return { ok: true, plugins: data.plugins }
        }),
        agentOff: vi.fn(async () => ({ ok: true, off: data.off })),
        contextEstimate: vi.fn(async () => ({ ok: true, items: data.estimates })),
        setAgentOff
      }
    }
  })
})

describe('agent chip menu — Addons', () => {
  it('counts what is on, and lists it in place: plugins first, then the connectors the user attached, by name, with their size', async () => {
    await openAddons('3')
    const items = within(menu()).getAllByRole('menuitemcheckbox')
    expect(items.map((item) => item.getAttribute('aria-label'))).toEqual(['Zeta', 'Asana', 'Linear'])
    expect(items.every((item) => item.getAttribute('aria-checked') === 'true')).toBe(true)
    // A plugin's own connector goes with its plugin; an off plugin is not listed.
    expect(within(menu()).queryByRole('menuitemcheckbox', { name: 'Plugin server' })).toBeNull()
    expect(within(menu()).queryByRole('menuitemcheckbox', { name: 'Beta' })).toBeNull()
    await waitFor(() => expect(within(items[0]).getByText('≈ 2.4k tokens')).toBeTruthy())
    // Unknown: no size at all.
    expect(items[2].textContent).toBe('Linear')
    // A cascade: the chip menu stays open beside it, and ArrowLeft closes the submenu alone, focus back on its item.
    expect(within(parent()).getByRole('menuitem', { name: 'Go to Agent' })).toBeTruthy()
    fireEvent.keyDown(items[0], { key: 'ArrowLeft' })
    expect(screen.queryByRole('menu', { name: 'Addons for Alpha' })).toBeNull()
    expect(document.activeElement).toBe(within(parent()).getByRole('menuitem', { name: 'Addons 3' }))
  })

  it('says how many are off, and opens the agent’s Addons tab from that line', async () => {
    await openAddons('3')
    fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Show 1 turned off' }))
    expect(navigation.openAgentTab).toHaveBeenCalledWith('folder:a', 'addons')
    expect(screen.queryAllByRole('menu')).toEqual([])
  })

  it('turns a connector off only after a confirm that outlives the menu, and closes on success', async () => {
    let finish: (value: unknown) => void = () => undefined
    setAgentOff.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await openAddons('3', 'chat-1')
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Linear' }))
    // Opening the confirm closes both menus.
    expect(screen.queryAllByRole('menu')).toEqual([])
    const dialog = screen.getByRole('dialog', { name: 'Turn off Linear for Alpha?' })
    expect(dialog.textContent).toContain('It leaves this chat’s session now and stays off in every future session with this agent.')
    // Undone in place: the plain primary button, not the destructive one.
    expect(within(dialog).getByRole('button', { name: 'Turn off' }).className).toContain('bg-[var(--color-accent)]')
    expect(setAgentOff).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(setAgentOff).toHaveBeenCalledWith('folder:a', 'mcp:m1', true))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Turning off…' })).toBeTruthy())
    // Undismissable while it runs.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('dialog', { name: 'Turn off Linear for Alpha?' })).toBeTruthy()
    finish({ ok: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('keeps the confirm open with main’s sentence when it is refused, and names a plugin’s parts in its body', async () => {
    setAgentOff.mockResolvedValueOnce({ ok: false, code: 'not_found', message: 'This agent does not have that addon.' })
    await openAddons('3', 'chat-1')
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Zeta' }))
    const dialog = screen.getByRole('dialog', { name: 'Turn off Zeta for Alpha?' })
    expect(dialog.textContent).toContain('Its connectors leave this chat’s session now; its skills and commands are gone from the next session.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(setAgentOff).toHaveBeenCalledWith('folder:a', 'plugin:zeta', true))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('This agent does not have that addon.'))
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('says there are none, and offers the agent’s settings to add some', async () => {
    data.ids = []
    data.plugins = []
    data.off = []
    await openAddons('0')
    expect(within(menu()).getByText('No addons')).toBeTruthy()
    fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Add addons' }))
    expect(navigation.openAgentTab).toHaveBeenCalledWith('folder:a', 'addons')
  })

  it('with no chat yet, says only what changes from now on', async () => {
    await openAddons('3')
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Linear' }))
    expect(screen.getByRole('dialog').textContent).toContain(
      'It stays off in every session with this agent from now on. Turn it back on in the agent’s Settings → Addons.'
    )
    expect(screen.getByRole('dialog').textContent).not.toContain('this chat')
  })

  it('with no chat yet, says a plugin’s skills and commands go from the next session', async () => {
    await openAddons('3')
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Zeta' }))
    expect(screen.getByRole('dialog').textContent).toContain(
      'It stays off in every session with this agent from now on. Its skills and commands go from the next session. Turn it back on in the agent’s Settings → Addons.'
    )
  })

  it('in a chat that keeps the connector through its mode or an on-demand row, does not say it leaves the session', async () => {
    data.onDemand = ['m1']
    await openAddons('3', 'chat-1')
    // The chat's rows are read with the menu: wait for them before asking.
    await waitFor(() => expect(window.api.chat.listOnDemandMcps).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Linear' }))
    expect(screen.getByRole('dialog').textContent).toContain('It stays off in every session with this agent from now on.')
    expect(screen.getByRole('dialog').textContent).not.toContain('leaves this chat')
  })

  it('in a chat that keeps every on connector of a plugin, or a plugin with none, does not say its connectors leave the session', async () => {
    data.onDemand = ['m2']
    await openAddons('3', 'chat-1')
    await waitFor(() => expect(window.api.chat.listOnDemandMcps).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Zeta' }))
    let text = screen.getByRole('dialog').textContent
    expect(text).toContain('It stays off in every session with this agent from now on. Its skills and commands go from the next session.')
    expect(text).not.toContain('leave this chat')
  })

  it('in a chat, a plugin with no connector says nothing leaves the session now', async () => {
    data.plugins = [plugin('zeta', 'Zeta'), plugin('beta', 'Beta', { off: true })]
    await openAddons('3', 'chat-1')
    fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Zeta' }))
    expect(screen.getByRole('dialog').textContent).not.toContain('leave this chat')
  })

  it('marks an item whose connector is not connected with the Addons tab’s glyph and sentence', async () => {
    data.providers = [
      provider('m1', 'Linear', { status: 'error', error: 'spawn ENOENT' }),
      provider('m2', 'Plugin server', { managedBy: 'plugin:uuid-zeta@x', status: 'disconnected' }),
      provider('m3', 'Asana')
    ]
    await openAddons('3')
    const linear = within(menu()).getByRole('menuitemcheckbox', { name: 'Linear' })
    expect(within(linear).getByTitle('spawn ENOENT')).toBeTruthy()
    const describedBy = (linear.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent)
    expect(describedBy).toContain('spawn ENOENT')
    // A plugin whose on connector is not connected.
    expect(within(within(menu()).getByRole('menuitemcheckbox', { name: 'Zeta' })).getByTitle('Not connected')).toBeTruthy()
    // A connected one: no glyph.
    expect(within(menu()).getByRole('menuitemcheckbox', { name: 'Asana' }).querySelector('[role="img"]')).toBeNull()
  })

  it('draws the count only once the plugin status is in, so it never moves', async () => {
    let release: () => void = () => undefined
    data.holdStatus = new Promise((resolve) => { release = resolve })
    openMenu()
    const item = await waitFor(() => within(parent()).getByRole('menuitem', { name: /^Addons/ }))
    await waitFor(() => expect(window.api.addons.agentOff).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Connectors and switches are in; the plugins are not: no count yet (it would read 2, then 3).
    expect(item.textContent).toBe('Addons')
    release()
    await waitFor(() => expect(within(parent()).getByRole('menuitem', { name: 'Addons 3' })).toBeTruthy())
  })
})
