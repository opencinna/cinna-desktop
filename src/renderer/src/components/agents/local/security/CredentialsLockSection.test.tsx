import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../../shared/localAgents'
import type { CredentialsLockChangedEvent, CredentialsLockResult, CredentialsLockStatusDto } from '../../../../../../shared/credentialsLock'
import { CredentialsLockSection } from './CredentialsLockSection'
import { useCredentialsLockWatch } from '../../../../hooks/useCredentialsLock'

/**
 * Security → Credentials Lock in each state: off, on and locked, on and
 * unlocked with its ticking countdown (or until Cinna quits), a helper too old
 * to turn it on, a refusal said beside the switch, a vault agent (no section)
 * and the schedules hint.
 */

let status: CredentialsLockStatusDto
let setResult: CredentialsLockResult
let schedules: Array<{ name: string; binding: { enabled: boolean } | null }>
let changed: ((event: CredentialsLockChangedEvent) => void) | null
const credentialsLock = {
  status: vi.fn(async () => status),
  set: vi.fn(async (): Promise<CredentialsLockResult> => setResult),
  lockNow: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  unlock: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  onChanged: vi.fn((cb: (event: CredentialsLockChangedEvent) => void) => {
    changed = cb
    return () => { changed = null }
  })
}
const serviceCredentials = {
  helper: vi.fn(async () => ({ ok: true, value: { needsUpdate: true, stamp: { mtimeMs: 1, size: 2, hash: 'h' } } })),
  updateHelper: vi.fn(async () => ({ ok: true, value: undefined }))
}
const localSchedules = { list: vi.fn(async () => schedules) }

const OFF: CredentialsLockStatusDto = {
  enabled: false, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false
}

