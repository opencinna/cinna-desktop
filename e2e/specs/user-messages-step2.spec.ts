import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Locator, Page } from '@playwright/test'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { openCinnaNotice } from '../fixtures/cinnaNotice'
import { linkSandboxAccount } from '../fixtures/jobRemoteService'
import { BOB, DANA_LEE, DANA_LOPEZ, fakeUserMessagesCore, type FakeUserMessagesCore, type ScriptedTurn } from '../fixtures/fakeUserMessagesCore'

/**
 * User messages step 2 against a fake cinna-core that advertises
 * `messages: 2`, with a cloud (A2A) agent whose turns the test scripts. No
 * model, no engine, nothing billed.
 *
 * Verification rows of the feature (`features/user-messages/feature.md`, "Verification matrix (step 2)"):
 *
 * - W1 a cloud chat's turn carries a `message_draft` part: the card, nothing
 *   sent before Send, Send (one `client_ref`), Edit then Send, Don't send,
 *   `draft_changed` keeps the card, an ambiguous recipient needs a pick that
 *   is PATCHed, and core's `[Cinna]` continuation lands in the chat as "Told
 *   the agent: you sent it." / "…you didn't send it." with the agent's answer below it;
 * - W2 a pending draft of a scheduled run (no chat here) is a "Message to approve"
 *   row in the Inbox, counted in the badge, arriving live over the socket,
 *   approved from the Inbox;
 * - W4 Open with agent and Make a task for a cloud agent;
 * - W5 a reply to a message sent from a cloud session links to the chat bound
 *   to that session;
 * - a Send that finds the draft expired: the settled line with core's reason,
 *   the `[Cinna]` expired row once, and no agent turn;
 * - Open with agent refused with `outside_content_unapproved`: a sentence, no
 *   chat, the message stays waiting;
 * - a draft's files open (are saved) from the chat card and the To approve row
 *   before any answer, byte for byte, and a failed download closes nothing;
 * - W8 a core that advertises `messages: 1`: no card, no draft request, the
 *   step-1 Inbox as before.
 *
 * ## What is real and what is not
 *
 * Real: discovery and its level gate, the profile's remote-agent sync, the
 * A2A driver (`message/stream`, `tasks/get` for the `[Cinna]` follow-up
 * collection), the transcript's draft part and its card, the Inbox rows and
 * badge, the socket.io client, the draft actions (client_ref, edits, PATCH,
 * decline) and their refusal sentences, Open with agent and Make a task for a
 * cloud agent, the origin link by core session. Faked: cinna-core
 * (`fakeUserMessagesCore.ts`, following `contract.step2.md`) and the cloud
 * agent's replies.
 *
 * ## What it does not prove
 *
 * That core really mints these shapes (the integration spec reads a real
 * draft from the CLI route: `user-messages-integration.spec.ts`), W3/W6/W7/W9
 * (core, CLI and mobile), core's own expiry sweeper, a restart in the middle
 * of the follow-up, the OS notification, the native save dialog (answered by
 * the test) and the Finder reveal (recorded, not performed).
 */

const AGENT = 'Cloud Courier'
const PROMPT = 'Send Bob the plan.'
const SHOTS = '/tmp/cinna-live/shots/user-messages'
/** Gitignored, and unlike `test-results/` not wiped by the next run. */
const KEPT_SHOTS = fileURLToPath(new URL('../../drafts/user_messages/', import.meta.url))

async function shot(page: Page, file: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, file), animations: 'disabled' })
}

/** The profile linked to the fake, the cloud agent synced by the product, the app restarted. Answers the agent's row id. */
async function arrange(cinna: CinnaApp, core: FakeUserMessagesCore): Promise<string> {
  await cinna.skipOnboarding()
  await linkSandboxAccount(cinna, core.host)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  expect(await cinna.page.evaluate(() => window.api.agents.syncRemote())).toMatchObject({ success: true })
  await cinna.relaunch()
  await cinna.skipOnboarding()
  const rows = await cinna.page.evaluate(() => window.api.agents.list())
  const agent = rows.find((row) => row.name === AGENT)
  expect(agent, JSON.stringify(rows.map((row) => row.name))).toMatchObject({ source: 'remote', remoteTargetType: 'agent' })
  return agent!.id
}

/** A new chat with the cloud agent, `PROMPT` sent, its scripted turn answered. */
async function chatWithAgent(cinna: CinnaApp, core: FakeUserMessagesCore, turn: ScriptedTurn): Promise<{ sessionId: string }> {
  const page = cinna.page
  core.cloud.next(turn)
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
  const input = page.getByRole('combobox', { name: 'Type a message...', exact: true })
  await input.fill(PROMPT)
  await input.press('Enter')
  await expect(page.getByRole('paragraph').filter({ hasText: turn.text })).toBeVisible({ timeout: 30_000 })
  await expect.poll(() => core.cloud.sessions.size).toBe(1)
  return { sessionId: [...core.cloud.sessions.keys()][0] }
}

const card = (page: Page, title: string): Locator =>
  page.getByTestId('message-draft-card').filter({ has: page.getByTestId('message-title').filter({ hasText: title }) })

function inboxCard(page: Page, sender: string, title: string): Locator {
  return page.getByRole('article', { name: `Message from ${sender}: ${title}`, exact: true })
}

async function openInbox(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Inbox/ }).click()
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible()
}

/**
 * The native save dialog answers `<sandbox home>/Downloads/<its default name>`
 * and the Finder reveal is only recorded. Answers that folder and what was asked.
 */
