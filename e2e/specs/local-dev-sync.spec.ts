import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { repoRoot } from '../playwright.config'
import { addCinnaProfile, fakeLocalDevServer, seedFakeToolchain, type FakeLocalDevServer } from '../fixtures/fakeCinnaLocalDev'

/**
 * What syncs on this computer: the sidebar's Local development icon (green dot, popover of
 * Mutagen sessions grouped by profile, Stop) and Settings → Local Development → Synced agents.
 *
 * Arranged over a loopback server and a stand-in `cinna` (`fakeCinnaLocalDev.ts`): the app's
 * reconciler, grouping, polling, Stop, and the synced-agents calls are real; the CLI's answers
 * to `sync sessions`, `sync stop`, `account synced-agents`, `agent free-space` and `agent unsync`
 * come from files under `<HOME>/sync-fixture/`. A regular file at `<HOME>/.mutagen/daemon/daemon.sock`
 * stands in for a running Mutagen daemon (the service does not spawn without it); no Mutagen runs.
 *
 * Proves: the green dot while a session is connected; the popover groups by profile (signed-in
 * first, a second profile on the same server, "Unknown profile" for kind other and for a foreign
 * account root, paused hidden); Stop removes a row, a refused Stop says why on its row and keeps
 * the popover open; the Synced agents section lists first and fills in sizes, confirms Free up
 * space and Remove local copy, and explains unsynced_changes with no force option; the icon shows
 * for a local profile while a session is active.
 * Does not prove: the real cinna-cli's shapes (cinna-cli's own tests), build-session rows,
 * the 30 s poll, or a real Mutagen daemon.
 */

const ALPHA = 'acct-alpha-1111'
const BRAVO = 'acct-bravo-2222'
const SHOTS = join(repoRoot, 'e2e', 'test-results', 'live-sync-screens')

test.use({ engine: true })

let fake: FakeLocalDevServer

test.beforeEach(async () => {
  fake = await fakeLocalDevServer([
    { id: ALPHA, role: 'agent-developer' },
    { id: BRAVO, role: 'agent-developer' }
  ])
  mkdirSync(SHOTS, { recursive: true })
})

test.afterEach(async () => {
  // The app's keep-alive connection would hold close() open until the hook times out.
  fake.server.closeAllConnections()
  await new Promise<void>((resolve) => fake.server.close(() => resolve()))
})

const fixtureDir = (cinna: CinnaApp): string => join(cinna.sandbox.home, 'sync-fixture')

function writeLines(cinna: CinnaApp, name: string, rows: object[]): void {
  writeFileSync(join(fixtureDir(cinna), name), rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''))
}

function session(over: Record<string, unknown>): Record<string, unknown> {
  return {
    name: null, kind: 'cinna', agent_id: null, agent_name: null, platform_url: fake.host, workspace_path: null,
    account_root: null, state: 'connected', mode: 'background', last_sync_at: null, conflict_count: 0, ...over
  }
}

/** The fake daemon socket, the fixture folder, the toolchain and the consent answer, before any profile exists. */
async function arrangeSandbox(cinna: CinnaApp): Promise<void> {
  await cinna.skipOnboarding()
  seedFakeToolchain(cinna.sandbox.userData)
  mkdirSync(join(cinna.sandbox.home, '.mutagen', 'daemon'), { recursive: true })
  writeFileSync(join(cinna.sandbox.home, '.mutagen', 'daemon', 'daemon.sock'), '')
  mkdirSync(fixtureDir(cinna), { recursive: true })
  writeLines(cinna, 'sessions.ndjson', [])
  writeLines(cinna, 'agents.ndjson', [])
  writeLines(cinna, 'agents-sized.ndjson', [])
  await cinna.page.evaluate((host) => window.api.localDev.consent(host, true), fake.hostPart)
}

async function signInReady(cinna: CinnaApp, userId: string, accountId: string): Promise<string> {
  const result = await cinna.page.evaluate((id) => window.api.auth.login({ userId: id }), userId)
  expect(result.success, JSON.stringify(result)).toBe(true)
  const folder = `${fake.hostPart.replace(/:/g, '_')}~${accountId}`
  await expect
    .poll(async () => (await cinna.page.evaluate(() => window.api.localDev.getState())) as { phase: string; workspacePath?: string }, {
      message: `local development should be ready in ${folder}`,
      timeout: 60_000
    })
    .toMatchObject({ phase: 'ready', workspacePath: expect.stringContaining(folder) })
  return ((await cinna.page.evaluate(() => window.api.localDev.getState())) as { workspacePath: string }).workspacePath
}

