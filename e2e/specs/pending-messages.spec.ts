import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test, expect, homeDir, type CinnaApp } from '../fixtures/app'
import { customAcpCommand, type CustomAcpCommand } from '../fixtures/customAcpCommand'
import { repoRoot } from '../playwright.config'
import type { FakeAcpHandlerScript, FakeAcpScript } from '../../src/main/agents/drivers/acp/testSupport/fakeAcp'

/**
 * Messages sent while an agent turn is still running: steered into it, or
 * queued behind it.
 *
 * ## What is real
 *
 * The agent is a command-line ACP agent (no folder, no credential) whose
 * command is the scriptable fake `fakeAcpAgent.mjs`, added through the real
 * `custom-agent:test` / `custom-agent:save` handlers. Everything from the
 * composer to `_session/steering` and `session/prompt` on the fake's stdin is
 * the product: `run:start` → `runQueueService.submit`, the ACP driver's
 * steering window, `run:queue-changed`, `useRunQueue`, `QueuedMessages` and
 * `ChatInput`. The fake's JSONL log is the wire witness.
 *
 * ## How a turn is held open
 *
 * - Steering: the fake advertises `initialize._meta.steering.supported` and its
 *   prompt blocks on `awaitSteer`, so the follow-up is the only thing that lets
 *   the turn continue. A short scripted `delay` after the second chunk keeps the
 *   turn live while the live order is asserted.
 * - Queue and drain: no steering advertisement; the turn parks on a permission
 *   ask, and **Allow once** is what completes it. The drained turn runs the
 *   same script, so it asks again.
 * - Stop / edit / composer: no steering; the prompt blocks on `awaitCancel`.
 *   Every prompt does, so a turn drained by **Send now** (test 12) runs until
 *   it is stopped too.
 * - Send now (tests 7, 10, 11): the fake's prompt `sequence` — the first prompt
 *   blocks on `awaitCancel`, the next (the drained turn) answers at once. In
 *   test 11 the stopped prompt answers its cancel only after 2 s
 *   (`delayMs`, under the driver's 3 s cancel grace, so the process is not
 *   retired): the window in which the [x] lands before the turn's ending
 *   reaches the queue, which the test checks rather than assumes.
 *
 * ## Send now (tests 7–12)
 *
 * The queued bubble's `Stop and send now` chip (`QueuedMessages.tsx`) →
 * `run:queue-send-now` → `runQueueService.sendNow`. Witnesses: one
 * `session/cancel` on the wire, then a second `session/prompt` carrying the
 * queued text (merged from the head of the queue with `\n\n`), the saved user
 * rows, main's `run.queueList`, and the composer — which a held queue would
 * have refilled and a send now must leave empty. Screenshots of the badge at
 * rest and with the pointer on the chip are written by test 8 to
 * `e2e/test-results/pending-messages/send-now-badge-{rest,hover}.png`.
 *
 * ## What it does not cover
 *
 * Files on a queued message (test 6) are checked here only as far as the
 * engine's wire: `live-attachments.spec.ts` has a real agent read them.
 *
 * A real Claude Code or Codex steer, a steer that lands late (`saved`), a
 * refused drain, a message addressed to a different agent in a human-routed
 * chat, and the too-late edit notice. For Send now: a stopped turn that fails
 * or runs out of budget on its way out (it still holds), a turn that ends on
 * its own before the stop reaches it, and a send now while a hand-over is in
 * flight — `runQueueService.test.ts` covers those; a real engine stopped by
 * Send now is `live-queue-send-now.spec.ts`.
 */

const AGENT = 'Release Notes Fake'
const PROMPT = 'Draft the release notes for 0.4.3.'
const FOLLOW_UP = 'Mention the Linux artifacts too.'
const EDITED = 'Mention the Linux and macOS artifacts.'
const SECOND = 'Add the Windows installer note.'
const THIRD = 'Credit the packaging volunteers.'
const BEFORE = 'Reading the changelog: ash-3301.'
const AFTER = 'Linux artifacts added: elm-7719.'

const chunk = (text: string) => ({
  kind: 'update' as const,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
})

const identity = { agentInfo: { name: AGENT, version: '1.0.0-e2e' } }

/**
 * Advertises steering; the turn cannot continue until a steer arrives.
 *
 * The `delay` after `awaitSteer` is load-bearing: the fake releases the wait
 * before its `injected` answer is written, and the driver splits the turn at
 * the answer. With no delay the second chunk reaches the app first and merges
 * into the part before the message (the driver's own contract test waits 150ms
 * for the same reason).
 */
const STEERS: FakeAcpScript = {
  initialize: { response: { ...identity, _meta: { steering: { supported: true } } } },
  prompt: {
    emit: [chunk(BEFORE), { kind: 'awaitSteer', after: 0 }, { kind: 'delay', ms: 300 }, chunk(AFTER), { kind: 'delay', ms: 4_000 }]
  }
}

