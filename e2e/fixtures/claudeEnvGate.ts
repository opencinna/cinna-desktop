import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoRoot } from '../playwright.config'

/** The writing and reading half of `claudeEnvGate.cjs`. */
export interface ClaudeEnvGate {
  /** What the app is given as its Claude Path. */
  path: string
  entries(): ClaudeEnvGateEntry[]
  /** Capture mode: the commands to run (argv arrays) when a prompt arrives. Write before sending it. */
  request(commands: string[][], cwd: string): void
  /** Capture mode: what those commands answered, or null until the gate has run them. */
  captured(): ClaudeEnvGateCapture | null
}

export interface ClaudeEnvGateCapture {
  /** The `CINNA_*` names the commands' environment held. */
  names: string[]
  results: { status: number | null; stdout: string; stderr: string }[]
}

export type ClaudeEnvGateEntry =
  | { pid: number; event: 'spawn'; streaming: boolean; names: string[]; missing: string[] }
  | { pid: number; event: 'prompt-forwarded' }
  | { pid: number; event: 'prompt-captured' }
  | { pid: number; event: 'prompt-refused'; missing: string[] }

/**
 * Write the launcher into `dir`; it runs `binary` and lets a prompt through only with every name in `required`.
 * With `capture`, no prompt is ever let through: see `claudeEnvGate.cjs`.
 */
export function writeClaudeEnvGate(dir: string, binary: string, required: readonly string[], options: { capture?: boolean } = {}): ClaudeEnvGate {
  if (/\s/.test(process.execPath)) throw new Error('claudeEnvGate: the node path has whitespace, which a shebang cannot hold')
  const root = realpathSync(dir)
  const path = join(root, 'claude')
  const log = join(root, 'claude-env-gate.jsonl')
  const gate = join(repoRoot, 'e2e', 'fixtures', 'claudeEnvGate.cjs')
  const capture = options.capture ? { request: join(root, 'claude-env-gate-request.json'), result: join(root, 'claude-env-gate-result.json') } : undefined
  writeFileSync(path, `#!${process.execPath}\nrequire(${JSON.stringify(gate)}).run(${JSON.stringify({ binary, required, log, capture })})\n`)
  chmodSync(path, 0o755)
  return {
    path,
    request: (commands, cwd) => {
      if (!capture) throw new Error('claudeEnvGate: not in capture mode')
      writeFileSync(capture.request, JSON.stringify({ commands, cwd }))
    },
    captured: () => capture && existsSync(capture.result) ? JSON.parse(readFileSync(capture.result, 'utf8')) as ClaudeEnvGateCapture : null,
    entries: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ClaudeEnvGateEntry) : []
  }
}
