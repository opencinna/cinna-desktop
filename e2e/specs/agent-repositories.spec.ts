import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'

/**
 * The Repositories tab of a kit agent's Settings: GitHub clones in
 * `app-data/repos/`, read from disk (never through git). No network, no engine.
 * `shell.showItemInFolder` and `shell.openExternal` are recorded in main, so
 * nothing opens for real.
 */
const SECRET = 'ghp_FAKEcredential0123456789abcdef'
const LONG_OWNER = 'a-very-long-organisation-name-of-thirty'
const LONG_REPO = 'an-extremely-long-repository-name-that-keeps-going-and-going-and-going-on'
const LONG_BRANCH = 'feature/' + 'a-branch-name-that-is-also-absurdly-long-'.repeat(4) + 'end'

function git(cwd: string, home: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(home, '.gitconfig-e2e'),
      GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid',
      GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid'
    }
  })
}

function clone(cinna: CinnaApp, reposDir: string, dir: string, origin: string, branch: string): void {
  const path = join(reposDir, dir)
  mkdirSync(path, { recursive: true })
  const home = cinna.sandbox.home
  git(path, home, 'init', '-q', '--initial-branch=main')
  git(path, home, 'remote', 'add', 'origin', origin)
  if (branch !== 'main') git(path, home, 'checkout', '-q', '-b', branch)
}

test('the Repositories tab lists the clones in app-data/repos and acts on the right one', async ({ cinna }, testInfo) => {
  await cinna.skipOnboarding()
  const { page } = cinna
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, 'Repo Keeper')
  await cinna.relaunch()

  await cinna.electronApp.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __shellRepos: { folder: string[]; url: string[] } }
    g.__shellRepos = { folder: [], url: [] }
    shell.showItemInFolder = (p: string): void => { g.__shellRepos.folder.push(p) }
    shell.openExternal = async (u: string): Promise<void> => { g.__shellRepos.url.push(u) }
  })
  const opened = (): Promise<{ folder: string[]; url: string[] }> =>
    cinna.electronApp.evaluate(() => (globalThis as unknown as { __shellRepos: { folder: string[]; url: string[] } }).__shellRepos)

  await cinna.page.getByRole('button', { name: 'Agents', exact: true }).click()
  await cinna.page.getByRole('button', { name: 'Repo Keeper', exact: true }).click()
  await cinna.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const tab = cinna.page.getByRole('tab', { name: /^Repositories/ })
  await tab.click()

  await test.step('empty: no count, the empty sentence, the info tip', async () => {
    await expect(tab).toHaveText('Repositories')
    await expect(cinna.page.getByText('No repositories yet. Ask the agent to connect to one.')).toBeVisible()
    await cinna.page.screenshot({ path: testInfo.outputPath('1-empty.png') })
    await cinna.page.getByRole('button', { name: 'About repositories' }).click()
    await expect(cinna.page.getByText('To add a repository, ask the agent in a chat to connect to it.')).toBeVisible()
    await cinna.page.screenshot({ path: testInfo.outputPath('2-info-tip.png') })
    await cinna.page.keyboard.press('Escape')
  })

  const reposDir = join(agent.path, 'app-data', 'repos')
  await test.step('clones created on disk arrive on a window focus event', async () => {
    mkdirSync(reposDir, { recursive: true })
    clone(cinna, reposDir, 'secret-https', `https://octo:${SECRET}@github.com/acme/widgets.git`, 'main')
    clone(cinna, reposDir, 'scp-slash', 'git@github.com:acme/gadgets.git', 'feature/login-form')
    clone(cinna, reposDir, 'long', `https://github.com/${LONG_OWNER}/${LONG_REPO}.git`, LONG_BRANCH)
    clone(cinna, reposDir, 'gitlab', 'https://gitlab.com/acme/elsewhere.git', 'main')
    await cinna.page.evaluate(() => window.dispatchEvent(new Event('focus')))

    await expect(tab).toHaveText('Repositories3')
    const rows = cinna.page.locator('[data-repository-row]')
    await expect(rows).toHaveCount(3)
    await expect(rows.filter({ hasText: 'acme/widgets' })).toContainText('main')
    await expect(rows.filter({ hasText: 'acme/gadgets' })).toContainText('feature/login-form')
    await expect(rows.filter({ hasText: LONG_OWNER })).toContainText(LONG_BRANCH.slice(0, 20))
    await expect(cinna.page.getByText('elsewhere')).toHaveCount(0)
    await expect(cinna.page.getByRole('tab', { name: /^Repositories/ })).toBeVisible()
    await expect(cinna.page.getByText(SECRET)).toHaveCount(0)
    expect(await cinna.page.locator('body').innerHTML()).not.toContain(SECRET)
    expect(await cinna.page.locator('body').innerText()).not.toContain('octo')
    await cinna.page.screenshot({ path: testInfo.outputPath('3-list.png') })

    await cinna.page.setViewportSize({ width: 800, height: 700 })
    await expect(rows).toHaveCount(3)
    await cinna.page.screenshot({ path: testInfo.outputPath('4-list-800.png') })
  })

  await test.step('Open folder and Open on GitHub act on the right target', async () => {
    const gadgets = cinna.page.locator('[data-repository-row]').filter({ hasText: 'acme/gadgets' })
    await gadgets.getByRole('button', { name: 'Open folder app-data/repos/scp-slash' }).click()
    await expect.poll(async () => (await opened()).folder).toHaveLength(1)
    expect((await opened()).folder[0]).toMatch(/app-data\/repos\/scp-slash$/)
    expect((await opened()).url).toEqual([])

    const widgets = cinna.page.locator('[data-repository-row]').filter({ hasText: 'acme/widgets' })
    await widgets.getByRole('button', { name: 'Open acme/widgets on GitHub' }).click()
    await expect.poll(async () => (await opened()).url).toEqual(['https://github.com/acme/widgets'])
    expect(JSON.stringify(await opened())).not.toContain(SECRET)
    expect((await opened()).folder).toHaveLength(1)
  })
})
