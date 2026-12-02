import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { RUNTIME_PINS } from '../../src/shared/runtimePins'
import { test, expect, type CinnaApp } from '../fixtures/app'
import { writeFakeClaudeCli } from '../fixtures/fakeClaudeCli'

/**
 * The ways to give Cinna an AI source: the first-run Welcome's card list, and
 * the same cards in the "Connect Cinna to AI" dialog that the new-chat
 * screen's "Cinna has no connection to AI yet." notice opens.
 *
 * - A card's accessible name is its title; its sub-line, and "Detected" when
 *   this machine has that source, are its description.
 * - Detection (`local-tools:ai-sources`) is decided before Welcome paints and
 *   never changes after. Claude / ChatGPT count as detected from their desktop
 *   app bundle, a pinned or Settings binary, or the CLI on PATH; Ollama is a
 *   card only when one answers with a model.
 * - A runtime card runs `local-tools:engine-connect` on a `source-connect`
 *   step; a failure stays there with Back / Try again.
 * - The notice shows only while nothing works (`hasWorkingRuntime`).
 *
 * ## The sandbox, made honest
 *
 * The sandbox inherits the developer's PATH — `claude` in `~/.local/bin`,
 * `node_modules/.bin/codex` from `npm`/`make` — which would read as Detected
 * (and as "working") here and not on another machine. So every test that is
 * about detection or the notice first takes each directory holding a `claude`
 * or `codex` off the sandbox PATH ({@link takeCliOffPath}).
 *
 * Desktop apps are planted through `CINNA_DESKTOP_APP_ROOTS`, which replaces
 * `/Applications`, so the developer's own Claude.app never leaks in.
 *
 * Ollama detection probes `OLLAMA_HOST` and then `127.0.0.1:11434`, stopping
 * at the first that answers — so a developer's real Ollama would show a card.
 * `OLLAMA_HOST` points at a fake owned here: one answering with no model (no
 * card, and the real one never reached) or with one model (a card).
 *
 * Never a real sign-in: the Codex test runs a scripted `codex` whose
 * `login status` reads a marker its `codex login` writes; the Claude test has
 * no `claude` anywhere, so its connect fails at the pinned-CLI step (download
 * switched off by the fixture) before any login.
 */

const CARD_NOTE = {
  Claude: 'Requires a paid Claude subscription.',
  ChatGPT: 'Requires a paid ChatGPT subscription.',
  Antigravity: 'Google account; free tiers are very limited.',
  Ollama: 'Runs AI models on this computer.',
  'Cinna Server': "Connect to your organisation's Cinna server.",
  'API key': 'Use a key from Anthropic, OpenAI or Google.'
} as const
type CardName = keyof typeof CARD_NOTE

const NOTICE_TEXT = 'Cinna has no connection to AI yet.'
const CLAUDE_OFF =
  'Set a Claude path in Settings: downloading Claude Code is switched off in this environment.'
const OLLAMA_MODEL = 'qwen3:8b'

