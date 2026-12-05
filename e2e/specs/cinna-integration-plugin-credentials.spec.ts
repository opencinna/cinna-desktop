import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { readdirSync, rmSync, writeFileSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { test, expect, makeSandbox } from '../fixtures/app'
import { writeClaudeEnvGate } from '../fixtures/claudeEnvGate'
import { claudeBinary } from '../fixtures/liveEngine'
import { redact } from '../fixtures/odooTurnChecks'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, syncCredentials, openAgent, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'
import { repoRoot } from '../playwright.config'

/**
 * Plugin credential slots end to end on a **real** local cinna-core and a **real** local Odoo: a marketplace
 * plugin whose directory row declares an `oauth2_app` credential served by an OAuth application. No fake, and no model: nothing is billed.
 *
 * ```
 * make e2e-integration-plugin-credentials
 * ```
 * Needs what `cinna-integration-oauth2-app.spec.ts` needs (superuser `CINNA_E2E_*`, core :8000, its web app, Odoo on
 * :9066 with demo/demo, the OAuth application "Local Odoo (demo)") and a marketplace plugin named `odoo` in core's
 * directory (`/addons/directory?runs_on=desktop`) whose first credential carries `oauth_app`. The spec skips with the
 * reason when one is missing (a missing Claude Code binary fails instead); it creates and deletes only its throwaway user and that user's own `oauth2_app` records.
 *
 * Proves: the picker's "What it needs" names the application; Add leaves the composer row "odoo needs <app>." with
 * Authorize; Odoo's login and consent in a Playwright Chromium, core's web callback and `cinna://oauth-done` connect
 * it (the record is ready on core and attached, the Credentials tab names the application); a Remove leaves a record
 * the person attached by Authorize; after a manual detach and a second Add the ready record is attached silently (no
 * prompt) and the next Remove releases it. The `odoo` plugin is the superuser's only (marketplace access is per
 * account): the spec then runs as the superuser and deletes just the one record id it created.
 *
 * Also proves the plugin's own `odoo_rpc.py` works on what the Claude engine is given, under the `CINNA_SLOTS_*` names
 * alone: the kit agent runs on Claude (API Token mode on a dummy key) with `claudeEnvGate.cjs` in capture mode as its
 * binary. The gate receives the environment desktop builds for the engine, sends no prompt on, and runs `whoami` and a
 * partner `search_read` with every `CINNA_CREDENTIALS_*` name removed; both match a direct RPC read. The script is
 * run from the app's plugin cache with the agent folder as cwd, and reaches Odoo at `host.docker.internal:9066`.
 * Not proved: a model using the plugin's tools, or what Claude Code's own subprocess scrub leaves for Bash
 * (`live-plugin-credentials-odoo.spec.ts`, billed).
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null
const WEB = (process.env.CINNA_E2E_WEB_URL ?? 'http://localhost:5173').replace(/\/+$/, '')
const ODOO = (process.env.CINNA_E2E_ODOO_URL ?? 'http://localhost:9066').replace(/\/+$/, '')
const PLUGIN = 'odoo'
/** What the engine's environment must hold for the plugin's scripts. */
const REQUIRED_ENV = ['CINNA_SLOTS_FILE', 'CINNA_SLOTS_REFRESH_URL', 'CINNA_SLOTS_BEARER']
/** Never sent anywhere: the gate replaces it and the base URL for the binary it starts. */
const DUMMY_KEY = 'sk-ant-e2e-dummy-not-a-key'
const TAG = `${Date.now()}-${randomBytes(3).toString('hex')}`
const AGENT = `Odoo plugin ${TAG.slice(-6)}`

async function api(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const live = config as LiveCinnaConfig
  const response = await fetch(`${live.serverUrl}/api/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

/** The demo user's id and name and the partner names, as Odoo reports them (JSON-RPC, database `odoo`). Throws. */
async function odooFacts(): Promise<{ uid: number; userName: string; partners: string[] }> {
  const call = async (service: string, method: string, args: unknown[]): Promise<unknown> => {
    const response = await fetch(`${ODOO}/jsonrpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: 1 }) })
    const body = (await response.json()) as { result?: unknown; error?: { message?: string } }
    if (body.error) throw new Error(`Odoo RPC ${service}.${method}: ${body.error.message ?? 'error'}`)
    return body.result
  }
  const uid = await call('common', 'login', ['odoo', 'demo', 'demo'])
  if (typeof uid !== 'number') throw new Error('Odoo RPC login as demo failed')
  const query = (model: string, method: string, args: unknown[], kwargs: object): Promise<unknown> => call('object', 'execute_kw', ['odoo', uid, 'demo', model, method, args, kwargs])
  const me = (await query('res.users', 'read', [[uid]], { fields: ['name'] })) as Array<{ name?: string }>
  const rows = (await query('res.partner', 'search_read', [[]], { fields: ['name'], limit: 2000 })) as Array<{ name?: string | false }>
  const userName = me[0]?.name ?? ''
  const partners = rows.flatMap((r) => (typeof r.name === 'string' && r.name.trim() !== '' ? [r.name] : []))
  if (userName === '' || partners.length === 0) throw new Error('Odoo RPC returned no user name or no partners')
  return { uid, userName, partners }
}

