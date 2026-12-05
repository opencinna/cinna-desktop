import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { test, expect, makeSandbox } from '../fixtures/app'
import { ANTHROPIC_API_KEY, anthropicKeyProblem, pinClaudeApiProfile, seedAnthropicCredential } from '../fixtures/claudeApiAuth'
import { LIVE_REQUESTED } from '../fixtures/live'
import { claudeBinary } from '../fixtures/liveEngine'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, syncCredentials, openAgent, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'
import { repoRoot } from '../playwright.config'

/**
 * @live (billed, a few cents) — **a Claude agent uses the `odoo` marketplace plugin after Authorize.**
 *
 * The arrange and the sign-in are `cinna-integration-plugin-credentials.spec.ts` (real local cinna-core :8000, real
 * local Odoo :9066 with demo/demo, the matched OAuth application, the superuser fallback, cleanup by exact id).
 * Then three turns in one chat on a kit agent pinned to Claude `claude-haiku-5-5` (`CINNA_E2E_LIVE_MODEL` overrides):
 * "who am I in Odoo", "list 5 partners of type agency", "what fields does a CRM deal have".
 *
 * ```
 * make e2e-integration-plugin-credentials-live          # or:
 * CINNA_E2E_INTEGRATION=1 CINNA_E2E_LIVE=1 npx playwright test -c e2e/playwright.config.ts e2e/specs/live-plugin-credentials-odoo.spec.ts
 * ```
 * Env (names only): `CINNA_E2E_SERVER_URL` / `_EMAIL` / `_PASSWORD` (superuser on the local core), `ANTHROPIC_API_KEY`
 * (workspace-scoped; the run is API Token mode on it), optional `CINNA_E2E_LIVE_MODEL`, `CINNA_E2E_CLAUDE_PATH`,
 * `CINNA_E2E_WEB_URL`, `CINNA_E2E_ODOO_URL`.
 *
 * Proves: Authorize connects; each of the three turns ends without an error row and with a non-empty reply holding no
 * sign-in / credential refusal; turn 1's reply names the Odoo user (as Odoo reports it, else "Demo"). Not proved: that
 * the replies are correct (wording is the model's), that the plugin's tools rather than guesses produced them
 * (the tool calls are logged and counted but only the user name is checked).
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null
const BINARY = claudeBinary()
const ENGINE_OK = ['', 'claude'].includes((process.env.CINNA_E2E_LIVE_ENGINE ?? '').trim())
/** The spec's default model; `CINNA_E2E_LIVE_MODEL` overrides. */
const MODEL = (process.env.CINNA_E2E_LIVE_MODEL ?? '').trim() || 'claude-haiku-5-5'
const PROMPTS = ['Who am I in Odoo?', 'List 5 partners of type agency.', 'What fields does a CRM deal have?']
/** Any of these in a reply or an error row means the plugin was not signed in. */
const SIGN_IN_FAILURE = /needs? (to )?(sign|authori[sz])|not (signed in|authori[sz]ed|connected)|(missing|no|invalid|expired) (credential|token)|unauthori[sz]ed|invalid_grant|\b401\b|access denied/i
const WEB = (process.env.CINNA_E2E_WEB_URL ?? 'http://localhost:5173').replace(/\/+$/, '')
const ODOO = (process.env.CINNA_E2E_ODOO_URL ?? 'http://localhost:9066').replace(/\/+$/, '')
const PLUGIN = 'odoo'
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

