import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * **The card you pick becomes what Cinna runs on.** The first-launch pass may
 * set an installed but signed-out `claude` as the Default runtime, and a
 * credential counts only when the Default runtime runs on one. So finishing the
 * API-key path moves the Default runtime to OpenCode — through `settings:set`,
 * as a Settings pick does — and the machine then reads as working.
 *
 * Real query hooks end to end (providers, settings, the working-runtime facts);
 * only `window.api` is faked.
 */

const machine = vi.hoisted(() => ({
  engine: 'claude' as string,
  providers: [] as unknown[],
  setSetting: vi.fn()
}))

vi.mock('../../hooks/useAuth', () => ({
  useRegister: () => ({ mutateAsync: () => new Promise(() => {}), isPending: false }),
  useCinnaOAuthAbort: () => ({ mutate: vi.fn() })
}))
vi.mock('../../hooks/useChatModes', () => ({
  useUpsertChatMode: () => ({ mutateAsync: async () => ({ id: 'm1' }), isPending: false })
}))
vi.mock('../../hooks/useAiSources', () => ({
  useEngineConnect: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useEngineConnectRunning: () => ({ data: null })
}))

;(window as unknown as { api: unknown }).api = {
  connect: { deliverPasted: vi.fn(), consume: async () => ({ success: true }) },
  engine: {
    defaultRuntime: async () => ({ engine: machine.engine }),
    // `claude` is installed (the pinned binary), and signed out.
    claudeBinary: async () => ({ state: 'ready', path: '/x/claude', source: 'managed', version: '1' }),
    codexBinary: async () => ({ state: 'unresolved' }),
    antigravityBinary: async () => ({ state: 'unresolved' })
  },
  localTools: {
    claudeAuth: async () => ({ state: 'logged_out', authMethod: null }),
    codexAuth: async () => ({ state: 'unknown' }),
    antigravityAuth: async () => ({ state: 'logged_out' }),
    list: async () => []
  },
  providers: {
    list: async () => machine.providers,
    onAccountConfigSynced: () => () => {},
    testKey: async () => ({ success: true, models: [{ id: 'claude-sonnet-4', name: 'Sonnet' }] }),
    upsert: async (data: { type: string; name: string }) => {
      machine.providers = [{ id: 'p1', type: data.type, name: data.name, enabled: true, hasApiKey: true }]
      return { id: 'p1' }
    }
  },
  settings: {
    set: async (key: string, value: unknown) => {
      machine.setSetting(key, value)
      if (key === 'localAgentsDefaultEngine') machine.engine = String(value)
      return { success: true }
    },
    getAll: async () => ({})
  }
}

const { OnboardingSteps } = await import('./OnboardingScreen')
const { useWorkingRuntime } = await import('../../hooks/useWorkingRuntime')
const { NO_AI_SOURCES } = await import('../../../../shared/aiSources')

function Working(): React.JSX.Element {
  const facts = useWorkingRuntime()
  return <div data-testid="working">{facts.known && !facts.refreshing ? String(facts.working) : 'pending'}</div>
}

function mount(onComplete: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <Working />
      <OnboardingSteps variant="onboarding" onComplete={onComplete} aiSources={NO_AI_SOURCES} />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  machine.engine = 'claude'
  machine.providers = []
  machine.setSetting.mockReset()
})

describe('finishing the API-key path with a signed-out CLI as the Default runtime', () => {
  it('moves the Default runtime to OpenCode, so the machine reads as working', async () => {
    const onComplete = vi.fn()
    mount(onComplete)
    await waitFor(() => expect(screen.getByTestId('working').textContent).toBe('false'))

    fireEvent.click(screen.getByRole('button', { name: 'API key' }))
    fireEvent.click(screen.getByText('Anthropic'))
    fireEvent.change(screen.getByPlaceholderText('Paste your API key'), { target: { value: 'sk-ant-test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save & start' }) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save & start' }))
    })

    await waitFor(() => expect(onComplete).toHaveBeenCalledWith('connected'))
    expect(machine.setSetting).toHaveBeenCalledWith('localAgentsDefaultEngine', 'opencode')
    await waitFor(() => expect(screen.getByTestId('working').textContent).toBe('true'))
  })
})
