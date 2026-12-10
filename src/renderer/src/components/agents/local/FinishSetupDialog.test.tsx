import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode, createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutoAttachedCredential, CredentialSetupDto, CredentialSetupSkillSlot, CredentialSetupSlot, OAuthConnectFlow, ServiceCredentialDto } from '../../../../../shared/serviceCredentials'
import { useFinishSetupStore } from '../../../stores/finishSetup.store'
import { neededBy, notReadyNote, SIGN_IN_WAIT_NOTE, useFinishSetup } from './FinishSetupDialog'

/**
 * The Finish setup dialog: what each slot row says, the two writes, and that
 * nothing closes it except its own footer while something typed is unsaved.
 */

const AGENT = 'folder:acme'
const record = (over: Partial<ServiceCredentialDto>): ServiceCredentialDto => ({
  id: 'row', origin: 'cloud', cloudId: 'c', name: 'Acme API', type: 'api_token', serviceUri: 'acme-api', notes: null,
  status: 'complete', isPlaceholder: false, relation: 'shared', ownerEmail: 'admin@example.test', localUseAllowed: true,
  revision: 'r1', hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null, ...over
})
const slot = (over: Partial<CredentialSetupSlot>): CredentialSetupSlot => ({
  name: 'acme', type: 'api_token', optional: false, envPrefix: null, state: 'missing', attached: null,
  expectedKeys: [], presentKeys: [], options: [], notReady: null, account: null, oauth: null, ...over
})
let setup: CredentialSetupDto
const setupState = vi.fn(async () => ({ ok: true, value: setup }))
const attach = vi.fn(async () => ({ ok: true, value: [] }))
let skillAttached: AutoAttachedCredential[] = []
const setupSkills = vi.fn(async () => ({ ok: true, value: skillAttached }))
const skillSlot = (over: Partial<CredentialSetupSkillSlot>): CredentialSetupSkillSlot => ({
  slot: 'erp-api', type: 'api_token', skills: ['erp-orders'], plugins: [], marketplace: false, description: null, state: 'missing', attached: null,
  typeMismatch: null, account: null, notLocal: null, notReady: null, options: [], provision: null, oauth: null, ...over
})
const openCredentials = vi.fn(async (): Promise<unknown> => ({ created: false, revealed: false }))
const setEnvValues = vi.fn(async (_id: string, values: Record<string, string>): Promise<unknown> => {
  // Main's answer: the slot now has these names.
  setup = { ...setup, slots: setup.slots.map((s) => ({ ...s, presentKeys: [...new Set([...s.presentKeys, ...Object.keys(values).filter((k) => s.expectedKeys.includes(k))])] })) }
  return { ok: true, value: [] }
})
let flowNow: OAuthConnectFlow | null = null
const oauthFlow = vi.fn(async () => ({ ok: true, value: flowNow }))
const authorizeSlot = vi.fn(async (_id: string, slotKey: string): Promise<unknown> => ({ ok: true, value: gflow({ slot: slotKey }) }))
const reopenOAuth = vi.fn(async () => ({ ok: true, value: undefined }))
const cancelOAuth = vi.fn(async () => ({ ok: true, value: undefined }))
const oauthApps = vi.fn(async (): Promise<unknown> => ({ ok: true, value: [] }))
const slotOAuthApps = vi.fn(async (): Promise<unknown> => ({ ok: true, value: { matched: false, apps: [] } }))
const gflow = (over: Partial<OAuthConnectFlow>): OAuthConnectFlow => ({ id: 'flow-1', agentId: AGENT, group: 'acct', type: 'gmail_oauth_readonly', oauthAppId: null, provider: 'Google', credentialId: 'g-1',
  reconnect: false, slot: 'mail', state: 'waiting', error: null, expiresAt: Date.now() + 600_000, ...over })
const listUsers = vi.fn(async () => [{ id: 'account-a', type: 'cinna_user', username: 'alice@corp.com', displayName: 'alice', hasPassword: false, cinnaServerUrl: 'https://core.corp' }])
const login = vi.fn(async (_data: { userId: string }): Promise<unknown> => ({ success: false, error: 'The profile could not be opened here.' }))
window.api = {
  serviceCredentials: { setupState, attach, setupSkills, oauthFlow, authorizeSlot, reopenOAuth, cancelOAuth, oauthApps, slotOAuthApps, onChanged: () => () => {} },
  localAgents: { setEnvValues, openCredentials },
  auth: { listUsers, login }
} as never

function Harness({ followRequests }: { followRequests?: boolean }): React.JSX.Element {
  const finish = useFinishSetup(AGENT, 'Acme Reporter', followRequests === undefined ? undefined : { followRequests })
  return createElement('div', null, createElement('button', { onClick: finish.open }, 'open'), finish.dialog)
}
function renderHarness(strict = false, followRequests?: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = createElement(QueryClientProvider, { client }, createElement(Harness, { followRequests }))
  return render(strict ? createElement(StrictMode, null, tree) : tree)
}
const dialog = () => screen.getByRole('dialog', { name: 'Finish setting up Acme Reporter' })
const row = (name: string) => screen.getByTestId(`finish-setup-slot-${name}`)
const field = (name: string, key: string) => within(row(name)).getByLabelText(key) as HTMLInputElement

beforeEach(() => {
  setupState.mockClear(); attach.mockClear(); setEnvValues.mockClear(); openCredentials.mockClear(); setupSkills.mockClear()
  oauthFlow.mockClear(); authorizeSlot.mockClear(); reopenOAuth.mockClear(); cancelOAuth.mockClear(); oauthApps.mockReset(); oauthApps.mockResolvedValue({ ok: true, value: [] }); flowNow = null
  slotOAuthApps.mockReset(); slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: false, apps: [] } })
  skillAttached = []
  useFinishSetupStore.setState({ pending: [], autoAttached: {} })
  setup = {
    oauthAccount: true, setupNeeded: true, skillSlots: [],
    slots: [
      slot({ name: 'acme', state: 'connected', attached: { credential: record({}), state: 'ready' } }),
      slot({ name: 'weather', envPrefix: 'WEATHER_', expectedKeys: ['WEATHER_API_KEY'] })
    ]
  }
})

