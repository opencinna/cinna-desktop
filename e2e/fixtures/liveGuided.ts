import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { test, expect, type CinnaApp } from './app'
import { addAgentRoot, createFolderAgent } from './seed'
import { LIVE_ENGINE, seedLiveModel, useLiveRuntime } from './liveEngine'
import { SCAFFOLD_SCRIPT_FILES, SCAFFOLD_SKILL_FILES } from '../../src/main/services/localAgents/guidedBuild'

/**
 * The harness of the billed specs that talk to a real kit agent through its
 * chat and judge what it did by outcomes — the persisted tool rows, the brief
 * card, the agent folder — never by wording: `live-guided-build.spec.ts` and
 * `live-agent-review.spec.ts`.
 *
 * Everything is driven as a person would: the first message is typed into the
 * agent page's composer, the agent's questions are answered in the question
 * modal (the recommended option, else the first), and permission asks are
 * allowed once. Each chat's transcript goes to the test's output folder.
 */

/** A plain-text question gets this reply instead of a modal answer. */
export const NUDGE = 'Your recommendations are fine. Please use what you have and propose the build brief.'

const MAX_ROUNDS = 6
/** Permission asks a build may raise before the run counts as stuck. */
const MAX_ASKS = 40

/** The composer's guided-build row (it names no agent: one shows at a time). */
export function invitation(page: Page): Locator {
  return page.getByRole('listitem').filter({ hasText: 'this chat starts with guidance' })
}

/** An unbuilt agent's composer. */
export function guidedComposer(page: Page, name: string): Locator {
  return page.getByRole('combobox', { name: `Describe what ${name} should do for you…`, exact: true })
}

/** A built agent's (or any idle chat's) composer. */
export function plainComposer(page: Page): Locator {
  return page.getByRole('combobox', { name: 'Type a message...', exact: true })
}

export function anyComposer(page: Page): Locator {
  return page.locator('textarea[data-chat-composer]').first()
}

export const briefCard = (page: Page): Locator => page.getByRole('group', { name: 'Build brief', exact: true }).last()

export interface Arranged { agentId: string; folder: string }

/**
 * A kit agent in a fresh agents root, on this run's engine and model, after
 * the relaunch that lets pickers see it. `unbuilt: true` keeps the scaffold as
 * a new user first sees it (guided); otherwise the guided build is dismissed.
 * `seed` changes the folder on disk before the runtime is saved and the app
 * restarts — the manifest it leaves must be valid.
 */
export async function arrange(
  cinna: CinnaApp,
  input: { name: string; description: string; unbuilt: boolean; seed?: (folder: string) => void }
): Promise<Arranged> {
  await cinna.skipOnboarding()
  const model = await seedLiveModel(cinna)
  console.log(`${test.info().title} — engine: ${LIVE_ENGINE.label}, chat model: ${model}`)
  await cinna.page.evaluate(() => window.api.settings.set('autoChatTitles', false))
  const root = await addAgentRoot(cinna)
  const agent = await createFolderAgent(cinna, root, input.name, input.description, { unbuilt: input.unbuilt })
  expect(agent.unbuilt).toBe(input.unbuilt)
  if (!agent.path) throw new Error('the scaffolded agent has no folder')
  if (input.seed) {
    input.seed(agent.path)
    // The runtime below is written under the manifest's stamp: read it from the seeded file.
    await cinna.page.evaluate(() => window.api.localAgents.rescan())
  }
  await useLiveRuntime(cinna, agent.id)
  await cinna.relaunch()
  await cinna.skipOnboarding()
  await cinna.page.evaluate(() => window.api.localAgents.rescan())
  return { agentId: agent.id, folder: agent.path }
}

/** The agent page's new-chat composer, with the guided-build row on it. */
export async function openGuidedAgent(page: Page, name: string): Promise<void> {
  await expect(async () => {
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByRole('button', { name, exact: true }).click()
    await expect(guidedComposer(page, name)).toBeVisible({ timeout: 2000 })
    await expect(invitation(page)).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 30_000 })
}

/** The agent page's new-chat composer of a built agent: the ordinary one, no guided-build row. */
export async function openBuiltAgent(page: Page, name: string): Promise<void> {
  await expect(async () => {
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByRole('button', { name, exact: true }).click()
    await expect(plainComposer(page)).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 30_000 })
  await expect(invitation(page)).toHaveCount(0)
  await expect(guidedComposer(page, name)).toHaveCount(0)
}

