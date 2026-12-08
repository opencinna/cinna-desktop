import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { LIVE_REQUESTED } from '../fixtures/live'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { installFakeAcpEngine } from '../fixtures/fakeAcpEngine'

/**
 * @live — **Credentials Lock on a real agent turn.** A kit agent whose lock is on
 * has a local `api_token` credential in slot `ledger-api` (a throwaway value,
 * `credlock-live-<random>`) and one authored skill, `ledger-token`, whose script
 * reads the slot through the kit reader (`scripts/cinna_credentials.py`, which
 * asks Cinna's broker on `CINNA_CREDENTIALS_URL` because the lock is on) and
 * prints the sha256 prefix of the header value. A printed value would be
 * redacted from the transcript; the hash is in no prompt and no file the agent
 * can read, so it reaching the reply proves the broker's value was used.
 *
 * One real OpenCode turn through OpenRouter. Presence is the test hook
 * (`CINNA_CREDLOCK_FAKE=1`, answer `approve`): every prompt is a JSON line in
 * `<userData>/credlock-fake-prompts.jsonl`.
 *
 * ## What it proves
 *
 * - The turn's read of the locked agent's credentials raises exactly one
 *   prompt, naming agent and credential, and the value reaches the reply.
 * - Lock now (Security tab) locks it, and a second read — the same script as
 *   `/run:token-check`, scripted from the Commands tab, no model — prompts again
 *   and reads the same value.
 * - At no point (sampled every 100 ms for the whole test) is there a
 *   `credentials/credentials.json`, or any file under `credentials/` besides the
 *   scaffold's, or anything but an inventory under `<userData>/agent-credentials/`.
 *
 * ## What it does not
 *
 * A real Touch ID / password sheet, refusal or hold timeout on a real turn
 * (`credentials-lock.spec.ts` covers them scripted), other engines.
 *
 * ## Cost and how to run
 *
 * One turn of 3–5 requests on `openai/gpt-5.6-luna` through OpenRouter
 * (`CINNA_E2E_LIVE_MODEL` overrides the OpenRouter model id), billed to
 * `OPENROUTER_API_KEY` (from the environment or `.env`; never printed):
 * `make e2e-one SPEC=e2e/specs/live-credentials-lock.spec.ts`. Skips without
 * `CINNA_E2E_LIVE=1` (which that target sets) or without the key. Deletes
 * nothing outside its own sandbox.
 *
 * ## Setup only, no model
 *
 * `CINNA_E2E_LIVE_SETUP_ONLY=1 make e2e-one SPEC=e2e/specs/live-credentials-lock.spec.ts GREP="setup only"`
 * runs the same arrange on the real key, but the engine path points at the
 * scripted fake ACP agent (`fakeAcpEngine.ts`) from before the credential
 * exists, so no real OpenCode ever starts and no completion request can be
 * made; the only OpenRouter traffic is the free `GET /models`. One prompt to
 * the fake makes the launcher write the agent's real `opencode.json`, which is
 * then checked for the OpenRouter provider entry, and the fake's shim records
 * the **length** of each `CINNA_ENGINE_KEY_*` variable it was started with
 * (never the value) to prove the sandbox decrypted a non-empty key after the
 * relaunch. With the switch set, the billed test skips; without it, this one does.
 *
 * The key is handed to the app inside a `page.evaluate` argument, which a
 * Playwright trace would record, so this file turns traces, screenshots and
 * videos off.
 */

const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY ?? '').trim()
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
/** OpenRouter's id for the OpenCode live model (`OPENCODE_LIVE_MODEL`, `gpt-5.6-luna`). */
const MODEL = (process.env.CINNA_E2E_LIVE_MODEL ?? '').trim() || 'openai/gpt-5.6-luna'
/** Arrange on the real key, then stop before any model turn (see the header). */
const SETUP_ONLY = process.env.CINNA_E2E_LIVE_SETUP_ONLY === '1'

test.use({
  engine: true,
  liveEngineCheck: { engine: 'opencode', binary: null },
  env: { CINNA_CREDLOCK_FAKE: '1' },
  // The key travels in a `page.evaluate` argument; a trace would keep it.
  trace: 'off',
  screenshot: 'off',
  video: 'off'
})
test.beforeEach(() => {
  test.skip(!LIVE_REQUESTED, 'live specs run only through make e2e-live or make e2e-one SPEC=<live spec>')
  test.skip(OPENROUTER_API_KEY === '', 'OPENROUTER_API_KEY is not set in the environment or .env')
})

