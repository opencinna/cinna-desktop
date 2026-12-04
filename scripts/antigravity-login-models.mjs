#!/usr/bin/env node
/**
 * Lists the models the developer's own Antigravity login offers and rewrites
 * `src/main/agents/drivers/acp/contracts/snapshots/antigravity-login-models.json`
 * (`make antigravity-models`).
 *
 * **Promptless — nothing is billed.** The pinned ACP server is started in a
 * throwaway folder on the user's real home (the keychain login), asked to
 * `initialize` and open one `session/new`, and stopped. No `session/prompt`,
 * no `authenticate` (a logged-out home fails `session/new` instead of opening
 * a browser), no logout.
 *
 * Why it exists: Google retires models under a login without a server update,
 * and the contract (`make contract ENGINE=antigravity`) runs on a fake gateway
 * whose models are its own, so it cannot see that. `antigravityLoginModels.test.ts`
 * checks the ids Cinna hard-codes against the file this writes.
 *
 * `--api-key` (`make antigravity-models AUTH=api-key`) lists what a Gemini API
 * key offers instead, the login the vault lanes use: `GEMINI_API_KEY` from the
 * environment, else the repo `.env` (never printed), a throwaway `HOME` so the
 * keychain login is not read, and `authenticate {methodId: 'gemini-api-key'}`
 * before `session/new`. It writes `antigravity-api-key-models.json`, which the
 * same test checks the `scripts/vault/` lanes' ids against.
 *
 * The server: `CINNA_ANTIGRAVITY_PATH`, else the pinned copy in
 * `~/.cache/cinna-runtimes/antigravity-<pin>/` (`scripts/install-runtime.mjs`).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pins = readFileSync(join(root, 'src/shared/runtimePins.ts'), 'utf8')
const pin = /const ANTIGRAVITY_CLI = '([^']+)'/.exec(pins)?.[1]
if (!pin) throw new Error('ANTIGRAVITY_CLI not found in src/shared/runtimePins.ts')
const server = process.env.CINNA_ANTIGRAVITY_PATH || join(homedir(), '.cache', 'cinna-runtimes', `antigravity-${pin}`, 'agy_acp_server.par')
if (!existsSync(server)) {
  console.error(`No Antigravity server at ${server}. Run: node scripts/install-runtime.mjs antigravity`)
  process.exit(2)
}

const apiKeyMode = process.argv.includes('--api-key')
function readGeminiKey() {
  if (process.env.GEMINI_API_KEY?.trim()) return process.env.GEMINI_API_KEY.trim()
  const envFile = join(root, '.env')
  const line = existsSync(envFile) ? readFileSync(envFile, 'utf8').split('\n').find((l) => /^\s*GEMINI_API_KEY\s*=/.test(l)) : undefined
  const value = line?.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '') ?? ''
  if (!value) {
    console.error('No GEMINI_API_KEY in the environment or the repo .env')
    process.exit(2)
  }
  return value
}
const apiKey = apiKeyMode ? readGeminiKey() : ''
/** Never print the key, even inside the server's own log. */
const redact = (text) => (apiKey ? String(text).split(apiKey).join('<GEMINI_API_KEY>') : String(text))

const cwd = mkdtempSync(join(tmpdir(), 'cinna-agy-models-'))
// API-key mode: a throwaway home, so the developer's keychain login cannot answer instead of the key.
const env = apiKeyMode ? { ...process.env, HOME: cwd, GEMINI_API_KEY: apiKey } : process.env
const child = spawn(server, process.platform === 'linux' ? ['--uid='] : [], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
const waiting = new Map()
// The server's log, kept only to explain a failure.
let stderr = ''
child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
// A server that dies or never starts fails every pending request at once, not after its timeout.
let gone = null
const failAll = (error) => { gone = error; for (const [, settle] of waiting) settle({ error: { message: error } }); waiting.clear() }
child.on('error', (err) => failAll(`could not start the server: ${err.message}`))
child.on('exit', (code, signal) => failAll(`the server exited (${signal ?? code})`))
child.stdin.on('error', () => {}) // EPIPE after an early exit; the exit handler says why
let buffer = ''
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id !== undefined && !message.method && waiting.has(message.id)) {
      waiting.get(message.id)(message)
      waiting.delete(message.id)
    }
  }
})
let nextId = 1
function request(method, params, ms = 120_000) {
  if (gone) return Promise.resolve({ error: { message: gone } })
  const id = nextId++
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), ms)
    waiting.set(id, (message) => { clearTimeout(timer); resolve(message) })
  })
}

try {
  await request('initialize', { protocolVersion: 1, clientInfo: { name: 'cinna-model-listing', version: '1' }, clientCapabilities: {} })
  if (apiKeyMode) {
    const auth = await request('authenticate', { methodId: 'gemini-api-key' })
    if (auth.error) throw new Error(redact(`authenticate gemini-api-key failed: ${JSON.stringify(auth.error)}\n${stderr.slice(-1500)}`))
  }
  const created = await request('session/new', { cwd, mcpServers: [] })
  if (created.error) throw new Error(redact(`session/new failed (logged out?): ${JSON.stringify(created.error)}\n${stderr.slice(-1500)}`))
  const result = created.result ?? {}
  // The flat per-variant ids live in the superseded `models` field; `configOptions`
  // groups them into one `model` value plus a `thinking_level` select.
  const models = (result.models?.availableModels ?? [])
    .map((m) => ({ id: m.modelId, name: m.name }))
    .sort((a, b) => a.id.localeCompare(b.id))
  if (models.length === 0) throw new Error('session/new listed no models')
  const options = (result.configOptions ?? []).filter((o) => o.id === 'model' || o.category === 'thought_level')
  const snapshot = {
    note: apiKeyMode
      ? 'Models a Gemini API key (the vault lanes\' login) offered on a promptless session/new. Written by `make antigravity-models AUTH=api-key`; checked by antigravityLoginModels.test.ts.'
      : 'Models the developer\'s own Antigravity login (oauth) offered on a promptless session/new. Written by `make antigravity-models`; checked by antigravityLoginModels.test.ts.',
    server: pin,
    listedOn: new Date().toISOString().slice(0, 10),
    defaultModel: result.models?.currentModelId ?? null,
    models,
    grouped: options.map((o) => ({ id: o.id, currentValue: o.currentValue, values: (o.options ?? []).map((v) => v.value) }))
  }
  const out = join(root, 'src/main/agents/drivers/acp/contracts/snapshots', apiKeyMode ? 'antigravity-api-key-models.json' : 'antigravity-login-models.json')
  writeFileSync(out, JSON.stringify(snapshot, null, 2) + '\n')
  console.log(`default ${snapshot.defaultModel}`)
  for (const model of models) console.log(`${model.id}\t${model.name}`)
  console.log(`wrote ${out.slice(root.length + 1)}`)
} finally {
  child.stdin.end()
  child.kill()
  rmSync(cwd, { recursive: true, force: true })
}
// Nothing the server left behind may hold the process open.
process.exit(0)
