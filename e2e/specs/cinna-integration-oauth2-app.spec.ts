import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { test, expect, makeSandbox } from '../fixtures/app'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, syncCredentials, openAgent, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'
import { repoRoot } from '../playwright.config'

/**
 * OAuth applications (`oauth2_app`, feature odoo-oauth2-app, V9) end to end on
 * a **real** local cinna-core and a **real** local Odoo with the
 * `showheroes_oauth2_provider` module: no fake core, no fake provider, no
 * model. Authorize on a kit agent's `oauth2_app` slot, Odoo's own login and
 * consent pages in a Playwright Chromium, core's web callback completing the
 * code exchange, and the desktop's own access-token path handing a token that
 * Odoo's XML-RPC accepts as the password.
 *
 * ```
 * npx electron-vite build
 * CINNA_E2E_INTEGRATION=1 npx playwright test -c e2e/playwright.config.ts e2e/specs/cinna-integration-oauth2-app.spec.ts
 * ```
 * (`make e2e-integration-oauth2-app` does both.) Needs `CINNA_E2E_SERVER_URL`
 * / `_EMAIL` / `_PASSWORD` of a **superuser** (from `.env`), core :8000, its
 * web app on `CINNA_E2E_WEB_URL` (default `http://localhost:5173`, core's
 * redirect URI), and Odoo on `CINNA_E2E_ODOO_URL` (default
 * `http://localhost:9066`, database `odoo`, the standard `demo`/`demo` user,
 * "Marc Demo", uid 6). The OAuth application **"Local Odoo (demo)"** must
 * already exist on core and point at that Odoo; the spec skips when it is
 * missing and never creates or deletes one.
 *
 * ## The accounts
 *
 * The superuser creates one throwaway user (`e2e-oauth2app-<tag>@example.com`)
 * and, for the disabled step only, PATCHes the application `enabled:false`,
 * then back to `true` in a `finally` (other users' records on that app read
 * "turned off" for those seconds). The throwaway's own `oauth2_app` records
 * are deleted by id at the end, then the user. Odoo keeps the demo user's
 * grant for the application (consent is remembered per user and app).
 *
 * ## What it proves
 *
 * - Authorize on an `oauth2_app` slot (the composer row with one enabled
 *   application, Finish setup's picker with several) creates the record on
 *   core (the slot's Service URI, the application) and opens Odoo's authorize
 *   URL with PKCE S256 and core's redirect URI (recorded:
 *   `openExternalRecorder.cjs`; no real browser).
 * - Odoo login + Allow → `<web>/credentials/oauth/callback`, which completes
 *   the exchange on core and, for a desktop flow, ends on "Open Cinna Desktop"
 *   with `cinna://oauth-done?credential_id=<id>`. The page's link is handed to
 *   the app as the OS would (`second-instance`), which is what a click does.
 * - The slot is connected (the composer row goes, or Finish setup reads
 *   Connected; the record is attached and `ready`); the profile's Credentials
 *   list names the application and the Odoo user ("Marc Demo").
 * - A kit command (`/run:odoo-check`, no model) reads the record from
 *   `credentials.json` (`identity.sub`, `agent_params.db`), asks Cinna's
 *   loopback token endpoint (`CINNA_CREDENTIALS_TOKEN_URL`, which goes to
 *   core's `POST /external/credentials/{id}/access-token`) and the skill
 *   runtime's `credentials.access_token`, and reads `res.users` 6 over Odoo
 *   XML-RPC with that token as the password.
 * - The application turned off on core: after a sync the attached record is
 *   `app_disabled`, the agent's row says so and offers no Reconnect.
 *
 * Desktop tokens travel through `electronApp.evaluate`, so traces are off.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null
const WEB = (process.env.CINNA_E2E_WEB_URL ?? 'http://localhost:5173').replace(/\/+$/, '')
const ODOO = (process.env.CINNA_E2E_ODOO_URL ?? 'http://localhost:9066').replace(/\/+$/, '')
const APP_NAME = 'Local Odoo (demo)'
const ODOO_USER = 'Marc Demo'

const TAG = `${Date.now()}-${randomBytes(3).toString('hex')}`
const AGENT = `Odoo OAuth ${TAG.slice(-6)}`
const SLOT = 'Odoo'
const DISABLED = 'Its OAuth application is turned off on Cinna. Ask an administrator to turn it back on.'

/** The record from credentials.json, Cinna's token endpoint, the skill helper, then Odoo XML-RPC. */
const ODOO_CHECK = `import json
import os
import sys
import urllib.error
import urllib.request
import xmlrpc.client

from core.cinna_api import credentials

path = os.environ.get("CINNA_CREDENTIALS_PATH", "")
entries = json.load(open(path)) if path else []
apps = [e for e in entries if e.get("type") == "oauth2_app"]
if len(apps) != 1:
    print(f"odoo-check: oauth2_app entries={len(apps)} types={[e.get('type') for e in entries]}")
    sys.exit(3)
entry = apps[0]
data = entry.get("credential_data") or {}
sub = (data.get("identity") or {}).get("sub")
db = (data.get("agent_params") or {}).get("db")
url = os.environ.get("CINNA_CREDENTIALS_TOKEN_URL")
bearer = os.environ.get("CINNA_CREDENTIALS_TOKEN")
if not url or not bearer:
    print("odoo-check: no token endpoint in the environment")
    sys.exit(3)
request = urllib.request.Request(
    f"{url}/{entry['id']}/access-token",
    data=json.dumps({"min_ttl": 300}).encode(),
    headers={"Authorization": f"Bearer {bearer}", "Content-Type": "application/json"},
    method="POST",
)
try:
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=30) as response:
        status, body = response.status, json.loads(response.read())
except urllib.error.HTTPError as error:
    print(f"odoo-check: endpoint HTTP {error.code} {error.read()[:400]!r}")
    sys.exit(3)
token = body.get("access_token") or ""
helper = credentials.access_token(entry["id"])
uid = int(sub) if sub else 6
try:
    rows = xmlrpc.client.ServerProxy("${ODOO}/xmlrpc/2/object").execute_kw(
        db or "odoo", uid, token, "res.users", "read", [[uid]], {"fields": ["login"]}
    )
    login = rows[0]["login"]
except Exception as error:
    login = f"FAILED {type(error).__name__}: {str(error)[:200]}"
try:
    xmlrpc.client.ServerProxy("${ODOO}/xmlrpc/2/object").execute_kw(
        db or "odoo", uid, helper, "res.users", "read", [[uid]], {"fields": ["login"]}
    )
    helper_ok = True
except Exception:
    helper_ok = False
print(f"odoo-check: status={status} token={bool(token)} sub={sub} db={db} helper={helper_ok} login={login}")
`

