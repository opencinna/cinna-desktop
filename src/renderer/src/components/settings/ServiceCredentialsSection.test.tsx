import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceCredentialDto } from '../../../../shared/serviceCredentials'
import { useAuthStore } from '../../stores/auth.store'
import { ServiceCredentialsSection } from './ServiceCredentialsSection'

const local: ServiceCredentialDto = {
  id: 'local', origin: 'local', cloudId: null, name: 'Local token', type: 'api_token',
  serviceUri: null, notes: null, status: 'complete', isPlaceholder: false, relation: 'owned',
  ownerEmail: null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null
}
const remote: ServiceCredentialDto = { ...local, id: 'cloud', origin: 'cloud', cloudId: 'cloud', name: 'Cloud token' }
const list = vi.fn(), sync = vi.fn(), save = vi.fn(), remove = vi.fn(), openExternal = vi.fn()
let queryClient: QueryClient

beforeEach(() => {
  vi.clearAllMocks()
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  useAuthStore.getState().setCurrentUser({ id: 'cloud-profile', type: 'cinna_user', username: 'fixture', displayName: 'Fixture', hasPassword: false, cinnaServerUrl: 'https://fixture.test' })
  window.api = { serviceCredentials: { list, sync, save, remove, onChanged: () => () => {} }, system: { openExternal } } as unknown as typeof window.api
})
afterEach(() => { queryClient.clear(); useAuthStore.getState().setCurrentUser(null) })

function show(error: string | null, cloud = false, secureStorage = true) {
  list.mockResolvedValue({ ok: true, value: { items: [local, remote], lastSync: 1, error, secureStorage } })
  return render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud={cloud} /></QueryClientProvider>)
}

it.each([
  ['sync_failed', 'Could not sync credentials from this profile. Try again.'],
  ['reauth_required', 'Sign in again to sync credentials.'],
  ['permission_denied', 'This account is not allowed to download credential values. Check access with the owner or administrator.']
])('keeps %s on the cloud page while Default remains local', async (code, message) => {
  const view = show(code)
  await screen.findByText('Local token')
  expect(screen.queryByText('Cloud token')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText(/Last synced/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
  expect(sync).not.toHaveBeenCalled()

  view.rerender(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud /></QueryClientProvider>)
  expect(screen.getByRole('alert').textContent).toBe(message)
  expect(screen.getByText('Cloud token')).toBeTruthy()
  expect(screen.queryByText('Local token')).toBeNull()
})

it('still reports local file-delivery and keychain failures without asking for a connection', async () => {
  show('cleanup_failed', false, false)
  await screen.findByText('Local token')
  const messages = screen.getAllByRole('alert').map(el => el.textContent).join(' ')
  expect(messages).toContain('Some agent credential files could not be updated.')
  expect(messages).toContain('Unlock your system keychain to save local credential values.')
  expect(messages).not.toMatch(/sync|connected|sign in/i)
})

it('allows local saves during a cloud sync failure and reports a local save error', async () => {
  show('sync_failed')
  save.mockResolvedValue({ ok: false, code: 'credential_error', message: 'Secure storage is unavailable.' })
  await screen.findByText('Local token')
  fireEvent.click(screen.getByRole('button', { name: 'Add Credential' }))
  fireEvent.click(screen.getByRole('button', { name: /^API token/ }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New local token' } })
  fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'fixture-local-token' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Secure storage is unavailable.'))
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: 'New local token', values: expect.objectContaining({ api_token: 'fixture-local-token' }) }))
  expect(sync).not.toHaveBeenCalled()
})

it('preserves errors reading local records', async () => {
  list.mockResolvedValueOnce({ ok: false, code: 'credential_error', message: 'Local credential database could not be read.' })
  show(null)
  expect((await screen.findByRole('alert')).textContent).toBe('Local credential database could not be read.')
})

it('opens a searchable type picker before showing the corresponding form', async () => {
  show(null)
  await screen.findByText('Local token')
  const add = screen.getByRole('button', { name: 'Add Credential' })
  expect(add.className).toContain('border-dashed')
  fireEvent.click(add)
  expect(screen.queryByLabelText('Name')).toBeNull()
  fireEvent.change(screen.getByRole('textbox', { name: 'Search credential types' }), { target: { value: 'smtp' } })
  expect(screen.queryByRole('button', { name: /^API token/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Email · SMTP/ }))
  expect(screen.getByLabelText('Mail server')).toBeTruthy()
  expect(screen.getByLabelText('Sender email')).toBeTruthy()
  expect(screen.getByLabelText('Service URI')).toBeTruthy()
  expect(screen.queryByLabelText('Type')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'About Service URI' }))
  expect(screen.getByRole('dialog', { name: 'About Service URI' }).textContent).toContain('credential type')
})

