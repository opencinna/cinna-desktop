import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { linkLiveCinnaProfile } from '../fixtures/liveCinnaLink'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import { scriptAcpEngine, SCRIPT_MODEL } from '../fixtures/scriptAcpEngine'

/**
 * User messages against a **real** local cinna-core, two users: A signs into
 * the app, B is driven over REST (V4, and the round trip of V3/V7).
 *
 * ```
 * set -a; source <file holding the local credentials>; set +a
 * CINNA_E2E_EMAIL="$CINNA_LOCAL_ADMIN_EMAIL" CINNA_E2E_PASSWORD="$CINNA_LOCAL_ADMIN_PASSWORD" \
 * CINNA_E2E_USER_EMAIL="$CINNA_LOCAL_USER_EMAIL" CINNA_E2E_USER_PASSWORD="$CINNA_LOCAL_USER_PASSWORD" \
 * CINNA_E2E_SERVER_URL=http://localhost:8000 make e2e-integration-messages
 * ```
 *
 * Skips unless `CINNA_E2E_INTEGRATION=1` and all five variables are set.
 * Nothing is billed: A's agent is the scripted ACP agent.
 *
 * ## What is real
 *
 * Core's discovery, its login for both users, user search, the multipart send
 * with its `client_ref`, the box lists and deltas, PATCH, threads and file
 * bytes. The desktop: the profile's discovery gate, the sync of A's Inbox, the
 * badge, the desktop-notification path (under the harness main logs one line
 * instead of showing the OS notification: `desktop notification suppressed
 * under the test harness`, read through `logger.getAll()`), the card, Reply,
 * the approval card of `messages_send`, and the origin-chat link.
 *
 * A's session is the owner token minted by `/login/access-token`, written into
 * the sandbox profile (`linkLiveCinnaProfile`); no OAuth runs.
 *
 * ## Step 2 (drafts, `messages: 2`)
 *
 * The second test mints an account CLI token for A through the API (an
 * account setup token, then the one-time exchange, as `cinna account setup`
 * does), prepares drafts through core's CLI route
 * (`POST /cli/account/messages/drafts`), and approves or declines them in the
 * desktop. Then Open with agent on one of A's own cloud agents when one with
 * a running environment exists (core only copies the files and creates a
 * session; no turn runs, nothing is billed). The token is revoked at the end.
 *
 * ## Make a task, mute, replay
 *
 * Make a task from a card on one of A's own cloud agents: core's Backlog task
 * with `outside_origin`, never executed, deleted by its id. Mute (V8) runs with
 * the app signed in as **B**, the recipient: B mutes A from a card, A sends
 * over REST, core files B's copy as archived and the app neither counts nor
 * announces it; B's mute of A is removed again, and the test skips rather than
 * touch a mute that was already there. Replay (V2) is REST only.
 *
 * ## Cleanup
 *
 * Every title carries a per-run tag. At the end (and whatever the outcome)
 * each user's copy of every message with that tag, in every box, is deleted
 * with `DELETE /messages/{id}` — core keeps the other person's copy, so both
 * sides are done. Nothing else on the account is touched.
 *
 * ## What it does not prove
 *
 * The email core sends (no mail server here), a third user's 404: core's own
 * tests. The OS notification itself. That core refuses to execute the task
 * without `approve_outside_content` (trying would start a billed run if it
 * did not).
 */

const config = liveCinnaConfig()
const USER_EMAIL = (process.env.CINNA_E2E_USER_EMAIL ?? '').trim()
const USER_PASSWORD = process.env.CINNA_E2E_USER_PASSWORD ?? ''
const configured = process.env.CINNA_E2E_INTEGRATION === '1' && config !== null && USER_EMAIL !== '' && USER_PASSWORD !== ''

const AGENT = 'Messages Courier'
const CHAT = 'Send the courier note to the other user.'
const NOTICE = 'desktop notification suppressed under the test harness'
const SHOTS = '/tmp/cinna-live/shots/user-messages'

interface Person { id: string; email: string; name: string }
type Json = Record<string, any>

async function rest(base: string, token: string, method: string, path: string, init: { json?: unknown; form?: FormData } = {}): Promise<{ status: number; body: any; bytes: Buffer }> {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: init.form ?? (init.json !== undefined ? JSON.stringify(init.json) : undefined)
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  let body: any = null
  try { body = JSON.parse(bytes.toString('utf8')) } catch { /* a file */ }
  return { status: response.status, body, bytes }
}

async function whoAmI(base: string, token: string): Promise<Person> {
  const answer = await rest(base, token, 'GET', '/users/me')
  expect(answer.status).toBe(200)
  const email = String(answer.body.email)
  const name = typeof answer.body.full_name === 'string' && answer.body.full_name.trim() ? answer.body.full_name.trim() : email
  return { id: String(answer.body.id), email, name }
}

