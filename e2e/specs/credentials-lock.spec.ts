import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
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
 * - Round 2 (the slot declared in the manifest, nothing attached):
 *   - W5: Finish setup of a locked agent saves the value into a local record attached to the
 *     slot, which then reads Protected; `credentials/.env` is never created, and the next locked
 *     read gets the value from the broker.
 *   - W6: a declared value written into `credentials/.env` while locked becomes a `# moved into
 *     Cinna` comment on its own, leaves no plaintext under `credentials/`, raises the composer's
 *     `Protected …` row with Tell agent, and the next locked read gets it from the broker. An
 *     undeclared name is left as it is and raises the `… no credential slot declares it` row,
 *     which goes when the line goes.
 *   - P3: turning the lock on with a value already in `.env` asks first, naming it; Turn on
 *     moves it, with no protection notice.
 *   - W7 / X1 / X4 (round 3): Security keeps no protected list; the agent's Credentials tab shows
 *     the record as a row with the `Protected` badge, Reveal, Remove, Edit and Detach. Replace
 *     (write-only; the next read gets the new value, no prompt), Reveal behind the prompt (shown,
 *     then masked; refused, nothing shown), Remove (in-card confirm; the row goes and the record
 *     is detached).
 *   - X2 (round 3): on a locked agent the Credentials card header, the Open in menu, the Folder
 *     tab's `credentials/.env` row and the runtime panel's secrets link each open the `Edit
 *     credentials` dialog, with nothing handed to the OS shell and no `credentials/.env` created;
 *     a protected row's Edit opens it focused on that slot's row. Screenshots under
 *     `drafts/credlock_round3/` (gitignored).
 *   - W6 files (R2-D2): a `.pem` dropped into `credentials/` of a locked agent is gone after the
 *     stability wait, a protected `file` row and the composer's `Protected signing.pem — scripts
 *     read it with credential_file_path("signing.pem")` appear, and a script reading it through the
 *     kit reader (path and bytes) gets the same SHA-256, its scratch copy gone at exit. A service-
 *     account JSON fills the declared `google_service_account` slot. A 2 MiB file, a symlink and a
 *     file under a helper too old to serve files (1.29.1) stay with their outside reasons; Update helper
 *     then installs the bundled one, at or above the lock's floor, and protects it.
 *   - W7 files (Credentials tab since round 3): Replace… from the fake open dialog (the next read gets the new bytes), Reveal of a
 *     text file (approved: shown then hidden; refused: nothing), a binary file's size + SHA-256 and
 *     Save a copy… through the fake save dialog (same bytes), Remove.
 *   - W8: the Local popup's Credentials row reads `Stored as files in this folder`, `Protected ·
 *     Locked`, `Protected · Unlocked, locks in m:ss` and `Protected · 1 value outside the lock`
 *     (screenshots under `drafts/credlock_r2/w8/`, gitignored).
 *
 * ## What it does not
 *
 * A real Touch ID / password sheet, the in-app dialog (Linux/Windows), the
 * window expiring on its own, screen lock / sleep, Lock after changes, a
 * service-account key in scratch, bare agents, a protection refused or racing an edit, the 10 MiB
 * agent total, invalid file names, a native open/save dialog, Tell agent's
 * message actually sent, cloud attachment rows on the Credentials tab (no cloud record is
 * arranged here; `cinna-integration-credential-files.spec.ts` needs a real core), the unlocked
 * entry points (`open-credentials-env.spec.ts`), or a real engine turn reading the broker (`live-credentials-lock.spec.ts`).
 */

const HOLD_MS = 4_000
const ENV_PATH = 'credentials/.env'
/** `FIXTURE_TOKEN_` is the declared slot's derived prefix; `UNRELATED_SETTING` is under no slot's. */
const ENV_NAME = 'FIXTURE_TOKEN_API_TOKEN'
const ENV_SECRET = 'credlock-e2e-env-secret-5521'
const ENV_TEXT = `# Written by hand\n${ENV_NAME}=${ENV_SECRET}\n`
/** The `.env` once its declared value has moved under the lock. */
const ENV_MOVED = `# Written by hand\n# ${ENV_NAME}=  # moved into Cinna (Credentials Lock)\n`
const UNDECLARED_LINE = 'UNRELATED_SETTING=stays-here\n'
const ENV_HASH = createHash('sha256').update(`Bearer ${ENV_SECRET}`).digest('hex').slice(0, 12)
/** Where the W8 popup screenshots go (gitignored drafts). */
const W8_SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drafts', 'credlock_r2', 'w8')
/** Round 3 screenshots (gitignored drafts). */
const R3_SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drafts', 'credlock_round3')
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

/** The fake presence answer, and the fake open/save dialogs' paths (`fileDialogs.ts`; missing = cancel). */
function answer(cinna: CinnaApp, value: 'approve' | 'deny' | 'hang', dialogs: { openFile?: string; saveFile?: string } = {}): void {
  writeFileSync(join(cinna.sandbox.userData, 'credlock-fake.json'), JSON.stringify({ answer: value, ...dialogs }))
}

