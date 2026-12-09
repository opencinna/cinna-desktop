import { test, expect, type CinnaApp } from '../fixtures/app'

/**
 * The open chat in a collapsed group peeks out: opened from chat search, an old
 * chat in the closed "Previous chats" group shows alone under that still-closed
 * header, with the usual row menu, so it can be pinned from there; opening
 * another chat takes the peek away.
 *
 * Arranged over IPC with no model, engine or credential; two chats are dated a
 * month back through a second handle on the sandbox database (no IPC dates a
 * message), so a `relaunch()` follows.
 */

const OLD = 'E2E peek old chat'
const OLD_SIBLING = 'E2E peek old sibling chat'
const TODAY = 'E2E peek today chat'
const NEEDLE = 'zeppelin hangar inspection'

async function backdate(cinna: CinnaApp, stamps: Record<string, number>): Promise<void> {
  await cinna.electronApp.evaluate(({ app }, row) => {
    if (app.getPath('userData') !== row.userData) throw new Error('Not the isolated test profile')
    const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
    const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(`${row.userData}/cinna.db`, { fileMustExist: true })
    try {
      for (const [chatId, at] of Object.entries(row.stamps)) {
        db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ?').run(at, chatId)
        db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(at, chatId)
      }
    } finally { db.close() }
  }, { userData: cinna.sandbox.userData, stamps })
}

const header = (cinna: CinnaApp, name: string) =>
  cinna.page.locator('button[data-chat-group]').and(cinna.page.getByRole('button', { name, exact: true }))
const groupOf = (cinna: CinnaApp, name: string) => header(cinna, name).locator('xpath=../..')
const sidebarRow = (cinna: CinnaApp, title: string) =>
  cinna.page.locator('.app-sidebar-wrap').getByText(title, { exact: true })

test('an old chat opened from search peeks alone under its closed Previous chats header and can be pinned from there', async ({ cinna }) => {
  await cinna.skipOnboarding()
  const ids = await cinna.page.evaluate(async (input) => {
    await window.api.settings.set('autoChatTitles', false)
    const make = async (title: string, text: string): Promise<string> => {
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title })
      await window.api.chat.addMessage(chat.id, { role: 'user', content: text })
      return chat.id
    }
    return {
      old: await make(input.old, `Notes on the ${input.needle} schedule.`),
      sibling: await make(input.sibling, 'Nothing special here.'),
      today: await make(input.today, 'A chat from today.')
    }
  }, { old: OLD, sibling: OLD_SIBLING, today: TODAY, needle: NEEDLE })

  const now = new Date()
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const month = Math.floor((midnight - 30 * 24 * 3_600_000) / 1000)
  await backdate(cinna, { [ids.old]: month, [ids.sibling]: month })

  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.getByRole('button', { name: 'Chats list options', exact: true }).click()
  await cinna.page.getByRole('menuitemcheckbox', { name: 'Group by Date', exact: true }).click()
  await expect(cinna.page.getByRole('menuitemcheckbox', { name: 'Group by Date', exact: true })).toHaveAttribute('aria-checked', 'true')
  await cinna.page.keyboard.press('Escape')

  const previous = header(cinna, 'Previous chats')
  await expect(previous).toHaveAttribute('aria-expanded', 'false')
  await expect(sidebarRow(cinna, TODAY)).toBeVisible()
  await expect(sidebarRow(cinna, OLD)).toHaveCount(0)

  await test.step('open the old chat from chat search: only its row shows, the group stays closed', async () => {
    await cinna.page.keyboard.press('ControlOrMeta+f')
    const field = cinna.page.getByRole('combobox', { name: 'Search all chats', exact: true })
    await expect(field).toBeFocused()
    await field.pressSequentially(NEEDLE)
    const hit = cinna.page.getByRole('listbox', { name: 'Search results', exact: true }).getByRole('option')
    await expect(hit).toHaveCount(1)
    await hit.click()
    await expect(field).toHaveCount(0)

    await expect(previous).toHaveAttribute('aria-expanded', 'false')
    await expect(groupOf(cinna, 'Previous chats').locator('[data-chat-row]')).toHaveCount(1)
    await expect(groupOf(cinna, 'Previous chats').locator(`[data-chat-row="${ids.old}"]`)).toBeVisible()
    await expect(sidebarRow(cinna, OLD)).toBeVisible()
    await expect(sidebarRow(cinna, OLD_SIBLING)).toHaveCount(0)
  })

  await test.step('its row menu pins it into the Pinned block', async () => {
    await cinna.page.locator(`[data-chat-row="${ids.old}"]`).click({ button: 'right' })
    const menu = cinna.page.getByRole('menu', { name: 'Chat actions' })
    await expect(menu).toBeVisible()
    await menu.getByRole('menuitem', { name: 'Pin', exact: true }).click()
    await expect(menu).toHaveCount(0)
    await expect(header(cinna, 'Pinned')).toBeVisible()
    await expect(groupOf(cinna, 'Pinned').locator(`[data-chat-row="${ids.old}"]`)).toBeVisible()
    await expect(previous).toHaveAttribute('aria-expanded', 'false')
  })
})

test('opening another chat takes the peek away', async ({ cinna }) => {
  await cinna.skipOnboarding()
  const ids = await cinna.page.evaluate(async (input) => {
    await window.api.settings.set('autoChatTitles', false)
    const make = async (title: string): Promise<string> => {
      const chat = await window.api.chat.create()
      await window.api.chat.update(chat.id, { title })
      await window.api.chat.addMessage(chat.id, { role: 'user', content: `Hello from ${title}` })
      return chat.id
    }
    return { old: await make(input.old), today: await make(input.today) }
  }, { old: OLD, today: TODAY })
  await backdate(cinna, { [ids.old]: Math.floor((Date.now() - 30 * 24 * 3_600_000) / 1000) })
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.getByRole('button', { name: 'Chats list options', exact: true }).click()
  await cinna.page.getByRole('menuitemcheckbox', { name: 'Group by Date', exact: true }).click()
  await cinna.page.keyboard.press('Escape')

  await expect(header(cinna, 'Previous chats')).toHaveAttribute('aria-expanded', 'false')
  await cinna.page.keyboard.press('ControlOrMeta+f')
  await cinna.page.getByRole('combobox', { name: 'Search all chats', exact: true }).pressSequentially(`Hello from ${OLD}`)
  await cinna.page.getByRole('listbox', { name: 'Search results', exact: true }).getByRole('option').click()
  await expect(cinna.page.locator(`[data-chat-row="${ids.old}"]`)).toBeVisible()

  // The click leaves the pointer on the list, which holds the old peek; moving
  // it off the list releases it.
  await sidebarRow(cinna, TODAY).click()
  await cinna.page.mouse.move(600, 400)
  await expect(cinna.page.locator(`[data-chat-row="${ids.old}"]`)).toHaveCount(0)
  await expect(header(cinna, 'Previous chats')).toHaveAttribute('aria-expanded', 'false')
})
