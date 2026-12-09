import { beforeEach, describe, expect, it } from 'vitest'
import { clearCredentialRedaction, createCredentialEventStream, createCredentialTextStream, redactCredentialValues, rememberCredentialSecrets } from './serviceCredentialRedaction'
beforeEach(clearCredentialRedaction)
describe('credential output boundaries', () => {
  it('redacts overlaps, nested reports, keys, and bearer token substrings', () => {
    rememberCredentialSecrets({ password: 'abcdefgh', access_token: 'abcdefghijkl', http_header_value: 'Bearer secret-value-123', private_key: 'private-key-value' })
    expect(redactCredentialValues({ notes: 'abcdefghijkl abcdefgh', reply: { artifact: 'url/secret-value-123', thinking: 'private-key-value' } })).toEqual({ notes: '***REDACTED*** ***REDACTED***', reply: { artifact: 'url/***REDACTED***', thinking: '***REDACTED***' } })
  })
  it('never emits a secret split at any chunk boundary', () => {
    const secret = 'a-long-secret-token'; rememberCredentialSecrets({ token: secret })
    for (let n = 1; n < secret.length; n++) {
      const stream = createCredentialTextStream()
      expect(stream.push('before ' + secret.slice(0, n)) + stream.push(secret.slice(n) + ' after') + stream.finish()).toBe('before ***REDACTED*** after')
    }
  })
  it('documents the short-string limit and leaves metadata alone', () => {
    rememberCredentialSecrets({ password: 'short', name: 'metadata-long-name' })
    expect(redactCredentialValues('short metadata-long-name')).toBe('short metadata-long-name')
  })
})

it('holds a partial secret after a complete match, including nested agent streams', () => {
  rememberCredentialSecrets({ token: 'long-secret-token' })
  const stream = createCredentialTextStream()
  expect(stream.push('long-secret-token long-sec') + stream.push('ret-token') + stream.finish()).toBe('***REDACTED*** ***REDACTED***')
  const events = createCredentialEventStream()
  const emitted = ['long-sec', 'ret-token'].flatMap(text => events.push({ type: 'child', toolCallId: 'child', agentId: 'agent', event: { type: 'delta', kind: 'text', text } }))
  emitted.push(...events.finish())
  expect(emitted.map(e => e.type === 'child' && e.event.type === 'delta' ? e.event.text : '').join('')).toBe('***REDACTED***')
})

it('redacts API keys and JSON-escaped file values at every streaming boundary', () => {
  const values = { private_key: '-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----', password: 'quoted"and\\backslash\tpassword', api_key: 'api-key-fixture-123' }
  rememberCredentialSecrets(values)
  for (const value of Object.values(values)) {
    for (const representation of [value, JSON.stringify(value).slice(1, -1)]) {
      expect(redactCredentialValues(representation)).toBe('***REDACTED***')
      for (let n = 1; n < representation.length; n++) {
        const stream = createCredentialTextStream()
        expect(stream.push(representation.slice(0, n)) + stream.push(representation.slice(n)) + stream.finish()).toBe('***REDACTED***')
      }
    }
  }
  expect(redactCredentialValues(JSON.stringify(values))).toBe(JSON.stringify({ private_key: '***REDACTED***', password: '***REDACTED***', api_key: '***REDACTED***' }))
})

it('redacts an api_token’s query value, secret params and a Basic header’s base64, never a non-secret param', () => {
  // A delivered payload (C2) and a local record's values (C1) both say which params are secret.
  rememberCredentialSecrets({ credential_data: { http_header_value: 'Basic bWVAb3JnLmNvbTp0b2s=', http_query_value: 'query-token-123',
    params: { client_secret: 'client-secret-456', email: 'me-the-user@org.com', api_key: 'a-public-api-key' }, secret_param_keys: ['client_secret'] } })
  rememberCredentialSecrets({ local_values: { api_token: 'stored-token-789', params: [{ key: 'pin', value: 'listed-secret-000', secret: true }, { key: 'password_hint', value: 'listed-clear-111', secret: false }],
    declared_fields: [{ key: 'pin', label: 'PIN code here', required: true, secret: true }] } })
  expect(redactCredentialValues('bWVAb3JnLmNvbTp0b2s= query-token-123 client-secret-456 stored-token-789 listed-secret-000'))
    .toBe(Array(5).fill('***REDACTED***').join(' '))
  expect(redactCredentialValues('me-the-user@org.com a-public-api-key listed-clear-111 PIN code here client_secret'))
    .toBe('me-the-user@org.com a-public-api-key listed-clear-111 PIN code here client_secret')
})
