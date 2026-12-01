import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import {
  addCinnaProfile,
  fakeLocalDevServer,
  seedFakeToolchain,
  type FakeLocalDevServer
} from '../fixtures/fakeCinnaLocalDev'

/**
 * Build mode keeps one workspace per Cinna account: `<AgentsHome>/Cloud/<host>~<backendUserId>/`.
 *
 * Arranged against a loopback server and a stand-in `cinna` (`fakeCinnaLocalDev.ts`), so the
 * reconciler, its `/users/me` role check, the setup-token mint and the folder naming are the
 * app's own. The profiles are written straight into the sandbox database with tokens whose
 * `sub` is the account id; `auth.login` is the user's switch and runs the reconcile.
 *
 * Proves: two accounts on one server each reach `ready` in a folder of their own, switching
 * back and forth lands on the same folder and never passes through `account_mismatch`; an
 * `agent-user` profile is `unsupported/role` even though a builder's folder for it exists.
 * Does not prove: the real cinna-cli's output (`cinna-integration.spec.ts`), migration of a
 * legacy shared `Cloud/<host>/` (unit tests), or the Reconnect flow.
 */

const ALPHA = 'acct-alpha-1111'
const BRAVO = 'acct-bravo-2222'
const CHARLIE = 'acct-charlie-3333'

test.use({ engine: true })

let fake: FakeLocalDevServer

test.beforeEach(async () => {
  fake = await fakeLocalDevServer([
    { id: ALPHA, role: 'agent-developer' },
    { id: BRAVO, role: 'agent-developer' },
    { id: CHARLIE, role: 'agent-user' }
  ])
})

test.afterEach(async () => {
  await new Promise<void>((resolve) => fake.server.close(() => resolve()))
})

type Ready = { phase: 'ready'; workspacePath: string }

async function arrange(cinna: CinnaApp, accounts: Record<string, string>): Promise<Record<string, string>> {
  await cinna.skipOnboarding()
  seedFakeToolchain(cinna.sandbox.userData)
  // The consent answer is per host and is what the consent screen records.
  await cinna.page.evaluate((host) => window.api.localDev.consent(host, true), fake.hostPart)
  // Every state push, so "never account_mismatch" is a statement about the whole run.
  await cinna.page.evaluate(() => {
    const seen: unknown[] = []
    ;(window as unknown as { __localDevSeen: unknown[] }).__localDevSeen = seen
    window.api.localDev.onState((state) => seen.push(state))
  })
  const ids: Record<string, string> = {}
  for (const [name, accountId] of Object.entries(accounts)) {
    ids[name] = await addCinnaProfile(cinna, fake.host, accountId, name)
  }
  return ids
}

async function switchTo(cinna: CinnaApp, userId: string): Promise<void> {
  const result = await cinna.page.evaluate((id) => window.api.auth.login({ userId: id }), userId)
  expect(result.success, JSON.stringify(result)).toBe(true)
}

async function expectReadyAt(cinna: CinnaApp, accountId: string): Promise<string> {
  const folder = `${fake.hostPart.replace(/:/g, '_')}~${accountId}`
  await expect
    .poll(async () => (await cinna.page.evaluate(() => window.api.localDev.getState())) as { phase: string; workspacePath?: string }, {
      message: `local development should be ready in ${folder}`,
      timeout: 60_000
    })
    .toMatchObject({ phase: 'ready', workspacePath: expect.stringMatching(new RegExp(`/Cloud/${folder.replace(/[.]/g, '\\.')}$`)) })
  const state = (await cinna.page.evaluate(() => window.api.localDev.getState())) as Ready
  return state.workspacePath
}

test('two Cinna profiles on one server each build in their own account folder, and switching never shows a mismatch', async ({
  cinna
}) => {
  const ids = await arrange(cinna, { Alpha: ALPHA, Bravo: BRAVO })

  let alpha = ''
  let bravo = ''
  await test.step('the first profile reaches ready in its own folder', async () => {
    await switchTo(cinna, ids.Alpha)
    alpha = await expectReadyAt(cinna, ALPHA)
    expect(alpha.startsWith(cinna.sandbox.home)).toBe(true)
    const account = JSON.parse(readFileSync(join(alpha, '.cinna', 'account.json'), 'utf8')) as { account_id: string }
    expect(account.account_id).toBe(ALPHA)
  })

  await test.step('the second profile reaches ready in a sibling folder of its own', async () => {
    await switchTo(cinna, ids.Bravo)
    bravo = await expectReadyAt(cinna, BRAVO)
    expect(bravo).not.toBe(alpha)
    expect(dirname(bravo)).toBe(dirname(alpha))
    const account = JSON.parse(readFileSync(join(bravo, '.cinna', 'account.json'), 'utf8')) as { account_id: string }
    expect(account.account_id).toBe(BRAVO)
    expect(existsSync(join(alpha, '.cinna', 'account.json'))).toBe(true)
  })

  await test.step('switching back and forth returns to the same folders', async () => {
    await switchTo(cinna, ids.Alpha)
    expect(await expectReadyAt(cinna, ALPHA)).toBe(alpha)
    await switchTo(cinna, ids.Bravo)
    expect(await expectReadyAt(cinna, BRAVO)).toBe(bravo)
    await switchTo(cinna, ids.Alpha)
    expect(await expectReadyAt(cinna, ALPHA)).toBe(alpha)
  })

  await test.step('no state in the whole run was an account mismatch', async () => {
    const seen = (await cinna.page.evaluate(() => (window as unknown as { __localDevSeen: Array<{ phase: string; reason?: string }> }).__localDevSeen))
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.filter((state) => state.phase === 'attention')).toEqual([])
    await expect(cinna.page.getByText(/This workspace belongs to/)).toHaveCount(0)
  })
})

test('an agent-user profile is unsupported for its role even when a builder folder for it exists', async ({ cinna }) => {
  const ids = await arrange(cinna, { Alpha: ALPHA, Charlie: CHARLIE })

  // The builder's reconcile makes the agents home and Cloud/ folder; the folder a
  // finished setup of Charlie's account would have left is placed beside it.
  await switchTo(cinna, ids.Alpha)
  const alpha = await expectReadyAt(cinna, ALPHA)
  const charlieFolder = join(dirname(alpha), `${fake.hostPart.replace(/:/g, '_')}~${CHARLIE}`)
  mkdirSync(join(charlieFolder, '.cinna'), { recursive: true })
  writeFileSync(join(charlieFolder, '.cinna', 'account.json'), JSON.stringify({ account_id: CHARLIE }))

  await switchTo(cinna, ids.Charlie)
  await expect
    .poll(() => cinna.page.evaluate(() => window.api.localDev.getState()), {
      message: 'an agent-user profile must not reach ready',
      timeout: 60_000
    })
    .toMatchObject({ phase: 'unsupported', reason: 'role' })
  expect(fake.requests).toContain('GET /api/v1/users/me')

  // An IPC login does not remount the shell; a reload is the renderer starting as the new profile.
  await cinna.page.reload()
  // A Cinna profile's avatar button is named by the initial of its display name.
  await cinna.page.getByRole('button', { name: 'C', exact: true }).click()
  await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
  // Settings lists the tab twice: under Default, and under Profile <name>, which is the one
  // that holds this account's setup status.
  await cinna.page.getByRole('button', { name: 'Local Development', exact: true }).nth(1).click()
  await expect(
    cinna.page.getByText(
      'This Cinna server restricts local development setup to accounts with the agent-developer or admin role, and this account has neither.',
      { exact: false }
    )
  ).toBeVisible()
})
