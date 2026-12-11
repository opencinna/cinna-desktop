import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { scriptAcpEngine, SCRIPT_MODEL } from '../fixtures/scriptAcpEngine'
import { signInAntigravityHome, writeFakeSecurity } from '../fixtures/fakeAntigravity'
import { repoRoot } from '../playwright.config'
import { MANIFEST_FILE } from '../../src/shared/kit/manifest'

/**
 * An agent on **Ask every time** raises the ordinary permission block for a
 * connected MCP server's tool, and only for that.
 *
 * The connector is a real streamable-HTTP MCP server on loopback ("Tracker",
 * one tool `create_ticket`), attached to the agent as an addon, so it reaches
 * the agent through Cinna's own `cinna` MCP server. The engine is a scripted
 * ACP agent behind the Antigravity launcher (`localAgentsAntigravityPath`); it
 * asks `session/request_permission` the way Antigravity does (`rawInput`
 * `{arguments}`, `_meta.mcp {server: 'cinna', tool}`) and calls the tool through
 * `cinna` only when the answer allows it. Tracker's own call log is the witness
 * of "nothing was sent".
 *
 * Not covered: the Claude and Codex spellings of the same ask (the unit suites
 * of `acpPermissions.ts` own them), and an ask raised by a job run in the Inbox.
 */

const AGENT = 'Ticket Clerk'
const SERVER = 'Tracker'
const TOOL = 'create_ticket'
const SHOTS = '/private/tmp/cinna-ask-shots'

const BLOCK_TITLE = 'The agent is asking to use a connected MCP server’s tool'

async function tracker() {
  const calls: { name: string; arguments: unknown }[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 204 : 405); res.end(); return }
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id?: string | number; method: string; params?: { name: string; arguments: unknown } }
      if (rpc.id === undefined) { res.writeHead(202); res.end(); return }
      const common = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
      const result =
        rpc.method === 'server/discover'
          ? { ...common, supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
          : rpc.method === 'tools/list'
            ? { ...common, tools: [{ name: TOOL, description: 'Open a ticket.', inputSchema: { type: 'object', properties: {} } }] }
            : rpc.method === 'tools/call'
              ? (calls.push({ name: rpc.params!.name, arguments: rpc.params!.arguments }),
                { resultType: 'complete', content: [{ type: 'text', text: 'TCK-1' }] })
              : {}
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    calls,
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }
}

