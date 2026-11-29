import { act, render, screen } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectIntent } from '../../../../shared/connectIntent'
import type { AiSourceDetection } from '../../../../shared/aiSources'
import type { OnboardingOutcome } from './OnboardingScreen'

/**
 * The install handoff's first-run clipboard check, as the gate runs it. What is
 * asserted is the no-jump rule (ux_rules.md rule 1): the check either answers
 * before the first screen paints, or its answer is dropped — never a welcome
 * step that turns into a confirm step under the user's pointer.
 */
let providers: { id: string }[] = []
let forced = false
let dismissed = false

vi.mock('../../hooks/useProviders', () => ({
  useProviders: () => ({ data: providers, isLoading: false })
}))

vi.mock('../../constants/onboarding', () => ({
  consumeForceOnboarding: () => forced,
  isOnboardingDismissed: () => dismissed,
  markOnboardingDismissed: () => markDismissed()
}))

// The real screen starts on `cinna-confirm` exactly when an intent is set at
// mount, and fixes its card list at mount; the stub keeps those properties,
// and finishes with whatever outcome its button is given.
vi.mock('./OnboardingScreen', () => ({
  OnboardingScreen: ({
    connectIntent,
    aiSources,
    onComplete
  }: {
    connectIntent: ConnectIntent | null
    aiSources: AiSourceDetection
    onComplete: (outcome: OnboardingOutcome) => void
  }) => {
    const [initial] = useState(connectIntent)
    // As the real screen: the cards are fixed at mount, the labels follow the prop.
    const [ollama] = useState(aiSources.ollama)
    const sources = { engines: aiSources.engines, ollama }
    return (
      <div>
        <div>{initial ? `confirm ${initial.serverUrl}` : 'welcome'}</div>
        <div>{sources.engines.claude.detected ? 'claude detected' : 'claude not detected'}</div>
        <div>{sources.ollama.detected ? 'ollama card' : 'no ollama card'}</div>
        <button type="button" onClick={() => onComplete('connected')}>finish connected</button>
        <button type="button" onClick={() => onComplete('skipped')}>finish skipped</button>
      </div>
    )
  }
}))

// Whether the redirect into the first agent is armed: mounted beside the app.
vi.mock('./FirstAgentRedirect', () => ({ FirstAgentRedirect: () => <div>first agent redirect</div> }))

const INTENT: ConnectIntent = { serverUrl: 'https://cinna.example.com', receivedAt: 7 } as ConnectIntent

const checkClipboard = vi.fn<() => Promise<ConnectIntent | null>>()
const consume = vi.fn(async () => ({ success: true as const }))
const aiSources = vi.fn<() => Promise<AiSourceDetection>>()
const markDismissed = vi.fn()

const FOUND: AiSourceDetection = {
  engines: { claude: { detected: true }, codex: { detected: false }, antigravity: { detected: false } },
  ollama: { detected: true, host: 'http://127.0.0.1:11434', model: 'llama3' }
}

;(window as unknown as { api: Record<string, unknown> }).api = {
  connect: {
    checkClipboard,
    consume,
    getPending: async () => null,
    onIntent: () => () => undefined
  },
  localTools: { aiSources },
  logger: { log: vi.fn() }
}

const { OnboardingGate, CLIPBOARD_WAIT_MS } = await import('./OnboardingGate')
const { AI_SOURCES_WAIT_MS } = await import('../../hooks/useAiSources')
const { useConnectIntentStore } = await import('../../stores/connectIntent.store')

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const renderGate = (): void => {
  render(
    <OnboardingGate>
      <div>the app</div>
    </OnboardingGate>
  )
}

/** Let resolved promises run their callbacks. */
const flush = (): Promise<void> => act(async () => {})

