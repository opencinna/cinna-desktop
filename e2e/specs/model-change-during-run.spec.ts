import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { stubLlmFetch } from '../fixtures/llmFetch'
import { scriptAcpEngine, type ScriptAcpEngine } from '../fixtures/scriptAcpEngine'
import { noticePanelSettled } from '../fixtures/noticePanel'
import { MANIFEST_FILE } from '../../src/shared/kit/manifest'

/**
 * Changing an agent's model while a chat of it is mid-turn: the Runs with
 * panel's reserved line, the waiting row of a second chat, and the "last run
 * used" row of the first once it ends.
 *
 * Arrangement: a folder agent on the scripted OpenCode engine (the real
 * launcher and ACP IPC; `scriptAcpEngine` holds each prompt open) behind an
 * OpenAI-type credential whose model list is the stubbed transport
 * (`stubLlmFetch`: two models, nothing leaves the machine). Chat A's turn is
 * started over IPC and held; everything after is the UI at 800px: the model
 * select, Open, Send, Stop, the (?) popover.
 *
 * A second group of tests covers the row "Sending stops this agent’s background
 * work.": chat A's turn ends leaving a background task (the fake reports it as
 * the AIR `async_task_spawned` frame, as the session-activity spec does; the
 * real OpenCode launcher does not advertise that capability and reports
 * background work as child sessions, a frame this fake cannot send, so the
 * hub's item is the same but its source differs).
 *
 * Not proved: other engines' wording (Codex, an engine switch), the token
 * count in the popover (no telemetry is seeded), a vault agent, and a restart
 * with a turn running. Dark theme is not shot.
 */

const AGENT = 'Ledger Watcher'
const CRED = 'OpenAI Work'
// Eighteen characters, the longest name the panel's line has to hold whole.
const OLD = { id: 'gpt-5.6-terra-mini', created: 1_720_000_000, name: 'GPT-5.6 Terra Mini' }
const NEW = { id: 'gpt-4.1-mini', created: 1_710_000_000, name: 'GPT-4.1 Mini' }
const CHAT_A = 'Granite shelf sorted by grain size'
const PROMPT_A = 'Sort the granite shelf by grain.'
const PROMPT_B = 'Weigh the granite offcuts.'
const PROMPT_A2 = 'Polish the granite edges.'
const RUNNING_COMPOSER = 'Send a follow-up · Esc Esc to stop'
const HELP = 'What the model change means'

const LINE = `Saved for the next run. “Granite she…” finishes on ${OLD.name}.`
const LINE_LATER = `“Granite she…” finishes on ${OLD.name}, then uses this.`
const WAITING = 'This agent’s settings changed, so your message waits for “Granite shelf sorted by gra…” to finish.'
const CHANGED = `The last run used ${OLD.name}. This agent now uses ${NEW.name}, so your next message will too.`
const STOPS = 'Sending stops this agent’s background work.'
const WHY = 'Why the background work stops'
const WHY_TEXT = 'This agent’s settings changed, so it restarts for your next message. Anything it still runs in the background, in any of its chats, stops then.'
const TASK = 'task-e2e-probe'
const TASK_NAME = 'Watch the granite scale'
const HINT = /^The new model has to re-read the whole conversation.*so your next message uses more of your plan or budget\.$/

const composer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
const runningComposer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: RUNNING_COMPOSER, exact: true })
const status = (cinna: CinnaApp) => cinna.page.getByRole('status', { name: 'Agent status' })
const stopsRow = (cinna: CinnaApp) => status(cinna).getByRole('listitem').filter({ hasText: STOPS })
const lastRunRow = (cinna: CinnaApp) => status(cinna).getByRole('listitem').filter({ hasText: /The last run used/ })
const runsWith = (cinna: CinnaApp) => cinna.page.getByRole('region', { name: 'Runs with' })

/** The text shows whole: neither cut at the line's end nor clamped. */
async function expectWhole(text: Locator): Promise<void> {
  const { over, under } = await text.evaluate((el) => ({ over: el.scrollWidth - el.clientWidth, under: el.scrollHeight - el.clientHeight }))
  expect({ over: Math.max(over, 0), under: Math.max(under, 0) }).toEqual({ over: 0, under: 0 })
}

async function activeChats(cinna: CinnaApp): Promise<string[]> {
  const result = await cinna.page.evaluate(() => window.api.agentSessions.active())
  return result.ok ? result.sessions.map((session) => session.chatId) : []
}

