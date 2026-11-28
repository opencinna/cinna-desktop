import type { Page } from '@playwright/test'
import { expect, q, test } from '../fixtures/vm'

/**
 * Claude Desktop and ChatGPT in the real `/Applications` of a bare Mac: the
 * first-run Welcome marks their cards "Detected", and finding them raises no
 * system dialog.
 *
 * The bundles are stubs — `Contents/Info.plist` carrying the vendor's bundle
 * id, the one file detection opens. Detection now runs **before Welcome
 * paints** (`local-tools:ai-sources`, primed when the profile is ready, and
 * the card list is fixed at mount), so they are planted before launch
 * (`beforeLaunch`), with no `CINNA_DESKTOP_APP_ROOTS` override: the
 * production roots.
 *
 * Detection reads cheap facts only — the bundle's plist, the binaries on
 * disk, PATH — never a login probe, `~/Library` or the Keychain, which is the
 * property this lane exists to hold. The Claude card is never pressed: with no
 * Claude Code login it would open a real browser sign-in. The ChatGPT card is,
 * after a dummy API-key `~/.codex/auth.json` — the pinned `codex login status`
 * reads that file with no network (checked against codex 0.155.0 behind a dead
 * proxy: "Logged in using an API key", exit 0), so the connect downloads the
 * pinned Codex and adopts it without a sign-in.
 */

function plantApps(): string {
  const plant = (bundle: string, bundleId: string): string => {
    const contents = `/Applications/${bundle}/Contents`
    const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`
    return `mkdir -p ${q(contents)} && printf '%s\\n' ${q(plist)} > ${q(`${contents}/Info.plist`)}`
  }
  return `${plant('Claude.app', 'com.anthropic.claudefordesktop')} && ${plant('ChatGPT.app', 'com.openai.codex')}`
}

const cards = (page: Page) => page.getByRole('list', { name: 'AI sources' })

async function expectDetectedOnWelcome(page: Page): Promise<void> {
  await expect(page.getByText('Welcome to Cinna', { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(cards(page).getByRole('button', { name: 'Claude', exact: true })).toHaveAccessibleDescription(
    'Requires a paid Claude subscription. Detected'
  )
  await expect(cards(page).getByRole('button', { name: 'ChatGPT', exact: true })).toHaveAccessibleDescription(
    'Requires a paid ChatGPT subscription. Detected'
  )
  // Nothing of Antigravity's is on a bare Mac.
  await expect(cards(page).getByRole('button', { name: 'Antigravity', exact: true })).toHaveAccessibleDescription(
    'Google account; free tiers are very limited.'
  )
  await expect(page.getByRole('button', { name: 'Skip for now', exact: true })).toBeVisible()
}

test.describe('desktop apps planted before launch', () => {
  test.use({ beforeLaunch: plantApps() })

  test('Welcome marks Claude and ChatGPT Detected, with no system dialog', async ({ vm }) => {
    const { page } = vm
    vm.step('Welcome with planted apps')
    await expectDetectedOnWelcome(page)
    expect((await page.evaluate(() => window.api.localTools.aiSources())).engines).toEqual({
      claude: { detected: true },
      codex: { detected: true },
      antigravity: { detected: false }
    })
    // A privacy prompt raised by reading the bundles would arrive in this window.
    vm.step('idle on Welcome')
    await page.waitForTimeout(20_000)
  })
})

test.describe('desktop apps and a signed-in Codex', () => {
  test.use({
    beforeLaunch:
      `${plantApps()} && mkdir -p ~/.codex && printf '%s\\n' ${q('{"OPENAI_API_KEY":"sk-dummy-not-a-key"}')} > ~/.codex/auth.json`
  })

  test('the ChatGPT card downloads the pinned CLI and makes it the Default runtime', async ({ vm }) => {
    const { page } = vm
    await expectDetectedOnWelcome(page)

    vm.step('ChatGPT card: Codex download and login check')
    await cards(page).getByRole('button', { name: 'ChatGPT', exact: true }).click()
    // The pinned Codex is ~90 MB; Welcome leaves only on `enabled`. (A connected
    // first run may then open Add an agent; whether it does depends on how fast
    // the cold probes answer, so it is not asserted here.)
    await expect(page.getByRole('button', { name: 'Chats', exact: true })).toBeVisible({ timeout: 10 * 60_000 })
    await expect(page.getByText('Welcome to Cinna', { exact: true })).toHaveCount(0)
    expect(await page.evaluate(() => window.api.settings.getAll().then((s) => s.localAgentsDefaultEngine))).toBe('codex')
    expect(await page.evaluate(() => window.api.engine.defaultRuntime().then((d) => d.engine))).toBe('codex')
    expect(await page.evaluate(() => window.api.localTools.codexAuth())).toEqual({ state: 'logged_in', method: 'api_key' })
  })
})
