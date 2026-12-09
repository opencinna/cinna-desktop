import { describe, it, expect } from 'vitest'
import {
  apiTokenAuthValues, deriveApiToken, effectiveScheme, flattenApiTokenValues, missingApiTokenFields, normaliseDeclaredFields,
  normaliseSlotAuth, renderApiTokenTemplate, unflattenApiTokenValues, utf8Base64, validateApiTokenData
} from './apiTokenAuth'

describe('validateApiTokenData (core validate_api_token_data)', () => {
  const refusal = (data: Record<string, unknown>): string => {
    try { validateApiTokenData(data); return 'passed' } catch (error) { return (error as Error).message }
  }
  it('says each of core’s ten messages verbatim', () => {
    expect(refusal({ api_token_type: 'digest' })).toBe("invalid api_token_type 'digest'")
    expect(refusal({ params: 'x' })).toBe('params must be a list of {key, value, secret}')
    expect(refusal({ params: [{ key: 'a', value: 1 }] })).toBe('params must be a list of {key, value, secret}')
    expect(refusal({ params: [{ key: 'a', secret: 'yes' }] })).toBe('params must be a list of {key, value, secret}')
    expect(refusal({ params: Array.from({ length: 21 }, (_, i) => ({ key: `k${i}`, value: '' })) })).toBe('too many params (max 20)')
    expect(refusal({ params: [{ key: 'Email', value: '' }] })).toBe("invalid param key 'Email'")
    expect(refusal({ params: [{ key: 'a', value: '' }, { key: 'a', value: '' }] })).toBe("duplicate param key 'a'")
    expect(refusal({ params: [{ key: 'a', value: 'x'.repeat(4097) }] })).toBe("param 'a' value is too long (max 4096)")
    expect(refusal({ api_token_type: 'basic' })).toBe("basic_username is required for api_token_type 'basic'")
    expect(refusal({ api_token_type: 'query' })).toBe("query_param_name is required for api_token_type 'query'")
    expect(refusal({ api_token_type: 'query', query_param_name: 'api key' })).toBe("invalid query_param_name 'api key'")
    expect(refusal({ api_token_type: 'custom', api_token_template: 'X-Key: {param.org}' })).toBe("api_token_template references unknown param 'org'")
    expect(refusal({ api_token_type: 'basic', basic_username: '{param.email}' })).toBe("basic_username references unknown param 'email'")
  })
  it('checks in core’s order and only the current scheme’s input', () => {
    // The type first, then params, then the scheme input, then placeholders.
    expect(refusal({ api_token_type: 'nope', params: 'x' })).toBe("invalid api_token_type 'nope'")
    expect(refusal({ api_token_type: 'basic', params: [{ key: 'A' }] })).toBe("invalid param key 'A'")
    expect(refusal({ api_token_type: 'bearer', api_token_template: '{param.x}', basic_username: '{param.y}', query_param_name: 'bad name' })).toBe('passed')
    expect(refusal({})).toBe('passed')
    // A null type is the legacy custom rule; a declared key is a known placeholder.
    expect(refusal({ api_token_type: null, api_token_template: 'X: {param.org}', declared_fields: [{ key: 'org' }] })).toBe('passed')
  })
  it('normalises params and forces a declared secret field secret', () => {
    const out = validateApiTokenData({ api_token: 't', params: [{ key: 'a', value: null }, { key: 's', value: 'v', secret: false }], declared_fields: [{ key: 's', secret: true }], extra: 1 })
    expect(out.params).toEqual([{ key: 'a', value: '', secret: false }, { key: 's', value: 'v', secret: true }])
    expect(out.extra).toBe(1)
    expect(validateApiTokenData({ api_token: 't', params: null }).params).toEqual([])
  })
})

describe('deriveApiToken (C2)', () => {
  it('basic is base64 of UTF-8 username:token, byte-exact with core', () => {
    const out = deriveApiToken({ api_token: 'tok', api_token_type: 'basic', basic_username: '{param.email}', params: [{ key: 'email', value: 'me@org.com', secret: false }] })
    expect(out).toEqual({ http_header_name: 'Authorization', http_header_value: 'Basic bWVAb3JnLmNvbTp0b2s=', http_query_name: null, http_query_value: null, auth_scheme: 'basic', params: { email: 'me@org.com' }, secret_param_keys: [] })
    expect(utf8Base64('ü:€')).toBe('w7w64oKs')
  })
  it('bearer and custom are byte-identical to the derivation before params', () => {
    expect(deriveApiToken({ api_token: 'tok' })).toMatchObject({ http_header_name: 'Authorization', http_header_value: 'Bearer tok', auth_scheme: 'bearer', params: {}, secret_param_keys: [] })
    const custom = deriveApiToken({ api_token: 'tok', api_token_type: 'custom', api_token_template: 'X-Api-Key: {TOKEN}', params: [{ key: 'client_secret', value: 's3cr3t', secret: true }] })
    expect(custom).toEqual({ http_header_name: 'X-Api-Key', http_header_value: 'tok', http_query_name: null, http_query_value: null, auth_scheme: 'custom', params: { client_secret: 's3cr3t' }, secret_param_keys: ['client_secret'] })
    expect(deriveApiToken({ api_token: 'tok', api_token_type: 'custom' })).toMatchObject({ http_header_name: 'Authorization', http_header_value: 'Bearer tok' })
    expect(deriveApiToken({ api_token: 'tok', api_token_type: 'custom', api_token_template: 'no colon {TOKEN}' })).toMatchObject({ http_header_name: 'Authorization', http_header_value: 'no colon tok' })
    // A stored null or unknown type is the legacy custom rule.
    expect(deriveApiToken({ api_token: 'tok', api_token_type: null }).auth_scheme).toBe('custom')
    expect(effectiveScheme({ api_token_type: 'weird' })).toBe('custom')
  })
  it('query has no header pair, only the query pair', () => {
    expect(deriveApiToken({ api_token: 'tok', api_token_type: 'query', query_param_name: 'api_key', params: [{ key: 'region', value: 'eu' }] }))
      .toEqual({ http_header_name: null, http_header_value: null, http_query_name: 'api_key', http_query_value: 'tok', auth_scheme: 'query', params: { region: 'eu' }, secret_param_keys: [] })
  })
  it('renders in one pass: a substituted value is never scanned again', () => {
    expect(renderApiTokenTemplate('{param.a}/{TOKEN}/{param.b}', '{param.a}', { a: '{TOKEN}' })).toBe('{TOKEN}/{param.a}/')
  })
})