it.each(['API token', 'Email · IMAP', 'Email · SMTP', 'Odoo', 'Google service account'])('offers Service URI on the %s form', async name => {
  show(null)
  await screen.findByText('Local token')
  fireEvent.click(screen.getByRole('button', { name: 'Add Credential' }))
  fireEvent.click(screen.getByRole('button', { name: new RegExp('^' + name) }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New credential' } })
  fireEvent.change(screen.getByLabelText('Service URI'), { target: { value: 'work-mail' } })
  save.mockResolvedValue({ ok: true, value: local })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ serviceUri: 'work-mail' })))
})

it('keeps remote actions together and pins manual sync to the displayed profile', async () => {
  sync.mockResolvedValue({ ok: true, value: undefined })
  show(null, true)
  await screen.findByText('Cloud token')
  const manage = screen.getByRole('button', { name: 'Manage on Remote' })
  const syncButton = screen.getByRole('button', { name: 'Refresh' })
  expect(manage.parentElement).toBe(syncButton.parentElement)
  expect(manage.className).toContain('ambient-button')
  expect(syncButton.className).toContain('ambient-button')
  fireEvent.click(syncButton)
  await waitFor(() => expect(sync).toHaveBeenCalledWith('cloud-profile', 'https://fixture.test'))
})

it('keeps a late old-host error out of the new profile and syncs its displayed server', async () => {
  let finishOld!: (value: unknown) => void
  list.mockImplementation((id: string) => id === 'cloud-profile'
    ? new Promise(resolve => { finishOld = resolve })
    : Promise.resolve({ ok: true, value: { items: [{ ...remote, name: 'Localhost token' }], lastSync: 1, error: null, secureStorage: true } }))
  sync.mockResolvedValue({ ok: true, value: undefined })
  render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud /></QueryClientProvider>)
  await waitFor(() => expect(list).toHaveBeenCalledWith('cloud-profile', 'https://fixture.test'))
  act(() => useAuthStore.getState().setCurrentUser({ id: 'localhost-profile', type: 'cinna_user', username: 'admin', displayName: 'admin', hasPassword: false, cinnaServerUrl: 'http://localhost:5173' }))
  await screen.findByText('Localhost token')
  await act(async () => { finishOld({ ok: true, value: { items: [], lastSync: null, error: 'not_supported', secureStorage: true } }) })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('link', { name: 'localhost:5173' }).getAttribute('href')).toBe('http://localhost:5173')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(sync).toHaveBeenCalledWith('localhost-profile', 'http://localhost:5173'))
  expect(list).toHaveBeenLastCalledWith('localhost-profile', 'http://localhost:5173')
})

it('explains beside the remote title that only locally usable credentials are listed', async () => {
  show(null, true)
  fireEvent.click(await screen.findByRole('button', { name: 'About remote credentials' }))
  const about = screen.getByRole('dialog', { name: 'About remote credentials' }).textContent
  expect(about).toContain('not the full list')
  expect(about).toContain('including Agent API keys other people issued to you for their agents; the rest, such as automatic, bundle, OAuth and Agent API connections, stay on the server')
  show(null)
  expect(screen.getAllByRole('button', { name: 'About remote credentials' })).toHaveLength(1)
})

