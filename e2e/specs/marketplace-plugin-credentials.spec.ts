import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { repoRoot } from '../playwright.config'

/**
 * A marketplace plugin that declares an `oauth2_app` credential in `.cinna-plugin/plugin.json`: the picker's
 * "What it needs" status per credential, the composer row after Add (Authorize naming the application Core's
 * `/oauth-apps/match` returned, or the admin sentence, or Finish setup with a filtered picker), a connected
 * record of the same type and Service URI attached without a prompt, and the plugin row's "Needs a credential".
 *
 * Real: main's addon directory (reads `/addons/directory`), plugin service, credential service and OAuth flow.
 * Faked: cinna-core on loopback (directory, plugin lookup and archive, credentials, OAuth applications and the
 * match), the consent (the test flips the record to ready) and Core's end page (`cinna://oauth-done` handed to
 * main over `second-instance`). `shell.openExternal` is recorded, never a browser. Not proved: a real provider.
 */

const PLUGIN = 'erp-assistant'
const SLOT = 'https://erp.example.test/api'
const DESCRIPTION = 'Sign in to the ERP'
const MARKETPLACE = { id: randomUUID(), name: 'Acme Plugins' }
const APP_ONE = { id: '5a5a0000-0000-4000-8000-000000000001', name: 'Acme ERP', description: 'ERP at the office' }
const APP_TWO = { id: '5a5a0000-0000-4000-8000-000000000002', name: 'Partner ERP', description: null }
const APP_OTHER = { id: '5a5a0000-0000-4000-8000-000000000003', name: 'Unrelated Calendar', description: null }
type App = { id: string; name: string; description: string | null }
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const shot = (cinna: CinnaApp, locator: ReturnType<CinnaApp['page']['locator']>, file: string): Promise<Buffer> =>
  locator.screenshot({ path: `/tmp/plugin-credentials-${file}.png` })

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

