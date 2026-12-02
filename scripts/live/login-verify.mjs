#!/usr/bin/env node
/**
 * **BILLED, manual: the runtime login verify and the rejected-login mark**,
 * driven on the BUILT app (`out/`) with a THROWAWAY userData. Every lane sends a
 * handful of real engine requests; the budgets below are hard maximums the
 * script enforces (it refuses to send a prompt past them). Never CI, never an
 * agent. The scripted (free) form of the connect's verify is
 * `e2e/specs/connect-ai-sources.spec.ts` ("a saved Claude login the server refuses").
 *
 *   make live-login-verify LANE=b1|b2|b3|b4|b5[,…] [B5=claude|codex] [B2_FROM=turn] [KEEP=1] CONFIRM=1
 *   make live-login-verify LANE=<lanes> PREFLIGHT=1     # no engine prompt, no CONFIRM needed
 *
 * Keys come only from the process environment (`set -a; . <orchestrator .env>; set +a`):
 * ANTHROPIC_API_KEY (B5 Claude), OPENAI_API_KEY (B5 Codex). They are stripped from
 * the app's environment (so no CLI can pick one up by accident), never printed,
 * and every value is replaced with <redacted> in what is saved.
 *
 * Lanes (prompt budget = the most engine prompts the lane may send):
 *
 *   B1  Claude, the REAL login, ≤3 prompts (expects 2). Real HOME (the login lives
 *       in its Keychain), userData in a throwaway `~/.cinna-live-login-*` folder
 *       (deleted after, with Claude's `~/.claude/projects` entries for it; the real
 *       agents homes must be unchanged). The Claude Path is a wrapper that refuses
 *       `auth login|logout` and `setup-token`, and a watcher cancels the connect
 *       the moment it reaches signing-in — either fails the lane: an in-app login
 *       on the real HOME would replace the user's own. Claude card → verify
 *       `verified` (1) → Claude is the default → one "Reply with OK." on Haiku (1).
 *
 *   B2  Claude, a DEAD login, ≤5 prompts (expects 2, both refused). Sandbox HOME
 *       holding a fabricated `~/.claude/.credentials.json` (`claude auth status`
 *       reads it as a claude.ai login), the same refusing wrapper (no browser can
 *       open). Claude card → verify `rejected` (1) → the sign-in fails (wrapper)
 *       → Log in on every surface, for two Claude agents (D4) → an OpenAI
 *       credential added and the Claude Path changed (G1) → still Log in →
 *       relaunch (D2) → still Log in, `engine-login-marks.json` has `claude` →
 *       the credential file rewritten "outside the app" → a forced re-read ends
 *       the mark → one turn, refused (1) → Log in back with the Claude sentence.
 *       B2_FROM=turn skips the connect and marks the login with a refused turn
 *       instead (use it if the connect step fails as described in the report).
 *
 *   B3  Codex, the ChatGPT login, ≤3 prompts (expects 2). Sandbox HOME holding a
 *       COPY (0600) of `~/.codex/auth.json`; the original is only read. Refused
 *       unless its access token is valid for 2+ more days and it was refreshed
 *       within 6 days (so the copy never refreshes and spends the original's
 *       refresh token). Codex Path = a wrapper refusing `login` (but `login
 *       status`) and `logout`; same signing-in watcher. ChatGPT card → `verified`
 *       (1) → Codex default → one "Reply with OK." on the cheapest model (1).
 *       The copy is deleted at the end ALWAYS (KEEP=1 too, failure too).
 *
 *   B4  Codex, a DEAD login, ≤5 prompts (expects 2). `LANE=b3,b4` reuses B3's
 *       sandbox and chat: the copy's tokens are replaced by JWT-shaped garbage
 *       (claims kept, signature and refresh token garbage, `last_refresh` = now),
 *       relaunch, send in B3's chat (1) → the Codex login sentence and the same
 *       remembered session id (G6; the log says whether session/load or the
 *       prompt refused; codex-cli 0.167.0 fails session/new with a bare
 *       Internal error and drops the login, so the sentence comes from a fresh
 *       `codex login status` and no mark is set) → a new chat (1, refused before the engine if the mark
 *       already stands) → Log in on the surfaces. Standalone `LANE=b4` tampers a
 *       fresh copy and records the session/load check as skipped.
 *
 *   B5  API keys, ≤2 paid prompts per engine (B5=claude|codex, default both).
 *       Claude: sandbox HOME, API Token mode on ANTHROPIC_API_KEY (checked free
 *       with providers.test first), connect over IPC (never the card) → the
 *       verify is skipped (`api-token-mode`, no prompt) → one Haiku turn answered
 *       (1) → the credential switched to an invalid key → one turn (1) →
 *       "Claude refused the API token. …" and no Log in.
 *       Codex: sandbox HOME, `codex login --with-api-key` (key on stdin) with an
 *       INVALID key → connect over IPC → verify skipped (`not-a-subscription-login`)
 *       → one turn (1) → "Codex refused the API key. …" and no Log in → the real
 *       OPENAI_API_KEY logged in the same way → relaunch → one turn answered (1).
 *
 * Every step prints `>>> step …`; every check is a verdict in verdicts.json with
 * `promptsSent` (best estimate: a turn refused by Cinna's own plan before any
 * spawn is not counted) and `promptsReserved` (every attempt, the conservative
 * number the budget is enforced on). A lane stops before its next prompt as
 * soon as any check has failed, and a failed lane stops the run.
 *
 * Results: scripts/live/results/<ISO>-login-<lanes>/ (gitignored): verdicts.json,
 * transcript.log, main-process.log, chat dumps, screenshots, wrapper call logs
 * (argv only). Nothing of HOME is ever copied there. Sandbox roots are removed
 * after a fully passing run unless KEEP=1.
 *
 * THE KEYCHAIN (macOS). A sandbox HOME has no login keychain, and `security`
 * finds the user's keychains through HOME. The real `claude` CLI saves its
 * login with `security -i` / `add-generic-password` (by name, on PATH) during
 * a turn, and a write with no default keychain raises the system dialog
 * "Keychain Not Found … [Reset To Defaults]" — which, accepted, would replace
 * the user's default keychain. So in every sandbox-HOME lane a `security` shim
 * stands first on the PATH of the app and of each wrapped CLI: it answers
 * "not found" (44) to a read and fails a write, runs nothing, and logs only
 * the subcommand. Codex is pinned to its file store. The run reads
 * `security list-keychains` and `security default-keychain` before and after
 * (read-only, under the real HOME) and fails if either changed. This script
 * never creates, deletes, selects or lists-into a keychain.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { RUNTIME_PINS } from '../../src/shared/runtimePins.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const USAGE = 'usage: make live-login-verify LANE=b1|b2|b3|b4|b5[,…] [B5=claude|codex] [B2_FROM=turn] [KEEP=1] [PREFLIGHT=1] CONFIRM=1'

const LANES = (process.env.LANE ?? process.argv[2] ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean)
const KNOWN = ['b1', 'b2', 'b3', 'b4', 'b5']
if (LANES.length === 0 || LANES.some((l) => !KNOWN.includes(l)) || new Set(LANES).size !== LANES.length) {
  console.error(USAGE)
  process.exit(2)
}
if (LANES.includes('b4') && LANES.includes('b3') && LANES.indexOf('b4') < LANES.indexOf('b3')) {
  console.error('b4 reuses b3: list it after b3 (LANE=b3,b4)')
  process.exit(2)
}
const PREFLIGHT = process.env.PREFLIGHT === '1'
const KEEP = process.env.KEEP === '1'
const B5_ENGINES = (() => {
  const raw = (process.env.B5 ?? '').toLowerCase()
  if (raw === '') return ['claude', 'codex']
  if (raw === 'claude' || raw === 'codex') return [raw]
  console.error(`B5 must be claude or codex, not "${process.env.B5}"`)
  process.exit(2)
})()
const B2_FROM_TURN = (process.env.B2_FROM ?? '').toLowerCase() === 'turn'

/** Hard maximums per lane: the script never sends past them. */
const BUDGET = { b1: 3, b2: 5, b3: 3, b4: 5, b5: 2 * B5_ENGINES.length }

const ANTHROPIC_API_KEY = (process.env.ANTHROPIC_API_KEY ?? '').trim()
const OPENAI_API_KEY = (process.env.OPENAI_API_KEY ?? '').trim()

async function confirmed() {
  const total = LANES.reduce((sum, lane) => sum + BUDGET[lane], 0)
  console.error(`COST WARNING: lanes ${LANES.join(', ')} send at most ${total} real engine prompts (${LANES.map((l) => `${l}≤${BUDGET[l]}`).join(', ')}).` +
    (LANES.includes('b1') ? ' B1 runs on your REAL Claude login (real HOME).' : '') +
    (LANES.includes('b3') || LANES.includes('b4') ? ' B3/B4 run on a COPY of your ~/.codex/auth.json.' : '') +
    (LANES.includes('b5') ? ' B5 bills ANTHROPIC_API_KEY / OPENAI_API_KEY.' : ''))
  if (process.env.CONFIRM === '1') return true
  if (!process.stdin.isTTY) return false
  const ask = createInterface({ input: process.stdin, output: process.stderr })
  try { return /^y(es)?$/i.test((await ask.question('Continue? [y/N] ')).trim()) } finally { ask.close() }
}
if (!PREFLIGHT && !(await confirmed())) {
  console.error('Refused: not confirmed. Re-run with CONFIRM=1 (or answer y in a terminal), or PREFLIGHT=1 for the no-prompt check. Nothing was launched.')
  process.exit(2)
}

// Loaded only once the run is confirmed: a refusal must not even start Electron's resolver.
const { _electron: electron } = await import('@playwright/test')
const { default: electronPath } = await import('electron')

/* ------------------------------------------------------------------ strings */

/** `describeEngineSkip('claude_not_logged_in')` (src/shared/runtimeMessages.ts). */
const CLAUDE_NOT_LOGGED_IN = "This agent runs on Claude, and Claude Code is not logged in. Choose Log in above the message box or on the agent's Settings tab."
/** codexLauncher.ts */
const CODEX_NOT_LOGGED_IN = "Codex is not logged in. Choose Log in above the message box or on the agent's Settings tab."
const CODEX_API_KEY_REFUSED = 'Codex refused the API key. Check the key Codex is signed in with.'
/** acpLaunchers.ts */
const CLAUDE_API_TOKEN_REFUSED = 'Claude refused the API token. Check the token chosen in Settings → Local Agents.'
const VERIFY_PROMPT = 'Reply with OK.'
/** Verify reasons that mean the prompt was sent (loginVerify.ts). */
const PROMPTING_REASONS = new Set(['prompt-answered', 'prompt-refused', 'prompt-failed', 'prompt-no-stop-reason'])
const CARD = { claude: 'Claude', codex: 'ChatGPT' }
const AGENT_A = 'Ledger Alpha'
const AGENT_B = 'Ledger Beta'
const TURN_TIMEOUT_MS = 4 * 60_000

/* ------------------------------------------------------------- run record */