it('shows each row as icon, name, type badge, status, ownership and Service URI', async () => {
  list.mockResolvedValue({ ok: true, value: { items: [{ ...local, serviceUri: 'slack.com' }, { ...remote, relation: 'shared', ownerEmail: 'ann@example.com', localUseAllowed: false }], lastSync: 1, error: null, secureStorage: true } })
  const view = render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection /></QueryClientProvider>)
  const toggle = await screen.findByRole('button', { name: /^Local token/ })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(toggle.textContent).toContain('API token')
  expect(screen.getByRole('img', { name: 'Ready' })).toBeTruthy()
  expect(screen.getByRole('img', { name: 'Stored on this computer' })).toBeTruthy()
  expect(screen.getByText('slack.com').tagName).toBe('CODE')
  expect(screen.queryByText(/Service URI:/)).toBeNull()
  view.rerender(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud /></QueryClientProvider>)
  expect(screen.getByRole('img', { name: 'The owner must allow use on your computer' })).toBeTruthy()
  expect(screen.getByRole('img', { name: 'Shared by ann@example.com' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
})

it('edits a local record inline, locks the rest while a form is open, and confirms delete inside the row', async () => {
  const other = { ...local, id: 'other', name: 'Other token' }
  list.mockResolvedValue({ ok: true, value: { items: [local, other, remote], lastSync: 1, error: null, secureStorage: true } })
  render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection /></QueryClientProvider>)
  remove.mockResolvedValue({ ok: true, value: undefined })
  const row = () => screen.getByRole('button', { name: /^Local token/ })
  fireEvent.click(await screen.findByRole('button', { name: /^Local token/ }))
  expect(row().getAttribute('aria-expanded')).toBe('true')
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Local token')
  // An open form holds unsaved input: nothing else can replace it.
  for (const name of ['Add Credential', 'Delete Local token', 'Delete Other token']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: /^Other token/ }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: /^Other token/ }))
  expect(row().getAttribute('aria-expanded')).toBe('true')
  // Its own header closes it, which frees the rest.
  fireEvent.click(row())
  expect(row().getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: 'Add Credential' }))
  expect(screen.getByRole('textbox', { name: 'Search credential types' })).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Delete Local token' }) as HTMLButtonElement).disabled).toBe(true)
  // The collapsed row's form stays mounted in jsdom, so take the picker's own Cancel.
  fireEvent.click(within(screen.getByRole('heading', { name: 'Choose credential type' }).parentElement!).getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete Local token' }))
  const confirm = screen.getByRole('group', { name: 'Delete Local token' })
  expect(confirm.textContent).toContain('You can create it again')
  // The header closes the confirm rather than switching the row to its edit form.
  fireEvent.click(row())
  expect(row().getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: 'Delete Local token' }))
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Delete credential' }))
  await waitFor(() => expect(remove).toHaveBeenCalledWith('local'))
})

it('lists an issued key on one line, its producer and issuer as glyph names and tooltips', async () => {
  const key = (id: string, keyStatus: string, agentApi: ServiceCredentialDto['agentApi']): ServiceCredentialDto => ({ ...remote, id, cloudId: id, name: `Key ${id}`, type: 'agent_api', keyStatus, agentApi, hasValues: false })
  list.mockResolvedValue({ ok: true, value: { items: [key('a', 'api_disabled', { producerName: 'CRM agent', issuerEmail: 'bob@example.com' }), key('b', 'active', { producerName: null, issuerEmail: null }), key('c', 'expired', null)], lastSync: 1, error: null, secureStorage: true } })
  render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud /></QueryClientProvider>)
  await screen.findByText('Key a')
  expect(screen.getAllByText('Agent API key')).toHaveLength(3)
  expect(screen.getByRole('img', { name: 'CRM agent’s API is turned off — works again when its owner turns it back on' })).toBeTruthy()
  expect(screen.getByRole('img', { name: 'Expired — ask the issuer for a new key' })).toBeTruthy()
  expect(screen.getByRole('img', { name: 'Agent API key for CRM agent' })).toBeTruthy()
  expect(screen.getByRole('img', { name: 'Issued to you by bob@example.com' })).toBeTruthy()
  expect(screen.getAllByRole('img', { name: 'Issued to you' })).toHaveLength(2)
  // Facts never add a line of text to a row.
  expect(screen.queryByText(/CRM agent|bob@/)).toBeNull()
  expect(screen.getAllByText('Agent API key').map(el => el.getAttribute('title'))).toEqual(['Agent API key for CRM agent', null, null])
  expect(screen.getByRole('button', { name: 'Manage Key c' })).toBeTruthy()
  // Never offered as something to create here.
  expect(screen.queryByRole('button', { name: 'Add Credential' })).toBeNull()
  // Key b is active; the row turns red once Desktop blocks its delivery, never a green "Available".
  expect(screen.getByRole('img', { name: 'Available — values download when an agent uses it' })).toBeTruthy()
  list.mockResolvedValue({ ok: true, value: { items: [{ ...key('b', 'active', null), keyBlocked: 'insecure_base_url' }], lastSync: 2, error: null, secureStorage: true } })
  await act(async () => { await queryClient.invalidateQueries() })
  expect(await screen.findByRole('img', { name: 'Blocked — this key’s API address isn’t secure (https); ask your Cinna server’s admin to fix it' })).toBeTruthy()
  expect(screen.queryByRole('img', { name: /^Available/ })).toBeNull()
})

it('never offers an Agent API key among the creatable types', async () => {
  show(null)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Credential' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Search credential types' }), { target: { value: 'agent' } })
  expect(screen.queryByRole('button', { name: /Agent API/ })).toBeNull()
})

