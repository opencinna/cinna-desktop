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
 */
const { spawn } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const { constants } = require('node:os')

const REFUSED = 97

function run({ binary, required, log }) {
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
    process.stderr.write(`claudeEnvGate: refusing to send a prompt, the environment lacks ${missing.join(', ')}\n`)
    process.exit(REFUSED)
  }
  // A one-shot prompt in the arguments cannot be filtered: not started at all.
  if (missing.length > 0 && !streaming && argv.some((a) => a === '-p' || a === '--print')) refuse(null)

  const child = spawn(binary, argv, { stdio: ['pipe', 'inherit', 'inherit'] })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  child.on('error', () => process.exit(1))
  child.on('exit', (code, signal) => process.exit(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)))
  child.stdin.on('error', () => {})

  const forward = (line, end) => {
    if (line.trim() !== '') {
      let type = null
      try { type = JSON.parse(line).type } catch { /* unreadable */ }
      if (missing.length > 0 && (typeof type !== 'string' || type === 'user')) refuse(child)
      if (type === 'user') note({ event: 'prompt-forwarded' })
    }
    child.stdin.write(line + end)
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
