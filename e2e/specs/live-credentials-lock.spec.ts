import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { LIVE_REQUESTED } from '../fixtures/live'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'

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
 */

const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY ?? '').trim()
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
/** OpenRouter's id for the OpenCode live model (`OPENCODE_LIVE_MODEL`, `gpt-5.6-luna`). */
const MODEL = (process.env.CINNA_E2E_LIVE_MODEL ?? '').trim() || 'openai/gpt-5.6-luna'

test.use({
  engine: true,
  liveEngineCheck: { engine: 'opencode', binary: null },
  env: { CINNA_CREDLOCK_FAKE: '1' }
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

test('@live a locked agent’s real turn unlocks on use, and after Lock now the next read prompts again', async ({ cinna }) => {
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
      await cinna.skipOnboarding()
      // Upserted before the relaunch, listed after it: the adapter registered on upsert carries no
      // fallback list, and the live /models ids (`vendor/model`) all fail the OpenAI adapter's chat
      // filter, so it lists 0. Startup (auth/reload.ts) registers it with `defaultModelId` as its fallback.
      const providerId = await cinna.page.evaluate(async ({ apiKey, baseUrl, model }) =>
        (await window.api.providers.upsert({ type: 'openai_compatible', name: 'OpenRouter', apiKey, baseUrl, defaultModelId: model, enabled: true })).id,
      { apiKey: OPENROUTER_API_KEY, baseUrl: OPENROUTER_BASE_URL, model: MODEL })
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
      authored = filesUnder(join(agent.path, 'credentials'))
      // Seeded agents reach the agent page and its composer after a restart.
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.localAgents.rescan())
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
      agentPath = agent.path
      agentId = agent.id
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
      await cinna.page.getByRole('listitem').filter({ hasText: '/run:token-check' }).getByRole('button', { name: 'Run', exact: true }).click()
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