/** No steering; the turn parks on a permission ask until the user answers. */
const PARKS_ON_PERMISSION: FakeAcpScript = {
  initialize: { response: identity },
  prompt: { emit: [chunk(BEFORE), { kind: 'permission' }, chunk(AFTER)] }
}

/** No steering; the turn runs until it is stopped. */
const RUNS_UNTIL_STOPPED: FakeAcpScript = {
  initialize: { response: identity },
  prompt: { emit: [chunk(BEFORE), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } }
}

/** The first prompt of a `sequence`: runs until it is stopped. */
const HOLDS_UNTIL_STOPPED: FakeAcpHandlerScript = {
  emit: [chunk(BEFORE), { kind: 'awaitCancel' }],
  response: { stopReason: 'cancelled' }
}

/** No steering; the first turn runs until stopped, the next one (the drained turn) answers at once. */
const STOPPED_THEN_ANSWERS: FakeAcpScript = {
  initialize: { response: identity },
  prompt: { sequence: [HOLDS_UNTIL_STOPPED, { emit: [chunk(AFTER)] }] }
}

/** Steering advertised; the first turn parks on a question, the next one answers at once. */
const ASKS_THEN_ANSWERS: FakeAcpScript = {
  initialize: { response: { ...identity, _meta: { steering: { supported: true } } } },
  prompt: {
    sequence: [{
      emit: [chunk(BEFORE), {
        kind: 'elicitation',
        params: {
          message: 'Which platform comes first?',
          requestedSchema: {
            type: 'object',
            properties: { question_0: { type: 'string', title: 'Platform', oneOf: [{ const: 'macOS', title: 'macOS' }, { const: 'Windows', title: 'Windows' }] } }
          }
        }
      }, { kind: 'awaitCancel' }],
      response: { stopReason: 'cancelled' }
    }, { emit: [chunk(AFTER)] }]
  }
}

/**
 * As {@link STOPPED_THEN_ANSWERS}, but the stopped prompt answers its cancel
 * 2 s late — inside the driver's 3 s grace (`ACP_CANCEL_GRACE_MS`), so the
 * turn ends `canceled` and the process stays.
 */
const STOPS_SLOWLY_THEN_ANSWERS: FakeAcpScript = {
  initialize: { response: identity },
  prompt: { sequence: [{ ...HOLDS_UNTIL_STOPPED, delayMs: 2_000 }, { emit: [chunk(AFTER)] }] }
}

/** Where test 8 writes the badge screenshots; outside any one test's output folder. */
const SHOTS = join(repoRoot, 'e2e', 'test-results', 'pending-messages')

const IDLE_PLACEHOLDER = 'Type a message...'
const RUNNING_PLACEHOLDER = 'Send a follow-up · Esc Esc to stop'

/**
 * The composer by role, not by placeholder: for ~260ms after a chat switch the
 * chat curtain (`ChatTransition`) keeps an inert, aria-hidden clone of the
 * previous view — its textarea and placeholder included — which a placeholder
 * query also matches and a role query does not.
 */
const composer = (cinna: CinnaApp, placeholder: string) =>
  cinna.page.getByRole('combobox', { name: placeholder, exact: true })
const stopButton = (cinna: CinnaApp) => cinna.page.getByRole('button', { name: 'Stop', exact: true })
const sendButton = (cinna: CinnaApp) => cinna.page.getByRole('button', { name: 'Send', exact: true })
const queuedRows = (cinna: CinnaApp) => cinna.page.locator('[data-queued-message]')
const sendNowChip = (row: ReturnType<typeof queuedRows>) => row.getByRole('button', { name: 'Stop and send now', exact: true })
const cancelChip = (row: ReturnType<typeof queuedRows>) => row.getByRole('button', { name: 'Cancel queued message', exact: true })
const text = (value: string) => [{ type: 'text', text: value }]
const prompts = (peer: CustomAcpCommand) => peer.received('session/prompt').map((entry) => entry.params?.prompt)
const queueOf = (cinna: CinnaApp, chatId: string) => cinna.page.evaluate((id) => window.api.run.queueList(id), chatId)

/** The command-line agent, added through the real test-then-save handlers, then a restart. */
async function arrange(cinna: CinnaApp, script: FakeAcpScript): Promise<CustomAcpCommand> {
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const peer = customAcpCommand(cinna, script)
  const saved = await cinna.page.evaluate(async ({ config, name }) => {
    const probe = await window.api.customAgents.test({ config })
    return window.api.customAgents.save({ name, config, testToken: probe.token })
  }, { config: peer.config, name: AGENT })
  expect(saved.id).toBeTruthy()
  // Agents saved over IPC are invisible to the sidebar's query until a restart.
  await cinna.relaunch()
  await cinna.skipOnboarding()
  return peer
}

