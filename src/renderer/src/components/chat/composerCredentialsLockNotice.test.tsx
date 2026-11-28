import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../shared/localAgents'
import type { CredentialsLockChangedEvent, CredentialsLockResult, CredentialsLockStatusDto } from '../../../../shared/credentialsLock'
import { useCredentialsLockNotice } from './composerCredentialsLockNotice'
import { ComposerNoticePanel } from './ComposerNoticePanel'
import { useCredentialsLockWatch } from '../../hooks/useCredentialsLock'

/**
 * The composer's "Waiting for you to unlock <Agent>’s credentials" row: shown
 * while a read is held, with Unlock (which joins a prompt already up without
 * an error), and gone once the held reads are answered.
 */

let status: CredentialsLockStatusDto
let unlockResult: CredentialsLockResult
let changed: ((event: CredentialsLockChangedEvent) => void) | null
const credentialsLock = {
  status: vi.fn(async () => status),
  unlock: vi.fn(async (): Promise<CredentialsLockResult> => unlockResult),
  onChanged: vi.fn((cb: (event: CredentialsLockChangedEvent) => void) => {
    changed = cb
    return () => { changed = null }
  })
}

const LOCKED: CredentialsLockStatusDto = {
  enabled: true, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, envValues: { count: 0, importable: false }, sealing: 'unavailable', sealingNew: false
}
const WAITING: CredentialsLockStatusDto = { ...LOCKED, pending: { credentialNames: ['Gmail (work)'], since: 1000 } }

beforeEach(() => {
  status = { ...WAITING }
  unlockResult = { ok: true }
  changed = null
  ;(window as unknown as { api: unknown }).api = { credentialsLock }
  vi.clearAllMocks()
})
afterEach(() => cleanup())

const folder = (over: Partial<LocalAgentDto> = {}): LocalAgentDto =>
  ({ id: 'folder:ledger', name: 'Ledger', path: '/tmp/ledger', kind: 'kit', ...over }) as LocalAgentDto

function renderNotice(f: LocalAgentDto = folder()): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Harness(): React.JSX.Element {
    useCredentialsLockWatch()
    const notice = useCredentialsLockNotice(f)
    return createElement(ComposerNoticePanel, { notices: notice ? [notice] : [] })
  }
  render(createElement(QueryClientProvider, { client }, createElement(Harness)))
}
const push = async (): Promise<void> => { await act(async () => { changed?.({ agentId: 'folder:ledger' }) }) }

describe('useCredentialsLockNotice', () => {
  it('shows the waiting row with Unlock while a read is held, and leaves when it is answered', async () => {
    renderNotice()
    expect(await screen.findByText('Waiting for you to unlock Ledger’s credentials')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Unlock/ }))
    await waitFor(() => expect(credentialsLock.unlock).toHaveBeenCalledWith('folder:ledger'))
    status = { ...LOCKED, state: 'unlocked', until: Date.now() + 60_000 }
    await push()
    await waitFor(() => expect(screen.queryByText(/Waiting for you to unlock/)).toBeNull())
  })

  it('a prompt already up is joined: the sentence says where to confirm, with no error', async () => {
    unlockResult = { ok: false, code: 'prompt_open' }
    renderNotice()
    await screen.findByText('Waiting for you to unlock Ledger’s credentials')
    fireEvent.click(screen.getByRole('button', { name: /Unlock/ }))
    expect(await screen.findByText('Waiting for you to unlock Ledger’s credentials. Confirm in the open Touch ID sheet.')).toBeTruthy()
    expect(screen.queryByText(/Couldn't unlock/)).toBeNull()
  })

  it('names the Cinna dialog for the in-app method', async () => {
    status = { ...WAITING, method: 'in-app' }
    unlockResult = { ok: false, code: 'prompt_open' }
    renderNotice()
    await screen.findByText('Waiting for you to unlock Ledger’s credentials')
    fireEvent.click(screen.getByRole('button', { name: /Unlock/ }))
    expect(await screen.findByText('Waiting for you to unlock Ledger’s credentials. Confirm in the open Cinna dialog.')).toBeTruthy()
  })

  it('keeps Unlock busy while its press is in flight, even when the wait changes under it', async () => {
    let finish: (r: CredentialsLockResult) => void = () => {}
    credentialsLock.unlock.mockImplementationOnce(() => new Promise<CredentialsLockResult>((resolve) => { finish = resolve }))
    renderNotice()
    await screen.findByText('Waiting for you to unlock Ledger’s credentials')
    fireEvent.click(screen.getByRole('button', { name: /Unlock/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Unlock/ }).getAttribute('aria-busy')).toBe('true'))
    status = { ...WAITING, pending: { credentialNames: ['Odoo'], since: 2000 } }
    await push()
    await waitFor(() => expect(credentialsLock.status).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: /Unlock/ }).getAttribute('aria-busy')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /Unlock/ }))
    expect(credentialsLock.unlock).toHaveBeenCalledTimes(1)
    await act(async () => finish({ ok: false, code: 'denied' }))
    // Answered for the old wait: the new one is not said to have failed.
    expect(screen.queryByText(/Couldn't unlock/)).toBeNull()
  })

  it('a refusal is said in the row’s own sentence', async () => {
    unlockResult = { ok: false, code: 'denied' }
    renderNotice()
    await screen.findByText('Waiting for you to unlock Ledger’s credentials')
    fireEvent.click(screen.getByRole('button', { name: /Unlock/ }))
    expect(await screen.findByText('Waiting for you to unlock Ledger’s credentials. Couldn\'t unlock — you did not confirm.')).toBeTruthy()
  })

  it('says nothing with no read held, with the lock off, or for a vault agent', async () => {
    status = { ...LOCKED }
    renderNotice()
    await waitFor(() => expect(credentialsLock.status).toHaveBeenCalled())
    expect(screen.queryByText(/Waiting for you to unlock/)).toBeNull()
    cleanup()
    status = { ...WAITING, enabled: false }
    renderNotice()
    await waitFor(() => expect(credentialsLock.status).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(/Waiting for you to unlock/)).toBeNull()
    cleanup()
    status = { ...WAITING }
    renderNotice(folder({ vault: { vaultId: 'v1', state: 'unlocked', engine: 'claude' } }))
    expect(credentialsLock.status).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Waiting for you to unlock/)).toBeNull()
  })
})
