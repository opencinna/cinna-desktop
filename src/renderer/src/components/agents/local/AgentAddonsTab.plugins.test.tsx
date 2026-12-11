import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../shared/localAgents'
import type { PluginPinStatus } from '../../../../../shared/addons/plugins'
import type { AddonMcpRequirement } from '../../../../../shared/addons/directory'

/**
 * The Addons tab's plugin rows and manifest connectors (unified addons U3b):
 * a plugin is one row that expands to its parts, each with a switch writing
 * its `disabled`; its managed connector is nested in it, never a top-level
 * row, and offers its value form in place; unavailable and Update read as
 * such; a manifest connector that needs setup is a Connector row whose Set up
 * opens the picker straight at that entry's detail.
 */

const MANAGED = {
  id: 'p-ledger', name: 'ledger', transportType: 'stdio', command: 'node', args: ['server.mjs'], env: { LEDGER_TOKEN: '' },
  enabled: true, hasAuth: false, authType: 'none', status: 'disconnected', tools: [], managedBy: 'plugin:e-ledger@abc',
  envSlots: [{ name: 'LEDGER_TOKEN', hasValue: false }]
}
const OWN = { id: 'jira', name: 'Atlassian', transportType: 'streamable-http', url: 'https://jira.example.com/mcp', enabled: true, hasAuth: false, authType: 'oauth', status: 'connected', tools: [] }

function pin(over: Partial<PluginPinStatus> = {}): PluginPinStatus {
  return {
    name: 'ledger-tools',
    title: 'ledger-tools',
    entryUuid: 'e-ledger',
    marketplaceName: 'Acme Plugins',
    version: '1.0.0',
    archiveSha256: 'abc',
    availability: 'current',
    availabilityText: null,
    cache: 'ready',
    engine: 'claude',
    compatibility: { level: 'compatible', reason: null },
    skills: [{ name: 'ledger-howto', disabled: false, delivered: true }],
    commands: ['balance'],
    hasAgents: false,
    agents: [],
    hasHooks: true,
    hookEvents: ['PreToolUse'],
    hooksDisabled: false,
    hooksDelivered: true,
    hooksBlockedByPolicy: false,
    mcpServers: [{ name: 'ledger', transport: 'stdio', disabled: false, mcpProviderId: 'p-ledger', setup: 'env', missingEnv: ['LEDGER_TOKEN'] }],
    ...over
  }
}

let providers: Array<Record<string, unknown>> = []
let attached: string[] = []
let plugins: PluginPinStatus[] = []
let requirements: AddonMcpRequirement[] = []
const pluginStatus = vi.fn(async () => ({ ok: true, plugins }))
const setPluginDisabled = vi.fn(async (_agent: string, name: string) => ({ ok: true, name, archiveSha256: 'abc', next: null }))
const updatePlugin = vi.fn(async (_agent: string, name: string) => ({ ok: true, name, archiveSha256: 'def', next: null }))
const removeAddon = vi.fn(async () => ({ ok: true, next: null }))
const revealPlugin = vi.fn(async () => ({ ok: true }))
const removeRequirement = vi.fn(async () => ({ ok: true }))
const detachMcpProvider = vi.fn(async () => ({ success: true }))
const mcpRequirements = vi.fn(async () => ({ ok: true, items: requirements }))
const upsert = vi.fn()
const directory = vi.fn()
let offKeys: string[] = []
let estimates: unknown[] = []
const setAgentOff = vi.fn(async (..._args: unknown[]) => ({ ok: true }))

window.api = {} as never
const { AgentAddonsTab, useAddonsBadge } = await import('./AgentAddonsTab')
const { useAuthStore } = await import('../../../stores/auth.store')

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const agent = { id: 'folder:a', name: 'Alpha', kind: 'kit', skills: [], runtime: null, resolvedRuntime: { engine: 'claude', credentialId: null, source: 'default', choice: null, conflict: null } } as unknown as LocalAgentDto
  return render(createElement(QueryClientProvider, { client }, createElement(AgentAddonsTab, { agent })))
}

const row = async (): Promise<HTMLElement> => {
  await screen.findByText('ledger-tools')
  return document.querySelector('[data-plugin-row="ledger-tools"]') as HTMLElement
}

beforeEach(() => {
  vi.clearAllMocks()
  providers = [MANAGED, OWN]
  attached = ['p-ledger', 'jira']
  plugins = [pin()]
  requirements = []
  offKeys = []
  estimates = []
  useAuthStore.setState({ currentUser: null })
  directory.mockResolvedValue({ ok: true, entries: [], sources: [], policy: { externalDirectories: false, customMcp: false, pluginHooks: true, stdioMcp: true } })
  window.api = {
    addons: {
      directory, search: vi.fn(), add: vi.fn(), remove: removeAddon, pluginStatus, setPluginDisabled, updatePlugin, recheckRuntimes: vi.fn(), mcpRequirements, revealPlugin, removeRequirement,
      agentOff: async () => ({ ok: true, off: offKeys }), contextEstimate: async () => ({ ok: true, items: estimates }), setAgentOff
    },
    engine: { defaultRuntime: async () => ({ engine: 'claude' }) },
    system: { openExternal: vi.fn() },
    logger: { log: vi.fn() },
    localAgents: { listMcpProviders: async () => [...attached], attachMcpProvider: vi.fn(), detachMcpProvider, openPath: vi.fn() },
    mcp: { list: async () => providers, onStatusChanged: () => () => {}, upsert, agentsUsing: async () => [], connect: vi.fn() },
    sharing: { statuses: () => Promise.resolve({ success: true, value: [] }) },
    catalogSkills: { update: vi.fn(), remove: vi.fn(), ensure: vi.fn() },
    marketplaceSkills: { update: vi.fn(), remove: vi.fn(), ensure: vi.fn(), status: vi.fn() }
  } as never
})

