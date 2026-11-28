import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiSourceDetection } from '../../../shared/aiSources'

/**
 * The bounded detection ask behind the Welcome cards: one ask, settled by the
 * answer or the cap, and an answer after the cap never replaces what painted.
 */

const aiSources = vi.fn<() => Promise<AiSourceDetection>>()
;(window as unknown as { api: unknown }).api = { localTools: { aiSources } }

const { useBoundedAiSources, AI_SOURCES_WAIT_MS } = await import('./useAiSources')
const { NO_AI_SOURCES } = await import('../../../shared/aiSources')

const FOUND: AiSourceDetection = {
  engines: { claude: { detected: true }, codex: { detected: false }, antigravity: { detected: false } },
  ollama: { detected: true, host: 'http://127.0.0.1:11434', model: 'llama3' }
}

afterEach(() => {
  vi.useRealTimers()
  aiSources.mockReset()
})

describe('useBoundedAiSources', () => {
  it('asks nothing while disabled', () => {
    const { result } = renderHook(() => useBoundedAiSources(false))
    expect(aiSources).not.toHaveBeenCalled()
    expect(result.current.settled).toBe(false)
  })

  it('settles with the answer when it comes in time', async () => {
    aiSources.mockResolvedValue(FOUND)
    const { result } = renderHook(() => useBoundedAiSources(true))
    await act(async () => {})
    expect(result.current).toEqual({ settled: true, sources: FOUND })
  })

  it('settles empty at the cap, then takes only the engine labels from the late answer', async () => {
    vi.useFakeTimers()
    let answer!: (value: AiSourceDetection) => void
    aiSources.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const { result } = renderHook(() => useBoundedAiSources(true))
    act(() => {
      vi.advanceTimersByTime(AI_SOURCES_WAIT_MS)
    })
    expect(result.current).toEqual({ settled: true, sources: NO_AI_SOURCES })
    await act(async () => answer(FOUND))
    // Mutation: drop the late answer whole, and a cold first launch shows no label.
    // Or take it whole, and an Ollama card appears in a list already on screen.
    expect(result.current).toEqual({ settled: true, sources: { engines: FOUND.engines, ollama: NO_AI_SOURCES.ollama } })
  })

  it('settles empty on a failure', async () => {
    aiSources.mockRejectedValue(new Error('ipc down'))
    const { result } = renderHook(() => useBoundedAiSources(true))
    await act(async () => {})
    expect(result.current).toEqual({ settled: true, sources: NO_AI_SOURCES })
  })
})
