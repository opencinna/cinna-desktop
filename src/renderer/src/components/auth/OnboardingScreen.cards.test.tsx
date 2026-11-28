import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiSourceDetection, EngineConnectResult, EngineConnectRunning } from '../../../../shared/aiSources'

/**
 * The Welcome step's card list: one thin card per way to give Cinna an AI
 * source, in a fixed order, a "Detected" label on what this machine has, an
 * Ollama card only when one runs — and a runtime card's one-click connect,
 * whose failure stays on its own step (rule 6).
 */

const hooks = vi.hoisted(() => ({
  connect: vi.fn<(engine: string) => Promise<EngineConnectResult>>(),
  running: { data: null as EngineConnectRunning | null },
  upsertProvider: vi.fn<(input: unknown) => Promise<{ id: string }>>(),
  upsertChatMode: vi.fn<(input: unknown) => Promise<unknown>>(),
  setSetting: vi.fn<(input: { key: string; value: unknown }) => Promise<{ success: true }>>()
}))

vi.mock('../../hooks/useAuth', () => ({
  // A sign-in that waits in the browser for as long as the test runs.
  useRegister: () => ({ mutateAsync: () => new Promise(() => {}), isPending: false }),
  useCinnaOAuthAbort: () => ({ mutate: vi.fn() })
}))
vi.mock('../../hooks/useProviders', () => ({
  useTestProviderKey: () => ({ reset: vi.fn(), mutate: vi.fn(), data: undefined }),
  useUpsertProvider: () => ({ mutateAsync: hooks.upsertProvider, isPending: false })
}))
vi.mock('../../hooks/useChatModes', () => ({
  useUpsertChatMode: () => ({ mutateAsync: hooks.upsertChatMode, isPending: false })
}))
vi.mock('../../hooks/useAppSettings', () => ({
  useSetAppSetting: () => ({ mutateAsync: hooks.setSetting })
}))
vi.mock('../../hooks/useAiSources', () => ({
  useEngineConnect: () => ({ mutateAsync: hooks.connect, isPending: false }),
  useEngineConnectRunning: () => hooks.running
}))

const engineLoginCancel = vi.fn(async () => true)
const binaryListeners = new Map<string, (state: unknown) => void>()
function listen(engine: string, handler: (state: unknown) => void): () => void {
  binaryListeners.set(engine, handler)
  return () => { if (binaryListeners.get(engine) === handler) binaryListeners.delete(engine) }
}
;(window as unknown as { api: Record<string, unknown> }).api = {
  connect: { deliverPasted: vi.fn(), consume: async () => ({ success: true }) },
  localTools: { engineLoginCancel },
  // The Installing step listens for the engine's own download pushes.
  engine: {
    onClaudeState: (handler: (state: unknown) => void) => listen('claude', handler),
    onCodexState: (handler: (state: unknown) => void) => listen('codex', handler),
    onAntigravityState: (handler: (state: unknown) => void) => listen('antigravity', handler)
  }
}

const { OnboardingScreen, OnboardingSteps, WELCOME_RETURN_CLICK_GUARD_MS } = await import('./OnboardingScreen')
const { NO_AI_SOURCES } = await import('../../../../shared/aiSources')

function sources(patch: {
  claude?: boolean
  codex?: boolean
  antigravity?: boolean
  ollama?: boolean
} = {}): AiSourceDetection {
  return {
    engines: {
      claude: { detected: !!patch.claude },
      codex: { detected: !!patch.codex },
      antigravity: { detected: !!patch.antigravity }
    },
    ollama: patch.ollama
      ? { detected: true, host: 'http://127.0.0.1:11434', model: 'llama3' }
      : { detected: false, host: null, model: null }
  }
}

const list = (): HTMLElement => screen.getByRole('list', { name: 'AI sources' })
const cardNames = (): string[] =>
  within(list())
    .getAllByRole('button')
    .map((button) => button.querySelector('span > span')?.textContent ?? '')
const card = (name: string): HTMLElement =>
  within(list()).getAllByRole('button').find((button) => button.querySelector('span > span')?.textContent === name)!

beforeEach(() => {
  hooks.connect.mockReset()
  hooks.running.data = null
  hooks.upsertProvider.mockReset().mockResolvedValue({ id: 'p-ollama' })
  hooks.upsertChatMode.mockReset().mockResolvedValue({ id: 'm1' })
  hooks.setSetting.mockReset().mockResolvedValue({ success: true })
  engineLoginCancel.mockClear()
})

