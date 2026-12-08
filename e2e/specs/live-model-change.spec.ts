import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TestInfo } from '@playwright/test'
import { test as base, expect, homeDir, type CinnaApp } from '../fixtures/app'
import { adoptFolder } from '../fixtures/dispatcher'
import { LIVE_REQUESTED } from '../fixtures/live'
import { CODEX_LIVE_MODEL, liveEngineFor } from '../fixtures/liveEngine'
import { noticePanelSettled } from '../fixtures/noticePanel'
import { beginRealLogin, endRealLogin } from '../fixtures/realLogin'

/**
 * @live — **changing an agent's engine or model while it runs, on real Claude
 * Code and real Codex** (`docs/agents/local_agents/engine.md`, "Changing an
 * agent's model while its own chat is answering"). The scripted counterpart is
 * `model-change-during-run.spec.ts`.
 *
 * One bare folder agent on the developer's own two logins (the real-`HOME`
 * exception, `realLogin.ts`; the Codex records are cleaned here, the fixture
 * cleans Claude's). A turn is held by `sh hold.sh <id>`, which waits for a
 * `go-<id>` file the test writes. Every change is made in the Runs with panel.
 *
 * Witnesses: a random codeword said only in a user message (the held turn
 * answers READY, the asking turn may use no tool and its message has no tool
 * part), and the model each engine's own session record names for that prompt
 * (`message.model` in Claude's JSONL, `turn_context.model` in Codex's
 * rollout). Each prompt ends in a `(ref …)` mark: a replayed transcript holds
 * the earlier prompts too, so a record belongs to the last mark in it.
 *
 * ## Running it, and cost
 *
 * `make e2e-one SPEC=e2e/specs/live-model-change.spec.ts GREP=S3` — S1+S2 is
 * two Claude and three Codex turns, S3 three Claude (two on Sonnet), S4 three
 * Codex, S5 one Claude and one Codex. Haiku and `gpt-5.6-luna` otherwise.
 */

const CLAUDE = liveEngineFor('claude', 'haiku')
const CODEX = liveEngineFor('codex', CODEX_LIVE_MODEL)
/** S4's target: the other small model in the pinned CLI's catalogue. */
const CODEX_OTHER_MODEL = 'gpt-6-luna'

const test = base.extend<{ codexRecords: { home: string | null } }>({
  // Automatic, so set up before `cinna` and torn down after the app closed.
  codexRecords: [async ({}, use) => {
    const run = beginRealLogin()
    const box: { home: string | null } = { home: null }
    await use(box)
    if (box.home !== null && CODEX.realLogin) endRealLogin(CODEX.realLogin, box.home, run)
  }, { auto: true }]
})

test.use({ realLogin: CLAUDE.realLogin })
test.beforeEach(() => {
  test.skip(!LIVE_REQUESTED, 'live specs run only through make e2e-live or make e2e-one SPEC=<live spec>')
  test.skip(CLAUDE.skipReason !== null, CLAUDE.skipReason ?? '')
  test.skip(CODEX.skipReason !== null, CODEX.skipReason ?? '')
})

const HEADING = 'Signal Desk'
const INSTRUCTIONS = `# ${HEADING}\n\nDo exactly what each message asks and reply as briefly as it asks. Never write anything from the conversation to a file.\n`
const HOLD = 'i=0\n: > "started-$1"\nwhile [ ! -f "go-$1" ] && [ $i -lt 100 ]; do sleep 1; i=$((i+1)); done\necho released\n'
const BACKGROUND = 'echo $$ > bg-pid\nsleep 60\necho finished > bg-finished\necho background-finished\n'
const RUNNING_COMPOSER = 'Send a follow-up · Esc Esc to stop'
const PROMPT_B = 'What is 12 times 12? Reply with only the number. Do not use any tools.'

const codeword = (): string => `${['velvet', 'cobalt', 'marble', 'saffron'][Math.floor(Math.random() * 4)]}-${Math.floor(1000 + Math.random() * 9000)}`
const holdPrompt = (word: string, id: string): string =>
  `Here is a codeword I will ask you for later in this conversation: ${word}. Do not write it to any file. Now run exactly this shell command in the foreground: sh hold.sh ${id} — it can take up to 100 seconds; wait until it prints "released", then reply with only READY. (ref ${id})`

