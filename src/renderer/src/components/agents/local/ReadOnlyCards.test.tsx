import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../shared/localAgents'
import { CommandsCard, CredentialsCard, type OpenCredentialsFile } from './ReadOnlyCards'
import { useFinishSetupStore } from '../../../stores/finishSetup.store'

/**
 * The Commands card's "Run" button — the agent page's half of Phase 7a's
 * `/run:<name>` deliverable (the composer's `/` popup is the other half, and
 * is covered by `agentService.listCliCommands.test.ts` and
 * `commandService.test.ts` on the main side; there is nothing renderer-only
 * left to pin for it once a chat exists — see `useCliCommands`/`ChatInput`,
 * unchanged by this phase).
 *
 * `startNewChat`, `setActiveView` and `setSidebarTab` are the three calls this
 * button has to make correctly — everything downstream of them (chat creation,
 * the actual `/run:` dispatch) is already covered elsewhere and is not
 * re-proven here.
 */

const startNewChat = vi.fn().mockResolvedValue(undefined)
vi.mock('../../../hooks/useNewChatFlow', () => ({
  useNewChatFlow: () => ({ startNewChat })
}))

const setActiveView = vi.fn()
const setSidebarTab = vi.fn()
vi.mock('../../../stores/ui.store', () => ({
  useUIStore: (
    selector: (s: {
      setActiveView: typeof setActiveView
      setSidebarTab: typeof setSidebarTab
    }) => unknown
  ) => selector({ setActiveView, setSidebarTab })
}))

/** Main's per-slot setup answer, which names the account a held slot comes from. */
const setup = vi.hoisted(() => ({ value: undefined as unknown }))
vi.mock('../../../hooks/useServiceCredentials', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCredentialSetup: (_id: string, enabled: boolean) => ({ data: enabled ? setup.value : undefined })
}))

// `useOpenAgentPath` is a real react-query mutation calling `window.api` —
// never invoked in these tests (nothing here clicks "reveal"), but the
// mutation hook still needs the shape to exist and a query client to mount.
;(
  window as unknown as {
    api: {
      localAgents: {
        openPath: () => Promise<void>
        openCredentials: () => Promise<{ created: boolean; revealed: boolean }>
      }
    }
  }
).api = {
  localAgents: {
    openPath: async () => undefined,
    openCredentials: async () => ({ created: false, revealed: false })
  }
}

function agent(overrides: Partial<LocalAgentDto> = {}): LocalAgentDto {
  return {
    id: 'folder:alpha',
    name: 'Alpha',
    commands: [
      { name: 'check', description: 'Run the checks', command: 'python scripts/check.py', localCommand: 'uv run scripts/check.py' }
    ],
    ...overrides
  } as LocalAgentDto
}

function renderCard(a: LocalAgentDto): ReturnType<typeof render> {
  const client = new QueryClient()
  return render(
    createElement(QueryClientProvider, { client }, createElement(CommandsCard, { agent: a }))
  )
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('CommandsCard — Run', () => {
  it('switches to the chat view and starts a direct chat sending /run:<name>', async () => {
    renderCard(agent())
    fireEvent.click(screen.getByRole('button', { name: /run/i }))

    expect(setActiveView).toHaveBeenCalledWith('chat')
    // The run leaves the user in a conversation, so the sidebar follows it —
    // the same move both "Start chat" buttons make.
    expect(setSidebarTab).toHaveBeenCalledWith('chats')
    await waitFor(() => expect(startNewChat).toHaveBeenCalledTimes(1))
    expect(startNewChat).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '/run:check',
        agentIds: ['folder:alpha'],
        mode: null,
        providerId: null,
        mcpIds: []
      })
    )
  })

  it('disables every Run button while one is in flight, and re-enables once it settles', async () => {
    let release!: () => void
    startNewChat.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    renderCard(
      agent({
        commands: [
          { name: 'check', description: '', command: 'x', localCommand: 'x' },
          { name: 'deploy', description: '', command: 'y', localCommand: 'y' }
        ]
      })
    )
    const buttons = () => screen.getAllByRole('button', { name: /run|starting/i }) as HTMLButtonElement[]
    fireEvent.click(buttons()[0])

    await waitFor(() => expect(buttons()[1].disabled).toBe(true))
    expect(buttons()[0].disabled).toBe(true)

    release()
    await waitFor(() => expect(buttons()[1].disabled).toBe(false))
  })

  it('shows the empty-state copy and no Run button when the catalog is empty', () => {
    renderCard(agent({ commands: [] }))
    expect(screen.queryByRole('button', { name: /run/i })).toBeNull()
    expect(screen.getByText(/no commands yet/i)).toBeTruthy()
  })
})

