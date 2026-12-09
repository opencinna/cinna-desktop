import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiTokenShape, ServiceCredentialDto } from '../../../../shared/serviceCredentials'
import { shouldOpenAdvanced } from './ApiTokenCredentialFields'
import { LocalCredentialForm, WriteOnlyCredentialFields, writeOnlyCredentialValues } from './LocalCredentialForm'

/**
 * The `api_token` form (contract 1.39.0, C7 + UI-D1): the declared fields under the token, and
 * Advanced parameters — closed by default, opened on mount only when the record uses them, and
 * by a failed save — with the auth scheme, its input and the free-form parameters.
 */

const save = vi.fn()
const onClose = vi.fn()

const record = (apiToken?: ApiTokenShape): ServiceCredentialDto => ({
  id: 'rec-1', origin: 'local', cloudId: null, name: 'Vendor API', type: 'api_token',
  serviceUri: 'vendor.example', notes: null, status: 'complete', isPlaceholder: false, relation: 'owned',
  ownerEmail: null, localUseAllowed: true, revision: null, hasValues: true, expiresAt: null, keyStatus: null, agentApi: null,
  keyBlocked: null, oauthStatus: null, grantedUserEmail: null, oauthAppName: null, grantedUserName: null, ...(apiToken ? { apiToken } : {})
})
const EMAIL = { key: 'email', label: 'Account email', required: true, secret: false, description: 'The address you sign in with.', placeholder: 'you@example.com' }
const PIN = { key: 'pin', label: 'PIN', required: false, secret: true }

beforeEach(() => {
  vi.clearAllMocks()
  save.mockResolvedValue({ ok: true, value: record() })
  window.api = { serviceCredentials: { save } } as unknown as typeof window.api
})

const advanced = () => screen.getByRole('button', { name: 'Advanced parameters' })
const keyInputs = () => screen.queryAllByRole('textbox', { name: 'Parameter key' }) as HTMLInputElement[]

function edit(apiToken?: ApiTokenShape) {
  render(<LocalCredentialForm type="api_token" record={record(apiToken)} onClose={onClose} framed={false} mustReplace />)
}

