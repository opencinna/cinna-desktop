import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLAUDE_KEYCHAIN_SERVICE,
  claudeCredentialFingerprint,
  codexCredentialFingerprint,
  hasLoginKeychain,
  parseKeychainAttributes,
  type FingerprintExec
} from './loginFingerprint'

const log = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }))
vi.mock('../../../logger/logger', () => ({ createLogger: () => log }))

/**
 * **Metadata only, and never the real Keychain.** Every darwin case injects
 * `exec`: a test that spawned `/usr/bin/security` would read the developer's
 * own login keychain.
 */

/** `security find-generic-password -s …` (attributes only), the account name replaced. */
const FOUND = `keychain: "/Users/x/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="${CLAUDE_KEYCHAIN_SERVICE}"
    "acct"<blob>="someone"
    "cdat"<timedate>=0x32303235303130313132303030305A00  "20250101120000Z\\000"
    "mdat"<timedate>=0x32303235313230313039313531325A00  "20251201091512Z\\000"
    "svce"<blob>="${CLAUDE_KEYCHAIN_SERVICE}"
`
const NOT_FOUND = 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n'

function execAnswering(answer: { code: number | null; stdout?: string; stderr?: string; killed?: boolean }) {
  const calls: Array<{ file: string; args: string[]; env: Record<string, string> }> = []
  const exec: FingerprintExec = (file, args, options, callback) => {
    calls.push({ file, args, env: options.env })
    const error = answer.code === 0 && !answer.killed ? null : Object.assign(new Error('exit'), { code: answer.code ?? 'ENOENT', killed: answer.killed ?? false })
    queueMicrotask(() => callback(error, answer.stdout ?? '', answer.stderr ?? ''))
  }
  return { exec, calls }
}

/** An empty stand-in for the login keychain file: only its presence is read, and `exec` is injected. */
function addLoginKeychain(dir: string, name = 'login.keychain-db'): void {
  mkdirSync(join(dir, 'Library', 'Keychains'), { recursive: true })
  writeFileSync(join(dir, 'Library', 'Keychains', name), '')
}

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cinna-fp-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  vi.clearAllMocks()
})

describe('parseKeychainAttributes', () => {
  it('reads only the mdat line, and "not found" as no item', () => {
    expect(parseKeychainAttributes({ exitCode: 0, stdout: FOUND, stderr: '' })).toBe('kc:32303235313230313039313531325A00')
    expect(parseKeychainAttributes({ exitCode: 44, stdout: '', stderr: NOT_FOUND })).toBe('kc:none')
    expect(parseKeychainAttributes({ exitCode: 0, stdout: 'class: "genp"\n', stderr: '' })).toBeNull()
    expect(parseKeychainAttributes({ exitCode: 51, stdout: '', stderr: 'User interaction is not allowed.' })).toBeNull()
  })
})

