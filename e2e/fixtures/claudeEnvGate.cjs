/**
 * A stand-in for the `claude` binary that lets a billed spec see the environment the engine **really gets**, and
 * refuses to pass a prompt on when the required variables are not in it (fail-closed: no prompt, no billed request).
 *
 * `claudeEnvGate.ts` writes a launcher that calls {@link run}; the app is pointed at it as its Claude Path. It starts
 * the real binary with the same arguments and environment. When a required variable is missing or empty, every
 * stream-json line except a prompt (`type: "user"`) still passes (`--version`, probes, control requests); the first
 * prompt, or a line it cannot read, kills the binary and exits 97.
 *
 * The log holds one JSON object per line: variable **names** only, never a value or an argument.
 *
 * **Capture mode** (`capture`, opt-in, for a spec that must bill nothing): no prompt is ever passed on. On the first
 * one the gate kills the binary, runs the commands of `capture.request` with its own environment minus every
 * `CINNA_CREDENTIALS_*` name (while the app and its broker are alive), writes exit code, stdout and stderr to
 * `capture.result` and exits 97. Fail-closed three ways: only a stream-json session, `--version` and `auth status`
 * are started at all (and the last two get no stdin); only `control_*` and `keep_alive` lines are written to it; and
 * it is started with a dummy key and a dead `ANTHROPIC_BASE_URL`, so nothing it does itself can reach Anthropic.
 */
const { spawn, spawnSync } = require('node:child_process')
const { appendFileSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
const { constants } = require('node:os')

const REFUSED = 97

const CAPTURE_LINES = ['control_request', 'control_response', 'control_cancel_request', 'keep_alive']

/** The environment a capture-mode binary gets: nothing it sends can be authorized or can arrive. */
function deadEnv() {
  const env = { ...process.env, ANTHROPIC_API_KEY: 'sk-ant-e2e-dummy', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }
  for (const key of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete env[key]
  return env
}

function runCaptured({ request, result }) {
  const { commands, cwd } = JSON.parse(readFileSync(request, 'utf8'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CINNA_CREDENTIALS_')))
  const results = commands.map(([command, ...args]) => {
    const ran = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: ran.status, stdout: ran.stdout || '', stderr: `${ran.stderr || ''}${ran.error ? String(ran.error) : ''}` }
  })
  const names = Object.keys(env).filter((key) => key.startsWith('CINNA_') && env[key]).sort()
  writeFileSync(`${result}.tmp`, JSON.stringify({ names, results }), { mode: 0o600 })
  renameSync(`${result}.tmp`, result)
}

function run({ binary, required, log, capture }) {
  const argv = process.argv.slice(2)
  const names = Object.keys(process.env).filter((key) => key.startsWith('CINNA_') && process.env[key]).sort()
  const missing = required.filter((key) => !process.env[key])
  // Synchronous, so the entry is on disk before anything else happens.
  const note = (entry) => appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
  const streaming = argv.some((a, i) => a === '--input-format=stream-json' || (a === '--input-format' && argv[i + 1] === 'stream-json'))
  note({ event: 'spawn', streaming, names, missing })
  const refuse = (child) => {
    note({ event: 'prompt-refused', missing })
    if (child) child.kill('SIGKILL')
    process.stderr.write(capture && missing.length === 0 ? 'claudeEnvGate: capture mode, nothing is sent\n' : `claudeEnvGate: refusing to send a prompt, the environment lacks ${missing.join(', ')}\n`)
    process.exit(REFUSED)
  }
  // A one-shot prompt in the arguments cannot be filtered: not started at all.
  if ((capture || missing.length > 0) && !streaming && argv.some((a) => a === '-p' || a === '--print')) refuse(null)
  const probe = (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) || (argv[0] === 'auth' && argv[1] === 'status')
  if (capture && !streaming && !probe) refuse(null)

  const child = spawn(binary, argv, { stdio: ['pipe', 'inherit', 'inherit'], ...(capture ? { env: deadEnv() } : {}) })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  child.on('error', () => process.exit(1))
  child.on('exit', (code, signal) => process.exit(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)))
  child.stdin.on('error', () => {})

  const forward = (line, end) => {
    if (line.trim() !== '') {
      let type = null
      try { type = JSON.parse(line).type } catch { /* unreadable */ }
      if (capture) {
        if (type === 'user' && missing.length === 0) {
          note({ event: 'prompt-captured' })
          child.kill('SIGKILL')
          runCaptured(capture)
          process.exit(REFUSED)
        }
        if (!CAPTURE_LINES.includes(type)) refuse(child)
      }
      if (missing.length > 0 && (typeof type !== 'string' || type === 'user')) refuse(child)
      if (type === 'user') note({ event: 'prompt-forwarded' })
    }
    child.stdin.write(line + end)
  }
  // A capture-mode probe reads nothing: piped text is a prompt to a one-shot run.
  if (capture && !streaming) {
    child.stdin.end()
    return
  }
  let pending = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    for (const line of lines) forward(line, '\n')
  })
  process.stdin.on('end', () => {
    if (pending !== '') forward(pending, '')
    child.stdin.end()
  })
}

module.exports = { run, REFUSED }
