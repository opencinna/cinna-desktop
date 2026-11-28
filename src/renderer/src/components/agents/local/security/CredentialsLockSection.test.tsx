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
import { CredentialsLockSection } from './CredentialsLockSection'
import { PROTECTED_REVEAL_MS_KEY, protectedRevealTiming } from './ProtectedValuesList'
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
  enabled: false, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false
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

  describe('outside the lock', () => {
    it('one warning line with how many, the names under it, reasons in the title; none with nothing outside', async () => {
      status = { ...OFF, enabled: true, outside: [
        { name: 'STRAY', where: 'env', reason: 'undeclared' },
        { name: 'MAIL_HOST', where: 'env', reason: 'incomplete' }
      ] }
      renderSection()
      const line = await waitFor(() => {
        const el = document.querySelector('[data-credentials-lock-outside]')
        expect(el).toBeTruthy()
        return el!
      })
      expect(line.textContent).toBe('2 values stay in credentials/.env outside the lock')
      expect(line.getAttribute('title')).toContain('`STRAY` stays in credentials/.env: no credential slot declares it')
      expect(screen.getByText('STRAY, MAIL_HOST')).toBeTruthy()
      cleanup()
      status = { ...OFF, enabled: true }
      renderSection()
      await screen.findByText('Locked')
      expect(document.querySelector('[data-credentials-lock-outside]')).toBeNull()
    })

    it('files count as items, and a file the old helper cannot serve puts Update helper on the line', async () => {
      status = { ...OFF, enabled: true, outside: [
        { name: 'STRAY', where: 'env', reason: 'undeclared' },
        { name: 'signing.pem', where: 'file', reason: 'helper_outdated' }
      ] }
      renderSection()
      const line = await waitFor(() => {
        const el = document.querySelector('[data-credentials-lock-outside]')
        expect(el).toBeTruthy()
        return el!
      })
      expect(line.textContent).toBe('2 items stay outside the lock')
      expect(line.getAttribute('title')).toContain('`signing.pem` stays in credentials/: the credential helper is too old to serve files')
      const update = await screen.findByRole('button', { name: 'Update helper' })
      await waitFor(() => expect((update as HTMLButtonElement).disabled).toBe(false))
      fireEvent.click(update)
      await waitFor(() => expect(serviceCredentials.updateHelper).toHaveBeenCalledWith('folder:alpha', { mtimeMs: 1, size: 2, hash: 'h' }))
      cleanup()
      status = { ...OFF, enabled: true, outside: [{ name: 'signing.bin', where: 'file', reason: 'too_large' }] }
      renderSection()
      await waitFor(() => expect(document.querySelector('[data-credentials-lock-outside]')?.textContent).toBe('1 item stays outside the lock'))
      expect(screen.queryByRole('button', { name: 'Update helper' })).toBeNull()
    })
  })

  describe('Protected values', () => {
    const on = (): void => { status = { ...OFF, enabled: true }; protectedRows = [VENDOR] }
    const row = (): HTMLElement => document.querySelector('[data-protected-row="Vendor API"]') as HTMLElement

    it('lists each record as Settings → Local credentials draws it, the slot as code, when it was protected in the status glyph; nothing at all when empty or off', async () => {
      on()
      protectedRows = [{ ...VENDOR, slot: 'Billing', serviceUri: 'vendor.example' }]
      renderSection()
      const list = await screen.findByRole('region', { name: 'Protected values' })
      expect(within(list).getByRole('heading', { name: 'Protected values' })).toBeTruthy()
      expect(within(row()).getByText('Vendor API')).toBeTruthy()
      expect(within(row()).getByText('API token')).toBeTruthy()
      expect(row().querySelector('code[data-credential-slot]')!.textContent).toBe('Billing')
      expect(within(row()).getByTitle('Service URI: vendor.example').tagName).toBe('CODE')
      expect(within(row()).getByRole('img', { name: /^Protected by Credentials Lock 5 min ago/ })).toBeTruthy()
      expect(within(row()).getByRole('img', { name: 'Stored on this computer' })).toBeTruthy()
      // No dotted sub-line.
      expect(row().textContent).not.toContain('·')
      cleanup()
      on()
      renderSection()
      await screen.findByRole('region', { name: 'Protected values' })
      // A slot named like the record is not said twice.
      expect(row().querySelector('[data-credential-slot]')).toBeNull()
      cleanup()
      status = { ...OFF, enabled: true }
      protectedRows = []
      renderSection()
      await screen.findByText('Locked')
      expect(screen.queryByRole('region', { name: 'Protected values' })).toBeNull()
      cleanup()
      status = { ...OFF }
      protectedRows = [VENDOR]
      credentialsLock.listProtected.mockClear()
      renderSection()
      await waitFor(() => expect(lockSwitch().disabled).toBe(false))
      expect(credentialsLock.listProtected).not.toHaveBeenCalled()
      expect(screen.queryByRole('region', { name: 'Protected values' })).toBeNull()
    })

    it('a cloud credential the agent attaches is listed after the local ones, marked as cloud, with no Replace, Reveal or Remove', async () => {
      status = { ...OFF, enabled: true }
      const CLOUD: ProtectedCredentialDto = {
        ref: 'cloud-1', source: 'cloud', kind: 'value', slot: 'Mail', name: 'Team mail', type: 'email_imap', serviceUri: 'mail.example', protectedAt: null,
        fields: [], secretFields: [], cloud: { account: 'Acme', relation: 'shared', ownerEmail: 'boss@example.com', state: 'ready' }
      }
      protectedRows = [VENDOR, CLOUD]
      renderSection()
      const list = await screen.findByRole('region', { name: 'Protected values' })
      const rows = [...list.querySelectorAll('[data-protected-row]')].map((el) => el.getAttribute('data-protected-row'))
      expect(rows).toEqual(['Vendor API', 'Team mail'])
      const cloud = list.querySelector('[data-protected-row="Team mail"]') as HTMLElement
      expect(cloud.getAttribute('data-protected-source')).toBe('cloud')
      expect(within(cloud).getByText('Cloud · managed on the server')).toBeTruthy()
      expect(within(cloud).getByRole('img', { name: 'A cloud credential from Acme, managed on the server' })).toBeTruthy()
      expect(within(cloud).getByRole('img', { name: 'Shared by boss@example.com' })).toBeTruthy()
      expect(cloud.querySelector('code[data-credential-slot]')!.textContent).toBe('Mail')
      expect(within(cloud).queryAllByRole('button')).toHaveLength(0)
      // The local row keeps its actions.
      expect(within(row()).getByRole('button', { name: 'Reveal Vendor API' })).toBeTruthy()
      expect(within(row()).getByRole('button', { name: 'Remove Vendor API' })).toBeTruthy()
    })

    it('a cloud credential not delivered now says why, with the warning or error glyph the Credentials tab uses', async () => {
      status = { ...OFF, enabled: true }
      const cloudRow = (name: string, state: NonNullable<ProtectedCredentialDto['cloud']>['state'], relation: 'owned' | 'shared' = 'owned'): ProtectedCredentialDto => ({
        ref: `cloud-${name}`, source: 'cloud', kind: 'value', slot: null, name, type: 'api_token', serviceUri: null, protectedAt: null,
        fields: [], secretFields: [], cloud: { account: 'Acme', relation, ownerEmail: relation === 'shared' ? 'boss@example.com' : null, state }
      })
      protectedRows = [cloudRow('Expired', 'expired'), cloudRow('Partial', 'incomplete'), cloudRow('Pending', 'not_cached'), cloudRow('Blocked', 'local_use_not_allowed'), cloudRow('Google', 'reauth_required', 'shared')]
      renderSection()
      const list = await screen.findByRole('region', { name: 'Protected values' })
      const glyph = (name: string): HTMLElement => {
        const el = list.querySelector(`[data-protected-row="${name}"]`) as HTMLElement
        return within(el).getByRole('img', { name: /managed on the server$/ })
      }
      expect(glyph('Expired').getAttribute('aria-label')).toBe('Values expired. A cloud credential from Acme, managed on the server')
      expect(glyph('Expired').className).toContain('--color-warning')
      expect(glyph('Partial').getAttribute('aria-label')).toBe('Some values are missing. A cloud credential from Acme, managed on the server')
      expect(glyph('Pending').getAttribute('aria-label')).toBe('Values not downloaded yet. A cloud credential from Acme, managed on the server')
      expect(glyph('Blocked').getAttribute('aria-label')).toBe('The owner must allow use on your computer. A cloud credential from Acme, managed on the server')
      expect(glyph('Blocked').className).toContain('--color-danger')
      expect(glyph('Google').getAttribute('aria-label')).toBe('Google access expired — ask boss@example.com to reconnect. A cloud credential from Acme, managed on the server')
    })

    it('Reveal shows the values once confirmed, and masks them again when the time is up', async () => {
      on()
      const before = protectedRevealTiming.ms
      protectedRevealTiming.ms = 50
      try {
        renderSection()
        fireEvent.click(await screen.findByRole('button', { name: 'Reveal Vendor API' }))
        await waitFor(() => expect(row().querySelector('[data-protected-revealed]')).toBeTruthy())
        expect(credentialsLock.reveal).toHaveBeenCalledWith('folder:alpha', 'rec-1')
        expect(within(row()).getByText('sk-secret-1')).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Hide Vendor API' })).toBeTruthy()
        await waitFor(() => expect(screen.queryByText('sk-secret-1')).toBeNull(), { timeout: 2000 })
        expect(screen.getByRole('button', { name: 'Reveal Vendor API' })).toBeTruthy()
      } finally { protectedRevealTiming.ms = before }
    })

    it('Reveal masks after 30 s by default (fake timers); the storage key can only shorten it', async () => {
      on()
      renderSection()
      const reveal = await screen.findByRole('button', { name: 'Reveal Vendor API' })
      vi.useFakeTimers({ shouldAdvanceTime: true })
      fireEvent.click(reveal)
      await waitFor(() => expect(within(row()).getByText('sk-secret-1')).toBeTruthy())
      // The time left is said beside the values, in its own line.
      expect(row().querySelector('[data-protected-hides]')!.textContent).toBe('Hides in 30 s')
      await act(async () => { vi.advanceTimersByTime(6_000) })
      expect(row().querySelector('[data-protected-hides]')!.textContent).toBe('Hides in 24 s')
      await act(async () => { vi.advanceTimersByTime(23_000) })
      expect(within(row()).getByText('sk-secret-1')).toBeTruthy()
      await act(async () => { vi.advanceTimersByTime(1_500) })
      expect(screen.queryByText('sk-secret-1')).toBeNull()
      vi.useRealTimers()

      window.localStorage.setItem(PROTECTED_REVEAL_MS_KEY, '3000')
      vi.useFakeTimers({ shouldAdvanceTime: true })
      fireEvent.click(screen.getByRole('button', { name: 'Reveal Vendor API' }))
      await waitFor(() => expect(within(row()).getByText('sk-secret-1')).toBeTruthy())
      await act(async () => { vi.advanceTimersByTime(3_100) })
      expect(screen.queryByText('sk-secret-1')).toBeNull()
    })

    it('a refused Reveal says so on the row and shows nothing', async () => {
      on()
      revealAnswer = async () => ({ ok: false, code: 'denied' })
      renderSection()
      fireEvent.click(await screen.findByRole('button', { name: 'Reveal Vendor API' }))
      expect(await within(row()).findByText('You did not confirm, so nothing was shown.')).toBeTruthy()
      expect(row().querySelector('[data-protected-revealed]')).toBeNull()
    })

    it('Replace… is write-only: every field empty, the secret masked, only what was filled is sent', async () => {
      on()
      renderSection()
      await screen.findByRole('button', { name: 'Reveal Vendor API' })
      fireEvent.click(within(row()).getByRole('button', { expanded: false }))
      const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
      // Settings' own labels and controls, every one empty and saying so in its placeholder.
      const token = within(form).getByLabelText('API token') as HTMLInputElement
      expect(token.type).toBe('password')
      expect(token.value).toBe('')
      expect(token.placeholder).toBe('Unchanged')
      const header = within(form).getByLabelText('Authentication header') as HTMLSelectElement
      expect(header.tagName).toBe('SELECT')
      expect(header.value).toBe('')
      expect(within(form).queryByRole('textbox', { name: /Header template/ })).toBeNull()
      expect(form.textContent).not.toContain('Enter only what changes')
      const save = within(form).getByRole('button', { name: 'Save' }) as HTMLButtonElement
      expect(save.disabled).toBe(true)
      // While the form is open, nothing else on the rows replaces it.
      expect((screen.getByRole('button', { name: 'Reveal Vendor API' }) as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByRole('button', { name: 'Remove Vendor API' }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.change(token, { target: { value: 'sk-new' } })
      fireEvent.click(save)
      await waitFor(() => expect(credentialsLock.replace).toHaveBeenCalledWith('folder:alpha', 'rec-1', { api_token: 'sk-new' }))
      expect(credentialsLock.reveal).not.toHaveBeenCalled()
    })

    it('a refused Replace stays beside Save', async () => {
      on()
      credentialsLock.replace.mockResolvedValueOnce({ ok: false, code: 'invalid_input', message: 'Vendor API would not be complete: the lock keeps a credential only whole.' })
      renderSection()
      await screen.findByRole('button', { name: 'Reveal Vendor API' })
      fireEvent.click(within(row()).getByRole('button', { expanded: false }))
      const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
      fireEvent.change(within(form).getByLabelText('Authentication header'), { target: { value: 'custom' } })
      // The template field is there for Custom header only.
      expect((within(form).getByRole('textbox', { name: /Header template/ }) as HTMLInputElement).placeholder).toBe('Unchanged')
      fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
      expect(await within(form).findByText('Vendor API would not be complete: the lock keeps a credential only whole.')).toBeTruthy()
      expect(credentialsLock.replace).toHaveBeenCalledWith('folder:alpha', 'rec-1', { api_token_type: 'custom' })
    })

    it('Replace is a plain call: Saving… while it runs, its outcome kept by the list', async () => {
      on()
      let answer: (result: CredentialsLockResult) => void = () => {}
      credentialsLock.replace.mockImplementationOnce(() => new Promise<CredentialsLockResult>((resolve) => { answer = resolve }))
      renderSection()
      await screen.findByRole('button', { name: 'Reveal Vendor API' })
      fireEvent.click(within(row()).getByRole('button', { expanded: false }))
      const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
      fireEvent.change(within(form).getByLabelText('API token'), { target: { value: 'sk-new' } })
      fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
      expect(await within(form).findByRole('button', { name: 'Saving…' })).toBeTruthy()
      await act(async () => { answer({ ok: true }) })
      // Saved: the list closes the row itself.
      await waitFor(() => expect(row().querySelector('button[aria-expanded="false"]')).toBeTruthy())
    })

    it('Remove asks in the row first, naming the record and the agent, then removes', async () => {
      on()
      renderSection()
      fireEvent.click(await screen.findByRole('button', { name: 'Remove Vendor API' }))
      const confirm = await screen.findByRole('group', { name: 'Remove Vendor API' })
      expect(within(confirm).getByText('Remove “Vendor API”? It is detached from Alpha and deleted from this computer, unless another agent still uses it.')).toBeTruthy()
      expect(credentialsLock.remove).not.toHaveBeenCalled()
      expect(document.activeElement?.textContent).toBe('Cancel')
      fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
      await waitFor(() => expect(credentialsLock.remove).toHaveBeenCalledWith('folder:alpha', 'rec-1'))
    })

    describe('a Secret file', () => {
      const onFile = (over: Partial<ProtectedCredentialDto> = {}): void => { status = { ...OFF, enabled: true }; protectedRows = [{ ...SIGNING, ...over }] }
      const fileRow = (): HTMLElement => document.querySelector('[data-protected-row="signing.pem"]') as HTMLElement

      it('is named by its filename, with the Secret file badge, its size and its short SHA-256 (the whole hash in the title)', async () => {
        onFile({ name: 'Signing key' })
        renderSection()
        await screen.findByRole('region', { name: 'Protected values' })
        const row = document.querySelector('[data-protected-kind="file"]') as HTMLElement
        expect(within(row).getByText('signing.pem')).toBeTruthy()
        expect(within(row).getByText('Secret file')).toBeTruthy()
        expect(row.querySelector('[data-credential-file-size]')!.textContent).toBe('1.2 KB')
        const sha = row.querySelector('[data-credential-sha256]')!
        expect(sha.textContent).toBe('ab12cd34ef56…')
        expect(sha.getAttribute('title')).toBe(`SHA-256 ${SHA}`)
        expect(within(row).getByRole('img', { name: /^Protected by Credentials Lock / })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Reveal signing.pem' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Remove signing.pem' })).toBeTruthy()
      })

      it('Reveal of a text file shows its text in a scrolling block, and clears it when the time is up', async () => {
        onFile()
        revealAnswer = async () => ({ ok: true, kind: 'text', filename: 'signing.pem', text: '-----BEGIN KEY-----\nsecret-body\n-----END KEY-----' })
        renderSection()
        const reveal = await screen.findByRole('button', { name: 'Reveal signing.pem' })
        vi.useFakeTimers({ shouldAdvanceTime: true })
        fireEvent.click(reveal)
        const block = await waitFor(() => {
          const el = fileRow().querySelector('[data-protected-revealed-text]')
          expect(el).toBeTruthy()
          return el as HTMLElement
        })
        expect(credentialsLock.reveal).toHaveBeenCalledWith('folder:alpha', 'rec-file')
        expect(block.tagName).toBe('PRE')
        expect(block.textContent).toContain('secret-body')
        expect(block.className).toContain('h-40')
        expect(block.className).toContain('overflow-auto')
        expect(fileRow().querySelector('[data-protected-hides]')!.textContent).toBe('Hides in 30 s')
        await act(async () => { vi.advanceTimersByTime(29_000) })
        expect(screen.getByText(/secret-body/)).toBeTruthy()
        await act(async () => { vi.advanceTimersByTime(1_500) })
        expect(screen.queryByText(/secret-body/)).toBeNull()
        expect(document.body.textContent).not.toContain('secret-body')
        expect(screen.getByRole('button', { name: 'Reveal signing.pem' })).toBeTruthy()
      })

      it('Reveal of a binary file shows its size and SHA-256 only, and Save a copy… saves through main', async () => {
        onFile({ file: { ...SIGNING.file!, text: false } })
        revealAnswer = async () => ({ ok: true, kind: 'binary', filename: 'signing.pem', size: 1_234, sha256: SHA })
        renderSection()
        fireEvent.click(await screen.findByRole('button', { name: 'Reveal signing.pem' }))
        const line = await waitFor(() => {
          const el = fileRow().querySelector('[data-protected-binary]')
          expect(el).toBeTruthy()
          return el as HTMLElement
        })
        expect(line.textContent).toBe(`Filesigning.pemSize1.2 KBSHA-256${SHA}`)
        expect(line.tagName).toBe('DL')
        expect(fileRow().querySelector('[data-protected-revealed-text]')).toBeNull()
        const save = within(fileRow()).getByRole('button', { name: 'Save a copy…' })
        credentialsLock.saveCopy.mockResolvedValueOnce({ ok: false, code: 'cancelled' })
        fireEvent.click(save)
        await waitFor(() => expect(credentialsLock.saveCopy).toHaveBeenCalledWith('folder:alpha', 'rec-file'))
        await waitFor(() => expect((within(fileRow()).getByRole('button', { name: 'Save a copy…' }) as HTMLButtonElement).disabled).toBe(false))
        // A closed save dialog says nothing.
        expect(fileRow().querySelector('[data-protected-message]')).toBeNull()
        fireEvent.click(within(fileRow()).getByRole('button', { name: 'Save a copy…' }))
        expect(await within(fileRow()).findByText('Saved.')).toBeTruthy()
        expect(fileRow().querySelector('[data-protected-message]')!.getAttribute('role')).toBe('status')
        credentialsLock.saveCopy.mockResolvedValueOnce({ ok: false, code: 'denied' })
        fireEvent.click(within(fileRow()).getByRole('button', { name: 'Save a copy…' }))
        expect(await within(fileRow()).findByText('You did not confirm, so nothing was saved.')).toBeTruthy()
      })

      it('a refused Reveal says so on the row', async () => {
        onFile()
        revealAnswer = async () => ({ ok: false, code: 'denied' })
        renderSection()
        fireEvent.click(await screen.findByRole('button', { name: 'Reveal signing.pem' }))
        expect(await within(fileRow()).findByText('You did not confirm, so nothing was shown.')).toBeTruthy()
      })

      it('Replace… opens main’s file picker from the row; a closed picker says nothing, a refusal stays beside it', async () => {
        onFile()
        renderSection()
        await screen.findByRole('button', { name: 'Reveal signing.pem' })
        fireEvent.click(within(fileRow()).getByRole('button', { expanded: false }))
        const panel = await screen.findByRole('group', { name: 'Replace signing.pem' })
        // What is kept, never the content: the filename, size and the whole hash.
        expect(panel.querySelector('[data-protected-file]')!.textContent).toBe(`Filesigning.pemSize1.2 KBSHA-256${SHA}`)
        credentialsLock.replaceFile.mockResolvedValueOnce({ ok: false, code: 'cancelled' })
        fireEvent.click(within(panel).getByRole('button', { name: 'Replace…' }))
        await waitFor(() => expect(credentialsLock.replaceFile).toHaveBeenCalledWith('folder:alpha', 'rec-file'))
        await waitFor(() => expect((within(panel).getByRole('button', { name: 'Replace…' }) as HTMLButtonElement).disabled).toBe(false))
        expect(within(panel).queryByRole('alert')).toBeNull()
        credentialsLock.replaceFile.mockResolvedValueOnce({ ok: false, code: 'file_too_large', message: 'The file is larger than 1 MB (1,048,576 bytes). Use a smaller file.' })
        fireEvent.click(within(panel).getByRole('button', { name: 'Replace…' }))
        expect(await within(panel).findByText('The file is larger than 1 MB (1,048,576 bytes). Use a smaller file.')).toBeTruthy()
        fireEvent.click(within(panel).getByRole('button', { name: 'Replace…' }))
        await waitFor(() => expect(fileRow().querySelector('button[aria-expanded="false"]')).toBeTruthy())
        expect(credentialsLock.replace).not.toHaveBeenCalled()
        expect(credentialsLock.reveal).not.toHaveBeenCalled()
      })
    })
  })
})