describe('Advanced parameters', () => {
  it('is closed on a new API token: the token on the main form, the scheme behind the disclosure', () => {
    render(<LocalCredentialForm type="api_token" onClose={onClose} />)
    expect((screen.getByLabelText('API token') as HTMLInputElement).type).toBe('password')
    expect(advanced().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByLabelText('Auth scheme')).toBeNull()
    fireEvent.click(advanced())
    expect(advanced().getAttribute('aria-expanded')).toBe('true')
    expect((screen.getByLabelText('Auth scheme') as HTMLSelectElement).value).toBe('bearer')
    expect(screen.queryByText('No extra parameters.')).toBeNull()
  })

  it.each<[string, ApiTokenShape | undefined, boolean]>([
    ['a record written before parameters', undefined, false],
    ['a bearer record with nothing extra', { scheme: 'bearer', declaredFields: [], params: [] }, false],
    ['a non-bearer scheme with no declared fields', { scheme: 'basic', declaredFields: [], params: [] }, true],
    ['a slot-preset scheme with its declared fields', { scheme: 'basic', declaredFields: [EMAIL], params: [{ key: 'email', secret: false }] }, false],
    ['a parameter that is not declared', { scheme: 'bearer', declaredFields: [EMAIL], params: [{ key: 'email', secret: false }, { key: 'region', secret: false }] }, true]
  ])('opens on mount per UI-D1: %s', (_name, shape, open) => {
    expect(shouldOpenAdvanced(shape)).toBe(open)
    edit(shape)
    expect(advanced().getAttribute('aria-expanded')).toBe(String(open))
  })

  it('lays out declared fields under the token, never again as free-form rows; stored keys come back with empty values', () => {
    edit({ scheme: 'basic', declaredFields: [EMAIL, PIN], params: [{ key: 'email', secret: false }, { key: 'pin', secret: true }, { key: 'region', secret: false }, { key: 'sig', secret: true }] })
    const email = screen.getByRole('textbox', { name: /Account email/ }) as HTMLInputElement
    expect(email.type).toBe('text')
    expect(email.placeholder).toBe('you@example.com')
    expect(email.value).toBe('')
    expect(screen.getByText('The address you sign in with.')).toBeTruthy()
    expect((document.getElementById(screen.getByText('PIN').closest('label')!.htmlFor) as HTMLInputElement).type).toBe('password')
    // The scheme the record uses, and only the undeclared keys as rows, values empty, secret kept.
    expect(advanced().getAttribute('aria-expanded')).toBe('true')
    expect((screen.getByLabelText('Auth scheme') as HTMLSelectElement).value).toBe('basic')
    expect(keyInputs().map(input => input.value)).toEqual(['region', 'sig'])
    expect((screen.getByLabelText('Value of region') as HTMLInputElement).type).toBe('text')
    const sig = screen.getByLabelText('Value of sig') as HTMLInputElement
    expect(sig.type).toBe('password')
    expect(sig.value).toBe('')
  })

  it('shows the chosen scheme’s own input; Custom header starts from the default template; typed inputs survive a switch', () => {
    render(<LocalCredentialForm type="api_token" onClose={onClose} />)
    fireEvent.click(advanced())
    const scheme = screen.getByLabelText('Auth scheme')
    expect(screen.queryByLabelText('Header template')).toBeNull()
    fireEvent.change(scheme, { target: { value: 'custom' } })
    expect((screen.getByLabelText('Header template') as HTMLInputElement).value).toBe('Authorization: Bearer {TOKEN}')
    fireEvent.change(scheme, { target: { value: 'basic' } })
    expect(screen.queryByLabelText('Header template')).toBeNull()
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: '{param.email}' } })
    fireEvent.change(scheme, { target: { value: 'query' } })
    expect(screen.queryByLabelText('Username')).toBeNull()
    expect(screen.getByLabelText('Query parameter name')).toBeTruthy()
    fireEvent.change(scheme, { target: { value: 'basic' } })
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('{param.email}')
  })

  it('masks a free-form value once Secret is on; Remove drops the row', () => {
    render(<LocalCredentialForm type="api_token" onClose={onClose} />)
    fireEvent.click(advanced())
    fireEvent.click(screen.getByRole('button', { name: 'Add parameter' }))
    expect(document.activeElement).toBe(keyInputs()[0])
    const value = screen.getByLabelText('Value of parameter') as HTMLInputElement
    expect(value.type).toBe('text')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Secret' }))
    expect(value.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: 'Remove parameter' }))
    expect(keyInputs()).toHaveLength(0)
    expect(screen.queryByText('No extra parameters.')).toBeNull()
  })

  it('stops Add parameter at 20 entries, declared ones included, and says so beside it', () => {
    edit({ scheme: 'bearer', declaredFields: [EMAIL], params: Array.from({ length: 18 }, (_, i) => ({ key: `k${i}`, secret: false })) })
    const add = screen.getByRole('button', { name: 'Add parameter' }) as HTMLButtonElement
    expect(add.disabled).toBe(false)
    expect(screen.queryByText('20 parameters is the limit.')).toBeNull()
    fireEvent.click(add)
    expect(add.disabled).toBe(true)
    expect(screen.getByText('20 parameters is the limit.')).toBeTruthy()
  })
})

