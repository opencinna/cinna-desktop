import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, makeSandbox } from '../fixtures/app'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, syncCredentials, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'

/**
 * API credential fields (contract 1.39.0), V6: three `api_token` credentials made on a **real**
 * local cinna-core (Basic with params, Query, legacy Bearer with no params) come down in the
 * desktop's sync, attach to a kit agent's `api_token` slots, and the generated
 * `credentials/credentials.json` entries equal core's C2 sample shape
 * (`cinna-orchestrator/features/api-credential-fields/contract-note.md`). No model, no engine turn.
 *
 * ```
 * npx electron-vite build
 * set -a; source <file holding the local admin credentials>; set +a
 * CINNA_E2E_INTEGRATION=1 CINNA_E2E_SERVER_URL=http://localhost:8000 \
 *   CINNA_E2E_EMAIL="$CINNA_LOCAL_ADMIN_EMAIL" CINNA_E2E_PASSWORD="$CINNA_LOCAL_ADMIN_PASSWORD" \
 *   npx playwright test -c e2e/playwright.config.ts e2e/specs/cinna-integration-api-token-params.spec.ts
 * ```
 * Skips unless `CINNA_E2E_INTEGRATION=1` and all three `CINNA_E2E_*` are set. The login must be a
 * superuser: it only creates a throwaway user and deletes exactly that id afterwards. The three
 * credentials (`acf-desktop-<scheme>-<random>`, notes marker) are the throwaway's own;
 * `afterAll` deletes them by the ids this run created and checks each GET answers 404.
 *
 * ## What it does not
 *
 * Core's own rendering, the web form, Custom header, a locked agent, a shared credential.
 *
 * Desktop tokens travel through `electronApp.evaluate`, so traces are off.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null

const TAG = randomBytes(4).toString('hex')
const AGENT = `ACF Params ${TAG}`
const MARKER = 'e2e-acf fixture (delete me)'
const TOKEN = `acf-tok-${TAG}`
const CLIENT_SECRET = `acf-secret-${TAG}`
const EMAIL = 'me@org.com'
const BASIC_URI = 'https://org.example.net'
const QUERY_URI = 'https://maps.example.com'
const BEARER_URI = 'https://api.example.com'

async function api(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const live = config as LiveCinnaConfig
  const response = await fetch(`${live.serverUrl}/api/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

let user: (SharingPerson & { password: string }) | null = null
/** Exactly the credential ids this run created on core, and nothing else. */
const created: Record<'basic' | 'query' | 'bearer', string> = { basic: '', query: '', bearer: '' }
const names = (scheme: string): string => `acf-desktop-${scheme}-${TAG}`

