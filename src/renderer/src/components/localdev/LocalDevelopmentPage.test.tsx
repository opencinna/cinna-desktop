import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../../stores/auth.store'
import { useLocalDevStore } from '../../stores/localDev.store'
import { useUIStore } from '../../stores/ui.store'
import { useChatStore } from '../../stores/chat.store'
import { useComposerDraftStore } from '../../stores/composerDraft.store'
import { useLiveDictationStore } from '../chat/voice/liveDictation.store'
import type { DevelopmentContext } from '../../../../shared/developmentSession'
import { LocalDevelopmentPage } from './LocalDevelopmentPage'
import { LocalDevStatusButton } from './LocalDevStatusButton'

const mocks = vi.hoisted(() => {
  window.api = { app: { setTheme: async () => undefined } } as unknown as typeof window.api
  return { start: vi.fn(), markdown: vi.fn(), settings: vi.fn() }
})
vi.mock('../../hooks/useNewChatFlow', () => ({ useNewChatFlow: () => ({ startNewChat: mocks.start }) }))
vi.mock('../../hooks/useAppSettings', () => ({ useSetAppSetting: () => ({ mutate: vi.fn() }), useAppSettings: () => { mocks.settings(); return { data: { localAgentsDefaultEngine: 'claude' } } } }))
vi.mock('../../hooks/useEngine', () => ({ useDefaultRuntime: () => ({ data: { engine: 'claude' } }), useCodexBinary: () => ({ data: { state: 'unresolved' } }), useClaudeBinary: () => ({ data: { state: 'unresolved' } }), useAntigravityBinary: () => ({ data: { state: 'unresolved' } }) }))
/** The page's one in-app login, as `useEngineLogin` hands it over; tests set its state. */
const engineLogin = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  reset: vi.fn(),
  pending: false,
  phase: null as 'preparing' | 'waiting' | null,
  failure: null as { outcome: string; command: string | null; reason?: string } | null,
  engines: [] as (string | null)[]
}))
vi.mock('../../hooks/useLocalTools', () => ({
  // `useAgents` reads these to re-read a login a refused turn marked.
  CLAUDE_AUTH_KEY: ['claude-auth'],
  CODEX_AUTH_KEY: ['codex-auth'],
  ANTIGRAVITY_AUTH_KEY: ['antigravity-auth'],
  useClaudeAuth: () => ({ data: { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max' } }),
  useLocalTools: () => ({ data: [] }),
  useInstallRuntimeTool: () => ({}),
  useToolInstallPlan: () => null,
  useEngineLogin: (engine: string | null) => {
    engineLogin.engines.push(engine)
    return engineLogin
  }
}))
// The runtime cards' chips and setup are `DevelopmentSettings`' own tests' subject.
vi.mock('../../hooks/useProviders', () => ({ useProviders: () => ({ data: [] }) }))
vi.mock('../../hooks/useRuntimeSetup', () => ({
  useRuntimeCardSetup: () => ({ chips: {}, onChip: () => {}, afterSelect: () => {}, status: null, antigravityTerms: false })
}))
vi.mock('react-markdown', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-markdown')>()
  return { ...original, default: (props: Parameters<typeof original.default>[0]) => {
    mocks.markdown()
    return original.default(props)
  } }
})
// The voice button, reduced to the props the composer gives it; the real one
// is the chat composer's own and has its own tests.
type VoiceProps = { onText: (text: string) => void; onSend: () => boolean | void; disabled?: boolean; dictation?: { draftKey: string } }
const voice = vi.hoisted(() => ({ props: null as VoiceProps | null, shown: true }))
vi.mock('../chat/voice/VoiceInputButton', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chat/voice/VoiceInputButton')>()),
  VoiceInputButton: (props: VoiceProps) => {
    voice.props = props
    return voice.shown ? <button type="button" aria-label="Audio input" disabled={props.disabled} /> : null
  }
}))
const ready = { phase: 'ready', workspacePath: '/accounts/alice', cliVersion: '1.2', cinnaBinPath: '/bin/cinna', protocol: 'json' } as const
const context = {
  profileId: 'alice', accountName: 'Alice', serverUrl: 'https://cinna.example', workspacePath: ready.workspacePath,
  cliVersion: ready.cliVersion, runtime: { launcher: 'claude', modelId: 'opus' }, complexity: 'complex',
  documents: [{ path: 'CLAUDE.md', content: '# Account guide\nUse cinna-cli to build agents.' }],
  instructions: 'Build using the active Cinna account.', blocker: null
} as DevelopmentContext
let sessionContext = vi.fn()
let prepareSession = vi.fn()
const IMAGE = '/userData/tmp/pasted/Pasted image.png'
const pendingImage = { id: IMAGE, filename: 'Pasted image.png', size: 3, mimeType: 'image/png', source: 'pending' as const }
let files: Record<string, ReturnType<typeof vi.fn>>
function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={client}><LocalDevelopmentPage /></QueryClientProvider>)
}
beforeEach(() => {
  mocks.markdown.mockClear()
  mocks.settings.mockClear()
  mocks.start.mockReset().mockResolvedValue(undefined)
  sessionContext = vi.fn().mockResolvedValue(context)
  prepareSession = vi.fn().mockResolvedValue({ agentId: 'builder' })
  files = {
    pasteFromClipboard: vi.fn().mockResolvedValue({ success: true, paths: [IMAGE] }),
    clipboardHasFileRefs: vi.fn().mockResolvedValue(false),
    resolvePaths: vi.fn().mockResolvedValue({ success: true, files: [pendingImage] }),
    pickPaths: vi.fn().mockResolvedValue({ success: true, files: [pendingImage] }),
    getPathForFile: vi.fn().mockReturnValue(IMAGE),
    readImageThumbnail: vi.fn().mockResolvedValue({ success: false, error: 'none' }),
    readImageDataUrl: vi.fn().mockResolvedValue({ success: false, error: 'none' })
  }
  window.api = { localDev: { sessionContext, prepareSession }, files } as unknown as typeof window.api
  useComposerDraftStore.setState({ drafts: {} })
  useAuthStore.getState().setCurrentUser({ id: 'alice', username: 'alice@example.com', displayName: 'Alice', type: 'cinna_user', hasPassword: false, cinnaServerUrl: context.serverUrl })
  useLocalDevStore.setState({ state: ready, subscribed: true, drafts: {}, pageMode: 'chat' })
  useChatStore.setState({ sendError: null })
  useUIStore.setState({ activeView: 'local-development' })
  useLiveDictationStore.setState({ live: {} })
  voice.props = null
  voice.shown = true
})

