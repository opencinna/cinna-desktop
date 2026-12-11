import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginNeedsDto, PluginRepoNeedDto } from '../../../../shared/pluginNeeds'
import { SETUP_WAITING_SENTENCE } from '../../../../shared/pluginNeeds'
import type { GithubNeedDto, GithubStatusDto } from '../../../../shared/github'

/**
 * The composer's plugin setup checklist, through the real ChatInput: the steps of each plugin that
 * declares a repository or an MCP server, what each step does, × and its return, Continue, and the
 * GitHub and credential rows it stands in for.
 */

const AGENT = 'agent-1'
const repo = (over: Partial<PluginRepoNeedDto> = {}): PluginRepoNeedDto => ({
  role: 'specs', declaredUrl: null, url: null, chosen: true, ownerHint: 'acme', owner: null, name: null, access: 'read',
  description: 'Where the specs live', state: 'needs_choice', ...over
})
const fixed = (over: Partial<PluginRepoNeedDto> = {}): PluginRepoNeedDto =>
  repo({ role: 'shop', declaredUrl: 'https://github.com/acme/shop', url: 'https://github.com/acme/shop', chosen: false, ownerHint: null, owner: 'acme', name: 'shop', description: null, state: 'needs_access', ...over })
const need = (over: Partial<PluginNeedsDto> = {}): PluginNeedsDto => ({ plugin: 'erp', entryUuid: 'e-1', canChoose: true, mcp: [], repositories: [], ...over })
const server = (over: Record<string, unknown> = {}): PluginNeedsDto['mcp'][number] => ({ server: 'tracker', description: null, state: 'needs_sign_in', step: 'oauth', mcpProviderId: 'p-1', ...over }) as never
const signedOut: GithubStatusDto = { account: null, device: null, needs: [], dismissed: [] }
const connected = (needs: GithubNeedDto[] = []): GithubStatusDto => ({ account: { login: 'me', state: 'connected', coverage: [], coverageFetchedAt: 1 }, device: null, needs, dismissed: [] })
const missing = (plugin: string, ...slots: string[]): Record<string, unknown> => ({ plugin, entryUuid: 'e', problem: null, credentials: slots.map((slot) => ({ slot, type: 'api_token', description: null, filled: false, attachment: null })) })

let needs: PluginNeedsDto[]
let status: GithubStatusDto
let pluginCredentials: Array<Record<string, unknown>>
let chatDetail: Record<string, unknown>
const runStart = vi.fn(async (_input: unknown) => ({ ok: true }))
const list = vi.fn(async () => ({ ok: true, value: needs }))
const setRepository = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, name: 'erp', archiveSha256: 'x', next: null }))
const openAccess = vi.fn(async (_owner: string | null): Promise<unknown> => ({ ok: true, value: null }))
const connect = vi.fn(async (_id: string): Promise<unknown> => ({ success: true, status: 'awaiting-auth' }))
const signIn = vi.fn(async () => ({ ok: true, value: { userCode: 'ABCD-1234', verificationUri: '', expiresAt: 0, state: 'pending' } }))
const listRepos = vi.fn(async () => ({ ok: true, value: { repos: [{ fullName: 'acme/specs', url: 'https://github.com/acme/specs', private: true }], truncated: false } }))