async function chatIdle(cinna: CinnaApp, chatId: string): Promise<void> {
  await expect.poll(async () => (await cinna.page.evaluate((id) => window.api.chat.get(id), chatId))?.activeRunId ?? null, { timeout: 30_000 }).toBeNull()
}

async function promptIndex(fake: ScriptAcpEngine, text: string): Promise<number> {
  await expect.poll(() => fake.calls.findIndex((call) => call.text.includes(text)), { timeout: 60_000, message: `a prompt with ${text}` }).toBeGreaterThan(-1)
  return fake.calls.findIndex((call) => call.text.includes(text))
}

async function setWidth(cinna: CinnaApp, width: number): Promise<void> {
  const handle = await cinna.electronApp.browserWindow(cinna.page)
  await handle.evaluate((win, target) => { const [, h] = win.getContentSize(); win.setContentSize(target, h) }, width)
  await expect.poll(() => cinna.page.evaluate(() => window.innerWidth)).toBe(width)
}

/** The agent on OLD, chat A (held) running; the app restarted so the agent is visible. */
async function arrange(cinna: CinnaApp, fake: ScriptAcpEngine): Promise<{ agentId: string; agentPath: string; chatA: string; callA: number }> {
  const catalogue = { openai: [OLD, NEW] }
  await stubLlmFetch(cinna, catalogue)
  await cinna.skipOnboarding()
  await fake.install(cinna)
  await cinna.page.evaluate(async (input) => {
    await window.api.settings.set('autoChatTitles', false)
    await window.api.providers.upsert({ type: 'openai', name: input.cred, apiKey: 'e2e-openai-key', enabled: true })
  }, { cred: CRED })
  const root = await addAgentRoot(cinna)
  const created = await createFolderAgent(cinna, root, AGENT, AGENT)
  const saved = await cinna.page.evaluate((input) => window.api.localAgents.updateField({
    agentId: input.agentId,
    update: { field: 'runtime', value: { engine: null, credential: input.cred, modelId: input.model, complexity: null, runsOn: { kind: 'credential', name: input.cred } } },
    expectedStamp: input.stamp
  }), { agentId: created.id, cred: CRED, model: OLD.id, stamp: created.stamps[MANIFEST_FILE]! })
  expect(saved.ok, saved.ok ? '' : saved.message).toBe(true)
  await cinna.relaunch()
  await stubLlmFetch(cinna, catalogue)
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  await setWidth(cinna, 800)

  const chatA = await cinna.page.evaluate(async (input) => {
    const chat = await window.api.chat.create()
    await window.api.chat.update(chat.id, { agentId: input.agentId, router: 'direct', title: input.title })
    await window.api.run.start({ chatId: chat.id, content: input.prompt })
    return chat.id
  }, { agentId: created.id, title: CHAT_A, prompt: PROMPT_A })
  const callA = await promptIndex(fake, PROMPT_A)
  await expect.poll(() => activeChats(cinna), { timeout: 15_000 }).toContain(chatA)
  return { agentId: created.id, agentPath: created.path, chatA, callA }
}

/** Agents → the agent's row: its page in chat mode. */
async function openAgent(cinna: CinnaApp): Promise<void> {
  await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
  await answerAgentsFolder(cinna)
  await cinna.page.locator('.app-sidebar-wrap').getByRole('button', { name: AGENT, exact: true }).click()
  await expect(cinna.page.getByRole('heading', { level: 1, name: AGENT })).toBeVisible()
}

async function openSettings(cinna: CinnaApp): Promise<void> {
  await openAgent(cinna)
  await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(runsWith(cinna)).toBeVisible()
}

async function openChatA(cinna: CinnaApp): Promise<void> {
  await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
  await cinna.page.getByText(CHAT_A, { exact: true }).first().click()
  await expect(cinna.page.getByRole('paragraph').filter({ hasText: PROMPT_A })).toBeVisible()
}

function manifestModel(agentPath: string): unknown {
  return JSON.parse(readFileSync(join(agentPath, MANIFEST_FILE), 'utf8')).runtime
}