describe('Welcome cards', () => {
  it('lists the sources in their fixed order, with no Ollama card when none was found', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    expect(screen.getByText('Welcome to Cinna')).toBeTruthy()
    expect(cardNames()).toEqual(['Claude', 'ChatGPT', 'Antigravity', 'Cinna Server', 'API key'])
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeTruthy()
  })

  it('puts a detected Ollama after the runtimes and before Cinna Server', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={sources({ ollama: true })} />)
    expect(cardNames()).toEqual(['Claude', 'ChatGPT', 'Antigravity', 'Ollama', 'Cinna Server', 'API key'])
  })

  it('always shows each runtime’s footnote', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    expect(screen.getByText('Requires a paid Claude subscription.')).toBeTruthy()
    expect(screen.getByText('Requires a paid ChatGPT subscription.')).toBeTruthy()
    expect(screen.getByText('Google account; free tiers are very limited.')).toBeTruthy()
  })

  it('names each card by its title alone, with the sub-line and the label as its description', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={sources({ claude: true })} />)
    const claude = screen.getByRole('button', { name: 'Claude' })
    expect(claude.getAttribute('aria-describedby')?.split(' ')).toHaveLength(2)
    const describedBy = (button: HTMLElement): string =>
      (button.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent)
        .join(' ')
    expect(describedBy(claude)).toBe('Requires a paid Claude subscription. Detected')
    expect(describedBy(screen.getByRole('button', { name: 'API key' }))).toBe('Use a key from Anthropic, OpenAI or Google.')
    for (const name of ['ChatGPT', 'Antigravity', 'Cinna Server', 'API key']) {
      expect(screen.getByRole('button', { name })).toBeTruthy()
    }
  })

  it('labels only the detected runtimes', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={sources({ codex: true, antigravity: true })} />)
    expect(within(card('Claude')).queryByText('Detected')).toBeNull()
    expect(within(card('ChatGPT')).getByText('Detected')).toBeTruthy()
    expect(within(card('Antigravity')).getByText('Detected')).toBeTruthy()
    expect(within(card('Cinna Server')).queryByText('Detected')).toBeNull()
    expect(screen.getAllByText('Detected')).toHaveLength(2)
  })

  it('shows no label anywhere when nothing was detected', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    expect(screen.queryByText('Detected')).toBeNull()
  })

  it('keeps its cards after it painted; a later answer only fills Detected labels', () => {
    const { rerender } = render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    const before = cardNames()
    rerender(<OnboardingScreen onComplete={vi.fn()} aiSources={sources({ claude: true, ollama: true })} />)
    // Mutation: freeze the labels at mount too, and a cold launch never shows one.
    expect(screen.getAllByText('Detected')).toHaveLength(1)
    expect(cardNames()).toEqual(before)
    expect(cardNames()).not.toContain('Ollama')
  })

  it('Skip for now ends first run as skipped', () => {
    const onComplete = vi.fn()
    render(<OnboardingScreen onComplete={onComplete} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(onComplete).toHaveBeenCalledWith('skipped')
  })

  it('leads Cinna Server and API key to their existing steps', () => {
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('API key'))
    expect(screen.getByText('AI provider')).toBeTruthy()
    fireEvent.click(screen.getByText('Back'))
    fireEvent.click(card('Cinna Server'))
    expect(screen.getByText('Connect to Cinna')).toBeTruthy()
  })
})

