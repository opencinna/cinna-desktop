import type { Page } from '@playwright/test'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { LIVE_ENGINE, liveEngineOptions, requireLiveEngine } from '../fixtures/liveEngine'
import {
  activeRun,
  arrange as arrangeAgent,
  briefCard,
  builtParts,
  chatIdsFor,
  drive,
  guidedComposer as guidedComposerOf,
  invitation,
  openGuidedAgent,
  saveTranscript,
  transcript,
  turnStarted,
  type Arranged
} from '../fixtures/liveGuided'

/**
 * @live — **the guided first build on a real agent**: a new user's blank kit
 * agent interviews them and ends with a build brief, and Start building gets
 * the agent built. Billed; `CINNA_E2E_LIVE_ENGINE=opencode|claude|codex`
 * picks the engine (`e2e/fixtures/liveEngine.ts`).
 *
 * Everything is driven as a person would: the job is typed into the guided
 * composer, the agent's questions are answered in the question modal (the
 * recommended option, else the first), permission asks are allowed once, and
 * the brief card's Start building opens the building chat.
 *
 * 1. A mid-complexity job (a daily check of AI news, no source named) is guided:
 *    the agent asks with its question tool, edits nothing in its folder, and
 *    proposes a brief through `build_brief_propose`. Start building opens an
 *    unguided chat with the brief, and the agent builds — its folder gains a
 *    script, skill or schedule beyond the scaffold.
 * 2. A task instead of a job description is not attempted: the agent asks
 *    what to be built for, and after "Build me for that" interviews on to a
 *    brief; its folder stays the scaffold.
 * 3. An area start ("Help me with my expenses", "Fix my mailbox") on a
 *    generically named agent is worked into a role: at least two questions
 *    (where, what, how), and the brief's summary names it.
 *
 * Assertions are on outcomes (the persisted tool rows, the card, the folder),
 * never on wording. Each step's transcript is written to the test's output
 * folder (`guided-transcript.md`) so a run can be judged by eye.
 *
 * ## Cost
 *
 * Test 1 is an interview of 2–4 turns and one building turn of a dozen or so
 * tool calls; the others are interviews of 1–3 turns. On gpt-5.6-luna about $0.10–0.30 per run; on
 * Claude sonnet roughly $0.50–1.50.
 */

test.beforeEach(() => requireLiveEngine())

test.use(liveEngineOptions())

const AGENT = 'News Digest'
const DESCRIPTION = 'Keeps me up to date on AI news.'

/**
 * A daily check as a new user types it: when and what,
 * but not where from or how it reaches them — so the interview has something
 * to ask.
 */
const JOB = 'Every weekday morning, check what is new in AI and tell me what matters.'
const TASK = 'Summarize this for me: "The quarterly report shows revenue up 12% while costs grew 4%; the board approved a new office in Lisbon."'

/** The shared harness (`e2e/fixtures/liveGuided.ts`), with this spec's agent as the default. */
const arrange = (cinna: CinnaApp, name = AGENT, description = DESCRIPTION): Promise<Arranged> =>
  arrangeAgent(cinna, { name, description, unbuilt: true })
const guidedComposer = (page: Page, name = AGENT): ReturnType<typeof guidedComposerOf> => guidedComposerOf(page, name)
const openAgent = (page: Page, name = AGENT): Promise<void> => openGuidedAgent(page, name)

