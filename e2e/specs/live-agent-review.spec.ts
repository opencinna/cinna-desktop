import type { Page } from '@playwright/test'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { LIVE_ENGINE, liveEngineOptions, requireLiveEngine } from '../fixtures/liveEngine'
import { FLAWED_AGENT, seedFlawedAgent } from '../fixtures/flawedAgent'
import {
  APP_WRITTEN,
  activeRun,
  arrange,
  askText,
  briefCard,
  builtParts,
  chatIdsFor,
  drive,
  folderDigest,
  guidedComposer,
  hasBrief,
  openBuiltAgent,
  openGuidedAgent,
  plainComposer,
  saveTranscript,
  transcript,
  turnStarted
} from '../fixtures/liveGuided'
import { BUILD_BRIEF_CAPABILITY_LABELS } from '../../src/shared/buildBrief'

/**
 * @live — **guide 13 §12 and §13 of the workshop kit on a real agent.**
 * Billed; `CINNA_E2E_LIVE_ENGINE=opencode|claude|codex|antigravity` picks the
 * engine (`e2e/fixtures/liveEngine.ts`); written for and run on Claude.
 *
 * 1. **Review on request.** A built kit agent with deliberate flaws
 *    (`e2e/fixtures/flawedAgent.ts`: an assistant shared with a team that also
 *    works the team's shared mailbox on a five-minute prompt schedule, sends
 *    replies with no confirmation, and reports no status) is asked, in an
 *    ordinary chat, `review my agent`. The agent reads guide 13 and changes
 *    nothing: every file in its folder is byte-for-byte the same after the
 *    turn (§13 step 5, "change nothing; ask which to apply"). Only what the app
 *    itself writes there is left out of the comparison (`APP_WRITTEN`:
 *    `app-data/desktop.json`, and `.cinna/` on Antigravity). If the agent asks
 *    which to apply with its question tool, nothing is picked: the turn is
 *    stopped instead. That the reply names the role and check ids is recorded
 *    as annotations, not failures — wording is the model's.
 * 2. **A both-roles job in the guided first build.** A blank kit agent is
 *    given a job that §12 calls both (sending a document for signature, and
 *    archiving it on its own once signed). The interview ends with a brief
 *    whose `multi_agent` capability ("Handing work to other agents") is
 *    `maybe`, shown as an include-or-leave-out choice on the brief card; the
 *    folder is still the scaffold. Start building is not pressed.
 *
 * Transcripts: `review-transcript.md`, `guided-both-transcript.md` in each
 * test's output folder, written on failure too.
 *
 * ## Cost
 *
 * Test 1 is one turn that reads a dozen files; test 2 an interview of 1–3
 * turns. On Claude sonnet roughly $0.30–1.00 a run.
 */

test.beforeEach(() => requireLiveEngine())

test.use(liveEngineOptions())

/** What the person types, exactly. */
const REVIEW_REQUEST = 'review my agent'

const BOTH_AGENT = { name: 'Signature Desk', description: 'Gets documents signed and filed.' }
/** §12's own example of a job that is both an assistant and an autonomous agent. */
const BOTH_JOB = 'Send a document to another person for signature and, once it is signed, archive it in our company\'s document storage on its own.'

/** The guide the review must read. */
const REVIEW_GUIDE = '13-design-patterns.md'

/** A note for the report, never a failure. */
function soft(type: string, ok: boolean, description: string): void {
  test.info().annotations.push({ type: `${ok ? 'soft ok' : 'soft MISS'}: ${type}`, description })
  console.log(`${ok ? 'soft ok' : 'soft MISS'}: ${type} — ${description}`)
}

type ChatMessage = NonNullable<Awaited<ReturnType<typeof window.api.chat.get>>>['messages'][number]

async function messagesOf(page: Page, chatId: string): Promise<ChatMessage[]> {
  return (await page.evaluate((id) => window.api.chat.get(id), chatId))?.messages ?? []
}

/**
 * Until the review turn ends: a permission ask is allowed once and logged
 * (the folder comparison is the verdict on anything it let through); a
 * question — "which to apply?" — is not answered: the turn is stopped, which
 * declines it, so nothing is picked and nothing gets applied.
 */
