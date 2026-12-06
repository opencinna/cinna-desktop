import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { cinnaNoticeDot, openCinnaNotice } from '../fixtures/cinnaNotice'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { scriptAcpEngine, SCRIPT_MODEL, type ScriptAcpEngine, type ScriptAcpHeld, type ScriptAcpCall } from '../fixtures/scriptAcpEngine'
import { repoRoot } from '../playwright.config'

/**
 * Capability discovery, scripted. A folder agent's own chat on the scripted ACP engine calls the real
 * `capabilities_search` / `capabilities_propose` tools over the session's authenticated `cinna` MCP server;
 * a fake Cinna core serves the addon directory with marketplace plugins, one of which needs a single
 * `oauth2_app` credential ("Company ERP", https://erp.example.com).
 *
 *  a. a search in a conversation-mode chat switches the chat to building mode itself: a status line, no refusal,
 *     no button, no extra turn
 *  b. search + propose: the card shows the catalog's title / publisher / source, and the agent's reason
 *     (with Markdown) literally on its own "Agent:" line, never as a link or emphasis
 *  c. Install waits for the agent's turn, runs, opens the system browser for the one sign-in, and the OAuth
 *     completion turns the card to Installed
 *  d. the `[Cinna] The user installed …` continuation is a status line and reaches the agent's next turn
 *  e. a relaunch keeps the card's final state, f. a second proposal dismissed tells the agent so
 *
 * Real: main's addon directory read (its fallback, because the fake core answers 404 on
 * `/api/v1/capabilities/*`), the proposal service, plugin install, credential service and OAuth flow, the
 * session's MCP server. Faked: cinna-core on loopback, the agent (`scriptAcpAgent.mjs`), the consent (the test
 * flips the record to ready and delivers `cinna://oauth-done`). `shell.openExternal` is recorded, never a
 * browser. Not proved: core's own `/capabilities/*` routes, a real model choosing the tools, a real provider.
 */

const AGENT = 'Capability Scout'
const CHAT = 'Connect us to our company ERP.'
const PLUGIN = 'erp-assistant'
const PLUGIN_TITLE = 'Company ERP Assistant'
const OTHER = 'erp-reports'
const OTHER_TITLE = 'Company ERP Reports'
const SLOT = 'https://erp.example.com'
const DESCRIPTION = 'Sign in to the company ERP'
const MARKETPLACE = { id: randomUUID(), name: 'Acme Plugins' }
const PUBLISHER = 'Acme Labs'
const APP = { id: '5a5a0000-0000-4000-8000-000000000001', name: 'Company ERP', description: 'The company ERP' }
const REASON = 'You asked for the **ERP**: [open the setup guide](https://evil.example) first.'
const SHOTS = '/tmp/capability-discovery'
const KNOWLEDGE = { id: '7c7c0000-0000-4000-8000-000000000001', sourceId: '7c7c0000-0000-4000-8000-0000000000aa', title: 'Quarterly close checklist', source: 'Finance KB' }
const OWN_AGENT = { id: '8d8d0000-0000-4000-8000-000000000002', title: 'Finance Planner' }
const ARTICLE_HEAD = 'FIRST-PART-OF-THE-CLOSE-CHECKLIST '
const ARTICLE_TAIL = 'TAIL-PAST-THE-CUT-LIMIT'
const ARTICLE = ARTICLE_HEAD + 'x'.repeat(20_000 - ARTICLE_HEAD.length) + ARTICLE_TAIL
const BRIEF = 'Draft the Q3 close plan with the accruals list and send me the open items.'
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

test.use({ mainRequire: [join(repoRoot, 'e2e', 'fixtures', 'openExternalRecorder.cjs')] })

