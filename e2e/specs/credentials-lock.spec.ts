import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, relative } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { installFakeAcpEngine } from '../fixtures/fakeAcpEngine'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import type { LocalAgentDto } from '../../src/shared/localAgents'
import { MANIFEST_FILE } from '../../src/shared/kit/manifest'

/**
 * Credentials Lock, scripted (no model, no billing).
 *
 * A kit agent `Ledger` has a local `api_token` credential `Fixture token` (slot
 * `fixture`) attached and one catalog command, `/run:token-check`, whose script
 * reads the slot through the kit reader (`scripts/cinna_credentials.py`) and
 * prints the sha256 prefix of the header value (a printed value would be
 * redacted from command output), or `CredentialLocked: <message>` and exit 3
 * when the read is refused.
 *
 * Presence is the test hook (`CINNA_CREDLOCK_FAKE=1`, unpackaged only): every
 * prompt is a JSON line in `<userData>/credlock-fake-prompts.jsonl` and is
 * answered from `<userData>/credlock-fake.json` (`approve`, `deny`, `hang`).
 * `CINNA_CREDLOCK_FAKE_HOLD_MS` shortens the broker's 90 s hold to HOLD_MS.
 *
 * ## What it proves
 *
 * - Turning the lock on in Security → Credentials Lock removes the generated
 *   `credentials/credentials.json`; from then on, at every step, nothing under
 *   `credentials/` but the scaffold's authored files exists, nothing under
 *   `<userData>/agent-credentials/` but an inventory, and no file in the
 *   scratch directory.
 * - Unlock on use: the first read prompts once, naming agent and credential,
 *   gets the value, and Security reads Unlocked; a second read in the window
 *   does not prompt. Lock now → Locked, and the next read prompts again. A
 *   refused prompt fails the read with `CredentialLocked` and no value.
 * - Turning the lock off takes a prompt and the next run writes the file again.
 * - A read held on a prompt nobody answers shows `Waiting for you to unlock
 *   Ledger’s credentials` in the agent chat's composer, which clears when the
 *   hold ends.
 * - A scheduled command whose read nobody unlocks fails with the lock's
 *   reason and raises the Inbox card.
 * - A scheduled prompt's turn (on the scriptable fake ACP engine, no model)
 *   gets the broker env and no file; a read under that turn that nobody
 *   unlocks is 423, and once the turn has completed the Inbox card says the
 *   schedule ran while the credentials stayed locked.
 * - With the slot declared and its token in `credentials/.env`, the Security
 *   row counts the file's values; Import… lists the slot and the name that
 *   stays; Cancel changes nothing; Import leaves the name as a `# moved into
 *   Cinna` comment, the row counts only what stays, and the next locked read
 *   prompts and gets the imported value from the broker.
 *
 * ## What it does not
 *
 * A real Touch ID / password sheet, the in-app dialog (Linux/Windows), the
 * window expiring on its own, screen lock / sleep, Lock after changes, a
 * service-account key in scratch, bare agents, an import refused or racing an edit, or a real
 * engine turn reading the broker (`live-credentials-lock.spec.ts`).
 */

const HOLD_MS = 4_000
const ENV_PATH = 'credentials/.env'
/** `FIXTURE_TOKEN_` is the slot's derived prefix; `UNRELATED_SETTING` is under no slot's. */
const ENV_TEXT = `# Written by hand\nFIXTURE_TOKEN_API_TOKEN=credlock-e2e-env-secret-5521\nUNRELATED_SETTING=stays-here\n`
const ENV_SECRET = 'credlock-e2e-env-secret-5521'
const ENV_HASH = createHash('sha256').update(`Bearer ${ENV_SECRET}`).digest('hex').slice(0, 12)
test.use({ env: { CINNA_CREDLOCK_FAKE: '1', CINNA_CREDLOCK_FAKE_HOLD_MS: String(HOLD_MS) } })

const AGENT = 'Ledger'
const CREDENTIAL = 'Fixture token'
const SLOT = 'fixture'
const SECRET = 'credlock-e2e-fixture-secret-7319'
const HASH = createHash('sha256').update(`Bearer ${SECRET}`).digest('hex').slice(0, 12)
const VALUE_LINE = `token-check: ${SLOT}=${HASH}`
const REASON = `${AGENT} wants to use ${CREDENTIAL}`
const SWITCH = 'Lock this agent’s credentials'
/** The reader's `CredentialLocked` on the broker's 423, as the script prints it. */
const LOCKED_LINE = "token-check: CredentialLocked: credential 'fixture' locked: the user declined or did not unlock Cinna in time (The user did not unlock this agent's credentials in Cinna.)."
const WAITING = `Waiting for you to unlock ${AGENT}’s credentials`