/** The fake Core: the directory row of the plugin, its archive, the account's credentials, applications and match. */
async function fakeCore(options: { apps: App[]; match: App[]; oauthApp: App | null | undefined; records?: FakeRecord[]; extraNeeds?: Record<string, unknown>[] }) {
  const archive = pluginArchive(PLUGIN, {
    '.claude-plugin/plugin.json': JSON.stringify({ name: PLUGIN, version: '1.0.0', description: 'ERP lookups.' }),
    '.cinna-plugin/plugin.json': JSON.stringify({ schema: 1, credentials: [{ slot: SLOT, type: 'oauth2_app', description: DESCRIPTION }] })
  })
  const id = randomUUID()
  const records: FakeRecord[] = [...(options.records ?? [])]
  const seen = { oauthCreate: [] as unknown[], matches: [] as string[] }
  let host = ''
  let seq = 0
  const row = {
    id, marketplace_id: MARKETPLACE.id, marketplace_name: MARKETPLACE.name, marketplace_owner: 'Acme Labs',
    name: PLUGIN, description: 'ERP lookups.', version: '1.0.0', plugin_type: 'claude', supported: true,
    unsupported_reason: null, commit_hash: 'abc123', archive_sha256: sha256(archive), archive_size: archive.length,
    snapshot_status: 'ready', snapshot_reason: null, runs_code: false,
    components: { skills: [], commands: [], agents: [], hooks: null, mcp_servers: [], lsp_servers: [] }
  }
  const credentialSpec = {
    slot: SLOT, type: 'oauth2_app', description: DESCRIPTION, provided_by: 'user', source: 'plugin',
    ...(options.oauthApp === undefined ? {} : { oauth_app: options.oauthApp ? { id: options.oauthApp.id, name: options.oauthApp.name } : null })
  }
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
    if (url.pathname === '/api/v1/addons/directory') {
      return send({
        etag: 'e1', policy: {},
        data: [{
          ref: { source: 'core-marketplace', id }, kind: 'plugin', name: PLUGIN, title: PLUGIN, summary: 'ERP lookups.', description: 'ERP lookups.',
          origin: { label: MARKETPLACE.name, kind: 'marketplace' }, publisher: { name: 'Acme Labs' }, version: '1.0.0',
          digest: `sha256:${sha256(archive)}`, components: row.components, runs_code: false, status: 'ready',
          install: { archive_path: `/api/v1/llm-plugins/plugins/${id}/archive?sha256=${sha256(archive)}` },
          requires: { credentials: [credentialSpec, ...(options.extraNeeds ?? [])] }
        }]
      })
    }
    if (url.pathname === '/api/v1/llm-plugins/discover') { const rows = url.searchParams.get('plugin_type') === 'claude' ? [row] : []; return send({ data: rows, count: rows.length }) }
    if (url.pathname === '/api/v1/llm-plugins/plugins') return send({ data: (url.searchParams.get('ids') ?? '').split(',').includes(id) ? [row] : [], count: 1 })
    if (url.pathname === `/api/v1/llm-plugins/plugins/${id}/archive`) {
      res.writeHead(200, { 'content-type': 'application/gzip', 'x-archive-sha256': sha256(archive) })
      return void res.end(archive)
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/external/credentials') {
      return send({ items: records.map((r) => ({
        id: r.id, name: r.name, type: 'oauth2_app', notes: null, service_uri: r.serviceUri, status: r.status === 'ready' ? 'complete' : 'incomplete', is_placeholder: false,
        oauth_app_id: r.appId, oauth_app_name: options.apps.find((a) => a.id === r.appId)?.name ?? null, granted_user_name: r.status === 'ready' ? 'Olga Odoo' : null,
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
            credential_data: { access_token: `erp-fake-access-${r.id}`, token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 3600, scope: 'read', granted_user_email: 'olga@erp.example', granted_user_name: 'Olga Odoo', oauth_app_name: r.name, api_base_url: null, agent_params: {}, identity: {} }
          } })
        }
        send({ items, refused, current_user: null, owner_identity: null })
      })
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { id, host, records, seen, async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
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

const attachedOf = (cinna: CinnaApp, agentId: string) => cinna.page.evaluate(async (id) => {
  const r = await window.api.serviceCredentials.attachments(id)
  return r.ok ? r.value.map((a) => ({ ref: a.ref, state: a.state })) : r.message
}, agentId)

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

async function arrange(cinna: CinnaApp, host: string, agentName: string) {
  await cinna.skipOnboarding()
  const userId = await cinnaProfile(cinna, host, 'ERP owner')
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, agentName)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  expect((await cinna.page.evaluate(() => window.api.auth.getCurrent()))?.id).toBe(userId)
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
  await answerAgentsFolder(cinna)
  return agent
}

async function openAgent(cinna: CinnaApp, agent: string): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: agent, exact: true }).first().click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(agent)
}

async function openAddons(cinna: CinnaApp, agent: string): Promise<void> {
  await openAgent(cinna, agent)
  await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
  await cinna.page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
}

/** The picker's detail for the plugin, opened from the Addons tab (Add → the plugin card). */
async function openPickerDetail(cinna: CinnaApp, agent: string) {
  await openAddons(cinna, agent)
  await cinna.page.getByRole('button', { name: 'Add', exact: true }).click()
  const picker = cinna.page.getByRole('dialog', { name: `Addons for ${agent}` })
  await picker.getByRole('button', { name: PLUGIN, exact: true }).click()
  return { picker, detail: picker.locator('[data-addon-detail]') }
}

async function addFromPicker(cinna: CinnaApp, agent: string, expectedStatus: string) {
  const { picker, detail } = await openPickerDetail(cinna, agent)
  const need = detail.locator(`[data-credential-need="${SLOT}"]`)
  // Connected is a check glyph whose name is the sentence; the rest is text.
  if (expectedStatus === 'Connected') await expect(need.getByLabel('Connected')).toBeVisible()
  else await expect(need).toContainText(expectedStatus)
  await shot(cinna, detail, `picker-detail-${expectedStatus.replace(/[^a-z]+/gi, '-').toLowerCase().slice(0, 40)}`)
  await detail.getByRole('button', { name: `Add to ${agent}` }).click()
  await expect(detail.getByText('Ready in the next chat')).toBeVisible({ timeout: 30_000 })
  await detail.getByRole('button', { name: 'Done' }).click()
  await expect(picker).toHaveCount(0)
}

