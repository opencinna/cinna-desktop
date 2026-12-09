import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiTokenShape, ServiceCredentialAttachmentDto } from '../../../../../shared/serviceCredentials'
import type { LocalAgentDto } from '../../../../../shared/localAgents'

/**
 * Attach and detach both write a whole group list. They share one
 * chain and each re-reads the list, so an attach still in flight when the user
 * detaches something else must survive the detach, and vice versa.
 */

let stored: Record<string, string[]> = {}
let release: (() => void) | null = null
let extra: ServiceCredentialAttachmentDto[] = []
/** A local api_token record's stored shape by ref (contract 1.39.0), as main lists it. */
let shapes: Record<string, ApiTokenShape> = {}
const attachments = vi.fn(async () => ({ ok: true, value: [...extra, ...Object.entries(stored).flatMap(([group, refs]) => refs.map((ref): ServiceCredentialAttachmentDto => ({
  ref, origin: group === 'local' ? 'local' : 'cloud', group, groupLabel: group === 'local' ? 'This computer' : group === 'acct' ? 'Ann' : 'Signed-out account',
  state: group === 'local' ? 'ready' : group === 'acct' ? 'not_cached' : 'account_unavailable', serverUrl: group === 'acct' ? 'https://core.example.com' : null,
  account: group === 'acct' ? { name: 'Ann Lee', email: 'ann@example.com' } : null,
  credential: group === 'local' || group === 'acct' ? { id: ref, origin: group === 'local' ? 'local' : 'cloud', cloudId: group === 'acct' ? `core-${ref}` : null, name: `Cred ${ref}`, type: 'api_token', serviceUri: null, notes: null, status: 'complete', isPlaceholder: false, relation: group === 'acct' ? 'shared' : 'owned', ownerEmail: group === 'acct' ? 'ann@example.com' : null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null, ...(shapes[ref] ? { apiToken: shapes[ref] } : {}) } : null
})))] }))
const setAttachments = vi.fn(async (_id: string, group: string, refs: string[]) => {
  if (release === null && refs.includes('y')) await new Promise<void>(resolve => { release = resolve })
  stored = { ...stored, [group]: refs }
  return { ok: true, value: [] }
})
const openExternal = vi.fn(async () => ({ success: true }))
const reconnectOAuth = vi.fn()
const oauthFlow = vi.fn(async () => ({ ok: true, value: null as unknown }))
const cancelOAuth = vi.fn(async () => ({ ok: true, value: undefined }))
const attachOptions = vi.fn(async () => ({ ok: true, value: { groups: [{ key: 'acct-w', label: 'Work', detail: 'cinna.example.com', error: null, items: [] }] } }))
const changed = new Set<() => void>()
window.api = { serviceCredentials: { attachments, setAttachments, reconnectOAuth, oauthFlow, cancelOAuth, attachOptions,
  onChanged: (cb: () => void) => { changed.add(cb); return () => changed.delete(cb) } }, system: { openExternal } } as never
vi.mock('./ReadOnlyCards', () => ({ useOpenCredentialsFile: () => null, CredentialsCard: () => null }))
/** Main's answer about the accounts the agent's credentials come from, and the profile switch it offers. */
const accounts = vi.hoisted(() => ({ value: [] as unknown[] }))
const login = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ success: false, error: 'The profile could not be opened here.' })))
vi.mock('../../../hooks/useServiceCredentials', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentCredentialAccounts: () => ({ data: { accounts: accounts.value }, isError: false })
}))
vi.mock('../../../hooks/useAuth', () => ({
  useUsers: () => ({ data: [{ id: 'u-alice', hasPassword: false, cinnaServerUrl: 'https://core.corp.com' }] }),
  useLogin: () => ({ mutateAsync: login, isPending: false }),
  useCinnaReauth: () => ({ mutate: vi.fn(), isPending: false, error: null, data: undefined })
}))
vi.mock('./CredentialAttachModal', () => ({
  CredentialAttachModal: ({ open, onAttach }: { open: boolean; onAttach: (group: string, ref: string) => Promise<void> }) =>
    createElement('button', { onClick: () => void onAttach('local', 'y'), 'data-open': String(open) }, 'fake attach y')
}))
const { ServiceCredentialsTab } = await import('./ServiceCredentialsTab')
const { useFinishSetupStore } = await import('../../../stores/finishSetup.store')

function renderTab(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const agent = { id: 'folder:a', kind: 'bare', credentials: [] } as unknown as LocalAgentDto
  return render(createElement(QueryClientProvider, { client }, createElement(ServiceCredentialsTab, { agent })))
}

