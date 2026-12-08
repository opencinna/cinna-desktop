import { test, expect, type CinnaApp } from '../fixtures/app'

/**
 * The Chats list's Drafts block: a chat left with an unsent message is drawn in
 * `group` "Drafts" below Pinned at once, with the pointer still on the list.
 * The chat on screen never joins. A pinned chat
 * keeps its place with a pencil. Opening a drafted chat brings its text back
 * and the row stays; "Discard draft" in the row menu takes it out at once, with
 * the pointer still on the list.
 *
 * Arranged over IPC with no model, engine or credential, no turn runs.
 */

const SHOT = '/tmp/chat-list-drafts-sidebar.png'
const TITLE = { a: 'E2E draft chat A', b: 'E2E plain chat B', p: 'E2E pinned chat P' }
const TEXT_A = 'Unsent words for chat A'
const TEXT_P = 'Unsent words for pinned chat P'

const rowOf = (cinna: CinnaApp, id: string) => cinna.page.locator(`[data-chat-row="${id}"]`)
const draftsGroup = (cinna: CinnaApp) => cinna.page.getByRole('group', { name: 'Drafts', exact: true })
const pinnedGroup = (cinna: CinnaApp) =>
  cinna.page.locator('button[data-chat-group]').and(cinna.page.getByRole('button', { name: 'Pinned', exact: true })).locator('xpath=../..')
const composer = (cinna: CinnaApp) => cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
const rowIds = (scope: ReturnType<CinnaApp['page']['locator']>) =>
  scope.locator('[data-chat-row]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-chat-row')))

/** Click the composer (the pointer leaves the list) and type. */
async function typeInComposer(cinna: CinnaApp, text: string): Promise<void> {
  await composer(cinna).click()
  await composer(cinna).fill(text)
  await expect(composer(cinna)).toHaveText(text)
}

/** Park the pointer on the composer, off the list. */
async function pointerOffList(cinna: CinnaApp): Promise<void> {
  const box = await composer(cinna).boundingBox()
  if (!box) throw new Error('The composer has no box')
  await cinna.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 })
}

test('a chat left with unsent text moves to Drafts at once; pinned keeps a pencil; Discard draft removes it at once', async ({ cinna }) => {
  await cinna.skipOnboarding()

  const ids = await cinna.page.evaluate(async (title) => {
    await window.api.settings.set('autoChatTitles', false)
    const make = async (name: string): Promise<string> => {
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title: name })
      await window.api.chat.addMessage(chat.id, { role: 'user', content: `Hello in ${name}` })
      return chat.id
    }
    const a = await make(title.a)
    const b = await make(title.b)
    const p = await make(title.p)
    await window.api.chat.setPinned(p, true)
    return { a, b, p }
  }, TITLE)

  await cinna.relaunch()
  await cinna.skipOnboarding()

  await test.step('The chat on screen is not a draft while it is typed in', async () => {
    await rowOf(cinna, ids.a).click()
    await typeInComposer(cinna, TEXT_A)
    await expect(draftsGroup(cinna)).toHaveCount(0)
    await expect(cinna.page.locator('[data-chat-draft]')).toHaveCount(0)
  })

  await test.step('Leaving it: it is in the block with the pointer still on the list', async () => {
    await rowOf(cinna, ids.b).click()
    await expect(rowOf(cinna, ids.b)).toHaveClass(/app-nav-active/)
    await expect(draftsGroup(cinna)).toBeVisible()
    expect(await rowIds(draftsGroup(cinna))).toEqual([ids.a])
    await expect(rowOf(cinna, ids.a)).toHaveCount(1)
    await expect(draftsGroup(cinna).locator('[data-chat-draft]')).toHaveCount(0)
    // Below Pinned, above the rest.
    const order = await cinna.page.locator('[role="group"][aria-label="Drafts"], button[data-chat-group]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim()))
    expect(order.indexOf('Drafts')).toBe(order.indexOf('Pinned') + 1)
    expect(order.indexOf('Drafts')).toBeGreaterThan(-1)
  })

  await test.step('A pinned chat keeps its place and wears the pencil', async () => {
    await rowOf(cinna, ids.p).click()
    await typeInComposer(cinna, TEXT_P)
    await rowOf(cinna, ids.b).click()
    await expect(rowOf(cinna, ids.p).locator('[data-chat-draft]')).toHaveCount(1)
    await pointerOffList(cinna)
    expect(await rowIds(pinnedGroup(cinna))).toEqual([ids.p])
    await expect(rowOf(cinna, ids.p).locator('[data-chat-draft]')).toHaveCount(1)
    expect(await rowIds(draftsGroup(cinna))).toEqual([ids.a])
  })

  await test.step('The tooltip of a drafted row has a Draft line', async () => {
    await rowOf(cinna, ids.a).hover()
    const tip = cinna.page.getByRole('tooltip')
    await expect(tip).toBeVisible()
    await expect(tip.getByText('Draft', { exact: true })).toBeVisible()
    await expect(tip.getByText(TEXT_A, { exact: true })).toBeVisible()
    await cinna.page.screenshot({ path: SHOT, animations: 'disabled' })
    await pointerOffList(cinna)
    await expect(tip).toHaveCount(0)
  })

  await test.step('Opening it from Drafts brings the text back and the row stays', async () => {
    await rowOf(cinna, ids.a).click()
    await expect(composer(cinna)).toHaveText(TEXT_A)
    await expect(rowOf(cinna, ids.a)).toHaveClass(/app-nav-active/)
    expect(await rowIds(draftsGroup(cinna))).toEqual([ids.a])
    await pointerOffList(cinna)
    expect(await rowIds(draftsGroup(cinna))).toEqual([ids.a])
  })

  await test.step('Discard draft removes it at once, and the composer opens empty', async () => {
    await rowOf(cinna, ids.b).click()
    await expect(rowOf(cinna, ids.b)).toHaveClass(/app-nav-active/)
    expect(await rowIds(draftsGroup(cinna))).toEqual([ids.a])
    await rowOf(cinna, ids.a).click({ button: 'right' })
    await cinna.page.getByRole('menuitem', { name: 'Discard draft', exact: true }).click()
    // The pointer is still on the list.
    await expect(draftsGroup(cinna)).toHaveCount(0)
    await expect(rowOf(cinna, ids.a)).toHaveCount(1)
    await expect(rowOf(cinna, ids.a).locator('[data-chat-draft]')).toHaveCount(0)

    await rowOf(cinna, ids.a).click()
    await expect(rowOf(cinna, ids.a)).toHaveClass(/app-nav-active/)
    await expect(composer(cinna)).toHaveText('')
    await expect(composer(cinna)).not.toContainText(TEXT_A)
  })
})
