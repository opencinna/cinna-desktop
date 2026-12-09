import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CredentialsLockResult,
  CredentialsRevealResult,
  ProtectedCredentialDto
} from '../../../../../../shared/credentialsLock'
import { PROTECTED_REVEAL_MS_KEY, ProtectedValuesList, protectedRevealTiming } from './ProtectedValuesList'

/**
 * The rows of what Credentials Lock keeps (round 2, R3; round 3 moved them from Security onto the
 * Credentials tab and into Finish setup): each local record with its Protected badge, Replace…
 * (write-only), Reveal (behind presence, masked again after 30 s), Remove with its confirm; a
 * Secret file's Replace… picker, Reveal and Save a copy…; and what its hosts use
 * (`extraActions`, `onEditingChange`, `focusRef`).
 */

let protectedRows: ProtectedCredentialDto[]
let revealAnswer: () => Promise<CredentialsRevealResult>
const credentialsLock = {
  reveal: vi.fn((): Promise<CredentialsRevealResult> => revealAnswer()),
  replace: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  replaceFile: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  saveCopy: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true })),
  remove: vi.fn(async (): Promise<CredentialsLockResult> => ({ ok: true }))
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
  protectedRows = []
  revealAnswer = async () => ({ ok: true, kind: 'values', values: { api_token: 'sk-secret-1', api_token_type: 'bearer' } })
  window.localStorage.removeItem(PROTECTED_REVEAL_MS_KEY)
  ;(window as unknown as { api: unknown }).api = { credentialsLock }
  vi.clearAllMocks()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

type ListProps = Partial<Parameters<typeof ProtectedValuesList>[0]>

function listElement(props: ListProps, client: QueryClient): React.JSX.Element {
  return createElement(QueryClientProvider, { client },
    createElement(ProtectedValuesList, { agentId: 'folder:alpha', agentName: 'Alpha', rows: protectedRows, ...props }))
}

function renderList(props: ListProps = {}): ReturnType<typeof render> & { update: (next: ListProps) => void } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(listElement(props, client))
  return { ...view, update: (next) => view.rerender(listElement(next, client)) }
}