/** Entries beyond the scaffold under `scripts/` and `skills/`, and the manifest's schedules. */
export function builtParts(folder: string): { scripts: string[]; skills: string[]; schedules: number; credentials: number } {
  const list = (dir: string, scaffold: readonly string[]): string[] => existsSync(join(folder, dir))
    ? readdirSync(join(folder, dir)).filter((n) => !n.startsWith('.') && n !== '__pycache__' && !scaffold.includes(n))
    : []
  let schedules = 0
  let credentials = 0
  try {
    const manifest = JSON.parse(readFileSync(join(folder, 'cinna-agent.json'), 'utf8'))
    schedules = Array.isArray(manifest.schedules) ? manifest.schedules.length : 0
    credentials = Array.isArray(manifest.credentials) ? manifest.credentials.length : 0
  } catch { /* unreadable: counts as none */ }
  return { scripts: list('scripts', SCAFFOLD_SCRIPT_FILES), skills: list('skills', SCAFFOLD_SKILL_FILES), schedules, credentials }
}

/**
 * What Cinna Desktop itself writes into a kit agent's folder, found by
 * hashing a seeded folder before and after the app opened it, relaunched and
 * showed its chat screen (only `app-data/desktop.json` appeared):
 * - `app-data/desktop.json` — the one desktop-owned file (`desktopStateService`):
 *   engine session ids per chat, permission decisions, the status snapshot. A
 *   turn writes it.
 * - `.cinna/` — desktop-owned too: an Antigravity server home
 *   (`antigravityLauncher`) and file handovers (`delegationFiles`); absent on
 *   other engines.
 */
export const APP_WRITTEN = ['app-data/desktop.json', '.cinna'] as const

/**
 * Every entry under `folder` but the relative paths in `exclude` (and what is
 * under them): a file as the sha256 of its bytes, a directory as `dir`, a
 * link as `link`. Compare two with `toEqual` and the diff names the files
 * that changed.
 */
export function folderDigest(folder: string, exclude: readonly string[] = APP_WRITTEN): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (rel: string): void => {
    const entries: Dirent[] = readdirSync(join(folder, rel), { withFileTypes: true })
    for (const entry of entries) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (exclude.some((ex) => path === ex || path.startsWith(`${ex}/`))) continue
      if (entry.isDirectory()) {
        out[`${path}/`] = 'dir'
        walk(path)
      } else if (entry.isSymbolicLink()) {
        out[path] = 'link'
      } else {
        out[path] = createHash('sha256').update(readFileSync(join(folder, path))).digest('hex')
      }
    }
  }
  walk('')
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
}

export async function chatIdsFor(page: Page, agentId: string): Promise<string[]> {
  return page.evaluate(async (id) => (await window.api.chat.list()).filter((c) => c.agentId === id).map((c) => c.id), agentId)
}

export async function activeRun(page: Page, chatId: string): Promise<string | null> {
  return page.evaluate(async (id) => (await window.api.chat.get(id))?.activeRunId ?? null, chatId)
}

/**
 * The chat is listed before its first run starts (the new-chat flow binds the
 * agent, then sends), so "no run" right after a send is not "turn ended".
 * Wait until a run has started or the agent has already answered.
 */
export async function turnStarted(page: Page, chatId: string): Promise<void> {
  await expect.poll(() => page.evaluate(async (id) => {
    const chat = await window.api.chat.get(id)
    return (chat?.activeRunId ?? null) !== null || (chat?.messages ?? []).some((m) => m.role !== 'user')
  }, chatId), { message: 'the first turn starts', timeout: 60_000 }).toBe(true)
}

