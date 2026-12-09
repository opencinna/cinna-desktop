import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { MANIFEST_FILE } from '../../src/shared/kit/manifest'

/**
 * API credential fields (contract 1.39.0, plans/api-credential-fields D1-D9), scripted, no Core,
 * no model.
 *
 * ## What it proves
 *
 * - Settings -> Credentials -> New -> API token: `Advanced parameters` is closed by default; opened, the
 *   Auth scheme select shows the scheme's own input (Custom header: Header template, Basic: Username,
 *   Query: Query parameter name; Bearer none); a free-form parameter's value is masked once Secret is on.
 * - A Basic credential (username `{param.email}`, params email + secret client_secret) saves; a bad
 *   username template shows core's sentence under Save with Advanced open and the form still there.
 * - Attached to an agent, the generated file has C2's shape: header pair `Authorization: Basic base64(user:token)`,
 *   `auth_scheme`, `params`, `secret_param_keys`, `service_uri`; no raw `api_token` and no `local_values`.
 *   A Query credential has `http_query_name` / `http_query_value` and no header pair.
 * - Edit on the saved Basic record with Replace stored values: Advanced opens by itself, the free-form key
 *   is pre-filled and its value is empty.
 * - Credentials Lock: a slot declaring auth + declared_fields with `.env` values imports as a record whose
 *   protected row lists `params.email` / `params.client_secret`; Replace... masks the secret one and shows the declared non-secret one in clear; the broker's
 *   answer (read through the kit reader) is C2. Finish setup (lock off) labels the declared rows.
 *
 * ## What it does not
 *
 * A real Core (see `cinna-integration-api-token-params.spec.ts`), a real Touch ID prompt, an engine turn.
 * Screenshots go to `drafts/api_credential_fields/` (gitignored).
 */

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drafts', 'api_credential_fields')
async function shot(cinna: CinnaApp, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  const path = join(SHOTS, `${name}.png`)
  await cinna.page.screenshot({ path })
  console.log(`[screenshot] ${path}`)
}

async function keychain(cinna: CinnaApp): Promise<void> {
  await cinna.electronApp.evaluate(({ safeStorage }) => {
    safeStorage.isAsyncEncryptionAvailable = async () => true
    safeStorage.encryptStringAsync = async text => Buffer.from([...Buffer.from(text)].map(b => b ^ 0x95))
    safeStorage.decryptStringAsync = async bytes => ({ result: Buffer.from([...bytes].map(b => b ^ 0x95)).toString(), shouldReEncrypt: false })
  })
}