const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const RESULTS = join(HERE, 'results', `${STAMP}-login-${LANES.join('-')}${PREFLIGHT ? '-preflight' : ''}`)
const started = Date.now()
const transcript = []
const verdicts = []
const mainLog = []
/** Every secret value this run holds; replaced in everything saved or printed. */
const secrets = new Set()
const addSecret = (value) => { if (typeof value === 'string' && value.length >= 8) secrets.add(value) }
addSecret(ANTHROPIC_API_KEY)
addSecret(OPENAI_API_KEY)
function redact(text) {
  let out = String(text)
  for (const secret of secrets) out = out.split(secret).join('<redacted>')
  return out
}
const say = (line) => { const s = redact(`[${String(Date.now() - started).padStart(7)}ms] ${line}`); transcript.push(s); console.log(s) }
const step = (lane, what) => say(`>>> step ${lane.toUpperCase()}: ${what}`)
let currentLane = ''
const verdict = (what, ok, detail = '') => {
  const v = { lane: currentLane, what, ok, detail: redact(detail) }
  verdicts.push(v)
  say(`   ${ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL'}  ${what}${detail ? ` — ${v.detail}` : ''}`)
  return ok
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const prompts = { sent: 0, reserved: 0, byLane: {}, sends: [] }
const laneUsed = (lane) => (prompts.byLane[lane] ??= { sent: 0, reserved: 0 })

class Abort extends Error {}
/** Before any prompt: stop if anything failed so far, or if the prompt would pass the lane's budget. */
function gate(lane, what, n = 1) {
  const failed = verdicts.filter((v) => v.ok === false)
  if (failed.length) throw new Abort(`stopping before "${what}": ${failed.length} check(s) failed (first: ${failed[0].what})`)
  if (PREFLIGHT) throw new Error(`PREFLIGHT reached a prompt ("${what}") — a harness bug`)
  const used = laneUsed(lane)
  if (used.reserved + n > BUDGET[lane]) {
    verdict(`${lane}: the budget allows "${what}"`, false, `${used.reserved} of ${BUDGET[lane]} already reserved`)
    throw new Abort('budget')
  }
  used.reserved += n
  prompts.reserved += n
}
function countSent(lane, n, label) {
  laneUsed(lane).sent += n
  prompts.sent += n
  prompts.sends.push({ lane, label, counted: n })
}

/* ------------------------------------------------------------- binaries */

function firstExisting(paths) {
  for (const p of paths) if (p && existsSync(p)) return p
  return null
}
const APP_SUPPORT_RUNTIMES = join(homedir(), 'Library', 'Application Support', 'cinna-desktop', 'runtimes')
const RUNTIME_CACHE = process.env.CINNA_RUNTIME_CACHE ?? join(homedir(), '.cache', 'cinna-runtimes')
/** The pinned copy first (what an installed app runs), then the developer's own. */
const realClaude = () => firstExisting([
  (process.env.CINNA_E2E_CLAUDE_PATH ?? '').trim(),
  join(APP_SUPPORT_RUNTIMES, `claude-${RUNTIME_PINS.claude.cli}`, 'claude'),
  join(RUNTIME_CACHE, `claude-${RUNTIME_PINS.claude.cli}`, 'claude'),
  join(homedir(), '.local', 'bin', 'claude')
])
const realCodex = () => firstExisting([
  (process.env.CINNA_E2E_CODEX_PATH ?? '').trim(),
  join(APP_SUPPORT_RUNTIMES, `codex-${RUNTIME_PINS.codex.cli}`, 'codex'),
  join(RUNTIME_CACHE, `codex-${RUNTIME_PINS.codex.cli}`, 'codex')
])

/**
 * A Claude Path that can never sign anyone in or out: `auth login|logout` and
 * `setup-token` exit 1 (and are written to `refused.log`); everything else
 * execs the real binary. Every call's argv (never the environment) goes to
 * `calls.log`.
 */
function writeClaudeWrapper(dir, binary, { name = 'claude', shimDir = null } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, name)
  writeFileSync(path, [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'calls.log'))}`,
    'case "$1:$2" in',
    '  auth:login*|auth:logout*|setup-token:*|login:*|logout:*)',
    `    printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'refused.log'))}`,
    '    echo "login-verify harness: refusing \\"claude $1 $2\\" (no sign-in from this run)" >&2',
    '    exit 1;;',
    'esac',
    ...shimPathLines(shimDir),
    `exec ${JSON.stringify(binary)} "$@"`,
    ''
  ].join('\n'))
  chmodSync(path, 0o755)
  return { path, calls: join(dir, 'calls.log'), refused: join(dir, 'refused.log') }
}

/** The lines that put the `security` shim first on a wrapped CLI's PATH (sandbox-HOME lanes). */
const shimPathLines = (shimDir) => (shimDir ? [`PATH=${JSON.stringify(shimDir)}:"$PATH"`, 'export PATH'] : [])

/**
 * A `security` that touches no keychain: a read (`find-*`) or a delete answers
 * "not found" (exit 44, as the real tool words it), anything else — `-i`,
 * `add-generic-password`, and every keychain-list command — fails with 1.
 * Only the subcommand is logged: a write's arguments and stdin hold the secret.
 */
function writeSecurityShim(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const calls = join(dir, 'security-calls.log')
  const path = join(dir, 'security')
  writeFileSync(path, [
    '#!/bin/sh',
    `printf '%s\\n' "$1" >> ${JSON.stringify(calls)}`,
    'case "$1" in',
    '  find-*|delete-*)',
    '    echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2',
    '    exit 44;;',
    'esac',
    'echo "login-verify harness: no keychain in a sandbox HOME" >&2',
    'exit 1',
    ''
  ].join('\n'))
  chmodSync(path, 0o755)
  return { dir, path, calls }
}

/** The Codex twin: `login` (but `login status`) and `logout` refused. */
function writeCodexWrapper(dir, binary, { shimDir = null } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'codex')
  writeFileSync(path, [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'calls.log'))}`,
    'if [ "$1" = "logout" ] || { [ "$1" = "login" ] && [ "$2" != "status" ]; }; then',
    `  printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'refused.log'))}`,
    '  echo "login-verify harness: refusing \\"codex $*\\" (no sign-in from this run)" >&2',
    '  exit 1',
    'fi',
    ...shimPathLines(shimDir),
    `exec ${JSON.stringify(binary)} "$@"`,
    ''
  ].join('\n'))
  chmodSync(path, 0o755)
  return { path, calls: join(dir, 'calls.log'), refused: join(dir, 'refused.log') }
}
const readLines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])

/* ------------------------------------------------------------- sandboxes */

const roots = []
/** Files holding real tokens: removed on every exit path. */
const realTokenFiles = new Set()
function removeRealTokenFiles() {
  for (const file of realTokenFiles) {
    try { rmSync(file, { force: true }) } catch { /* best effort, reported below */ }
    if (!existsSync(file)) realTokenFiles.delete(file)
  }
}
process.on('exit', removeRealTokenFiles)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { removeRealTokenFiles(); process.exit(130) })

/** A throwaway HOME (rc files exporting this PATH) and userData, as e2e/fixtures/app.ts makes them. */
function makeSandbox(name) {
  const root = mkdtempSync(join(tmpdir(), `cinna-live-login-${name}-`))
  const home = join(root, 'home')
  const userData = join(root, 'userData')
  mkdirSync(home, { recursive: true })
  mkdirSync(userData, { recursive: true })
  const exportPath = `export PATH=${JSON.stringify(process.env.PATH ?? '')}\n`
  for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) writeFileSync(join(home, rc), exportPath)
  const shim = writeSecurityShim(join(root, 'no-keychain'))
  // Codex keeps its login in auth.json by default; pinned, so no keyring is ever tried here.
  mkdirSync(join(home, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.codex', 'config.toml'), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n')
  const sandbox = { root, home, userData, appHome: home, realHome: false, shim, shimDir: shim.dir }
  roots.push(sandbox)
  return sandbox
}

/** B1: the REAL HOME; userData and every folder the app makes in a throwaway folder under it (realLogin.ts's pattern). */
function makeRealHomeSandbox() {
  const appHome = homedir()
  const root = mkdtempSync(join(appHome, '.cinna-live-login-'))
  const userData = join(root, 'Library', 'Application Support', 'Cinna')
  mkdirSync(userData, { recursive: true })
  const sandbox = { root, home: root, userData, appHome, realHome: true }
  roots.push(sandbox)
  return sandbox
}

function realAgentsHomeFingerprint() {
  const mtime = (path) => (existsSync(path) ? statSync(path).mtimeMs : null)
  const out = {}
  for (const [key, base] of [['home', join(homedir(), 'CinnaAgents')], ['documents', join(homedir(), 'Documents', 'CinnaAgents')]]) {
    out[key] = mtime(base)
    out[`${key}Local`] = mtime(join(base, 'Local'))
    out[`${key}Cloud`] = mtime(join(base, 'Cloud'))
  }
  return out
}

/** Claude Code's `~/.claude/projects/<cwd>` entries for folders inside `root` (real HOME only). */
function removeClaudeProjectsFor(root) {
  const prefix = root.replace(/[^a-zA-Z0-9]/g, '-')
  const projects = join(homedir(), '.claude', 'projects')
  const removed = []
  for (const name of existsSync(projects) ? readdirSync(projects) : []) {
    if (name === prefix || name.startsWith(`${prefix}-`)) {
      rmSync(join(projects, name), { recursive: true, force: true })
      removed.push(name)
    }
  }
  return removed
}

/* ------------------------------------------------------------- Claude credentials (B2) */

/** The fabricated subscription login `claude auth status` reads as claude.ai (never a real token). */
function writeFabricatedClaudeLogin(home, fill = 'x') {
  const dir = join(home, '.claude')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, '.credentials.json')
  writeFileSync(file, JSON.stringify({
    claudeAiOauth: {
      accessToken: `sk-ant-oat01-${fill.repeat(80)}`,
      refreshToken: `sk-ant-ort01-${'y'.repeat(80)}`,
      expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max'
    }
  }), { mode: 0o600 })
  chmodSync(file, 0o600)
  return file
}

/* ------------------------------------------------------------- Codex credentials (B3/B4) */