function namespace(methods: Record<string, unknown>): unknown {
  return new Proxy(methods, {
    get: (target, method: string) => method in target ? target[method] : method.startsWith('on') ? () => () => undefined : async () => []
  })
}
const agents = [{
  id: AGENT, name: 'Invoices', description: null, protocol: 'a2a', cardUrl: 'x', endpointUrl: null, protocolInterfaceUrl: null, protocolInterfaceVersion: null,
  hasAccessToken: false, cardData: null, skills: null, enabled: true, source: 'local', remoteTargetType: null, remoteTargetId: null, remoteMetadata: null,
  localPath: null, localRootId: null, driver: 'acp', capabilities: { attachments: 'none', commands: 'card', auth: 'none' }, readiness: null, createdAt: new Date()
}]
const folder = (): Record<string, unknown> => ({
  id: AGENT, name: 'Invoices', kind: 'kit', skills: [], credentials: [], pluginCredentials, findings: [], readiness: 'ready', readinessReason: null, runtime: null,
  resolvedRuntime: { engine: 'claude', credentialId: null, source: 'default', choice: null, conflict: null }
})
;(window as unknown as { api: unknown }).api = new Proxy({}, {
  get(_t, ns: string) {
    if (ns === 'agents') return namespace({ list: async () => agents, checkReadiness: async () => null })
    if (ns === 'chat') return namespace({ get: async () => chatDetail })
    if (ns === 'run') return namespace({ start: runStart })
    if (ns === 'localAgents') return namespace({ list: async () => ({ agents: [folder()], errors: [] }) })
    if (ns === 'engine') return namespace({ defaultRuntime: async () => ({ engine: 'claude' }) })
    if (ns === 'sessionTelemetry') return namespace({ get: async () => ({ ok: true, telemetry: null }) })
    if (ns === 'pluginNeeds') return namespace({ list, setRepository })
    if (ns === 'github') return namespace({ status: async () => ({ ok: true, value: status }), openAccess, signIn, listRepos })
    if (ns === 'mcp') return namespace({ connect })
    return namespace({})
  }
})
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const { ChatInput } = await import('./ChatInput')
const { setupWaitingSince, PLUGIN_SETUP_CONTINUE_MESSAGE } = await import('./composerPluginSetup')
const { checklistLines, usePluginSetupStore } = await import('../../stores/pluginSetup.store')
const { useComposerDraftStore } = await import('../../stores/composerDraft.store')
const { useSkillCredentialPromptStore } = await import('../../stores/skillCredentialPrompt.store')
const { useGithubNoticeStore } = await import('../../stores/githubNotice.store')
const { useAuthStore } = await import('../../stores/auth.store')
const { useChatStore } = await import('../../stores/chat.store')
const { useUIStore } = await import('../../stores/ui.store')

let client: QueryClient
function mount(props: Record<string, unknown> = { chatId: 'chat-1', onNewChatLike: vi.fn() }) {
  const wrapper = ({ children }: { children: ReactNode }): React.JSX.Element => createElement(QueryClientProvider, { client }, children)
  return render(createElement(ChatInput, props as unknown as Parameters<typeof ChatInput>[0]), { wrapper })
}
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
/** What main answers next, read again as after a push. */
async function refresh(): Promise<void> {
  await act(async () => { await Promise.all([['plugin-needs'], ['chat'], ['local-agents'], ['github']].map((queryKey) => client.invalidateQueries({ queryKey }))) })
  await settle()
}
const steps = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-plugin-step]')]
const keys = (): string[] => steps().map((step) => `${step.dataset.pluginStep}${step.dataset.stepDone === 'true' ? ' done' : ''}`)
const step = (key: string): HTMLElement => document.querySelector<HTMLElement>(`[data-plugin-step="${key}"]`)!
const row = (plugin = 'erp'): HTMLElement | null => document.querySelector(`[data-plugin-setup-row="${plugin}"]`)
const ready = (plugin = 'erp'): HTMLElement | null => document.querySelector(`[data-plugin-ready="${plugin}"]`)
const message = (role: string, content: string, parts: unknown = null, createdAt = new Date(), extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id: `${role}-${content}`, chatId: 'chat-1', role, content, parts, sortOrder: 0, createdAt, ...extra })
/** `turn` tells one waiting turn from another: each is a message of its own. */
const waitingTurn = (turn = 1, extra: Record<string, unknown> = {}): unknown[] => [message('user', `hi ${turn}`), message('assistant', `I can’t reach it. ${SETUP_WAITING_SENTENCE}`, null, new Date(), { id: `waiting-${turn}`, ...extra })]

beforeEach(() => {
  vi.clearAllMocks()
  needs = []
  status = connected()
  pluginCredentials = []
  chatDetail = { id: 'chat-1', agentId: AGENT, router: 'direct', modeId: null, providerId: null, modelId: null, messages: [] }
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['agents'], agents)
  useComposerDraftStore.setState({ drafts: {} })
  useSkillCredentialPromptStore.setState({ prompts: {}, settled: {} })
  useGithubNoticeStore.setState({ seen: {}, resolved: {} })
  usePluginSetupStore.setState({ seen: {}, dismissed: {}, outstanding: {}, ready: {} })
  useChatStore.setState({ pendingUserMessage: null } as never)
  useAuthStore.getState().setCurrentUser({ id: 'alice', type: 'cinna_user', username: 'alice', displayName: 'Alice', hasPassword: false, cinnaServerUrl: 'https://core.test' })
})
afterEach(() => { useAuthStore.getState().setCurrentUser(null) })

