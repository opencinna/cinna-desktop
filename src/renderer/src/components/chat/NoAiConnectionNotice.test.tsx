import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The new-chat screen's standing notice: shown exactly while nothing chats and
 * agents could run on works, held until every fact is known, with no dismiss —
 * and its Connect opening the card list.
 */

const api = vi.hoisted(() => ({
  defaultRuntime: vi.fn(),
  providers: vi.fn(),
  claudeAuth: vi.fn(),
  codexAuth: vi.fn(),
  claudeBinary: vi.fn(),
  codexBinary: vi.fn(),
  antigravityAuth: vi.fn(),
  antigravityBinary: vi.fn(),
  tools: vi.fn()
}))

vi.mock('./ConnectAiModal', () => ({
  ConnectAiModal: ({ onClose, onConnected }: { onClose: () => void; onConnected?: () => void }) => (
    <div role="dialog" aria-label="Connect Cinna to AI">
      <button type="button" onClick={onClose}>Close</button>
      <button
        type="button"
        onClick={() => {
          onConnected?.()
          onClose()
        }}
      >
        Finish connected
      </button>
    </div>
  )
}))

;(window as unknown as { api: unknown }).api = {
  localTools: {
    claudeAuth: api.claudeAuth,
    codexAuth: api.codexAuth,
    antigravityAuth: api.antigravityAuth,
    list: api.tools
  },
  engine: {
    defaultRuntime: api.defaultRuntime,
    claudeBinary: api.claudeBinary,
    codexBinary: api.codexBinary,
    antigravityBinary: api.antigravityBinary
  },
  providers: { list: api.providers, onAccountConfigSynced: () => () => {} }
}

const { NoAiConnectionNotice, NO_AI_CONNECTION_TEXT } = await import('./NoAiConnectionNotice')

let client: QueryClient
function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <NoAiConnectionNotice />
    </QueryClientProvider>
  )
}

const region = () => screen.queryByRole('region', { name: 'AI connection' })
const ready = { state: 'ready', path: '/x/bin', source: 'managed', version: '1' }

/**
 * Wait until every fact the notice decides on has been asked for and answered,
 * so "renders nothing" means the rule hid it, not that it was still loading.
 */
async function settle(): Promise<void> {
  for (const probe of [api.claudeAuth, api.codexAuth, api.antigravityAuth, api.claudeBinary, api.codexBinary, api.antigravityBinary, api.tools]) {
    await waitFor(() => expect(probe).toHaveBeenCalled())
  }
  for (let i = 0; i < 5; i++) await act(async () => {})
}

beforeEach(() => {
  // A machine with nothing working: no credential, no CLI (whose probe then says unknown).
  api.defaultRuntime.mockReset().mockResolvedValue({ engine: 'opencode' })
  api.providers.mockReset().mockResolvedValue([])
  api.claudeAuth.mockReset().mockResolvedValue({ state: 'unknown', authMethod: null })
  api.codexAuth.mockReset().mockResolvedValue({ state: 'unknown' })
  api.claudeBinary.mockReset().mockResolvedValue({ state: 'unresolved' })
  api.codexBinary.mockReset().mockResolvedValue({ state: 'unresolved' })
  api.antigravityAuth.mockReset().mockResolvedValue({ state: 'logged_out' })
  api.antigravityBinary.mockReset().mockResolvedValue({ state: 'unresolved' })
  api.tools.mockReset().mockResolvedValue([])
})