describe('ServiceCredentialsTab', () => {
  it('keeps an in-flight attach when another credential is detached before it lands', async () => {
    stored = { local: ['x'] }; release = null
    renderTab()
    await screen.findByText(/Cred x/)
    fireEvent.click(screen.getByText('fake attach y'))
    await waitFor(() => expect(release).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Detach Cred x' }))
    await act(async () => { release!() })
    await waitFor(() => expect(stored.local).toEqual(['y']))
    await screen.findByText(/Cred y/)
    expect(screen.queryByText(/Cred x/)).toBeNull()
  })

  it('offers Detach for an attachment whose account is signed out', async () => {
    stored = { local: [], 'a1b2c3d4e5f60718': ['gone'] }; release = null
    renderTab()
    await screen.findByText(/Hidden until its account is available/)
    expect(screen.queryByRole('button', { name: /^Manage/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Detach / }))
    await waitFor(() => expect(setAttachments).toHaveBeenLastCalledWith('folder:a', 'a1b2c3d4e5f60718', []))
  })
  it('heads an unavailable account’s group with the account and its Switch, its rows with the composer’s label as a warning', async () => {
    stored = { local: [], 'a1b2c3d4e5f60718': ['gone'] }; release = null
    accounts.value = [{ key: 'a1b2c3d4e5f60718', userId: 'u-alice', name: 'Alice Smith', email: 'alice@corp.com', host: 'core.corp.com', reason: 'signed_out', current: false, credentials: 1, aiCredential: false }]
    try {
      renderTab()
      const group = await screen.findByRole('region', { name: 'Alice Smith <alice@corp.com> core.corp.com' })
      expect(within(group).getByRole('link', { name: 'core.corp.com' })).toBeTruthy()
      const status = within(group).getByRole('img', { name: 'Alice is signed out' })
      expect(status.className).toContain('--color-warning')
      fireEvent.click(within(group).getByRole('button', { name: /Switch to Alice/ }))
      await waitFor(() => expect(login).toHaveBeenCalledWith({ userId: 'u-alice' }))
      // The refusal lands on the heading of the group whose Switch was clicked.
      // Short, so the cause survives 800 px; the whole sentence is its title.
      const alert = await within(group).findByRole('alert')
      expect(alert.textContent).toBe('Switch failed: The profile could not be opened here.')
      expect(alert.getAttribute('title')).toBe('Couldn’t switch to Alice Smith <alice@corp.com> core.corp.com: The profile could not be opened here.')
    } finally { accounts.value = [] }
  })
  it('shows each attachment as the shared row, with icon actions and Manage for a cloud record', async () => {
    stored = { local: ['x', 'z'], acct: ['c'] }; release = null
    renderTab()
    await screen.findByText('Cred c')
    const local = screen.getByRole('region', { name: 'This computer' })
    expect(within(local).getAllByRole('img', { name: 'Ready' })).toHaveLength(2)
    expect(within(local).getAllByRole('img', { name: 'Stored on this computer' })).toHaveLength(2)
    expect(within(local).queryByRole('button', { name: /^Move / })).toBeNull()
    expect(within(local).queryByRole('button', { name: /^Manage/ })).toBeNull()
    const cloud = screen.getByRole('region', { name: 'Ann' })
    expect(within(cloud).getByRole('img', { name: 'Values not downloaded yet' })).toBeTruthy()
    expect(within(cloud).getByRole('img', { name: 'Shared by ann@example.com' })).toBeTruthy()
    expect(within(cloud).getByRole('heading').textContent).toBe('Ann Lee <ann@example.com> core.example.com')
    fireEvent.click(within(cloud).getByRole('link', { name: 'core.example.com' }))
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://core.example.com'))
    fireEvent.click(within(cloud).getByRole('button', { name: 'Manage Cred c' }))
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://core.example.com/credential/core-c'))
  })
  it('shows a revoked Agent API key on one line with its facts as glyphs, Manage and Detach, and nothing more', async () => {
    stored = {}; release = null
    extra = [{ ref: 'key-1', origin: 'cloud', group: 'acct-key', groupLabel: 'Ann', state: 'key_unavailable', serverUrl: 'https://core.example.com', account: { name: 'Ann Lee', email: 'ann@example.com' },
      credential: { id: 'row-key', origin: 'cloud', cloudId: 'key-1', name: 'CRM key', type: 'agent_api', serviceUri: 'crm', notes: null, status: 'complete', isPlaceholder: false, relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: 'r', hasValues: false, expiresAt: null,
        keyStatus: 'revoked_by_issuer', agentApi: { producerName: 'CRM agent', issuerEmail: 'bob@example.com' }, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null } }]
    try {
      renderTab()
      const row = (await screen.findByText('CRM key')).closest('li')!
      expect(within(row).getByText('Agent API key')).toBeTruthy()
      expect(within(row).getAllByRole('img').map(el => el.getAttribute('aria-label'))).toEqual([
        'Agent API key for CRM agent', 'Revoked by bob@example.com — ask them for a new key', 'Issued to you by bob@example.com'])
      expect(within(row).getByText('Agent API key').getAttribute('title')).toBe('Agent API key for CRM agent')
      expect(within(row).queryByText(/CRM agent|bob@/)).toBeNull()
      expect(within(row).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['Manage CRM key', 'Detach CRM key'])
      fireEvent.click(within(row).getByRole('button', { name: 'Manage CRM key' }))
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://core.example.com/credential/key-1'))
    } finally { extra = [] }
  })
  it('says an attached active key is blocked, not unavailable on the remote, when Desktop refused its delivery', async () => {
    stored = {}; release = null
    extra = [{ ref: 'key-2', origin: 'cloud', group: 'acct-key', groupLabel: 'Ann', state: 'key_unavailable', serverUrl: 'https://core.example.com', account: { name: 'Ann Lee', email: 'ann@example.com' },
      credential: { id: 'row-key2', origin: 'cloud', cloudId: 'key-2', name: 'Blocked key', type: 'agent_api', serviceUri: 'crm', notes: null, status: 'complete', isPlaceholder: false, relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: 'r', hasValues: false, expiresAt: null,
        keyStatus: 'active', agentApi: null, keyBlocked: 'insecure_base_url', oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null } }]
    try {
      renderTab()
      const row = (await screen.findByText('Blocked key')).closest('li')!
      expect(within(row).getByRole('img', { name: 'Blocked — this key’s API address isn’t secure (https); ask your Cinna server’s admin to fix it' })).toBeTruthy()
    } finally { extra = [] }
  })
  it('heads the list "Attached Credentials" with the explanation behind its (?) and Attach beside it', async () => {
    stored = { local: [] }; release = null
    renderTab()
    const section = (await screen.findByRole('heading', { name: 'Attached Credentials' })).closest('section')!
    expect(within(section).getByRole('button', { name: 'About attached credentials' })).toBeTruthy()
    expect(within(section).getByRole('button', { name: /Attach/ })).toBeTruthy()
    expect(await within(section).findByText('No credentials attached.')).toBeTruthy()
    expect(screen.queryByText(/Detach updates generated files/)).toBeNull()
  })
  describe('Reconnect', () => {
    const google = (ref: string, state: ServiceCredentialAttachmentDto['state'], over: Partial<NonNullable<ServiceCredentialAttachmentDto['credential']>> = {}): ServiceCredentialAttachmentDto => ({ ref, origin: 'cloud', group: 'acct-g', groupLabel: 'Ann', state, serverUrl: 'https://core.example.com', account: { name: 'Ann Lee', email: 'ann@example.com' },
      credential: { id: `row-${ref}`, origin: 'cloud', cloudId: ref, name: `Mail ${ref}`, type: 'gmail_oauth', serviceUri: null, notes: null, status: 'complete', isPlaceholder: false, relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: 'r', hasValues: false, expiresAt: null,
        keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: state === 'ready' ? 'ready' : 'reauth_required', grantedUserEmail: null, oauthAppName: null, grantedUserName: null, ...over } })

    it('is offered only on a Google row waiting for or refused its grant, and opens the modal on the new flow', async () => {
      stored = {}; release = null
      extra = [google('g-pending', 'pending_authorization'), google('g-reauth', 'reauth_required'), google('g-ok', 'ready')]
      const flow = { id: 'f1', agentId: 'folder:a', group: 'acct-g', type: 'gmail_oauth', credentialId: 'g-reauth', reconnect: true, state: 'waiting', error: null, expiresAt: 1 }
      reconnectOAuth.mockResolvedValue({ ok: true, value: flow })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      try {
        renderTab(client)
        const row = (name: string) => screen.getByText(name).closest('li')!
        await screen.findByText('Mail g-ok')
        expect(within(row('Mail g-pending')).getByRole('img', { name: 'Waiting for Google sign-in' })).toBeTruthy()
        expect(within(row('Mail g-pending')).getByRole('button', { name: 'Reconnect Mail g-pending' })).toBeTruthy()
        expect(within(row('Mail g-ok')).queryByRole('button', { name: /^Reconnect/ })).toBeNull()
        expect(screen.getByText('fake attach y').dataset.open).toBe('false')
        fireEvent.click(within(row('Mail g-reauth')).getByRole('button', { name: 'Reconnect Mail g-reauth' }))
        await waitFor(() => expect(reconnectOAuth).toHaveBeenCalledWith('folder:a', 'acct-g', 'g-reauth'))
        await waitFor(() => expect(screen.getByText('fake attach y').dataset.open).toBe('true'))
        expect(client.getQueryData(['service-credential-oauth-flow', 'folder:a'])).toEqual(flow)
      } finally { extra = [] }
    })

    it('is not offered on a shared record, whose health says whom to ask', async () => {
      stored = {}; release = null
      extra = [google('g-shared', 'reauth_required', { relation: 'shared', ownerEmail: 'bob@example.com' }), google('g-shared-p', 'pending_authorization', { relation: 'shared', ownerEmail: 'bob@example.com' }), google('g-mine', 'reauth_required')]
      try {
        renderTab()
        const row = (name: string) => screen.getByText(name).closest('li')!
        await screen.findByText('Mail g-mine')
        expect(within(row('Mail g-shared')).queryByRole('button', { name: /^Reconnect/ })).toBeNull()
        expect(within(row('Mail g-shared')).getByRole('img', { name: 'Google access expired — ask bob@example.com to reconnect' })).toBeTruthy()
        expect(within(row('Mail g-shared-p')).queryByRole('button', { name: /^Reconnect/ })).toBeNull()
        expect(within(row('Mail g-shared-p')).getByRole('img', { name: 'Waiting for bob@example.com to finish Google sign-in' })).toBeTruthy()
        expect(within(row('Mail g-mine')).getByRole('button', { name: 'Reconnect Mail g-mine' })).toBeTruthy()
        expect(within(row('Mail g-mine')).getByRole('img', { name: 'Google access expired' })).toBeTruthy()
      } finally { extra = [] }
    })

    it('names a record called after its type by its Google account, without a badge repeating the name', async () => {
      stored = {}; release = null
      extra = [google('g-1', 'ready', { name: 'Gmail', grantedUserEmail: 'alice@gmail.com' })]
      try {
        renderTab()
        const row = (await screen.findByText('alice@gmail.com')).closest('li')!
        expect(within(row).getAllByText('Gmail')).toHaveLength(1)
      } finally { extra = [] }
    })

    it('shows a refused Reconnect in the tab’s error line and opens nothing', async () => {
      stored = {}; release = null
      extra = [google('g-reauth', 'reauth_required')]
      reconnectOAuth.mockResolvedValue({ ok: false, code: 'oauth_not_configured', message: 'Google OAuth is not configured on this server.' })
      try {
        renderTab()
        fireEvent.click(await screen.findByRole('button', { name: 'Reconnect Mail g-reauth' }))
        expect((await screen.findByRole('alert')).textContent).toBe('Google OAuth is not configured on this server.')
        expect(screen.getByText('fake attach y').dataset.open).toBe('false')
      } finally { extra = [] }
    })
  })

  describe('Google connect in progress', () => {
    const flow = (over: Record<string, unknown> = {}) => ({ id: 'f1', agentId: 'folder:a', group: 'acct-w', type: 'gcalendar_oauth_readonly', credentialId: null, reconnect: false, state: 'waiting', error: null, expiresAt: 1, ...over })
    const record = (ref: string, state: ServiceCredentialAttachmentDto['state'], name = `Cal ${ref}`): ServiceCredentialAttachmentDto => ({ ref, origin: 'cloud', group: 'acct-w', groupLabel: 'Work', state, serverUrl: 'https://core.example.com', account: { name: 'Wendy', email: 'w@example.com' },
      credential: { id: `row-${ref}`, origin: 'cloud', cloudId: ref, name, type: 'gcalendar_oauth_readonly', serviceUri: null, notes: null, status: 'complete', isPlaceholder: false, relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: 'r', hasValues: false, expiresAt: null,
        keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: state === 'ready' ? 'ready' : 'reauth_required', grantedUserEmail: null, oauthAppName: null, grantedUserName: null } })
    const fire = () => act(async () => { changed.forEach(cb => cb()) })
    afterEach(() => { extra = []; oauthFlow.mockResolvedValue({ ok: true, value: null }) })

    it('shows a waiting New as a row in its account, instead of "No credentials attached.", with Open and Cancel', async () => {
      stored = { local: [] }; release = null
      oauthFlow.mockResolvedValue({ ok: true, value: flow() })
      renderTab()
      const name = await screen.findByText('Google Calendar (read-only)')
      const region = await screen.findByRole('region', { name: 'Work' })
      expect(within(region).getByRole('heading').textContent).toBe('Work cinna.example.com')
      const row = name.closest('li')!
      expect(within(row).getByRole('img', { name: 'Waiting for Google sign-in' })).toBeTruthy()
      expect(screen.queryByText('No credentials attached.')).toBeNull()
      expect(screen.getByText('fake attach y').dataset.open).toBe('false')
      fireEvent.click(within(row).getByRole('button', { name: 'Open Google Calendar (read-only) sign-in' }))
      expect(screen.getByText('fake attach y').dataset.open).toBe('true')
      fireEvent.click(within(row).getByRole('button', { name: 'Cancel Google Calendar (read-only) sign-in' }))
      await waitFor(() => expect(cancelOAuth).toHaveBeenCalledWith('folder:a', 'f1'))
      await waitFor(() => expect(screen.queryByText('Google Calendar (read-only)')).toBeNull())
      expect(screen.getByText('No credentials attached.')).toBeTruthy()
    })

    it('shows a failed New with the modal’s reason, after the account’s other rows', async () => {
      stored = {}; release = null
      extra = [record('c1', 'ready')]; attachOptions.mockClear()
      oauthFlow.mockResolvedValue({ ok: true, value: flow({ state: 'failed', error: { code: 'timeout', message: 'x' } }) })
      renderTab()
      const open = await screen.findByRole('button', { name: 'Open Google Calendar (read-only) sign-in' })
      const region = screen.getByRole('region', { name: 'Work' })
      expect(within(region).getAllByRole('listitem').map(li => li.textContent?.startsWith('Cal c1') ? 'record' : 'flow')).toEqual(['record', 'flow'])
      expect(within(open.closest('li')!).getByRole('img', { name: 'Google sign-in was not finished in time.' })).toBeTruthy()
      expect(attachOptions).not.toHaveBeenCalled()
    })

    it('shows a Reconnect on its record’s row, not as a new row', async () => {
      stored = {}; release = null
      extra = [record('c1', 'reauth_required')]
      oauthFlow.mockResolvedValue({ ok: true, value: flow({ reconnect: true, credentialId: 'c1' }) })
      renderTab()
      await waitFor(() => expect(screen.getByRole('img', { name: 'Waiting for Google sign-in' })).toBeTruthy())
      const region = screen.getByRole('region', { name: 'Work' })
      expect(within(region).getAllByRole('listitem')).toHaveLength(1)
      const row = within(region).getByRole('listitem')
      expect(within(row).queryByRole('button', { name: /^Reconnect/ })).toBeNull()
      expect(within(row).getByRole('button', { name: 'Open Cal c1 sign-in' })).toBeTruthy()
      expect(within(row).getByRole('button', { name: 'Cancel Cal c1 sign-in' })).toBeTruthy()
    })

    it('turns into the attached record when the flow finishes', async () => {
      stored = {}; release = null
      oauthFlow.mockResolvedValue({ ok: true, value: flow() })
      renderTab()
      await screen.findByText('Google Calendar (read-only)')
      extra = [record('c9', 'ready', 'Google Calendar (read-only)')]
      oauthFlow.mockResolvedValue({ ok: true, value: flow({ state: 'attached', credentialId: 'c9' }) })
      await fire()
      await waitFor(() => expect(screen.getByRole('img', { name: 'Ready' })).toBeTruthy())
      expect(within(screen.getByRole('region', { name: 'Work' })).getAllByRole('listitem')).toHaveLength(1)
      expect(screen.queryByRole('button', { name: /sign-in$/ })).toBeNull()
    })
  })
})

describe('ServiceCredentialsTab: Credentials Lock (round 3)', () => {
  const api = window.api as unknown as Record<string, unknown>
  let enabled = true
  const listProtected = vi.fn(async () => ({ ok: true, rows: [
    { ref: 'x', source: 'local', kind: 'value', slot: 'Vendor', name: 'Cred x', type: 'api_token', serviceUri: null, protectedAt: Date.now() - 60_000,
      fields: ['api_token', 'api_token_type', 'api_token_template'], secretFields: ['api_token'] },
    { ref: 'core-c', source: 'cloud', kind: 'value', slot: null, name: 'Cred c', type: 'api_token', serviceUri: null, protectedAt: null, fields: [], secretFields: [],
      cloud: { account: 'Ann', relation: 'shared', ownerEmail: 'ann@example.com', state: 'ready' } }
  ] }))
  const lockApi = {
    status: vi.fn(async () => ({ enabled, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null, helperOutdated: false,
      outside: enabled ? [{ name: 'STRAY', where: 'env', reason: 'undeclared' }] : [], protectedNotice: null, sealing: 'unavailable', sealingNew: false })),
    listProtected,
    reveal: vi.fn(async () => ({ ok: true, kind: 'values', values: { api_token: 'sk-x' } })),
    remove: vi.fn(async () => ({ ok: true })),
    onChanged: () => () => {}
  }
  const kitAgent = { id: 'folder:a', kind: 'bare', credentials: [
    { name: 'Vendor', attachment: { credentialId: 'x', state: 'ready' } },
    { name: 'Mail', attachment: { credentialId: 'z', state: 'ready' } }
  ] } as unknown as LocalAgentDto
  const renderLocked = () => render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    createElement(ServiceCredentialsTab, { agent: kitAgent })))
  const protectedRow = (ref: string) => document.querySelector(`[data-protected-ref="${ref}"]`) as HTMLElement | null
  afterEach(() => {
    delete api.credentialsLock
    enabled = true
    extra = []
    useFinishSetupStore.setState({ editing: {} })
    vi.clearAllMocks()
  })

  it('locked: a protected local record is the lock’s row (Protected, Reveal, Remove, Edit, Detach), before the group’s other rows', async () => {
    api.credentialsLock = lockApi
    stored = { local: ['z', 'x'], acct: ['c'] }; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('x')).toBeTruthy())
    const row = protectedRow('x')!
    expect(row.querySelector('[data-protected-badge]')?.textContent).toBe('Protected')
    const actions = within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label')).filter(Boolean)
    expect(actions).toEqual(['Reveal Cred x', 'Remove Cred x', 'Edit Cred x', 'Detach Cred x'])
    // One list for the group, then the group's other rows.
    const group = screen.getByRole('region', { name: 'This computer' })
    const lists = group.querySelectorAll('[data-protected-values]')
    expect(lists).toHaveLength(1)
    expect(lists[0].compareDocumentPosition(within(group).getByText('Cred z')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // A cloud attachment keeps its own row: Manage and Detach, nothing of the lock's.
    const cloud = screen.getByRole('region', { name: 'Ann' })
    expect(cloud.querySelector('[data-protected-values]')).toBeNull()
    expect(within(cloud).queryByRole('button', { name: /^(Reveal|Remove|Edit) / })).toBeNull()
    expect(within(cloud).getByRole('button', { name: 'Detach Cred c' })).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Detach Cred x' }))
    await waitFor(() => expect(setAttachments).toHaveBeenLastCalledWith('folder:a', 'local', ['z']))
  })

  it('locked: Edit opens Edit credentials on the slot the record serves, protected or not', async () => {
    api.credentialsLock = lockApi
    stored = { local: ['x', 'z'] }; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('x')).toBeTruthy())
    fireEvent.click(within(protectedRow('x')!).getByRole('button', { name: 'Edit Cred x' }))
    expect(useFinishSetupStore.getState().editing['folder:a']?.focus).toBe('Vendor')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Cred z' }))
    expect(useFinishSetupStore.getState().editing['folder:a']?.focus).toBe('Mail')
    // Nothing opens inline while locked.
    expect(document.querySelector('form')).toBeNull()
  })

  it('locked: what stays outside the lock is one warning line on this tab', async () => {
    api.credentialsLock = lockApi
    stored = { local: [] }; release = null
    renderLocked()
    const line = await waitFor(() => {
      const el = document.querySelector('[data-credentials-lock-outside]')
      expect(el).toBeTruthy()
      return el!
    })
    expect(line.textContent).toBe('1 value stays in credentials/.env outside the lock')
  })

  it('unlocked: Edit opens Settings’ form inline under the row, one at a time, Detach waiting; the lock’s list is never read', async () => {
    enabled = false
    api.credentialsLock = lockApi
    stored = { local: ['x', 'z'] }; release = null
    renderLocked()
    const edit = await screen.findByRole('button', { name: 'Edit Cred x' })
    await waitFor(() => expect(lockApi.status).toHaveBeenCalled())
    // A row action is an icon, as Detach beside it (R3-4).
    expect(edit.textContent).toBe('')
    expect(edit.querySelector('svg')).toBeTruthy()
    expect(edit.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[data-protected-values]')).toBeNull()
    expect(document.querySelector('[data-credentials-lock-outside]')).toBeNull()
    fireEvent.click(edit)
    expect(edit.getAttribute('aria-expanded')).toBe('true')
    // The record's form, with its values never shown: replacing them is a choice.
    expect((await screen.findByLabelText('Name') as HTMLInputElement).value).toBe('Cred x')
    expect((screen.getByLabelText('Replace stored values') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByRole('button', { name: 'Edit Cred z' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Detach Cred x' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Detach Cred z' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(edit.getAttribute('aria-expanded')).toBe('false'))
    expect((screen.getByRole('button', { name: 'Detach Cred x' }) as HTMLButtonElement).disabled).toBe(false)
    expect(listProtected).not.toHaveBeenCalled()
    expect(useFinishSetupStore.getState().editing['folder:a']).toBeUndefined()
  })

  it('unlocked: an api_token record’s form lays out its declared fields and opens Advanced parameters per UI-D1', async () => {
    enabled = false
    api.credentialsLock = lockApi
    stored = { local: ['x', 'z'] }; release = null
    shapes = {
      x: { scheme: 'basic', declaredFields: [{ key: 'email', label: 'Account email', required: true, secret: false }], params: [{ key: 'email', secret: false }] },
      z: { scheme: 'query', declaredFields: [], params: [{ key: 'region', secret: false }] }
    }
    try {
      renderLocked()
      fireEvent.click(await screen.findByRole('button', { name: 'Edit Cred x' }))
      fireEvent.click(await screen.findByLabelText('Replace stored values'))
      // A slot-preset scheme with its declared fields: the field is on the form, Advanced stays closed.
      expect(screen.getByRole('textbox', { name: /Account email/ })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Advanced parameters' }).getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      const editZ = screen.getByRole('button', { name: 'Edit Cred z' })
      await waitFor(() => expect((editZ as HTMLButtonElement).disabled).toBe(false))
      fireEvent.click(editZ)
      const z = within(editZ.closest('li')!)
      fireEvent.click(await z.findByLabelText('Replace stored values'))
      // Its own scheme and an undeclared parameter: open, with the stored key as a row.
      expect(z.getByRole('button', { name: 'Advanced parameters' }).getAttribute('aria-expanded')).toBe('true')
      expect((z.getByLabelText('Auth scheme') as HTMLSelectElement).value).toBe('query')
      expect((z.getByRole('textbox', { name: 'Parameter key' }) as HTMLInputElement).value).toBe('region')
    } finally { shapes = {} }
  })

  it('locked: every protected row and local row has the pencil, a row with no slot opening Edit credentials on nothing', async () => {
    api.credentialsLock = lockApi
    listProtected.mockResolvedValueOnce({ ok: true, rows: [
      { ref: 'x', source: 'local', kind: 'value', slot: 'Vendor', name: 'Cred x', type: 'api_token', serviceUri: null, protectedAt: null, fields: ['api_token'], secretFields: ['api_token'] },
      { ref: 'w', source: 'local', kind: 'value', slot: null, name: 'Cred w', type: 'api_token', serviceUri: null, protectedAt: null, fields: ['api_token'], secretFields: ['api_token'] }
    ] } as never)
    stored = { local: ['x', 'w', 'v'] }; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('w')).toBeTruthy())
    // Protected or not, slot or not: one pencil each, named for the row.
    for (const name of ['Cred x', 'Cred w', 'Cred v']) {
      const pencil = screen.getByRole('button', { name: `Edit ${name}` })
      expect(pencil.textContent).toBe('')
      expect(pencil.querySelector('svg')).toBeTruthy()
    }
    fireEvent.click(within(protectedRow('w')!).getByRole('button', { name: 'Edit Cred w' }))
    expect(useFinishSetupStore.getState().editing['folder:a']).toMatchObject({ focus: null })
    useFinishSetupStore.setState({ editing: {} })
    // An unprotected local record that serves no slot opens it on nothing too.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Cred v' }))
    expect(useFinishSetupStore.getState().editing['folder:a']).toMatchObject({ focus: null })
  })

  it('locked: a protected record not ready now keeps the attachment’s warning; a ready one reads Protected', async () => {
    api.credentialsLock = lockApi
    extra = [{ ref: 'x', origin: 'local', group: 'local', groupLabel: 'This computer', state: 'incomplete', serverUrl: null, account: null,
      credential: { id: 'x', origin: 'local', cloudId: null, name: 'Cred x', type: 'api_token', serviceUri: null, notes: null, status: 'incomplete', isPlaceholder: false,
        relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null,
        oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null } } as unknown as ServiceCredentialAttachmentDto]
    stored = {}; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('x')).toBeTruthy())
    const row = protectedRow('x')!
    expect(within(row).getByRole('img', { name: 'Some values are missing' })).toBeTruthy()
    expect(within(row).queryByRole('img', { name: /^Protected by Credentials Lock/ })).toBeNull()
    // Replace… can repair it, so it stays.
    expect(within(row).getByRole('button', { name: /Cred x/, expanded: false })).toBeTruthy()
    expect(within(row).getByRole('button', { name: 'Reveal Cred x' })).toBeTruthy()
  })

  const sealedByOther = (ref: string, origin: 'local' | 'cloud', sealedBy: 'test' | null): ServiceCredentialAttachmentDto => ({
    ref, origin, group: origin === 'local' ? 'local' : 'acct', groupLabel: origin === 'local' ? 'This computer' : 'Ann', state: 'sealed_other_build', sealedBy,
    serverUrl: origin === 'local' ? null : 'https://core.example.com', account: origin === 'local' ? null : { name: 'Ann Lee', email: 'ann@example.com' },
    credential: { id: ref, origin, cloudId: origin === 'local' ? null : `core-${ref}`, name: `Cred ${ref}`, type: 'api_token', serviceUri: null, notes: null, status: 'complete', isPlaceholder: false,
      relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null,
      oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null } })

  it('locked: a protected record another build sealed names that build, and Enter again… opens its Replace… form', async () => {
    api.credentialsLock = lockApi
    extra = [sealedByOther('x', 'local', 'test')]
    stored = {}; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('x')).toBeTruthy())
    const row = protectedRow('x')!
    // Its name and fields stay; the status says it exists and who can open it, never "missing".
    expect(within(row).getByText('Cred x')).toBeTruthy()
    expect(within(row).getByRole('img', { name: 'Sealed by a test build — can’t be opened here' })).toBeTruthy()
    expect(within(row).queryByRole('img', { name: 'Some values are missing' })).toBeNull()
    const enter = within(row).getByRole('button', { name: 'Enter Cred x again' })
    expect(enter.textContent).toBe('Enter again…')
    expect(within(row).getByRole('button', { name: /Cred x/, expanded: false })).toBeTruthy()
    fireEvent.click(enter)
    await waitFor(() => expect(within(row).getByRole('button', { name: /Cred x/, expanded: true })).toBeTruthy())
    expect((enter as HTMLButtonElement).disabled).toBe(true)
  })

  it('unlocked: a local record another build sealed opens Settings’ form inline from Enter again…; a cloud one has the label only', async () => {
    enabled = false
    api.credentialsLock = lockApi
    extra = [sealedByOther('x', 'local', null), sealedByOther('c', 'cloud', 'test')]
    stored = {}; release = null
    renderLocked()
    const enter = await screen.findByRole('button', { name: 'Enter Cred x again' })
    await waitFor(() => expect(lockApi.status).toHaveBeenCalled())
    expect(screen.getByRole('img', { name: 'Sealed by another build — can’t be opened here' })).toBeTruthy()
    const cloud = screen.getByRole('region', { name: 'Ann' })
    expect(within(cloud).getByRole('img', { name: 'Sealed by a test build — can’t be opened here' })).toBeTruthy()
    expect(within(cloud).queryByRole('button', { name: /^Enter / })).toBeNull()
    fireEvent.click(enter)
    expect((await screen.findByLabelText('Name') as HTMLInputElement).value).toBe('Cred x')
    expect(screen.getByRole('button', { name: 'Edit Cred x' }).getAttribute('aria-expanded')).toBe('true')
    // Another build's values cannot be kept: the fields are open, with no "Replace stored values" box.
    expect(screen.queryByLabelText('Replace stored values')).toBeNull()
    expect(screen.getByLabelText('API token')).toBeTruthy()
  })

  it('locked: a local record another build sealed, not yet in the lock’s list, opens Edit credentials on its slot', async () => {
    api.credentialsLock = lockApi
    listProtected.mockResolvedValueOnce({ ok: true, rows: [] } as never)
    extra = [sealedByOther('z', 'local', 'test')]
    stored = {}; release = null
    renderLocked()
    await waitFor(() => expect(listProtected).toHaveBeenCalled())
    const enter = await screen.findByRole('button', { name: 'Enter Cred z again' })
    await waitFor(() => expect((enter as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(enter)
    expect(useFinishSetupStore.getState().editing['folder:a']?.focus).toBe('Mail')
  })

  it('locked: a ready protected record reads Protected', async () => {
    api.credentialsLock = lockApi
    stored = { local: ['x'] }; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('x')).toBeTruthy())
    expect(within(protectedRow('x')!).getByRole('img', { name: /^Protected by Credentials Lock/ })).toBeTruthy()
  })

  it('locked: while a protected row holds Replace… or a Remove confirm, Edit, Detach and Attach wait', async () => {
    api.credentialsLock = lockApi
    stored = { local: ['x', 'z'], acct: ['c'] }; release = null
    renderLocked()
    await waitFor(() => expect(protectedRow('x')).toBeTruthy())
    const disabled = (name: string) => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled
    expect([disabled('Edit Cred x'), disabled('Detach Cred x'), disabled('Edit Cred z'), disabled('Detach Cred c'), disabled('Attach')]).toEqual([false, false, false, false, false])
    fireEvent.click(within(protectedRow('x')!).getByRole('button', { name: 'Remove Cred x' }))
    await waitFor(() => expect(disabled('Detach Cred x')).toBe(true))
    expect([disabled('Edit Cred x'), disabled('Edit Cred z'), disabled('Detach Cred z'), disabled('Detach Cred c'), disabled('Attach')]).toEqual([true, true, true, true, true])
    fireEvent.click(within(protectedRow('x')!).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(disabled('Detach Cred x')).toBe(false))
    expect([disabled('Edit Cred x'), disabled('Attach')]).toEqual([false, false])
    // Replace… too.
    fireEvent.click(within(protectedRow('x')!).getByRole('button', { name: /Cred x/, expanded: false }))
    await waitFor(() => expect(disabled('Detach Cred x')).toBe(true))
    expect(disabled('Edit Cred x')).toBe(true)
  })

  it('every Edit waits while the lock status is still being read', async () => {
    let answer: (() => void) | null = null
    api.credentialsLock = { ...lockApi, status: vi.fn(() => new Promise((resolve) => { answer = () => resolve({ ...{ enabled: false, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null,
      helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false } }) })) }
    stored = { local: ['x'] }; release = null
    renderLocked()
    const edit = await screen.findByRole('button', { name: 'Edit Cred x' }) as HTMLButtonElement
    expect(edit.disabled).toBe(true)
    await act(async () => { answer!() })
    await waitFor(() => expect(edit.disabled).toBe(false))
  })
})
