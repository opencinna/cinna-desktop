import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialsLockedInboxItem, InboxSnapshot } from '../../../../shared/inbox'

/**
 * A scheduled run whose agent's credentials stayed locked (Credentials Lock): a
 * card naming the agent (a link to its page), the schedule and why, and Dismiss,
 * which dismisses the item in main and says so in place.
 */

const listMock = vi.fn<() => Promise<InboxSnapshot>>()
const dismissInbox = vi.fn(async (_id: string): Promise<unknown> => ({ ok: true }))

;(window as unknown as { api: Record<string, unknown> }).api = {
  app: { setTheme: async () => undefined },
  inbox: { list: () => listMock(), answer: vi.fn() },
  credentialsLock: { dismissInbox },
  tasks: { list: async () => [] },
  agents: {
    list: async () => [{ id: 'folder:ledger', name: 'Ledger' }],
    syncRemote: async () => ({ success: true }),
    onRemoteSyncComplete: () => () => {},
    onReadinessChanged: () => () => {}
  }
}

const { InboxView } = await import('./InboxView')
const { useUIStore } = await import('../../stores/ui.store')

const ITEM: CredentialsLockedInboxItem = {
  kind: 'credentials_locked', id: 'm1', agentId: 'folder:ledger', agentName: 'Ledger', scheduleName: 'Daily invoices',
  credentialNames: ['Gmail (work)'], reason: 'timeout', at: new Date(1000)
}
const snapshot = (credentialsLocked: CredentialsLockedInboxItem[]): InboxSnapshot =>
  ({ entries: [], unreadable: [], dispatch: [], updates: [], disconnected: [], github: [], credentialsLocked })

let client: QueryClient
function wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return createElement(QueryClientProvider, { client }, children)
}
const TITLE = 'Ledger’s credentials stayed locked during a scheduled run'

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  vi.clearAllMocks()
  listMock.mockReset()
  useUIStore.setState({ activeView: 'inbox', activeLocalAgentId: null } as never)
})
afterEach(() => client.clear())

describe('the Credentials Lock card — a scheduled run that could not unlock', () => {
  it('names the agent, the schedule and why; the name opens its page', async () => {
    listMock.mockResolvedValue(snapshot([ITEM]))
    render(createElement(InboxView), { wrapper })
    const card = await screen.findByRole('article', { name: TITLE })
    expect(within(card).getByText('“Daily invoices” failed while they stayed locked: nobody confirmed the unlock within 90 s. It asked for Gmail (work).')).toBeTruthy()
    expect(within(card).getByText('Credentials Lock')).toBeTruthy()
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['Ledger', 'Dismiss'])
    fireEvent.click(within(card).getByRole('button', { name: 'Ledger' }))
    expect(useUIStore.getState().activeLocalAgentId).toBe('folder:ledger')
  })

  it('a scheduled prompt’s run says it ran, not that it failed (its turn may have finished)', async () => {
    listMock.mockResolvedValue(snapshot([{ ...ITEM, runKind: 'prompt', reason: 'refused' }]))
    render(createElement(InboxView), { wrapper })
    const card = await screen.findByRole('article', { name: TITLE })
    expect(within(card).getByText('“Daily invoices” ran while they stayed locked: the unlock was declined. It asked for Gmail (work).')).toBeTruthy()
  })

  it('Dismiss dismisses it in main and the card stays, saying so', async () => {
    listMock.mockResolvedValue(snapshot([ITEM]))
    render(createElement(InboxView), { wrapper })
    const card = await screen.findByRole('article', { name: TITLE })
    listMock.mockResolvedValue(snapshot([]))
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(dismissInbox).toHaveBeenCalledWith('m1'))
    expect(await within(card).findByText('Dismissed.')).toBeTruthy()
  })

  it('a dismiss that fails keeps the button and says why under it', async () => {
    dismissInbox.mockRejectedValueOnce(new Error("Error invoking remote method 'credentials-lock:dismiss-inbox': Error: Not activated"))
    listMock.mockResolvedValue(snapshot([{ ...ITEM, reason: 'refused', credentialNames: [] }]))
    render(createElement(InboxView), { wrapper })
    const card = await screen.findByRole('article', { name: TITLE })
    expect(within(card).getByText('“Daily invoices” failed while they stayed locked: the unlock was declined.')).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }))
    expect((await within(card).findByRole('alert')).textContent).toBe('Not activated')
    expect(within(card).getByRole('button', { name: 'Dismiss' })).toBeTruthy()
  })
})