describe('Finish setup', () => {
  it('opens by itself when the page lands after a Get that left something missing, under StrictMode', async () => {
    // As after a Get: the request is recorded, then the page mounts (twice, under StrictMode).
    useFinishSetupStore.getState().record(AGENT, { done: true, setupNeeded: true, autoAttached: [{ slot: 'acme', credentialName: 'Acme API' }] })
    renderHarness(true)
    await screen.findByTestId('finish-setup-slot-acme')
    expect(dialog()).toBeTruthy()
    expect(within(row('acme')).getByText('Connected automatically')).toBeTruthy()
    // The attached record is drawn as the Credentials tab draws it.
    expect(within(row('acme')).getByText('Acme API')).toBeTruthy()
    expect(within(row('acme')).getByRole('img', { name: 'Shared by admin@example.test' })).toBeTruthy()
    expect(within(row('weather')).getByText('Missing')).toBeTruthy()
    expect(field('weather', 'WEATHER_API_KEY').type).toBe('password')
    // Pinned to the top, so rows that change move only what is below them.
    expect(dialog().parentElement?.className).toContain('items-start')
  })

  it('opens when a request arrives while the page is already showing the agent', async () => {
    renderHarness()
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => useFinishSetupStore.getState().record(AGENT, { done: true, setupNeeded: true, autoAttached: [] }))
    await screen.findByTestId('finish-setup-slot-acme')
  })

  it('keeps several agents asking, each until its own dialog closes', async () => {
    renderHarness()
    act(() => {
      useFinishSetupStore.getState().record('folder:other', { done: true, setupNeeded: true, autoAttached: [] })
      useFinishSetupStore.getState().record(AGENT, { done: true, setupNeeded: true, autoAttached: [] })
    })
    await screen.findByTestId('finish-setup-slot-acme')
    fireEvent.click(screen.getByRole('button', { name: 'Finish later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useFinishSetupStore.getState().pending).toEqual(['folder:other'])
  })

  it('with followRequests off, opens only when clicked and leaves the request for the page', async () => {
    // The composer's instance: the agent page answers the request, so this one must not open a second dialog.
    renderHarness(false, false)
    act(() => useFinishSetupStore.getState().record(AGENT, { done: true, setupNeeded: true, autoAttached: [] }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-acme')
    fireEvent.click(screen.getByRole('button', { name: 'Finish later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useFinishSetupStore.getState().pending).toEqual([AGENT])
  })

  it('stays closed when nothing is missing, and opens on demand with plain Connected', async () => {
    renderHarness()
    act(() => useFinishSetupStore.getState().record(AGENT, { done: true, setupNeeded: false, autoAttached: [] }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-acme')
    expect(within(row('acme')).getByText('Connected')).toBeTruthy()
  })

  it('says Set on this computer, Optional, Missing with why an attachment stopped counting, and offers records', async () => {
    setup = {
      oauthAccount: true, setupNeeded: true, skillSlots: [],
      slots: [
        slot({ name: 'env', state: 'env', envPrefix: 'ENV_', expectedKeys: ['ENV_KEY'], presentKeys: ['ENV_KEY'] }),
        slot({ name: 'extra', optional: true }),
        slot({ name: 'half', notReady: record({ id: 'h-1', origin: 'local', cloudId: null, name: 'Half done', status: 'incomplete' }) }),
        slot({
          name: 'acme', envPrefix: 'ACME_', expectedKeys: ['ACME_TOKEN'],
          attached: { credential: record({ name: 'Old Acme', localUseAllowed: false }), state: 'local_use_not_allowed' },
          options: [
            { group: 'acct', ref: 'one', credential: record({ id: 'one', name: 'Acme one', relation: 'owned', ownerEmail: null }) },
            { group: 'acct', ref: 'two', credential: record({ id: 'two', name: 'Acme two' }) }
          ]
        })
      ]
    }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-acme')
    expect(within(row('env')).getByText('Set on this computer')).toBeTruthy()
    expect(within(row('env')).getByText('Set')).toBeTruthy()
    expect(within(row('extra')).getByText('Optional')).toBeTruthy()
    expect(within(row('extra')).getByText('None of your credentials fits it. Attach one on the Credentials tab.')).toBeTruthy()
    expect(within(row('half')).getByText('Half done fits it, but some of its values are missing. Fill them in Settings → Credentials.')).toBeTruthy()
    expect(within(row('acme')).getByText('Missing')).toBeTruthy()
    expect(within(row('acme')).getByRole('img', { name: 'The owner must allow use on your computer' })).toBeTruthy()
    expect(within(row('acme')).getByText('or enter it on this computer')).toBeTruthy()
    const uses = within(row('acme')).getAllByRole('button', { name: 'Use this' })
    expect(uses).toHaveLength(2)
    fireEvent.click(uses[1])
    await waitFor(() => expect(attach).toHaveBeenCalledWith(AGENT, 'acct', 'two'))
    expect(dialog()).toBeTruthy()
  })

  it('keeps a saved name on screen as Set, keeps focus in the row, and never reshapes it while typing', async () => {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({ name: 'mail', envPrefix: 'MAIL_', expectedKeys: ['MAIL_LOGIN', 'MAIL_PASSWORD'] })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-mail')
    const mail = row('mail')
    const shapeOf = () => [...mail.querySelectorAll('*')].map((el) => `${el.tagName}.${el.getAttribute('class')}`).join('|')
    const shape = shapeOf()
    fireEvent.change(field('mail', 'MAIL_LOGIN'), { target: { value: 'w"#=\\ x' } })
    expect(shapeOf()).toBe(shape)
    // The field part reads in full; the prefix is the part that gives way.
    expect(within(mail).getAllByText('LOGIN')).toHaveLength(1)
    expect(within(mail).getAllByTitle('MAIL_LOGIN').length).toBeGreaterThan(0)

    fireEvent.click(within(mail).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(within(row('mail')).getByText('Set')).toBeTruthy())
    expect(setEnvValues).toHaveBeenCalledWith(AGENT, { MAIL_LOGIN: 'w"#=\\ x' })
    expect(within(row('mail')).queryByLabelText('MAIL_LOGIN')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(field('mail', 'MAIL_PASSWORD')))

    fireEvent.click(within(row('mail')).getByRole('button', { name: 'Replace' }))
    expect(field('mail', 'MAIL_LOGIN').value).toBe('')
  })

  it('asks for an api_token slot’s declared parameters by label, masked only when secret, optional ones too', async () => {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({
      name: 'vendor', envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_API_TOKEN', 'VENDOR_PARAM_EMAIL'],
      apiToken: { auth: { scheme: 'basic', username: '{param.email}' }, declaredFields: [
        { key: 'email', label: 'Account email', required: true, secret: false, description: 'The address you sign in with.', placeholder: 'you@example.com' },
        { key: 'pin', label: 'PIN', required: false, secret: true }
      ] }
    })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-vendor')
    const vendor = row('vendor')
    const shape = [...vendor.querySelectorAll('*')].map((el) => `${el.tagName}.${el.getAttribute('class')}`).join('|')
    expect(field('vendor', 'API token').type).toBe('password')
    expect(within(vendor).getByTitle('VENDOR_API_TOKEN')).toBeTruthy()
    const email = field('vendor', 'Account email')
    expect(email.type).toBe('text')
    expect(email.placeholder).toBe('you@example.com')
    expect(within(vendor).getByTitle('VENDOR_PARAM_EMAIL')).toBeTruthy()
    expect(within(vendor).getByText('The address you sign in with.')).toBeTruthy()
    // The optional one is offered as well, masked; the scheme's own lines are main's to write, never asked.
    expect(field('vendor', 'PIN').type).toBe('password')
    expect(within(vendor).getByText('optional')).toBeTruthy()
    expect(within(vendor).queryByLabelText(/USERNAME|API_TOKEN_TYPE|QUERY_PARAM_NAME/)).toBeNull()
    fireEvent.change(email, { target: { value: 'me@example.com' } })
    fireEvent.change(field('vendor', 'PIN'), { target: { value: '1234' } })
    expect([...vendor.querySelectorAll('*')].map((el) => `${el.tagName}.${el.getAttribute('class')}`).join('|')).toBe(shape)
    fireEvent.click(within(vendor).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(setEnvValues).toHaveBeenCalledWith(AGENT, { VENDOR_PARAM_EMAIL: 'me@example.com', VENDOR_PARAM_PIN: '1234' }))
  })

  it('starts a declared non-secret field at its default while unset, and shows an optional declared one set in .env as Set', async () => {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({
      name: 'vendor', envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_API_TOKEN'], presentKeys: ['VENDOR_PARAM_SITE'],
      apiToken: { auth: null, declaredFields: [
        { key: 'region', label: 'Region', required: false, secret: false, default: 'eu' },
        { key: 'site', label: 'Site', required: false, secret: false, default: 'main' }
      ] }
    })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-vendor')
    const vendor = row('vendor')
    // Set beats its default: no field for it.
    expect(within(vendor).queryByLabelText('Site')).toBeNull()
    expect(within(vendor).getByText('Set')).toBeTruthy()
    expect(field('vendor', 'Region').value).toBe('eu')
    fireEvent.change(field('vendor', 'API token'), { target: { value: 'tok' } })
    fireEvent.click(within(vendor).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(setEnvValues).toHaveBeenCalledWith(AGENT, { VENDOR_API_TOKEN: 'tok', VENDOR_PARAM_REGION: 'eu' }))
  })

  it('Done with nothing typed writes no declared defaults', async () => {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({
      name: 'vendor', envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_API_TOKEN'], presentKeys: [],
      apiToken: { auth: null, declaredFields: [{ key: 'region', label: 'Region', required: false, secret: false, default: 'eu' }] }
    })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-vendor')
    expect(field('vendor', 'Region').value).toBe('eu')
    // Save is not offered for defaults alone, and Enter in the field does nothing either.
    expect((within(row('vendor')).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(field('vendor', 'Region'), { key: 'Enter' })
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Done' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(setEnvValues).not.toHaveBeenCalled()
  })

  it('Done after typing in a slot writes its declared defaults with what was typed', async () => {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({
      name: 'vendor', envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_API_TOKEN'], presentKeys: [],
      apiToken: { auth: null, declaredFields: [{ key: 'region', label: 'Region', required: false, secret: false, default: 'eu' }] }
    })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-vendor')
    fireEvent.change(field('vendor', 'API token'), { target: { value: 'tok' } })
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(setEnvValues).toHaveBeenCalledWith(AGENT, { VENDOR_API_TOKEN: 'tok', VENDOR_PARAM_REGION: 'eu' }))
  })

  it('keeps a refusal in the dialog, with the reason main gave', async () => {
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-weather')
    fireEvent.change(field('weather', 'WEATHER_API_KEY'), { target: { value: 'k' } })
    setEnvValues.mockImplementationOnce(async () => ({ ok: false, code: 'turn_in_progress', name: 'LocalAgentError', message: 'Cinna is updating this agent. Nothing was changed — save again in a moment.' }))
    fireEvent.click(within(row('weather')).getByRole('button', { name: 'Save' }))
    expect(await within(dialog()).findByRole('alert')).toHaveProperty('textContent', 'Cinna is updating this agent. Nothing was changed — save again in a moment.')
    expect(field('weather', 'WEATHER_API_KEY').value).toBe('k')
  })

  it('Replace moves focus to its field, and Cancel puts the saved name back without saving', async () => {
    setup = { oauthAccount: true, setupNeeded: false, skillSlots: [], slots: [slot({ name: 'mail', state: 'env', envPrefix: 'MAIL_', expectedKeys: ['MAIL_LOGIN', 'MAIL_PASSWORD'], presentKeys: ['MAIL_LOGIN', 'MAIL_PASSWORD'] })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-mail')
    // Nothing editable: no Save to press.
    expect(within(row('mail')).queryByRole('button', { name: 'Save' })).toBeNull()
    fireEvent.click(within(row('mail')).getByTitle('Replace MAIL_PASSWORD'))
    expect(document.activeElement).toBe(field('mail', 'MAIL_PASSWORD'))
    const save = within(row('mail')).getByRole('button', { name: 'Save' })
    fireEvent.change(field('mail', 'MAIL_PASSWORD'), { target: { value: 'new' } })
    fireEvent.change(field('mail', 'MAIL_PASSWORD'), { target: { value: '' } })
    // Typing neither adds nor removes it.
    expect(within(row('mail')).getByRole('button', { name: 'Save' })).toBe(save)
    fireEvent.change(field('mail', 'MAIL_PASSWORD'), { target: { value: 'typed' } })
    fireEvent.click(within(row('mail')).getByRole('button', { name: 'Cancel' }))
    expect(within(row('mail')).queryByLabelText('MAIL_PASSWORD')).toBeNull()
    expect(within(row('mail')).getAllByText('Set')).toHaveLength(2)
    expect(document.activeElement).toBe(within(row('mail')).getByTitle('Replace MAIL_PASSWORD'))
    expect(within(row('mail')).queryByRole('button', { name: 'Save' })).toBeNull()
    expect(setEnvValues).not.toHaveBeenCalled()
    // What was typed went with it: a second Replace starts empty, and nothing holds Escape.
    fireEvent.click(within(row('mail')).getByTitle('Replace MAIL_PASSWORD'))
    expect(field('mail', 'MAIL_PASSWORD').value).toBe('')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('offers a slot with no fields its records and Open credentials/.env, never a field', async () => {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({ name: 'vendor', envPrefix: 'VENDOR_', options: [{ group: 'g', ref: 'v1', credential: record({ id: 'v1', cloudId: 'v1', name: 'Vendor key' }) }] })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-vendor')
    const vendor = row('vendor')
    expect(vendor.querySelector('input')).toBeNull()
    expect(within(vendor).queryByRole('button', { name: 'Save' })).toBeNull()
    expect(within(vendor).getByRole('button', { name: 'Use this' })).toBeTruthy()
    expect(within(vendor).queryByText(/None of your credentials/)).toBeNull()
    openCredentials.mockImplementationOnce(async () => ({ created: true, revealed: true }))
    fireEvent.click(within(vendor).getByRole('button', { name: 'Open credentials/.env' }))
    await waitFor(() => expect(openCredentials).toHaveBeenCalledWith(AGENT))
    expect(await within(dialog()).findByRole('status')).toHaveProperty('textContent', 'Nothing here opens .env, so credentials/.env was shown in the file manager.')
  })

  it('shows a refusal under the buttons, last in the dialog, adding nothing above them', async () => {
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-weather')
    const shape = () => [...dialog().querySelectorAll('*')].filter((el) => !el.closest('[data-testid]') && el.getAttribute('role') !== 'alert').map((el) => `${el.tagName}.${el.getAttribute('class')}`).join('|')
    const before = shape()
    fireEvent.change(field('weather', 'WEATHER_API_KEY'), { target: { value: 'k' } })
    setEnvValues.mockImplementationOnce(async () => ({ ok: false, code: 'turn_in_progress', name: 'LocalAgentError', message: 'Refused.' }))
    fireEvent.click(within(row('weather')).getByRole('button', { name: 'Save' }))
    const alert = await within(dialog()).findByRole('alert')
    expect(shape()).toBe(before)
    // Whole, after the buttons: the dialog grows downward only.
    const footer = alert.parentElement!
    expect(footer.hasAttribute('data-dialog-footer')).toBe(true)
    expect(alert.previousElementSibling!.contains(screen.getByRole('button', { name: 'Done' }))).toBe(true)
    expect(footer.lastElementChild).toBe(alert)
    expect(dialog().lastElementChild).toBe(footer)
    expect(alert.className).not.toContain('line-clamp')
  })

  it('ignores the backdrop and Escape while something typed is unsaved, and not otherwise', async () => {
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-weather')
    fireEvent.change(field('weather', 'WEATHER_API_KEY'), { target: { value: 'typed' } })
    fireEvent.mouseDown(document.body)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(dialog()).toBeTruthy()
    expect(field('weather', 'WEATHER_API_KEY').value).toBe('typed')
    fireEvent.change(field('weather', 'WEATHER_API_KEY'), { target: { value: '' } })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Done saves what was typed and closes only once it landed; Finish later saves nothing', async () => {
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-weather')
    fireEvent.change(field('weather', 'WEATHER_API_KEY'), { target: { value: 'k' } })
    setEnvValues.mockImplementationOnce(async () => ({ ok: false, code: 'invalid_input', name: 'LocalAgentError', message: 'WEATHER_API_KEY must be a single line.' }))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(await within(dialog()).findByRole('alert')).toHaveProperty('textContent', 'WEATHER_API_KEY must be a single line.')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(setEnvValues).toHaveBeenLastCalledWith(AGENT, { WEATHER_API_KEY: 'k' })

    setEnvValues.mockClear()
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots: [slot({ name: 'other', envPrefix: 'OTHER_', expectedKeys: ['OTHER_KEY'] })] }
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-other')
    fireEvent.change(field('other', 'OTHER_KEY'), { target: { value: 'later' } })
    fireEvent.click(screen.getByRole('button', { name: 'Finish later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(setEnvValues).not.toHaveBeenCalled()
  })

  describe('skill slots', () => {
    const skillRow = (slotName: string) => screen.getByTestId(`finish-setup-skill-slot-${slotName}`)

    it('lists them apart, needed by their skills, with records to use and no .env names', async () => {
      setup = {
        ...setup,
        skillSlots: [
          skillSlot({
            slot: 'erp-api', skills: ['erp-orders', 'erp-invoices'],
            options: [{ group: 'acct', ref: 'erp-1', credential: record({ id: 'erp-1', name: 'ERP key', serviceUri: 'erp-api' }) }]
          }),
          skillSlot({ slot: 'crm', type: 'odoo', skills: ['crm-sync'] }),
          skillSlot({ slot: 'mail', type: 'email_imap', skills: ['inbox'], provision: 'not_allowed_locally' }),
          skillSlot({ slot: 'vault', skills: ['vault-read'], notLocal: record({ id: 'v-1', name: 'Vault key', serviceUri: 'vault', ownerEmail: 'admin@example.com' }) }),
          skillSlot({ slot: 'drive', skills: ['drive-read'], notReady: record({ id: 'g-1', name: 'Work Drive', type: 'google_drive', oauthStatus: 'reauth_required' }) })
        ]
      }
      renderHarness()
      fireEvent.click(screen.getByText('open'))
      await screen.findByTestId('finish-setup-skill-slot-erp-api')
      expect(within(dialog()).getByText('Skills')).toBeTruthy()
      expect(within(skillRow('erp-api')).getByText('Missing')).toBeTruthy()
      expect(within(skillRow('erp-api')).getByText('Needed by skills erp-orders, erp-invoices · api_token')).toBeTruthy()
      expect(within(skillRow('erp-api')).queryByRole('textbox')).toBeNull()
      expect(skillRow('erp-api').querySelector('input')).toBeNull()
      expect(within(skillRow('crm')).getByText('None of your credentials fits it: it needs a credential of type odoo whose Service URI is crm.')).toBeTruthy()
      expect(within(skillRow('mail')).getByText('The publisher provides it, but not for use on this computer.')).toBeTruthy()
      expect(within(skillRow('vault')).getByText('Vault key is shared with you, but not for use on this computer. admin@example.com can turn on Allow local use.')).toBeTruthy()
      // A record that fits but would not be ready is never offered: the row says why instead.
      expect(within(skillRow('drive')).getByText('Work Drive fits it, but its Google access has to be reconnected first.')).toBeTruthy()
      expect(within(skillRow('drive')).queryByRole('button', { name: 'Use this' })).toBeNull()

      fireEvent.click(within(skillRow('erp-api')).getByRole('button', { name: 'Use this' }))
      await waitFor(() => expect(attach).toHaveBeenCalledWith(AGENT, 'acct', 'erp-1'))
    })

    it('asks main to fill them once per opening, and says Connected automatically only on the skill slot', async () => {
      // An agent slot named like the skill's Service URI must not read as attached automatically.
      setup = {
        ...setup,
        slots: [slot({ name: 'erp-api', state: 'connected', attached: { credential: record({}), state: 'ready' } })],
        skillSlots: [skillSlot({ slot: 'erp-api', state: 'connected', attached: { credential: record({ name: 'ERP key' }), state: 'ready' } })]
      }
      skillAttached = [{ slot: 'erp-api', credentialName: 'ERP key', skill: true }]
      renderHarness(true)
      fireEvent.click(screen.getByText('open'))
      await waitFor(() => expect(within(skillRow('erp-api')).getByText('Connected automatically')).toBeTruthy())
      expect(within(row('erp-api')).getByText('Connected')).toBeTruthy()
      expect(setupSkills).toHaveBeenCalledTimes(1)
      expect(setupSkills).toHaveBeenCalledWith(AGENT)
      expect(useFinishSetupStore.getState().autoAttached[AGENT]).toEqual(['skill:erp-api'])

      fireEvent.click(screen.getByRole('button', { name: 'Finish later' }))
      fireEvent.click(screen.getByText('open'))
      await screen.findByTestId('finish-setup-skill-slot-erp-api')
      expect(setupSkills).toHaveBeenCalledTimes(2)
    })

    it('offers a record on this computer beside an account one with the same id, and attaches it to the local group', async () => {
      let land!: (value: unknown) => void
      attach.mockImplementationOnce(() => new Promise((resolve) => { land = resolve }) as never)
      setup = {
        ...setup,
        slots: [],
        skillSlots: [skillSlot({
          slot: 'erp-api',
          options: [
            { group: 'acct', ref: 'same-id', credential: record({ id: 'c-row', name: 'ERP cloud', serviceUri: 'erp-api' }) },
            { group: 'local', ref: 'same-id', credential: record({ id: 'same-id', origin: 'local', cloudId: null, name: 'ERP here', serviceUri: 'erp-api', relation: 'owned', ownerEmail: null, revision: null }) }
          ]
        })]
      }
      renderHarness()
      fireEvent.click(screen.getByText('open'))
      await screen.findByTestId('finish-setup-skill-slot-erp-api')
      expect(within(skillRow('erp-api')).getByRole('img', { name: 'Stored on this computer' })).toBeTruthy()
      fireEvent.click(within(skillRow('erp-api')).getByTitle('Use ERP here'))
      await waitFor(() => expect(attach).toHaveBeenCalledWith(AGENT, 'local', 'same-id'))
      // Only the pressed row spins, though the two share a ref.
      expect(within(skillRow('erp-api')).getAllByLabelText('Connecting')).toHaveLength(1)
      expect(within(skillRow('erp-api')).getByTitle('Use ERP here').querySelector('[aria-label="Connecting"]')).toBeTruthy()
      await act(async () => land({ ok: true, value: [] }))
    })

    it('never opens the dialog by itself for a skill slot alone', async () => {
      setup = { ...setup, setupNeeded: false, slots: [], skillSlots: [skillSlot({})] }
      renderHarness()
      act(() => useFinishSetupStore.getState().record(AGENT, { done: true, setupNeeded: false, autoAttached: [{ slot: 'erp-api', credentialName: 'ERP key', skill: true }] }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(setupSkills).not.toHaveBeenCalled()
    })
  })
})

describe('Finish setup: Google slots', () => {
  const mail = (over: Partial<CredentialSetupSlot> = {}) => slot({ name: 'mail', type: 'gmail_oauth_readonly', oauth: 'authorize', ...over })
  const gmailRecord = (over: Partial<ServiceCredentialDto> = {}) => record({ id: 'g-old', cloudId: 'g-old', name: 'Gmail (read-only)', type: 'gmail_oauth_readonly', serviceUri: 'gmail', relation: 'owned', ownerEmail: null, ...over })
  async function openWith(slots: CredentialSetupSlot[], over: Partial<CredentialSetupDto> = {}) {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots, ...over }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId(`finish-setup-slot-${slots[0]?.name ?? 'none'}`).catch(() => undefined)
    await waitFor(() => expect(oauthFlow).toHaveBeenCalled())
  }
  /** The authorize line: one row of one height in every state, a credential row's (rule 1). */
  const HEIGHT = 'h-[calc(1.25rem+1.5em+2px)]'
  const line = (name = 'mail') => {
    const lines = within(row(name)).getAllByTestId('authorize-line')
    expect(lines).toHaveLength(1)
    expect(lines[0].className).toContain(HEIGHT)
    expect(lines[0].className).toContain('text-[14px]')
    return lines[0]
  }

  it('offers Authorize in place of the "none fits" note, and starts the slot’s sign-in with only its key', async () => {
    await openWith([mail()])
    expect(within(line()).getByText('Sign in with Google to connect it.')).toBeTruthy()
    expect(within(row('mail')).queryByText(/None of your credentials/)).toBeNull()
    const button = within(line()).getByRole('button', { name: 'Sign in' })
    // Done is the dialog's one primary.
    expect(button.className).not.toContain('bg-[var(--color-accent)]')
    fireEvent.click(button)
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'mail', null))
    // Main's answer is the slot's flow: the line now waits for the browser, at the same height.
    expect(await within(line()).findByText('Finish in your browser…')).toBeTruthy()
    // Cancel left of Reopen browser: the Authorize that follows lands where Reopen browser was, not under the pointer.
    expect(within(line()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel', 'Reopen browser'])
    fireEvent.click(within(line()).getByRole('button', { name: 'Reopen browser' }))
    await waitFor(() => expect(reopenOAuth).toHaveBeenCalledWith(AGENT, 'flow-1'))
    fireEvent.click(within(line()).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(cancelOAuth).toHaveBeenCalledWith(AGENT, 'flow-1'))
    expect(await within(line()).findByRole('button', { name: 'Sign in' })).toBeTruthy()
  })

  it('stays open while a sign-in waits: Done and Finish later say why under the buttons, Escape and the backdrop close nothing, and Cancel frees it', async () => {
    flowNow = gflow({})
    await openWith([mail()])
    expect(await within(line()).findByText('Finish in your browser…')).toBeTruthy()
    const done = screen.getByRole('button', { name: 'Done' }) as HTMLButtonElement
    const later = screen.getByRole('button', { name: 'Finish later' }) as HTMLButtonElement
    // Focusable, so the reason is reachable by keyboard: aria-disabled, not disabled.
    expect(done.disabled).toBe(false)
    expect(done.getAttribute('aria-disabled')).toBe('true')
    expect(later.getAttribute('aria-disabled')).toBe('true')
    // Drawn as blocked, like a blocked Authorize, not only said on press.
    expect(done.className).toContain('aria-disabled:opacity-50')
    expect(screen.queryByText(SIGN_IN_WAIT_NOTE)).toBeNull()
    fireEvent.click(done)
    expect(screen.getByText(SIGN_IN_WAIT_NOTE)).toBeTruthy()
    fireEvent.click(later)
    fireEvent.mouseDown(document.body)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(dialog()).toBeTruthy()
    // Cancel has a button's shell, like Reopen browser: it is the way out.
    const cancel = within(line()).getByRole('button', { name: 'Cancel' })
    expect(cancel.className).toBe(within(line()).getByRole('button', { name: 'Reopen browser' }).className)
    fireEvent.click(cancel)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Done' }).getAttribute('aria-disabled')).toBeNull())
    expect(screen.queryByText(SIGN_IN_WAIT_NOTE)).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('beside records to use, reads "or connect another Google account" with a secondary button', async () => {
    await openWith([mail({ options: [{ group: 'acct', ref: 'g-2', credential: gmailRecord({ id: 'g-2', cloudId: 'g-2', oauthStatus: 'ready' }) }] })])
    expect(within(line()).getByText('or connect another Google account')).toBeTruthy()
    expect(within(line()).getByRole('button', { name: 'Sign in' }).className).not.toContain('bg-[var(--color-accent)]')
  })

  it('reads Reconnect for an owned record whose access expired, and replaces its note', async () => {
    await openWith([mail({ oauth: 'reconnect', notReady: gmailRecord({ oauthStatus: 'reauth_required' }) })])
    expect(within(line()).getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    expect(within(row('mail')).queryByText(/has to be reconnected first/)).toBeNull()
  })

  it('keeps a shared record’s note, since only its owner can reconnect it', async () => {
    await openWith([mail({ notReady: gmailRecord({ relation: 'shared', ownerEmail: 'boss@example.test', oauthStatus: 'reauth_required' }) })])
    expect(within(row('mail')).getByText('Gmail (read-only) fits it, but its Google access has to be reconnected first.')).toBeTruthy()
    expect(within(line()).getByRole('button', { name: 'Sign in' })).toBeTruthy()
  })

  it('after a failure, offers Authorize again with the reason under it, last in the card', async () => {
    flowNow = gflow({ state: 'failed', error: { code: 'timeout', message: 'x' } })
    await openWith([mail()])
    const alert = await within(row('mail')).findByRole('alert')
    expect(alert.textContent).toBe('Google sign-in was not finished in time.')
    expect(row('mail').lastElementChild).toBe(alert)
    expect(within(line()).getByRole('button', { name: 'Sign in' })).toBeTruthy()
  })

  it('shows a refused start under the row, and nothing else moves', async () => {
    authorizeSlot.mockResolvedValueOnce({ ok: false, code: 'account_unavailable', message: 'Sign in to Cinna to authorize it.' })
    await openWith([mail()])
    fireEvent.click(within(line()).getByRole('button', { name: 'Sign in' }))
    expect((await within(row('mail')).findByRole('alert')).textContent).toBe('Sign in to Cinna to authorize it.')
    expect(within(line()).getByRole('button', { name: 'Sign in' })).toBeTruthy()
  })

  it('holds a row’s Authorize while another slot’s sign-in waits', async () => {
    flowNow = gflow({ slot: 'skill:drive' })
    await openWith([mail()])
    const button = await within(line()).findByRole('button', { name: 'Sign in' })
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'))
    expect(button.title).toBe('Finish the other sign-in first.')
    expect(button.className).toContain('opacity-50')
    expect(within(line()).getByText('Finish the other sign-in first.')).toBeTruthy()
    fireEvent.click(button)
    expect(authorizeSlot).not.toHaveBeenCalled()
  })

  it('says to sign in to Cinna, with no button, when the profile has no account', async () => {
    await openWith([mail()], { oauthAccount: false })
    expect(within(line()).getByText('Sign in to Cinna to authorize it.')).toBeTruthy()
    expect(within(line()).queryByRole('button')).toBeNull()
  })

  it('dismisses the slot’s flow once it attached the record, and stays open', async () => {
    flowNow = gflow({ state: 'attached' })
    await openWith([mail({ state: 'connected', oauth: null, attached: { credential: gmailRecord({ oauthStatus: 'ready' }), state: 'ready' } })])
    await waitFor(() => expect(cancelOAuth).toHaveBeenCalledWith(AGENT, 'flow-1'))
    expect(dialog()).toBeTruthy()
    expect(within(row('mail')).getByText('Connected')).toBeTruthy()
    expect(within(row('mail')).queryByTestId('authorize-line')).toBeNull()
  })

  it('authorizes a skill slot by skill:<slot>', async () => {
    setup = { oauthAccount: true, setupNeeded: false, slots: [], skillSlots: [skillSlot({ slot: 'gmail', type: 'gmail_oauth', skills: ['inbox'], oauth: 'authorize' })] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    const skillRow = await screen.findByTestId('finish-setup-skill-slot-gmail')
    expect(within(skillRow).queryByText(/None of your credentials/)).toBeNull()
    fireEvent.click(within(skillRow).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'skill:gmail', null))
  })
})

describe('Finish setup: OAuth application slots', () => {
  const erp = (over: Partial<CredentialSetupSlot> = {}) => slot({ name: 'erp', type: 'oauth2_app', oauth: 'authorize', ...over })
  const odooRecord = (over: Partial<ServiceCredentialDto> = {}) => record({ id: 'o-old', cloudId: 'o-old', name: 'ERP for invoices', type: 'oauth2_app', serviceUri: 'odoo', relation: 'owned', ownerEmail: null, oauthAppName: 'My Company Odoo', ...over })
  const apps = (...names: string[]) => ({ ok: true, value: names.map((name, i) => ({ id: `app-${i + 1}`, name, description: null })) })
  async function openWith(slots: CredentialSetupSlot[]) {
    setup = { oauthAccount: true, setupNeeded: true, skillSlots: [], slots }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-erp')
    await waitFor(() => expect(oauthFlow).toHaveBeenCalled())
  }
  const line = () => within(row('erp')).getByTestId('authorize-line')

  it('reads its sentence with no Authorize while the applications load', async () => {
    oauthApps.mockReturnValue(new Promise(() => {}))
    await openWith([erp()])
    expect(within(line()).getByText('Sign in to connect it.')).toBeTruthy()
    // No button until the list is known: it would vanish from under the pointer if the list were empty.
    expect(within(line()).queryByRole('button')).toBeNull()
  })

  it('says an administrator must register one, with no button, when Cinna has none', async () => {
    await openWith([erp()])
    expect(await within(line()).findByText('No OAuth application is set up on Cinna yet. Ask an administrator to register one.')).toBeTruthy()
    expect(within(line()).queryByRole('button')).toBeNull()
    expect(within(line()).queryByRole('combobox')).toBeNull()
  })

  it('names the one application, and Authorize signs in with it', async () => {
    oauthApps.mockResolvedValue(apps('My Company Odoo'))
    await openWith([erp()])
    expect(await within(line()).findByText('Sign in with My Company Odoo to connect it.')).toBeTruthy()
    expect(within(line()).queryByRole('combobox')).toBeNull()
    fireEvent.click(within(line()).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'erp', 'app-1'))
  })

  it('offers a picker of several applications in the line (the first preselected) and passes the chosen one', async () => {
    oauthApps.mockResolvedValue(apps('My Company Odoo', 'Other ERP'))
    await openWith([erp()])
    const picker = await within(line()).findByRole('combobox', { name: 'OAuth application' }) as HTMLSelectElement
    expect(within(line()).getByText('Sign in with')).toBeTruthy()
    expect(picker.value).toBe('app-1')
    // As tall as the line's button: the picker never grows the row (rule 1).
    expect(line().className).toContain('h-[calc(1.25rem+1.5em+2px)]')
    fireEvent.change(picker, { target: { value: 'app-2' } })
    fireEvent.click(within(line()).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'erp', 'app-2'))
  })

  it('reconnects by the record’s application without asking for the list', async () => {
    await openWith([erp({ oauth: 'reconnect', notReady: odooRecord({ oauthStatus: 'reauth_required' }) })])
    expect(within(line()).getByText('Its My Company Odoo access expired. Sign in again to reconnect it.')).toBeTruthy()
    expect(oauthApps).not.toHaveBeenCalled()
    fireEvent.click(within(line()).getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'erp', null))
  })

  it('names the application of the record Authorize renews, with no list asked for and none needed', async () => {
    await openWith([erp({ renewsApp: 'Own ERP', notReady: odooRecord({ oauthStatus: 'pending_authorization' }) })])
    expect(within(line()).getByText('Sign in with Own ERP to connect it.')).toBeTruthy()
    expect(within(line()).queryByRole('combobox')).toBeNull()
    expect(oauthApps).not.toHaveBeenCalled()
    fireEvent.click(within(line()).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'erp', null))
  })

  it('keeps the note of a record whose application is turned off beside Authorize', async () => {
    oauthApps.mockResolvedValue(apps('Other ERP'))
    await openWith([erp({ notReady: odooRecord({ oauthStatus: 'app_disabled' }) })])
    expect(within(row('erp')).getByText('ERP for invoices fits it, but its OAuth application is turned off on Cinna.')).toBeTruthy()
    expect(await within(line()).findByText('Sign in with Other ERP to connect it.')).toBeTruthy()
  })
})

describe('Finish setup: plugin credential slots', () => {
  const app = (id: string, name: string) => ({ id, name, description: null })
  const erpSlot = (over: Partial<CredentialSetupSkillSlot> = {}) => skillSlot({ slot: 'erp.example.com', type: 'oauth2_app', skills: [], plugins: ['erp-suite'], oauth: 'authorize', ...over })
  const skillRow = () => screen.getByTestId('finish-setup-skill-slot-erp.example.com')
  async function openWith(skillSlots: CredentialSetupSkillSlot[]) {
    setup = { oauthAccount: true, setupNeeded: true, slots: [], skillSlots }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-skill-slot-erp.example.com')
    await waitFor(() => expect(oauthFlow).toHaveBeenCalled())
  }
  const line = () => within(skillRow()).getByTestId('authorize-line')

  it('names the skills and plugins that need a slot', () => {
    expect(neededBy({ skills: ['a'], plugins: [], type: 'api_token' })).toBe('Needed by skill a · api_token')
    expect(neededBy({ skills: [], plugins: ['erp-suite'], type: 'oauth2_app' })).toBe('Needed by plugin erp-suite · oauth2_app')
    expect(neededBy({ skills: ['a'], plugins: ['erp-suite'], type: 'oauth2_app' })).toBe('Needed by skill a and plugin erp-suite · oauth2_app')
    expect(neededBy({ skills: ['a', 'b'], plugins: ['x', 'y'], type: 'api_token' })).toBe('Needed by skills a, b and plugins x, y · api_token')
    expect(neededBy({ skills: ['a'], plugins: ['x'], type: 'api_token' }, true)).toBe('Needed by this agent, skill a and plugin x · api_token')
  })

  it('heads the list Skills and plugins, and offers only the applications Core matched to the slot, in its order', async () => {
    oauthApps.mockResolvedValue({ ok: true, value: [app('app-1', 'Unrelated'), app('app-2', 'Company ERP'), app('app-3', 'Other ERP')] })
    slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: true, apps: [app('app-3', 'Other ERP'), app('app-2', 'Company ERP')] } })
    await openWith([erpSlot()])
    expect(within(dialog()).getByText('Skills and plugins')).toBeTruthy()
    expect(dialog().textContent).toContain('it fails when it needs it.')
    expect(dialog().textContent).not.toContain('the skill fails')
    expect(within(skillRow()).getByText('Needed by plugin erp-suite · oauth2_app')).toBeTruthy()
    const picker = await within(line()).findByRole('combobox', { name: 'OAuth application' }) as HTMLSelectElement
    expect([...picker.options].map((option) => option.textContent)).toEqual(['Other ERP', 'Company ERP'])
    expect(picker.value).toBe('app-3')
    expect(slotOAuthApps).toHaveBeenCalledWith(AGENT, 'skill:erp.example.com')
    // The account's list is for agent slots only.
    expect(oauthApps).not.toHaveBeenCalled()
    fireEvent.click(within(line()).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'skill:erp.example.com', 'app-3'))
  })

  it('names the one matched application and signs in with it', async () => {
    slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: true, apps: [app('app-2', 'Company ERP')] } })
    await openWith([erpSlot()])
    expect(await within(line()).findByText('Sign in with Company ERP to connect it.')).toBeTruthy()
    fireEvent.click(within(line()).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, 'skill:erp.example.com', 'app-2'))
  })

  it('says only an admin can help when Core matched none, with no Authorize', async () => {
    slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: true, apps: [] } })
    await openWith([erpSlot()])
    expect(await within(line()).findByText('No OAuth application on this Cinna server serves it. Ask an admin.')).toBeTruthy()
    expect(within(line()).queryByRole('button')).toBeNull()
  })

  it('keeps today’s sentence when Core cannot match and the account has none', async () => {
    await openWith([erpSlot()])
    expect(await within(line()).findByText('No OAuth application is set up on Cinna yet. Ask an administrator to register one.')).toBeTruthy()
  })

  it('shows main’s refusal under the slot when no application serves it after all', async () => {
    slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: false, apps: [app('app-1', 'Only app')] } })
    authorizeSlot.mockResolvedValueOnce({ ok: false, code: 'no_matching_oauth_app', message: 'No OAuth application on this Cinna server serves erp.example.com. Ask an administrator.' })
    await openWith([erpSlot()])
    fireEvent.click(await within(line()).findByRole('button', { name: 'Sign in' }))
    expect(await within(skillRow()).findByRole('alert')).toHaveProperty('textContent', 'No OAuth application on this Cinna server serves erp.example.com. Ask an administrator.')
  })
})

describe('Finish setup: a slot the agent and a plugin both declare', () => {
  const URI = 'https://do.example.com'
  const app = (id: string, name: string) => ({ id, name, description: null })
  const own = (over: Partial<CredentialSetupSlot> = {}) => slot({ name: 'company-account', type: 'oauth2_app', oauth: 'authorize', skillSlot: URI, ...over })
  const theirs = (over: Partial<CredentialSetupSkillSlot> = {}) => skillSlot({ slot: URI, type: 'oauth2_app', skills: [], plugins: ['erp-suite'], oauth: 'authorize', ...over })
  async function openWith(slots: CredentialSetupSlot[], skillSlots: CredentialSetupSkillSlot[]) {
    setup = { oauthAccount: true, setupNeeded: true, slots, skillSlots }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('finish-setup-slot-company-account')
    await waitFor(() => expect(oauthFlow).toHaveBeenCalled())
  }

  it('is one row naming both, with one Sign in that offers only the matched application', async () => {
    oauthApps.mockResolvedValue({ ok: true, value: [app('app-1', 'Unrelated'), app('app-2', 'Company ERP')] })
    slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: true, apps: [app('app-2', 'Company ERP')] } })
    await openWith([own()], [theirs()])
    expect(screen.queryByTestId(`finish-setup-skill-slot-${URI}`)).toBeNull()
    expect(within(dialog()).queryByText('Skills and plugins')).toBeNull()
    expect(within(row('company-account')).getByText('Needed by this agent and plugin erp-suite · oauth2_app')).toBeTruthy()
    expect(await within(row('company-account')).findByText('Sign in with Company ERP to connect it.')).toBeTruthy()
    expect(oauthApps).not.toHaveBeenCalled()
    expect(within(dialog()).getAllByRole('button', { name: 'Sign in' })).toHaveLength(1)
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(authorizeSlot).toHaveBeenCalledWith(AGENT, `skill:${URI}`, 'app-2'))
  })

  it('says only an admin can help when no application serves it', async () => {
    oauthApps.mockResolvedValue({ ok: true, value: [app('app-1', 'Unrelated')] })
    slotOAuthApps.mockResolvedValue({ ok: true, value: { matched: true, apps: [] } })
    await openWith([own()], [theirs()])
    expect(await within(row('company-account')).findByText('No OAuth application on this Cinna server serves it. Ask an admin.')).toBeTruthy()
    expect(within(dialog()).queryByRole('button', { name: 'Sign in' })).toBeNull()
  })

  it('shows a sign-in the chat’s card started for the plugin’s slot as its own, with Cancel', async () => {
    flowNow = gflow({ slot: `skill:${URI}`, type: 'oauth2_app', provider: 'Company ERP' })
    await openWith([own()], [theirs()])
    expect(await within(row('company-account')).findByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('keeps Cancel for a sign-in started under the plugin’s key after the plugin is removed', async () => {
    flowNow = gflow({ slot: `skill:${URI}`, type: 'oauth2_app' })
    await openWith([own({ skillSlot: undefined, serviceUri: URI })], [])
    fireEvent.click(await within(row('company-account')).findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(cancelOAuth).toHaveBeenCalledWith(AGENT, 'flow-1'))
  })

  it('keeps Cancel for a sign-in started under the agent’s key once a plugin declares the slot too', async () => {
    flowNow = gflow({ slot: 'company-account', type: 'oauth2_app' })
    await openWith([own({ serviceUri: URI })], [theirs()])
    expect(await within(row('company-account')).findByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('reads Connected automatically, once, when it was attached for the plugin', async () => {
    const attached = { credential: record({ name: 'My account', type: 'oauth2_app', serviceUri: URI }), state: 'ready' as const }
    useFinishSetupStore.setState({ autoAttached: { [AGENT]: [`skill:${URI}`] } })
    await openWith([own({ state: 'connected', oauth: null, attached })], [theirs({ state: 'connected', oauth: null, attached })])
    expect(within(dialog()).getAllByText('Connected automatically')).toHaveLength(1)
  })

  it('reads Missing, not Optional, while the plugin needs it', async () => {
    await openWith([own({ optional: true })], [theirs()])
    expect(within(row('company-account')).getByText('Missing')).toBeTruthy()
  })

  it('stays two rows while credentials/.env fills only the agent’s: a plugin does not read it', async () => {
    await openWith([own({ type: 'api_token', state: 'env', oauth: null })], [theirs({ type: 'api_token', oauth: null })])
    expect(within(row('company-account')).getByText('Set on this computer')).toBeTruthy()
    expect(within(screen.getByTestId(`finish-setup-skill-slot-${URI}`)).getByText('Missing')).toBeTruthy()
  })
})

describe('notReadyNote', () => {
  const base = { id: 'x', origin: 'cloud' as const, cloudId: 'x', name: 'ERP', type: 'api_token', serviceUri: 'erp', notes: null, status: 'complete', isPlaceholder: false,
    relation: 'owned' as const, ownerEmail: null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null }
  it('says why a fitting record is not offered, by its cause, and nothing without one', () => {
    expect(notReadyNote(null)).toBeNull()
    expect(notReadyNote({ ...base, isPlaceholder: true })).toBe('ERP fits it, but some of its values are missing. Fill them in on Cinna.')
    expect(notReadyNote({ ...base, keyBlocked: 'insecure_base_url' } as never)).toBe('ERP fits it, but this computer refused its address as unsafe.')
    expect(notReadyNote({ ...base, oauthStatus: 'pending_authorization' } as never)).toBe('ERP fits it, but its Google access has to be reconnected first.')
  })
})

describe('a slot an unavailable account holds', () => {
  const alice = { key: 'k-alice', userId: 'account-a', name: 'Alice Smith', email: 'alice@corp.com', host: 'core.corp', reason: 'signed_out' as const, current: false, credentials: 1, aiCredential: false }
  const heldSlot = () => slot({ name: 'acme', state: 'account_unavailable', account: alice, envPrefix: 'ACME_', expectedKeys: ['ACME_TOKEN'],
    options: [{ group: 'acct-b', ref: 'acme-b', credential: record({ name: 'Acme (mine)' }) }] })
  const toggle = () => within(row('acme')).getByRole('button', { name: /Use another credential instead|Keep the account’s credential/ })

  it('says why as its status, names the account in the app’s form with its Switch, and offers another credential only when asked', async () => {
    login.mockClear()
    setup = { ...setup, slots: [heldSlot()] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    const held = await within(await screen.findByTestId('finish-setup-slot-acme')).findByTestId('held-account-line')
    // Only the reason, in the warning tone: the line below names the account.
    const status = within(row('acme')).getByText('Signed out')
    expect(status.closest('span[title]')!.className).toContain('--color-severity-warning-text')
    // The account as the app names one: "Name <email> host", the host a link.
    expect(await within(held).findByRole('link', { name: 'core.corp' })).toBeTruthy()
    expect(held.textContent).toMatch(/^From ?Alice Smith <alice@corp\.com> core\.corp/)
    // At 540 px the email gives way first: the name and the host stay.
    const email = held.querySelector('[data-part="email"]')!
    expect(email.className).toMatch(/(^| )truncate( |$)/)
    expect(email.className).toContain('shrink-[1000]')
    expect(within(held).getByRole('link', { name: 'core.corp' }).className).toContain('shrink-0')
    // Collapsed: nothing that would attach a duplicate.
    expect(within(row('acme')).queryByText('Use this')).toBeNull()
    expect(within(row('acme')).queryByLabelText('ACME_TOKEN')).toBeNull()
    fireEvent.click(toggle())
    expect(within(row('acme')).getByTitle('Use Acme (mine)')).toBeTruthy()
    expect(within(row('acme')).getByLabelText('ACME_TOKEN')).toBeTruthy()
    // The account line stays first in the card.
    expect(row('acme').querySelector('[data-testid="held-account-line"]')!.compareDocumentPosition(within(row('acme')).getByTitle('Use Acme (mine)')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Switch goes through the shared profile switch, by first name; its refusal replaces the held line, not the footer.
    await waitFor(() => expect(listUsers).toHaveBeenCalled())
    fireEvent.click(within(row('acme')).getByRole('button', { name: 'Switch to Alice' }))
    await waitFor(() => expect(login).toHaveBeenCalledWith({ userId: 'account-a' }))
    const alert = await within(held).findByRole('alert')
    // Short, so the cause shows at 800 px; the whole sentence is the title.
    expect(alert.textContent).toBe('Switch failed: The profile could not be opened here.')
    expect(alert.getAttribute('title')).toBe('Couldn’t switch to Alice Smith <alice@corp.com> core.corp: The profile could not be opened here.')
    expect(dialog().querySelectorAll('[role="alert"]')).toHaveLength(1)
  })

  it('reads "Use another credential instead" as a link, not a hint', async () => {
    setup = { ...setup, slots: [heldSlot()] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('held-account-line')
    expect(toggle().className).toContain('text-[var(--color-accent)]')
    expect(toggle().className).toMatch(/(^| )underline( |$)/)
    expect(toggle().className).not.toContain('text-[var(--color-text-muted)]')
  })

  it('drops what was typed under it when it is folded away: Done saves nothing hidden, and Escape closes', async () => {
    setup = { ...setup, slots: [heldSlot()] }
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('held-account-line')
    fireEvent.click(toggle())
    fireEvent.change(field('acme', 'ACME_TOKEN'), { target: { value: 'secret' } })
    fireEvent.click(toggle())
    // Opened again: the field starts empty.
    fireEvent.click(toggle())
    expect(field('acme', 'ACME_TOKEN').value).toBe('')
    fireEvent.click(toggle())
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByText('open'))
    await screen.findByTestId('held-account-line')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(setEnvValues).not.toHaveBeenCalled()
  })

  it('never saves, nor holds Escape for, a draft of a slot that turned held while it was typed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(createElement(QueryClientProvider, { client }, createElement(Harness, {})))
    /** Type into the slot while it is missing, then main says an account it cannot reach holds it. */
    const typeThenHold = async () => {
      setup = { ...setup, slots: [slot({ name: 'acme', envPrefix: 'ACME_', expectedKeys: ['ACME_TOKEN'] })] }
      await act(() => client.invalidateQueries({ queryKey: ['service-credentials', 'setup', AGENT] }))
      fireEvent.click(screen.getByText('open'))
      fireEvent.change(await within(await screen.findByTestId('finish-setup-slot-acme')).findByLabelText('ACME_TOKEN'), { target: { value: 'secret' } })
      setup = { ...setup, slots: [heldSlot()] }
      await act(() => client.invalidateQueries({ queryKey: ['service-credentials', 'setup', AGENT] }))
      await within(row('acme')).findByTestId('held-account-line')
      expect(within(row('acme')).queryByLabelText('ACME_TOKEN')).toBeNull()
    }
    await typeThenHold()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(setEnvValues).not.toHaveBeenCalled()
    await typeThenHold()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('a locked agent (Credentials Lock rounds 2 and 3)', () => {
  const api = window.api as unknown as Record<string, unknown>
  let lockEnabled = true
  const VENDOR_ROW = {
    ref: 'rec-1', source: 'local', kind: 'value', slot: 'vendor', name: 'vendor', type: 'api_token', serviceUri: null, protectedAt: Date.now() - 60_000,
    fields: ['api_token', 'api_token_type', 'api_token_template'], secretFields: ['api_token']
  }
  const CERT_ROW = {
    ref: 'rec-f', source: 'local', kind: 'file', slot: 'cert', name: 'cert', type: 'file', serviceUri: null, protectedAt: Date.now() - 60_000,
    fields: ['filename', 'content_base64', 'mime_type'], secretFields: ['content_base64'],
    file: { filename: 'cert.pem', size: 10, sha256: 'ab'.repeat(32), mimeType: null, text: false }
  }
  let protectedRows: unknown[] = [VENDOR_ROW]
  const lock = () => api.credentialsLock as Record<string, ReturnType<typeof vi.fn>>
  beforeEach(() => {
    lockEnabled = true
    protectedRows = [VENDOR_ROW]
    api.credentialsLock = {
      status: vi.fn(async () => ({ enabled: lockEnabled, lockAfterMs: 300_000, state: 'locked', until: null, method: 'system', pending: null,
        helperOutdated: false, outside: [], protectedNotice: null, sealing: 'unavailable', sealingNew: false })),
      listProtected: vi.fn(async () => ({ ok: true, rows: protectedRows })),
      replace: vi.fn(async () => ({ ok: true })),
      replaceFile: vi.fn(async () => ({ ok: false, code: 'cancelled' })),
      reveal: vi.fn(async () => ({ ok: true, kind: 'values', values: { api_token: 'sk-shown' } })),
      saveCopy: vi.fn(async () => ({ ok: true })),
      remove: vi.fn(async () => ({ ok: true })),
      onChanged: () => () => {}
    }
    useFinishSetupStore.setState({ editing: {} })
    setup = {
      oauthAccount: true, setupNeeded: false, skillSlots: [],
      slots: [slot({ name: 'vendor', envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_API_TOKEN'], state: 'connected',
        attached: { credential: record({ id: 'rec-1', origin: 'local', cloudId: null, name: 'vendor', relation: 'owned' }), state: 'ready' } })]
    }
  })
  afterEach(() => { delete api.credentialsLock })

  function EditHarness({ focus }: { focus?: string }): React.JSX.Element {
    const finish = useFinishSetup(AGENT, 'Acme Reporter')
    return createElement('div', null,
      createElement('button', { onClick: () => finish.open() }, 'open'),
      createElement('button', { onClick: () => finish.open({ mode: 'edit', focus }) }, 'edit'),
      finish.dialog)
  }
  function renderEdit(focus?: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(createElement(QueryClientProvider, { client }, createElement(EditHarness, { focus })))
  }
  const protectedRow = (name: string) => row(name).querySelector('[data-protected-values]') as HTMLElement

  it('a slot its local record fills reads Protected, and that record is the lock’s row: Replace…, Reveal, Remove, with no second Protected badge, in both modes', async () => {
    for (const mode of ['open', 'edit']) {
      const view = renderEdit()
      fireEvent.click(screen.getByText(mode))
      expect(await within(await screen.findByTestId('finish-setup-slot-vendor')).findByText('Protected', { selector: 'span.truncate' })).toBeTruthy()
      await waitFor(() => expect(protectedRow('vendor')).toBeTruthy())
      // The slot's header already says Protected: the row inside it does not repeat it.
      expect(protectedRow('vendor').querySelector('[data-protected-badge]')).toBeNull()
      expect(within(row('vendor')).getAllByText('Protected')).toHaveLength(1)
      expect(within(row('vendor')).getByRole('button', { name: 'Reveal vendor' })).toBeTruthy()
      expect(within(row('vendor')).getByRole('button', { name: 'Remove vendor' })).toBeTruthy()
      // No .env names to re-enter: Replace… is the record's write-only form.
      expect(within(row('vendor')).queryByLabelText('VENDOR_API_TOKEN')).toBeNull()
      expect(within(row('vendor')).queryByRole('button', { name: 'Replace' })).toBeNull()
      view.unmount()
    }
  })

  const otherBuildSlot = (sealedBy: 'dev' | null) => slot({ name: 'vendor', envPrefix: 'VENDOR_', expectedKeys: ['VENDOR_API_TOKEN'], state: 'other_build',
    attached: { credential: record({ id: 'rec-1', origin: 'local', cloudId: null, name: 'vendor', relation: 'owned' }), state: 'sealed_other_build', sealedBy },
    options: [{ group: 'local', ref: 'other-1', credential: record({ id: 'other-1', origin: 'local', cloudId: null, name: 'Vendor (spare)', relation: 'owned' }) }] })
  const toggle = () => within(row('vendor')).getByRole('button', { name: /Use another credential instead|Keep this credential/ })

  it('locked: a slot whose record another build sealed says Enter again, names the build once, and Enter again… opens the record’s Replace… form', async () => {
    setup = { ...setup, slots: [otherBuildSlot('dev')] }
    renderEdit('vendor')
    fireEvent.click(screen.getByText('edit'))
    const slotRow = await screen.findByTestId('finish-setup-slot-vendor')
    expect(within(slotRow).getByText('Enter again', { selector: 'span.truncate' })).toBeTruthy()
    expect(within(slotRow).queryByText('Missing')).toBeNull()
    expect(within(slotRow).queryByText('Protected', { selector: 'span.truncate' })).toBeNull()
    // Said once, by the record's own row: no sentence under the slot's name repeats it.
    expect(within(slotRow).queryByText(/enter it again to use it here/)).toBeNull()
    await waitFor(() => expect(protectedRow('vendor')).toBeTruthy())
    expect(within(slotRow).getAllByRole('img', { name: 'Sealed by a development build — can’t be opened here' })).toHaveLength(1)
    // What would replace it waits behind the disclosure: nothing to Use, no .env name.
    expect(within(slotRow).queryByText('Use this')).toBeNull()
    expect(within(slotRow).queryByLabelText('VENDOR_API_TOKEN')).toBeNull()
    const enter = within(slotRow).getByRole('button', { name: 'Enter vendor again' })
    expect(enter.textContent).toBe('Enter again…')
    fireEvent.click(enter)
    const form = await within(slotRow).findByRole('form', { name: 'Replace vendor' })
    fireEvent.change(within(form).getByLabelText('API token'), { target: { value: 'sk-again' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lock().replace).toHaveBeenCalledWith(AGENT, 'rec-1', { api_token: 'sk-again' }))
    expect(setEnvValues).not.toHaveBeenCalled()
  })

  it('locked: the disclosure opens the alternatives one line below, and typed names still go into the lock', async () => {
    setup = { ...setup, slots: [otherBuildSlot('dev')] }
    renderEdit('vendor')
    fireEvent.click(screen.getByText('edit'))
    await waitFor(() => expect(protectedRow('vendor')).toBeTruthy())
    expect(toggle().parentElement!.className).toContain('h-5')
    fireEvent.click(toggle())
    expect(toggle().textContent).toBe('Keep this credential')
    expect(within(row('vendor')).getByTitle('Use Vendor (spare)')).toBeTruthy()
    fireEvent.change(field('vendor', 'VENDOR_API_TOKEN'), { target: { value: 'sk-typed' } })
    fireEvent.click(within(row('vendor')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(setEnvValues).toHaveBeenCalledWith(AGENT, { VENDOR_API_TOKEN: 'sk-typed' }))
  })

  it('unlocked: Enter again… opens the record’s Settings form under its row, which guards Escape and saves the record itself', async () => {
    lockEnabled = false
    const save = vi.fn(async () => ({ ok: true, value: record({ id: 'rec-1', origin: 'local' }) }))
    const credentials = (window.api as unknown as { serviceCredentials: Record<string, unknown> }).serviceCredentials
    credentials.save = save
    try {
      setup = { ...setup, slots: [otherBuildSlot(null)],
        skillSlots: [skillSlot({ slot: 'erp-api', state: 'other_build', attached: { credential: record({ id: 'rec-s', origin: 'local', cloudId: null, name: 'ERP', relation: 'owned' }), state: 'sealed_other_build', sealedBy: null } })] }
      renderEdit()
      fireEvent.click(screen.getByText('open'))
      const slotRow = await screen.findByTestId('finish-setup-slot-vendor')
      expect(within(slotRow).getByText('Enter again', { selector: 'span.truncate' })).toBeTruthy()
      expect(within(slotRow).getByRole('img', { name: 'Sealed by another build — can’t be opened here' })).toBeTruthy()
      // .env never fills a slot an attachment decides: its names wait behind the disclosure, with the offers.
      expect(within(slotRow).queryByLabelText('VENDOR_API_TOKEN')).toBeNull()
      expect(within(slotRow).queryByText('Use this')).toBeNull()
      fireEvent.click(within(slotRow).getByRole('button', { name: 'Enter vendor again' }))
      const name = await within(slotRow).findByLabelText('Name') as HTMLInputElement
      expect(name.value).toBe('vendor')
      // A form holding input: Escape closes nothing.
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.getByRole('dialog', { name: 'Finish setting up Acme Reporter' })).toBeTruthy()
      // Another build's values cannot be kept: the fields are open, with no "Replace stored values" box.
      expect(within(slotRow).queryByLabelText('Replace stored values')).toBeNull()
      fireEvent.change(within(slotRow).getByLabelText('API token'), { target: { value: 'sk-again' } })
      fireEvent.click(within(slotRow).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'rec-1', name: 'vendor', type: 'api_token', values: expect.objectContaining({ api_token: 'sk-again' }) })))
      expect(setEnvValues).not.toHaveBeenCalled()
      // The skill slot the same way: Enter again, never Missing, with its own Enter again….
      const skill = screen.getByTestId('finish-setup-skill-slot-erp-api')
      expect(within(skill).getByText('Enter again', { selector: 'span.truncate' })).toBeTruthy()
      expect(within(skill).queryByText('Missing')).toBeNull()
      expect(within(skill).getByRole('button', { name: 'Enter ERP again' })).toBeTruthy()
    } finally { delete credentials.save }
  })

  it('Replace… writes the record through the lock, never setEnvValues; Reveal shows the values once confirmed', async () => {
    renderEdit()
    fireEvent.click(screen.getByText('open'))
    await waitFor(() => expect(protectedRow('vendor')).toBeTruthy())
    fireEvent.click(within(protectedRow('vendor')).getByRole('button', { expanded: false }))
    const form = await within(row('vendor')).findByRole('form', { name: 'Replace vendor' })
    fireEvent.change(within(form).getByLabelText('API token'), { target: { value: 'sk-new' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lock().replace).toHaveBeenCalledWith(AGENT, 'rec-1', { api_token: 'sk-new' }))
    expect(setEnvValues).not.toHaveBeenCalled()
    // Saved: the row closes its form itself.
    await waitFor(() => expect(protectedRow('vendor').querySelector('button[aria-expanded="false"]')).toBeTruthy())
    fireEvent.click(within(row('vendor')).getByRole('button', { name: 'Reveal vendor' }))
    expect(await within(row('vendor')).findByText('sk-shown')).toBeTruthy()
    expect(lock().reveal).toHaveBeenCalledWith(AGENT, 'rec-1')
  })

  it('Remove confirms in the row, naming the agent, then removes', async () => {
    renderEdit()
    fireEvent.click(screen.getByText('edit'))
    await waitFor(() => expect(protectedRow('vendor')).toBeTruthy())
    fireEvent.click(within(row('vendor')).getByRole('button', { name: 'Remove vendor' }))
    const confirm = await within(row('vendor')).findByRole('group', { name: 'Remove vendor' })
    expect(confirm.textContent).toContain('It is detached from Acme Reporter')
    expect(lock().remove).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(lock().remove).toHaveBeenCalledWith(AGENT, 'rec-1'))
  })

  it('a protected Secret file: Replace… opens main’s picker, Reveal and Save a copy…', async () => {
    protectedRows = [CERT_ROW]
    lock().reveal.mockImplementation(async () => ({ ok: true, kind: 'binary', filename: 'cert.pem', size: 10, sha256: 'ab'.repeat(32) }))
    setup = { ...setup, slots: [slot({ name: 'cert', type: 'file', envPrefix: null, expectedKeys: [], state: 'connected',
      attached: { credential: record({ id: 'rec-f', origin: 'local', cloudId: null, name: 'cert', type: 'file', relation: 'owned' }), state: 'ready' } })] }
    renderEdit()
    fireEvent.click(screen.getByText('open'))
    await waitFor(() => expect(protectedRow('cert')).toBeTruthy())
    fireEvent.click(within(protectedRow('cert')).getByRole('button', { expanded: false }))
    const panel = await within(row('cert')).findByRole('group', { name: 'Replace cert.pem' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Replace…' }))
    await waitFor(() => expect(lock().replaceFile).toHaveBeenCalledWith(AGENT, 'rec-f'))
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await within(row('cert')).findByRole('button', { name: 'Reveal cert.pem' }))
    fireEvent.click(await within(row('cert')).findByRole('button', { name: 'Save a copy…' }))
    await waitFor(() => expect(lock().saveCopy).toHaveBeenCalledWith(AGENT, 'rec-f'))
    expect(setEnvValues).not.toHaveBeenCalled()
  })

  it('until the lock’s row is read, the plain row stands in, with no actions', async () => {
    lock().listProtected.mockImplementation(() => new Promise(() => {}))
    renderEdit()
    fireEvent.click(screen.getByText('open'))
    await waitFor(() => expect(within(row('vendor')).getAllByText('vendor')).toHaveLength(2))
    expect(protectedRow('vendor')).toBeNull()
    expect(within(row('vendor')).queryAllByRole('button')).toHaveLength(0)
  })

  it('Escape and the backdrop close nothing while a row’s Replace… form or Remove confirm is open', async () => {
    renderEdit()
    fireEvent.click(screen.getByText('open'))
    await waitFor(() => expect(protectedRow('vendor')).toBeTruthy())
    fireEvent.click(within(protectedRow('vendor')).getByRole('button', { expanded: false }))
    await within(row('vendor')).findByRole('form', { name: 'Replace vendor' })
    fireEvent.mouseDown(document.body)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(dialog()).toBeTruthy()
    fireEvent.click(within(row('vendor')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(protectedRow('vendor').querySelector('button[aria-expanded="false"]')).toBeTruthy())
    // The confirm holds it too, and its own Escape cancels only the confirm.
    fireEvent.click(within(row('vendor')).getByRole('button', { name: 'Remove vendor' }))
    const confirm = await within(row('vendor')).findByRole('group', { name: 'Remove vendor' })
    fireEvent.mouseDown(document.body)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(dialog()).toBeTruthy()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('edit mode: titled Edit credentials, says where the values are, Done alone and focused; Done and Escape close', async () => {
    renderEdit()
    fireEvent.click(screen.getByText('edit'))
    const edit = await screen.findByRole('dialog', { name: 'Edit credentials' })
    expect(edit.firstElementChild?.textContent).toBe('Edit credentials')
    expect(edit.textContent).toContain('Credentials Lock keeps these values in Cinna, never in files.')
    // Every save has already landed: the footer is Done alone, with no Finish later, Close or Cancel.
    expect(within(edit).queryByRole('button', { name: 'Finish later' })).toBeNull()
    expect(within(edit).queryByRole('button', { name: 'Close' })).toBeNull()
    expect(within(edit).queryByRole('button', { name: 'Cancel' })).toBeNull()
    const done = within(edit).getByRole('button', { name: 'Done' })
    await waitFor(() => expect(document.activeElement).toBe(done))
    fireEvent.click(done)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByText('edit'))
    await screen.findByRole('dialog', { name: 'Edit credentials' })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // Opened plainly afterwards, it is Finish setup again.
    fireEvent.click(screen.getByText('open'))
    expect(await screen.findByRole('dialog', { name: 'Finish setting up Acme Reporter' })).toBeTruthy()
  })

  it('edit mode focuses the slot it was opened for: a protected one on its row’s header, another on its first field', async () => {
    const scroll = vi.fn()
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: unknown }
    const before = proto.scrollIntoView
    proto.scrollIntoView = scroll
    try {
      setup = { ...setup, slots: [...setup.slots, slot({ name: 'weather', envPrefix: 'WEATHER_', expectedKeys: ['WEATHER_API_KEY'] })] }
      const view = renderEdit('vendor')
      fireEvent.click(screen.getByText('edit'))
      await waitFor(() => expect(document.activeElement).toBe(protectedRow('vendor')?.querySelector('button[aria-expanded]')))
      expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
      view.unmount()
      renderEdit('weather')
      fireEvent.click(screen.getByText('edit'))
      await waitFor(() => expect(document.activeElement).toBe(field('weather', 'WEATHER_API_KEY')))
    } finally { proto.scrollIntoView = before }
  })

  it('the page answers an Edit credentials request from the store, in edit mode, and takes it', async () => {
    renderEdit()
    act(() => { useFinishSetupStore.getState().requestEdit(AGENT, 'vendor') })
    expect(await screen.findByRole('dialog', { name: 'Edit credentials' })).toBeTruthy()
    expect(useFinishSetupStore.getState().editing[AGENT]).toBeUndefined()
  })

  it('a slot with no fields offers its records but no Open credentials/.env while locked; the sentence stays', async () => {
    setup = { ...setup, slots: [slot({ name: 'vendor', envPrefix: 'VENDOR_', options: [{ group: 'g', ref: 'v1', credential: record({ id: 'v1', cloudId: 'v1', name: 'Vendor key' }) }] })] }
    renderEdit()
    fireEvent.click(screen.getByText('edit'))
    const vendor = await screen.findByTestId('finish-setup-slot-vendor')
    await waitFor(() => expect(lock().status).toHaveBeenCalled())
    await waitFor(() => expect(within(vendor).queryByRole('button', { name: 'Open credentials/.env' })).toBeNull())
    expect(vendor.textContent).toContain('names in credentials/.env')
    expect(within(vendor).getByRole('button', { name: 'Use this' })).toBeTruthy()
    expect(openCredentials).not.toHaveBeenCalled()
  })

  it('with the lock off the same slot reads Connected, with no lock row and no lock read', async () => {
    lockEnabled = false
    renderHarness()
    fireEvent.click(screen.getByText('open'))
    expect(await within(await screen.findByTestId('finish-setup-slot-vendor')).findByText('Connected')).toBeTruthy()
    expect(protectedRow('vendor')).toBeNull()
    expect(within(row('vendor')).queryByRole('button', { name: /Reveal|Remove|Replace/ })).toBeNull()
    expect(lock().listProtected).not.toHaveBeenCalled()
  })
})