const TOKEN = 'acf-e2e-token-4471'
const CLIENT_SECRET = 'acf-e2e-client-secret-9902'
const EMAIL = 'me@org.com'
const BASIC_HEADER = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`

async function openCredentials(cinna: CinnaApp): Promise<void> {
  const page = cinna.page
  const user = await page.evaluate(() => window.api.auth.getCurrent())
  await page.getByRole('button', { name: user?.displayName ?? 'User', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Credentials', exact: true }).click()
}

async function newApiToken(cinna: CinnaApp, name: string, serviceUri: string): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Add Credential', exact: true }).click()
  await page.getByRole('button', { name: /^API token/ }).click()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByLabel('Service URI', { exact: true }).fill(serviceUri)
  await page.getByLabel('API token', { exact: true }).fill(TOKEN)
}

const advanced = (cinna: CinnaApp) => cinna.page.getByRole('button', { name: 'Advanced parameters', exact: true })

test('V7 API token Advanced parameters: schemes, extra parameters, a refusal, the C2 file and Edit', async ({ cinna }) => {
  test.setTimeout(120_000)
  await cinna.skipOnboarding(); await keychain(cinna)
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, 'Param reader')
  const page = cinna.page
  await openCredentials(cinna)

  await test.step('a: Advanced is closed by default; each scheme shows its own input', async () => {
    await newApiToken(cinna, 'Basic fixture', 'basic-svc')
    await expect(advanced(cinna)).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByLabel('Auth scheme', { exact: true })).toHaveCount(0)
    await shot(cinna, 'form-advanced-closed')
    await advanced(cinna).click()
    await expect(advanced(cinna)).toHaveAttribute('aria-expanded', 'true')
    const scheme = page.getByLabel('Auth scheme', { exact: true })
    await expect(scheme).toHaveValue('bearer')
    for (const label of ['Header template', 'Username', 'Query parameter name']) await expect(page.getByLabel(label, { exact: true })).toHaveCount(0)
    await scheme.selectOption('custom')
    await expect(page.getByLabel('Header template', { exact: true })).toHaveValue('Authorization: Bearer {TOKEN}')
    await scheme.selectOption('query')
    await expect(page.getByLabel('Query parameter name', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Header template', { exact: true })).toHaveCount(0)
    await scheme.selectOption('basic')
    await expect(page.getByLabel('Username', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Query parameter name', { exact: true })).toHaveCount(0)
    await expect(page.getByText('No extra parameters.', { exact: true })).toHaveCount(0)
  })

  await test.step('a: free-form parameters; Secret masks the value', async () => {
    const rows = page.locator('[data-extra-param]')
    await page.getByRole('button', { name: 'Add parameter', exact: true }).click()
    await expect(rows).toHaveCount(1)
    await expect(rows.nth(0).getByLabel('Parameter key', { exact: true })).toBeFocused()
    await rows.nth(0).getByLabel('Parameter key', { exact: true }).fill('email')
    await rows.nth(0).getByLabel('Value of email', { exact: true }).fill(EMAIL)
    await expect(rows.nth(0).getByLabel('Value of email', { exact: true })).toHaveAttribute('type', 'text')
    await page.getByRole('button', { name: 'Add parameter', exact: true }).click()
    await rows.nth(1).getByLabel('Parameter key', { exact: true }).fill('client_secret')
    await rows.nth(1).getByLabel('Value of client_secret', { exact: true }).fill(CLIENT_SECRET)
    await expect(rows.nth(1).getByLabel('Value of client_secret', { exact: true })).toHaveAttribute('type', 'text')
    await rows.nth(1).getByRole('checkbox', { name: 'Secret', exact: true }).check()
    await expect(rows.nth(1).getByLabel('Value of client_secret', { exact: true })).toHaveAttribute('type', 'password')
    // A third row is added and removed again.
    await page.getByRole('button', { name: 'Add parameter', exact: true }).click()
    await expect(rows).toHaveCount(3)
    await rows.nth(2).getByRole('button', { name: 'Remove parameter', exact: true }).click()
    await expect(rows).toHaveCount(2)
  })

  await test.step('b: a bad username template shows core’s sentence, Advanced stays open, nothing closes', async () => {
    await page.getByLabel('Username', { exact: true }).fill('{param.nope}')
    await shot(cinna, 'form-advanced-open')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const alert = page.getByRole('alert').filter({ hasText: /nope/ })
    await expect(alert).toBeVisible()
    console.log(`[error text] ${await alert.innerText()}`)
    await expect(advanced(cinna)).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByLabel('Username', { exact: true })).toHaveValue('{param.nope}')
    await expect(page.getByRole('heading', { name: 'New API token' })).toBeVisible()
    // An empty username is refused with its own sentence.
    await page.getByLabel('Username', { exact: true }).fill('')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: "basic_username is required for api_token_type 'basic'" })).toBeVisible()
    await expect(advanced(cinna)).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('heading', { name: 'New API token' })).toBeVisible()
    await shot(cinna, 'form-error')
  })

  await test.step('a: the Basic credential saves', async () => {
    await page.getByLabel('Username', { exact: true }).fill('{param.email}')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New API token' })).toHaveCount(0)
    await expect(page.getByText('Basic fixture', { exact: true })).toBeVisible()
  })

  await test.step('a/c: a Query credential saves', async () => {
    await newApiToken(cinna, 'Query fixture', 'query-svc')
    await advanced(cinna).click()
    await page.getByLabel('Auth scheme', { exact: true }).selectOption('query')
    await page.getByLabel('Query parameter name', { exact: true }).fill('api_key')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Query fixture', { exact: true })).toBeVisible()
  })

  await test.step('c: attached, the generated file has C2’s shape', async () => {
    const list = await page.evaluate(async () => { const user = (await window.api.auth.getCurrent())!; return window.api.serviceCredentials.list(user.id, user.cinnaServerUrl ?? null) })
    expect(list.ok).toBe(true)
    const items = list.ok ? list.value.items : []
    const ids = ['Basic fixture', 'Query fixture'].map(n => items.find(c => c.name === n)!.id)
    const attached = await page.evaluate(({ id, refs }) => window.api.serviceCredentials.setAttachments(id, 'local', refs), { id: agent.id, refs: ids })
    expect(attached.ok).toBe(true)
    const path = join(agent.path, 'credentials/credentials.json')
    const text = readFileSync(path, 'utf8')
    expect(text).not.toContain('local_values')
    const entries = JSON.parse(text) as { credential_data: Record<string, unknown>; local_values?: unknown }[]
    const byUri = (uri: string) => entries.find(e => e.credential_data.service_uri === uri)!.credential_data
    const basic = byUri('basic-svc')
    expect(basic).toMatchObject({
      http_header_name: 'Authorization', http_header_value: BASIC_HEADER, auth_scheme: 'basic',
      params: { email: EMAIL, client_secret: CLIENT_SECRET }, secret_param_keys: ['client_secret']
    })
    expect(basic).not.toHaveProperty('api_token')
    expect(basic).not.toHaveProperty('local_values')
    const query = byUri('query-svc')
    expect(query).toMatchObject({ http_query_name: 'api_key', http_query_value: TOKEN, auth_scheme: 'query' })
    // C2: the other scheme's pair is present and null.
    expect(query).toMatchObject({ http_header_name: null, http_header_value: null })
    expect(query).not.toHaveProperty('api_token')
    for (const e of entries) expect(e).not.toHaveProperty('local_values')
  })

  await test.step('d: Edit with Replace stored values opens Advanced with the stored keys and no values', async () => {
    await page.getByText('Basic fixture', { exact: true }).click()
    await page.getByLabel('Replace stored values', { exact: true }).check()
    await expect(advanced(cinna)).toHaveAttribute('aria-expanded', 'true')
    const rows = page.locator('[data-extra-param]')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0).getByLabel('Parameter key', { exact: true })).toHaveValue('email')
    await expect(rows.nth(1).getByLabel('Parameter key', { exact: true })).toHaveValue('client_secret')
    await expect(rows.nth(0).getByLabel('Value of email', { exact: true })).toHaveValue('')
    await expect(rows.nth(1).getByRole('checkbox', { name: 'Secret', exact: true })).toBeChecked()
    await expect(page.getByLabel('Auth scheme', { exact: true })).toHaveValue('basic')
    await shot(cinna, 'edit-replace-advanced-open')
  })
})

// ---- V8: Credentials Lock and Finish setup ----

const AGENT = 'Ledger'
const CREDENTIAL = 'Fixture token'
const SLOT = 'fixture'
const PREFIX = 'FIXTURE_TOKEN_'
const ENV_TEXT = [
  `${PREFIX}API_TOKEN=${TOKEN}`, `${PREFIX}API_TOKEN_TYPE=basic`, `${PREFIX}BASIC_USERNAME={param.email}`,
  `${PREFIX}PARAM_EMAIL=${EMAIL}`, `${PREFIX}PARAM_CLIENT_SECRET=${CLIENT_SECRET}`, ''
].join('\n')
const sha = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12)

const PRINT_SLOT = `import hashlib
import json

