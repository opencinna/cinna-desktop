import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Locator } from '@playwright/test'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import {
  AGENT, USER_CODES, arrange, codeSentence, github, openedUrls, signInOverIpc, useFakeGithub
} from '../fixtures/fakeGithub'
import { repoRoot } from '../playwright.config'

/**
 * Plugin requirements, phase 1: a marketplace plugin whose `.cinna-plugin/plugin.json` declares the
 * MCP servers and GitHub repositories it needs. The picker's "What it needs", the composer's
 * checklist (one row per plugin, one line per step), the repository picker, the "is ready" row with
 * Continue for a turn that stopped to wait, the Addons tab's Repositories group, and what main hands
 * the agent (`CINNA_REPOS_FILE`, the pin's `repositories`, `scripts/cinna_repos.py`).
 *
 * Real: main's plugin service, needs service, GitHub auth service (device flow, coverage, repository
 * list), MCP manager and OAuth client, the composer and the Addons tab, the ACP launcher and the
 * turn's prepare step. Fake: GitHub (`fakeGithub.ts`), cinna-core (`/addons/directory`, plugin lookup,
 * archive), the remote OAuth MCP server (loopback; it answers 401 until the sign-in is done), the
 * browser (opened URLs are recorded) and the engine (scripted ACP agent). No model, nothing billed.
 *
 * Not proved: a real engine reading `CINNA_REPOS_FILE` (that `cinna_repos.py` prints the waiting
 * sentence is unit-tested), a real GitHub installation page, a clone of the chosen repository.
 */

useFakeGithub()

const MARKETPLACE = { id: randomUUID(), name: 'Acme Plugins' }
const MCP_PLUGIN = 'acme-specs'
const REPO_PLUGIN = 'specs-only'
const PLAIN_PLUGIN = 'plain-notes'
const SERVER = 'notion'
const WAITING = 'The specs repository isn\'t connected yet. Finish setup under the message box, then say continue.'
const CONTINUE = 'Setup is finished, go on'
const SHOTS = join(repoRoot, 'drafts', 'plugin_requirements', 'shots')
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

/** A screenshot of the window, into the test's output folder and `drafts/plugin_requirements/shots/`. */
async function shot(cinna: CinnaApp, name: string): Promise<void> {
  const body = await cinna.page.screenshot()
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(join(SHOTS, `${name}.png`), body)
  writeFileSync(test.info().outputPath(`${name}.png`), body)
}

/* ------------------------------------------------------------- archives */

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

/* ----------------------------------------------------- the remote server */