const REAL_CODEX_AUTH = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json')
const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16)
const jwtClaims = (token) => { try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')) } catch { return null } }

/** Facts about the real auth.json, values never kept beyond the secrets set. */
function readRealCodexAuth() {
  if (!existsSync(REAL_CODEX_AUTH)) return { problem: `no ${REAL_CODEX_AUTH}` }
  let auth
  try { auth = JSON.parse(readFileSync(REAL_CODEX_AUTH, 'utf8')) } catch { return { problem: 'auth.json is not JSON' } }
  const tokens = auth.tokens ?? {}
  for (const v of [tokens.access_token, tokens.refresh_token, tokens.id_token, auth.OPENAI_API_KEY]) addSecret(v)
  if (auth.auth_mode !== 'chatgpt' && !tokens.refresh_token) return { problem: 'the real Codex login is not a ChatGPT login' }
  const exp = jwtClaims(tokens.access_token)?.exp ?? null
  const lastRefresh = Date.parse(auth.last_refresh ?? '')
  const accessDaysLeft = exp ? (exp * 1000 - Date.now()) / 86_400_000 : null
  const refreshedDaysAgo = Number.isFinite(lastRefresh) ? (Date.now() - lastRefresh) / 86_400_000 : null
  const problem = accessDaysLeft === null || accessDaysLeft < 2
    ? `its access token is valid for ${accessDaysLeft === null ? 'an unknown time' : `${accessDaysLeft.toFixed(1)} days`}; run any Codex command in a terminal to refresh it first`
    : refreshedDaysAgo === null || refreshedDaysAgo > 6
      ? `it was last refreshed ${refreshedDaysAgo === null ? 'at an unknown time' : `${refreshedDaysAgo.toFixed(1)} days ago`}; a copy could refresh and spend the original's refresh token — refresh it in a terminal first`
      : null
  return { problem, accessDaysLeft, refreshedDaysAgo, refreshHash: sha(tokens.refresh_token) }
}

function copyCodexAuth(home) {
  const dir = join(home, '.codex')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'auth.json')
  realTokenFiles.add(file)
  copyFileSync(REAL_CODEX_AUTH, file)
  chmodSync(file, 0o600)
  return file
}

/** Garbage of the same shape: JWTs with their claims and a garbage signature, a garbage refresh token, last_refresh now. */
function tamperCodexAuth(file) {
  const auth = JSON.parse(readFileSync(file, 'utf8'))
  const t = auth.tokens ?? {}
  const fakeJwt = (token, extra) => {
    const [header] = String(token).split('.')
    const claims = { ...(jwtClaims(token) ?? {}), ...extra }
    return `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${randomBytes(256).toString('base64url')}`
  }
  const now = Math.floor(Date.now() / 1000)
  auth.tokens = {
    ...t,
    access_token: fakeJwt(t.access_token, { iat: now, nbf: now, exp: now + 10 * 86_400, jti: randomBytes(16).toString('hex') }),
    id_token: fakeJwt(t.id_token, { iat: now, exp: now + 3600, jti: randomBytes(16).toString('hex') }),
    refresh_token: `${String(t.refresh_token ?? 'rt.').slice(0, 3)}${randomBytes(Math.max(16, String(t.refresh_token ?? '').length)).toString('base64url').slice(0, Math.max(16, String(t.refresh_token ?? '').length - 3))}`
  }
  auth.last_refresh = new Date().toISOString()
  writeFileSync(file, JSON.stringify(auth, null, 2), { mode: 0o600 })
  realTokenFiles.add(file)
}

/** Whether the sandbox copy was refreshed by Codex (which would have spent the original's refresh token). */
function codexCopyRefreshed(file, original) {
  try {
    const copy = JSON.parse(readFileSync(file, 'utf8'))
    return sha(copy.tokens?.refresh_token) !== original.refreshHash
  } catch { return null }
}

/** `codex login --with-api-key`, key on stdin, under the sandbox HOME, never through the refusing wrapper. */
function codexApiKeyLogin(binary, sandbox, key) {
  const home = sandbox.home
  const env = cleanEnv({ HOME: home, CODEX_HOME: join(home, '.codex') }, sandbox.shimDir)
  mkdirSync(join(home, '.codex'), { recursive: true, mode: 0o700 })
  const run = spawnSync(binary, ['login', '--with-api-key'], { env, input: `${key}\n`, encoding: 'utf8', timeout: 60_000 })
  const status = spawnSync(binary, ['login', 'status'], { env, encoding: 'utf8', timeout: 30_000 })
  return { exit: run.status, out: redact(`${run.stdout ?? ''}${run.stderr ?? ''}`.trim()).slice(0, 300), status: redact(`${status.stdout ?? ''}${status.stderr ?? ''}`.trim()).slice(0, 200) }
}

/* ------------------------------------------------------------- the app */

/**
 * The app's environment: this process's, minus every key, token, secret and the
 * variables that would move a CLI's home away from the sandbox. A Codex or
 * Claude child must find only the login the lane arranged.
 */
function cleanEnv(extra = {}, shimDir = null) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/(API_KEY|TOKEN|SECRET|PASSWORD)/i.test(k)) continue
    if (/^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_|CODEX_)/.test(k) || k === 'CLAUDE_CONFIG_DIR') continue
    env[k] = v
  }
  const out = { ...env, ...extra }
  if (shimDir) out.PATH = `${shimDir}:${out.PATH ?? ''}`
  return out
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')
const mainLogLength = () => mainLog.length
const mainLogSince = (from) => stripAnsi(mainLog.slice(from).join(''))

async function launch(sandbox) {
  const env = cleanEnv({
    HOME: sandbox.appHome,
    CINNA_USER_DATA: sandbox.userData,
    CINNA_BACKGROUND_WINDOW: '1',
    CINNA_DASHBOARD_WARMUP: 'off',
    CINNA_STARTUP_SPLASH: 'fast',
    // Every lane names its CLI through a Settings path: nothing is downloaded.
    CINNA_CLAUDE_DOWNLOAD: 'off',
    CINNA_CODEX_DOWNLOAD: 'off',
    CINNA_ANTIGRAVITY_DOWNLOAD: 'off',
    CINNA_GIT_DOWNLOAD: 'off',
    CINNA_GH_DOWNLOAD: 'off',
    CINNA_UV_PREWARM: 'off'
  }, sandbox.shimDir ?? null)
  if (process.platform === 'darwin' && !sandbox.realHome && !existsSync(join(sandbox.shimDir ?? '', 'security'))) {
    throw new Error('a sandbox HOME without the security shim — refusing to launch (see THE KEYCHAIN above)')
  }
  env.UV_CACHE_DIR ??= join(homedir(), '.cache', 'uv')
  env.XDG_CACHE_HOME ??= join(homedir(), '.cache')
  mainLog.push(`\n===== launch (${new Date().toISOString()}) =====\n`)
  const electronApp = await electron.launch({ executablePath: electronPath, args: [REPO, '--use-mock-keychain'], cwd: REPO, env, timeout: 60_000 })
  electronApp.process().stdout?.on('data', (d) => mainLog.push(String(d)))
  electronApp.process().stderr?.on('data', (d) => mainLog.push(String(d)))
  const isMain = (p) => p.url().endsWith('index.html')
  const page = electronApp.windows().find(isMain) ?? (await electronApp.waitForEvent('window', { predicate: isMain, timeout: 60_000 }))
  await page.waitForLoadState('domcontentloaded')
  page.on('console', (m) => transcript.push(redact(`[renderer:${m.type()}] ${m.text()}`)))
  const app = { electronApp, page, sandbox }
  // First run: Welcome; later: the shell.
  const welcome = page.getByText('Welcome to Cinna', { exact: true })
  const shell = page.getByRole('button', { name: 'Chats', exact: true })
  await welcome.or(shell).first().waitFor({ timeout: 60_000 })
  return app
}

async function close(app) { await app?.electronApp.close().catch(() => {}) }
async function relaunch(app) { await close(app); return launch(app.sandbox) }

async function skipOnboarding(page) {
  const skip = page.getByRole('button', { name: 'Skip for now' })
  const shell = page.getByRole('button', { name: 'Chats', exact: true })
  await skip.or(shell).first().waitFor({ timeout: 60_000 })
  if (await skip.isVisible()) await skip.click()
  await shell.waitFor({ timeout: 60_000 })
}

async function reloadShell(page) {
  await page.reload()
  await page.getByRole('button', { name: 'Chats', exact: true }).waitFor({ timeout: 60_000 })
}

async function shot(page, name) { await page.screenshot({ path: join(RESULTS, `${name}.png`), animations: 'disabled' }).catch(() => {}) }

/** Poll `fn` until it answers truthy or `ms` pass; answers the last value. */
async function pollUntil(fn, ms = 15_000, every = 300) {
  const until = Date.now() + ms
  let last
  for (;;) {
    last = await fn().catch(() => undefined)
    if (last || Date.now() > until) return last
    await sleep(every)
  }
}

/* ------------------------------------------------------------- log readers */

function parseFields(body) {
  return Object.fromEntries([...body.matchAll(/(\w+): (?:'([^']*)'|([\w.-]+))/g)].map(([, k, q, w]) => [k, q ?? w]))
}
/** `a login verify finished|was inconclusive { engine, verdict, reason, durationMs }` lines. */
function verifyLines(text, engine) {
  return [...text.matchAll(/a login verify (finished|was inconclusive) \{([^}]*)\}/g)]
    .map((m) => ({ line: m[1], ...parseFields(m[2]) }))
    .filter((f) => !engine || f.engine === engine)
}
/**
 * The model the last Claude session was started on: `--model=` in the wrapper's
 * argv log. The `[runtime] turn … model=` line names the agent's own setting
 * (`default` in a plain chat, where the runtime mode supplies the model), so
 * it cannot prove what the engine ran.
 */
const claudeSpawnModel = (wrapper) => /(?:^|\s)--model=(\S+)/.exec(readLines(wrapper.calls).filter((c) => c.includes('--output-format')).at(-1) ?? '')?.[1] ?? null
const turnLines = (text) => [...text.matchAll(/\[runtime\] turn agent=(\S+) engine=(\S+) model=(\S+) source=(\S+)/g)].map((m) => ({ agent: m[1], engine: m[2], model: m[3], source: m[4] }))
const has = (text, needle) => text.includes(needle)

/* ------------------------------------------------------------- arranging */

async function settings(page) { return page.evaluate(() => window.api.settings.getAll()) }
async function setSetting(page, key, value) { await page.evaluate(({ key, value }) => window.api.settings.set(key, value), { key, value }) }

async function authOf(page, engine) {
  return engine === 'claude'
    ? page.evaluate(() => window.api.localTools.claudeAuth())
    : page.evaluate(() => window.api.localTools.codexAuth())
}

/** The engine's runtime mode as the default chat mode, on `modelId` (null keeps the mode's). */
async function makeRuntimeModeDefault(page, engine, modelId) {
  const modes = await page.evaluate(() => window.api.chatModes.list())
  const mode = modes.find((m) => m.builtinEngine === engine)
  if (!mode) throw new Error(`no runtime mode for ${engine}: ${modes.map((m) => `${m.name}/${m.builtinEngine ?? '-'}`).join(', ')}`)
  const input = {
    id: mode.id, name: mode.name, providerId: mode.providerId, modelId: modelId ?? mode.modelId, engine: mode.engine,
    systemPrompt: mode.systemPrompt, toolPolicy: mode.toolPolicy, complexity: modelId ? mode.complexity : 'simple',
    mcpProviderIds: mode.mcpProviderIds, colorPreset: mode.colorPreset, isDefault: true
  }
  for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k]
  const out = await page.evaluate((data) => window.api.chatModes.upsert(data), input)
  if (!out.success) throw new Error(`chatModes.upsert refused for ${mode.name}`)
  const after = (await page.evaluate(() => window.api.chatModes.list())).find((m) => m.id === mode.id)
  return after
}