describe('NoAiConnectionNotice', () => {
  it('says so in one row with Connect, and no dismiss, when nothing works', async () => {
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
    expect(screen.getByText(NO_AI_CONNECTION_TEXT)).toBeTruthy()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Connect'])
  })

  it('Connect opens the card list in a dialog', async () => {
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(screen.getByRole('dialog', { name: 'Connect Cinna to AI' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(region()).not.toBeNull()
  })

  it('keeps the dialog open when the notice goes away underneath it', async () => {
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    // A connect's sign-in finished before the dialog did.
    api.claudeAuth.mockResolvedValue({ state: 'logged_in', authMethod: 'claude.ai' })
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['claude-auth'] })
    })
    await waitFor(() => expect(region()).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Connect Cinna to AI' })).toBeTruthy()
  })

  it('shows nothing until every fact is known', async () => {
    api.antigravityBinary.mockReturnValue(new Promise(() => {}))
    mount()
    await waitFor(() => expect(api.tools).toHaveBeenCalled())
    for (let i = 0; i < 5; i++) await act(async () => {})
    expect(region()).toBeNull()
  })

  it('stays hidden, and asks no CLI, when OpenCode has a credential to run on', async () => {
    api.providers.mockResolvedValue([{ id: 'p1', type: 'openai', enabled: true, hasApiKey: true, unsupported: false }])
    mount()
    await waitFor(() => expect(api.providers).toHaveBeenCalled())
    for (let i = 0; i < 5; i++) await act(async () => {})
    expect(region()).toBeNull()
    expect(api.claudeAuth).not.toHaveBeenCalled()
    expect(api.codexAuth).not.toHaveBeenCalled()
    expect(api.antigravityAuth).not.toHaveBeenCalled()
  })

  it('shows when the only credential is switched off', async () => {
    api.providers.mockResolvedValue([{ id: 'p1', type: 'openai', enabled: false, hasApiKey: true, unsupported: false }])
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
  })

  it('stays hidden while a CLI is signed in, even when chats run on an API key', async () => {
    api.defaultRuntime.mockResolvedValue({ engine: 'claude' })
    api.providers.mockResolvedValue([{ id: 'p1', type: 'anthropic', enabled: true, hasApiKey: true, unsupported: false }])
    api.claudeAuth.mockResolvedValue({ state: 'logged_in', authMethod: 'claude.ai' })
    api.claudeBinary.mockResolvedValue(ready)
    mount()
    await settle()
    expect(region()).toBeNull()
  })

  it('stays hidden when an installed CLI cannot say whether it is signed in', async () => {
    api.defaultRuntime.mockResolvedValue({ engine: 'claude' })
    api.claudeBinary.mockResolvedValue(ready)
    mount()
    await settle()
    expect(region()).toBeNull()
  })

  it('stays hidden for a claude of its own on PATH, before the pinned copy exists', async () => {
    api.defaultRuntime.mockResolvedValue({ engine: 'claude' })
    api.tools.mockResolvedValue([{ id: 'claude', available: true }])
    mount()
    await settle()
    expect(region()).toBeNull()
  })

  it('stays hidden when Antigravity is signed in', async () => {
    api.defaultRuntime.mockResolvedValue({ engine: 'antigravity' })
    api.antigravityAuth.mockResolvedValue({ state: 'logged_in' })
    api.antigravityBinary.mockResolvedValue({ ...ready, version: null })
    mount()
    await settle()
    expect(region()).toBeNull()
  })

  it('stays hidden when Antigravity is installed and its probe cannot tell', async () => {
    api.antigravityAuth.mockResolvedValue({ state: 'unknown' })
    api.antigravityBinary.mockResolvedValue({ ...ready, version: null })
    mount()
    await settle()
    expect(region()).toBeNull()
  })

  it('shows when Antigravity is installed but signed out', async () => {
    api.defaultRuntime.mockResolvedValue({ engine: 'antigravity' })
    api.antigravityBinary.mockResolvedValue({ ...ready, version: null })
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
  })

  it('shows when the Default runtime is a CLI that is signed out', async () => {
    api.defaultRuntime.mockResolvedValue({ engine: 'claude' })
    api.claudeAuth.mockResolvedValue({ state: 'logged_out', authMethod: 'none' })
    api.claudeBinary.mockResolvedValue(ready)
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
  })

  /**
   * A connect that ended `enabled`: the login fact it invalidated is being
   * re-read, and until it answers the cached one still says nothing works.
   */
  async function connectEnabled(answer: Promise<unknown>): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    api.claudeAuth.mockReturnValue(answer)
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['claude-auth'] })
      fireEvent.click(screen.getByRole('button', { name: 'Finish connected' }))
    })
  }

  it('does not flash back after a connect reports enabled, while the facts are re-read', async () => {
    // Mutation: no hold, and the stale "signed out" brings the notice back the
    // moment the dialog closes, until the refetch answers.
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
    let answer!: (value: unknown) => void
    await connectEnabled(new Promise((resolve) => { answer = resolve }))
    expect(screen.queryByRole('dialog')).toBeNull()
    for (let i = 0; i < 5; i++) await act(async () => {})
    expect(region()).toBeNull()
    await act(async () => answer({ state: 'logged_in', authMethod: 'claude.ai' }))
    for (let i = 0; i < 5; i++) await act(async () => {})
    expect(region()).toBeNull()
  })

  it('comes back once the re-read facts say nothing works after all', async () => {
    mount()
    await waitFor(() => expect(region()).not.toBeNull())
    let answer!: (value: unknown) => void
    await connectEnabled(new Promise((resolve) => { answer = resolve }))
    expect(region()).toBeNull()
    await act(async () => answer({ state: 'unknown', authMethod: null }))
    await waitFor(() => expect(region()).not.toBeNull())
  })
})