/** Chat B's first message from the agent's new-chat composer. */
async function sendB(cinna: CinnaApp): Promise<void> {
  await openAgent(cinna)
  await composer(cinna).fill(PROMPT_B)
  await expect(cinna.page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await composer(cinna).press('Enter')
  await expect(status(cinna).getByText(WAITING, { exact: true })).toBeVisible({ timeout: 15_000 })
}

async function changeModel(cinna: CinnaApp): Promise<void> {
  await openSettings(cinna)
  const model = runsWith(cinna).getByLabel('Model')
  await expect(model).toBeEnabled()
  await expect(model).toHaveValue(OLD.id)
  await model.selectOption(NEW.id)
}

test('changing the model mid-run: the panel line, the waiting row of a second chat, and the “last run used” row once the first ends', async ({ cinna }, testInfo) => {
  test.setTimeout(240_000)
  const fake = await scriptAcpEngine()
  try {
    const { agentId, agentPath, chatA, callA } = await arrange(cinna, fake)
    const shot = (name: string) => cinna.page.screenshot({ path: testInfo.outputPath(`${name}.png`), animations: 'disabled' })

    await test.step('the model saves with no refusal; the reserved line names chat A and the old model; nothing moves', async () => {
      await openSettings(cinna)
      const panel = runsWith(cinna)
      const picker = panel.getByLabel('Model')
      await expect(picker).toBeEnabled()
      await expect(picker).toHaveValue(OLD.id)
      const before = { runs: await panel.getByLabel('Runs on').boundingBox(), model: await picker.boundingBox(), panel: await panel.boundingBox() }
      await picker.selectOption(NEW.id)
      await expect(panel.getByText(LINE, { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(panel.getByText(LINE, { exact: true })).toHaveAttribute('title', `Saved for the next run. “${CHAT_A}” finishes on ${OLD.name}.`)
      await expectWhole(panel.getByText(LINE, { exact: true }))
      await expect(panel.getByRole('button', { name: 'Open', exact: true })).toBeVisible()
      await expect(panel.getByRole('alert')).toHaveCount(0)
      await expect(picker).toHaveValue(NEW.id)
      expect(manifestModel(agentPath)).toMatchObject({ credential: CRED, model: NEW.id })
      expect({ runs: await panel.getByLabel('Runs on').boundingBox(), model: await picker.boundingBox(), panel: await panel.boundingBox() }).toEqual(before)
      await shot('panel-line')
    })

    await test.step('leaving the page and coming back: the line is still there, and Open goes to chat A', async () => {
      await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
      await openSettings(cinna)
      await expect(runsWith(cinna).getByText(LINE_LATER, { exact: true })).toBeVisible({ timeout: 15_000 })
      await expectWhole(runsWith(cinna).getByText(LINE_LATER, { exact: true }))
      await runsWith(cinna).getByRole('button', { name: 'Open', exact: true }).click()
      await expect(cinna.page.getByRole('paragraph').filter({ hasText: PROMPT_A })).toBeVisible()
      await expect(runningComposer(cinna)).toBeVisible()
    })

    let callB = -1
    let boxBefore: { x: number; y: number; width: number; height: number } | null = null
    await test.step('a new chat B with the same agent waits for A, with Open to A', async () => {
      await sendB(cinna)
      const row = status(cinna).getByRole('listitem').filter({ hasText: WAITING })
      await expect(row.getByRole('button', { name: 'Open', exact: true })).toHaveAttribute('title', `Open “${CHAT_A}”`)
      await noticePanelSettled(row)
      await expectWhole(row.getByRole('paragraph'))
      await shot('waiting-row')
      expect(fake.calls.some((call) => call.text.includes(PROMPT_B))).toBe(false)
      await row.getByRole('button', { name: 'Open', exact: true }).click()
      await expect(cinna.page.getByRole('paragraph').filter({ hasText: PROMPT_A })).toBeVisible()
      await expect(runningComposer(cinna)).toBeVisible()
    })

    await test.step('A ends: B stops waiting and answers', async () => {
      boxBefore = await runningComposer(cinna).boundingBox()
      fake.calls[callA].release('Shelf sorted.')
      await chatIdle(cinna, chatA)
      // Still looking at A: its row comes live, and the composer box stays where it was.
      const live = status(cinna).getByRole('listitem').filter({ hasText: CHANGED })
      await expect(live).toHaveCount(1, { timeout: 15_000 })
      await noticePanelSettled(live)
      expect(boxBefore).not.toBeNull()
      expect(await composer(cinna).boundingBox()).toEqual(boxBefore)
      callB = await promptIndex(fake, PROMPT_B)
      fake.calls[callB].release('Offcuts weighed.')
      await expect(cinna.page.getByText(WAITING)).toHaveCount(0)
    })

    await test.step('in B: no model-change row, the answer shown', async () => {
      await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
      await cinna.page.getByText(PROMPT_B).first().click()
      await expect(cinna.page.getByText('Offcuts weighed.', { exact: true })).toBeVisible({ timeout: 30_000 })
      await expect(cinna.page.getByText(/The last run used/)).toHaveCount(0)
    })

    await test.step('in A: the row with only a (?), Send enabled, the composer does not move', async () => {
      await openChatA(cinna)
      await expect(cinna.page.getByText('Shelf sorted.', { exact: true })).toBeVisible()
      await expect(composer(cinna)).toBeVisible()
      const row = status(cinna).getByRole('listitem').filter({ hasText: CHANGED })
      await expect(row).toHaveCount(1, { timeout: 15_000 })
      await expect(row.getByRole('paragraph')).toHaveText(CHANGED)
      await expect(row.getByRole('button')).toHaveCount(1)
      await expect(row.getByRole('button', { name: HELP, exact: true })).toBeVisible()
      await noticePanelSettled(row)
      await composer(cinna).fill(PROMPT_A2)
      await expect(cinna.page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
      await shot('model-change-row')
    })

    await test.step('the (?) opens on hover and on keyboard focus', async () => {
      const help = status(cinna).getByRole('button', { name: HELP, exact: true })
      const popover = cinna.page.locator('body > div[aria-label="' + HELP + '"]')
      await expect(popover).toHaveCount(0)
      await help.hover()
      await expect(popover).toBeVisible()
      await expect(popover).toHaveText(HINT)
      await shot('tooltip-hover')
      await cinna.page.mouse.move(2, 2)
      await expect(popover).toHaveCount(0)
      await help.focus()
      await expect(popover).toBeVisible()
      await expect(popover).toHaveText(HINT)
      await cinna.page.keyboard.press('Tab')
      await cinna.page.mouse.move(2, 2)
      await expect(popover).toHaveCount(0)
    })

    await test.step('focused while the panel still rises, the (?) popover ends up right above it', async () => {
      await cinna.page.getByText(PROMPT_B).first().click()
      await expect(cinna.page.getByText('Offcuts weighed.', { exact: true })).toBeVisible()
      const help = status(cinna).getByRole('button', { name: HELP, exact: true })
      await expect(help).toHaveCount(0)
      await cinna.page.getByText(CHAT_A, { exact: true }).first().click()
      await help.focus()
      await noticePanelSettled(status(cinna).getByRole('listitem').filter({ hasText: CHANGED }))
      const popover = cinna.page.locator('body > div[aria-label="' + HELP + '"]')
      await expect.poll(async () => {
        const [tip, button] = [await popover.boundingBox(), await help.boundingBox()]
        return tip && button ? Math.round(button.y - tip.y - tip.height) : null
      }).toBe(8)
      await composer(cinna).focus()
      await cinna.page.mouse.move(2, 2)
      await expect(popover).toHaveCount(0)
    })

    await test.step('Send in A: the row goes at once and stays gone after the answer', async () => {
      await composer(cinna).press('Enter')
      await expect(cinna.page.getByText(/The last run used/)).toHaveCount(0)
      const callA2 = await promptIndex(fake, PROMPT_A2)
      fake.calls[callA2].release('Edges polished.')
      await expect(cinna.page.getByText('Edges polished.', { exact: true })).toBeVisible({ timeout: 30_000 })
      await chatIdle(cinna, chatA)
      await expect(cinna.page.getByText(/The last run used/)).toHaveCount(0)
      expect(await cinna.page.evaluate((id) => window.api.localAgents.get(id), agentId)).toBeTruthy()
    })
    expect(fake.unexpected).toEqual([])
  } finally { await fake.close() }
})

test('Stop in B while it waits ends B’s turn and leaves A running', async ({ cinna }) => {
  test.setTimeout(240_000)
  const fake = await scriptAcpEngine()
  try {
    const { chatA, callA } = await arrange(cinna, fake)
    await changeModel(cinna)
    await expect(runsWith(cinna).getByText(LINE, { exact: true })).toBeVisible({ timeout: 15_000 })
    await sendB(cinna)
    await cinna.page.getByRole('button', { name: 'Stop', exact: true }).click()
    await expect(cinna.page.getByText(WAITING)).toHaveCount(0, { timeout: 15_000 })
    await expect(cinna.page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
    await expect.poll(() => activeChats(cinna)).toEqual([chatA])
    expect(fake.calls[callA].closed || fake.calls[callA].released).toBe(false)
    expect(fake.calls.some((call) => call.text.includes(PROMPT_B))).toBe(false)
    fake.calls[callA].release('Shelf sorted.')
    await chatIdle(cinna, chatA)
  } finally { await fake.close() }
})

async function setTheme(cinna: CinnaApp, theme: 'light' | 'dark'): Promise<void> {
  await cinna.page.evaluate((value) => {
    localStorage.setItem('cinna-theme', value)
    window.dispatchEvent(new StorageEvent('storage', { key: 'cinna-theme' }))
  }, theme)
  await expect(cinna.page.locator('html')).toHaveAttribute('data-theme', theme)
}

/** Chat A's turn ends and a background task it started keeps running; resolves once the hub shows it. */
async function endTurnLeavingWork(cinna: CinnaApp, fake: ScriptAcpEngine, callA: number, chatA: string): Promise<void> {
  fake.calls[callA].release({
    after: true,
    text: 'Shelf sorted.',
    updates: [{ sessionUpdate: 'async_task_spawned', asyncTaskId: TASK, name: TASK_NAME, description: TASK_NAME, canStop: true }]
  })
  await chatIdle(cinna, chatA)
  await expect.poll(() => fake.afters.length).toBe(1)
  await expect.poll(() => activity(cinna, chatA), { timeout: 15_000 }).toEqual([{ kind: 'background', state: 'running' }])
}

async function activity(cinna: CinnaApp, chatId: string): Promise<{ kind: string; state: string }[]> {
  const result = await cinna.page.evaluate((id) => window.api.sessionActivity.get(id), chatId)
  return result.ok ? result.snapshot.items.map((item) => ({ kind: item.kind, state: item.state })) : []
}

async function stopsBackgroundWork(cinna: CinnaApp, agentId: string, chatId: string | null): Promise<boolean> {
  const result = await cinna.page.evaluate((input) => window.api.agentSessions.backgroundWork(input.agentId, input.chatId), { agentId, chatId })
  return result.ok && result.stops
}

async function setModel(cinna: CinnaApp, id: string): Promise<void> {
  await openSettings(cinna)
  const model = runsWith(cinna).getByLabel('Model')
  await expect(model).toBeEnabled()
  await model.selectOption(id)
  await expect(model).toHaveValue(id)
}

test('the background-work row: shown beside the last-run row once the model moved, follows the model back and forth, and Send in another chat goes at once and ends the work', async ({ cinna }, testInfo) => {
  test.setTimeout(300_000)
  const fake = await scriptAcpEngine()
  try {
    const { agentId, chatA, callA } = await arrange(cinna, fake)
    const shot = async (name: string) => {
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(cinna, theme)
        await cinna.page.screenshot({ path: testInfo.outputPath(`${name}-${theme}.png`), animations: 'disabled' })
      }
      await setTheme(cinna, 'light')
    }
    await endTurnLeavingWork(cinna, fake, callA, chatA)

    await test.step('before any change: no row, and main says Send stops nothing', async () => {
      expect(await stopsBackgroundWork(cinna, agentId, chatA)).toBe(false)
      expect(await stopsBackgroundWork(cinna, agentId, null)).toBe(false)
      await openChatA(cinna)
      await expect(cinna.page.getByText('Shelf sorted.', { exact: true })).toBeVisible()
      await expect(composer(cinna)).toBeVisible()
      await expect(stopsRow(cinna)).toHaveCount(0)
      await expect(lastRunRow(cinna)).toHaveCount(0)
    })

    await test.step('the model changes: chat A shows both rows, whole, and the (?) says why', async () => {
      await setModel(cinna, NEW.id)
      await expect.poll(() => stopsBackgroundWork(cinna, agentId, chatA)).toBe(true)
      await openChatA(cinna)
      const row = stopsRow(cinna)
      await expect(row).toHaveCount(1, { timeout: 15_000 })
      await expect(lastRunRow(cinna)).toHaveCount(1, { timeout: 15_000 })
      await expect(row.getByRole('paragraph')).toHaveText(STOPS)
      await expect(row.getByRole('button')).toHaveCount(1)
      await expect(row.getByRole('button', { name: WHY, exact: true })).toBeVisible()
      await noticePanelSettled(row)
      await expectWhole(row.getByRole('paragraph'))
      await expectWhole(lastRunRow(cinna).getByRole('paragraph'))
      await expect(cinna.page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
      await composer(cinna).fill(PROMPT_A2)
      await expect(cinna.page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
      await shot('chat-a-both-rows')
      await composer(cinna).fill('')
      const help = row.getByRole('button', { name: WHY, exact: true })
      const popover = cinna.page.locator('body > div[aria-label="' + WHY + '"]')
      await help.hover()
      await expect(popover).toBeVisible()
      await expect(popover).toHaveText(WHY_TEXT)
      await shot('why-popover')
      await cinna.page.mouse.move(2, 2)
      await expect(popover).toHaveCount(0)
    })

    await test.step('the model back: the row is gone; changed again: it is back', async () => {
      await setModel(cinna, OLD.id)
      await expect.poll(() => stopsBackgroundWork(cinna, agentId, chatA)).toBe(false)
      await openChatA(cinna)
      await expect(composer(cinna)).toBeVisible()
      await expect(stopsRow(cinna)).toHaveCount(0)
      await setModel(cinna, NEW.id)
      await expect.poll(() => stopsBackgroundWork(cinna, agentId, chatA)).toBe(true)
      await openChatA(cinna)
      await expect(stopsRow(cinna)).toHaveCount(1, { timeout: 15_000 })
    })

    await test.step('the new-chat screen of the agent shows it too', async () => {
      await openAgent(cinna)
      await expect(composer(cinna)).toBeVisible()
      await expect(stopsRow(cinna)).toHaveCount(1, { timeout: 15_000 })
      await expect(stopsRow(cinna).getByRole('button', { name: WHY, exact: true })).toBeVisible()
      await noticePanelSettled(stopsRow(cinna))
      await expectWhole(stopsRow(cinna).getByRole('paragraph'))
      await shot('new-chat-row')
    })

    await test.step('Send there goes out at once, replaces the process, the work is lost and the row stays gone', async () => {
      await composer(cinna).fill(PROMPT_B)
      await expect(cinna.page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
      await composer(cinna).press('Enter')
      const callB = await promptIndex(fake, PROMPT_B)
      await expect(cinna.page.getByText(WAITING)).toHaveCount(0)
      expect(fake.calls[callB].pid).not.toBe(fake.calls[callA].pid)
      await expect.poll(() => activity(cinna, chatA), { timeout: 15_000 }).toEqual([{ kind: 'background', state: 'lost' }])
      fake.calls[callB].release('Offcuts weighed.')
      await expect(cinna.page.getByText('Offcuts weighed.', { exact: true })).toBeVisible({ timeout: 30_000 })
      await expect(stopsRow(cinna)).toHaveCount(0)
      expect(await stopsBackgroundWork(cinna, agentId, chatA)).toBe(false)
      await openChatA(cinna)
      await expect(composer(cinna)).toBeVisible()
      await expect(stopsRow(cinna)).toHaveCount(0)
      await openAgent(cinna)
      await expect(composer(cinna)).toBeVisible()
      await expect(stopsRow(cinna)).toHaveCount(0)
    })
    expect(fake.unexpected).toEqual([])
  } finally { await fake.close() }
})

test('the background-work row goes by itself when the work ends, with no message sent', async ({ cinna }) => {
  test.setTimeout(240_000)
  const fake = await scriptAcpEngine()
  try {
    const { agentId, chatA, callA } = await arrange(cinna, fake)
    await endTurnLeavingWork(cinna, fake, callA, chatA)
    await setModel(cinna, NEW.id)
    await openChatA(cinna)
    await expect(stopsRow(cinna)).toHaveCount(1, { timeout: 15_000 })
    await noticePanelSettled(stopsRow(cinna))
    fake.afters[0].release({ updates: [{ sessionUpdate: 'async_task_state_update', asyncTaskId: TASK, state: 'completed' }] })
    await expect.poll(() => activity(cinna, chatA), { timeout: 15_000 }).toEqual([{ kind: 'background', state: 'completed' }])
    await expect(stopsRow(cinna)).toHaveCount(0, { timeout: 15_000 })
    // The model-change row is still there: only the warning went.
    await expect(lastRunRow(cinna)).toHaveCount(1)
    expect(await stopsBackgroundWork(cinna, agentId, chatA)).toBe(false)
    expect(fake.calls).toHaveLength(1)
    expect(fake.unexpected).toEqual([])
  } finally { await fake.close() }
})