/** Agents → the agent's row → its composer; send the first message and wait for the turn to run. */
async function startTurn(cinna: CinnaApp, peer: CustomAcpCommand): Promise<string> {
  await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
  await cinna.page.getByRole('button', { name: AGENT, exact: true }).click()
  const input = composer(cinna, IDLE_PLACEHOLDER)
  await input.fill(PROMPT)
  await input.press('Enter')
  await expect(cinna.page.getByText(BEFORE, { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(stopButton(cinna)).toBeVisible()
  expect(peer.received('session/prompt').map((entry) => entry.params?.prompt)).toEqual([[{ type: 'text', text: PROMPT }]])
  const [chat] = await cinna.page.evaluate(() => window.api.chat.list())
  return chat.id
}

async function sendFollowUp(cinna: CinnaApp, text: string): Promise<void> {
  const input = composer(cinna, RUNNING_PLACEHOLDER)
  await input.fill(text)
  await input.press('Enter')
  await expect(input).toHaveValue('')
}

async function savedRows(cinna: CinnaApp, chatId: string): Promise<{ role: string; content: string }[]> {
  return cinna.page.evaluate(async (id) => {
    const detail = await window.api.chat.get(id)
    return (detail?.messages ?? []).map((message) => ({ role: message.role, content: message.content }))
  }, chatId)
}

/** How the chat's last turn ended, as the sidebar reads it (`chat.list`'s `lastRunResult`). */
async function lastRunStatus(cinna: CinnaApp, chatId: string): Promise<string | null> {
  return cinna.page.evaluate(async (id) => (await window.api.chat.list()).find((chat) => chat.id === id)?.lastRunResult?.status ?? null, chatId)
}

async function userRows(cinna: CinnaApp, chatId: string): Promise<string[]> {
  return (await savedRows(cinna, chatId)).filter((r) => r.role === 'user').map((r) => r.content)
}

/** The transcript's paragraphs that are one of this spec's strings, in document order. */
async function transcriptOrder(cinna: CinnaApp): Promise<string[]> {
  const known = [PROMPT, BEFORE, FOLLOW_UP, AFTER]
  const texts = await cinna.page.getByRole('paragraph').allTextContents()
  return texts.map((text) => text.trim()).filter((text) => known.includes(text))
}

test('1 a follow-up is steered into the running turn and saved between its output', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, STEERS)
  const chatId = await startTurn(cinna, peer)

  await test.step('the follow-up lands between the output before and after it, while the turn runs', async () => {
    await sendFollowUp(cinna, FOLLOW_UP)
    await expect.poll(() => peer.received('_session/steering').map((entry) => entry.params?.prompt))
      .toEqual([[{ type: 'text', text: FOLLOW_UP }]])
    await expect.poll(() => transcriptOrder(cinna)).toEqual([PROMPT, BEFORE, FOLLOW_UP, AFTER])
    await expect(stopButton(cinna)).toBeVisible()
    await expect(queuedRows(cinna)).toHaveCount(0)
  })

  await test.step('the turn ends and the rows are saved in that order', async () => {
    await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
    await expect.poll(() => savedRows(cinna, chatId)).toEqual([
      { role: 'user', content: PROMPT },
      { role: 'assistant', content: BEFORE },
      { role: 'user', content: FOLLOW_UP },
      { role: 'assistant', content: AFTER }
    ])
    // Steered, not sent as a turn of its own.
    expect(peer.received('session/prompt')).toHaveLength(1)
  })

  await test.step('after a restart the reopened chat shows the same order', async () => {
    await cinna.relaunch()
    await cinna.skipOnboarding()
    await cinna.page.getByText(PROMPT, { exact: true }).first().click()
    await expect.poll(() => transcriptOrder(cinna)).toEqual([PROMPT, BEFORE, FOLLOW_UP, AFTER])
    await expect(cinna.page.getByText(FOLLOW_UP, { exact: true })).toHaveCount(1)
  })
})

test('2 a follow-up for a turn that cannot steer is queued, then sent as the next turn', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, PARKS_ON_PERMISSION)
  const chatId = await startTurn(cinna, peer)
  const row = queuedRows(cinna)

  await test.step('the follow-up shows as a queued bubble', async () => {
    await expect(cinna.page.getByRole('button', { name: 'Allow once', exact: true })).toBeEnabled()
    await sendFollowUp(cinna, FOLLOW_UP)
    await expect(row).toHaveCount(1)
    await expect(row.getByText(FOLLOW_UP, { exact: true })).toBeVisible()
    await expect(row.getByText('Queued', { exact: true })).toBeVisible()
    expect(await cinna.page.evaluate((id) => window.api.run.queueList(id), chatId))
      .toEqual({ held: false, items: [expect.objectContaining({ content: FOLLOW_UP })] })
    expect(peer.received('_session/steering')).toEqual([])
  })

  await test.step('hovering its [x] asks "Cancel?"', async () => {
    await row.getByRole('button', { name: 'Cancel queued message', exact: true }).hover()
    await expect(row.getByText('Cancel?', { exact: true })).toBeVisible()
    await expect(row.getByText('Queued', { exact: true })).toBeHidden()
    await composer(cinna, RUNNING_PLACEHOLDER).hover()
    await expect(row.getByText('Queued', { exact: true })).toBeVisible()
  })

  await test.step('the turn completes and the queued message is sent as the next turn', async () => {
    await cinna.page.getByRole('button', { name: 'Allow once', exact: true }).click()
    await expect.poll(() => peer.received('session/prompt').map((entry) => entry.params?.prompt)).toEqual([
      [{ type: 'text', text: PROMPT }],
      [{ type: 'text', text: FOLLOW_UP }]
    ])
    // The drained turn runs the same script, so it parks on its own ask.
    await cinna.page.getByRole('button', { name: 'Allow once', exact: true }).click()
    await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('exactly one copy of the message remains, as the saved user row', async () => {
    await expect(row).toHaveCount(0)
    await expect(cinna.page.getByText(FOLLOW_UP, { exact: true })).toHaveCount(1)
    await expect.poll(async () => (await savedRows(cinna, chatId)).filter((r) => r.role === 'user').map((r) => r.content))
      .toEqual([PROMPT, FOLLOW_UP])
    expect(await cinna.page.evaluate((id) => window.api.run.queueList(id), chatId)).toEqual({ held: false, items: [] })
  })
})

test('3 Esc Esc with a message queued stops the turn and puts the text back in the input', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, RUNS_UNTIL_STOPPED)
  const chatId = await startTurn(cinna, peer)

  await sendFollowUp(cinna, FOLLOW_UP)
  await expect(queuedRows(cinna).getByText('Queued', { exact: true })).toBeVisible()

  const running = composer(cinna, RUNNING_PLACEHOLDER)
  await running.press('Escape')
  await running.press('Escape')

  await expect(stopButton(cinna)).toHaveCount(0)
  await expect(composer(cinna, IDLE_PLACEHOLDER)).toHaveValue(FOLLOW_UP)
  await expect(queuedRows(cinna)).toHaveCount(0)
  await expect.poll(() => peer.received('session/cancel').length).toBe(1)
  // Held, not drained: no second prompt, and nothing saved for the follow-up.
  expect(peer.received('session/prompt')).toHaveLength(1)
  expect((await savedRows(cinna, chatId)).filter((r) => r.role === 'user').map((r) => r.content)).toEqual([PROMPT])
  expect(await cinna.page.evaluate((id) => window.api.run.queueList(id), chatId)).toEqual({ held: false, items: [] })
})

