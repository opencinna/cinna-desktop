import { test, expect } from '../fixtures/app'
import { stubLlmFetch } from '../fixtures/llmFetch'

/**
 * From a connected first run straight into the first agent.
 *
 * First run that gave Cinna an AI source, with no agent of any kind and
 * something able to run, switches to Agents and opens Add an agent at its name
 * step, the field prefilled "My Personal Assistant" and selected
 * (`FirstAgentRedirect.tsx`, `NewLocalAgentModal.tsx`). Enter takes the name;
 * the new agent is an unbuilt kit scaffold, so its chat shows the guided first
 * build: the info panel in the prompt slot (`GuidedBuildIntro`) and the
 * guidance row in the composer's notice panel.
 *
 * The source here is the API-key path, the one that settles "something runs"
 * without any CLI: an OpenAI key under OpenCode. The key is fake and the
 * vendor is stubbed below the adapter (`stubLlmFetch`), so Test lists two
 * models and nothing leaves the machine. No model turn is made.
 *
 * Not proved here: the redirect's drop rules (late facts, the user acting
 * first, an agents home needing consent) — unit-tested in
 * `FirstAgentRedirect.test.tsx`; a runtime card's connect leading to the same
 * dialog is in `connect-ai-sources.spec.ts`.
 */

const FIRST_AGENT = 'My Personal Assistant'
const INTRO_LEAD =
  'Say in your own words what you want this agent to do — for example, “Sort my receipts and total them each month.”'
const GUIDANCE_TEXT = 'New agent — this chat starts with guidance, then builds it with you.'

test('the API-key path lands on Add an agent with My Personal Assistant selected, and Enter opens its guided first chat', async ({ cinna }) => {
  const page = cinna.page
  await stubLlmFetch(cinna, { openai: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }] })

  await test.step('first run: API key → OpenAI → Test → Save & start', async () => {
    await expect(page.getByText('Welcome to Cinna', { exact: true })).toBeVisible()
    await page.getByRole('list', { name: 'AI sources' }).getByRole('button', { name: 'API key', exact: true }).click()
    await page.getByRole('button', { name: /^OpenAI/ }).click()
    await page.getByPlaceholder('Paste your API key').fill('e2e-openai-key')
    await page.getByRole('button', { name: 'Test', exact: true }).click()
    await expect(page.getByText('Key valid — 2 models available', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Save & start' }).click()
  })

  // First run's welcome: the same name step, greeting a new user.
  const form = page.getByRole('dialog', { name: 'Welcome to Cinna!' })
  await expect(form.getByText('If you’re new, let’s start by building your first agent. What would you like to name it?', { exact: true })).toBeVisible()
  const name = form.getByLabel('Name')
  await test.step('the shell opens on Agents with the name step and the first agent’s name selected', async () => {
    await expect(form).toBeVisible()
    await expect(page.getByText('Welcome to Cinna', { exact: true })).toHaveCount(0)
    // The Agents tab's empty pane is behind it.
    await expect(page.getByRole('button', { name: 'Create a local agent' })).toBeVisible()
    await expect(name).toHaveValue(FIRST_AGENT)
    await expect(name).toBeFocused()
    expect(await name.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, FIRST_AGENT.length])
    // What Save & start wrote is what made it "something runs".
    expect((await page.evaluate(() => window.api.providers.list())).map((p) => [p.type, p.enabled, p.hasApiKey])).toEqual([
      ['openai', true, true]
    ])
    expect(await page.evaluate(() => window.api.settings.getAll().then((s) => s.localAgentsDefaultEngine))).toBe('opencode')
  })

  await test.step('Enter creates it and its chat shows the guided first build', async () => {
    await name.press('Enter')
    await expect(form).toBeHidden()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(FIRST_AGENT)
    const listed = await page.evaluate(() => window.api.localAgents.list())
    expect(listed.agents.map((a) => [a.name, a.unbuilt])).toEqual([[FIRST_AGENT, true]])
    expect(listed.agents[0].path.startsWith(cinna.sandbox.home)).toBe(true)

    const intro = page.getByRole('note', { name: 'How the first chat works' })
    await expect(intro).toBeVisible()
    await expect(intro).toHaveText(INTRO_LEAD)
    await expect(intro.getByRole('button')).toHaveCount(0)
    await expect(page.getByRole('note', { name: 'How the first chat works' })).toBeVisible()

    const row = page.getByRole('listitem').filter({ hasText: GUIDANCE_TEXT })
    await expect(row).toBeVisible()
    await expect(row.getByRole('button', { name: 'Skip guidance', exact: true })).toBeVisible()
    await expect(page.getByRole('combobox', { name: `Describe what ${FIRST_AGENT} should do for you…`, exact: true })).toBeVisible()
    await expect(page.getByRole('listbox', { name: 'Example prompts' })).toHaveCount(0)
  })
})
