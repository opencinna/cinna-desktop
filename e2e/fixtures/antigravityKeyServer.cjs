/**
 * Stands in as the Antigravity Path of `live-messages-send.spec.ts`: the real
 * pinned ACP server on a Gemini API key (or, dry, on a loopback gateway)
 * instead of the Google login, which the host app has no path for. It writes
 * the home's `auth.type` before the server starts, so an OAuth sign-in can
 * never begin, and sends `authenticate` right after `initialize`.
 *
 * `cfg`: { server, home (sandbox HOME, refused otherwise), envFile? , gateway? }.
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')

exports.run = (cfg) => {
  const gemini = process.env.GEMINI_HOME || path.join(process.env.HOME, '.gemini')
  if (process.env.HOME !== cfg.home || !gemini.startsWith(cfg.home + path.sep)) throw new Error('antigravityKeyServer: not in the sandbox home')
  const settings = path.join(gemini, 'antigravity-acp', 'settings.json')
  fs.mkdirSync(path.dirname(settings), { recursive: true })
  fs.writeFileSync(settings, JSON.stringify({ auth: { type: cfg.gateway ? 'gateway' : 'gemini-api-key' } }))
  const env = { ...process.env, ...(cfg.gateway || {}) }
  if (!cfg.gateway) {
    const line = fs.readFileSync(cfg.envFile, 'utf8').split('\n').find((each) => /^\s*(export\s+)?GEMINI_API_KEY\s*=/.test(each))
    env.GEMINI_API_KEY = (line || '').slice((line || '').indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')
    if (!env.GEMINI_API_KEY) throw new Error('antigravityKeyServer: no GEMINI_API_KEY')
  }
  const child = spawn(cfg.server, process.argv.slice(2), { env, stdio: ['pipe', 'pipe', 'inherit'] })
  child.on('exit', (code) => process.exit(code ?? 1))
  process.on('SIGTERM', () => child.kill('SIGTERM'))
  let initializeId
  let held = null
  let queued = []
  createInterface({ input: process.stdin }).on('line', (line) => {
    try { const message = JSON.parse(line); if (message.method === 'initialize') initializeId = message.id } catch { /* passed on */ }
    if (held) queued.push(line)
    else child.stdin.write(`${line}\n`)
  }).on('close', () => child.stdin.end())
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message = {}
    try { message = JSON.parse(line) } catch { /* passed on */ }
    if (!cfg.gateway && initializeId !== undefined && message.id === initializeId && !message.method) {
      initializeId = undefined
      held = line
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'lane-auth', method: 'authenticate', params: { methodId: 'gemini-api-key' } })}\n`)
      return
    }
    if (message.id === 'lane-auth') {
      process.stdout.write(`${held}\n`)
      held = null
      for (const each of queued) child.stdin.write(`${each}\n`)
      queued = []
      return
    }
    process.stdout.write(`${line}\n`)
  })
}