beforeEach(() => {
  providers = []
  forced = false
  dismissed = false
  checkClipboard.mockReset()
  consume.mockClear()
  aiSources.mockReset().mockResolvedValue(FOUND)
  markDismissed.mockClear()
  useConnectIntentStore.setState({ intent: null, subscribed: false })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('OnboardingGate clipboard check', () => {
  it('opens on the confirm step when the clipboard check returns an intent', async () => {
    checkClipboard.mockResolvedValue(INTENT)
    renderGate()
    await flush()
    expect(screen.getByText('confirm https://cinna.example.com')).toBeTruthy()
    expect(checkClipboard).toHaveBeenCalledTimes(1)
  })

  it('asks once and still settles under StrictMode', async () => {
    checkClipboard.mockResolvedValue(INTENT)
    render(
      <StrictMode>
        <OnboardingGate>
          <div>the app</div>
        </OnboardingGate>
      </StrictMode>
    )
    await flush()
    expect(checkClipboard).toHaveBeenCalledTimes(1)
    expect(screen.getByText('confirm https://cinna.example.com')).toBeTruthy()
  })

  it('keeps the blank placeholder while the check is in flight', async () => {
    const answer = deferred<ConnectIntent | null>()
    checkClipboard.mockReturnValue(answer.promise)
    renderGate()
    expect(screen.queryByText('welcome')).toBeNull()
    expect(screen.queryByText(/confirm/)).toBeNull()
    answer.resolve(null)
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
  })

  it('shows welcome when the clipboard holds no link', async () => {
    checkClipboard.mockResolvedValue(null)
    renderGate()
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(consume).not.toHaveBeenCalled()
  })

  it('shows welcome when the check fails', async () => {
    checkClipboard.mockRejectedValue(new Error('ipc down'))
    renderGate()
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
  })

  it('shows welcome after the cap, drops a late answer, and clears it in main', async () => {
    vi.useFakeTimers()
    const answer = deferred<ConnectIntent | null>()
    checkClipboard.mockReturnValue(answer.promise)
    renderGate()
    expect(screen.queryByText('welcome')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(CLIPBOARD_WAIT_MS)
    })
    // Detection (answered at once here) lands in a microtask.
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()

    answer.resolve(INTENT)
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(useConnectIntentStore.getState().intent).toBeNull()
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume).toHaveBeenCalledWith(INTENT.receivedAt)
  })

  it('does not clear main on a late answer when a link reached the store meanwhile', async () => {
    vi.useFakeTimers()
    const answer = deferred<ConnectIntent | null>()
    checkClipboard.mockReturnValue(answer.promise)
    renderGate()
    act(() => {
      vi.advanceTimersByTime(CLIPBOARD_WAIT_MS)
    })
    const clicked = { serverUrl: 'https://clicked.example', receivedAt: 9 } as ConnectIntent
    act(() => useConnectIntentStore.setState({ intent: clicked }))
    answer.resolve(INTENT)
    await flush()
    expect(consume).not.toHaveBeenCalled()
    expect(useConnectIntentStore.getState().intent).toEqual(clicked)
  })

  it('does not check on forced onboarding', async () => {
    forced = true
    providers = [{ id: 'p' }]
    renderGate()
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(checkClipboard).not.toHaveBeenCalled()
  })

  it('does not check past first run (providers exist)', async () => {
    providers = [{ id: 'p' }]
    renderGate()
    await flush()
    expect(screen.getByText('the app')).toBeTruthy()
    expect(checkClipboard).not.toHaveBeenCalled()
  })

  it('does not check past first run (onboarding dismissed)', async () => {
    dismissed = true
    renderGate()
    await flush()
    expect(screen.getByText('the app')).toBeTruthy()
    expect(checkClipboard).not.toHaveBeenCalled()
  })

  it('does not check when the store already holds a link', async () => {
    useConnectIntentStore.setState({ intent: INTENT })
    renderGate()
    await flush()
    expect(screen.getByText('confirm https://cinna.example.com')).toBeTruthy()
    expect(checkClipboard).not.toHaveBeenCalled()
  })
})