async function stubSaveDialog(cinna: CinnaApp): Promise<{ folder: string; calls: () => Promise<{ asked: string[]; revealed: string[] }> }> {
  const folder = join(cinna.sandbox.home, 'Downloads')
  mkdirSync(folder, { recursive: true })
  await cinna.electronApp.evaluate(({ dialog, shell }, target) => {
    const seen = { asked: [] as string[], revealed: [] as string[] }
    ;(globalThis as { __saves?: typeof seen }).__saves = seen
    dialog.showSaveDialog = (async (...args: unknown[]) => {
      const options = args.at(-1) as { defaultPath?: string }
      const name = (options.defaultPath ?? 'file').split('/').pop()!
      seen.asked.push(name)
      return { canceled: false, filePath: `${target}/${name}` }
    }) as typeof dialog.showSaveDialog
    shell.showItemInFolder = (path: string) => { seen.revealed.push(path) }
  }, folder)
  return { folder, calls: () => cinna.electronApp.evaluate(() => (globalThis as unknown as { __saves: { asked: string[]; revealed: string[] } }).__saves) }
}

const bytesAt = (path: string): Buffer | null => (existsSync(path) ? readFileSync(path) : null)

async function keep(page: Page, target: Locator, file: string): Promise<void> {
  mkdirSync(KEPT_SHOTS, { recursive: true })
  await target.scrollIntoViewIfNeeded()
  await page.mouse.move(0, 0)
  await target.screenshot({ path: join(KEPT_SHOTS, file), animations: 'disabled' })
}

const PLAN_DRAFT = { title: 'The Q3 plan', to: 'Bob', summary: 'Please review the Q3 plan before Friday.', body: 'Goal: review. Next: Bob reviews.', files: [{ name: 'plan.md', text: '# Plan\n' }, { name: 'notes.txt', text: 'Rollback.\n' }] }

test('W1 a cloud chat’s draft is a card; nothing is sent before Send; Send posts one client_ref and the [Cinna] continuation lands under it', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    expect(await page.evaluate(() => window.api.messages.support())).toEqual({ supported: true, level: 2, instanceName: 'Acme Labs' })
    const { sessionId } = await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [PLAN_DRAFT] })
    const draft = [...core.drafts.values()][0]
    expect(draft.sessionId).toBe(sessionId)

    await test.step('the card shows what core holds; nothing was sent', async () => {
      const draftCard = card(page, PLAN_DRAFT.title)
      await expect(draftCard).toBeVisible({ timeout: 30_000 })
      await expect(draftCard).toContainText(`${AGENT} wants to send a message`)
      await expect(draftCard.getByTestId('message-recipient')).toHaveText('Bob Baker bob@acme.test')
      await expect(draftCard.getByTestId('message-title')).toHaveText(PLAN_DRAFT.title)
      await expect(draftCard.getByTestId('message-summary')).toHaveText(PLAN_DRAFT.summary)
      await expect(draftCard.getByTestId('message-body')).toHaveText(PLAN_DRAFT.body)
      await expect(draftCard.getByTestId('message-file')).toHaveCount(2)
      await expect(draftCard.getByTestId('message-storage-note')).toHaveText('Messages are stored on your Cinna server and readable by it.')
      // The draft is also waiting in the Inbox badge.
      await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible()
      expect(core.draftSends).toEqual([])
      expect(core.posts).toEqual([])
      expect([...core.messages.values()]).toEqual([])
      await shot(page, 'step2-1-draft-card-pending.png')
    })

    await test.step('Send: one POST with a client_ref, and the message is on core', async () => {
      await card(page, PLAN_DRAFT.title).getByTestId('message-send').click()
      await expect(page.getByTestId('message-draft-status')).toHaveText(`Sent to Bob Baker <bob@acme.test>: ${PLAN_DRAFT.title}`)
      await expect(page.getByTestId('message-draft-card')).toHaveCount(0)
      expect(core.draftSends).toHaveLength(1)
      expect(core.draftSends[0].status).toBe(201)
      expect(core.draftSends[0].payload.client_ref).toMatch(/^[0-9a-f-]{36}$/)
      expect(Object.keys(core.draftSends[0].payload)).toEqual(['client_ref'])
      const sent = [...core.messages.values()]
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ title: PLAN_DRAFT.title, summary: PLAN_DRAFT.summary, originSessionId: sessionId })
      expect(sent[0].recipient.id).toBe(BOB.id)
      expect(sent[0].files.map((file) => file.name)).toEqual(['plan.md', 'notes.txt'])
      await expect(page.getByRole('button', { name: 'Inbox', exact: true })).toBeVisible()
    })

    await test.step('the [Cinna] row is collected: the sentence, and the agent’s reply below it', async () => {
      const line = await openCinnaNotice(page, 'message_draft:sent')
      await expect(line).toContainText('Told the agent: you sent it.')
      const reply = page.getByRole('paragraph').filter({ hasText: core.followUpReply.sent })
      await expect(reply).toBeVisible({ timeout: 30_000 })
      const [lineBox, replyBox] = [await line.boundingBox(), await reply.boundingBox()]
      expect(replyBox!.y).toBeGreaterThan(lineBox!.y)
      expect(core.cloud.calls.filter((call) => call.method === 'tasks/get' && call.sessionId === sessionId).length).toBeGreaterThan(0)
      await shot(page, 'step2-2-draft-settled-continuation.png')
    })
    // Once per draft: a second announcement of the same decision writes nothing more.
    await page.evaluate(() => window.api.messages.refresh())
    await expect(page.locator('[data-cinna-notice="message_draft:sent"]')).toHaveCount(1)
  } finally {
    await core.close()
  }
})

