import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Sandbox } from './app'

/**
 * A sandbox that outlives one run: the same `HOME` and `userData` every time, so a sign-in kept in the app's database
 * (the GitHub one, which a human approves on github.com) is reused by the next run. Everything per-run or secret in it
 * is the lane's job to remove at the end; this module only builds it and refuses anything that could be the real profile.
 *
 * `CINNA_E2E_KEEP_DIR` overrides the folder; the default is `~/.cache/cinna-e2e/<name>` like `engine-cache.ts`.
 * `FRESH=1` removes exactly that folder first, and only when the marker file the lane wrote there is in it.
 */

export const KEPT_MARKER = '.cinna-e2e-kept-sandbox'

/** Where the kept sandbox of lane `name` lives. */
export function keptRoot(name: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const given = (env.CINNA_E2E_KEEP_DIR ?? '').trim()
  return resolve(given !== '' ? given : join(home, '.cache', 'cinna-e2e', name))
}

const inside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Throws a sentence unless `root` is somewhere a test may keep a profile: absolute, not the home itself or an
 * ancestor of it, and not inside the places a real profile lives (Application Support, ~/.config, ~/Library, the
 * Windows app data). Compared on resolved paths, so `..` does not get around it.
 */
export function assertSafeKeptRoot(root: string, home: string = homedir()): void {
  if (!isAbsolute(root)) throw new Error('the kept sandbox folder must be an absolute path')
  const path = resolve(root)
  const realHome = resolve(home)
  if (path === realHome || inside(realHome, path)) throw new Error('the kept sandbox folder is the home folder or one that holds it')
  if (path === sep || path.split(sep).filter(Boolean).length < 2) throw new Error('the kept sandbox folder is too close to the root of the disk')
  for (const forbidden of [
    join(realHome, 'Library'),
    join(realHome, '.config'),
    join(realHome, 'AppData'),
    join(realHome, '.local', 'share')
  ]) {
    if (inside(path, forbidden)) throw new Error(`the kept sandbox folder is inside ${forbidden.replace(realHome, '~')}, where a real profile lives`)
  }
}

/** `chmod -R u+w`, then remove: the caches in userData are read-only by design. Call it only on a folder already checked. */
export function removeTree(path: string): void {
  try {
    execFileSync('chmod', ['-R', 'u+w', path], { stdio: 'ignore' })
  } catch {
    // partly gone or nothing to change; rmSync reports what really is stuck
  }
  rmSync(path, { recursive: true, force: true })
}

/**
 * Agent folders directly inside `agentsHome` whose `cinna-agent.json` names an agent matching `name` exactly (a
 * regular expression anchored by the caller). Nothing outside `agentsHome`, no folder without that manifest.
 */
export function staleAgentFolders(agentsHome: string, name: RegExp): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(agentsHome, { withFileTypes: true })
  } catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    try {
      const manifest = JSON.parse(readFileSync(join(agentsHome, entry.name, 'cinna-agent.json'), 'utf8')) as { name?: unknown }
      if (typeof manifest.name === 'string' && name.test(manifest.name)) found.push(join(agentsHome, entry.name))
    } catch {
      // not an agent folder
    }
  }
  return found
}

export interface KeptSandboxOptions {
  root: string
  /** The login-shell rc files get exactly this (rewritten, never appended to). */
  pathExport: string
  fresh: boolean
  /** Written into the marker on the first run; a later run only checks it is there. */
  lane: string
  home?: string
}

/**
 * Makes the folder this lane's: creates it and writes the marker when it is missing or empty. Throws on an unsafe
 * folder, or on one that holds anything and has no marker, leaving it untouched. A lane calls it before it writes
 * anything of its own under the folder.
 */
export function claimKeptRoot(root: string, lane: string, home?: string): void {
  assertSafeKeptRoot(root, home)
  const marker = join(root, KEPT_MARKER)
  if (existsSync(marker)) return
  // A folder that exists and is not ours (and is not empty) is never adopted.
  if (existsSync(root) && readdirSync(root).length > 0) {
    throw new Error(`${root} exists and was not made by this lane (no ${KEPT_MARKER}); pick another CINNA_E2E_KEEP_DIR`)
  }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeFileSync(marker, `${lane}\n`, { mode: 0o600 })
}

/** Builds (or reuses) the folder and answers a {@link Sandbox} for it. Throws on an unsafe folder. */
export function prepareKeptSandbox(options: KeptSandboxOptions): Sandbox {
  const { root, lane } = options
  assertSafeKeptRoot(root, options.home)
  const marker = join(root, KEPT_MARKER)
  if (options.fresh && existsSync(root)) {
    if (!existsSync(marker) || readFileSync(marker, 'utf8').trim() !== lane) {
      throw new Error(`FRESH=1: ${root} has no ${KEPT_MARKER} for this lane, so it is not removed`)
    }
    // userData holds read-only caches (files 0444, folders 0555) that rmSync cannot empty: EACCES. Only this
    // marker-checked folder is made writable, as e2e/fixtures/app.ts does at its own sandbox removal.
    removeTree(root)
  }
  claimKeptRoot(root, lane, options.home)
  const home = join(root, 'home')
  const userData = join(root, 'userData')
  mkdirSync(home, { recursive: true })
  mkdirSync(userData, { recursive: true })
  for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) writeFileSync(join(home, rc), options.pathExport)
  return { root, home, userData }
}

/** The relative paths of files under `dir` that hold any of `secrets` (a file over `maxBytes` is skipped). Never returns a value. */
export function filesHolding(dir: string, secrets: readonly string[], maxBytes = 8 * 1024 * 1024): string[] {
  const needles = secrets.filter((s) => s.length >= 6).map((s) => Buffer.from(s))
  const found: string[] = []
  const walk = (current: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) { walk(path); continue }
      if (!entry.isFile()) continue
      try {
        if (lstatSync(path).size > maxBytes) continue
        const bytes = readFileSync(path)
        if (needles.some((needle) => bytes.includes(needle))) found.push(relative(dir, path))
      } catch {
        // unreadable: not a leak we can name
      }
    }
  }
  walk(dir)
  return found
}