test.describe('API token params on a kit agent (real cinna-core)', () => {
  test.skip(!ENABLED, 'set CINNA_E2E_INTEGRATION=1 and CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD (a superuser on a local cinna-core)')

  test.beforeAll(async () => {
    const live = config as LiveCinnaConfig
    const ready = await preflight(live)
    if (!ready.ok) throw new Error(`live cinna-core not usable: ${ready.reason}`)
    const admin = await signIn(live)
    const email = `e2e-acf-${TAG}@example.com`
    const password = `${randomBytes(18).toString('base64url')}Aa1!`
    const made = await api(admin, '/users/', {
      method: 'POST',
      body: { email, password, full_name: 'E2E fixture acf (delete me)', is_active: true, is_superuser: false }
    })
    if (made.status !== 200) throw new Error(`could not create the throwaway user: HTTP ${made.status} ${JSON.stringify(made.body?.detail ?? '')}`)
    const token = await signIn({ ...live, email, password })
    user = { id: made.body.id, email, name: 'E2E fixture acf (delete me)', token, password }
    const specs = {
      basic: { uri: BASIC_URI, data: { api_token_type: 'basic', api_token: TOKEN, basic_username: '{param.email}',
        params: [{ key: 'email', value: EMAIL, secret: false }, { key: 'client_secret', value: CLIENT_SECRET, secret: true }] } },
      query: { uri: QUERY_URI, data: { api_token_type: 'query', api_token: TOKEN, query_param_name: 'api_key', params: [{ key: 'region', value: 'eu', secret: false }] } },
      bearer: { uri: BEARER_URI, data: { api_token_type: 'bearer', api_token: TOKEN } }
    }
    for (const [scheme, spec] of Object.entries(specs) as [keyof typeof specs, (typeof specs)[keyof typeof specs]][]) {
      const res = await api(token, '/credentials/', {
        method: 'POST',
        body: { name: names(scheme), type: 'api_token', service_uri: spec.uri, notes: MARKER, allow_local_use: true, credential_data: spec.data }
      })
      if (res.status !== 200) throw new Error(`could not create the ${scheme} credential: HTTP ${res.status} ${JSON.stringify(res.body?.detail ?? '')}`)
      created[scheme] = res.body.id
    }
  })

  test.afterAll(async () => {
    if (!user) return
    const live = config as LiveCinnaConfig
    const results: string[] = []
    const token = await signIn({ ...live, email: user.email, password: user.password })
    for (const scheme of ['basic', 'query', 'bearer'] as const) {
      const id = created[scheme]
      if (!id) continue
      const del = await api(token, `/credentials/${id}`, { method: 'DELETE' })
      const after = await api(token, `/credentials/${id}`)
      results.push(`${scheme}: DELETE ${del.status}, GET ${after.status}`)
    }
    const admin = await signIn(live)
    const del = await api(admin, `/users/${user.id}`, { method: 'DELETE' })
    const after = await api(admin, `/users/${user.id}`)
    results.push(`user: DELETE ${del.status}, GET ${after.status}`)
    console.log(`acf cleanup (by exact id): ${results.join('; ')}`)
    user = null
    expect(results).toEqual([
      ...(['basic', 'query', 'bearer'] as const).filter((k) => created[k]).map((k) => `${k}: DELETE 200, GET 404`),
      'user: DELETE 200, GET 404'
    ])
  })

  test('V6 core api_token credentials with params, Basic and Query auth materialize as core’s C2 shape', async ({}, testInfo) => {
    test.setTimeout(4 * 60_000)
    const person = user as SharingPerson & { password: string }
    const fixture: TeamFixtureBase = {
      server: (config as LiveCinnaConfig).serverUrl,
      tag: TAG,
      admin: { id: '', token: '' },
      people: { a: person, b: person, c: person }
    }
    const app = new PersonApp('a', person, makeSandbox(), fixture)
    let finished = false
    let agentPath = ''
    try {
      await test.step('a signed-in desktop, a kit agent declaring three api_token slots, the cloud records attached', async () => {
        await app.setUp()
        const rootId = await app.rootId()
        const made = await app.page.evaluate(async (input) => {
          const a = await window.api.localAgents.create(input)
          const done = await window.api.localAgents.markGuidedBuildDone(a.id)
          if (!done.ok) throw new Error(done.message)
          return { id: a.id, path: a.path }
        }, { rootId, name: AGENT, description: 'Reads three api tokens.' })
        agentPath = made.path
        const manifestPath = join(made.path, 'cinna-agent.json')
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        manifest.credentials = [
          { name: 'Basic slot', type: 'api_token', service_uri: BASIC_URI, description: 'Basic.' },
          { name: 'Query slot', type: 'api_token', service_uri: QUERY_URI, description: 'Query.' },
          { name: 'Bearer slot', type: 'api_token', service_uri: BEARER_URI, description: 'Bearer.' }
        ]
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
        await app.relaunch()
        await syncCredentials(app)
        const attached = await app.page.evaluate(async ({ id, refs }) => {
          const setup = await window.api.serviceCredentials.setupState(id)
          if (!setup.ok) return [setup.message]
          const out: string[] = []
          for (const [slot, ref] of refs) {
            const option = setup.value.slots.find((s) => s.name === slot)?.options.find((o) => o.ref === ref)
            if (!option) {
              out.push(`no option for ${slot}: ${JSON.stringify(setup.value.slots.map((s) => [s.name, s.state, s.options.map((o) => o.ref)]))}`)
              continue
            }
            const result = await window.api.serviceCredentials.attach(id, option.group, option.ref)
            out.push(result.ok ? 'ok' : result.message)
          }
          return out
        }, { id: made.id, refs: [['Basic slot', created.basic], ['Query slot', created.query], ['Bearer slot', created.bearer]] as [string, string][] })
        expect(attached).toEqual(['ok', 'ok', 'ok'])
      })

      await test.step('credentials.json holds core’s C2 entries, nothing extra', async () => {
        const json = join(agentPath, 'credentials', 'credentials.json')
        await expect.poll(() => existsSync(json), { message: 'credentials.json is generated' }).toBe(true)
        const raw = readFileSync(json, 'utf8')
        expect(raw).not.toContain('local_values')
        const entries = JSON.parse(raw) as { type: string; credential_data: Record<string, unknown> }[]
        const by = (uri: string): Record<string, unknown> => entries.find((e) => e.credential_data.service_uri === uri)!.credential_data
        expect(by(BASIC_URI)).toEqual({
          http_header_name: 'Authorization', http_header_value: `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`,
          http_query_name: null, http_query_value: null, auth_scheme: 'basic', service_uri: BASIC_URI,
          params: { email: EMAIL, client_secret: CLIENT_SECRET }, secret_param_keys: ['client_secret']
        })
        expect(by(QUERY_URI)).toEqual({
          http_header_name: null, http_header_value: null, http_query_name: 'api_key', http_query_value: TOKEN,
          auth_scheme: 'query', service_uri: QUERY_URI, params: { region: 'eu' }, secret_param_keys: []
        })
        expect(by(BEARER_URI)).toEqual({
          http_header_name: 'Authorization', http_header_value: `Bearer ${TOKEN}`, http_query_name: null, http_query_value: null,
          auth_scheme: 'bearer', service_uri: BEARER_URI, params: {}, secret_param_keys: []
        })
      })
      finished = true
    } finally {
      const failed = !finished
      await app.close().catch(() => {})
      if (failed) testInfo.annotations.push({ type: 'sandbox', description: app.sandbox.root })
      else {
        try { execFileSync('chmod', ['-R', 'u+w', app.sandbox.root], { stdio: 'ignore' }) } catch { /* nothing read-only */ }
        rmSync(app.sandbox.root, { recursive: true, force: true })
      }
    }
  })
})
