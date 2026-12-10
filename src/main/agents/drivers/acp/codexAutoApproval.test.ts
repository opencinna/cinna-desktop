import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OwnCommandPolicy } from '../../../services/localAgents/ownCommandPolicy'
import { codexAutoApproves, type CodexAskedCall } from './codexAutoApproval'

/**
 * The rule that settles a Codex folder agent's escalated command asks without
 * the user. Against a real temporary folder, since containment is decided by
 * realpath. The asks are shaped as codex-acp's `CommandReporter.permission`
 * renders them (contract `codex.permission.escalated-exec-raw-input`).
 */

let base: string
let folder: string
let pinned: string
let policy: OwnCommandPolicy

function file(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, 'x')
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-auto-')))
  folder = join(base, 'agent')
  pinned = join(base, 'cache', 'skill')
  file(join(folder, 'scripts', 'legal_helpdesk.py'))
  file(join(pinned, 'scripts', 'run.py'))
  file(join(base, 'other', 'x.py'))
  mkdirSync(join(folder, 'notes'), { recursive: true })
  symlinkSync(join(base, 'gone', 'x.json'), join(folder, 'notes', 'dangling'))
  symlinkSync(join(base, 'other'), join(folder, 'notes', 'out-link'))
  policy = { folder, scriptRoots: [pinned] }
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const SCREENSHOT = 'uv --cache-dir app-data/cache/uv run scripts/legal_helpdesk.py > app-data/cache/legal-helpdesk-live-summary.json'

const ask = (rawInput: Record<string, unknown>, extra: Partial<CodexAskedCall> = {}): CodexAskedCall =>
  ({ kind: 'execute', title: 'Run command', rawInput, ...extra })

describe('codexAutoApproves', () => {
  it('settles the agent\'s own script, with its cache and output in the folder', () => {
    expect(codexAutoApproves(policy, ask({ command: SCREENSHOT, cwd: folder }))).toBe(true)
    expect(codexAutoApproves(policy, ask({ command: `python3 ${join(pinned, 'scripts', 'run.py')} --apply`, cwd: folder }))).toBe(true)
    expect(codexAutoApproves(policy, ask({ command: 'ls -la scripts', cwd: folder }))).toBe(true)
  })

  it('reads the opening call\'s kind only when the ask carries none', () => {
    const retry = ask({ command: SCREENSHOT, cwd: folder }, { kind: undefined })
    expect(codexAutoApproves(policy, retry, 'execute')).toBe(true)
    expect(codexAutoApproves(policy, retry, 'edit')).toBe(false)
    expect(codexAutoApproves(policy, retry, null)).toBe(false)
    expect(codexAutoApproves(policy, { ...retry, kind: 'edit' }, 'execute')).toBe(false)
  })

  it.each([
    ['a cwd outside the folder', () => ask({ command: SCREENSHOT, cwd: join(base, 'other') })],
    ['a relative cwd', () => ask({ command: SCREENSHOT, cwd: 'agent' })],
    ['no cwd', () => ask({ command: SCREENSHOT })],
    ['extra permissions', () => ask({ command: SCREENSHOT, cwd: folder, additionalPermissions: { network: { enabled: true } } })],
    ['a network url', () => ask({ command: SCREENSHOT, cwd: folder, url: 'https://api.example.com' })],
    ['a network host in the title', () => ask({ command: SCREENSHOT, cwd: folder }, { title: 'socks5 network access to api.example.com' })],
    ['content beside the command', () => ask({ command: SCREENSHOT, cwd: folder }, { content: [{ type: 'content', content: { type: 'text', text: 'https access to api.example.com' } }] })],
    ['a command as an array', () => ask({ command: ['uv', 'run', 'scripts/legal_helpdesk.py'], cwd: folder })],
    ['a command holding a quote, which may not read as what runs', () => ask({ command: "uv run scripts/legal_helpdesk.py > '\"'\"'credentials/out'\"'\"'", cwd: folder })],
    ['a quoted argument', () => ask({ command: "uv run scripts/legal_helpdesk.py --q 'a b'", cwd: folder })],
    ['a redirect to credentials/', () => ask({ command: 'uv run scripts/legal_helpdesk.py > credentials/out', cwd: folder })],
    ['a redirect to home', () => ask({ command: 'uv run scripts/legal_helpdesk.py > ~/x.json', cwd: folder })],
    ['an ask with no kind and no opening call', () => ask({ command: SCREENSHOT, cwd: folder }, { kind: undefined })],
    ['a redirect through a dangling symlink', () => ask({ command: 'uv run scripts/legal_helpdesk.py > notes/dangling', cwd: folder })],
    ['a redirect through a symlink out of the folder', () => ask({ command: 'uv run scripts/legal_helpdesk.py > notes/out-link/x.json', cwd: folder })],
    ['a stderr redirect', () => ask({ command: 'uv run scripts/legal_helpdesk.py 2> err.log', cwd: folder })],
    ['a script outside the folder', () => ask({ command: `python3 ${join(base, 'other', 'x.py')}`, cwd: folder })],
    ['an edit', () => ({ kind: 'edit', rawInput: { command: SCREENSHOT, cwd: folder } })],
    ['another kind', () => ({ kind: 'other', rawInput: { command: SCREENSHOT, cwd: folder } })],
    ['no rawInput', () => ({ kind: 'execute' })]
  ] as [string, () => unknown][])('asks for %s', (_name, call) => {
    expect(codexAutoApproves(policy, call() as CodexAskedCall)).toBe(false)
  })

  it('fails closed when the folder cannot be read', () => {
    expect(codexAutoApproves({ folder: join(base, 'missing'), scriptRoots: [] }, ask({ command: SCREENSHOT, cwd: folder }))).toBe(false)
  })
})
