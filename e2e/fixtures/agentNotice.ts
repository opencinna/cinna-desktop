import type { Locator, Page } from '@playwright/test'

/** The blue dots of agents' info notices (`agent_transition` rows) in the compact transcript. */
export function agentNoticeDots(page: Page): Locator {
  return page.locator('[data-dot-kind="agent_notice"]')
}

/** Expands every closed dots group holding an agent notice and returns the row whose whole text is `text`. */
export async function openAgentNotice(page: Page, text: string): Promise<Locator> {
  await agentNoticeDots(page).first().waitFor()
  const headers = page.locator('[data-group-header]').filter({ has: agentNoticeDots(page) })
  for (const header of await headers.all()) {
    if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click()
  }
  // Compared with whitespace collapsed: a notice may hold line breaks.
  return page.locator('[data-notice-text]').and(page.getByText(text, { exact: true }))
}