function prompts(cinna: CinnaApp): { reason: string; at: number }[] {
  const path = join(cinna.sandbox.userData, 'credlock-fake-prompts.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { reason: string; at: number })
}

/**
 * The locked state on disk: authored files only under `credentials/`, an inventory at most in the
 * store, no scratch file; and none of `secrets` in any file under `credentials/`.
 */
function expectNothingOnDisk(cinna: CinnaApp, { agent, authored }: Arranged, secrets: string[] = []): void {
  expect(existsSync(join(agent.path, 'credentials', 'credentials.json')), 'no credentials/credentials.json').toBe(false)
  const files = filesUnder(join(agent.path, 'credentials'))
  expect(files, 'only the authored files under credentials/').toEqual(authored)
  for (const file of files) {
    const bytes = readFileSync(join(agent.path, 'credentials', file))
    for (const secret of secrets) expect(bytes.includes(secret), `no plaintext value in credentials/${file}`).toBe(false)
  }
  const store = filesUnder(join(cinna.sandbox.userData, 'agent-credentials'))
  expect(store.filter((name) => !name.endsWith('inventory.json')), 'nothing but an inventory under agent-credentials/').toEqual([])
  expect(filesUnder(join(cinna.sandbox.userData, 'credentials-scratch')), 'no scratch file').toEqual([])
}

/** `authored` with `credentials/.env` among them, once the test has written it. */
function withEnv(arranged: Arranged): Arranged {
  return { ...arranged, authored: [...new Set([...arranged.authored, '.env'])].sort() }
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
 * Round 2: the same agent with the slot declared in its manifest (`fields: ['api_token']`, so
 * Finish setup asks for `FIXTURE_TOKEN_API_TOKEN`) and nothing attached; `env` is written into
 * `credentials/.env` before the restart when given. The lock is off.
 */
async function arrangeDeclared(cinna: CinnaApp, env?: string): Promise<Arranged> {
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, AGENT, 'Keeps the ledger.')
  writeFileSync(join(agent.path, 'scripts', 'token_check.py'), TOKEN_CHECK)
  appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'),
    '  - name: token-check\n    description: Read the fixture slot and print its hash.\n    command: python scripts/token_check.py\n')
  const manifestPath = join(agent.path, MANIFEST_FILE)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  manifest.credentials = [{ name: CREDENTIAL, type: 'api_token', service_uri: SLOT, fields: ['api_token'] }]
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  if (env !== undefined) writeFileSync(join(agent.path, ENV_PATH), env)
  const authored = filesUnder(join(agent.path, 'credentials'))
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await keychain(cinna)
  return { agent, authored }
}

