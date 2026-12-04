import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { linkSandboxAccount } from '../fixtures/jobRemoteService'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { repoRoot } from '../playwright.config'

/**
 * A marketplace plugin whose `.mcp.json` declares a remote OAuth MCP server
 * with no headers: Add asks for a sign-in in the picker; Connect opens the
 * authorize URL (recorded, never a browser) and the loopback callback finishes
 * it; a second agent adding the plugin is already signed in on the same
 * connector; Settings → MCP shows one card with the "From" badge; removing the
 * plugin from the first agent leaves the second's connector connected.
 *
 * Real: main's plugin service, managed provider, MCP manager and OAuth client
 * and callback server. Faked: cinna-core (discovery, batch lookup, archive)
 * and the OAuth MCP server (loopback: resource metadata, AS metadata, DCR,
 * authorize, token, a bearer-only MCP endpoint). Not proved: a real provider's
 * consent page, token refresh, a model calling the server's tool.
 */

const PLUGIN = 'notion-tools'
const SERVER = 'notion'
const MARKETPLACE = { id: randomUUID(), name: 'Acme Plugins' }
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

/** A loopback OAuth-protected MCP server: DCR, PKCE authorize, token, bearer-only /mcp. */
async function oauthServer() {
  let origin = ''
  const issued = new Set<string>()
  const codes = new Set<string>()
  const authorizes: string[] = []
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
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none']
        })
      }
      if (url.pathname === '/register') {
        const meta = JSON.parse(body || '{}')
        return json({ ...meta, client_id: 'fake-client', token_endpoint_auth_method: 'none' }, 201)
      }
      if (url.pathname === '/authorize') {
        authorizes.push(url.search)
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
    url: `${origin}/mcp`,
    authorizes,
    async close(): Promise<void> {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

async function fakeCore(archive: Buffer) {
  const id = randomUUID()
  let host = ''
  const row = {
    id, marketplace_id: MARKETPLACE.id, marketplace_name: MARKETPLACE.name, marketplace_owner: 'Acme Labs',
    name: PLUGIN, description: 'Notion lookups.', version: '1.0.0', plugin_type: 'claude', supported: true,
    unsupported_reason: null, commit_hash: 'abc123', archive_sha256: sha256(archive), archive_size: archive.length,
    snapshot_status: 'ready', snapshot_reason: null, runs_code: false,
    components: { skills: [], commands: [], agents: [], hooks: null, mcp_servers: [{ name: SERVER, transport: 'http', runtime: null, auth: 'oauth', env: [] }], lsp_servers: [] }
  }
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (value: unknown, status = 200): void => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(value))
    }
    if (url.pathname === '/.well-known/cinna-desktop') return send({ authorization_endpoint: `${host}/oauth/authorize`, token_endpoint: `${host}/oauth/token`, userinfo_endpoint: `${host}/oauth/userinfo`, instance_name: 'Acme Labs' })
    if (url.pathname === '/api/v1/llm-plugins/discover') {
      const rows = url.searchParams.get('plugin_type') === 'claude' ? [row] : []
      return send({ data: rows, count: rows.length })
    }
    if (url.pathname === '/api/v1/llm-plugins/plugins') {
      const data = (url.searchParams.get('ids') ?? '').split(',').includes(id) ? [row] : []
      return send({ data, count: data.length })
    }
    if (url.pathname === `/api/v1/llm-plugins/plugins/${id}/archive`) {
      res.statusCode = 200
      res.setHeader('content-type', 'application/gzip')
      res.setHeader('x-archive-sha256', sha256(archive))
      return void res.end(archive)
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { id, host, async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}

async function openedUrls(cinna: CinnaApp): Promise<string[]> {
  const seen = await cinna.electronApp.evaluate(() => {
    const g = globalThis as unknown as { __cinnaOpenedUrls?: string[]; __cinnaOpenExternalRecorded?: boolean }
    return g.__cinnaOpenExternalRecorded ? [...(g.__cinnaOpenedUrls ?? [])] : null
  })
  if (seen === null) throw new Error('openExternalRecorder.cjs is not loaded in main')
  return seen
}

async function openAddons(cinna: CinnaApp, agent: string): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: agent, exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(agent)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
}

test('a plugin’s remote OAuth server asks for one sign-in, is shared by a second agent, shows one card, and survives the first agent’s Remove', async ({ cinna }) => {
  test.setTimeout(240_000)
  const remote = await oauthServer()
  const archive = pluginArchive(PLUGIN, {
    '.claude-plugin/plugin.json': JSON.stringify({ name: PLUGIN, version: '1.0.0', description: 'Notion lookups.' }),
    '.mcp.json': JSON.stringify({ [SERVER]: { type: 'http', url: remote.url } })
  })
  const core = await fakeCore(archive)
  try {
    await cinna.skipOnboarding()
    const root = await addAgentRoot(cinna)
    const a = await createFolderAgent(cinna, root, 'Notes Agent A', 'First.')
    const b = await createFolderAgent(cinna, root, 'Notes Agent B', 'Second.')
    await linkSandboxAccount(cinna, core.host)
    await cinna.relaunch()
    await cinna.skipOnboarding()
    const ref = { source: 'core-marketplace-plugin', id: core.id }
    const providersOf = (agentId: string): Promise<string[]> => cinna.page.evaluate((id) => window.api.localAgents.listMcpProviders(id), agentId)
    const connectorStatus = async (id: string): Promise<string | undefined> =>
      (await cinna.page.evaluate(() => window.api.mcp.list())).find((p) => p.id === id)?.status

    let connectorId = ''
    await test.step('A adds the plugin: the picker asks for a sign-in, Connect opens the authorize URL', async () => {
      expect(await openedUrls(cinna)).toEqual([])
      await openAddons(cinna, 'Notes Agent A')
      await cinna.page.getByRole('button', { name: 'Add', exact: true }).click()
      const picker = cinna.page.getByRole('dialog', { name: 'Addons for Notes Agent A' })
      await picker.getByRole('button', { name: PLUGIN, exact: true }).click()
      const detail = picker.locator('[data-addon-detail]')
      await detail.getByRole('button', { name: 'Add to Notes Agent A' }).click()
      const step = detail.locator('[data-addon-setup="oauth"]')
      await expect(step.getByText(`Sign in to ${PLUGIN} to finish.`)).toBeVisible({ timeout: 30_000 })
      await step.getByRole('button', { name: 'Connect', exact: true }).click()
      await expect.poll(() => openedUrls(cinna), { timeout: 30_000 }).toHaveLength(1)
      const authorize = new URL((await openedUrls(cinna))[0])
      expect(`${authorize.origin}${authorize.pathname}`).toBe(`${new URL(remote.url).origin}/authorize`)
      expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
      // The user's browser: follow the redirect to the app's loopback callback.
      const redirected = await fetch(authorize, { redirect: 'manual' })
      expect(redirected.status).toBe(302)
      const callback = await fetch(redirected.headers.get('location')!)
      expect(callback.status).toBe(200)
      await expect(detail.getByText('Ready in the next chat')).toBeVisible({ timeout: 30_000 })
      await detail.getByRole('button', { name: 'Done' }).click()
      await expect(picker).toHaveCount(0)
    })

    await test.step('the connector is connected', async () => {
      const ids = await providersOf(a.id)
      expect(ids).toHaveLength(1)
      connectorId = ids[0]
      await expect.poll(() => connectorStatus(connectorId), { timeout: 30_000 }).toBe('connected')
      expect(remote.authorizes).toHaveLength(1)
    })

    await test.step('B adds the plugin: no sign-in step, same connector, still connected', async () => {
      await openAddons(cinna, 'Notes Agent B')
      await cinna.page.getByRole('button', { name: 'Add', exact: true }).click()
      const picker = cinna.page.getByRole('dialog', { name: 'Addons for Notes Agent B' })
      await picker.getByRole('button', { name: PLUGIN, exact: true }).click()
      const detail = picker.locator('[data-addon-detail]')
      await detail.getByRole('button', { name: 'Add to Notes Agent B' }).click()
      await expect(detail.getByText('Ready in the next chat')).toBeVisible({ timeout: 30_000 })
      await expect(detail.locator('[data-addon-setup="oauth"]')).toHaveCount(0)
      await detail.getByRole('button', { name: 'Done' }).click()
      expect(await providersOf(b.id)).toEqual([connectorId])
      expect(await connectorStatus(connectorId)).toBe('connected')
      expect(remote.authorizes).toHaveLength(1)
      expect(await openedUrls(cinna)).toHaveLength(1)
    })

    await test.step('Settings → MCP shows one card for the server with the From badge', async () => {
      const page = cinna.page
      const user = await page.evaluate(() => window.api.auth.getCurrent())
      await page.getByRole('button', { name: user?.displayName ?? 'User', exact: true }).click()
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.getByRole('button', { name: 'MCP Providers', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'MCP Providers', exact: true })).toBeVisible()
      await expect(page.getByText(SERVER, { exact: true })).toHaveCount(1)
      const card = page.getByText(SERVER, { exact: true }).locator('xpath=ancestor::div[contains(@class, "rounded-lg")][1]')
      await expect(card.getByText(`From ${PLUGIN}`, { exact: true })).toHaveCount(1)
      const matching = (await page.evaluate(() => window.api.mcp.list())).filter((p) => p.url === remote.url)
      expect(matching.map((p) => p.id)).toEqual([connectorId])
    })

    await test.step('Remove from A leaves B’s connector connected', async () => {
      expect(await cinna.page.evaluate(({ id, ref }) => window.api.addons.remove(id, ref), { id: a.id, ref })).toMatchObject({ ok: true })
      expect(await providersOf(a.id)).toEqual([])
      expect(await providersOf(b.id)).toEqual([connectorId])
      expect(await connectorStatus(connectorId)).toBe('connected')
    })
  } finally {
    await core.close()
    await remote.close()
  }
})
