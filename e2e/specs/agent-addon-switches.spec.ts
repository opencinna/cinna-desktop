import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'

/**
 * A folder agent's connectors are the agent's, not the chat's: the composer
 * shows no chip for them, and the agent chip's menu carries an Addons submenu
 * with a switch per addon. Turning one off asks first, is per agent (Settings →
 * MCP still has the connector enabled), and is reversible from the agent's
 * Addons tab.
 *
 * Real: main, the MCP manager (a loopback streamable-HTTP server with two
 * tools), the renderer's menus and dialogs. Not covered: a marketplace plugin
 * row (needs the fake core and an archive; see marketplace-plugins.spec.ts),
 * a live session losing the tools, a model turn.
 */

const AGENT = 'Switch Clerk'
const CONNECTOR = 'Ledger MCP'
const BASELINE = 'Baseline MCP'
const TITLE = 'Switch chat'
const SHOTS = '/tmp/agent-addon-switches'

async function mcpPeer() {
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 204 : 405); res.end(); return }
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id?: string | number; method: string }
      if (rpc.id === undefined) { res.writeHead(202); res.end(); return }
      const common = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
      const tool = (name: string) => ({ name, description: `Do ${name} against the ledger.`, inputSchema: { type: 'object', properties: {} } })
      const result =
        rpc.method === 'server/discover'
          ? { ...common, supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
          : rpc.method === 'tools/list'
            ? { ...common, tools: [tool('ledger_lookup'), tool('ledger_post')] }
            : {}
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }
}

const composer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
const agentChip = (cinna: CinnaApp) => cinna.page.getByRole('button', { name: new RegExp(`^(${AGENT}|Agent .${AGENT}. attached as a participant)$`) })
const mcpChip = (cinna: CinnaApp, name: string) => cinna.page.getByText(name, { exact: true })
const parentMenu = (cinna: CinnaApp) => cinna.page.getByRole('menu', { name: `Agent ${AGENT}`, exact: true })
const submenu = (cinna: CinnaApp) => cinna.page.getByRole('menu', { name: `Addons for ${AGENT}`, exact: true })
const addonsItem = (cinna: CinnaApp) => parentMenu(cinna).getByRole('menuitem', { name: /^Addons/ })

async function openSubmenu(cinna: CinnaApp): Promise<void> {
  await agentChip(cinna).click()
  await expect(parentMenu(cinna)).toBeVisible()
  await addonsItem(cinna).click()
  await expect(submenu(cinna)).toBeVisible()
}

