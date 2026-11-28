import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../../shared/localAgents'
import type {
  CredentialsEnvImportPlanResult,
  CredentialsEnvImportResult,
  CredentialsLockChangedEvent,
  CredentialsLockResult,
  CredentialsLockStatusDto
} from '../../../../../../shared/credentialsLock'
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
let planResult: CredentialsEnvImportPlanResult
let importAnswer: () => Promise<CredentialsEnvImportResult>
const credentialsLock = {
  status: vi.fn(async () => status),
  set: vi.fn(async (): Promise<CredentialsLockResult> => setResult),
  lockNow: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  unlock: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  envImportPlan: vi.fn(async (): Promise<CredentialsEnvImportPlanResult> => planResult),
  envImport: vi.fn((): Promise<CredentialsEnvImportResult> => importAnswer()),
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
  enabled: false, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, envValues: { count: 0, importable: false }, sealing: 'unavailable', sealingNew: false
}

const TOKEN = 'plan-token-1'
const PLAN = {
  slots: [
    { name: 'Vendor API', type: 'api_token', envNames: ['VENDOR_API_API_TOKEN'] },
    { name: 'Work mail', type: 'email_imap', envNames: ['MAIL_HOST', 'MAIL_PASSWORD'] }
  ],
  unmapped: [{ name: 'STRAY', reason: 'no_slot' as const }, { name: 'GH_TOKEN', reason: 'already_attached' as const }],
  token: TOKEN
}