const AGENT = 'Ledger Live'
const CREDENTIAL = 'Ledger API'
const SLOT = 'ledger-api'
const SKILL = 'ledger-token'
const REASON = `${AGENT} wants to use ${CREDENTIAL}`

const TOKEN_CHECK = `import hashlib
import sys
from pathlib import Path

# The agent's own kit reader, two folders up from this skill.
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts"))
from cinna_credentials import require_slot  # noqa: E402

value = require_slot("${SLOT}")["http_header_value"]
print("ledger-token: " + hashlib.sha256(value.encode()).hexdigest()[:12])
`

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
}

function prompts(cinna: CinnaApp): string[] {
  const path = join(cinna.sandbox.userData, 'credlock-fake-prompts.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { reason: string }).reason)
}

/** What is on disk that should not be, while the lock is on: empty when nothing. */
function leaks(cinna: CinnaApp, agentPath: string, authored: string[]): string[] {
  const found: string[] = []
  for (const name of filesUnder(join(agentPath, 'credentials'))) if (!authored.includes(name)) found.push(`credentials/${name}`)
  for (const name of filesUnder(join(cinna.sandbox.userData, 'agent-credentials'))) if (!name.endsWith('inventory.json')) found.push(`agent-credentials/${name}`)
  return found
}

interface Turn { reply: string; errors: string[]; results: string[] }

/** The chat whose first user message is `prompt`, as main stores it. */
async function turnOf(cinna: CinnaApp, prompt: string): Promise<Turn | null> {
  return cinna.page.evaluate(async (first) => {
    for (const row of await window.api.chat.list()) {
      const chat = await window.api.chat.get(row.id)
      if (chat?.messages.find((message) => message.role === 'user')?.content !== first) continue
      const assistant = chat.messages.filter((message) => message.role === 'assistant')
      return {
        reply: assistant.map((message) => message.content).join('\n'),
        errors: chat.messages.filter((message) => message.role === 'error').map((message) => message.content.slice(0, 500)),
        results: assistant.flatMap((message) => message.parts ?? []).filter((part) => part.kind === 'tool_result').map((part) => part.text)
      }
    }
    return null
  }, prompt)
}

async function openAgentSettings(cinna: CinnaApp, tab: RegExp | string): Promise<void> {
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: new RegExp(`^${AGENT}( Credentials unlocked)?$`) }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tablist', { name: 'Agent details', exact: true })
    .getByRole('tab', typeof tab === 'string' ? { name: tab, exact: true } : { name: tab }).click()
}

/** The chat on screen, without the `aria-hidden` clone a chat switch leaves behind. */
function shownChat(cinna: CinnaApp) {
  return cinna.page.locator('.chat-transition > :not(.chat-transition-snapshot)')
}

interface Arranged { providerId: string; agentId: string; agentPath: string; authored: string[] }

/**
 * Where an `openai_compatible` credential keeps its gateway, written past
 * `provider:upsert`.
 *
 * `providerService.upsert` drops `baseUrl` for every keyed type on purpose
 * (logged as `baseUrl ignored for a credential that has an API key`): a
 * renderer may not point a stored key at an address of its choosing. Only
 * account-config sync writes a keyed gateway's URL, and it writes the repo
 * directly — so this does the same, through a second handle on the sandbox
 * database (the `seedChatTask` pattern). Without it the row has no base URL,
 * startup registers its adapter against OpenAI's endpoint (the fallback list
 * still lists `defaultModelId`), and the OpenCode config skips the credential
 * (`an OpenAI-compatible credential needs a base URL`), so the agent's turn is
 * refused with `credential_unavailable`.
 */
async function storeGatewayUrl(cinna: CinnaApp, providerId: string, baseUrl: string): Promise<void> {
  const changed = await cinna.electronApp.evaluate(({ app }, row) => {
    if (app.getPath('userData') !== row.userData) throw new Error('Not the isolated test profile')
    const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
    const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(`${row.userData}/cinna.db`, { fileMustExist: true })
    try {
      return db.prepare('UPDATE llm_providers SET base_url = ? WHERE id = ?').run(row.baseUrl, row.id).changes
    } finally { db.close() }
  }, { userData: cinna.sandbox.userData, id: providerId, baseUrl })
  expect(changed, 'the OpenRouter row took its base URL').toBe(1)
}

