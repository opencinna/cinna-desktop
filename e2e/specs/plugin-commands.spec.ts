import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { mkdirSync } from 'node:fs'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { linkSandboxAccount } from '../fixtures/jobRemoteService'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { scriptAcpEngine, SCRIPT_MODEL } from '../fixtures/scriptAcpEngine'

/**
 * A marketplace plugin's slash commands in a folder agent's composer, against
 * a fake cinna-core and the scripted engine behind the OpenCode launcher (no
 * model): the `/` list shows them under "This agent" and a "<Title> plugin"
 * heading; Enter inserts `/<plugin>:<command> `; → (and the row's button)
 * opens the form, whose fields come from `argument-hint` (`balance`) or from
 * `args:` (`transfer`, and `note` with one); Insert fills the composer; Send sends on the composer's
 * path and the engine receives the expanded template, not the slash text; a
 * value with spaces is double-quoted; Run again re-opens the form with the
 * sent values; turning the plugin off for the agent empties the list.
 *
 * Real: main's plugin service, pluginCommandMenu, Cinna's expansion, the
 * launcher, the composer, popup, dialog and transcript. Faked: cinna-core
 * (discover, batch lookup, archive) and the engine's replies. Not covered:
 * Claude's wrapper plugin running a command, a real model.
 */

const AGENT = 'Plugin Clerk'
const PLUGIN = 'ledger-tools'
const TITLE = 'Ledger Tools'
const MARKETPLACE = { id: randomUUID(), name: 'Acme Plugins' }
const CHAT = 'Command chat'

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

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

function ledgerPlugin(): Buffer {
  return pluginArchive(PLUGIN, {
    '.claude-plugin/plugin.json': JSON.stringify({ name: PLUGIN, displayName: TITLE, version: '1.0.0', description: 'Ledger lookups.' }),
    'commands/balance.md': '---\ndescription: Look up a balance\nargument-hint: [account] [period]\n---\nBalance of the $1 account over $2 end\n',
    'commands/transfer.md': '---\ndescription: Move money\nargs: source, target\n---\nMove money from $1 to $2 end\n',
    'commands/note.md': '---\ndescription: Post a note to the ledger\nargs: message\n---\nPost this note: $ARGUMENTS end\n',
    'commands/ping.md': '---\ndescription: Check the ledger is up\n---\nReply that the ledger is up\n'
  })
}

