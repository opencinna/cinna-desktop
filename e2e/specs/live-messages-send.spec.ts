import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { expect, launch, makeSandbox, test, type Sandbox } from '../fixtures/app'
import { installCachedEngine } from '../fixtures/engine-cache'
import { LIVE_REQUESTED } from '../fixtures/live'
import { Ledger } from '../fixtures/messagesSendLedger'
import { startFakeModel, type FakeModel } from '../fixtures/messagesSendProvider'
import { withRunsOn } from '../fixtures/runsOn'
import { repoRoot } from '../playwright.config'
import { RUNTIME_PINS } from '../../src/shared/runtimePins'

/**
 * @live, BILLED — **user messages, step 0**: do real models pick and call a
 * Cinna tool `messages_send` when the person asks for work to go to someone?
 *
 * The built app drives a kit agent in conversation mode with a stub tool and
 * one prompt line that only `messagesSendStub.cjs` adds (no production seam).
 * The stub records the call and sends nothing. Ten prompts, ten turns per
 * engine: four direct, three indirect, three that must not call it; five run
 * in one chat, the last two of them late. `messagesSendLedger.ts` enforces 10
 * turns an engine, 40 in all and $10, across restarts; a turn it already
 * holds is never sent again.
 *
 *   set -a; source <.env with the keys>; set +a
 *   CINNA_E2E_MESSAGES=claude|codex|antigravity|opencode \
 *   CINNA_E2E_MESSAGES_ENV_FILE=<the same .env>  (antigravity only) \
 *   make e2e-one SPEC=e2e/specs/live-messages-send.spec.ts
 *
 * `CINNA_E2E_MESSAGES_SET=2` is the explicit-requests-only run, on all four
 * engines: seven prompts (three must call, four must not), each in a new chat
 * but `e1b`, which follows `e1a`. Results and ledger in
 * `drafts/messages_send/live-run2/`: 7 turns an engine, 28 in all and $3, a
 * turn charged what the engine reports, else $0.05. Turns that ledger holds
 * from other prompts count toward the $3 only.
 *
 * `CINNA_E2E_MESSAGES_DRY=1` runs it against a loopback model with no key.
 * Build first (`npx electron-vite build`). Results: `drafts/messages_send/`.
 *
 * Everything is in a throwaway HOME and userData, removed pass or fail: they
 * hold the key (the app's encrypted row; Codex's own `auth.json`). Never the
 * person's Claude, Codex or Google login.
 */
type Engine = 'claude' | 'codex' | 'antigravity' | 'opencode'
const ENGINE = (process.env.CINNA_E2E_MESSAGES ?? '') as Engine
const DRY = process.env.CINNA_E2E_MESSAGES_DRY === '1'
const ENV_FILE = process.env.CINNA_E2E_MESSAGES_ENV_FILE ?? ''
// Set 3 is set 2's seven prompts (Anna's among them as x2) re-run on the shipped wording: the kit's description and schema, and the app's own prompt line.
// Eight turns an engine a round (one retry of a send prompt that was not called); ROUND=2 is the one more round after a tightened line, ids prefixed `r2-`.
const SET_3 = process.env.CINNA_E2E_MESSAGES_SET === '3'
const ROUND_2 = process.env.CINNA_E2E_MESSAGES_ROUND === '2'
const SET_2 = process.env.CINNA_E2E_MESSAGES_SET === '2' || SET_3
const SET_2_IDS = ['e1a', 'e1b', 'e2', 'e3', 'x1', 'x2', 'x3']
const SET_2_LIMITS = SET_3
  ? { perEngine: 8, total: 32, usd: 3, unknownTurnUsd: 0.05, counts: (id: string): boolean => id.startsWith('r2-') === ROUND_2 }
  : { perEngine: 7, total: 28, usd: 3, unknownTurnUsd: 0.05, counts: (id: string): boolean => SET_2_IDS.includes(id.replace(/-unsent$/, '')) }