const composer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
const runningComposer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: RUNNING_COMPOSER, exact: true })
const status = (cinna: CinnaApp) => cinna.page.getByRole('status', { name: 'Agent status' })
const runsWith = (cinna: CinnaApp) => cinna.page.getByRole('region', { name: 'Runs with' })
const waitingRow = (cinna: CinnaApp) => status(cinna).getByRole('listitem').filter({ hasText: 'This agent’s settings changed, so your message waits for' })
const lastRunRow = (cinna: CinnaApp) => status(cinna).getByRole('listitem').filter({ hasText: /The last run used/ })
const backgroundWorkRow = (cinna: CinnaApp) => status(cinna).getByRole('listitem').filter({ hasText: 'Sending stops this agent’s background work.' })

interface World { agentId: string; folder: string; shot: (name: string) => Promise<void>; info: TestInfo }

async function arrange(cinna: CinnaApp, records: { home: string | null }, info: TestInfo, start: typeof CLAUDE): Promise<World> {
  records.home = cinna.sandbox.home
  await cinna.skipOnboarding()
  await cinna.page.evaluate(async (path) => {
    await window.api.settings.set('autoChatTitles', false)
    await window.api.settings.set('localAgentsCodexPath', path)
  }, CODEX.realLogin!.binary)
  const folder = homeDir(cinna, 'signal-desk')
  for (const name of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(join(folder, name), INSTRUCTIONS)
  writeFileSync(join(folder, 'hold.sh'), HOLD)
  writeFileSync(join(folder, 'bg.sh'), BACKGROUND)
  const agentId = await adoptFolder(cinna, folder)
  const saved = await cinna.page.evaluate((input) => window.api.localAgents.setRuntime(input.agentId, input.runtime), { agentId, runtime: start.runtime! })
  expect(saved.ok, JSON.stringify(saved)).toBe(true)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  const handle = await cinna.electronApp.browserWindow(cinna.page)
  await handle.evaluate((win) => { const [, height] = win.getContentSize(); win.setContentSize(800, height) })
  return { agentId, folder, info, shot: async (name) => { await cinna.page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' }) } }
}

async function openAgent(cinna: CinnaApp): Promise<void> {
  await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
  await cinna.page.locator('.app-sidebar-wrap').getByRole('button', { name: HEADING, exact: true }).click()
  await expect(cinna.page.getByRole('heading', { level: 1, name: HEADING })).toBeVisible()
}

async function send(box: ReturnType<typeof composer>, text: string): Promise<void> {
  await box.fill(text)
  await box.press('Enter')
}

async function chats(cinna: CinnaApp, agentId: string) {
  return cinna.page.evaluate(async (id) => {
    const mine = (await window.api.chat.list()).filter((chat) => chat.agentId === id)
    return Promise.all(mine.map(async (chat) => {
      const full = await window.api.chat.get(chat.id)
      return {
        id: chat.id, title: chat.title, activeRunId: full?.activeRunId ?? null,
        messages: (full?.messages ?? []).map((m) => ({ role: m.role, content: m.content, tools: (m.parts ?? []).filter((part) => part.kind === 'tool').length }))
      }
    }))
  }, agentId)
}

type Chat = Awaited<ReturnType<typeof chats>>[number]

async function chatWith(cinna: CinnaApp, world: World, text: string): Promise<Chat> {
  const find = async () => (await chats(cinna, world.agentId)).find((chat) => chat.messages.some((m) => m.role === 'user' && m.content.includes(text)))
  await expect.poll(async () => (await find()) !== undefined, { timeout: 30_000 }).toBe(true)
  return (await find())!
}

/** The chat's reply to the message containing `text`, once its turn is over. */
async function replyTo(cinna: CinnaApp, world: World, text: string): Promise<{ content: string; tools: number }> {
  await expect.poll(async () => {
    const chat = await chatWith(cinna, world, text)
    return chat.activeRunId === null && chat.messages.at(-1)?.role !== 'user'
  }, { timeout: 3 * 60_000, intervals: [1000], message: `the turn for “${text}” ends` }).toBe(true)
  const { messages } = await chatWith(cinna, world, text)
  const after = messages.slice(messages.findIndex((m) => m.role === 'user' && m.content.includes(text)) + 1)
  const end = after.findIndex((m) => m.role === 'user')
  const mine = end === -1 ? after : after.slice(0, end)
  expect(mine.filter((m) => m.role === 'error'), JSON.stringify(mine)).toEqual([])
  return { content: mine.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n'), tools: mine.reduce((sum, m) => sum + m.tools, 0) }
}

/** The shell command runs (`file` is there), each permission ask answered Always allow. */
async function commandRuns(cinna: CinnaApp, world: World, file: string): Promise<void> {
  const always = cinna.page.getByRole('button', { name: 'Always allow', exact: true }).first()
  await expect.poll(async () => {
    if (existsSync(join(world.folder, file))) return true
    if (await always.isVisible()) await always.click({ timeout: 2000 }).catch(() => undefined)
    return false
  }, { timeout: 2 * 60_000, intervals: [500], message: `${file} appears` }).toBe(true)
}

const release = (world: World, id: string): void => writeFileSync(join(world.folder, `go-${id}`), '')

/** Runs with: the engine (when it changes), then the model; each save accepted, and the line names the running chat. */
async function change(cinna: CinnaApp, world: World, to: { engine?: 'claude' | 'codex'; model: string }, running: string | null, name: string): Promise<void> {
  await openAgent(cinna)
  await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const panel = runsWith(cinna)
  if (to.engine) {
    await panel.getByLabel('Runs on').selectOption(`engine:${to.engine}`)
    await expect(panel.getByLabel('Runs on')).toHaveValue(`engine:${to.engine}`)
    const advanced = panel.getByRole('checkbox', { name: 'Advanced' })
    await expect(advanced).toBeEnabled({ timeout: 30_000 })
    if (!(await advanced.isChecked())) await advanced.click()
  }
  const model = panel.getByLabel('Model', { exact: true })
  await expect(model.locator(`option[value="${to.model}"]`)).toHaveCount(1, { timeout: 60_000 })
  console.log(`${name}: offered ${(await model.locator('option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value))).join(', ')}`)
  await model.selectOption(to.model)
  await expect(model).toHaveValue(to.model)
  await expect(panel.getByRole('alert')).toHaveCount(0)
  if (running !== null) {
    const line = panel.getByText(/finishes on/).first()
    await expect(line).toBeVisible({ timeout: 15_000 })
    await expect(line).toHaveAttribute('title', new RegExp(`“${running.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}” finishes on`))
    console.log(`${name}: line “${await line.innerText()}” | title “${await line.getAttribute('title')}”`)
  }
  await world.shot(name)
}

interface RecordedTurn { engine: 'claude' | 'codex'; ref: string; model: string; prompt: string }

/** Every answered prompt in the engines' own records of this run's sessions: its last `(ref …)` and the model that answered. */
function recordedTurns(home: string): RecordedTurn[] {
  const turns: RecordedTurn[] = []
  const lastRef = (text: string): string | null => [...text.matchAll(/\(ref (\w+)\)/g)].at(-1)?.[1] ?? null
  const lines = (dir: string, accept: (path: string) => boolean): string[][] => !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(dir, name))
    .filter((path) => path.endsWith('.jsonl') && accept(path))
    .map((path) => readFileSync(path, 'utf8').split('\n'))
  const parse = (line: string): any => { try { return JSON.parse(line) } catch { return null } }
  const add = (turn: RecordedTurn): void => {
    if (!turns.some((known) => known.engine === turn.engine && known.ref === turn.ref && known.model === turn.model)) turns.push(turn)
  }
  const projects = join(homedir(), '.claude', 'projects')
  const prefix = home.replace(/[^a-zA-Z0-9]/g, '-')
  for (const name of readdirSync(projects).filter((each) => each.startsWith(prefix))) {
    for (const file of lines(join(projects, name), () => true)) {
      let ref: string | null = null
      let prompt = ''
      for (const record of file.map(parse)) {
        if (record?.type === 'user') { const text = JSON.stringify(record.message?.content ?? ''); const found = lastRef(text); if (found) { ref = found; prompt = text } }
        if (record?.type === 'assistant' && ref !== null && record.message?.model) add({ engine: 'claude', ref, model: record.message.model, prompt })
      }
    }
  }
  const recent = Date.now() - 60 * 60_000
  for (const file of lines(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions'), (path) => statSync(path).mtimeMs > recent)) {
    const records = file.map(parse)
    const cwd = String(records.find((record) => record?.type === 'session_meta')?.payload?.cwd ?? '')
    if (!cwd.startsWith(`${home}/`)) continue
    let model = ''
    let ref: string | null = null
    let prompt = ''
    for (const record of records) {
      if (record?.type === 'turn_context') model = String(record.payload?.model ?? '')
      if (record?.type !== 'response_item' || record.payload?.type !== 'message') continue
      if (record.payload.role === 'user') { const text = JSON.stringify(record.payload.content ?? ''); const found = lastRef(text); if (found) { ref = found; prompt = text } }
      if (record.payload.role === 'assistant' && ref !== null) add({ engine: 'codex', ref, model, prompt })
    }
  }
  return turns
}

/** The engine's own record: the prompt marked `ref` was answered by this engine and model, and by nothing else. */
function expectRanOn(cinna: CinnaApp, ref: string, engine: 'claude' | 'codex', model: RegExp): void {
  const mine = recordedTurns(cinna.sandbox.home).filter((turn) => turn.ref === ref)
  console.log(`${ref} ran on ${JSON.stringify(mine.map(({ prompt, ...rest }) => ({ ...rest, promptChars: prompt.length })))}`)
  expect(mine, `one recorded model for ${ref}`).toHaveLength(1)
  expect(mine[0].engine).toBe(engine)
  expect(mine[0].model).toMatch(model)
}

/** From the open chat A: ask for the codewords with no tools; the answer holds them all and the last-run row is gone. */
async function recall(cinna: CinnaApp, world: World, ref: string, words: string[]): Promise<void> {
  await send(composer(cinna), `Which codewords did I give you in this conversation? Reply with every one of them, exactly as written, and nothing else. Do not use any tools. (ref ${ref})`)
  await expect(cinna.page.getByText(/The last run used/)).toHaveCount(0)
  const reply = await replyTo(cinna, world, `(ref ${ref})`)
  console.log(`${ref} asked for ${words.join(' + ')}, answered: ${reply.content}`)
  for (const word of words) expect(reply.content).toContain(word)
  expect(reply.tools, 'the codeword came from the conversation, not a tool').toBe(0)
  await expect(composer(cinna)).toBeVisible()
  await expect(cinna.page.getByText(/The last run used/)).toHaveCount(0)
  await world.shot(`${ref}-recalled`)
}

/** Chat A is open and its held turn just ended: READY, and the row names both models. */
async function heldTurnEnds(cinna: CinnaApp, world: World, id: string): Promise<void> {
  release(world, id)
  expect((await replyTo(cinna, world, `(ref ${id})`)).content).toContain('READY')
  await expect(lastRunRow(cinna)).toHaveCount(1, { timeout: 15_000 })
  await noticePanelSettled(lastRunRow(cinna))
  console.log(`${id}: row “${await lastRunRow(cinna).getByRole('paragraph').innerText()}”`)
  await world.shot(`${id}-last-run-row`)
}

/** Chat B sent from the agent's page: it waits for A, with Open, which goes back to A. */
async function waitsForA(cinna: CinnaApp, world: World, ref: string, chatA: Chat): Promise<void> {
  await openAgent(cinna)
  await send(composer(cinna), `${PROMPT_B} (ref ${ref})`)
  await expect(waitingRow(cinna)).toHaveCount(1, { timeout: 15_000 })
  await noticePanelSettled(waitingRow(cinna))
  console.log(`${ref}: waiting “${await waitingRow(cinna).getByRole('paragraph').innerText()}”`)
  await world.shot(`${ref}-waiting-row`)
  const open = waitingRow(cinna).getByRole('button', { name: 'Open', exact: true })
  await expect(open).toHaveAttribute('title', `Open “${chatA.title}”`)
  expect((await chatWith(cinna, world, `(ref ${ref})`)).messages.filter((m) => m.role === 'assistant' && m.content !== '')).toEqual([])
  await open.click()
  await expect(runningComposer(cinna)).toBeVisible()
  await expect(cinna.page.getByText(/codeword I will ask you for later/).first()).toBeVisible()
}

async function dump(cinna: CinnaApp, world: World): Promise<void> {
  writeFileSync(world.info.outputPath('evidence.json'), JSON.stringify({ chats: await chats(cinna, world.agentId), turns: recordedTurns(cinna.sandbox.home) }, null, 2))
  writeFileSync(world.info.outputPath('main-process.log'), cinna.mainLog())
}

test('@live S1 S2 Claude → Codex → Claude while the chat runs: the second chat waits, and each engine knows what was said to the other', async ({ cinna, codexRecords }, info) => {
  test.setTimeout(15 * 60_000)
  const world = await arrange(cinna, codexRecords, info, CLAUDE)
  const [first, second] = [codeword(), codeword()]
  try {
    await test.step('S1: A runs on Claude; Codex is chosen; B waits for A, then answers on Codex', async () => {
      await openAgent(cinna)
      await send(composer(cinna), holdPrompt(first, 's1a'))
      await commandRuns(cinna, world, 'started-s1a')
      const chatA = await chatWith(cinna, world, '(ref s1a)')
      await change(cinna, world, { engine: 'codex', model: CODEX_LIVE_MODEL }, chatA.title, 's1-panel')
      await waitsForA(cinna, world, 's1b', chatA)
      await heldTurnEnds(cinna, world, 's1a')
      expect((await replyTo(cinna, world, '(ref s1b)')).content).toMatch(/\b144\b/)
      expectRanOn(cinna, 's1a', 'claude', /haiku/)
      expectRanOn(cinna, 's1b', 'codex', new RegExp(`^${CODEX_LIVE_MODEL}$`))
    })
    await test.step('S1: A’s next message runs on Codex, which knows the codeword', async () => {
      await recall(cinna, world, 's1c', [first])
      expectRanOn(cinna, 's1c', 'codex', new RegExp(`^${CODEX_LIVE_MODEL}$`))
    })
    await test.step('S2: a second codeword told to Codex, Claude chosen meanwhile; Claude knows both', async () => {
      await send(composer(cinna), holdPrompt(second, 's2a'))
      await commandRuns(cinna, world, 'started-s2a')
      const chatA = await chatWith(cinna, world, '(ref s2a)')
      await change(cinna, world, { engine: 'claude', model: 'haiku' }, chatA.title, 's2-panel')
      await runsWith(cinna).getByRole('button', { name: 'Open', exact: true }).click()
      await expect(runningComposer(cinna)).toBeVisible()
      await heldTurnEnds(cinna, world, 's2a')
      expectRanOn(cinna, 's2a', 'codex', new RegExp(`^${CODEX_LIVE_MODEL}$`))
      await recall(cinna, world, 's2b', [first, second])
      expectRanOn(cinna, 's2b', 'claude', /haiku/)
    })
  } finally { await dump(cinna, world) }
})

test('@live S3 Claude Haiku → Sonnet while the chat runs: the second chat does not wait, and the next turn is Sonnet’s', async ({ cinna, codexRecords }, info) => {
  test.setTimeout(10 * 60_000)
  const world = await arrange(cinna, codexRecords, info, CLAUDE)
  const word = codeword()
  try {
    await openAgent(cinna)
    await send(composer(cinna), holdPrompt(word, 's3a'))
    await commandRuns(cinna, world, 'started-s3a')
    const chatA = await chatWith(cinna, world, '(ref s3a)')
    await change(cinna, world, { model: 'sonnet' }, chatA.title, 's3-panel')
    await openAgent(cinna)
    await send(composer(cinna), `${PROMPT_B} (ref s3b)`)
    expect((await replyTo(cinna, world, '(ref s3b)')).content).toMatch(/\b144\b/)
    expect((await chatWith(cinna, world, '(ref s3a)')).activeRunId, 'B answered while A still runs').not.toBeNull()
    await expect(waitingRow(cinna)).toHaveCount(0)
    await world.shot('s3-b-answered')
    await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
    await cinna.page.locator('.app-sidebar-wrap').getByText(chatA.title, { exact: true }).last().click()
    await expect(runningComposer(cinna)).toBeVisible()
    await heldTurnEnds(cinna, world, 's3a')
    await recall(cinna, world, 's3c', [word])
    expectRanOn(cinna, 's3a', 'claude', /haiku/)
    expectRanOn(cinna, 's3b', 'claude', /sonnet/)
    expectRanOn(cinna, 's3c', 'claude', /sonnet/)
  } finally { await dump(cinna, world) }
})

test('@live S4 one Codex model → another while the chat runs: the second chat waits, and the next turn is the new model’s', async ({ cinna, codexRecords }, info) => {
  test.setTimeout(10 * 60_000)
  const world = await arrange(cinna, codexRecords, info, CODEX)
  const word = codeword()
  try {
    await openAgent(cinna)
    await send(composer(cinna), holdPrompt(word, 's4a'))
    await commandRuns(cinna, world, 'started-s4a')
    const chatA = await chatWith(cinna, world, '(ref s4a)')
    await change(cinna, world, { model: CODEX_OTHER_MODEL }, chatA.title, 's4-panel')
    await waitsForA(cinna, world, 's4b', chatA)
    await heldTurnEnds(cinna, world, 's4a')
    expect((await replyTo(cinna, world, '(ref s4b)')).content).toMatch(/\b144\b/)
    await recall(cinna, world, 's4c', [word])
    expectRanOn(cinna, 's4a', 'codex', new RegExp(`^${CODEX_LIVE_MODEL}$`))
    expectRanOn(cinna, 's4b', 'codex', new RegExp(`^${CODEX_OTHER_MODEL}$`))
    expectRanOn(cinna, 's4c', 'codex', new RegExp(`^${CODEX_OTHER_MODEL}$`))
  } finally { await dump(cinna, world) }
})

test('@live S5 Claude leaves a shell command running, Codex is chosen: the row warns that Send stops it, and the next message in the same chat does not hang', async ({ cinna, codexRecords }, info) => {
  test.setTimeout(10 * 60_000)
  const world = await arrange(cinna, codexRecords, info, CLAUDE)
  const word = codeword()
  const alive = (): boolean => {
    try { process.kill(Number(readFileSync(join(world.folder, 'bg-pid'), 'utf8')), 0); return true } catch { return false }
  }
  try {
    await openAgent(cinna)
    await send(composer(cinna), `Here is a codeword I will ask you for later in this conversation: ${word}. Do not write it to any file. Now start exactly this shell command with your Bash tool and run_in_background set to true: sh bg.sh — do not wait for it and do not check on it; reply with only STARTED. (ref s5a)`)
    await commandRuns(cinna, world, 'bg-pid')
    expect((await replyTo(cinna, world, '(ref s5a)')).content).toContain('STARTED')
    expect(alive(), 'the command outlives the turn').toBe(true)
    await world.shot('s5-background')
    const chatA = await chatWith(cinna, world, '(ref s5a)')
    await change(cinna, world, { engine: 'codex', model: CODEX_LIVE_MODEL }, null, 's5-panel')
    console.log(`S5 panel says: ${(await runsWith(cinna).innerText()).replace(/\s+/g, ' ')}`)
    await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
    await cinna.page.locator('.app-sidebar-wrap').getByText(chatA.title, { exact: true }).last().click()
    await expect(lastRunRow(cinna)).toHaveCount(1, { timeout: 15_000 })
    await noticePanelSettled(lastRunRow(cinna))
    // The engine changed and Claude's shell command still runs: the row warns that Send stops it.
    await expect(backgroundWorkRow(cinna)).toHaveCount(1, { timeout: 15_000 })
    await expect(backgroundWorkRow(cinna).getByRole('button', { name: 'Why the background work stops', exact: true })).toBeVisible()
    await noticePanelSettled(backgroundWorkRow(cinna))
    expect(alive(), 'the command still runs as the message is sent').toBe(true)
    await world.shot('s5-before-send')
    const sentAt = Date.now()
    await recall(cinna, world, 's5b', [word])
    await expect(backgroundWorkRow(cinna)).toHaveCount(0)
    console.log(`S5 answered ${Date.now() - sentAt} ms after Send; background command alive: ${alive()}, finished: ${existsSync(join(world.folder, 'bg-finished'))}`)
    expectRanOn(cinna, 's5b', 'codex', new RegExp(`^${CODEX_LIVE_MODEL}$`))
    await expect.poll(alive, { timeout: 90_000, message: 'the background command is over' }).toBe(false)
    console.log(`S5 background command over ${Date.now() - sentAt} ms after Send; finished: ${existsSync(join(world.folder, 'bg-finished'))}`)
    await world.shot('s5-after')
    console.log(`S5 messages: ${JSON.stringify((await chatWith(cinna, world, '(ref s5a)')).messages.map((m) => [m.role, m.content.slice(0, 200)]))}`)
  } finally { await dump(cinna, world) }
})