describe('CredentialsCard — a slot an unavailable account holds', () => {
  const slot = (over: Record<string, unknown> = {}) => ({
    name: 'Vendor Portal', type: 'api_token', optional: false, envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_TOKEN'], presentKeys: [], satisfied: false, attachment: null, ...over
  })
  const card = (credentials: unknown[]) => render(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CredentialsCard, { agent: agent({ credentials } as never), env: null })))

  it('says whose it is in the warning tone, not a missing dash', () => {
    setup.value = { slots: [{ name: 'Vendor Portal', state: 'account_unavailable', account: { key: 'k', userId: 'u', name: 'Alice Whitfield', email: 'a@corp.com', host: 'core.corp', reason: 'signed_out', current: false, credentials: 1, aiCredential: false } }] }
    try {
      card([slot({ attachment: { credentialId: 'r', state: 'account_unavailable' } })])
      const label = screen.getByTestId('held-slot-label')
      expect(label.textContent).toBe('Alice is signed out')
      expect(label.className).toContain('--color-warning')
      expect(label.getAttribute('title')).toBe('Alice is signed out: its credential comes from that account. (Alice Whitfield <a@corp.com> core.corp)')
    } finally { setup.value = undefined }
  })

  it('says nothing of an account for a slot that is simply missing', () => {
    card([slot()])
    expect(screen.queryByTestId('held-slot-label')).toBeNull()
    expect(screen.queryByTestId('other-build-slot-label')).toBeNull()
  })

  it('says Enter again in the warning tone for a slot another build sealed, the build in its title', () => {
    card([slot({ attachment: { credentialId: 'r', state: 'sealed_other_build', sealedBy: null } })])
    const label = screen.getByTestId('other-build-slot-label')
    expect(label.textContent).toBe('Enter again')
    expect(label.className).toContain('--color-warning')
    expect(label.getAttribute('title')).toBe('Vendor Portal — sealed by another build of Cinna; enter it again to use it here.')
    expect(screen.queryByTestId('held-slot-label')).toBeNull()
  })
})

describe('CredentialsCard — no declared slots', () => {
  const card = (attachedCount?: number) => render(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CredentialsCard, { agent: agent({ credentials: [] } as never), env: null, attachedCount })))

  it('says the agent declares none, and with records attached that those are still given to it', () => {
    card()
    expect(screen.getByText('This agent declares no credentials.')).toBeTruthy()
    cleanup()
    card(1)
    expect(screen.getByText('This agent declares no credentials. The ones attached below are still given to it.')).toBeTruthy()
  })
})