from cinna_credentials import require_slot

entry = require_slot("${SLOT}")
sha = lambda text: hashlib.sha256(str(text).encode()).hexdigest()[:12]
params = entry.get("params", {})
print("slot-check: " + json.dumps({
    "header_name": entry.get("http_header_name"),
    "header_sha": sha(entry.get("http_header_value")),
    "auth_scheme": entry.get("auth_scheme"),
    "email_sha": sha(params.get("email")),
    "client_secret_sha": sha(params.get("client_secret")),
    "secret_param_keys": entry.get("secret_param_keys"),
    "has_api_token": "api_token" in entry,
    "has_local_values": "local_values" in entry,
}, sort_keys=True, separators=(",", ":")))
`
const EXPECTED_LINE = 'slot-check: ' + JSON.stringify({
  auth_scheme: 'basic', client_secret_sha: sha(CLIENT_SECRET), email_sha: sha(EMAIL), has_api_token: false, has_local_values: false,
  header_name: 'Authorization', header_sha: sha(BASIC_HEADER), secret_param_keys: ['client_secret']
})

test.use({ env: { CINNA_CREDLOCK_FAKE: '1', CINNA_CREDLOCK_FAKE_HOLD_MS: '4000' } })

/** A kit agent whose manifest declares the Basic slot with declared fields; `.env` is written when `env` is given. */
async function arrangeSlot(cinna: CinnaApp, env?: string) {
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, AGENT, 'Keeps the ledger.')
  writeFileSync(join(agent.path, 'scripts', 'slot_check.py'), PRINT_SLOT)
  appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'),
    '  - name: slot-check\n    description: Read the fixture slot and print its shape.\n    command: python scripts/slot_check.py\n')
  const manifestPath = join(agent.path, MANIFEST_FILE)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  manifest.credentials = [{
    name: CREDENTIAL, type: 'api_token', service_uri: SLOT, fields: ['api_token'],
    auth: { scheme: 'basic', username: '{param.email}' },
    declared_fields: [
      { key: 'email', label: 'Account email', required: true, secret: false },
      { key: 'client_secret', label: 'Client secret', required: true, secret: true }
    ]
  }]
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  if (env !== undefined) writeFileSync(join(agent.path, 'credentials/.env'), env)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await keychain(cinna)
  return agent
}

async function openAgentSettings(cinna: CinnaApp, tab: string | RegExp): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: new RegExp(`^${AGENT}( Credentials unlocked)?$`) }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tablist', { name: 'Agent details', exact: true }).getByRole('tab', typeof tab === 'string' ? { name: tab, exact: true } : { name: tab }).click()
}

test('V8 Credentials Lock imports the declared Basic slot, lists params.<key>, masks the secret on Replace and the broker answers C2', async ({ cinna }) => {
  test.setTimeout(150_000)
  const agent = await arrangeSlot(cinna, ENV_TEXT)
  const page = cinna.page
  writeFileSync(join(cinna.sandbox.userData, 'credlock-fake.json'), JSON.stringify({ answer: 'approve' }))

  await test.step('turning the lock on moves the .env values into a record', async () => {
    await openAgentSettings(cinna, 'Security')
    const section = page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: 'Credentials Lock', exact: true }) })
    await section.getByRole('switch', { name: 'Lock this agent’s credentials', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Turn on Credentials Lock?', exact: true })
    await dialog.getByRole('button', { name: 'Turn on', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => existsSync(join(agent.path, 'credentials/credentials.json'))).toBe(false)
    await expect.poll(() => readFileSync(join(agent.path, 'credentials/.env'), 'utf8'), { timeout: 15_000 }).not.toContain(CLIENT_SECRET)
    expect(readFileSync(join(agent.path, 'credentials/.env'), 'utf8')).not.toContain(TOKEN)
  })

  await test.step('the protected row lists params.email and params.client_secret; Replace… masks only the secret one', async () => {
    await openAgentSettings(cinna, /^Credentials/)
    const row = page.getByRole('region', { name: 'Protected credentials', exact: true }).locator('[data-protected-row]')
    await expect(row).toHaveCount(1)
    await row.locator('button[aria-expanded]').click()
    const form = row.getByRole('form', { name: /^Replace /})
    await expect(form.locator('[data-param-field="params.email"]')).toBeVisible()
    await expect(form.locator('[data-param-field="params.client_secret"]')).toBeVisible()
    // C6: a declared `secret: false` field imported from .env stays non-secret; an undeclared PARAM name would be secret.
    await expect(form.locator('[data-param-field="params.email"] input')).toHaveAttribute('type', 'text')
    await expect(form.locator('[data-param-field="params.client_secret"] input')).toHaveAttribute('type', 'password')
    await expect(form.locator('[data-param-field="params.email"] input')).toHaveValue('')
    await expect(form.getByLabel('API token', { exact: true })).toHaveAttribute('type', 'password')
    await expect(form.locator('[data-param-field="params.email"] label')).toHaveText('Account email')
    await expect(form.locator('[data-param-field="params.client_secret"] label')).toHaveText('Client secret')
    await shot(cinna, 'lock-replace')
    await form.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(form).toHaveCount(0)
    // Reveal (behind the fake presence prompt) lists the record's flat fields.
    await row.getByRole('button', { name: `Reveal ${CREDENTIAL}`, exact: true }).click()
    const revealed = row.locator('[data-protected-revealed]')
    await expect(revealed.locator('dt')).toHaveText(['api_token', 'api_token_type', 'basic_username', 'params.client_secret', 'params.email'])
    await expect(revealed).toContainText(EMAIL)
    await shot(cinna, 'lock-protected-row-revealed')
  })

  await test.step('the broker answer has C2’s shape', async () => {
    const before = (await page.evaluate(() => window.api.chat.list())).length
    await openAgentSettings(cinna, /^Commands/)
    await page.getByRole('listitem').filter({ hasText: '/run:slot-check' }).getByRole('button', { name: 'Run /run:slot-check', exact: true }).click()
    await expect.poll(async () => (await page.evaluate(() => window.api.chat.list())).length).toBe(before + 1)
    const chat = page.locator('.chat-transition > :not(.chat-transition-snapshot)')
    await expect(chat.locator('pre code')).toContainText(EXPECTED_LINE, { timeout: 60_000 })
  })
})

test('V8 Finish setup labels the declared parameters and masks the secret one', async ({ cinna }) => {
  test.setTimeout(90_000)
  await arrangeSlot(cinna)
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: new RegExp(`^${AGENT}`) }).click()
  await page.getByRole('button', { name: 'Finish setup', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Finish setting up ${AGENT}` })
  const slot = dialog.getByTestId(`finish-setup-slot-${CREDENTIAL}`)
  const email = slot.getByLabel('Account email', { exact: true })
  const secret = slot.getByLabel('Client secret', { exact: true })
  await expect(email).toBeVisible()
  await expect(email).toHaveAttribute('type', 'text')
  await expect(secret).toHaveAttribute('type', 'password')
  await expect(slot.getByLabel('API token', { exact: true })).toHaveAttribute('type', 'password')
  await expect(slot.getByTitle(`${PREFIX}API_TOKEN`)).toBeVisible()
  await shot(cinna, 'finish-setup')
})