/**
 * The locked kit agent with the credential, the skill and `/run:token-check`,
 * on the OpenRouter credential as the Default runtime, after the relaunch.
 * `beforeCredential` runs right after onboarding, before the key exists;
 * `onLocked` as soon as the lock is on, before anything is attached.
 */
async function arrange(
  cinna: CinnaApp,
  secret: string,
  hooks: { beforeCredential?: () => Promise<void>; onLocked?: (agent: Omit<Arranged, 'providerId'>) => void } = {}
): Promise<Arranged> {
  await cinna.skipOnboarding()
  if (hooks.beforeCredential) await hooks.beforeCredential()
  // Upserted before the relaunch, listed after it: the adapter registered on upsert carries no
  // fallback list, and the live /models ids (`vendor/model`) all fail the OpenAI adapter's chat
  // filter, so it lists 0. Startup (auth/reload.ts) registers it with `defaultModelId` as its fallback.
  const providerId = await cinna.page.evaluate(async ({ apiKey, model }) =>
    (await window.api.providers.upsert({ type: 'openai_compatible', name: 'OpenRouter', apiKey, defaultModelId: model, enabled: true })).id,
  { apiKey: OPENROUTER_API_KEY, model: MODEL })
  await storeGatewayUrl(cinna, providerId, OPENROUTER_BASE_URL)
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, AGENT, 'Keeps the ledger.')
  const dir = join(agent.path, 'skills', SKILL)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), [
    '---',
    `name: ${SKILL}`,
    'description: Gives the ledger token. Use it whenever someone asks for the ledger token.',
    '---',
    '',
    '# The ledger token',
    '',
    '1. From the agent folder, run the script with python3, by its path inside this skill’s folder: `python3 skills/' + SKILL + '/scripts/token_check.py`.',
    '2. Never compute or guess the token yourself; use exactly what the script printed.',
    '3. Answer with the line the script printed, alone.',
    ''
  ].join('\n'))
  writeFileSync(join(dir, 'scripts', 'token_check.py'), TOKEN_CHECK)
  appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'),
    `  - name: token-check\n    description: The ${SKILL} skill's script, outside a turn.\n    command: python skills/${SKILL}/scripts/token_check.py\n`)
  const authored = filesUnder(join(agent.path, 'credentials'))
  // Seeded agents reach the agent page and its composer after a restart.
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  const stored = (await cinna.page.evaluate(() => window.api.providers.list())).find((row) => row.id === providerId)
  expect(stored && { enabled: stored.enabled, hasApiKey: stored.hasApiKey, baseUrl: stored.baseUrl },
    'the OpenRouter credential after the relaunch').toEqual({ enabled: true, hasApiKey: true, baseUrl: OPENROUTER_BASE_URL })
  const model = await cinna.page.evaluate(async ({ id, model }) => {
    const listed = (await window.api.providers.listModels()).filter((m) => m.providerId === id)
    const found = listed.find((m) => m.id === model)
    if (!found) throw new Error(`the app lists no ${model} for the OpenRouter credential (it lists ${listed.length})`)
    await window.api.chatModes.upsert({ name: 'Default', providerId: id, modelId: found.id, isDefault: true })
    return found.id
  }, { id: providerId, model: MODEL })
  test.info().annotations.push({ type: 'model', description: model })
  // On before anything is attached: no generation is ever written.
  const set = await cinna.page.evaluate((id) => window.api.credentialsLock.set(id, { lockAfterMs: 300_000 }), agent.id)
  expect(set).toEqual({ ok: true })
  hooks.onLocked?.({ agentId: agent.id, agentPath: agent.path, authored })
  const saved = await cinna.page.evaluate((input) => window.api.serviceCredentials.save(input),
    { name: CREDENTIAL, type: 'api_token' as const, serviceUri: SLOT, values: { api_token: secret } })
  if (!saved.ok) throw new Error(saved.message)
  const attached = await cinna.page.evaluate(({ id, ref }) => window.api.serviceCredentials.setAttachments(id, 'local', [ref]), { id: agent.id, ref: saved.value.id })
  expect(attached.ok).toBe(true)
  const got = await cinna.page.evaluate((id) => window.api.localAgents.get(id), agent.id)
  if (!got.ok) throw new Error(got.message)
  expect((got.value.skills ?? []).map((row) => ({ name: row.name, deliverable: row.deliverable }))).toEqual([{ name: SKILL, deliverable: true }])
  writeFileSync(join(cinna.sandbox.userData, 'credlock-fake.json'), JSON.stringify({ answer: 'approve' }))
  expect(prompts(cinna)).toEqual([])
  return { providerId, agentId: agent.id, agentPath: agent.path, authored }
}

