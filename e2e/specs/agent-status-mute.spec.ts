import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../fixtures/app'
import { addAgentRoot, createFolderAgent } from '../fixtures/seed'

test('a muted agent leaves the status dot, survives a restart and comes back from the Muted view', async ({ cinna }, testInfo) => {
  await cinna.skipOnboarding()
  const root = await addAgentRoot(cinna)
  for (const [name, status] of [['Quiet Agent', 'error'], ['Loud Agent', 'ok']]) {
    const agent = await createFolderAgent(cinna, root, name, name)
    mkdirSync(join(agent.path, 'app-data/storage'), { recursive: true })
    writeFileSync(join(agent.path, 'app-data/storage/STATUS.md'), `---\nstatus: ${status}\nsummary: ${name} report\n---\n${name} report\n`)
  }
  const indicator = (name: string) => cinna.page.getByRole('button', { name, exact: true })
  const quiet = () => cinna.page.getByText('Quiet Agent report', { exact: true })
  const loud = () => cinna.page.getByText('Loud Agent report', { exact: true })
  const restart = async (): Promise<void> => {
    await cinna.relaunch()
    await cinna.skipOnboarding()
  }

  await restart()
  await indicator('Agent status — 2 agents · worst: error').click()
  await quiet().click({ button: 'right' })
  await cinna.page.screenshot({ path: testInfo.outputPath('menu.png') })
  await cinna.page.getByRole('menuitem', { name: 'Mute', exact: true }).click()
  await expect(quiet()).toHaveCount(0)
  await expect(loud()).toBeVisible()
  await cinna.page.screenshot({ path: testInfo.outputPath('main-view.png') })
  await cinna.page.getByRole('button', { name: 'Close', exact: true }).click()

  await restart()
  await indicator('Agent status — 1 agent · worst: ok').click()
  await cinna.page.getByRole('button', { name: 'Muted 1', exact: true }).click()
  await expect(loud()).toHaveCount(0)
  await cinna.page.screenshot({ path: testInfo.outputPath('muted-view.png') })
  await quiet().click({ button: 'right' })
  await cinna.page.getByRole('menuitem', { name: 'Unmute', exact: true }).click()
  await expect(loud()).toBeVisible()
  await expect(quiet()).toBeVisible()
  await cinna.page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(indicator('Agent status — 2 agents · worst: error')).toBeVisible()
})