test('W1 an ambiguous recipient needs a pick that is PATCHed; Edit’s changes are what arrive', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    await chatWithAgent(cinna, core, {
      text: 'I prepared the plan for Dana.',
      drafts: [{ ...PLAN_DRAFT, to: 'Dana', recipient: null, candidates: [DANA_LEE, DANA_LOPEZ] }]
    })
    const draft = [...core.drafts.values()][0]
    // The one card on the page (its title is an input in Edit, so it is not found by it).
    const draftCard = page.getByTestId('message-draft-card')

    await test.step('the picker offers the candidates; Send waits for a pick', async () => {
      await expect(draftCard).toBeVisible({ timeout: 30_000 })
      await expect(draftCard.getByTestId('message-recipient')).toHaveText('Dana')
      await expect(draftCard.getByTestId('message-recipient-note')).toHaveText('More than one person matches “Dana”; pick one.')
      await expect(draftCard.getByTestId('message-recipient-option')).toHaveText([`${DANA_LEE.name} ${DANA_LEE.email}`, `${DANA_LOPEZ.name} ${DANA_LOPEZ.email}`])
      await expect(draftCard.getByTestId('message-send')).toBeDisabled()
      expect(core.draftSends).toEqual([])
      await shot(page, 'step2-3-draft-card-ambiguous.png')
    })

    await test.step('the pick is saved on core at once', async () => {
      await draftCard.getByRole('option', { name: `${DANA_LOPEZ.name} ${DANA_LOPEZ.email}` }).click()
      await expect(draftCard.getByTestId('message-recipient')).toHaveText(`${DANA_LOPEZ.name} ${DANA_LOPEZ.email}`)
      await expect.poll(() => core.draftPatches.length).toBe(1)
      expect(core.draftPatches[0]).toEqual({ draftId: draft.id, body: { recipient_id: DANA_LOPEZ.id } })
      expect(draft.recipient?.id).toBe(DANA_LOPEZ.id)
      expect(core.draftSends).toEqual([])
    })

    await test.step('Edit: a new title and summary, one file removed; those arrive', async () => {
      const notesId = draft.files.find((file) => file.name === 'notes.txt')!.id
      await draftCard.getByTestId('message-more-actions').click()
      // The menu is portaled: found from the page.
      await page.getByTestId('message-edit').click()
      await draftCard.getByTestId('message-edit-title').fill('The Q3 plan, revised')
      await draftCard.getByTestId('message-edit-summary').fill('Revised: please review by Thursday.')
      await draftCard.getByRole('button', { name: 'Remove notes.txt', exact: true }).click()
      await expect(draftCard.getByTestId('message-file')).toHaveCount(1)
      expect(core.draftSends).toEqual([])
      await draftCard.getByTestId('message-send').click()
      await expect(page.getByTestId('message-draft-status')).toHaveText(`Sent to ${DANA_LOPEZ.name} <${DANA_LOPEZ.email}>: The Q3 plan, revised`)
      expect(core.draftSends).toHaveLength(1)
      const payload = core.draftSends[0].payload
      expect(payload).toMatchObject({ title: 'The Q3 plan, revised', summary: 'Revised: please review by Thursday.' })
      expect(payload.remove_file_ids).toEqual([notesId])
      const sent = [...core.messages.values()][0]
      expect(sent).toMatchObject({ title: 'The Q3 plan, revised', summary: 'Revised: please review by Thursday.' })
      expect(sent.recipient.id).toBe(DANA_LOPEZ.id)
      expect(sent.files.map((file) => file.name)).toEqual(['plan.md'])
      // The card's settled line names the title it was sent under; the continuation says what the agent was told.
      const line = await openCinnaNotice(page, 'message_draft:sent')
      await expect(line).toContainText('Told the agent: you sent it.')
      await line.getByRole('button', { name: 'Told the agent: you sent it.', exact: true }).click()
      await expect(line.locator('[data-cinna-notice-content]')).toContainText('They edited it before sending.')
    })
  } finally {
    await core.close()
  }
})

test('W1 Don’t send posts a decline; the continuation says so; a second answer is refused with its settled state', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [PLAN_DRAFT] })
    const draft = [...core.drafts.values()][0]
    await card(page, PLAN_DRAFT.title).getByTestId('message-more-actions').click()
    // The menu is portaled: found from the page.
    await page.getByTestId('message-cancel').click()
    await expect(page.getByTestId('message-draft-status')).toHaveText(`Not sent: ${PLAN_DRAFT.title}`)
    expect(core.draftDeclines).toEqual([draft.id])
    expect(core.draftSends).toEqual([])
    expect([...core.messages.values()]).toEqual([])
    const line = await openCinnaNotice(page, 'message_draft:declined')
    await expect(line).toContainText("Told the agent: you didn't send it.")
    await expect(page.getByRole('paragraph').filter({ hasText: core.followUpReply.declined })).toBeVisible({ timeout: 30_000 })
    await shot(page, 'step2-4-draft-declined-continuation.png')

    // Acting on it again: core answers 409 draft_not_pending, and the app says so in a sentence.
    const again = await page.evaluate((id) => window.api.messages.declineDraft(id), draft.id)
    expect(again).toMatchObject({ ok: false, code: 'draft_not_pending', message: 'It was already answered somewhere else.' })
    expect(core.draftSends).toEqual([])
  } finally {
    await core.close()
  }
})

test('W1 a 409 draft_changed keeps the card with core’s version and a sentence; sending again reuses the client_ref', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [PLAN_DRAFT] })
    const draft = [...core.drafts.values()][0]
    core.flags.changedElsewhere.set(draft.id, 'The Q3 plan (changed on the web)')
    const draftCard = card(page, PLAN_DRAFT.title)
    await expect(draftCard).toBeVisible({ timeout: 30_000 })
    await draftCard.getByTestId('message-send').click()
    const changed = card(page, 'The Q3 plan (changed on the web)')
    await expect(changed).toBeVisible()
    await expect(changed.getByTestId('message-error')).toHaveText('It was changed somewhere else. Your edits are kept; check them and send again.')
    expect(core.draftSends.map((send) => send.status)).toEqual([409])
    expect([...core.messages.values()]).toEqual([])
    await changed.getByTestId('message-send').click()
    await expect(page.getByTestId('message-draft-status')).toHaveText('Sent to Bob Baker <bob@acme.test>: The Q3 plan (changed on the web)')
    expect(core.draftSends.map((send) => send.status)).toEqual([409, 201])
    expect(core.draftSends[1].payload.client_ref).toBe(core.draftSends[0].payload.client_ref)
    expect([...core.messages.values()]).toHaveLength(1)
  } finally {
    await core.close()
  }
})