describe('OnboardingGate AI source detection', () => {
  it('keeps the placeholder until detection answers, then paints Welcome with it', async () => {
    checkClipboard.mockResolvedValue(null)
    const answer = deferred<AiSourceDetection>()
    aiSources.mockReturnValue(answer.promise)
    renderGate()
    await flush()
    // The clipboard has answered; detection has not.
    expect(screen.queryByText('welcome')).toBeNull()
    answer.resolve(FOUND)
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(screen.getByText('claude detected')).toBeTruthy()
    expect(screen.getByText('ollama card')).toBeTruthy()
    expect(aiSources).toHaveBeenCalledTimes(1)
  })

  it('asks once under StrictMode', async () => {
    checkClipboard.mockResolvedValue(null)
    render(
      <StrictMode>
        <OnboardingGate>
          <div>the app</div>
        </OnboardingGate>
      </StrictMode>
    )
    await flush()
    expect(aiSources).toHaveBeenCalledTimes(1)
    expect(screen.getByText('claude detected')).toBeTruthy()
  })

  it('paints Welcome after the cap with nothing detected; a late answer brings the labels, never a card', async () => {
    vi.useFakeTimers()
    checkClipboard.mockResolvedValue(null)
    const answer = deferred<AiSourceDetection>()
    aiSources.mockReturnValue(answer.promise)
    renderGate()
    await flush()
    expect(screen.queryByText('welcome')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(AI_SOURCES_WAIT_MS)
    })
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(screen.getByText('claude not detected')).toBeTruthy()
    expect(screen.getByText('no ollama card')).toBeTruthy()

    answer.resolve(FOUND)
    await flush()
    expect(screen.getByText('claude detected')).toBeTruthy()
    expect(screen.getByText('no ollama card')).toBeTruthy()
  })

  it('keeps the whole wait within one cap, alongside the clipboard check', async () => {
    vi.useFakeTimers()
    checkClipboard.mockReturnValue(new Promise(() => {}))
    aiSources.mockReturnValue(new Promise(() => {}))
    renderGate()
    act(() => {
      vi.advanceTimersByTime(Math.max(CLIPBOARD_WAIT_MS, AI_SOURCES_WAIT_MS))
    })
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(AI_SOURCES_WAIT_MS).toBeLessThanOrEqual(600)
  })

  it('reads a failed detection as nothing detected', async () => {
    checkClipboard.mockResolvedValue(null)
    aiSources.mockRejectedValue(new Error('ipc down'))
    renderGate()
    await flush()
    expect(screen.getByText('welcome')).toBeTruthy()
    expect(screen.getByText('claude not detected')).toBeTruthy()
  })

  it('detects on forced onboarding too', async () => {
    forced = true
    providers = [{ id: 'p' }]
    renderGate()
    await flush()
    expect(aiSources).toHaveBeenCalledTimes(1)
    expect(screen.getByText('claude detected')).toBeTruthy()
  })

  it('asks nothing past first run', async () => {
    dismissed = true
    renderGate()
    await flush()
    expect(screen.getByText('the app')).toBeTruthy()
    expect(aiSources).not.toHaveBeenCalled()
  })
})

describe('OnboardingGate end of first run', () => {
  it.each(['connected', 'skipped'] as const)('ends first run the same way when it ended %s', async (how) => {
    checkClipboard.mockResolvedValue(null)
    renderGate()
    await flush()
    act(() => {
      screen.getByRole('button', { name: `finish ${how}` }).click()
    })
    expect(screen.getByText('the app')).toBeTruthy()
    expect(markDismissed).toHaveBeenCalledTimes(1)
  })

  it('mounts its children (the external controller overlay among them) only once first run is over', async () => {
    checkClipboard.mockResolvedValue(null)
    renderGate()
    await flush()
    expect(screen.queryByText('the app')).toBeNull()
    act(() => {
      screen.getByRole('button', { name: 'finish skipped' }).click()
    })
    expect(screen.getByText('the app')).toBeTruthy()
  })

  it('arms the first-agent redirect only when first run ended connected', async () => {
    // Mutation: mount it on `skipped` too, and a user who chose to look around
    // first is pushed into Add an agent anyway.
    checkClipboard.mockResolvedValue(null)
    renderGate()
    await flush()
    act(() => {
      screen.getByRole('button', { name: 'finish connected' }).click()
    })
    expect(screen.getByText('first agent redirect')).toBeTruthy()
  })

  it('does not arm it when first run was skipped', async () => {
    checkClipboard.mockResolvedValue(null)
    renderGate()
    await flush()
    act(() => {
      screen.getByRole('button', { name: 'finish skipped' }).click()
    })
    expect(screen.getByText('the app')).toBeTruthy()
    expect(screen.queryByText('first agent redirect')).toBeNull()
  })

  it('does not arm it on a launch past first run', async () => {
    dismissed = true
    renderGate()
    await flush()
    expect(screen.getByText('the app')).toBeTruthy()
    expect(screen.queryByText('first agent redirect')).toBeNull()
  })
})