const refresh = (cinna: CinnaApp): Promise<unknown> => cinna.page.evaluate(() => window.api.localDev.refreshSyncOverview())

const alphaLabel = (): string => `Alpha · ${fake.hostPart}`
const bravoLabel = (): string => `Bravo · ${fake.hostPart}`

interface Arranged { alphaWs: string; bravoWs: string }

async function arrangeTwoProfiles(cinna: CinnaApp): Promise<Arranged> {
  await arrangeSandbox(cinna)
  const alphaId = await addCinnaProfile(cinna, fake.host, ALPHA, 'Alpha')
  await addCinnaProfile(cinna, fake.host, BRAVO, 'Bravo')
  const alphaWs = await signInReady(cinna, alphaId, ALPHA)
  const bravoWs = join(dirname(alphaWs), `${fake.hostPart.replace(/:/g, '_')}~${BRAVO}`)
  return { alphaWs, bravoWs }
}

function writeSessions(cinna: CinnaApp, { alphaWs, bravoWs }: Arranged): void {
  writeLines(cinna, 'sessions.ndjson', [
    session({ identifier: 'sess-alpha-1', agent_id: 'ag-1', agent_name: 'Invoice Bot', workspace_path: join(alphaWs, 'invoice-bot'), account_root: alphaWs, mode: 'foreground', conflict_count: 2 }),
    session({ identifier: 'sess-bravo-1', agent_id: 'ag-2', agent_name: 'Bravo Helper', workspace_path: join(bravoWs, 'bravo-helper'), account_root: bravoWs }),
    session({ identifier: 'sess-other-1', kind: 'other', name: 'Photos backup', workspace_path: '/data/photos' }),
    session({ identifier: 'sess-foreign-1', agent_id: 'ag-9', agent_name: 'Stranger Agent', platform_url: 'https://elsewhere.example.com', workspace_path: '/elsewhere/Cloud/stranger-agent', account_root: '/elsewhere/Cloud' }),
    session({ identifier: 'sess-paused-1', agent_id: 'ag-3', agent_name: 'Sleepy Agent', workspace_path: join(alphaWs, 'sleepy'), account_root: alphaWs, state: 'paused' })
  ])
}

const trigger = (cinna: CinnaApp): ReturnType<CinnaApp['page']['getByRole']> =>
  cinna.page.getByRole('button', { name: 'Local development is ready — start building' })
const popover = (cinna: CinnaApp): ReturnType<CinnaApp['page']['locator']> => cinna.page.locator('div[aria-label="Sync sessions"]')
const shot = (cinna: CinnaApp, name: string): Promise<Buffer> => cinna.page.screenshot({ path: join(SHOTS, `${name}.png`) })

async function openPopover(cinna: CinnaApp): Promise<void> {
  await trigger(cinna).hover()
  await expect(popover(cinna)).toBeVisible()
}

test('the icon shows a green dot and a popover grouped by profile, with paused sessions left out', async ({ cinna }) => {
  const arranged = await arrangeTwoProfiles(cinna)
  await expect(cinna.page.locator('[data-dot="connected"]')).toHaveCount(0)
  writeSessions(cinna, arranged)
  await refresh(cinna)
  await expect(cinna.page.locator('[data-dot="connected"]')).toBeVisible()

  for (const theme of ['light', 'dark']) {
    await cinna.page.evaluate((t) => localStorage.setItem('cinna-theme', t), theme)
    await cinna.page.reload()
    await expect(cinna.page.locator('html')).toHaveAttribute('data-theme', theme)
    await openPopover(cinna)
    const pop = popover(cinna)
    await expect(pop.locator('section > p')).toHaveText([alphaLabel(), bravoLabel(), 'Unknown profile'])
    await expect(pop.getByText('Local development is ready — start building', { exact: true })).toBeVisible()

    const alpha = pop.locator(`section[aria-label="${alphaLabel()}"]`)
    await expect(alpha).toContainText('Invoice Bot')
    await expect(alpha).toContainText('cinna dev · 2 conflicts')
    const bravo = pop.locator(`section[aria-label="${bravoLabel()}"]`)
    await expect(bravo).toContainText('Bravo Helper')
    await expect(bravo).not.toContainText('Invoice Bot')

    const unknown = pop.locator('section[aria-label="Unknown profile"]')
    await expect(unknown).toContainText('Photos backup')
    await expect(unknown).toContainText('Stranger Agent')
    await expect(unknown).toContainText('stranger-agent · elsewhere.example.com')
    await expect(pop.getByText('Connected')).toHaveCount(0)
    await expect(pop.getByText('Sleepy Agent')).toHaveCount(0)
    await shot(cinna, `popover-${theme}`)
    await cinna.page.mouse.move(600, 300)
    await expect(popover(cinna)).toHaveCount(0)
  }
})