test('W1 a Send that finds the draft expired settles the card with the reason; core’s [Cinna] expired row lands once and no agent turn follows', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    const { sessionId } = await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [PLAN_DRAFT] })
    const draft = [...core.drafts.values()][0]
    const draftCard = card(page, PLAN_DRAFT.title)
    await expect(draftCard).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => core.sockets.length, { timeout: 30_000 }).toBeGreaterThan(0)
    const collectedBefore = core.cloud.calls.filter((call) => call.method === 'tasks/get').length

    core.flags.expireOnSend.add(draft.id)
    await draftCard.getByTestId('message-send').click()
    await expect(page.getByTestId('message-draft-status')).toHaveText(`Expired unsent: ${PLAN_DRAFT.title}`)
    await expect(page.getByTestId('message-draft-note')).toHaveText('This message expired after 7 days; nothing was sent.')
    await expect(page.getByTestId('message-draft-card')).toHaveCount(0)
    expect(core.draftSends.map((send) => send.status)).toEqual([409])
    expect([...core.messages.values()]).toEqual([])
    await expect(page.getByRole('button', { name: 'Inbox', exact: true })).toBeVisible()

    const line = await openCinnaNotice(page, 'message_draft:expired')
    await expect(line).toContainText('Told the agent: it expired unsent.')
    expect(core.cloud.calls.filter((call) => call.method === 'tasks/get' && call.sessionId === sessionId).length).toBeGreaterThan(collectedBefore)

    // Core announces it once more (and the action here already did): still one notice, and the agent is asked nothing.
    core.emit('user_message_draft_updated', { draft_id: draft.id, session_id: sessionId, status: 'expired' })
    await page.evaluate(() => window.api.messages.refresh())
    const chatId = (await page.evaluate(() => window.api.chat.list()))[0].id
    const roles = (): Promise<string[]> => page.evaluate(async (id) => (await window.api.chat.get(id))!.messages.map((message) => message.role), chatId)
    await expect.poll(roles).toEqual(['user', 'assistant', 'system'])
    await expect(page.locator('[data-cinna-notice="message_draft:expired"]')).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
    expect(core.cloud.calls.filter((call) => call.method === 'message/stream')).toHaveLength(1)
    await expect(page.getByTestId('message-draft-status')).toHaveText(`Expired unsent: ${PLAN_DRAFT.title}`)
    await shot(page, 'step2-9-draft-expired.png')
  } finally {
    await core.close()
  }
})

test('W1 a draft’s files open from the chat card before any answer: a text file previews, a binary one saves, right-click Download saves either; a failed download closes nothing', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    const binary = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x00])
    const files = [{ name: 'plan.md', text: '# Plan — é\n' }, { name: 'figures.bin', data: binary }]
    await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [{ ...PLAN_DRAFT, files }] })
    const draft = [...core.drafts.values()][0]
    const draftCard = card(page, PLAN_DRAFT.title)
    await expect(draftCard).toBeVisible({ timeout: 30_000 })
    const open = draftCard.getByTestId('message-draft-file-open')
    await expect(open).toHaveText([/^plan\.md/, /^figures\.bin/])
    await expect(open.first()).toHaveAccessibleName('Preview plan.md')
    await expect(open.nth(1)).toHaveAccessibleName('Save figures.bin')
    const saves = await stubSaveDialog(cinna)
    await keep(page, draftCard, 'draft-card-files.png')
    const [plan, figures] = draft.files

    await test.step('a click on the text file previews it in the app, read from the draft; its Download saves it', async () => {
      await open.first().click()
      await expect(page.getByRole('heading', { name: 'Plan — é' })).toBeVisible({ timeout: 30_000 })
      expect(core.requests).toContain(`GET /api/v1/messages/drafts/${draft.id}/files/${plan.id}`)
      expect((await saves.calls()).asked).toEqual([])
      await page.getByTestId('preview-message-file-download').click()
      await expect.poll(() => bytesAt(join(saves.folder, 'plan.md'))?.equals(plan.data) ?? null).toBe(true)
      await page.getByRole('button', { name: 'Close preview', exact: true }).click()
      await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)
    })

    await test.step('a click on the binary file saves it without a preview', async () => {
      await open.nth(1).click()
      await expect.poll(() => bytesAt(join(saves.folder, 'figures.bin'))?.equals(figures.data) ?? null).toBe(true)
      expect(core.requests).toContain(`GET /api/v1/messages/drafts/${draft.id}/files/${figures.id}`)
      await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)
    })

    await test.step('right-click Download saves the text file without opening the preview', async () => {
      rmSync(join(saves.folder, 'plan.md'))
      await open.first().click({ button: 'right' })
      await page.getByTestId('message-file-download').click()
      await expect.poll(() => bytesAt(join(saves.folder, 'plan.md'))?.equals(plan.data) ?? null).toBe(true)
      await expect(page.getByTestId('message-file-download')).toHaveCount(0)
      await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)
    })
    expect((await saves.calls()).asked).toEqual(['plan.md', 'figures.bin', 'plan.md'])
    expect((await saves.calls()).revealed.map((path) => basename(path))).toEqual(['plan.md', 'figures.bin', 'plan.md'])
    await expect(draftCard.getByTestId('message-file-busy')).toHaveCount(0)
    await expect(draftCard.getByTestId('message-file-error')).toHaveCount(0)

    await test.step('a failed download is a sentence by the files; the card and its buttons stay', async () => {
      const sendOffset = async (): Promise<number> => (await draftCard.getByTestId('message-send').boundingBox())!.y - (await draftCard.boundingBox())!.y
      const before = await sendOffset()
      core.flags.draftFileFailure = 500
      await open.nth(1).click()
      await expect(draftCard.getByTestId('message-file-error')).toHaveText('figures.bin: Couldn’t reach Cinna; check the connection and try again.')
      // Under the buttons: they stay where they were.
      expect(await sendOffset()).toBeCloseTo(before, 0)
      await expect(draftCard).toBeVisible()
      await expect(open).toHaveCount(2)
      await expect(draftCard.getByTestId('message-send')).toBeEnabled()
      await expect(draftCard.getByTestId('message-error')).toHaveCount(0)
      expect((await saves.calls()).asked).toHaveLength(3)
      await shot(page, 'step2-10-draft-file-error.png')
    })

    // Looking at files sent nothing and answered nothing; the card still sends.
    expect(core.draftSends).toEqual([])
    expect(core.draftDeclines).toEqual([])
    expect(core.draftPatches).toEqual([])
    await open.nth(1).click()
    await expect(draftCard.getByTestId('message-file-error')).toHaveCount(0)
    await draftCard.getByTestId('message-send').click()
    await expect(page.getByTestId('message-draft-status')).toHaveText(`Sent to Bob Baker <bob@acme.test>: ${PLAN_DRAFT.title}`)
  } finally {
    await core.close()
  }
})

