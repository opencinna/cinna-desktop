import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { test, expect, makeSandbox } from '../fixtures/app'
import { ANTHROPIC_API_KEY, anthropicKeyProblem, pinClaudeApiProfile, seedAnthropicCredential } from '../fixtures/claudeApiAuth'
import { LIVE_REQUESTED } from '../fixtures/live'
import { claudeBinary } from '../fixtures/liveEngine'
import { writeClaudeEnvGate } from '../fixtures/claudeEnvGate'
import { partnerProblems, redact, whoAmIProblems, type TurnTool } from '../fixtures/odooTurnChecks'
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
 * **Before any prompt** (each one fails the test, none skips): `host.docker.internal:9066` (where the OAuth
 * application's `api_base_url` points the plugin's scripts) resolves to this computer and answers; Odoo answers an
 * RPC login with the user's name and partner names; the attached credential is `ready`; the app resolved its Claude
 * binary to `claudeEnvGate.cjs`. That gate stands in front of the real binary and sees the environment the engine
 * really gets: without every `CINNA_SLOTS_*` name it needs, it passes no prompt on, so nothing is billed. It does
 * not see what Claude Code's own subprocess scrub leaves for Bash; the turns show that.
 *
 * Proves: Authorize connects; turn 1's reply holds the Odoo user's name exactly as RPC reports it; turn 2 ran a
 * partner query that succeeded and its reply names a partner RPC returns or says none matched (the demo database has
 * none of ShowHeroes' custom fields); turns 1 and 2 report no connection or credential error; turn 3 replies without
 * an error. Not proved: that the replies are otherwise correct. Every turn's reply and tool calls are logged
 * (redacted) before anything is judged.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null
const BINARY = claudeBinary()
const ENGINE_OK = ['', 'claude'].includes((process.env.CINNA_E2E_LIVE_ENGINE ?? '').trim())
/** The spec's default model; `CINNA_E2E_LIVE_MODEL` overrides. */
const MODEL = (process.env.CINNA_E2E_LIVE_MODEL ?? '').trim() || 'claude-haiku-5-5'
const PROMPTS = ['Who am I in Odoo?', 'List 5 partners of type agency.', 'What fields does a CRM deal have?']
/** What the engine's environment must hold for the plugin's scripts: the delivered file and the token refresh. */
const REQUIRED_ENV = ['CINNA_SLOTS_FILE', 'CINNA_SLOTS_REFRESH_URL', 'CINNA_SLOTS_BEARER']
const WEB = (process.env.CINNA_E2E_WEB_URL ?? 'http://localhost:5173').replace(/\/+$/, '')
const ODOO = (process.env.CINNA_E2E_ODOO_URL ?? 'http://localhost:9066').replace(/\/+$/, '')
/** Odoo as the plugin's scripts reach it (the OAuth application's `api_base_url` on the local core). */
const ODOO_FOR_SCRIPTS = 'http://host.docker.internal:9066'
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

/** The demo user's name and the partner names, as Odoo reports them (JSON-RPC, database `odoo`). Throws. */
async function odooFacts(): Promise<{ userName: string; partners: string[] }> {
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
  return { userName, partners }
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
    if (missing !== null) throw new Error(`preflight: ${missing}`)
    test.setTimeout(20 * 60_000)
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
    let facts = { userName: '', partners: [] as string[] }
    const gate = writeClaudeEnvGate(app.sandbox.root, BINARY!, REQUIRED_ENV)
    try {
      await test.step('preflight: Odoo answers this computer under both names', async () => {
        const address = await lookup('host.docker.internal', { family: 4 }).then((r) => r.address)
        expect(address, 'host.docker.internal resolves to this computer (/etc/hosts)').toBe('127.0.0.1')
        const status = await fetch(`${ODOO_FOR_SCRIPTS}/web/login`).then((r) => r.status)
        expect(status, `GET ${ODOO_FOR_SCRIPTS}/web/login`).toBe(200)
        facts = await odooFacts()
      })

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
        if (problem !== null) throw new Error(`preflight: ${problem}`)
        await pinClaudeApiProfile(app.page, { binary: gate.path })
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

      await test.step('preflight: the credential is ready and the app runs the gated Claude binary', async () => {
        expect(await attachments(agent.id)).toEqual([{ ref: credentialId, state: 'ready' }])
        const binary = await app.page.evaluate(() => window.api.engine.resolveClaude())
        expect(binary.state === 'ready' ? binary.path : binary.state, 'the app resolved its Claude binary to the env gate').toBe(gate.path)
        expect(gate.entries().length, 'the app has run the gate at least once').toBeGreaterThan(0)
      })

      const chatState = () => app.page.evaluate(async () => {
        const rows = await window.api.chat.list()
        const chat = rows.length === 1 ? await window.api.chat.get(rows[0].id) : null
        if (!chat) return { chats: rows.length, users: 0, running: false, answers: [] as string[], errors: [] as string[], tools: [] as TurnTool[][] }
        let turn = -1
        const answers: string[] = []
        const errors: string[] = []
        const tools: TurnTool[][] = []
        const byId = new Map<string, TurnTool>()
        for (const m of chat.messages) {
          if (m.role === 'user') { turn += 1; answers.push(''); tools.push([]); continue }
          if (turn < 0) continue
          if (m.role === 'assistant') {
            answers[turn] = `${answers[turn]}\n${m.content}`.trim()
            for (const p of m.parts ?? []) {
              // A permission card is a `tool` part too; it runs nothing.
              if (p.kind === 'tool' && p.toolName !== 'cinna_permission_request') {
                const command = p.toolInput?.command
                const tool: TurnTool = { name: p.toolName ?? '?', command: typeof command === 'string' ? command : '', result: null, stream: null }
                tools[turn].push(tool)
                if (p.toolId) byId.set(p.toolId, tool)
              }
              const call = p.kind === 'tool_result' && p.toolId ? byId.get(p.toolId) : undefined
              if (call) {
                call.result = `${call.result ?? ''}${p.text}`.slice(0, 20_000)
                if (call.stream !== 'stderr') call.stream = p.toolStream ?? 'stdout'
              }
            }
          }
          if (m.role === 'error') errors.push(`${turn + 1}: ${m.content.slice(0, 400)}`)
        }
        return { chats: rows.length, users: answers.length, running: !!chat.activeRunId, answers, errors, tools }
      })

      const secrets = [ANTHROPIC_API_KEY, live.password, person.password]
      const clean = (text: string, max: number): string => redact(text, secrets).slice(0, max)
      const asks: string[] = []
      const turns: Array<{ outcome: string; answer: string; tools: TurnTool[]; errors: string[] }> = []
      await openAgent(app, AGENT)
      await app.page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
      for (const [index, prompt] of PROMPTS.entries()) {
        await test.step(`turn ${index + 1}: ${prompt}`, async () => {
          let outcome = 'running'
          try {
            const input = app.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
            await input.fill(prompt)
            await input.press('Enter')
            const ask = app.page.getByRole('button', { name: 'Allow once', exact: true })
            await expect.poll(async () => {
              const refused = gate.entries().find((e) => e.event === 'prompt-refused')
              if (refused?.event === 'prompt-refused') return (outcome = `error: the env gate held the prompt back, the engine’s environment lacks ${refused.missing.join(', ')}`)
              if (await ask.count() > 0) {
                if (asks.length >= 12) return (outcome = 'too many asks')
                asks.push(clean(await ask.first().locator('xpath=ancestor::div[1]').innerText().catch(() => ''), 300))
                await ask.first().click()
                return (outcome = 'answered an ask')
              }
              const state = await chatState()
              if (state.errors.length > 0) return (outcome = `error: ${clean(state.errors[0], 400)}`)
              const answer = state.answers[index] ?? ''
              return (outcome = state.users === index + 1 && !state.running && answer.trim() !== '' ? 'done' : 'running')
            }, { message: `turn ${index + 1} ends, or stops on an error`, timeout: 4 * 60_000, intervals: [1000] }).toMatch(/^(done|error: |too many asks)/)
          } finally {
            // Recorded and logged before anything is judged: a billed turn is not run again.
            const state = await chatState()
            const turn = { outcome, answer: state.answers[index] ?? '', tools: state.tools[index] ?? [], errors: state.errors }
            turns.push(turn)
            console.log(`live-plugin-credentials-odoo turn ${index + 1}: ${JSON.stringify({
              outcome: clean(turn.outcome, 600),
              answer: clean(turn.answer, 2000),
              errors: turn.errors.map((e) => clean(e, 400)),
              tools: turn.tools.map((t) => ({ name: t.name, command: clean(t.command, 300), stream: t.stream, result: clean(t.result ?? '', 500) }))
            })}`)
          }
          expect(clean(outcome, 600), `turn ${index + 1}`).toBe('done')
          if (index === 0) {
            // The gate saw this prompt go through: the environment above is the one this engine got.
            expect(gate.entries().some((e) => e.event === 'prompt-forwarded'), 'the turn ran through the env gate').toBe(true)
          }
        })
      }
      const spawned = gate.entries().flatMap((e) => (e.event === 'spawn' && e.missing.length === 0 ? [e.names.join(',')] : []))
      console.log(`live-plugin-credentials-odoo asks: ${JSON.stringify(asks)}; engine env names: ${JSON.stringify([...new Set(spawned)])}`)

      await test.step('turn 1 names the user as Odoo reports it', async () => {
        expect.soft(whoAmIProblems(turns[0].answer, turns[0].tools, facts.userName)).toEqual([])
      })
      await test.step('turn 2 queried partners', async () => {
        expect.soft(partnerProblems(turns[1].answer, turns[1].tools, facts.partners)).toEqual([])
      })
      await test.step('turn 3 answered without an error', async () => {
        expect.soft(turns[2].answer.trim()).not.toBe('')
        expect.soft(turns[2].errors).toEqual([])
        await app.page.screenshot({ path: testInfo.outputPath('chat.png'), fullPage: true })
      })
      finished = testInfo.errors.length === 0
    } finally {
      await (browser as Browser | null)?.close().catch(() => {})
      if (!finished) {
        try {
          writeFileSync(testInfo.outputPath('screen.yaml'), redact(await app.page.locator('body').ariaSnapshot(), [ANTHROPIC_API_KEY, live.password, person.password]))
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
