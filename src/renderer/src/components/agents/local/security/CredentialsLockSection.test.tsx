import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalAgentDto } from '../../../../../../shared/localAgents'
import type {
  CredentialsLockChangedEvent,
  CredentialsLockOnPreviewResult,
  CredentialsLockResult,
  CredentialsLockStatusDto,
  CredentialsProtectedResult,
  CredentialsRevealResult,
  ProtectedCredentialDto
} from '../../../../../../shared/credentialsLock'
import { CredentialsLockSection, credentialsLockSealingText } from './CredentialsLockSection'
import { PROTECTED_REVEAL_MS_KEY } from './ProtectedValuesList'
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
let previewResult: CredentialsLockOnPreviewResult
let protectedRows: ProtectedCredentialDto[]
let revealAnswer: () => Promise<CredentialsRevealResult>
const credentialsLock = {
  status: vi.fn(async () => status),
  set: vi.fn(async (): Promise<CredentialsLockResult> => setResult),
  lockNow: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  unlock: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  lockOnPreview: vi.fn(async (): Promise<CredentialsLockOnPreviewResult> => previewResult),
  listProtected: vi.fn(async (): Promise<CredentialsProtectedResult> => ({ ok: true, rows: protectedRows })),
  reveal: vi.fn((): Promise<CredentialsRevealResult> => revealAnswer()),
  replace: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  replaceFile: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  saveCopy: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  remove: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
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
  enabled: false, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false, sealedBy: null
}

const VENDOR: ProtectedCredentialDto = {
  ref: 'rec-1', source: 'local', kind: 'value', slot: 'Vendor API', name: 'Vendor API', type: 'api_token', serviceUri: null, protectedAt: Date.now() - 5.5 * 60_000,
  fields: ['api_token', 'api_token_type', 'api_token_template'], secretFields: ['api_token']
}

const SHA = 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12'
const SIGNING: ProtectedCredentialDto = {
  ref: 'rec-file', source: 'local', kind: 'file', slot: null, name: 'signing.pem', type: 'file', serviceUri: null, protectedAt: Date.now() - 60_000,
  fields: ['filename', 'content_base64', 'mime_type'], secretFields: ['content_base64'],
  file: { filename: 'signing.pem', size: 1_234, sha256: SHA, mimeType: null, text: true }
}