/** The agent's attachments as (origin, state, record name), over IPC. */
async function attachments(cinna: CinnaApp, agentId: string): Promise<{ origin: string; state: string; name: string | null }[]> {
  const result = await cinna.page.evaluate((id) => window.api.serviceCredentials.attachments(id), agentId)
  if (!result.ok) throw new Error(result.message)
  return result.value.map((a) => ({ origin: a.origin, state: a.state, name: a.credential?.name ?? null }))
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

/** Round 3: the agent's Credentials tab holds the protected rows (Security keeps only the lock setting). */
function protectedList(cinna: CinnaApp) {
  return cinna.page.getByRole('region', { name: 'Protected credentials', exact: true })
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

/** The agent's own page (its composer, with the notice panel). */
async function openAgentPage(cinna: CinnaApp): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await agentRow(cinna).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
  const start = page.getByRole('button', { name: 'Start chat', exact: true })
  const composer = page.getByRole('combobox', { name: 'Type a message...', exact: true })
  // Settings stays the page's view after a visit; Start chat brings the composer back.
  await expect(composer.or(start)).toBeVisible()
  if (await start.isVisible()) await start.click()
  await expect(composer).toBeVisible()
}

/**
 * W8: the Local popup's Credentials row on the agent page, read and saved as
 * `drafts/credlock_r2/w8/<state>.png`. Leaves the popup closed.
 */
async function expectCredentialsRow(cinna: CinnaApp, state: 'files' | 'locked' | 'unlocked' | 'outside', text: string | RegExp): Promise<void> {
  await openAgentPage(cinna)
  const page = cinna.page
  await page.getByRole('status', { name: 'Local agent connection' }).focus()
  const popup = page.getByRole('tooltip', { name: 'Chat routing' })
  await expect(popup).toBeVisible()
  const row = popup.locator(`[data-credentials-row="${state}"]`)
  await expect(row).toHaveText(text)
  mkdirSync(W8_SHOTS, { recursive: true })
  await popup.screenshot({ path: join(W8_SHOTS, `${state}.png`) })
  await page.getByRole('combobox', { name: 'Type a message...', exact: true }).focus()
  await expect(popup).toHaveCount(0)
}

const PROTECTED_TELL = 'Tell agent: send the agent a message about the protected values'
const OUTSIDE_TELL = 'Tell agent: send the agent a message asking it to fix this'

test('W5 Finish setup of a locked agent saves into the lock, never into credentials/.env, and the broker serves it', async ({ cinna }) => {
  test.setTimeout(120_000)
  const arranged = await arrangeDeclared(cinna)
  const envPath = join(arranged.agent.path, ENV_PATH)
  await lockOverIpc(cinna, arranged)
  expect(existsSync(envPath), 'no credentials/.env to begin with').toBe(false)
  expectNothingOnDisk(cinna, arranged)

  await test.step('Finish setup: the slot’s token is saved and the slot reads Protected', async () => {
    await openAgentPage(cinna)
    await cinna.page.getByRole('button', { name: 'Finish setup', exact: true }).click()
    const dialog = cinna.page.getByRole('dialog', { name: `Finish setting up ${AGENT}` })
    const slot = dialog.getByTestId(`finish-setup-slot-${CREDENTIAL}`)
    await slot.getByLabel(ENV_NAME, { exact: true }).fill(SECRET)
    await slot.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(slot).toContainText('Protected')
    // Round 3: the slot holds the record's own protected row (Replace… / Reveal / Remove), without the badge.
    await expect(slot.locator('[data-protected-values] [data-protected-ref]')).toHaveCount(1)
    await expect(slot.locator('[data-protected-badge]')).toHaveCount(0)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([{ origin: 'local', state: 'ready', name: CREDENTIAL }])
    expect(existsSync(envPath), 'credentials/.env is never written for a locked agent').toBe(false)
    expect(prompts(cinna), 'saving takes no prompt').toEqual([])
    expectNothingOnDisk(cinna, arranged, [SECRET])
    await dialog.getByRole('button', { name: 'Finish later', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    // No file was written, so only main's push tells the composer the slot is filled now.
    await expect(cinna.page.getByText(`Add the credentials for ${CREDENTIAL}`)).toHaveCount(0)
  })

  await test.step('the next locked read prompts and gets the value from the broker', async () => {
    answer(cinna, 'approve')
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(VALUE_LINE, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON])
    expect(existsSync(envPath)).toBe(false)
    expectNothingOnDisk(cinna, arranged, [SECRET])
  })
})

test('W6 with the lock on, an undeclared name in credentials/.env stays and is said, and a declared value moves under the lock on its own (W8 locked, outside, unlocked)', async ({ cinna }) => {
  test.setTimeout(150_000)
  const arrangedNoEnv = await arrangeDeclared(cinna)
  await lockOverIpc(cinna, arrangedNoEnv)
  expectNothingOnDisk(cinna, arrangedNoEnv)
  const arranged = withEnv(arrangedNoEnv)
  const envPath = join(arranged.agent.path, ENV_PATH)
  // The page reads the status before the file exists: from here only a settled scan's push moves the composer rows.
  await expectCredentialsRow(cinna, 'locked', 'Protected · Locked')
  const outside = cinna.page.locator('[data-credentials-lock-notice="outside"]')
  const protectedNotice = cinna.page.locator('[data-credentials-lock-notice="protected"]')

  await test.step('an undeclared name is left in the file, and the composer says why', async () => {
    writeFileSync(envPath, `# Written by hand\n${UNDECLARED_LINE}`)
    await expect(outside).toHaveText('UNRELATED_SETTING is outside the Credentials Lock: no credential slot declares it, so it stays in credentials/.env.', { timeout: 15_000 })
    await expect(cinna.page.getByRole('button', { name: OUTSIDE_TELL, exact: true })).toHaveText('Tell agent')
    expect(readFileSync(envPath, 'utf8'), 'nothing moved').toBe(`# Written by hand\n${UNDECLARED_LINE}`)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([])
    expectNothingOnDisk(cinna, arranged)
    await expectCredentialsRow(cinna, 'outside', 'Protected · 1 value outside the lock')
  })

  await test.step('removing the line clears the warning', async () => {
    writeFileSync(envPath, '# Written by hand\n')
    await expect(outside).toHaveCount(0, { timeout: 15_000 })
    await expect(cinna.page.getByRole('button', { name: OUTSIDE_TELL, exact: true })).toHaveCount(0)
    expectNothingOnDisk(cinna, arranged)
  })

  await test.step('a declared value becomes a comment, and the composer says it was protected', async () => {
    writeFileSync(envPath, ENV_TEXT)
    await expect.poll(() => readFileSync(envPath, 'utf8'), { message: 'the value moves into Cinna', timeout: 15_000 }).toBe(ENV_MOVED)
    expectNothingOnDisk(cinna, arranged, [ENV_SECRET])
    await expect(protectedNotice).toHaveText(`Protected ${ENV_NAME}`)
    await expect(cinna.page.getByRole('button', { name: PROTECTED_TELL, exact: true })).toHaveText('Tell agent')
    expect(await attachments(cinna, arranged.agent.id)).toEqual([{ origin: 'local', state: 'ready', name: CREDENTIAL }])
    expect(prompts(cinna), 'the protection takes no prompt').toEqual([])
  })

  await test.step('the next locked read prompts and gets the moved value from the broker', async () => {
    answer(cinna, 'approve')
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(`token-check: ${SLOT}=${ENV_HASH}`, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON])
    expectNothingOnDisk(cinna, arranged, [ENV_SECRET])
    await expectCredentialsRow(cinna, 'unlocked', /^Protected · Unlocked, locks in [0-9]:[0-5][0-9]$/)
  })
})

test('P3 turning the lock on with a value in credentials/.env asks first, naming it, and Turn on moves it without a notice (W8 files)', async ({ cinna }) => {
  test.setTimeout(120_000)
  const arranged = await arrangeDeclared(cinna, ENV_TEXT)
  const envPath = join(arranged.agent.path, ENV_PATH)
  await expectCredentialsRow(cinna, 'files', 'Stored as files in this folder')

  await test.step('the switch asks first, naming the value it will move', async () => {
    await openAgentSettings(cinna, 'Security')
    const toggle = lockSection(cinna).getByRole('switch', { name: SWITCH, exact: true })
    await toggle.click()
    const dialog = cinna.page.getByRole('dialog', { name: 'Turn on Credentials Lock?', exact: true })
    await expect(dialog.locator('[data-credentials-lock-moving]')).toHaveText(`1 value in credentials/.env moves into Cinna: ${ENV_NAME}`)
    await expect(dialog).toContainText('After that, Cinna protects new values on its own.')
    expect(readFileSync(envPath, 'utf8'), 'nothing moves before Turn on').toBe(ENV_TEXT)
    await dialog.getByRole('button', { name: 'Turn on', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
  })

  await test.step('Turn on moves it, with no protection notice and no prompt', async () => {
    await expect.poll(() => readFileSync(envPath, 'utf8'), { message: 'the value moves into Cinna', timeout: 15_000 }).toBe(ENV_MOVED)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([{ origin: 'local', state: 'ready', name: CREDENTIAL }])
    expectNothingOnDisk(cinna, arranged, [ENV_SECRET])
    expect(prompts(cinna), 'turning it on takes no prompt').toEqual([])
    await expectCredentialsRow(cinna, 'locked', 'Protected · Locked')
    await expect(cinna.page.locator('[data-credentials-lock-notice]')).toHaveCount(0)
  })

  await test.step('the next locked read gets the moved value from the broker', async () => {
    answer(cinna, 'approve')
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(`token-check: ${SLOT}=${ENV_HASH}`, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON])
    expectNothingOnDisk(cinna, arranged, [ENV_SECRET])
  })
})

test('W7/X1/X4 Credentials tab: Security keeps no list, the row wears Protected, Replace is write-only and the broker serves the new value, Reveal waits on the prompt and masks again, Remove detaches', async ({ cinna }) => {
  test.setTimeout(150_000)
  const arranged = await arrange(cinna)
  await lockOverIpc(cinna, arranged)
  expectNothingOnDisk(cinna, arranged)
  const NEW_SECRET = 'credlock-e2e-replaced-secret-8846'
  const NEW_HASH = createHash('sha256').update(`Bearer ${NEW_SECRET}`).digest('hex').slice(0, 12)
  const SHOW = `Show ${CREDENTIAL} for ${AGENT}`
  await cinna.page.evaluate(() => window.localStorage.setItem('cinna.credentialsLock.revealMs', '3000'))
  const row = () => protectedList(cinna).locator(`[data-protected-row="${CREDENTIAL}"]`)

  await test.step('X1 Security → Credentials Lock keeps only the lock setting: no protected list', async () => {
    await openAgentSettings(cinna, 'Security')
    await expect(lockSection(cinna).locator('[data-credentials-lock-state]')).toHaveText('Locked')
    await expect(cinna.page.locator('[data-protected-values]')).toHaveCount(0)
    await expect(cinna.page.getByText('Protected values', { exact: true })).toHaveCount(0)
  })

  await test.step('X1 Credentials tab: the record is a protected row with its badge and actions', async () => {
    await openAgentSettings(cinna, /^Credentials/)
    await expect(row().locator('[data-protected-badge]')).toHaveText('Protected')
    await expect(row().locator('button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false')
    for (const name of [`Reveal ${CREDENTIAL}`, `Remove ${CREDENTIAL}`, `Edit ${CREDENTIAL}`, `Detach ${CREDENTIAL}`]) {
      await expect(row().getByRole('button', { name, exact: true })).toBeEnabled()
    }
    mkdirSync(R3_SHOTS, { recursive: true })
    await cinna.page.screenshot({ path: join(R3_SHOTS, 'e2e-credentials-tab-locked.png') })
  })

  await test.step('Replace: the header opens a write-only form; Save takes no prompt', async () => {
    await row().locator('button[aria-expanded]').click()
    const form = row().getByRole('form', { name: `Replace ${CREDENTIAL}`, exact: true })
    const token = form.getByLabel('API token', { exact: true })
    await expect(token).toHaveValue('')
    await expect(token).toHaveAttribute('type', 'password')
    await token.fill(NEW_SECRET)
    await form.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(form).toHaveCount(0)
    expect(prompts(cinna), 'Replace takes no prompt').toEqual([])
    expectNothingOnDisk(cinna, arranged, [SECRET, NEW_SECRET])
  })

  await test.step('the next locked read gets the replaced value', async () => {
    answer(cinna, 'approve')
    await runTokenCheck(cinna)
    await expect(output(cinna)).toContainText(`token-check: ${SLOT}=${NEW_HASH}`, { timeout: 60_000 })
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON])
    expectNothingOnDisk(cinna, arranged, [SECRET, NEW_SECRET])
  })

  await test.step('X4 Reveal, confirmed: the value is shown, then masked again', async () => {
    await openAgentSettings(cinna, /^Credentials/)
    await row().getByRole('button', { name: `Reveal ${CREDENTIAL}`, exact: true }).click()
    const revealed = row().locator('[data-protected-revealed]')
    await expect(revealed).toContainText(`api_token${NEW_SECRET}`)
    await expect.poll(() => prompts(cinna).map((p) => p.reason)).toEqual([REASON, SHOW])
    await expect(revealed).toHaveCount(0, { timeout: 10_000 })
    await expect(row().getByText(NEW_SECRET)).toHaveCount(0)
  })

  await test.step('Reveal, refused: nothing is shown', async () => {
    answer(cinna, 'deny')
    await row().getByRole('button', { name: `Reveal ${CREDENTIAL}`, exact: true }).click()
    await expect(row().locator('[data-protected-message]')).toHaveText('You did not confirm, so nothing was shown.')
    await expect(row().locator('[data-protected-revealed]')).toHaveCount(0)
    expect(prompts(cinna).map((p) => p.reason)).toEqual([REASON, SHOW, SHOW])
  })

  await test.step('Remove: the in-card confirm detaches the record and the row goes', async () => {
    await row().getByRole('button', { name: `Remove ${CREDENTIAL}`, exact: true }).click()
    const confirm = row().getByRole('group', { name: `Remove ${CREDENTIAL}`, exact: true })
    await expect(confirm).toContainText(`Remove “${CREDENTIAL}”? It is detached from ${AGENT} and deleted from this computer, unless another agent still uses it.`)
    await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(row()).toHaveCount(0)
    await expect(cinna.page.locator('[data-protected-values]')).toHaveCount(0)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([])
    expect(prompts(cinna), 'Remove takes no prompt').toHaveLength(3)
    expectNothingOnDisk(cinna, arranged, [SECRET, NEW_SECRET])
  })
})

// ---- Round 2, phase R2-D2: Secret files directly in credentials/ ----

const PEM = 'signing.pem'
const PEM_TEXT = '-----BEGIN PRIVATE KEY-----\ncredlock-e2e-pem-secret-4410\n-----END PRIVATE KEY-----\n'
const PEM_SECRET = 'credlock-e2e-pem-secret-4410'
const SA_FILE = 'service-account.json'
const SA_SLOT = 'Google key'
const SA_SECRET = 'credlock-e2e-sa-secret-9921'
const SA_JSON = JSON.stringify({ type: 'service_account', project_id: 'credlock-e2e', private_key_id: 'k1',
  private_key: `-----BEGIN PRIVATE KEY-----\n${SA_SECRET}\n-----END PRIVATE KEY-----\n`, client_email: 'e2e@credlock-e2e.iam.gserviceaccount.com' }, null, 2)
const sha = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** Reads `signing.pem` through the kit reader by path and as bytes, printing hashes only (output is redacted). */
const FILE_CHECK = `import hashlib
import os
import sys

from cinna_credentials import CredentialError, credential_file_bytes, credential_file_path

try:
    path = credential_file_path("${PEM}")
    data = credential_file_bytes("${PEM}")
except CredentialError as error:
    print(f"file-check: {type(error).__name__}: {error}")
    sys.exit(3)
with open(path, "rb") as handle:
    from_path = hashlib.sha256(handle.read()).hexdigest()[:12]
scratch = os.environ.get("CINNA_CREDENTIALS_SCRATCH", "")
inside = bool(scratch) and os.path.realpath(path).startswith(os.path.realpath(scratch) + os.sep)
print(f"file-check: path={from_path} bytes={hashlib.sha256(data).hexdigest()[:12]} scratch={inside}")
print(f"file-check-at: {path}")
`

/**
 * The kit agent with `/run:file-check` and a `google_service_account` slot `Google key` declared
 * (nothing attached), lock on over IPC.
 */
async function arrangeFiles(cinna: CinnaApp): Promise<Arranged> {
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, AGENT, 'Keeps the ledger.')
  writeFileSync(join(agent.path, 'scripts', 'file_check.py'), FILE_CHECK)
  appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'),
    '  - name: file-check\n    description: Read the signing key and print its hash.\n    command: python scripts/file_check.py\n')
  const manifestPath = join(agent.path, MANIFEST_FILE)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  manifest.credentials = [{ name: SA_SLOT, type: 'google_service_account', service_uri: 'google' }]
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const authored = filesUnder(join(agent.path, 'credentials'))
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await keychain(cinna)
  const arranged = { agent, authored }
  await lockOverIpc(cinna, arranged)
  expectNothingOnDisk(cinna, arranged)
  return arranged
}

