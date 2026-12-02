/**
 * **Has the engine's saved login changed since a request refused it?** — a
 * fingerprint of where each CLI keeps its credential, never the credential.
 *
 * A login a real request refused is marked (`loginMarkStore.ts`) because the
 * local status commands read files and go on saying "logged in". That mark is
 * kept across restarts, so it needs a way to end besides the in-app Log in: a
 * user who signs in again in a terminal (`claude /login`, `codex login`)
 * changes the credential's file or Keychain item, and the fingerprint with it.
 *
 * What is read is **metadata only**: a file's mtime and size, the Keychain
 * item's modification date. Never a file's contents, never the item's secret
 * (`security` without `-g`/`-w` prints attributes only, and does not prompt).
 * The result is a sha256 of those parts, so nothing identifying is stored.
 *
 * `null` means "could not tell", and a caller must treat it as "no change":
 * a mark ended by our own uncertainty would put the dead login back.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from '../../../logger/logger'

/** States only: `security`'s output names the account, and is never logged. */
const logger = createLogger('login-fingerprint')

/** The Keychain service Claude Code saves its subscription login under (macOS). */
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials'

const SECURITY = '/usr/bin/security'
const KEYCHAIN_TIMEOUT_MS = 3000

/** `execFile`'s shape, as far as the Keychain read needs it — injected in tests. */
export type FingerprintExec = (
  file: string,
  args: string[],
  options: { env: Record<string, string>; timeout: number; killSignal: 'SIGKILL'; windowsHide: true; maxBuffer: number },
  callback: (error: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string, stderr: string) => void
) => void

export interface FingerprintOptions {
  platform?: NodeJS.Platform
  /** Never the real `security` in a unit test: it would read the real login keychain. */
  exec?: FingerprintExec
}

/** `file:<mtimeMs>:<size>`, `file:none` when absent, null on any other error. */
async function fileFact(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    return `file:${info.mtimeMs}:${info.size}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'file:none'
    logger.warn('a credential file could not be read for its fingerprint', { code: String((error as NodeJS.ErrnoException)?.code ?? 'unknown') })
    return null
  }
}

/**
 * The Keychain item's part from `security find-generic-password`'s output:
 * `kc:<hex>` from the `"mdat"<timedate>=0x…` line, `kc:none` for "not found"
 * (exit 44), null for anything else. Pure, so the parse is tested on fixtures.
 */
export function parseKeychainAttributes(input: { exitCode: number | null; stdout: string; stderr: string }): string | null {
  if (input.exitCode === 44 || /could not be found/i.test(input.stderr)) return 'kc:none'
  if (input.exitCode !== 0) return null
  const mdat = /^\s*"mdat"<timedate>=0x([0-9A-Fa-f]+)\b/m.exec(input.stdout)
  return mdat ? `kc:${mdat[1].toUpperCase()}` : null
}

/**
 * Does this HOME hold a login keychain? `security` resolves the user's
 * keychains from `HOME`, and a HOME without one (a test sandbox, a fresh
 * service account) has no default keychain: a write there raises the system's
 * "Keychain Not Found … Reset To Defaults" dialog. This read is not a write,
 * but nothing is to be learned from an absent keychain either, so `security`
 * is never spawned against such a HOME.
 */
export async function hasLoginKeychain(home: string | undefined): Promise<boolean> {
  if (!home) return false
  const dir = join(home, 'Library', 'Keychains')
  for (const name of ['login.keychain-db', 'login.keychain']) {
    if (await stat(join(dir, name)).then((info) => info.isFile(), () => false)) return true
  }
  return false
}

async function keychainFact(env: Record<string, string>, exec: FingerprintExec): Promise<string | null> {
  // No login keychain under this HOME: no item, and no `security` spawn.
  if (!(await hasLoginKeychain(env.HOME))) return 'kc:none'
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: string | null, state: string): void => {
      if (settled) return
      settled = true
      clearTimeout(guard)
      if (value === null) logger.warn('the Claude Keychain item could not be read for its fingerprint', { state })
      resolve(value)
    }
    const guard = setTimeout(() => finish(null, 'timeout'), KEYCHAIN_TIMEOUT_MS + 500)
    guard.unref?.()
    try {
      // Attributes only: no `-g`, no `-w` — the secret is never asked for.
      exec(SECURITY, ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE], {
        env, timeout: KEYCHAIN_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 64 * 1024
      }, (error, stdout, stderr) => {
        if (error?.killed) return finish(null, 'timeout')
        const exitCode = error ? (typeof error.code === 'number' ? error.code : null) : 0
        const value = parseKeychainAttributes({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        finish(value, value === null ? (exitCode === null ? 'spawn-failed' : 'unrecognized') : 'read')
      })
    } catch {
      finish(null, 'spawn-failed')
    }
  })
}

function digest(parts: string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

/**
 * Claude Code's saved login: `.credentials.json` under `CLAUDE_CONFIG_DIR`
 * (else `~/.claude`), and on macOS the Keychain item as well. Read with the
 * probe's child environment, so a sandboxed HOME is the one the CLI sees —
 * and a HOME with no login keychain is never asked (`hasLoginKeychain`).
 */
export async function claudeCredentialFingerprint(env: Record<string, string>, options: FingerprintOptions = {}): Promise<string | null> {
  const dir = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, '.claude') : null)
  if (!dir) return null
  const file = await fileFact(join(dir, '.credentials.json'))
  if (file === null) return null
  const parts = [file]
  if ((options.platform ?? process.platform) === 'darwin') {
    const keychain = await keychainFact(env, options.exec ?? (execFile as unknown as FingerprintExec))
    if (keychain === null) return null
    parts.push(keychain)
  }
  return digest(parts)
}

/** Codex's saved login: `auth.json` under `CODEX_HOME` (else `~/.codex`). Its contents are never read. */
export async function codexCredentialFingerprint(env: Record<string, string>): Promise<string | null> {
  const dir = env.CODEX_HOME || (env.HOME ? join(env.HOME, '.codex') : null)
  if (!dir) return null
  const file = await fileFact(join(dir, 'auth.json'))
  return file === null ? null : digest([file])
}