/** B (or anyone) sends over REST, the way the web client does. */
async function restSend(
  base: string,
  token: string,
  input: { recipient: Person; title: string; summary: string; body?: string; replyTo?: string; files?: Array<{ name: string; text: string }> }
): Promise<Json> {
  const form = new FormData()
  form.set('payload', JSON.stringify({
    client_ref: randomUUID(),
    recipient_id: input.recipient.id,
    title: input.title,
    summary: input.summary,
    body: input.body ?? '',
    ...(input.replyTo ? { reply_to: input.replyTo } : {})
  }))
  for (const file of input.files ?? []) form.append('files', new Blob([file.text]), file.name)
  const answer = await rest(base, token, 'POST', '/messages/', { form })
  expect(answer.status, JSON.stringify(answer.body)).toBe(201)
  return answer.body
}

async function listBox(base: string, token: string, box: 'inbox' | 'sent' | 'archived'): Promise<{ data: Json[]; waiting_count: number }> {
  const answer = await rest(base, token, 'GET', `/messages/?box=${box}&limit=100`)
  expect(answer.status).toBe(200)
  return answer.body
}

/** Delete this user's copy of every message of this run, in every box. */
async function sweep(base: string, token: string, tag: string): Promise<void> {
  for (const box of ['inbox', 'sent', 'archived'] as const) {
    const { data } = await listBox(base, token, box).catch(() => ({ data: [] as Json[] }))
    for (const message of data) {
      if (String(message.title).includes(tag)) await rest(base, token, 'DELETE', `/messages/${message.id}`).catch(() => undefined)
    }
  }
}

async function shot(page: Page, file: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, file), animations: 'disabled' })
}

function inboxCard(page: Page, sender: string, title: string): Locator {
  return page.getByRole('article', { name: `Message from ${sender}: ${title}`, exact: true })
}

/**
 * An account with Cloud Sync data this new device cannot read is offered a
 * restore dialog shortly after sign-in, over everything. Wait for it and say
 * Not now; an account without one gets no dialog and no wait.
 */
async function dismissSyncPrompt(page: Page): Promise<void> {
  const state = await page.evaluate(() => window.api.sync.getState())
  if (state.disconnected || !state.initialized || !state.locked || state.status === 'offline') return
  const notNow = page.getByRole('button', { name: 'Not now', exact: true })
  await notNow.click()
  await expect(notNow).toHaveCount(0)
}

async function openInbox(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Inbox/ }).click()
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible()
}