/** The demo user's name as Odoo reports it (JSON-RPC, database `odoo`), or none when Odoo will not say. */
async function odooUserName(): Promise<string[]> {
  const call = async (service: string, method: string, args: unknown[]): Promise<unknown> => {
    const response = await fetch(`${ODOO}/jsonrpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: 1 }) })
    return ((await response.json()) as { result?: unknown }).result
  }
  try {
    const uid = await call('common', 'login', ['odoo', 'demo', 'demo'])
    const rows = (await call('object', 'execute_kw', ['odoo', uid, 'demo', 'res.users', 'read', [[uid]], { fields: ['name'] }])) as Array<{ name: string }> | undefined
    return rows?.[0]?.name ? [rows[0].name] : []
  } catch {
    return []
  }
}

let user: (SharingPerson & { password: string }) | null = null
/** The superuser as the app's account, when the throwaway cannot see the plugin; its pre-existing oauth2_app records are never touched. */
let adminPerson: (SharingPerson & { password: string }) | null = null
let adminBefore = new Set<string>()
let createdByRun: string[] = []
let missing: string | null = null
let slot = ''
let appName = ''

test.describe('a Claude agent uses the odoo plugin after Authorize (billed)', () => {
  test.skip(!LIVE_REQUESTED, 'live specs run only through make e2e-one SPEC=<live spec> or make e2e-live')
  test.skip(!ENGINE_OK, 'this spec is Claude only: unset CINNA_E2E_LIVE_ENGINE or set it to claude')
  test.skip(ANTHROPIC_API_KEY === '', 'ANTHROPIC_API_KEY is not set in .env (API Token mode is the only auth this spec uses)')
  test.skip(BINARY === null, 'no Claude Code binary (set CINNA_E2E_CLAUDE_PATH, or install ~/.local/bin/claude)')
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

  test('@live Add the odoo plugin, Authorize through Odoo, then three Claude turns use it', async ({}, testInfo) => {
    test.skip(missing !== null, missing ?? '')
    test.setTimeout(15 * 60_000)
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
        // Claude on the spec's model, pinned in the manifest and as the agent's Runs-on choice.
        const saved = await app.page.evaluate(async ({ id, model }) => {
          const got = await window.api.localAgents.get(id)
          if (!got.ok) return got.message
          const stamp = got.value.stamps['cinna-agent.json']
          if (!stamp) return 'the kit agent has no manifest stamp'
          const r = await window.api.localAgents.updateField({
            agentId: id,
            update: { field: 'runtime', value: { engine: 'claude', credential: null, modelId: model, complexity: null, runsOn: { kind: 'engine', engine: 'claude' } } },
            expectedStamp: stamp
          })
          return r.ok ? 'ok' : r.message
        }, { id: agent.id, model: MODEL })
        expect(saved).toBe('ok')
        await app.relaunch()
        // API Token mode on the .env key: a throwaway HOME has no Claude login, and the card is never pressed (it would start a real login).
        const credentialId = await seedAnthropicCredential(app.page)
        const problem = await anthropicKeyProblem(app.page, credentialId)
        test.skip(problem !== null, problem ?? '')
        await pinClaudeApiProfile(app.page, { binary: BINARY! })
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

      await test.step('the agent runs on the API token, on the spec model', async () => {
        const mode = await app.page.evaluate(() => window.api.settings.getAll().then((all) => all.claudeAuthMode))
        expect(mode).toBe('api_key')
        await openAgent(app, AGENT)
        await app.page.getByRole('button', { name: 'Settings', exact: true }).click()
        await expect(app.page.getByRole('region', { name: 'Runs with' }).getByText(/^Claude Agent runs on the API token /)).toBeVisible()
      })

      const chatState = () => app.page.evaluate(async () => {
        const rows = await window.api.chat.list()
        const chat = rows.length === 1 ? await window.api.chat.get(rows[0].id) : null
        if (!chat) return { chats: rows.length, users: 0, running: false, answers: [] as string[], errors: [] as string[], tools: [] as string[] }
        const users = chat.messages.filter((m) => m.role === 'user')
        let turn = -1
        const answers: string[] = []
        const errors: string[] = []
        const tools: string[] = []
        for (const m of chat.messages) {
          if (m.role === 'user') { turn += 1; answers.push(''); continue }
          if (turn < 0) continue
          if (m.role === 'assistant') {
            answers[turn] = `${answers[turn]}\n${m.content}`.trim()
            for (const p of m.parts ?? []) if (p.kind === 'tool') tools.push(`${turn + 1}:${p.toolName ?? '?'}`)
          }
          if (m.role === 'error') errors.push(`${turn + 1}: ${m.content.slice(0, 400)}`)
        }
        return { chats: rows.length, users: users.length, running: !!chat.activeRunId, answers, errors, tools }
      })

      const asks: string[] = []
      const turnReplies: string[] = []
      await openAgent(app, AGENT)
      await app.page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
      for (const [index, prompt] of PROMPTS.entries()) {
        await test.step(`turn ${index + 1}: ${prompt}`, async () => {
          const input = app.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
          await input.fill(prompt)
          await input.press('Enter')
          const ask = app.page.getByRole('button', { name: 'Allow once', exact: true })
          let outcome = 'running'
          await expect.poll(async () => {
            if (await ask.count() > 0) {
              if (asks.length >= 12) return (outcome = 'too many asks')
              asks.push((await ask.first().locator('xpath=ancestor::div[1]').innerText().catch(() => '')).slice(0, 300))
              await ask.first().click()
              return (outcome = 'answered an ask')
            }
            const state = await chatState()
            if (state.errors.length > 0) return (outcome = `error: ${state.errors[0]}`)
            const answer = state.answers[index] ?? ''
            return (outcome = state.users === index + 1 && !state.running && answer.trim() !== '' ? 'done' : 'running')
          }, { message: `turn ${index + 1} ends, or stops on an error`, timeout: 4 * 60_000, intervals: [1000] }).toMatch(/^(done|error: |too many asks)/)
          expect(outcome, `turn ${index + 1}`).toBe('done')
          const state = await chatState()
          const reply = state.answers[index]
          turnReplies.push(reply)
          console.log(`live-plugin-credentials-odoo turn ${index + 1} reply: ${JSON.stringify(reply.slice(0, 500))}`)
          expect(reply.trim().length).toBeGreaterThan(0)
          expect(reply).not.toMatch(SIGN_IN_FAILURE)
          expect(state.errors).toEqual([])
        })
      }
      console.log(`live-plugin-credentials-odoo asks: ${JSON.stringify(asks)}; tools: ${JSON.stringify((await chatState()).tools)}`)
      await test.step('turn 1 names the user as Odoo reports it', async () => {
        const names = ['Demo', ...(await odooUserName())]
        expect(turnReplies[0].toLowerCase(), `turn 1 mentions one of ${JSON.stringify(names)}`).toMatch(new RegExp(names.map((n) => n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')))
        await app.page.screenshot({ path: `/tmp/plugin-credentials-live-chat-${TAG}.png`, fullPage: true })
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