/** A fake bundle: the one file detection opens, carrying the vendor's bundle id. */
function plantApp(root: string, bundle: string, bundleId: string): void {
  const contents = join(root, bundle, 'Contents')
  mkdirSync(contents, { recursive: true })
  writeFileSync(
    join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>\n`
  )
}

const roots = mkdtempSync(join(tmpdir(), 'cinna-e2e-apps-'))
function appRoot(name: string, apps: Array<'claude' | 'chatgpt'>): string {
  const dir = join(roots, name)
  mkdirSync(dir, { recursive: true })
  if (apps.includes('claude')) plantApp(dir, 'Claude.app', 'com.anthropic.claudefordesktop')
  if (apps.includes('chatgpt')) plantApp(dir, 'ChatGPT.app', 'com.openai.codex')
  return dir
}

/** An Ollama on a port this spec owns, listing `models`. */
function fakeOllama(models: string[]): Server {
  return createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/version') {
      res.end(JSON.stringify({ version: '0.6.2' }))
      return
    }
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: models.map((id) => ({ name: id, model: id, details: { family: 'qwen3', parameter_size: '8.2B' } })) }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
}

const servers: Server[] = []
/**
 * Filled in `beforeAll`, read by the fixture at launch. One object per
 * describe, so each passes its own app root alongside the Ollama host.
 */
const envs = {
  none: { CINNA_DESKTOP_APP_ROOTS: appRoot('none', []) } as Record<string, string>,
  chatgpt: { CINNA_DESKTOP_APP_ROOTS: appRoot('chatgpt', ['chatgpt']) } as Record<string, string>,
  claude: { CINNA_DESKTOP_APP_ROOTS: appRoot('claude', ['claude']) } as Record<string, string>,
  bothWithOllama: { CINNA_DESKTOP_APP_ROOTS: appRoot('both', ['claude', 'chatgpt']) } as Record<string, string>
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test.beforeAll(async () => {
  const empty = await listen(fakeOllama([]))
  const withModel = await listen(fakeOllama([OLLAMA_MODEL]))
  envs.none.OLLAMA_HOST = empty
  envs.chatgpt.OLLAMA_HOST = empty
  envs.claude.OLLAMA_HOST = empty
  envs.bothWithOllama.OLLAMA_HOST = withModel
})

test.afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  rmSync(roots, { recursive: true, force: true })
})

/** The card list, on Welcome or inside the dialog (`scope`). */
function cards(scope: Page | Locator): Locator {
  return scope.getByRole('list', { name: 'AI sources' })
}

function card(scope: Page | Locator, name: CardName): Locator {
  return cards(scope).getByRole('button', { name, exact: true })
}

/** What a card's description reads: its sub-line, plus "Detected" when found. */
function described(name: CardName, detected: boolean): string {
  return detected ? `${CARD_NOTE[name]} Detected` : CARD_NOTE[name]
}

const welcome = (page: Page): Locator => page.getByText('Welcome to Cinna', { exact: true })
const notice = (page: Page): Locator => page.getByRole('region', { name: 'AI connection' })
const newChatHeading = (page: Page): Locator =>
  page.getByRole('heading', { level: 1, name: 'What can I help with?' })

/**
 * Rewrite the sandbox's rc files with a PATH that has no directory holding a
 * `claude` or `codex` (plus `prepend`, when given), and restart so the login
 * shell the app reads its environment from picks it up. Called on Welcome, it
 * restarts on Welcome: first run was not finished.
 */
async function takeCliOffPath(cinna: CinnaApp, prepend?: string): Promise<void> {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter((dir) =>
    ['claude', 'codex'].every((name) => {
      try {
        accessSync(join(dir, name), constants.X_OK)
        return false
      } catch {
        return true
      }
    })
  )
  const path = [...(prepend ? [prepend] : []), ...dirs].join(delimiter)
  for (const profile of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) {
    writeFileSync(join(cinna.sandbox.home, profile), `export PATH=${JSON.stringify(path)}\n`)
  }
  await cinna.relaunch()
}

/**
 * A scripted `codex`, named through the explicit Codex path (the fixture has
 * the download switched off). `login status` answers from a marker file —
 * "Logged in using ChatGPT" once it exists, "Not logged in" before — and
 * `codex login` writes it, standing in for the browser sign-in. Every call's
 * arguments are appended to `calls`.
 */
function installScriptedCodex(cinna: CinnaApp, { signedIn }: { signedIn: boolean }): { path: string; calls: string } {
  const dir = join(cinna.sandbox.home, 'scripted-codex')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'codex')
  const marker = join(dir, 'signed-in')
  const calls = join(dir, 'calls.log')
  if (signedIn) writeFileSync(marker, '')
  writeFileSync(
    path,
    `#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2).join(' ')
appendFileSync(${JSON.stringify(calls)}, args + '\\n')
if (args === '--version') { console.log(${JSON.stringify(RUNTIME_PINS.codex.versionOutput)}); process.exit(0) }
if (args === 'login status') {
  if (existsSync(${JSON.stringify(marker)})) { console.error('Logged in using ChatGPT'); process.exit(0) }
  console.error('Not logged in'); process.exit(1)
}
if (args === 'login') { writeFileSync(${JSON.stringify(marker)}, ''); console.error('Successfully logged in'); process.exit(0) }
process.exit(2)
`,
    { mode: 0o755 }
  )
  return { path, calls }
}

/** Every card, in order, with what each says. */
async function expectCards(scope: Page | Locator, expected: Array<[CardName, boolean]>): Promise<void> {
  await expect(cards(scope).getByRole('button')).toHaveCount(expected.length)
  for (const [i, [name, detected]] of expected.entries()) {
    const button = cards(scope).getByRole('button').nth(i)
    await expect(button).toHaveAccessibleName(name)
    await expect(button).toHaveAccessibleDescription(described(name, detected))
  }
}

test.describe('nothing on this machine', () => {
  test.use({ env: envs.none })

  test('Welcome lists the five cards, none Detected, and no Ollama card', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    await expect(welcome(cinna.page)).toBeVisible()
    await expectCards(cinna.page, [
      ['Claude', false],
      ['ChatGPT', false],
      ['Antigravity', false],
      ['Cinna Server', false],
      ['API key', false]
    ])
    await expect(cinna.page.getByRole('button', { name: 'Skip for now', exact: true })).toBeVisible()
    // Main's own answer, beside what the cards show.
    expect(await cinna.page.evaluate(() => window.api.localTools.aiSources())).toEqual({
      engines: { claude: { detected: false }, codex: { detected: false }, antigravity: { detected: false } },
      ollama: { detected: false, host: null, model: null }
    })
  })

  test('skipped with nothing working: the notice offers Connect, which opens the same cards in a dialog that Close shuts', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    await cinna.skipOnboarding()
    const page = cinna.page
    await expect(newChatHeading(page)).toBeVisible()
    await expect(notice(page).getByText(NOTICE_TEXT, { exact: true })).toBeVisible()
    await expect(notice(page).getByRole('button')).toHaveText(['Connect'])

    await notice(page).getByRole('button', { name: 'Connect', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Connect Cinna to AI' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Connect Cinna to AI', { exact: true })).toBeVisible()
    await expectCards(dialog, [
      ['Claude', false],
      ['ChatGPT', false],
      ['Antigravity', false],
      ['Cinna Server', false],
      ['API key', false]
    ])
    await expect(dialog.getByRole('button', { name: 'Skip for now' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    // Close changed nothing: the notice is still the way in.
    await expect(notice(page).getByText(NOTICE_TEXT, { exact: true })).toBeVisible()
  })

  test('an enabled API key makes the notice go; the same key switched off brings it back', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    await cinna.skipOnboarding()
    const page = cinna.page
    await expect(notice(page).getByText(NOTICE_TEXT, { exact: true })).toBeVisible()
    const id = await page.evaluate(async () => {
      // Never called: the notice only asks whether a usable credential exists.
      const { id } = await window.api.providers.upsert({ type: 'openai', name: 'OpenAI', apiKey: 'e2e-openai-key', enabled: true })
      return id
    })
    await page.reload()
    await expect(newChatHeading(page)).toBeVisible()
    // The Default runtime is OpenCode, so the credential settles it with no CLI asked.
    expect(await page.evaluate(() => window.api.engine.defaultRuntime().then((d) => d.engine))).toBe('opencode')
    await expect(notice(page)).toHaveCount(0)

    // Control: the same key switched off is no credential to run on.
    await page.evaluate((providerId) => window.api.providers.upsert({ id: providerId, type: 'openai', name: 'OpenAI', enabled: false }), id)
    expect(
      (await page.evaluate(() => window.api.providers.list())).map((p) => ({ enabled: p.enabled, hasApiKey: p.hasApiKey }))
    ).toEqual([{ enabled: false, hasApiKey: true }])
    await page.reload()
    await expect(notice(page).getByText(NOTICE_TEXT, { exact: true })).toBeVisible()
  })

  test('a signed-in codex already works: no notice', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    await cinna.skipOnboarding()
    const page = cinna.page
    await expect(notice(page).getByText(NOTICE_TEXT, { exact: true })).toBeVisible()
    const codex = installScriptedCodex(cinna, { signedIn: true })
    await page.evaluate((path) => window.api.settings.set('localAgentsCodexPath', path), codex.path)
    await expect.poll(() => page.evaluate(() => window.api.localTools.codexAuth())).toEqual({ state: 'logged_in', method: 'chatgpt' })
    // A fresh renderer, so the notice judges the scripted binary rather than
    // the login answer it cached before the path was set.
    await page.reload()
    await expect(newChatHeading(page)).toBeVisible()
    // Codex is not the Default runtime: a login is enough on its own.
    expect(await page.evaluate(() => window.api.engine.defaultRuntime().then((d) => d.engine))).toBe('opencode')
    await expect(notice(page)).toHaveCount(0)

    // Control: without the Codex path (no binary, so `unknown` is no login) it is back.
    await page.evaluate(() => window.api.settings.set('localAgentsCodexPath', ''))
    await page.reload()
    await expect(notice(page).getByText(NOTICE_TEXT, { exact: true })).toBeVisible()
  })
})

test.describe('ChatGPT installed', () => {
  test.use({ env: envs.chatgpt })

  test('its card reads Detected, and only its card', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    await expect(welcome(cinna.page)).toBeVisible()
    await expectCards(cinna.page, [
      ['Claude', false],
      ['ChatGPT', true],
      ['Antigravity', false],
      ['Cinna Server', false],
      ['API key', false]
    ])
    expect((await cinna.page.evaluate(() => window.api.localTools.aiSources())).engines).toEqual({
      claude: { detected: false },
      codex: { detected: true },
      antigravity: { detected: false }
    })
  })

  test('the ChatGPT card signs in, makes Codex the default, and first run goes on to the first agent’s name', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    const page = cinna.page
    await expect(welcome(page)).toBeVisible()
    const codex = installScriptedCodex(cinna, { signedIn: false })
    await page.evaluate(async (path) => {
      await window.api.settings.set('localAgentsCodexPath', path)
      // An explicit-engine default, as the API-key path makes: a chat runs on
      // its mode's engine first, so connecting has to move it.
      await window.api.chatModes.upsert({ name: 'Default', engine: 'opencode', providerId: null, isDefault: true })
    }, codex.path)
    await expect.poll(() => page.evaluate(() => window.api.localTools.codexAuth())).toEqual({ state: 'logged_out' })

    await card(page, 'ChatGPT').click()

    // Connected: the shell, switched to Agents, with Add an agent at its name step.
    const form = page.getByRole('dialog', { name: 'Welcome to Cinna!' })
    await expect(form).toBeVisible()
    await expect(welcome(page)).toHaveCount(0)
    const name = form.getByLabel('Name')
    await expect(name).toHaveValue('My Personal Assistant')
    await expect(name).toBeFocused()
    expect(await name.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 'My Personal Assistant'.length])
    await expect(page.getByRole('button', { name: 'Create a local agent' })).toBeVisible()

    // The connect's sign-in step ran — the login was not already there.
    expect(readFileSync(codex.calls, 'utf8').split('\n')).toContain('login')
    expect(await page.evaluate(() => window.api.localTools.codexAuth())).toEqual({ state: 'logged_in', method: 'chatgpt' })
    expect(await page.evaluate(() => window.api.settings.getAll().then((s) => s.localAgentsDefaultEngine))).toBe('codex')
    const modes = await page.evaluate(() => window.api.chatModes.list())
    expect(modes.filter((m) => m.isDefault).map((m) => ({ name: m.name, engine: m.engine, providerId: m.providerId }))).toEqual([
      { name: 'Codex', engine: 'codex', providerId: null }
    ])
  })
})

test.describe('Claude Desktop installed', () => {
  test.use({ env: envs.claude })

  test('its card reads Detected; with no Claude Code to be had the connect fails on its step, Try again fails the same, Back returns to the cards', async ({ cinna }) => {
    // No `claude` on the sandbox PATH, so the pinned-CLI step can only
    // download — which the fixture has switched off. That failure comes
    // before the login probe, so no sign-in can start on any machine.
    await takeCliOffPath(cinna)
    const page = cinna.page
    await expect(welcome(page)).toBeVisible()
    await expectCards(page, [
      ['Claude', true],
      ['ChatGPT', false],
      ['Antigravity', false],
      ['Cinna Server', false],
      ['API key', false]
    ])

    await card(page, 'Claude').click()
    await expect(page.getByText("Couldn't connect Claude", { exact: true })).toBeVisible()
    await expect(page.getByRole('alert')).toHaveText(CLAUDE_OFF)
    await expect(cards(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Skip for now' })).toHaveCount(0)

    await page.getByRole('button', { name: 'Try again', exact: true }).click()
    await expect(page.getByText("Couldn't connect Claude", { exact: true })).toBeVisible()
    await expect(page.getByRole('alert')).toHaveText(CLAUDE_OFF)
    await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeEnabled()

    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(welcome(page)).toBeVisible()
    await expect(card(page, 'Claude')).toHaveAccessibleDescription(described('Claude', true))
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect(await page.evaluate(() => window.api.settings.getAll().then((s) => s.localAgentsDefaultEngine))).not.toBe('claude')
  })
})

test.describe('a saved Claude login the server refuses', () => {
  test.use({ env: envs.claude })

  test('the Claude card verifies the saved login with one prompt, signs in when it is refused, then makes Claude the default', async ({ cinna }) => {
    // `claude auth status` reads the local credential only, so a revoked or
    // expired login still reads "logged in"; the connect proves it with one
    // real request. The scripted `claude` (named through the Claude path; the
    // download is off) refuses every prompt while the marker exists, as the
    // real CLI does on a dead login, and its `auth login` removes the marker.
    await takeCliOffPath(cinna)
    const page = cinna.page
    await expect(welcome(page)).toBeVisible()
    const dead = join(cinna.sandbox.root, 'dead-claude-login')
    writeFileSync(dead, '')
    const fake = writeFakeClaudeCli(cinna, {
      models: [
        { value: 'default', displayName: 'Default', description: 'fake', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
        { value: 'haiku', displayName: 'Haiku', description: 'fake', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }
      ],
      reply: 'OK',
      deadLoginMarker: dead
    })
    await page.evaluate((path) => window.api.settings.set('localAgentsClaudePath', path), fake.path)
    await expect.poll(() => page.evaluate(() => window.api.localTools.claudeAuth().then((a) => a.state))).toBe('logged_in')

    await card(page, 'Claude').click()

    // Connected: first run goes on to the first agent's name.
    const form = page.getByRole('dialog', { name: 'Welcome to Cinna!' })
    await expect(form).toBeVisible({ timeout: 60_000 })
    await expect(welcome(page)).toHaveCount(0)

    // The verify's prompt went first, on the cheapest model, and was refused;
    // the sign-in ran because of it, not because the probe said logged out.
    expect(fake.prompts()).toEqual(['Reply with OK.'])
    expect(fake.controls('set_model').map((entry) => entry.message?.request?.model)).toContain('haiku')
    const order = fake.log().flatMap((entry) =>
      entry.dir === 'argv' && entry.args?.[0] === 'auth' ? ['auth login'] : entry.dir === 'in' && entry.message?.type === 'user' ? ['prompt'] : [])
    expect(order).toEqual(['prompt', 'auth login'])
    expect(existsSync(dead)).toBe(false)
    expect(await page.evaluate(() => window.api.localTools.claudeAuth().then((a) => a.state))).toBe('logged_in')
    expect(await page.evaluate(() => window.api.settings.getAll().then((s) => s.localAgentsDefaultEngine))).toBe('claude')
  })
})

test.describe('a login a refused turn marked rejected', () => {
  test.use({ env: envs.claude })

  const MODELS = [
    { value: 'default', displayName: 'Default', description: 'fake', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
    { value: 'haiku', displayName: 'Haiku', description: 'fake', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }
  ]
  const authState = (cinna: CinnaApp) => cinna.page.evaluate(() => window.api.localTools.claudeAuth().then((a) => a.state))
  const marks = (cinna: CinnaApp): Record<string, unknown> => {
    try {
      return JSON.parse(readFileSync(join(cinna.sandbox.userData, 'engine-login-marks.json'), 'utf8'))
    } catch {
      return {}
    }
  }

  /** A saved subscription login the server refuses, and one turn on it that gets refused. */
  async function refuseOneTurn(cinna: CinnaApp): Promise<void> {
    await takeCliOffPath(cinna)
    await cinna.skipOnboarding()
    const dead = join(cinna.sandbox.root, 'dead-claude-login')
    writeFileSync(dead, '')
    // The saved login's file: the mark's fingerprint is taken from it (an absent file cannot be told apart from a new one).
    mkdirSync(join(cinna.sandbox.home, '.claude'), { recursive: true })
    writeFileSync(join(cinna.sandbox.home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"dead"}}')
    const fake = writeFakeClaudeCli(cinna, { models: MODELS, reply: 'OK', deadLoginMarker: dead })
    await cinna.page.evaluate(async (path) => {
      await window.api.settings.set('localAgentsClaudePath', path)
      await window.api.settings.set('localAgentsDefaultEngine', 'claude')
    }, fake.path)
    await expect.poll(() => authState(cinna)).toBe('logged_in')
    const composer = cinna.page.getByRole('combobox', { name: 'Type a message...', exact: true })
    await composer.fill('hello')
    await composer.press('Enter')
    // The refusal is what marks the login: the local status said logged in until now.
    await expect.poll(() => authState(cinna), { timeout: 60_000 }).toBe('logged_out')
  }

  test('the mark survives a restart, stays through an unrelated credential, and ends when the credential file changes', async ({ cinna }) => {
    await refuseOneTurn(cinna)
    await expect.poll(() => Object.keys(marks(cinna))).toEqual(['claude'])

    // Wait for the fingerprint behind the mark, then backdate it past the 60 s settle window (a
    // later launch): a restart inside the window would adopt the next credential write as the same login.
    await expect.poll(() => (marks(cinna).claude as { fingerprint?: string | null } | undefined)?.fingerprint ?? null).not.toBeNull()
    const marksFile = join(cinna.sandbox.userData, 'engine-login-marks.json')
    const stored = JSON.parse(readFileSync(marksFile, 'utf8'))
    stored.claude.markedAt -= 3_600_000
    writeFileSync(marksFile, JSON.stringify(stored))

    // Restart: the old, memory-only mark came back green here.
    await cinna.relaunch()
    await expect.poll(() => authState(cinna)).toBe('logged_out')
    expect(Object.keys(marks(cinna))).toEqual(['claude'])

    // An unrelated settings change: an enabled API key is not a new Claude login.
    await cinna.page.evaluate(() => window.api.providers.upsert({ type: 'openai', name: 'OpenAI', apiKey: 'e2e-openai-key', enabled: true }))
    await cinna.page.reload()
    await expect.poll(() => authState(cinna)).toBe('logged_out')
    expect(Object.keys(marks(cinna))).toEqual(['claude'])

    // A login made again outside the app rewrites the credential file under HOME. The
    // scripted `claude` keeps no such file, so the test writes the one the fingerprint
    // reads (mtime + size); the verdict comes from the fake's `auth status`, logged in.
    writeFileSync(join(cinna.sandbox.home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"outside-login-rewritten"}}')
    // An unforced read compares the credential at most every 30 s; Settings' refresh is the forced one.
    await expect.poll(async () => {
      await cinna.page.evaluate(() => window.api.localTools.refresh())
      return authState(cinna)
    }).toBe('logged_in')
    await expect.poll(() => Object.keys(marks(cinna))).toEqual([])
  })
})

test.describe('the smallest window', () => {
  test.use({ env: envs.bothWithOllama })

  test('at 800×600 the Welcome panel with all six cards, Ollama included, fits the window and Skip for now shows', async ({ cinna }) => {
    await takeCliOffPath(cinna)
    const page = cinna.page
    await expect(welcome(page)).toBeVisible()
    await expectCards(page, [
      ['Claude', true],
      ['ChatGPT', true],
      ['Antigravity', false],
      ['Ollama', true],
      ['Cinna Server', false],
      ['API key', false]
    ])

    // The real window at the app's minimum size, not an emulated viewport.
    await cinna.electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      win?.setSize(800, 600)
    })
    await expect.poll(() => page.evaluate(() => [window.outerWidth, window.outerHeight])).toEqual([800, 600])
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))

    // The panel: the card list's frame, header to Skip for now.
    const panel = page.locator('div.rounded-xl').filter({ has: cards(page) })
    await expect(panel).toHaveCount(1)
    const box = await panel.boundingBox()
    expect(box, 'the panel is laid out').toBeTruthy()
    expect(box!.y).toBeGreaterThanOrEqual(0)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height)
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width)

    // Every card shows whole: the list does not have to scroll at this size.
    const list = cards(page)
    expect(await list.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true)
    const listBox = (await list.boundingBox())!
    for (const button of await list.getByRole('button').all()) {
      const b = (await button.boundingBox())!
      expect(b.y).toBeGreaterThanOrEqual(listBox.y)
      expect(b.y + b.height).toBeLessThanOrEqual(listBox.y + listBox.height + 0.5)
    }

    const skip = page.getByRole('button', { name: 'Skip for now', exact: true })
    await expect(skip).toBeInViewport({ ratio: 1 })
    const skipBox = (await skip.boundingBox())!
    expect(skipBox.y + skipBox.height).toBeLessThanOrEqual(box!.y + box!.height)
    test.info().annotations.push({
      type: 'layout',
      description: `viewport ${viewport.width}×${viewport.height}, panel y=${Math.round(box!.y)} h=${Math.round(box!.height)}`
    })
  })
})