/** The cheapest model the runtime's catalogue lists (Haiku; a mini or nano), or null. Reads the cached catalogue only. */
async function cheapestModel(page, engine) {
  const catalog = await page.evaluate((e) => window.api.engine.modelCatalog(e), engine).catch(() => null)
  const ids = (catalog?.models ?? []).map((m) => m.id)
  // Codex on a ChatGPT login lists no nano or mini (0.167.0: gpt-6-luna, gpt-5.6-terra, gpt-5.6-luna):
  // luna is its small tier, and the oldest luna the cheapest. Never the runtime's own default, which is not the small one.
  const lunas = ids.filter((id) => /luna/i.test(id)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  const pick = engine === 'claude'
    ? ids.find((id) => /haiku/i.test(id)) ?? 'haiku'
    : ids.find((id) => /nano/i.test(id)) ?? ids.find((id) => /mini/i.test(id)) ?? lunas[0] ?? null
  return { pick, offered: ids }
}

async function addAgentRoot(app) {
  const dir = join(app.sandbox.home, 'agents-root')
  mkdirSync(dir, { recursive: true })
  await app.electronApp.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] })
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  }, dir)
  const added = await app.page.evaluate(() => window.api.localAgents.rootAdd())
  if (added.cancelled) throw new Error('the stubbed picker reported cancelled')
  return added.root
}

/** A kit agent pinned to `engine` (seed.ts + the runtime block claude-logged-out.spec.ts writes). */
async function createEngineAgent(page, root, name, engine) {
  const created = await page.evaluate(async ({ rootId, name }) => {
    const agent = await window.api.localAgents.create({ rootId, name, description: name })
    const done = await window.api.localAgents.markGuidedBuildDone(agent.id)
    if (!done.ok) throw new Error(`could not dismiss the guided build: ${done.message}`)
    return done.value
  }, { rootId: root.id, name })
  const stamp = created.stamps['cinna-agent.json']
  const saved = await page.evaluate((input) => window.api.localAgents.updateField({
    agentId: input.agentId,
    update: { field: 'runtime', value: { engine: input.engine, credential: null, modelId: null, complexity: 'simple', runsOn: { kind: 'engine', engine: input.engine } } },
    expectedStamp: input.stamp
  }), { agentId: created.id, stamp, engine })
  if (!saved.ok) throw new Error(`runtime write refused: ${saved.message}`)
  return created
}

/* ------------------------------------------------------------- UI surfaces */

const composer = (page) => page.getByRole('combobox', { name: 'Type a message...', exact: true })
const logInButtons = (scope) => scope.getByRole('button', { name: 'Log in', exact: true })