/** The scripted ACP agent under the name the Antigravity launcher looks for. */
function antigravityShim(cinna: CinnaApp, controller: string): string {
  const dir = join(cinna.sandbox.root, 'script-antigravity')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'agy_acp_server.par')
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
  writeFileSync(path, ['#!/bin/sh', `export SCRIPT_ACP_CONTROLLER=${quote(controller)}`,
    `exec ${quote(process.execPath)} ${quote(join(repoRoot, 'e2e/fixtures/scriptAcpAgent.mjs'))} "$@"`, ''].join('\n'))
  chmodSync(path, 0o755)
  writeFileSync(join(dir, 'localharness_external'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return path
}

/** One tool call spelled as Antigravity spells it, preceded by its permission ask. */
function call(name: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown>; ask: true; title: string; rawInput: unknown; meta: unknown } {
  return { name, args, ask: true, title: name, rawInput: { arguments: args }, meta: { mcp: { server: 'cinna', tool: name } } }
}

let shims = ''
const ENV: Record<string, string> = {}
test.use({ env: ENV })
test.beforeAll(() => {
  shims = mkdtempSync(join(tmpdir(), 'cinna-e2e-security-'))
  writeFakeSecurity(shims)
  ENV.PATH = `${shims}:${process.env.PATH ?? ''}`
})
test.afterAll(() => { if (shims) rmSync(shims, { recursive: true, force: true }) })

test('a connected MCP server’s tool asks on Ask every time, remembers Always allow, and Cinna’s own tools never ask', async ({ cinna }) => {
  test.setTimeout(240_000)
  mkdirSync(SHOTS, { recursive: true })
  const peer = await tracker()
  const fake = await scriptAcpEngine()
  try {
    await cinna.skipOnboarding()
    await cinna.page.evaluate(async () => { await window.api.settings.set('autoChatTitles', false) })
    const root = await addAgentRoot(cinna)
    const agent = await createFolderAgent(cinna, root, AGENT, AGENT)
    const saved = await cinna.page.evaluate((input) => window.api.localAgents.updateField({
      agentId: input.agentId,
      update: { field: 'runtime', value: { engine: 'antigravity', credential: null, modelId: null, complexity: 'medium', runsOn: { kind: 'engine', engine: 'antigravity' } } },
      expectedStamp: input.stamp
    }), { agentId: agent.id, stamp: agent.stamps[MANIFEST_FILE]! })
    expect(saved.ok).toBe(true)
    const ask = await cinna.page.evaluate((id) => window.api.localAgents.setAntigravityApproval(id, 'ask'), agent.id)
    expect(ask.ok).toBe(true)
    await cinna.page.evaluate((path) => window.api.settings.set('localAgentsAntigravityPath', path), antigravityShim(cinna, fake.host))
    signInAntigravityHome(cinna.sandbox.home)
    await cinna.page.evaluate(async ({ url, agentId }) => {
      const { id } = await window.api.mcp.upsert({ name: 'Tracker', transportType: 'streamable-http', url, enabled: true })
      await window.api.localAgents.attachMcpProvider(agentId, id)
    }, { url: peer.url, agentId: agent.id })
    await cinna.relaunch()
    await cinna.skipOnboarding()
    await cinna.page.evaluate(() => window.api.localAgents.rescan())
    await expect.poll(async () => (await cinna.page.evaluate(() => window.api.mcp.list())).find((p) => p.name === SERVER)?.status).toBe('connected')

    const page = (): CinnaApp['page'] => cinna.page
    const composer = (): ReturnType<CinnaApp['page']['getByRole']> => page().getByRole('combobox', { name: 'Type a message...', exact: true })
    const block = (): ReturnType<CinnaApp['page']['getByText']> => page().getByText(BLOCK_TITLE, { exact: true })
    // The fake reports each settled batch of calls once; read them in order, however fast they came.
    let toolsRead = 0
    const nextTools = async (): Promise<(typeof fake.tools)[number]> => {
      const at = toolsRead++
      await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBeGreaterThan(at)
      return fake.tools[at]
    }
    const sendTurn = async (text: string): Promise<number> => {
      const index = fake.calls.length
      await composer().fill(text)
      await composer().press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(index + 1)
      return index
    }
    /** Release the turn's tool calls and return the results the fake reports once they are settled. */
    const toolsDone = async (index: number): Promise<{ name: string; outcome: string | null; result?: unknown }[]> => {
      const held = await nextTools()
      const results = held.params.results as { name: string; outcome: string | null; result?: unknown }[]
      held.release({ text: `Turn ${index + 1} finished.` })
      await expect(page().getByText(`Turn ${index + 1} finished.`, { exact: true })).toBeVisible()
      return results
    }

    await page().getByRole('button', { name: 'Agents', exact: true }).click()
    await answerAgentsFolder(cinna)
    await page().getByRole('button', { name: AGENT, exact: true }).click()

    // ---- (1) the block, with a long input first, then a short one --------------------------------------
    const longInput = { title: 'Crash on save', body: Array.from({ length: 70 }, (_, i) => `Line ${i + 1} of the report`).join('\n') }
    const first = await sendTurn('File the long report')
    fake.calls[first].release({ tools: [call(TOOL, longInput)] })
    await expect(block()).toBeVisible()
    await expect(page().getByRole('button', { name: 'Allow once', exact: true })).toBeEnabled()
    await page().screenshot({ path: `${SHOTS}/block-long.png`, animations: 'disabled' })
    expect(peer.calls).toEqual([])
    await page().getByRole('button', { name: 'Deny', exact: true }).click()
    await expect(page().getByText('Denied.', { exact: true }).last()).toBeVisible()
    expect((await toolsDone(first)).map((r) => r.outcome)).toEqual(['reject_once'])
    expect(peer.calls).toEqual([])

    const input = { title: 'Login fails', priority: 'high' }
    await test.step('the ask names the tool, the server and the input, and nothing was sent', async () => {
      const second = await sendTurn('File the ticket')
      fake.calls[second].release({ tools: [call(TOOL, input)] })
      await expect(block()).toBeVisible()
      // Earlier turns’ answered blocks stay in the transcript; the live one is the last.
      await expect(page().getByText(TOOL, { exact: true }).last()).toBeVisible()
      await expect(page().getByText(`on ${SERVER}`, { exact: true }).last()).toBeVisible()
      await expect(page().getByLabel('What it would send').last()).toHaveText(JSON.stringify(input, null, 2))
      await expect(page().getByText(`Always allow remembers ${TOOL} on ${SERVER}, with any input, for this agent only.`, { exact: true })).toBeVisible()
      expect(peer.calls).toEqual([])
      await page().screenshot({ path: `${SHOTS}/block.png`, animations: 'disabled' })
      await page().evaluate(() => { document.documentElement.dataset.theme = 'dark' })
      await page().screenshot({ path: `${SHOTS}/block-dark.png`, animations: 'disabled' })
      await page().evaluate(() => { document.documentElement.dataset.theme = 'light' })

      // ---- (2) Deny ----------------------------------------------------------------------------------
      await page().getByRole('button', { name: 'Deny', exact: true }).click()
      await expect(page().getByText('Denied.', { exact: true }).last()).toBeVisible()
      expect((await toolsDone(second)).map((r) => r.outcome)).toEqual(['reject_once'])
      expect(peer.calls).toEqual([])
      expect(await page().evaluate((id) => window.api.localAgents.grantsList(id), agent.id)).toEqual([])
    })

    await test.step('Always allow runs the call and is remembered for the agent', async () => {
      const third = await sendTurn('File the ticket again')
      fake.calls[third].release({ tools: [call(TOOL, input)] })
      await expect(block()).toBeVisible()
      expect(peer.calls).toEqual([])
      await page().getByRole('button', { name: 'Always allow', exact: true }).click()
      await expect(page().getByText('Allowed, and remembered for this agent.', { exact: true }).last()).toBeVisible()
      const results = await toolsDone(third)
      expect(results.map((r) => r.outcome)).toEqual(['allow_once']) // Cinna keeps the grant itself; the engine is told this call is allowed
      expect(peer.calls).toEqual([{ name: TOOL, arguments: input }])
      expect(await page().evaluate((id) => window.api.localAgents.grantsList(id), agent.id))
        .toEqual([expect.objectContaining({ pattern: JSON.stringify({ server: SERVER, tool: TOOL }) })])
    })

    await test.step('the same tool with other input no longer asks', async () => {
      const other = { title: 'Logout is slow', priority: 'low' }
      const fourth = await sendTurn('File another ticket')
      fake.calls[fourth].release({ tools: [call(TOOL, other)] })
      const results = await toolsDone(fourth)
      expect(results.map((r) => r.outcome)).toEqual(['allow_once'])
      await expect(block()).toHaveCount(0)
      await expect(page().getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0)
      expect(peer.calls).toEqual([{ name: TOOL, arguments: input }, { name: TOOL, arguments: other }])
    })

    await test.step('Cinna’s own tool asked in the same shape raises no block', async () => {
      const fifth = await sendTurn('List my tasks')
      // Any tool the cinna server serves besides the connector's; its name is read off the server itself.
      fake.calls[fifth].release({ tools: [] })
      const listing = await nextTools()
      const own = (listing.params.offered as string[]).find((name) => name === 'tasks_list') ??
        (listing.params.offered as string[]).find((name) => name.startsWith('tasks_'))
      expect(own, 'Cinna serves a tasks_* tool').toBeTruthy()
      listing.release({ tools: [call(own!, {})] })
      const results = await toolsDone(fifth)
      expect(results.map((r) => r.outcome)).toEqual(['allow_once'])
      await expect(page().getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0)
      expect(peer.calls).toHaveLength(2)
    })

    await test.step('the Permissions card lists the grant with its tool and server', async () => {
      // A restart first: it proves the grant is kept, and the card reads it from disk. (Without one the
      // card, already open when the chat remembered it, still says "Nothing yet" — see the report.)
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.localAgents.rescan())
      await page().getByRole('button', { name: 'Agents', exact: true }).click()
      await page().getByRole('button', { name: AGENT, exact: true }).click()
      await expect(page().getByRole('heading', { level: 1 })).toHaveText(AGENT)
      await page().getByRole('button', { name: 'Settings', exact: true }).click()
      await page().getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Security/ }).click()
      const card = page().locator('section').filter({ has: page().getByRole('heading', { level: 2, name: 'Permissions' }) }).last()
      await expect(card.getByText(TOOL, { exact: true })).toBeVisible()
      await expect(card.getByText(`on ${SERVER}`)).toBeVisible()
      await expect(card.getByLabel('Approvals')).toHaveValue('ask')
      await card.scrollIntoViewIfNeeded()
      await page().screenshot({ path: `${SHOTS}/permissions.png`, animations: 'disabled' })
    })

    await test.step('on Automatic, with the grant forgotten, nothing asks', async () => {
      const card = page().locator('section').filter({ has: page().getByRole('heading', { level: 2, name: 'Permissions' }) }).last()
      await card.getByRole('button', { name: /^Forget permission to use a connected MCP server’s tool/ }).click()
      await expect(card.getByText('Nothing yet.', { exact: false })).toBeVisible()
      expect(await page().evaluate((id) => window.api.localAgents.grantsList(id), agent.id)).toEqual([])
      await card.getByLabel('Approvals').selectOption('auto')
      await expect(card.getByLabel('Approvals')).toHaveValue('auto')
      await page().getByRole('button', { name: 'Start chat', exact: true }).click()
      const sixth = await sendTurn('File a third ticket')
      const third = { title: 'Export is empty', priority: 'medium' }
      fake.calls[sixth].release({ tools: [call(TOOL, third)] })
      const results = await toolsDone(sixth)
      expect(results.map((r) => r.outcome)).toEqual(['allow_once'])
      await expect(page().getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0)
      expect(peer.calls).toHaveLength(3)
    })
    expect(fake.unexpected).toEqual([])
  } finally {
    await fake.close()
    await peer.close()
  }
})