test('the chip menu’s Addons switches a connector off for the agent only, and the Addons tab turns it back on', async ({ cinna }) => {
  const peer = await mcpPeer()
  try {
    await cinna.skipOnboarding()
    const root = await addAgentRoot(cinna)
    const agent = await createFolderAgent(cinna, root, AGENT)
    const chatId = await cinna.page.evaluate(async ({ url, agentId, title, ledger, baseline }) => {
      const ledgerId = (await window.api.mcp.upsert({ name: ledger, transportType: 'streamable-http', url, enabled: true })).id
      const baselineId = (await window.api.mcp.upsert({ name: baseline, transportType: 'streamable-http', url, enabled: true })).id
      await window.api.localAgents.attachMcpProvider(agentId, ledgerId)
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title, agentId, router: 'direct' })
      await window.api.chat.setMcpProviders(chat.id, [baselineId])
      await window.api.chat.showInList(chat.id)
      return chat.id
    }, { url: peer.url, agentId: agent.id, title: TITLE, ledger: CONNECTOR, baseline: BASELINE })
    await cinna.relaunch()
    await cinna.skipOnboarding()
    await cinna.page.evaluate(() => window.api.localAgents.rescan())
    await expect.poll(async () => (await cinna.page.evaluate(() => window.api.mcp.list())).map((p) => p.status)).toEqual(['connected', 'connected'])
    expect(chatId).toBeTruthy()

    await test.step('new chat with the agent selected: no chip for the agent’s connector', async () => {
      await composer(cinna).fill('@')
      await cinna.page.getByRole('listbox', { name: 'Agents and MCP servers' }).getByRole('option').filter({ hasText: AGENT }).click()
      await expect(agentChip(cinna)).toBeVisible()
      await expect(cinna.page.getByText(CONNECTOR, { exact: true })).toHaveCount(0)
    })

    await test.step('the existing chat shows the baseline chip, still no chip for the agent’s connector', async () => {
      await cinna.page.getByText(TITLE, { exact: true }).click()
      await expect(agentChip(cinna)).toBeVisible()
      await expect(mcpChip(cinna, BASELINE)).toBeVisible()
      await expect(cinna.page.getByText(CONNECTOR, { exact: true })).toHaveCount(0)
    })

    await test.step('the Addons item opens a submenu beside the menu; the parent stays open', async () => {
      await openSubmenu(cinna)
      await expect(parentMenu(cinna)).toBeVisible()
      await expect(addonsItem(cinna)).toHaveAttribute('aria-haspopup', 'menu')
      const row = submenu(cinna).getByRole('menuitemcheckbox', { name: CONNECTOR, exact: true })
      await expect(row).toHaveAttribute('aria-checked', 'true')
      await expect(submenu(cinna).getByRole('menuitemcheckbox')).toHaveCount(1)
      await expect(row).toContainText(/≈ [\d.,]+k? tokens/)
      const [p, s] = await Promise.all([parentMenu(cinna).boundingBox(), submenu(cinna).boundingBox()])
      expect(s!.x).toBeGreaterThanOrEqual(p!.x + p!.width - 8)
      await cinna.page.screenshot({ path: `${SHOTS}-submenu.png`, animations: 'disabled' })
    })

    await test.step('turning it off asks first, then closes both menus', async () => {
      await submenu(cinna).getByRole('menuitemcheckbox', { name: CONNECTOR, exact: true }).click()
      const dialog = cinna.page.getByRole('dialog', { name: `Turn off ${CONNECTOR} for ${AGENT}?`, exact: true })
      await expect(dialog).toBeVisible()
      // In a chat that does not keep the connector through its mode or an on-demand row: it leaves the session now.
      await expect(dialog).toContainText('It leaves this chat’s session now')
      await cinna.page.screenshot({ path: `${SHOTS}-confirm.png`, animations: 'disabled' })
      await dialog.getByRole('button', { name: 'Turn off', exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(parentMenu(cinna)).toHaveCount(0)
      await expect(submenu(cinna)).toHaveCount(0)
    })

    await test.step('reopened: the connector is not listed, "Show 1 turned off" leads to the Addons tab', async () => {
      await openSubmenu(cinna)
      await expect(submenu(cinna).getByRole('menuitemcheckbox')).toHaveCount(0)
      await submenu(cinna).getByRole('menuitem', { name: 'Show 1 turned off', exact: true }).click()
      await expect(cinna.page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
      await expect(cinna.page.getByRole('tab', { name: /^Addons/ })).toHaveAttribute('aria-selected', 'true')
    })

    const toggle = cinna.page.getByRole('switch', { name: `Use ${CONNECTOR} in this agent’s sessions`, exact: true })
    const card = cinna.page.locator('[data-addon-row="mcp"]').filter({ hasText: CONNECTOR })
    await test.step('the Addons tab has the row off, and Settings → MCP still has it enabled', async () => {
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
      await expect(card.getByText('Off for this agent', { exact: true })).toBeVisible()
      await cinna.page.screenshot({ path: `${SHOTS}-addons-tab.png`, animations: 'disabled' })
      const provider = (await cinna.page.evaluate(() => window.api.mcp.list())).find((p) => p.name === CONNECTOR)
      expect(provider).toMatchObject({ enabled: true, status: 'connected' })
    })

    await test.step('turning it on in the tab lists it in the chip submenu again', async () => {
      const before = await toggle.boundingBox()
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-checked', 'true')
      await expect(card.getByText('Off for this agent', { exact: true })).toHaveCount(0)
      // The badge leaving moves nothing under the pointer: the switch stays where it was.
      expect(await toggle.boundingBox()).toEqual(before)
      await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
      await cinna.page.getByText(TITLE, { exact: true }).click()
      await openSubmenu(cinna)
      await expect(submenu(cinna).getByRole('menuitemcheckbox', { name: CONNECTOR, exact: true })).toHaveAttribute('aria-checked', 'true')
      await cinna.page.keyboard.press('Escape')
    })

    await test.step('keyboard: ArrowRight opens the submenu inside, Escape closes only it', async () => {
      await agentChip(cinna).click()
      await expect(parentMenu(cinna)).toBeVisible()
      await addonsItem(cinna).focus()
      await cinna.page.keyboard.press('ArrowRight')
      await expect(submenu(cinna)).toBeVisible()
      await expect(submenu(cinna).getByRole('menuitemcheckbox', { name: CONNECTOR, exact: true })).toBeFocused()
      await cinna.page.keyboard.press('Escape')
      await expect(submenu(cinna)).toHaveCount(0)
      await expect(parentMenu(cinna)).toBeVisible()
      await expect(addonsItem(cinna)).toBeFocused()
    })
  } finally { await peer.close() }
})