async function openSettings(page, tab) {
  const settingsOnly = page.getByRole('button', { name: 'MCP Providers', exact: true })
  if (!(await settingsOnly.isVisible().catch(() => false))) {
    const user = await page.evaluate(() => window.api.auth.getCurrent())
    await page.getByRole('button', { name: user?.displayName ?? 'User', exact: true }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await settingsOnly.waitFor({ timeout: 15_000 })
  }
  await page.getByRole('button', { name: tab, exact: true }).click()
}
async function leaveSettings(page) {
  const back = page.getByRole('button', { name: 'Back', exact: true })
  if (await back.isVisible().catch(() => false)) await back.click()
}

async function newChat(page) {
  await page.getByRole('button', { name: 'Chats', exact: true }).click()
  await page.getByRole('button', { name: 'New chat', exact: true }).first().click()
  await composer(page).waitFor({ timeout: 30_000 })
}

/**
 * What each surface says about `engine`'s login. `expectLogIn` true: every
 * surface must ask for Log in; false: none may. `observe` only records what is
 * there (PREFLIGHT). Agents are `{ id, name }`.
 */
async function checkSurfaces(app, engine, agents, expectLogIn, label, { observe = false, sentence = null } = {}) {
  const page = app.page
  const want = (got) => (observe ? true : got === expectLogIn)
  const tag = `${label}: ${observe ? 'found' : expectLogIn ? 'asks for Log in' : 'no Log in'}`
  // Main's own answer first.
  const auth = await pollUntil(async () => { const a = await authOf(page, engine); return (a?.state === 'logged_out') === expectLogIn || observe ? a : null }, 15_000)
  const authNow = auth ?? (await authOf(page, engine).catch(() => null))
  verdict(`${tag} — ${engine}Auth()`, observe ? !!authNow : (authNow?.state === 'logged_out') === expectLogIn, JSON.stringify(authNow))
  for (const agent of agents) {
    const r = await page.evaluate((id) => window.api.agents.checkReadiness(id), agent.id).catch((e) => ({ error: String(e) }))
    verdict(`${tag} — readiness of ${agent.name}`, observe ? !!r : (r?.state === 'not_logged_in') === expectLogIn, JSON.stringify(r))
  }
  // Settings → Chat Modes: the runtime card's status slot.
  await openSettings(page, 'Chat Modes')
  const slot = page.locator(`[data-runtime-status="${engine}"]`)
  const slotText = await pollUntil(async () => {
    const t = await slot.innerText({ timeout: 5000 })
    return observe || /Not logged in/.test(t) === expectLogIn ? t : null
  }, 15_000) ?? (await slot.innerText({ timeout: 2000 }).catch(() => '(no slot)'))
  const slotLogIn = await logInButtons(slot).count().catch(() => 0)
  verdict(`${tag} — Settings → Chat Modes, ${engine} runtime status`, observe ? slotText !== '(no slot)' : (/Not logged in/.test(slotText) && slotLogIn > 0) === expectLogIn, `"${slotText.replace(/\s+/g, ' ')}", Log in buttons: ${slotLogIn}`)
  // Settings → Agents Config: the Default runtime cards (a chip only on the selected card).
  await openSettings(page, 'Agents Config')
  await page.getByText('Default runtime', { exact: true }).waitFor({ timeout: 15_000 }).catch(() => {})
  const isDefault = (await settings(page)).localAgentsDefaultEngine === engine
  const configLogIn = await pollUntil(async () => { const n = await logInButtons(page).count(); return observe || (n > 0) === expectLogIn ? String(n) : null }, 10_000) ?? String(await logInButtons(page).count())
  if (isDefault || observe) verdict(`${tag} — Settings → Agents Config (${engine} ${isDefault ? 'is' : 'is not'} the Default runtime)`, observe ? true : (Number(configLogIn) > 0) === expectLogIn, `Log in buttons on the page: ${configLogIn}`)
  else verdict(`${tag} — Settings → Agents Config`, null, `${engine} is not the Default runtime, so its card carries no chip`)
  await shot(page, `${label.replace(/\W+/g, '-')}-settings`)
  await leaveSettings(page)
  // Each agent: its Runs with panel, then its composer.
  for (const agent of agents) {
    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByRole('button', { name: agent.name, exact: true }).click()
    await page.getByRole('heading', { level: 1, name: agent.name }).waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const panel = page.getByRole('region', { name: 'Runs with' })
    await panel.waitFor({ timeout: 15_000 })
    const panelN = await pollUntil(async () => { const n = await logInButtons(panel).count(); return observe || (n > 0) === expectLogIn ? String(n) : null }, 15_000) ?? String(await logInButtons(panel).count())
    const panelText = (await panel.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)
    verdict(`${tag} — ${agent.name}'s Settings → Runs with`, observe ? true : (Number(panelN) > 0) === expectLogIn, `Log in buttons: ${panelN}; "${panelText}"`)
    await page.getByRole('button', { name: `Start a new chat with ${agent.name}` }).click()
    await composer(page).waitFor({ timeout: 30_000 })
    const compN = await pollUntil(async () => { const n = await logInButtons(page).count(); return observe || (n > 0) === expectLogIn ? String(n) : null }, 15_000) ?? String(await logInButtons(page).count())
    const said = sentence ? await page.getByText(sentence, { exact: false }).count().catch(() => 0) : null
    verdict(`${tag} — ${agent.name}'s composer`, observe ? true : (Number(compN) > 0) === expectLogIn, `Log in buttons on the chat screen: ${compN}${sentence ? `; the sentence shown ${said}×` : ''}`)
    await shot(page, `${label.replace(/\W+/g, '-')}-${agent.name.replace(/\W+/g, '-')}`)
  }
}

/* ------------------------------------------------------------- connect + turns */

/**
 * Connect `engine` through its Welcome card (`via: 'card'`) or the same IPC the
 * card calls (`via: 'ipc'`). A watcher reads main's connect phase every 150 ms;
 * with `allowSignIn` false it cancels the login the moment one starts. Answers
 * what happened, with the verify lines logged during it.
 */
async function connect(app, engine, { via, allowSignIn }) {
  const page = app.page
  const from = mainLogLength()
  let stop = false
  const seen = { signingIn: false, cancelled: false, phases: [] }
  const watcher = (async () => {
    while (!stop) {
      const running = await page.evaluate(() => window.api.localTools.engineConnectRunning()).catch(() => null)
      if (running?.engine === engine) {
        if (seen.phases.at(-1) !== running.phase) seen.phases.push(running.phase)
        if (running.phase === 'signing-in') {
          seen.signingIn = true
          if (!allowSignIn && !seen.cancelled) {
            seen.cancelled = true
            say('   !!! the connect reached signing-in — cancelling the login now')
            await page.evaluate((e) => window.api.localTools.engineLoginCancel(e), engine).catch(() => {})
          }
        }
      }
      await sleep(150)
    }
  })()
  let outcome
  try {
    if (via === 'card') {
      await page.getByRole('list', { name: 'AI sources' }).getByRole('button', { name: CARD[engine], exact: true }).click()
      const form = page.getByRole('dialog', { name: 'Welcome to Cinna!' })
      const failed = page.getByText(`Couldn't connect ${CARD[engine]}`, { exact: true })
      await form.or(failed).first().waitFor({ timeout: 5 * 60_000 })
      if (await form.isVisible().catch(() => false)) outcome = { outcome: 'enabled' }
      else outcome = { outcome: 'failed', reason: await page.getByRole('alert').innerText().catch(() => '') }
    } else {
      outcome = await page.evaluate((e) => window.api.localTools.engineConnect(e), engine)
    }
  } finally {
    stop = true
    await watcher
  }
  const log = mainLogSince(from)
  const lines = verifyLines(log, engine)
  return { ...outcome, seen, lines, log }
}

/** The verify's prompt count from its line: 1 if its reason says the prompt went, 0 if it stopped before, 1 when unknown. */
const verifyPrompts = (lines) => (lines.length === 0 ? 1 : lines.some((l) => PROMPTING_REASONS.has(l.reason)) ? 1 : 0)

/**
 * Type `text` into the composer and wait for the turn to end: the chat's
 * `activeRunId` gone and something after the last user message. Answers the
 * chat, the reply text and the error rows.
 */
async function sendTurn(app, lane, text, label, { chatId = null } = {}) {
  const page = app.page
  gate(lane, label)
  const before = new Set((await page.evaluate(() => window.api.chat.list())).map((c) => c.id))
  const from = mainLogLength()
  await composer(page).fill(text)
  // A composer refused on readiness (the Log in state) never sends: nothing reaches main.
  const send = page.getByRole('button', { name: 'Send', exact: true })
  if (await send.isDisabled({ timeout: 5000 }).catch(() => false)) {
    const used = laneUsed(lane); used.reserved -= 1; prompts.reserved -= 1
    prompts.sends.push({ lane, label, counted: 0, notSent: 'Send disabled' })
    say(`   ${label}: Send is disabled — the composer refused the turn, nothing was sent`)
    await composer(page).fill('')
    return { chatId, detail: null, reply: '', errors: [], log: '', turn: null, planRefused: true, notSent: true, ended: true }
  }
  await composer(page).press('Enter')
  const t0 = Date.now()
  let id = chatId
  let detail = null
  while (Date.now() - t0 < TURN_TIMEOUT_MS) {
    if (!id) id = (await page.evaluate(() => window.api.chat.list())).map((c) => c.id).find((c) => !before.has(c)) ?? null
    if (id) {
      detail = await page.evaluate((cid) => window.api.chat.get(cid), id)
      const msgs = detail?.messages ?? []
      const lastUser = msgs.map((m) => m.role).lastIndexOf('user')
      const after = lastUser >= 0 ? msgs.slice(lastUser + 1) : []
      if (!detail?.activeRunId && after.some((m) => m.role === 'assistant' || m.role === 'error')) break
    }
    await sleep(1000)
  }
  const log = mainLogSince(from)
  const msgs = detail?.messages ?? []
  const lastUser = msgs.map((m) => m.role).lastIndexOf('user')
  const after = lastUser >= 0 ? msgs.slice(lastUser + 1) : []
  const reply = after.filter((m) => m.role === 'assistant').map((m) => String(m.content)).join('\n')
  const errors = after.filter((m) => m.role === 'error').map((m) => String(m.content))
  // The engine was asked when a session was opened, loaded or refused, or a turn ended. A refusal
  // from Cinna's own plan (the rejected mark) logs none of these: counted 0.
  const reached = /an ACP session could not be created|the remembered ACP session|ACP turn complete|an ACP turn (failed|was stopped|hit the ceiling)|did not acknowledge a cancel/.test(log)
  const planRefused = !reached && errors.length > 0 && reply === ''
  countSent(lane, planRefused ? 0 : 1, label)
  const turn = turnLines(log).at(-1) ?? null
  writeFileSync(join(RESULTS, `chat-${label.replace(/\W+/g, '-')}.json`), redact(JSON.stringify(detail, null, 2)))
  say(`   ${label}: ${detail?.activeRunId ? 'STILL RUNNING' : 'ended'} after ${Math.round((Date.now() - t0) / 1000)}s; turn ${turn ? `${turn.engine}/${turn.model}` : 'line not logged'}; ${planRefused ? 'refused by the plan (no engine)' : 'reached the engine'}`)
  return { chatId: id, detail, reply, errors, log, turn, planRefused, ended: !detail?.activeRunId }
}

/** The engine session id(s) main remembers for a chat (`a2a_sessions.context_id`), read-only. */
async function rememberedSessions(app, chatId) {
  return app.electronApp.evaluate(({ app: electronApp }, input) => {
    const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${electronApp.getAppPath()}/package.json`)
    const Database = requireFromApp('better-sqlite3')
    const db = new Database(`${input.userData}/cinna.db`, { readonly: true, fileMustExist: true })
    try {
      return db.prepare('SELECT agent_id AS agentId, context_id AS sessionId FROM a2a_sessions WHERE chat_id = ?').all(input.chatId)
    } finally { db.close() }
  }, { userData: app.sandbox.userData, chatId })
}

function readMarks(userData) {
  const file = join(userData, 'engine-login-marks.json')
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return { corrupt: true } }
}

/* ------------------------------------------------------------- lanes */

async function laneB1() {
  const lane = 'b1'
  const binary = realClaude()
  if (!verdict('B1: a real Claude Code binary to wrap', !!binary, binary ?? 'set CINNA_E2E_CLAUDE_PATH')) return
  const before = realAgentsHomeFingerprint()
  const sandbox = makeRealHomeSandbox()
  const wrapper = writeClaudeWrapper(join(sandbox.root, 'claude-wrapper'), binary)
  let app
  try {
    step(lane, `launch on the REAL HOME, userData ${sandbox.userData}`)
    app = await launch(sandbox)
    const page = app.page
    await page.getByText('Welcome to Cinna', { exact: true }).waitFor({ timeout: 30_000 })
    verdict('B1: Welcome shows the Claude card', await page.getByRole('list', { name: 'AI sources' }).getByRole('button', { name: 'Claude', exact: true }).isVisible())
    step(lane, 'Claude Path = the refusing wrapper; agents home inside the throwaway folder')
    await setSetting(page, 'localAgentsClaudePath', wrapper.path)
    await setSetting(page, 'localAgentsHome', join(sandbox.root, 'Documents', 'CinnaAgents'))
    const home = await page.evaluate(() => window.api.localAgents.homeState())
    verdict('B1: the agents home is the throwaway one', home.path === join(sandbox.root, 'Documents', 'CinnaAgents') && !home.guarded, JSON.stringify(home))
    const auth = await pollUntil(async () => { const a = await authOf(page, 'claude'); return a?.state === 'logged_in' ? a : null }, 30_000)
    verdict('B1: the real login reads as a claude.ai subscription login', auth?.state === 'logged_in' && auth?.authMethod === 'claude.ai', JSON.stringify({ state: auth?.state, authMethod: auth?.authMethod, subscriptionType: auth?.subscriptionType }))
    if (PREFLIGHT) return
    step(lane, 'press the Claude card (the verify prompt)')
    gate(lane, 'connect verify')
    const c = await connect(app, 'claude', { via: 'card', allowSignIn: false })
    countSent(lane, verifyPrompts(c.lines), 'connect verify')
    await shot(page, 'B1-after-connect')
    verdict('B1: the connect never reached signing-in, no login ran', !c.seen.signingIn && readLines(wrapper.refused).length === 0, `phases ${c.seen.phases.join(' → ')}; refused calls: ${readLines(wrapper.refused).join(' | ') || 'none'}`)
    verdict('B1: the verify said verified (one prompt)', c.lines.length === 1 && c.lines[0].verdict === 'verified' && c.lines[0].reason === 'prompt-answered', JSON.stringify(c.lines))
    verdict('B1: the connect finished and first run went on to the first agent', c.outcome === 'enabled', JSON.stringify({ outcome: c.outcome, reason: c.reason }))
    verdict('B1: Claude is the Default runtime', (await settings(page)).localAgentsDefaultEngine === 'claude')
    step(lane, 'one "Reply with OK." on Haiku in a plain chat')
    const model = await cheapestModel(page, 'claude')
    const mode = await makeRuntimeModeDefault(page, 'claude', model.pick)
    say(`   Claude mode ${mode.name}: model ${mode.modelId} (catalogue: ${model.offered.join(', ') || 'empty'})`)
    await page.keyboard.press('Escape')
    await newChat(page)
    const t = await sendTurn(app, lane, VERIFY_PROMPT, 'B1 turn')
    verdict('B1: the turn was answered', t.ended && /\bOK\b/i.test(t.reply) && t.errors.length === 0, `reply "${t.reply.slice(0, 80)}"; errors: ${t.errors.join(' | ') || 'none'}`)
    verdict('B1: it ran on Haiku', claudeSpawnModel(wrapper) === 'haiku', `the turn's claude was started with --model=${claudeSpawnModel(wrapper)}`)
    verdict('B1: no rejected mark was written', !readMarks(sandbox.userData)?.claude, JSON.stringify(readMarks(sandbox.userData)))
  } finally {
    await close(app)
    const removed = removeClaudeProjectsFor(sandbox.root)
    say(`   removed ~/.claude/projects entries: ${removed.join(', ') || 'none'}`)
    copyWrapperLogs(wrapper, 'B1-claude')
    rmSync(sandbox.root, { recursive: true, force: true })
    roots.splice(roots.indexOf(sandbox), 1)
    verdict('B1: the real agents homes are unchanged, the throwaway folder is gone', JSON.stringify(realAgentsHomeFingerprint()) === JSON.stringify(before) && !existsSync(sandbox.root))
  }
}

async function laneB2() {
  const lane = 'b2'
  const binary = realClaude()
  if (!verdict('B2: a real Claude Code binary to wrap', !!binary, binary ?? 'set CINNA_E2E_CLAUDE_PATH')) return
  const sandbox = makeSandbox('b2')
  const credentials = writeFabricatedClaudeLogin(sandbox.home)
  const wrapper = writeClaudeWrapper(join(sandbox.root, 'claude-wrapper'), binary, { shimDir: sandbox.shimDir })
  const wrapper2 = writeClaudeWrapper(join(sandbox.root, 'claude-wrapper-2'), binary, { shimDir: sandbox.shimDir })
  let app
  const agents = []
  try {
    step(lane, 'launch on the sandbox HOME with the fabricated claude.ai login')
    app = await launch(sandbox)
    await app.page.getByText('Welcome to Cinna', { exact: true }).waitFor({ timeout: 30_000 })
    verdict('B2: Welcome shows the Claude card', await app.page.getByRole('list', { name: 'AI sources' }).getByRole('button', { name: 'Claude', exact: true }).isVisible())
    await setSetting(app.page, 'localAgentsClaudePath', wrapper.path)
    const auth = await pollUntil(async () => { const a = await authOf(app.page, 'claude'); return a?.state === 'logged_in' ? a : null }, 30_000)
    verdict('B2: the fabricated login reads as a claude.ai login', auth?.state === 'logged_in' && auth?.authMethod === 'claude.ai', JSON.stringify(auth))
    verdict('B2: no mark yet', !readMarks(sandbox.userData)?.claude, JSON.stringify(readMarks(sandbox.userData)))

    if (!B2_FROM_TURN && !PREFLIGHT) {
      step(lane, 'press the Claude card: the verify is refused, the sign-in fails on the wrapper')
      gate(lane, 'connect verify')
      const c = await connect(app, 'claude', { via: 'card', allowSignIn: true })
      countSent(lane, verifyPrompts(c.lines), 'connect verify')
      await shot(app.page, 'B2-after-connect')
      verdict('B2: the verify said rejected (prompt refused)', c.lines.length === 1 && c.lines[0].verdict === 'rejected', JSON.stringify(c.lines))
      verdict('B2: the sign-in was attempted and refused by the wrapper (no browser)', readLines(wrapper.refused).some((l) => l.startsWith('auth login')), `refused: ${readLines(wrapper.refused).join(' | ') || 'none'}; phases ${c.seen.phases.join(' → ')}`)
      verdict('B2: the connect did NOT adopt the refused login (Couldn\'t connect Claude)', c.outcome !== 'enabled',
        `outcome ${c.outcome}${c.reason ? `: "${c.reason}"` : ''}; log: ${(c.log.match(/engine login finished \{[^}]*\}/) ?? ['no "engine login finished" line'])[0]}`)
      verdict('B2: the mark is saved', !!readMarks(sandbox.userData)?.claude, JSON.stringify(readMarks(sandbox.userData)))
      if (c.outcome === 'enabled') await app.page.keyboard.press('Escape')
      else {
        await app.page.getByRole('button', { name: 'Back', exact: true }).click()
        await skipOnboarding(app.page)
      }
    } else {
      await skipOnboarding(app.page)
      if (B2_FROM_TURN) verdict('B2: the connect step', null, 'B2_FROM=turn: the login is marked by a refused turn instead')
    }

    step(lane, 'arrange two Claude agents and Claude as the Default runtime, then relaunch')
    const root = await addAgentRoot(app)
    for (const name of [AGENT_A, AGENT_B]) agents.push(await createEngineAgent(app.page, root, name, 'claude'))
    await setSetting(app.page, 'localAgentsDefaultEngine', 'claude')
    app = await relaunch(app)
    await app.page.evaluate(() => window.api.localAgents.rescan())

    if (PREFLIGHT) {
      await checkSurfaces(app, 'claude', agents, false, 'B2 preflight', { observe: true })
      return
    }

    if (B2_FROM_TURN) {
      step(lane, 'mark the login with one refused turn in Ledger Alpha')
      await openAgentChat(app.page, AGENT_A)
      const t = await sendTurn(app, lane, VERIFY_PROMPT, 'B2 marking turn')
      verdict('B2: the turn was refused with the Claude sentence', t.errors.some((e) => e.includes(CLAUDE_NOT_LOGGED_IN)), t.errors.join(' | ') || `reply "${t.reply.slice(0, 80)}"`)
      verdict('B2: the mark is saved', !!(await pollUntil(async () => readMarks(sandbox.userData)?.claude, 5000)), JSON.stringify(readMarks(sandbox.userData)))
    }

    step(lane, 'D4: Log in on every surface, for both agents')
    await checkSurfaces(app, 'claude', agents, true, 'B2 D4', { sentence: 'Claude Code is not logged in' })

    step(lane, 'G1: an OpenAI credential added and the Claude Path changed do not end the mark')
    await app.page.evaluate(() => window.api.providers.upsert({ type: 'openai', name: 'G1 OpenAI', apiKey: 'sk-g1-not-a-real-key-000000000000', enabled: true }))
    await setSetting(app.page, 'localAgentsClaudePath', wrapper2.path)
    await reloadShell(app.page)
    await checkSurfaces(app, 'claude', [agents[0]], true, 'B2 G1')

    step(lane, 'D2: relaunch with the same userData and HOME')
    app = await relaunch(app)
    await app.page.evaluate(() => window.api.localAgents.rescan())
    const marks = readMarks(sandbox.userData)
    verdict('B2 D2: engine-login-marks.json holds claude, with a fingerprint', !!marks?.claude && typeof marks.claude.fingerprint === 'string', JSON.stringify(marks))
    await checkSurfaces(app, 'claude', [agents[0]], true, 'B2 D2')

    step(lane, 'a login made outside the app: the credential file rewritten, then a forced re-read')
    writeFabricatedClaudeLogin(sandbox.home, 'z')
    writeFileSync(credentials, readFileSync(credentials, 'utf8') + ' ', { mode: 0o600 })
    await app.page.evaluate(() => window.api.localTools.refresh())
    const cleared = await pollUntil(async () => {
      await app.page.evaluate((id) => window.api.agents.checkReadiness(id), agents[0].id)
      const a = await authOf(app.page, 'claude')
      return a?.state === 'logged_in' ? a : null
    }, 45_000, 1000)
    verdict('B2: the changed credential ended the mark (claudeAuth logged_in)', !!cleared, JSON.stringify(cleared ?? (await authOf(app.page, 'claude'))))
    verdict('B2: the marks file no longer holds claude', !readMarks(sandbox.userData)?.claude, JSON.stringify(readMarks(sandbox.userData)))
    await reloadShell(app.page)
    await checkSurfaces(app, 'claude', [agents[0]], false, 'B2 after outside login')

    step(lane, 'one turn on the (still dead) login: refused, and Log in comes back')
    await openAgentChat(app.page, AGENT_A)
    const t = await sendTurn(app, lane, VERIFY_PROMPT, 'B2 refused turn')
    verdict('B2: the turn failed with the Claude sentence', t.errors.some((e) => e.includes(CLAUDE_NOT_LOGGED_IN)), t.errors.join(' | ') || `reply "${t.reply.slice(0, 80)}"`)
    verdict('B2: the mark is back', !!(await pollUntil(async () => readMarks(sandbox.userData)?.claude, 5000)), JSON.stringify(readMarks(sandbox.userData)))
    await checkSurfaces(app, 'claude', [agents[0]], true, 'B2 after refused turn', { sentence: 'Claude Code is not logged in' })
  } finally {
    await close(app)
    copyWrapperLogs(wrapper, 'B2-claude')
    copyWrapperLogs(wrapper2, 'B2-claude-2')
  }
}

async function openAgentChat(page, name) {
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await page.getByRole('button', { name, exact: true }).click()
  await page.getByRole('heading', { level: 1, name }).waitFor({ timeout: 15_000 })
  await page.getByRole('button', { name: `Start a new chat with ${name}` }).click()
  await composer(page).waitFor({ timeout: 30_000 })
}

/** State B3 hands to B4. */
const codexRun = { sandbox: null, wrapper: null, chatId: null, original: null, authFile: null }

async function codexSetup(name) {
  const binary = realCodex()
  if (!verdict(`${name}: a real pinned Codex binary to wrap`, !!binary, binary ?? `set CINNA_E2E_CODEX_PATH (none at ${join(RUNTIME_CACHE, `codex-${RUNTIME_PINS.codex.cli}`)})`)) return false
  const original = readRealCodexAuth()
  if (!verdict(`${name}: the real ~/.codex/auth.json is safe to copy (no refresh will happen)`, !original.problem, original.problem ?? `access token ${original.accessDaysLeft.toFixed(1)} days left, refreshed ${original.refreshedDaysAgo.toFixed(1)} days ago`)) return false
  const sandbox = makeSandbox(name.toLowerCase())
  codexRun.sandbox = sandbox
  codexRun.original = original
  codexRun.authFile = copyCodexAuth(sandbox.home)
  codexRun.wrapper = writeCodexWrapper(join(sandbox.root, 'codex-wrapper'), binary, { shimDir: sandbox.shimDir })
  return true
}

async function laneB3({ keepForB4 }) {
  const lane = 'b3'
  if (!(await codexSetup('B3'))) return
  const { sandbox, wrapper } = codexRun
  let app
  try {
    step(lane, 'launch on the sandbox HOME with the copied ChatGPT login')
    app = await launch(sandbox)
    const page = app.page
    await page.getByText('Welcome to Cinna', { exact: true }).waitFor({ timeout: 30_000 })
    verdict('B3: Welcome shows the ChatGPT card', await page.getByRole('list', { name: 'AI sources' }).getByRole('button', { name: 'ChatGPT', exact: true }).isVisible())
    await setSetting(page, 'localAgentsCodexPath', wrapper.path)
    const auth = await pollUntil(async () => { const a = await authOf(page, 'codex'); return a?.state === 'logged_in' ? a : null }, 30_000)
    verdict('B3: the copy reads as a ChatGPT login', auth?.state === 'logged_in' && auth?.method === 'chatgpt', JSON.stringify(auth))
    if (PREFLIGHT) return
    step(lane, 'press the ChatGPT card (the verify prompt)')
    gate(lane, 'connect verify')
    const c = await connect(app, 'codex', { via: 'card', allowSignIn: false })
    countSent(lane, verifyPrompts(c.lines), 'connect verify')
    await shot(page, 'B3-after-connect')
    verdict('B3: the connect never reached signing-in, no login ran', !c.seen.signingIn && readLines(wrapper.refused).length === 0, `phases ${c.seen.phases.join(' → ')}; refused: ${readLines(wrapper.refused).join(' | ') || 'none'}`)
    verdict('B3: the verify said verified (one prompt)', c.lines.length === 1 && c.lines[0].verdict === 'verified' && c.lines[0].reason === 'prompt-answered', JSON.stringify(c.lines))
    verdict('B3: the connect finished', c.outcome === 'enabled', JSON.stringify({ outcome: c.outcome, reason: c.reason }))
    verdict('B3: Codex is the Default runtime', (await settings(page)).localAgentsDefaultEngine === 'codex')
    step(lane, 'one "Reply with OK." on the cheapest model in a plain chat')
    const model = await cheapestModel(page, 'codex')
    const mode = await makeRuntimeModeDefault(page, 'codex', model.pick)
    say(`   Codex mode ${mode.name}: model ${mode.modelId ?? '(runtime default)'}, effort ${mode.complexity} (catalogue: ${model.offered.join(', ') || 'empty'})`)
    await page.keyboard.press('Escape')
    await newChat(page)
    const t = await sendTurn(app, lane, VERIFY_PROMPT, 'B3 turn')
    verdict('B3: the turn was answered', t.ended && /\bOK\b/i.test(t.reply) && t.errors.length === 0, `reply "${t.reply.slice(0, 80)}"; errors: ${t.errors.join(' | ') || 'none'}`)
    codexRun.chatId = t.chatId
    codexRun.sessions = await rememberedSessions(app, t.chatId).catch((e) => ({ error: String(e) }))
    say(`   B3 chat ${t.chatId}: remembered sessions ${JSON.stringify(codexRun.sessions)}`)
    verdict('B3: no rejected mark was written', !readMarks(sandbox.userData)?.codex, JSON.stringify(readMarks(sandbox.userData)))
  } finally {
    await close(app)
    copyWrapperLogs(wrapper, 'B3-codex')
    if (codexRun.authFile && existsSync(codexRun.authFile)) {
      const refreshed = codexCopyRefreshed(codexRun.authFile, codexRun.original)
      verdict('B3: the sandbox copy was never refreshed (the original\'s refresh token is unspent)', refreshed === false,
        refreshed ? 'THE COPY REFRESHED: run `codex login status` / one Codex command in a terminal; the original may need a new login' : String(refreshed))
    }
    if (!keepForB4) removeRealTokenFiles()
  }
}

async function laneB4({ afterB3 }) {
  const lane = 'b4'
  if (!afterB3 && !(await codexSetup('B4'))) return
  if (afterB3 && !codexRun.sandbox) { verdict('B4: B3 left a sandbox to reuse', false); return }
  const { sandbox, wrapper } = codexRun
  let app
  try {
    step(lane, 'replace the copy\'s tokens with garbage of the same shape')
    tamperCodexAuth(codexRun.authFile)
    app = await launch(sandbox)
    let page = app.page
    if (!afterB3) {
      await setSetting(page, 'localAgentsCodexPath', wrapper.path)
      await skipOnboarding(page)
    }
    const auth = await pollUntil(async () => { const a = await authOf(page, 'codex'); return a?.state === 'logged_in' ? a : null }, 30_000)
    verdict('B4: the tampered copy still reads as a ChatGPT login locally', auth?.state === 'logged_in' && auth?.method === 'chatgpt', JSON.stringify(auth))
    if (PREFLIGHT) return
    if (!afterB3) {
      await setSetting(page, 'localAgentsDefaultEngine', 'codex')
      const model = await cheapestModel(page, 'codex')
      await makeRuntimeModeDefault(page, 'codex', model.pick)
      await reloadShell(page)
    }

    if (afterB3 && codexRun.chatId) {
      step(lane, 'G6: send in B3\'s chat, whose remembered session must survive the refusal')
      const before = await rememberedSessions(app, codexRun.chatId)
      const chat = await page.evaluate((id) => window.api.chat.get(id), codexRun.chatId)
      await page.getByRole('button', { name: 'Chats', exact: true }).click()
      await page.getByText(chat.title, { exact: true }).first().click()
      await composer(page).waitFor({ timeout: 30_000 })
      const t = await sendTurn(app, lane, VERIFY_PROMPT, 'B4 existing chat', { chatId: codexRun.chatId })
      const after = await rememberedSessions(app, codexRun.chatId)
      const where = /the remembered ACP session could not be loaded: the login is gone/.test(t.log) ? 'session/load'
        : /the remembered ACP session was gone; starting a fresh one/.test(t.log) ? 'session/load failed for another reason, then a fresh session'
          : 'the prompt (the load went through)'
      say(`   refused at: ${where}`)
      verdict('B4: the turn failed with the Codex login sentence', t.errors.some((e) => e.includes(CODEX_NOT_LOGGED_IN)), t.errors.join(' | ') || `reply "${t.reply.slice(0, 80)}"`)
      verdict('B4 G6: the chat keeps its remembered session id', before.length > 0 && JSON.stringify(before) === JSON.stringify(after), `before ${JSON.stringify(before)}; after ${JSON.stringify(after)}; refused at ${where}`)
      // Codex drops a login it cannot refresh, and then its own status says so: no mark is needed (or set).
      const asks = await pollUntil(async () => (readMarks(sandbox.userData)?.codex ? 'the mark' : (await authOf(page, 'codex'))?.state === 'logged_out' ? 'codex login status says logged out' : null), 5000)
      verdict('B4: Codex reads as not logged in after the refusal (the mark, or the CLI\'s own answer)', !!asks, `${asks ?? 'neither'}; marks ${JSON.stringify(readMarks(sandbox.userData))}`)
      const started = /an ACP session could not be created \{[^}]*code: (-?\d+)/.exec(t.log)
      say(`   session/new failed with JSON-RPC code ${started?.[1] ?? '(not logged)'}`)
    } else {
      verdict('B4 G6: session/load keeps the session id', null, 'skipped: standalone b4 has no earlier chat (run LANE=b3,b4)')
    }

    step(lane, 'a new chat: refused, and Log in on the surfaces')
    await newChat(page)
    const t2 = await sendTurn(app, lane, VERIFY_PROMPT, 'B4 new chat')
    say(`   new chat: ${t2.notSent ? 'the composer refused to send (the mark already stands), no engine' : t2.planRefused ? 'refused by the plan (the mark), no engine' : /an ACP session could not be created/.test(t2.log) ? 'refused at session/new' : 'reached the prompt'}`)
    if (t2.notSent) verdict('B4: the new chat cannot send while the login is marked (Send disabled)', true, 'session/new was not exercised: the mark set by the first refusal already blocks the composer')
    else verdict('B4: the new chat failed with the Codex login sentence', t2.errors.some((e) => e.includes(CODEX_NOT_LOGGED_IN)), t2.errors.join(' | ') || `reply "${t2.reply.slice(0, 80)}"`)
    await checkSurfaces(app, 'codex', [], true, 'B4 surfaces')
    // The composer of a fresh Default-runtime chat.
    await newChat(page)
    const n = await pollUntil(async () => { const c = await logInButtons(page).count(); return c > 0 ? String(c) : null }, 15_000) ?? '0'
    // Observed, not required: on 2026-12-02 an empty plain chat on the Default runtime showed no Log in
    // above its composer (the agent composers and both Settings pages did). Recorded for the report.
    verdict('B4: a new Codex chat\'s composer asks for Log in (observation)', Number(n) > 0 ? true : null, `Log in buttons: ${n}`)
    await shot(page, 'B4-new-chat')
  } finally {
    await close(app)
    copyWrapperLogs(wrapper, 'B4-codex')
    removeRealTokenFiles()
  }
}

async function laneB5Claude() {
  const lane = 'b5'
  const binary = realClaude()
  if (!verdict('B5 Claude: a real Claude Code binary to wrap', !!binary, binary ?? 'set CINNA_E2E_CLAUDE_PATH')) return
  // PREFLIGHT without the key still checks the screens, on a placeholder credential it never tests.
  const preflightNoKey = PREFLIGHT && ANTHROPIC_API_KEY === ''
  if (preflightNoKey) verdict('B5 Claude: ANTHROPIC_API_KEY is in the environment', null, 'not set: the preflight uses a placeholder and skips the free key check')
  else if (!verdict('B5 Claude: ANTHROPIC_API_KEY is in the environment', ANTHROPIC_API_KEY !== '', 'set -a; . <orchestrator .env>; set +a')) return
  const apiKeyForRun = preflightNoKey ? `sk-ant-api03-preflight-${'0'.repeat(80)}` : ANTHROPIC_API_KEY
  const sandbox = makeSandbox('b5-claude')
  const wrapper = writeClaudeWrapper(join(sandbox.root, 'claude-wrapper'), binary, { shimDir: sandbox.shimDir })
  let app
  try {
    step(lane, 'launch on the sandbox HOME (no Claude login at all), skip Welcome')
    app = await launch(sandbox)
    let page = app.page
    await setSetting(page, 'localAgentsClaudePath', wrapper.path)
    await skipOnboarding(page)
    step(lane, 'the Anthropic credential from ANTHROPIC_API_KEY, checked free (models list)')
    const credentialId = await page.evaluate(async (apiKey) => {
      const { id } = await window.api.providers.upsert({ type: 'anthropic', name: 'B5 Anthropic', apiKey, enabled: true })
      return id
    }, apiKeyForRun)
    if (preflightNoKey) verdict('B5 Claude: Anthropic accepts the key (free check)', null, 'skipped: no key in the environment')
    else {
      const tested = await page.evaluate((id) => window.api.providers.test(id), credentialId)
      verdict('B5 Claude: Anthropic accepts the key (free check)', tested.success, tested.success ? '' : `refused: ${tested.error ?? 'no reason'}`)
    }
    await setSetting(page, 'claudeApiCredentialId', credentialId)
    await setSetting(page, 'claudeAuthMode', 'api_key')
    await setSetting(page, 'localAgentsDefaultEngine', 'claude')
    await reloadShell(page)
    await openSettings(page, 'Agents Config')
    const group = page.getByRole('group', { name: 'Claude Agent signs in with', exact: true })
    const pressed = await group.getByRole('button', { name: 'API Token', exact: true }).getAttribute('aria-pressed', { timeout: 15_000 }).catch(() => null)
    verdict('B5 Claude: Settings shows API Token chosen', pressed === 'true', `aria-pressed=${pressed}`)
    await leaveSettings(page)
    const auth = await authOf(page, 'claude')
    verdict('B5 Claude: the login answer is the key (api_key)', auth?.state === 'logged_in' && auth?.authMethod === 'api_key', JSON.stringify(auth))
    if (PREFLIGHT) return

    step(lane, 'connect over IPC (never the card): the verify must be skipped, no prompt')
    const c = await connect(app, 'claude', { via: 'ipc', allowSignIn: false })
    verdict('B5 Claude: the verify was skipped for API Token mode', c.lines.length === 1 && c.lines[0].line === 'was inconclusive' && c.lines[0].reason === 'api-token-mode', JSON.stringify(c.lines))
    verdict('B5 Claude: no sign-in, connect enabled', !c.seen.signingIn && c.outcome === 'enabled' && readLines(wrapper.refused).length === 0, JSON.stringify({ outcome: c.outcome, reason: c.reason, phases: c.seen.phases }))
    if (c.lines.some((l) => PROMPTING_REASONS.has(l.reason))) countSent(lane, 1, 'unexpected verify prompt')

    step(lane, 'one Haiku turn on the key')
    const model = await cheapestModel(page, 'claude')
    await makeRuntimeModeDefault(page, 'claude', model.pick)
    await reloadShell(page)
    await newChat(page)
    const t1 = await sendTurn(app, lane, VERIFY_PROMPT, 'B5 Claude good key')
    verdict('B5 Claude: it ran on Haiku', claudeSpawnModel(wrapper) === 'haiku', `the turn's claude was started with --model=${claudeSpawnModel(wrapper)}`)
    verdict('B5 Claude: the turn was answered on the key', t1.ended && /\bOK\b/i.test(t1.reply) && t1.errors.length === 0, `reply "${t1.reply.slice(0, 80)}"; errors ${t1.errors.join(' | ') || 'none'}; model ${t1.turn?.model}`)

    step(lane, 'the credential switched to an invalid key; one turn in a new chat')
    const bad = `sk-ant-api03-${randomBytes(70).toString('base64url').slice(0, 93)}AA`
    addSecret(bad)
    await page.evaluate((input) => window.api.providers.upsert({ id: input.id, type: 'anthropic', name: 'B5 Anthropic', apiKey: input.apiKey, enabled: true }), { id: credentialId, apiKey: bad })
    await reloadShell(page)
    await newChat(page)
    const t2 = await sendTurn(app, lane, VERIFY_PROMPT, 'B5 Claude bad key')
    verdict('B5 Claude: the turn failed with the API-token sentence', t2.errors.some((e) => e.includes(CLAUDE_API_TOKEN_REFUSED)), t2.errors.join(' | ') || `reply "${t2.reply.slice(0, 80)}"`)
    const n = await logInButtons(page).count()
    verdict('B5 Claude: no Log in on the chat screen', n === 0, `Log in buttons: ${n}`)
    verdict('B5 Claude: no rejected mark', !readMarks(sandbox.userData)?.claude, JSON.stringify(readMarks(sandbox.userData)))
    const slot = await (async () => { await openSettings(page, 'Chat Modes'); const s = await page.locator('[data-runtime-status="claude"]').innerText().catch(() => ''); await leaveSettings(page); return s })()
    verdict('B5 Claude: the runtime card does not say Not logged in', !/Not logged in/.test(slot), `"${slot.replace(/\s+/g, ' ')}"`)
    await shot(page, 'B5-claude-bad-key')
  } finally {
    await close(app)
    copyWrapperLogs(wrapper, 'B5-claude')
  }
}

async function laneB5Codex() {
  const lane = 'b5'
  const binary = realCodex()
  if (!verdict('B5 Codex: a real pinned Codex binary', !!binary, binary ?? 'set CINNA_E2E_CODEX_PATH')) return
  if (PREFLIGHT && OPENAI_API_KEY === '') verdict('B5 Codex: OPENAI_API_KEY is in the environment', null, 'not set (the preflight runs no codex login)')
  else if (!verdict('B5 Codex: OPENAI_API_KEY is in the environment', OPENAI_API_KEY !== '', 'set -a; . <orchestrator .env>; set +a')) return
  const sandbox = makeSandbox('b5-codex')
  const wrapper = writeCodexWrapper(join(sandbox.root, 'codex-wrapper'), binary, { shimDir: sandbox.shimDir })
  const authFile = join(sandbox.home, '.codex', 'auth.json')
  realTokenFiles.add(authFile)
  let app
  try {
    const version = spawnSync(binary, ['--version'], { env: cleanEnv({ HOME: sandbox.home }, sandbox.shimDir), encoding: 'utf8', timeout: 30_000 })
    verdict('B5 Codex: the binary answers --version', version.status === 0, `${(version.stdout ?? '').trim()} (pin ${RUNTIME_PINS.codex.versionOutput})`)
    if (PREFLIGHT) {
      app = await launch(sandbox)
      await setSetting(app.page, 'localAgentsCodexPath', wrapper.path)
      await skipOnboarding(app.page)
      await openSettings(app.page, 'Chat Modes')
      const slot = await app.page.locator('[data-runtime-status="codex"]').innerText({ timeout: 15_000 }).catch(() => '(no slot)')
      verdict('B5 Codex preflight: the Codex runtime card is there', slot !== '(no slot)', `"${slot.replace(/\s+/g, ' ')}" (logged out: no codex login was run)`)
      return
    }
    step(lane, 'codex login --with-api-key with an INVALID key (stdin)')
    const bad = `sk-proj-${randomBytes(80).toString('base64url').slice(0, 100)}`
    addSecret(bad)
    const l1 = codexApiKeyLogin(binary, sandbox, bad)
    verdict('B5 Codex: the invalid key is saved as an API-key login', l1.exit === 0 && /API key/i.test(l1.status), `login: exit ${l1.exit} "${l1.out}"; status "${l1.status}"`)
    app = await launch(sandbox)
    let page = app.page
    await setSetting(page, 'localAgentsCodexPath', wrapper.path)
    await skipOnboarding(page)
    const auth = await pollUntil(async () => { const a = await authOf(page, 'codex'); return a?.state === 'logged_in' ? a : null }, 30_000)
    verdict('B5 Codex: codexAuth reads an API-key login', auth?.state === 'logged_in' && auth?.method !== 'chatgpt', JSON.stringify(auth))

    step(lane, 'connect over IPC: the verify must be skipped (not a subscription login)')
    const c = await connect(app, 'codex', { via: 'ipc', allowSignIn: false })
    verdict('B5 Codex: the verify was skipped, no prompt', c.lines.length === 1 && c.lines[0].reason === 'not-a-subscription-login', JSON.stringify(c.lines))
    verdict('B5 Codex: no sign-in, connect enabled', !c.seen.signingIn && c.outcome === 'enabled' && readLines(wrapper.refused).length === 0, JSON.stringify({ outcome: c.outcome, reason: c.reason, phases: c.seen.phases }))
    if (c.lines.some((l) => PROMPTING_REASONS.has(l.reason))) countSent(lane, 1, 'unexpected verify prompt')

    step(lane, 'one turn on the invalid key')
    const model = await cheapestModel(page, 'codex')
    await makeRuntimeModeDefault(page, 'codex', model.pick)
    await reloadShell(page)
    await newChat(page)
    const t1 = await sendTurn(app, lane, VERIFY_PROMPT, 'B5 Codex bad key')
    verdict('B5 Codex: the turn failed with the API-key sentence', t1.errors.some((e) => e.includes(CODEX_API_KEY_REFUSED)), t1.errors.join(' | ') || `reply "${t1.reply.slice(0, 80)}"`)
    const n = await logInButtons(page).count()
    verdict('B5 Codex: no Log in on the chat screen', n === 0, `Log in buttons: ${n}`)
    verdict('B5 Codex: no rejected mark', !readMarks(sandbox.userData)?.codex, JSON.stringify(readMarks(sandbox.userData)))
    await shot(page, 'B5-codex-bad-key')

    step(lane, 'codex login --with-api-key with OPENAI_API_KEY; relaunch; one turn')
    await close(app); app = null
    const l2 = codexApiKeyLogin(binary, sandbox, OPENAI_API_KEY)
    verdict('B5 Codex: the real key is saved as an API-key login', l2.exit === 0 && /API key/i.test(l2.status), `login: exit ${l2.exit} "${l2.out}"; status "${l2.status}"`)
    app = await launch(sandbox)
    page = app.page
    await newChat(page)
    const t2 = await sendTurn(app, lane, VERIFY_PROMPT, 'B5 Codex good key')
    verdict('B5 Codex: the turn was answered on the key', t2.ended && /\bOK\b/i.test(t2.reply) && t2.errors.length === 0, `reply "${t2.reply.slice(0, 80)}"; errors ${t2.errors.join(' | ') || 'none'}; model ${t2.turn?.model}`)
  } finally {
    await close(app)
    copyWrapperLogs(wrapper, 'B5-codex')
    removeRealTokenFiles()
  }
}

function copyWrapperLogs(wrapper, name) {
  if (!wrapper) return
  for (const [file, suffix] of [[wrapper.calls, 'calls'], [wrapper.refused, 'refused']]) {
    if (existsSync(file)) writeFileSync(join(RESULTS, `${name}-wrapper-${suffix}.log`), redact(readFileSync(file, 'utf8')))
  }
  const calls = readLines(wrapper.calls)
  const spawnedSessions = calls.filter((c) => !/^(--version|auth status|login status)/.test(c))
  say(`   ${name} wrapper: ${calls.length} calls, ${spawnedSessions.length} beyond --version / status${readLines(wrapper.refused).length ? `, REFUSED: ${readLines(wrapper.refused).join(' | ')}` : ''}`)
}

/* ------------------------------------------------------------- the user's keychains (read-only) */

/**
 * `security list-keychains` and `security default-keychain` under the REAL
 * HOME — the two things a "Reset To Defaults" or a stray keychain command
 * would change. Read-only; null off macOS or when this process's HOME is not
 * the user's own (then the read would say nothing about them).
 */
function keychainState() {
  if (process.platform !== 'darwin' || process.env.HOME !== homedir()) return null
  const read = (args) => {
    const run = spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 10_000 })
    return run.status === 0 ? run.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [`exit ${run.status}`]
  }
  return { searchList: read(['list-keychains']), defaultKeychain: read(['default-keychain']) }
}