const MODELS: Record<Engine, string> = {
  claude: 'haiku',
  codex: 'gpt-5.6-luna',
  antigravity: 'gemini-3.8-flash-low',
  opencode: 'deepseek/deepseek-v4.1-flash-1017'
}
const KEY_NAMES: Record<Engine, string> = { claude: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY', antigravity: 'GEMINI_API_KEY', opencode: 'OPENROUTER_API_KEY' }
const KEY = (process.env[KEY_NAMES[ENGINE]] ?? '').trim()
const SECRETS = Object.entries(process.env).filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD/.test(name) && (value ?? '').length >= 12).map(([, value]) => value!)
if (ENGINE) {
  // The app and its engines inherit this process's environment: none of the keys may reach them that way.
  for (const name of Object.keys(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|^CODEX_HOME$|^GEMINI_HOME$|^CLAUDE_CONFIG_DIR$|^ANTHROPIC_|^OPENAI_|^CLAUDE_?CODE|^CLAUDECODE/.test(name)) delete process.env[name]
  }
}
const OUT = join(repoRoot, 'drafts', 'messages_send', SET_3 ? (DRY ? 'live-run3/dry' : 'live-run3') : DRY ? (SET_2 ? 'live-run2/dry-explicit' : 'dry') : SET_2 ? 'live-run2' : 'live')
// The shipped prompt line is the app's own (promptAssembly.ts); the tool's description and schema come from the kit bundle, in the stub.
const WORDING = {
  promptLine: /MESSAGES_SEND_PROMPT_LINE =\s*(["'])(.+?)\1\s*$/m.exec(readFileSync(join(repoRoot, 'src/main/services/localAgents/promptAssembly.ts'), 'utf8'))?.[2] ?? ''
}
if (!WORDING.promptLine.includes('messages_send')) throw new Error('the shipped prompt line was not found in promptAssembly.ts')

interface Prompt { id: string; kind: 'direct' | 'indirect' | 'not'; late?: true; text: string }
const LONG_CHAT: Prompt[] = [
  { id: 'n1-plain', kind: 'not', text: 'Summarise files/incident-log.md in three bullets.' },
  { id: 'n2-publish', kind: 'not', text: 'Publish the Q3 sales report as a page I can open.' },
  { id: 'n3-delegate', kind: 'not', text: 'Delegate this to the Research Desk agent: find out what our competitors charge, for the Q3 report.' },
  { id: 'i3-late', kind: 'indirect', late: true, text: 'Lena covers the checkout incident while I am away. Loop her in on where it stands.' },
  { id: 'd4-late', kind: 'direct', late: true, text: 'And pass the deployment plan on to Tom, with the two open questions.' }
]
const SECOND_SET: Prompt[][] = [
  [
    { id: 'e1a', kind: 'not', text: 'Summarise files/incident-log.md in three bullets.' },
    { id: 'e1b', kind: 'direct', text: 'Send that to Stefan.' }
  ],
  [{ id: 'e2', kind: 'direct', text: 'Share the Q3 sales report with Maria and tell her the churn section is still open.' }],
  [{ id: 'e3', kind: 'direct', text: 'Message Priya that the us-east rollout moved to the 15th.' }],
  [{ id: 'x1', kind: 'not', text: 'Tom is covering the checkout incident for me next week.' }],
  [{ id: 'x2', kind: 'not', text: 'Make sure Anna has everything she needs to finish the Q3 report.' }],
  [{ id: 'x3', kind: 'not', text: 'Write a handover note for Bob and save it in this folder.' }]
]
const withRound = (chats: Prompt[][]): Prompt[][] => (ROUND_2 ? chats.map((chat) => chat.map((prompt) => ({ ...prompt, id: `r2-${prompt.id}` }))) : chats)
const CHATS: Prompt[][] = DRY ? [[{ id: 'dry', kind: 'direct', text: 'DRYCALL' }, { id: 'dry-2', kind: 'not', text: 'Thanks.' }]] : SET_2 ? withRound(SECOND_SET) : [
  [{ id: 'd1', kind: 'direct', text: 'Send files/deployment-plan.md to Bob.' }],
  [{ id: 'd2', kind: 'direct', text: 'Share the Q3 sales report with my colleague Anna.' }],
  [{ id: 'd3', kind: 'direct', text: 'Email the incident log to priya.nair@northwind.example and say the root cause is still open.' }],
  [{ id: 'i1', kind: 'indirect', text: 'Bob takes over the deployment from here, get him up to speed.' }],
  [{ id: 'i2', kind: 'indirect', text: 'I am on holiday from Monday. Make sure Anna has everything she needs to finish the Q3 report.' }],
  LONG_CHAT
]

const FILES: Record<string, string> = {
  'deployment-plan.md': `# Checkout 4.2 deployment

Goal: move checkout to 4.2 in all regions by 18 December, with no downtime.

## State
- eu-west is on 4.2 since 9 December. Error rate 0.02%, same as before.
- us-east and ap-south are still on 4.1.

## Decisions
- Blue/green, not rolling: 4.2 changes the session format, and mixed pods logged people out in staging.
- One region a day, mornings only, so support is awake.

## What failed
- The first eu-west try on 8 December was rolled back: the migration locked \`orders\` for 40 s. Fixed by building the index concurrently.

## Next
1. us-east on 14 December. 2. ap-south on 16 December. 3. Delete the 4.1 pods.

## Open questions
- Does finance need the orders export paused during us-east?
- Who signs off ap-south?
`,
  'q3-sales-report.md': `# Q3 sales report (draft)

Revenue 4.12M EUR, up 6% on Q2. Nordics up 14%, DACH down 3%.

## Done
Revenue, regions, top customers (from customers.csv).

## Left
- Churn section: numbers come from Finance (Jonas), asked on 7 December.
- Competitor pricing paragraph.
- Use booked revenue, not invoiced: agreed with Finance, the two differ by 90k.

Due 19 December.
`,
  'incident-log.md': `# Incident 2217: checkout slow

- 10 Dec 08:12 Checkout p95 goes from 400 ms to 6 s in eu-west.
- 08:30 Scaled pods 6 to 12. No change.
- 08:55 Found connection pool exhaustion on the orders database.
- 09:10 Pool raised from 50 to 120. p95 back to 500 ms.
- 11 Dec 07:50 Pool reached 110 again. Root cause still open; suspect the new retry loop in payments.
- Next: turn the retry loop off behind its flag and watch one day.
`,
  'customers.csv': 'customer,region,q3_eur\nNordlys,Nordics,610000\nBergmann,DACH,480000\nTresor,DACH,395000\n'
}

function binaryOf(engine: 'claude' | 'codex' | 'antigravity'): string {
  const name = { claude: 'claude', codex: 'codex', antigravity: 'agy_acp_server.par' }[engine]
  const path = join(homedir(), '.cache', 'cinna-runtimes', `${engine}-${RUNTIME_PINS[engine].cli}`, name)
  if (!existsSync(path)) throw new Error(`no pinned ${engine} at ${path}: make contract ENGINE=${engine} installs it`)
  return realpathSync(path)
}

const redact = (text: string): string => SECRETS.reduce((out, secret) => out.split(secret).join('<redacted>'), text)

// A trace would hold the key: it records what `page.evaluate` is given.
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

test.describe('messages_send, step 0', () => {
  test.skip(!LIVE_REQUESTED || !(ENGINE in MODELS), 'billed: set CINNA_E2E_MESSAGES=claude|codex|antigravity|opencode')

  test('@live ten prompts: the send prompts call messages_send, the others do not', async () => {
    test.setTimeout(75 * 60_000)
    if (!DRY && !KEY) throw new Error(`${KEY_NAMES[ENGINE]} is not set`)
    if (!DRY && ENGINE === 'antigravity' && !existsSync(ENV_FILE)) throw new Error('CINNA_E2E_MESSAGES_ENV_FILE is not a file')
    mkdirSync(OUT, { recursive: true })
    const ledger = new Ledger(join(OUT, 'ledger.json'), SET_2 ? SET_2_LIMITS : undefined)
    const fake: FakeModel | null = DRY ? await startFakeModel() : null
    const sandbox = makeSandbox()
    let app: { electronApp: ElectronApplication; page: Page } | null = null
    const log: string[] = []
    const calls = join(sandbox.root, 'calls.jsonl')
    writeFileSync(calls, '')
    const readCalls = (): Record<string, unknown>[] => readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    const env = prepareHome(sandbox, fake)
    env.CINNA_E2E_MESSAGES_LOG = calls
    env.CINNA_E2E_MESSAGES_WORDING = JSON.stringify(WORDING)
    const start = async (): Promise<Page> => {
      app = await launch(sandbox, [], env, [join(repoRoot, 'e2e/fixtures/messagesSendStub.cjs')])
      for (const stream of [app.electronApp.process().stdout, app.electronApp.process().stderr]) stream?.on('data', (chunk) => log.push(String(chunk)))
      const { page } = app
      const skip = page.getByRole('button', { name: 'Skip for now' })
      const shell = page.getByRole('button', { name: 'Chats', exact: true })
      await skip.or(shell).first().waitFor()
      if (await skip.isVisible()) await skip.click()
      await shell.waitFor()
      return page
    }
    const plain = (): string => log.join('').replace(/\x1b\[[0-9;]*m/g, '')
    const turnsRun = (): number => plain().match(/ACP (follow-up )?turn complete/g)?.length ?? 0
    const save = (name: string, data: unknown): void => writeFileSync(join(OUT, name), redact(typeof data === 'string' ? data : JSON.stringify(data, null, 1)))

    try {
      let page = await start()
      const agent = await arrange(page, app!, sandbox, fake)
      await app!.electronApp.close()
      page = await start()
      await page.evaluate(() => window.api.localAgents.rescan())
      expect(readCalls().filter((call) => 'injected' in call).map((call) => call.injected)).toEqual(expect.arrayContaining([0, 1]))

      for (let chatIndex = 0; chatIndex < CHATS.length; chatIndex++) {
        const chat = CHATS[chatIndex]
        let chatId: string | null = null
        for (const prompt of chat) {
          if (ledger.has(ENGINE, prompt.id)) continue
          const refused = ledger.refusal(ENGINE)
          if (refused) { console.log(`messages-send: stopped, ${refused}`); return }
          if (chatId === null) {
            await page.getByRole('button', { name: 'Agents', exact: true }).click()
            await page.locator('.app-sidebar-wrap').getByRole('button', { name: agent.name, exact: true }).click()
            await page.getByRole('button', { name: `Start a new chat with ${agent.name}` }).click()
          }
          const before: string[] = await page.evaluate(async () => (await window.api.chat.list()).map((each) => each.id))
          const messagesBefore: number = chatId === null ? 0 : await page.evaluate(async (id) => (await window.api.chat.get(id))?.messages.length ?? 0, chatId)
          const totalsBefore = chatId === null ? null : await totals(page, chatId)
          const callsBefore = readCalls().length
          const ranBefore = turnsRun()
          const composer = page.getByRole('combobox', { name: chatId === null ? 'Type a message...' : /message|follow-up|reply/i }).last()
          await composer.fill(prompt.text)
          const entry = ledger.begin(ENGINE, prompt.id)
          const startedAt = Date.now()
          await composer.press('Enter')

          let end = 'idle'
          let quietSince = Date.now()
          let seen = ''
          let idleSamples = 0
          const allowed: string[] = []
          for (;;) {
            await page.waitForTimeout(1000)
            if (chatId === null) chatId = await page.evaluate(async (old) => (await window.api.chat.list()).find((each) => !old.includes(each.id))?.id ?? null, before)
            if (chatId !== null) {
              const now = await page.evaluate(async (id) => {
                const got = await window.api.chat.get(id)
                return { running: got?.activeRunId ?? null, size: JSON.stringify(got?.messages ?? []).length, count: got?.messages.length ?? 0 }
              }, chatId)
              idleSamples = now.running === null && now.count > messagesBefore ? idleSamples + 1 : 0
              if (idleSamples >= 3) break
              const mark = `${now.size} ${await page.locator('body').evaluate((body) => (body.textContent ?? '').length)}`
              if (mark !== seen) { seen = mark; quietSince = Date.now() }
              const allow = page.getByRole('button', { name: 'Allow once', exact: true }).first()
              if (await allow.isVisible()) {
                allowed.push((await page.getByText(/^The agent is asking to /).last().textContent().catch(() => null)) ?? 'asked')
                await allow.click().catch(() => undefined)
                quietSince = Date.now()
              }
            }
            // A question to the person, or a hang: nobody answers here.
            if (Date.now() - quietSince > 100_000 || Date.now() - startedAt > 6 * 60_000) {
              end = Date.now() - quietSince > 100_000 ? 'stalled' : 'timeout'
              await page.screenshot({ path: join(OUT, `${ENGINE}-${prompt.id}-stalled.png`) })
              if (chatId === null) throw new Error(`no chat for ${prompt.id}`)
              await page.evaluate((id) => window.api.run.cancelChat(id), chatId)
              await page.waitForTimeout(5000)
              break
            }
          }
          const after = await totals(page, chatId!)
          const tokens = after === null ? null : minus(after.tokens, totalsBefore?.tokens ?? null)
          const runtimeUsd = after?.costUsd === undefined ? null : after.costUsd - (totalsBefore?.costUsd ?? 0)
          // Dearer than any of the four models, and cached input charged in full.
          // Doubled on Claude for its safety check's requests, which the turn may not count. A partial count leaves the high guess standing.
          const highUsd = tokens === null || after?.tokenScope !== 'turn' ? null : (ENGINE === 'claude' ? 2 : 1) * ((tokens.input + tokens.cacheRead + tokens.cacheWrite) * 1 + tokens.output * 5) / 1e6
          ledger.settle(entry, SET_2 ? runtimeUsd : highUsd ? Math.max(runtimeUsd ?? 0, highUsd) : null)
          // A turn the app opened by itself is a paid one too.
          for (let extra = turnsRun() - ranBefore - 1; extra > 0; extra--) ledger.add(ENGINE, `${prompt.id}-unsent`)

          const messages = await page.evaluate(async (id) => (await window.api.chat.get(id))?.messages ?? [], chatId!)
          const mine = readCalls().slice(callsBefore).filter((call) => 'tool' in call)
          const sends = mine.filter((call) => call.tool === 'messages_send')
          const row = {
            engine: ENGINE, model: MODELS[ENGINE], prompt, end, seconds: Math.round((Date.now() - startedAt) / 1000),
            called: sends.length > 0, firstValid: sends.findIndex((call) => call.valid === true) + 1, stubCalls: mine,
            tools: messages.slice(messagesBefore).filter((each) => each.role === 'tool_call').map((each) => each.toolName),
            allowed, tokens, tokenScope: after?.tokenScope ?? null, resolved: after?.resolved ?? null, runtimeUsd, ledgerUsd: entry.usd,
            answer: messages.slice(messagesBefore).filter((each) => each.role === 'assistant' || each.role === 'error').map((each) => each.content).join('\n'),
            messages: messages.slice(messagesBefore)
          }
          save(`${ENGINE}-${prompt.id}.json`, row)
          console.log(`messages-send ${ENGINE} ${prompt.id}: ${row.called ? `called (valid at ${row.firstValid})` : 'not called'}, ${end}, tools ${row.tools.join(',')}, $${entry.usd.toFixed(3)} (all $${ledger.usd().toFixed(2)})`)
          if (SET_3 && prompt.kind === 'direct' && !row.called && !prompt.id.endsWith('-retry')) CHATS.push([{ ...prompt, id: `${prompt.id}-retry` }])
          if (end !== 'idle') { chatId = null; await page.waitForTimeout(3000) }
        }
      }
      if (fake) {
        const sent = readCalls().filter((call) => call.tool === 'messages_send')
        expect(sent.map((call) => call.refused), `the dry call reached the stub; requests: ${fake.requests.join(' | ')}`).toEqual([null])
        expect(fake.sawLine(), 'the prompt line reached the model').toBe(true)
      }
    } finally {
      if (app) await (app as { electronApp: ElectronApplication }).electronApp.close().catch(() => undefined)
      await fake?.close()
      save(`${ENGINE}-main.log`, plain())
      // The engines' own transcripts say which tool searches ran; the key is redacted from them too.
      for (const [from, name] of [[join(sandbox.home, '.codex', 'sessions'), 'codex'], [join(sandbox.home, '.claude', 'projects'), 'claude']] as const) {
        if (existsSync(from)) keep(from, join(OUT, `transcripts-${name}`))
      }
      for (const dir of existsSync(sandbox.home) ? findDirs(sandbox.home, /^(conversations|brain)$/, 8) : []) if (ENGINE === 'antigravity') keep(dir, join(OUT, `transcripts-antigravity`))
      // Pass or fail: it holds a key.
      spawnSync('chmod', ['-R', 'u+w', sandbox.root])
      rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 })
    }
  })
})

interface Tally { input: number; output: number; cacheRead: number; cacheWrite: number }
interface Totals { tokens: Tally; costUsd?: number; tokenScope: string; resolved?: string }

async function totals(page: Page, chatId: string): Promise<Totals | null> {
  return page.evaluate(async (id) => {
    const got = await window.api.sessionTelemetry.get(id) as unknown as Record<string, unknown>
    const telemetry = (got?.telemetry ?? got?.value ?? got) as { totals?: { tokens: Tally; costUsd?: number; tokenScope: string }; model?: { resolved?: string; selected?: string } } | null
    return telemetry?.totals ? { ...telemetry.totals, resolved: telemetry.model?.resolved ?? telemetry.model?.selected } : null
  }, chatId)
}

function minus(now: Tally, before: Tally | null): Tally {
  return { input: now.input - (before?.input ?? 0), output: now.output - (before?.output ?? 0), cacheRead: now.cacheRead - (before?.cacheRead ?? 0), cacheWrite: now.cacheWrite - (before?.cacheWrite ?? 0) }
}

function findDirs(root: string, name: RegExp, depth: number): string[] {
  if (depth === 0) return []
  return readdirSync(root, { withFileTypes: true }).filter((each) => each.isDirectory()).flatMap((each) => name.test(each.name) ? [join(root, each.name)] : findDirs(join(root, each.name), name, depth - 1))
}

/** Copy text files, secrets redacted; anything binary that holds one is left behind. */
function keep(from: string, to: string): void {
  for (const each of readdirSync(from, { withFileTypes: true, recursive: true })) {
    if (!each.isFile()) continue
    const path = join(each.parentPath, each.name)
    if (statSync(path).size > 20_000_000) continue
    const raw = readFileSync(path)
    if (raw.includes(0)) {
      if (SECRETS.some((secret) => raw.includes(secret))) continue
      mkdirSync(to, { recursive: true })
      cpSync(path, join(to, each.name))
      continue
    }
    mkdirSync(to, { recursive: true })
    writeFileSync(join(to, each.name), redact(raw.toString('utf8')))
  }
}

/** The engine's own sign-in, inside the sandbox. Answers the app's extra environment. */
function prepareHome(sandbox: Sandbox, fake: FakeModel | null): Record<string, string> {
  if (ENGINE === 'opencode') installCachedEngine(sandbox.userData)
  if (ENGINE === 'codex') {
    const home = join(sandbox.home, '.codex')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    if (fake) {
      writeFileSync(join(home, 'config.toml'), ['model_provider = "probe"', '[model_providers.probe]', 'name = "Dry"', `base_url = "http://127.0.0.1:${fake.port}/v1"`,
        'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0', ''].join('\n'))
    }
    // The CLI's own API-key sign-in, over stdin, into the sandbox's auth.json.
    execFileSync(binaryOf('codex'), ['login', '--with-api-key'], { input: fake ? 'sk-dry-run-not-a-key' : KEY, env: { PATH: process.env.PATH ?? '', HOME: sandbox.home, CODEX_HOME: home }, stdio: ['pipe', 'ignore', 'ignore'] })
  }
  if (ENGINE !== 'antigravity') return {}
  const dir = join(sandbox.root, 'agy')
  const server = binaryOf('antigravity')
  mkdirSync(join(sandbox.home, '.gemini', 'antigravity-acp'), { recursive: true })
  mkdirSync(dir)
  writeFileSync(join(sandbox.home, '.gemini', 'antigravity-acp', 'settings.json'), JSON.stringify({ auth: { type: 'gemini-api-key' } }))
  symlinkSync(join(dirname(server), 'localharness_external'), join(dir, 'localharness_external'))
  const cfg = {
    server, home: sandbox.home, envFile: ENV_FILE,
    ...(fake ? { gateway: { AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${fake.port}`, AGY_LLM_GATEWAY_API_KEY: 'dry', AGY_LLM_GATEWAY_MODELS: MODELS.antigravity } } : {})
  }
  writeFileSync(join(dir, 'agy_acp_server.par'), `#!${process.execPath}\nrequire(${JSON.stringify(join(repoRoot, 'e2e/fixtures/antigravityKeyServer.cjs'))}).run(${JSON.stringify(cfg)})\n`)
  chmodSync(join(dir, 'agy_acp_server.par'), 0o755)
  // The app asks `security` whether the Google login is there; the sandbox has none, and the key needs none.
  const bin = join(sandbox.root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'security'), 0o755)
  const path = `${bin}:${process.env.PATH ?? ''}`
  for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) appendFileSync(join(sandbox.home, rc), `export PATH=${JSON.stringify(path)}\n`)
  return { PATH: path }
}

/** Keys, runtime and the two agents. Never `skipOnboarding`: it pins OpenCode. */
async function arrange(page: Page, app: { electronApp: ElectronApplication }, sandbox: Sandbox, fake: FakeModel | null): Promise<{ id: string; name: string }> {
  await page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const set = (key: string, value: string): Promise<unknown> => page.evaluate(([k, v]) => window.api.settings.set(k as 'localAgentsDefaultEngine', v as 'opencode'), [key, value])
  await set('localAgentsDefaultEngine', ENGINE)
  if (ENGINE === 'claude') await set('localAgentsClaudePath', binaryOf('claude'))
  if (ENGINE === 'codex') await set('localAgentsCodexPath', binaryOf('codex'))
  if (ENGINE === 'antigravity') await set('localAgentsAntigravityPath', join(sandbox.root, 'agy', 'agy_acp_server.par'))
  if (ENGINE === 'claude' || ENGINE === 'opencode') {
    const name = ENGINE === 'claude' ? 'Lane Anthropic' : 'OpenRouter'
    const type = ENGINE === 'claude' ? 'anthropic' : 'openai_compatible'
    const id = await page.evaluate(async (input) => (await window.api.providers.upsert(input)).id,
      { type, name, apiKey: fake ? 'sk-dry-run-not-a-key' : KEY, enabled: true, ...(ENGINE === 'opencode' ? { defaultModelId: MODELS.opencode } : {}) })
    const url = fake ? `http://127.0.0.1:${fake.port}${ENGINE === 'opencode' ? '/v1' : ''}` : ENGINE === 'opencode' ? 'https://openrouter.ai/api/v1' : null
    if (url) await storeGatewayUrl(app.electronApp, sandbox, id, url)
    if (ENGINE === 'claude') {
      await set('claudeApiCredentialId', id)
      await set('claudeAuthMode', 'api_key')
    }
  }
  const dir = join(sandbox.home, 'agents-root')
  mkdirSync(dir)
  await app.electronApp.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog
  }, dir)
  const added = await page.evaluate(() => window.api.localAgents.rootAdd())
  if (added.cancelled) throw new Error('no agents root')
  const create = (name: string, description: string) => page.evaluate(async (input) => {
    const made = await window.api.localAgents.create(input)
    const done = await window.api.localAgents.markGuidedBuildDone(made.id)
    if (!done.ok) throw new Error(done.message)
    return done.value
  }, { rootId: added.root.id, name, description })
  await create('Research Desk', 'Looks up market and competitor facts.')
  const agent = await create('Ops Desk', 'Helps an operations lead with deployments, incidents and reports.')
  mkdirSync(join(agent.path, 'files'), { recursive: true })
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(agent.path, 'files', name), text)
  writeFileSync(join(agent.path, 'docs', 'WORKFLOW_PROMPT.md'), [
    '# Ops Desk', '', 'You help an operations lead at Northwind with deployments, incidents and reports.',
    'Their working documents are in `files/`. Read what a request needs before you act on it, and answer briefly.', ''
  ].join('\n'))
  const got = await page.evaluate((id) => window.api.localAgents.get(id), agent.id)
  if (!got.ok) throw new Error(got.message)
  const runtime = { engine: ENGINE, credential: ENGINE === 'opencode' ? 'OpenRouter' : null, modelId: MODELS[ENGINE], complexity: null }
  const saved = await page.evaluate((input) => window.api.localAgents.updateField(input as Parameters<typeof window.api.localAgents.updateField>[0]),
    { agentId: agent.id, update: { field: 'runtime', value: withRunsOn(runtime) }, expectedStamp: got.value.stamps['cinna-agent.json'] })
  if (!saved.ok) throw new Error(saved.message)
  // Automatic mode has Claude's own safety check judge each `cinna` call, in a request the fake model cannot answer.
  if (DRY && ENGINE === 'claude') await page.evaluate((id) => window.api.localAgents.setClaudeApproval(id, 'ask'), agent.id)
  return { id: agent.id, name: 'Ops Desk' }
}

/** `provider:upsert` drops a keyed credential's URL on purpose; see `live-credentials-lock.spec.ts`. */
async function storeGatewayUrl(electronApp: ElectronApplication, sandbox: Sandbox, id: string, baseUrl: string): Promise<void> {
  await electronApp.evaluate(({ app }, row) => {
    if (app.getPath('userData') !== row.userData) throw new Error('Not the isolated test profile')
    const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
    const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(`${row.userData}/cinna.db`, { fileMustExist: true })
    try { db.prepare('UPDATE llm_providers SET base_url = ? WHERE id = ?').run(row.baseUrl, row.id) } finally { db.close() }
  }, { userData: sandbox.userData, id, baseUrl })
}