describe('saving', () => {
  it('sends the token, the chosen scheme’s input only, declared entries and the non-blank free-form rows', async () => {
    edit({ scheme: 'bearer', declaredFields: [EMAIL, PIN], params: [{ key: 'email', secret: false }, { key: 'pin', secret: true }] })
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'tok-1' } })
    fireEvent.change(screen.getByRole('textbox', { name: /Account email/ }), { target: { value: 'me@example.com' } })
    fireEvent.click(advanced())
    const scheme = screen.getByLabelText('Auth scheme')
    fireEvent.change(scheme, { target: { value: 'custom' } })
    fireEvent.change(screen.getByLabelText('Header template'), { target: { value: 'X-Key: {TOKEN}' } })
    fireEvent.change(scheme, { target: { value: 'basic' } })
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: '{param.email}' } })
    const add = screen.getByRole('button', { name: 'Add parameter' })
    fireEvent.click(add)
    fireEvent.change(keyInputs()[0], { target: { value: 'region' } })
    fireEvent.change(screen.getByLabelText('Value of region'), { target: { value: 'eu' } })
    fireEvent.click(add) // left blank: not sent
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0].values).toEqual({
      api_token: 'tok-1', api_token_type: 'basic', basic_username: '{param.email}',
      params: [
        { key: 'email', value: 'me@example.com', secret: false },
        { key: 'pin', value: '', secret: true },
        { key: 'region', value: 'eu', secret: false }
      ]
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('replacing a record whose scheme is kept: its write-only input shows Unchanged and is not sent when left empty, but a typed one is', async () => {
    edit({ scheme: 'custom', declaredFields: [], params: [] })
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'tok-2' } })
    expect(advanced().getAttribute('aria-expanded')).toBe('true')
    const template = screen.getByLabelText('Header template') as HTMLInputElement
    expect(template.value).toBe('')
    expect(template.placeholder).toBe('Unchanged')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0].values).toEqual({ api_token: 'tok-2', api_token_type: 'custom', params: [] })
    cleanup()
    edit({ scheme: 'custom', declaredFields: [], params: [] })
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'tok-3' } })
    fireEvent.change(screen.getByLabelText('Header template'), { target: { value: 'X-Key: {TOKEN}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0].values).toMatchObject({ api_token_type: 'custom', api_token_template: 'X-Key: {TOKEN}' })
    // Another scheme than the stored one is a new choice: its input shows its own example.
    fireEvent.change(screen.getByLabelText('Auth scheme'), { target: { value: 'basic' } })
    expect((screen.getByLabelText('Username') as HTMLInputElement).placeholder).not.toBe('Unchanged')
  })

  it('a refused save opens Advanced parameters and keeps the message under Save', async () => {
    save.mockResolvedValueOnce({ ok: false, code: 'invalid_input', message: "invalid query_param_name 'a b'" })
    render(<LocalCredentialForm type="api_token" onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Vendor' } })
    expect(advanced().getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe("invalid query_param_name 'a b'")
    expect(advanced().getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByLabelText('Auth scheme')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a refusal that is not about the scheme or the parameters leaves Advanced as it was', async () => {
    save.mockResolvedValueOnce({ ok: false, code: 'invalid_input', message: 'Enter a name and supported credential type.' })
    render(<LocalCredentialForm type="api_token" onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Vendor' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Enter a name and supported credential type.')
    expect(advanced().getAttribute('aria-expanded')).toBe('false')
  })

  it('More options is a chevron disclosure for the notes', () => {
    render(<LocalCredentialForm type="api_token" onClose={onClose} />)
    const more = screen.getByRole('button', { name: 'More options' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByLabelText('Notes')).toBeNull()
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByLabelText('Notes')).toBeTruthy()
  })

  it('editing without Replace stored values sends no values and shows no value fields', async () => {
    render(<LocalCredentialForm type="api_token" record={record({ scheme: 'query', declaredFields: [], params: [] })} onClose={onClose} />)
    expect(screen.queryByRole('button', { name: 'Advanced parameters' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Replace stored values' }))
    expect(advanced().getAttribute('aria-expanded')).toBe('true')
    expect((screen.getByLabelText('Auth scheme') as HTMLSelectElement).value).toBe('query')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Replace stored values' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'rec-1', values: undefined })))
  })
})

describe('write-only fields (Credentials Lock Replace…)', () => {
  it('adds an input per stored parameter, masked when secret, and the chosen scheme’s input', () => {
    const values: Record<string, string> = { api_token_type: 'query' }
    render(<WriteOnlyCredentialFields type="api_token" values={values} onChange={() => {}}
      fields={['api_token', 'api_token_type', 'params.region', 'params.sig']} secretFields={['api_token', 'params.sig']} />)
    const region = screen.getByLabelText('region') as HTMLInputElement
    expect(region.type).toBe('text')
    expect(region.placeholder).toBe('Unchanged')
    expect((screen.getByLabelText('sig') as HTMLInputElement).type).toBe('password')
    const scheme = screen.getByLabelText('Auth scheme') as HTMLSelectElement
    expect(within(scheme).getAllByRole('option').map(o => o.textContent)).toEqual(['Unchanged', 'Bearer', 'Custom header', 'Basic', 'Query parameter'])
    expect(screen.getByLabelText('Query parameter name')).toBeTruthy()
    expect(screen.queryByLabelText('Username')).toBeNull()
  })

  it('labels a declared parameter by its declared label, and a free-form one by its key', () => {
    render(<WriteOnlyCredentialFields type="api_token" values={{}} onChange={() => {}} fields={['api_token', 'params.email', 'params.region']} fieldLabels={{ 'params.email': 'Account email' }} />)
    expect(screen.getByLabelText('Account email')).toBeTruthy()
    expect(screen.getByLabelText('region')).toBeTruthy()
  })

  it('sends only the chosen scheme’s input, and none while the scheme is Unchanged', () => {
    const typed = { api_token_template: 'X: {TOKEN}', basic_username: 'me', query_param_name: 'key', 'params.region': 'eu' }
    expect(writeOnlyCredentialValues('api_token', { ...typed, api_token_type: 'basic' })).toEqual({ api_token_type: 'basic', basic_username: 'me', 'params.region': 'eu' })
    expect(writeOnlyCredentialValues('api_token', typed)).toEqual({ 'params.region': 'eu' })
  })
})