beforeEach(() => {
  status = { ...OFF }
  setResult = { ok: true }
  schedules = []
  changed = null
  previewResult = { ok: true, values: { names: [] }, files: { names: [] } }
  protectedRows = []
  revealAnswer = async () => ({ ok: true, kind: 'values', values: { api_token: 'sk-secret-1', api_token_type: 'bearer' } })
  window.localStorage.removeItem(PROTECTED_REVEAL_MS_KEY)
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
    status = { ...status, sealing: 'other-build', sealedBy: 'test' }
    await push()
    await waitFor(() => expect(line()).toBe('Sealed by a test build: enter local credentials again here'))
    expect(document.querySelector('[data-credentials-lock-sealing]')?.getAttribute('data-credentials-lock-sealing')).toBe('other-build')
    // Why, behind the (?) beside the line: never "version".
    fireEvent.click(screen.getByRole('button', { name: 'About values sealed by another build' }))
    expect(screen.getByRole('dialog', { name: 'About values sealed by another build' }).textContent)
      .toBe('They’re still saved, and that build can open them. This build can’t, because each build keeps its own key.')
    status = { ...status, sealing: 'unavailable' }
    await push()
    await waitFor(() => expect(document.querySelector('[data-credentials-lock-sealing]')).toBeNull())
    expect(screen.getByText('Unlocks with Touch ID or your Mac password')).toBeTruthy()
  })

  it('names the build that sealed the values, or another build when it cannot be told', () => {
    expect(credentialsLockSealingText('other-build', false, 'release')).toBe('Sealed by the released app: enter local credentials again here')
    expect(credentialsLockSealingText('other-build', false, 'dev')).toBe('Sealed by a development build: enter local credentials again here')
    expect(credentialsLockSealingText('other-build', false)).toBe('Sealed by another build: enter local credentials again here')
    expect(credentialsLockSealingText('other-build', false, null)).toBe('Sealed by another build: enter local credentials again here')
    // Only other-build names a build.
    expect(credentialsLockSealingText('on', false, 'dev')).toBe('Sealed by this Mac’s Secure Enclave')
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

  it('helper outdated: the switch is off-limits and the row offers Update helper', async () => {
    status = { ...OFF, helperOutdated: true }
    renderSection()
    expect(await screen.findByText('Update the credential helper first')).toBeTruthy()
    expect(lockSwitch().disabled).toBe(true)
    const update = screen.getByRole('button', { name: 'Update helper' }) as HTMLButtonElement
    expect(update.getAttribute('title')).toBe('Update credential helper')
    expect(update.textContent).toBe('Update helper')
    await waitFor(() => expect(update.disabled).toBe(false))
    status = { ...OFF }
    fireEvent.click(update)
    await waitFor(() => expect(serviceCredentials.updateHelper).toHaveBeenCalledWith('folder:alpha', { mtimeMs: 1, size: 2, hash: 'h' }))
    // The lock's status is read again: the switch is free once the helper is new enough.
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    expect(screen.queryByText('Update the credential helper first')).toBeNull()
  })

  it('helper outdated with the lock on: Update helper is offered, as a warning, and the switch still turns off', async () => {
    status = { ...OFF, enabled: true, helperOutdated: true }
    renderSection()
    const label = await screen.findByText('Update the credential helper')
    expect(screen.getByText('It’s too old for the lock, so turns and commands don’t start.')).toBeTruthy()
    expect(screen.queryByText('Update the credential helper first')).toBeNull()
    expect((label.closest('.flex') as HTMLElement).querySelector('.lucide-triangle-alert, .lucide-alert-triangle')).toBeTruthy()
    expect(lockSwitch().disabled).toBe(false)
    const update = screen.getByRole('button', { name: 'Update helper' }) as HTMLButtonElement
    await waitFor(() => expect(update.disabled).toBe(false))
    fireEvent.click(lockSwitch())
    await waitFor(() => expect(credentialsLock.set).toHaveBeenCalledWith('folder:alpha', null))
    status = { ...OFF, enabled: true }
    fireEvent.click(update)
    await waitFor(() => expect(screen.queryByText('Update the credential helper')).toBeNull())
    expect(serviceCredentials.updateHelper).toHaveBeenCalledWith('folder:alpha', { mtimeMs: 1, size: 2, hash: 'h' })
  })

  it('helper outdated with the lock on and locked: Locked stays below the warning, neutral rather than green', async () => {
    status = { ...OFF, enabled: true, helperOutdated: true, state: 'locked' }
    renderSection()
    const warning = await screen.findByText('Update the credential helper')
    const locked = screen.getByText('Locked')
    expect(warning.compareDocumentPosition(locked) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const row = locked.closest('.flex') as HTMLElement
    expect(row.innerHTML).not.toContain('--color-success')
    expect(screen.queryByText('Unlocks with Touch ID or your Mac password')).toBeNull()
    expect(screen.getByText('Lock after')).toBeTruthy()
  })

  it('helper outdated with the lock on and unlocked: the state row stays, below the warning, for Lock now', async () => {
    status = { ...OFF, enabled: true, helperOutdated: true, state: 'unlocked', until: Date.now() + 60_000 }
    renderSection()
    const warning = await screen.findByText('Update the credential helper')
    const lockNowButton = await screen.findByRole('button', { name: 'Lock now' })
    expect(warning.compareDocumentPosition(lockNowButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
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
    setResult = { ok: false, code: 'helper_outdated', message: 'Update helper first: this agent’s credential helper cannot read locked credentials.' }
    renderSection()
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    fireEvent.click(lockSwitch())
    expect((await screen.findByRole('alert')).textContent).toMatch(/Update helper first/)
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

  describe('turning it on (P3)', () => {
    it('nothing to move: no dialog, turned on directly', async () => {
      renderSection()
      await waitFor(() => expect(lockSwitch().disabled).toBe(false))
      fireEvent.click(lockSwitch())
      await waitFor(() => expect(credentialsLock.set).toHaveBeenCalledWith('folder:alpha', { lockAfterMs: 300_000 }))
      expect(credentialsLock.lockOnPreview).toHaveBeenCalledWith('folder:alpha')
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('values to move: the confirm names them, and Turn on turns it on and closes', async () => {
      previewResult = { ok: true, values: { names: ['A_TOKEN', 'B_TOKEN', 'C_TOKEN'] }, files: { names: [] } }
      renderSection()
      await waitFor(() => expect(lockSwitch().disabled).toBe(false))
      fireEvent.click(lockSwitch())
      const dialog = await screen.findByRole('dialog', { name: 'Turn on Credentials Lock?' })
      expect(dialog.querySelector('[data-credentials-lock-moving]')!.textContent).toBe('3 values in credentials/.env move into Cinna: A_TOKEN, B_TOKEN and C_TOKEN')
      expect(within(dialog).getByText('After that, Cinna protects new values on its own.')).toBeTruthy()
      expect(credentialsLock.set).not.toHaveBeenCalled()
      // The switch did not move while the preview was read, nor while the confirm is up.
      expect(lockSwitch().getAttribute('aria-checked')).toBe('false')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }))
      await waitFor(() => expect(credentialsLock.set).toHaveBeenCalledWith('folder:alpha', { lockAfterMs: 300_000 }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('Cancel turns nothing on; a refusal stays in the dialog', async () => {
      previewResult = { ok: true, values: { names: ['A_TOKEN'] }, files: { names: [] } }
      renderSection()
      await waitFor(() => expect(lockSwitch().disabled).toBe(false))
      fireEvent.click(lockSwitch())
      let dialog = await screen.findByRole('dialog', { name: 'Turn on Credentials Lock?' })
      expect(dialog.querySelector('[data-credentials-lock-moving]')!.textContent).toBe('1 value in credentials/.env moves into Cinna: A_TOKEN')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(credentialsLock.set).not.toHaveBeenCalled()

      setResult = { ok: false, code: 'not_found' }
      fireEvent.click(lockSwitch())
      dialog = await screen.findByRole('dialog', { name: 'Turn on Credentials Lock?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }))
      expect(await within(dialog).findByText('This agent could not be found.')).toBeTruthy()
      expect(screen.getByRole('dialog')).toBeTruthy()
    })
  })

  it('P3 lists files too: values and files, or files alone', async () => {
    previewResult = { ok: true, values: { names: ['A_TOKEN', 'B_TOKEN'] }, files: { names: ['signing.pem'] } }
    renderSection()
    await waitFor(() => expect(lockSwitch().disabled).toBe(false))
    fireEvent.click(lockSwitch())
    let dialog = await screen.findByRole('dialog', { name: 'Turn on Credentials Lock?' })
    expect(dialog.querySelector('[data-credentials-lock-moving]')!.textContent).toBe('2 values and 1 file move into Cinna: A_TOKEN, B_TOKEN and signing.pem')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    previewResult = { ok: true, values: { names: [] }, files: { names: ['signing.pem'] } }
    fireEvent.click(lockSwitch())
    dialog = await screen.findByRole('dialog', { name: 'Turn on Credentials Lock?' })
    expect(dialog.querySelector('[data-credentials-lock-moving]')!.textContent).toBe('1 file in credentials/ moves into Cinna: signing.pem')
    expect(credentialsLock.set).not.toHaveBeenCalled()
  })

  it('the (?) says a value written into .env is plain text for 2–3 seconds (P5)', async () => {
    renderSection()
    fireEvent.click(screen.getByRole('button', { name: 'About Lock this agent’s credentials' }))
    expect(screen.getByText('A value written into credentials/.env is in plain text until Cinna protects it, usually within 2–3 seconds.')).toBeTruthy()
  })

  it('only the lock setting (round 3): no list of what it keeps, no outside-the-lock line, and the list is never read', async () => {
    status = { ...OFF, enabled: true, outside: [{ name: 'STRAY', where: 'env', reason: 'undeclared' }] }
    protectedRows = [VENDOR, SIGNING]
    renderSection()
    await screen.findByText('Locked')
    expect(screen.getByRole('combobox', { name: 'Lock after' })).toBeTruthy()
    expect(document.querySelector('[data-protected-values]')).toBeNull()
    expect(document.querySelector('[data-protected-row]')).toBeNull()
    expect(document.querySelector('[data-credentials-lock-outside]')).toBeNull()
    expect(screen.queryByText('Protected values')).toBeNull()
    expect(credentialsLock.listProtected).not.toHaveBeenCalled()
  })
})
