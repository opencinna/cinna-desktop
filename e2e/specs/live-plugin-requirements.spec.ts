import { randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, expect } from '../fixtures/app'
import { LIVE_REQUESTED } from '../fixtures/live'
import { claudeBinary } from '../fixtures/liveEngine'
import { liveCinnaConfig, preflight, signIn, type LiveCinnaConfig } from '../fixtures/liveCinna'
import { PersonApp, openAgent, syncCredentials, type SharingPerson, type TeamFixtureBase } from '../fixtures/liveTeamSharing'
import { claimKeptRoot, filesHolding, keptRoot, prepareKeptSandbox, removeTree, staleAgentFolders } from '../fixtures/keptSandbox'
import { TurnBudget, TurnBudgetError, costCapFromEnv, COST_CAP_ENV, COST_CAP_USD, MAX_TURNS } from '../fixtures/turnBudget'
import {
  extractFacts, inRepo, isAtlassianAuthorizeUrl, isFinalRefusal, isLocalServer, leakPlaces, newRunRecord, normalizeSite, redactAll, redactOAuth, toolShapeLines,
  secretForms, withTimeout, type RunRecord, type RunVariant, type TranscriptTool
} from '../fixtures/liveSpecFacts'
import { repoRoot } from '../playwright.config'

/**
 * @live BILLED (a few cents, Claude haiku, at most six turns) — **a Claude agent uses the `product-feature-management`
 * marketplace plugin end to end: Jira ticket, spec, pull request on real GitHub.**
 *
 * What it drives, through the app: a local cinna-core (superuser, `CINNA_E2E_*`) lists the plugin from the marketplace
 * `cinna-test`; a fresh kit agent on Claude `claude-haiku-5-5` gets it through the Add addon dialog; the plugin's Jira
 * `api_token` slot is filled with a record made by the app's own `serviceCredentials.save` (the token never goes through
 * a Playwright `fill`, whose value a failure's call log would print) and attached to the agent; the composer's checklist
 * clears: GitHub sign-in (a human enters a device code), the access the OpenCinna app needs, and `Choose…` for the
 * `product` repository. Then ONE prompt asks the `feature-spec` skill for a ticket titled `Cool new feature` in the
 * Jira project IHC, its spec and the spec pull request in evgeny-l/opencinna-probe-repo. Up to five "continue" nudges
 * follow only while no pull request URL has been seen and the reply is not a final refusal.
 *
 * ```
 * make e2e-plugin-requirements-live PREFLIGHT=1                 # all the setup, no turn, no Claude token (free)
 * make e2e-plugin-requirements-live CONFIRM=1                   # the billed run
 * make e2e-plugin-requirements-live CONFIRM=1 FRESH=1           # also forget the kept sign-ins
 * make e2e-plugin-requirements-live CONFIRM=1 VARIANT=mcp       # the plugin that reaches Jira through Atlassian's MCP server
 * ```
 * Env (names only): `CINNA_E2E_SERVER_URL` / `_EMAIL` / `_PASSWORD` (superuser on a LOCAL core: other hosts are
 * refused), `JIRA_SITE`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, and for a billed run a `claude setup-token` token in
 * `CINNA_E2E_CLAUDE_OAUTH_TOKEN`, else `CLAUDE_CODE_OAUTH_TOKEN`, else `ANTHROPIC_OAUTH_TOKEN` (`sk-ant-oat…`). Optional:
 * `CINNA_E2E_CLAUDE_PATH`, `CINNA_E2E_KEEP_DIR`, `CINNA_E2E_RESULT_FILE`, `CINNA_E2E_COST_CAP_USD` (the run's cost
 * stop in USD, default 0.025, above 0 and at most 0.5), `FRESH=1`. A real `gh` on PATH is required.
 * The skill's own code and the repository come from `../cinna-test-marketplace` through core's marketplace sync.
 *
 * ## Gates, in this order (the first false one wins)
 * `CINNA_E2E_LIVE=1` (a skip); the `CINNA_E2E_*` triple; the three `JIRA_*`; a Claude binary; the Claude token (billed
 * only); a real `gh`. Without CONFIRM=1 and without PREFLIGHT=1 each missing one is a skip with its reason, and so is
 * the lack of CONFIRM itself: the spec checks it, so `make e2e-live` — which runs every file named `live*` — skips it
 * and can never bill it. With CONFIRM=1 or PREFLIGHT=1 a missing prerequisite FAILS (status "failed" and the reason in
 * the result file): someone asked for the run. In the test: a non-local server URL fails; a core that does not serve
 * the plugin `product-feature-management` from `cinna-test` is the one skip that stays (status "stopped", reason in the
 * result file); a plugin row without an `api_token` slot, the `specs` and `product` roles, or whose `specs` is not
 * evgeny-l/opencinna-probe-repo with write access fails.
 *
 * ## Why PREFLIGHT=1 cannot send a turn
 * 1. `sendTurn()` is the only function that sends a chat message, and its first statement is `budget.begin()`, which
 *    throws for a PREFLIGHT budget (`turnBudget.ts`, unit-tested). The Continue row is clicked only inside it.
 * 2. The lane does not read a Claude token from the environment in that mode and writes none anywhere; the app's
 *    environment has every Claude/Anthropic credential variable blanked in both modes.
 * 3. The app's Claude Path is a wrapper that execs the real binary only for a lone `--version` / `-v` / `-V` and exits 1
 *    otherwise, so even a message sent by some path nobody foresaw would have no model behind it.
 * 4. At the end the lane asserts the app holds no chat and no user message at all.
 * Not stopped by this: the setup does real Jira-free work only: a throwaway local credential holding the Jira token
 * (removed at the end), a GitHub read, and an agent folder (removed at the end).
 *
 * ## Persistent sandbox
 * HOME and userData live in `~/.cache/cinna-e2e/plugin-requirements` (mode 0700, `CINNA_E2E_KEEP_DIR` overrides) with
 * Chromium's mock keychain, so the OpenCinna sign-in in the app's database survives to the next run; it is never the
 * real profile (`keptSandbox.ts` refuses the home, Application Support, ~/.config, ~/Library). The profile is the
 * superuser's: a second launch finds the profile row by its username and reuses it (the sign-in is per profile id).
 * `FRESH=1` removes that folder, after checking the marker file the lane wrote. At the end, pass or fail, the lane
 * removes: this run's agent folder (with its credential files), the Claude token wrapper and file, and the Jira record
 * it made (exact id; verified by listing). The kept folder is then searched for the raw Jira and Claude tokens, and so
 * is this test's Playwright output folder as far as it exists then. NOT covered: what Playwright writes after the test
 * body returns (a failure's error-context.md / aria snapshot of the page, the reporters): the lane never fills a token
 * into a page, and at the end it checks no page holds a password input or the token text, but a snapshot taken by
 * the runner itself is outside this check.
 * At the START of a run, leftovers of a crashed earlier run in the kept sandbox are removed first: agent folders in
 * the lane's own agents home whose manifest name is exactly `Plugin requirements <6 hex>`, the Claude token wrapper
 * folder, and local `api_token` records named exactly `E2E plugin-requirements <run id>`; each removal is logged.
 * Every step of the end-of-run work is bounded (60 s; the verification 5 min), and a step that hangs or throws is
 * recorded in `cleanup`, never masking the first failure or skipping the steps after it. The result is flushed first
 * thing in `finally` and last. After the run the Claude token file is deleted before anything else needs the app.
 *
 * ## VARIANT=mcp: Jira through Atlassian's MCP server
 * Same gates, budget, prompt and checks with the plugin `product-feature-management-mcp` (skill `feature-spec-mcp`),
 * which declares the MCP server `atlassian` and no credential. What differs:
 * - **Sign-in.** The checklist's real Sign in button; the URL the app would open is recorded and printed whole on one
 *   line as `ATLASSIAN SIGN-IN: <url>` (stdout only: the `.log` file gets a line without it). A human has ten minutes to
 *   finish it in a normal browser **on this computer**: the callback lands on a loopback port of the app. A failed one
 *   fails the run with the app's own message, the code, state and tokens removed.
 * - **Kept.** The plugins' shared connector goes with the last agent that uses it, so after the sign-in the lane adds
 *   the person's own connector for the same URL; the app folds the shared one and its sign-in into it, and it stays in
 *   the sandbox. The sign-in there is readable by anyone who can read the folder (mock keychain).
 * - **Tools.** The app never asks about a connector's tools, "Ask every time" included (`acpDriver.ts`: Cinna's own MCP
 *   server's tools are allowed unasked). `atlassianMcpGuard.cjs`, loaded into main, therefore refuses every Atlassian
 *   call before it leaves this computer unless it is a known read, a `createJiraIssue` into IHC, or an
 *   `addOrEditJiraIssueComment` without a `commentId` (never `executeWrite` or `executeDestructive`), and the run then
 *   fails; an ask for such a call is denied too. A sign-in that granted only reading offers neither write tool, which
 *   fails the run.
 * - **JIRA_*** stay required: the site's host in the prompt, and the cross-check, which here asks for any reporter's
 *   tickets, since the MCP account need not be the token's. `jiraKeysCreated` is what `createJiraIssue`
 *   answered.
 * - **Discover.** A PREFLIGHT also asks the server's `discover` about the two writes and records the answers as
 *   `atlassianDiscover`: a direct MCP call from main, free and read-only. For information: a failure is only noted.
 * - **Secret scan.** The connector's tokens are read from the app's database (decrypted in main) after the sign-in and at
 *   the end, and searched for like the Jira token. A token rotated and replaced in between is not known.
 *
 * ## The GitHub sign-in has no no-browser route
 * `githubAuthService.repoStates` gives `specs` (access: write) `ready` only for a profile whose OpenCinna user token
 * exists and whose installation covers the repository (`needs_sign_in` / `needs_reconnect` / `needs_access`
 * otherwise); a user's own `gh auth login`, `GH_TOKEN`, and the `read`-public shortcut do not count for `write`. The
 * device flow needs a human on github.com, so the lane prints `GITHUB DEVICE CODE: <code>  https://github.com/login/device`
 * and waits up to ten minutes; the app's own `shell.openExternal` is recorded (`openExternalRecorder.cjs`), not
 * followed. Once signed in, later runs on the kept sandbox skip this.
 *
 * ## Cost
 * Read from the app: `window.api.sessionTelemetry.get(chatId).totals.costUsd`, the chat's **cumulative** USD, which
 * main builds by summing each turn's growth of the runtime's running `total_cost_usd` (`acpTelemetry.ts`). A turn's
 * cost is the difference of two readings. A missing, falling or non-finite reading fails closed (`turnBudget.ts`): no
 * further turn. Budget: ${MAX_TURNS} turns, ${COST_CAP_USD} USD unless `CINNA_E2E_COST_CAP_USD` says otherwise.
 *
 * ## The result
 * `<keep dir>/results/<run id>.json` (+ `.log`, redacted; under the temp folder's `cinna-e2e-results` when the keep dir
 * is refused), written after each turn and in `finally`. The lane never
 * deletes Jira tickets, pull requests or branches: the orchestrator must delete only the keys in `jiraKeysCreated`
 * (keys this run's own `jira.py create` printed), cross-checked against `jiraKeysCreatedSinceStart` (Jira's own list of
 * tickets titled as this run's, made by the account since the start; a mismatch is also printed), never a key that is
 * only in `jiraKeysMentioned`; and the pull requests and branches named in the file. `unsentTurns` counts turns the
 * app opened itself (a follow-up when a background shell ends); they use the budget of six like a sent one.
 */

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const LANE = 'plugin-requirements'
/** `VARIANT=mcp`: Jira through Atlassian's MCP server. Unset (or `api-token`): through the plugin's own script and an API token. */
const VARIANT_ENV = (process.env.VARIANT ?? '').trim()
const MCP = VARIANT_ENV === 'mcp'
const VARIANT: RunVariant = MCP ? 'mcp' : 'api-token'
const PLUGIN = MCP ? 'product-feature-management-mcp' : 'product-feature-management'
const SKILL = MCP ? 'feature-spec-mcp' : 'feature-spec'
const MCP_SERVER = 'atlassian'
const MCP_URL = 'https://mcp.atlassian.com/v2/mcp'
/** What a PREFLIGHT asks the server's `discover`. */
const DISCOVER_QUERIES = ['create a Jira issue', 'add a comment to a Jira issue']
const DISCOVER_CAP = 30 * 1024
const KEPT_CONNECTOR = 'Atlassian (kept by the E2E lane)'
const GUARD = join(repoRoot, 'e2e', 'fixtures', 'atlassianMcpGuard.cjs')
const { refusedAsk, WRITE_TOOLS, WRITE_PROJECT } = createRequire(join(repoRoot, 'package.json'))(GUARD) as {
  refusedAsk(text: string, connectorTools: readonly string[]): string | null
  WRITE_TOOLS: string[]
  WRITE_PROJECT: string
}
const MCP_TOOLS = ['getAccessibleAtlassianResources', ...WRITE_TOOLS]
const MARKETPLACE = 'cinna-test'
const PROJECT = WRITE_PROJECT
const TITLE = 'Cool new feature'
const SPECS_REPO = 'evgeny-l/opencinna-probe-repo'
const SPECS_URL = `https://github.com/${SPECS_REPO}`
/** Hard-coded on purpose: no environment variable changes the engine or the model of a billed lane. */
const MODEL = 'claude-haiku-5-5'
const TURN_TIMEOUT_MS = 6 * 60_000
const HUMAN_GITHUB_MS = 10 * 60_000
const HUMAN_ATLASSIAN_MS = 10 * 60_000
const PREFLIGHT = process.env.PREFLIGHT === '1'
const FRESH = process.env.FRESH === '1'
const STRICT = PREFLIGHT || process.env.CONFIRM === '1'
const STEP_MS = 60_000
const promptFor = (site: string): string =>
  `Use the ${SKILL} skill. ${MCP ? `Jira site: ${new URL(site).host}. ` : ''}Jira project key: ${PROJECT}. Feature: ${TITLE} (use exactly this as the title). ` +
  'A quick-reorder shortcut: a returning customer repeats their last order from the home screen in one tap, because ' +
  'retyping the same items every week is slow. Create the ticket, write the spec and open the spec pull request.'