const TOKEN_CHECK = `import hashlib
import sys

from cinna_credentials import CredentialLocked, require_slot

try:
    value = require_slot("${SLOT}")["http_header_value"]
except CredentialLocked as error:
    print(f"token-check: CredentialLocked: {error}")
    sys.exit(3)
print("token-check: ${SLOT}=" + hashlib.sha256(value.encode()).hexdigest()[:12])
`

async function keychain(cinna: CinnaApp): Promise<void> {
  // Only this disposable Electron process. Never touches the real OS keychain.
  await cinna.electronApp.evaluate(({ safeStorage }) => {
    safeStorage.isAsyncEncryptionAvailable = async () => true
    safeStorage.encryptStringAsync = async (text) => Buffer.from([...Buffer.from(text)].map((b) => b ^ 0x95))
    safeStorage.decryptStringAsync = async (bytes) => ({ result: Buffer.from([...bytes].map((b) => b ^ 0x95)).toString(), shouldReEncrypt: false })
  })
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
}

interface Arranged { agent: LocalAgentDto; authored: string[] }

function answer(cinna: CinnaApp, value: 'approve' | 'deny' | 'hang'): void {
  writeFileSync(join(cinna.sandbox.userData, 'credlock-fake.json'), JSON.stringify({ answer: value }))
}

function prompts(cinna: CinnaApp): { reason: string; at: number }[] {
  const path = join(cinna.sandbox.userData, 'credlock-fake-prompts.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { reason: string; at: number })
}

/** The locked state on disk: authored files only under `credentials/`, an inventory at most in the store, no scratch file. */
function expectNothingOnDisk(cinna: CinnaApp, { agent, authored }: Arranged): void {
  expect(existsSync(join(agent.path, 'credentials', 'credentials.json')), 'no credentials/credentials.json').toBe(false)
  expect(filesUnder(join(agent.path, 'credentials')), 'only the authored files under credentials/').toEqual(authored)
  const store = filesUnder(join(cinna.sandbox.userData, 'agent-credentials'))
  expect(store.filter((name) => !name.endsWith('inventory.json')), 'nothing but an inventory under agent-credentials/').toEqual([])
  expect(filesUnder(join(cinna.sandbox.userData, 'credentials-scratch')), 'no scratch file').toEqual([])
}

/** A kit agent with the credential attached (its file written, as without the lock) and `/run:token-check`. */
async function arrange(cinna: CinnaApp): Promise<Arranged> {
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, AGENT, 'Keeps the ledger.')
  writeFileSync(join(agent.path, 'scripts', 'token_check.py'), TOKEN_CHECK)
  appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'),
    '  - name: token-check\n    description: Read the fixture slot and print its hash.\n    command: python scripts/token_check.py\n')
  const authored = filesUnder(join(agent.path, 'credentials'))
  // Seeded agents reach the agent page's command list after a restart.
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await keychain(cinna)
  const saved = await cinna.page.evaluate((input) => window.api.serviceCredentials.save(input),
    { name: CREDENTIAL, type: 'api_token' as const, serviceUri: SLOT, values: { api_token: SECRET } })
  if (!saved.ok) throw new Error(saved.message)
  const attached = await cinna.page.evaluate(({ id, ref }) => window.api.serviceCredentials.setAttachments(id, 'local', [ref]), { id: agent.id, ref: saved.value.id })
  expect(attached.ok).toBe(true)
  // Without the lock the generation is a file: the witness the locked checks look for.
  expect(readFileSync(join(agent.path, 'credentials', 'credentials.json'), 'utf8')).toContain(SECRET)
  return { agent, authored }
}

/**
 * The `.env` case (L8): the same agent with the slot declared in its manifest and nothing
 * attached, `credentials/.env` holding the token under the slot's prefix and one name no
 * slot reads, and the lock on.
 */
