import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { scriptAcpEngine, type ScriptAcpEngine } from '../fixtures/scriptAcpEngine'
import { adoptBare, arrangeScripted, promptFor } from '../fixtures/dispatcher'
import { openTaskTab, pickTaskAgent, taskComposer, taskComposerInput } from '../fixtures/tasksView'

/**
 * The task page's pinned composer and tabs (task page P3).
 *
 * Real: the Tasks view and task page, the tab row, the composer (the app's one
 * `ChatInput`) in start and chat mode, `task:start` with the typed message, the
 * chat it opens, and the reassignment row. Scripted: the agent's ACP turns
 * (`scriptAcpEngine`); nothing is billed.
 *
 * Not proved: the queue mode (a Ready task of a queued agent — `task-dispatcher`
 * specs), files and notes sent with a start, and the visual placement (the
 * screenshots under `e2e/test-results/task-page-composer/` are for a human).
 */

const AGENT = 'Granite Keeper'
const OTHER = 'Basalt Keeper'
const SHOTS = join('e2e', 'test-results', 'task-page-composer')

const GOAL = 'Seal the granite-8801 joints with the grey mortar'
const TITLE = 'Seal the granite-8801 joints'
const MESSAGE = 'Start with the north wall, please.'
const BOUND_TITLE = 'Grade the granite-8802 gravel'
const BOUND_GOAL = 'Grade the granite-8802 gravel by size'
const FIRST_REPLY = 'The first pass is done.'
const FOLLOW_UP = 'Now check the east wall as well.'
const DONE_TITLE = 'Polish the granite-8803 slab'
const REASSIGN_TITLE = 'Level the granite-8804 floor'
const STRIP_TITLE = 'Fit the granite-8805 lintel'
const STRIP_MESSAGE = 'Use the long chisel for it.'

async function arrange(cinna: CinnaApp, fake: ScriptAcpEngine): Promise<{ agentId: string; otherId: string }> {
  await arrangeScripted(cinna, fake)
  const { agentId } = await adoptBare(cinna, 'granite-composer', AGENT)
  const { agentId: otherId } = await adoptBare(cinna, 'basalt-composer', OTHER)
  // Adopted agents reach the composer's pickers after a restart.
  await cinna.relaunch()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  return { agentId, otherId }
}

/** A Backlog task assigned to `agentId`: it has no chat, so its composer starts it. */
async function createBacklog(cinna: CinnaApp, agentId: string, title: string, goal: string): Promise<string> {
  const task = await cinna.page.evaluate(
    (input) => window.api.tasks.create({ title: input.title, goal: input.goal, assignee: { kind: 'agent', agentId: input.agentId } }),
    { title, goal, agentId }
  )
  return task.id
}

