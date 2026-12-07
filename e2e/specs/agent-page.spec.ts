import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { answerAgentsFolder, test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'

/**
 * The agent page and the two-step creation flow: a name alone makes a folder,
 * the second step offers the user's tools, and the ⋯ menu takes the folder
 * back out again through the Trash.
 *
 * Main really calls `shell.trashItem` on delete. Left alone, that would put a
 * sandbox folder into the developer's real Trash on every run, so the test
 * replaces it with an `rm -rf` in the main process — the same seam the
 * fixture uses for the OS directory picker. Everything either side of that
 * call (the lock, the rescan, the pruned row, the renderer's reaction) is the
 * real path.
 *
 * `process.getBuiltinModule`, not `require`: the main bundle is ESM, so inside
 * an evaluated function `require` is undefined and `import()` is refused
 * ("A dynamic import callback was not specified"). Either mistake is caught
 * by the service and comes back as `write_failed` — the dialog just stays
 * open, and nothing says why.
 */
async function stubTrash(cinna: CinnaApp): Promise<void> {
  await cinna.electronApp.evaluate(({ shell }) => {
    shell.trashItem = (async (path: string) => {
      const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
      fs.rmSync(path, { recursive: true, force: true })
    }) as typeof shell.trashItem
  })
}

const NAME = 'Invoice Watcher'

test('a name alone creates an agent, and Delete agent moves its folder to the Trash', async ({
  cinna
}) => {
  await cinna.skipOnboarding()
  await stubTrash(cinna)
  const { page } = cinna

  await test.step('create from the name field with Enter', async () => {
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    // Set up the folder home explicitly before creating a folder agent;
    // opening Agents alone also supports external agents without a home.
    await answerAgentsFolder(cinna)
    // The + opens a choice — scaffold a new agent, or point at a folder that
    // already is one — so the New agent form is one card in.
    await page.getByRole('button', { name: 'Add an agent' }).click()
    await page.getByRole('dialog', { name: 'Add an agent' }).getByRole('button', { name: /New agent/ }).click()
    const form = page.getByRole('dialog', { name: 'New agent' })
    await expect(form).toBeVisible()
    // Through the + and its choice the field starts empty, even with no agent
    // yet: only the name step opened directly (the empty pane's card, the end
    // of first run) is prefilled — see the last step.
    await expect(form.getByLabel('Name')).toHaveValue('')
    await form.getByLabel('Name').fill(NAME)
    await form.getByLabel('Name').press('Enter')

    // Create is the last step: the dialog closes onto the agent's page, in
    // chat mode — no "Build it with" step in between.
    await expect(form).toBeHidden()
    await expect(page.getByRole('dialog', { name: 'Build it with' })).toHaveCount(0)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(NAME)
    // A fresh scaffold is unbuilt, so its composer is the guided build's
    // (`guided-first-build.spec.ts`) from the first paint, never "Type a
    // message..." first: the create writes the agent into the folder list.
    await expect(page.getByRole('combobox', { name: `Describe what ${NAME} should do for you…`, exact: true })).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Type a message...', exact: true })).toHaveCount(0)
  })

  let folder = ''
  await test.step('the new agent’s page and sidebar row', async () => {
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(NAME)
    await expect(
      page.getByRole('button', { name: 'No description yet — add one under Overview.' })
    ).toBeVisible()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const tabs = page.getByRole('tablist', { name: 'Agent details' })
    // Two tabs wear count badges: the scaffold ships one command, and a fresh
    // folder has two validation warnings (no example prompts, no router
    // trigger) that the Folder tab counts now that a ready folder shows no banner.
    // Permissions wears none — a new agent has granted nothing, and the badge is
    // absent rather than a zero (`agent-permissions.spec.ts` has the counted case).
    await expect(tabs.getByRole('tab')).toHaveText([
      'Overview',
      'Addons',
      'Credentials',
      'Commands1',
      'Repositories',
      'Schedules',
      'Tasks',
      'Dashboards',
      'Security',
      'Folder2',
      'Interface'
    ])
    await expect(page.getByRole('button', { name: 'Quick actions', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Start chat' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'More actions' })).toBeVisible()

    // The row is the name and nothing else: the manifest description equals
    // the name, and the sidebar does not repeat it as a sub-line.
    const row = page.getByRole('button', { name: NAME, exact: true })
    await expect(row).toHaveText(NAME)

    const listed = await page.evaluate(() => window.api.localAgents.list())
    const agent = listed.agents.find((a) => a.name === NAME)
    expect(agent, 'the index has the new agent').toBeTruthy()
    expect(agent!.description).toBe(NAME)
    expect(agent!.readiness).toBe('ok')
    // The form scaffolds into the default agents home, which on a fresh
    // profile is `~/CinnaAgents` under the sandbox `$HOME`.
    expect(agent!.path.startsWith(cinna.sandbox.home), `${agent!.path} is inside the sandbox`).toBe(true)
    folder = agent!.path
    expect(existsSync(folder)).toBe(true)
  })

  await test.step('More actions → Delete → Move to Trash', async () => {
    await page.getByRole('button', { name: 'More actions' }).click()
    await page
      .getByRole('menu', { name: 'Agent actions' })
      .getByRole('menuitem', { name: 'Delete', exact: true })
      .click()
    const confirm = page.getByRole('dialog', { name: 'Delete agent' })
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText(`Move ${NAME} to the Trash?`)
    await confirm.getByRole('button', { name: 'Move to Trash' }).click()

    await expect(confirm).toBeHidden()
    await expect(page.getByRole('button', { name: NAME, exact: true })).toBeHidden()
    // The only agent is gone, so the empty pane offers the first one again.
    await expect(page.getByRole('button', { name: 'Create a local agent' })).toBeVisible()
    await expect.poll(() => existsSync(folder), 'the folder is gone from disk').toBe(false)
  })

  await test.step('the empty pane’s card opens the name step with a first agent’s name, selected', async () => {
    await page.getByRole('button', { name: 'Create a local agent' }).click()
    const form = page.getByRole('dialog', { name: 'New agent' })
    const name = form.getByLabel('Name')
    await expect(name).toHaveValue('My Personal Assistant')
    await expect(name).toBeFocused()
    expect(await name.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 'My Personal Assistant'.length])
    // Typing replaces it, as a selection does.
    await name.pressSequentially('Tax Helper')
    await expect(name).toHaveValue('Tax Helper')
    await name.press('Escape')
    await expect(form).toBeHidden()
    expect((await page.evaluate(() => window.api.localAgents.list())).agents).toEqual([])
  })
})

test('create over IPC with no description fills it with the name and the folder is ready', async ({
  cinna
}) => {
  await cinna.skipOnboarding()
  const root = await addAgentRoot(cinna)
  const agent = await cinna.page.evaluate(
    (input) => window.api.localAgents.create(input),
    { name: NAME, rootId: root.id }
  )
  expect(agent.name).toBe(NAME)
  expect(agent.description).toBe(NAME)
  expect(agent.slug).toBe('invoice-watcher')
  expect(agent.readiness).toBe('ok')
  expect(agent.readinessReason).toBeNull()
  expect(existsSync(agent.path)).toBe(true)
})

const COPY_NAME = 'Receipt Sorter'
const COPY_ITEM = 'Copy prompt for another tool'

/**
 * "Copy prompt for another tool": the one item in the Quick actions menu that does
 * not close it, because writing a clipboard changes nothing else on screen and
 * the label is the whole confirmation.
 *
 * The item's accessible name is deliberately three names in sequence —
 * "Copy prompt for another tool" → "Copying…" → "Copied" → back after 1500ms —
 * so every locator below names the state it is waiting for, and each is scoped
 * *inside* the portaled menu: a `menuitem` found within `menu` is proof the
 * menu is still open, in one assertion rather than two racing ones.
 *
 * "Copying…" is not asserted: it lasts one IPC round trip, which can be shorter
 * than a poll interval, and a flake here would say nothing about the feature.
 *
 * The copied text is checked twice over: the OS clipboard read back from the
 * main process (proof the click really wrote it) and `localAgents.initPrompt`
 * (proof of what main builds). The click writes to the machine's real
 * clipboard — the product does that, not the test.
 */
test('Copy prompt for another tool confirms inside the menu and copies a briefing naming the folder', async ({
  cinna
}) => {
  await cinna.skipOnboarding()
  const page = cinna.page

  await test.step('an agent created from the name field', async () => {
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    // Set up the folder home explicitly before creating a folder agent;
    // opening Agents alone also supports external agents without a home.
    await answerAgentsFolder(cinna)
    // The + opens a choice — scaffold a new agent, or point at a folder that
    // already is one — so the New agent form is one card in.
    await page.getByRole('button', { name: 'Add an agent' }).click()
    await page.getByRole('dialog', { name: 'Add an agent' }).getByRole('button', { name: /New agent/ }).click()
    const form = page.getByRole('dialog', { name: 'New agent' })
    await expect(form).toBeVisible()
    await form.getByLabel('Name').fill(COPY_NAME)
    await form.getByLabel('Name').press('Enter')
    await expect(form).toBeHidden()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(COPY_NAME)
  })

  const listed = await page.evaluate(() => window.api.localAgents.list())
  const agent = listed.agents.find((a) => a.name === COPY_NAME)
  expect(agent, 'the index has the new agent').toBeTruthy()
  const folder = agent!.path
  // The briefing names this file, so the file has to be the one the scaffold
  // really wrote — a confident pointer at an absent document is the failure
  // `initPrompt` exists to avoid.
  expect(existsSync(join(folder, 'AGENTS.md')), `${folder}/AGENTS.md exists`).toBe(true)

  const menu = page.getByRole('menu', { name: 'Quick actions', exact: true })
  await page.getByRole('button', { name: 'Quick actions', exact: true }).click()
  await expect(menu.getByRole('menuitem', { name: COPY_ITEM })).toBeVisible()

  await test.step('the click confirms in place, without closing the menu', async () => {
    await menu.getByRole('menuitem', { name: COPY_ITEM }).click()
    // Scoped to `menu`: this passes only while the menu is still on screen.
    await expect(menu.getByRole('menuitem', { name: 'Copied' })).toBeVisible()
    // Nothing failed: the failure path renders its reason inside the menu.
    await expect(menu.getByRole('alert')).toHaveCount(0)
  })

  await test.step('the copied text names the folder and the entry document', async () => {
    const expected = [
      `Your working directory is \`${folder}\``,
      '',
      `That folder is "${COPY_NAME}", a Cinna local agent: its manifest, prompts, scripts and knowledge all live inside it.`,
      '',
      "Read `AGENTS.md` in that folder first — it explains the folder's structure and how to work on this agent, and points at every other file you need.",
      '',
      'You are working *on* this agent, not running it. Keep every change inside that folder, and follow what you read there.'
    ].join('\n')

    const clipboard = await cinna.electronApp.evaluate(({ clipboard }) => clipboard.readText())
    expect(clipboard).toBe(expected)

    const built = await page.evaluate(
      (id) => window.api.localAgents.initPrompt(id),
      agent!.id
    )
    expect(built).toBe(expected)
  })

  await test.step('the confirmation reverts and the menu is still open', async () => {
    await expect(menu.getByRole('menuitem', { name: COPY_ITEM })).toBeVisible()
  })
})

/**
 * The header's Quick actions menu starts with the Adds: from the chat, each opens its
 * settings tab with that tab's own dialog up. The tools are in ⋯ → Open in, a
 * submenu beside the menu; no tool is launched here.
 */
test('the Quick actions menu opens each add dialog, and ⋯ → Open in lists the tools', async ({ cinna }, testInfo) => {
  await cinna.skipOnboarding()
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, 'Add Menu Agent')
  await cinna.relaunch()
  await cinna.skipOnboarding()
  const { page } = cinna
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: agent.name, exact: true }).click()

  const settings = page.getByRole('button', { name: 'Settings', exact: true })
  const add = page.getByRole('button', { name: 'Quick actions', exact: true })
  const menu = page.getByRole('menu', { name: 'Quick actions', exact: true })
  for (const [item, tab, dialog] of [
    ['Add credential', /^Credentials/, /^Attach credential/],
    ['Add addon', /^Addons/, `Addons for ${agent.name}`],
    ['Add schedule', /^Schedules/, 'New schedule']
  ] as const) {
    await test.step(item, async () => {
      await expect(settings).toBeVisible()
      await add.click()
      if (item === 'Add credential') await page.screenshot({ path: testInfo.outputPath('add-menu.png') })
      await menu.getByRole('menuitem', { name: item, exact: true }).click()
      await expect(menu).toBeHidden()
      const opened = page.getByRole('dialog', { name: dialog })
      await expect(opened).toBeVisible()
      await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveText(tab)
      await page.screenshot({ path: testInfo.outputPath(`${item.replace(' ', '-')}.png`) })
      await page.keyboard.press('Escape')
      await expect(opened).toBeHidden()
      await page.getByRole('button', { name: 'Start chat', exact: true }).click()
    })
  }

  await test.step('⋯ → Open in opens beside the menu, which stays open', async () => {
    await page.getByRole('button', { name: 'More actions', exact: true }).click()
    const actions = page.getByRole('menu', { name: 'Agent actions', exact: true })
    await actions.getByRole('menuitem', { name: 'Open in', exact: true }).click()
    await expect(page.getByRole('menu', { name: 'Open in', exact: true })).toBeVisible()
    await expect(actions).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('open-in.png') })
  })
})
