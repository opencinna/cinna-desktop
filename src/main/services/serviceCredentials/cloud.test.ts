import { beforeEach, expect, it, vi } from 'vitest'
const world = vi.hoisted(() => ({ fetch: vi.fn(), token: vi.fn(), servers: {} as Record<string, string>, logs: [] as unknown[] }))
vi.mock('../../logger/logger', () => ({ createLogger: () => { const log = (...args: unknown[]) => { world.logs.push(args) }; return { info: log, warn: log, error: log, debug: log } } }))
vi.mock('../../host/runtimeHost', () => ({ runtimeHost: { http: { fetch: world.fetch } } }))
vi.mock('../../db/users', () => ({ userRepo: { get: (id: string) => ({ type: 'cinna_user', cinnaServerUrl: world.servers[id] ?? `https://${id}.example.test` }) } }))
vi.mock('../../auth/cinna-tokens', () => ({ getCinnaAccessToken: world.token }))
vi.mock('../../auth/cinna-oauth', () => ({ CinnaReauthRequired: class extends Error {} }))
import { oauthAppsOf, serviceCredentialCloud } from './cloud'
beforeEach(() => {
  world.fetch.mockReset(); world.token.mockReset()
  world.servers = {}; world.logs = []
  world.token.mockResolvedValue('fixture-token')
  world.fetch.mockImplementation(async () => new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } }))
})
it('does not send a refreshed token to the former host when a profile is rebound', async () => {
  let finish!: (token: string) => void
  world.token.mockReturnValue(new Promise<string>(resolve => { finish = resolve }))
  const pending = serviceCredentialCloud.list('rebound')
  const rejected = expect(pending).rejects.toThrow('account changed')
  world.servers.rebound = 'http://localhost:5173'
  finish('replacement-fixture-token')
  await rejected
  expect(world.fetch).not.toHaveBeenCalled()
})
it('requests only the selected profile and bypasses Electron cache for metadata and values', async () => {
  await serviceCredentialCloud.list('local-core')
  await serviceCredentialCloud.materialize('local-core', ['fixture'])
  expect(world.token.mock.calls.map(([id]) => id)).toEqual(['local-core', 'local-core'])
  expect(world.fetch.mock.calls.map(([url]) => url)).toEqual([
    // Issued Agent API keys are opt-in on both calls; without the flag Core neither lists nor delivers them.
    'https://local-core.example.test/api/v1/external/credentials?include=agent_api_keys',
    'https://local-core.example.test/api/v1/external/credentials/materialize?include=agent_api_keys'
  ])
  for (const [, options] of world.fetch.mock.calls) {
    expect(options.cache).toBe('no-store')
    expect(options.signal).toBeInstanceOf(AbortSignal)
  }
})
it('does not issue a request after the profile retires while token refresh is pending', async () => {
  let finish!: (token: string) => void
  world.token.mockReturnValue(new Promise<string>(resolve => { finish = resolve }))
  const controller = new AbortController()
  const pending = serviceCredentialCloud.list('old-profile', controller.signal)
  const rejected = expect(pending).rejects.toThrow()
  controller.abort(); finish('old-fixture-token')
  await rejected
  expect(world.fetch).not.toHaveBeenCalled()
})
it('keeps the generic error text for a 4xx carrying a body, on both calls, and logs no server detail', async () => {
  world.fetch.mockImplementation(async () => new Response(JSON.stringify({ detail: 'server-detail-fixture key_revoked tok-123' }), { status: 422, headers: { 'content-type': 'application/json' } }))
  for (const call of [() => serviceCredentialCloud.list('local-core'), () => serviceCredentialCloud.materialize('local-core', ['fixture'])]) {
    const error = await call().catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).toContain('Credential request failed')
    expect(JSON.stringify(error)).not.toContain('server-detail-fixture')
    expect((error as Error).message).not.toContain('server-detail-fixture')
  }
  for (const [, options] of world.fetch.mock.calls) expect(options.cache).toBe('no-store')
  expect(world.logs.length).toBeGreaterThan(0)
  expect(JSON.stringify(world.logs)).not.toContain('server-detail-fixture')
})
it('sends a Google create’s Service URI only when one is given', async () => {
  world.fetch.mockImplementation(async () => new Response(JSON.stringify({ credential_id: 'x' }), { headers: { 'content-type': 'application/json' } }))
  await serviceCredentialCloud.createOAuth('local-core', 'gmail_oauth_readonly', undefined, { serviceUri: 'gmail' })
  await serviceCredentialCloud.createOAuth('local-core', 'gdrive_oauth')
  await serviceCredentialCloud.createOAuth('local-core', 'oauth2_app', undefined, { oauthAppId: 'app-1', serviceUri: 'odoo' })
  expect(world.fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('https://local-core.example.test/api/v1/external/credentials/oauth'))
  expect(world.fetch.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([{ type: 'gmail_oauth_readonly', service_uri: 'gmail' }, { type: 'gdrive_oauth' },
    { type: 'oauth2_app', oauth_app_id: 'app-1', service_uri: 'odoo' }])
})
it('lists OAuth applications with the account bearer and keeps only well-formed rows', async () => {
  world.fetch.mockImplementation(async () => new Response(JSON.stringify({ count: 7, data: [
    { id: 'app-1', name: 'My Company Odoo', description: 'ERP', api_base_url: 'https://odoo.example.test' },
    { id: 'app-2', name: 'Bare', description: null },
    { id: 'bad id!', name: 'Bad id' }, { id: 'app-3', name: '' }, { id: 'app-4', name: 'x'.repeat(256) },
    { id: 'app-5', name: 'Bad description', description: 3 }, null, 'nope'
  ] }), { headers: { 'content-type': 'application/json' } }))
  const answer = await serviceCredentialCloud.oauthApps('local-core')
  expect(world.fetch.mock.calls[0][0]).toBe('https://local-core.example.test/api/v1/oauth-apps')
  expect(world.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer fixture-token')
  expect(world.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  // `api_base_url` is not kept: the renderer never needs it.
  expect(answer.apps).toEqual([{ id: 'app-1', name: 'My Company Odoo', description: 'ERP' }, { id: 'app-2', name: 'Bare', description: null }])
})
it('answers a refused or malformed OAuth application list as data with no apps', async () => {
  world.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ detail: { code: 'permission_denied', message: 'No.' } }), { status: 403, headers: { 'content-type': 'application/json' } }))
  expect(await serviceCredentialCloud.oauthApps('local-core')).toMatchObject({ ok: false, status: 403, apps: null })
  world.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } }))
  expect(await serviceCredentialCloud.oauthApps('local-core')).toMatchObject({ ok: true, apps: null })
  expect(oauthAppsOf({ data: [] })).toEqual([])
})
it('matches OAuth applications by a slot’s Service URI, keeping Core’s order, and answers 404 and 422 as data', async () => {
  world.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ count: 3, data: [
    { id: 'app-long', name: 'Longest prefix', description: null, api_base_url: 'https://erp.example.com', match_uris: ['https://erp.example.com/api'] },
    { id: 'app-short', name: 'Shorter prefix', description: 'x', match_uris: ['https://erp.example.com'] },
    { id: 'bad id!', name: 'Dropped' }
  ] }), { headers: { 'content-type': 'application/json' } }))
  const answer = await serviceCredentialCloud.oauthAppsMatch('local-core', 'https://erp.example.com/api?x=1&y')
  expect(world.fetch.mock.calls[0][0]).toBe('https://local-core.example.test/api/v1/oauth-apps/match?service_uri=https%3A%2F%2Ferp.example.com%2Fapi%3Fx%3D1%26y')
  expect(world.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer fixture-token')
  expect(answer.apps).toEqual([{ id: 'app-long', name: 'Longest prefix', description: null }, { id: 'app-short', name: 'Shorter prefix', description: 'x' }])
  world.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } }))
  expect(await serviceCredentialCloud.oauthAppsMatch('local-core', 'https://erp.example.com')).toMatchObject({ ok: false, status: 404, apps: null })
  world.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ detail: { code: 'invalid_service_uri', message: 'Bad.' } }), { status: 422, headers: { 'content-type': 'application/json' } }))
  expect(await serviceCredentialCloud.oauthAppsMatch('local-core', 'not a uri')).toMatchObject({ ok: false, status: 422, apps: null })
})