/** A loopback OAuth MCP server: 401 with resource metadata until the PKCE sign-in has issued a token. */
async function oauthServer() {
  let origin = ''
  const issued = new Set<string>()
  const codes = new Set<string>()
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const json = (value: unknown, status = 200, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(value))
    }
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        return json({
          issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none']
        })
      }
      if (url.pathname === '/register') return json({ ...JSON.parse(body || '{}'), client_id: 'fake-client', token_endpoint_auth_method: 'none' }, 201)
      if (url.pathname === '/authorize') {
        const code = `code-${randomUUID()}`
        codes.add(code)
        const back = new URL(url.searchParams.get('redirect_uri')!)
        back.searchParams.set('code', code)
        back.searchParams.set('state', url.searchParams.get('state') ?? '')
        res.writeHead(302, { location: back.toString() })
        return res.end()
      }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(body)
        if (form.get('grant_type') === 'authorization_code' && codes.delete(form.get('code') ?? '')) {
          const token = `at-${randomUUID()}`
          issued.add(token)
          return json({ access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: `rt-${randomUUID()}` })
        }
        return json({ error: 'invalid_grant' }, 400)
      }
      if (url.pathname === '/mcp') {
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
        if (!bearer || !issued.has(bearer)) {
          return json({ error: 'unauthorized' }, 401, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` })
        }
        if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 204 : 405); return res.end() }
        const rpc = JSON.parse(body) as { id?: string | number; method: string }
        if (rpc.id === undefined) { res.writeHead(202); return res.end() }
        const result = rpc.method === 'server/discover'
          ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' }
          : rpc.method === 'tools/list'
            ? { resultType: 'complete', ttlMs: 0, cacheScope: 'private', tools: [{ name: 'notion_search', description: 'Search.', inputSchema: { type: 'object', properties: {} } }] }
            : {}
        return json({ jsonrpc: '2.0', id: rpc.id, result })
      }
      json({ error: 'not found' }, 404)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin,
    url: `${origin}/mcp`,
    async close(): Promise<void> {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

/* ------------------------------------------------------------ fake core */

const SPECS_NEED = { role: 'specs', url: 'https://github.com/acme/specs', access: 'write', description: 'Where the specifications live.' }
const PRODUCT_NEED = { role: 'product', url: null, owner: 'acme', access: 'read', description: 'The product code the specifications describe.' }
const MCP_NEED = { server: SERVER, description: 'Reads the team notes.' }

interface FakePlugin { id: string; name: string; archive: Buffer; row: Record<string, unknown>; requires: Record<string, unknown> }

function plugin(name: string, summary: string, files: Record<string, string>, mcp: boolean, requires: Record<string, unknown>): FakePlugin {
  const archive = pluginArchive(name, { '.claude-plugin/plugin.json': JSON.stringify({ name, version: '1.0.0', description: summary }), ...files })
  const id = randomUUID()
  const row = {
    id, marketplace_id: MARKETPLACE.id, marketplace_name: MARKETPLACE.name, marketplace_owner: 'Acme Labs',
    name, description: summary, version: '1.0.0', plugin_type: 'claude', supported: true,
    unsupported_reason: null, commit_hash: 'abc123', archive_sha256: sha256(archive), archive_size: archive.length,
    snapshot_status: 'ready', snapshot_reason: null, runs_code: false,
    components: { skills: [], commands: [], agents: [], hooks: null, mcp_servers: mcp ? [{ name: SERVER, transport: 'http', runtime: null, auth: 'oauth', env: [] }] : [], lsp_servers: [] }
  }
  return { id, name, archive, row, requires }
}

/** The plugins as the marketplace has them; the one with a remote server needs `serverUrl`. */
function plugins(serverUrl: string): FakePlugin[] {
  const declared = (needs: Record<string, unknown>): string => JSON.stringify({ schema: 1, ...needs })
  return [
    plugin(MCP_PLUGIN, 'Specifications with the team notes.', {
      '.mcp.json': JSON.stringify({ [SERVER]: { type: 'http', url: serverUrl } }),
      '.cinna-plugin/plugin.json': declared({ mcp: [MCP_NEED], repositories: [SPECS_NEED, PRODUCT_NEED] })
    }, true, {
      credentials: [], mcp: [{ ...MCP_NEED, transport: 'http', url: null, auth: 'oauth' }], repositories: [SPECS_NEED, PRODUCT_NEED]
    }),
    plugin(REPO_PLUGIN, 'Specifications and the product code.', {
      '.cinna-plugin/plugin.json': declared({ repositories: [SPECS_NEED, PRODUCT_NEED] })
    }, false, { credentials: [], mcp: [], repositories: [SPECS_NEED, PRODUCT_NEED] }),
    plugin(PLAIN_PLUGIN, 'Plain notes, nothing declared.', {
      '.cinna-plugin/plugin.json': JSON.stringify({ schema: 1 })
    }, false, { credentials: [], mcp: [], repositories: [] })
  ]
}

async function fakeCore(list: FakePlugin[]) {
  let host = ''
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (value: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (url.pathname === '/.well-known/cinna-desktop') return send({ authorization_endpoint: `${host}/oauth/authorize`, token_endpoint: `${host}/oauth/token`, userinfo_endpoint: `${host}/oauth/userinfo`, instance_name: 'Acme Labs' })
    if (url.pathname === '/api/v1/addons/directory') {
      return send({
        etag: 'e1', policy: {},
        data: list.map((p) => ({
          ref: { source: 'core-marketplace', id: p.id }, kind: 'plugin', name: p.name, title: p.name, summary: p.row.description, description: p.row.description,
          origin: { label: MARKETPLACE.name, kind: 'marketplace' }, publisher: { name: 'Acme Labs' }, version: '1.0.0',
          digest: `sha256:${sha256(p.archive)}`, components: p.row.components, runs_code: false, status: 'ready',
          install: { archive_path: `/api/v1/llm-plugins/plugins/${p.id}/archive?sha256=${sha256(p.archive)}` },
          requires: p.requires
        }))
      })
    }
    if (url.pathname === '/api/v1/llm-plugins/discover') {
      const rows = url.searchParams.get('plugin_type') === 'claude' ? list.map((p) => p.row) : []
      return send({ data: rows, count: rows.length })
    }
    if (url.pathname === '/api/v1/llm-plugins/plugins') {
      const ids = (url.searchParams.get('ids') ?? '').split(',')
      const data = list.filter((p) => ids.includes(p.id)).map((p) => p.row)
      return send({ data, count: data.length })
    }
    const archive = list.find((p) => url.pathname === `/api/v1/llm-plugins/plugins/${p.id}/archive`)
    if (archive) {
      res.writeHead(200, { 'content-type': 'application/gzip', 'x-archive-sha256': sha256(archive.archive) })
      return void res.end(archive.archive)
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { host, async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}

/** Registers a profile, seals desktop tokens for `serverUrl` into it with the app's own safeStorage, and activates it. */
async function cinnaProfile(cinna: CinnaApp, serverUrl: string): Promise<string> {
  const created = await cinna.page.evaluate(() => window.api.auth.register({ accountType: 'local', username: 'Specs owner', displayName: 'Specs owner' }))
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

/** The agent with the sandbox profile linked to the fake core and the scripted engine answering `reply`. */
async function arranged(cinna: CinnaApp, core: { host: string }, reply?: string) {
  return arrange(cinna, undefined, { ...(reply ? { reply } : {}), before: async () => { await cinnaProfile(cinna, core.host) } })
}

/** The plugin's directory entry `ref`, read fresh, and an Add over IPC (what the picker's Add does). */
async function addOverIpc(cinna: CinnaApp, agentId: string, name: string): Promise<void> {
  const added = await cinna.page.evaluate(async ({ agentId, name }) => {
    const listed = await window.api.addons.directory(agentId, { refresh: true })
    const entry = listed.ok ? listed.entries.find((e) => e.name === name) : undefined
    return entry ? window.api.addons.add(agentId, entry.ref) : { ok: false as const, code: 'not_listed' }
  }, { agentId, name })
  expect(added).toMatchObject({ ok: true })
}

async function openAgent(cinna: CinnaApp): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await answerAgentsFolder(cinna)
  await page.getByRole('button', { name: AGENT, exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
}

async function openAddons(cinna: CinnaApp): Promise<void> {
  await openAgent(cinna)
  await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
  await cinna.page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
}

/** Addons → Add → the plugin's tile: the picker's detail. */
async function openPickerDetail(cinna: CinnaApp, name: string) {
  await openAddons(cinna)
  await cinna.page.getByRole('button', { name: 'Add', exact: true }).click()
  const picker = cinna.page.getByRole('dialog', { name: `Addons for ${AGENT}` })
  await picker.getByRole('button', { name, exact: true }).click()
  return { picker, detail: picker.locator('[data-addon-detail]') }
}

const manifestOf = (agentPath: string): { marketplace_plugins: Array<Record<string, unknown>> } =>
  JSON.parse(readFileSync(join(agentPath, 'cinna-agent.json'), 'utf8'))

const ACME_REPOS = ['acme/specs', 'acme/product', 'acme/billing']
const installed = (repos: string[] = ACME_REPOS) => [{ id: 77, owner: 'acme', ownerId: 9001, type: 'Organization' as const, repos }]

const row = (cinna: CinnaApp, plugin: string): Locator => cinna.page.locator(`[data-plugin-setup-row="${plugin}"]`)
const step = (cinna: CinnaApp, key: string): Locator => cinna.page.locator(`[data-plugin-step="${key}"]`)
const stepKeys = (cinna: CinnaApp, plugin: string): Promise<string[]> =>
  cinna.page.locator(`[data-plugin-steps="${plugin}"] [data-plugin-step]`).evaluateAll((items) => items.map((item) => `${item.getAttribute('data-plugin-step')}:${item.getAttribute('data-step-done')}`))

/** A user clicking through the approval GitHub-side of the fake OAuth server and back to the app's loopback callback. */
async function approveInBrowser(cinna: CinnaApp, origin: string): Promise<void> {
  await expect.poll(async () => (await openedUrls(cinna)).filter((url) => url.startsWith(`${origin}/authorize`)), { timeout: 30_000 }).toHaveLength(1)
  const authorize = (await openedUrls(cinna)).find((url) => url.startsWith(`${origin}/authorize`))!
  const redirected = await fetch(authorize, { redirect: 'manual' })
  expect(redirected.status).toBe(302)
  expect((await fetch(redirected.headers.get('location')!)).status).toBe(200)
}

async function chooseInPicker(cinna: CinnaApp, role: string, repo: string): Promise<void> {
  const picker = cinna.page.locator(`[data-repo-picker="${role}"]`)
  await expect(picker).toBeVisible()
  await picker.locator(`[data-repo="${repo}"]`).click()
  await expect(picker).toHaveCount(0)
}

/* --------------------------------------------------------------- tests */

test('A a plugin with a remote server and two repositories: What it needs, the checklist step by step, the pin, and the repositories file', async ({ cinna }) => {
  test.setTimeout(240_000)
  const remote = await oauthServer()
  const list = plugins(remote.url)
  const core = await fakeCore(list)
  try {
    const { agentPath, agentId, acp } = await arranged(cinna, core)
    const page = cinna.page
    const scriptBefore = existsSync(join(agentPath, 'scripts', 'cinna_repos.py'))

    await test.step('What it needs lists the connector and both repositories before Add, and says only what is known', async () => {
      const { detail } = await openPickerDetail(cinna, MCP_PLUGIN)
      const server = detail.locator(`[data-mcp-need="${SERVER}"]`)
      await expect(server).toContainText(SERVER)
      await expect(server).toContainText('Remote server')
      await expect(server).toContainText('Reads the team notes.')
      // Never a promise of a sign-in before Add.
      await expect(server).not.toContainText('Not set up yet')
      const specs = detail.locator('[data-repository-need="specs"]')
      await expect(specs).toContainText('acme/specs · write')
      await expect(specs).toContainText('Where the specifications live.')
      // GitHub is not signed in: the preview says so, as text.
      await expect(specs).toContainText('Needs the GitHub sign-in')
      const product = detail.locator('[data-repository-need="product"]')
      await expect(product).toContainText('You choose it after Add · read')
      await expect(product).toContainText('The product code the specifications describe.')
      await shot(cinna, 'a01-what-it-needs-before-add')
    })

    await test.step('Add pins the plugin; the picker then says where the connector stands, and the pin holds no repositories yet', async () => {
      const detail = page.locator('[data-addon-detail]')
      await detail.getByRole('button', { name: `Add to ${AGENT}` }).click()
      const signIn = detail.locator('[data-addon-setup="oauth"]')
      await expect(signIn.getByText(`Sign in to ${MCP_PLUGIN} to finish.`)).toBeVisible({ timeout: 30_000 })
      await expect(detail.locator(`[data-mcp-need="${SERVER}"]`)).toContainText('Not set up yet')
      await expect(detail.locator('[data-repository-need="product"]')).toContainText('Not chosen yet')
      await shot(cinna, 'a02-what-it-needs-after-add')
      expect(manifestOf(agentPath).marketplace_plugins.map((pin) => pin.name)).toEqual([MCP_PLUGIN])
      expect(manifestOf(agentPath).marketplace_plugins[0].repositories).toBeUndefined()
      await signIn.getByRole('button', { name: 'Not now' }).click()
      const picker = page.getByRole('dialog', { name: `Addons for ${AGENT}` })
      await picker.getByRole('button', { name: 'Back', exact: true }).click()
      await picker.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(picker).toHaveCount(0)
    })

    await test.step('the agent’s page shows one checklist row: the connector, the GitHub account, and the repository to choose', async () => {
      await openAgent(cinna)
      await expect(row(cinna, MCP_PLUGIN)).toHaveText(`${MCP_PLUGIN} needs 3 more steps.`)
      await expect.poll(() => stepKeys(cinna, MCP_PLUGIN)).toEqual([`mcp:${SERVER}:false`, 'github:false', 'choose:product:false'])
      await expect(step(cinna, `mcp:${SERVER}`)).toContainText(`${SERVER} needs you to sign in.`)
      await expect(step(cinna, 'github')).toContainText('GitHub isn’t connected.')
      await expect(step(cinna, 'choose:product')).toContainText('Choose the product repository.')
      // Signed out: the choice waits for the account.
      await expect(step(cinna, 'choose:product').getByRole('button', { name: 'Choose…' })).toHaveAttribute('aria-disabled', 'true')
      await expect(step(cinna, 'choose:product').getByRole('button', { name: 'Choose…' })).toHaveAttribute('title', 'Sign in to GitHub first')
      await shot(cinna, 'a03-checklist-fresh')
    })

    await test.step('Sign in to GitHub shows the device code in the step’s own line; approved, the step is done and the access step appears', async () => {
      await step(cinna, 'github').getByRole('button', { name: 'Sign in to GitHub' }).click()
      await expect(step(cinna, 'github')).toContainText(codeSentence(USER_CODES[0]))
      await shot(cinna, 'a04-device-code-pending')
      const composer = page.getByRole('combobox', { name: 'Type a message...', exact: true })
      const panel = page.locator('[role="status"][data-tone]')
      const before = { composer: await composer.boundingBox(), panel: await panel.boundingBox() }
      github.approve = true
      // The app is installed nowhere yet: the write repository needs access, and the choice may now be made. The access line takes the done account line's place.
      await expect.poll(() => stepKeys(cinna, MCP_PLUGIN)).toEqual([`mcp:${SERVER}:false`, 'access:acme:false', 'choose:product:false'])
      await expect(row(cinna, MCP_PLUGIN)).toHaveText(`${MCP_PLUGIN} needs 3 more steps.`)
      await expect(step(cinna, 'access:acme')).toContainText('acme/specs needs access on GitHub.')
      // Nothing around the list moved when the line was swapped.
      expect(await composer.boundingBox()).toEqual(before.composer)
      expect(await panel.boundingBox()).toEqual(before.panel)
      await expect(step(cinna, 'choose:product').getByRole('button', { name: 'Choose…' })).not.toHaveAttribute('aria-disabled', 'true')
      // The GitHub sign-in row and its Continue are not drawn beside the step that says the same.
      await expect(page.getByRole('button', { name: 'Sign in to GitHub' })).toHaveCount(0)
      await shot(cinna, 'a05-partly-done')
    })

    await test.step('the picker with nothing reachable says so, and offers to allow more', async () => {
      await step(cinna, 'choose:product').getByRole('button', { name: 'Choose…' }).click()
      const picker = page.locator('[data-repo-picker="product"]')
      await expect(page.getByRole('dialog', { name: 'Choose the product repository' })).toBeVisible()
      await expect(picker).toContainText('The product code the specifications describe.')
      await expect(picker.getByText('Cinna can’t reach a repository of acme yet.')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Not listed? Allow more repositories' })).toBeVisible()
      await shot(cinna, 'a06-picker-empty')
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(picker).toHaveCount(0)
    })

    await test.step('Allow access opens the install page; once the installation exists, a window focus re-check clears the step', async () => {
      await step(cinna, 'access:acme').getByRole('button', { name: 'Allow access' }).click()
      await expect.poll(() => openedUrls(cinna)).toContain('https://github.com/apps/opencinna/installations/new')
      github.installs = installed()
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(step(cinna, 'access:acme')).toHaveAttribute('data-step-done', 'true')
      await expect(step(cinna, 'access:acme')).toContainText('Access to acme/specs is allowed.')
      await expect(row(cinna, MCP_PLUGIN)).toHaveText(`${MCP_PLUGIN} needs 2 more steps.`)
    })

    await test.step('Choose… lists the reachable repositories; a search narrows them without moving the list, and a pick saves and clears the step', async () => {
      await step(cinna, 'choose:product').getByRole('button', { name: 'Choose…' }).click()
      const picker = page.locator('[data-repo-picker="product"]')
      await expect(picker.locator('[data-repo]')).toHaveText(['acme/billing', 'acme/product', 'acme/specs'].map((name) => new RegExp(`^${name}`)))
      await expect(picker.getByRole('button', { name: 'acme', exact: true })).toHaveAttribute('aria-pressed', 'true')
      const list = picker.locator('[data-repo-list]')
      const before = await list.boundingBox()
      await picker.getByRole('textbox', { name: 'Search repositories' }).fill('zzz')
      await expect(picker.getByText('No repository matches.')).toBeVisible()
      expect(await list.boundingBox()).toEqual(before)
      await shot(cinna, 'a07-picker-no-match')
      await picker.getByRole('textbox', { name: 'Search repositories' }).fill('prod')
      await expect(picker.locator('[data-repo]')).toHaveCount(1)
      expect(await list.boundingBox()).toEqual(before)
      await shot(cinna, 'a08-picker-filtered')
      await chooseInPicker(cinna, 'product', 'acme/product')
      await expect(step(cinna, 'choose:product')).toHaveAttribute('data-step-done', 'true')
      await expect(step(cinna, 'choose:product')).toContainText('The product repository is chosen.')
      await expect(row(cinna, MCP_PLUGIN)).toHaveText(`${MCP_PLUGIN} needs one more step.`)
    })

    await test.step('the pin in cinna-agent.json holds the choice', async () => {
      await expect.poll(() => manifestOf(agentPath).marketplace_plugins[0].repositories).toEqual({ product: 'https://github.com/acme/product' })
    })

    await test.step('the connector’s Sign in opens the authorize URL; the loopback callback finishes it, and the row becomes “is ready” with no Continue', async () => {
      await step(cinna, `mcp:${SERVER}`).getByRole('button', { name: 'Sign in', exact: true }).click()
      await approveInBrowser(cinna, remote.origin)
      await expect(page.locator(`[data-plugin-ready="${MCP_PLUGIN}"]`)).toContainText(`${MCP_PLUGIN} is ready.`, { timeout: 30_000 })
      await expect(page.locator(`[data-plugin-steps="${MCP_PLUGIN}"]`)).toHaveCount(0)
      // No turn is waiting for it, so nothing is offered to send.
      await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0)
      await shot(cinna, 'a09-ready')
    })

    await test.step('a turn hands the agent the repositories file and the helper', async () => {
      await page.getByRole('combobox', { name: 'Type a message...', exact: true }).fill('Start on the specs')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(page.getByText('Carrying on with acme/shop.', { exact: true })).toBeVisible({ timeout: 60_000 })
      expect(acp.received('session/prompt').length).toBeGreaterThan(0)
      const dir = join(cinna.sandbox.userData, 'plugin-repos')
      await expect.poll(() => (existsSync(dir) ? readdirSync(dir).length : 0)).toBe(1)
      const file = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'))
      const plugin = `${MCP_PLUGIN}@${MARKETPLACE.name}`
      expect(file).toEqual({
        schema: 1,
        repositories: [
          { plugin, role: 'specs', url: 'https://github.com/acme/specs', owner: 'acme', name: 'specs', access: 'write', path: 'app-data/repos/acme__specs', cloned: false, status: 'ready' },
          { plugin, role: 'product', url: 'https://github.com/acme/product', owner: 'acme', name: 'product', access: 'read', path: 'app-data/repos/acme__product', cloned: false, status: 'ready' }
        ]
      })
      expect(existsSync(join(agentPath, 'scripts', 'cinna_repos.py')), `cinna_repos.py before the turn: ${scriptBefore}`).toBe(true)
      expect(agentId).toBeTruthy()
    })
  } finally {
    await core.close()
    await remote.close()
  }
})

test('B a turn that stopped to wait: finishing the checklist offers Continue, which sends the exact line', async ({ cinna }) => {
  test.setTimeout(180_000)
  const remote = await oauthServer()
  const core = await fakeCore(plugins(remote.url))
  try {
    github.installs = installed(['acme/specs', 'acme/product'])
    const { agentId, acp } = await arranged(cinna, core, WAITING)
    await addOverIpc(cinna, agentId, REPO_PLUGIN)
    await signInOverIpc(cinna)
    const page = cinna.page

    await test.step('the agent’s page asks for the one choice left; a message is sent and the agent answers that the repository is not connected', async () => {
      await openAgent(cinna)
      await expect(row(cinna, REPO_PLUGIN)).toHaveText(`${REPO_PLUGIN} needs one more step.`)
      await expect.poll(() => stepKeys(cinna, REPO_PLUGIN)).toEqual(['choose:product:false'])
      await page.getByRole('combobox', { name: 'Type a message...', exact: true }).fill('Update the specs')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(page.getByText(WAITING, { exact: true })).toBeVisible({ timeout: 60_000 })
      // The checklist is still on screen under the answer, and nothing offers Continue yet.
      await expect(row(cinna, REPO_PLUGIN)).toHaveText(`${REPO_PLUGIN} needs one more step.`)
      await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0)
    })

    await test.step('choosing the repository ends the checklist: “is ready” with Continue', async () => {
      await step(cinna, 'choose:product').getByRole('button', { name: 'Choose…' }).click()
      await chooseInPicker(cinna, 'product', 'acme/product')
      const ready = page.locator(`[data-plugin-ready="${REPO_PLUGIN}"]`)
      await expect(ready).toContainText(`${REPO_PLUGIN} is ready.`)
      await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible()
      await shot(cinna, 'b01-ready-with-continue')
    })

    await test.step('Continue sends “Setup is finished, go on” to the agent, and the row goes', async () => {
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByText(CONTINUE, { exact: true })).toBeVisible()
      await expect.poll(() => acp.received('session/prompt').map((entry) => JSON.stringify(entry)).filter((entry) => entry.includes(CONTINUE)).length, { timeout: 60_000 }).toBe(1)
      await expect(page.locator(`[data-plugin-ready="${REPO_PLUGIN}"]`)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0)
    })
  } finally {
    await core.close()
    await remote.close()
  }
})

test('C a plugin without the new keys keeps today’s behaviour: no needs lines, no checklist, no Repositories group', async ({ cinna }) => {
  test.setTimeout(180_000)
  const remote = await oauthServer()
  const core = await fakeCore(plugins(remote.url))
  try {
    const { agentId } = await arranged(cinna, core)
    const page = cinna.page

    await test.step('the picker’s detail has no connector or repository line, and Add finishes at once', async () => {
      const { detail } = await openPickerDetail(cinna, PLAIN_PLUGIN)
      await expect(detail).toContainText('Plain notes, nothing declared.')
      await expect(detail.locator('[data-mcp-need], [data-repository-need]')).toHaveCount(0)
      await detail.getByRole('button', { name: `Add to ${AGENT}` }).click()
      await expect(detail.getByText('Ready in the next chat')).toBeVisible({ timeout: 30_000 })
      await detail.getByRole('button', { name: 'Done' }).click()
    })

    await test.step('the Addons row has no Repositories group and main reports no needs', async () => {
      const plain = page.locator(`[data-plugin-row="${PLAIN_PLUGIN}"]`)
      await expect(plain).toBeVisible()
      await expect(page.locator('[data-plugin-repositories]')).toHaveCount(0)
      expect(await page.evaluate((id) => window.api.pluginNeeds.list(id), agentId)).toEqual({ ok: true, value: [] })
    })

    await test.step('the agent’s page has no checklist and no “is ready” row', async () => {
      await openAgent(cinna)
      await expect(page.getByRole('combobox', { name: 'Type a message...', exact: true })).toBeVisible()
      await expect(page.locator('[data-plugin-setup-row], [data-plugin-steps], [data-plugin-ready]')).toHaveCount(0)
    })
  } finally {
    await core.close()
    await remote.close()
  }
})

test('D the Addons tab row lists its repositories; Choose… and Change… open the same picker and save into the pin', async ({ cinna }) => {
  test.setTimeout(180_000)
  const remote = await oauthServer()
  const core = await fakeCore(plugins(remote.url))
  try {
    github.installs = installed()
    const { agentId, agentPath } = await arranged(cinna, core)
    await addOverIpc(cinna, agentId, REPO_PLUGIN)
    await signInOverIpc(cinna)
    const page = cinna.page
    const group = page.locator('[data-plugin-repositories]')
    const productLine = group.locator('[data-plugin-repository="product"]')

    await test.step('expanded, the row lists the fixed repository as ready and the one still to choose', async () => {
      await openAddons(cinna)
      await page.locator(`[data-plugin-row="${REPO_PLUGIN}"]`).getByRole('button', { expanded: false }).click()
      await expect(group.locator('[data-plugin-repository="specs"]')).toHaveAttribute('data-repository-state', 'ready')
      await expect(group.locator('[data-plugin-repository="specs"]')).toContainText('acme/specs')
      await expect(productLine).toHaveAttribute('data-repository-state', 'needs_choice')
      await expect(productLine).toContainText('Not chosen yet')
      await shot(cinna, 'd01-addons-expanded')
    })

    await test.step('Choose… opens the picker; a pick saves the repository into the pin and the line turns ready', async () => {
      await productLine.getByRole('button', { name: 'Choose the product repository' }).click()
      await chooseInPicker(cinna, 'product', 'acme/product')
      await expect(productLine).toHaveAttribute('data-repository-state', 'ready')
      await expect(productLine).toContainText('acme/product')
      expect(manifestOf(agentPath).marketplace_plugins[0].repositories).toEqual({ product: 'https://github.com/acme/product' })
    })

    await test.step('Change… marks the current choice and a different pick replaces it', async () => {
      await productLine.getByRole('button', { name: 'Change the product repository' }).click()
      const picker = page.locator('[data-repo-picker="product"]')
      await expect(picker.locator('[data-repo="acme/product"]')).toHaveAttribute('aria-pressed', 'true')
      await expect(picker.locator('[data-repo="acme/billing"]')).toHaveAttribute('aria-pressed', 'false')
      await shot(cinna, 'd02-change-picker')
      await chooseInPicker(cinna, 'product', 'acme/billing')
      await expect(productLine).toContainText('acme/billing')
      expect(manifestOf(agentPath).marketplace_plugins[0].repositories).toEqual({ product: 'https://github.com/acme/billing' })
      await shot(cinna, 'd03-addons-changed')
    })
  } finally {
    await core.close()
    await remote.close()
  }
})
