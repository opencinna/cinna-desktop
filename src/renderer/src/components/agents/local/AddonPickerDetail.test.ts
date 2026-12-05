import { describe, expect, it } from 'vitest'
import type { ServiceCredentialDto } from '../../../../../shared/serviceCredentials'

/**
 * "What it needs" in the Add picker's detail: each credential an entry declares says where it stands for this
 * account — connected, a sign-in after Add (named after the application Core matched), nothing on the server to
 * sign in with, or a prompt after Add.
 */

;(window as unknown as { api: unknown }).api = {}
const { credentialNeedStatus, credentialNeed } = await import('./AddonPickerDetail')

const record = (over: Partial<ServiceCredentialDto>): ServiceCredentialDto => ({
  id: 'r', origin: 'cloud', cloudId: 'r', name: 'ERP', type: 'oauth2_app', serviceUri: 'erp.example.com', notes: null,
  status: 'complete', isPlaceholder: false, relation: 'owned', ownerEmail: null, localUseAllowed: true, revision: 'r1', hasValues: true,
  expiresAt: null, keyStatus: null, agentApi: null, keyBlocked: null, oauthStatus: 'ready', grantedUserEmail: null, oauthAppName: null, grantedUserName: null, ...over
})

describe('credentialNeedStatus', () => {
  const erp = { type: 'oauth2_app', slot: 'erp.example.com' }
  /** A marketplace row's item: the only kind Core resolves `oauth_app` on. */
  const market = { ...erp, source: 'skill:erp' }

  it('is Connected when the account has a usable record of that type and Service URI', () => {
    expect(credentialNeedStatus({ ...erp, oauth_app: null }, [record({})])).toBe('Connected')
    expect(credentialNeedStatus({ type: 'api_token', slot: 'mail.example.com' }, [record({ type: 'api_token', serviceUri: 'mail.example.com', oauthStatus: null })])).toBe('Connected')
  })

  it('is not Connected for a local-only record or when two cloud records fit', () => {
    expect(credentialNeedStatus(erp, [record({ origin: 'local', cloudId: null })])).toBe('Asks you to sign in after Add')
    expect(credentialNeedStatus(erp, [record({ id: 'a', cloudId: 'a' }), record({ id: 'b', cloudId: 'b' })])).toBe('Asks you to sign in after Add')
  })

  it('does not count a record of another type or URI, or one that is not usable', () => {
    const others = [
      record({ type: 'api_token', oauthStatus: null }),
      record({ serviceUri: 'other.example.com' }),
      record({ oauthStatus: 'pending_authorization' }),
      record({ isPlaceholder: true })
    ]
    expect(credentialNeedStatus(erp, others)).toBe('Asks you to sign in after Add')
  })

  it('names the application Core matched, and says only an admin can help when it matched none', () => {
    expect(credentialNeedStatus({ ...erp, oauth_app: { id: 'app-1', name: 'Company ERP' } }, [])).toBe('Signs in with Company ERP after Add')
    expect(credentialNeedStatus({ ...market, oauth_app: null }, [])).toBe('No OAuth application on this Cinna server serves it. Ask an admin.')
    expect(credentialNeedStatus({ ...erp, source: 'plugin', oauth_app: null }, [])).toContain('Ask an admin')
    // A catalog item: Core serialises `oauth_app: null` without resolving it.
    expect(credentialNeedStatus({ ...erp, source: null, oauth_app: null }, [])).toBe('Asks you to sign in after Add')
    expect(credentialNeed({ ...erp, oauth_app: null }, []).kind).toBe('text')
    // Absent: a Core that predates matching — a sign-in, as before.
    expect(credentialNeedStatus(erp, undefined)).toBe('Asks you to sign in after Add')
  })

  it('asks a sign-in of the other OAuth types and the values of the rest', () => {
    expect(credentialNeedStatus({ type: 'gmail_oauth', slot: 'gmail' }, [])).toBe('Asks you to sign in after Add')
    expect(credentialNeedStatus({ type: 'gmail_oauth', slot: 'gmail', oauth_app: null }, [])).toBe('Asks you to sign in after Add')
    expect(credentialNeedStatus({ type: 'api_token', slot: 'mail.example.com' }, [])).toBe('Asks for it after Add')
    expect(credentialNeedStatus({ name: 'docs.example.com' }, [])).toBe('Asks for it after Add')
  })

  it('does not say after Add once the entry is added', () => {
    const notYet = 'Not connected yet. Finish setup in the composer or on the Addons tab.'
    expect(credentialNeedStatus(erp, [], true)).toBe(notYet)
    expect(credentialNeedStatus({ ...erp, oauth_app: { id: 'app-1', name: 'Company ERP' } }, [], true)).toBe(notYet)
    expect(credentialNeedStatus({ type: 'api_token', slot: 'mail.example.com' }, [], true)).toBe(notYet)
    // Connected and the admin refusal hold either way.
    expect(credentialNeedStatus({ ...market, oauth_app: null }, [], true)).toContain('Ask an admin')
    expect(credentialNeedStatus(erp, [record({})], true)).toBe('Connected')
    expect(credentialNeed(erp, [record({})]).kind).toBe('connected')
    expect(credentialNeed({ ...market, oauth_app: null }, []).kind).toBe('no_app')
    expect(credentialNeed(erp, []).kind).toBe('text')
  })
})