describe('AgentAddonsTab — plugins', () => {
  it('draws a plugin as one Plugin row with what it carries, its managed connector nested and never a row of its own', async () => {
    renderTab()
    const plugin = await row()
    expect(plugin.getAttribute('data-addon-row')).toBe('plugin')
    expect(within(plugin).getByText('From Acme Plugins')).toBeTruthy()
    expect(within(plugin).getByText('Version 1.0.0')).toBeTruthy()
    expect(plugin.querySelector('[data-plugin-summary]')?.textContent).toBe('1 skill · 1 hook event · 1 connector · 1 command')
    // The connector's need is the plugin's warning line while collapsed.
    expect(within(plugin).getByText('ledger: needs settings filled in')).toBeTruthy()
    // The user's own connector is a top-level row; the plugin's is not.
    await screen.findByRole('button', { name: 'Detach Atlassian from this agent' })
    expect(screen.queryByRole('button', { name: 'Detach ledger from this agent' })).toBeNull()
    expect(document.querySelector('[data-mcp-row="p-ledger"]')).toBeNull()
  })

  it('draws the user’s own connector a plugin uses for its server inside the plugin’s row, not again as a connector', async () => {
    const notion = { id: 'my-notion', name: 'My Notion', transportType: 'streamable-http', url: 'https://mcp.notion.com/mcp', enabled: true, hasAuth: true, authType: 'oauth', status: 'connected', tools: [] }
    providers = [notion, OWN]
    attached = ['my-notion', 'jira']
    plugins = [pin({ mcpServers: [{ name: 'notion', transport: 'http', disabled: false, mcpProviderId: 'my-notion' }] })]
    renderTab()
    await row()
    await screen.findByRole('button', { name: 'Detach Atlassian from this agent' })
    expect(screen.queryByRole('button', { name: 'Detach My Notion from this agent' })).toBeNull()
  })

  it('offers the sign-in of a nested remote connector that asked for one, in place', async () => {
    const notion = { id: 'p-notion', name: 'notion', transportType: 'streamable-http', url: 'https://mcp.notion.com/mcp', enabled: true, hasAuth: false, authType: 'oauth',
      status: 'error', needsUser: true, tools: [], managedBy: 'plugins:remote' }
    providers = [notion, OWN]
    attached = ['p-notion', 'jira']
    plugins = [pin({ mcpServers: [{ name: 'notion', transport: 'http', disabled: false, mcpProviderId: 'p-notion', setup: 'oauth' }] })]
    const connect = vi.fn(async () => ({ success: true, status: 'awaiting-auth', tools: [] }))
    ;(window.api as unknown as { mcp: Record<string, unknown> }).mcp.connect = connect
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    fireEvent.click(within(plugin).getByRole('button', { name: 'Set up notion' }))
    expect(await within(plugin).findByText('Sign in to notion to finish.')).toBeTruthy()
    fireEvent.click(within(plugin).getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(connect).toHaveBeenCalledWith('p-notion'))
    // The step can be closed again.
    fireEvent.click(within(plugin).getByRole('button', { name: 'Not now' }))
    expect(within(plugin).queryByText('Sign in to notion to finish.')).toBeNull()
  })

  it('closes the turn-on step with Not now', async () => {
    const notion = { id: 'p-notion', name: 'notion', transportType: 'streamable-http', url: 'https://mcp.notion.com/mcp', enabled: false, hasAuth: false, authType: 'oauth',
      status: 'disconnected', tools: [], managedBy: 'plugins:remote' }
    providers = [notion, OWN]
    attached = ['p-notion', 'jira']
    plugins = [pin({ mcpServers: [{ name: 'notion', transport: 'http', disabled: false, mcpProviderId: 'p-notion', setup: 'enable' }] })]
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    fireEvent.click(within(plugin).getByRole('button', { name: 'Set up notion' }))
    expect(await within(plugin).findByText(/is turned off on this computer/)).toBeTruthy()
    fireEvent.click(within(plugin).getByRole('button', { name: 'Not now' }))
    expect(within(plugin).queryByText(/is turned off on this computer/)).toBeNull()
  })

  it('keeps the user’s own connector as a row of its own when the plugin’s server using it is off', async () => {
    const notion = { id: 'my-notion', name: 'My Notion', transportType: 'streamable-http', url: 'https://mcp.notion.com/mcp', enabled: true, hasAuth: true, authType: 'oauth', status: 'connected', tools: [] }
    providers = [notion, OWN]
    attached = ['my-notion', 'jira']
    plugins = [pin({ mcpServers: [{ name: 'notion', transport: 'http', disabled: true, mcpProviderId: 'my-notion' }] })]
    renderTab()
    await row()
    expect(await screen.findByRole('button', { name: 'Detach My Notion from this agent' })).toBeTruthy()
  })

  it('expands to its parts, each switch writing the pin’s disabled', async () => {
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    const parts = within(plugin.querySelector('[data-plugin-parts]') as HTMLElement)
    fireEvent.click(parts.getByRole('switch', { name: 'ledger-howto' }))
    await waitFor(() => expect(setPluginDisabled).toHaveBeenCalledWith('folder:a', 'ledger-tools', { skills: ['ledger-howto'] }))
    fireEvent.click(await parts.findByRole('switch', { name: 'ledger' }))
    await waitFor(() => expect(setPluginDisabled).toHaveBeenCalledWith('folder:a', 'ledger-tools', { mcpServers: ['ledger'] }))
    await waitFor(() => expect((parts.getByRole('switch', { name: 'Hooks' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(parts.getByRole('switch', { name: 'Hooks' }))
    await waitFor(() => expect(setPluginDisabled).toHaveBeenCalledWith('folder:a', 'ledger-tools', { hooks: true }))
    expect(parts.getByText('/balance')).toBeTruthy()
  })

  it('the summary line is part of the header: a click on it opens the row', async () => {
    renderTab()
    const plugin = await row()
    const summary = plugin.querySelector('[data-plugin-summary]') as HTMLElement
    expect(summary).toBeTruthy()
    fireEvent.click(summary)
    expect(within(plugin).getByRole('button', { expanded: true })).toBeTruthy()
  })

  it('a click on a part’s name turns nothing off: only its switch does', async () => {
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    const parts = within(plugin.querySelector('[data-plugin-parts]') as HTMLElement)
    // The name still names the switch for assistive tech.
    const sw = await parts.findByRole('switch', { name: 'ledger' })
    fireEvent.click(parts.getByText('ledger', { exact: true }))
    fireEvent.click(parts.getByText('ledger-howto', { exact: true }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(setPluginDisabled).not.toHaveBeenCalled()
    expect(sw.getAttribute('aria-checked')).toBe('true')
  })

  it('turns a part back on by dropping it from the list it is in', async () => {
    plugins = [pin({ skills: [{ name: 'ledger-howto', disabled: true, delivered: false }, { name: 'other', disabled: true, delivered: false }] })]
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    const sw = within(plugin).getByRole('switch', { name: 'ledger-howto' })
    expect(sw.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(sw)
    await waitFor(() => expect(setPluginDisabled).toHaveBeenCalledWith('folder:a', 'ledger-tools', { skills: ['other'] }))
  })

  it('disables the hooks switch with Blocked by your admin when the admin forbids plugin hooks', async () => {
    // Main's flag decides, not the wording of its sentence.
    plugins = [pin({ hooksDelivered: false, hooksBlockedByPolicy: true, hooksReason: 'Plugin hooks are turned off by policy.' })]
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    const hooks = within(plugin).getByRole('switch', { name: 'Hooks' }) as HTMLButtonElement
    expect(hooks.disabled).toBe(true)
    expect(hooks.getAttribute('aria-checked')).toBe('false')
    expect(within(plugin).getByText('Blocked by your admin')).toBeTruthy()
  })

  it('fills the nested connector’s value in place, one field per name, then reads the plugin’s status again', async () => {
    upsert.mockImplementation(async () => {
      providers = [{ ...MANAGED, status: 'connected', envSlots: [{ name: 'LEDGER_TOKEN', hasValue: true }] }, OWN]
      return { id: 'p-ledger', success: true }
    })
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    fireEvent.click(within(plugin).getByRole('button', { name: 'Set up ledger' }))
    const field = (await within(plugin).findByLabelText('LEDGER_TOKEN')) as HTMLInputElement
    expect(field.type).toBe('password')
    expect(field.value).toBe('')
    fireEvent.change(field, { target: { value: 'tok-42' } })
    const reads = pluginStatus.mock.calls.length
    fireEvent.click(within(plugin).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-ledger', env: { LEDGER_TOKEN: 'tok-42' }, enabled: true })))
    // Done: the row reads where the plugin stands now, rather than keep saying "Needs settings".
    await waitFor(() => expect(pluginStatus.mock.calls.length).toBeGreaterThan(reads))
  })

  it('keeps what is typed in a nested connector’s form across a collapse', async () => {
    renderTab()
    const plugin = await row()
    const header = within(plugin).getByRole('button', { expanded: false })
    fireEvent.click(header)
    fireEvent.click(within(plugin).getByRole('button', { name: 'Set up ledger' }))
    fireEvent.change(await within(plugin).findByLabelText('LEDGER_TOKEN'), { target: { value: 'half-typed' } })
    const collapse = (plugin.querySelector('[data-plugin-parts]') as HTMLElement).parentElement as HTMLElement
    fireEvent.click(header)
    // The collapse ends: its parts are unmounted.
    fireEvent.transitionEnd(collapse)
    await waitFor(() => expect(plugin.querySelector('[data-plugin-parts]')).toBeNull())
    fireEvent.click(header)
    expect(((await within(plugin).findByLabelText('LEDGER_TOKEN')) as HTMLInputElement).value).toBe('half-typed')
  })

  it('titles the row with the plugin’s title and counts every part it carries', async () => {
    plugins = [pin({ title: 'Ledger Tools', hasAgents: true, agents: ['auditor', 'clerk'], hookEvents: ['PreToolUse', 'Stop', 'SessionStart'] })]
    renderTab()
    await screen.findByText('Ledger Tools')
    const plugin = document.querySelector('[data-plugin-row="ledger-tools"]') as HTMLElement
    expect(plugin.querySelector('[data-plugin-summary]')?.textContent).toBe('1 skill · 2 agents · 3 hook events · 1 connector · 1 command')
    expect(within(plugin).getByRole('button', { name: 'Remove Ledger Tools' })).toBeTruthy()
    // Open, its agents are listed, with no switch of their own.
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    const agents = plugin.querySelector('[data-plugin-agents]') as HTMLElement
    expect(within(agents).getByText('auditor')).toBeTruthy()
    expect(within(agents).getByText('clerk')).toBeTruthy()
    expect(within(agents).getByText('Run by Claude')).toBeTruthy()
    expect(within(agents).queryByRole('switch')).toBeNull()
    // The hooks part lists the events it registers.
    expect(plugin.querySelector('[data-plugin-hook-events]')?.textContent).toBe('PreToolUse, Stop, SessionStart')
  })

  it('says hooks as a word when the hooks file registers no event, never "0 hook events"', async () => {
    plugins = [pin({ hookEvents: [], commands: [] })]
    renderTab()
    const plugin = await row()
    expect(plugin.querySelector('[data-plugin-summary]')?.textContent).toBe('1 skill · hooks · 1 connector')
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    expect(plugin.querySelector('[data-plugin-hook-events]')).toBeNull()
  })

  it('leaves the hooks switch alone when only the sentence mentions an admin', async () => {
    plugins = [pin({ hooksDelivered: false, hooksBlockedByPolicy: false, hooksReason: 'Your admin’s engine does not run hooks.' })]
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    await waitFor(() => expect((within(plugin).getByRole('switch', { name: 'Hooks' }) as HTMLButtonElement).disabled).toBe(false))
    expect(within(plugin).queryByText('Blocked by your admin')).toBeNull()
  })

  it('puts the problem lines below the open parts, and a connector’s need only on its own line', async () => {
    plugins = [pin({ availability: 'unavailable', availabilityText: 'No longer available to you' })]
    renderTab()
    const plugin = await row()
    expect(within(plugin).getByText('ledger: needs settings filled in')).toBeTruthy()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    const parts = plugin.querySelector('[data-plugin-parts]') as HTMLElement
    const issues = plugin.querySelector('[data-plugin-issues]') as HTMLElement
    // Below the switches: a line that goes never moves one.
    expect(parts.compareDocumentPosition(issues) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(issues).getByText('No longer available to you')).toBeTruthy()
    expect(within(plugin).queryByText('ledger: needs settings filled in')).toBeNull()
    expect(within(parts).getByText('Needs settings filled in')).toBeTruthy()
  })

  it('reds the plugin’s glyph and counts it in the badge when its connector failed to connect', async () => {
    providers = [{ ...MANAGED, status: 'error', error: 'spawn node ENOENT', envSlots: [{ name: 'LEDGER_TOKEN', hasValue: true }] }, OWN]
    plugins = [pin({ mcpServers: [{ name: 'ledger', transport: 'stdio', disabled: false, mcpProviderId: 'p-ledger' }] })]
    const seen: Array<ReturnType<typeof useAddonsBadge>> = []
    function Probe(): null {
      seen.push(useAddonsBadge('folder:a', []))
      return null
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(createElement(QueryClientProvider, { client }, createElement(Probe)))
    await waitFor(() => expect(seen[seen.length - 1]).toMatchObject({ count: 2, problems: 1 }))
    renderTab()
    const plugin = await row()
    expect(await within(plugin).findByText('ledger: spawn node ENOENT')).toBeTruthy()
  })

  it('says a changed cache once, on the plugin’s line, when its connector was refused with that same sentence', async () => {
    const changed = 'The cached copy was changed on disk — Update to restore it'
    providers = [{ ...MANAGED, status: 'error', error: changed, envSlots: [{ name: 'LEDGER_TOKEN', hasValue: true }] }, OWN]
    plugins = [pin({ cache: 'failed', cacheMessage: changed, mcpServers: [{ name: 'ledger', transport: 'stdio', disabled: false, mcpProviderId: 'p-ledger' }] })]
    renderTab()
    const plugin = await row()
    await waitFor(() => expect(within(plugin).getAllByText(changed)).toHaveLength(1))
    expect(within(plugin).queryByText(`ledger: ${changed.charAt(0).toLowerCase()}${changed.slice(1)}`)).toBeNull()
  })

  it('keeps a connector’s own failure on its line beside a changed cache', async () => {
    providers = [{ ...MANAGED, status: 'error', error: 'spawn node ENOENT', envSlots: [{ name: 'LEDGER_TOKEN', hasValue: true }] }, OWN]
    plugins = [pin({ cache: 'failed', cacheMessage: 'The cached copy was changed on disk — Update to restore it', mcpServers: [{ name: 'ledger', transport: 'stdio', disabled: false, mcpProviderId: 'p-ledger' }] })]
    renderTab()
    const plugin = await row()
    expect(await within(plugin).findByText('ledger: spawn node ENOENT')).toBeTruthy()
  })

  it('says a partly compatible plugin’s limit as a muted fact, not a warning', async () => {
    plugins = [pin({ mcpServers: [], compatibility: { level: 'partly_compatible', reason: 'Skills and connectors only on Codex' } })]
    renderTab()
    const plugin = await row()
    expect(plugin.querySelector('[data-plugin-fact]')?.textContent).toBe('Skills and connectors only on Codex')
    expect(plugin.querySelector('[data-plugin-issues]')).toBeNull()
    const glyph = within(plugin).getByRole('img', { name: 'Skills and connectors only on Codex' })
    expect(glyph.className).not.toContain('--color-warning')
  })

  it('shows the plugin’s files from the row, and says why not inside its card', async () => {
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { name: 'Show the files of ledger-tools' }))
    await waitFor(() => expect(revealPlugin).toHaveBeenCalledWith('folder:a', 'ledger-tools'))
    revealPlugin.mockResolvedValueOnce({ ok: false, code: 'snapshot_missing', message: 'It is not on this computer yet.' } as never)
    fireEvent.click(within(plugin).getByRole('button', { name: 'Show the files of ledger-tools' }))
    expect((await within(plugin).findByRole('alert')).textContent).toBe('It is not on this computer yet.')
  })

  it('says No longer available to you on a plugin its marketplace no longer shows', async () => {
    plugins = [pin({ availability: 'unavailable', availabilityText: 'No longer available to you', mcpServers: [] })]
    renderTab()
    const plugin = await row()
    expect(within(plugin).getByText('No longer available to you')).toBeTruthy()
    expect(plugin.getAttribute('data-plugin-availability')).toBe('unavailable')
    expect(within(plugin).queryByRole('button', { name: /^Update/ })).toBeNull()
  })

  it('offers Update when the marketplace has a newer snapshot, and runs it', async () => {
    plugins = [pin({ availability: 'update_available', availabilityText: 'Update available', latestVersion: '1.1.0', latestSha256: 'def', mcpServers: [] })]
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { name: 'Update ledger-tools to version 1.1.0' }))
    await waitFor(() => expect(updatePlugin).toHaveBeenCalledWith('folder:a', 'ledger-tools'))
  })

  it('removes the plugin through the directory after a confirm inside its card', async () => {
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { name: 'Remove ledger-tools' }))
    const confirm = within(plugin).getByRole('group', { name: 'Remove ledger-tools' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removeAddon).toHaveBeenCalledWith('folder:a', { source: 'core-marketplace-plugin', id: 'e-ledger' }))
  })

  it('shows a refused part change inside the plugin’s card', async () => {
    setPluginDisabled.mockResolvedValueOnce({ ok: false, code: 'read_only', message: 'This agent is shared with you to use only.' } as never)
    renderTab()
    const plugin = await row()
    fireEvent.click(within(plugin).getByRole('button', { expanded: false }))
    fireEvent.click(within(plugin).getByRole('switch', { name: 'ledger-howto' }))
    expect((await within(plugin).findByRole('alert')).textContent).toBe('This agent is shared with you to use only.')
  })
})

describe('AgentAddonsTab — manifest connectors', () => {
  const requirementRow = (name: string): Promise<HTMLElement> =>
    waitFor(() => {
      const found = document.querySelector(`[data-mcp-requirement="${name}"]`) as HTMLElement | null
      expect(found).toBeTruthy()
      return found!
    })
  const NEEDS: AddonMcpRequirement = {
    name: 'linear', ref: { source: 'mcp-registry:cinna', id: 'linear' }, transport: 'http', state: 'needs_setup', reason: null,
    mcpProviderId: null, entryRef: { source: 'mcp-registry:cinna', id: 'linear' }
  }

  it('lists a manifest connector that needs setup as a Connector row whose Set up opens the picker at that entry', async () => {
    requirements = [NEEDS, { ...NEEDS, name: 'github', state: 'ready', mcpProviderId: 'p-gh', entryRef: null }, { ...NEEDS, name: 'atlassian', state: 'needs_setup', mcpProviderId: 'jira' }]
    directory.mockResolvedValue({
      ok: true,
      entries: [
        {
          ref: { source: 'mcp-registry:cinna', id: 'linear' }, kind: 'mcp', name: 'linear', title: 'Linear', summary: 'Issues.', description: '',
          category: null, tags: [], iconUrl: null, publisher: null, origin: { label: 'Cinna MCP registry', kind: 'directory', repositoryUrl: null, homepage: null },
          version: null, digest: null, requires: { credentials: [] }, runsCode: false, status: 'ready', unsupportedReason: null, install: null,
          provider: 'mcp-registries', state: 'addable_with_setup', stateReason: 'Needs a sign-in after adding'
        }
      ],
      sources: [],
      policy: { externalDirectories: false, customMcp: false, pluginHooks: true, stdioMcp: true }
    })
    renderTab()
    const req = await requirementRow('linear')
    expect(req.getAttribute('data-addon-row')).toBe('mcp')
    expect(within(req).getByText('Needs setup on this computer')).toBeTruthy()
    // A met requirement is its connector's own row, never listed twice.
    expect(document.querySelector('[data-mcp-requirement="github"]')).toBeNull()
    // Nor is one whose connector is attached already (its own row says what it needs).
    expect(document.querySelector('[data-mcp-requirement="atlassian"]')).toBeNull()
    fireEvent.click(within(req).getByRole('button', { name: 'Set up linear' }))
    const dialog = await screen.findByRole('dialog', { name: 'Addons for Alpha' })
    await waitFor(() => expect(dialog.querySelector('[data-addon-detail="mcp-registry:cinna:linear"]')).toBeTruthy())
    expect(within(dialog.querySelector('[data-addon-detail]') as HTMLElement).getByRole('button', { name: 'Add to Alpha' })).toBeTruthy()
  })

  it('starts the picker’s search with the name when the directory does not list the entry', async () => {
    requirements = [{ ...NEEDS, entryRef: { source: 'mcp-registry:official', id: 'gone' } }]
    renderTab()
    const req = await requirementRow('linear')
    fireEvent.click(within(req).getByRole('button', { name: 'Set up linear' }))
    const dialog = await screen.findByRole('dialog', { name: 'Addons for Alpha' })
    await waitFor(() => expect((within(dialog).getByRole('textbox', { name: 'Search addons' }) as HTMLInputElement).value).toBe('linear'))
  })

  it('says why an unavailable manifest connector cannot be set up, and removes it from the manifest after a confirm', async () => {
    requirements = [{ ...NEEDS, state: 'unavailable', reason: 'No source you may use lists it any more', entryRef: null }]
    renderTab()
    const req = await requirementRow('linear')
    expect(within(req).getByText('No source you may use lists it any more')).toBeTruthy()
    expect(within(req).queryByRole('button', { name: 'Set up linear' })).toBeNull()
    fireEvent.click(within(req).getByRole('button', { name: 'Remove linear from cinna-agent.json' }))
    const confirm = within(req).getByRole('group', { name: 'Remove linear from cinna-agent.json' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removeRequirement).toHaveBeenCalledWith('folder:a', 'linear'))
  })

  it('shows a refused requirement remove inside its card', async () => {
    requirements = [{ ...NEEDS, state: 'unavailable', reason: 'Gone', entryRef: null }]
    removeRequirement.mockResolvedValueOnce({ ok: false, code: 'read_only', message: 'This agent is shared with you to use only.' } as never)
    renderTab()
    const req = await requirementRow('linear')
    fireEvent.click(within(req).getByRole('button', { name: 'Remove linear from cinna-agent.json' }))
    fireEvent.click(within(within(req).getByRole('group')).getByRole('button', { name: 'Remove' }))
    expect((await within(req).findByRole('alert')).textContent).toBe('This agent is shared with you to use only.')
  })

  it('gives a manifest connector that needs setup main’s reason, and no trash while a directory lists it', async () => {
    requirements = [{ ...NEEDS, reason: 'Needs a sign-in on this computer' }]
    renderTab()
    const req = await requirementRow('linear')
    expect(within(req).getByText('Needs a sign-in on this computer')).toBeTruthy()
    expect(within(req).queryByRole('button', { name: /^Remove linear/ })).toBeNull()
  })

  it('sets a custom manifest connector up at Custom connector…, on its transport’s form with its name filled in', async () => {
    requirements = [{ ...NEEDS, name: 'ledger-local', ref: null, entryRef: null, transport: 'stdio' }]
    directory.mockResolvedValue({ ok: true, entries: [], sources: [], policy: { externalDirectories: false, customMcp: true, pluginHooks: true, stdioMcp: true } })
    renderTab()
    const req = await requirementRow('ledger-local')
    expect(within(req).getByRole('button', { name: 'Remove ledger-local from cinna-agent.json' })).toBeTruthy()
    fireEvent.click(within(req).getByRole('button', { name: 'Set up ledger-local' }))
    const dialog = await screen.findByRole('dialog', { name: 'Addons for Alpha' })
    await waitFor(() => expect(dialog.querySelector('[data-addon-custom]')).toBeTruthy())
    expect(within(dialog).getByDisplayValue('ledger-local')).toBeTruthy()
  })

  it('sends a custom manifest connector to the search when the admin turned custom connectors off', async () => {
    requirements = [{ ...NEEDS, name: 'ledger-local', ref: null, entryRef: null, transport: 'stdio' }]
    renderTab()
    const req = await requirementRow('ledger-local')
    fireEvent.click(within(req).getByRole('button', { name: 'Set up ledger-local' }))
    const dialog = await screen.findByRole('dialog', { name: 'Addons for Alpha' })
    await waitFor(() => expect((within(dialog).getByRole('textbox', { name: 'Search addons' }) as HTMLInputElement).value).toBe('ledger-local'))
    expect(dialog.querySelector('[data-addon-custom]')).toBeNull()
  })

  it('reads the manifest connectors again after a Detach, which drops the connector’s requirement', async () => {
    requirements = []
    renderTab()
    const detachButton = await screen.findByRole('button', { name: 'Detach Atlassian from this agent' })
    await waitFor(() => expect(mcpRequirements).toHaveBeenCalled())
    const reads = mcpRequirements.mock.calls.length
    fireEvent.click(detachButton)
    fireEvent.click(within(screen.getByRole('group', { name: 'Detach Atlassian from this agent' })).getByRole('button', { name: 'Detach' }))
    await waitFor(() => expect(detachMcpProvider).toHaveBeenCalledWith('folder:a', 'jira'))
    await waitFor(() => expect(mcpRequirements.mock.calls.length).toBeGreaterThan(reads))
  })

  it('counts plugins and manifest connectors in the tab badge, the plugin’s need as a problem', async () => {
    requirements = [NEEDS]
    const seen: Array<ReturnType<typeof useAddonsBadge>> = []
    function Probe(): null {
      seen.push(useAddonsBadge('folder:a', []))
      return null
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(createElement(QueryClientProvider, { client }, createElement(Probe)))
    // Atlassian, the plugin and the manifest connector; the managed connector is inside the plugin.
    await waitFor(() => expect(seen[seen.length - 1]).toMatchObject({ count: 3, problems: 2 }))
  })
})

describe('AgentAddonsTab — per-agent switches', () => {
  it('turns a plugin off for this agent from its row’s switch, with no confirm', async () => {
    renderTab()
    const plugin = await row()
    const toggle = within(plugin).getByRole('switch', { name: 'Use ledger-tools in this agent’s sessions' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    await waitFor(() => expect(setAgentOff).toHaveBeenCalledWith('folder:a', 'plugin:ledger-tools', true))
    expect(setPluginDisabled).not.toHaveBeenCalled()
  })

  it('reads an off plugin muted, badges it on its title line in place of its glyph, disables its parts, and does not count its problems', async () => {
    plugins = [pin({ off: true })]
    offKeys = ['plugin:ledger-tools']
    renderTab()
    const plugin = await row()
    await waitFor(() => expect(within(plugin).getByRole('switch', { name: 'Use ledger-tools in this agent’s sessions' }).getAttribute('aria-checked')).toBe('false'))
    // The summary line is the same as when on: toggling never grows or shrinks the row.
    expect(plugin.querySelector('[data-plugin-summary]')?.textContent).toBe('1 skill · 1 hook event · 1 connector · 1 command')
    const title = within(plugin).getByRole('button', { name: /ledger-tools/, expanded: false })
    expect(within(title).getByText('Off for this agent')).toBeTruthy()
    expect(title.querySelector('[role="img"]')).toBeNull()
    expect(plugin.querySelector('[data-addon-muted]')).toBeTruthy()
    fireEvent.click(within(plugin).getByRole('button', { name: /ledger-tools/, expanded: false }))
    const parts = plugin.querySelector('[data-plugin-parts]') as HTMLElement
    for (const part of within(parts).getAllByRole('switch')) expect((part as HTMLButtonElement).disabled).toBe(true)
    // Turned back on in place.
    fireEvent.click(within(plugin).getByRole('switch', { name: 'Use ledger-tools in this agent’s sessions' }))
    await waitFor(() => expect(setAgentOff).toHaveBeenCalledWith('folder:a', 'plugin:ledger-tools', false))

    const seen: Array<ReturnType<typeof useAddonsBadge>> = []
    function Probe(): null {
      seen.push(useAddonsBadge('folder:a', []))
      return null
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(createElement(QueryClientProvider, { client }, createElement(Probe)))
    // The plugin's connector needs settings, but the plugin is off: nothing needs attention.
    await waitFor(() => expect(seen[seen.length - 1]).toMatchObject({ count: 2, problems: 0 }))
  })

  it('gives a connector this agent’s switch, keeps Settings → MCP’s own, and offers Turn on while it is off on this computer', async () => {
    providers = [MANAGED, { ...OWN, enabled: false, status: 'disconnected' }]
    offKeys = ['mcp:jira']
    renderTab()
    const card = await waitFor(() => {
      const found = document.querySelector('[data-mcp-row="jira"]')
      if (!found) throw new Error('no card yet')
      return found as HTMLElement
    })
    const toggle = await within(card).findByRole('switch', { name: 'Use Atlassian in this agent’s sessions' })
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
    expect(card.querySelector('[data-addon-muted]')).toBeTruthy()
    // Off for the agent: the badge, as on a plugin row, and no status glyph.
    const title = within(card).getByRole('button', { name: /Atlassian/, expanded: false })
    expect(within(title).getByText('Off for this agent')).toBeTruthy()
    expect(title.querySelector('[role="img"]')).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => expect(setAgentOff).toHaveBeenCalledWith('folder:a', 'mcp:jira', false))
    // Turned on on this computer from an icon left of the switch; it keeps its slot until the pointer leaves.
    upsert.mockImplementationOnce(async (input: Record<string, unknown>) => {
      providers = [MANAGED, { ...OWN, enabled: true, status: 'connected' }]
      return { success: true, id: input.id }
    })
    const turnOn = within(card).getByRole('button', { name: 'Turn on Atlassian on this computer' })
    expect(turnOn.getAttribute('title')).toBe('Turn on Atlassian on this computer')
    expect(turnOn.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(turnOn, { detail: 1 })
    await waitFor(() => expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'jira', enabled: true })))
    await waitFor(() => expect(within(card).queryByRole('button', { name: 'Turn on Atlassian on this computer' })).toBeNull())
    const placeholder = card.querySelector('[data-turn-on-placeholder]') as HTMLElement
    expect(placeholder).toBeTruthy()
    fireEvent.mouseLeave(placeholder.parentElement as HTMLElement)
    expect(card.querySelector('[data-turn-on-placeholder]')).toBeNull()
    providers = [MANAGED, { ...OWN, enabled: false, status: 'disconnected' }]

    const seen: Array<ReturnType<typeof useAddonsBadge>> = []
    function Probe(): null {
      seen.push(useAddonsBadge('folder:a', []))
      return null
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(createElement(QueryClientProvider, { client }, createElement(Probe)))
    // Switched off on this computer is a problem, but not of a connector the agent has turned off.
    await waitFor(() => expect(seen[seen.length - 1]).toMatchObject({ count: 2, problems: 1 }))
  })

  it('holds the asked value on the plugin and connector switches while the change runs, and puts it back on a refusal', async () => {
    let finish: (value: unknown) => void = () => undefined
    setAgentOff.mockImplementation(() => new Promise((resolve) => { finish = resolve }) as never)
    renderTab()
    const plugin = await row()
    const pluginSwitch = within(plugin).getByRole('switch', { name: 'Use ledger-tools in this agent’s sessions' })
    fireEvent.click(pluginSwitch)
    await waitFor(() => expect(pluginSwitch.getAttribute('aria-checked')).toBe('false'))
    expect(within(plugin).getByText('Off for this agent')).toBeTruthy()
    finish({ ok: false, code: 'write_failed', message: 'The disk is full.' })
    await waitFor(() => expect(pluginSwitch.getAttribute('aria-checked')).toBe('true'))
    expect(within(plugin).getByText('The disk is full.')).toBeTruthy()

    const card = document.querySelector('[data-mcp-row="jira"]') as HTMLElement
    const connectorSwitch = within(card).getByRole('switch', { name: 'Use Atlassian in this agent’s sessions' })
    fireEvent.click(connectorSwitch)
    await waitFor(() => expect(connectorSwitch.getAttribute('aria-checked')).toBe('false'))
    finish({ ok: false, code: 'write_failed', message: 'The disk is full.' })
    await waitFor(() => expect(connectorSwitch.getAttribute('aria-checked')).toBe('true'))
    expect(within(card).getByRole('alert').textContent).toBe('The disk is full.')
    setAgentOff.mockImplementation(async () => ({ ok: true }))
  })

  async function turnOnConnector(detail: number): Promise<HTMLElement> {
    providers = [MANAGED, { ...OWN, enabled: false, status: 'disconnected' }]
    offKeys = ['mcp:jira']
    renderTab()
    const card = await waitFor(() => {
      const found = document.querySelector('[data-mcp-row="jira"]')
      if (!found) throw new Error('no card yet')
      return found as HTMLElement
    })
    const turnOnName = 'Turn on Atlassian on this computer'
    upsert.mockImplementationOnce(async (input: Record<string, unknown>) => {
      providers = [MANAGED, { ...OWN, enabled: true, status: 'connected' }]
      return { success: true, id: input.id }
    })
    fireEvent.click(await within(card).findByRole('button', { name: turnOnName }), { detail })
    await waitFor(() => expect(within(card).queryByRole('button', { name: turnOnName })).toBeNull())
    providers = [MANAGED, { ...OWN, enabled: false, status: 'disconnected' }]
    return card
  }

  it('turned on from the keyboard, the Turn on slot is not held: there is no pointer to protect', async () => {
    const card = await turnOnConnector(0)
    expect(card.querySelector('[data-turn-on-placeholder]')).toBeNull()
  })

  it('turned on with a click, the Turn on slot is let go once focus leaves the actions', async () => {
    const card = await turnOnConnector(1)
    const placeholder = card.querySelector('[data-turn-on-placeholder]') as HTMLElement
    expect(placeholder).toBeTruthy()
    fireEvent.blur(placeholder.parentElement as HTMLElement, { relatedTarget: document.body })
    expect(card.querySelector('[data-turn-on-placeholder]')).toBeNull()
  })

  it('a connector flipped meanwhile does not put a plugin switch back while its own change runs', async () => {
    const finishers: Array<(value: unknown) => void> = []
    setAgentOff.mockImplementation(() => new Promise((resolve) => { finishers.push(resolve) }) as never)
    renderTab()
    const plugin = await row()
    const pluginSwitch = within(plugin).getByRole('switch', { name: 'Use ledger-tools in this agent’s sessions' })
    fireEvent.click(pluginSwitch)
    await waitFor(() => expect(pluginSwitch.getAttribute('aria-checked')).toBe('false'))
    const card = document.querySelector('[data-mcp-row="jira"]') as HTMLElement
    const connectorSwitch = within(card).getByRole('switch', { name: 'Use Atlassian in this agent’s sessions' })
    fireEvent.click(connectorSwitch)
    await waitFor(() => expect(setAgentOff).toHaveBeenCalledWith('folder:a', 'mcp:jira', true))
    expect(pluginSwitch.getAttribute('aria-checked')).toBe('false')
    for (const finish of finishers) finish({ ok: true })
    setAgentOff.mockImplementation(async () => ({ ok: true }))
  })

  it('shows the size estimate on the title line, its breakdown the tooltip, and nothing when unknown', async () => {
    estimates = [
      { key: 'plugin:ledger-tools', tokens: 2400, parts: { tools: 1900, skills: 300, commands: 200, agents: 0 }, notConnected: [] },
      { key: 'mcp:jira', tokens: null, parts: { tools: null, skills: 0, commands: 0, agents: 0 }, notConnected: ['Atlassian'] }
    ]
    renderTab()
    const plugin = await row()
    const size = await waitFor(() => plugin.querySelector('[data-addon-estimate]') as HTMLElement)
    expect(size.textContent).toBe('≈ 2.4k tokens')
    expect(size.getAttribute('title')).toBe('About 2,400 tokens in front of the model in every session: tool definitions 1,900 · skill descriptions 300 · commands 200. Skill bodies load only when used.')
    const card = document.querySelector('[data-mcp-row="jira"]') as HTMLElement
    expect(card.querySelector('[data-addon-estimate]')).toBeNull()
  })
})

describe('AgentAddonsTab: a plugin’s repositories and required connectors', () => {
  const repo = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    role: 'specs', declaredUrl: null, url: null, chosen: true, ownerHint: null, owner: null, name: null, access: 'read', description: null, state: 'needs_choice', ...over
  })
  const chosen = { url: 'https://github.com/acme/specs', owner: 'acme', name: 'specs' }
  const openAccess = vi.fn(async () => ({ ok: true, value: null }))
  const signIn = vi.fn(async () => ({ ok: true, value: {} }))
  const connect = vi.fn(async () => ({ success: true }))
  /** One quiet plugin whose declared needs main answers with; `account`: the GitHub sign-in. */
  function declare(needs: Record<string, unknown>, account: string | null = 'connected'): void {
    plugins = [pin({ mcpServers: [{ name: 'ledger', transport: 'stdio', disabled: false, mcpProviderId: 'p-ledger' }] })]
    Object.assign(window.api as unknown as Record<string, unknown>, {
      pluginNeeds: { list: async () => ({ ok: true, value: [{ plugin: 'ledger-tools', entryUuid: 'e-ledger', canChoose: true, mcp: [], repositories: [], ...needs }] }) },
      github: {
        status: async () => ({ ok: true, value: { account: account ? { login: 'me', state: account, coverage: [], coverageFetchedAt: 1 } : null, device: null, needs: [], dismissed: [] } }),
        onChanged: () => () => {}, openAccess, signIn, checkAgain: vi.fn(), listRepos: async () => ({ ok: true, value: { repos: [], truncated: false } })
      }
    })
    ;(window.api as unknown as { mcp: Record<string, unknown> }).mcp.connect = connect
    useAuthStore.getState().setCurrentUser({ id: 'alice', type: 'cinna_user', username: 'alice', displayName: 'Alice', hasPassword: false, cinnaServerUrl: 'https://core.test' } as never)
  }
  const line = async (role: string): Promise<HTMLElement> => {
    const plugin = await row()
    fireEvent.click(within(plugin).getAllByRole('button', { expanded: false })[0])
    await waitFor(() => expect(plugin.querySelector(`[data-plugin-repository="${role}"]`)).toBeTruthy())
    return plugin.querySelector<HTMLElement>(`[data-plugin-repository="${role}"]`)!
  }

  it('collapsed, names what is left on the Needs line and counts as a problem', async () => {
    declare({ repositories: [repo(), repo({ role: 'site', state: 'ready', chosen: false, ...chosen })] })
    renderTab()
    const plugin = await row()
    await waitFor(() => expect(plugin.querySelector('[data-plugin-credentials]')?.textContent).toBe('Needsspecs'))
    expect(within(plugin).getAllByLabelText(/Not chosen yet/).length).toBeGreaterThan(0)
  })

  it('expanded, opens the picker to choose one, and to change the chosen one', async () => {
    declare({ repositories: [repo(), repo({ role: 'site', state: 'ready', ...chosen })] })
    renderTab()
    const specs = await line('specs')
    expect(specs.textContent).toContain('Not chosen yet')
    const site = document.querySelector<HTMLElement>('[data-plugin-repository="site"]')!
    expect(site.textContent).toContain('acme/specs')
    fireEvent.click(within(site).getByRole('button', { name: 'Change the site repository' }))
    expect(await screen.findByRole('dialog', { name: 'Choose the site repository' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(specs).getByRole('button', { name: 'Choose the specs repository' }))
    expect(await screen.findByRole('dialog', { name: 'Choose the specs repository' })).toBeTruthy()
  })

  it('opens GitHub for access, and tries a required connector that failed again', async () => {
    declare({ mcp: [{ server: 'ledger', description: 'Books', state: 'error', message: 'x', mcpProviderId: 'p-ledger' }], repositories: [repo({ state: 'needs_access', ...chosen })] })
    renderTab()
    const specs = await line('specs')
    fireEvent.click(within(specs).getByRole('button', { name: 'Allow access' }))
    expect(openAccess).toHaveBeenCalledWith('acme')
    expect(screen.getByText('Required').title).toBe('Books')
    fireEvent.click(screen.getByRole('button', { name: 'Try ledger again' }))
    expect(connect).toHaveBeenCalledWith('p-ledger')
  })

  it('signed out, one sign-in under the lines; nothing is chosen before it', async () => {
    declare({ repositories: [repo(), repo({ role: 'shop', chosen: false, state: 'needs_sign_in', ...chosen })] }, null)
    renderTab()
    const specs = await line('specs')
    await waitFor(() => expect(within(specs).getByRole('button', { name: 'Choose the specs repository' }).getAttribute('aria-disabled')).toBe('true'))
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to GitHub' }))
    await waitFor(() => expect(signIn).toHaveBeenCalledTimes(1))
  })

  it('on an agent shared to use only, the choice is its owner’s and nothing is left to do', async () => {
    declare({ canChoose: false, repositories: [repo(), repo({ role: 'site', state: 'ready', ...chosen })] })
    renderTab()
    const specs = await line('specs')
    expect(specs.textContent).toContain('The agent’s owner chooses it')
    expect(screen.queryByRole('button', { name: /the (specs|site) repository/ })).toBeNull()
    expect(document.querySelector('[data-plugin-credentials]')).toBeNull()
  })
})