describe('the steps', () => {
  it('one row, open, with its steps grouped and in order', async () => {
    pluginCredentials = [missing('erp', 'erp.example.com')]
    needs = [need({
      mcp: [server(), server({ server: 'mail', step: 'env' })],
      repositories: [repo(), fixed({ state: 'needs_sign_in' }), fixed({ role: 'site', name: 'site', state: 'needs_sign_in' }), fixed({ role: 'a', name: 'a', owner: 'Beta' }), fixed({ role: 'b', name: 'b', owner: 'beta' })]
    })]
    status = signedOut
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    expect(row()!.textContent).toBe('erp needs 6 more steps.')
    expect(keys()).toEqual(['credentials', 'mcp:tracker', 'mcp:mail', 'github', 'access:beta', 'choose:specs'])
    expect(step('credentials').textContent).toContain('Needs erp.example.com.')
    expect(within(step('credentials')).getByRole('button', { name: 'Finish setup' })).toBeTruthy()
    expect(step('access:beta').textContent).toContain('Beta/a and 1 more need access on GitHub.')
    expect(step('access:beta').querySelector('p')!.title).toContain('Beta/a, beta/b')
    expect(screen.getByRole('button', { name: 'Steps of erp' }).getAttribute('aria-expanded')).toBe('true')
    // Signed out, there is nothing to choose from yet.
    const choose = within(step('choose:specs')).getByRole('button', { name: 'Choose…' })
    expect(choose.getAttribute('aria-disabled')).toBe('true')
    expect(choose.title).toBe('Sign in to GitHub first')
    fireEvent.click(choose)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a finished step keeps its line, checked, until the list ends', async () => {
    needs = [need({ mcp: [server()], repositories: [repo()] })]
    mount()
    await waitFor(() => expect(keys()).toEqual(['mcp:tracker', 'choose:specs']))
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })], repositories: [repo()] })]
    await refresh()
    expect(keys()).toEqual(['mcp:tracker done', 'choose:specs'])
    expect(row()!.textContent).toBe('erp needs one more step.')
    expect(within(step('mcp:tracker')).getByLabelText('Done')).toBeTruthy()
    // Choosing one the app cannot reach yet: the access step joins, in its place.
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })], repositories: [repo({ state: 'needs_access', url: 'https://github.com/acme/specs', owner: 'acme', name: 'specs' })] })]
    await refresh()
    expect(keys()).toEqual(['mcp:tracker done', 'access:acme', 'choose:specs done'])
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })], repositories: [repo({ state: 'ready', url: 'https://github.com/acme/specs', owner: 'acme', name: 'specs' })] })]
    await refresh()
    expect(row()).toBeNull()
    expect(ready()!.textContent).toBe('erp is ready.')
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(ready()).toBeNull()
  })

  it('does not call a step done, nor the plugin ready, while GitHub cannot be read', () => {
    const access = { kind: 'github_access' as const, key: 'access:acme', owner: 'acme', repositories: [] }
    expect(checklistLines(need({ repositories: [fixed({ state: 'unknown' })] }), [], [access])).toEqual([{ step: access, done: false }])
    expect(checklistLines(need({ repositories: [fixed({ state: 'ready' })] }), [], [access])).toEqual([{ step: access, done: true }])
    const gone = { kind: 'mcp' as const, key: 'mcp:old', need: server({ server: 'old' }) }
    expect(checklistLines(need({ mcp: [server()] }), [], [gone])).toEqual([])
  })

  it('signs in to a connector from its step, and keeps what went wrong there', async () => {
    needs = [need({ mcp: [server()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    connect.mockResolvedValueOnce({ success: false, error: 'SdkError: fetch failed' })
    fireEvent.click(within(step('mcp:tracker')).getByRole('button', { name: 'Sign in' }))
    expect(connect).toHaveBeenCalledWith('p-1')
    await waitFor(() => expect(step('mcp:tracker').textContent).toContain('It could not reach the server.'))
    expect(step('mcp:tracker').querySelector('p')!.title).toBe('SdkError: fetch failed')
  })

  it('a connector that needs a value opens the agent’s Addons tab; one that failed is tried again', async () => {
    needs = [need({ mcp: [server({ server: 'mail', step: 'env' }), server({ state: 'error', step: undefined, message: 'Connection refused' })] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    expect(step('mcp:tracker').querySelector('p')!.title).toBe('Connection refused')
    fireEvent.click(within(step('mcp:tracker')).getByRole('button', { name: 'Try again' }))
    expect(connect).toHaveBeenCalledWith('p-1')
    await settle()
    fireEvent.click(within(step('mcp:mail')).getByRole('button', { name: 'Set up…' }))
    expect(useUIStore.getState()).toMatchObject({ agentPageTabRequest: 'addons', activeLocalAgentId: AGENT })
  })

  it('the GitHub sign-in shows its code in the same line, with Copy and Cancel', async () => {
    status = { ...signedOut, device: { userCode: 'ABCD-1234', verificationUri: '', expiresAt: 0, state: 'pending' } }
    needs = [need({ repositories: [fixed({ state: 'needs_sign_in' })] })]
    mount()
    await waitFor(() => expect(step('github')).toBeTruthy())
    expect(step('github').querySelector('p')!.textContent).toContain('Enter code ABCD-1234')
    expect(within(step('github')).getByRole('button', { name: 'Copy code' })).toBeTruthy()
    expect(within(step('github')).getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('Allow access opens that owner’s page, and a refusal stays in the line', async () => {
    needs = [need({ repositories: [fixed()] })]
    openAccess.mockResolvedValueOnce({ ok: false, error: 'Couldn’t open your browser.' })
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(within(step('access:acme')).getByRole('button', { name: 'Allow access' }))
    expect(openAccess).toHaveBeenCalledWith('acme')
    expect(await within(step('access:acme')).findByText('Couldn’t open your browser.')).toBeTruthy()
  })

  it('Choose… opens the picker, and choosing saves by the pin’s name', async () => {
    needs = [need({ repositories: [repo()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(within(step('choose:specs')).getByRole('button', { name: 'Choose…' }))
    const dialog = screen.getByRole('dialog', { name: 'Choose the specs repository' })
    fireEvent.click(await within(dialog).findByText('acme/specs'))
    await waitFor(() => expect(setRepository).toHaveBeenCalledWith(AGENT, 'erp', 'specs', 'https://github.com/acme/specs'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('notes are said beside the steps, never alone', async () => {
    needs = [need({ canChoose: false, repositories: [repo(), fixed({ state: 'unsupported_host' })] })]
    mount()
    await waitFor(() => expect(list).toHaveBeenCalled())
    await settle()
    expect(row()).toBeNull()
    needs = [need({ canChoose: false, mcp: [server(), server({ server: 'off', state: 'blocked', step: undefined, message: 'Turned off.' })], repositories: [repo()] })]
    await refresh()
    expect(row()!.textContent).toContain('needs one more step.')
    expect([...document.querySelectorAll('[data-plugin-note]')].map((note) => note.textContent)).toEqual(['off is not available. Turned off.', 'The agent’s owner chooses the specs repository.'])
  })

  it('one row per plugin, on the new-chat screen too, where the end offers no Continue', async () => {
    needs = [need({ mcp: [server()] }), need({ plugin: 'crm', entryUuid: 'e-2', mcp: [server()] })]
    mount({ chatId: null, draftKey: 'new', onNewChat: vi.fn(async () => true), selectedAgent: agents[0], routerInfo: { router: 'direct' }, pendingAgentIds: [AGENT], onNewChatLike: vi.fn() })
    await waitFor(() => expect(row('crm')).toBeTruthy())
    expect(row('erp')).toBeTruthy()
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })] }), needs[1]]
    await refresh()
    expect(ready('erp')).toBeTruthy()
    expect(row('crm')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
  })
})

describe('the rows it stands in for', () => {
  it('a plugin without the new keys keeps the skill-credentials row', async () => {
    pluginCredentials = [missing('old', 'old.example.com')]
    useSkillCredentialPromptStore.getState().raise(AGENT, ['plugin:old'])
    mount()
    expect(await screen.findByRole('button', { name: 'Dismiss skill credential prompt' })).toBeTruthy()
    expect(row('old')).toBeNull()
  })

  it('a plugin with them tells its credentials in the checklist only, even once put away', async () => {
    pluginCredentials = [missing('erp', 'a', 'b')]
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })] })]
    useSkillCredentialPromptStore.getState().raise(AGENT, ['plugin:erp'])
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    expect(step('credentials').textContent).toContain('Needs 2 credentials.')
    expect(screen.queryByRole('button', { name: 'Dismiss skill credential prompt' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    expect(row()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dismiss skill credential prompt' })).toBeNull()
  })

  it('hides the GitHub row only while the same step is on screen, and gives it back after ×', async () => {
    status = connected([
      { key: 'install:acme', kind: 'install', owner: 'acme', repos: ['acme/shop'], agentIds: [AGENT] },
      { key: 'install:beta', kind: 'install', owner: 'beta', repos: ['beta/x'], agentIds: [AGENT] }
    ])
    needs = [need({ repositories: [fixed()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    expect(await screen.findByText(/can’t reach beta\/x yet/)).toBeTruthy()
    expect(screen.queryByText(/can’t reach acme\/shop yet/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    expect(screen.getByText(/can’t reach acme\/shop yet/)).toBeTruthy()
  })

  it('hides the GitHub account row while its own sign-in step shows', async () => {
    status = { ...signedOut, needs: [{ key: 'account', kind: 'sign_in', agentIds: [AGENT] }] }
    needs = [need({ repositories: [fixed({ state: 'needs_sign_in' })] })]
    mount()
    await waitFor(() => expect(step('github')).toBeTruthy())
    expect(screen.getAllByRole('button', { name: 'Sign in to GitHub' })).toHaveLength(1)
  })
})

describe('Continue', () => {
  const finish = async (): Promise<void> => {
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })] })]
    await refresh()
    expect(ready()).toBeTruthy()
  }

  it('is offered when the turn waits, sends the fixed message, and hides GitHub’s own', async () => {
    chatDetail.messages = waitingTurn()
    needs = [need({ mcp: [server()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    useGithubNoticeStore.getState().resolve(`chat-1\n${AGENT}`)
    await finish()
    expect(screen.queryByText('GitHub is connected.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(runStart).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(runStart.mock.calls[0][0])).toContain(PLUGIN_SETUP_CONTINUE_MESSAGE)
    await waitFor(() => expect(ready()).toBeNull())
    expect(useGithubNoticeStore.getState().resolved).toEqual({})
  })

  it('is not offered when nothing waits, nor after a message sent since, nor while a turn runs', async () => {
    needs = [need({ mcp: [server()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    await finish()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    chatDetail = { ...chatDetail, messages: waitingTurn() }
    await refresh()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
    chatDetail = { ...chatDetail, messages: [...waitingTurn(), message('user', 'never mind')] }
    await refresh()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    expect(ready()).toBeTruthy()
    // A turn started: the row goes.
    chatDetail = { ...chatDetail, activeRunId: 'r-1' }
    await refresh()
    expect(ready()).toBeNull()
  })

  it('is not offered while streaming a turn that says it', async () => {
    chatDetail = { ...chatDetail, activeRunId: 'r-1', messages: waitingTurn() }
    needs = [need({ mcp: [server()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    await finish()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
  })

  it('×, then a later waiting turn brings the checklist back', async () => {
    needs = [need({ mcp: [server()] })]
    chatDetail.messages = waitingTurn(1)
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    expect(row()).toBeNull()
    await refresh()
    expect(row()).toBeNull()
    chatDetail = { ...chatDetail, messages: waitingTurn(2) }
    await refresh()
    expect(row()).toBeTruthy()
    // It stays once the turn no longer waits.
    chatDetail = { ...chatDetail, messages: [...waitingTurn(2), message('user', 'ok')] }
    await refresh()
    expect(row()).toBeTruthy()
  })
})

describe('review round', () => {
  const upToDate = (): PluginNeedsDto => need({ mcp: [server({ state: 'ready', step: undefined })] })
  const specs = (over: Partial<PluginRepoNeedDto> = {}): PluginRepoNeedDto => repo({ url: 'https://github.com/acme/specs', owner: 'acme', name: 'specs', ...over })

  it('says a lone access step by its repository, and what it is not asked of', async () => {
    needs = [need({ repositories: [fixed()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    expect(step('access:acme').querySelector('p')!.textContent).toBe('acme/shop needs access on GitHub.')
    expect(row()!.textContent).toBe('erp needs one more step.')
  })

  it('a connector still connecting keeps its step undone and the plugin from being ready', async () => {
    needs = [need({ mcp: [server()] })]
    mount()
    await waitFor(() => expect(keys()).toEqual(['mcp:tracker']))
    needs = [need({ mcp: [server({ state: 'ready', step: undefined, pending: true })] })]
    await refresh()
    expect(keys()).toEqual(['mcp:tracker'])
    expect(ready()).toBeNull()
    needs = [upToDate()]
    await refresh()
    expect(ready()).toBeTruthy()
  })

  it('a pending connector that raised no step still stops the ready row', async () => {
    needs = [need({ repositories: [repo()] })]
    mount()
    await waitFor(() => expect(keys()).toEqual(['choose:specs']))
    const pending = server({ state: 'ready', step: undefined, pending: true })
    needs = [need({ mcp: [pending], repositories: [specs({ state: 'ready' })] })]
    await refresh()
    expect(row()).toBeNull()
    expect(ready()).toBeNull()
    needs = [need({ mcp: [server({ state: 'ready', step: undefined })], repositories: [specs({ state: 'ready' })] })]
    await refresh()
    expect(ready()).toBeTruthy()
  })

  it('a GitHub sign-in already shown stays undone while the repositories cannot be read', async () => {
    needs = [need({ repositories: [fixed({ state: 'needs_sign_in' })] })]
    mount()
    await waitFor(() => expect(keys()).toEqual(['github']))
    needs = [need({ repositories: [fixed({ state: 'unknown' })] })]
    await refresh()
    expect(keys()).toEqual(['github'])
  })

  it('an unread repository counts as ready, but not for a step already shown', async () => {
    needs = [need({ repositories: [fixed({ state: 'unknown' })] })]
    mount()
    await waitFor(() => expect(list).toHaveBeenCalled())
    await settle()
    expect(row()).toBeNull()
    needs = [need({ repositories: [fixed()] })]
    await refresh()
    expect(keys()).toEqual(['access:acme'])
    needs = [need({ repositories: [fixed({ state: 'unknown' })] })]
    await refresh()
    expect(keys()).toEqual(['access:acme'])
    expect(ready()).toBeNull()
    needs = [need({ repositories: [fixed({ state: 'ready' })] })]
    await refresh()
    expect(ready()).toBeTruthy()
  })

  it('an unchosen repository the person cannot choose does not hold the ready row back', async () => {
    needs = [need({ canChoose: false, mcp: [server()], repositories: [repo()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    needs = [need({ canChoose: false, mcp: [server({ state: 'ready', step: undefined })], repositories: [repo()] })]
    await refresh()
    expect(ready()).toBeTruthy()
  })

  it('does not call access to an owner allowed once no repository of that owner is left', () => {
    const access = { kind: 'github_access' as const, key: 'access:acme', owner: 'acme', repositories: [] }
    expect(checklistLines(need({ repositories: [fixed({ state: 'ready' })] }), [], [access])).toEqual([{ step: access, done: true }])
    expect(checklistLines(need({ repositories: [fixed({ state: 'ready', owner: 'beta' })] }), [], [access])).toEqual([])
  })

  it('the access step takes the place of the GitHub account line it follows', () => {
    const account = { kind: 'github_account' as const, key: 'github', reconnect: false }
    const choose = { kind: 'choose' as const, key: 'choose:specs', need: repo(), ready: true }
    const access = { kind: 'github_access' as const, key: 'access:acme', owner: 'acme', repositories: [fixed()] }
    const now = need({ repositories: [fixed()] })
    expect(checklistLines(now, [access, choose], [account, choose]).map((line) => line.step.key)).toEqual(['access:acme', 'choose:specs'])
    // Nothing new after it: the done line stays until the list ends.
    expect(checklistLines(now, [choose], [account, choose]).map((line) => `${line.step.key}${line.done ? ' done' : ''}`)).toEqual(['github done', 'choose:specs'])
  })

  it('Continue waits while a checklist with steps is put away, and for the words of this agent only', async () => {
    chatDetail.messages = waitingTurn(1)
    needs = [need({ mcp: [server()] }), need({ plugin: 'crm', entryUuid: 'e-2', mcp: [server({ server: 'crm-tool', mcpProviderId: 'p-2' })] })]
    mount()
    await waitFor(() => expect(row('crm')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of crm' }))
    needs = [upToDate(), needs[1]]
    await refresh()
    expect(ready()).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    needs = [upToDate(), need({ plugin: 'crm', entryUuid: 'e-2', mcp: [server({ server: 'crm-tool', state: 'ready', step: undefined })] })]
    await refresh()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
    // The same words from another agent in the chat are not this agent waiting.
    chatDetail = { ...chatDetail, messages: waitingTurn(1, { sourceAgentId: 'someone-else' }) }
    await refresh()
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
  })

  it('× while a turn runs: the checklist returns when that turn ends waiting', async () => {
    needs = [need({ mcp: [server()] })]
    chatDetail = { ...chatDetail, activeRunId: 'r-1', messages: [message('user', 'go')] }
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    expect(row()).toBeNull()
    chatDetail = { ...chatDetail, activeRunId: null, messages: [message('user', 'go'), message('assistant', `x ${SETUP_WAITING_SENTENCE}`, null, new Date(Date.now() - 3_600_000), { id: 'waiting-late' })] }
    await refresh()
    expect(row()).toBeTruthy()
  })

  it('× on a waiting turn stays put until another one waits', async () => {
    needs = [need({ mcp: [server()] })]
    chatDetail.messages = waitingTurn(1)
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    await refresh()
    expect(row()).toBeNull()
  })

  it('× in one chat is not undone by an older waiting chat of the agent; only a new waiting message there brings it back', async () => {
    needs = [need({ mcp: [server()] })]
    chatDetail.messages = waitingTurn(1)
    const first = mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    first.unmount()
    // Another chat of the agent, already waiting before the ×: it stays put, and the mark stays.
    chatDetail = { ...chatDetail, id: 'chat-2', messages: waitingTurn(7) }
    const second = mount({ chatId: 'chat-2', onNewChatLike: vi.fn() })
    await settle()
    expect(row()).toBeNull()
    await refresh()
    expect(row()).toBeNull()
    second.unmount()
    // Back in the first chat the × still holds.
    chatDetail = { ...chatDetail, id: 'chat-1', messages: waitingTurn(1) }
    const again = mount()
    await settle()
    expect(row()).toBeNull()
    again.unmount()
    // A new waiting message in the second chat brings it back there.
    chatDetail = { ...chatDetail, id: 'chat-2', messages: waitingTurn(8) }
    mount({ chatId: 'chat-2', onNewChatLike: vi.fn() })
    await waitFor(() => expect(row()).toBeTruthy())
  })

  it('the ready row takes the checklist row’s place in one piece', async () => {
    needs = [need({ mcp: [server()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    const line = row()!.closest('li')
    needs = [upToDate()]
    await refresh()
    expect(ready()!.closest('li')).toBe(line)
    expect(document.querySelectorAll('[data-plugin-setup-row], [data-plugin-ready]')).toHaveLength(1)
  })

  it('only the first checklist opens by itself, and its line stays one line', async () => {
    needs = [need({ mcp: [server()] }), need({ plugin: 'crm', entryUuid: 'e-2', mcp: [server({ server: 'crm-tool', mcpProviderId: 'p-2' })] })]
    mount()
    await waitFor(() => expect(row('crm')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Steps of erp' }).getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: 'Steps of crm' }).getAttribute('aria-expanded')).toBe('false')
    // Open by itself, the sentence is still clamped; the user’s own toggle lets it wrap.
    const sentence = row('erp')!.closest('p')!
    expect(sentence.className).toContain('truncate')
    fireEvent.click(screen.getByRole('button', { name: 'Steps of crm' }))
    expect(row('crm')!.closest('p')!.className).not.toContain('truncate')
  })

  it('a × belongs to the profile that pressed it', async () => {
    needs = [need({ mcp: [server()] })]
    const view = mount()
    await waitFor(() => expect(row()).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup of erp' }))
    expect(row()).toBeNull()
    view.unmount()
    useAuthStore.getState().setCurrentUser({ id: 'bob', type: 'cinna_user', username: 'bob', displayName: 'Bob', hasPassword: false, cinnaServerUrl: 'https://core.test' })
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
  })

  it('an agent whose listing is unread is not said to be the owner’s to choose for', async () => {
    needs = [need({ canChoose: false, chooseUnknown: true, mcp: [server()], repositories: [repo()] })]
    mount()
    await waitFor(() => expect(row()).toBeTruthy())
    expect(document.querySelector('[data-plugin-note]')).toBeNull()
  })
})

describe('setupWaitingSince', () => {
  const at = new Date(1000)
  const says = (role: string, content: string, parts: unknown = null, extra: Record<string, unknown> = {}): never => message(role, content, parts, at, extra) as never
  const sentence = SETUP_WAITING_SENTENCE
  it('reads the sentence in the agent’s text and in a tool’s output', () => {
    expect(setupWaitingSince([says('user', 'go'), says('assistant', `x ${sentence}`, null, { id: 'm1' })])).toEqual({ id: 'm1', at: 1000 })
    expect(setupWaitingSince([says('user', 'go'), says('assistant', '', [{ kind: 'tool', text: '' }, { kind: 'tool_result', text: 'The repository is not chosen. ' }, { kind: 'tool_result', text: `${sentence}\n` }, { kind: 'text', text: 'Hm.' }], { id: 'm2' })])).toEqual({ id: 'm2', at: 1000 })
    expect(setupWaitingSince([says('user', 'go'), says('tool_call', sentence, null, { id: 'm3' }), says('assistant', 'Stopped.')])).toEqual({ id: 'm3', at: 1000 })
  })
  it('not in the user’s own words, a thought, a tool’s input, or before a later message', () => {
    expect(setupWaitingSince([says('user', sentence)])).toBeNull()
    expect(setupWaitingSince([says('user', 'go'), says('assistant', '', [{ kind: 'thinking', text: sentence }, { kind: 'tool', text: sentence }])])).toBeNull()
    expect(setupWaitingSince([says('assistant', sentence), says('user', 'ok'), says('assistant', 'Done.')])).toBeNull()
    expect(setupWaitingSince([says('assistant', sentence), says('system', 'GitHub is connected')])).toBeNull()
    expect(setupWaitingSince(undefined)).toBeNull()
  })
  it('not in the helper’s own source, printed by a tool', () => {
    const source = readFileSync('resources/cinna-agent-kit/templates/agent/scripts/cinna_repos.py', 'utf8')
    expect(source).toContain(sentence)
    expect(setupWaitingSince([says('user', 'show it'), says('assistant', '', [{ kind: 'tool_result', text: source }])])).toBeNull()
    expect(setupWaitingSince([says('user', 'go'), says('assistant', 'The {role} repository hasn’t been chosen yet. ' + sentence)])).toBeNull()
    // The placeholder on another line is another sentence.
    expect(setupWaitingSince([says('user', 'go'), says('assistant', `Seen in the helper: {role}\nbut here, ${sentence}`, null, { id: 'm4' })])).toEqual({ id: 'm4', at: 1000 })
  })
  it('only the words of this composer’s agent count', () => {
    const turn = [says('user', 'go'), says('assistant', sentence, null, { id: 'm5', sourceAgentId: 'other' })]
    expect(setupWaitingSince(turn, { agentId: 'mine', rootAgentId: 'mine' })).toBeNull()
    expect(setupWaitingSince(turn, { agentId: 'other', rootAgentId: 'mine' })).toEqual({ id: 'm5', at: 1000 })
    expect(setupWaitingSince([says('user', 'go'), says('assistant', sentence, null, { id: 'm6' })], { agentId: 'mine', rootAgentId: 'mine' })).toEqual({ id: 'm6', at: 1000 })
  })
})