async function fakeCore(archive: Buffer) {
  const id = randomUUID()
  let host = ''
  const row = {
    id, marketplace_id: MARKETPLACE.id, marketplace_name: MARKETPLACE.name, marketplace_owner: 'Acme Labs', name: PLUGIN,
    description: 'Ledger lookups for the books.', version: '1.0.0', plugin_type: 'claude', supported: true, unsupported_reason: null,
    commit_hash: 'abc123', archive_sha256: sha256(archive), archive_size: archive.length, snapshot_status: 'ready', snapshot_reason: null,
    runs_code: false,
    components: { skills: [], commands: ['balance', 'ping', 'transfer'], agents: [], hooks: null, mcp_servers: [], lsp_servers: [] }
  }
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (value: unknown, status = 200): void => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(value))
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/cinna-desktop') {
      return send({ authorization_endpoint: `${host}/oauth/authorize`, token_endpoint: `${host}/oauth/token`, userinfo_endpoint: `${host}/oauth/userinfo`, instance_name: 'Acme Labs' })
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/llm-plugins/discover') {
      const rows = url.searchParams.get('plugin_type') === 'claude' ? [row] : []
      return send({ data: rows, count: rows.length })
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/llm-plugins/plugins') {
      const data = (url.searchParams.get('ids') ?? '').split(',').includes(id) ? [row] : []
      return send({ data, count: data.length })
    }
    if (req.method === 'GET' && url.pathname === `/api/v1/llm-plugins/plugins/${id}/archive`) {
      if (url.searchParams.get('sha256') !== sha256(archive)) return send({ detail: { code: 'snapshot_missing' } }, 404)
      res.statusCode = 200
      res.setHeader('content-type', 'application/gzip')
      res.setHeader('x-archive-sha256', sha256(archive))
      res.end(archive)
      return
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { id, host, async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}

/** Card screenshots for a UX review, only when asked for: `CINNA_E2E_SHOTS_DIR=<dir>`. */
const SHOTS = process.env.CINNA_E2E_SHOTS_DIR
const cards = (cinna: CinnaApp) => cinna.page.getByTestId('sent-command-card')
async function shot(cinna: CinnaApp, name: string): Promise<void> {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await cinna.page.screenshot({ path: `${SHOTS}/plugin-commands-${name}.png`, animations: 'disabled' })
}

const composer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
const popup = (cinna: CinnaApp) => cinna.page.getByRole('listbox', { name: 'Agent commands', exact: true })
const form = (cinna: CinnaApp, command: string) => cinna.page.getByRole('dialog', { name: command, exact: true })

test('a plugin’s commands are listed, filled in, sent as the expanded template and run again, and leave the list when the plugin is off', async ({ cinna }) => {
  test.setTimeout(240_000)
  const archive = ledgerPlugin()
  const core = await fakeCore(archive)
  const fake = await scriptAcpEngine()
  try {
    await cinna.skipOnboarding()
    await fake.install(cinna)
    await cinna.page.evaluate(async ({ host, model }) => {
      await window.api.settings.set('autoChatTitles', false)
      const provider = await window.api.providers.upsert({ type: 'ollama', name: 'Plugin fixture', baseUrl: host, enabled: true })
      await window.api.chatModes.upsert({ name: 'Default', providerId: provider.id, modelId: model, isDefault: true })
    }, { host: fake.host, model: SCRIPT_MODEL })
    const root = await addAgentRoot(cinna)
    const agent = await createFolderAgent(cinna, root, AGENT, 'Answers ledger questions.')
    await linkSandboxAccount(cinna, core.host)
    await cinna.relaunch()
    await cinna.skipOnboarding()
    const ref = { source: 'core-marketplace-plugin', id: core.id }
    const added = await cinna.page.evaluate(async ({ agentId, ref }) => {
      await window.api.addons.directory(agentId, { refresh: true })
      return window.api.addons.add(agentId, ref)
    }, { agentId: agent.id, ref })
    expect(added.ok).toBe(true)
    await cinna.page.evaluate(async ({ agentId, title }) => {
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title, agentId, router: 'direct' })
      await window.api.chat.showInList(chat.id)
    }, { agentId: agent.id, title: CHAT })
    await cinna.relaunch()
    await cinna.skipOnboarding()
    await cinna.page.evaluate(() => window.api.localAgents.rescan())
    await cinna.page.getByText(CHAT, { exact: true }).click()

    await test.step('the / list groups the plugin’s commands under its heading, after the agent’s own', async () => {
      await composer(cinna).fill('/')
      const list = popup(cinna)
      await expect(list).toBeVisible()
      await expect(list.getByRole('option')).toHaveCount(5)
      // The agent's own /run: command first, then the plugin's, sorted by name.
      await expect(list.getByRole('option').nth(0)).toContainText('/run:status')
      await expect(list.getByRole('option').nth(1)).toContainText(`/${PLUGIN}:balance`)
      await expect(list.getByRole('option').nth(2)).toContainText(`/${PLUGIN}:note`)
      await expect(list.getByRole('option').nth(3)).toContainText(`/${PLUGIN}:ping`)
      await expect(list.getByRole('option').nth(4)).toContainText(`/${PLUGIN}:transfer`)
      await expect(list).toContainText('This agent')
      await expect(list).toContainText(`${TITLE} plugin`)
      await expect(list).toContainText('Look up a balance')
      await expect(cinna.page.getByText('Commands', { exact: true })).toBeVisible()
    })

    await test.step('Enter inserts the command and a space, and does not send', async () => {
      await composer(cinna).fill(`/${PLUGIN}:bal`)
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await composer(cinna).press('Enter')
      await expect(composer(cinna)).toHaveValue(`/${PLUGIN}:balance `)
      await expect(popup(cinna)).toHaveCount(0)
      expect(fake.calls).toHaveLength(0)
    })

    await test.step('→ opens the form with a field per bracketed argument-hint token; Insert fills the composer', async () => {
      await composer(cinna).fill(`/${PLUGIN}:bal`)
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await composer(cinna).press('ArrowRight')
      const dialog = form(cinna, `/${PLUGIN}:balance`)
      await expect(dialog).toBeVisible()
      await expect(dialog).toContainText('Look up a balance')
      await expect(dialog.getByLabel('Account')).toBeFocused()
      await expect(dialog.getByLabel('Period')).toBeVisible()
      await dialog.getByLabel('Account').fill('petty cash')
      await dialog.getByLabel('Period').fill('2026')
      await expect(dialog.getByText(`/${PLUGIN}:balance "petty cash" 2026`, { exact: true })).toBeVisible()
      await dialog.getByRole('button', { name: 'Insert', exact: true }).click()
      await expect(dialog).toHaveCount(0)
      await expect(composer(cinna)).toHaveValue(`/${PLUGIN}:balance "petty cash" 2026 `)
      expect(fake.calls).toHaveLength(0)
    })

    await test.step('the row’s button opens the form with the fields from args:', async () => {
      await composer(cinna).fill('/')
      await expect(popup(cinna).getByRole('option')).toHaveCount(5)
      await cinna.page.getByRole('button', { name: `Fill in arguments for /${PLUGIN}:transfer`, exact: true }).click()
      const dialog = form(cinna, `/${PLUGIN}:transfer`)
      await expect(dialog).toBeVisible()
      await expect(dialog.getByLabel('Source')).toBeVisible()
      await expect(dialog.getByLabel('Target')).toBeVisible()
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(dialog).toHaveCount(0)
    })

    await test.step('Send sends on the composer’s path; the engine gets the expanded template', async () => {
      await composer(cinna).fill(`/${PLUGIN}:tra`)
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await composer(cinna).press('ArrowRight')
      const dialog = form(cinna, `/${PLUGIN}:transfer`)
      await expect(dialog).toBeVisible()
      await dialog.getByLabel('Source').fill('petty cash')
      await dialog.getByLabel('Target').fill('savings')
      await dialog.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(dialog).toHaveCount(0)
      await expect(cards(cinna).filter({ hasText: `/${PLUGIN}:transfer` })).toHaveCount(1)
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(1)
      // Expanded by Cinna: the quoted value is one argument, and the slash text is not what the engine saw.
      expect(fake.calls[0].text).toContain('Move money from petty cash to savings end')
      expect(fake.calls[0].text).toContain(`The user ran the command /${PLUGIN}:transfer. Follow its instructions:`)
      expect(fake.calls[0].text).not.toContain('"petty cash"')
      expect(fake.calls[0].text).not.toContain('$1')
      fake.calls[0].release('Moved.')
      await expect(cinna.page.getByText('Moved.', { exact: true })).toBeVisible({ timeout: 60_000 })
    })

    await test.step('Run again opens the form pre-filled with what was sent, the quoted value included', async () => {
      await cinna.page.getByRole('button', { name: 'Run again', exact: true }).click()
      const dialog = form(cinna, `/${PLUGIN}:transfer`)
      await expect(dialog).toBeVisible()
      await expect(dialog.getByLabel('Source')).toHaveValue('petty cash')
      await expect(dialog.getByLabel('Target')).toHaveValue('savings')
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(dialog).toHaveCount(0)
    })

    await test.step('the sent two-argument command is a card: sub-line, a labeled row per field, and the description on keyboard focus of (i)', async () => {
      const card = cards(cinna).filter({ hasText: `/${PLUGIN}:transfer` })
      await expect(card).toHaveCount(1)
      await expect(card).toContainText(`${TITLE} plugin`)
      await expect(card.locator('dt')).toHaveText(['Source', 'Target'])
      await expect(card.locator('dd')).toHaveText(['petty cash', 'savings'])
      await expect(card.getByRole('button', { name: 'Run again', exact: true })).toBeVisible()
      await shot(cinna, '1-card-with-rows')
      const about = card.getByRole('button', { name: `About /${PLUGIN}:transfer`, exact: true })
      await about.focus()
      await expect(cinna.page.getByLabel(`About /${PLUGIN}:transfer`).filter({ hasText: 'Move money' })).toBeVisible()
      await shot(cinna, '2-card-about-open')
      await cinna.page.keyboard.press('Tab')
    })

    await test.step('arguments that do not fit the fields are text alone, as sent, with no label', async () => {
      await composer(cinna).fill(`/${PLUGIN}:transfer one two three`)
      await composer(cinna).press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(2)
      fake.calls[1].release('Three.')
      await expect(cinna.page.getByText('Three.', { exact: true })).toBeVisible({ timeout: 60_000 })
      const card = cards(cinna).filter({ hasText: 'one two three' })
      await expect(card).toHaveCount(1)
      await expect(card.locator('dt')).toHaveCount(0)
      await expect(card.getByTestId('sent-command-text')).toHaveText('one two three')
      await shot(cinna, '3-card-raw-arguments')
      await card.getByRole('button', { name: 'Run again', exact: true }).click()
      const dialog = form(cinna, `/${PLUGIN}:transfer`)
      await expect(dialog).toBeVisible()
      await expect(dialog.getByLabel('Arguments')).toHaveValue('one two three')
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(dialog).toHaveCount(0)
    })

    await test.step('Enter on the exact name of a command with no arguments sends at once; with arguments it inserts', async () => {
      await composer(cinna).fill(`/${PLUGIN}:ping`)
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await composer(cinna).press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(3)
      await expect(cinna.page.getByRole('combobox', { name: /^Send a follow-up/ })).toHaveValue('')
      fake.calls[2].release('Up.')
      await expect(cinna.page.getByText('Up.', { exact: true })).toBeVisible({ timeout: 60_000 })
      const card = cards(cinna).filter({ hasText: `/${PLUGIN}:ping` })
      await expect(card).toHaveCount(1)
      await expect(card).toContainText(`${TITLE} plugin`)
      await expect(card.locator('dt')).toHaveCount(0)
      await shot(cinna, '4-card-plain')
      await composer(cinna).fill(`/${PLUGIN}:transfer`)
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await composer(cinna).press('Enter')
      await expect(composer(cinna)).toHaveValue(`/${PLUGIN}:transfer `)
      expect(fake.calls).toHaveLength(3)
      await composer(cinna).fill('')
    })

    await test.step('a one-argument command shows its value as text alone: no label, line breaks kept, long text clamped', async () => {
      const lines = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the closing note for the quarter, with enough words to wrap across the card.`)
      await composer(cinna).fill(`/${PLUGIN}:note ${lines.join('\n')}`)
      await composer(cinna).press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(4)
      expect(fake.calls[3].text).toContain('Post this note: Line 1 of the closing note')
      fake.calls[3].release('Noted.')
      await expect(cinna.page.getByText('Noted.', { exact: true })).toBeVisible({ timeout: 60_000 })
      const card = cards(cinna).filter({ hasText: `/${PLUGIN}:note` })
      await expect(card).toHaveCount(1)
      await expect(card.locator('dt')).toHaveCount(0)
      const text = card.getByTestId('sent-command-text')
      await expect(text).toContainText('Line 1 of the closing note')
      expect(await text.evaluate((el) => (el as HTMLElement).innerText.split('\n').length)).toBeGreaterThanOrEqual(40)
      const more = card.getByRole('button', { name: 'Show more', exact: true })
      await expect(more).toBeVisible()
      await card.scrollIntoViewIfNeeded()
      await shot(cinna, '4b-card-one-argument-clamped')
      await more.click()
      await expect(card.getByRole('button', { name: 'Show less', exact: true })).toBeVisible()
      await expect(text).toBeInViewport({ ratio: 0.01 })
      await card.getByRole('button', { name: 'Show less', exact: true }).click()
      await composer(cinna).fill(`/${PLUGIN}:note Short one.`)
      await composer(cinna).press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(5)
      fake.calls[4].release('Got it.')
      await expect(cinna.page.getByText('Got it.', { exact: true })).toBeVisible({ timeout: 60_000 })
      const short = cards(cinna).filter({ hasText: 'Short one.' })
      await expect(short.getByTestId('sent-command-text')).toHaveText('Short one.')
      await expect(short.locator('dt')).toHaveCount(0)
      await expect(short.getByRole('button', { name: 'Show more', exact: true })).toHaveCount(0)
      await shot(cinna, '4c-card-one-argument-short')
    })

    await test.step('the agent’s own /run: command is a card under "This agent"', async () => {
      await composer(cinna).fill('/run:status')
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await composer(cinna).press('Enter')
      const card = cards(cinna).filter({ hasText: '/run:status' })
      await expect(card).toHaveCount(1)
      await expect(card).toContainText('This agent')
      await expect(card).not.toContainText('plugin')
      await expect(card.getByRole('button', { name: 'Run again', exact: true })).toHaveCount(0)
      await shot(cinna, '5-card-run-command')
    })

    await test.step('turned off for this agent, the commands leave the / list and Run again goes', async () => {
      await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
      await cinna.page.getByRole('button', { name: AGENT, exact: true }).click()
      await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
      await cinna.page.getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
      const toggle = cinna.page.getByRole('switch', { name: `Use ${PLUGIN} in this agent’s sessions`, exact: true })
      await expect(toggle).toHaveAttribute('aria-checked', 'true')
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
      await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
      await cinna.page.getByText(CHAT, { exact: true }).click()
      await composer(cinna).fill('/')
      await expect(popup(cinna).getByRole('option')).toHaveCount(1)
      await expect(popup(cinna).getByRole('option')).toContainText('/run:status')
      await expect(popup(cinna)).not.toContainText(PLUGIN)
      await expect(cinna.page.getByRole('button', { name: 'Run again', exact: true })).toHaveCount(0)
      await expect(cards(cinna).filter({ hasText: `${TITLE} plugin` })).toHaveCount(5)
      await expect(cards(cinna).filter({ hasText: `/${PLUGIN}:transfer` }).first().locator('dd').first()).toHaveText('petty cash')
      await shot(cinna, '6-cards-after-plugin-off')
    })
    expect(fake.unexpected).toEqual([])
  } finally {
    await fake.close()
    await core.close()
  }
})