test('4 ArrowUp recalls a queued message for editing, and Enter saves the edit in place', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, RUNS_UNTIL_STOPPED)
  const chatId = await startTurn(cinna, peer)
  const row = queuedRows(cinna)
  const input = composer(cinna, RUNNING_PLACEHOLDER)

  await sendFollowUp(cinna, FOLLOW_UP)
  await expect(row.getByText('Queued', { exact: true })).toBeVisible()

  await test.step('ArrowUp in the empty input enters edit mode', async () => {
    await input.focus()
    await input.press('ArrowUp')
    await expect(input).toHaveValue(FOLLOW_UP)
    await expect(cinna.page.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
    await expect(row.getByText('Editing', { exact: true })).toBeVisible()
    await expect(row.getByText('Queued', { exact: true })).toBeHidden()
  })

  await test.step('Enter saves the edit into the same queued bubble', async () => {
    await input.fill(EDITED)
    await input.press('Enter')
    await expect(row).toHaveCount(1)
    await expect(row.getByText(EDITED, { exact: true })).toBeVisible()
    await expect(row.getByText('Queued', { exact: true })).toBeVisible()
    await expect(input).toHaveValue('')
    await expect(cinna.page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(cinna.page.getByText(FOLLOW_UP, { exact: true })).toHaveCount(0)
    const view = await cinna.page.evaluate((id) => window.api.run.queueList(id), chatId)
    expect(view.items.map((item) => item.content)).toEqual([EDITED])
    expect(peer.received('session/prompt')).toHaveLength(1)
  })
})

test('5 while a turn runs the composer offers Stop, typing puts Send in its place, and emptying the input brings Stop back', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, RUNS_UNTIL_STOPPED)
  await startTurn(cinna, peer)
  const input = composer(cinna, RUNNING_PLACEHOLDER)
  const stop = stopButton(cinna)

  await expect(input).toHaveValue('')
  await expect(stop).toBeVisible()
  await expect(stop).toHaveAttribute('title', 'Stop (Esc Esc)')
  await expect(sendButton(cinna)).toHaveCount(0)
  const before = await stop.boundingBox()
  expect(before).not.toBeNull()

  await input.pressSequentially('x')
  await expect(sendButton(cinna)).toBeVisible()
  await expect(sendButton(cinna)).toBeEnabled()
  await expect(stop).toHaveCount(0)
  expect(await sendButton(cinna).boundingBox()).toEqual(before)

  await input.press('Backspace')
  await expect(stop).toBeVisible()
  await expect(sendButton(cinna)).toHaveCount(0)
})