describe('ProtectedValuesList', () => {
  const on = (): void => { protectedRows = [VENDOR] }
  const row = (): HTMLElement => document.querySelector('[data-protected-row="Vendor API"]') as HTMLElement

  it('healthOf replaces the Protected status where it answers, and badge={false} drops the badge; actions stay', async () => {
    protectedRows = [VENDOR, SIGNING]
    renderList({ healthOf: (r) => r.ref === 'rec-1' ? { tone: 'warning', label: 'Some values are missing' } : null, badge: false })
    await screen.findByRole('region', { name: 'Protected credentials' })
    expect(within(row()).getByRole('img', { name: 'Some values are missing' })).toBeTruthy()
    expect(within(row()).queryByRole('img', { name: /^Protected by Credentials Lock/ })).toBeNull()
    expect(within(row()).getByRole('button', { name: 'Reveal Vendor API' })).toBeTruthy()
    expect(within(row()).getByRole('button', { name: 'Remove Vendor API' })).toBeTruthy()
    // null keeps the row's own sentence.
    const file = document.querySelector('[data-protected-row="signing.pem"]') as HTMLElement
    expect(within(file).getByRole('img', { name: /^Protected by Credentials Lock/ })).toBeTruthy()
    expect(document.querySelector('[data-protected-badge]')).toBeNull()
  })

  it('lists each record as Settings → Local credentials draws it, with a Protected badge after its type, the slot as code, when it was protected in the status glyph; nothing at all when empty', async () => {
    on()
    protectedRows = [{ ...VENDOR, slot: 'Billing', serviceUri: 'vendor.example' }]
    renderList()
    const list = await screen.findByRole('region', { name: 'Protected credentials' })
    // No heading of its own: its rows sit in the Credentials tab and Finish setup.
    expect(within(list).queryByRole('heading')).toBeNull()
    expect(within(row()).getByText('Vendor API')).toBeTruthy()
    expect(within(row()).getByText('API token')).toBeTruthy()
    const badge = row().querySelector('[data-protected-badge]') as HTMLElement
    expect(badge.textContent).toBe('Protected')
    expect(badge.previousElementSibling?.textContent).toBe('API token')
    expect(row().querySelector('code[data-credential-slot]')!.textContent).toBe('Billing')
    expect(within(row()).getByTitle('Service URI: vendor.example').tagName).toBe('CODE')
    expect(within(row()).getByRole('img', { name: /^Protected by Credentials Lock 5 min ago/ })).toBeTruthy()
    expect(within(row()).getByRole('img', { name: 'Stored on this computer' })).toBeTruthy()
    // No dotted sub-line.
    expect(row().textContent).not.toContain('·')
    cleanup()
    on()
    renderList()
    await screen.findByRole('region', { name: 'Protected credentials' })
    // A slot named like the record is not said twice.
    expect(row().querySelector('[data-credential-slot]')).toBeNull()
    cleanup()
    protectedRows = []
    renderList()
    expect(document.querySelector('[data-protected-values]')).toBeNull()
  })

  it('draws only local rows: a cloud credential is the server’s, and its caller keeps its own row for it', async () => {
    const CLOUD: ProtectedCredentialDto = {
      ref: 'cloud-1', source: 'cloud', kind: 'value', slot: 'Mail', name: 'Team mail', type: 'email_imap', serviceUri: 'mail.example', protectedAt: null,
      fields: [], secretFields: [], cloud: { account: 'Acme', relation: 'shared', ownerEmail: 'boss@example.com', state: 'ready' }
    }
    protectedRows = [VENDOR, CLOUD]
    renderList()
    const list = await screen.findByRole('region', { name: 'Protected credentials' })
    expect([...list.querySelectorAll('[data-protected-row]')].map((el) => el.getAttribute('data-protected-row'))).toEqual(['Vendor API'])
    expect(screen.queryByText('Team mail')).toBeNull()
    cleanup()
    protectedRows = [CLOUD]
    renderList()
    expect(document.querySelector('[data-protected-values]')).toBeNull()
  })

  it('Reveal shows the values once confirmed, and masks them again when the time is up', async () => {
    on()
    const before = protectedRevealTiming.ms
    protectedRevealTiming.ms = 50
    try {
      renderList()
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
    renderList()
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
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: 'Reveal Vendor API' }))
    expect(await within(row()).findByText('You did not confirm, so nothing was shown.')).toBeTruthy()
    expect(row().querySelector('[data-protected-revealed]')).toBeNull()
  })

  it('Replace… is write-only: every field empty, the secret masked, only what was filled is sent', async () => {
    on()
    renderList()
    await screen.findByRole('button', { name: 'Reveal Vendor API' })
    fireEvent.click(within(row()).getByRole('button', { expanded: false }))
    const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
    // Settings' own labels and controls, every one empty and saying so in its placeholder.
    const token = within(form).getByLabelText('API token') as HTMLInputElement
    expect(token.type).toBe('password')
    expect(token.value).toBe('')
    expect(token.placeholder).toBe('Unchanged')
    const header = within(form).getByLabelText('Auth scheme') as HTMLSelectElement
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
    renderList()
    await screen.findByRole('button', { name: 'Reveal Vendor API' })
    fireEvent.click(within(row()).getByRole('button', { expanded: false }))
    const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
    fireEvent.change(within(form).getByLabelText('Auth scheme'), { target: { value: 'custom' } })
    // The template field is there for Custom header only.
    expect((within(form).getByRole('textbox', { name: /Header template/ }) as HTMLInputElement).placeholder).toBe('Unchanged')
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(await within(form).findByText('Vendor API would not be complete: the lock keeps a credential only whole.')).toBeTruthy()
    expect(credentialsLock.replace).toHaveBeenCalledWith('folder:alpha', 'rec-1', { api_token_type: 'custom' })
  })

  it('Replace… lists an api_token’s parameters write-only, masking the secret ones, and sends flat params.<key> with the chosen scheme’s input', async () => {
    protectedRows = [{ ...VENDOR, fields: ['api_token', 'api_token_type', 'basic_username', 'params.email', 'params.sig'], secretFields: ['api_token', 'params.sig'] }]
    renderList()
    await screen.findByRole('button', { name: 'Reveal Vendor API' })
    fireEvent.click(within(row()).getByRole('button', { expanded: false }))
    const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
    const email = within(form).getByLabelText('email') as HTMLInputElement
    expect(email.type).toBe('text')
    expect(email.placeholder).toBe('Unchanged')
    expect((within(form).getByLabelText('sig') as HTMLInputElement).type).toBe('password')
    fireEvent.change(email, { target: { value: 'me@example.com' } })
    fireEvent.change(within(form).getByLabelText('Auth scheme'), { target: { value: 'custom' } })
    fireEvent.change(within(form).getByLabelText('Header template'), { target: { value: 'X-Key: {TOKEN}' } })
    fireEvent.change(within(form).getByLabelText('Auth scheme'), { target: { value: 'basic' } })
    fireEvent.change(within(form).getByLabelText('Username'), { target: { value: '{param.email}' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(credentialsLock.replace).toHaveBeenCalledWith('folder:alpha', 'rec-1',
      { 'params.email': 'me@example.com', api_token_type: 'basic', basic_username: '{param.email}' }))
  })

  it('Replace is a plain call: Saving… while it runs, its outcome kept by the list', async () => {
    on()
    let answer: (result: CredentialsLockResult) => void = () => {}
    credentialsLock.replace.mockImplementationOnce(() => new Promise<CredentialsLockResult>((resolve) => { answer = resolve }))
    renderList()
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
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Vendor API' }))
    const confirm = await screen.findByRole('group', { name: 'Remove Vendor API' })
    expect(within(confirm).getByText('Remove “Vendor API”? It is detached from Alpha and deleted from this computer, unless another agent still uses it.')).toBeTruthy()
    expect(credentialsLock.remove).not.toHaveBeenCalled()
    expect(document.activeElement?.textContent).toBe('Cancel')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(credentialsLock.remove).toHaveBeenCalledWith('folder:alpha', 'rec-1'))
  })

  describe('a Secret file', () => {
    const onFile = (over: Partial<ProtectedCredentialDto> = {}): void => { protectedRows = [{ ...SIGNING, ...over }] }
    const fileRow = (): HTMLElement => document.querySelector('[data-protected-row="signing.pem"]') as HTMLElement

    it('is named by its filename, with the Secret file badge, its size and its short SHA-256 (the whole hash in the title)', async () => {
      onFile({ name: 'Signing key' })
      renderList()
      await screen.findByRole('region', { name: 'Protected credentials' })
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
      renderList()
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
      renderList()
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
      renderList()
      fireEvent.click(await screen.findByRole('button', { name: 'Reveal signing.pem' }))
      expect(await within(fileRow()).findByText('You did not confirm, so nothing was shown.')).toBeTruthy()
    })

    it('Replace… opens main’s file picker from the row; a closed picker says nothing, a refusal stays beside it', async () => {
      onFile()
      renderList()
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
  describe('what its hosts use', () => {
    it('extraActions follow Reveal and Remove on each row, given the row', async () => {
      protectedRows = [VENDOR, SIGNING]
      const extra = vi.fn((row: ProtectedCredentialDto) => createElement('button', { type: 'button', 'aria-label': `Edit ${row.name}` }, 'E'))
      renderList({ extraActions: extra })
      const edit = await screen.findByRole('button', { name: 'Edit Vendor API' })
      expect(edit.previousElementSibling?.getAttribute('aria-label')).toBe('Remove Vendor API')
      expect(screen.getByRole('button', { name: 'Edit signing.pem' })).toBeTruthy()
      expect(extra.mock.calls.map(([row]) => row.ref)).toEqual(expect.arrayContaining(['rec-1', 'rec-file']))
    })

    it('onEditingChange is true while a Replace… form or a Remove confirm is open, false once closed; Reveal is not editing', async () => {
      on()
      const changes: boolean[] = []
      renderList({ onEditingChange: (editing) => changes.push(editing) })
      await screen.findByRole('button', { name: 'Reveal Vendor API' })
      expect(changes).toEqual([])
      fireEvent.click(within(row()).getByRole('button', { expanded: false }))
      const form = await screen.findByRole('form', { name: 'Replace Vendor API' })
      expect(changes).toEqual([true])
      fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(changes).toEqual([true, false]))
      fireEvent.click(screen.getByRole('button', { name: 'Remove Vendor API' }))
      const confirm = await screen.findByRole('group', { name: 'Remove Vendor API' })
      expect(changes).toEqual([true, false, true])
      fireEvent.keyDown(confirm, { key: 'Escape' })
      await waitFor(() => expect(changes).toEqual([true, false, true, false]))
      fireEvent.click(screen.getByRole('button', { name: 'Reveal Vendor API' }))
      await waitFor(() => expect(row().querySelector('[data-protected-revealed]')).toBeTruthy())
      expect(changes).toEqual([true, false, true, false])
    })

    it('focusRef scrolls to and focuses that row’s header once it is drawn, once per value', async () => {
      const scrolled: string[] = []
      const scroll = vi.fn(function (this: HTMLElement) { scrolled.push(this.getAttribute('data-protected-ref') ?? '') })
      const proto = HTMLElement.prototype as unknown as { scrollIntoView?: unknown }
      const before = proto.scrollIntoView
      proto.scrollIntoView = scroll
      try {
        const header = (ref: string): HTMLElement => document.querySelector(`[data-protected-ref="${ref}"] button[aria-expanded]`) as HTMLElement
        const view = renderList({ rows: [VENDOR], focusRef: 'rec-file' })
        await screen.findByRole('button', { name: 'Reveal Vendor API' })
        // Not drawn yet: nothing happens until it is.
        expect(scroll).not.toHaveBeenCalled()
        view.update({ rows: [VENDOR, SIGNING], focusRef: 'rec-file' })
        await waitFor(() => expect(document.activeElement).toBe(header('rec-file')))
        expect(scrolled).toEqual(['rec-file'])
        expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
        // The same value again focuses nothing more.
        header('rec-1').focus()
        view.update({ rows: [SIGNING, VENDOR], focusRef: 'rec-file' })
        expect(document.activeElement).toBe(header('rec-1'))
        view.update({ rows: [SIGNING, VENDOR], focusRef: 'rec-1' })
        await waitFor(() => expect(scrolled).toEqual(['rec-file', 'rec-1']))
        expect(document.activeElement).toBe(header('rec-1'))
      } finally { proto.scrollIntoView = before }
    })
  })
})