async function arrangeEnv(cinna: CinnaApp): Promise<Arranged> {
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, AGENT, 'Keeps the ledger.')
  writeFileSync(join(agent.path, 'scripts', 'token_check.py'), TOKEN_CHECK)
  appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'),
    '  - name: token-check\n    description: Read the fixture slot and print its hash.\n    command: python scripts/token_check.py\n')
  const manifestPath = join(agent.path, MANIFEST_FILE)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  manifest.credentials = [{ name: CREDENTIAL, type: 'api_token', service_uri: SLOT }]
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(join(agent.path, ENV_PATH), ENV_TEXT)
  const authored = filesUnder(join(agent.path, 'credentials'))
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await keychain(cinna)
  const arranged = { agent, authored }
  await lockOverIpc(cinna, arranged)
  return arranged
}

async function lockOverIpc(cinna: CinnaApp, arranged: Arranged): Promise<void> {
  const set = await cinna.page.evaluate((id) => window.api.credentialsLock.set(id, { lockAfterMs: 300_000 }), arranged.agent.id)
  expect(set).toEqual({ ok: true })
  await expect.poll(() => existsSync(join(arranged.agent.path, 'credentials', 'credentials.json')), { message: 'the file goes' }).toBe(false)
}

async function openAgentSettings(cinna: CinnaApp, tab: RegExp | string): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await agentRow(cinna).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tablist', { name: 'Agent details', exact: true })
    .getByRole('tab', typeof tab === 'string' ? { name: tab, exact: true } : { name: tab }).click()
}

/** The sidebar row: named `Ledger`, or `Ledger Credentials unlocked` while the open-lock badge shows. */
function agentRow(cinna: CinnaApp) {
  return cinna.page.getByRole('button', { name: new RegExp(`^${AGENT}( Credentials unlocked)?$`) })
}

function unlockedBadge(cinna: CinnaApp) {
  return agentRow(cinna).getByRole('img', { name: 'Credentials unlocked', exact: true })
}

function lockSection(cinna: CinnaApp) {
  return cinna.page.locator('section').filter({ has: cinna.page.getByRole('heading', { level: 2, name: 'Credentials Lock', exact: true }) })
}

/** Commands → Run on `/run:token-check`: a new chat bound to the agent, its output the first code block. */
async function runTokenCheck(cinna: CinnaApp): Promise<void> {
  const chats = async () => (await cinna.page.evaluate(() => window.api.chat.list())).length
  const before = await chats()
  await openAgentSettings(cinna, /^Commands/)
  await cinna.page.getByRole('listitem').filter({ hasText: '/run:token-check' }).getByRole('button', { name: 'Run', exact: true }).click()
  await expect.poll(chats, { message: 'Run opens a new chat' }).toBe(before + 1)
}

/**
 * The run failed on the refused read: exit 3 folded behind Details, which shows the
 * reader's `CredentialLocked` (423 from the broker) and no value.
 */
async function expectLockedFailure(cinna: CinnaApp): Promise<void> {
  const chat = shownChat(cinna)
  await expect(chat.getByText(/^"uv run (python )?scripts\/token_check\.py" exited with code 3\.$/)).toBeVisible({ timeout: 60_000 })
  await chat.getByRole('button', { name: 'Details', exact: true }).click()
  // After whatever uv printed creating the folder's environment on a first run.
  await expect(chat).toContainText(LOCKED_LINE)
  await expect(chat.getByText(HASH)).toHaveCount(0)
}

/**
 * The chat on screen. A chat switch leaves an `aria-hidden` clone of the outgoing view
 * (`.chat-transition-snapshot`), which in this background window stays for seconds.
 */
function shownChat(cinna: CinnaApp) {
  return cinna.page.locator('.chat-transition > :not(.chat-transition-snapshot)')
}

/** The shown chat's command output (earlier chats stay mounted, hidden). */
function output(cinna: CinnaApp) {
  return shownChat(cinna).locator('pre code')
}