/** `authored` plus files the test left in `credentials/`. */
function withFiles(arranged: Arranged, ...names: string[]): Arranged {
  return { ...arranged, authored: [...new Set([...arranged.authored, ...names])].sort() }
}

/** Commands → Run on `/run:file-check`, then its output line once the run printed it. */
async function runFileCheck(cinna: CinnaApp, hash: string): Promise<string> {
  const chats = async () => (await cinna.page.evaluate(() => window.api.chat.list())).length
  const before = await chats()
  await openAgentSettings(cinna, /^Commands/)
  await cinna.page.getByRole('listitem').filter({ hasText: '/run:file-check' }).getByRole('button', { name: 'Run', exact: true }).click()
  await expect.poll(chats, { message: 'Run opens a new chat' }).toBe(before + 1)
  const short = hash.slice(0, 12)
  await expect(output(cinna)).toContainText(`file-check: path=${short} bytes=${short} scratch=True`, { timeout: 60_000 })
  const text = (await output(cinna).allTextContents()).join('\n')
  const at = /file-check-at: (\S+)/.exec(text)?.[1]
  expect(at, 'the script printed where the reader wrote the file').toBeTruthy()
  return at!
}

function fileRow(cinna: CinnaApp, name: string) {
  return protectedList(cinna).locator(`[data-protected-row="${name}"][data-protected-kind="file"]`)
}