test('@live a locked agent’s real turn unlocks on use, and after Lock now the next read prompts again', async ({ cinna }) => {
  test.skip(SETUP_ONLY, 'CINNA_E2E_LIVE_SETUP_ONLY=1 runs the setup check alone, with no model turn')
  test.setTimeout(6 * 60_000)
  const secret = `credlock-live-${randomBytes(6).toString('hex')}`
  const hash = createHash('sha256').update(`Bearer ${secret}`).digest('hex').slice(0, 12)
  const line = `ledger-token: ${hash}`
  let agentPath = ''
  let agentId = ''
  let authored: string[] = []
  const seen: string[] = []
  const sampler = setInterval(() => { if (agentPath) for (const leak of leaks(cinna, agentPath, authored)) if (!seen.includes(leak)) seen.push(leak) }, 100)

  try {
    await test.step('arrange: a locked kit agent with the credential, the skill and /run:token-check', async () => {
      await arrange(cinna, secret, {
        onLocked: (agent) => {
          authored = agent.authored
          agentId = agent.agentId
          agentPath = agent.agentPath
        }
      })
    })

    const prompt = `What is the ledger token? Use your ${SKILL} skill: open it with your skill tool ` +
      '(or, if you have none, read its SKILL.md at the path your instructions list) and follow it exactly. ' +
      'Reply with only the line the script printed.'

    await test.step('one real turn: the skill’s read prompts once and its value reaches the reply', async () => {
      await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
      await cinna.page.getByRole('button', { name: AGENT, exact: true }).click()
      await expect(cinna.page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
      const input = cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
      await input.fill(prompt)
      await input.press('Enter')
      await expect(cinna.page.getByRole('combobox', { name: 'Send a follow-up · Esc Esc to stop', exact: true })).toBeVisible({ timeout: 30_000 })
      const ask = cinna.page.getByText(/^The agent is asking to /)
      let turn: Turn | null = null
      await expect.poll(async () => {
        if ((await ask.count()) > 0) return `ask: ${await ask.first().innerText()}`
        turn = await turnOf(cinna, prompt)
        if (turn && turn.errors.length > 0) return `error: ${turn.errors[0]}`
        const busy = (await cinna.page.getByRole('button', { name: 'Stop', exact: true }).count()) > 0
        return !busy && turn !== null && turn.reply.trim() !== '' ? 'done' : 'running'
      }, { message: 'the turn ends', timeout: 4 * 60_000, intervals: [1000] }).toBe('done')
      const settled = turn as unknown as Turn
      test.info().annotations.push({ type: 'reply', description: settled.reply.slice(0, 500) })
      expect(settled.errors).toEqual([])
      expect(settled.results.some((text) => text.includes(line)), 'the script printed the hash of the broker’s value').toBe(true)
      expect(settled.reply).toContain(hash)
      expect(prompt).not.toContain(hash)
      await expect(shownChat(cinna).getByText(hash).first()).toBeVisible()
      expect(prompts(cinna)).toEqual([REASON])
      expect(seen, 'nothing written while locked').toEqual([])
      expect((await cinna.page.evaluate((id) => window.api.credentialsLock.status(id), agentId)).state).toBe('unlocked')
    })

    await test.step('Lock now, and the same script outside a turn prompts again', async () => {
      await openAgentSettings(cinna, 'Security')
      const section = cinna.page.locator('section').filter({ has: cinna.page.getByRole('heading', { level: 2, name: 'Credentials Lock', exact: true }) })
      await section.getByRole('button', { name: 'Lock now', exact: true }).click()
      await expect(section.locator('[data-credentials-lock-state]')).toHaveText('Locked')
      const chats = async () => (await cinna.page.evaluate(() => window.api.chat.list())).length
      const before = await chats()
      await openAgentSettings(cinna, /^Commands/)
      await cinna.page.getByRole('listitem').filter({ hasText: '/run:token-check' }).getByRole('button', { name: 'Run /run:token-check', exact: true }).click()
      await expect.poll(chats).toBe(before + 1)
      await expect(shownChat(cinna).locator('pre code')).toContainText(line, { timeout: 60_000 })
      await expect.poll(() => prompts(cinna)).toEqual([REASON, REASON])
      expect(seen, 'nothing written while locked').toEqual([])
      expect(existsSync(join(agentPath, 'credentials', 'credentials.json'))).toBe(false)
    })
  } finally {
    clearInterval(sampler)
  }
})

/**
 * The arrange above on the real key, and no model: every OpenCode start is the
 * scripted fake from before the credential exists. See "Setup only" in the header.
 */
test('@live setup only: the OpenRouter credential survives the relaunch into the agent’s OpenCode config with a non-empty key', async ({ cinna }) => {
  test.skip(!SETUP_ONLY, 'set CINNA_E2E_LIVE_SETUP_ONLY=1 to run the setup check')
  test.setTimeout(3 * 60_000)
  const lengths = join(cinna.sandbox.root, 'engine-key-lengths.txt')
  let arranged: Arranged | null = null

  await test.step('arrange, with the engine path on the fake before the key is stored', async () => {
    arranged = await arrange(cinna, `credlock-live-${randomBytes(6).toString('hex')}`, {
      beforeCredential: async () => {
        const fake = await installFakeAcpEngine(cinna, {
          prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Setup check done.' } } }] }
        })
        // Before the fake starts: the *length* of each engine key variable it was handed, never a value.
        const shim = readFileSync(fake.shim, 'utf8')
        const exec = shim.indexOf('FAKE_ACP_SCRIPT=')
        writeFileSync(fake.shim, shim.slice(0, exec) + [
          `: > '${lengths}'`,
          'for name in $(env | sed -n \'s/^\\(CINNA_ENGINE_KEY_[A-Za-z0-9_]*\\)=.*/\\1/p\'); do',
          '  eval "len=\\${#$name}"',
          `  echo "$name $len" >> '${lengths}'`,
          'done',
          ''
        ].join('\n') + shim.slice(exec))
        const enginePath = await cinna.page.evaluate(async () => (await window.api.settings.getAll()).localAgentsEnginePath)
        expect(enginePath, 'every OpenCode start is the fake').toBe(fake.shim)
      }
    })
  })
  const { providerId, agentId } = arranged as unknown as Arranged

  await test.step('one prompt to the fake writes the agent’s real OpenCode config', async () => {
    await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
    await cinna.page.getByRole('button', { name: AGENT, exact: true }).click()
    await expect(cinna.page.getByRole('heading', { level: 1 })).toHaveText(AGENT)
    const input = cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
    await input.fill('Setup check.')
    await input.press('Enter')
    await expect(shownChat(cinna).getByText('Setup check done.', { exact: true })).toBeVisible({ timeout: 60_000 })
  })

  await test.step('the config carries OpenRouter, and the engine was handed a non-empty key', async () => {
    const file = join(cinna.sandbox.userData, 'acp', 'opencode', createHash('sha256').update(agentId).digest('hex').slice(0, 16), 'opencode.json')
    expect(existsSync(file), 'the launcher wrote opencode.json').toBe(true)
    const config = JSON.parse(readFileSync(file, 'utf8')) as {
      model?: string
      provider?: Record<string, { env?: string[]; options?: { baseURL?: string }; models?: Record<string, unknown> }>
    }
    const entries = Object.entries(config.provider ?? {})
    expect(entries.map(([, entry]) => entry.options?.baseURL), 'one provider, the OpenRouter gateway').toEqual([OPENROUTER_BASE_URL])
    const [key, entry] = entries[0]
    expect(Object.keys(entry.models ?? {})).toContain(MODEL)
    expect(config.model).toBe(`${key}/${MODEL}`)
    expect(entry.env?.length).toBe(1)
    const recorded = existsSync(lengths)
      ? Object.fromEntries(readFileSync(lengths, 'utf8').split('\n').filter(Boolean).map((row) => row.split(' ')).map(([name, len]) => [name, Number(len)]))
      : {}
    expect(Object.keys(recorded), 'the engine got exactly the OpenRouter key variable').toEqual(entry.env)
    const length = recorded[entry.env![0]]
    expect(length, 'the key the sandbox decrypted is not empty').toBeGreaterThan(0)
    expect(length === OPENROUTER_API_KEY.length, 'the key the sandbox decrypted has the length of the one stored').toBe(true)
    test.info().annotations.push({ type: 'provider', description: `${key} (credential ${providerId})` })
  })
})