test('Stop leaves the row reading Stopped; a refused Stop says why on its row, grows the popover upward and leaves it open', async ({ cinna }) => {
  const arranged = await arrangeTwoProfiles(cinna)
  writeSessions(cinna, arranged)
  writeFileSync(join(fixtureDir(cinna), 'stop-fail'), 'sess-bravo-1\n')
  await refresh(cinna)
  await openPopover(cinna)
  const pop = popover(cinna)

  const bravoRow = pop.getByRole('listitem').filter({ hasText: 'Bravo Helper' })
  await bravoRow.hover()
  await shot(cinna, 'stop-hover')
  const before = (await pop.boundingBox())!
  await pop.getByRole('button', { name: 'Stop syncing Bravo Helper' }).click()
  await expect(bravoRow.getByRole('alert')).toHaveText('Could not stop syncing Bravo Helper: Mutagen could not pause the session sess-bravo-1')
  await expect(pop).toBeVisible()
  // The error line grows the popover upward: its bottom edge (over the trigger) does not move down.
  const after = (await pop.boundingBox())!
  expect(after.y + after.height).toBeLessThanOrEqual(before.y + before.height + 1)
  expect(after.height).toBeGreaterThan(before.height)
  await expect(bravoRow).toContainText('Bravo Helper')
  await shot(cinna, 'stop-error')

  const alphaRow = pop.getByRole('listitem').filter({ hasText: 'Invoice Bot' })
  await alphaRow.hover()
  await pop.getByRole('button', { name: 'Stop syncing Invoice Bot' }).click()
  // The stopped row stays where it was, reading Stopped, so the rows below do not slide under the pointer.
  await expect(alphaRow).toContainText('Stopped')
  await expect(alphaRow.getByRole('button')).toHaveCount(0)
  await expect(pop.getByText('Bravo Helper', { exact: true })).toBeVisible()
  await expect(pop.locator('section > p')).toHaveText([alphaLabel(), bravoLabel(), 'Unknown profile'])
  await shot(cinna, 'stop-stopped')
})

test('the icon stays visible for a local profile while a session is active', async ({ cinna }) => {
  await arrangeSandbox(cinna)
  const page = cinna.page
  await expect(page.getByRole('button', { name: 'Sync sessions', exact: true })).toHaveCount(0)
  writeLines(cinna, 'sessions.ndjson', [session({ identifier: 'sess-other-1', kind: 'other', name: 'Photos backup', workspace_path: '/data/photos' })])
  await refresh(cinna)
  const icon = page.getByRole('button', { name: 'Sync sessions', exact: true })
  await expect(icon).toBeVisible()
  await expect(page.locator('[data-dot="connected"]')).toBeVisible()
  await icon.hover()
  await expect(popover(cinna).locator('section > p')).toHaveText(['Unknown profile'])
  await expect(popover(cinna)).toContainText('Photos backup')
  await shot(cinna, 'local-profile-popover')
})