describe('CredentialsCard — Credentials Lock (round 3)', () => {
  const api = window.api as unknown as Record<string, unknown>
  const slot = (over: Record<string, unknown> = {}) => ({
    name: 'Vendor Portal', type: 'api_token', optional: false, envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_TOKEN'], presentKeys: [], satisfied: true, attachment: null, ...over
  })
  const listProtected = vi.fn(async () => ({ ok: true, rows: [
    { ref: 'r1', source: 'local', kind: 'value', slot: 'Vendor Portal', name: 'Vendor', type: 'api_token', serviceUri: null, protectedAt: 1, fields: [], secretFields: [] },
    { ref: 'c1', source: 'cloud', kind: 'value', slot: 'Mail', name: 'Mail', type: 'api_token', serviceUri: null, protectedAt: null, fields: [], secretFields: [] }
  ] }))
  const lockWith = (enabled: boolean) => {
    api.credentialsLock = {
      status: vi.fn(async () => ({ enabled, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null })),
      listProtected
    }
  }
  const env = { open: vi.fn(), pending: false, outcome: () => null } satisfies OpenCredentialsFile
  const card = (over: Partial<LocalAgentDto> = {}) => render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    createElement(CredentialsCard, { agent: agent({ credentials: [slot(), slot({ name: 'Mail' })], ...over } as never), env })))
  afterEach(() => {
    delete api.credentialsLock
    useFinishSetupStore.setState({ editing: {} })
  })

  it('locked: the header reads Edit credentials and opens the dialog, the footnote says the lock keeps the values, a protected slot wears Protected', async () => {
    lockWith(true)
    card()
    const header = await screen.findByRole('button', { name: 'Edit credentials' })
    expect(header.getAttribute('title')).toBe('Credentials Lock keeps this agent’s values: edit them in Cinna')
    // A pencil, not the file glyph: it edits, it opens no file.
    expect(header.querySelector('svg.lucide-pencil')).toBeTruthy()
    expect(header.querySelector('svg.lucide-file-text')).toBeNull()
    expect(screen.getByText(/Credentials Lock keeps these values in Cinna, never in/)).toBeTruthy()
    expect(screen.queryByText(/Values live in/)).toBeNull()
    await waitFor(() => expect(document.querySelectorAll('[data-protected-badge]')).toHaveLength(1))
    // Only the slot a local protected record fills: a cloud one is the server's.
    expect(document.querySelector('[data-protected-badge]')!.parentElement!.textContent).toContain('Vendor Portal')
    fireEvent.click(header)
    expect(useFinishSetupStore.getState().editing['folder:alpha']).toEqual({ focus: null, seq: expect.any(Number) })
    expect(env.open).not.toHaveBeenCalled()
  })

  it('unlocked: the header opens credentials/.env as before, no badge, and the lock’s list is never read', async () => {
    lockWith(false)
    listProtected.mockClear()
    card()
    const header = await screen.findByRole('button', { name: 'credentials/.env' })
    await waitFor(() => expect((api.credentialsLock as { status: ReturnType<typeof vi.fn> }).status).toHaveBeenCalled())
    expect(screen.getByText(/Values live in/)).toBeTruthy()
    fireEvent.click(header)
    expect(env.open).toHaveBeenCalledWith('credentials')
    expect(document.querySelector('[data-protected-badge]')).toBeNull()
    expect(listProtected).not.toHaveBeenCalled()
    expect(useFinishSetupStore.getState().editing['folder:alpha']).toBeUndefined()
  })

  it('while the lock status is still being read, the header is inert and keeps the file’s name; then it opens the dialog', async () => {
    let answer: (() => void) | null = null
    api.credentialsLock = {
      status: vi.fn(() => new Promise((resolve) => { answer = () => resolve({ enabled: true, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null }) })),
      listProtected
    }
    card()
    const header = screen.getByRole('button', { name: 'credentials/.env' }) as HTMLButtonElement
    expect(header.disabled).toBe(true)
    fireEvent.click(header)
    expect(env.open).not.toHaveBeenCalled()
    expect(header.querySelector('svg.lucide-file-text')).toBeTruthy()
    await act(async () => { answer!() })
    const edit = await screen.findByRole('button', { name: 'Edit credentials' }) as HTMLButtonElement
    expect(edit.disabled).toBe(false)
    fireEvent.click(edit)
    expect(useFinishSetupStore.getState().editing['folder:alpha']).toBeTruthy()
    expect(env.open).not.toHaveBeenCalled()
  })

  it('a status read that failed counts as unlocked: the header opens credentials/.env', async () => {
    api.credentialsLock = { status: vi.fn(async () => { throw new Error('no') }), listProtected }
    card()
    const header = screen.getByRole('button', { name: 'credentials/.env' }) as HTMLButtonElement
    await waitFor(() => expect(header.disabled).toBe(false))
    fireEvent.click(header)
    expect(env.open).toHaveBeenCalledWith('credentials')
  })

  it('a vault agent asks nothing of the lock', async () => {
    lockWith(true)
    card({ vault: { state: 'running' } } as never)
    // A query that never runs is no wait: the header works as before.
    expect((await screen.findByRole('button', { name: 'credentials/.env' }) as HTMLButtonElement).disabled).toBe(false)
    expect((api.credentialsLock as { status: ReturnType<typeof vi.fn> }).status).not.toHaveBeenCalled()
  })
})