test('W6 files: a .pem dropped into credentials/ moves under the lock and the reader serves it from scratch; a service-account key fills its slot', async ({ cinna }) => {
  test.setTimeout(150_000)
  const arranged = await arrangeFiles(cinna)
  const credentialsDir = join(arranged.agent.path, 'credentials')
  const protectedNotice = cinna.page.locator('[data-credentials-lock-notice="protected"]')

  await test.step('the .pem is gone after the stability wait, with the composer naming the reader call', async () => {
    await openAgentPage(cinna)
    writeFileSync(join(credentialsDir, PEM), PEM_TEXT)
    await expect.poll(() => existsSync(join(credentialsDir, PEM)), { message: 'the file moves into Cinna', timeout: 15_000 }).toBe(false)
    await expect(protectedNotice).toHaveText(`Protected ${PEM}: read it with credential_file_path()`)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([{ origin: 'local', state: 'ready', name: PEM }])
    expect(prompts(cinna), 'the protection takes no prompt').toEqual([])
    expectNothingOnDisk(cinna, arranged, [PEM_SECRET])
  })

  await test.step('the Credentials tab lists it as a protected file with its size and SHA-256', async () => {
    await openAgentSettings(cinna, /^Credentials/)
    await expect(fileRow(cinna, PEM).locator('[data-protected-badge]')).toHaveText('Protected')
    const row = fileRow(cinna, PEM)
    await expect(row.locator('[data-credential-file-size]')).toHaveText(`${Buffer.byteLength(PEM_TEXT)} bytes`)
    await expect(row.locator('[data-credential-sha256]')).toHaveAttribute('data-credential-sha256', sha(PEM_TEXT))
  })

  await test.step('a script reads it through the reader: path and bytes hash alike, the scratch copy gone at exit', async () => {
    answer(cinna, 'approve')
    const at = await runFileCheck(cinna, sha(PEM_TEXT))
    expect(at.startsWith(join(cinna.sandbox.userData, 'credentials-scratch')), `the copy was in scratch: ${at}`).toBe(true)
    expect(existsSync(at), 'the scratch copy is removed at exit').toBe(false)
    await expect.poll(() => prompts(cinna).length).toBe(1)
    expectNothingOnDisk(cinna, arranged, [PEM_SECRET])
  })

  await test.step('a service-account JSON becomes the declared slot’s credential', async () => {
    await openAgentPage(cinna)
    writeFileSync(join(credentialsDir, SA_FILE), SA_JSON)
    await expect.poll(() => existsSync(join(credentialsDir, SA_FILE)), { message: 'the key moves into Cinna', timeout: 15_000 }).toBe(false)
    await expect.poll(() => attachments(cinna, arranged.agent.id)).toEqual(expect.arrayContaining([
      { origin: 'local', state: 'ready', name: PEM }, { origin: 'local', state: 'ready', name: SA_SLOT }]))
    expect(await attachments(cinna, arranged.agent.id)).toHaveLength(2)
    await expect(protectedNotice).toHaveText(`Protected ${SA_FILE}`)
    expectNothingOnDisk(cinna, arranged, [PEM_SECRET, SA_SECRET])
  })
})

