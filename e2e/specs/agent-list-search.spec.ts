import { test, expect } from '../fixtures/app'

test('the Agents header search filters the list by place and name', async ({ cinna }, testInfo) => {
  await cinna.skipOnboarding()
  const page = cinna.page
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name: 'Add an agent', exact: true }).click()
  await page.getByRole('button', { name: /^Advanced options/ }).click()
  await page.getByRole('dialog', { name: 'Advanced options', exact: true }).locator('[data-settled="true"]').waitFor()
  await page.getByRole('button', { name: /A2A agent.*Agent Card URL/ }).click()
  await page.getByLabel('Agent Card URL', { exact: true }).fill('https://agent.example.com')
  await page.getByRole('button', { name: 'Save Agent', exact: true }).click()
  const row = page.getByRole('button', { name: 'A2A Agent', exact: true })
  await expect(row).toBeVisible()

  // Out of sight until the pointer is on the header.
  const search = page.getByRole('button', { name: 'Search agents', exact: true })
  // The pointer is sent again on each try: the real cursor crossing the window moves the hover.
  await expect(async () => {
    await page.mouse.move(600, 400)
    await expect(search).toHaveCSS('opacity', '0', { timeout: 1000 })
    await search.hover()
    await expect(search).toHaveCSS('opacity', '1', { timeout: 1000 })
  }).toPass({ timeout: 10_000 })
  await search.click()

  const popover = page.getByRole('dialog', { name: 'Search agents' })
  const field = popover.getByRole('textbox', { name: 'Search agents' })
  await expect(field).toBeFocused()
  // Beside the `+`, not over it.
  const plus = (await page.getByRole('button', { name: 'Add an agent', exact: true }).boundingBox())!
  expect((await popover.boundingBox())!.x).toBeGreaterThanOrEqual(plus.x + plus.width)
  await testInfo.attach('open', { body: await page.screenshot({ path: testInfo.outputPath('open.png') }), contentType: 'image/png' })

  await popover.getByRole('button', { name: 'Local', exact: true }).click()
  await expect(row).toBeHidden()
  await expect(page.getByText('No agents match')).toBeVisible()
  await expect(field).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('no-match.png') })
  await popover.getByRole('button', { name: 'Remote', exact: true }).click()
  await page.keyboard.type('a2a')
  await expect(row).toBeVisible()

  // A click on a result opens it and ends the search.
  await row.click()
  await expect(popover).toBeHidden()
  await expect(page.locator('.app-nav-active', { has: row })).toBeVisible()
  await search.click()
  await expect(field).toHaveValue('')
  await expect(popover.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // So does a click anywhere else.
  await page.keyboard.type('zzz')
  await expect(row).toBeHidden()
  await page.getByText('No agents match').click()
  await expect(popover).toBeHidden()
  await expect(row).toBeVisible()
})