test('6 files attached while a turn runs queue with their message and go with the drained turn', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, PARKS_ON_PERMISSION)
  const downloads = homeDir(cinna, 'Downloads')
  const notes = { name: 'release-checklist.txt', text: 'Checklist code: oak-5521.' }
  const extra = { name: 'linux-hashes.txt', text: 'Linux hashes: fir-0937.' }
  writeFileSync(join(downloads, notes.name), notes.text)
  writeFileSync(join(downloads, extra.name), extra.text)
  const chatId = await startTurn(cinna, peer)
  const rows = queuedRows(cinna)
  const page = cinna.page

  /** `Add to chat` → `Attach files`, with main's OS picker answering `name`; enabled mid-turn is the claim. */
  async function attach(name: string): Promise<void> {
    await cinna.electronApp.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog
    }, join(downloads, name))
    await page.getByRole('button', { name: 'Add to chat', exact: true }).click()
    const item = page.getByRole('menu', { name: 'Add to chat' }).getByRole('menuitem', { name: 'Attach files' })
    await expect(item).toBeEnabled()
    await item.click()
    await expect(page.getByRole('button', { name: `Remove ${name}`, exact: true })).toBeVisible()
  }

  await test.step('a message with a file, sent mid-turn, is queued with its file badge', async () => {
    await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toBeEnabled()
    await attach(notes.name)
    await sendFollowUp(cinna, FOLLOW_UP)
    await expect(page.getByRole('button', { name: `Remove ${notes.name}`, exact: true })).toHaveCount(0)
    await expect(rows).toHaveCount(1)
    await expect(rows.getByText(FOLLOW_UP, { exact: true })).toBeVisible()
    await expect(rows.getByText('Queued', { exact: true })).toBeVisible()
    await expect(rows.getByRole('button', { name: `Preview ${notes.name}`, exact: true })).toBeVisible()
  })

  await test.step('a files-only message, sent mid-turn, is queued too', async () => {
    await attach(extra.name)
    // Files and no text: Send stands where Stop was.
    await expect(stopButton(cinna)).toHaveCount(0)
    await sendButton(cinna).click()
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(1).getByRole('button', { name: `Preview ${extra.name}`, exact: true })).toBeVisible()
    await expect(rows.nth(1).getByText('Queued', { exact: true })).toBeVisible()
    const view = await page.evaluate((id) => window.api.run.queueList(id), chatId)
    expect(view.held).toBe(false)
    expect(view.items.map((item) => [item.content, (item.attachments ?? []).map((file) => file.filename)])).toEqual([
      [FOLLOW_UP, [notes.name]],
      ['', [extra.name]]
    ])
    // Files never go into the running turn.
    expect(peer.received('_session/steering')).toEqual([])
    expect(peer.received('session/prompt')).toHaveLength(1)
  })

  await test.step('the turn completes and both go as one next turn, with their files', async () => {
    await page.getByRole('button', { name: 'Allow once', exact: true }).click()
    await expect.poll(() => peer.received('session/prompt').length).toBe(2)
    // A command-line agent gets the files copied for it and their paths ahead of the text, as an idle send.
    const blocks = peer.received('session/prompt')[1].params?.prompt as Array<{ type: string; text?: string }>
    expect(blocks.map((block) => block.type)).toEqual(['text'])
    const listed = /^Uploaded files:\n- (.+)\n- (.+)\n---\n\n(.*)$/s.exec(blocks[0].text ?? '')
    expect(listed, blocks[0].text).not.toBeNull()
    const [, first, second, text] = listed as RegExpExecArray
    expect(text).toBe(FOLLOW_UP)
    expect([basename(first), readFileSync(first, 'utf8')]).toEqual([notes.name, notes.text])
    expect([basename(second), readFileSync(second, 'utf8')]).toEqual([extra.name, extra.text])
    await page.getByRole('button', { name: 'Allow once', exact: true }).click()
    await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('the saved user row carries both files, and nothing is left queued', async () => {
    await expect(rows).toHaveCount(0)
    await expect.poll(() => page.evaluate(async (id) => {
      const detail = await window.api.chat.get(id)
      return (detail?.messages ?? []).filter((message) => message.role === 'user')
        .map((message) => [message.content, (message.attachments ?? []).map((file) => file.filename)])
    }, chatId)).toEqual([[PROMPT, []], [FOLLOW_UP, [notes.name, extra.name]]])
    await expect(page.getByRole('button', { name: `Preview ${notes.name}`, exact: true })).toHaveCount(1)
    expect(await page.evaluate((id) => window.api.run.queueList(id), chatId)).toEqual({ held: false, items: [] })
  })
})