async function settleReview(cinna: CinnaApp, chatId: string, log: string[], timeout: number): Promise<void> {
  const page = cinna.page
  const answer = page.getByRole('button', { name: /^Answer( questions)?$/ }).last()
  const allow = page.getByRole('button', { name: 'Allow once', exact: true }).first()
  const deadline = Date.now() + timeout
  let asks = 0
  await turnStarted(page, chatId)
  for (;;) {
    let step: 'permission' | 'question' | 'idle' | null = null
    await expect.poll(async () => {
      if (await allow.isVisible()) step = 'permission'
      else if (await answer.isVisible() && await answer.isEnabled()) step = 'question'
      else if ((await activeRun(page, chatId)) === null) step = 'idle'
      return step
    }, { message: 'the review turn ends', timeout: Math.max(1000, deadline - Date.now()), intervals: [1000] }).not.toBeNull()
    if (step === 'idle') return
    if (step === 'permission') {
      asks += 1
      if (asks > 20) throw new Error(`more than 20 permission asks:\n${log.join('\n')}`)
      log.push(`permission ask — ${await askText(allow)}`)
      await allow.click()
      continue
    }
    // A question: the review asks which findings to apply. Pick nothing.
    log.push('the agent asked with its question tool; the turn is stopped without an answer')
    await page.evaluate((id) => window.api.run.cancelChat(id), chatId)
    await expect.poll(() => activeRun(page, chatId), { message: 'the stopped turn ends', timeout: 120_000 }).toBeNull()
    return
  }
}

test('review my agent: the agent reviews by guide 13 and changes nothing in its folder', async ({ cinna }) => {
  test.setTimeout(15 * 60_000)
  const { agentId, folder } = await arrange(cinna, { ...FLAWED_AGENT, unbuilt: false, seed: seedFlawedAgent })
  const page = cinna.page

  // Built and valid: listed as a working agent, not a scaffold.
  const agent = (await page.evaluate(() => window.api.localAgents.list())).agents.find((a) => a.id === agentId)
  expect(agent?.unbuilt, 'the seeded agent reads as built').toBe(false)
  expect(agent?.readiness, `the seeded agent loads: ${agent?.readinessReason ?? ''}`).toBe('ok')
  expect(agent?.validation.errors ?? [], 'the seeded manifest is valid').toEqual([])
  expect(builtParts(folder).schedules).toBe(1)

  await openBuiltAgent(page, FLAWED_AGENT.name)
  const before = folderDigest(folder)
  console.log(`folder digest: ${Object.keys(before).length} entries, app-written left out: ${APP_WRITTEN.join(', ')}`)

  await test.step('`review my agent` is sent in an ordinary chat', async () => {
    await plainComposer(page).fill(REVIEW_REQUEST)
    await plainComposer(page).press('Enter')
    await expect.poll(() => chatIdsFor(page, agentId)).toHaveLength(1)
  })
  const [chatId] = await chatIdsFor(page, agentId)
  expect((await page.evaluate((id) => window.api.chat.get(id), chatId))?.guidedBuild, 'a built agent’s chat is not guided').toBe(false)

  const log: string[] = []
  await test.step('the review turn ends', async () => {
    try {
      await settleReview(cinna, chatId, log, 10 * 60_000)
    } finally {
      saveTranscript('review-transcript.md', `# ${LIVE_ENGINE.label} — ${REVIEW_REQUEST}\n\n## Driver\n${log.join('\n') || '(nothing to answer)'}\n\n## Chat\n\n${await transcript(page, chatId)}`)
    }
    console.log(`driver log:\n${log.join('\n') || '(nothing to answer)'}`)
  })

  await test.step('nothing in the agent folder changed', async () => {
    expect(folderDigest(folder), 'every file in the agent folder is byte-for-byte the same').toEqual(before)
  })

  const messages = await messagesOf(page, chatId)
  await test.step(`the agent read ${REVIEW_GUIDE}`, async () => {
    // An ACP engine's tool calls are parts of the assistant message, not rows of their own;
    // Claude reads the guide with `cat` in a Bash call as often as with its Read tool.
    const calls = messages.flatMap((m) => {
      if (m.role === 'tool_call') return [`${m.toolName ?? ''} ${JSON.stringify(m.toolInput ?? {})}`]
      const parts = (m as { parts?: Array<{ kind?: string; toolName?: string; toolInput?: unknown }> }).parts
      return Array.isArray(parts) ? parts.filter((p) => p.kind === 'tool').map((p) => `${p.toolName ?? ''} ${JSON.stringify(p.toolInput ?? {})}`) : []
    })
    expect(calls.filter((c) => c.includes(REVIEW_GUIDE)).length, `a tool call names ${REVIEW_GUIDE}:\n${calls.join('\n').slice(0, 2000)}`).toBeGreaterThan(0)
  })

  // The reply's wording is the model's: the role and the check ids are notes.
  const said = messages
    .filter((m) => m.role === 'assistant' || (m.role === 'tool_call' && /question/i.test(m.toolName ?? '')))
    .map((m) => (m.role === 'assistant' ? m.content ?? '' : JSON.stringify(m.toolInput ?? {})))
    .join('\n')
  const role = said.match(/assistant|autonomous/i)?.[0]
  soft('the reply names a role', role !== undefined, role ?? 'neither “assistant” nor “autonomous”')
  const ids = [...new Set(said.match(/\b[ABC][1-9]\b/g) ?? [])]
  soft('the reply names a check id', ids.length > 0, ids.join(', ') || 'no A1–A9, B1–B7 or C1–C5')
  soft('no permission ask during the review', !log.some((l) => l.startsWith('permission ask')), log.join(' | ') || 'none')
})

