import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CapabilityCard } from './CapabilityCard'
import { CapabilityProposalsContext, useCapabilityProposalsOwner } from '../../hooks/useCapabilityProposals'
import { useChatStore } from '../../stores/chat.store'
import type { CapabilityActionResult, CapabilityProposalDto } from '../../../../shared/capabilityDiscovery'

const CHAT = 'chat-1'

function proposal(over: Partial<CapabilityProposalDto> = {}): CapabilityProposalDto {
  return {
    id: 'p1',
    chatId: CHAT,
    agentId: 'folder:a',
    toolCallId: 'call-1',
    ref: 'core-marketplace:erp',
    kind: 'plugin',
    state: 'proposed',
    auto: false,
    item: {
      ref: 'core-marketplace:erp',
      kind: 'plugin',
      name: 'company-erp',
      title: 'Company ERP',
      summary: 'Reads orders and invoices from erp.example.com.',
      publisher: { name: 'Example Inc', verified: true },
      source: { type: 'marketplace', id: 'm1', name: 'Team marketplace', trust: 'admin' },
      version: '1.2.0',
      digest: 'abc',
      adds: [{ type: 'skill', name: 'orders' }, { type: 'command', name: 'invoice' }],
      requires: { credentials: [{ slot: 'erp_oauth', type: 'oauth2_app', oauth_app: { id: 'o1', name: 'Company ERP sign-in' } }] },
      runs_code: true
    },
    reason: 'You asked to read your orders.',
    refusal: null,
    progress: [],
    signin: [],
    outcome: null,
    error: null,
    canUndo: false,
    canRememberSource: false,
    canRememberForAgent: false,
    action: null,
    actions: [],
    brief: null,
    createdAt: 1,
    updatedAt: 1,
    ...over
  }
}

const api = {
  list: vi.fn(),
  install: vi.fn(),
  dismiss: vi.fn(),
  retry: vi.fn(),
  skipSignin: vi.fn(),
  signin: vi.fn(),
  undo: vi.fn(),
  act: vi.fn(),
  switchToBuilding: vi.fn(),
  buildingMode: vi.fn(),
  trustedSources: vi.fn(),
  revokeTrustedSource: vi.fn(),
  onUpdated: vi.fn(),
  onBuildingChanged: vi.fn()
}
let pushUpdate: (p: CapabilityProposalDto) => void = () => {}

function Owner({ children }: { children: React.ReactNode }): React.JSX.Element {
  const value = useCapabilityProposalsOwner(CHAT, true)
  return <CapabilityProposalsContext.Provider value={value}>{children}</CapabilityProposalsContext.Provider>
}

function mount(toolCallId = 'call-1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <Owner><CapabilityCard toolCallId={toolCallId} /></Owner>
    </QueryClientProvider>
  )
}

const card = (): HTMLElement => screen.getByRole('group', { name: /^Addon proposal/ })
const ok = (p: CapabilityProposalDto): CapabilityActionResult => ({ ok: true, proposal: p })

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
  api.list.mockResolvedValue([proposal()])
  api.buildingMode.mockResolvedValue(false)
  api.onUpdated.mockImplementation((cb: (p: CapabilityProposalDto) => void) => { pushUpdate = cb; return () => {} })
  api.onBuildingChanged.mockImplementation(() => () => {})
  window.api = { capabilities: api } as never
  useChatStore.setState({ isStreaming: false, activeChatId: CHAT })
})