describe('missingApiTokenFields (core missing_fields)', () => {
  it('names the token, the scheme’s input and the required declared fields, in order', () => {
    expect(missingApiTokenFields({})).toEqual(['api_token'])
    expect(missingApiTokenFields({ api_token: 't' })).toEqual([])
    expect(missingApiTokenFields({ api_token_type: 'custom' })).toEqual(['api_token', 'api_token_template'])
    expect(missingApiTokenFields({ api_token: 't', api_token_type: 'basic' })).toEqual(['basic_username'])
    expect(missingApiTokenFields({ api_token: 't', api_token_type: 'query', query_param_name: '' })).toEqual(['query_param_name'])
    expect(missingApiTokenFields({ api_token: 't', declared_fields: [{ key: 'email', required: true }, { key: 'org', required: false }, { key: 'x', required: true }], params: [{ key: 'x', value: 'v' }] })).toEqual(['email'])
  })
})

describe('slot declarations', () => {
  it('normalises declared fields: label is the key, required true, secret false, malformed dropped', () => {
    expect(normaliseDeclaredFields([
      { key: 'email', description: 'The email', placeholder: 'me@x', default: 'a@b' },
      { key: 'secret_key', label: 'Secret', required: false, secret: true, default: 'never' },
      { key: 'Bad' }, 'email', { label: 'no key' }, { key: 'email' }
    ])).toEqual([
      { key: 'email', label: 'email', required: true, secret: false, description: 'The email', placeholder: 'me@x', default: 'a@b' },
      { key: 'secret_key', label: 'Secret', required: false, secret: true }
    ])
    expect(normaliseDeclaredFields(null)).toEqual([])
  })
  it('normalises auth, null for an unknown scheme, and fills a record’s values as core’s prefill does', () => {
    expect(normaliseSlotAuth({ scheme: 'basic', username: '{param.email}', extra: 1 })).toEqual({ scheme: 'basic', username: '{param.email}' })
    expect(normaliseSlotAuth({ scheme: 'digest' })).toBeNull()
    expect(normaliseSlotAuth('basic')).toBeNull()
    expect(apiTokenAuthValues({ scheme: 'custom' })).toEqual({ api_token_type: 'custom', api_token_template: 'Authorization: Bearer {TOKEN}' })
    expect(apiTokenAuthValues({ scheme: 'query', query_param: 'key' })).toEqual({ api_token_type: 'query', query_param_name: 'key' })
    expect(apiTokenAuthValues(null)).toEqual({})
  })
})

describe('flat values for the Credentials Lock (D6)', () => {
  const record = { api_token: 't', api_token_type: 'basic', basic_username: '{param.email}', params: [{ key: 'email', value: 'me@x', secret: false }, { key: 'pin', value: '1', secret: true }], declared_fields: [{ key: 'email', label: 'email', required: true, secret: false }] }
  it('flattens params to params.<key>, without the lists', () => {
    expect(flattenApiTokenValues(record)).toEqual({ api_token: 't', api_token_type: 'basic', basic_username: '{param.email}', 'params.email': 'me@x', 'params.pin': '1' })
  })
  it('unflattens over the record: flags kept, a new key secret, a declared secret forced, declared_fields kept', () => {
    const out = unflattenApiTokenValues({ api_token: 'n', 'params.email': 'you@x', 'params.extra': 'e' }, record)
    expect(out).toEqual({ ...record, api_token: 'n', params: [{ key: 'email', value: 'you@x', secret: false }, { key: 'pin', value: '1', secret: true }, { key: 'extra', value: 'e', secret: true }] })
    const declaredSecret = unflattenApiTokenValues({ 'params.pin': '2' }, { params: [{ key: 'pin', value: '1', secret: false }], declared_fields: [{ key: 'pin', secret: true }] })
    expect(declaredSecret.params).toEqual([{ key: 'pin', value: '2', secret: true }])
    expect(unflattenApiTokenValues({ api_token: 't' })).toEqual({ api_token: 't' })
    expect(unflattenApiTokenValues(flattenApiTokenValues(record), record)).toEqual(record)
  })
})
