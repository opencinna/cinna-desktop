import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../shared/localAgents'
import type { CredentialsLockChangedEvent, CredentialsLockResult, CredentialsLockStatusDto } from '../../../../shared/credentialsLock'
import { useCredentialsLockNotice, useCredentialsProtectionNotice } from './composerCredentialsLockNotice'
import { tellAgentOutsideMessage, tellAgentProtectedMessage } from '../../utils/credentialsLockText'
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
  enabled: true, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false, sealedBy: null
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

describe('useCredentialsProtectionNotice', () => {
  const dismissProtected = vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true }))
  const serviceCredentials = {
    helper: vi.fn(async () => ({ ok: true, value: { needsUpdate: true, stamp: { mtimeMs: 1, size: 2, hash: 'h' } } })),
    updateHelper: vi.fn(async (): Promise<{ ok: true; value: undefined } | { ok: false; code: string; message: string }> => ({ ok: true, value: undefined }))
  }
  let told: string[]
  function renderProtection(f: LocalAgentDto = folder()): void {
    ;(window as unknown as { api: unknown }).api = { credentialsLock: { ...credentialsLock, dismissProtected }, serviceCredentials }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    function Harness(): React.JSX.Element {
      useCredentialsLockWatch()
      const notice = useCredentialsProtectionNotice(f, (text) => told.push(text))
      return createElement(ComposerNoticePanel, { notices: notice ? [notice] : [] })
    }
    render(createElement(QueryClientProvider, { client }, createElement(Harness)))
  }
  const line = async (kind: string): Promise<HTMLElement> => waitFor(() => {
    const el = document.querySelector(`[data-credentials-lock-notice="${kind}"]`)
    expect(el).toBeTruthy()
    return el as HTMLElement
  })
  beforeEach(() => { told = []; dismissProtected.mockClear() })

  it('after a protection: "Protected A and B", Tell the agent sends the ready message and dismisses, × dismisses', async () => {
    status = { ...LOCKED, protectedNotice: { id: 'n1', names: ['A_TOKEN', 'B_TOKEN'], files: [], at: 1 } }
    renderProtection()
    expect((await line('protected')).textContent).toBe('Protected A_TOKEN and B_TOKEN')
    // The row says "Tell agent" (rule 20); its name says it sends the agent a message, its tooltip shows the message.
    const tell = screen.getByRole('button', { name: 'Tell agent: send the agent a message about the protected values' })
    expect(tell.textContent).toBe('Tell agent')
    expect(tell.getAttribute('title')).toBe(`Sends this message (after your draft, if there is one):\n\n${tellAgentProtectedMessage({ names: ['A_TOKEN', 'B_TOKEN'] })}`)
    fireEvent.click(tell)
    expect(told).toEqual([tellAgentProtectedMessage({ names: ['A_TOKEN', 'B_TOKEN'] })])
    await waitFor(() => expect(dismissProtected).toHaveBeenCalledWith('folder:ledger', 'n1'))
    dismissProtected.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the protection notice' }))
    await waitFor(() => expect(dismissProtected).toHaveBeenCalledWith('folder:ledger', 'n1'))
  })

  it('three or more: the first two and how many more, the full list in the title', async () => {
    status = { ...LOCKED, protectedNotice: { id: 'n2', names: ['A', 'B', 'C', 'D'], files: [], at: 1 } }
    renderProtection()
    expect((await line('protected')).textContent).toBe('Protected A, B and 2 more')
    expect(document.querySelector('[title="Protected A, B, C and D"]')).toBeTruthy()
  })

  it('one item outside: what, why and where it stays, wrapping rather than cut; Tell agent shows its message and sends it only when pressed', async () => {
    status = { ...LOCKED, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }] }
    renderProtection()
    const el = await line('outside')
    expect(el.textContent).toBe('FOO is outside the Credentials Lock: no credential slot declares it, so it stays in credentials/.env.')
    // A message for the user: up to two lines, never truncated to one.
    expect(el.closest('p')!.className).toContain('line-clamp-2')
    expect(el.closest('p')!.className).not.toContain('truncate')
    expect(el.closest('p')!.getAttribute('title')).toBe('FOO is outside the Credentials Lock: no credential slot declares it, so it stays in credentials/.env.')
    const message = tellAgentOutsideMessage({ name: 'FOO', where: 'env', reason: 'undeclared' })
    const tell = screen.getByRole('button', { name: 'Tell agent: send the agent a message asking it to fix this' })
    expect(tell.getAttribute('title')).toContain(message)
    expect(told).toEqual([])
    fireEvent.click(tell)
    expect(told).toEqual([message])
    expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull()
  })

  it('outside wins over a protection; a reason the agent cannot fix offers no action', async () => {
    status = { ...LOCKED, protectedNotice: { id: 'n3', names: ['A'], files: [], at: 1 }, outside: [{ name: 'GH_TOKEN', where: 'env', reason: 'already_attached', slot: 'GitHub' }] }
    renderProtection()
    expect((await line('outside')).textContent).toBe('GH_TOKEN is outside the Credentials Lock: GitHub already has a credential in Cinna, so it stays in credentials/.env.')
    expect(document.querySelector('[data-credentials-lock-notice="protected"]')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Tell agent: send the agent a message/ })).toBeNull()
  })

  it('several outside: each named with its reason in the row, up to two and how many more, every one in the title', async () => {
    status = { ...LOCKED, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }, { name: 'MAIL_HOST', where: 'env', reason: 'incomplete' }] }
    renderProtection()
    expect((await line('outside')).textContent).toBe('2 values are outside the Credentials Lock: FOO because no credential slot declares it, and MAIL_HOST because its credential slot is incomplete.')
    expect(screen.getByRole('button', { name: /^Tell agent: send the agent a message/ })).toBeTruthy()
    cleanup()
    status = { ...LOCKED, outside: [
      { name: 'huge.bin', where: 'file', reason: 'too_large' }, { name: 'FOO', where: 'env', reason: 'undeclared' }, { name: 'key.pem', where: 'file', reason: 'symlink' }
    ] }
    renderProtection()
    const el = await line('outside')
    expect(el.textContent).toBe('3 items are outside the Credentials Lock: huge.bin because it is over 1 MiB, FOO because no credential slot declares it, and 1 more.')
    expect(el.closest('p')!.getAttribute('title')).toBe([
      '3 items are outside the Credentials Lock:',
      'huge.bin because it is over 1 MiB, so it stays a plain file in credentials/',
      'FOO because no credential slot declares it, so it stays in credentials/.env',
      'key.pem because it is a link, which Cinna never follows, so it stays a link in credentials/'
    ].join('\n'))
  })

  it('a protected file: its name and how scripts read it; Tell the agent names credential_file_path', async () => {
    status = { ...LOCKED, protectedNotice: { id: 'n4', names: ['signing.pem'], files: ['signing.pem'], at: 1 } }
    renderProtection()
    const el = await line('protected')
    expect(el.textContent).toBe('Protected signing.pem: read it with credential_file_path()')
    expect(document.querySelector('[title=\'Protected signing.pem. Scripts read signing.pem with credential_file_path("signing.pem")\']')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Tell agent: send the agent a message/ }))
    expect(told).toEqual([tellAgentProtectedMessage({ names: ['signing.pem'], files: ['signing.pem'] })])
    expect(told[0]).toContain('credential_file_path("signing.pem")')
    expect(told[0]).not.toContain('`')
  })

  it('values and a file together: "Protected VENDOR_API_TOKEN and signing.pem: read files with credential_file_path()"', async () => {
    status = { ...LOCKED, protectedNotice: { id: 'n5', names: ['VENDOR_API_TOKEN', 'signing.pem'], files: ['signing.pem'], at: 1 } }
    renderProtection()
    expect((await line('protected')).textContent).toBe('Protected VENDOR_API_TOKEN and signing.pem: read files with credential_file_path()')
  })

  it('several files: "read them", with each file\'s full call in the title', async () => {
    status = { ...LOCKED, protectedNotice: { id: 'n6', names: ['a.pem', 'b.p12'], files: ['a.pem', 'b.p12'], at: 1 } }
    renderProtection()
    expect((await line('protected')).textContent).toBe('Protected a.pem and b.p12: read them with credential_file_path()')
    expect(document.querySelector('[title=\'Protected a.pem and b.p12. Scripts read a.pem with credential_file_path("a.pem") and b.p12 with credential_file_path("b.p12")\']')).toBeTruthy()
  })

  it('every credentials-lock row holds the dismiss slot: an inert placeholder where there is no ×', async () => {
    status = { ...LOCKED, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }] }
    renderProtection()
    await line('outside')
    const slot = document.querySelector('[data-notice-dismiss-slot]') as HTMLElement
    expect(slot).toBeTruthy()
    expect(slot.getAttribute('aria-hidden')).toBe('true')
    expect(slot.hasAttribute('inert')).toBe(true)
    expect(slot.className).toContain('invisible')
    cleanup()
    status = { ...LOCKED, protectedNotice: { id: 'n7', names: ['FOO'], files: [], at: 1 } }
    renderProtection()
    await line('protected')
    expect(screen.getByRole('button', { name: 'Dismiss the protection notice' })).toBeTruthy()
    expect(document.querySelector('[data-notice-dismiss-slot]')).toBeNull()
  })

  it('a file outside: its name and reason in credentials/, and Tell the agent asks for a smaller file', async () => {
    status = { ...LOCKED, outside: [{ name: 'signing.bin', where: 'file', reason: 'too_large' }] }
    renderProtection()
    expect((await line('outside')).textContent).toBe('signing.bin is outside the Credentials Lock: it is over 1 MiB, so it stays a plain file in credentials/.')
    fireEvent.click(screen.getByRole('button', { name: /^Tell agent: send the agent a message/ }))
    expect(told).toEqual([tellAgentOutsideMessage({ name: 'signing.bin', where: 'file', reason: 'too_large' })])
    expect(told[0]).toContain('Please use a smaller file')
    expect(screen.queryByRole('button', { name: 'Update helper' })).toBeNull()
  })

  it.each([
    ['symlink', 'key.pem is outside the Credentials Lock: it is a link, which Cinna never follows, so it stays a link in credentials/.'],
    ['total_too_large', 'big.p12 is outside the Credentials Lock: this agent’s secret files would pass 10 MB, so it stays a plain file in credentials/.'],
    ['invalid_filename', 'my key is outside the Credentials Lock: Cinna can’t keep a file with this name, so it stays a plain file in credentials/.']
  ] as const)('a file outside for %s: the reason, with Tell agent', async (reason, text) => {
    const name = text.split(' is outside')[0]
    status = { ...LOCKED, outside: [{ name, where: 'file', reason }] }
    renderProtection()
    expect((await line('outside')).textContent).toBe(text)
    expect(screen.getByRole('button', { name: /^Tell agent: send the agent a message/ })).toBeTruthy()
  })

  it('a file the old helper cannot serve: Update helper instead of Tell agent, even beside a fixable item; a failure is said in the sentence', async () => {
    status = { ...LOCKED, outside: [{ name: 'signing.pem', where: 'file', reason: 'helper_outdated' }] }
    renderProtection()
    expect((await line('outside')).textContent).toBe('signing.pem is outside the Credentials Lock: the credential helper is too old to serve files, so it stays a plain file in credentials/.')
    const update = screen.getByRole('button', { name: 'Update helper' })
    expect(update.getAttribute('title')).toBe('Update credential helper')
    // StableLabel keeps the pending label beside it, invisible, for its width.
    expect(update.textContent).toMatch(/^Update helper/)
    expect(screen.queryByRole('button', { name: /^Tell agent: send the agent a message/ })).toBeNull()
    await waitFor(() => expect(serviceCredentials.helper).toHaveBeenCalledWith('folder:ledger'))
    await waitFor(() => expect(update.getAttribute('aria-disabled')).toBeNull())
    serviceCredentials.updateHelper.mockResolvedValueOnce({ ok: false, code: 'stale', message: 'The helper changed on disk.' })
    fireEvent.click(update)
    await waitFor(() => expect(serviceCredentials.updateHelper).toHaveBeenCalledWith('folder:ledger', { mtimeMs: 1, size: 2, hash: 'h' }))
    // The failure follows the short opening, so it fits the row's two lines; the title keeps the reason too.
    const failed = await line('outside')
    expect(failed.textContent).toBe('signing.pem is outside the Credentials Lock. Couldn\'t update the credential helper — The helper changed on disk.')
    expect(failed.closest('p')!.getAttribute('title')).toBe('signing.pem is outside the Credentials Lock: the credential helper is too old to serve files, so it stays a plain file in credentials/.\nCouldn\'t update the credential helper — The helper changed on disk.')
    cleanup()
    status = { ...LOCKED, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }, { name: 'signing.pem', where: 'file', reason: 'helper_outdated' }] }
    renderProtection()
    expect((await line('outside')).textContent).toBe('2 items are outside the Credentials Lock: FOO because no credential slot declares it, and signing.pem because the credential helper is too old to serve files.')
    expect(screen.getByRole('button', { name: 'Update helper' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Tell agent: send the agent a message/ })).toBeNull()
  })

  it('nothing with the lock off, nothing to say, or a vault agent', async () => {
    status = { ...LOCKED, enabled: false, outside: [{ name: 'FOO', where: 'env', reason: 'undeclared' }] }
    renderProtection()
    await waitFor(() => expect(credentialsLock.status).toHaveBeenCalled())
    expect(document.querySelector('[data-credentials-lock-notice]')).toBeNull()
    cleanup()
    status = { ...LOCKED }
    renderProtection()
    await waitFor(() => expect(credentialsLock.status).toHaveBeenCalled())
    expect(document.querySelector('[data-credentials-lock-notice]')).toBeNull()
  })
})