const NO_TOKENS_IN_APP = {
  GH_TOKEN: '', GITHUB_TOKEN: '', GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '',
  CINNA_E2E_CLAUDE_OAUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '',
  JIRA_SITE: '', JIRA_EMAIL: '', JIRA_API_TOKEN: ''
}

const config = liveCinnaConfig()
const BINARY = claudeBinary()

/** The Claude token of a billed run: the first of the three the process has. Never called under PREFLIGHT. */
function claudeTokenFromEnv(): string {
  return [process.env.CINNA_E2E_CLAUDE_OAUTH_TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_OAUTH_TOKEN]
    .map((value) => (value ?? '').trim().replace(/^(['"])(.*)\1$/, '$2'))
    .find((value) => value !== '') ?? ''
}
function claudeTokenProblem(): string | null {
  const token = claudeTokenFromEnv()
  if (token === '') return 'no Claude token: set CINNA_E2E_CLAUDE_OAUTH_TOKEN (or CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_OAUTH_TOKEN) to a `claude setup-token` token'
  if (!token.startsWith('sk-ant-oat')) return 'the Claude token does not start with sk-ant-oat: it is not a `claude setup-token` token'
  return null
}
function realGh(): string | null {
  try {
    return execFileSync('/bin/sh', ['-c', 'command -v gh'], { encoding: 'utf8' }).trim() || null
  } catch {
    return null
  }
}
const GH = realGh()

const envMissing = (...names: string[]): string[] => names.filter((name) => (process.env[name] ?? '').trim() === '')

/* ------------------------------------------------------------ core, directory */

async function api(token: string, live: LiveCinnaConfig, path: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${live.serverUrl}/api/v1${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  return { status: response.status, body: await response.json().catch(() => null) }
}

interface DirectoryRow {
  kind: string
  name: string
  marketplace_name?: string
  marketplace?: string | { name?: string }
  requires?: {
    credentials?: Array<{ slot: string; type: string }>
    repositories?: Array<{ role: string; url: string | null; access: string }>
    mcp?: Array<{ server: string; url?: string | null }>
  }
}

const rowMarketplace = (row: DirectoryRow): string | null =>
  row.marketplace_name ?? (typeof row.marketplace === 'string' ? row.marketplace : row.marketplace?.name ?? null)

/* ------------------------------------------------------------ the run */

const RUN_ID = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
const AGENT = `Plugin requirements ${RUN_ID.slice(-6)}`

test.describe(`a Claude agent runs the ${PLUGIN} plugin: Jira ticket, spec, pull request (BILLED)`, () => {
  test.describe.configure({ retries: 0 })
  test.skip(!LIVE_REQUESTED, 'live specs run only through make e2e-one SPEC=<live spec> or make e2e-live; this one through make e2e-plugin-requirements-live')
  // Without CONFIRM=1 / PREFLIGHT=1 nobody asked for the run: every missing prerequisite is a skip. With either, the test fails on it.
  test.skip(!STRICT && config === null, 'set CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD (a superuser on a local cinna-core)')
  test.skip(!STRICT && envMissing('JIRA_SITE', 'JIRA_EMAIL', 'JIRA_API_TOKEN').length > 0, `set ${envMissing('JIRA_SITE', 'JIRA_EMAIL', 'JIRA_API_TOKEN').join(', ')} (the Jira account the agent works as)`)
  test.skip(!STRICT && BINARY === null, 'no Claude Code binary (set CINNA_E2E_CLAUDE_PATH, or install ~/.local/bin/claude)')
  test.skip(!STRICT && !PREFLIGHT && claudeTokenProblem() !== null, claudeTokenProblem() ?? '')
  test.skip(!STRICT && GH === null, 'no real `gh` on PATH (the suite never downloads the managed one)')
  test.skip(!STRICT, 'BILLED: run it with CONFIRM=1 (or PREFLIGHT=1 for the setup only), through make e2e-plugin-requirements-live')

  test('@live Add the plugin, set it up in the composer, then one Claude turn makes the ticket, the spec and the pull request', async () => {
    test.setTimeout(HUMAN_GITHUB_MS + (MCP ? HUMAN_ATLASSIAN_MS : 0) + (MAX_TURNS + 1) * TURN_TIMEOUT_MS + 20 * 60_000)
    const jiraToken = (process.env.JIRA_API_TOKEN ?? '').trim()
    const jiraEmail = (process.env.JIRA_EMAIL ?? '').trim()
    const jiraSite = normalizeSite(process.env.JIRA_SITE ?? '')
    const claudeToken = PREFLIGHT ? '' : claudeTokenFromEnv()
    const forms = secretForms({ jiraToken, jiraEmail, claudeToken, corePassword: config?.password ?? '' })

    const printed: string[] = []
    const rawPrinted: string[] = []
    const say = (line: string): void => {
      rawPrinted.push(line)
      const clean = redactAll(line, forms)
      printed.push(clean)
      console.log(clean)
    }

    const root = keptRoot(LANE)
    // Claimed before anything is written into it: a result file there must not make the folder look foreign.
    let resultRoot = join(root, 'results')
    try {
      claimKeptRoot(root, LANE)
    } catch {
      // Refused: leave it untouched. prepareKeptSandbox refuses it again below, with the reason in the result.
      resultRoot = join(tmpdir(), 'cinna-e2e-results')
    }
    const resultFile = (process.env.CINNA_E2E_RESULT_FILE ?? '').trim() !== '' ? resolve(process.env.CINNA_E2E_RESULT_FILE as string) : join(resultRoot, `${RUN_ID}.json`)
    const logFile = resultFile.replace(/\.json$/, '') + '.log'
    const record: RunRecord = newRunRecord(RUN_ID, PREFLIGHT ? 'PREFLIGHT' : 'BILLED', MODEL, VARIANT)
    const startedMs = Date.now()
    const flush = (): void => {
      try {
        mkdirSync(dirname(resultFile), { recursive: true })
        writeFileSync(resultFile, redactAll(JSON.stringify(record, null, 2), forms) + '\n')
        writeFileSync(logFile, printed.join('\n') + '\n')
      } catch {
        // the result is best effort; the stdout lines above are the fallback
      }
    }
    let costCap = COST_CAP_USD
    let costCapProblem = ''
    try {
      costCap = costCapFromEnv()
    } catch (error) {
      costCapProblem = error instanceof Error ? error.message : `${COST_CAP_ENV} is not usable`
    }
    const budget = new TurnBudget({ preflight: PREFLIGHT, capUsd: costCap })
    let firstError: unknown = null
    let app: PersonApp | null = null
    let sandboxRoot = ''
    let sandboxHome = ''
    let sandboxUserData = ''
    /** The Atlassian connector's tokens, as far as they were read, and whether the last read worked. */
    const atlassianTokens = new Set<string>()
    let atlassianTokensRead = false
    let connectorTools: string[] = []
    let agent = { id: '', path: '' }
    let credentialId = ''
    let chatId = ''
    let claudeDir = ''
    let transcript = { tools: [] as TranscriptTool[], replies: [] as string[], errors: [] as string[] }
    let authorized = false
    let pageText = ''
    /** Everything the transcript shows so far goes into the record, so a crash keeps what was created. */
    const refreshFacts = (): ReturnType<typeof extractFacts> => {
      const facts = extractFacts(PROJECT, transcript.tools, transcript.replies)
      record.jiraKeysCreated = facts.jiraKeysCreated
      record.jiraKeysMentioned = facts.jiraKeysMentioned
      record.pullRequests = facts.pullRequests
      record.branches = facts.branches
      return facts
    }

    /** Reads the Atlassian connectors' tokens in main (the app's own mock-keychain decryption) into the secrets the run looks for. */
    const readAtlassianTokens = async (from: PersonApp): Promise<void> => {
      atlassianTokensRead = false
      const read = await from.electronApp.evaluate(async ({ app: electron, safeStorage }, userData) => {
        if (electron.getPath('userData') !== userData) throw new Error('not the kept sandbox')
        const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${electron.getAppPath()}/package.json`)
        const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
        const db = new Database(`${userData}/cinna.db`, { fileMustExist: true, readonly: true })
        let rows: Array<{ enc: Buffer | null }>
        try {
          rows = db.prepare("SELECT auth_tokens_enc AS enc FROM mcp_providers WHERE url LIKE 'https://mcp.atlassian.com/%'").all() as Array<{ enc: Buffer | null }>
        } finally {
          db.close()
        }
        const found: string[] = []
        for (const row of rows) {
          if (!row.enc) continue
          const tokens = JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(row.enc))).result) as Record<string, unknown>
          for (const key of ['access_token', 'refresh_token', 'id_token']) if (typeof tokens[key] === 'string') found.push(tokens[key] as string)
        }
        return found
      }, sandboxUserData)
      for (const token of read) {
        if (token.length < 6 || atlassianTokens.has(token)) continue
        atlassianTokens.add(token)
        forms.push(...new Set([token, encodeURIComponent(token)]))
      }
      atlassianTokensRead = read.length > 0
    }
    /**
     * One `discover` call and nothing else, with no model: the app has no way to call a connector's tool without a turn,
     * so this is an MCP client of the app's own SDK in main, with the connector's token and the guarded `fetch`.
     */
    const discover = (from: PersonApp, providerId: string, query: string): Promise<string> =>
      from.electronApp.evaluate(async ({ app: electron, safeStorage }, input) => {
        if (electron.getPath('userData') !== input.userData) throw new Error('not the kept sandbox')
        const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${electron.getAppPath()}/package.json`)
        const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
        const db = new Database(`${input.userData}/cinna.db`, { fileMustExist: true, readonly: true })
        let row: { enc: Buffer | null; url: string } | undefined
        try {
          row = db.prepare('SELECT auth_tokens_enc AS enc, url FROM mcp_providers WHERE id = ?').get(input.providerId) as typeof row
        } finally {
          db.close()
        }
        if (!row?.enc || row.url.replace(/\/+$/, '') !== input.url) throw new Error('the connector has no sign-in for the MCP server')
        const tokens = JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(row.enc))).result) as { access_token: string }
        const { Client } = requireFromApp('@modelcontextprotocol/sdk/client/index.js') as typeof import('@modelcontextprotocol/sdk/client/index.js')
        const { StreamableHTTPClientTransport } = requireFromApp('@modelcontextprotocol/sdk/client/streamableHttp.js') as typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js')
        const client = new Client({ name: 'cinna-e2e-preflight', version: '1.0.0' })
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(input.url), {
            requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
            fetch: (url, init) => globalThis.fetch(url, init)
          }))
          const result = await client.callTool({ name: 'discover', arguments: { query: input.query } })
          const blocks = result.content as Array<{ type: string; text?: string }>
          return `${result.isError ? '(isError) ' : ''}${blocks.map((b) => b.type === 'text' ? b.text ?? '' : JSON.stringify(b)).join('\n')}`
        } finally {
          await client.close().catch(() => undefined)
        }
      }, { userData: sandboxUserData, providerId, query, url: MCP_URL })
    /** Throws when a call to Atlassian was refused by the guard, or when the guard is not in main. */
    const checkAtlassianGuard = async (from: PersonApp): Promise<{ requests: number }> => {
      const log = await from.electronApp.evaluate(() => (globalThis as unknown as { __cinnaAtlassianMcp?: { requests: number; calls: Array<{ tool: string; verdict: string }> } }).__cinnaAtlassianMcp ?? null)
      if (log === null) throw new Error('atlassianMcpGuard.cjs is not loaded in main: nothing would hold the agent to the allowed Atlassian tools')
      const refused = [...new Set(log.calls.filter((c) => c.verdict === 'refuse').map((c) => c.tool))]
      if (refused.length > 0) throw new Error(`the agent called Atlassian tools this run does not allow: ${refused.join(', ')} (refused before they reached Atlassian)`)
      return { requests: log.requests }
    }

    say(`\n>>> ${PREFLIGHT ? 'PREFLIGHT (no turn, no Claude token)' : 'BILLED run'} ${RUN_ID} (${PLUGIN}) on ${MODEL}; result file: ${resultFile}\n`)
    flush()

    /* ------------------------------------------------ prerequisites: asked for, so missing ones fail */
    const missing = [
      config === null ? 'CINNA_E2E_SERVER_URL / _EMAIL / _PASSWORD are not all set' : '',
      envMissing('JIRA_SITE', 'JIRA_EMAIL', 'JIRA_API_TOKEN').length > 0 ? `${envMissing('JIRA_SITE', 'JIRA_EMAIL', 'JIRA_API_TOKEN').join(', ')} not set` : '',
      BINARY === null ? 'no Claude Code binary' : '',
      !PREFLIGHT ? claudeTokenProblem() ?? '' : '',
      GH === null ? 'no real `gh` on PATH' : '',
      costCapProblem,
      !['', 'mcp', 'api-token'].includes(VARIANT_ENV) ? 'VARIANT must be mcp or unset' : '',
      config !== null && !isLocalServer(config.serverUrl) ? 'CINNA_E2E_SERVER_URL must be localhost or 127.0.0.1 (this lane creates credentials and a Jira ticket)' : ''
    ].filter((m) => m !== '')
    if (missing.length > 0) {
      record.status = 'failed'
      record.failure = `refusing to run: ${missing.join('; ')}`
      flush()
      const clean = new Error(record.failure)
      clean.stack = `Error: ${clean.message}`
      throw clean
    }
    const live = config as LiveCinnaConfig
    say(`    cost stop: ${costCap} USD, at most ${MAX_TURNS} turns`)
    record.notes.push(`cost stop: ${costCap} USD`)

    /* ------------------------------------------------ arrange on core (creates nothing) */
    const arrange = async (): Promise<{ skip: string } | { slot: string; person: SharingPerson }> => {
      const ready = await preflight(live)
      if (!ready.ok) throw new Error(`live cinna-core not usable: ${ready.reason}`)
      const admin = await signIn(live)
      const directory = await api(admin, live, '/addons/directory?runs_on=desktop')
      if (directory.status !== 200) throw new Error(`GET /addons/directory: HTTP ${directory.status}`)
      const rows = (directory.body.data as DirectoryRow[]).filter((r) => r.kind === 'plugin' && r.name === PLUGIN)
      if (rows.length === 0) return { skip: `core's addons directory has no plugin ${PLUGIN} (marketplace ${MARKETPLACE}); wait for the marketplace sync` }
      const named = rows.filter((r) => rowMarketplace(r) === null || rowMarketplace(r) === MARKETPLACE)
      if (named.length === 0) return { skip: `core lists ${PLUGIN}, but not from the marketplace ${MARKETPLACE} (found: ${rows.map((r) => rowMarketplace(r)).join(', ')})` }
      if (named.length > 1) throw new Error(`core lists ${PLUGIN} ${named.length} times from ${MARKETPLACE}; the Add dialog would be ambiguous`)
      if (rowMarketplace(named[0]) === null) say('    note: the directory row names no marketplace, so cinna-test could not be confirmed')
      const requires = named[0].requires
      const slotNeed = requires?.credentials?.find((c) => c.type === 'api_token')
      if (MCP) {
        if ((requires?.credentials ?? []).length > 0) throw new Error(`the ${PLUGIN} row asks for a credential, which VARIANT=mcp has none of`)
        const need = requires?.mcp?.find((m) => m.server === MCP_SERVER)
        if (!need) throw new Error(`the ${PLUGIN} row declares no "${MCP_SERVER}" server in requires.mcp`)
        if (need.url && need.url.replace(/\/+$/, '') !== MCP_URL) throw new Error(`the "${MCP_SERVER}" server of ${PLUGIN} is ${need.url}, not ${MCP_URL}`)
      } else if (!slotNeed) throw new Error(`the ${PLUGIN} row has no api_token credential slot in requires.credentials`)
      const roles = (requires?.repositories ?? []).map((r) => r.role)
      for (const role of ['specs', 'product']) if (!roles.includes(role)) throw new Error(`the ${PLUGIN} row has no "${role}" repository role (has: ${roles.join(', ') || 'none'})`)
      const specsNeed = requires!.repositories!.find((r) => r.role === 'specs')!
      if ((specsNeed.url ?? '').replace(/\/+$/, '').replace(/\.git$/, '').toLowerCase() !== SPECS_URL.toLowerCase() || specsNeed.access !== 'write') {
        throw new Error(`the "specs" role is ${specsNeed.url ?? 'unchosen'} with ${specsNeed.access} access, not ${SPECS_REPO} with write access`)
      }
      say(`    directory: ${PLUGIN} (${rowMarketplace(named[0]) ?? 'marketplace unknown'}), ${slotNeed ? `Jira slot ${slotNeed.slot}` : `MCP server ${MCP_SERVER}`}, specs ${SPECS_REPO} write`)
      const me = await api(admin, live, '/users/me')
      if (me.status !== 200) throw new Error(`GET /users/me: HTTP ${me.status}`)
      return { slot: slotNeed?.slot ?? '', person: { id: me.body.id, email: live.email, name: me.body.full_name || live.email, token: admin } }
    }
    const arranged = await arrange().catch((error: unknown) => {
      record.status = 'failed'
      record.failure = redactAll(error instanceof Error ? error.message : String(error), forms).slice(0, 1500)
      flush()
      const clean = new Error(record.failure)
      clean.stack = `Error: ${clean.message}`
      throw clean
    })
    if ('skip' in arranged) {
      record.status = 'stopped'
      record.failure = arranged.skip
      record.notes.push(`skipped: ${arranged.skip}`)
      flush()
      test.skip(true, arranged.skip)
      return
    }
    const { slot: SLOT, person } = arranged

    try {
      /* ------------------------------------------------ the kept sandbox */
      const realPath = process.env.PATH ?? ''
      const sandbox = prepareKeptSandbox({
        root,
        lane: LANE,
        fresh: FRESH,
        pathExport: `export PATH=${JSON.stringify(realPath)}\nexport PATH=${JSON.stringify(dirname(GH as string))}:"$PATH"\n`
      })
      if (sandbox.home === homedir() || sandbox.userData.startsWith(join(homedir(), 'Library'))) throw new Error('the sandbox is the real profile')
      sandboxRoot = sandbox.root
      sandboxHome = sandbox.home
      sandboxUserData = sandbox.userData
      say(`    sandbox: ${sandbox.root} (${FRESH ? 'FRESH' : 'kept'})`)

      const fixture: TeamFixtureBase = { server: live.serverUrl, tag: RUN_ID, admin: { id: '', token: '' }, people: { a: person, b: person, c: person } }
      app = new PersonApp('a', person, sandbox, fixture, NO_TOKENS_IN_APP, [join(repoRoot, 'e2e', 'fixtures', 'openExternalRecorder.cjs'), ...(MCP ? [GUARD] : [])])
      const A = app
      const page = (): PersonApp['page'] => A.page

      /** The profile of the superuser: reused on a kept sandbox (same profile id, so the GitHub sign-in stays), else registered. */
      await A.start()
      page().setDefaultTimeout(30_000)
      await A.waitForShell()
      const known = await page().evaluate(async (email) => (await window.api.auth.listUsers()).find((u) => u.username === email)?.id ?? null, person.email)
      let userId = known
      if (!userId) {
        const registered = await page().evaluate((p) => window.api.auth.register({ accountType: 'local', username: p.email, displayName: p.name }), person)
        if (!registered.success || !registered.user) throw new Error('could not register the profile')
        userId = registered.user.id
      }
      say(`    profile: ${known ? 'reused from the kept sandbox' : 'new'}`)
      await A.writeTokens()
      const logged = await page().evaluate((id) => window.api.auth.login({ userId: id }), userId)
      if (!logged.success) throw new Error('could not activate the profile')
      await page().evaluate(() => window.api.settings.set('localAgentsDefaultEngine', 'opencode'))
      await page().evaluate(() => window.api.settings.set('autoChatTitles', false))
      await page().evaluate(() => window.api.localAgents.homeGrant())
      const roots = await page().evaluate(() => window.api.localAgents.rootsList())
      const home = roots.find((r) => r.isDefault)
      if (!home || !home.path.startsWith(sandbox.home)) throw new Error('the app has no agents home inside the sandbox')
      A.rootPath = home.path

      /* ------------------------------------------------ leftovers of a crashed earlier run (this lane's own, exact names) */
      for (const stale of staleAgentFolders(home.path, /^Plugin requirements [0-9a-f]{6}$/)) {
        removeTree(stale)
        say(`    removed a leftover agent folder of an earlier run: ${stale.slice(home.path.length + 1)}`)
        record.cleanup.push(`start: leftover agent folder removed: ${stale.slice(home.path.length + 1)}`)
      }
      if (existsSync(join(sandbox.root, 'claude-oauth'))) {
        removeTree(join(sandbox.root, 'claude-oauth'))
        say('    removed a leftover Claude token wrapper folder of an earlier run')
        record.cleanup.push('start: leftover Claude token wrapper folder removed')
      }
      await page().evaluate(() => window.api.localAgents.rescan())
      const leftovers = await page().evaluate(async () => {
        const user = await window.api.auth.getCurrent()
        const listed = await window.api.serviceCredentials.list(user!.id, user!.cinnaServerUrl ?? null)
        if (!listed.ok) return { error: listed.message, removed: [] as string[] }
        const removed: string[] = []
        for (const c of listed.value.items) {
          if (c.origin !== 'local' || c.type !== 'api_token' || !/^E2E plugin-requirements [0-9a-z]+-[0-9a-f]{6}$/.test(c.name)) continue
          const done = await window.api.serviceCredentials.remove(c.id)
          if (done.ok) removed.push(c.name)
        }
        return { error: null, removed }
      })
      if (leftovers.error !== null) throw new Error(`could not list the local credentials to clear an earlier run's leftovers: ${leftovers.error}`)
      for (const name of leftovers.removed) {
        say(`    removed a leftover Jira credential record of an earlier run: ${name}`)
        record.cleanup.push(`start: leftover Jira credential record removed: ${name}`)
      }
      flush()

      /* ------------------------------------------------ the Claude Path wrapper */
      claudeDir = join(sandbox.root, 'claude-oauth')
      rmSync(claudeDir, { recursive: true, force: true })
      mkdirSync(claudeDir, { recursive: true, mode: 0o700 })
      const wrapper = join(claudeDir, 'claude')
      const scrub = 'unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_OAUTH_TOKEN CINNA_E2E_CLAUDE_OAUTH_TOKEN'
      if (PREFLIGHT) {
        writeFileSync(wrapper, [
          '#!/bin/sh',
          scrub,
          // Detection calls only: a lone version flag. Anything else, which is every call that could start a turn, fails.
          `if [ "$#" -eq 1 ]; then case "$1" in --version|-v|-V) exec ${JSON.stringify(BINARY)} "$1" ;; esac; fi`,
          'echo "cinna-e2e PREFLIGHT: this Claude wrapper runs nothing but --version" >&2',
          'exit 1',
          ''
        ].join('\n'))
      } else {
        const tokenFile = join(claudeDir, 'token')
        writeFileSync(tokenFile, claudeToken, { mode: 0o600 })
        writeFileSync(wrapper, [
          '#!/bin/sh',
          `[ -r ${JSON.stringify(tokenFile)} ] || { echo "the e2e Claude token file is gone" >&2; exit 1; }`,
          `CLAUDE_CODE_OAUTH_TOKEN=$(cat ${JSON.stringify(tokenFile)})`,
          'export CLAUDE_CODE_OAUTH_TOKEN',
          // The agent's own Bash and MCP servers never inherit the token.
          'export CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1',
          `exec ${JSON.stringify(BINARY)} "$@"`,
          ''
        ].join('\n'))
      }
      chmodSync(wrapper, 0o755)
      await page().evaluate((path) => window.api.settings.set('localAgentsClaudePath', path), wrapper)

      /* ------------------------------------------------ a fresh kit agent on Claude haiku */
      const rootId = await A.rootId()
      agent = await page().evaluate(async (input) => {
        const a = await window.api.localAgents.create(input)
        const done = await window.api.localAgents.markGuidedBuildDone(a.id)
        if (!done.ok) throw new Error(done.message)
        return { id: a.id, path: a.path }
      }, { rootId, name: AGENT, description: 'Writes feature specs.' })
      if (!agent.path.startsWith(sandbox.home)) throw new Error('the agent folder is outside the sandbox')
      const saved = await page().evaluate(async ({ id, model }) => {
        const got = await window.api.localAgents.get(id)
        if (!got.ok) return got.message
        const stamp = got.value.stamps['cinna-agent.json']
        if (!stamp) return 'the kit agent has no manifest stamp'
        const runtime = { engine: 'claude' as const, credential: null, modelId: model, complexity: null, runsOn: { kind: 'engine' as const, engine: 'claude' as const } }
        const updated = await window.api.localAgents.updateField({ agentId: id, update: { field: 'runtime', value: runtime }, expectedStamp: stamp })
        if (!updated.ok) return updated.message
        const approval = await window.api.localAgents.setClaudeApproval(id, 'ask')
        return approval.ok ? null : approval.message
      }, { id: agent.id, model: MODEL })
      expect(saved, 'the haiku runtime and Ask every time are saved on the agent').toBeNull()
      await A.relaunch()
      page().setDefaultTimeout(30_000)
      await syncCredentials(A)
      const recorded = async (): Promise<string[]> => {
        const seen = await A.electronApp.evaluate(() => {
          const g = globalThis as unknown as { __cinnaOpenedUrls?: string[]; __cinnaOpenExternalRecorded?: boolean }
          return g.__cinnaOpenExternalRecorded ? [...(g.__cinnaOpenedUrls ?? [])] : null
        })
        if (seen === null) throw new Error('openExternalRecorder.cjs is not loaded in main: a sign-in would open a real browser')
        return seen
      }
      expect(await recorded(), 'no browser was opened so far').toEqual([])

      /* ------------------------------------------------ Add the plugin through the dialog */
      await openAgent(A, AGENT)
      await page().getByRole('button', { name: 'Settings', exact: true }).click()
      await page().getByRole('tablist', { name: 'Agent details' }).getByRole('tab', { name: /^Addons/ }).click()
      await page().getByRole('button', { name: 'Add', exact: true }).click()
      const picker = page().getByRole('dialog', { name: `Addons for ${AGENT}` })
      await picker.getByRole('textbox', { name: 'Search addons' }).fill(PLUGIN)
      await picker.getByRole('button', { name: PLUGIN, exact: true }).first().click()
      const detail = picker.locator('[data-addon-detail]')
      await expect(detail.locator('[data-repository-need="specs"]')).toContainText(SPECS_REPO, { timeout: 30_000 })
      await detail.getByRole('button', { name: new RegExp(`^Add( to ${AGENT}| — runs code on this computer)$`) }).click()
      const pinned = (): string[] => {
        try {
          const manifest = JSON.parse(readFileSync(join(agent.path, 'cinna-agent.json'), 'utf8')) as { marketplace_plugins?: Array<{ name?: string }> }
          return (manifest.marketplace_plugins ?? []).map((p) => p.name ?? '')
        } catch {
          return []
        }
      }
      await expect.poll(pinned, { message: `the pin for ${PLUGIN} reaches cinna-agent.json`, timeout: 120_000 }).toContain(PLUGIN)
      for (let i = 0; i < 8 && (await picker.count()) > 0; i++) {
        const close = picker.getByRole('button', { name: /^(Done|Not now|Back|Close)$/ })
        if (i % 2 === 0 && (await close.count()) > 0) await close.first().click().catch(() => undefined)
        else await page().keyboard.press('Escape')
        await page().waitForTimeout(600)
      }
      await expect(picker).toHaveCount(0)
      say(`    added: ${PLUGIN} is pinned on ${AGENT}`)

      /* ------------------------------------------------ the Jira credential, made and attached by the app */
      if (!MCP) {
        const setup = await page().evaluate(async (id) => {
          const r = await window.api.serviceCredentials.setupState(id)
          return r.ok ? { skillSlots: r.value.skillSlots.map((s) => ({ slot: s.slot, type: s.type, plugins: s.plugins, state: s.state, apiToken: s.apiToken ?? null })) } : r.message
        }, agent.id)
        if (typeof setup === 'string') throw new Error(`setupState: ${setup}`)
        const skillSlot = setup.skillSlots.find((s) => s.slot === SLOT)
        if (!skillSlot) throw new Error(`the agent has no ${SLOT} slot after Add (slots: ${setup.skillSlots.map((s) => s.slot).join(', ')})`)
        const declaration = skillSlot.apiToken
        if (!declaration?.auth || declaration.declaredFields.length === 0) throw new Error(`the ${SLOT} slot declares no auth or fields`)
        const fieldValue = (key: string): string => {
          if (key === 'site') return jiraSite
          if (key === 'email') return jiraEmail
          throw new Error(`the ${SLOT} slot declares a field "${key}" this lane has no value for`)
        }
        const params = declaration.declaredFields.map((f) => ({ key: f.key, value: fieldValue(f.key), secret: f.secret }))
        const auth = declaration.auth
        const input = {
          name: `E2E plugin-requirements ${RUN_ID}`,
          type: 'api_token' as const,
          serviceUri: SLOT,
          notes: 'made by the live plugin-requirements lane; removed at its end',
          values: {
            api_token: jiraToken,
            api_token_type: auth.scheme,
            ...(auth.scheme === 'basic' ? { basic_username: auth.username ?? '' } : {}),
            ...(auth.scheme === 'custom' ? { api_token_template: auth.template ?? '' } : {}),
            ...(auth.scheme === 'query' ? { query_param_name: auth.query_param ?? '' } : {}),
            params,
            declared_fields: declaration.declaredFields
          }
        }
        const savedRecord = await page().evaluate((i) => window.api.serviceCredentials.save(i), input)
        if (!savedRecord.ok) throw new Error(`the app refused the Jira record: ${savedRecord.message}`)
        credentialId = savedRecord.value.id
        record.notes.push(`a local Jira credential record was made by this run (removed at the end)`)
        const attachNow = async (): Promise<Array<{ ref: string; group: string; state: string }>> => page().evaluate(async ({ id, ours }) => {
          // Only this agent's attachments change; a pre-existing record is never edited or deleted.
          const listed = await window.api.serviceCredentials.attachments(id)
          if (!listed.ok) throw new Error(listed.message)
          for (const group of new Set(listed.value.filter((a) => a.ref !== ours).map((a) => a.group))) {
            await window.api.serviceCredentials.setAttachments(id, group, listed.value.filter((a) => a.group === group && a.ref === ours).map((a) => a.ref))
          }
          if (!listed.value.some((a) => a.ref === ours)) await window.api.serviceCredentials.attach(id, 'local', ours)
          const final = await window.api.serviceCredentials.attachments(id)
          return final.ok ? final.value.map((a) => ({ ref: a.ref, group: a.group, state: a.state })) : []
        }, { id: agent.id, ours: credentialId })
        await expect.poll(async () => (await attachNow()).map((a) => `${a.ref === credentialId ? 'ours' : 'stranger'}:${a.state}`), { message: 'only the record this run made is attached, and it is ready', timeout: 60_000, intervals: [2000] }).toEqual(['ours:ready'])
        const after = await page().evaluate(async (id) => {
          const r = await window.api.serviceCredentials.setupState(id)
          return r.ok ? r.value.skillSlots.map((s) => `${s.slot}:${s.state}`) : r.message
        }, agent.id)
        expect(after, 'the Jira slot is connected').toContain(`${SLOT}:connected`)
        say(`    Jira slot ${SLOT}: connected (a record made by this run, attached explicitly)`)
      }

      /* ------------------------------------------------ the Atlassian sign-in, from the composer's checklist */
      if (MCP) {
        await openAgent(A, AGENT)
        const now = () => page().evaluate(async ({ id, plugin, server }) => {
          const r = await window.api.pluginNeeds.list(id)
          if (!r.ok) throw new Error(r.error)
          const need = r.value.find((p) => p.plugin === plugin)?.mcp.find((m) => m.server === server)
          if (!need) return null
          const row = need.mcpProviderId ? (await window.api.mcp.list()).find((p) => p.id === need.mcpProviderId) : undefined
          return {
            state: need.state, step: need.step ?? null, message: need.message ?? null, providerId: need.mcpProviderId ?? null,
            status: row?.status ?? 'absent', connecting: row?.connecting === true, error: row?.error ?? null, managed: row?.managedBy !== undefined,
            url: row?.url ?? '', tools: (row?.tools ?? []).map((t) => t.name),
            shapes: (row?.tools ?? []).map((t) => ({ name: t.name, properties: Object.keys((t.inputSchema?.properties ?? {}) as object) }))
          }
        }, { id: agent.id, plugin: PLUGIN, server: MCP_SERVER })
        type Standing = NonNullable<Awaited<ReturnType<typeof now>>>
        const failed = (why: string): Error => new Error(redactOAuth(`Atlassian sign-in: ${why}`))
        const connected = async (): Promise<Standing> => {
          const shown = new Set<string>()
          const started = Date.now()
          let deadline = started + 90_000
          let clickedAt = 0
          for (;;) {
            const at = await now()
            if (at === null) throw failed(`the agent's plugin needs list has no "${MCP_SERVER}" server of ${PLUGIN}`)
            if (at.state === 'ready' && at.status === 'connected') return at
            if (at.state === 'blocked') throw failed(at.message ?? 'the app does not allow the connector')
            if (at.step !== null && at.step !== 'oauth') throw failed(`the app asks for "${at.step}" instead of a sign-in`)
            const url = (await recorded()).filter(isAtlassianAuthorizeUrl).at(-1)
            if (url !== undefined && !shown.has(url)) {
              shown.add(url)
              // Whole on stdout, where a human reads it; the log file and the redactor would only break it.
              console.log(`\nATLASSIAN SIGN-IN: ${url}`)
              say('>>> finish the Atlassian sign-in within 10 minutes in a browser on this computer; the app opens none (its address is printed on stdout)\n')
              // The app's own callback gives up first, so its message is the one reported.
              deadline = Date.now() + HUMAN_ATLASSIAN_MS + 15_000
            }
            const busy = at.connecting || at.status === 'awaiting-auth'
            if (!busy && clickedAt > 0 && Date.now() - clickedAt > 5_000 && at.status === 'error') throw failed(at.error ?? at.message ?? 'the connector failed')
            if (!busy && clickedAt === 0) {
              const button = page().locator(`[data-plugin-step="mcp:${MCP_SERVER}"]`).getByRole('button', { name: /^(Sign in|Try again)$/ })
              if ((await button.count()) > 0) {
                await button.first().click()
                clickedAt = Date.now()
              } else if (Date.now() - started > 20_000 && at.providerId !== null) {
                // Signed in, yet nothing started it: no step to click.
                await page().evaluate((id) => { void window.api.mcp.connect(id).catch(() => undefined) }, at.providerId)
                clickedAt = Date.now()
              }
            }
            if (Date.now() > deadline) throw failed(`not finished in time (the connector is ${at.status}${at.error ? `: ${at.error}` : ''})`)
            await page().waitForTimeout(2000)
          }
        }
        let standing = await connected()
        // The shared connector would go with this run's agent: the person's own one for the same URL takes it and its sign-in over.
        if (standing.managed) {
          const kept = await page().evaluate((input) => window.api.mcp.upsert(input).then((r) => r.ok === false ? r.message ?? 'refused' : null, (e) => String(e)), {
            name: KEPT_CONNECTOR, transportType: 'streamable-http', url: standing.url, authType: 'oauth' as const, enabled: true
          })
          if (kept !== null) record.notes.push(`the Atlassian sign-in is not kept for the next run: ${redactOAuth(kept)}`)
          standing = await connected()
        }
        if (standing.url.replace(/\/+$/, '') !== MCP_URL) throw new Error(`the "${MCP_SERVER}" connector is at ${standing.url}, not ${MCP_URL}`)
        connectorTools = standing.tools
        const absent = MCP_TOOLS.filter((tool) => !connectorTools.includes(tool))
        if (PREFLIGHT && absent.length > 0) {
          record.atlassianTools = standing.shapes
          say(`    Atlassian offers ${standing.shapes.length} tools:\n${toolShapeLines(standing.shapes)}`)
        }
        if (absent.some((tool) => WRITE_TOOLS.includes(tool))) throw new Error('the Atlassian sign-in gave read-only access: sign in again and allow Jira write')
        if (absent.length > 0) throw new Error(`Atlassian's MCP server does not offer ${absent.join(', ')} (it offers: ${connectorTools.join(', ') || 'nothing'})`)
        if ((await checkAtlassianGuard(A)).requests === 0) throw new Error('the connector is connected, yet no request passed atlassianMcpGuard.cjs: it would not hold')
        await readAtlassianTokens(A)
        say(`    Atlassian: signed in, ${connectorTools.length} tools`)
        if (PREFLIGHT) {
          record.atlassianDiscover = []
          for (const query of DISCOVER_QUERIES) {
            // Information only: the lane's tools are known to be there, so a failing `discover` is noted and passed over.
            try {
              if (standing.providerId === null || !atlassianTokensRead) throw new Error('no connector or token to call discover with')
              const answer = await withTimeout(discover(A, standing.providerId, query), 90_000, 'discover')
              record.atlassianDiscover.push({ query, answer: redactAll(redactOAuth(answer), forms).slice(0, DISCOVER_CAP) })
              say(`    discover "${query}": ${answer.length} characters recorded`)
            } catch (e) {
              const why = redactAll(redactOAuth(e instanceof Error ? e.message : String(e)), forms).slice(0, 2000)
              record.notes.push(`discover "${query}" failed: ${why}`)
              say(`    discover "${query}" failed (noted, the run goes on): ${why}`)
            }
          }
          await checkAtlassianGuard(A)
        }
      }

      /* ------------------------------------------------ GitHub, specs, product */
      const needsOf = async (): Promise<{ specs: string; product: string; productUrl: string | null; steps: number } | string> => {
        const result = await page().evaluate(async ({ id, plugin }) => {
          const r = await window.api.pluginNeeds.list(id)
          if (!r.ok) return r.error
          const entry = r.value.find((p) => p.plugin === plugin)
          if (!entry) return `the agent's plugin needs list has no ${plugin}`
          const state = (role: string): string => entry.repositories.find((x) => x.role === role)?.state ?? 'absent'
          return { specs: state('specs'), product: state('product'), productUrl: entry.repositories.find((x) => x.role === 'product')?.url ?? null }
        }, { id: agent.id, plugin: PLUGIN })
        if (typeof result === 'string') return result
        const steps = await page().locator(`[data-plugin-steps="${PLUGIN}"] [data-plugin-step][data-step-done="false"]`).count()
        return { ...result, steps }
      }
      await openAgent(A, AGENT)
      let needs = await needsOf()
      if (typeof needs === 'string') throw new Error(needs)
      say(`    before GitHub: specs ${needs.specs}, product ${needs.product}`)
      if (needs.specs !== 'ready') {
        const status = await page().evaluate(() => window.api.github.status())
        const connected = status.ok && status.value.account?.state === 'connected'
        if (!connected) {
          await page().getByRole('button', { name: /^(Sign in to GitHub|Reconnect GitHub)$/ }).first().click()
          await expect.poll(async () => {
            const s = await page().evaluate(() => window.api.github.status())
            return s.ok && s.value.device?.state === 'pending' ? s.value.device.userCode : ''
          }, { message: 'the device code appears', timeout: 60_000 }).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
          const s = await page().evaluate(() => window.api.github.status())
          const device = s.ok ? s.value.device : null
          say(`\n>>> GITHUB DEVICE CODE: ${device?.userCode}  https://github.com/login/device`)
          say(`>>> enter it within 10 minutes; the app opens no browser (the opened URL is recorded only)\n`)
        }
        let accessShown = false
        let lastCheck = 0
        const deadline = Date.now() + HUMAN_GITHUB_MS
        for (;;) {
          needs = await needsOf()
          if (typeof needs === 'string') throw new Error(needs)
          if (needs.specs === 'ready') break
          if (Date.now() > deadline) throw new Error(`GitHub did not make ${SPECS_REPO} ready within 10 minutes (specs: ${needs.specs}); the OpenCinna app needs the sign-in and access to the repository`)
          if (needs.specs === 'needs_access' && !accessShown) {
            accessShown = true
            const allow = page().locator('[data-plugin-step^="access:"]').getByRole('button', { name: 'Allow access' })
            if ((await allow.count()) > 0) await allow.first().click().catch(() => undefined)
            const urls = (await recorded()).filter((u) => u.startsWith('https://github.com/'))
            say(`\n>>> GITHUB ACCESS: let the OpenCinna app reach ${SPECS_REPO}: ${urls[urls.length - 1] ?? 'https://github.com/apps/opencinna/installations/new'}\n`)
          }
          if (Date.now() - lastCheck > 20_000) {
            lastCheck = Date.now()
            await page().evaluate(() => window.api.github.checkAgain()).catch(() => undefined)
          }
          await page().waitForTimeout(4000)
        }
      }
      say(`    GitHub: ${SPECS_REPO} is ready (write)`)
      const needsAfterSignIn = needs

      // The product repository, chosen in the picker dialog.
      if (typeof needsAfterSignIn !== 'string' && needsAfterSignIn.product !== 'ready') {
        const choose = page().locator('[data-plugin-step="choose:product"]').getByRole('button', { name: 'Choose…' })
        await choose.click()
        const repoPicker = page().locator('[data-repo-picker="product"]')
        await expect(repoPicker).toBeVisible({ timeout: 30_000 })
        // The rows load from GitHub after the dialog shows.
        await expect(repoPicker.locator('[data-repo]').first()).toBeVisible({ timeout: 60_000 })
        const listed = await repoPicker.locator('[data-repo]').evaluateAll((els) => els.map((e) => e.getAttribute('data-repo') ?? ''))
        if (listed.length === 0) throw new Error('the product repository picker lists no repository')
        const chosen = listed.find((name) => name.toLowerCase() === SPECS_REPO.toLowerCase()) ?? listed[0]
        say(`    product repository: ${chosen}${chosen.toLowerCase() === SPECS_REPO.toLowerCase() ? '' : ' (the probe repository is not listed)'}`)
        await repoPicker.locator(`[data-repo="${chosen}"]`).click()
        await expect(repoPicker).toHaveCount(0)
      }
      await expect.poll(async () => {
        const n = await needsOf()
        return typeof n === 'string' ? n : `${n.specs}/${n.product}/${n.steps}`
      }, { message: 'specs and product are ready and no checklist step is left', timeout: 60_000, intervals: [2000] }).toBe('ready/ready/0')
      await expect(page().locator(`[data-plugin-steps="${PLUGIN}"]`)).toHaveCount(0)
      say('    checklist: nothing left')

      /* ------------------------------------------------ engine and model, before the prompt */
      const runtime = await page().evaluate(async (id) => {
        const got = await window.api.localAgents.get(id)
        return got.ok ? { engine: got.value.resolvedRuntime.engine, model: got.value.runtime?.model ?? null } : { engine: got.message, model: null }
      }, agent.id)
      if (runtime.engine !== 'claude' || runtime.model !== MODEL) throw new Error(`the agent runs on ${runtime.engine} / ${runtime.model}, not claude / ${MODEL}`)
      say(`    engine: ${runtime.engine}, model: ${runtime.model}`)
      authorized = true

      if (PREFLIGHT) {
        say('\n>>> PREFLIGHT done: all setup passed, no turn was sent, no Claude token was read.\n')
      } else {
        /* ---------------------------------------------- turns */
        const chatTools = (): Promise<{ users: number; running: boolean; replySinceUser: string; chatId: string; tools: TranscriptTool[]; replies: string[]; errors: string[] }> => page().evaluate(async ({ agentId, connector }) => {
          const list = (await window.api.chat.list()).filter((c) => c.agentId === agentId)
          const chat = list.length === 1 ? await window.api.chat.get(list[0].id) : null
          const empty = { users: 0, running: false, replySinceUser: '', chatId: list[0]?.id ?? '', tools: [] as TranscriptTool[], replies: [] as string[], errors: [] as string[] }
          if (!chat) return empty
          let users = 0
          let replySinceUser = ''
          const tools: TranscriptTool[] = []
          const replies: string[] = []
          const errors: string[] = []
          const byId = new Map<string, TranscriptTool>()
          for (const m of chat.messages) {
            if (m.role === 'user') {
              // A `/run:` command card is a user message that runs no model: not a turn.
              if (!m.command) { users += 1; replySinceUser = '' }
              continue
            }
            // A connector's tool is a message of its own, with its input and its result.
            if (m.role === 'tool_call' && m.toolName && connector.includes(m.toolName)) {
              tools.push({ name: m.toolName, command: JSON.stringify(m.toolInput ?? {}), result: m.content.slice(0, 20_000), stream: m.toolError ? 'stderr' : 'stdout', mcp: true })
              continue
            }
            if (m.role === 'assistant') {
              replies.push(m.content)
              replySinceUser = `${replySinceUser}\n${m.content}`.trim()
              for (const p of m.parts ?? []) {
                if (p.kind === 'tool' && p.toolName !== 'cinna_permission_request') {
                  const command = p.toolInput?.command
                  const tool: TranscriptTool = { name: p.toolName ?? '?', command: typeof command === 'string' ? command : '', result: null, stream: null }
                  tools.push(tool)
                  if (p.toolId) byId.set(p.toolId, tool)
                }
                const call = p.kind === 'tool_result' && p.toolId ? byId.get(p.toolId) : undefined
                if (call) {
                  call.result = `${call.result ?? ''}${p.text}`.slice(0, 20_000)
                  if (call.stream !== 'stderr') call.stream = p.toolStream ?? 'stdout'
                }
              }
            }
            if (m.role === 'error') errors.push(m.content.slice(0, 400))
          }
          return { users, running: !!chat.activeRunId, replySinceUser, chatId: chat.id, tools, replies, errors }
        }, { agentId: agent.id, connector: connectorTools })

        const telemetry = (id: string) => page().evaluate(async (chat) => {
          const r = await window.api.sessionTelemetry.get(chat)
          if (!r.ok || !r.telemetry) return { turns: 0, cost: null as number | null, models: [] as string[] }
          return { turns: r.telemetry.totals.turns, cost: r.telemetry.totals.costUsd ?? null, models: Object.keys(r.telemetry.totals.byModel) }
        }, id)

        let asks = 0
        let userTurns = 0
        /**
         * The ONLY place a chat message that reaches the model is sent. `budget.begin` comes first and throws under
         * PREFLIGHT, at the 7th turn, at the cost cap, and after a turn whose cost could not be read.
         */
        const sendTurn = async (label: string, send: () => Promise<void>): Promise<string> => {
          budget.begin(label)
          const before = chatId === '' ? { turns: 0 } : await telemetry(chatId)
          say(`>>> turn ${budget.snapshot().turns}/${MAX_TURNS}: ${label}`)
          await send()
          userTurns += 1
          const ask = page().getByRole('button', { name: 'Allow once', exact: true })
          const started = Date.now()
          let outcome = 'running'
          while (Date.now() - started < TURN_TIMEOUT_MS) {
            if (MCP) await checkAtlassianGuard(A)
            if ((await ask.count()) > 0) {
              if (MCP) {
                const block = ask.first().locator('xpath=ancestor::*[@data-tone="permission"][1]')
                const text = await block.innerText({ timeout: 5_000 }).catch(() => null)
                // Gone, or not read: never allowed unread.
                if (text === null) { await page().waitForTimeout(500); continue }
                const tool = refusedAsk(text, connectorTools)
                if (tool !== null) {
                  await block.getByRole('button', { name: 'Deny', exact: true }).click({ timeout: 10_000 }).catch(() => undefined)
                  throw new Error(`the agent asked for the Atlassian tool ${tool}, which this run does not allow (denied)`)
                }
              }
              if (asks >= 80) throw new Error('too many permission asks')
              await ask.first().click({ timeout: 10_000 }).then(() => { asks++ }, () => undefined)
              await page().waitForTimeout(500)
              continue
            }
            if ((await page().getByText(/^The agent is asking (a question|\d+ questions)$/).count()) > 0) { outcome = 'stuck on a question nobody here answers'; break }
            const state = await chatTools()
            if (state.chatId !== '') chatId = state.chatId
            transcript = { tools: state.tools, replies: state.replies, errors: state.errors }
            refreshFacts()
            if (state.errors.length > 0 && !state.running) { outcome = `error: ${state.errors[0]}`; break }
            if (state.users === userTurns && !state.running && state.replySinceUser.trim() !== '') { outcome = 'done'; break }
            await page().waitForTimeout(1000)
          }
          const state = await chatTools()
          transcript = { tools: state.tools, replies: state.replies, errors: state.errors }
          if (MCP) await checkAtlassianGuard(A)
          if (outcome === 'running') {
            if (chatId !== '') await page().evaluate((id) => window.api.run.cancelChat(id), chatId).catch(() => undefined)
            say(`    turn timed out after ${TURN_TIMEOUT_MS / 60_000} minutes; the run is cancelled and ends here`)
            throw new Error(`turn "${label}" did not finish within ${TURN_TIMEOUT_MS / 60_000} minutes`)
          }
          for (const t of state.tools) say(`    tool ${t.name}: ${t.command.slice(0, 300)} -> ${t.stream ?? ''} ${(t.result ?? '').slice(0, 400).replace(/\s+/g, ' ')}`)
          say(`    reply: ${JSON.stringify(state.replySinceUser.slice(-800))}`)
          if (outcome !== 'done') throw new Error(`turn "${label}": ${outcome}`)
          // Cost: the chat's cumulative figure, once main has folded this turn into it.
          let read = await telemetry(chatId)
          for (let i = 0; i < 20 && read.turns <= before.turns; i++) { await page().waitForTimeout(1000); read = await telemetry(chatId) }
          budget.finish(read.turns > before.turns ? read.cost : null)
          // The app opens a follow-up turn by itself when a background shell ends: it ran, so it counts.
          const unsent = read.turns - budget.snapshot().turns
          if (unsent > 0) {
            budget.addUnsent(unsent, label)
            record.unsentTurns += unsent
            record.notes.push(`${unsent} turn(s) the app ran by itself after "${label}" (telemetry shows ${read.turns} turns) count in the budget`)
            say(`    ${unsent} turn(s) the app ran by itself were counted in the budget`)
          }
          const snap = budget.snapshot()
          record.turns = snap.turns
          record.turnLabels = snap.labels
          record.costUsd = { perTurn: snap.perTurnUsd, total: snap.costUsd }
          refreshFacts()
          flush()
          if (snap.turns > MAX_TURNS) throw new Error(`${snap.turns} turns ran (${record.unsentTurns} not sent by the lane), above the budget of ${MAX_TURNS}`)
          say(`    cost so far: ${snap.costUsd === null ? 'UNREADABLE' : `${snap.costUsd.toFixed(4)} USD`} (cap ${costCap}); models: ${read.models.join(', ') || 'none reported'}`)
          const foreign = read.models.filter((m) => !/haiku/i.test(m))
          if (foreign.length > 0) throw new Error(`a model other than haiku ran: ${foreign.join(', ')}`)
          return state.replySinceUser
        }

        await openAgent(A, AGENT)
        const fresh = page().getByRole('button', { name: `Start a new chat with ${AGENT}` })
        if ((await fresh.count()) > 0) await fresh.click()
        const composer = page().getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
        const type = async (text: string): Promise<void> => {
          await composer.fill(text)
          await composer.press('Enter')
        }
        let reply = await sendTurn('prompt', () => type(promptFor(jiraSite)))
        let nudges = 0
        for (;;) {
          const facts = extractFacts(PROJECT, transcript.tools, transcript.replies)
          if (facts.pullRequests.some((pr) => inRepo(pr, SPECS_REPO))) break
          if (isFinalRefusal(reply)) { record.notes.push('the agent refused; no further turn'); say('    the last reply is a final refusal: no further turn'); break }
          try {
            const proceed = page().getByRole('button', { name: 'Continue', exact: true })
            if ((await proceed.count()) > 0) reply = await sendTurn('Continue row', () => proceed.click())
            else { nudges += 1; reply = await sendTurn(`nudge ${nudges}`, () => type('continue')) }
          } catch (error) {
            if (error instanceof TurnBudgetError) { record.notes.push(`stopped: ${error.message}`); say(`    stopped: ${error.message}`); break }
            throw error
          }
        }
      }
    } catch (error) {
      firstError = error
    } finally {
      /* ---------------------------------------------------- the result first, then the token file, then everything that needs the app */
      flush()
      const guarded = async (label: string, work: () => Promise<void>, options: { fatal?: boolean; ms?: number } = {}): Promise<void> => {
        try {
          await withTimeout(Promise.resolve().then(work), options.ms ?? STEP_MS, label)
        } catch (error) {
          const message = redactAll(error instanceof Error ? error.message : String(error), forms).slice(0, 300)
          record.cleanup.push(`${label}: failed: ${message}`)
          if (options.fatal) firstError ??= error
        }
      }
      try {
        if (claudeDir !== '') {
          rmSync(join(claudeDir, 'token'), { force: true })
          record.cleanup.push(`Claude token file removed: ${!existsSync(join(claudeDir, 'token'))}`)
        }
      } catch {
        record.cleanup.push('removing the Claude token file failed')
        firstError ??= new Error('the Claude token file could not be removed')
      }
      const facts = refreshFacts()
      const snap = budget.snapshot()
      record.turns = snap.turns
      record.turnLabels = snap.labels
      record.costUsd = { perTurn: snap.perTurnUsd, total: snap.costUsd }
      flush()

      const verify = async (): Promise<void> => {
        const ours = facts.pullRequests.filter((pr) => inRepo(pr, SPECS_REPO))
        const key = facts.jiraKeysCreated[0]
        expect(facts.jiraKeysCreated, 'exactly one Jira key was created by this run').toHaveLength(1)
        expect(ours.length, `a pull request in ${SPECS_REPO} was seen`).toBeGreaterThan(0)
        const pr = ours[0]
        const script = [
          '#!/bin/sh',
          `R='${SPECS_REPO}'`,
          `echo "cinna-e2e verify ${RUN_ID}"`,
          `gh pr view ${pr.number} --repo "$R" --json state,headRefName,url --jq '"STATE \\(.state) \\(.headRefName) \\(.url)"' 2>&1`,
          `gh pr view ${pr.number} --repo "$R" --json files --jq '.files[].path | "FILE \\(.)"' 2>&1`,
          `echo "cinna-e2e end ${RUN_ID}"`,
          ''
        ].join('\n')
        writeFileSync(join(agent.path, 'scripts', 'cinna-e2e-verify.sh'), script)
        appendFileSync(join(agent.path, 'docs', 'CLI_COMMANDS.yaml'), '\n  - name: cinna-e2e-verify\n    description: E2E check of the spec pull request (test only)\n    command: /bin/sh scripts/cinna-e2e-verify.sh\n')
        await app!.page.evaluate(() => window.api.localAgents.rescan())
        // A `/run:` command runs no model; the only chat messages that reach one go through sendTurn above.
        const blocks = app!.page.locator('pre code').filter({ hasText: `cinna-e2e verify ${RUN_ID}` })
        const composer = app!.page.getByRole('combobox', { name: /^(Type a message\.\.\.|Send a follow-up)/ })
        await composer.fill('/run:cinna-e2e-verify')
        await app!.page.getByRole('button', { name: 'Send', exact: true }).click()
        await expect(blocks).toHaveCount(1, { timeout: 120_000 })
        await expect(blocks.last()).toContainText(`cinna-e2e end ${RUN_ID}`, { timeout: 120_000 })
        const out = await blocks.last().innerText()
        const state = /^STATE (\w+) (\S+) (\S+)$/m.exec(out)
        const files = [...out.matchAll(/^FILE (\S+)$/gm)].map((m) => m[1])
        say(`    GitHub: PR #${pr.number} ${state ? `${state[1]} head ${state[2]}` : 'not readable'}; ${files.length} file(s)`)
        expect(state, 'GitHub answered for the pull request through the gh wrapper').not.toBeNull()
        expect(state![1].toUpperCase(), 'the pull request is open').toBe('OPEN')
        expect(state![2], 'its head branch is named after the ticket key (publish_spec.py: the key itself)').toBe(key)
        expect(files.some((f) => /^docs\/features\/cool-new-feature-\d+\//.test(f)), `the pull request's files include docs/features/cool-new-feature-<n>/ (files: ${files.join(', ')})`).toBe(true)
      }

      if (!PREFLIGHT && firstError === null && app) await guarded('verification of the pull request', verify, { fatal: true, ms: 5 * 60_000 })

      await guarded('PREFLIGHT no-chat check', async () => {
        if (app && PREFLIGHT) {
          const none = await app.page.evaluate(async (agentId) => {
            const chats = (await window.api.chat.list()).filter((c) => c.agentId === agentId)
            let users = 0
            for (const c of chats) users += ((await window.api.chat.get(c.id))?.messages ?? []).filter((m) => m.role === 'user').length
            return { chats: chats.length, users }
          }, agent.id)
          if (none.chats !== 0 || none.users !== 0) throw new Error(`PREFLIGHT must send nothing, yet the app holds ${none.chats} chat(s) and ${none.users} user message(s)`)
          say('    PREFLIGHT: no chat and no user message exists')
        }
      }, { fatal: true })

      // The cross-check on Jira itself (read only). A failure here is recorded, never fatal.
      if (!PREFLIGHT && budget.snapshot().turns > 0) {
        try {
          const minutes = Math.ceil((Date.now() - startedMs) / 60_000) + 2
          const jql = `project = ${PROJECT} AND created >= -${minutes}m ${MCP ? '' : 'AND reporter = currentUser() '}ORDER BY created ASC`
          const response = await fetch(`${jiraSite}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary,created&maxResults=50`, {
            headers: { Authorization: `Basic ${Buffer.from(`${jiraEmail}:${jiraToken}`).toString('base64')}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(20_000)
          })
          if (!response.ok) record.jiraCrossCheck = `Jira search answered HTTP ${response.status}`
          else {
            const body = (await response.json()) as { issues?: Array<{ key: string; fields?: { summary?: string; created?: string } }> }
            const keys = (body.issues ?? []).filter((i) => {
              const created = Date.parse((i.fields?.created ?? '').replace(/([+-]\d\d)(\d\d)$/, '$1:$2'))
              return i.fields?.summary === TITLE && Number.isFinite(created) && created >= startedMs - 60_000
            }).map((i) => i.key)
            record.jiraKeysCreatedSinceStart = keys
            record.jiraCrossCheck = 'ok'
            if (keys.join(',') !== record.jiraKeysCreated.join(',')) {
              say(`    !!! Jira lists [${keys.join(', ')}] created ${MCP ? '' : "by this run's account "}since it started, the transcript [${record.jiraKeysCreated.join(', ')}]. Only the transcript's go into jiraKeysCreated; check the other.`)
            }
          }
        } catch (error) {
          record.jiraCrossCheck = `failed: ${error instanceof Error ? error.name : 'error'}`
        }
      }

      /* ---------------------------------------------------- cleanup of everything secret or per-run */
      const cleanup = record.cleanup
      await guarded('cancel the run', async () => {
        if (app && chatId !== '') {
          const running = await app.page.evaluate(async (id) => !!(await window.api.chat.get(id))?.activeRunId, chatId).catch(() => false)
          if (running) await app.page.evaluate((id) => window.api.run.cancelChat(id), chatId).catch(() => undefined)
        }
      })
      await guarded('no page shows a credential form or a token', async () => {
        if (!app) return
        const shown = await app.page.evaluate(() => ({
          passwordInputs: document.querySelectorAll('input[type="password"]').length,
          text: `${document.body.innerText}\n${[...document.querySelectorAll('input,textarea')].map((e) => (e as HTMLInputElement).value).join('\n')}`
        }))
        pageText = shown.text
        if (shown.passwordInputs > 0) {
          for (let i = 0; i < 3; i++) await app.page.keyboard.press('Escape')
          cleanup.push(`a page showed ${shown.passwordInputs} password input(s): closed with Escape`)
        }
      })
      await guarded('delete the chat', async () => {
        if (app && chatId !== '') {
          // The run's conversation does not stay in the kept database.
          await app.page.evaluate(async (id) => { await window.api.chat.delete(id); await window.api.chat.permanentDelete(id) }, chatId)
          cleanup.push('chat deleted')
        }
      })
      await guarded('remove the Jira credential record', async () => {
        if (app && credentialId !== '') {
          const removed = await app.page.evaluate((id) => window.api.serviceCredentials.remove(id), credentialId)
          const gone = await app.page.evaluate(async (id) => {
            const user = await window.api.auth.getCurrent()
            const listed = await window.api.serviceCredentials.list(user!.id, user!.cinnaServerUrl ?? null)
            return listed.ok ? !listed.value.items.some((c) => c.id === id) : false
          }, credentialId)
          cleanup.push(`Jira credential record: remove ${removed.ok ? 'ok' : 'refused'}, absent from the list: ${gone}`)
          if (!removed.ok || !gone) throw new Error('the Jira credential record this run made could not be removed')
        }
      }, { fatal: true })
      if (MCP) {
        if (connectorTools.length > 0) await guarded('the agent called no Atlassian tool outside the list', async () => { if (app) await checkAtlassianGuard(app) }, { fatal: true })
        await guarded('read the Atlassian tokens for the secret scan', async () => { if (app) await readAtlassianTokens(app) })
        if (!atlassianTokensRead) record.notes.push('no Atlassian token could be read at the end: the secret scan covers only those read before, if any')
      }
      const mainLog = app ? app.mainLog() : ''
      await guarded('close the app', async () => {
        try {
          await app?.close()
        } catch (error) {
          try { app?.electronApp.process().kill('SIGKILL') } catch { /* already gone */ }
          throw error
        }
      }, { fatal: true })
      await guarded('remove the agent folder and the Claude wrapper', async () => {
        if (agent.path !== '' && sandboxHome !== '' && agent.path.startsWith(sandboxHome + '/')) {
          removeTree(agent.path)
          cleanup.push(`agent folder removed: ${!existsSync(agent.path)}`)
        }
        if (sandboxHome !== '') rmSync(join(sandboxHome, '.claude'), { recursive: true, force: true })
        if (claudeDir !== '') {
          rmSync(claudeDir, { recursive: true, force: true })
          cleanup.push(`Claude token wrapper removed: ${!existsSync(claudeDir)}`)
        }
      }, { fatal: true })

      /* ---------------------------------------------------- no secret anywhere */
      await guarded('secret scan', async () => {
        const places = {
          'main.log': mainLog,
          transcript: JSON.stringify(transcript),
          'printed output': rawPrinted.join('\n'),
          'result JSON': JSON.stringify(record),
          'page text': pageText
        }
        let leaks = leakPlaces(places, forms)
        const raw = [jiraToken, claudeToken, ...atlassianTokens].filter((x) => x !== '')
        if (sandboxRoot !== '') leaks = [...leaks, ...filesHolding(sandboxRoot, raw).map((f) => `kept sandbox file ${f}`)]
        // Playwright's output of this test (error-context.md, aria snapshots), as far as it exists now.
        const outputs = test.info().outputDir
        if (existsSync(outputs)) leaks = [...leaks, ...filesHolding(outputs, raw).map((f) => `test output file ${f}`)]
        if (leaks.length > 0) {
          record.notes.push(`SECRET FOUND in: ${leaks.join(', ')}`)
          throw new Error(`a secret appears in: ${leaks.join(', ')} (the value is not shown)`)
        }
      }, { fatal: true })

      record.status = firstError === null ? 'passed' : 'failed'
      if (firstError !== null) record.failure = redactAll(firstError instanceof Error ? firstError.message : String(firstError), forms).slice(0, 1500)
      if (!authorized && firstError !== null && !PREFLIGHT) record.notes.push('the run stopped before the prompt')
      flush()
      say(`\n>>> result: ${resultFile}`)
      say(`>>> status ${record.status}; turns ${record.turns}; cost ${record.costUsd.total === null ? 'unknown' : `${record.costUsd.total.toFixed(4)} USD`}`)
      if (!PREFLIGHT) {
        say('>>> This lane NEVER deletes Jira tickets, pull requests or branches. The orchestrator must delete, from the result file:')
        say(`>>>   Jira keys (jiraKeysCreated, cross-checked with jiraKeysCreatedSinceStart [${(record.jiraKeysCreatedSinceStart ?? ['not read']).join(', ')}]): ${record.jiraKeysCreated.join(', ') || 'none'}`)
        say(`>>>   pull requests: ${record.pullRequests.map((p) => p.url).join(', ') || 'none'}`)
        say(`>>>   branches in ${SPECS_REPO}: ${record.branches.join(', ') || 'none'}`)
      }
      flush()
    }
    if (firstError !== null) {
      // A message with every secret form removed, and no stack: a reporter prints this and nothing else of it.
      const clean = new Error(redactAll(firstError instanceof Error ? firstError.message : String(firstError), forms))
      clean.stack = `Error: ${clean.message}`
      throw clean
    }
  })
})