test('the lock keeps the file off disk, unlocks on use, Lock now and a refusal lock it, and off restores the file', async ({ cinna }) => {
  test.setTimeout(150_000)
  const arranged = await arrange(cinna)
  const page = () => cinna.page

  await test.step('Security → Credentials Lock: the switch turns the lock on and the file goes', async () => {
    await openAgentSettings(cinna, 'Security')
    const section = lockSection(cinna)
    const toggle = section.getByRole('switch', { name: SWITCH, exact: true })
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await expect(section.locator('[data-credentials-lock-state]')).toHaveText('Locked')
    await expect(unlockedBadge(cinna)).toHaveCount(0)
    await expect.poll(() => existsSync(join(arranged.agent.path, 'credentials', 'credentials.json')), { message: 'the file goes' }).toBe(false)
    expect(prompts(cinna), 'turning it on takes no prompt').toEqual([])
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('the first read prompts once, naming agent and credential, and gets the value', async () => {
    answer(cinna, 'approve')
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(VALUE_LINE, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON])
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('Security reads Unlocked with its countdown, and Lock now', async () => {
    await openAgentSettings(cinna, 'Security')
    const state = lockSection(cinna).locator('[data-credentials-lock-state]')
    await expect(state).toHaveText(/^Unlocked · locks in [0-9]:[0-5][0-9]$/)
    await expect(unlockedBadge(cinna)).toBeVisible()
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('a second read in the window prompts no more', async () => {
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(VALUE_LINE, { timeout: 60_000 })
    expect(prompts(cinna)).toHaveLength(1)
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('Lock now locks it, and the next read prompts again', async () => {
    await openAgentSettings(cinna, 'Security')
    const section = lockSection(cinna)
    await section.getByRole('button', { name: 'Lock now', exact: true }).click()
    await expect(section.locator('[data-credentials-lock-state]')).toHaveText('Locked')
    await expect(section.getByRole('button', { name: 'Lock now', exact: true })).toHaveCount(0)
    await expect(unlockedBadge(cinna)).toHaveCount(0)
    expectNothingOnDisk(cinna, arranged)
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(VALUE_LINE, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON, REASON])
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('a refused prompt fails the read with CredentialLocked and no value', async () => {
    await openAgentSettings(cinna, 'Security')
    await lockSection(cinna).getByRole('button', { name: 'Lock now', exact: true }).click()
    await expect(lockSection(cinna).locator('[data-credentials-lock-state]')).toHaveText('Locked')
    answer(cinna, 'deny')
    await runTokenCheck(cinna)
    await expectLockedFailure(cinna)
    expect(prompts(cinna)).toHaveLength(3)
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('turning the lock off takes a prompt, and the next run writes the file again', async () => {
    answer(cinna, 'approve')
    await openAgentSettings(cinna, 'Security')
    const toggle = lockSection(cinna).getByRole('switch', { name: SWITCH, exact: true })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(prompts(cinna)).toHaveLength(4)
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(VALUE_LINE, { timeout: 60_000 })
    expect(prompts(cinna), 'an unlocked agent reads its file without a prompt').toHaveLength(4)
    expect(readFileSync(join(arranged.agent.path, 'credentials', 'credentials.json'), 'utf8')).toContain(SECRET)
  })
})

test('a read waiting on the unlock shows the composer notice, which clears when the hold ends', async ({ cinna }) => {
  test.setTimeout(120_000)
  const arranged = await arrange(cinna)
  await lockOverIpc(cinna, arranged)
  expectNothingOnDisk(cinna, arranged)
  answer(cinna, 'hang')
  await runTokenCheck(cinna)
  const notice = cinna.page.getByText(WAITING, { exact: true })
  await expect(notice).toBeVisible({ timeout: 60_000 })
  const unlock = shownChat(cinna).getByRole('button', { name: 'Unlock', exact: true })
  await expect(unlock).toBeVisible()
  expect(prompts(cinna).map((p) => p.reason)).toEqual([REASON])
  expectNothingOnDisk(cinna, arranged)
  await expect(notice).toHaveCount(0, { timeout: HOLD_MS + 10_000 })
  await expect(unlock).toHaveCount(0)
  await expectLockedFailure(cinna)
  expectNothingOnDisk(cinna, arranged)
})

test('a scheduled command whose read nobody unlocks fails, and the Inbox says so', async ({ cinna }) => {
  test.setTimeout(180_000)
  const arranged = await arrange(cinna)
  await lockOverIpc(cinna, arranged)
  answer(cinna, 'hang')
  const schedule = 'Nightly ledger'
  const saved = await cinna.page.evaluate(async ({ agentId, name }) => {
    const me = await window.api.auth.getCurrent()
    const editor = await window.api.localSchedules.editor(agentId)
    const preview = await window.api.localSchedules.preview({ cron: '* * * * *', timezone: 'UTC', agentId, profileUserId: me!.id, command: '/run:token-check' })
    await window.api.localSchedules.save({ profileUserId: me!.id, agentId, expectedStamp: editor.stamp, name, executionType: 'script_trigger',
      command: '/run:token-check', commandRevision: preview.commandRevision, cron: '* * * * *', timezone: 'UTC', enabled: true })
    return (await window.api.localSchedules.list(agentId)).find((item) => item.name === name)!
  }, { agentId: arranged.agent.id, name: schedule })
  expect(saved.binding?.enabled).toBe(true)
  const last = () => cinna.page.evaluate(async ({ agentId, name }) =>
    (await window.api.localSchedules.list(agentId)).find((item) => item.name === name)?.binding?.last ?? null, { agentId: arranged.agent.id, name: schedule })
  await expect.poll(async () => (await last())?.status ?? 'none', { message: 'the occurrence ends', timeout: 80_000 + HOLD_MS, intervals: [500] })
    .toBe('failed')
  // Only this occurrence: the next minute would join the same unanswered prompt.
  await cinna.page.evaluate((id) => window.api.localSchedules.disable(id), saved.binding!.id)
  expect(await last()).toMatchObject({ status: 'failed', resultKind: 'execution_error',
    reason: `The command failed while ${AGENT}’s credentials stayed locked: nobody confirmed the unlock within 90 s.` })
  expect(prompts(cinna).map((p) => p.reason)).toEqual([REASON])
  expectNothingOnDisk(cinna, arranged)

  await cinna.page.getByRole('button', { name: /^Inbox/ }).click()
  const card = cinna.page.getByRole('article', { name: `${AGENT}’s credentials stayed locked during a scheduled run`, exact: true })
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(card).toContainText(`“${schedule}” failed while they stayed locked: nobody confirmed the unlock within 90 s. It asked for ${CREDENTIAL}.`)
  await card.getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(card.getByRole('status')).toHaveText('Dismissed.')
})

/** A model catalogue for the OpenCode launcher (it refuses a turn without a model); no model is ever called. */
async function catalogue(): Promise<{ host: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'qwen3:8b', model: 'qwen3:8b', details: { family: 'qwen3', parameter_size: '8.2B' } }] })); return }
    if (req.url === '/api/version') { res.end(JSON.stringify({ version: '0.6.2' })); return }
    res.statusCode = 404; res.end('{}')
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}

test('a scheduled prompt run whose read nobody unlocks raises the Inbox card once its turn has ended', async ({ cinna }) => {
  test.setTimeout(240_000)
  const models = await catalogue()
  try {
    const arranged = await arrange(cinna)
    // The turn stays open long enough for a read under it to run out its hold, then completes.
    const acp = await installFakeAcpEngine(cinna, { prompt: { delayMs: 12_000, emit: [
      { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ledger checked.' } } }
    ] } })
    await cinna.page.evaluate(async (host) => {
      const provider = await window.api.providers.upsert({ type: 'ollama', name: 'Credentials Lock fixture', baseUrl: host, enabled: true })
      await window.api.chatModes.upsert({ name: 'Default', providerId: provider.id, modelId: 'qwen3:8b', isDefault: true })
    }, models.host)
    await lockOverIpc(cinna, arranged)
    answer(cinna, 'hang')
    const schedule = 'Morning ledger'
    const saved = await cinna.page.evaluate(async ({ agentId, name }) => {
      const me = await window.api.auth.getCurrent()
      const editor = await window.api.localSchedules.editor(agentId)
      await window.api.localSchedules.save({ profileUserId: me!.id, agentId, expectedStamp: editor.stamp, name, executionType: 'static_prompt',
        prompt: 'Check the ledger.', cron: '* * * * *', timezone: 'UTC', enabled: true })
      return (await window.api.localSchedules.list(agentId)).find((item) => item.name === name)!
    }, { agentId: arranged.agent.id, name: schedule })
    expect(saved.binding?.enabled).toBe(true)

    // The scheduled turn reached the engine: its env names the broker, never a file.
    await expect.poll(() => acp.received('session/prompt').length, { message: 'the scheduled turn prompts', timeout: 80_000, intervals: [500] }).toBe(1)
    // Only this occurrence: the next minute would start a second turn.
    await cinna.page.evaluate((id) => window.api.localSchedules.disable(id), saved.binding!.id)
    const env = acp.log().filter((entry) => entry.dir === 'start').at(-1)!.env!
    expect(env.CINNA_CREDENTIALS_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/credentials\/all$/)
    expect(env.CINNA_CREDENTIALS_PATH).toBeUndefined()
    expectNothingOnDisk(cinna, arranged)

    // A read under the scheduled turn, as a script the engine ran would make it: nobody unlocks.
    const read = await fetch(env.CINNA_CREDENTIALS_URL, { method: 'POST', headers: { authorization: `Bearer ${env.CINNA_CREDENTIALS_TOKEN}`, 'content-type': 'application/json' }, body: '{}' })
    expect(read.status).toBe(423)
    expect(prompts(cinna).map((p) => p.reason)).toEqual([REASON])

    const last = () => cinna.page.evaluate(async ({ agentId, name }) =>
      (await window.api.localSchedules.list(agentId)).find((item) => item.name === name)?.binding?.last ?? null, { agentId: arranged.agent.id, name: schedule })
    await expect.poll(async () => (await last())?.status ?? 'none', { message: 'the occurrence completes', timeout: 60_000, intervals: [500] }).toBe('completed')
    expectNothingOnDisk(cinna, arranged)

    await cinna.page.getByRole('button', { name: /^Inbox/ }).click()
    const card = cinna.page.getByRole('article', { name: `${AGENT}’s credentials stayed locked during a scheduled run`, exact: true })
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card).toContainText(`“${schedule}” ran while they stayed locked: nobody confirmed the unlock within 90 s. It asked for ${CREDENTIAL}.`)
    await expect(card).toHaveCount(1)
  } finally { await models.close() }
})

test('Import… moves the .env values for a declared slot into Cinna, and the next locked read gets them from the broker', async ({ cinna }) => {
  test.setTimeout(120_000)
  const arranged = await arrangeEnv(cinna)
  const envPath = join(arranged.agent.path, ENV_PATH)
  expectNothingOnDisk(cinna, arranged)
  await openAgentSettings(cinna, 'Security')
  const section = lockSection(cinna)
  const row = section.locator('[data-credentials-lock-env]')
  await expect(row).toHaveText('credentials/.env still holds 2 values outside the lock')

  await test.step('Import… lists the slot and what stays; Cancel changes nothing', async () => {
    await section.getByRole('button', { name: 'Import…', exact: true }).click()
    const dialog = cinna.page.getByRole('dialog', { name: 'Import credentials/.env', exact: true })
    const slots = dialog.getByRole('list', { name: 'Credentials to import', exact: true }).getByRole('listitem')
    await expect(slots).toHaveCount(1)
    await expect(slots).toContainText(CREDENTIAL)
    await expect(slots).toContainText('FIXTURE_TOKEN_API_TOKEN')
    await expect(dialog.getByRole('list', { name: 'Staying in credentials/.env', exact: true }))
      .toHaveText('UNRELATED_SETTING no declared credential uses it')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(readFileSync(envPath, 'utf8')).toBe(ENV_TEXT)
    await expect(row).toHaveText('credentials/.env still holds 2 values outside the lock')
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('Import: the values leave the file, the names stay as comments, and the row counts what stays', async () => {
    await section.getByRole('button', { name: 'Import…', exact: true }).click()
    const dialog = cinna.page.getByRole('dialog', { name: 'Import credentials/.env', exact: true })
    await dialog.getByRole('button', { name: 'Import 1 credential', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(readFileSync(envPath, 'utf8')).toBe('# Written by hand\n# FIXTURE_TOKEN_API_TOKEN=  # moved into Cinna (Credentials Lock)\nUNRELATED_SETTING=stays-here\n')
    expect(readFileSync(envPath, 'utf8')).not.toContain(ENV_SECRET)
    await expect(row).toHaveText('credentials/.env still holds 1 value outside the lock')
    const attached = await cinna.page.evaluate((id) => window.api.serviceCredentials.attachments(id), arranged.agent.id)
    expect(attached.ok && attached.value.map((a) => a.state)).toEqual(['ready'])
    expect(prompts(cinna), 'the import itself takes no prompt').toEqual([])
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('the next locked read prompts and gets the imported value through the broker', async () => {
    answer(cinna, 'approve')
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(`token-check: ${SLOT}=${ENV_HASH}`, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON])
    expectNothingOnDisk(cinna, arranged)
  })
})