/** What each sandbox's `security` shim was asked (subcommands only), and that no keychain folder grew in a sandbox HOME. */
function reportSandboxKeychains() {
  for (const sandbox of roots) {
    if (!sandbox.shim) continue
    const name = sandbox.root.split('/').pop()
    const asked = readLines(sandbox.shim.calls)
    if (asked.length) writeFileSync(join(RESULTS, `${name}-security-shim.log`), `${asked.join('\n')}\n`)
    const counts = {}
    for (const a of asked) counts[a] = (counts[a] ?? 0) + 1
    const grown = existsSync(join(sandbox.home, 'Library', 'Keychains'))
    verdict(`keychain: ${name} made no keychain in its sandbox HOME`, !grown, `security shim answered ${asked.length} call(s)${asked.length ? `: ${JSON.stringify(counts)}` : ''}`)
  }
}

/* ------------------------------------------------------------- main */

async function main() {
  mkdirSync(RESULTS, { recursive: true })
  if (!existsSync(join(REPO, 'out', 'main', 'index.js'))) throw new Error('no build — run `npx electron-vite build`')
  say(`lanes ${LANES.join(', ')}${PREFLIGHT ? ' (PREFLIGHT: no prompt)' : ''}; budgets ${LANES.map((l) => `${l}≤${BUDGET[l]}`).join(', ')}`)
  const keychainsBefore = keychainState()
  try {
    for (const lane of LANES) {
      currentLane = lane
      if (verdicts.some((v) => v.ok === false)) { say(`>>> skipping ${lane}: an earlier lane failed`); break }
      if (lane === 'b1') await laneB1()
      else if (lane === 'b2') await laneB2()
      else if (lane === 'b3') await laneB3({ keepForB4: LANES.includes('b4') && !PREFLIGHT })
      else if (lane === 'b4') await laneB4({ afterB3: LANES.includes('b3') && !PREFLIGHT })
      else if (lane === 'b5') {
        for (const engine of B5_ENGINES) {
          if (verdicts.some((v) => v.ok === false)) break
          if (engine === 'claude') await laneB5Claude()
          else await laneB5Codex()
        }
      }
    }
  } catch (error) {
    if (error instanceof Abort) say(`>>> ABORTED: ${error.message}`)
    else verdict('the harness ran to the end', false, String(error?.stack ?? error))
  } finally {
    removeRealTokenFiles()
    currentLane = 'keychain'
    reportSandboxKeychains()
    const keychainsAfter = keychainState()
    writeFileSync(join(RESULTS, 'keychain-before-after.json'), JSON.stringify({ before: keychainsBefore, after: keychainsAfter }, null, 2))
    verdict(
      'keychain: the search list and the default keychain are what they were before the run',
      keychainsBefore === null ? null : JSON.stringify(keychainsBefore) === JSON.stringify(keychainsAfter),
      keychainsBefore === null ? 'not macOS, or HOME is not the user\'s own' : `default ${keychainsAfter?.defaultKeychain.join(' ')}; ${keychainsAfter?.searchList.length} in the search list`
    )
    writeFileSync(join(RESULTS, 'main-process.log'), redact(stripAnsi(mainLog.join(''))))
    writeFileSync(join(RESULTS, 'transcript.log'), redact(transcript.join('\n')))
    writeFileSync(join(RESULTS, 'verdicts.json'), redact(JSON.stringify({
      lanes: LANES, preflight: PREFLIGHT, budgets: Object.fromEntries(LANES.map((l) => [l, BUDGET[l]])),
      promptsSent: prompts.sent, promptsReserved: prompts.reserved, byLane: prompts.byLane, sends: prompts.sends,
      realTokenFilesLeft: [...realTokenFiles], verdicts
    }, null, 2)))
    const failed = verdicts.filter((v) => v.ok === false)
    for (const sandbox of roots) {
      if (failed.length === 0 && !KEEP) rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      else say(`sandbox kept: ${sandbox.root}`)
    }
    if (realTokenFiles.size) say(`!!! COULD NOT DELETE real-token copies: ${[...realTokenFiles].join(', ')} — delete them by hand`)
    say(`results: ${RESULTS}`)
    say(`prompts sent ${prompts.sent} (reserved ${prompts.reserved})`)
    say(failed.length ? `${failed.length} FAILED of ${verdicts.length}` : `all ${verdicts.filter((v) => v.ok).length} passed${verdicts.some((v) => v.ok === null) ? ` (${verdicts.filter((v) => v.ok === null).length} skipped)` : ''}`)
    process.exitCode = failed.length ? 1 : 0
  }
}

main()