const CLI_COMMANDS = `commands:
  - name: odoo-check
    description: Get an Odoo token through Cinna and read the signed-in user over XML-RPC.
    command: python scripts/odoo_check.py
`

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
let appId: string | null = null
let missing: string | null = null

test.describe('OAuth application (oauth2_app) against a real cinna-core and Odoo', () => {
  test.skip(!ENABLED, 'set CINNA_E2E_INTEGRATION=1 and CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD (a superuser on a local cinna-core)')

  test.beforeAll(async () => {
    const live = config as LiveCinnaConfig
    const ready = await preflight(live)
    if (!ready.ok) throw new Error(`live cinna-core not usable: ${ready.reason}`)
    const admin = await signIn(live)
    const apps = await api(admin, '/admin/oauth-apps')
    if (apps.status !== 200) throw new Error(`GET /admin/oauth-apps: HTTP ${apps.status}`)
    const app = (apps.body.data as Array<{ id: string; name: string; enabled: boolean }>).find((a) => a.name === APP_NAME)
    if (!app) { missing = `core has no OAuth application named "${APP_NAME}" (create it in the admin registry first)`; return }
    if (!app.enabled) { missing = `"${APP_NAME}" is turned off on core`; return }
    appId = app.id
    const odoo = await fetch(`${ODOO}/web/login`).then((r) => r.status).catch(() => 0)
    if (odoo !== 200) { missing = `Odoo is not answering at ${ODOO} (GET /web/login: ${odoo})`; return }
    const email = `e2e-oauth2app-${TAG}@example.com`
    const password = `${randomBytes(18).toString('base64url')}Aa1!`
    const name = 'E2E fixture oauth2app (delete me)'
    const made = await api(admin, '/users/', { method: 'POST', body: { email, password, full_name: name, is_active: true, is_superuser: false } })
    if (made.status !== 200) throw new Error(`could not create the throwaway user: HTTP ${made.status} ${JSON.stringify(made.body?.detail ?? '')}`)
    const token = await signIn({ ...live, email, password })
    user = { id: made.body.id, email, name, token, password }
  })

  test.afterAll(async () => {
    if (!user) return
    const live = config as LiveCinnaConfig
    const results: string[] = []
    const token = await signIn({ ...live, email: user.email, password: user.password })
    // The throwaway's own records only: it was made for this run, so every oauth2_app record it owns is ours.
    const list = await api(token, '/credentials/?limit=200')
    const own = ((list.body?.data ?? []) as Array<{ id: string; type: string; owner_id?: string }>)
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
    console.log(`oauth2_app cleanup (by exact id): ${results.join('; ')}`)
    user = null
    expect(results).toEqual([...own.map(() => 'credential: DELETE 200, GET 404'), 'user: DELETE 200, GET 404'])
  })

  test('Authorize through real Odoo: Connected, named, a working XML-RPC token, and the turned-off application', async ({}, testInfo) => {
    test.skip(missing !== null, missing ?? '')
    test.setTimeout(6 * 60_000)
    const live = config as LiveCinnaConfig
    const person = user as SharingPerson & { password: string }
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
    let disabled = false
    try {
      await test.step('a signed-in desktop and a kit agent declaring one oauth2_app slot', async () => {
        await app.setUp()
        await app.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
        const rootId = await app.rootId()
        agent = await app.page.evaluate(async (input) => {
          const a = await window.api.localAgents.create(input)
          const done = await window.api.localAgents.markGuidedBuildDone(a.id)
          if (!done.ok) throw new Error(done.message)
          return { id: a.id, path: a.path }
        }, { rootId, name: AGENT, description: 'Reads Odoo.' })
        const manifestPath = join(agent.path, 'cinna-agent.json')
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
        manifest.credentials = [{ name: SLOT, type: 'oauth2_app', service_uri: 'odoo', description: 'The company Odoo.' }]
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
        writeFileSync(join(agent.path, 'scripts', 'odoo_check.py'), ODOO_CHECK)
        writeFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'), CLI_COMMANDS)
        await app.relaunch()
        await syncCredentials(app)
        expect(await opened()).toEqual([])
      })

      let consentUrl = ''
      let usedDialog = false
      await test.step('Authorize creates the record on core and opens Odoo’s authorize page', async () => {
        await openAgent(app, AGENT)
        const panel = app.page.getByRole('status', { name: 'Agent status' })
        const direct = panel.getByRole('button', { name: 'Sign in', exact: true })
        const finish = panel.getByRole('button', { name: 'Finish setup', exact: true })
        await expect(direct.or(finish).first()).toBeVisible()
        if (await direct.isVisible()) {
          // One enabled application: the composer row authorizes it in place.
          await expect(panel.getByText(`${APP_NAME} isn’t connected.`, { exact: true })).toBeVisible()
          await direct.click()
          await expect(panel.getByText('Finish in your browser.', { exact: true })).toBeVisible()
        } else {
          // Several: the composer defers to Finish setup, whose line has the picker.
          await finish.click()
          const dialog = app.page.getByRole('dialog', { name: `Finish setting up ${AGENT}` })
          const line = dialog.getByTestId(`finish-setup-slot-${SLOT}`).getByTestId('authorize-line')
          await line.getByRole('combobox', { name: 'OAuth application' }).selectOption({ label: APP_NAME })
          await line.getByRole('button', { name: 'Sign in', exact: true }).click()
          await expect(line.getByText('Finish in your browser…', { exact: true })).toBeVisible()
          usedDialog = true
        }
        await expect.poll(async () => (await opened()).length, { message: 'Authorize opens the consent page' }).toBe(1)
        consentUrl = (await opened())[0]
        const parsed = new URL(consentUrl)
        expect(`${parsed.origin}${parsed.pathname}`).toBe(`${ODOO}/oauth2/authorize`)
        expect(parsed.searchParams.get('code_challenge_method')).toBe('S256')
        expect(parsed.searchParams.get('redirect_uri')).toBe(`${WEB}/credentials/oauth/callback`)
        const listed = await api(person.token, '/credentials/?limit=200')
        const records = ((listed.body?.data ?? []) as Array<{ id: string; type: string; service_uri: string | null; oauth_app_id?: string | null }>)
          .filter((c) => c.type === 'oauth2_app')
        expect(records.map((c) => ({ service_uri: c.service_uri, oauth_app_id: c.oauth_app_id }))).toEqual([{ service_uri: 'odoo', oauth_app_id: appId }])
        credentialId = records[0].id
      })

      let doneLink = ''
      await test.step('Odoo: log in as demo, Allow; core’s web callback ends on Open Cinna Desktop', async () => {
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
        expect(page.url().startsWith(`${WEB}/credentials/oauth/callback`)).toBe(true)
        doneLink = (await link.getAttribute('href')) ?? ''
        expect(doneLink).toBe(`cinna://oauth-done?credential_id=${credentialId}`)
      })

      await test.step('the link reaches the app: the slot reads Connected and the record is attached and ready', async () => {
        await app.electronApp.evaluate(({ app: electronApp }, url) => {
          electronApp.emit('second-instance', { preventDefault() {} }, [process.execPath, url], process.cwd(), {})
        }, doneLink)
        const panel = app.page.getByRole('status', { name: 'Agent status' })
        if (usedDialog) {
          const dialog = app.page.getByRole('dialog', { name: `Finish setting up ${AGENT}` })
          await expect(dialog.getByTestId(`finish-setup-slot-${SLOT}`).getByText('Connected', { exact: true })).toBeVisible({ timeout: 20_000 })
          await app.page.keyboard.press('Escape')
          await expect(dialog).toHaveCount(0)
        }
        await expect(panel.getByText(`${APP_NAME} isn’t connected.`, { exact: true })).toHaveCount(0, { timeout: 20_000 })
        await expect(panel.getByRole('button', { name: /^(Sign in|Reopen)$/ })).toHaveCount(0)
        await expect.poll(() => attachments(agent.id)).toEqual([{ ref: credentialId, state: 'ready' }])
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await app.page.getByRole('tablist', { name: 'Agent details', exact: true }).getByRole('tab', { name: 'Credentials', exact: true }).click()
        const item = app.page.getByRole('listitem').filter({ has: app.page.getByRole('img', { name: 'Ready', exact: true }) })
        await expect(item).toHaveCount(1)
        await expect(item).toContainText(APP_NAME)
      })

      await test.step('the profile’s Credentials list names the application and the Odoo user', async () => {
        // The user menu (the avatar, the name's initial) → Settings; the profile group's Credentials is the last one.
        await app.page.getByRole('button', { name: 'Chats', exact: true }).click()
        await app.page.getByRole('button', { name: person.name.slice(0, 1), exact: true }).click()
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await app.page.getByRole('button', { name: 'Credentials', exact: true }).last().click()
        // Core names the record after its application, so the name line is the app and the type reads plain "OAuth application".
        await expect(app.page.getByRole('button', { name: `Manage ${APP_NAME}`, exact: true })).toHaveCount(1)
        const row = app.page
        await expect(row.getByText(APP_NAME, { exact: true })).toHaveCount(1)
        await expect(row.getByText('OAuth application', { exact: true })).toHaveCount(1)
        await expect(row.getByText(new RegExp(`^${ODOO_USER} <[^>]+>$`))).toHaveCount(1)
        await expect(row.getByRole('img', { name: 'Ready', exact: true })).toHaveCount(1)
        // The same menu item leaves settings (its sidebar has its own Agents item).
        await app.page.getByRole('button', { name: person.name.slice(0, 1), exact: true }).click()
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await expect(app.page.getByRole('heading', { level: 1, name: 'Credentials', exact: true })).toHaveCount(0)
      })

      await test.step('/run:odoo-check: Cinna’s token endpoint answers, and Odoo XML-RPC takes the token', async () => {
        const chats = async () => (await app.page.evaluate(() => window.api.chat.list())).length
        const before = await chats()
        await openAgent(app, AGENT)
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await app.page.getByRole('tablist', { name: 'Agent details', exact: true }).getByRole('tab', { name: /^Commands/ }).click()
        await app.page.getByRole('listitem').filter({ hasText: '/run:odoo-check' }).getByRole('button', { name: 'Run /run:odoo-check', exact: true }).click()
        await expect.poll(chats, { message: 'Run opens a new chat' }).toBe(before + 1)
        const output = app.page.locator('.chat-transition > :not(.chat-transition-snapshot)').locator('pre code')
        await expect(output).toContainText('odoo-check: ', { timeout: 90_000 })
        await expect(output).toContainText('odoo-check: status=200 token=True sub=6 db=odoo helper=True login=demo')
      })

      await test.step('core turns the application off: the agent’s row says so and offers no Reconnect', async () => {
        const admin = await signIn(live)
        disabled = true
        const off = await api(admin, `/admin/oauth-apps/${appId}`, { method: 'PATCH', body: { enabled: false } })
        expect(off.status, JSON.stringify(off.body?.detail ?? '')).toBe(200)
        await syncCredentials(app)
        await expect.poll(() => attachments(agent.id), { timeout: 20_000 }).toEqual([{ ref: credentialId, state: 'app_disabled' }])
        await openAgent(app, AGENT)
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await app.page.getByRole('tablist', { name: 'Agent details', exact: true }).getByRole('tab', { name: 'Credentials', exact: true }).click()
        const attached = app.page.getByRole('listitem').filter({ has: app.page.getByRole('img', { name: DISABLED, exact: true }) })
        await expect(attached).toHaveCount(1)
        await expect(attached.getByRole('button', { name: /Reconnect|Sign in/ })).toHaveCount(0)
      })
      finished = true
    } finally {
      if (disabled) {
        const admin = await signIn(live)
        const on = await api(admin, `/admin/oauth-apps/${appId}`, { method: 'PATCH', body: { enabled: true } })
        console.log(`re-enabled "${APP_NAME}": HTTP ${on.status} enabled=${on.body?.enabled}`)
      }
      await (browser as Browser | null)?.close().catch(() => {})
      const failed = !finished
      if (failed) {
        try {
          writeFileSync(testInfo.outputPath('screen.yaml'), await app.page.locator('body').ariaSnapshot())
          await app.page.screenshot({ path: testInfo.outputPath('screen.png') })
        } catch {
          // the app may be gone already
        }
      }
      await app.close().catch(() => {})
      if (failed) testInfo.annotations.push({ type: 'sandbox', description: app.sandbox.root })
      else {
        try {
          execFileSync('chmod', ['-R', 'u+w', app.sandbox.root], { stdio: 'ignore' })
        } catch {
          // nothing read-only
        }
        rmSync(app.sandbox.root, { recursive: true, force: true })
      }
    }
  })
})
