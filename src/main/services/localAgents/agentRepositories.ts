/**
 * The GitHub clones in a kit agent's `app-data/repos/`, for the agent page's Repositories tab.
 *
 * Git is never run here. A clone's `.git/config` is agent-writable and can make git execute
 * commands (`core.fsmonitor`, filters) outside the engine's sandbox, so HEAD and config are read
 * as plain, bounded files. A symlink is refused at every level below the agent folder.
 */
import { constants } from 'node:fs'
import { lstat, open, opendir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENT_REPOSITORIES_DIR, type AgentRepositoryDto } from '../../../shared/agentRepositories'
import { parseRepo } from '../github/githubCoverage'

/** Entries of `app-data/repos/` looked at; the rest are not read. */
export const MAX_REPOSITORY_ENTRIES = 200
const MAX_HEAD_BYTES = 4 * 1024
const MAX_CONFIG_BYTES = 256 * 1024

/** A longer remote is not looked at. */
const MAX_REMOTE_CHARS = 2048

const HTTPS = /^https:\/\/(?:[^/?#\\]*@)?github\.com(?::443)?\/(.+)$/i
const SSH = /^ssh:\/\/(?:[^/?#\\]*@)?github\.com(?::\d+)?\/(.+)$/i
const SCP = /^(?:[^/@:]+@)?github\.com:(?!\/\/)(.+)$/i

/** `owner/name` of a github.com remote (https, ssh:// or scp form), or null. Userinfo is dropped. */
export function githubRepoOfRemote(remote: string): string | null {
  // Config text is agent-controlled: no regex runs on a remote no real one is as long as.
  if (remote.length > MAX_REMOTE_CHARS) return null
  const url = remote.trim()
  const path = (HTTPS.exec(url) ?? SSH.exec(url) ?? SCP.exec(url))?.[1]
  const repo = path === undefined ? null : parseRepo(path.replace(/^\/+|\/+$/g, ''))
  return repo && repo.split('/').every((part) => part !== '.' && part !== '..') ? repo : null
}

/** A git-config value: quotes and escapes resolved, an unquoted comment dropped. Null when malformed. */
function configValue(raw: string): string | null {
  let value = ''
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]
    if (char === '\\') {
      const next = raw[++i]
      if (next !== '\\' && next !== '"') return null
      value += next
    } else if (char === '"') quoted = !quoted
    else if (!quoted && (char === '#' || char === ';')) break
    else value += char
  }
  return quoted ? null : value.trim()
}

/** The first `url` of `[remote "origin"]`, the one git fetches from. */
function originUrl(config: string): string | null {
  let inOrigin = false
  for (const line of config.split('\n')) {
    let rest = line.trim()
    const section = /^\[\s*([^\s\]"]+)(?:\s*"((?:[^"\\]|\\.)*)")?\s*\]/.exec(rest)
    if (section) {
      inOrigin = section[1].toLowerCase() === 'remote' && section[2] === 'origin'
      rest = rest.slice(section[0].length).trim()
    }
    const url = inOrigin ? /^url\s*=(.*)$/i.exec(rest) : null
    if (url) return configValue(url[1])
  }
  return null
}

/** The branch HEAD names (null: on none), or undefined when it is not a HEAD git would write. */
function branchOf(head: string): string | null | undefined {
  const line = head.trim()
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(line)) return null
  // eslint-disable-next-line no-control-regex
  const ref = /^ref:\s*refs\/([^\x00-\x20\x7f]+)$/.exec(line)?.[1]
  if (!ref) return undefined
  // `.invalid` is the stub a reftable repository leaves in HEAD: the branch is not in this file.
  return ref.startsWith('heads/') && ref !== 'heads/.invalid' ? ref.slice('heads/'.length) : null
}

/** A small regular file, never through a symlink and never blocking on a pipe; null for anything else. */
async function readSmallFile(path: string, maxBytes: number): Promise<string | null> {
  // lstat first: O_NOFOLLOW does not exist on every platform.
  if (!(await lstat(path)).isFile()) return null
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) return null
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return length > maxBytes ? null : buffer.toString('utf8', 0, length)
  } finally {
    await file.close()
  }
}

async function readClone(dir: string, relPath: string): Promise<AgentRepositoryDto | null> {
  try {
    const git = join(dir, '.git')
    // lstat: a symlink is not a directory, and neither is a worktree's `.git` file.
    if (!(await lstat(dir)).isDirectory() || !(await lstat(git)).isDirectory()) return null
    const head = await readSmallFile(join(git, 'HEAD'), MAX_HEAD_BYTES)
    const branch = head === null ? undefined : branchOf(head)
    if (branch === undefined) return null
    const config = await readSmallFile(join(git, 'config'), MAX_CONFIG_BYTES)
    const origin = config === null ? null : originUrl(config)
    const repo = origin === null ? null : githubRepoOfRemote(origin)
    return repo ? { repo, branch, relPath, url: `https://github.com/${repo}` } : null
  } catch {
    // Being cloned, being deleted, or not readable: not a clone this list can name.
    return null
  }
}

/**
 * The GitHub clones directly in the agent's `app-data/repos/`, sorted by `owner/name`. Anything
 * else there is left out. No such folder is an empty list.
 *
 * @throws the fs error when the folder is there and cannot be read
 */
export async function listAgentRepositories(agentDir: string): Promise<AgentRepositoryDto[]> {
  const names: string[] = []
  let dir = agentDir
  // The agent's own folder missing is an error (it may be a symlink itself, hence stat); only app-data and repos are allowed to be absent.
  if (!(await stat(agentDir)).isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' })
  try {
    for (const segment of AGENT_REPOSITORIES_DIR.split('/')) {
      dir = join(dir, segment)
      if (!(await lstat(dir)).isDirectory()) return []
    }
    for await (const entry of await opendir(dir)) {
      names.push(entry.name)
      if (names.length >= MAX_REPOSITORY_ENTRIES) break
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }
  const found: AgentRepositoryDto[] = []
  for (const name of names) {
    const clone = await readClone(join(dir, name), `${AGENT_REPOSITORIES_DIR}/${name}`)
    if (clone) found.push(clone)
  }
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  return found.sort((a, b) => order(a.repo.toLowerCase(), b.repo.toLowerCase()) || order(a.relPath, b.relPath))
}