test('Settings lists the synced agents, fills in sizes, confirms both actions and explains unsynced changes', async ({ cinna }) => {
  const arranged = await arrangeTwoProfiles(cinna)
  const page = cinna.page
  const agent = (id: string, name: string, state: string, sizes: object | null, extra: object = {}): object => ({
    agent_id: id, name, workspace_path: join(arranged.alphaWs, id), state, detail: null,
    last_sync_at: '2026-12-01T10:00:00Z', held_back: [], sizes, ...extra
  })
  const rows = [
    (sizes: boolean) => agent('ag-1', 'Invoice Bot', 'live', sizes ? { workspace: 52428800, reclaimable: 12582912 } : null,
      { held_back: [{ path: 'files/big', size: 314572800 }] }),
    (sizes: boolean) => agent('ag-2', 'Research Helper', 'paused', sizes ? { workspace: 2097152, reclaimable: 1048576 } : null),
    (sizes: boolean) => agent('ag-3', 'Legacy Tool', 'not_syncing', sizes ? { workspace: 1048576, reclaimable: 1048576 } : null)
  ]
  writeLines(cinna, 'agents.ndjson', rows.map((row) => row(false)))
  writeLines(cinna, 'agents-sized.ndjson', rows.map((row) => row(true)))
  writeFileSync(join(fixtureDir(cinna), 'unsynced-id'), 'ag-3\n')
  const gate = join(fixtureDir(cinna), 'sizes-gate')
  writeFileSync(gate, '')

  await page.reload()
  // The footer icon opens the build page; its Settings button shows the build runtime, Cinna workspace and Synced agents.
  await trigger(cinna).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()

  await expect(page.getByRole('heading', { name: 'Cinna workspace' })).toBeVisible()
  const list = page.getByRole('list', { name: 'Synced agents' })
  const row = (name: string): ReturnType<typeof list.getByRole> => list.getByRole('listitem').filter({ hasText: name })

  await test.step('the list comes first, sizes read Measuring… until they arrive', async () => {
    await expect(row('Research Helper')).toContainText('Paused, resumes on next use')
    await expect(row('Invoice Bot')).toContainText('Measuring…')
    await expect(row('Invoice Bot')).toContainText('Held back: files/big (300 MB)')
    await page.getByRole('heading', { name: 'Synced agents' }).scrollIntoViewIfNeeded()
    await shot(cinna, 'settings-measuring')
    rmSync(gate)
    await expect(row('Invoice Bot')).toContainText('50 MB on disk · 12 MB can be freed')
    await expect(row('Invoice Bot')).not.toContainText('Measuring…')
    await page.getByRole('heading', { name: 'Synced agents' }).scrollIntoViewIfNeeded()
    await shot(cinna, 'settings-synced-agents')
  })

  await test.step('Free up space confirms, then says what it freed', async () => {
    await page.getByRole('button', { name: 'Actions for Invoice Bot' }).click()
    await page.getByRole('menuitem', { name: 'Free up space' }).click()
    await expect(row('Invoice Bot')).toContainText('Free up space for Invoice Bot?')
    await expect(row('Invoice Bot')).toContainText('The cloud agent is not touched.')
    await shot(cinna, 'confirm-free-space')
    await row('Invoice Bot').getByRole('button', { name: 'Free up space', exact: true }).click()
    await expect(row('Invoice Bot')).toContainText('Freed 12 MB.')
    await expect(row('Invoice Bot')).toContainText('Kept 1 file')
    // The confirm's buttons stay put, disabled, until the hold ends; then the row's controls return.
    await expect(row('Invoice Bot').getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await expect(row('Invoice Bot').getByRole('button', { name: 'Cancel' })).toHaveCount(0, { timeout: 10_000 })
  })

  await test.step('Remove local copy confirms, then explains unsynced changes with no force option', async () => {
    await page.getByRole('button', { name: 'Actions for Legacy Tool' }).click()
    await page.getByRole('menuitem', { name: 'Remove local copy' }).click()
    await expect(row('Legacy Tool')).toContainText('Remove the local copy of Legacy Tool?')
    await expect(row('Legacy Tool')).toContainText('The cloud agent and its files are not touched.')
    await shot(cinna, 'confirm-remove')
    await row('Legacy Tool').getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(row('Legacy Tool').getByRole('alert')).toHaveText(
      'Nothing was removed: 4 files here are not in the cloud copy yet (src/a.py, src/b.py, notes/c.md…). Push them (cinna sync push) or resolve the conflicts, then try again.'
    )
    await expect(page.getByRole('button', { name: /force|anyway|delete anyway/i })).toHaveCount(0)
    await expect(row('Legacy Tool')).toBeVisible()
    await expect(row('Legacy Tool').getByRole('button', { name: 'Remove', exact: true })).toBeDisabled()
    await shot(cinna, 'error-unsynced-changes')
    await expect(row('Legacy Tool').getByRole('button', { name: 'Cancel' })).toHaveCount(0, { timeout: 10_000 })
  })

  await test.step('a removal that succeeds takes the row away', async () => {
    await page.getByRole('button', { name: 'Actions for Research Helper' }).click()
    await page.getByRole('menuitem', { name: 'Remove local copy' }).click()
    await row('Research Helper').getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(row('Research Helper')).toHaveCount(0, { timeout: 10_000 })
    await expect(row('Legacy Tool')).toBeVisible()
  })
})