describe('Local Development entry', () => {
  it.each([false, true])('actually rechecks CLI capabilities and clears the blocker (runtime settings: %s)', async (settingsOpen) => {
    sessionContext.mockResolvedValue({ ...context, setupTarget: 'local-dev', blocker: 'Cinna CLI needs JSON support.' })
    renderPage()
    await screen.findByText('Cinna CLI needs JSON support.')
    if (settingsOpen) fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    sessionContext.mockResolvedValue(context)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(sessionContext).toHaveBeenCalledWith(true))
    await waitFor(() => expect(screen.queryByText('Cinna CLI needs JSON support.')).toBeNull())
  })
  it('opens Default local development settings for a CLI compatibility blocker', async () => {
    sessionContext.mockResolvedValue({ ...context, setupTarget: 'local-dev', blocker: 'Cinna CLI 0.4.0 or later is required. Installed: 0.3.0.' })
    useUIStore.setState({ settingsTab: 'profile-local-dev' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Local Development settings' }))
    expect(useUIStore.getState().settingsTab).toBe('local-dev')
    expect(useUIStore.getState().activeView).toBe('settings')
  })
  it('restores the draft after navigating away and remounting the page', async () => {
    const first = renderPage()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Build my helper later' } })
    first.unmount()
    renderPage()
    expect(await screen.findByRole('textbox')).toHaveProperty('value', 'Build my helper later')
    expect(screen.getByRole('textbox')).toHaveProperty('selectionStart', 'Build my helper later'.length)
    expect(screen.getByRole('textbox')).toHaveProperty('selectionEnd', 'Build my helper later'.length)
  })
  it('keeps the draft when opening Settings and returning to Start chat', async () => {
    renderPage()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Build my helper' } })
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Local Development Runtime' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start chat' }))
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Build my helper')
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
  })
  it('opens the build page directly from the ready footer icon', () => {
    useLocalDevStore.setState({ pageMode: 'settings' })
    useUIStore.setState({ activeView: 'chat' })
    render(<LocalDevStatusButton />)
    fireEvent.click(screen.getByRole('button', { name: /Local development is ready/ }))
    expect(useUIStore.getState().activeView).toBe('local-development')
    expect(useLocalDevStore.getState().pageMode).toBe('chat')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('brings focus back to the composer when the ready footer icon is pressed on the open page', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(<QueryClientProvider client={client}><LocalDevStatusButton /><LocalDevelopmentPage /></QueryClientProvider>)
    const input = await screen.findByRole('textbox', { name: 'Describe the agent you want to build' })
    const footer = screen.getByRole('button', { name: /Local development is ready/ })
    footer.focus()
    expect(document.activeElement).toBe(footer)
    fireEvent.click(footer)
    expect(document.activeElement).toBe(input)
  })
  it('focuses the ready composer with the exact account, runtime and actual CLI guide', async () => {
    renderPage()
    const input = await screen.findByRole('textbox', { name: 'Describe the agent you want to build' })
    expect(document.activeElement).toBe(input)
    expect(screen.getByText('cinna.example')).toHaveProperty('title', context.serverUrl)
    expect(screen.getByRole('group', { name: 'Runtime summary' }).textContent).toBe('Claude Agent with subscriptionopus')
    expect(screen.queryByText(/Runtime ·/)).toBeNull()
    expect(screen.queryByText('Cinna workspace connected')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    screen.getByRole('button', { name: 'Build guide' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'Build guide' }))
    fireEvent.click(screen.getByRole('button', { name: 'CLAUDE.md' }))
    expect(await screen.findByRole('heading', { name: 'Account guide' })).toBeTruthy()
    expect(prepareSession).not.toHaveBeenCalled()
    expect(screen.getByRole('navigation', { name: 'Table of contents' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Build guide' }))
  })
  it('keeps Markdown parsing and workspace checks off the typing path, even with a guide open', async () => {
    sessionContext.mockResolvedValue({ ...context, documents: [
      { path: 'CLAUDE.md', content: '# Account guide\n' + 'A paragraph of CLI instructions.\n\n'.repeat(1000) },
      { path: 'context/README.md', content: '# Another guide\nNever opened.' }
    ] })
    renderPage()
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement
    expect(input.classList.contains('resize-none')).toBe(true)
    expect(mocks.markdown).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    screen.getByRole('button', { name: 'Build guide' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'Build guide' }))
    fireEvent.click(screen.getByRole('button', { name: 'CLAUDE.md' }))
    await screen.findByRole('heading', { name: 'Account guide' })
    const parses = mocks.markdown.mock.calls.length
    const renders = mocks.settings.mock.calls.length
    const checks = sessionContext.mock.calls.length
    const message = 'Build an agent that summarizes my documents and checks its status on Cinna.'
    for (let index = 1; index <= message.length; index++) {
      fireEvent.change(input, { target: { value: message.slice(0, index) } })
    }
    expect(input.value).toBe(message)
    expect(useLocalDevStore.getState().drafts.alice).toBe(message)
    expect(mocks.markdown).toHaveBeenCalledTimes(parses)
    expect(mocks.settings).toHaveBeenCalledTimes(renders)
    expect(sessionContext).toHaveBeenCalledTimes(checks)
  })
  it('grows automatically up to the chat input height limit and shrinks when cleared', async () => {
    renderPage()
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 300 })
    fireEvent.change(input, { target: { value: 'Several lines\nof a long\nbuild request' } })
    expect(input.style.height).toBe('180px')
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 96 })
    fireEvent.change(input, { target: { value: '' } })
    expect(input.style.height).toBe('96px')
  })
  it('inserts starters without sending and routes the first message to the prepared local assistant', async () => {
    renderPage()
    await screen.findByRole('textbox')
    fireEvent.click(screen.getByRole('button', { name: 'Review and improve my agent' }))
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Show me the agents I can build on this Cinna instance, then review the one I choose and recommend improvements before changing anything.')
    expect(mocks.start).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ agentIds: ['builder'], mode: null, providerId: null, mcpIds: [] })))
    expect(prepareSession).toHaveBeenCalledWith({ profileId: 'alice', workspacePath: context.workspacePath, serverUrl: context.serverUrl, runtime: context.runtime, complexity: context.complexity })
    expect(useUIStore.getState().activeView).toBe('chat')
    expect(useLocalDevStore.getState().drafts.alice).toBe('')
  })
  it('keeps the draft and stays on the page when preparation fails', async () => {
    prepareSession.mockRejectedValue(new Error('Account token expired. Repair local development.'))
    renderPage()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Build a research agent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Account token expired. Repair local development.')
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Build a research agent')
    expect(useUIStore.getState().activeView).toBe('local-development')
    expect(mocks.start).not.toHaveBeenCalled()
  })
  it('moves from installation to the composer without another entry click', async () => {
    useLocalDevStore.setState({ state: { phase: 'installing', step: 'Installing cinna-cli', tasks: [{ id: 'cinna-cli', label: 'cinna-cli', status: 'active' }] } })
    renderPage()
    expect(screen.getByText('Installing cinna-cli')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(sessionContext).not.toHaveBeenCalled()
    act(() => useLocalDevStore.setState({ state: ready }))
    expect(await screen.findByRole('textbox')).toBeTruthy()
  })
  it('shows runtime remediation above a disabled composer when login is missing', async () => {
    sessionContext.mockResolvedValue({ ...context, blocker: 'Claude is not logged in. Run claude login, then check again.' })
    renderPage()
    await screen.findByText(/Claude is not logged in/)
    expect(screen.getByRole('textbox')).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Start building' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('alert').compareDocumentPosition(screen.getByRole('textbox')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Build a helper' } })
    fireEvent.submit(screen.getByRole('textbox').closest('form')!)
    expect(prepareSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open Runtime settings' }))
    expect(screen.getByRole('heading', { name: 'Local Development Runtime' })).toBeTruthy()
  })
  describe('Log in, when the build runtime is logged out', () => {
    const loggedOut = { ...context, blocker: "Codex is not logged in. Choose Log in above the message box or on the agent's Settings tab.", loginTool: 'codex' }
    const row = (): HTMLElement => screen.getByRole('button', { name: 'Log in to Codex' }).parentElement!
    beforeEach(() => {
      engineLogin.pending = false
      engineLogin.phase = null
      engineLogin.failure = null
      engineLogin.start.mockClear()
    })

    it('runs the page’s one login from the action row', async () => {
      sessionContext.mockResolvedValue(loggedOut)
      renderPage()
      fireEvent.click(await screen.findByRole('button', { name: 'Log in to Codex' }))
      expect(engineLogin.start).toHaveBeenCalledTimes(1)
      expect(engineLogin.engines).toContain('codex')
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    })

    it('keeps the button’s label while pending, puts Cancel last in the row and the phase below it', async () => {
      sessionContext.mockResolvedValue(loggedOut)
      engineLogin.pending = true
      engineLogin.phase = 'preparing'
      renderPage()
      const button = await screen.findByRole('button', { name: 'Log in to Codex' })
      expect(button.getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(button)
      expect(engineLogin.start).not.toHaveBeenCalled()
      const buttons = Array.from(row().children).map((child) => child.textContent)
      expect(buttons[buttons.length - 1]).toBe('Cancel')
      expect(buttons.indexOf('Check again')).toBe(buttons.length - 2)
      const status = screen.getByText('Getting Codex ready…')
      expect(row().contains(status)).toBe(false)
      expect(row().compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('shows a sign-in that did not finish below the row, with the command to copy', async () => {
      sessionContext.mockResolvedValue(loggedOut)
      engineLogin.failure = { outcome: 'timeout', command: "'/opt/codex' login" }
      renderPage()
      const lead = await screen.findByText('Sign-in timed out. You can also run this in a terminal:')
      expect(row().contains(lead)).toBe(false)
      expect(screen.getByText("'/opt/codex' login")).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    })

    it('puts Google’s terms behind a (?) beside an Antigravity Log in — and not for Codex', async () => {
      sessionContext.mockResolvedValue({ ...loggedOut, blocker: 'Antigravity is not logged in.', loginTool: 'antigravity' })
      const view = renderPage()
      const terms = await screen.findByRole('button', { name: 'About Antigravity’s terms' })
      const login = screen.getByRole('button', { name: 'Log in to Antigravity' })
      // Beside the button inside the action row, not a line below it.
      expect(login.parentElement!.contains(terms)).toBe(true)
      expect(screen.queryByText(/Google’s software/)).toBeNull()
      expect(engineLogin.engines).toContain('antigravity')
      view.unmount()
      sessionContext.mockResolvedValue(loggedOut)
      renderPage()
      await screen.findByRole('button', { name: 'Log in to Codex' })
      expect(screen.queryByRole('button', { name: 'About Antigravity’s terms' })).toBeNull()
    })
  })
  it('does not send a prepared request after switching profiles', async () => {
    let resolve!: (value: { agentId: string }) => void
    prepareSession.mockImplementation(() => new Promise((done) => { resolve = done }))
    renderPage()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Build for Alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    act(() => useAuthStore.getState().setCurrentUser({ ...useAuthStore.getState().currentUser!, id: 'bob' }))
    await act(async () => resolve({ agentId: 'builder' }))
    expect(mocks.start).not.toHaveBeenCalled()
    expect(useLocalDevStore.getState().drafts.alice).toBe('Build for Alice')
  })
})

/**
 * A workspace that belongs to another Cinna account, which no Repair clears:
 * every retry mints a token for the account signed in now. Main builds the
 * detail and names both accounts.
 */
const MISMATCH_DETAIL =
  "This workspace belongs to builder@example.com; you're signed in as alice@example.com."
const mismatch = {
  phase: 'attention', reason: 'account_mismatch', detail: MISMATCH_DETAIL,
  ownerEmail: 'builder@example.com', currentEmail: 'alice@example.com'
} as const
const expired = { phase: 'attention', reason: 'token_expired', detail: 'Your Cinna session expired. Sign in again, then Repair.' } as const

describe('an account workspace that needs attention', () => {
  let reconnectWorkspace = vi.fn()
  let repair = vi.fn()
  let cinnaReauth = vi.fn()
  beforeEach(() => {
    reconnectWorkspace = vi.fn().mockResolvedValue(ready)
    repair = vi.fn().mockResolvedValue(mismatch)
    cinnaReauth = vi.fn().mockResolvedValue({ success: true, user: { id: 'alice' } })
    window.api = {
      localDev: { sessionContext, prepareSession, reconnectWorkspace, repair },
      auth: { cinnaReauth }
    } as unknown as typeof window.api
  })

  it('offers Reconnect as the only way out of a mismatch, and takes the state main sends back', async () => {
    useLocalDevStore.setState({ state: mismatch })
    renderPage()
    expect(screen.getByText(MISMATCH_DETAIL)).toBeTruthy()
    const reconnect = screen.getByRole('button', { name: 'Reconnect workspace' })
    // Neither can help: Retry setup mints for the same account and is refused
    // again, and Re-authenticate only refreshes this profile's own session.
    expect(screen.queryByRole('button', { name: 'Retry setup' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Re-authenticate' })).toBeNull()
    expect(screen.getByText(/No terminal needed/)).toBeTruthy()
    fireEvent.click(reconnect)
    await waitFor(() => expect(reconnectWorkspace).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useLocalDevStore.getState().state).toEqual(ready))
    expect(repair).not.toHaveBeenCalled()
    expect(cinnaReauth).not.toHaveBeenCalled()
  })

  it('keeps Re-authenticate and Retry setup for an expired token, with no Reconnect', () => {
    useLocalDevStore.setState({ state: expired })
    renderPage()
    expect(screen.getByRole('button', { name: 'Re-authenticate' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry setup' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reconnect workspace' })).toBeNull()
  })

  it('marks only the action that is running, without resizing a single button', async () => {
    let finish!: () => void
    repair.mockImplementation(() => new Promise<typeof ready>((done) => { finish = () => done(ready) }))
    useLocalDevStore.setState({ state: expired })
    renderPage()
    const labels = screen.getAllByRole('button').map((button) => button.textContent)
    fireEvent.click(screen.getByRole('button', { name: 'Retry setup' }))
    // The row is `flex-wrap`, so a button that widened into "Retrying…"
    // would re-wrap it and move the composer under the pointer (§1). The
    // spinner names the running action instead, and every label holds still.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry setup' }).querySelector('.animate-spin')).toBeTruthy())
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(labels)
    // One `busy` flag for both buttons would have both claim the click.
    expect(screen.getByRole('button', { name: 'Re-authenticate' })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Re-authenticate' }).querySelector('.animate-spin')).toBeNull()
    await act(async () => finish())
  })

  it('leaves the other way out reachable while the browser has the user', async () => {
    // `startOAuthCallback` waits ten minutes. Disabling Retry setup behind a
    // tab the user may simply have closed is a trap whose only escape —
    // navigate away and back — nobody would guess.
    cinnaReauth.mockReturnValue(new Promise(() => {}))
    repair.mockReturnValue(new Promise(() => {}))
    useLocalDevStore.setState({ state: expired })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Re-authenticate' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Re-authenticate' })).toHaveProperty('disabled', true))
    expect(screen.getByRole('button', { name: 'Retry setup' })).toHaveProperty('disabled', false)
    // A short local action still locks the row, as before.
    fireEvent.click(screen.getByRole('button', { name: 'Retry setup' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry setup' })).toHaveProperty('disabled', true))
  })

  it('re-authenticates in place from the page and reports a mismatched sign-in without losing the notice', async () => {
    cinnaReauth.mockResolvedValue({ success: false, error: 'Signed in as bob@example.com, but this account is alice@example.com.' })
    useLocalDevStore.setState({ state: expired })
    renderPage()
    // No Reconnect here: the workspace is this account's, only its token is dead.
    expect(screen.queryByRole('button', { name: 'Reconnect workspace' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Re-authenticate' }))
    await waitFor(() => expect(cinnaReauth).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Signed in as bob@example.com, but this account is alice@example.com.')).toBeTruthy()
    expect(screen.getByText(expired.detail)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Re-authenticate' })).toHaveProperty('disabled', false)
  })
})

describe('files on the build page, as in the chat composer', () => {
  const paste = (types: string[]): boolean =>
    !fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { types, getData: () => 'Q3 report.pdf', files: [] } })
  it('attaches a pasted image and sends it with the first message, then clears it', async () => {
    renderPage()
    await screen.findByRole('textbox')
    expect(paste(['Files'])).toBe(true)
    await waitFor(() => expect(files.resolvePaths).toHaveBeenCalledWith({ paths: [IMAGE] }))
    expect(await screen.findByRole('button', { name: 'Remove Pasted image.png' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Build an agent like this mockup' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ agentIds: ['builder'], attachments: [pendingImage] })))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Pasted image.png' })).toBeNull())
  })
  it('keeps the files when the first send fails', async () => {
    mocks.start.mockImplementation(async () => { useChatStore.setState({ sendError: 'Some files are no longer available.' }) })
    renderPage()
    await screen.findByRole('textbox')
    paste(['Files'])
    expect(await screen.findByRole('button', { name: 'Remove Pasted image.png' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Build it' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start building' }))
    expect(await screen.findByText('Some files are no longer available.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove Pasted image.png' })).toBeTruthy()
  })
  it('leaves a text paste native and keeps the text of an ambiguous one when it holds no files', async () => {
    renderPage()
    await screen.findByRole('textbox')
    expect(paste(['text/plain'])).toBe(false)
    expect(paste(['Files', 'text/plain'])).toBe(true)
    await waitFor(() => expect(files.clipboardHasFileRefs).toHaveBeenCalled())
    expect(files.pasteFromClipboard).not.toHaveBeenCalled()
  })
  it('attaches a dropped file and a picked one', async () => {
    renderPage()
    const box = (await screen.findByRole('textbox')).parentElement!
    const dataTransfer = { types: ['Files'], files: [new File(['x'], 'mockup.png')], dropEffect: 'none' }
    fireEvent.dragEnter(box, { dataTransfer })
    fireEvent.drop(box, { dataTransfer })
    await waitFor(() => expect(files.resolvePaths).toHaveBeenCalledWith({ paths: [IMAGE] }))
    fireEvent.click(screen.getByRole('button', { name: 'Add to chat' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Attach files' }))
    await waitFor(() => expect(files.pickPaths).toHaveBeenCalled())
  })
  it('takes no files while the composer is blocked', async () => {
    sessionContext.mockResolvedValue({ ...context, blocker: 'Claude is not logged in.' })
    renderPage()
    await screen.findByText(/Claude is not logged in/)
    expect(screen.getByRole('button', { name: 'Add to chat' })).toHaveProperty('disabled', true)
    expect(paste(['Files'])).toBe(false)
    expect(files.pasteFromClipboard).not.toHaveBeenCalled()
  })
})

describe('voice input on the build page, as in the chat composer', () => {
  const startBuilding = (): HTMLElement => screen.getByRole('button', { name: 'Start building' })
  const controls = () => ({ freeze: vi.fn(), cancel: vi.fn(), send: vi.fn(), discard: vi.fn() })
  it('puts the mic left of Start building, and leaves it out where chat would', async () => {
    const first = renderPage()
    await screen.findByRole('textbox')
    const mic = screen.getByRole('button', { name: 'Audio input' })
    expect(mic.compareDocumentPosition(startBuilding()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mic).toHaveProperty('disabled', false)
    first.unmount()
    voice.shown = false
    renderPage()
    await screen.findByRole('textbox')
    expect(screen.queryByRole('button', { name: 'Audio input' })).toBeNull()
  })
  it('keeps the mic in place but disabled while the composer is blocked', async () => {
    sessionContext.mockResolvedValue({ ...context, blocker: 'Claude is not logged in.' })
    renderPage()
    await screen.findByText(/Claude is not logged in/)
    expect(screen.getByRole('button', { name: 'Audio input' })).toHaveProperty('disabled', true)
  })
  it('appends a transcript to the draft, even one that lands after the page closed', async () => {
    const page = renderPage()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Build an agent that' } })
    act(() => voice.props!.onText('reads my mail'))
    expect(screen.getByRole('textbox')).toHaveProperty('value', 'Build an agent that reads my mail')
    const late = voice.props!
    page.unmount()
    act(() => late.onText('daily'))
    expect(useLocalDevStore.getState().drafts.alice).toBe('Build an agent that reads my mail daily')
  })
  it('shows live words, and Start building, Enter and Esc go through the dictation', async () => {
    renderPage()
    const input = await screen.findByRole('textbox')
    expect(startBuilding()).toHaveProperty('disabled', true)
    const live = controls()
    act(() => useLiveDictationStore.getState().set(voice.props!.dictation!.draftKey, { span: { origin: 0, at: 0, replace: null }, partial: 'build a mail agent', finishing: false, controls: live }))
    await waitFor(() => expect(input).toHaveProperty('value', 'build a mail agent'))
    expect(input.hasAttribute('data-dictating')).toBe(true)
    fireEvent.click(startBuilding())
    expect(live.send).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(live.send).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(live.cancel).toHaveBeenCalledTimes(1)
    expect(prepareSession).not.toHaveBeenCalled()
  })
  it('sends from the headphones as Start building would, and declines an empty draft', async () => {
    renderPage()
    await screen.findByRole('textbox')
    let sent: boolean | void = true
    act(() => { sent = voice.props!.onSend() })
    expect(sent).toBe(false)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Build a research agent' } })
    act(() => { sent = voice.props!.onSend() })
    expect(sent).toBe(true)
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ agentIds: ['builder'] })))
  })
})