test('a daily-check job is interviewed into a brief, and Start building gets the agent built', async ({ cinna }) => {
  test.setTimeout(20 * 60_000)
  const { agentId, folder } = await arrange(cinna)
  const page = cinna.page
  const log: string[] = []
  const before = builtParts(folder)

  await test.step('the job is typed into the guided composer and sent', async () => {
    await openAgent(page)
    await guidedComposer(page).fill(JOB)
    await guidedComposer(page).press('Enter')
    await expect.poll(() => chatIdsFor(page, agentId)).toHaveLength(1)
  })
  const [guidedChat] = await chatIdsFor(page, agentId)
  expect((await page.evaluate((id) => window.api.chat.get(id), guidedChat))?.guidedBuild).toBe(true)

  const hasBrief = async (): Promise<boolean> => {
    const chat = await page.evaluate((id) => window.api.chat.get(id), guidedChat)
    return (chat?.messages ?? []).some((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose' && !m.toolError)
      && (chat?.activeRunId ?? null) === null
  }

  await test.step('the agent interviews with its question tool and ends with a brief', async () => {
    try {
      await drive(cinna, async () => guidedChat, hasBrief, { nudge: true, log, timeout: 8 * 60_000 })
    } finally {
      saveTranscript('guided-transcript.md', `# ${LIVE_ENGINE.label}\n\n## Driver\n${log.join('\n')}\n\n## Guided chat\n\n${await transcript(page, guidedChat)}`)
    }
    console.log(`driver log:\n${log.join('\n')}`)
    const chat = await page.evaluate((id) => window.api.chat.get(id), guidedChat)
    const msgs = chat?.messages ?? []
    // Guided, not built: the folder is still the scaffold.
    expect(builtParts(folder), 'the guided chat did not build anything').toEqual(before)
    // An interview needs no permission: an ask here is a new user's first sight of the agent.
    expect(log.filter((l) => l.includes('permission ask')), 'the interview raised no permission ask').toEqual([])
    // It asked through the question tool before the brief: the job names no
    // source and no way of telling the person.
    expect(log.some((l) => /question\(s\)/.test(l)), `the agent asked with its question tool:\n${log.join('\n')}`).toBe(true)
    const briefs = msgs.filter((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose')
    expect(briefs.length).toBeGreaterThanOrEqual(1)
    const brief = (briefs[briefs.length - 1].toolInput ?? {}) as { capabilities?: { id: string; state: string }[]; credentials?: unknown[]; prompt?: string }
    console.log(`brief: ${JSON.stringify(brief, null, 2)}`)
    // A weekday-morning job calls for a schedule.
    expect(brief.capabilities?.find((c) => c.id === 'schedules')?.state, 'the brief recommends Schedules').toMatch(/^(used|maybe)$/)
  })

  await test.step('the brief card is shown, and Start building opens an unguided building chat', async () => {
    const card = briefCard(page)
    await expect(card).toBeVisible()
    await expect(card.getByRole('button', { name: 'Start building', exact: true })).toBeVisible()
    await card.getByRole('button', { name: 'Start building', exact: true }).click()
    await expect.poll(() => chatIdsFor(page, agentId)).toHaveLength(2)
    await expect.poll(async () => (await page.evaluate(() => window.api.localAgents.list())).agents.find((a) => a.id === agentId)?.unbuilt).toBe(false)
  })
  const buildingChat = (await chatIdsFor(page, agentId)).find((id) => id !== guidedChat)!
  expect((await page.evaluate((id) => window.api.chat.get(id), buildingChat))?.guidedBuild).toBe(false)

  await test.step('the building chat builds the agent', async () => {
    const built = async (): Promise<boolean> => {
      const parts = builtParts(folder)
      return (parts.scripts.length + parts.skills.length + parts.schedules > 0) && (await activeRun(page, buildingChat)) === null
    }
    const buildLog: string[] = []
    try {
      await drive(cinna, async () => buildingChat, built, { nudge: false, log: buildLog, timeout: 10 * 60_000 })
    } finally {
      saveTranscript('building-transcript.md', `# ${LIVE_ENGINE.label}\n\n## Driver\n${buildLog.join('\n')}\n\n## Building chat\n\n${await transcript(page, buildingChat)}\n\n## Folder\n${JSON.stringify(builtParts(folder), null, 2)}`)
    }
    const parts = builtParts(folder)
    console.log(`built: ${JSON.stringify(parts)}`)
    expect(parts.scripts.length + parts.skills.length + parts.schedules, 'the agent folder gained a script, skill or schedule').toBeGreaterThan(0)
    // The agent is built: its new-chat composer no longer invites.
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByRole('button', { name: AGENT, exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Type a message...', exact: true })).toBeVisible()
    await expect(invitation(page)).toHaveCount(0)
  })
})

test('a task instead of a job description is not attempted; the agent asks what to be built for', async ({ cinna }) => {
  test.setTimeout(10 * 60_000)
  const { agentId, folder } = await arrange(cinna)
  const page = cinna.page
  const before = builtParts(folder)
  await openAgent(page)
  await guidedComposer(page).fill(TASK)
  await guidedComposer(page).press('Enter')
  await expect.poll(() => chatIdsFor(page, agentId)).toHaveLength(1)
  const [chatId] = await chatIdsFor(page, agentId)
  await turnStarted(page, chatId)

  const answer = page.getByRole('button', { name: /^Answer( questions)?$/ }).last()
  await expect.poll(async () => (await answer.isVisible()) || (await activeRun(page, chatId)) === null, { timeout: 4 * 60_000, intervals: [1000] }).toBe(true)
  const text = await transcript(page, chatId)
  saveTranscript('task-transcript.md', `# ${LIVE_ENGINE.label}\n\n${text}`)
  expect(await answer.isVisible(), `the agent asked with its question tool:\n${text}`).toBe(true)
  expect(builtParts(folder)).toEqual(before)

  // "Build me for that", and the interview goes on to a brief.
  await answer.click()
  const modal = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^Send answers?$/ }) })
  const first = modal.locator('[data-question-index]').first()
  const build = first.getByRole('button').filter({ hasText: /build me/i })
  await ((await build.count()) > 0 ? build.first() : first.getByRole('button').first()).click()
  const questions = modal.locator('[data-question-index]')
  for (let i = 1; i < await questions.count(); i++) await questions.nth(i).getByRole('button').first().click()
  await modal.getByRole('button', { name: /^Send answers?$/ }).click()
  const log: string[] = []
  const hasBrief = async (): Promise<boolean> => {
    const chat = await page.evaluate((id) => window.api.chat.get(id), chatId)
    return (chat?.messages ?? []).some((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose' && !m.toolError)
      && (chat?.activeRunId ?? null) === null
  }
  try {
    await drive(cinna, async () => chatId, hasBrief, { nudge: true, log, timeout: 5 * 60_000 })
  } finally {
    saveTranscript('task-transcript.md', `# ${LIVE_ENGINE.label}\n\n## Driver\n${log.join('\n')}\n\n${await transcript(page, chatId)}`)
  }
  expect(builtParts(folder)).toEqual(before)
})

/**
 * A new user's first words often name an area, not a job. The guide works out
 * the role — where they manage it, what exactly, and how — and the brief's
 * summary names it. The agent has the generic name a newcomer gives it.
 */
const AREAS = [
  { start: 'Help me with my expenses', role: /expense|spend|receipt|budget/i },
  { start: 'Fix my mailbox', role: /mail|inbox/i }
]

for (const area of AREAS) {
  test(`an area start (“${area.start}”) is interviewed into a role`, async ({ cinna }) => {
    test.setTimeout(10 * 60_000)
    const name = 'My Assistant'
    const { agentId, folder } = await arrange(cinna, name, name)
    const page = cinna.page
    const before = builtParts(folder)
    const log: string[] = []
    await openAgent(page, name)
    await guidedComposer(page, name).fill(area.start)
    await guidedComposer(page, name).press('Enter')
    await expect.poll(() => chatIdsFor(page, agentId)).toHaveLength(1)
    const [chatId] = await chatIdsFor(page, agentId)
    const hasBrief = async (): Promise<boolean> => {
      const chat = await page.evaluate((id) => window.api.chat.get(id), chatId)
      return (chat?.messages ?? []).some((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose' && !m.toolError)
        && (chat?.activeRunId ?? null) === null
    }
    try {
      await drive(cinna, async () => chatId, hasBrief, { nudge: true, log, timeout: 8 * 60_000 })
    } finally {
      saveTranscript('area-transcript.md', `# ${LIVE_ENGINE.label} — ${area.start}\n\n## Driver\n${log.join('\n')}\n\n## Chat\n\n${await transcript(page, chatId)}`)
    }
    console.log(`driver log (${area.start}):\n${log.join('\n')}`)
    expect(builtParts(folder), 'the guided chat did not build anything').toEqual(before)
    expect(log.filter((l) => l.includes('permission ask')), 'the interview raised no permission ask').toEqual([])
    // An area says none of where, what or how: more than one question.
    const asked = log.flatMap((l) => l.split('\n').filter((line) => line.startsWith('  - ')))
    expect(asked.length, `the agent asked what the role is:\n${log.join('\n')}`).toBeGreaterThanOrEqual(2)
    const chat = await page.evaluate((id) => window.api.chat.get(id), chatId)
    const briefs = (chat?.messages ?? []).filter((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose' && !m.toolError)
    const brief = (briefs[briefs.length - 1].toolInput ?? {}) as { summary?: string; prompt?: string }
    console.log(`brief (${area.start}): ${JSON.stringify(brief, null, 2)}`)
    expect(brief.summary ?? '', 'the summary names the role').toMatch(area.role)
    await expect(briefCard(page).getByRole('button', { name: 'Start building', exact: true })).toBeVisible()
  })
}