test.describe('user messages, two users on a real local core', () => {
  test.skip(!configured, 'set CINNA_E2E_INTEGRATION=1 and CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD / CINNA_E2E_USER_EMAIL / CINNA_E2E_USER_PASSWORD (make e2e-integration-messages)')

  test('V4 a message from B counts in A’s badge and raises the notification; A replies from the card; A’s agent sends to B, B replies, A sees it linked to the chat', async ({ cinna }) => {
    test.setTimeout(300_000)
    const live = config as LiveCinnaConfig
    const base = live.serverUrl
    const checked = await preflight(live)
    test.skip(!checked.ok, checked.ok ? '' : checked.reason)
    expect((checked as { discovery: { messages?: number } }).discovery.messages, 'this core does not advertise messages').toBeGreaterThanOrEqual(1)

    const tokenA = await signIn(live)
    const tokenB = await signIn({ ...live, email: USER_EMAIL, password: USER_PASSWORD })
    const [a, b] = [await whoAmI(base, tokenA), await whoAmI(base, tokenB)]
    expect(a.id).not.toBe(b.id)
    const tag = `E2E-${randomBytes(4).toString('hex')}`
    const fake = await scriptAcpEngine()
    try {
      // ---- arrange: A's app, one agent with a file, a chat waiting on its first prompt -------------------------
      await cinna.skipOnboarding()
      await fake.install(cinna)
      await cinna.page.evaluate(async ({ host, model }) => {
        await window.api.settings.set('autoChatTitles', false)
        const provider = await window.api.providers.upsert({ type: 'ollama', name: 'Messages fixture', baseUrl: host, enabled: true })
        await window.api.chatModes.upsert({ name: 'Default', providerId: provider.id, modelId: model, isDefault: true })
      }, { host: fake.host, model: SCRIPT_MODEL })
      const root = await addAgentRoot(cinna)
      const agent = await createFolderAgent(cinna, root, AGENT, AGENT)
      const courierFile = join(agent.path, 'files/courier.txt')
      mkdirSync(dirname(courierFile), { recursive: true })
      writeFileSync(courierFile, `Courier note ${tag}\n`)
      await linkLiveCinnaProfile(cinna, live, tokenA)
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await cinna.page.evaluate(() => window.api.localAgents.rescan())
      await expect.poll(() => cinna.page.evaluate(() => window.api.messages.support()), { timeout: 30_000 }).toMatchObject({ supported: true })
      await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
      await answerAgentsFolder(cinna)
      await cinna.page.getByRole('button', { name: `Start a new chat with ${AGENT}` }).click()
      const input = cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
      await input.fill(CHAT)
      await input.press('Enter')
      await expect.poll(() => fake.calls.length, { timeout: 60_000 }).toBe(1)
      const chatId = (await cinna.page.evaluate(() => window.api.chat.list())).find((row) => row.title === CHAT)!.id

      const waitingOnCore = async (): Promise<number> => (await listBox(base, tokenA, 'inbox')).waiting_count
      const waitingInApp = (): Promise<number> => cinna.page.evaluate(async () => (await window.api.inbox.list()).userMessages?.length ?? 0)
      const notices = async (): Promise<Array<Record<string, string>>> =>
        (await cinna.page.evaluate(() => window.api.logger.getAll()))
          .filter((entry) => entry.scope === 'notifications' && entry.message === NOTICE)
          .map((entry) => entry.data as Record<string, string>)

      const title = `${tag} courier files`
      const summary = `Summary of ${tag}: please read the attached.`
      const body = `Body of ${tag}: details only the receiving agent reads.`
      let original: Json = {}

      await test.step('B sends A a message with a file: the app’s first read is past, then the badge counts it and the notification fires (sender, title only)', async () => {
        // A first message makes sure the app has read A's Inbox once: only what arrives after that is announced.
        await restSend(base, tokenB, { recipient: a, title: `${tag} primer`, summary: 'First.' })
        await expect.poll(async () => {
          await cinna.page.evaluate(() => window.api.messages.refresh())
          return (await cinna.page.evaluate(() => window.api.inbox.list())).userMessages?.some((message) => message.title === `${tag} primer`)
        }, { timeout: 60_000 }).toBe(true)
        const announcedBefore = (await notices()).length

        original = await restSend(base, tokenB, { recipient: a, title, summary, body, files: [{ name: 'brief.txt', text: `Brief ${tag}\n` }] })
        await expect.poll(async () => {
          await cinna.page.evaluate(() => window.api.messages.refresh())
          return (await cinna.page.evaluate(() => window.api.inbox.list())).userMessages?.some((message) => message.title === title)
        }, { timeout: 60_000 }).toBe(true)

        // The badge is core's own count of what waits.
        const expected = await waitingOnCore()
        await expect(cinna.page.getByRole('button', { name: `Inbox — ${expected} waiting`, exact: true })).toBeVisible({ timeout: 30_000 })
        expect(await waitingInApp()).toBe(expected)

        // Main's own line, with the content the OS notification would carry.
        await expect.poll(async () => (await notices()).filter((notice) => notice.messageId === original.id).length, { timeout: 30_000 }).toBe(1)
        const notice = (await notices()).find((entry) => entry.messageId === original.id)!
        expect(notice).toMatchObject({ kind: 'user_message', title: b.name, body: title })
        // Never the summary, the brief or a file name.
        const logged = JSON.stringify(notice)
        for (const secret of [summary, body, 'brief.txt', `Brief ${tag}`]) expect(logged).not.toContain(secret)
        // One per arrival: the primer was the first read's, this is the only new one.
        expect((await notices()).length).toBe(announcedBefore + 1)
      })

      await test.step('the card shows who, what and the file; Reply from it reaches B with reply_to and settles the original', async () => {
        await openInbox(cinna.page)
        const card = inboxCard(cinna.page, b.name, title)
        await expect(card).toBeVisible({ timeout: 30_000 })
        await expect(card).toContainText(summary)
        await expect(card.getByTestId('message-file-chip')).toContainText('brief.txt')
        await shot(cinna.page, '8-integration-inbox-card.png')
        await card.getByTestId('message-more').click()
        await cinna.page.getByTestId('message-menu-reply').click()
        await cinna.page.getByTestId('message-reply-text').fill(`Got it, ${tag}.`)
        await cinna.page.getByTestId('message-reply-send').click()
        await expect(card.getByTestId('message-settled')).toHaveText(`Reply sent to ${b.name === b.email ? b.email : `${b.name} <${b.email}>`}.`, { timeout: 30_000 })

        const inboxOfB = (await listBox(base, tokenB, 'inbox')).data
        const reply = inboxOfB.find((message) => message.reply_to === original.id)
        expect(reply, JSON.stringify(inboxOfB.map((m) => m.title))).toBeTruthy()
        expect(reply).toMatchObject({ title: `Re: ${title}`, summary: `Got it, ${tag}.`, thread_id: original.thread_id })
        expect(reply!.sender.id).toBe(a.id)
        // Core marked the original handled for A.
        const mine = (await listBox(base, tokenA, 'inbox')).data.find((message) => message.id === original.id)
        expect(mine?.handled_at, 'the original is handled for A').toBeTruthy()
      })

      await test.step('A’s agent sends to B through the card; B reads text and bytes over REST', async () => {
        const call = { to: b.email, title: `${tag} from the agent`, summary: `Agent summary ${tag}.`, body: `Agent brief ${tag}.`, files: ['files/courier.txt'] }
        fake.calls[0].release({ tools: [{ name: 'messages_send', args: call }] })
        await cinna.page.getByRole('button', { name: 'Chats', exact: true }).click()
        const card = cinna.page.getByRole('group', { name: `Message to send: ${call.title}`, exact: true })
        await expect(card).toBeVisible({ timeout: 30_000 })
        await expect(card.getByTestId('message-recipient')).toHaveText(`${b.name === b.email ? b.email : `${b.name} ${b.email}`}`)
        // Nothing has reached core before Send.
        expect((await listBox(base, tokenB, 'inbox')).data.some((message) => message.title === call.title)).toBe(false)
        expect(fake.tools).toHaveLength(0)
        await card.getByTestId('message-send').click()
        await expect.poll(() => fake.tools.length, { timeout: 60_000 }).toBe(1)
        const result = JSON.parse((fake.tools[0].params.results as { result: { content: { text?: string }[] } }[])[0].result.content[0].text ?? '{}')
        expect(result.status).toBe('sent')

        const received = (await listBox(base, tokenB, 'inbox')).data.find((message) => message.title === call.title)
        expect(received, 'B has it').toBeTruthy()
        expect(received!.sender.id).toBe(a.id)
        const one = await rest(base, tokenB, 'GET', `/messages/${received!.id}`)
        expect(one.body).toMatchObject({ body: call.body, summary: call.summary })
        expect(one.body.files.map((file: Json) => file.name)).toEqual(['files/courier.txt'])
        const bytes = await rest(base, tokenB, 'GET', `/messages/${received!.id}/files/${one.body.files[0].id}`)
        expect(bytes.status).toBe(200)
        expect(bytes.bytes.toString('utf8')).toBe(`Courier note ${tag}\n`)
        original = received!
        fake.tools[0].release({ text: 'Sent to the other user.' })
        await expect(cinna.page.getByText('Sent to the other user.', { exact: true })).toBeVisible({ timeout: 30_000 })
      })

      await test.step('B replies with reply_to: A sees the reply on the thread, linked to the chat it was sent from', async () => {
        await restSend(base, tokenB, { recipient: a, title: `Re: ${tag} from the agent`, summary: `Thanks ${tag}.`, replyTo: original.id })
        await expect.poll(async () => {
          await cinna.page.evaluate(() => window.api.messages.refresh())
          return (await cinna.page.evaluate(() => window.api.inbox.list())).userMessages?.some((message) => message.replyTo === original.id && message.originChatId === chatId)
        }, { timeout: 60_000 }).toBe(true)
        await openInbox(cinna.page)
        const card = inboxCard(cinna.page, b.name, `Re: ${tag} from the agent`)
        await expect(card).toBeVisible({ timeout: 30_000 })
        await expect(card.getByTestId("message-origin-chat")).toBeVisible()
        await shot(cinna.page, '9-integration-reply-linked.png')
        await card.getByTestId('message-origin-chat').click()
        await expect(cinna.page.getByRole('paragraph').filter({ hasText: CHAT })).toBeVisible({ timeout: 30_000 })
        await expect(cinna.page.locator('[data-message-tool="sent"]')).toContainText('Sent to ')
      })
      expect(fake.unexpected).toEqual([])
    } finally {
      await fake.close()
      // Both sides, every box, only this run's tag.
      await sweep(base, tokenA, tag)
      await sweep(base, tokenB, tag)
    }
  })
  test('W6 a draft prepared through the CLI route is in A’s Inbox; Send reaches B, Don’t send reaches nobody and a second answer is refused; Open with agent on a cloud agent', async ({ cinna }) => {
    test.setTimeout(300_000)
    const live = config as LiveCinnaConfig
    const base = live.serverUrl
    const checked = await preflight(live)
    test.skip(!checked.ok, checked.ok ? '' : checked.reason)
    test.skip(((checked as { discovery: { messages?: number } }).discovery.messages ?? 0) < 2, 'this core does not advertise messages: 2')

    const tokenA = await signIn(live)
    const tokenB = await signIn({ ...live, email: USER_EMAIL, password: USER_PASSWORD })
    const [a, b] = [await whoAmI(base, tokenA), await whoAmI(base, tokenB)]
    const tag = `E2E-${randomBytes(4).toString('hex')}`
    const draftIds: string[] = []
    const sessionIds: string[] = []
    let cliTokenId: string | null = null
    try {
      // ---- an account CLI token for A, minted the way `cinna account setup` does ---------------------------
      const before = new Set(((await rest(base, tokenA, 'GET', '/cli/account/tokens')).body?.data ?? []).map((row: Json) => String(row.id)))
      const setup = await rest(base, tokenA, 'POST', '/cli/account/setup-tokens')
      expect(setup.status, 'A may mint an account setup token (agent-developer or admin)').toBe(200)
      const exchanged = await fetch(`${base}/api/cli-setup/account/${encodeURIComponent(String(setup.body.token))}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ machine_name: `e2e ${tag}` })
      })
      expect(exchanged.status).toBe(200)
      const cliToken = String((await exchanged.json()).account_token)
      expect(cliToken.length).toBeGreaterThan(20)
      const after = (await rest(base, tokenA, 'GET', '/cli/account/tokens')).body?.data ?? []
      cliTokenId = after.map((row: Json) => String(row.id)).find((id: string) => !before.has(id)) ?? null

      const prepare = async (title: string, summary: string, file?: { name: string; text: string }): Promise<string> => {
        const form = new FormData()
        form.set('payload', JSON.stringify({ to: b.email, title, summary, body: `Brief ${tag}.` }))
        if (file) form.append('files', new Blob([file.text]), file.name)
        const answer = await rest(base, cliToken, 'POST', '/cli/account/messages/drafts', { form })
        expect(answer.status, JSON.stringify(answer.body)).toBe(201)
        expect(answer.body.status).toBe('pending')
        draftIds.push(String(answer.body.draft_id))
        return String(answer.body.draft_id)
      }
      const cliStatus = async (id: string): Promise<string> => String((await rest(base, cliToken, 'GET', `/cli/account/messages/drafts/${id}`)).body?.status)

      // ---- arrange: A's app, signed in, no agent of its own --------------------------------------------------
      await cinna.skipOnboarding()
      await linkLiveCinnaProfile(cinna, live, tokenA)
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await expect.poll(() => cinna.page.evaluate(() => window.api.messages.support()), { timeout: 30_000 }).toMatchObject({ supported: true, level: 2 })
      const page = (): Page => cinna.page
      const refreshUntilDraft = async (id: string): Promise<void> => {
        await expect.poll(async () => {
          await page().evaluate(() => window.api.messages.refresh())
          return (await page().evaluate(() => window.api.inbox.list())).drafts?.some((draft) => draft.id === id)
        }, { timeout: 60_000 }).toBe(true)
      }
      const rowOf = (title: string): Locator => page().getByTestId('inbox-draft-row').filter({ hasText: title })

      await test.step('a CLI draft is a To approve row; nothing has reached B', async () => {
        const title = `${tag} cli plan`
        const id = await prepare(title, `Summary ${tag}.`, { name: 'plan.txt', text: `Plan ${tag}\n` })
        expect(await cliStatus(id)).toBe('pending')
        await refreshUntilDraft(id)
        await openInbox(page())
        const row = rowOf(title)
        await expect(row).toBeVisible({ timeout: 30_000 })
        await expect(row).toContainText('Message to approve')
        await expect(row.getByTestId('message-recipient')).toContainText(b.email)
        await expect(row.getByTestId('message-title')).toHaveText(title)
        await expect(row.getByTestId('message-file')).toHaveCount(1)
        await expect(row.getByTestId('message-storage-note')).toBeVisible()
        await shot(page(), 'step2-9-integration-to-approve.png')
        expect((await listBox(base, tokenB, 'inbox')).data.some((message) => String(message.title).includes(tag))).toBe(false)
      })

      await test.step('Send from the desktop: B receives it with its file, the CLI’s status reads sent', async () => {
        const title = `${tag} cli plan`
        const row = rowOf(title)
        await row.getByTestId('message-send').click()
        await expect(row.getByTestId('message-draft-status')).toContainText(`Sent to ${b.name === b.email ? b.email : b.name}: ${title}`, { timeout: 30_000 })
        const received = (await listBox(base, tokenB, 'inbox')).data.find((message) => message.title === title)
        expect(received, 'B has it').toBeTruthy()
        expect(received!.sender.id).toBe(a.id)
        const one = await rest(base, tokenB, 'GET', `/messages/${received!.id}`)
        expect(one.body).toMatchObject({ summary: `Summary ${tag}.`, body: `Brief ${tag}.` })
        expect(one.body.files.map((file: Json) => file.name)).toEqual(['plan.txt'])
        const bytes = await rest(base, tokenB, 'GET', `/messages/${received!.id}/files/${one.body.files[0].id}`)
        expect(bytes.bytes.toString('utf8')).toBe(`Plan ${tag}\n`)
        expect(await cliStatus(draftIds[0])).toBe('sent')
        await shot(page(), 'step2-10-integration-sent.png')
      })

      await test.step('Don’t send: nothing reaches B; answering it again is refused as draft_not_pending', async () => {
        const title = `${tag} cli second`
        const id = await prepare(title, `Second ${tag}.`)
        await refreshUntilDraft(id)
        await openInbox(page())
        const row = rowOf(title)
        await expect(row).toBeVisible({ timeout: 30_000 })
        await row.getByTestId('message-more-actions').click()
        // The menu is portaled: found from the page.
        await page().getByTestId('message-cancel').click()
        await expect(row.getByTestId('message-draft-status')).toHaveText(`Not sent: ${title}`, { timeout: 30_000 })
        expect(await cliStatus(id)).toBe('declined')
        expect((await listBox(base, tokenB, 'inbox')).data.some((message) => message.title === title)).toBe(false)
        const again = await page().evaluate((draftId) => window.api.messages.sendDraft(draftId), id)
        expect(again).toMatchObject({ ok: false, code: 'draft_not_pending', message: 'It was already answered somewhere else.' })
        const declinedAgain = await page().evaluate((draftId) => window.api.messages.declineDraft(draftId), id)
        // Declining a declined draft is core's idempotent answer, not a refusal; the draft stays declined.
        expect(declinedAgain).toMatchObject({ ok: true, draft: { status: 'declined' } })
        expect(await cliStatus(id)).toBe('declined')
      })

      await test.step('Open with agent on one of A’s cloud agents: core’s files, message.md first, the prefill unsent', async () => {
        // A cloud agent of A's own whose environment is running: core only copies the files and makes a session.
        const targets: Json[] = (await rest(base, tokenA, 'GET', '/external/agents')).body?.targets ?? []
        const running = new Set<string>(((await rest(base, tokenA, 'GET', '/agents/?limit=100')).body?.data ?? []).filter((row: Json) => row.active_environment_id).map((row: Json) => String(row.id)))
        const target = targets.find((row) => row.target_type === 'agent' && !row.metadata?.bundle_uuid && !row.metadata?.is_publisher_install && running.has(String(row.target_id)))
        test.skip(!target, 'none of A’s own agents has a running environment, so there is nothing to open a message with')
        const agentName = String(target!.name)
        const title = `${tag} to open`
        const original = await restSend(base, tokenB, { recipient: a, title, summary: `Open me ${tag}.`, body: `Details ${tag}.`, files: [{ name: 'brief.txt', text: `Brief ${tag}\n` }] })
        expect(await page().evaluate(() => window.api.agents.syncRemote())).toMatchObject({ success: true })
        await expect.poll(async () => {
          await page().evaluate(() => window.api.messages.refresh())
          return (await page().evaluate(() => window.api.inbox.list())).userMessages?.some((message) => message.id === original.id)
        }, { timeout: 60_000 }).toBe(true)
        await openInbox(page())
        const card = inboxCard(page(), b.name, title)
        await expect(card).toBeVisible({ timeout: 30_000 })
        await card.getByTestId('message-delegate').click()
        const picker = page().getByRole('dialog', { name: 'Delegate to an agent', exact: true })
        await expect(picker).toBeVisible()
        await shot(page(), 'step2-11-integration-open-picker.png')
        await picker.getByRole('button', { name: new RegExp(`^${agentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).click()
        const composer = page().getByRole('combobox', { name: /Type a message/ })
        await expect(composer).toBeVisible({ timeout: 60_000 })
        await expect(composer).not.toHaveValue('')
        await expect(page().getByRole('button', { name: /^Preview message\.md$/ })).toBeVisible()
        await expect(page().getByRole('button', { name: /^Preview brief\.txt$/ })).toBeVisible()
        const previews = await page().getByRole('button', { name: /^Preview / }).allTextContents()
        expect(previews[0]).toContain('message.md')
        // Core marked it handled for A; nothing was sent to the agent.
        const mine = (await listBox(base, tokenA, 'inbox')).data.find((message) => message.id === original.id)
        expect(mine?.handled_at, 'the original is handled for A').toBeTruthy()
        const chat = (await page().evaluate(() => window.api.chat.list()))[0]
        expect(chat, 'a chat was made').toBeTruthy()
        // Remember core's session for cleanup: the chat's title is the message's title.
        const sessions = (await rest(base, tokenA, 'GET', '/sessions/?limit=100')).body?.data ?? []
        for (const row of sessions) if (String(row.title ?? '').includes(tag)) sessionIds.push(String(row.id))
        expect(sessionIds.length, 'core made a session titled after the message').toBeGreaterThan(0)
        await shot(page(), 'step2-12-integration-open-chat.png')
      })
    } finally {
      // Whatever the outcome: pending drafts declined, sessions and the token removed, both sides' messages swept.
      for (const id of draftIds) await rest(base, tokenA, 'POST', `/messages/drafts/${id}/decline`).catch(() => undefined)
      for (const id of sessionIds) await rest(base, tokenA, 'DELETE', `/sessions/${id}`).catch(() => undefined)
      if (cliTokenId) await rest(base, tokenA, 'DELETE', `/cli/account/tokens/${cliTokenId}`).catch(() => undefined)
      await sweep(base, tokenA, tag)
      await sweep(base, tokenB, tag)
    }
  })

  test('Make a task for a cloud agent: core has a Backlog task with outside_origin, not run', async ({ cinna }) => {
    test.setTimeout(240_000)
    const live = config as LiveCinnaConfig
    const base = live.serverUrl
    const checked = await preflight(live)
    test.skip(!checked.ok, checked.ok ? '' : checked.reason)
    test.skip(((checked as { discovery: { messages?: number } }).discovery.messages ?? 0) < 2, 'this core does not advertise messages: 2')

    const tokenA = await signIn(live)
    const tokenB = await signIn({ ...live, email: USER_EMAIL, password: USER_PASSWORD })
    const [a, b] = [await whoAmI(base, tokenA), await whoAmI(base, tokenB)]
    const tag = `E2E-${randomBytes(4).toString('hex')}`
    const title = `${tag} to task`
    const tasksNamed = async (): Promise<Json[]> => {
      const answer = await rest(base, tokenA, 'GET', '/tasks/?limit=100')
      expect(answer.status).toBe(200)
      return (answer.body.data as Json[]).filter((task) => task.title === title)
    }
    const taskIds = new Set<string>()
    try {
      await cinna.skipOnboarding()
      await linkLiveCinnaProfile(cinna, live, tokenA)
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await expect.poll(() => cinna.page.evaluate(() => window.api.messages.support()), { timeout: 30_000 }).toMatchObject({ supported: true, level: 2 })
      expect(await cinna.page.evaluate(() => window.api.agents.syncRemote())).toMatchObject({ success: true })
      const cloud = (await cinna.page.evaluate(() => window.api.messages.agents())).filter((agent) => agent.kind === 'cloud')
      test.skip(cloud.length === 0, 'A owns no cloud agent the app offers for Make a task')
      const agent = cloud[0]
      const coreAgentId = (await cinna.page.evaluate(() => window.api.agents.list())).find((row) => row.id === agent.id)?.remoteTargetId
      expect(coreAgentId, 'the cloud agent names its core agent').toBeTruthy()

      const original = await restSend(base, tokenB, { recipient: a, title, summary: `Do this ${tag}.`, body: `Steps ${tag}.`, files: [{ name: 'brief.txt', text: `Brief ${tag}\n` }] })
      await expect.poll(async () => {
        await cinna.page.evaluate(() => window.api.messages.refresh())
        return (await cinna.page.evaluate(() => window.api.inbox.list())).userMessages?.some((message) => message.id === original.id)
      }, { timeout: 60_000 }).toBe(true)
      expect(await tasksNamed()).toEqual([])

      await openInbox(cinna.page)
      const card = inboxCard(cinna.page, b.name, title)
      await expect(card).toBeVisible({ timeout: 30_000 })
      await card.getByTestId('message-more').click()
      await cinna.page.getByTestId('message-menu-make-task').click()
      await cinna.page.getByRole('dialog', { name: 'Make a task for an agent', exact: true })
        .getByRole('button', { name: new RegExp(`^${agent.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).click()
      await expect(card.getByTestId('message-settled')).toContainText(`A Backlog task for ${agent.name} on Cinna; it runs once you confirm it there.`, { timeout: 60_000 })
      await shot(cinna.page, 'step2-13-integration-make-task.png')

      const tasks = await tasksNamed()
      for (const task of tasks) taskIds.add(String(task.id))
      expect(tasks).toHaveLength(1)
      const task = (await rest(base, tokenA, 'GET', `/tasks/${tasks[0].id}`)).body
      expect(task).toMatchObject({ title, status: 'new', outside_origin: true, selected_agent_id: coreAgentId })
      expect(task.session_id ?? null, 'no session: nothing ran').toBeNull()
      const mine = (await listBox(base, tokenA, 'inbox')).data.find((message) => message.id === original.id)
      expect(mine?.handled_at, 'the original is handled for A').toBeTruthy()
    } finally {
      // Only tasks carrying this run's exact title.
      for (const task of await tasksNamed().catch(() => [] as Json[])) taskIds.add(String(task.id))
      for (const id of taskIds) {
        const removed = await rest(base, tokenA, 'DELETE', `/tasks/${id}`)
        expect.soft(removed.status, 'the task made by this test is deleted').toBe(200)
      }
      await sweep(base, tokenA, tag)
      await sweep(base, tokenB, tag)
    }
  })

  test('V8 B mutes A: A’s send looks normal, B’s copy is archived and the app neither counts nor announces it', async ({ cinna }) => {
    test.setTimeout(300_000)
    const live = config as LiveCinnaConfig
    const base = live.serverUrl
    const checked = await preflight(live)
    test.skip(!checked.ok, checked.ok ? '' : checked.reason)

    const tokenA = await signIn(live)
    const asB = { ...live, email: USER_EMAIL, password: USER_PASSWORD }
    const tokenB = await signIn(asB)
    const [a, b] = [await whoAmI(base, tokenA), await whoAmI(base, tokenB)]
    const tag = `E2E-${randomBytes(4).toString('hex')}`
    const mutedByB = async (): Promise<boolean> => {
      const answer = await rest(base, tokenB, 'GET', '/messages/mutes')
      expect(answer.status).toBe(200)
      return (answer.body.data as Json[]).some((row) => row.user?.id === a.id)
    }
    test.skip(await mutedByB(), 'B already mutes A on this core; the test will not change that')
    let mutedHere = false
    try {
      // The app is B's: the recipient is who has a badge and a notification.
      await cinna.skipOnboarding()
      await linkLiveCinnaProfile(cinna, asB, tokenB)
      await cinna.relaunch()
      await cinna.skipOnboarding()
      await dismissSyncPrompt(cinna.page)
      await expect.poll(() => cinna.page.evaluate(() => window.api.messages.support()), { timeout: 30_000 }).toMatchObject({ supported: true })
      const announced = async (): Promise<string[]> =>
        (await cinna.page.evaluate(() => window.api.logger.getAll()))
          .filter((entry) => entry.scope === 'notifications' && entry.message === NOTICE)
          .map((entry) => String((entry.data as Record<string, string>).messageId))
      const arrives = async (id: string): Promise<void> => {
        await expect.poll(async () => {
          await cinna.page.evaluate(() => window.api.messages.refresh())
          return (await cinna.page.evaluate(() => window.api.inbox.list())).userMessages?.some((message) => message.id === id)
        }, { timeout: 60_000 }).toBe(true)
      }
      const waitingOnCore = async (): Promise<number> => (await listBox(base, tokenB, 'inbox')).waiting_count
      const badge = (count: number): Locator => cinna.page.getByRole('button', { name: `Inbox — ${count} waiting`, exact: true })

      const primer = await restSend(base, tokenA, { recipient: b, title: `${tag} primer`, summary: 'First.' })
      await arrives(primer.id)
      const control = await restSend(base, tokenA, { recipient: b, title: `${tag} before mute`, summary: 'Announced.' })
      await arrives(control.id)
      await expect.poll(async () => (await announced()).filter((id) => id === control.id).length, { timeout: 30_000 }).toBe(1)

      await openInbox(cinna.page)
      const card = inboxCard(cinna.page, a.name, `${tag} before mute`)
      await card.getByTestId('message-more').click()
      await cinna.page.getByRole('menuitem', { name: `Mute ${a.name}`, exact: true }).click()
      await expect(card.getByTestId('message-mute-confirm')).toContainText('Their messages will arrive archived, without a notification. They aren’t told.')
      mutedHere = true
      await card.getByTestId('message-mute-go').click()
      await expect(card.getByTestId('message-note')).toHaveText(`Muted ${a.name === a.email ? a.email : `${a.name} <${a.email}>`}. Their next messages arrive archived.`, { timeout: 30_000 })
      expect(await mutedByB()).toBe(true)
      const before = await waitingOnCore()
      await expect(badge(before)).toBeVisible({ timeout: 30_000 })

      const muted = await restSend(base, tokenA, { recipient: b, title: `${tag} while muted`, summary: 'Silent.' })
      await test.step('A sees a normal send', async () => {
        expect(muted).toMatchObject({ title: `${tag} while muted`, archived: false })
        expect((await listBox(base, tokenA, 'sent')).data.map((message) => message.id)).toContain(muted.id)
        expect((await listBox(base, tokenA, 'archived')).data.map((message) => message.id)).not.toContain(muted.id)
      })
      await test.step('B’s copy is archived and does not count', async () => {
        expect((await listBox(base, tokenB, 'archived')).data.map((message) => message.id)).toContain(muted.id)
        expect((await listBox(base, tokenB, 'inbox')).data.map((message) => message.id)).not.toContain(muted.id)
        expect(await waitingOnCore()).toBe(before)
        await cinna.page.evaluate(() => window.api.messages.refresh())
        await expect(badge(before)).toBeVisible()
      })

      // Unmuted again, a later message is announced: by then the app has read past the muted one.
      expect((await rest(base, tokenB, 'DELETE', `/messages/mutes/${a.id}`)).status).toBe(200)
      mutedHere = false
      const after = await restSend(base, tokenA, { recipient: b, title: `${tag} after unmute`, summary: 'Heard again.' })
      await arrives(after.id)
      await expect.poll(async () => (await announced()).filter((id) => id === after.id).length, { timeout: 30_000 }).toBe(1)
      expect(await announced()).not.toContain(muted.id)
      await expect(badge(before + 1)).toBeVisible({ timeout: 30_000 })
      await expect(inboxCard(cinna.page, a.name, `${tag} after unmute`)).toBeVisible()
      await expect(inboxCard(cinna.page, a.name, `${tag} while muted`)).toHaveCount(0)
      await shot(cinna.page, 'step2-14-integration-muted.png')
    } finally {
      if (mutedHere) await rest(base, tokenB, 'DELETE', `/messages/mutes/${a.id}`)
      await sweep(base, tokenA, tag)
      await sweep(base, tokenB, tag)
    }
  })

  test('V2 the same client_ref posted twice answers with the first message; only one exists', async () => {
    const live = config as LiveCinnaConfig
    const base = live.serverUrl
    const checked = await preflight(live)
    test.skip(!checked.ok, checked.ok ? '' : checked.reason)

    const tokenA = await signIn(live)
    const tokenB = await signIn({ ...live, email: USER_EMAIL, password: USER_PASSWORD })
    const b = await whoAmI(base, tokenB)
    const tag = `E2E-${randomBytes(4).toString('hex')}`
    const title = `${tag} replay`
    const clientRef = randomUUID()
    const post = (summary: string): ReturnType<typeof rest> => {
      const form = new FormData()
      form.set('payload', JSON.stringify({ client_ref: clientRef, recipient_id: b.id, title, summary, body: '' }))
      form.append('files', new Blob([`Replay ${tag}\n`]), 'note.txt')
      return rest(base, tokenA, 'POST', '/messages/', { form })
    }
    const titled = async (token: string, box: 'inbox' | 'sent'): Promise<string[]> =>
      (await listBox(base, token, box)).data.filter((message) => message.title === title).map((message) => String(message.id))
    try {
      const first = await post('Once.')
      expect(first.status, JSON.stringify(first.body)).toBe(201)
      const second = await post('Once.')
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      expect(second.body.id).toBe(first.body.id)
      // Different content under the same ref is refused, not sent.
      const changed = await post('Twice.')
      expect(changed.status).toBe(409)
      expect(changed.body.detail).toBe('client_ref_conflict')
      expect(await titled(tokenB, 'inbox')).toEqual([first.body.id])
      expect(await titled(tokenA, 'sent')).toEqual([first.body.id])
    } finally {
      await sweep(base, tokenA, tag)
      await sweep(base, tokenB, tag)
    }
  })
})
