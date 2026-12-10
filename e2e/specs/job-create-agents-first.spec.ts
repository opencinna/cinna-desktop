import { test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'
import type { Page, TestInfo } from '@playwright/test'

/**
 * Jobs, agents-first (`cinna-orchestrator/features/jobs-agents-first`,
 * verification matrix V1, V2, V3, V5, V6, V8). The local job form is a draft
 * page: nothing is written before Create job, the agents carry the routing and
 * the schedule is set inline. No model is needed — Run only prepares the chat,
 * task and run rows, and the routing recorded there is the observable.
 */

const ALPHA = 'Alpha Agent'
const BETA = 'Beta Agent'
const TITLE = 'Weekly digest'
const PROMPT = 'Summarise the week.'

interface Agents { alpha: string; beta: string }

/** Two folder agents, seen by the renderer's picker (which needs a restart to learn of seeded agents). */
async function seedTwoAgents(cinna: CinnaApp): Promise<Agents> {
  await cinna.skipOnboarding()
  const root = await addAgentRoot(cinna)
  const alpha = await createFolderAgent(cinna, root, ALPHA)
  const beta = await createFolderAgent(cinna, root, BETA)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  return { alpha: alpha.id, beta: beta.id }
}

async function openNewJob(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Jobs', exact: true }).click()
  await page.getByRole('button', { name: 'New job', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New job', level: 1 })).toBeVisible()
}

async function addAgents(page: Page, names: string[]): Promise<void> {
  await page.getByRole('button', { name: 'Add agent', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add agent', exact: true })
  await expect(dialog).toBeVisible()
  for (const name of names) await dialog.getByRole('button').filter({ hasText: name }).click()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  for (const name of names) await expect(page.getByRole('button', { name: `Remove agent ${name}`, exact: true })).toBeVisible()
}

async function fillWhat(page: Page, title = TITLE, prompt = PROMPT): Promise<void> {
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill(title)
  await page.getByRole('textbox', { name: 'Prompt', exact: true }).fill(prompt)
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`) })
}

const coordinator = (page: Page) => page.getByRole('combobox', { name: 'Coordinator', exact: true })
const details = (page: Page) => page.getByRole('complementary', { name: 'Details', exact: true })

test('V1 Create stays disabled until title, prompt and an agent are set, and no job exists before it', async ({ cinna }, testInfo) => {
  await seedTwoAgents(cinna)
  const { page } = cinna
  await openNewJob(page)
  const create = page.getByRole('button', { name: 'Create job', exact: true })

  await test.step('the empty draft', async () => {
    await expect(create).toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('button', { name: 'Add connector', exact: true })).toBeDisabled()
    await expect(page.getByText('Add an agent to run this job; connectors need one too.', { exact: true })).toBeVisible()
    await shot(page, testInfo, '1-empty-draft')
  })

  await test.step('title and prompt are not enough', async () => {
    await fillWhat(page)
    await expect(create).toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('button', { name: 'Add connector', exact: true })).toBeDisabled()
  })

  await test.step('no row in the sidebar or the database before Create', async () => {
    await addAgents(page, [ALPHA])
    await expect(create).not.toHaveAttribute('aria-disabled', 'true')
    await expect(page.getByRole('button', { name: 'Add connector', exact: true })).toBeEnabled()
    await expect(page.getByText('No jobs yet — click + to create one', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => window.api.jobs.list())).toEqual([])
  })

  await test.step('Create lands on the job page', async () => {
    await create.click()
    await expect(page.getByRole('heading', { name: TITLE, level: 1, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled()
    await expect(page.getByText('No jobs yet — click + to create one', { exact: true })).toHaveCount(0)
    expect(await page.evaluate(() => window.api.jobs.list().then((rows) => rows.map((row) => row.title)))).toEqual([TITLE])
  })
})

test('V3 and V2 two agents are coordinated by the first, the coordinator can be changed and persists, and there is no Chat Mode', async ({ cinna }, testInfo) => {
  const agents = await seedTwoAgents(cinna)
  const { page } = cinna
  await openNewJob(page)
  await fillWhat(page)
  await addAgents(page, [ALPHA, BETA])

  await test.step('the form defaults the coordinator to the first agent', async () => {
    await expect(coordinator(page)).toHaveValue(agents.alpha)
    await expect(page.getByText('The other agents are its tools.', { exact: true })).toBeVisible()
    await expect(page.getByText(/Chat Mode/i)).toHaveCount(0)
    await shot(page, testInfo, '2-two-agents-coordinated')
  })

  await test.step('Create: Details says the first agent routes, with no Chat Mode', async () => {
    await page.getByRole('button', { name: 'Create job', exact: true }).click()
    await expect(page.getByRole('heading', { name: TITLE, level: 1, exact: true })).toBeVisible()
    await expect(details(page)).toContainText(`${ALPHA} routes`)
    await expect(details(page).getByText(/Chat Mode|Mode/)).toHaveCount(0)
  })

  await test.step('change the coordinator and Save', async () => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(coordinator(page)).toHaveValue(agents.alpha)
    await expect(page.getByText(/Chat Mode/i)).toHaveCount(0)
    await coordinator(page).selectOption({ label: BETA })
    await expect(page.getByText('The other agents are its tools.', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('heading', { name: TITLE, level: 1, exact: true })).toBeVisible()
    await expect(details(page)).toContainText(`${BETA} routes`)
  })

  await test.step('reopening Edit shows the saved coordinator', async () => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(coordinator(page)).toHaveValue(agents.beta)
    const [job] = await page.evaluate(() => window.api.jobs.list())
    const detail = await page.evaluate((id) => window.api.jobs.get(id), job.id)
    expect(detail.agentIds).toEqual([agents.beta, agents.alpha])
  })
})

test('V5 a job created On a schedule has its schedule on, and a form save keeps it on', async ({ cinna }, testInfo) => {
  await seedTwoAgents(cinna)
  const { page } = cinna
  await openNewJob(page)
  await fillWhat(page)
  await addAgents(page, [ALPHA])

  await test.step('choose On a schedule, Workday morning', async () => {
    await page.getByRole('radio', { name: 'On a schedule', exact: true }).check()
    await page.getByRole('combobox', { name: 'Schedule', exact: true }).selectOption('workday-morning')
    await expect(page.getByText(/^Next scheduled time:/)).toBeVisible()
    await shot(page, testInfo, '3-on-a-schedule')
  })

  const schedules = (): ReturnType<Page['getByRole']> => page.getByRole('tab', { name: /^Schedules/ })
  const toggle = (): ReturnType<Page['getByRole']> => page.getByRole('switch', { name: /^Run “.+” on this device$/ })

  await test.step('the Schedules tab shows it on, with a next run', async () => {
    await page.getByRole('button', { name: 'Create job', exact: true }).click()
    await expect(page.getByRole('heading', { name: TITLE, level: 1, exact: true })).toBeVisible()
    await schedules().click()
    await expect(toggle()).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByText(/^Next scheduled time: .+ · /)).toBeVisible()
    await expect(page.getByText('Off on this device', { exact: true })).toHaveCount(0)
  })

  await test.step('editing the prompt in the form and saving leaves it on', async () => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('radio', { name: 'On a schedule', exact: true })).toBeChecked()
    await page.getByRole('textbox', { name: 'Prompt', exact: true }).fill('Summarise the week, briefly.')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('heading', { name: TITLE, level: 1, exact: true })).toBeVisible()
    await schedules().click()
    await expect(toggle()).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByText(/^Next scheduled time: .+ · /)).toBeVisible()
    await expect(page.getByText(/changed/)).toHaveCount(0)
  })
})

test('V5 Back with unsaved changes asks to discard; Keep editing keeps them and Discard drops the draft', async ({ cinna }, testInfo) => {
  await seedTwoAgents(cinna)
  const { page } = cinna
  await openNewJob(page)

  await test.step('an untouched draft leaves without asking', async () => {
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New job', level: 1 })).toHaveCount(0)
    await openNewJob(page)
  })

  await test.step('Keep editing keeps what was typed', async () => {
    await fillWhat(page)
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Discard changes?', exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('This job has not been created. What you entered will be lost.')
    await shot(page, testInfo, '4-discard-confirm')
    await dialog.getByRole('button', { name: 'Keep editing', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(TITLE)
  })

  await test.step('Discard leaves and nothing was created', async () => {
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await page.getByRole('dialog', { name: 'Discard changes?', exact: true }).getByRole('button', { name: 'Discard', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New job', level: 1 })).toHaveCount(0)
    expect(await page.evaluate(() => window.api.jobs.list())).toEqual([])
  })
})

test('V8 Run on a coordinated job prepares a chat conducted by the chosen agent', async ({ cinna }) => {
  const agents = await seedTwoAgents(cinna)
  const { page } = cinna
  await openNewJob(page)
  await fillWhat(page)
  await addAgents(page, [ALPHA, BETA])
  await coordinator(page).selectOption({ label: BETA })
  await page.getByRole('button', { name: 'Create job', exact: true }).click()
  await expect(page.getByRole('heading', { name: TITLE, level: 1, exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Run', exact: true }).click()

  const [job] = await page.evaluate(() => window.api.jobs.list())
  await expect.poll(async () => (await page.evaluate((id) => window.api.jobs.listRuns(id), job.id)).length).toBe(1)
  const [task] = await page.evaluate(() => window.api.tasks.list())
  expect(task).toMatchObject({ jobId: job.id, title: TITLE, goal: PROMPT, router: 'coordinator' })
  const chat = await page.evaluate((id) => window.api.chat.get(id), task.chatId!)
  expect(chat).toMatchObject({ router: 'coordinator', agentId: agents.beta })
})

test('V6 a legacy job with no agent says so, cannot run,', async ({ cinna }, testInfo) => {
  await cinna.skipOnboarding()
  const { page } = cinna
  // The old `+` made exactly this: a title and a prompt, no agent.
  const jobId = await page.evaluate(async () => (await window.api.jobs.create({ type: 'local', title: 'Legacy job', prompt: 'Do the thing.' })).id)
  await page.getByRole('button', { name: 'Jobs', exact: true }).click()

  await expect(page.getByLabel('No agent', { exact: true })).toBeVisible()
  await page.getByText('Legacy job', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeDisabled()
  await expect(page.getByText('Add an agent to run this job.', { exact: true })).toBeVisible()
  await shot(page, testInfo, '5-no-agent-job-page')

  const message = await page.evaluate((id) => window.api.jobs.execute(id).then(() => 'resolved', (err: Error) => err.message), jobId)
  expect(message).toBe("Error invoking remote method 'job:execute': JobError: Add an agent to run this job.")
  expect(await page.evaluate((id) => window.api.jobs.listRuns(id), jobId)).toEqual([])
})
