/**
 * The files a `messages_send` call attaches, checked before any card and again
 * at Send (user messages V10): paths relative to the agent's folder, inside
 * it, no symlink anywhere on the way (never followed), regular files only,
 * nothing core refuses as a secret or excluded path, within core's limits.
 *
 * Every refusal is one sentence that names the file and the rule, so the
 * agent can act on it. Pure apart from reading the file system: no profile,
 * no network, no Electron.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { MESSAGE_LIMITS } from '../../../shared/messages'
import { exclusionFor, foldName } from '../artifacts/inspect'
import { isSecretFile } from '../../kit/validator'
import { isWithin } from '../localAgents/pathRules'

/** A file that passed the checks. */
export interface CheckedMessageFile {
  /** Relative to the agent folder, `/`-separated: the part's filename. */
  path: string
  abs: string
  size: number
  /** The device and inode the check saw; the read must open the same file. */
  dev: number
  ino: number
}

export type MessageFilesCheck = { ok: true; files: CheckedMessageFile[] } | { ok: false; message: string }

const MIB = 1024 * 1024
const formatMiB = (bytes: number): string => `${Math.round(bytes / MIB)} MiB`

/**
 * Check `paths` against `agentDir`. `paths` is the tool's `files`, unchecked;
 * absent is no files. Duplicates are kept once.
 */
export function checkMessageFiles(agentDir: string, paths: unknown): MessageFilesCheck {
  if (paths === undefined) return { ok: true, files: [] }
  if (!Array.isArray(paths)) return { ok: false, message: '`files` must be a list of paths relative to your workspace folder.' }
  if (paths.length > MESSAGE_LIMITS.files) {
    return { ok: false, message: `A message carries at most ${MESSAGE_LIMITS.files} files; you gave ${paths.length}. Nothing was sent; pick fewer files.` }
  }
  let root: string
  try {
    root = realpathSync(agentDir)
  } catch {
    return { ok: false, message: 'Your workspace folder could not be read. Nothing was sent.' }
  }
  const files: CheckedMessageFile[] = []
  const seen = new Set<string>()
  const seenLower = new Map<string, string>()
  let total = 0
  for (const raw of paths) {
    const checked = checkOne(root, raw)
    if (!checked.ok) return checked
    if (seen.has(checked.file.path)) continue
    const folded = foldName(checked.file.path)
    const other = seenLower.get(folded)
    if (other !== undefined) {
      return { ok: false, message: `\`${other}\` and \`${checked.file.path}\` are the same path apart from letter case, which Cinna refuses as a duplicate. Nothing was sent; attach one of them.` }
    }
    seenLower.set(folded, checked.file.path)
    seen.add(checked.file.path)
    total += checked.file.size
    if (total > MESSAGE_LIMITS.totalBytes) {
      return { ok: false, message: `The files come to more than ${formatMiB(MESSAGE_LIMITS.totalBytes)} in total, the most one message carries. Nothing was sent; attach fewer or smaller files.` }
    }
    files.push(checked.file)
  }
  return { ok: true, files }
}

