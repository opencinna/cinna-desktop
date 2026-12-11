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
 * ## Cleanup
 *
 * Every title carries a per-run tag. At the end (and whatever the outcome)
 * each user's copy of every message with that tag, in every box, is deleted
 * with `DELETE /messages/{id}` — core keeps the other person's copy, so both
 * sides are done. Nothing else on the account is touched.
 *
 * ## What it does not prove
 *
 * The email core sends (no mail server here), a third user's 404, mutes
 * (V8), idempotent retry (V2): core's own tests. The OS notification itself.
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
        await card.getByTestId('message-reply').click()
        await card.getByTestId('message-reply-text').fill(`Got it, ${tag}.`)
        await card.getByTestId('message-reply-send').click()
        await expect(card.getByTestId('message-settled')).toHaveText(`Reply sent to ${b.name}.`, { timeout: 30_000 })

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
        await expect(card.getByTestId('message-recipient')).toHaveText(`${b.name === b.email ? b.email : `${b.name} (${b.email})`}`)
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
        await expect(card).toContainText(`Reply to your message ${tag} from the agent`)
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
})
