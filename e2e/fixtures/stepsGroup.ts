import { expect, type Page } from '@playwright/test'

/**
 * Compact mode folds an allowed permission ask in a finished turn into the
 * dots group as a `permission` dot; its card (title, command, "Allowed…") is
 * visible only after the group is expanded. Assert the dot, then expand.
 */
export async function expandPermissionDots(page: Page): Promise<void> {
  await expect(page.locator('[data-dot-kind="permission"]').first()).toBeVisible()
  const group = page.getByRole('button', { name: /^Expand \d+ steps?$/ })
  await expect(group.first()).toBeVisible()
  for (const button of await group.all()) await button.click()
}
