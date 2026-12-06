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
    expect(within(menu).getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual(['For this agent', 'For all my agents'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'For all my agents' }))
    expect(api.install).toHaveBeenCalledWith('p1', 'user')
    await screen.findByRole('list', { name: 'Install progress' })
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
    const steps = screen.getByRole('list', { name: 'Install progress' })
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