/** A `build_brief_propose` row that did not fail, with the turn over. */
export async function hasBrief(page: Page, chatId: string): Promise<boolean> {
  const chat = await page.evaluate((id) => window.api.chat.get(id), chatId)
  return (chat?.messages ?? []).some((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose' && !m.toolError)
    && (chat?.activeRunId ?? null) === null
}

/** The chat's messages as markdown, for the transcript file and failure messages. */
export async function transcript(page: Page, chatId: string): Promise<string> {
  const chat = await page.evaluate((id) => window.api.chat.get(id), chatId)
  if (!chat) return '(no chat)'
  return chat.messages.map((m) => {
    if (m.role === 'tool_call') return `**tool_call ${m.toolName}** (${m.toolProvider ?? ''})${m.toolError ? ' ERROR' : ''}\n\`\`\`json\n${JSON.stringify(m.toolInput ?? {}, null, 2)}\n\`\`\``
    if (m.role === 'tool_result') return `**tool_result ${m.toolName ?? ''}**: ${(m.content ?? '').slice(0, 600)}`
    const parts = Array.isArray((m as { parts?: unknown[] }).parts) ? JSON.stringify((m as { parts?: unknown[] }).parts).slice(0, 1500) : ''
    return `**${m.role}**: ${m.content ?? ''}${parts && m.role !== 'user' ? `\n<parts>${parts}</parts>` : ''}`
  }).join('\n\n')
}

export function saveTranscript(name: string, text: string): void {
  const path = test.info().outputPath(name)
  writeFileSync(path, text)
  console.log(`transcript: ${path}`)
}

type Step = 'done' | 'question' | 'permission' | 'idle'

/**
 * Answer what the agent puts in front of the person until `done` holds or
 * the rounds run out: a question modal (recommended option, else the first),
 * a permission ask (Allow once), or a turn that ended with neither (a plain
 * text reply, answered with {@link NUDGE} when `nudge` is set).
 */
export async function drive(
  cinna: CinnaApp,
  chatId: () => Promise<string>,
  done: () => Promise<boolean>,
  opts: { nudge: boolean; log: string[]; timeout: number }
): Promise<void> {
  const page = cinna.page
  const answer = page.getByRole('button', { name: /^Answer( questions)?$/ }).last()
  const allow = page.getByRole('button', { name: 'Allow once', exact: true }).first()
  const deadline = Date.now() + opts.timeout
  let rounds = 0
  let asks = 0
  await turnStarted(page, await chatId())
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out driving the chat:\n${opts.log.join('\n')}`)
    if (rounds - asks > MAX_ROUNDS || asks > MAX_ASKS) throw new Error(`more than ${MAX_ROUNDS} rounds:\n${opts.log.join('\n')}`)
    let step: Step | null = null
    await expect.poll(async () => {
      if (await done()) step = 'done'
      else if (await allow.isVisible()) step = 'permission'
      else if (await answer.isVisible() && await answer.isEnabled()) step = 'question'
      else if ((await activeRun(page, await chatId())) === null) step = 'idle'
      return step
    }, { timeout: Math.max(1000, deadline - Date.now()), intervals: [1000] }).not.toBeNull()
    rounds += 1
    if (step === 'done') break
    if (step === 'permission') {
      asks += 1
      opts.log.push(`round ${rounds}: permission ask — ${await askText(allow)}`)
      await allow.click()
      continue
    }
    if (step === 'question') {
      await answer.click()
      const modal = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^Send answers?$/ }) })
      await expect(modal).toBeVisible()
      const questions = modal.locator('[data-question-index]')
      const n = await questions.count()
      const picked: string[] = []
      for (let i = 0; i < n; i++) {
        const q = questions.nth(i)
        const text = (await q.locator('.font-medium').first().innerText()).trim()
        const options = q.getByRole('button').filter({ hasNotText: 'Other (enter custom answer)' })
        const recommended = options.filter({ hasText: /Recommended/i })
        const choice = (await recommended.count()) > 0 ? recommended.first() : options.first()
        const label = (await choice.innerText()).split('\n')[0].trim()
        await choice.click()
        picked.push(`  - ${text} → ${label}`)
      }
      opts.log.push(`round ${rounds}: ${n} question(s)\n${picked.join('\n')}`)
      await modal.getByRole('button', { name: /^Send answers?$/ }).click()
      await expect(modal).toHaveCount(0, { timeout: 30_000 })
      continue
    }
    // idle with nothing to answer — unless `done` came true as the turn ended
    if (await done()) break
    opts.log.push(`round ${rounds}: the turn ended with no question tool and no brief`)
    if (!opts.nudge) break
    const input = anyComposer(page)
    await input.fill(NUDGE)
    await input.press('Enter')
    const id = await chatId()
    await expect.poll(async () => (await activeRun(page, id)) !== null || (await done()), { timeout: 30_000 }).toBe(true)
  }
}

/** The text around a permission ask's Allow once, for the driver log. */
export async function askText(allow: Locator): Promise<string> {
  return (await allow.locator('xpath=ancestor::*[4]').innerText().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ')
}
