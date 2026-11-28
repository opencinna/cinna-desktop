import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * **Login probes stop once something works.** A signed-out engine's probe is a
 * process spawn every ten seconds; once another fact already makes the machine
 * working, the remaining probes must not poll — and they resume as soon as it
 * stops being working.
 */

const api = vi.hoisted(() => ({
  claudeAuth: vi.fn(),
  codexAuth: vi.fn(),
  antigravityAuth: vi.fn()
}))

;(window as unknown as { api: unknown }).api = {
  engine: {
    defaultRuntime: async () => ({ engine: 'claude' }),
    claudeBinary: async () => ({ state: 'ready', path: '/x/claude', source: 'managed', version: '1' }),
    codexBinary: async () => ({ state: 'ready', path: '/x/codex', source: 'managed', version: '1' }),
    antigravityBinary: async () => ({ state: 'unresolved' })
  },
  localTools: {
    claudeAuth: api.claudeAuth,
    codexAuth: api.codexAuth,
    antigravityAuth: api.antigravityAuth,
    list: async () => []
  },
  providers: { list: async () => [], onAccountConfigSynced: () => () => {} }
}

const { useWorkingRuntime } = await import('./useWorkingRuntime')

function Probe(): React.JSX.Element {
  const facts = useWorkingRuntime()
  return <div data-testid="facts">{facts.known ? String(facts.working) : 'unknown'}</div>
}

let client: QueryClient
function mount(): void {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>
  )
}

const flush = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.claudeAuth.mockReset().mockResolvedValue({ state: 'logged_in', authMethod: 'claude.ai' })
  api.codexAuth.mockReset().mockResolvedValue({ state: 'logged_out' })
  api.antigravityAuth.mockReset().mockResolvedValue({ state: 'logged_out' })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useWorkingRuntime', () => {
  it('does not poll the signed-out engines while one signed in already makes it work', async () => {
    mount()
    await flush()
    await flush()
    expect(screen.getByTestId('facts').textContent).toBe('true')
    const codex = api.codexAuth.mock.calls.length
    const antigravity = api.antigravityAuth.mock.calls.length
    await flush(45_000)
    expect(api.codexAuth.mock.calls.length).toBe(codex)
    expect(api.antigravityAuth.mock.calls.length).toBe(antigravity)
  })

  it('polls them again once nothing works any more', async () => {
    mount()
    await flush()
    await flush()
    expect(screen.getByTestId('facts').textContent).toBe('true')
    // Claude signed out elsewhere; a focus re-read brings the answer in.
    api.claudeAuth.mockResolvedValue({ state: 'logged_out', authMethod: null })
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['claude-auth'] })
    })
    await flush()
    expect(screen.getByTestId('facts').textContent).toBe('false')
    const codex = api.codexAuth.mock.calls.length
    await flush(25_000)
    expect(api.codexAuth.mock.calls.length).toBeGreaterThan(codex)
  })

  it('polls a signed-out engine while nothing works', async () => {
    api.claudeAuth.mockResolvedValue({ state: 'logged_out', authMethod: null })
    mount()
    await flush()
    await flush()
    expect(screen.getByTestId('facts').textContent).toBe('false')
    const codex = api.codexAuth.mock.calls.length
    await flush(25_000)
    expect(api.codexAuth.mock.calls.length).toBeGreaterThan(codex)
  })
})