test('7 Send now stops the running turn and sends the queued message as the next turn, not back to the composer', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, STOPPED_THEN_ANSWERS)
  const chatId = await startTurn(cinna, peer)
  const row = queuedRows(cinna)

  await sendFollowUp(cinna, FOLLOW_UP)
  await expect(row.getByText('Queued', { exact: true })).toBeVisible()

  await test.step('the engine is told to cancel, then gets the queued text as its next prompt', async () => {
    await sendNowChip(row).click()
    await expect.poll(() => peer.received('session/cancel').length).toBe(1)
    await expect.poll(() => prompts(peer)).toEqual([text(PROMPT), text(FOLLOW_UP)])
  })

  await test.step('the drained turn answers, and nothing went back to the composer', async () => {
    await expect(cinna.page.getByText(AFTER, { exact: true })).toBeVisible()
    await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
    await expect(composer(cinna, IDLE_PLACEHOLDER)).toHaveValue('')
    await expect(row).toHaveCount(0)
    await expect(cinna.page.getByText(FOLLOW_UP, { exact: true })).toHaveCount(1)
    await expect.poll(() => savedRows(cinna, chatId)).toEqual([
      { role: 'user', content: PROMPT },
      { role: 'assistant', content: BEFORE },
      { role: 'user', content: FOLLOW_UP },
      { role: 'assistant', content: AFTER }
    ])
    expect(await queueOf(cinna, chatId)).toEqual({ held: false, items: [] })
    expect(peer.received('session/cancel')).toHaveLength(1)
    expect(await lastRunStatus(cinna, chatId)).toBe('completed')
  })
})

test('8 the Send now chip is named "Stop and send now" and reads "Stop & send?" under the pointer and under keyboard focus', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, RUNS_UNTIL_STOPPED)
  await startTurn(cinna, peer)
  const row = queuedRows(cinna)
  const chip = sendNowChip(row)
  const label = (name: string) => row.getByText(name, { exact: true })
  /** The computed colour of a chip's icon (the chips fade colour, so poll it). */
  const iconColor = (button: ReturnType<typeof sendNowChip>) =>
    button.locator('svg').evaluate((icon) => getComputedStyle(icon).color)

  await sendFollowUp(cinna, FOLLOW_UP)
  await expect(label('Queued')).toBeVisible()

  await test.step('a chip of its own before the [x], with a name and no native tooltip', async () => {
    await expect(chip).toBeEnabled()
    await expect(chip).toHaveAccessibleName('Stop and send now')
    await expect(chip).not.toHaveAttribute('title')
    // Before the [x] in the badge.
    expect(await row.getByRole('button').evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label'))))
      .toEqual(['Stop and send now', 'Cancel queued message'])
    await composer(cinna, RUNNING_PLACEHOLDER).hover()
    await expect(label('Stop & send?')).toBeHidden()
    await row.screenshot({ path: join(SHOTS, 'send-now-badge-rest.png'), animations: 'disabled' })
  })

  // At rest both icons wear the badge's grey, the "Queued" label's colour.
  const grey = await label('Queued').evaluate((el) => getComputedStyle(el).color)
  await expect.poll(() => iconColor(cancelChip(row))).toBe(grey)
  await expect.poll(() => iconColor(chip)).toBe(grey)
  const accent = () => label('Stop & send?').evaluate((el) => getComputedStyle(el).color)

  await test.step('under the pointer the badge reads "Stop & send?"', async () => {
    await chip.hover()
    await expect(label('Stop & send?')).toBeVisible()
    await expect(label('Queued')).toBeHidden()
    await expect(label('Cancel?')).toBeHidden()
    // Only the label and the send chip take the accent; the [x] stays grey (user decision 2026-11-19).
    const armed = await accent()
    expect(armed).not.toBe(grey)
    await expect.poll(() => iconColor(chip)).toBe(armed)
    await expect.poll(() => iconColor(cancelChip(row))).toBe(grey)
    await row.screenshot({ path: join(SHOTS, 'send-now-badge-hover.png'), animations: 'disabled' })
    await composer(cinna, RUNNING_PLACEHOLDER).hover()
    await expect(label('Queued')).toBeVisible()
    await expect(label('Stop & send?')).toBeHidden()
  })

  await test.step('keyboard focus reads the same, and Tab to the [x] reads "Cancel?"', async () => {
    await cancelChip(row).focus()
    await expect(label('Cancel?')).toBeVisible()
    await cinna.page.keyboard.press('Shift+Tab')
    await expect(chip).toBeFocused()
    await expect(label('Stop & send?')).toBeVisible()
    await expect(label('Cancel?')).toBeHidden()
    await expect.poll(() => iconColor(cancelChip(row))).toBe(grey)
    await cinna.page.keyboard.press('Tab')
    await expect(cancelChip(row)).toBeFocused()
    await expect(label('Cancel?')).toBeVisible()
    await expect(label('Stop & send?')).toBeHidden()
    // And the other way round: Cancel? armed leaves the send chip grey.
    await expect.poll(() => iconColor(chip)).toBe(grey)
  })

  // Pointing and focusing stopped nothing.
  expect(peer.received('session/cancel')).toEqual([])
  expect(peer.received('session/prompt')).toHaveLength(1)
  expect(existsSync(join(SHOTS, 'send-now-badge-rest.png')) && existsSync(join(SHOTS, 'send-now-badge-hover.png'))).toBe(true)
})