describe('a runtime card’s connect', () => {
  it('shows main’s phase, and ends first run as connected once enabled', async () => {
    let finish!: (result: EngineConnectResult) => void
    hooks.connect.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    hooks.running.data = { engine: 'claude', phase: 'checking' }
    const onComplete = vi.fn()
    render(<OnboardingScreen onComplete={onComplete} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('Claude'))
    expect(hooks.connect).toHaveBeenCalledWith('claude')
    expect(screen.getByText('Checking…')).toBeTruthy()
    // Only a sign-in can be stopped.
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => finish({ outcome: 'enabled' }))
    expect(onComplete).toHaveBeenCalledWith('connected')
  })

  it('fills a progress bar from the download’s bytes while installing, in a slot every phase keeps', () => {
    hooks.connect.mockImplementation(() => new Promise(() => {}))
    hooks.running.data = { engine: 'claude', phase: 'installing' }
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('Claude'))
    const bar = screen.getByRole('progressbar', { name: 'Claude download' })
    const slot = bar.parentElement as HTMLElement
    // Before the first byte there is no number to show.
    expect(bar.getAttribute('aria-valuenow')).toBeNull()
    act(() => binaryListeners.get('claude')?.({ state: 'resolving', received: 50, total: 200 }))
    expect(bar.getAttribute('aria-valuenow')).toBe('25')
    // No declared length: the pinned asset's size is the denominator.
    act(() => binaryListeners.get('claude')?.({ state: 'resolving', received: 150, total: null, assetBytes: 200 }))
    expect(bar.getAttribute('aria-valuenow')).toBe('75')
    // Mutation: drop the slot with the bar, and the step's height changes when
    // the phase moves on. The slot stays; only the bar leaves it.
    hooks.running.data = { engine: 'claude', phase: 'signing-in' }
    act(() => binaryListeners.get('claude')?.({ state: 'ready' }))
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(slot.isConnected).toBe(true)
    expect(slot.className.split(' ')).toContain('h-1')
  })

  it('offers Cancel while signing in, which stops that engine’s login', () => {
    hooks.connect.mockImplementation(() => new Promise(() => {}))
    hooks.running.data = { engine: 'antigravity', phase: 'signing-in' }
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('Antigravity'))
    expect(screen.getByText('Sign in in your browser…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(engineLoginCancel).toHaveBeenCalledWith('antigravity')
  })

  it('returns to Welcome, with no error, when the sign-in was cancelled', async () => {
    hooks.connect.mockResolvedValue({ outcome: 'cancelled' })
    const onComplete = vi.fn()
    render(<OnboardingScreen onComplete={onComplete} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('ChatGPT'))
    await waitFor(() => expect(screen.getByRole('list', { name: 'AI sources' })).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onComplete).not.toHaveBeenCalled()
  })

  it('keeps a failure on its own step with Try again and Back; Welcome shows no error', async () => {
    hooks.connect.mockResolvedValue({ outcome: 'failed', reason: 'Claude Code could not be installed.' })
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('Claude'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Claude Code could not be installed.'))
    expect(screen.getByText("Couldn't connect Claude")).toBeTruthy()

    hooks.connect.mockResolvedValue({ outcome: 'failed', reason: 'Still no network.' })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Still no network.'))
    expect(hooks.connect).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('list', { name: 'AI sources' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  describe('back on the list', () => {
    async function failThenBack(): Promise<void> {
      hooks.connect.mockResolvedValue({ outcome: 'failed', reason: 'No network.' })
      render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
      fireEvent.click(card('Claude'), { detail: 1 })
      await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: 'Back' }), { detail: 1 })
      expect(screen.getByRole('list', { name: 'AI sources' })).toBeTruthy()
    }

    it('ignores a pointer click on the card that landed under the pointer', async () => {
      await failThenBack()
      // A layout-change move: no movement, then the same position again.
      fireEvent.mouseMove(window, { clientX: 40, clientY: 80 })
      fireEvent.mouseMove(window, { clientX: 40, clientY: 80 })
      fireEvent.click(card('Claude'), { detail: 1 })
      expect(hooks.connect).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('list', { name: 'AI sources' })).toBeTruthy()
    })

    it('acts on a click once the pointer has moved', async () => {
      await failThenBack()
      fireEvent.mouseMove(window, { clientX: 40, clientY: 80 })
      fireEvent.mouseMove(window, { clientX: 44, clientY: 82 })
      fireEvent.click(card('Claude'), { detail: 1 })
      expect(hooks.connect).toHaveBeenCalledTimes(2)
    })

    it('acts on a click once the hold has passed', async () => {
      await failThenBack()
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, WELCOME_RETURN_CLICK_GUARD_MS + 50))
      })
      fireEvent.click(card('Claude'), { detail: 1 })
      expect(hooks.connect).toHaveBeenCalledTimes(2)
    })

    it('never holds a key press', async () => {
      await failThenBack()
      // Enter or Space on a button clicks it with `detail` 0.
      fireEvent.click(card('Claude'), { detail: 0 })
      expect(hooks.connect).toHaveBeenCalledTimes(2)
    })

    it('does not hold the first click on a list that was never left', () => {
      hooks.connect.mockReturnValue(new Promise(() => {}))
      render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
      fireEvent.click(card('Claude'), { detail: 1 })
      expect(hooks.connect).toHaveBeenCalledTimes(1)
    })
  })

  it('shows a rejected call as a failure too, never a raw IPC message', async () => {
    hooks.connect.mockRejectedValue(new Error("Error invoking remote method 'local-tools:engine-connect': Error: boom"))
    render(<OnboardingScreen onComplete={vi.fn()} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('Claude'))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).not.toMatch(/invoking remote method/)
  })
})

