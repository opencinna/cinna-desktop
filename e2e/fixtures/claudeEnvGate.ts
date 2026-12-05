import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoRoot } from '../playwright.config'

/** The writing and reading half of `claudeEnvGate.cjs`. */
export interface ClaudeEnvGate {
  /** What the app is given as its Claude Path. */
  path: string
  entries(): ClaudeEnvGateEntry[]
}

export type ClaudeEnvGateEntry =
  | { pid: number; event: 'spawn'; streaming: boolean; names: string[]; missing: string[] }
  | { pid: number; event: 'prompt-forwarded' }
  | { pid: number; event: 'prompt-refused'; missing: string[] }

/** Write the launcher into `dir`; it runs `binary` and lets a prompt through only with every name in `required`. */
export function writeClaudeEnvGate(dir: string, binary: string, required: readonly string[]): ClaudeEnvGate {
  if (/\s/.test(process.execPath)) throw new Error('claudeEnvGate: the node path has whitespace, which a shebang cannot hold')
  const root = realpathSync(dir)
  const path = join(root, 'claude')
  const log = join(root, 'claude-env-gate.jsonl')
  const gate = join(repoRoot, 'e2e', 'fixtures', 'claudeEnvGate.cjs')
  writeFileSync(path, `#!${process.execPath}\nrequire(${JSON.stringify(gate)}).run(${JSON.stringify({ binary, required, log })})\n`)
  chmodSync(path, 0o755)
  return {
    path,
    entries: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ClaudeEnvGateEntry) : []
  }
}