test('9 while a queued message is being edited Send now is disabled on every bubble, and enabled again after Esc or Save', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, RUNS_UNTIL_STOPPED)
  const chatId = await startTurn(cinna, peer)
  const rows = queuedRows(cinna)
  const chips = sendNowChip(rows)
  const input = composer(cinna, RUNNING_PLACEHOLDER)
  const save = cinna.page.getByRole('button', { name: 'Save', exact: true })

  await sendFollowUp(cinna, FOLLOW_UP)
  await sendFollowUp(cinna, SECOND)
  await expect(rows).toHaveCount(2)
  await expect(chips).toHaveCount(2)
  for (const chip of await chips.all()) await expect(chip).toBeEnabled()

  await test.step('ArrowUp recalls the newest for editing: both Send now chips are disabled, the [x]s are not', async () => {
    await input.focus()
    await input.press('ArrowUp')
    await expect(input).toHaveValue(SECOND)
    await expect(save).toBeVisible()
    await expect(rows.nth(1).getByText('Editing', { exact: true })).toBeVisible()
    await expect(chips.nth(0)).toBeDisabled()
    await expect(chips.nth(1)).toBeDisabled()
    await expect(cancelChip(rows.nth(0))).toBeEnabled()
    await expect(cancelChip(rows.nth(1))).toBeEnabled()
    // The other bubble's disabled chip does not offer "Stop & send?" either.
    await chips.nth(0).hover()
    await expect(rows.nth(0).getByText('Stop & send?', { exact: true })).toBeHidden()
    await expect(rows.nth(0).getByText('Queued', { exact: true })).toBeVisible()
  })

  await test.step('Esc leaves the edit and the chips are enabled again', async () => {
    await input.press('Escape')
    await expect(input).toHaveValue('')
    await expect(save).toHaveCount(0)
    await expect(chips.nth(0)).toBeEnabled()
    await expect(chips.nth(1)).toBeEnabled()
  })

  await test.step('a second edit disables them again, and Save enables them', async () => {
    await input.press('ArrowUp')
    await expect(input).toHaveValue(SECOND)
    await expect(chips.nth(0)).toBeDisabled()
    await expect(chips.nth(1)).toBeDisabled()
    await input.fill(EDITED)
    await save.click()
    await expect(rows.nth(1).getByText(EDITED, { exact: true })).toBeVisible()
    await expect(save).toHaveCount(0)
    await expect(chips.nth(0)).toBeEnabled()
    await expect(chips.nth(1)).toBeEnabled()
    expect((await queueOf(cinna, chatId)).items.map((item) => item.content)).toEqual([FOLLOW_UP, EDITED])
  })

  // Nothing was stopped or sent along the way.
  expect(peer.received('session/cancel')).toEqual([])
  expect(peer.received('session/prompt')).toHaveLength(1)
})

test('10 Send now on a later queued message drains the queue from its head, merged into one turn', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, STOPPED_THEN_ANSWERS)
  const chatId = await startTurn(cinna, peer)
  const rows = queuedRows(cinna)
  const merged = [FOLLOW_UP, SECOND, THIRD].join('\n\n')

  await sendFollowUp(cinna, FOLLOW_UP)
  await sendFollowUp(cinna, SECOND)
  await sendFollowUp(cinna, THIRD)
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(1).getByText(SECOND, { exact: true })).toBeVisible()

  await sendNowChip(rows.nth(1)).click()
  await expect.poll(() => peer.received('session/cancel').length).toBe(1)
  // From the head: the message ahead of the one clicked goes first, and the one behind it rides along.
  await expect.poll(() => prompts(peer)).toEqual([text(PROMPT), text(merged)])
  await expect(cinna.page.getByText(AFTER, { exact: true })).toBeVisible()
  await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
  await expect(rows).toHaveCount(0)
  await expect(composer(cinna, IDLE_PLACEHOLDER)).toHaveValue('')
  await expect.poll(() => userRows(cinna, chatId)).toEqual([PROMPT, merged])
  expect(await queueOf(cinna, chatId)).toEqual({ held: false, items: [] })
})