test('W2 a To approve row’s file previews from the Inbox, downloads from its right-click menu, and a failed download leaves the row waiting', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    const draft = core.addDraft({ title: 'Weekly numbers', agent: core.cloud.agents[0], sessionId: randomUUID(), sourceLabel: 'Weekly numbers schedule', files: [{ name: 'numbers.csv', text: 'week,revenue\n49,120\n' }] })
    await arrange(cinna, core)
    const page = cinna.page
    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible({ timeout: 30_000 })
    await openInbox(page)
    const row = page.getByTestId('inbox-draft-row')
    const open = row.getByTestId('message-draft-file-open')
    await expect(open).toHaveText([/^numbers\.csv/])
    await expect(open).toHaveAccessibleName('Preview numbers.csv')
    const saves = await stubSaveDialog(cinna)

    await open.click()
    await expect(page.getByTestId('preview-message-file-download')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('revenue', { exact: true }).first()).toBeVisible()
    expect(core.requests).toContain(`GET /api/v1/messages/drafts/${draft.id}/files/${draft.files[0].id}`)
    expect((await saves.calls()).asked).toEqual([])
    await page.getByRole('button', { name: 'Close preview', exact: true }).click()
    await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)

    await open.click({ button: 'right' })
    await page.getByTestId('message-file-download').click()
    await expect.poll(() => bytesAt(join(saves.folder, 'numbers.csv'))?.toString('utf8') ?? null).toBe('week,revenue\n49,120\n')
    await keep(page, row, 'inbox-row-files.png')

    core.flags.draftFileFailure = 500
    await open.click({ button: 'right' })
    await page.getByTestId('message-file-download').click()
    await expect(row.getByTestId('message-file-error')).toHaveText('numbers.csv: Couldn’t reach Cinna; check the connection and try again.')
    await expect(row.getByTestId('message-draft-card')).toBeVisible()
    await expect(row.getByTestId('message-send')).toBeEnabled()
    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible()
    expect((await saves.calls()).asked).toEqual(['numbers.csv'])
    expect(core.draftSends).toEqual([])
    expect(core.draftDeclines).toEqual([])
  } finally {
    await core.close()
  }
})