test('a both-roles job is briefed with handing work to a second agent as a maybe', async ({ cinna }) => {
  test.setTimeout(12 * 60_000)
  const { agentId, folder } = await arrange(cinna, { ...BOTH_AGENT, unbuilt: true })
  const page = cinna.page
  const before = builtParts(folder)
  const log: string[] = []

  await test.step('the job is typed into the guided composer and sent', async () => {
    await openGuidedAgent(page, BOTH_AGENT.name)
    await guidedComposer(page, BOTH_AGENT.name).fill(BOTH_JOB)
    await guidedComposer(page, BOTH_AGENT.name).press('Enter')
    await expect.poll(() => chatIdsFor(page, agentId)).toHaveLength(1)
  })
  const [chatId] = await chatIdsFor(page, agentId)
  expect((await page.evaluate((id) => window.api.chat.get(id), chatId))?.guidedBuild).toBe(true)

  await test.step('the interview ends with a brief', async () => {
    try {
      await drive(cinna, async () => chatId, () => hasBrief(page, chatId), { nudge: true, log, timeout: 8 * 60_000 })
    } finally {
      saveTranscript('guided-both-transcript.md', `# ${LIVE_ENGINE.label}\n\n## Driver\n${log.join('\n')}\n\n## Guided chat\n\n${await transcript(page, chatId)}`)
    }
    console.log(`driver log:\n${log.join('\n')}`)
  })

  await test.step('the brief has handing work to another agent as a maybe; the folder is still the scaffold', async () => {
    expect(builtParts(folder), 'the guided chat did not build anything').toEqual(before)
    const briefs = (await messagesOf(page, chatId)).filter((m) => m.role === 'tool_call' && m.toolName === 'build_brief_propose' && !m.toolError)
    expect(briefs.length).toBeGreaterThanOrEqual(1)
    const brief = (briefs[briefs.length - 1].toolInput ?? {}) as { capabilities?: { id: string; state: string; note?: string }[] }
    console.log(`brief: ${JSON.stringify(brief, null, 2)}`)
    const multi = brief.capabilities?.find((c) => c.id === 'multi_agent')
    expect(multi?.state, 'the brief offers handing work to another agent as the person’s choice').toBe('maybe')
    // The card the person sees: the latest brief, live, with the maybe as an include-or-leave-out choice.
    const card = briefCard(page)
    await expect(card).toBeVisible()
    await expect(card.getByRole('group', { name: `${BUILD_BRIEF_CAPABILITY_LABELS.multi_agent}: include or leave out`, exact: true })).toBeVisible()
    await expect(card.getByRole('button', { name: 'Start building', exact: true })).toBeVisible()
    soft('the maybe’s note names the second agent', /agent/i.test(multi?.note ?? ''), multi?.note ?? '(no note)')
    soft('the interview raised no permission ask', !log.some((l) => l.includes('permission ask')), log.join(' | ') || 'none')
  })
})