it('opens Core’s page for a remote credential and reports a refused open', async () => {
  openExternal.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'open_failed' })
  show(null, true)
  const manage = await screen.findByRole('button', { name: 'Manage Cloud token' })
  fireEvent.click(manage)
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://fixture.test/credential/cloud'))
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(manage)
  expect((await screen.findByRole('alert')).textContent).toBe('Your system could not open that link.')
})

it('names the profile and links its server in the remote header', async () => {
  useAuthStore.getState().setCurrentUser({ id: 'cloud-profile', type: 'cinna_user', username: 'ann@example.com', displayName: 'ann', cinnaFullName: 'Ann Lee', hasPassword: false, cinnaServerUrl: 'https://fixture.test' })
  openExternal.mockResolvedValue({ success: true })
  show(null, true)
  const link = await screen.findByRole('link', { name: 'fixture.test' })
  expect(link.parentElement!.textContent).toBe('Ann Lee <ann@example.com> fixture.test')
  fireEvent.click(link)
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://fixture.test'))
  expect(screen.queryByText(/Server:/)).toBeNull()
})

it('names a Google record’s granted account in place of a type badge that would repeat its name', async () => {
  const gmail: ServiceCredentialDto = { ...remote, id: 'g', cloudId: 'g', name: 'Gmail', type: 'gmail_oauth', oauthStatus: 'reauth_required', grantedUserEmail: 'alice@gmail.com' }
  list.mockResolvedValue({ ok: true, value: { items: [gmail, { ...remote, id: 'd', cloudId: 'd', name: 'Team drive', type: 'gdrive_oauth', oauthStatus: 'ready', grantedUserEmail: 'bob@gmail.com' }], lastSync: 1, error: null, secureStorage: true } })
  render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud /></QueryClientProvider>)
  expect(await screen.findAllByText('Gmail')).toHaveLength(1)
  expect(screen.getByText('alice@gmail.com')).toBeTruthy()
  // A name of its own keeps the badge, with the account after it.
  expect(screen.getByText('Google Drive')).toBeTruthy()
  expect(screen.getByText('bob@gmail.com')).toBeTruthy()
  // No Reconnect here, so the label promises none (rule 12).
  expect(screen.getByRole('img', { name: 'Google access expired' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Reconnect/ })).toBeNull()
})

it('names an OAuth application record’s user as "Name <email>", its application in the type title, and a turned-off application without Reconnect', async () => {
  const odoo: ServiceCredentialDto = { ...remote, id: 'o', cloudId: 'o', name: 'ERP for invoices', type: 'oauth2_app', oauthStatus: 'ready', grantedUserEmail: 'me@odoo.test', oauthAppName: 'My Company Odoo', grantedUserName: 'Me Myself' }
  const off: ServiceCredentialDto = { ...odoo, id: 'p', cloudId: 'p', name: 'Old ERP', oauthStatus: 'app_disabled', grantedUserEmail: 'old@odoo.test', grantedUserName: null, oauthAppName: null }
  list.mockResolvedValue({ ok: true, value: { items: [odoo, off], lastSync: 1, error: null, secureStorage: true } })
  render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection cloud /></QueryClientProvider>)
  await screen.findByText('ERP for invoices')
  expect(screen.getByText('Me Myself <me@odoo.test>')).toBeTruthy()
  expect(screen.getByText('old@odoo.test')).toBeTruthy()
  expect(screen.getByRole('img', { name: 'OAuth application · My Company Odoo' })).toBeTruthy()
  expect(screen.getAllByText('OAuth application')).toHaveLength(2)
  expect(screen.getByRole('img', { name: 'Its OAuth application is turned off on Cinna. Ask an administrator to turn it back on.' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Reconnect/ })).toBeNull()
})