beforeEach(() => {
  status = { ...OFF }
  setResult = { ok: true }
  schedules = []
  changed = null
  ;(window as unknown as { api: unknown }).api = { credentialsLock, serviceCredentials, localSchedules }
  vi.clearAllMocks()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function agent(overrides: Partial<LocalAgentDto> = {}): LocalAgentDto {
  return { id: 'folder:alpha', name: 'Alpha', path: '/tmp/alpha', kind: 'kit', ...overrides } as LocalAgentDto
}

function renderSection(a: LocalAgentDto = agent()): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Harness(): React.JSX.Element {
    useCredentialsLockWatch()
    return createElement(CredentialsLockSection, { agent: a })
  }
  render(createElement(QueryClientProvider, { client }, createElement(Harness)))
}

const lockSwitch = (): HTMLButtonElement => screen.getByRole('switch', { name: 'Lock this agent’s credentials' }) as HTMLButtonElement
const push = async (): Promise<void> => { await act(async () => { changed?.({ agentId: 'folder:alpha' }) }) }

describe('CredentialsLockSection', () => {
  it('off: the switch alone, with the threat model behind its (?)', async () => {
    renderSection()
    expect(screen.getByRole('heading', { name: 'Credentials Lock' })).toBeTruthy()
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    expect(lockSwitch().getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('combobox', { name: 'Lock after' })).toBeNull()
    expect(screen.queryByText('Locked')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'About Lock this agent’s credentials' }))
    expect(screen.getByText(/other agents, backups, sync and disk-scanning malware/)).toBeTruthy()
    expect(screen.getByText(/Agent Vault covers those/)).toBeTruthy()
    expect(screen.getByText(/private scratch folder/)).toBeTruthy()
    expect(screen.getByText('A linked cloud agent keeps its own copy, outside the lock.')).toBeTruthy()
    expect(screen.getByText(/waits up to 90 s for you; then the run fails and the Inbox says so/)).toBeTruthy()
  })

  it('turning it on asks main with the default window, and the push redraws it on', async () => {
    renderSection()
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    status = { ...OFF, enabled: true }
    fireEvent.click(lockSwitch())
    await waitFor(() => expect(credentialsLock.set).toHaveBeenCalledWith('folder:alpha', { lockAfterMs: 300_000 }))
    await push()
    await waitFor(() => expect(lockSwitch().getAttribute('aria-checked')).toBe('true'))
  })

  it('on and locked: Locked, the method in words, Lock after, and no Lock now', async () => {
    status = { ...OFF, enabled: true }
    renderSection()
    expect(await screen.findByText('Locked')).toBeTruthy()
    expect(screen.getByText('Unlocks with Touch ID or your Mac password')).toBeTruthy()
    expect((screen.getByRole('combobox', { name: 'Lock after' }) as HTMLSelectElement).value).toBe('300000')
    expect(document.querySelector('[data-credentials-lock-after-value]')?.textContent).toBe('Also locks when this Mac locks or sleeps')
    expect(screen.queryByRole('button', { name: /Lock now/ })).toBeNull()
    expect(screen.queryByText('Scheduled runs will wait for you to unlock')).toBeNull()
  })

  it('says the in-app method where there is no system check', async () => {
    status = { ...OFF, enabled: true, method: 'in-app' }
    renderSection()
    expect(await screen.findByText('Unlocks with confirmation in Cinna (no system check)')).toBeTruthy()
  })

  it('on and unlocked: the countdown ticks in its fixed slot, and Lock now locks', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    status = { ...OFF, enabled: true, state: 'unlocked', until: Date.now() + 252_000 }
    renderSection()
    await waitFor(() => expect(screen.getByText(/Unlocked · locks in/)).toBeTruthy())
    const slot = document.querySelector('[data-credentials-lock-countdown]') as HTMLElement
    expect(slot.textContent).toBe('4:12')
    expect(slot.className).toContain('tabular-nums')
    expect(slot.className).toContain('min-w-')
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect((document.querySelector('[data-credentials-lock-countdown]') as HTMLElement).textContent).toBe('4:10')
    status = { ...status, state: 'locked', until: null }
    fireEvent.click(screen.getByRole('button', { name: /Lock now/ }))
    await waitFor(() => expect(credentialsLock.lockNow).toHaveBeenCalledWith('folder:alpha'))
    await waitFor(() => expect(screen.getByText('Locked')).toBeTruthy())
  })

  it('on and unlocked until Cinna quits: no countdown', async () => {
    status = { ...OFF, enabled: true, lockAfterMs: 0, state: 'unlocked', until: null }
    renderSection()
    expect(await screen.findByText('Unlocked until Cinna quits')).toBeTruthy()
    expect(document.querySelector('[data-credentials-lock-countdown]')).toBeNull()
    expect(screen.getByRole('button', { name: /Lock now/ })).toBeTruthy()
  })

  it('helper outdated: the switch is off-limits and the row offers Update credential helper', async () => {
    status = { ...OFF, helperOutdated: true }
    renderSection()
    expect(await screen.findByText('Update the credential helper first')).toBeTruthy()
    expect(lockSwitch().disabled).toBe(true)
    const update = screen.getByRole('button', { name: 'Update credential helper' }) as HTMLButtonElement
    await waitFor(() => expect(update.disabled).toBe(false))
    status = { ...OFF }
    fireEvent.click(update)
    await waitFor(() => expect(serviceCredentials.updateHelper).toHaveBeenCalledWith('folder:alpha', { mtimeMs: 1, size: 2, hash: 'h' }))
    // The lock's status is read again: the switch is free once the helper is new enough.
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    expect(screen.queryByText('Update the credential helper first')).toBeNull()
  })

  it('helper outdated is said in a neutral tone, not as a warning', async () => {
    status = { ...OFF, helperOutdated: true }
    renderSection()
    const label = await screen.findByText('Update the credential helper first')
    const row = label.closest('.flex') as HTMLElement
    expect(row.querySelector('.lucide-triangle-alert, .lucide-alert-triangle')).toBeNull()
  })

  it('a denied turn-off is said beside the switch, and the switch stays on', async () => {
    status = { ...OFF, enabled: true }
    setResult = { ok: false, code: 'denied' }
    renderSection()
    await screen.findByText('Locked')
    fireEvent.click(lockSwitch())
    await waitFor(() => expect(credentialsLock.set).toHaveBeenCalledWith('folder:alpha', null))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Not changed: you did not confirm.')
    expect(lockSwitch().getAttribute('aria-checked')).toBe('true')
    // Last in the section: nothing above it moved.
    const section = screen.getByRole('heading', { name: 'Credentials Lock' }).closest('section') as HTMLElement
    const all = section.querySelectorAll('*')
    expect(all[all.length - 1] === alert || alert.contains(all[all.length - 1])).toBe(true)
    // Another action clears it.
    fireEvent.change(screen.getByRole('combobox', { name: 'Lock after' }), { target: { value: '30000' } })
    setResult = { ok: true }
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('another refusal shows main’s sentence; a denied longer window is said under Lock after', async () => {
    setResult = { ok: false, code: 'helper_outdated', message: 'Update credential helper first: this agent’s helper cannot read locked credentials.' }
    renderSection()
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    fireEvent.click(lockSwitch())
    expect((await screen.findByRole('alert')).textContent).toMatch(/Update credential helper first/)
    cleanup()

    status = { ...OFF, enabled: true }
    setResult = { ok: false, code: 'denied' }
    renderSection()
    const select = await screen.findByRole('combobox', { name: 'Lock after' })
    fireEvent.change(select, { target: { value: '0' } })
    await waitFor(() => expect(credentialsLock.set).toHaveBeenCalledWith('folder:alpha', { lockAfterMs: 0 }))
    expect((await screen.findByRole('alert')).textContent).toBe('Not changed: you did not confirm.')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })

  it('a vault agent gets no section, and nothing is asked', () => {
    renderSection(agent({ vault: { vaultId: 'v1', state: 'locked', engine: 'claude' } }))
    expect(screen.queryByRole('heading', { name: 'Credentials Lock' })).toBeNull()
    expect(credentialsLock.status).not.toHaveBeenCalled()
  })

  it('says scheduled runs will wait, only for an agent with a schedule on here', async () => {
    status = { ...OFF, enabled: true }
    schedules = [{ name: 'daily', binding: { enabled: true } }]
    renderSection()
    expect(await screen.findByText('Scheduled runs will wait for you to unlock')).toBeTruthy()
    cleanup()
    // Its own line: Until Cinna quits keeps its value line beside it.
    status = { ...OFF, enabled: true, lockAfterMs: 0 }
    renderSection()
    expect(await screen.findByText('Scheduled runs will wait for you to unlock')).toBeTruthy()
    expect(document.querySelector('[data-credentials-lock-after-value]')?.textContent).toBe('Still locks when this Mac locks or sleeps')
    cleanup()
    schedules = [{ name: 'daily', binding: null }]
    renderSection()
    await screen.findByText('Locked')
    await waitFor(() => expect(localSchedules.list).toHaveBeenCalledTimes(3))
    expect(screen.queryByText('Scheduled runs will wait for you to unlock')).toBeNull()
  })
})