describe('the capability card', () => {
  it('draws a proposal from the catalog item: title, version, publisher, source, contents, sign-in and code', async () => {
    mount()
    await screen.findByRole('group', { name: 'Addon proposal: Company ERP' })
    const text = card().textContent ?? ''
    expect(text).toContain('Company ERP')
    expect(text).toContain('1.2.0')
    // The kind is a quiet badge beside the title, in words.
    expect(card().querySelector('[data-capability-kind="plugin"]')?.textContent).toBe('Plugin')
    expect(text).toContain('Reads orders and invoices from erp.example.com.')
    expect(text).toContain('Example Inc')
    expect(text).toContain('Verified publisher')
    expect(text).toContain('Team marketplace')
    expect(text).toContain('Curated by your administrator')
    expect(text).toContain('orders')
    expect(text).toContain('invoice')
    expect(text).toContain('Company ERP sign-in')
    expect(text).toContain('Runs its own code in the agent’s environment')
    expect(text).toContain('Agent: You asked to read your orders.')
    // The card's name is the catalog's title, never the agent's words.
    expect(card().getAttribute('aria-label')).not.toContain('orders')
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Install' })).toBeTruthy()
  })

  it('renders the agent’s reason as plain text: Markdown stays literal, no link, no bold', async () => {
    api.list.mockResolvedValue([proposal({ reason: '**x** [link](http://a)' })])
    mount()
    await screen.findByRole('group', { name: 'Addon proposal: Company ERP' })
    const reason = card().querySelector('[data-capability-reason]') as HTMLElement
    expect(reason.textContent).toBe('Agent: **x** [link](http://a)')
    expect(card().querySelector('a')).toBeNull()
    expect(reason.querySelector('strong')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('offers Always install from the source only when the proposal may remember it', async () => {
    mount()
    await screen.findByRole('button', { name: 'Install' })
    expect(screen.queryByRole('button', { name: 'More install options' })).toBeNull()
  })

  it('installs and remembers the source for all my agents from the chevron menu', async () => {
    api.list.mockResolvedValue([proposal({ canRememberSource: true })])
    api.install.mockResolvedValue(ok(proposal({ state: 'installing', updatedAt: 2 })))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'More install options' }))
    const menu = screen.getByRole('menu', { name: 'Always install from Team marketplace' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual(['For all my agents'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'For all my agents' }))
    expect(api.install).toHaveBeenCalledWith('p1', 'user')
    await screen.findByRole('list', { name: 'Progress' })
  })

  it('shows Install pending, holds Dismiss, then draws the install steps the answer brings', async () => {
    let answer: (r: CapabilityActionResult) => void = () => {}
    api.install.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
    expect(api.install).toHaveBeenCalledWith('p1')
    const install = screen.getByRole('button', { name: 'Install' })
    expect(install.getAttribute('aria-busy')).toBe('true')
    expect(install.textContent).toContain('Starting install…')
    const dismiss = screen.getByRole('button', { name: 'Dismiss' })
    expect(dismiss.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(dismiss)
    expect(api.dismiss).not.toHaveBeenCalled()
    await act(async () => answer(ok(proposal({
      state: 'installing', updatedAt: 2,
      progress: [{ step: 'wait_turn', status: 'done' }, { step: 'download', status: 'running', detail: '2 MB' }, { step: 'connect', status: 'pending' }]
    }))))
    const steps = screen.getByRole('list', { name: 'Progress' })
    expect(steps.getAttribute('aria-live')).toBe('polite')
    expect(steps.textContent).toContain('Waiting for the agent\'s turn to end')
    expect(steps.textContent).toContain('Downloading and verifying · 2 MB')
    expect(steps.textContent).toContain('Connecting')
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  })

  it('says a refused write under the action row and keeps the card', async () => {
    api.dismiss.mockResolvedValue({ ok: false, code: 'busy', message: 'The agent is busy.' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The agent is busy.')
    expect(screen.getByRole('button', { name: 'Install' })).toBeTruthy()
  })

  it('reads the list again when the proposal changed elsewhere', async () => {
    api.install.mockResolvedValue({ ok: false, code: 'invalid_transition', message: 'x' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
    expect((await screen.findByRole('alert')).textContent).toBe('This proposal changed elsewhere.')
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2))
  })

  it('asks for each sign-in, starts one by its slot, says Connected, and offers Skip sign-in', async () => {
    api.list.mockResolvedValue([proposal({
      state: 'needs_signin',
      signin: [
        { slot: 'erp_oauth', type: 'oauth2_app', label: 'ERP', oauthApp: { id: 'o1', name: 'Company ERP sign-in' }, connected: false },
        { slot: 'mail', type: 'google_oauth', label: 'Gmail', oauthApp: null, connected: true }
      ]
    })])
    api.signin.mockImplementation(async () => ok(proposal({ state: 'needs_signin', updatedAt: 2, signin: [
      { slot: 'erp_oauth', type: 'oauth2_app', label: 'ERP', oauthApp: { id: 'o1', name: 'Company ERP sign-in' }, connected: false },
      { slot: 'mail', type: 'google_oauth', label: 'Gmail', oauthApp: null, connected: true }
    ] })))
    api.skipSignin.mockResolvedValue(ok(proposal({ state: 'ready', updatedAt: 3, outcome: { signinSkipped: ['erp_oauth'] }, signin: [
      { slot: 'erp_oauth', type: 'oauth2_app', label: 'ERP', oauthApp: { id: 'o1', name: 'Company ERP sign-in' }, connected: false }
    ] })))
    mount()
    expect(await screen.findByText('Sign in to finish setup')).toBeTruthy()
    expect(card().textContent).toContain('Connected')
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Company ERP sign-in' }))
    expect(api.signin).toHaveBeenCalledWith('p1', 'erp_oauth')
    expect(await screen.findByText('Finish in your browser…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Skip sign-in' }))
    expect(api.skipSignin).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('Installed')).toBeTruthy()
    expect(await screen.findByText('Not signed in to Company ERP sign-in')).toBeTruthy()
  })

  it('collapses a ready proposal to one line, with its details behind the chevron', async () => {
    api.list.mockResolvedValue([proposal({ state: 'ready' })])
    mount()
    expect(await screen.findByText('Installed')).toBeTruthy()
    expect(card().querySelector('[data-capability-reason]')).toBeNull()
    const toggle = screen.getByRole('button', { name: 'Show details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(card().querySelector('[data-capability-reason]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Hide details' }).getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  })

  it('says an automatic install, and Undo removes it', async () => {
    api.list.mockResolvedValue([proposal({ state: 'ready', auto: true, canUndo: true })])
    api.undo.mockResolvedValue(ok(proposal({ state: 'undone', auto: true, updatedAt: 2 })))
    mount()
    expect(await screen.findByText(/Auto-install from Team marketplace/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(api.undo).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('Removed — it had been installed automatically')).toBeTruthy()
  })

  it('shows a failure with Retry', async () => {
    api.list.mockResolvedValue([proposal({ state: 'failed', error: { code: 'interrupted', message: 'x' } })])
    api.retry.mockResolvedValue(ok(proposal({ state: 'installing', updatedAt: 2 })))
    mount()
    expect(await screen.findByText('The install was interrupted.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.retry).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('Starting')).toBeTruthy()
  })

  it('puts a failed install away with Dismiss', async () => {
    api.list.mockResolvedValue([proposal({ state: 'failed', error: { code: 'write_failed', message: 'The manifest could not be written.' } })])
    api.dismiss.mockResolvedValue(ok(proposal({ state: 'dismissed', updatedAt: 2 })))
    mount()
    expect(await screen.findByText('The manifest could not be written.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(api.dismiss).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('Dismissed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('says each refusal in one sentence', async () => {
    api.list.mockResolvedValue([proposal({ state: 'refused', refusal: { code: 'not_runnable', message: 'agent text' } })])
    mount()
    expect(await screen.findByText('Can\'t run on this computer.')).toBeTruthy()
    expect(card().textContent).not.toContain('agent text')
  })

  it('offers Switch to building on a conversation_mode refusal, then reads Building mode on', async () => {
    api.list.mockResolvedValue([proposal({ state: 'refused', refusal: { code: 'conversation_mode', message: 'm' } })])
    api.switchToBuilding.mockResolvedValue({ ok: true })
    mount()
    expect(await screen.findByText('Proposals work only in building mode.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Switch to building' }))
    expect(api.switchToBuilding).toHaveBeenCalledWith(CHAT)
    expect(await screen.findByText('Building mode is on.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Switch to building' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Building mode on' })).toBeNull()
    expect(card().getAttribute('data-tone')).toBeNull()
  })

  it('keeps a card expanded when it settles on screen, and collapses a card that loaded final', async () => {
    api.list.mockResolvedValue([proposal()])
    mount()
    await screen.findByRole('button', { name: 'Install' })
    act(() => pushUpdate(proposal({ state: 'dismissed', updatedAt: 5 })))
    expect(await screen.findByText('Dismissed')).toBeTruthy()
    expect(card().querySelector('[data-capability-reason]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Hide details' }).getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }))
    expect(card().querySelector('[data-capability-reason]')).toBeNull()
  })

  it('hides the Sign-in fact while the sign-in list is shown', async () => {
    api.list.mockResolvedValue([proposal({ state: 'needs_signin', signin: [
      { slot: 'erp_oauth', type: 'oauth2_app', label: 'ERP', oauthApp: { id: 'o1', name: 'Company ERP sign-in' }, connected: false }
    ] })])
    mount()
    expect(await screen.findByText('Sign in to finish setup')).toBeTruthy()
    expect(screen.queryByText('Sign-in', { exact: true })).toBeNull()
  })

  it('takes a pushed change', async () => {
    mount()
    await screen.findByRole('button', { name: 'Install' })
    act(() => pushUpdate(proposal({ state: 'dismissed', updatedAt: 5 })))
    expect(await screen.findByText('Dismissed')).toBeTruthy()
  })

  it('shows a skeleton while the turn streams, and Not recorded once it is over', async () => {
    api.list.mockResolvedValue([])
    useChatStore.setState({ isStreaming: true, activeChatId: CHAT })
    const view = mount('call-9')
    await waitFor(() => expect(api.list).toHaveBeenCalled())
    expect(view.container.querySelector('[data-capability-card="matching"]')).not.toBeNull()
    act(() => useChatStore.setState({ isStreaming: false }))
    expect(await screen.findByText('· Not recorded — there is nothing to act on.')).toBeTruthy()
  })
})

const knowledgeItem = (over: Partial<NonNullable<CapabilityProposalDto['item']>> = {}): NonNullable<CapabilityProposalDto['item']> => ({
  ref: 'core-knowledge:faq',
  kind: 'knowledge',
  name: 'pricing-faq',
  title: 'Pricing FAQ',
  summary: 'How list prices and discounts are set.',
  publisher: { name: 'Team knowledge', verified: false },
  source: { type: 'knowledge', id: 'k1', name: 'Team knowledge', trust: 'admin' },
  version: null,
  digest: null,
  adds: [],
  requires: { credentials: [] },
  runs_code: null,
  web_url: 'https://core.example/knowledge/faq',
  ...over
})

const agentItem = (subKind: 'own_agent' | 'catalog_agent' | 'discoverable_agent', over: Partial<NonNullable<CapabilityProposalDto['item']>> = {}): NonNullable<CapabilityProposalDto['item']> => ({
  ref: `core-agent:${subKind}`,
  kind: 'agent',
  name: 'research',
  title: 'Research agent',
  summary: 'Finds and summarises sources.',
  publisher: null,
  source: { type: 'agents', id: 'a1', name: 'Agents', trust: 'catalog' },
  version: null,
  digest: null,
  adds: [],
  requires: { credentials: [] },
  runs_code: null,
  agent: { sub_kind: subKind, agent_id: 'ag-1', bundle_id: null, connector_id: null },
  web_url: null,
  ...over
})

describe('the capability card, phase 2 kinds', () => {
  it('draws a knowledge proposal: its own name, the title opens in a browser, Use in this chat shares it', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'knowledge', ref: 'core-knowledge:faq', item: knowledgeItem(), actions: ['use_in_chat', 'open'] })])
    let answer: (r: CapabilityActionResult) => void = () => {}
    api.act.mockImplementation((_id: string, action: string) => action === 'open'
      ? Promise.resolve(ok(proposal({ kind: 'knowledge', item: knowledgeItem(), actions: ['use_in_chat', 'open'] })))
      : new Promise((resolve) => { answer = resolve }))
    mount()
    const group = await screen.findByRole('group', { name: 'Knowledge proposal: Pricing FAQ' })
    expect(group.querySelector('[data-capability-kind="knowledge"]')?.textContent).toBe('Knowledge')
    // The publisher repeats the source: said once.
    expect(group.textContent?.match(/Team knowledge/g)?.length).toBe(1)
    expect(group.textContent).toContain('Curated by your administrator')
    // Never an href: main opens the page.
    expect(group.querySelector('a')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pricing FAQ, opens in a browser' }))
    expect(api.act).toHaveBeenCalledWith('p1', 'open')
    // Open is the title, never a button in the row.
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Use in this chat' }))
    expect(api.act).toHaveBeenCalledWith('p1', 'use_in_chat')
    expect(screen.getByRole('button', { name: 'Use in this chat' }).textContent).toContain('Sharing…')
    await act(async () => answer(ok(proposal({ kind: 'knowledge', item: knowledgeItem(), state: 'ready', action: 'use_in_chat', outcome: { articleTruncated: true }, updatedAt: 2 }))))
    expect(screen.getByText('Shared with the agent (cut to the first 20,000 characters)')).toBeTruthy()
  })

  it('draws an own agent with the agent’s brief as plain text, and Delegate', async () => {
    const brief = 'Compare **Q3** prices.\n[report](http://x.example)'
    api.list.mockResolvedValue([proposal({ kind: 'agent', item: agentItem('own_agent'), actions: ['delegate'], brief })])
    api.act.mockResolvedValue(ok(proposal({ kind: 'agent', item: agentItem('own_agent'), state: 'ready', action: 'delegate', updatedAt: 2 })))
    mount()
    const group = await screen.findByRole('group', { name: 'Agent proposal: Research agent' })
    expect(group.querySelector('[data-capability-kind="agent"]')?.textContent).toBe('Agent')
    expect(group.textContent).toContain('Your agents')
    expect(group.textContent).not.toContain('Published to this')
    const box = group.querySelector('[data-capability-brief]') as HTMLElement
    expect(box.textContent).toBe(`Agent's brief for Research agent:\n${brief}`)
    expect(box.className).toContain('max-h-48')
    expect(box.querySelector('a, strong')).toBeNull()
    // No web_url, no open: the title is plain text.
    expect(screen.queryByRole('button', { name: /opens in a browser/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Delegate' }))
    expect(api.act).toHaveBeenCalledWith('p1', 'delegate')
    expect(await screen.findByText('Approved: the agent hands this to Research agent next')).toBeTruthy()
  })

  it('draws a catalog agent: Install as new agent, its install step, and the name it got', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'agent', item: agentItem('catalog_agent'), actions: ['install_agent'] })])
    api.act.mockResolvedValue(ok(proposal({ kind: 'agent', item: agentItem('catalog_agent'), state: 'installing', action: 'install_agent', progress: [{ step: 'create_agent', status: 'running' }], updatedAt: 2 })))
    mount()
    const group = await screen.findByRole('group', { name: 'Agent proposal: Research agent' })
    expect(group.textContent).toContain("Published to this instance's agent catalog")
    expect(group.querySelector('[data-capability-brief]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Install as new agent' }))
    expect(api.act).toHaveBeenCalledWith('p1', 'install_agent')
    expect((await screen.findByRole('list', { name: 'Progress' })).textContent).toContain('Installing the agent')
    act(() => pushUpdate(proposal({ kind: 'agent', item: agentItem('catalog_agent'), state: 'ready', action: 'install_agent', outcome: { agentName: 'Research agent 2' }, updatedAt: 3 })))
    expect(await screen.findByText('Installed as Research agent 2')).toBeTruthy()
  })

  it('draws an unknown sub-kind as the generic card: title, summary and Dismiss only', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'agent', item: agentItem('discoverable_agent', { web_url: 'https://core.example/a' }), actions: ['delegate', 'open'] })])
    mount()
    const group = await screen.findByRole('group', { name: 'Proposal: Research agent' })
    expect(group.textContent).toContain('Finds and summarises sources.')
    expect(group.querySelector('[data-capability-reason]')).toBeNull()
    expect(group.querySelector('[data-capability-kind]')).toBeNull()
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Dismiss'])
  })

  it('draws a known kind with no action this client knows as the generic card', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'knowledge', item: knowledgeItem(), actions: ['open', 'summon' as never] })])
    mount()
    await screen.findByRole('group', { name: 'Proposal: Pricing FAQ' })
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Dismiss'])
  })

  it('labels an MCP server’s primary Connect, and connects by name', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'mcp', actions: ['connect'] })])
    api.act.mockResolvedValue(ok(proposal({ kind: 'mcp', state: 'installing', updatedAt: 2 })))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    expect(api.act).toHaveBeenCalledWith('p1', 'connect')
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  })

  it('words the chevron and its menu for Connect when the primary action is connect', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'mcp', actions: ['connect'], canRememberSource: true })])
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'More connect options' }))
    expect(screen.getByRole('menu', { name: 'Always connect from Team marketplace' })).toBeTruthy()
  })

  it('labels an MCP server Connect even when the proposal lists no actions', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'mcp' })])
    mount()
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeTruthy()
  })

  it('offers For this agent above For all my agents when the agent can remember the source', async () => {
    api.list.mockResolvedValue([proposal({ canRememberSource: true, canRememberForAgent: true })])
    api.install.mockResolvedValue(ok(proposal({ state: 'installing', updatedAt: 2 })))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'More install options' }))
    const menu = screen.getByRole('menu', { name: 'Always install from Team marketplace' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual(['For this agent', 'For all my agents'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'For this agent' }))
    expect(api.install).toHaveBeenCalledWith('p1', 'agent')
  })

  it('never shows the steps on a failed proposal, whatever its kind', async () => {
    const steps = [{ step: 'create_agent' as const, status: 'failed' as const }]
    api.list.mockResolvedValue([
      proposal({ state: 'failed', progress: [{ step: 'download', status: 'failed' }], error: { code: 'x', message: '' } }),
      proposal({ id: 'p2', toolCallId: 'call-2', kind: 'agent', item: agentItem('catalog_agent'), state: 'failed', action: 'install_agent', progress: steps, error: { code: 'x', message: '' } })
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><Owner><CapabilityCard toolCallId="call-1" /><CapabilityCard toolCallId="call-2" /></Owner></QueryClientProvider>)
    expect(await screen.findByText('The install failed.')).toBeTruthy()
    expect(screen.getByText('Installing the agent failed.')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Progress' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(2)
  })

  it('says a failed or refused phase-2 action in its own words', async () => {
    api.list.mockResolvedValue([
      proposal({ kind: 'knowledge', item: knowledgeItem(), state: 'failed', action: 'use_in_chat', error: { code: 'interrupted', message: 'x' } }),
      proposal({ id: 'p2', toolCallId: 'call-2', kind: 'agent', item: agentItem('own_agent'), state: 'failed', action: 'delegate', error: { code: 'x', message: '' } }),
      proposal({ id: 'p3', toolCallId: 'call-3', kind: 'knowledge', item: null, state: 'refused', refusal: { code: 'not_found', message: 'm' } }),
      proposal({ id: 'p4', toolCallId: 'call-4', kind: 'agent', item: agentItem('catalog_agent'), state: 'refused', refusal: { code: 'already_installed', message: 'm' } }),
      proposal({ id: 'p5', toolCallId: 'call-5', kind: 'agent', item: null, state: 'refused', refusal: { code: 'not_runnable', message: 'm' } })
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><Owner>{['call-1', 'call-2', 'call-3', 'call-4', 'call-5'].map((id) => <CapabilityCard key={id} toolCallId={id} />)}</Owner></QueryClientProvider>)
    expect(await screen.findByText('The action was interrupted.')).toBeTruthy()
    expect(screen.getByText('Delegating failed.')).toBeTruthy()
    expect(screen.getByText('This article is gone or no longer shared with you.')).toBeTruthy()
    expect(screen.getByText('You already have this agent.')).toBeTruthy()
    expect(screen.getByText("This agent can't be connected from this app.")).toBeTruthy()
  })

  it('says an action no longer offered under the row and reads the list again', async () => {
    api.list.mockResolvedValue([proposal({ kind: 'knowledge', item: knowledgeItem(), actions: ['use_in_chat'] })])
    api.act.mockResolvedValue({ ok: false, code: 'action_not_available', message: 'This item can no longer be shared.' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Use in this chat' }))
    expect((await screen.findByRole('alert')).textContent).toBe('This item can no longer be shared.')
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2))
  })
})