test('W4 an Open with agent refused as outside_content_unapproved says so, closes nothing and gives no chat the files', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    const message = core.add({ from: BOB, title: 'Q3 review notes', summary: 'Please look at the attached numbers.', files: [{ name: 'report.txt', text: 'Q3 revenue: 120\n' }] })
    await arrange(cinna, core)
    const page = cinna.page
    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible({ timeout: 30_000 })
    await openInbox(page)
    const received = inboxCard(page, 'Bob Baker', 'Q3 review notes')
    core.flags.openRefusal = 'outside_content_unapproved'
    await received.getByTestId('message-delegate').click()
    await page.getByRole('dialog', { name: 'Delegate to an agent', exact: true }).getByRole('button', { name: new RegExp(`^${AGENT}`) }).click()
    await expect(received.getByTestId('message-action-error')).toHaveText('This message is from another person; confirm it on Cinna before an agent opens it.')

    expect(core.opens).toHaveLength(1)
    await expect(received).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Delegate to an agent', exact: true })).toHaveCount(0)
    await expect(received.getByTestId('message-delegate')).toBeVisible()
    await expect(received.getByTestId('message-delegate')).not.toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible()
    // No chat opened: message.md is never attached anywhere (the card's own file chip is not it).
    await expect(page.getByRole('button', { name: 'Preview message.md', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible()
    expect(await page.evaluate(() => window.api.chat.list())).toEqual([])
    expect(core.cloud.sessions.size).toBe(0)
    expect(core.cloud.calls.filter((call) => call.method === 'message/stream')).toEqual([])
    expect(message.handledAt).toBeNull()
    await shot(page, 'step2-11-open-refused-outside-content.png')
  } finally {
    await core.close()
  }
})

test('W2 a scheduled run’s draft is a To approve row in the Inbox, counted in the badge, live over the socket, and approved from there', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    // A run nobody has a chat for here: its session is not bound to any local chat.
    const first = core.addDraft({ title: 'Weekly numbers', agent: core.cloud.agents[0], sessionId: randomUUID(), sourceLabel: 'Weekly numbers schedule', summary: 'The numbers for week 49.' })
    await arrange(cinna, core)
    const page = cinna.page
    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible({ timeout: 30_000 })
    await openInbox(page)
    const rows = page.getByTestId('inbox-draft-row')
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText('Message to approve')
    await expect(rows.first()).toContainText(`Weekly numbers schedule · `)
    await expect(rows.first().getByText('Weekly numbers schedule', { exact: false })).toHaveCount(1)
    await expect(rows.first().getByTestId('message-title')).toHaveText('Weekly numbers')
    await expect(rows.first().getByTestId('message-draft-card')).toBeVisible()

    await test.step('a draft created while the app runs arrives over the socket, not by the 60 s poll', async () => {
      await expect.poll(() => core.sockets.length, { timeout: 30_000 }).toBeGreaterThan(0)
      const second = core.addDraft({ title: 'Churn report', agent: core.cloud.agents[0], sessionId: randomUUID(), sourceLabel: 'Monthly churn schedule', summary: 'Churn for November.' })
      core.emit('user_message_draft_created', { draft_id: second.id, session_id: second.sessionId, status: 'pending' })
      await expect(rows).toHaveCount(2, { timeout: 15_000 })
      await expect(page.getByTestId('inbox-draft-row').filter({ hasText: 'Churn report' })).toContainText('Monthly churn schedule')
      await expect(page.getByRole('button', { name: 'Inbox — 2 waiting', exact: true })).toBeVisible()
      await shot(page, 'step2-5-inbox-to-approve.png')
    })

    await test.step('approve one from the Inbox: it is sent, the row keeps its settled line, the badge drops', async () => {
      const row = page.getByTestId('inbox-draft-row').filter({ hasText: 'Weekly numbers' })
      await row.getByTestId('message-send').click()
      await expect(row.getByTestId('message-draft-status')).toHaveText('Sent to Bob Baker <bob@acme.test>: Weekly numbers')
      expect(core.draftSends.map((send) => send.draftId)).toEqual([first.id])
      expect([...core.messages.values()].map((message) => message.title)).toEqual(['Weekly numbers'])
      await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible()
      // No chat here is bound to that session: nothing asked the agent for a follow-up.
      expect(core.cloud.calls.filter((call) => call.method === 'tasks/get')).toEqual([])
    })

    await test.step('Don’t send on the other row', async () => {
      const row = page.getByTestId('inbox-draft-row').filter({ hasText: 'Churn report' })
      await row.getByTestId('message-more-actions').click()
      // The menu is portaled: found from the page.
      await page.getByTestId('message-cancel').click()
      await expect(row.getByTestId('message-draft-status')).toHaveText('Not sent: Churn report')
      expect(core.draftDeclines).toHaveLength(1)
      await expect(page.getByRole('button', { name: 'Inbox', exact: true })).toBeVisible()
    })
  } finally {
    await core.close()
  }
})

