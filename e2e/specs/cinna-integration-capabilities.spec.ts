import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { cinnaNoticeDot, openCinnaNotice } from '../fixtures/cinnaNotice'
import { test, expect, makeSandbox, type CinnaApp } from '../fixtures/app'
import { scriptAcpEngine, SCRIPT_MODEL, type ScriptAcpHeld } from '../fixtures/scriptAcpEngine'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, openAgent, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'
import { repoRoot } from '../playwright.config'

/**
 * Capability discovery against a **real** local cinna-core: the NON-fallback path of `capabilities_search`.
 * A scripted agent (no model, nothing billed) calls the real `capabilities_search` / `capabilities_propose` tools over the
 * session's `cinna` MCP server; main asks core's `/api/v1/capabilities/search` and `/resolve`. The sandbox desktop is signed
 * in as the superuser; the spec only reads from core (no install, no credential, nothing to clean up).
 *
 * ```
 * make e2e-integration-capabilities          # CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD of a superuser; optional CINNA_E2E_CAPABILITY_QUERY
 * ```
 * The query defaults to a plugin core's marketplace serves; the spec skips with the reason when core has no plugin row for it.
 *
 * The knowledge check (one `kinds:["knowledge"]` search, which costs core a paid embedding) needs `CINNA_E2E_KNOWLEDGE_QUERY`
 * and skips without it; every other search here asks for `plugin` only.
 *
 * Proves: the chat starts in conversation mode and the search switches it itself (no refusal); the row the agent got is
 * core's own (its `source.id` is `marketplace:<core uuid>`, the directory fallback names the source by its label,
 * `marketplace:<name>`) and equals what core answers to the same request.
 * `capabilities_propose` with that same ref resolves (core says `core-marketplace:<id>` for a plugin, the desktop's
 * directory `core-marketplace-plugin:<id>`) and the card's trusted item carries core's source id. Not proved: an install from the source (it would
 * start a real sign-in on the account), a model choosing the tools.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const config = liveCinnaConfig()
const ENABLED = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null
const QUERY = (process.env.CINNA_E2E_CAPABILITY_QUERY ?? 'odoo').trim()
const TAG = `${Date.now()}-${randomBytes(3).toString('hex')}`
const AGENT = `Capability core ${TAG.slice(-6)}`
const KNOWLEDGE_QUERY = (process.env.CINNA_E2E_KNOWLEDGE_QUERY ?? '').trim()
const CHAT = 'Find me an addon for this.'
const CORE_SOURCE_ID = /^marketplace:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type Row = { ref: string; kind: string; name: string; title: string; source: { type: string; id: string; name: string; trust: string }; requires: { credentials: Array<{ slot: string; type: string; oauth_app?: { name: string } | null }> } }
type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] }
const jsonOf = (held: ScriptAcpHeld): Record<string, any> => {
  const result = (held.params.results as { result: ToolResult }[])[0].result
  return JSON.parse(result.content.find((part) => part.type === 'text')?.text ?? '{}')
}

async function coreGet(token: string, path: string): Promise<{ status: number; body: any }> {
  const live = config as LiveCinnaConfig
  const response = await fetch(`${live.serverUrl}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  return { status: response.status, body: await response.json().catch(() => null) }
}

let adminToken = ''
let person: (SharingPerson & { password: string }) | null = null
let coreRow: Row | null = null
let missing: string | null = null

test.describe('capability discovery against a real cinna-core', () => {
  test.skip(!ENABLED, 'set CINNA_E2E_INTEGRATION=1 and CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD (a superuser on a local cinna-core)')

  test.beforeAll(async () => {
    const live = config as LiveCinnaConfig
    const ready = await preflight(live)
    if (!ready.ok) throw new Error(`live cinna-core not usable: ${ready.reason}`)
    adminToken = await signIn(live)
    const me = await coreGet(adminToken, '/api/v1/users/me')
    if (me.status !== 200) throw new Error(`GET /users/me: HTTP ${me.status}`)
    person = { id: me.body.id, email: live.email, name: me.body.full_name || live.email, token: adminToken, password: live.password }
    const params = new URLSearchParams({ q: QUERY, kinds: 'plugin', runs_on: 'desktop', limit: '10' })
    const search = await coreGet(adminToken, `/api/v1/capabilities/search?${params.toString()}`)
    if (search.status !== 200) { missing = `core has no /api/v1/capabilities/search for this account (HTTP ${search.status})`; return }
    const rows = (search.body?.data ?? []) as Row[]
    coreRow = rows.find((r) => r.kind === 'plugin' && r.name === QUERY) ?? rows.find((r) => r.kind === 'plugin') ?? null
    if (!coreRow) missing = `core's capability search answers no plugin for "${QUERY}"`
  })

  async function scenario(upTo: 'search' | 'propose' | 'knowledge' | 'agent'): Promise<void> {
    const live = config as LiveCinnaConfig
    const row = coreRow as Row
    if (upTo !== 'knowledge' && upTo !== 'agent') expect(row.source.id, 'core names its marketplace by id').toMatch(CORE_SOURCE_ID)
    const fixture: TeamFixtureBase = { server: live.serverUrl, tag: TAG, admin: { id: '', token: '' }, people: { a: person!, b: person!, c: person! } }
    const app = new PersonApp('a', person!, makeSandbox(), fixture, {}, [join(repoRoot, 'e2e', 'fixtures', 'openExternalRecorder.cjs')])
    const fake = await scriptAcpEngine()
    const cinna = (): CinnaApp => ({ page: app.page, sandbox: app.sandbox }) as unknown as CinnaApp
    try {
      await app.setUp()
      await fake.install(cinna())
      const rootId = await app.rootId()
      await app.page.evaluate(async ({ host, model, id, name }) => {
        await window.api.settings.set('autoChatTitles', false)
        const provider = await window.api.providers.upsert({ type: 'ollama', name: 'Capability fixture', baseUrl: host, enabled: true })
        await window.api.chatModes.upsert({ name: 'Default', providerId: provider.id, modelId: model, isDefault: true })
        const agent = await window.api.localAgents.create({ rootId: id, name, description: 'Looks for addons.' })
        const done = await window.api.localAgents.markGuidedBuildDone(agent.id)
        if (!done.ok) throw new Error(done.message)
      }, { host: fake.host, model: SCRIPT_MODEL, id: rootId, name: AGENT })
      await app.relaunch()

      await openAgent(app, AGENT)
      await app.page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
      const input = app.page.getByRole('combobox', { name: 'Type a message...', exact: true })
      await input.fill(CHAT)
      await input.press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(1)
      await expect(cinnaNoticeDot(app.page, 'building_mode')).toHaveCount(0)

      if (upTo === 'agent') {
        // Own agents cost no embedding: core's own row (`own_agents`, trust `own`) must reach the agent, not be dropped as an unknown trust.
        fake.calls[0].release({ tools: [{ name: 'capabilities_search', args: { q: process.env.CINNA_E2E_AGENT_QUERY || 'agent', kinds: ['agent'] } }] })
        await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(1)
        const answer = jsonOf(fake.tools[0])
        expect(answer.status, JSON.stringify(answer)).not.toBe('refused')
        const hits = ((answer.data ?? []) as Row[]).filter((r) => r.kind === 'agent')
        test.skip(hits.length === 0, `this account has no agent the search answers (warnings: ${JSON.stringify(answer.warnings ?? null)})`)
        const own = hits.find((r) => r.source.type === 'own_agents')
        test.skip(!own, `no own-agent row among: ${hits.map((r) => r.source.type).join(', ')}`)
        expect(own!.source.trust).toBe('own')
        fake.tools[0].release({ text: 'Found.' })
        expect(fake.unexpected).toEqual([])
        return
      }
      if (upTo === 'knowledge') {
        // The one knowledge search of this spec: core's own row (`source.type` knowledge_source) through main, not the addon fallback.
        fake.calls[0].release({ tools: [{ name: 'capabilities_search', args: { q: KNOWLEDGE_QUERY, kinds: ['knowledge'] } }] })
        await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(1)
        const answer = jsonOf(fake.tools[0])
        expect(answer.status, JSON.stringify(answer)).not.toBe('refused')
        const hits = ((answer.data ?? []) as Row[]).filter((r) => r.kind === 'knowledge')
        test.skip(hits.length === 0, `core's knowledge search answers no article for the query (warnings: ${JSON.stringify(answer.warnings ?? null)})`)
        const hit = hits[0]
        expect(hit.ref).toMatch(/^knowledge:[0-9a-f-]{36}$/)
        expect(hit.source.type).toBe('knowledge_source')
        const article = await coreGet(adminToken, `/api/v1/capabilities/knowledge-articles/${hit.ref.slice('knowledge:'.length)}`)
        expect(article.status, JSON.stringify(article.body)).toBe(200)
        const text = String(article.body.content ?? '')
        expect(text.length).toBeGreaterThan(0)
        fake.tools[0].release({ tools: [{ name: 'capabilities_propose', args: { ref: hit.ref, reason: 'The article covers the request.' } }] })
        await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(2)
        expect(jsonOf(fake.tools[1]), JSON.stringify(jsonOf(fake.tools[1]))).toMatchObject({ status: 'proposed' })
        fake.tools[1].release({ text: 'Proposed.' })
        const card = app.page.getByRole('group', { name: `Knowledge proposal: ${hit.title}`, exact: true })
        await expect(card).toHaveAttribute('data-capability-card', 'proposed')
        await card.getByRole('button', { name: 'Use in this chat', exact: true }).click()
        await expect(card).toHaveAttribute('data-capability-card', 'ready', { timeout: 30_000 })
        await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(2)
        const sent = fake.calls[1].text
        expect(sent).toContain(`[Cinna] The user wants you to use the knowledge article "${article.body.title ?? hit.title}"`)
        // The article core serves, from `/knowledge-articles/{id}`, inlined (up to 20,000 characters).
        expect(sent).toContain(Array.from(text).slice(0, 60).join(''))
        fake.calls[1].release({ text: 'Read it.' })
        expect(fake.unexpected).toEqual([])
        return
      }
      fake.calls[0].release({ tools: [{ name: 'capabilities_search', args: { q: QUERY, kinds: ['plugin'] } }] })
      await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(1)
      const found = jsonOf(fake.tools[0])
      expect(found.status, JSON.stringify(found)).not.toBe('refused')
      const rows = (found.data ?? []) as Row[]
      const got = rows.find((r) => r.ref === row.ref)
      expect(got, `the agent's rows: ${rows.map((r) => r.ref).join(', ')}`).toBeTruthy()
      // From core: its source id is the marketplace's uuid. The directory fallback would have said `marketplace:<label>`.
      expect(got!.source.id).toBe(row.source.id)
      expect(got!.source.id).toMatch(CORE_SOURCE_ID)
      expect(got!.source).toEqual(row.source)
      expect(got!.requires.credentials).toEqual(row.requires.credentials)
      expect(got!.source.id).not.toBe(`marketplace:${got!.source.name}`)

      if (upTo === 'search') return
      fake.tools[0].release({ tools: [{ name: 'capabilities_propose', args: { ref: row.ref, reason: 'It matches the request.' } }] })
      await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(2)
      expect(jsonOf(fake.tools[1]), JSON.stringify(jsonOf(fake.tools[1]))).toMatchObject({ status: expect.stringMatching(/^(proposed|auto_installing)$/) })
      const status = jsonOf(fake.tools[1]).status as string
      if (status === 'auto_installing') throw new Error('core auto-installed the proposal; this account has the source trusted, so a read-only check is not possible')
      const chatId = await app.page.evaluate(async () => (await window.api.chat.list())[0].id)
      const proposals = await app.page.evaluate((id) => window.api.capabilities.list(id), chatId)
      expect(proposals).toHaveLength(1)
      expect(proposals[0].item?.source).toEqual(row.source)
      expect(proposals[0].item?.source.id).toMatch(CORE_SOURCE_ID)
      // The directory's own ref for the same item: a plugin is `core-marketplace-plugin:<id>` there, `core-marketplace:<id>` in core's row.
      expect(proposals[0].ref.split(':').pop()).toBe(row.ref.split(':').pop())
      await expect(app.page.getByRole('group', { name: `Addon proposal: ${row.title}`, exact: true })).toHaveAttribute('data-capability-card', 'proposed')
      fake.tools[1].release({ text: 'Proposed.' })
      await expect(await openCinnaNotice(app.page, 'building_mode')).toContainText('Switched this chat to building mode')
      expect(fake.unexpected).toEqual([])
    } finally {
      await fake.close()
      await app.close().catch(() => {})
    }
  }

  test('a search in a conversation-mode chat is answered by core, with core’s marketplace source id', async () => {
    test.skip(missing !== null, missing ?? '')
    test.setTimeout(4 * 60_000)
    await scenario('search')
  })

  test('a knowledge search is answered by core, and Use in this chat carries the article text it serves', async () => {
    test.skip(KNOWLEDGE_QUERY === '', 'set CINNA_E2E_KNOWLEDGE_QUERY (each knowledge search costs core a paid embedding)')
    test.setTimeout(4 * 60_000)
    await scenario('knowledge')
  })

  test('an own-agent search is answered by core with trust own', async () => {
    test.setTimeout(4 * 60_000)
    await scenario('agent')
  })

  test('the ref core returned proposes: a card whose trusted item carries core’s marketplace source id', async () => {
    test.skip(missing !== null, missing ?? '')
    test.setTimeout(4 * 60_000)
    await scenario('propose')
  })
})