test('W6 files outside the lock: a 2 MiB file and a symlink stay with their reasons, and an old helper offers Update helper, after which the file is protected', async ({ cinna }) => {
  test.setTimeout(150_000)
  const arranged = await arrangeFiles(cinna)
  const credentialsDir = join(arranged.agent.path, 'credentials')
  const outside = cinna.page.locator('[data-credentials-lock-notice="outside"]')
  await openAgentPage(cinna)

  await test.step('a 2 MiB file stays, and the composer says it is over 1 MiB', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 0x41)
    writeFileSync(join(credentialsDir, 'big.bin'), big)
    await expect(outside).toHaveText('big.bin is outside the Credentials Lock: it is over 1 MiB, so it stays a plain file in credentials/.', { timeout: 15_000 })
    await expect(cinna.page.getByRole('button', { name: OUTSIDE_TELL, exact: true })).toHaveText('Tell agent')
    expect(sha(readFileSync(join(credentialsDir, 'big.bin'))), 'left as it was').toBe(sha(big))
    expect(await attachments(cinna, arranged.agent.id)).toEqual([])
    expectNothingOnDisk(cinna, withFiles(arranged, 'big.bin'))
    unlinkSync(join(credentialsDir, 'big.bin'))
    await expect(outside).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('a symlink stays, link and target untouched, and the composer says Cinna never follows it', async () => {
    const target = join(cinna.sandbox.home, 'outside-key.pem')
    writeFileSync(target, PEM_TEXT)
    const link = join(credentialsDir, 'link.pem')
    symlinkSync(target, link)
    await expect(outside).toHaveText('link.pem is outside the Credentials Lock: it is a link, which Cinna never follows, so it stays a link in credentials/.', { timeout: 15_000 })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe(target)
    expect(readFileSync(target, 'utf8')).toBe(PEM_TEXT)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([])
    expectNothingOnDisk(cinna, withFiles(arranged, 'link.pem'))
    unlinkSync(link)
    await expect(outside).toHaveCount(0, { timeout: 15_000 })
    expect(readFileSync(target, 'utf8')).toBe(PEM_TEXT)
  })

  await test.step('under a helper too old for files (1.29.1) a new file stays, and Update helper then protects it', async () => {
    const helperPath = join(arranged.agent.path, 'scripts', 'cinna_credentials.py')
    const bundled = readFileSync(helperPath, 'utf8')
    // Whatever version the bundle carries: a replace that matched nothing would test nothing.
    const versionLine = /^HELPER_VERSION = "\d+\.\d+\.\d+"$/m
    expect(bundled).toMatch(versionLine)
    writeFileSync(helperPath, bundled.replace(versionLine, 'HELPER_VERSION = "1.29.1"'))
    expect(readFileSync(helperPath, 'utf8')).toMatch(/^HELPER_VERSION = "1\.29\.1"$/m)
    writeFileSync(join(credentialsDir, PEM), PEM_TEXT)
    await expect(outside).toHaveText(`${PEM} is outside the Credentials Lock: the credential helper is too old to serve files, so it stays a plain file in credentials/.`, { timeout: 15_000 })
    const update = cinna.page.getByRole('button', { name: 'Update helper', exact: true })
    await expect(update).toHaveAttribute('title', 'Update credential helper')
    // StableLabel keeps both labels in the DOM (the pending one invisible), so the text holds both.
    await expect(update).toHaveText('Update helperUpdating…')
    await expect(update).toHaveAttribute('aria-busy', 'false')
    expect(readFileSync(join(credentialsDir, PEM), 'utf8'), 'nothing moved').toBe(PEM_TEXT)
    expectNothingOnDisk(cinna, withFiles(arranged, PEM))
    await update.click()
    await expect.poll(() => readFileSync(helperPath, 'utf8'), { message: 'the helper is the bundled one again' }).toBe(bundled)
    await expect.poll(() => existsSync(join(credentialsDir, PEM)), { message: 'the file moves into Cinna', timeout: 15_000 }).toBe(false)
    await expect(outside).toHaveCount(0)
    await expect(cinna.page.locator('[data-credentials-lock-notice="protected"]'))
      .toHaveText(`Protected ${PEM}: read it with credential_file_path()`)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([{ origin: 'local', state: 'ready', name: PEM }])
    expectNothingOnDisk(cinna, arranged, [PEM_SECRET])
  })
})

