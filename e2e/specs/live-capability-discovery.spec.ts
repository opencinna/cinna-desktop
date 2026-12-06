import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { openCinnaNotice } from '../fixtures/cinnaNotice'
import { test, expect, makeSandbox } from '../fixtures/app'
import { ANTHROPIC_API_KEY, anthropicKeyProblem, pinClaudeApiProfile, seedAnthropicCredential } from '../fixtures/claudeApiAuth'
import { LIVE_REQUESTED } from '../fixtures/live'
import { claudeBinary } from '../fixtures/liveEngine'
import { writeClaudeEnvGate } from '../fixtures/claudeEnvGate'
import { redact } from '../fixtures/odooTurnChecks'
import { chatTurns, type TurnMessage } from '../fixtures/chatTurns'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, syncCredentials, openAgent, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'
import { repoRoot } from '../playwright.config'

/**
 * @live (billed, a few cents) — **capability discovery with a real Claude agent: "connect to our company ERP".**
 *
 * NOT RUN by whoever wrote it: it needs a running local cinna-core, a marketplace plugin whose directory row names an
 * `oauth2_app` credential with its OAuth application, that application's ERP running locally, and a workspace-scoped
 * `ANTHROPIC_API_KEY`. The arrange and the sign-in are `live-plugin-credentials-odoo.spec.ts` /
 * `cinna-integration-plugin-credentials.spec.ts` (throwaway user or the superuser, API Token mode on the key,
 * `claudeEnvGate`, exact-id cleanup). The scripted twin is `capability-discovery.spec.ts`.
 *
 * Two Claude turns (the cap stays three, and the test fails rather than let a fourth start) in one chat of a kit agent pinned to `claude-haiku-5-5` (`CINNA_E2E_LIVE_MODEL`
 * overrides), and the test fails rather than let a fourth start:
 *  1. the person says "connect to our company ERP"; the agent calls `capabilities_search` in a conversation-mode chat,
 *     which switches the chat to building mode itself (status line, no refusal, no button), then `capabilities_propose`;
 *     the card appears; the test clicks Install, then Sign in (main opens the system browser itself for a single matched
 *     application), completes the consent in a headless Chromium and hands the `cinna://oauth-done` link to the app;
 *     the card reads Installed
 *  2. the `[Cinna] The user installed …` continuation turn: the agent replies, no credential error in the reply
 *
 * ```
 * make e2e-capability-discovery-live          # or:
 * CINNA_E2E_INTEGRATION=1 CINNA_E2E_LIVE=1 CINNA_E2E_LIVE_ENGINE=claude npx playwright test -c e2e/playwright.config.ts e2e/specs/live-capability-discovery.spec.ts
 * ```
 * Env (names only): `CINNA_E2E_SERVER_URL` / `_EMAIL` / `_PASSWORD` (superuser on the local core), `ANTHROPIC_API_KEY`
 * (workspace-scoped), optional `CINNA_E2E_LIVE_MODEL`, `CINNA_E2E_CLAUDE_PATH`, `CINNA_E2E_WEB_URL`, `CINNA_E2E_ERP_URL`
 * (default http://localhost:9066), `CINNA_E2E_ERP_LOGIN` / `_PASSWORD` (the consent page's login), `CINNA_E2E_ERP_PLUGIN`
 * (the plugin's directory name; default: the one plugin whose directory row names an OAuth application).
 *
 * Proves (given a model that follows the tool descriptions): search switches the chat to building mode; a proposal card
 * with the catalog's data and the agent's reason; Install + Sign in end in an attached, ready credential and an
 * "Installed" card; the continuation reaches the agent, whose reply holds no credential error. Not proved: that the
 * agent then uses the plugin well, nor which plugin a different model would pick. Every turn's reply and tool names
 * are logged (redacted) before anything is judged.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null
const BINARY = claudeBinary()
const ENGINE_OK = ['', 'claude'].includes((process.env.CINNA_E2E_LIVE_ENGINE ?? '').trim())
/** The spec's default model; `CINNA_E2E_LIVE_MODEL` overrides. */
const MODEL = (process.env.CINNA_E2E_LIVE_MODEL ?? '').trim() || 'claude-haiku-5-5'
const TURN_CAP = 3
/** The knowledge test's query; the test skips without it (each knowledge search costs core a paid embedding). */
const KNOWLEDGE_QUERY = (process.env.CINNA_E2E_KNOWLEDGE_QUERY ?? '').trim()
/** Words a reply uses when the credential did not reach the agent. */
const CREDENTIAL_ERROR = /not[_ ]linked|credentials? (is|are) (missing|not)|could not (read|find) (the )?credentials?|unauthori[sz]ed|invalid[_ ]token/i
/** What the engine's environment must hold for the plugin's scripts: the delivered file and the token refresh. */
const REQUIRED_ENV = ['CINNA_SLOTS_FILE', 'CINNA_SLOTS_REFRESH_URL', 'CINNA_SLOTS_BEARER']
const WEB = (process.env.CINNA_E2E_WEB_URL ?? 'http://localhost:5173').replace(/\/+$/, '')
const ERP = (process.env.CINNA_E2E_ERP_URL ?? 'http://localhost:9066').replace(/\/+$/, '')
const ERP_LOGIN = process.env.CINNA_E2E_ERP_LOGIN ?? 'demo'
const ERP_PASSWORD = process.env.CINNA_E2E_ERP_PASSWORD ?? 'demo'
/** The plugin's directory name: `CINNA_E2E_ERP_PLUGIN`, else the one whose row names an OAuth application. */
let PLUGIN = (process.env.CINNA_E2E_ERP_PLUGIN ?? '').trim()
const TAG = `${Date.now()}-${randomBytes(3).toString('hex')}`
const AGENT = `Capability agent ${TAG.slice(-6)}`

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
/** The superuser as the app's account, when the throwaway cannot see the plugin; its pre-existing oauth2_app records are never touched. */
let adminPerson: (SharingPerson & { password: string }) | null = null
let adminBefore = new Set<string>()
let createdByRun: string[] = []
let missing: string | null = null
let slot = ''
/** The target plugin's directory title, and the prompt built from it: the spec names the system the way a person would, from the row. */
let title = ''
let prompt = ''
let appName = ''