test('11 cancelling the clicked message before the stopped turn ends: the stop stands and the rest of the queue still sends', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, STOPS_SLOWLY_THEN_ANSWERS)
  const chatId = await startTurn(cinna, peer)
  const rows = queuedRows(cinna)
  const waiting = cinna.page.locator('[data-queued-message][data-phase="queued"]')

  await sendFollowUp(cinna, FOLLOW_UP)
  await sendFollowUp(cinna, SECOND)
  await expect(rows).toHaveCount(2)

  await test.step('Send now on the second, then its [x] while the engine has not yet answered the cancel', async () => {
    await sendNowChip(rows.nth(1)).click()
    await expect.poll(() => peer.received('session/cancel').length).toBe(1)
    await cancelChip(rows.nth(1)).click()
    await expect(waiting).toHaveCount(1)
    await expect(waiting.getByText(FOLLOW_UP, { exact: true })).toBeVisible()
    // The [x] landed before the stopped turn's ending reached the queue: nothing drained yet.
    expect((await queueOf(cinna, chatId)).items.map((item) => item.content)).toEqual([FOLLOW_UP])
    expect(peer.received('session/prompt')).toHaveLength(1)
  })

  await test.step('the turn ends stopped and what is left of the queue goes as the next turn', async () => {
    await expect.poll(() => prompts(peer), { timeout: 15_000 }).toEqual([text(PROMPT), text(FOLLOW_UP)])
    await expect(cinna.page.getByText(AFTER, { exact: true })).toBeVisible()
    await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
    await expect(rows).toHaveCount(0)
    await expect(composer(cinna, IDLE_PLACEHOLDER)).toHaveValue('')
    await expect(cinna.page.getByText(SECOND, { exact: true })).toHaveCount(0)
    await expect.poll(() => userRows(cinna, chatId)).toEqual([PROMPT, FOLLOW_UP])
    expect(await queueOf(cinna, chatId)).toEqual({ held: false, items: [] })
    expect(peer.received('session/cancel')).toHaveLength(1)
  })
})

test('12 a plain Stop still holds: after a Send now, stopping the drained turn puts the next queued message back in the input', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, RUNS_UNTIL_STOPPED)
  const chatId = await startTurn(cinna, peer)
  const rows = queuedRows(cinna)

  await test.step('Send now drains the first queued message into a turn that keeps running', async () => {
    await sendFollowUp(cinna, FOLLOW_UP)
    await expect(rows.getByText('Queued', { exact: true })).toBeVisible()
    await sendNowChip(rows).click()
    await expect.poll(() => prompts(peer)).toEqual([text(PROMPT), text(FOLLOW_UP)])
    await expect(rows).toHaveCount(0)
    await expect(stopButton(cinna)).toBeVisible()
    await expect(composer(cinna, RUNNING_PLACEHOLDER)).toHaveValue('')
  })

  await test.step('a message queued behind the drained turn, then the Stop button: held, back in the input', async () => {
    await sendFollowUp(cinna, SECOND)
    await expect(rows.getByText('Queued', { exact: true })).toBeVisible()
    await stopButton(cinna).click()
    await expect(stopButton(cinna)).toHaveCount(0)
    await expect(composer(cinna, IDLE_PLACEHOLDER)).toHaveValue(SECOND)
    await expect(rows).toHaveCount(0)
    await expect.poll(() => peer.received('session/cancel').length).toBe(2)
    // Held, not drained: no third prompt, and nothing saved for it.
    expect(peer.received('session/prompt')).toHaveLength(2)
    expect(await userRows(cinna, chatId)).toEqual([PROMPT, FOLLOW_UP])
    expect(await queueOf(cinna, chatId)).toEqual({ held: false, items: [] })
    expect(await lastRunStatus(cinna, chatId)).toBe('canceled')
  })
})

test('13 a message typed while the agent asks a question stops the question and is sent as the next turn', async ({ cinna }) => {
  test.setTimeout(90_000)
  const peer = await arrange(cinna, ASKS_THEN_ANSWERS)
  const chatId = await startTurn(cinna, peer)
  const answer = cinna.page.getByRole('button', { name: 'Answer', exact: true })
  await expect(answer).toBeVisible()

  await sendFollowUp(cinna, FOLLOW_UP)

  await expect.poll(() => prompts(peer)).toEqual([text(PROMPT), text(FOLLOW_UP)])
  expect(peer.received('session/cancel')).toHaveLength(1)
  expect(peer.received('_session/steering')).toHaveLength(0)
  await expect(cinna.page.getByText(AFTER, { exact: true })).toBeVisible()
  await expect(stopButton(cinna)).toHaveCount(0, { timeout: 15_000 })
  await expect(answer).toHaveCount(0)
  await expect(queuedRows(cinna)).toHaveCount(0)
  await expect(composer(cinna, IDLE_PLACEHOLDER)).toHaveValue('')
  await expect.poll(() => userRows(cinna, chatId)).toEqual([PROMPT, FOLLOW_UP])
  expect(await queueOf(cinna, chatId)).toEqual({ held: false, items: [] })
  expect(await lastRunStatus(cinna, chatId)).toBe('completed')
})