/** Tasks → Recent → the row → the task's page. */
async function openTaskPage(cinna: CinnaApp, title: string): Promise<void> {
  await cinna.page.getByRole('button', { name: 'Tasks', exact: true }).click()
  await cinna.page.getByRole('button', { name: new RegExp(`^${title} — `) }).first().click()
  await expect(cinna.page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible()
}

async function shot(cinna: CinnaApp, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  await cinna.page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

async function userMessages(cinna: CinnaApp, chatId: string): Promise<string[]> {
  const chat = await cinna.page.evaluate((id) => window.api.chat.get(id), chatId)
  return (chat?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content)
}

test.describe('task page composer', () => {
  test.setTimeout(240_000)

  test('a task with no chat shows its tabs, and a typed message starts it after the goal and opens the chat', async ({ cinna }) => {
    const fake = await scriptAcpEngine()
    try {
      const { agentId } = await arrange(cinna, fake)
      const taskId = await createBacklog(cinna, agentId, TITLE, GOAL)
      // A subtask, so the Subtasks tab has something to count.
      await cinna.page.evaluate((input) => window.api.tasks.create({
        title: input.title, parentTaskId: input.parent, assignee: { kind: 'agent', agentId: input.agentId }
      }), { title: 'Mix the mortar', parent: taskId, agentId })
      await openTaskPage(cinna, TITLE)

      await test.step('the tabs: Overview is the default, Subtasks and Comments switch', async () => {
        const tabs = cinna.page.getByRole('tablist', { name: 'Task', exact: true })
        await expect(tabs.getByRole('tab', { name: /^Overview/ })).toHaveAttribute('aria-selected', 'true')
        await expect(cinna.page.locator('[data-task-tabpanel="overview"]')).toBeVisible()
        await expect(cinna.page.getByRole('region', { name: 'Subtasks', exact: true })).toHaveCount(0)
        await expect(taskComposer(cinna.page)).toHaveAttribute('data-task-composer', 'start')
        await expect(cinna.page.locator('[data-task-composer] [data-task-start]')).toBeVisible()
        await shot(cinna, '1-start-mode-with-tabs')

        await openTaskTab(cinna.page, 'subtasks')
        await expect(tabs.getByRole('tab', { name: /^Subtasks/ })).toHaveAttribute('aria-selected', 'true')
        await expect(cinna.page.getByRole('region', { name: 'Subtasks', exact: true }).getByRole('button', { name: /^Mix the mortar/ })).toBeVisible()
        await openTaskTab(cinna.page, 'comments')
        await expect(tabs.getByRole('tab', { name: /^Comments/ })).toHaveAttribute('aria-selected', 'true')
        await expect(cinna.page.locator('[data-task-tabpanel="subtasks"]')).toHaveCount(0)
        await shot(cinna, '3-comments-tab')
        await openTaskTab(cinna.page, 'overview')
      })

      await test.step('Enter starts the task with the typed message after the goal, and the chat opens', async () => {
        const input = taskComposerInput(cinna.page)
        await input.fill(MESSAGE)
        await input.press('Enter')
        const i = await promptFor(fake, GOAL)
        const prompt = fake.calls[i].text
        expect(prompt.indexOf(GOAL)).toBeGreaterThan(-1)
        expect(prompt.indexOf(MESSAGE)).toBeGreaterThan(prompt.indexOf(GOAL))
        // The chat view: the task page's composer is gone and the message is on screen.
        await expect(taskComposer(cinna.page)).toHaveCount(0)
        await expect(cinna.page.getByRole('paragraph').filter({ hasText: MESSAGE })).toBeVisible()
        const task = await cinna.page.evaluate((id) => window.api.tasks.get(id), taskId)
        expect(task.chatId).toBeTruthy()
        const [first] = await userMessages(cinna, task.chatId!)
        expect(first).toContain(GOAL)
        expect(first.indexOf(MESSAGE)).toBeGreaterThan(first.indexOf(GOAL))
        fake.calls[i].release('Started.')
      })
    } finally { await fake.close() }
  })

  test('a task with a bound chat sends the typed message into that chat and opens it', async ({ cinna }) => {
    const fake = await scriptAcpEngine()
    try {
      const { agentId } = await arrange(cinna, fake)
      const taskId = await createBacklog(cinna, agentId, BOUND_TITLE, BOUND_GOAL)
      // The chat the task is bound to: the first turn, held open.
      const started = await cinna.page.evaluate(
        (input) => window.api.tasks.start(input.taskId, { kind: 'agent', agentId: input.agentId }),
        { taskId, agentId }
      )
      expect(started).toBeTruthy()
      const i = await promptFor(fake, BOUND_GOAL)
      // The first turn is still running: the task is in progress, so it has its chat composer
      // (a finished task has none), and a message typed now is queued into that turn's chat.
      await expect.poll(async () => (await cinna.page.evaluate((id) => window.api.tasks.get(id), taskId)).chatId).toBeTruthy()
      const chatId = (await cinna.page.evaluate((id) => window.api.tasks.get(id), taskId)).chatId!

      await cinna.page.getByRole('button', { name: 'Tasks', exact: true }).click()
      await cinna.page.getByRole('button', { name: new RegExp(`^${BOUND_TITLE} — `) }).first().click()
      await expect(cinna.page.getByRole('heading', { level: 1, name: BOUND_TITLE, exact: true })).toBeVisible()
      await expect(taskComposer(cinna.page)).toHaveAttribute('data-task-composer', 'chat')
      await expect(cinna.page.locator('[data-task-composer] [data-task-start]')).toHaveCount(0)
      await shot(cinna, '4-chat-mode-composer')

      const input = taskComposerInput(cinna.page)
      await input.fill(FOLLOW_UP)
      await input.press('Enter')
      await expect(taskComposer(cinna.page)).toHaveCount(0)
      fake.calls[i].release(FIRST_REPLY)
      await expect.poll(() => fake.calls.findIndex((call) => call.text.includes(FOLLOW_UP))).toBeGreaterThan(-1)
      await expect(cinna.page.getByRole('paragraph').filter({ hasText: FOLLOW_UP })).toBeVisible()
      const users = await userMessages(cinna, chatId)
      expect(users.at(-1)).toBe(FOLLOW_UP)
      expect(users[0]).toContain(BOUND_GOAL)
      fake.calls[fake.calls.findIndex((call) => call.text.includes(FOLLOW_UP))].release('Checked.')
    } finally { await fake.close() }
  })

  test('picking another agent with @ shows the reassignment row before sending', async ({ cinna }) => {
    const fake = await scriptAcpEngine()
    try {
      const { agentId } = await arrange(cinna, fake)
      await createBacklog(cinna, agentId, REASSIGN_TITLE, REASSIGN_TITLE)

      await openTaskPage(cinna, REASSIGN_TITLE)
      const composer = taskComposer(cinna.page)
      await expect(composer).toHaveAttribute('data-task-composer', 'start')
      await expect(composer.locator('[data-task-reassign]')).toHaveCount(0)
      await pickTaskAgent(cinna.page, OTHER)
      await taskComposerInput(cinna.page).fill(MESSAGE)
      await expect(composer.locator('[data-task-reassign]')).toHaveText(`Starting reassigns this task to ${OTHER}.`)
      // Nothing was sent: no turn reached the engine.
      expect(fake.calls).toHaveLength(0)
      // The rows have finished sliding in: the screenshot shows the settled panel.
      await expect(cinna.page.locator('.composer-notice-row-enter')).toHaveCount(0)
      await shot(cinna, '2-typed-draft-with-reassignment')
    } finally { await fake.close() }
  })

  test('a done task with a live chat has no composer, and Details still lists its Chat and Sessions', async ({ cinna }) => {
    const fake = await scriptAcpEngine()
    try {
      const { agentId } = await arrange(cinna, fake)
      const taskId = await createBacklog(cinna, agentId, DONE_TITLE, DONE_TITLE)
      await cinna.page.evaluate(
        (input) => window.api.tasks.start(input.taskId, { kind: 'agent', agentId: input.agentId }),
        { taskId, agentId }
      )
      const i = await promptFor(fake, DONE_TITLE)
      fake.calls[i].release('Polished.')
      await expect.poll(async () => (await cinna.page.evaluate((id) => window.api.tasks.get(id), taskId)).chatId).toBeTruthy()
      const chatId = (await cinna.page.evaluate((id) => window.api.tasks.get(id), taskId)).chatId!
      await expect.poll(async () => (await cinna.page.evaluate((id) => window.api.chat.get(id), chatId))
        ?.messages.some((m) => m.role === 'assistant' && m.content === 'Polished.')).toBe(true)
      await cinna.page.evaluate((id) => window.api.tasks.setStatus(id, 'completed'), taskId)

      await openTaskPage(cinna, DONE_TITLE)
      await expect(taskComposer(cinna.page)).toHaveCount(0)
      const details = cinna.page.getByRole('complementary', { name: 'Details', exact: true })
      // The chat is live and the task's own: Details' Chat row reaches it (Started in says nothing, it is the same chat).
      await expect(details.locator('[data-task-session-state]')).toBeVisible()
      await expect(details.getByText('Sessions', { exact: true })).toBeVisible()
      await expect(details.locator('[data-task-sessions]').getByRole('button')).toHaveText('1 chat')
      await shot(cinna, '5-done-task-no-composer')
    } finally { await fake.close() }
  })

  test('the strip says what Start does, and Start sends the typed draft as the start message', async ({ cinna }) => {
    const fake = await scriptAcpEngine()
    try {
      const { agentId } = await arrange(cinna, fake)
      const taskId = await createBacklog(cinna, agentId, STRIP_TITLE, STRIP_TITLE)
      await openTaskPage(cinna, STRIP_TITLE)
      const composer = taskComposer(cinna.page)
      await expect(composer.locator('[data-task-starts]')).toHaveText(`Starts with ${AGENT}`)
      await expect(composer.getByRole('button', { name: 'Start the task', exact: true })).toBeVisible()
      await taskComposerInput(cinna.page).fill(STRIP_MESSAGE)
      await composer.locator('[data-task-start]').click()
      const i = await promptFor(fake, STRIP_TITLE)
      const prompt = fake.calls[i].text
      expect(prompt.indexOf(STRIP_MESSAGE)).toBeGreaterThan(prompt.indexOf(STRIP_TITLE))
      await expect.poll(async () => (await cinna.page.evaluate((id) => window.api.tasks.get(id), taskId)).chatId).toBeTruthy()
      fake.calls[i].release('Fitted.')
    } finally { await fake.close() }
  })
})