beforeEach(() => {
  status = { ...OFF }
  setResult = { ok: true }
  schedules = []
  changed = null
  planResult = { ok: true, plan: PLAN }
  importAnswer = async () => ({ ok: true, imported: 2 })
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

  it('Phase 2 in the state row: sealed (once with the move sentence), another build’s, and nothing where it is unavailable', async () => {
    status = { ...OFF, enabled: true, sealing: 'on', sealingNew: true }
    renderSection()
    await screen.findByText('Locked')
    const line = (): string | null | undefined => document.querySelector('[data-credentials-lock-sealing]')?.textContent
    expect(line()).toBe('Sealed by this Mac’s Secure Enclave. Sealed local credentials don’t move to another Mac: enter them again there')
    status = { ...status, sealingNew: false }
    await push()
    await waitFor(() => expect(line()).toBe('Sealed by this Mac’s Secure Enclave'))
    status = { ...status, sealing: 'other-build' }
    await push()
    await waitFor(() => expect(line()).toBe('Sealed by another build: enter this agent’s local credentials again here'))
    expect(document.querySelector('[data-credentials-lock-sealing]')?.getAttribute('data-credentials-lock-sealing')).toBe('other-build')
    status = { ...status, sealing: 'unavailable' }
    await push()
    await waitFor(() => expect(document.querySelector('[data-credentials-lock-sealing]')).toBeNull())
    expect(screen.getByText('Unlocks with Touch ID or your Mac password')).toBeTruthy()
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

  describe('.env import', () => {
    const ON = (count: number, importable = true): CredentialsLockStatusDto => ({ ...OFF, enabled: true, envValues: { count, importable } })
    const row = (): HTMLElement | null => document.querySelector('[data-credentials-lock-env]')
    const dialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Import credentials/.env' })
    async function openDialog(): Promise<void> {
      renderSection()
      await screen.findByText('credentials/.env still holds 3 values outside the lock')
      fireEvent.click(screen.getByRole('button', { name: 'Import…' }))
      await screen.findByRole('dialog', { name: 'Import credentials/.env' })
    }

    it('shows the row only with the lock on and values in the file', async () => {
      status = { ...OFF, envValues: { count: 3, importable: true } }
      renderSection()
      await waitFor(() => expect(lockSwitch().disabled).toBe(false))
      expect(row()).toBeNull()
      cleanup()
      status = ON(0)
      renderSection()
      await screen.findByText('Locked')
      expect(row()).toBeNull()
      expect(screen.queryByRole('button', { name: 'Import…' })).toBeNull()
      cleanup()
      status = ON(1)
      renderSection()
      expect(await screen.findByText('credentials/.env still holds 1 value outside the lock')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Import…' })).toBeTruthy()
    })

    it('Import… opens the confirm with what moves, what stays and what the file keeps', async () => {
      status = ON(3)
      await openDialog()
      expect(credentialsLock.envImportPlan).toHaveBeenCalledWith('folder:alpha')
      const d = dialog()
      const moving = within(d).getByRole('list', { name: 'Credentials to import' })
      expect(within(moving).getByText('Vendor API')).toBeTruthy()
      expect(within(moving).getByText('API token')).toBeTruthy()
      expect(within(moving).getByText('Email · IMAP')).toBeTruthy()
      expect(within(moving).getByText('MAIL_PASSWORD')).toBeTruthy()
      const staying = within(d).getByRole('list', { name: 'Staying in credentials/.env' })
      expect(within(staying).getByText('STRAY')).toBeTruthy()
      expect(within(staying).getByText(/no declared credential uses it/)).toBeTruthy()
      expect(within(staying).getByText(/its credential is already attached in Cinna/)).toBeTruthy()
      expect(within(d).getByText('The file keeps each imported name as a comment; the values leave it.')).toBeTruthy()
      expect(within(d).getByRole('button', { name: 'Import 2 credentials' })).toBeTruthy()
    })

    it('Cancel closes it and the row stays; nothing is imported', async () => {
      status = ON(3)
      await openDialog()
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(row()).toBeTruthy()
      expect(credentialsLock.envImport).not.toHaveBeenCalled()
    })

    it('confirm: undismissable while it runs, closes on success with the plan token handed back', async () => {
      status = ON(3)
      let finish: (value: CredentialsEnvImportResult) => void = () => {}
      importAnswer = () => new Promise((resolve) => { finish = resolve })
      await openDialog()
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Import 2 credentials' }))
      const busy = await within(dialog()).findByRole('button', { name: 'Importing…' })
      expect((busy as HTMLButtonElement).disabled).toBe(true)
      expect((within(dialog()).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(dialog()).toBeTruthy()
      expect(credentialsLock.envImport).toHaveBeenCalledWith('folder:alpha', TOKEN)
      status = ON(1, false)
      await act(async () => { finish({ ok: true, imported: 2 }) })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(await screen.findByText('credentials/.env still holds 1 value outside the lock')).toBeTruthy()
      // Nothing importable left: the row is neutral and offers no Import….
      expect(screen.queryByRole('button', { name: 'Import…' })).toBeNull()
    })

    it('the file changed under the dialog: the list is read again in place, and said so', async () => {
      status = ON(3)
      importAnswer = async () => ({ ok: false, code: 'env_changed' })
      await openDialog()
      planResult = { ok: true, plan: { ...PLAN, slots: [PLAN.slots[0]], token: 'plan-token-2' } }
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Import 2 credentials' }))
      expect(await within(dialog()).findByText('The file changed; this list is up to date now.')).toBeTruthy()
      expect(within(dialog()).queryByRole('alert')).toBeNull()
      expect(credentialsLock.envImportPlan).toHaveBeenCalledTimes(2)
      importAnswer = async () => ({ ok: true, imported: 1 })
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Import 1 credential' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(credentialsLock.envImport).toHaveBeenLastCalledWith('folder:alpha', 'plan-token-2')
    })

    it('values nothing can take: a neutral row with no Import…', async () => {
      status = ON(2, false)
      renderSection()
      expect(await screen.findByText('credentials/.env still holds 2 values outside the lock')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Import…' })).toBeNull()
    })

    it('Import… says it is reading while the plan loads, at one width', async () => {
      status = ON(3)
      let give: (value: CredentialsEnvImportPlanResult) => void = () => {}
      credentialsLock.envImportPlan.mockImplementationOnce(() => new Promise((resolve) => { give = resolve }))
      renderSection()
      fireEvent.click(await screen.findByRole('button', { name: 'Import…' }))
      expect(await screen.findByRole('button', { name: 'Reading…' })).toBeTruthy()
      await act(async () => { give({ ok: true, plan: PLAN }) })
      expect(await screen.findByRole('dialog', { name: 'Import credentials/.env' })).toBeTruthy()
    })

    it('a refusal is said beside the button and closes nothing', async () => {
      status = ON(3)
      importAnswer = async () => ({ ok: false, code: 'turn_in_progress' })
      await openDialog()
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Import 2 credentials' }))
      expect(await within(dialog()).findByText(/This agent is running\. Nothing was imported/)).toBeTruthy()
      expect(dialog()).toBeTruthy()
      expect((within(dialog()).getByRole('button', { name: 'Import 2 credentials' }) as HTMLButtonElement).disabled).toBe(false)
    })

    it('a plan that cannot import anything says so and offers no import', async () => {
      status = ON(3)
      planResult = { ok: true, plan: { slots: [], unmapped: [{ name: 'GMAIL_TOKEN', reason: 'unsupported_type' }], token: TOKEN } }
      await openDialog()
      expect(within(dialog()).getByText(/nothing can be imported/)).toBeTruthy()
      expect(within(dialog()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Close'])
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('a refused plan is said in the section, and no dialog opens', async () => {
      status = ON(3)
      planResult = { ok: false, code: 'not_enabled' }
      renderSection()
      fireEvent.click(await screen.findByRole('button', { name: 'Import…' }))
      expect(await screen.findByRole('alert')).toBeTruthy()
      expect(screen.getByRole('alert').textContent).toBe('Credentials Lock is off for this agent.')
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})