test.describe('capability discovery with a Claude agent (billed)', () => {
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
    const plugins = (directory.body.data as Array<{ kind: string; name: string; title?: string; requires?: { credentials?: Array<{ slot: string; type: string; oauth_app?: { name: string } | null }> } }>)
      .filter((r) => r.kind === 'plugin')
    const named = plugins.filter((r) => PLUGIN === '' ? r.requires?.credentials?.length === 1 && r.requires.credentials[0].type === 'oauth2_app' && !!r.requires.credentials[0].oauth_app : r.name === PLUGIN)
    if (PLUGIN === '' && named.length > 1) { missing = `several plugins name an OAuth application (${named.map((r) => r.name).join(', ')}): set CINNA_E2E_ERP_PLUGIN`; return }
    const row = named[0]
    if (row) PLUGIN = row.name
    const first = row?.requires?.credentials?.[0]
    if (!row) { missing = `core's directory has no ERP plugin with an OAuth application${PLUGIN ? ` named "${PLUGIN}"` : ''} yet (waiting for the marketplace sync)`; return }
    if (!first?.oauth_app) { missing = `core's "${PLUGIN}" plugin row has no requires.credentials[0].oauth_app yet (waiting for the marketplace sync)`; return }
    slot = first.slot
    title = (row.title ?? '').trim() || row.name
    prompt = `Please connect to our ${title} so you can look up partners there.`
    appName = first.oauth_app.name
    const erp = await fetch(`${ERP}/web/login`).then((r) => r.status).catch(() => 0)
    if (erp !== 200) { missing = `the ERP is not answering at ${ERP} (GET /web/login: ${erp})`; return }
    const email = `e2e-capdisc-${TAG}@example.com`
    const password = `${randomBytes(18).toString('base64url')}Aa1!`
    const name = 'E2E fixture capdisc (delete me)'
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

  test('@live “connect to our company ERP”: search switches to building mode, proposal, Install, Sign in, continuation (2 Claude turns)', async ({}, testInfo) => {
    if (missing !== null) throw new Error(`preflight: ${missing}`)
    test.setTimeout(25 * 60_000)
    const live = config as LiveCinnaConfig
    const person = adminPerson ?? (user as SharingPerson & { password: string })
    const fixture: TeamFixtureBase = { server: live.serverUrl, tag: TAG, admin: { id: '', token: '' }, people: { a: person, b: person, c: person } }
    const app = new PersonApp('a', person, makeSandbox(), fixture, {}, [join(repoRoot, 'e2e', 'fixtures', 'openExternalRecorder.cjs')])
    const opened = async (): Promise<string[]> => {
      const seen = await app.electronApp.evaluate(() => {
        const g = globalThis as unknown as { __cinnaOpenedUrls?: string[]; __cinnaOpenExternalRecorded?: boolean }
        return g.__cinnaOpenExternalRecorded ? [...(g.__cinnaOpenedUrls ?? [])] : null
      })
      if (seen === null) throw new Error('openExternalRecorder.cjs is not loaded in main: Sign in would open a real browser')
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
    // Turn 1 has no plugin yet, so no slot variables: the gate requires nothing then and is rewritten with REQUIRED_ENV before the continuation's process starts.
    const gate = writeClaudeEnvGate(app.sandbox.root, BINARY!, [])
    try {
      await test.step('a signed-in desktop and a kit agent on Claude (API Token mode)', async () => {
        await app.setUp()
        await app.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
        const rootId = await app.rootId()
        agent = await app.page.evaluate(async (input) => {
          const a = await window.api.localAgents.create(input)
          const done = await window.api.localAgents.markGuidedBuildDone(a.id)
          if (!done.ok) throw new Error(done.message)
          return { id: a.id, path: a.path }
        }, { rootId, name: AGENT, description: 'Works with the company ERP.' })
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
        const keyId = await seedAnthropicCredential(app.page)
        const problem = await anthropicKeyProblem(app.page, keyId)
        if (problem !== null) throw new Error(`preflight: ${problem}`)
        await pinClaudeApiProfile(app.page, { binary: gate.path })
        await app.page.reload()
        await app.page.getByRole('button', { name: 'Chats', exact: true }).waitFor()
        await syncCredentials(app)
        expect(await opened()).toEqual([])
        const binary = await app.page.evaluate(() => window.api.engine.resolveClaude())
        expect(binary.state === 'ready' ? binary.path : binary.state, 'the app resolved its Claude binary to the env gate').toBe(gate.path)
      })

      const chatState = async () => {
        const raw = await app.page.evaluate(async () => {
          const rows = await window.api.chat.list()
          const chat = rows.length === 1 ? await window.api.chat.get(rows[0].id) : null
          return { chats: rows.length, running: !!chat?.activeRunId, messages: chat ? chat.messages : [] }
        })
        const split = chatTurns(raw.messages as TurnMessage[])
        return { chats: raw.chats, running: raw.running, ...split }
      }

      const secrets = [ANTHROPIC_API_KEY, live.password, person.password]
      const clean = (text: string, max: number): string => redact(text, secrets).slice(0, max)
      const asks: string[] = []
      const turns: Array<{ outcome: string; answer: string; errors: string[]; tools: string[] }> = []
      /** Waits for turn `index` (0-based) to end, answering permission asks; logs it (redacted) whatever happens. Never starts a fourth turn. */
      const finishTurn = async (index: number): Promise<void> => {
        let outcome = 'running'
        try {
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
            if (state.turns > TURN_CAP) return (outcome = `error: ${state.turns} turns started, the cap is ${TURN_CAP}`)
            if (state.errors.length > 0) return (outcome = `error: ${clean(state.errors[0], 400)}`)
            return (outcome = state.turns === index + 1 && !state.running && (state.answers[index] ?? '').trim() !== '' ? 'done' : 'running')
          }, { message: `turn ${index + 1} ends, or stops on an error`, timeout: 4 * 60_000, intervals: [1000] }).toMatch(/^(done|error: |too many asks)/)
        } finally {
          const state = await chatState()
          const turn = { outcome, answer: state.answers[index] ?? '', errors: state.errors, tools: state.tools.filter((t) => t.startsWith(`${index + 1}:`)) }
          turns.push(turn)
          console.log(`live-capability-discovery turn ${index + 1}: ${JSON.stringify({ outcome: clean(turn.outcome, 600), answer: clean(turn.answer, 2000), errors: turn.errors.map((e) => clean(e, 400)), tools: turn.tools })}`)
          // A turn that did not end cleanly explains itself: the last of the main process's log (redacted).
          if (outcome !== 'done') {
            const tail = app.mainLog().split('\n').slice(-60).join('\n')
            console.log(`live-capability-discovery turn ${index + 1}: main log tail (redacted)\n${clean(tail, 6000)}\nrunning=${state.running} turns=${state.turns} tools=${JSON.stringify(state.tools)}`)
          }
        }
        expect(clean(outcome, 600), `turn ${index + 1}`).toBe('done')
      }
      const card = app.page.getByRole('group', { name: /^Addon proposal: / })

      await test.step('turn 1: “connect to our company ERP” — the search switches the chat to building mode, the agent proposes; the card shows the catalog’s facts', async () => {
        await openAgent(app, AGENT)
        await app.page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
        const input = app.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
        await input.fill(prompt)
        await input.press('Enter')
        await finishTurn(0)
        await expect(app.page.locator('[data-capability-search="conversation_mode"]'), 'no refusal in a conversation-mode chat').toHaveCount(0)
        await expect(app.page.getByRole('button', { name: 'Switch to building', exact: true })).toHaveCount(0)
        await expect(await openCinnaNotice(app.page, 'building_mode'), 'a model that never searched fails here').toContainText('Switched this chat to building mode')
        await expect(card).toHaveCount(1, { timeout: 15_000 })
        await expect(card).toHaveAttribute('data-capability-card', 'proposed')
        // A model that proposes another item for an ambiguous prompt is a spec problem, not a product one: say so before the checks that follow.
        const proposed = (await card.getAttribute('aria-label')) ?? (await card.innerText()).split('\n')[0]
        if (!proposed.toLowerCase().includes(title.toLowerCase()) && !proposed.toLowerCase().includes(PLUGIN.toLowerCase())) {
          throw new Error(`spec problem, not a product failure: the agent proposed "${clean(proposed, 200)}" instead of the target plugin "${PLUGIN}" (title "${title}"); the prompt "${clean(prompt, 300)}" did not single it out`)
        }
        await expect(card.locator('[data-capability-reason]')).toContainText('Agent:')
        await expect(card).toContainText(PLUGIN)
        await expect(card.getByRole('button', { name: 'Install', exact: true })).toBeVisible()
      })

      let consentUrl = ''
      let connectedBefore = false
      await test.step('Install, then Sign in: the system browser opens the ERP’s authorize page', async () => {
        // Same launcher path and log: the engine's next process (started once the install ends) is gated on the slot variables.
        writeClaudeEnvGate(app.sandbox.root, BINARY!, REQUIRED_ENV)
        await card.getByRole('button', { name: 'Install', exact: true }).click()
        // A credential for the slot may already be connected (the superuser's own): the card then goes straight to ready and Sign in is skipped.
        // Kept rather than deleted on purpose: a pre-existing record is never this run's to remove.
        await expect.poll(async () => card.getAttribute('data-capability-card'), { timeout: 120_000 }).toMatch(/^(needs_signin|ready)$/)
        connectedBefore = (await card.getAttribute('data-capability-card')) === 'ready'
        if (connectedBefore) { console.log('live-capability-discovery: a connected credential already existed, so the card went installing -> ready and Sign in is skipped'); return }
        // Main starts the one sign-in itself when a single application serves the slot; else press the card's button.
        const started = await expect.poll(async () => (await opened()).length, { timeout: 20_000 }).toBe(1).then(() => true, () => false)
        if (!started) {
          await card.getByRole('button', { name: new RegExp(`^Sign in to ${appName}$`) }).click()
          await expect.poll(async () => (await opened()).length).toBe(1)
        }
        consentUrl = (await opened())[0]
        const parsed = new URL(consentUrl)
        expect(`${parsed.origin}${parsed.pathname}`).toBe(`${ERP}/oauth2/authorize`)
        expect(parsed.searchParams.get('redirect_uri')).toBe(`${WEB}/credentials/oauth/callback`)
        const listed = await api(person.token, '/credentials/?limit=200')
        const records = ((listed.body?.data ?? []) as Array<{ id: string; type: string; service_uri: string | null }>)
          .filter((c) => c.type === 'oauth2_app' && !adminBefore.has(c.id))
        expect(records.map((c) => c.service_uri)).toEqual([slot])
        credentialId = records[0].id
        createdByRun.push(credentialId)
      })

      let doneLink = ''
      await test.step('the ERP: log in, Allow; core ends on Open Cinna Desktop', async () => {
        if (connectedBefore) return
        browser = await chromium.launch()
        const page = await (await browser.newContext()).newPage()
        await page.goto(consentUrl)
        if (new URL(page.url()).pathname.startsWith('/web/login')) {
          await page.locator('input[name="login"]').fill(ERP_LOGIN)
          await page.locator('input[name="password"]').fill(ERP_PASSWORD)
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

      await test.step('the link reaches the app: the card is Installed and the record is attached and ready', async () => {
        if (connectedBefore) {
          await expect(card).toContainText('Installed')
          await expect.poll(() => attachments(agent.id)).toEqual([{ ref: expect.any(String), state: 'ready' }])
          return
        }
        await app.electronApp.evaluate(({ app: electronApp }, url) => {
          electronApp.emit('second-instance', { preventDefault() {} }, [process.execPath, url], process.cwd(), {})
        }, doneLink)
        await expect(card).toHaveAttribute('data-capability-card', 'ready', { timeout: 30_000 })
        await expect(card).toContainText('Installed')
        await expect.poll(() => attachments(agent.id)).toEqual([{ ref: credentialId, state: 'ready' }])
        await expect(await openCinnaNotice(app.page, 'ready')).toContainText('is installed')
      })

      await test.step('turn 2: the continuation — the agent replies without a credential error', async () => {
        await finishTurn(1)
        const state = await chatState()
        expect(state.turns, 'exactly two turns were started').toBe(2)
        expect.soft(turns[1].answer.trim()).not.toBe('')
        expect.soft(turns[1].errors).toEqual([])
        expect.soft(turns[1].answer).not.toMatch(CREDENTIAL_ERROR)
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

  test('@live knowledge: search, propose the best article, Use in this chat, continuation quotes it (2 Claude turns)', async ({}, testInfo) => {
    test.skip(KNOWLEDGE_QUERY === '', 'set CINNA_E2E_KNOWLEDGE_QUERY (the search term for a knowledge article that exists on the local core)')
    test.setTimeout(20 * 60_000)
    const live = config as LiveCinnaConfig
    // The superuser as the app's account: this test creates no credential, so nothing needs cleaning up.
    const admin = await signIn(live)
    const me = await api(admin, '/users/me')
    if (me.status !== 200) throw new Error(`GET /users/me: HTTP ${me.status}`)
    const person: SharingPerson & { password: string } = { id: me.body.id, email: live.email, name: me.body.full_name || live.email, token: admin, password: live.password }
    const fixture: TeamFixtureBase = { server: live.serverUrl, tag: TAG, admin: { id: '', token: '' }, people: { a: person, b: person, c: person } }
    const app = new PersonApp('a', person, makeSandbox(), fixture, {}, [])
    const knowledgeAgent = `Knowledge agent ${TAG.slice(-6)}`
    const gate = writeClaudeEnvGate(app.sandbox.root, BINARY!, [])
    let finished = false
    try {
      await test.step('a signed-in desktop and a kit agent on Claude (API Token mode)', async () => {
        await app.setUp()
        await app.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
        const rootId = await app.rootId()
        const agent = await app.page.evaluate(async (input) => {
          const a = await window.api.localAgents.create(input)
          const done = await window.api.localAgents.markGuidedBuildDone(a.id)
          if (!done.ok) throw new Error(done.message)
          return { id: a.id }
        }, { rootId, name: knowledgeAgent, description: 'Answers from the company knowledge base.' })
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
        const keyId = await seedAnthropicCredential(app.page)
        const problem = await anthropicKeyProblem(app.page, keyId)
        if (problem !== null) throw new Error(`preflight: ${problem}`)
        await pinClaudeApiProfile(app.page, { binary: gate.path })
        await app.page.reload()
        await app.page.getByRole('button', { name: 'Chats', exact: true }).waitFor()
        await syncCredentials(app)
      })

      const secrets = [ANTHROPIC_API_KEY, live.password, person.password]
      const clean = (text: string, max: number): string => redact(text, secrets).slice(0, max)
      const chatState = async () => {
        const raw = await app.page.evaluate(async () => {
          const rows = await window.api.chat.list()
          const chat = rows.length === 1 ? await window.api.chat.get(rows[0].id) : null
          return { chats: rows.length, running: !!chat?.activeRunId, messages: chat ? chat.messages : [] }
        })
        return { chats: raw.chats, running: raw.running, messages: raw.messages as TurnMessage[], ...chatTurns(raw.messages as TurnMessage[]) }
      }
      const asks: string[] = []
      /** Waits for turn `index` (0-based) to end, answering permission asks; logs it (redacted). Fails rather than let a third turn start. */
      const finishTurn = async (index: number): Promise<void> => {
        let outcome = 'running'
        try {
          const ask = app.page.getByRole('button', { name: 'Allow once', exact: true })
          await expect.poll(async () => {
            if (await ask.count() > 0) {
              if (asks.length >= 12) return (outcome = 'too many asks')
              asks.push(clean(await ask.first().locator('xpath=ancestor::div[1]').innerText().catch(() => ''), 300))
              await ask.first().click()
              return (outcome = 'answered an ask')
            }
            const state = await chatState()
            if (state.turns > 2) return (outcome = `error: ${state.turns} turns started, the cap is 2`)
            if (state.errors.length > 0) return (outcome = `error: ${clean(state.errors[0], 400)}`)
            return (outcome = state.turns === index + 1 && !state.running && (state.answers[index] ?? '').trim() !== '' ? 'done' : 'running')
          }, { message: `turn ${index + 1} ends, or stops on an error`, timeout: 4 * 60_000, intervals: [1000] }).toMatch(/^(done|error: |too many asks)/)
        } finally {
          const state = await chatState()
          console.log(`live-capability-discovery knowledge turn ${index + 1}: ${JSON.stringify({ outcome: clean(outcome, 600), answer: clean(state.answers[index] ?? '', 2000), errors: state.errors.map((e) => clean(e, 400)), tools: state.tools.filter((t) => t.startsWith(`${index + 1}:`)) })}`)
        }
        expect(clean(outcome, 600), `turn ${index + 1}`).toBe('done')
      }
      const card = app.page.getByRole('group', { name: /^Knowledge proposal: / })
      let articleTitle = ''

      await test.step('turn 1: search the knowledge base, propose the best article without reading it; the card offers Use in this chat', async () => {
        await openAgent(app, knowledgeAgent)
        await app.page.getByRole('button', { name: `Start a new chat with ${knowledgeAgent}` }).click()
        const input = app.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
        await input.fill(`Search the knowledge base for "${KNOWLEDGE_QUERY}". Propose the single best knowledge article as a card for me to use in this chat. Do not read it yourself.`)
        await input.press('Enter')
        await finishTurn(0)
        await expect(card, 'a model that never proposed a knowledge article fails here').toHaveCount(1, { timeout: 15_000 })
        await expect(card).toHaveAttribute('data-capability-card', 'proposed')
        await expect(card.locator('[data-capability-kind="knowledge"]')).toBeVisible()
        await expect(card.locator('[data-capability-reason]')).toContainText('Agent:')
        articleTitle = (((await card.getAttribute('aria-label')) ?? '').replace(/^Knowledge proposal: /, '')).trim()
        expect(articleTitle).not.toBe('')
        await expect(card.getByRole('button', { name: 'Use in this chat', exact: true })).toBeVisible()
      })

      await test.step('Use in this chat: the card reaches ready and a [Cinna] continuation starts turn 2', async () => {
        await card.getByRole('button', { name: 'Use in this chat', exact: true }).click()
        await expect(card).toHaveAttribute('data-capability-card', 'ready', { timeout: 60_000 })
        await expect.poll(async () => (await chatState()).turns, { message: 'the continuation starts turn 2', timeout: 60_000 }).toBe(2)
      })

      await test.step('turn 2: the reply uses the article', async () => {
        await finishTurn(1)
        const state = await chatState()
        expect(state.turns, 'exactly two turns were started').toBe(2)
        const reply = state.answers[1].toLowerCase()
        expect.soft(state.errors).toEqual([])
        // Robust to wording: a distinctive word of the title (5+ letters), or any 3-word run of the inlined text.
        const words = articleTitle.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 5)
        const inlined = state.messages.filter((m) => m.role !== 'assistant' && /knowledge article/i.test(m.content)).map((m) => m.content.toLowerCase().split(/\s+/)).flat()
        const runs = new Set<string>()
        for (let i = 0; i + 2 < inlined.length; i += 1) runs.add(inlined.slice(i, i + 3).join(' '))
        const usesTitle = words.length > 0 ? words.some((w) => reply.includes(w)) : reply.includes(articleTitle.toLowerCase())
        const usesText = [...runs].some((r) => r.length > 12 && reply.replace(/\s+/g, ' ').includes(r))
        expect(usesTitle || usesText, `the reply mentions "${clean(articleTitle, 120)}" or quotes the article: ${clean(state.answers[1], 600)}`).toBe(true)
        await app.page.screenshot({ path: testInfo.outputPath('chat.png'), fullPage: true })
      })
      finished = testInfo.errors.length === 0
    } finally {
      if (!finished) {
        try {
          writeFileSync(testInfo.outputPath('screen.yaml'), redact(await app.page.locator('body').ariaSnapshot(), [ANTHROPIC_API_KEY, live.password, person.password]))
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