test('W4 Open with agent and Make a task work for a cloud agent: core’s files, message.md first, the prefill unsent, the chat resumed', async ({ cinna }) => {
  test.setTimeout(240_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    const review = core.add({ from: BOB, title: 'Q3 review notes', summary: 'Please look at the attached numbers.', body: 'Sanity-check Q3.', files: [{ name: 'report.txt', text: 'Q3 revenue: 120\n' }, { name: 'data.csv', text: 'month,revenue\nJul,40\n' }] })
    const followUp = core.add({ from: BOB, title: 'Q4 outlook', summary: 'And the outlook, please.' })
    const rotate = core.add({ from: BOB, title: 'Rotate the staging keys', summary: 'Rotate them before Friday.', body: 'Use the runbook.' })
    const stuck = core.add({ from: BOB, title: 'Lunch on Thursday?', summary: 'Are you free for lunch on Thursday?' })
    const agentId = await arrange(cinna, core)
    const page = cinna.page
    await expect(page.getByRole('button', { name: 'Inbox — 4 waiting', exact: true })).toBeVisible({ timeout: 30_000 })
    await openInbox(page)
    expect(await page.evaluate(() => window.api.messages.agents())).toMatchObject([{ id: agentId, name: AGENT, kind: 'cloud' }])
    let chatId = ''

    await test.step('Open with agent: a new core session, the files as attachments, the composer prefilled, nothing sent', async () => {
      const message = inboxCard(page, 'Bob Baker', 'Q3 review notes')
      await message.getByTestId('message-delegate').click()
      const picker = page.getByRole('dialog', { name: 'Delegate to an agent', exact: true })
      await expect(picker.getByRole('button', { name: new RegExp(`^${AGENT}`) })).toContainText('Cinna')
      await shot(page, 'step2-6-open-with-cloud-agent-picker.png')
      await picker.getByRole('button', { name: new RegExp(`^${AGENT}`) }).click()
      const composer = page.getByRole('combobox', { name: /Type a message/ })
      await expect(composer).toBeVisible({ timeout: 30_000 })
      await expect(composer).toHaveValue(`Read message.md: Bob Baker sent it through Cinna. Tell me how you would take it from here.`)
      await expect(page.getByRole('button', { name: /^Preview (message\.md|report\.txt|data\.csv)$/ })).toHaveText([/message\.md/, /report\.txt/, /data\.csv/])
      expect(core.opens).toHaveLength(1)
      expect(core.opens[0]).toEqual({ messageId: review.id, body: { agent_id: core.cloud.agents[0].id } })
      expect(core.cloud.calls.filter((call) => call.method === 'message/stream')).toEqual([])
      expect(review.handledAt).not.toBeNull()
      const chats = await page.evaluate(() => window.api.chat.list())
      expect(chats).toHaveLength(1)
      chatId = chats[0].id
      await shot(page, 'step2-7-open-with-cloud-agent-chat.png')

      // The chat is bound to core's session: sending resumes it.
      const session = [...core.cloud.sessions.keys()][0]
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => core.cloud.calls.filter((call) => call.method === 'message/stream').length, { timeout: 60_000 }).toBe(1)
      expect(core.cloud.calls.find((call) => call.method === 'message/stream')?.sessionId).toBe(session)
      expect(core.cloud.sessions.size).toBe(1)
      await expect(page.getByRole('paragraph').filter({ hasText: 'Noted.' })).toBeVisible({ timeout: 30_000 })
    })

    await test.step('Delegate always opens a new chat: no session is handed to core, and the first chat is left alone', async () => {
      await openInbox(page)
      const message = inboxCard(page, 'Bob Baker', 'Q4 outlook')
      await message.getByTestId('message-delegate').click()
      await page.getByRole('dialog', { name: 'Delegate to an agent', exact: true }).getByRole('button', { name: new RegExp(`^${AGENT}`) }).click()
      await expect(page.getByRole('combobox', { name: /Type a message/ })).toHaveValue(/Bob Baker sent it/, { timeout: 30_000 })
      expect(core.opens).toHaveLength(2)
      expect(core.opens[1].messageId).toBe(followUp.id)
      expect(core.opens[1].body).toEqual({ agent_id: core.cloud.agents[0].id })
      const chats = await page.evaluate(() => window.api.chat.list())
      expect(chats).toHaveLength(2)
      expect(chats.map((chat) => chat.id)).toContain(chatId)
    })

    await test.step('a refusal is a sentence and closes nothing', async () => {
      await openInbox(page)
      const message = inboxCard(page, 'Bob Baker', 'Lunch on Thursday?')
      core.flags.openRefusal = 'session_not_usable'
      await message.getByTestId('message-delegate').click()
      await page.getByRole('dialog', { name: 'Delegate to an agent', exact: true }).getByRole('button', { name: new RegExp(`^${AGENT}`) }).click()
      await expect(message.getByTestId('message-action-error')).toHaveText('That chat can’t take it; pick a new chat.')
      expect(stuck.handledAt).toBeNull()
      await expect(message).toBeVisible()
    })

    await test.step('Make a task: core is asked, the card says it waits for confirmation on Cinna', async () => {
      await openInbox(page)
      const message = inboxCard(page, 'Bob Baker', 'Rotate the staging keys')
      await message.getByTestId('message-more').click()
      await page.getByTestId('message-menu-make-task').click()
      await page.getByRole('dialog', { name: 'Make a task for an agent', exact: true }).getByRole('button', { name: new RegExp(`^${AGENT}`) }).click()
      await expect(message.getByTestId('message-settled')).toContainText(`A Backlog task for ${AGENT} on Cinna; it runs once you confirm it there.`)
      expect(core.taskRequests).toEqual([{ messageId: rotate.id, body: { agent_id: core.cloud.agents[0].id } }])
      expect(rotate.handledAt).not.toBeNull()
    })
  } finally {
    await core.close()
  }
})

test('W9 a message’s file chips: a text file previews in the app and downloads from there, a binary one saves on click, right-click Download saves either; a reply dialog keeps typed text on an outside press', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x01])
    const report = 'Q3 revenue: 120\n'
    core.add({ from: BOB, title: 'Q3 files', summary: 'The Q3 numbers, and a bundle.', files: [{ name: 'report.txt', text: report }, { name: 'bundle.zip', data: zip }] })
    await arrange(cinna, core)
    const page = cinna.page
    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible({ timeout: 30_000 })
    await openInbox(page)
    const message = inboxCard(page, 'Bob Baker', 'Q3 files')
    const chips = message.getByTestId('message-file-chip')
    // The text file previews, the binary one only saves.
    await expect(chips).toHaveCount(2)
    await expect(chips.nth(0)).toHaveAccessibleName('Preview report.txt')
    await expect(chips.nth(1)).toHaveAccessibleName('Save bundle.zip')
    const saves = await stubSaveDialog(cinna)
    await shot(page, 'step2-12-file-chips.png')

    await test.step('click on a text file previews it in the app; Download in the preview saves it', async () => {
      await chips.nth(0).click()
      await expect(page.getByText(report.trim(), { exact: false }).first()).toBeVisible({ timeout: 30_000 })
      expect((await saves.calls()).asked).toEqual([])
      await page.getByTestId('preview-message-file-download').click()
      await expect.poll(() => bytesAt(join(saves.folder, 'report.txt'))?.toString('utf8') ?? null).toBe(report)
      expect((await saves.calls()).asked).toEqual(['report.txt'])
      await page.getByRole('button', { name: 'Close preview', exact: true }).click()
      await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)
    })

    await test.step('click on a binary file saves it without a preview', async () => {
      await chips.nth(1).click()
      await expect.poll(() => bytesAt(join(saves.folder, 'bundle.zip'))?.equals(zip) ?? null).toBe(true)
      expect((await saves.calls()).asked).toEqual(['report.txt', 'bundle.zip'])
      await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)
    })

    await test.step('right-click Download saves a previewable file without opening the preview', async () => {
      rmSync(join(saves.folder, 'report.txt'))
      await chips.nth(0).click({ button: 'right' })
      await page.getByTestId('message-file-download').click()
      await expect.poll(() => bytesAt(join(saves.folder, 'report.txt'))?.toString('utf8') ?? null).toBe(report)
      expect((await saves.calls()).asked).toEqual(['report.txt', 'bundle.zip', 'report.txt'])
      await expect(page.getByTestId('preview-message-file-download')).toHaveCount(0)
      await expect(page.getByTestId('message-file-download')).toHaveCount(0)
    })

    await test.step('a reply dialog keeps typed text on an outside press and Escape; Cancel closes it, nothing is sent', async () => {
      await message.getByTestId('message-more').click()
      await page.getByTestId('message-menu-reply').click()
      const dialog = page.getByTestId('message-reply-dialog')
      await dialog.getByTestId('message-reply-text').fill('Thanks, reading now.')
      await page.mouse.click(5, 5)
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('message-reply-text')).toHaveValue('Thanks, reading now.')
      await page.keyboard.press('Escape')
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('message-reply-text')).toHaveValue('Thanks, reading now.')
      await dialog.getByTestId('message-reply-cancel').click()
      await expect(dialog).toHaveCount(0)
      expect(core.posts).toHaveLength(0)
      await expect(message).toBeVisible()
      // Empty, Escape closes it.
      await message.getByTestId('message-more').click()
      await page.getByTestId('message-menu-reply').click()
      await expect(dialog).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
    })
  } finally {
    await core.close()
  }
})