describe('the Ollama card', () => {
  it('adds the Ollama credential as Settings does, a Default mode on it, and finishes', async () => {
    const onComplete = vi.fn()
    render(<OnboardingScreen onComplete={onComplete} aiSources={sources({ ollama: true })} />)
    fireEvent.click(card('Ollama'))
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith('connected'))
    expect(hooks.upsertProvider).toHaveBeenCalledWith({
      type: 'ollama',
      name: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434',
      enabled: true,
      defaultModelId: null
    })
    expect(hooks.upsertChatMode).toHaveBeenCalledWith({
      name: 'Default',
      providerId: 'p-ollama',
      modelId: 'llama3',
      mcpProviderIds: [],
      colorPreset: 'theme',
      isDefault: true
    })
    expect(hooks.setSetting).toHaveBeenCalledWith({ key: 'localAgentsDefaultEngine', value: 'opencode' })
    expect(hooks.setSetting.mock.invocationCallOrder[0]).toBeLessThan(onComplete.mock.invocationCallOrder[0])
  })

  it('still finishes when the Default runtime cannot be written', async () => {
    hooks.setSetting.mockRejectedValue(new Error('invalid'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onComplete = vi.fn()
    render(<OnboardingScreen onComplete={onComplete} aiSources={sources({ ollama: true })} />)
    fireEvent.click(card('Ollama'))
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith('connected'))
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('stays on its step with the reason when the credential cannot be added', async () => {
    hooks.upsertProvider.mockRejectedValue(new Error('disk full'))
    const onComplete = vi.fn()
    render(<OnboardingScreen onComplete={onComplete} aiSources={sources({ ollama: true })} />)
    fireEvent.click(card('Ollama'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('disk full'))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(onComplete).not.toHaveBeenCalled()
  })
})

describe('the connect variant', () => {
  it('is titled for the dialog and closes instead of skipping', () => {
    const onComplete = vi.fn()
    render(<OnboardingSteps variant="connect" onComplete={onComplete} aiSources={NO_AI_SOURCES} />)
    expect(screen.getByText('Connect Cinna to AI')).toBeTruthy()
    expect(screen.queryByText('Welcome to Cinna')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Skip for now' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onComplete).toHaveBeenCalledWith('skipped')
  })

  it('reports a connect as in flight until it fails, so the dialog cannot be dismissed meanwhile', async () => {
    let finish!: (result: EngineConnectResult) => void
    hooks.connect.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const onPendingChange = vi.fn()
    render(<OnboardingSteps variant="connect" onComplete={vi.fn()} onPendingChange={onPendingChange} aiSources={NO_AI_SOURCES} />)
    expect(onPendingChange).toHaveBeenLastCalledWith(false)
    fireEvent.click(card('Claude'))
    expect(onPendingChange).toHaveBeenLastCalledWith(true)
    await act(async () => finish({ outcome: 'failed', reason: 'No network.' }))
    // The failed step has Back and Try again; nothing runs, so it may close.
    expect(onPendingChange).toHaveBeenLastCalledWith(false)
  })

  it('reports the browser wait for a Cinna sign-in as in flight', () => {
    const onPendingChange = vi.fn()
    render(<OnboardingSteps variant="connect" onComplete={vi.fn()} onPendingChange={onPendingChange} aiSources={NO_AI_SOURCES} />)
    fireEvent.click(card('Cinna Server'))
    fireEvent.change(screen.getByPlaceholderText('https://your-server.com'), { target: { value: 'https://cinna.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(screen.getByText('Waiting for browser authorization…')).toBeTruthy()
    expect(onPendingChange).toHaveBeenLastCalledWith(true)
  })
})