const composerRow = (cinna: CinnaApp) => cinna.page.getByRole('status', { name: 'Agent status' }).getByRole('listitem')
  .filter({ has: cinna.page.getByRole('button', { name: 'Dismiss skill credential prompt', exact: true }) })

test('one matching application: Add prompts "needs <app>" with Authorize, consent connects it and the rows clear', async ({ cinna }) => {
  test.setTimeout(240_000)
  const core = await fakeCore({ apps: [APP_ONE, APP_OTHER], match: [APP_ONE], oauthApp: APP_ONE })
  try {
    const agent = await arrange(cinna, core.host, 'ERP agent')
    const opened = await recordBrowser(cinna)
    const page = cinna.page
    await addFromPicker(cinna, 'ERP agent', 'Signs in with Acme ERP after Add')

    await test.step('the plugin row names the unfilled slot with Finish setup', async () => {
      const tab = page.getByRole('tabpanel')
      const line = tab.locator('[data-plugin-credentials]')
      await expect(line).toContainText('Needs')
      await expect(line.locator('code')).toHaveText(SLOT)
      await expect(tab.locator('[data-plugin-row]').getByRole('button', { name: 'Finish setup', exact: true })).toBeVisible()
      await shot(cinna, tab, 'plugin-row-needs-credential')
    })

    const row = composerRow(cinna)
    await test.step('the composer row names the application and offers Authorize', async () => {
      await openAgent(cinna, 'ERP agent')
      await expect(row).toHaveCount(1)
      await expect(row.getByRole('paragraph')).toHaveText(`${PLUGIN} needs Acme ERP.`)
      await expect(row.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
      await expect(page.getByRole('status', { name: 'Agent status' }).getByRole('button', { name: 'Finish setup', exact: true })).toHaveCount(0)
      expect(core.seen.matches).toContain(SLOT)
      await shot(cinna, page.getByRole('status', { name: 'Agent status' }), 'composer-row-one-app')
    })

    await test.step('Authorize creates the record with that application and the slot, and opens the consent page', async () => {
      await row.getByRole('button', { name: 'Sign in', exact: true }).click()
      await expect(row.getByRole('paragraph')).toHaveText('Finish in your browser.')
      expect(core.seen.oauthCreate).toEqual([{ type: 'oauth2_app', oauth_app_id: APP_ONE.id, service_uri: SLOT }])
      await expect.poll(opened).toEqual([`${core.host}/fake-consent?credential=${core.records[0].id}`])
    })

    await test.step('consent, then cinna://oauth-done: connected, the composer row and the plugin line are gone', async () => {
      Object.assign(core.records[0], { status: 'ready', revision: 'a-rev-2' })
      await deliverLink(cinna, `cinna://oauth-done?credential_id=${core.records[0].id}`)
      await expect(row).toHaveCount(0, { timeout: 15_000 })
      expect(await attachedOf(cinna, agent.id)).toEqual([{ ref: core.records[0].id, state: 'ready' }])
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
      await expect(page.getByText(PLUGIN, { exact: true }).first()).toBeVisible()
      await expect(page.getByRole('tabpanel').locator('[data-plugin-credentials]')).toHaveCount(0)
    })
  } finally { await core.close() }
})

test('a connected record of the same type and Service URI: the picker says Connected and Add attaches it without a prompt; Remove releases it', async ({ cinna }) => {
  test.setTimeout(240_000)
  const have: FakeRecord = { id: '9e0f1a2b-0000-4000-8000-000000000999', name: APP_ONE.name, serviceUri: SLOT, appId: APP_ONE.id, status: 'ready', revision: 'a-rev-1' }
  const core = await fakeCore({ apps: [APP_ONE], match: [APP_ONE], oauthApp: APP_ONE, records: [have] })
  try {
    const agent = await arrange(cinna, core.host, 'ERP connected')
    const page = cinna.page
    await addFromPicker(cinna, 'ERP connected', 'Connected')
    await expect.poll(() => attachedOf(cinna, agent.id), { timeout: 30_000 }).toEqual([{ ref: have.id, state: 'ready' }])
    await openAgent(cinna, 'ERP connected')
    await expect(page.getByRole('status', { name: 'Agent status' })).toBeVisible()
    await expect(composerRow(cinna)).toHaveCount(0)
    await expect(page.getByRole('status', { name: 'Agent status' }).getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0)
    expect(core.seen.oauthCreate).toEqual([])
    const ref = { source: 'core-marketplace-plugin', id: core.id }
    expect(await page.evaluate(({ id, ref }) => window.api.addons.remove(id, ref), { id: agent.id, ref })).toMatchObject({ ok: true })
    await expect.poll(() => attachedOf(cinna, agent.id), { timeout: 30_000 }).toEqual([])
  } finally { await core.close() }
})

test('no application serves the slot: the picker and the composer say Ask an admin and offer no Authorize', async ({ cinna }) => {
  test.setTimeout(240_000)
  const core = await fakeCore({ apps: [APP_OTHER], match: [], oauthApp: null })
  try {
    const agent = await arrange(cinna, core.host, 'ERP no app')
    const page = cinna.page
    const sentence = `${PLUGIN} needs ${SLOT}, but no OAuth application on this Cinna server serves it. Ask an admin.`
    await addFromPicker(cinna, 'ERP no app', 'No OAuth application on this Cinna server serves it. Ask an admin.')
    await openAgent(cinna, 'ERP no app')
    const row = composerRow(cinna)
    await expect(row).toHaveCount(1)
    await expect(row.getByRole('paragraph')).toHaveText(sentence)
    await expect(row.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0)
    await shot(cinna, page.getByRole('status', { name: 'Agent status' }), 'composer-row-admin')
    expect(core.seen.oauthCreate).toEqual([])
    expect(await attachedOf(cinna, agent.id)).toEqual([])
  } finally { await core.close() }
})

test('two matching applications: Finish setup lists only those, in Core’s order; a credential Core cannot name asks you to sign in; a non-OAuth one asks for it', async ({ cinna }) => {
  test.setTimeout(240_000)
  const core = await fakeCore({
    apps: [APP_ONE, APP_TWO, APP_OTHER], match: [APP_TWO, APP_ONE], oauthApp: undefined,
    extraNeeds: [{ slot: 'ERP_TOKEN', type: 'api_key', description: 'A key', provided_by: 'user', source: 'plugin' }]
  })
  try {
    await arrange(cinna, core.host, 'ERP choice')
    const page = cinna.page
    await test.step('the picker reads each credential’s status', async () => {
      const { picker, detail } = await openPickerDetail(cinna, 'ERP choice')
      await expect(detail.locator(`[data-credential-need="${SLOT}"]`)).toContainText('Asks you to sign in after Add')
      await expect(detail.locator('[data-credential-need="ERP_TOKEN"]')).toContainText('Asks for it after Add')
      await shot(cinna, detail, 'picker-detail-mixed')
      await detail.getByRole('button', { name: 'Add to ERP choice' }).click()
      await expect(detail.getByText('Ready in the next chat')).toBeVisible({ timeout: 30_000 })
      await detail.getByRole('button', { name: 'Done' }).click()
      await expect(picker).toHaveCount(0)
    })
    await openAgent(cinna, 'ERP choice')
    const panel = page.getByRole('status', { name: 'Agent status' })
    await expect(panel.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0)
    await panel.getByRole('button', { name: 'Finish setup', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Finish setting up ERP choice' })
    const line = dialog.getByTestId(`finish-setup-skill-slot-${SLOT}`).getByTestId('authorize-line')
    const select = line.getByRole('combobox', { name: 'OAuth application' })
    await expect(select.locator('option')).toHaveText(['Partner ERP', 'Acme ERP'])
    await shot(cinna, dialog, 'finish-setup-filtered')
    await select.selectOption({ label: 'Acme ERP' })
    await line.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(line.getByText('Finish in your browser…', { exact: true })).toBeVisible()
    expect(core.seen.oauthCreate).toEqual([{ type: 'oauth2_app', oauth_app_id: APP_ONE.id, service_uri: SLOT }])
  } finally { await core.close() }
})