/** Every `odoo_rpc.py` of the knowledge skill under the app's plugin cache. */
function odooScripts(userData: string): string[] {
  const root = join(userData, 'marketplace-plugins')
  const entries: Dirent[] = readdirSync(root, { recursive: true, withFileTypes: true })
  return entries.map((e) => join(e.parentPath, e.name)).filter((path) => path.endsWith(join('skills', 'showheroes-odoo-knowledge', 'scripts', 'odoo_rpc.py')))
}

let user: (SharingPerson & { password: string }) | null = null
/** The superuser as the app's account, when the throwaway cannot see the plugin; its pre-existing oauth2_app records are never touched. */
let adminPerson: (SharingPerson & { password: string }) | null = null
let adminBefore = new Set<string>()
let createdByRun: string[] = []
let missing: string | null = null
let slot = ''
let appName = ''

test.describe('plugin credential slots against a real cinna-core and Odoo', () => {
  test.skip(!ENABLED, 'set CINNA_E2E_INTEGRATION=1 and CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD (a superuser on a local cinna-core)')

  test.beforeAll(async () => {
    const live = config as LiveCinnaConfig
    const ready = await preflight(live)
    if (!ready.ok) throw new Error(`live cinna-core not usable: ${ready.reason}`)
    const admin = await signIn(live)
    const directory = await api(admin, '/addons/directory?runs_on=desktop')
    if (directory.status !== 200) throw new Error(`GET /addons/directory: HTTP ${directory.status}`)
    const row = (directory.body.data as Array<{ kind: string; name: string; requires?: { credentials?: Array<{ slot: string; type: string; oauth_app?: { name: string } | null }> } }>)
      .find((r) => r.kind === 'plugin' && r.name === PLUGIN)
    const first = row?.requires?.credentials?.[0]
    if (!row) { missing = `core's directory has no plugin named "${PLUGIN}" yet (waiting for the marketplace sync)`; return }
    if (!first?.oauth_app) { missing = `core's "${PLUGIN}" plugin row has no requires.credentials[0].oauth_app yet (waiting for the marketplace sync)`; return }
    slot = first.slot
    appName = first.oauth_app.name
    const odoo = await fetch(`${ODOO}/web/login`).then((r) => r.status).catch(() => 0)
    if (odoo !== 200) { missing = `Odoo is not answering at ${ODOO} (GET /web/login: ${odoo})`; return }
    const email = `e2e-plugincred-${TAG}@example.com`
    const password = `${randomBytes(18).toString('base64url')}Aa1!`
    const name = 'E2E fixture plugincred (delete me)'
    const made = await api(admin, '/users/', { method: 'POST', body: { email, password, full_name: name, is_active: true, is_superuser: false } })
    if (made.status !== 200) throw new Error(`could not create the throwaway user: HTTP ${made.status} ${JSON.stringify(made.body?.detail ?? '')}`)
    const token = await signIn({ ...live, email, password })
    user = { id: made.body.id, email, name, token, password }
    // The throwaway reads the directory its own account sees: a plugin only the superuser can see cannot be added by it.
    const own = await api(token, '/addons/directory?runs_on=desktop')
    const seen = (own.body?.data as Array<{ kind: string; name: string; status?: string; requires?: { credentials?: Array<{ oauth_app?: unknown }> } }> | undefined)?.find((r) => r.kind === 'plugin' && r.name === PLUGIN)
    console.log(`throwaway's directory: HTTP ${own.status}, ${PLUGIN} row ${seen ? `status=${seen.status} oauth_app=${seen.requires?.credentials?.[0]?.oauth_app ? 'set' : 'none'}` : 'absent'}`)
    if (!seen?.requires?.credentials?.[0]?.oauth_app) {
      // Marketplace access is per account: the plugin is the superuser's only. Run as the superuser, touching only the record this run creates.
      const me = await api(admin, '/users/me')
      if (me.status !== 200) throw new Error(`GET /users/me: HTTP ${me.status}`)
      adminPerson = { id: me.body.id, email: live.email, name: me.body.full_name || live.email, token: admin, password: live.password }
      const before = await api(admin, '/credentials/?limit=500')
      adminBefore = new Set(((before.body?.data ?? []) as Array<{ id: string }>).map((c) => c.id))
    }
  })

  test.afterAll(async () => {
    if (!user) return
    const live = config as LiveCinnaConfig
    const results: string[] = []
    if (adminPerson) {
      // Exact ids this run created on the superuser's account, and none that existed before it.
      for (const id of createdByRun.filter((x) => !adminBefore.has(x))) {
        const del = await api(adminPerson.token, `/credentials/${id}`, { method: 'DELETE' })
        const after = await api(adminPerson.token, `/credentials/${id}`)
        results.push(`admin credential ${id}: DELETE ${del.status}, GET ${after.status}`)
      }
    }
    const token = await signIn({ ...live, email: user.email, password: user.password })
    const list = await api(token, '/credentials/?limit=200')
    const own = adminPerson ? [] : ((list.body?.data ?? []) as Array<{ id: string; type: string; owner_id?: string }>)
      .filter((c) => c.type === 'oauth2_app' && c.owner_id === user!.id)
    for (const c of own) {
      const del = await api(token, `/credentials/${c.id}`, { method: 'DELETE' })
      const after = await api(token, `/credentials/${c.id}`)
      results.push(`credential: DELETE ${del.status}, GET ${after.status}`)
    }
    const admin = await signIn(live)
    const del = await api(admin, `/users/${user.id}`, { method: 'DELETE' })
    const after = await api(admin, `/users/${user.id}`)
    results.push(`user: DELETE ${del.status}, GET ${after.status}`)
    console.log(`plugin credentials cleanup (by exact id): ${results.join('; ')}`)
    user = null
    expect(results.map((r) => r.replace(/ [0-9a-f-]{36}:/, ':'))).toEqual([...createdByRun.filter((x) => !adminBefore.has(x)).map(() => 'admin credential: DELETE 200, GET 404'), ...own.map(() => 'credential: DELETE 200, GET 404'), 'user: DELETE 200, GET 404'])
  })

  test('Add the odoo plugin: composer row, Authorize through Odoo, connected; Remove releases the silently attached record', async ({}, testInfo) => {
    test.skip(missing !== null, missing ?? '')
    test.setTimeout(6 * 60_000)
    const binary = claudeBinary()
    if (binary === null) throw new Error('no Claude Code binary (set CINNA_E2E_CLAUDE_PATH, or install ~/.local/bin/claude): the plugin script step cannot run')
    const live = config as LiveCinnaConfig
    const person = adminPerson ?? (user as SharingPerson & { password: string })
    const fixture: TeamFixtureBase = { server: live.serverUrl, tag: TAG, admin: { id: '', token: '' }, people: { a: person, b: person, c: person } }
    const app = new PersonApp('a', person, makeSandbox(), fixture, {}, [join(repoRoot, 'e2e', 'fixtures', 'openExternalRecorder.cjs')])
    const opened = async (): Promise<string[]> => {
      const seen = await app.electronApp.evaluate(() => {
        const g = globalThis as unknown as { __cinnaOpenedUrls?: string[]; __cinnaOpenExternalRecorded?: boolean }
        return g.__cinnaOpenExternalRecorded ? [...(g.__cinnaOpenedUrls ?? [])] : null
      })
      if (seen === null) throw new Error('openExternalRecorder.cjs is not loaded in main: Authorize would open a real browser')
      return seen
    }
    const attachments = (id: string) => app.page.evaluate(async (agentId) => {
      const r = await window.api.serviceCredentials.attachments(agentId)
      return r.ok ? r.value.map((a) => ({ ref: a.ref, state: a.state })) : r.message
    }, id)
    let browser: Browser | null = null
    let finished = false
    let agent = { id: '', path: '' }
    let credentialId = ''
    const gate = writeClaudeEnvGate(app.sandbox.root, binary, REQUIRED_ENV, { capture: true })
    try {
      await test.step('a signed-in desktop and a kit agent', async () => {
        await app.setUp()
        await app.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
        const rootId = await app.rootId()
        agent = await app.page.evaluate(async (input) => {
          const a = await window.api.localAgents.create(input)
          const done = await window.api.localAgents.markGuidedBuildDone(a.id)
          if (!done.ok) throw new Error(done.message)
          return { id: a.id, path: a.path }
        }, { rootId, name: AGENT, description: 'Reads Odoo.' })
        const saved = await app.page.evaluate(async (id) => {
          const got = await window.api.localAgents.get(id)
          if (!got.ok) return got.message
          const stamp = got.value.stamps['cinna-agent.json']
          if (!stamp) return 'the kit agent has no manifest stamp'
          const r = await window.api.localAgents.updateField({
            agentId: id,
            update: { field: 'runtime', value: { engine: 'claude', credential: null, modelId: 'claude-haiku-5-5', complexity: null, runsOn: { kind: 'engine', engine: 'claude' } } },
            expectedStamp: stamp
          })
          return r.ok ? 'ok' : r.message
        }, agent.id)
        expect(saved).toBe('ok')
        await app.relaunch()
        // API Token mode on a dummy key, untested on purpose: the Claude card is never pressed and nothing can bill.
        await app.page.evaluate(async ({ apiKey, path }) => {
          const { id } = await window.api.providers.upsert({ type: 'anthropic', name: 'E2E Anthropic', apiKey, enabled: true })
          await window.api.settings.set('localAgentsDefaultEngine', 'claude')
          await window.api.settings.set('localAgentsClaudePath', path)
          await window.api.settings.set('claudeApiCredentialId', id)
          await window.api.settings.set('claudeAuthMode', 'api_key')
        }, { apiKey: DUMMY_KEY, path: gate.path })
        await app.page.reload()
        await app.page.getByRole('button', { name: 'Chats', exact: true }).waitFor()
        await syncCredentials(app)
        expect(await opened()).toEqual([])
      })

      await test.step('the picker names the application; Add', async () => {
        await openAgent(app, AGENT)
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await app.page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
        await app.page.getByRole('button', { name: 'Add', exact: true }).click()
        const picker = app.page.getByRole('dialog', { name: `Addons for ${AGENT}` })
        await picker.getByRole('textbox', { name: 'Search addons' }).fill(PLUGIN)
        await picker.getByRole('button', { name: PLUGIN, exact: true }).click()
        const detail = picker.locator('[data-addon-detail]')
        await expect(detail.locator(`[data-credential-need="${slot}"]`)).toContainText(`Signs in with ${appName} after Add`)
        await detail.getByRole('button', { name: new RegExp(`^Add( to ${AGENT}| — runs code on this computer)$`) }).click()
        await expect(detail.getByText('Ready in the next chat')).toBeVisible({ timeout: 90_000 })
        await detail.getByRole('button', { name: 'Done' }).click()
        await expect(picker).toHaveCount(0)
      })

      let consentUrl = ''
      await test.step('the composer row names the application; Authorize opens Odoo’s authorize page', async () => {
        await openAgent(app, AGENT)
        const panel = app.page.getByRole('status', { name: 'Agent status' })
        await expect(panel.getByText(`${PLUGIN} needs ${appName}.`, { exact: true })).toBeVisible({ timeout: 30_000 })
        await panel.getByRole('button', { name: 'Authorize', exact: true }).click()
        await expect(panel.getByText('Finish in your browser.', { exact: true })).toBeVisible()
        await expect.poll(async () => (await opened()).length).toBe(1)
        consentUrl = (await opened())[0]
        const parsed = new URL(consentUrl)
        expect(`${parsed.origin}${parsed.pathname}`).toBe(`${ODOO}/oauth2/authorize`)
        expect(parsed.searchParams.get('redirect_uri')).toBe(`${WEB}/credentials/oauth/callback`)
        const listed = await api(person.token, '/credentials/?limit=200')
        const records = ((listed.body?.data ?? []) as Array<{ id: string; type: string; service_uri: string | null }>)
          .filter((c) => c.type === 'oauth2_app' && !adminBefore.has(c.id))
        expect(records.map((c) => c.service_uri)).toEqual([slot])
        credentialId = records[0].id
        createdByRun.push(credentialId)
      })

      let doneLink = ''
      await test.step('Odoo: log in as demo, Allow; core ends on Open Cinna Desktop', async () => {
        browser = await chromium.launch()
        const page = await (await browser.newContext()).newPage()
        await page.goto(consentUrl)
        if (new URL(page.url()).pathname.startsWith('/web/login')) {
          await page.locator('input[name="login"]').fill('demo')
          await page.locator('input[name="password"]').fill('demo')
          await page.locator('form').filter({ has: page.locator('input[name="password"]') }).locator('button[type="submit"]').first().click()
        }
        const allow = page.getByRole('button', { name: 'Allow', exact: true })
        const link = page.getByRole('link', { name: 'Open Cinna Desktop', exact: true })
        await expect(allow.or(link).first()).toBeVisible({ timeout: 30_000 })
        if (await allow.isVisible()) await allow.click()
        await expect(link).toBeVisible({ timeout: 30_000 })
        doneLink = (await link.getAttribute('href')) ?? ''
        expect(doneLink).toBe(`cinna://oauth-done?credential_id=${credentialId}`)
      })

      await test.step('the link reaches the app: the row clears, the record is attached and ready, the list names the application', async () => {
        await app.electronApp.evaluate(({ app: electronApp }, url) => {
          electronApp.emit('second-instance', { preventDefault() {} }, [process.execPath, url], process.cwd(), {})
        }, doneLink)
        const panel = app.page.getByRole('status', { name: 'Agent status' })
        await expect(panel.getByText(`${PLUGIN} needs ${appName}.`, { exact: true })).toHaveCount(0, { timeout: 20_000 })
        await expect.poll(() => attachments(agent.id)).toEqual([{ ref: credentialId, state: 'ready' }])
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await app.page.getByRole('tablist', { name: 'Agent details', exact: true }).getByRole('tab', { name: 'Credentials', exact: true }).click()
        const item = app.page.getByRole('listitem').filter({ has: app.page.getByRole('img', { name: 'Ready', exact: true }) })
        await expect(item).toHaveCount(1)
        await expect(item).toContainText(appName)
      })

      await test.step('the plugin’s odoo_rpc.py runs on the engine’s environment, CINNA_SLOTS_* names only', async () => {
        expect(await lookup('host.docker.internal', { family: 4 }).then((r) => r.address), 'host.docker.internal resolves to this computer (/etc/hosts)').toBe('127.0.0.1')
        const facts = await odooFacts()
        const resolved = await app.page.evaluate(() => window.api.engine.resolveClaude())
        expect(resolved.state === 'ready' ? resolved.path : resolved.state, 'the app resolved its Claude binary to the env gate').toBe(gate.path)
        const scripts = odooScripts(app.sandbox.userData)
        expect(scripts, 'one cached copy of the plugin script').toHaveLength(1)
        gate.request([
          ['python3', scripts[0], 'whoami'],
          ['python3', scripts[0], 'call', 'res.partner', 'search_read', '[[]]', '{"fields":["name"],"limit":5}']
        ], agent.path)
        await openAgent(app, AGENT)
        await app.page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
        const input = app.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
        await input.fill('Who am I in Odoo?')
        await input.press('Enter')
        await expect.poll(() => gate.captured() !== null, { message: `the gate ran the commands (${JSON.stringify(gate.entries().map((e) => e.event))})`, timeout: 120_000 }).toBe(true)
        const captured = gate.captured()!
        const clean = (text: string): string => redact(text, [live.password, person.password, DUMMY_KEY]).slice(0, 1500)
        const [whoami, partners] = captured.results
        console.log(`plugin script whoami: exit ${whoami.status}\n${clean(`${whoami.stdout}${whoami.stderr}`)}`)
        console.log(`plugin script partners: exit ${partners.status}\n${clean(`${partners.stdout}${partners.stderr}`)}`)
        console.log(`plugin script env names: ${captured.names.join(', ')}`)
        expect(captured.names.filter((n) => n.startsWith('CINNA_CREDENTIALS_'))).toEqual([])
        expect(captured.names).toEqual(expect.arrayContaining(REQUIRED_ENV))
        expect(gate.entries().filter((e) => e.event === 'prompt-forwarded'), 'no prompt was passed on').toEqual([])
        expect(whoami.status, clean(whoami.stderr)).toBe(0)
        expect(JSON.parse(whoami.stdout)).toMatchObject({ uid: facts.uid, user: { name: facts.userName } })
        expect(partners.status, clean(partners.stderr)).toBe(0)
        const names = (JSON.parse(partners.stdout) as Array<{ name?: unknown }>).flatMap((r) => (typeof r.name === 'string' && r.name.trim() !== '' ? [r.name] : []))
        expect(names.length).toBeGreaterThan(0)
        expect(names.filter((n) => !facts.partners.includes(n))).toEqual([])
        // The turn ends on the gate's exit: wait, so Remove is not refused as busy.
        await expect.poll(() => app.page.evaluate(async () => (await Promise.all((await window.api.chat.list()).map((c) => window.api.chat.get(c.id)))).some((c) => !!c?.activeRunId)), { timeout: 60_000 }).toBe(false)
      })

      await test.step('Remove keeps the record Authorize attached; detach it, Add again: attached silently, no prompt; Remove releases it', async () => {
        const entry = await app.page.evaluate(async ({ id, name }) => {
          const listing = await window.api.addons.directory(id, { refresh: false })
          return listing.ok ? (listing.entries.find((e) => e.name === name)?.ref ?? null) : null
        }, { id: agent.id, name: PLUGIN })
        expect(entry).not.toBeNull()
        const remove = () => app.page.evaluate(({ id, ref }) => window.api.addons.remove(id, ref), { id: agent.id, ref: entry! })
        expect(await remove()).toMatchObject({ ok: true })
        // Attached by the person's own Authorize: never touched by a Remove.
        await expect.poll(() => attachments(agent.id)).toEqual([{ ref: credentialId, state: 'ready' }])
        // Detach it by hand (its own group), then Add the plugin again: the account's ready record is attached silently.
        const group = await app.page.evaluate(async (id) => {
          const r = await window.api.serviceCredentials.attachments(id)
          return r.ok ? (r.value[0]?.group ?? null) : null
        }, agent.id)
        expect(group).not.toBeNull()
        const detached = await app.page.evaluate(({ id, group }) => window.api.serviceCredentials.setAttachments(id, group!, []), { id: agent.id, group })
        expect(detached.ok).toBe(true)
        await expect.poll(() => attachments(agent.id)).toEqual([])
        expect(await app.page.evaluate(({ id, ref }) => window.api.addons.add(id, ref), { id: agent.id, ref: entry! })).toMatchObject({ ok: true })
        await expect.poll(() => attachments(agent.id), { timeout: 60_000 }).toEqual([{ ref: credentialId, state: 'ready' }])
        await openAgent(app, AGENT)
        await expect(app.page.getByRole('status', { name: 'Agent status' }).getByRole('button', { name: 'Authorize', exact: true })).toHaveCount(0)
        expect(await remove()).toMatchObject({ ok: true })
        await expect.poll(() => attachments(agent.id), { timeout: 30_000 }).toEqual([])
      })
      finished = true
    } finally {
      await (browser as Browser | null)?.close().catch(() => {})
      if (!finished) {
        try {
          writeFileSync(testInfo.outputPath('screen.yaml'), await app.page.locator('body').ariaSnapshot())
          await app.page.screenshot({ path: testInfo.outputPath('screen.png') })
        } catch {
          // the app may be gone already
        }
      }
      await app.close().catch(() => {})
      if (!finished) testInfo.annotations.push({ type: 'sandbox', description: app.sandbox.root })
      else {
        try { execFileSync('chmod', ['-R', 'u+w', app.sandbox.root], { stdio: 'ignore' }) } catch { /* nothing read-only */ }
        rmSync(app.sandbox.root, { recursive: true, force: true })
      }
    }
  })
})