test('W7 files: Replace… from the open dialog serves the new bytes, Reveal shows a text file then hides it, a binary file shows its hash and Save a copy… writes the same bytes, Remove', async ({ cinna }) => {
  test.setTimeout(180_000)
  const arranged = await arrangeFiles(cinna)
  const credentialsDir = join(arranged.agent.path, 'credentials')
  const BLOB = 'blob.bin'
  const blob = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256))
  const NEW_PEM_TEXT = '-----BEGIN PRIVATE KEY-----\ncredlock-e2e-pem-replaced-6620\n-----END PRIVATE KEY-----\n'
  const secrets = [PEM_SECRET, 'credlock-e2e-pem-replaced-6620']
  await cinna.page.evaluate(() => window.localStorage.setItem('cinna.credentialsLock.revealMs', '3000'))
  writeFileSync(join(credentialsDir, PEM), PEM_TEXT)
  writeFileSync(join(credentialsDir, BLOB), blob)
  await expect.poll(() => [existsSync(join(credentialsDir, PEM)), existsSync(join(credentialsDir, BLOB))],
    { message: 'both files move into Cinna', timeout: 15_000 }).toEqual([false, false])
  expectNothingOnDisk(cinna, arranged, secrets)

  await test.step('Replace… takes the file the open dialog answers, with no prompt', async () => {
    const pickedDir = join(cinna.sandbox.home, 'picked')
    mkdirSync(pickedDir, { recursive: true })
    writeFileSync(join(pickedDir, PEM), NEW_PEM_TEXT)
    answer(cinna, 'approve', { openFile: join(pickedDir, PEM) })
    await openAgentSettings(cinna, /^Credentials/)
    const row = fileRow(cinna, PEM)
    await expect(row.locator('[data-credential-sha256]')).toHaveAttribute('data-credential-sha256', sha(PEM_TEXT))
    await row.locator('button[aria-expanded]').click()
    const panel = row.getByRole('group', { name: `Replace ${PEM}`, exact: true })
    await panel.getByRole('button', { name: 'Replace…', exact: true }).click()
    await expect(panel).toHaveCount(0)
    await expect(row.locator('[data-credential-sha256]')).toHaveAttribute('data-credential-sha256', sha(NEW_PEM_TEXT))
    expect(prompts(cinna), 'Replace… takes no prompt').toEqual([])
    expect(readFileSync(join(pickedDir, PEM), 'utf8'), 'the picked file is left as it was').toBe(NEW_PEM_TEXT)
    expectNothingOnDisk(cinna, arranged, secrets)
  })

  await test.step('the next read through the reader gets the new bytes', async () => {
    const at = await runFileCheck(cinna, sha(NEW_PEM_TEXT))
    expect(existsSync(at), 'the scratch copy is removed at exit').toBe(false)
    expectNothingOnDisk(cinna, arranged, secrets)
  })

  const reveals = () => prompts(cinna).filter((p) => p.reason === `Show ${PEM} for ${AGENT}`).length

  await test.step('Reveal a text file, confirmed: its content is shown with the countdown, then hidden', async () => {
    await openAgentSettings(cinna, /^Credentials/)
    const row = fileRow(cinna, PEM)
    await row.getByRole('button', { name: `Reveal ${PEM}`, exact: true }).click()
    await expect(row.locator('pre[data-protected-revealed-text]')).toHaveText(NEW_PEM_TEXT)
    await expect(row.locator('[data-protected-hides]')).toHaveText(/^Hides in [0-9] s$/)
    expect(reveals()).toBe(1)
    await expect(row.locator('pre[data-protected-revealed-text]')).toHaveCount(0, { timeout: 10_000 })
    await expect(row.getByText(/credlock-e2e-pem-replaced/)).toHaveCount(0)
  })

  await test.step('Reveal, refused: nothing is shown', async () => {
    answer(cinna, 'deny')
    const row = fileRow(cinna, PEM)
    await row.getByRole('button', { name: `Reveal ${PEM}`, exact: true }).click()
    await expect(row.locator('[data-protected-message]')).toHaveText('You did not confirm, so nothing was shown.')
    await expect(row.locator('pre[data-protected-revealed-text]')).toHaveCount(0)
    expect(reveals()).toBe(2)
  })

  await test.step('a binary file shows its size and SHA-256, and Save a copy… writes the same bytes where the save dialog says', async () => {
    const copyDir = join(cinna.sandbox.home, 'copies')
    mkdirSync(copyDir, { recursive: true })
    const copy = join(copyDir, BLOB)
    answer(cinna, 'approve', { saveFile: copy })
    const row = fileRow(cinna, BLOB)
    await expect(row.locator('[data-credential-file-size]')).toHaveText('1.0 KB')
    await row.getByRole('button', { name: `Reveal ${BLOB}`, exact: true }).click()
    await expect(row.locator('[data-protected-binary]')).toHaveText(`File${BLOB}Size1.0 KBSHA-256${sha(blob)}`)
    await expect(row.locator('pre[data-protected-revealed-text]')).toHaveCount(0)
    await row.getByRole('button', { name: 'Save a copy…', exact: true }).click()
    await expect(row.locator('[data-protected-message]')).toHaveText('Saved.')
    expect(sha(readFileSync(copy)), 'the copy holds the protected bytes').toBe(sha(blob))
    expect(lstatSync(copy).mode & 0o777).toBe(0o600)
    expect(prompts(cinna).map((p) => p.reason).slice(-2)).toEqual([`Show ${BLOB} for ${AGENT}`, `Save a copy of ${BLOB} for ${AGENT}`])
    expectNothingOnDisk(cinna, arranged, secrets)
  })

  await test.step('Remove: the row goes and the record is detached', async () => {
    const row = fileRow(cinna, PEM)
    await row.getByRole('button', { name: `Remove ${PEM}`, exact: true }).click()
    const confirm = row.getByRole('group', { name: `Remove ${PEM}`, exact: true })
    await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(row).toHaveCount(0)
    expect(await attachments(cinna, arranged.agent.id)).toEqual([{ origin: 'local', state: 'ready', name: BLOB }])
    expectNothingOnDisk(cinna, arranged, secrets)
  })
})

