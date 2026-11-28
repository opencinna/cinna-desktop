import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { AiSourceDetection } from '../../../../shared/aiSources'

/**
 * "Connect Cinna to AI": the onboarding steps in a dialog, painted only once
 * detection is in, so the list never fills in under the pointer.
 */

/** The steps' own callbacks, as the stub last received them. */
const steps = vi.hoisted(() => ({
  onPendingChange: undefined as undefined | ((pending: boolean) => void),
  onComplete: undefined as undefined | ((outcome: 'connected' | 'skipped') => void)
}))

vi.mock('../auth/OnboardingScreen', () => ({
  OnboardingSteps: ({
    variant,
    aiSources,
    onPendingChange,
    onComplete
  }: {
    variant: string
    aiSources: AiSourceDetection
    onPendingChange?: (pending: boolean) => void
    onComplete: (outcome: 'connected' | 'skipped') => void
  }) => {
    steps.onPendingChange = onPendingChange
    steps.onComplete = onComplete
    return (
      <div>
        steps {variant} {aiSources.engines.codex.detected ? 'codex detected' : 'codex not detected'}
      </div>
    )
  }
}))

const aiSources = vi.fn<() => Promise<AiSourceDetection>>()
;(window as unknown as { api: unknown }).api = {
  localTools: { aiSources },
  engine: { onClaudeState: () => () => {}, onCodexState: () => () => {}, onAntigravityState: () => () => {} }
}

const { ConnectAiModal } = await import('./ConnectAiModal')

const FOUND: AiSourceDetection = {
  engines: { claude: { detected: false }, codex: { detected: true }, antigravity: { detected: false } },
  ollama: { detected: false, host: null, model: null }
}

describe('ConnectAiModal', () => {
  it('paints nothing until detection answers, then the connect variant with it', async () => {
    let answer!: (value: AiSourceDetection) => void
    aiSources.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(<ConnectAiModal onClose={vi.fn()} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => answer(FOUND))
    expect(screen.getByRole('dialog', { name: 'Connect Cinna to AI' })).toBeTruthy()
    expect(screen.getByText('steps connect codex detected')).toBeTruthy()
  })

  it('closes on Escape', async () => {
    aiSources.mockResolvedValue(FOUND)
    const onClose = vi.fn()
    render(<ConnectAiModal onClose={onClose} />)
    await act(async () => {})
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(onClose).toHaveBeenCalled()
  })

  it.each([
    ['Escape', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))],
    ['a press outside', () => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))]
  ])('ignores %s while a connect, key save or sign-in is in flight, and answers it again after', async (_label, dismiss) => {
    // Mutation: hand `pending: false` to the chrome again, and Escape hides a
    // connect that keeps running in main.
    aiSources.mockResolvedValue(FOUND)
    const onClose = vi.fn()
    render(<ConnectAiModal onClose={onClose} />)
    await act(async () => {})
    act(() => steps.onPendingChange?.(true))
    act(() => dismiss())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Connect Cinna to AI' })).toBeTruthy()
    act(() => steps.onPendingChange?.(false))
    act(() => dismiss())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('reports a finished connect before it closes, and a Close as no connect', async () => {
    aiSources.mockResolvedValue(FOUND)
    const order: string[] = []
    const onClose = vi.fn(() => order.push('close'))
    const onConnected = vi.fn(() => order.push('connected'))
    render(<ConnectAiModal onClose={onClose} onConnected={onConnected} />)
    await act(async () => {})
    act(() => steps.onComplete?.('skipped'))
    expect(order).toEqual(['close'])
    act(() => steps.onComplete?.('connected'))
    expect(order).toEqual(['close', 'connected', 'close'])
  })
})