function checkOne(root: string, raw: unknown): { ok: true; file: CheckedMessageFile } | { ok: false; message: string } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) {
    return { ok: false, message: 'Each entry of `files` must be a path of 1 to 1024 characters, relative to your workspace folder.' }
  }
  const name = `\`${raw}\``
  if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, message: `${name} is an absolute path. Give paths relative to your workspace folder. Nothing was sent.` }
  }
  if (raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, message: `${name} has a backslash or a control character; use \`/\` between folders. Nothing was sent.` }
  }
  const abs = resolve(root, raw)
  if (abs === root || !isWithin(root, abs)) {
    return abs === root
      ? { ok: false, message: `${name} is your workspace folder itself; attach files, not folders. Nothing was sent.` }
      : { ok: false, message: `${name} is outside your workspace folder. Only files inside it can be sent. Nothing was sent.` }
  }
  const rel = relative(root, abs).split(sep).join('/')
  const segments = rel.split('/')
  // Every step from the folder down, never followed: a symlinked folder on the way is refused like a symlinked file.
  let current = root
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index])
    let info: ReturnType<typeof lstatSync>
    try {
      info = lstatSync(current)
    } catch {
      return { ok: false, message: `${name} does not exist in your workspace folder. Nothing was sent; check the path.` }
    }
    if (info.isSymbolicLink()) {
      return { ok: false, message: `${name} goes through a symlink (\`${segments.slice(0, index + 1).join('/')}\`); symlinks are never sent. Nothing was sent; attach the real file.` }
    }
    const last = index === segments.length - 1
    if (!last && !info.isDirectory()) {
      return { ok: false, message: `${name} does not exist in your workspace folder. Nothing was sent; check the path.` }
    }
    if (last) {
      if (info.isDirectory()) return { ok: false, message: `${name} is a folder; a message carries files, not folders. Nothing was sent; list the files inside it.` }
      if (!info.isFile()) return { ok: false, message: `${name} is not a regular file. Nothing was sent.` }
    }
  }
  // `app-data/storage/` is the one part of app-data a message may carry (core's allowed prefix); what follows is judged as usual.
  const inStorage = segments.length > 2 && foldName(segments[0]) === 'app-data' && foldName(segments[1]) === 'storage'
  for (let index = inStorage ? 2 : 0; index < segments.length; index += 1) {
    const folder = index < segments.length - 1
    const reason = exclusionFor(segments[index], folder)
    if (reason) {
      const what = folder ? `is under \`${segments.slice(0, index + 1).join('/')}/\` (${reason})` : `is a ${reason}`
      return { ok: false, message: `${name} ${what}, which is never sent. Nothing was sent; leave it out.` }
    }
  }
  if (isSecretFile(rel)) {
    return { ok: false, message: `${name} is a secret file, which is never sent. Nothing was sent; leave it out.` }
  }
  const final = lstatSync(abs)
  const size = final.size
  if (size > MESSAGE_LIMITS.fileBytes) {
    return { ok: false, message: `${name} is larger than ${formatMiB(MESSAGE_LIMITS.fileBytes)}, the most one file may be. Nothing was sent; attach a smaller file.` }
  }
  return { ok: true, file: { path: rel, abs, size, dev: final.dev, ino: final.ino } }
}

/**
 * Read the files for an upload, checked again: what is sent is what is on
 * disk at Send. A file that became a symlink or grew past the cap since is
 * refused (O_NOFOLLOW, then fstat on the open descriptor).
 */
export function readMessageFiles(agentDir: string, paths: string[]): { ok: true; files: Array<{ path: string; data: Buffer }> } | { ok: false; message: string } {
  const checked = checkMessageFiles(agentDir, paths)
  if (!checked.ok) return checked
  const out: Array<{ path: string; data: Buffer }> = []
  let root: string
  try {
    root = realpathSync(agentDir)
  } catch {
    return { ok: false, message: 'Your workspace folder could not be read. Nothing was sent.' }
  }
  for (const file of checked.files) {
    const data = readCheckedFile(file, root, MESSAGE_LIMITS.fileBytes)
    if (!data) return { ok: false, message: `\`${file.path}\` changed or could not be read; nothing was sent.` }
    out.push({ path: file.path, data })
  }
  return { ok: true, files: out }
}

/**
 * Open the file the check saw: never through a symlink, without blocking on a
 * pipe swapped in, the same device and inode, and still inside the folder once
 * its parents are resolved (a folder swapped for a symlink since the check).
 */
export function readCheckedFile(file: Pick<CheckedMessageFile, 'abs' | 'dev' | 'ino'>, root: string, maxBytes: number): Buffer | null {
  let fd: number
  try {
    fd = openSync(file.abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maxBytes || info.dev !== file.dev || info.ino !== file.ino) return null
    if (!isWithin(root, realpathSync(file.abs))) return null
    const buffer = Buffer.alloc(info.size)
    let offset = 0
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
      if (read === 0) break
      offset += read
    }
    return buffer.subarray(0, offset)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}