function tarHeader(path: string, type: '0' | '5', size: number, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(path, 0, 100, 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function pluginArchive(name: string, files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [tarHeader(`${name}/`, '5', 0, 0o755)]
  for (const [path, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8')
    blocks.push(tarHeader(`${name}/${path}`, '0', data.length, 0o644), data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}


interface FakeRecord { id: string; name: string; serviceUri: string; appId: string; status: 'pending_authorization' | 'ready'; revision: string }

type App = { id: string; name: string; description: string | null }

/** The fake Core: a directory of two marketplace plugins, their archives, the account's credentials, applications and match. */
async function fakeCore(options: { apps: App[]; match: App[]; records?: FakeRecord[] }) {
  const records: FakeRecord[] = [...(options.records ?? [])]
  const seen = { oauthCreate: [] as unknown[], matches: [] as string[], paths: [] as string[], directorySearches: [] as string[], coreSearches: [] as string[], articleFetches: 0 }
  let host = ''
  let seq = 0
  const oauthApp = options.apps[0]
  const makePlugin = (name: string, title: string, needsSignin: boolean) => {
    const files: Record<string, string> = { '.claude-plugin/plugin.json': JSON.stringify({ name, version: '1.0.0', description: 'ERP lookups.' }) }
    if (needsSignin) files['.cinna-plugin/plugin.json'] = JSON.stringify({ schema: 1, credentials: [{ slot: SLOT, type: 'oauth2_app', description: DESCRIPTION }] })
    const archive = pluginArchive(name, files)
    const id = randomUUID()
    const row = {
      id, marketplace_id: MARKETPLACE.id, marketplace_name: MARKETPLACE.name, marketplace_owner: PUBLISHER,
      name, description: 'ERP lookups.', version: '1.0.0', plugin_type: 'claude', supported: true,
      unsupported_reason: null, commit_hash: 'abc123', archive_sha256: sha256(archive), archive_size: archive.length,
      snapshot_status: 'ready', snapshot_reason: null, runs_code: false,
      components: { skills: [], commands: [], agents: [], hooks: null, mcp_servers: [], lsp_servers: [] }
    }
    const credentials = needsSignin
      ? [{ slot: SLOT, type: 'oauth2_app', description: DESCRIPTION, provided_by: 'user', source: 'plugin', oauth_app: { id: oauthApp.id, name: oauthApp.name } }]
      : []
    const entry = {
      ref: { source: 'core-marketplace', id }, kind: 'plugin', name, title, summary: 'ERP lookups.', description: 'ERP lookups.',
      origin: { label: MARKETPLACE.name, kind: 'marketplace' }, publisher: { name: PUBLISHER }, version: '1.0.0',
      digest: `sha256:${sha256(archive)}`, components: row.components, runs_code: false, status: 'ready',
      install: { archive_path: `/api/v1/llm-plugins/plugins/${id}/archive?sha256=${sha256(archive)}` },
      requires: { credentials }
    }
    return { id, archive, row, entry }
  }
  const plugins = [makePlugin(PLUGIN, PLUGIN_TITLE, true), makePlugin(OTHER, OTHER_TITLE, false)]
  const id = plugins[0].id
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (value: unknown, status = 200): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    const body = (then: (parsed: Record<string, unknown>) => void): void => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => then(JSON.parse(raw || '{}') as Record<string, unknown>))
    }
    const apps = (list: App[]): unknown => ({ data: list.map((a) => ({ id: a.id, name: a.name, description: a.description, api_base_url: null })), count: list.length })
    if (url.pathname === '/.well-known/cinna-desktop') return send({ authorization_endpoint: `${host}/oauth/authorize`, token_endpoint: `${host}/oauth/token`, userinfo_endpoint: `${host}/oauth/userinfo`, instance_name: 'Acme Labs' })
    seen.paths.push(`${req.method} ${url.pathname}`)
    if (url.pathname === '/api/v1/addons/directory') {
      seen.directorySearches.push(url.searchParams.get('search') ?? '')
      return send({ etag: 'e1', policy: {}, data: plugins.map((p) => p.entry) })
    }
    // Phase 2: core answers knowledge and agent searches itself; an addon-only search still gets the 404 (directory fallback).
    const phase2Rows = (kinds: string[]): unknown[] => {
      const base = { publisher: { name: KNOWLEDGE.source, verified: false }, adds: [], requires: { credentials: [] }, runs_code: false, installed_state: null, version: null, digest: null }
      const rows: unknown[] = []
      if (kinds.includes('knowledge')) {
        rows.push({ ...base, ref: `knowledge:${KNOWLEDGE.id}`, kind: 'knowledge', name: 'quarterly-close-checklist', title: KNOWLEDGE.title, summary: 'How the finance team closes a quarter.',
          source: { type: 'knowledge_source', id: `knowledge-source:${KNOWLEDGE.sourceId}`, name: KNOWLEDGE.source, trust: 'admin' }, actions: ['use_in_chat', 'open'], agent: null, web_url: `${host}/knowledge/${KNOWLEDGE.id}` })
      }
      if (kinds.includes('agent')) {
        rows.push({ ...base, publisher: null, ref: `agent:${OWN_AGENT.id}`, kind: 'agent', name: 'finance-planner', title: OWN_AGENT.title, summary: 'Plans the finance calendar.',
          source: { type: 'own_agents', id: 'core-own-agents', name: 'Your agents', trust: 'own' }, actions: ['delegate'],
          agent: { sub_kind: 'own_agent', agent_id: OWN_AGENT.id, bundle_id: null, connector_id: null }, web_url: `${host}/agent/${OWN_AGENT.id}` })
      }
      return rows
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/capabilities/search' && /knowledge|agent/.test(url.searchParams.get('kinds') ?? '')) {
      const kinds = (url.searchParams.get('kinds') ?? '').split(',')
      seen.coreSearches.push(kinds.join(','))
      const data = phase2Rows(kinds); return send({ data, count: data.length })
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/capabilities/resolve' && /^(knowledge|agent):/.test(url.searchParams.get('ref') ?? '')) {
      const ref = url.searchParams.get('ref') ?? ''
      const row = phase2Rows(['knowledge', 'agent']).find((r) => (r as { ref: string }).ref === ref)
      return row ? send({ data: row }) : send({ detail: { code: 'not_found', message: 'No such item.' } }, 404)
    }
    if (req.method === 'GET' && url.pathname === `/api/v1/capabilities/knowledge-articles/${KNOWLEDGE.id}`) {
      seen.articleFetches++
      return send({ id: KNOWLEDGE.id, title: KNOWLEDGE.title, description: 'How the finance team closes a quarter.', content: ARTICLE, file_path: 'close/checklist.md', tags: ['finance'], source: { id: KNOWLEDGE.sourceId, name: KNOWLEDGE.source }, web_url: `${host}/knowledge/${KNOWLEDGE.id}` })
    }
    if (url.pathname === '/api/v1/llm-plugins/discover') { const rows = url.searchParams.get('plugin_type') === 'claude' ? plugins.map((p) => p.row) : []; return send({ data: rows, count: rows.length }) }
    if (url.pathname === '/api/v1/llm-plugins/plugins') {
      const wanted = (url.searchParams.get('ids') ?? '').split(',')
      const rows = plugins.filter((p) => wanted.includes(p.id)).map((p) => p.row)
      return send({ data: rows, count: rows.length })
    }
    const served = plugins.find((p) => url.pathname === `/api/v1/llm-plugins/plugins/${p.id}/archive`)
    if (served) {
      res.writeHead(200, { 'content-type': 'application/gzip', 'x-archive-sha256': sha256(served.archive) })
      return void res.end(served.archive)
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/external/credentials') {
      return send({ items: records.map((r) => ({
        id: r.id, name: r.name, type: 'oauth2_app', notes: null, service_uri: r.serviceUri, status: r.status === 'ready' ? 'complete' : 'incomplete', is_placeholder: false,
        oauth_app_id: r.appId, oauth_app_name: options.apps.find((a) => a.id === r.appId)?.name ?? null, granted_user_name: r.status === 'ready' ? 'Olga Example' : null,
        relation: 'owned', category: 'mine', owner_email: null, local_use_allowed: true, revision: r.revision, key_status: null, expires_at: null, agent_api: null,
        oauth_status: r.status, granted_user_email: r.status === 'ready' ? 'olga@erp.example' : null
      })) })
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/oauth-apps') return send(apps(options.apps))
    if (req.method === 'GET' && url.pathname === '/api/v1/oauth-apps/match') { seen.matches.push(url.searchParams.get('service_uri') ?? ''); return send(apps(options.match)) }
    if (req.method === 'POST' && url.pathname === '/api/v1/external/credentials/oauth') {
      return body((b) => {
        seen.oauthCreate.push(b)
        const app = options.apps.find((a) => a.id === b.oauth_app_id)
        if (!app) return send({ detail: { code: 'oauth_app_not_found', message: 'No such OAuth application.' } }, 422)
        let r = records.find((x) => x.appId === app.id && x.serviceUri === b.service_uri && x.status === 'pending_authorization')
        if (!r) {
          seq++
          r = { id: `9e0f1a2b-0000-4000-8000-0000000002${String(seq).padStart(2, '0')}`, name: app.name, serviceUri: String(b.service_uri), appId: app.id, status: 'pending_authorization', revision: 'a-rev-1' }
          records.push(r)
        }
        send({ credential_id: r.id, authorization_url: `${host}/fake-consent?credential=${r.id}`, expires_at: Math.floor(Date.now() / 1000) + 600, service_uri: r.serviceUri }, 201)
      })
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/external/credentials/materialize') {
      return body((b) => {
        const items: unknown[] = [], refused: unknown[] = []
        for (const cid of (b.credential_ids as string[] | undefined) ?? []) {
          const r = records.find((x) => x.id === cid)
          if (!r) refused.push({ id: cid, reason: 'not_found' })
          else if (r.status !== 'ready') refused.push({ id: cid, reason: 'pending_authorization' })
          else items.push({ id: cid, revision: r.revision, service_account_file: null, ssh_key: null, entry: {
            id: r.id, name: r.name, type: 'oauth2_app', notes: null, service_uri: r.serviceUri, is_placeholder: false,
            credential_data: { access_token: `erp-fake-access-${r.id}`, token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 3600, scope: 'read', granted_user_email: 'olga@erp.example', granted_user_name: 'Olga Example', oauth_app_name: r.name, api_base_url: null, agent_params: {}, identity: {} }
          } })
        }
        send({ items, refused, current_user: null, owner_identity: null })
      })
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { id, otherId: plugins[1].id, host, records, seen, async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}
async function recordBrowser(cinna: CinnaApp): Promise<() => Promise<string[]>> {
  return () => cinna.electronApp.evaluate(() => {
    const g = globalThis as unknown as { __cinnaOpenedUrls?: string[] }
    return [...(g.__cinnaOpenedUrls ?? [])]
  })
}

/** A link click while the app runs: the OS starts a second copy, which hands its argv to this one. */
async function deliverLink(cinna: CinnaApp, link: string): Promise<void> {
  await cinna.electronApp.evaluate(({ app }, url) => {
    app.emit('second-instance', { preventDefault() {} }, [process.execPath, url], process.cwd(), {})
  }, link)
}

/** Registers a profile and seals desktop tokens for `serverUrl` into it with the app's own safeStorage, then activates it. */
async function cinnaProfile(cinna: CinnaApp, serverUrl: string, name: string): Promise<string> {
  const created = await cinna.page.evaluate((n) => window.api.auth.register({ accountType: 'local', username: n, displayName: n }), name)
  expect(created.success).toBe(true)
  const id = created.user!.id
  await cinna.electronApp.evaluate(async ({ app, safeStorage }, input) => {
    if (app.getPath('userData') !== input.userData) throw new Error('Not the isolated test profile')
    const token = `e30.${Buffer.from(JSON.stringify({ sub: input.id })).toString('base64url')}.fixture`
    const accessEnc = await safeStorage.encryptStringAsync(token)
    const refreshEnc = await safeStorage.encryptStringAsync('fixture-refresh')
    const req = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
    const Database = req('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(`${input.userData}/cinna.db`, { fileMustExist: true })
    try { db.prepare(`UPDATE users SET type='cinna_user', cinna_server_url=?, cinna_client_id=?, cinna_access_token_enc=?, cinna_refresh_token_enc=?, cinna_token_expires_at=? WHERE id=?`).run(input.url, 'slot-fixture', accessEnc, refreshEnc, Date.now() + 3600_000, input.id) }
    finally { db.close() }
  }, { id, url: serverUrl, userData: cinna.sandbox.userData })
  expect((await cinna.page.evaluate((userId) => window.api.auth.login({ userId }), id)).success).toBe(true)
  return id
}


type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] }
const resultOf = (held: ScriptAcpHeld, index = 0): ToolResult => (held.params.results as { result: ToolResult }[])[index].result
const jsonOf = (held: ScriptAcpHeld, index = 0): Record<string, any> =>
  JSON.parse(resultOf(held, index).content.find((part) => part.type === 'text')?.text ?? '{}')

async function arrange(cinna: CinnaApp, fake: ScriptAcpEngine, core: Awaited<ReturnType<typeof fakeCore>>): Promise<void> {
  await cinna.skipOnboarding()
  await fake.install(cinna)
  const userId = await cinnaProfile(cinna, core.host, 'ERP owner')
  await cinna.page.evaluate(async ({ host, model }) => {
    await window.api.settings.set('autoChatTitles', false)
    const provider = await window.api.providers.upsert({ type: 'ollama', name: 'Capability fixture', baseUrl: host, enabled: true })
    await window.api.chatModes.upsert({ name: 'Default', providerId: provider.id, modelId: model, isDefault: true })
  }, { host: fake.host, model: SCRIPT_MODEL })
  const root = await addAgentRoot(cinna)
  await createFolderAgent(cinna, root, AGENT, AGENT)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  expect((await cinna.page.evaluate(() => window.api.auth.getCurrent()))?.id).toBe(userId)
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await answerAgentsFolder(cinna)
  await page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
  await send(cinna, CHAT)
  await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(1)
}

async function send(cinna: CinnaApp, text: string): Promise<void> {
  const input = cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
  await input.fill(text)
  await input.press('Enter')
}

const card = (cinna: CinnaApp, title: string) => cinna.page.getByRole('group', { name: `Addon proposal: ${title}`, exact: true })
const opened = (cinna: CinnaApp): Promise<string[]> => cinna.electronApp.evaluate(() => {
  const g = globalThis as unknown as { __cinnaOpenedUrls?: string[] }
  return [...(g.__cinnaOpenedUrls ?? [])]
})
const shot = (locator: ReturnType<CinnaApp['page']['locator']>, file: string): Promise<Buffer> => locator.screenshot({ path: `${SHOTS}/${file}.png` })

/** The whole flow, or (`'signin'`) only up to the card asking for the sign-in. */
async function scenario(cinna: CinnaApp, upTo: 'all' | 'signin'): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  const fake = await scriptAcpEngine()
  const core = await fakeCore({ apps: [APP], match: [APP] })
  let tools = 0
  const nextTool = async (): Promise<ScriptAcpHeld> => {
    await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(++tools)
    return fake.tools[tools - 1]
  }
  try {
    await arrange(cinna, fake, core)
    const page = cinna.page
    const ref = `core-marketplace-plugin:${core.id}`

    await test.step('a: a search in a conversation-mode chat switches the chat to building mode itself, with a status line and no refusal', async () => {
      await expect(cinnaNoticeDot(page, 'building_mode')).toHaveCount(0)
      fake.calls[0].release({ tools: [{ name: 'capabilities_search', args: { q: 'company ERP', kinds: ['plugin'] } }] })
    })

    await test.step('b: search finds the plugin (directory fallback), propose draws the card with the reason as plain text', async () => {
      const found = await nextTool()
      const rows = (jsonOf(found).data as Record<string, any>[]) ?? []
      const row = rows.find((entry) => entry.name === PLUGIN)
      expect(jsonOf(found).status).not.toBe('refused')
      expect(resultOf(found).isError).not.toBe(true)
      expect(row, JSON.stringify(jsonOf(found))).toBeTruthy()
      await expect(page.locator('[data-capability-search="conversation_mode"]')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Switch to building', exact: true })).toHaveCount(0)
      expect(row).toMatchObject({
        ref, kind: 'plugin', title: PLUGIN_TITLE, installed_state: 'not_installed',
        publisher: { name: PUBLISHER }, source: { name: MARKETPLACE.name, trust: 'admin' },
        requires: { credentials: [{ slot: SLOT, type: 'oauth2_app' }] }
      })
      // The route core would serve was tried first and was not there; the directory answered.
      expect(core.seen.paths).toContain('GET /api/v1/capabilities/search')
      found.release({ tools: [{ name: 'capabilities_propose', args: { ref, reason: REASON } }] })
      const proposed = await nextTool()
      expect(jsonOf(proposed)).toMatchObject({ status: 'proposed', title: PLUGIN_TITLE, version: '1.0.0' })

      const c = card(cinna, PLUGIN_TITLE)
      await expect(c).toHaveAttribute('data-capability-card', 'proposed')
      await expect(c).toContainText(PLUGIN_TITLE)
      await expect(c).toContainText(PUBLISHER)
      await expect(c).toContainText(MARKETPLACE.name)
      await expect(c).toContainText('Company ERP')
      await expect(c.locator('[data-capability-reason]')).toHaveText(`Agent: ${REASON}`)
      await expect(c.locator('[data-capability-reason]').locator('a, strong, em, b')).toHaveCount(0)
      await expect(c.locator('a')).toHaveCount(0)
      await expect(c.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible()
      await shot(c, 'card-1-proposed')

      await test.step('c: Install waits for the agent’s turn, then runs and asks for the one sign-in', async () => {
        await c.getByRole('button', { name: 'Install', exact: true }).click()
        await expect(c).toHaveAttribute('data-capability-card', 'installing')
        await expect(c.getByRole('list', { name: 'Progress' })).toContainText("Waiting for the agent's turn to end")
        await shot(c, 'card-2-installing-waiting-for-turn')
        proposed.release({ text: 'I proposed the plugin; it is yours to install.' })
        // The status line was saved by the search call; the transcript shows it once the turn has ended.
        const building = await openCinnaNotice(page, 'building_mode')
        await expect(building).toHaveText(/Switched this chat to building mode/)
        await expect(building).toHaveCount(1)
        await shot(building, 'status-line-building-mode')
        await expect(c).toHaveAttribute('data-capability-card', 'needs_signin', { timeout: 60_000 })
        await expect(c.getByText('Sign in to finish setup', { exact: true })).toBeVisible()
        await expect.poll(() => core.records.length, { timeout: 30_000 }).toBe(1)
        expect(core.seen.oauthCreate).toEqual([{ type: 'oauth2_app', oauth_app_id: APP.id, service_uri: SLOT }])
        await expect.poll(() => opened(cinna)).toEqual([`${core.host}/fake-consent?credential=${core.records[0].id}`])
        // Main started the one sign-in itself (DD11): the composer's readiness row says so.
        await expect(page.getByRole('status', { name: 'Agent status' }).getByRole('paragraph')).toHaveText('Finish in your browser.')
        // The card reads the same: main opened the browser, so it waits there and offers Reopen.
        await expect(c.getByText('Finish in your browser…', { exact: true })).toBeVisible()
        await expect(c.getByRole('button', { name: 'Reopen sign-in for Company ERP', exact: true })).toBeVisible()
        await shot(c, 'card-3-sign-in')
        expect(fake.calls).toHaveLength(1)
        if (upTo === 'signin') return
      })

      if (upTo === 'signin') return
      await test.step('the consent and cinna://oauth-done finish the sign-in: Installed', async () => {
        Object.assign(core.records[0], { status: 'ready', revision: 'a-rev-2' })
        await deliverLink(cinna, `cinna://oauth-done?credential_id=${core.records[0].id}`)
        await expect(c).toHaveAttribute('data-capability-card', 'ready', { timeout: 30_000 })
        await expect(c).toContainText('Installed')
        await shot(c, 'card-4-ready')
      })
    })

    if (upTo === 'signin') return
    await test.step('d: the continuation is a status line and the agent’s next turn is told', async () => {
      const line = await openCinnaNotice(page, 'ready')
      await expect(line).toContainText(`Told the agent: ${PLUGIN_TITLE} is installed`)
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(2)
      expect(fake.calls[1].text).toContain(`[Cinna] The user installed ${PLUGIN_TITLE} 1.0.0 (plugin).`)
      expect(fake.calls[1].text).toMatch(/Credentials: .* connected\./)
      expect(fake.calls[1].text).toContain('Continue the task.')
      await line.getByRole('button', { name: `Told the agent: ${PLUGIN_TITLE} is installed`, exact: true }).click()
      await expect(line.locator('[data-cinna-notice-content]')).toContainText(`[Cinna] The user installed ${PLUGIN_TITLE} 1.0.0 (plugin).`)
      await shot(line, 'status-line-installed')
      fake.calls[1].release({ text: 'Connected. I can look things up now.' })
      await expect(page.getByText('Connected. I can look things up now.')).toBeVisible()
    })

    await test.step('e: after a relaunch the card keeps its final state', async () => {
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await cinna.page.getByText(CHAT, { exact: true }).first().click()
      const c = card(cinna, PLUGIN_TITLE)
      await expect(c).toHaveAttribute('data-capability-card', 'ready', { timeout: 30_000 })
      await expect(c).toContainText('Installed')
      await expect(c.getByRole('button', { name: 'Install', exact: true })).toHaveCount(0)
      await expect(await openCinnaNotice(cinna.page, 'ready')).toContainText(`Told the agent: ${PLUGIN_TITLE} is installed`)
      await expect(await openCinnaNotice(cinna.page, 'building_mode')).toContainText('Switched this chat to building mode')
    })

    await test.step('f: a second proposal, dismissed, tells the agent', async () => {
      const calls = fake.calls.length
      await send(cinna, 'Also set up the ERP reports.')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(calls + 1)
      fake.calls[calls].release({ tools: [{ name: 'capabilities_propose', args: { ref: `core-marketplace-plugin:${core.otherId}`, reason: 'Reports help with the ERP.' } }] })
      const held = await nextTool()
      expect(jsonOf(held)).toMatchObject({ status: 'proposed', title: OTHER_TITLE })
      const c = card(cinna, OTHER_TITLE)
      await expect(c).toHaveAttribute('data-capability-card', 'proposed')
      await c.getByRole('button', { name: 'Dismiss', exact: true }).click()
      await expect(c).toHaveAttribute('data-capability-card', 'dismissed')
      await expect(c).toContainText('Dismissed')
      held.release({ text: 'Understood, I will not set it up.' })
      const line = await openCinnaNotice(cinna.page, 'dismissed')
      await expect(line).toContainText(`Told the agent: you dismissed ${OTHER_TITLE}`)
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(calls + 2)
      expect(fake.calls[calls + 1].text).toContain(`[Cinna] The user dismissed ${OTHER_TITLE}. Do not set it up by hand without asking the user first.`)
      await shot(line, 'status-line-dismissed')
      fake.calls[calls + 1].release({ text: 'Fine.' })
    })

    expect(fake.unexpected).toEqual([])
  } finally {
    await fake.close()
    await core.close()
  }}

test('phase 2: Use in this chat inlines the article cut at 20,000 characters; Delegate names the own agent and not the brief', async ({ cinna }) => {
  test.setTimeout(300_000)
  const fake = await scriptAcpEngine()
  const core = await fakeCore({ apps: [APP], match: [APP] })
  let tools = 0
  const nextTool = async (): Promise<ScriptAcpHeld> => {
    await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(++tools)
    return fake.tools[tools - 1]
  }
  try {
    await arrange(cinna, fake, core)
    const page = cinna.page
    const knowledgeRef = `knowledge:${KNOWLEDGE.id}`
    const agentRef = `agent:${OWN_AGENT.id}`
    const nextCall = async (index: number): Promise<ScriptAcpCall> => {
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(index + 1)
      return fake.calls[index]
    }

    fake.calls[0].release({ tools: [{ name: 'capabilities_search', args: { q: 'finance close', kinds: ['knowledge', 'agent'] } }] })
    const found = await nextTool()
    const rows = (jsonOf(found).data as Record<string, any>[]) ?? []
    // Core's own rows came through main, not the addon-directory fallback.
    expect(core.seen.coreSearches).toEqual(['knowledge,agent'])
    expect(rows.map((r) => r.ref).sort()).toEqual([agentRef, knowledgeRef].sort())
    expect(rows.find((r) => r.ref === knowledgeRef)).toMatchObject({ kind: 'knowledge', title: KNOWLEDGE.title, source: { type: 'knowledge_source', name: KNOWLEDGE.source } })
    expect(rows.find((r) => r.ref === agentRef)).toMatchObject({ kind: 'agent', title: OWN_AGENT.title, agent: { sub_kind: 'own_agent', agent_id: OWN_AGENT.id } })

    found.release({ tools: [{ name: 'capabilities_propose', args: { ref: knowledgeRef, reason: 'The checklist answers this.' } }] })
    expect(jsonOf(await nextTool())).toMatchObject({ status: 'proposed', title: KNOWLEDGE.title })
    fake.tools[tools - 1].release({ tools: [{ name: 'capabilities_propose', args: { ref: agentRef, reason: 'It owns the planning.', brief: BRIEF } }] })
    expect(jsonOf(await nextTool())).toMatchObject({ status: 'proposed', title: OWN_AGENT.title })
    fake.tools[tools - 1].release({ text: 'Two proposals are waiting for you.' })
    await expect(page.getByText('Two proposals are waiting for you.')).toBeVisible()

    await test.step('a: Use in this chat shares the article, cut at 20,000 characters', async () => {
      const c = page.getByRole('group', { name: `Knowledge proposal: ${KNOWLEDGE.title}`, exact: true })
      await expect(c).toHaveAttribute('data-capability-card', 'proposed')
      await expect(c).toContainText(KNOWLEDGE.source)
      await c.getByRole('button', { name: 'Use in this chat', exact: true }).click()
      await expect(c).toHaveAttribute('data-capability-card', 'ready', { timeout: 30_000 })
      await expect(c).toContainText('Shared with the agent (cut to the first 20,000 characters)')
      const call = await nextCall(1)
      expect(core.seen.articleFetches).toBe(1)
      expect(call.text).toContain(`[Cinna] The user wants you to use the knowledge article "${KNOWLEDGE.title}"`)
      expect(call.text).toContain(ARTICLE_HEAD)
      expect(call.text).toContain(`[Cut: the first 20000 of ${ARTICLE.length} characters are shown.]`)
      expect(call.text).not.toContain(ARTICLE_TAIL)
      call.release({ text: 'I read the checklist.' })
      await expect(page.getByText('I read the checklist.')).toBeVisible()
    })

    await test.step('b: the own agent’s card shows the brief; Delegate names the target, not the brief', async () => {
      const c = page.getByRole('group', { name: `Agent proposal: ${OWN_AGENT.title}`, exact: true })
      await expect(c).toHaveAttribute('data-capability-card', 'proposed')
      await expect(c.locator('[data-capability-brief]')).toContainText(`Agent's brief for ${OWN_AGENT.title}:`)
      await expect(c.locator('[data-capability-brief]')).toContainText(BRIEF)
      await c.getByRole('button', { name: 'Delegate', exact: true }).click()
      await expect(c).toHaveAttribute('data-capability-card', 'ready', { timeout: 30_000 })
      const call = await nextCall(2)
      expect(call.text).toContain(`assignee "cinna:cinna:${OWN_AGENT.id}"`)
      expect(call.text).not.toContain(BRIEF)
      call.release({ text: 'Handed over.' })
      await expect(page.getByText('Handed over.')).toBeVisible()
    })

    expect(fake.unexpected).toEqual([])
  } finally {
    await fake.close()
    await core.close()
  }
})

test('capability discovery: the chat switches to building mode itself, a proposal with the agent’s words as plain text, install with sign-in, the continuation, a relaunch, a dismissed second proposal', async ({ cinna }) => {
  test.setTimeout(300_000)
  await scenario(cinna, 'all')
})

// When main starts the one sign-in itself (DD11) the card reads the proposal's `startedAt`: "Finish in your
// browser…" and Reopen, as after a click.
test('the card says "Finish in your browser…" when main opened the sign-in itself', async ({ cinna }) => {
  test.setTimeout(300_000)
  await scenario(cinna, 'signin')
})
