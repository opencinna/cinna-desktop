import type { Locator, Page } from '@playwright/test'

/** A `[Cinna]` message's blue dot in the compact transcript, by notice (`building_mode`, `ready`, `dismissed`, …). */
export function cinnaNoticeDot(page: Page, id: string): Locator {
  return page.locator(`[data-cinna-notice-dot="${id}"]`)
}

/** Expands the dots group holding the notice (if it is closed) and returns the notice's line. */
export async function openCinnaNotice(page: Page, id: string): Promise<Locator> {
  const header = page.locator('[data-group-header]').filter({ has: cinnaNoticeDot(page, id) })
  await header.waitFor()
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click()
  return page.locator(`[data-cinna-notice="${id}"]`)
}