describe('claudeCredentialFingerprint', () => {
  it('changes with .credentials.json under the child HOME, and is a hash, not the facts', async () => {
    const env = { HOME: home }
    const none = await claudeCredentialFingerprint(env, { platform: 'linux' })
    expect(none).toMatch(/^[0-9a-f]{64}$/)
    mkdirSync(join(home, '.claude'))
    writeFileSync(join(home, '.claude', '.credentials.json'), '{"secret":"x"}')
    const saved = await claudeCredentialFingerprint(env, { platform: 'linux' })
    expect(saved).not.toBe(none)
    utimesSync(join(home, '.claude', '.credentials.json'), new Date(2030, 0, 1), new Date(2030, 0, 1))
    expect(await claudeCredentialFingerprint(env, { platform: 'linux' })).not.toBe(saved)
  })

  it('follows CLAUDE_CONFIG_DIR, and cannot tell without a HOME', async () => {
    const dir = join(home, 'cfg')
    mkdirSync(dir)
    const before = await claudeCredentialFingerprint({ HOME: '/nonexistent', CLAUDE_CONFIG_DIR: dir }, { platform: 'linux' })
    writeFileSync(join(dir, '.credentials.json'), '{}')
    expect(await claudeCredentialFingerprint({ HOME: '/nonexistent', CLAUDE_CONFIG_DIR: dir }, { platform: 'linux' })).not.toBe(before)
    expect(await claudeCredentialFingerprint({}, { platform: 'linux' })).toBeNull()
  })

  it('never spawns security against a HOME that has no login keychain: the Keychain part is "none"', async () => {
    // A sandbox HOME (an E2E run, a live lane). `security` there has no default
    // keychain, and a write would raise "Keychain Not Found … Reset To Defaults".
    const env = { HOME: home }
    const spy = execAnswering({ code: 0, stdout: FOUND })
    expect(await hasLoginKeychain(home)).toBe(false)
    expect(await hasLoginKeychain(undefined)).toBe(false)
    const bare = await claudeCredentialFingerprint(env, { platform: 'darwin', exec: spy.exec })
    expect(spy.calls).toEqual([])
    expect(bare).toMatch(/^[0-9a-f]{64}$/)
    // A folder of that name is not a keychain.
    mkdirSync(join(home, 'Library', 'Keychains', 'login.keychain-db'), { recursive: true })
    expect(await claudeCredentialFingerprint(env, { platform: 'darwin', exec: spy.exec })).toBe(bare)
    expect(spy.calls).toEqual([])
    // The same answer as a keychain that holds no item, so a HOME that gains one later changes nothing by itself.
    rmSync(join(home, 'Library'), { recursive: true })
    addLoginKeychain(home)
    expect(await claudeCredentialFingerprint(env, { platform: 'darwin', exec: execAnswering({ code: 44, stderr: NOT_FOUND }).exec })).toBe(bare)
    // The older file name counts too.
    rmSync(join(home, 'Library'), { recursive: true })
    addLoginKeychain(home, 'login.keychain')
    expect(await hasLoginKeychain(home)).toBe(true)
    // The file part still follows the sandbox's own credential.
    mkdirSync(join(home, '.claude'))
    writeFileSync(join(home, '.claude', '.credentials.json'), '{}')
    rmSync(join(home, 'Library'), { recursive: true })
    expect(await claudeCredentialFingerprint(env, { platform: 'darwin', exec: spy.exec })).not.toBe(bare)
    expect(spy.calls).toEqual([])
  })

  it('adds the Keychain item’s modification date on macOS, asked with attributes only under the child env', async () => {
    const env = { HOME: home }
    addLoginKeychain(home)
    const found = execAnswering({ code: 0, stdout: FOUND })
    const a = await claudeCredentialFingerprint(env, { platform: 'darwin', exec: found.exec })
    expect(found.calls).toEqual([{ file: '/usr/bin/security', args: ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE], env }])
    const missing = execAnswering({ code: 44, stderr: NOT_FOUND })
    const b = await claudeCredentialFingerprint(env, { platform: 'darwin', exec: missing.exec })
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(b).toMatch(/^[0-9a-f]{64}$/)
    expect(a).not.toBe(b)
    // The account name is never logged.
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('someone')
  })

  it('cannot tell when the Keychain read fails, times out or says something else', async () => {
    const env = { HOME: home }
    addLoginKeychain(home)
    for (const answer of [{ code: 51, stderr: 'User interaction is not allowed.' }, { code: null, killed: true }, { code: 0, stdout: 'nothing' }, { code: null }]) {
      expect(await claudeCredentialFingerprint(env, { platform: 'darwin', exec: execAnswering(answer).exec })).toBeNull()
    }
    const throwing: FingerprintExec = () => { throw new Error('spawn') }
    expect(await claudeCredentialFingerprint(env, { platform: 'darwin', exec: throwing })).toBeNull()
  })
})

describe('codexCredentialFingerprint', () => {
  it('changes with auth.json under CODEX_HOME or ~/.codex', async () => {
    const none = await codexCredentialFingerprint({ HOME: home })
    mkdirSync(join(home, '.codex'))
    writeFileSync(join(home, '.codex', 'auth.json'), '{"tokens":{}}')
    const saved = await codexCredentialFingerprint({ HOME: home })
    expect(saved).not.toBe(none)
    const custom = join(home, 'codex-home')
    mkdirSync(custom)
    expect(await codexCredentialFingerprint({ HOME: home, CODEX_HOME: custom })).toBe(none)
    expect(await codexCredentialFingerprint({})).toBeNull()
  })

  it('cannot tell when auth.json is unreadable for another reason than absence', async () => {
    // A file where the folder should be: ENOTDIR, not ENOENT.
    writeFileSync(join(home, '.codex'), '')
    expect(await codexCredentialFingerprint({ HOME: home })).toBeNull()
  })
})