test('W5 a reply to a message sent from a cloud session links back to the chat bound to that session', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 2, cloudAgents: [AGENT] })
  try {
    await arrange(cinna, core)
    const page = cinna.page
    const { sessionId } = await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [PLAN_DRAFT] })
    await card(page, PLAN_DRAFT.title).getByTestId('message-send').click()
    await expect(page.getByTestId('message-draft-status')).toHaveText(`Sent to Bob Baker <bob@acme.test>: ${PLAN_DRAFT.title}`)
    const sent = [...core.messages.values()][0]
    expect(sent.originSessionId).toBe(sessionId)

    // Bob answers; core names the session the original was drafted in. A reply to something drafted elsewhere has no chat here.
    core.add({ from: BOB, replyTo: sent.id, threadId: sent.threadId, title: `Re: ${PLAN_DRAFT.title}`, summary: 'Looks good, ship it.', replyToOriginSessionId: sent.originSessionId })
    core.add({ from: BOB, replyTo: sent.id, threadId: sent.threadId, title: 'Re: Re: elsewhere', summary: 'A reply to a chat on another computer.', replyToOriginSessionId: randomUUID() })
    await page.evaluate(() => window.api.messages.refresh())
    await openInbox(page)
    const linked = inboxCard(page, 'Bob Baker', `Re: ${PLAN_DRAFT.title}`)
    await expect(linked).toBeVisible({ timeout: 30_000 })
    await expect(inboxCard(page, 'Bob Baker', 'Re: Re: elsewhere')).toBeVisible()
    await expect(inboxCard(page, 'Bob Baker', 'Re: Re: elsewhere').getByTestId('message-origin-chat')).toHaveCount(0)
    await expect(linked.getByTestId('message-origin-chat')).toBeVisible()
    await shot(page, 'step2-8-inbox-reply-origin.png')
    await linked.getByTestId('message-origin-chat').click()
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toHaveCount(0)
    await expect(page.getByRole('paragraph').filter({ hasText: PROMPT })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('message-draft-status')).toHaveText(`Sent to Bob Baker <bob@acme.test>: ${PLAN_DRAFT.title}`)
  } finally {
    await core.close()
  }
})

test('W8 a core that advertises messages: 1 gets no draft request, no card and no cloud agent in Open with agent; its Inbox is step 1’s', async ({ cinna }) => {
  test.setTimeout(180_000)
  const core = await fakeUserMessagesCore({ messages: true, level: 1, cloudAgents: [AGENT] })
  try {
    core.add({ from: BOB, title: 'Q3 review notes', summary: 'Please look at the attached numbers.' })
    await arrange(cinna, core)
    const page = cinna.page
    expect(await page.evaluate(() => window.api.messages.support())).toEqual({ supported: true, level: 1, instanceName: 'Acme Labs' })

    // An agent’s turn that names a draft anyway (a mismatched core): the part’s own line, no card.
    await chatWithAgent(cinna, core, { text: 'I prepared the plan for Bob.', drafts: [PLAN_DRAFT] })
    await expect(page.getByTestId('message-draft-line')).toHaveText(`Message to approve: ${PLAN_DRAFT.title}`)
    await expect(page.getByTestId('message-draft-card')).toHaveCount(0)
    await expect(page.getByRole('group', { name: /^Message to send:/ })).toHaveCount(0)
    await page.evaluate(() => window.api.messages.refresh())

    await expect(page.getByRole('button', { name: 'Inbox — 1 waiting', exact: true })).toBeVisible({ timeout: 30_000 })
    await openInbox(page)
    await expect(page.getByTestId('inbox-user-message')).toHaveCount(1)
    await expect(page.getByTestId('inbox-draft-row')).toHaveCount(0)
    await expect(page.getByTestId('inbox-messages-toggle')).toHaveText('Messages')
    // No folder agent, and no cloud agent offered at step 1.
    const message = inboxCard(page, 'Bob Baker', 'Q3 review notes')
    await message.getByTestId('message-delegate').click()
    await expect(page.getByRole('dialog', { name: 'Delegate to an agent', exact: true }).getByText('None of your agents can take a message.')).toBeVisible()
    expect(await page.evaluate(() => window.api.messages.agents())).toEqual([])

    expect(core.requests.filter((request) => request.includes('/messages/drafts'))).toEqual([])
    expect(core.requests.filter((request) => /\/messages\/[0-9a-f-]{36}\/(open|task)/.test(request))).toEqual([])
    expect(core.requests.some((request) => request.startsWith('GET /api/v1/messages/?box=inbox'))).toBe(true)
  } finally {
    await core.close()
  }
})