// ---- Round 3: Edit credentials in place of credentials/.env ----

/** Record `shell.openPath` / `shell.showItemInFolder` instead of asking the OS (as `open-credentials-env.spec.ts`). */
async function recordShell(cinna: CinnaApp): Promise<void> {
  await cinna.electronApp.evaluate(({ shell }) => {
    const store = globalThis as unknown as { __e2eShell: { opened: string[]; revealed: string[] } }
    store.__e2eShell = { opened: [], revealed: [] }
    shell.openPath = (async (path: string): Promise<string> => { store.__e2eShell.opened.push(path); return '' }) as typeof shell.openPath
    shell.showItemInFolder = (path: string): void => { store.__e2eShell.revealed.push(path) }
  })
}

function shellCalls(cinna: CinnaApp): Promise<{ opened: string[]; revealed: string[] }> {
  return cinna.electronApp.evaluate(() => (globalThis as unknown as { __e2eShell: { opened: string[]; revealed: string[] } }).__e2eShell)
}

test('X2 a locked agent’s entry points read Edit credentials and open the dialog, never credentials/.env; a row’s Edit focuses its slot', async ({ cinna }) => {
  test.setTimeout(120_000)
  const arranged = await arrangeDeclared(cinna)
  await lockOverIpc(cinna, arranged)
  // The declared slot filled by a local record attached over IPC: a protected row on the tab.
  const saved = await cinna.page.evaluate((input) => window.api.serviceCredentials.save(input),
    { name: CREDENTIAL, type: 'api_token' as const, serviceUri: SLOT, values: { api_token: SECRET } })
  if (!saved.ok) throw new Error(saved.message)
  const attached = await cinna.page.evaluate(({ id, ref }) => window.api.serviceCredentials.setAttachments(id, 'local', [ref]), { id: arranged.agent.id, ref: saved.value.id })
  expect(attached.ok).toBe(true)
  await recordShell(cinna)
  const envPath = join(arranged.agent.path, ENV_PATH)
  expect(existsSync(envPath), 'no credentials/.env to begin with').toBe(false)
  expectNothingOnDisk(cinna, arranged, [SECRET])
  const page = () => cinna.page
  const dialog = () => page().getByRole('dialog', { name: 'Edit credentials', exact: true })

  /** The entry point opened the dialog and nothing else: no editor, no file manager, no file. */
  async function expectDialogOnly(screenshot = false): Promise<void> {
    await expect(dialog()).toBeVisible()
    await expect(dialog().locator(`[data-slot-name="${CREDENTIAL}"]`)).toBeVisible()
    if (screenshot) {
      mkdirSync(R3_SHOTS, { recursive: true })
      await page().screenshot({ path: join(R3_SHOTS, 'e2e-edit-credentials-dialog.png') })
    }
    await dialog().getByRole('button', { name: 'Done', exact: true }).click()
    await expect(dialog()).toHaveCount(0)
    expect(await shellCalls(cinna), 'nothing was handed to the OS').toEqual({ opened: [], revealed: [] })
    expect(existsSync(envPath), 'credentials/.env is never created').toBe(false)
    expectNothingOnDisk(cinna, arranged, [SECRET])
  }

  await test.step('Credentials card header: Edit credentials', async () => {
    await openAgentSettings(cinna, /^Credentials/)
    const card = page().locator('section').filter({ has: page().getByRole('heading', { level: 2, name: 'Credentials', exact: true }) })
    await expect(card).toContainText('Credentials Lock keeps these values in Cinna, never in credentials/.env.')
    await expect(card.getByRole('button', { name: 'credentials/.env', exact: true })).toHaveCount(0)
    await card.getByRole('button', { name: 'Edit credentials', exact: true }).click()
    await expectDialogOnly(true)
  })

  await test.step('a protected row’s Edit opens the dialog focused on its slot', async () => {
    const row = protectedList(cinna).locator(`[data-protected-row="${CREDENTIAL}"]`)
    await row.getByRole('button', { name: `Edit ${CREDENTIAL}`, exact: true }).click()
    const slot = dialog().locator(`[data-slot-name="${CREDENTIAL}"]`)
    await expect(slot.locator('[data-protected-ref] button[aria-expanded]')).toBeFocused()
    await expect(slot.locator('[data-protected-badge]')).toHaveCount(0)
    await expectDialogOnly()
  })

  await test.step('Open in menu: the item reads Edit credentials', async () => {
    await page().getByRole('button', { name: 'More ways to open this folder' }).or(page().getByRole('button', { name: 'Open in…' })).click()
    const menu = page().getByRole('menu', { name: 'Open this folder in' })
    await expect(menu.getByRole('menuitem', { name: 'Open credentials/.env', exact: true })).toHaveCount(0)
    await menu.getByRole('menuitem', { name: 'Edit credentials', exact: true }).click()
    await expect(menu).toBeHidden()
    await expectDialogOnly()
  })

  await test.step('Folder tab Files row: credentials/.env opens Edit credentials', async () => {
    await openAgentSettings(cinna, /^Folder/)
    const files = page().locator('section').filter({ has: page().getByRole('heading', { level: 2, name: 'Files', exact: true }) })
    const entry = files.locator('[data-edit-credentials]')
    await expect(entry).toHaveAccessibleName('credentials/.env')
    await expect(files).toContainText('values kept by Credentials Lock: opens Edit credentials')
    await entry.click()
    await expectDialogOnly()
  })

  await test.step('runtime panel secrets link: Edit credentials', async () => {
    await expect(page().getByRole('button', { name: /^(Add them in|Edit) credentials\/\.env$/ })).toHaveCount(0)
    await page().getByRole('button', { name: 'Edit credentials', exact: true }).click()
    await expectDialogOnly()
  })
})