describe('a Secret file', () => {
  const pickFile = (file: File) => fireEvent.change(screen.getByLabelText('Secret file'), { target: { files: [file] } })
  const openForm = async () => {
    show(null)
    await screen.findByText('Local token')
    fireEvent.click(screen.getByRole('button', { name: 'Add Credential' }))
    fireEvent.click(screen.getByRole('button', { name: /^Secret file/ }))
  }

  it('is offered by Add Credential; its form is a file picker that shows filename, size and SHA-256, never the content, and sends base64', async () => {
    await openForm()
    expect(screen.getByRole('heading', { name: 'New Secret file' })).toBeTruthy()
    const line = document.querySelector('[data-secret-file]')!
    expect(line.textContent).toContain('No file chosen')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Choose file…' })).toBeTruthy()
    pickFile(new File(['hello'], 'signing.pem', { type: 'application/x-pem-file' }))
    await waitFor(() => expect(line.querySelector('[data-secret-file-name]')?.textContent).toBe('signing.pem'))
    // SHA-256 of "hello", computed here.
    const sha = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    expect(line.querySelector('[data-secret-file-size]')!.textContent).toBe('5 bytes')
    expect(line.querySelector('[data-secret-file-sha256]')!.getAttribute('data-secret-file-sha256')).toBe(sha)
    expect(line.querySelector('[data-secret-file-sha256]')!.getAttribute('title')).toBe(`SHA-256 ${sha}`)
    // The bare short hash, as a list row shows it (rule 13).
    expect(line.querySelector('[data-secret-file-sha256]')!.textContent).toBe('2cf24dba5fb0…')
    expect(document.body.textContent).not.toContain('hello')
    // The name follows the file until the user names it; Replace… picks again.
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('signing.pem')
    expect(screen.getByRole('button', { name: 'Replace…' })).toBeTruthy()
    save.mockResolvedValue({ ok: true, value: local })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      name: 'signing.pem', type: 'file', values: { filename: 'signing.pem', content_base64: 'aGVsbG8=', mime_type: 'application/x-pem-file' }
    })))
  })

  it('refuses a bad name, an empty file or one over 1 MiB beside the picker, before anything is sent', async () => {
    await openForm()
    pickFile(new File(['x'], 'my key.pem'))
    expect((await screen.findByRole('alert')).textContent).toBe('Cinna can’t keep a file with this name. Use 1 to 128 letters, digits, dots, dashes or underscores.')
    pickFile(new File([], 'empty.pem'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This file is empty or could not be read. Choose the file itself, not a link to it.'))
    pickFile(new File([new Uint8Array(1_048_577)], 'big.bin'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This file is over 1 MiB. A secret file can be at most 1 MiB (1,048,576 bytes).'))
    expect(document.querySelector('[data-secret-file]')!.textContent).toContain('No file chosen')
    expect(save).not.toHaveBeenCalled()
  })

  it.each([
    ['file_too_large', 'The file is larger than 1 MB.', 'This file is over 1 MiB. A secret file can be at most 1 MiB (1,048,576 bytes).'],
    ['invalid_file_content', 'The file is empty or its content could not be read.', 'This file is empty or could not be read. Choose the file itself, not a link to it.'],
    ['invalid_filename', 'The file name must be…', 'Cinna can’t keep a file with this name. Use 1 to 128 letters, digits, dots, dashes or underscores.'],
    ['file_credentials_total_too_large', 'Secret files attached to agent "Ledger" would total 10.2 MB; the limit is 10 MB per agent.', 'Secret files attached to agent "Ledger" would total 10.2 MB; the limit is 10 MB per agent.']
  ])('main’s %s refusal is said beside the picker, and the form stays open', async (code, message, text) => {
    await openForm()
    pickFile(new File(['hello'], 'signing.pem'))
    await waitFor(() => expect(document.querySelector('[data-secret-file-name]')).toBeTruthy())
    save.mockResolvedValue({ ok: false, code, message })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await waitFor(() => {
      const el = document.querySelector('[data-secret-file-error]')
      expect(el).toBeTruthy()
      return el!
    })
    expect(alert.textContent).toBe(text)
    expect(screen.getByRole('heading', { name: 'New Secret file' })).toBeTruthy()
  })

  it('a stored file shows its facts in the list and its form; Save without a new pick keeps the file', async () => {
    const stored: ServiceCredentialDto = { ...local, id: 'f1', name: 'Signing key', type: 'file', file: { filename: 'signing.pem', size: 2_048, sha256: 'ab'.repeat(32), mimeType: null } }
    list.mockResolvedValue({ ok: true, value: { items: [stored], lastSync: 1, error: null, secureStorage: true } })
    render(<QueryClientProvider client={queryClient}><ServiceCredentialsSection /></QueryClientProvider>)
    const toggle = await screen.findByRole('button', { name: /^Signing key/ })
    expect(toggle.textContent).toContain('Secret file')
    expect(toggle.querySelector('[data-credential-file-size]')!.textContent).toBe('2.0 KB')
    expect(toggle.querySelector('[data-credential-sha256]')!.textContent).toBe('abababababab…')
    fireEvent.click(toggle)
    expect(document.querySelector('[data-secret-file-name]')!.textContent).toBe('signing.pem')
    expect(screen.queryByLabelText('Replace stored values')).toBeNull()
    save.mockResolvedValue({ ok: true, value: stored })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'f1', type: 'file', values: undefined })))
  })
})
