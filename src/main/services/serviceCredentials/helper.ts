import { chmodSync, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getTemplateRoot } from '../../kit/contractStore'
import { readStamp, stampsMatch, type ManifestStamp } from '../../kit/manifestIo'
import { localAgentService } from '../localAgents/localAgentService'
import { turnLock } from '../localAgents/turnLock'
import { compareVersionStrings } from '../../../shared/kit/contractVersion'
import { atomicSecret } from './files'
import { CREDENTIALS_FILE_MIN_HELPER_VERSION, CREDENTIALS_LOCK_MIN_HELPER_VERSION } from '../../../shared/credentialsLock'

const HELPER_PATH = 'scripts/cinna_credentials.py'
/** The helper a skill asks for its plugin's repositories (contract 1.40.0); created by `pluginNeeds/reposFile.ts`. */
export const REPOS_HELPER_PATH = 'scripts/cinna_repos.py'
const versionOf = (content: string): string | null => /^HELPER_VERSION\s*=\s*["']([^"']+)["']/m.exec(content)?.[1] ?? null
// Read once: the bundled kit does not change while the app runs.
let bundled: string | null | undefined
function bundledVersion(): string | null {
  if (bundled === undefined) bundled = versionOf(readFileSync(join(getTemplateRoot('agent'), HELPER_PATH), 'utf8'))
  return bundled
}

/**
 * Whether the folder's repositories helper is an older one Cinna shipped: a plain file stating a
 * version below the bundled one's. Absent, or one without a version (not Cinna's), is not.
 */
function reposHelperOutdated(agentDir: string): boolean {
  try {
    const path = join(agentDir, REPOS_HELPER_PATH)
    if (!lstatSync(path).isFile()) return false
    const version = versionOf(readFileSync(path, 'utf8'))
    const shipped = versionOf(readFileSync(join(getTemplateRoot('agent'), REPOS_HELPER_PATH), 'utf8'))
    return version !== null && shipped !== null && compareVersionStrings(version, shipped) < 0
  } catch { return false }
}

/**
 * The file an update is stamped against, one rule for `status` and `update`: the credentials reader
 * where there is one, else an outdated repositories helper, else null. An update never creates a
 * reader where there is none.
 */
function stampedFile(agentDir: string): string | null {
  const reader = join(agentDir, HELPER_PATH)
  if (existsSync(reader)) return reader
  return reposHelperOutdated(agentDir) ? join(agentDir, REPOS_HELPER_PATH) : null
}

/** A kit agent's folder, or null (not a kit agent). */
function kitFolder(id: string): string | null {
  const a = localAgentService.get('__default__', id)
  return a.kind === 'kit' ? a.path : null
}

/** A kit agent's helper on disk, or null (not a kit agent, or no helper). */
function kitHelperPath(id: string): string | null {
  const dir = kitFolder(id)
  if (dir === null) return null
  const path = join(dir, HELPER_PATH)
  return existsSync(path) ? path : null
}

function readerOutdated(path: string): boolean {
  const version = versionOf(readFileSync(path, 'utf8'))
  return version === null || compareVersionStrings(version, bundledVersion()) < 0
}

/** Told after an update wrote the bundled reader (Credentials Lock's file scan, P4: files the old helper kept outside). */
const updatedListeners = new Set<(id: string) => void>()

export const credentialHelper = {
  /** Listen for a helper update of an agent; returns the unsubscribe. */
  onUpdated(listener: (id: string) => void): () => void {
    updatedListeners.add(listener)
    return () => { updatedListeners.delete(listener) }
  },
  status(id: string) {
    const dir = kitFolder(id)
    if (dir === null) return null
    const path = stampedFile(dir)
    if (!path) return null
    // Older than the bundled reader, or too old to carry a version at all; or the repositories helper is
    // (the only one there is when the folder has no reader).
    return { needsUpdate: path === join(dir, HELPER_PATH) ? readerOutdated(path) || reposHelperOutdated(dir) : true, stamp: readStamp(path) }
  },
  /**
   * The `HELPER_VERSION` of a kit agent's helper on disk: undefined when the agent is
   * not a kit agent or has no helper, null when the file states no version.
   */
  version(id: string): string | null | undefined {
    const path = kitHelperPath(id)
    return path ? versionOf(readFileSync(path, 'utf8')) : undefined
  },
  /**
   * Credentials Lock: a kit helper on disk whose `HELPER_VERSION` is missing or older than the
   * broker floor (1.35.1). Such a folder cannot run locked: below it the reader knows only the
   * `CINNA_CREDENTIALS_*` names, so where an engine scrubs those it does not see the broker.
   */
  predatesBroker(id: string): boolean {
    const version = this.version(id)
    if (version === undefined) return false
    return version === null || compareVersionStrings(version, CREDENTIALS_LOCK_MIN_HELPER_VERSION) < 0
  },
  /**
   * Credentials Lock (P4): a kit helper on disk whose `HELPER_VERSION` is missing or older than
   * 1.30.0, which has no `credential_file_path`: files in its `credentials/` are not protected.
   * True for a kit agent with no helper at all (nothing would serve them); false for a bare agent.
   */
  predatesFiles(id: string): boolean {
    const version = this.version(id)
    if (version === undefined) return localAgentService.get('__default__', id).kind === 'kit'
    return version === null || compareVersionStrings(version, CREDENTIALS_FILE_MIN_HELPER_VERSION) < 0
  },
  async update(id: string, stamp: ManifestStamp): Promise<void> {
    let replacedReader = false
    await turnLock.withLock(id, 'credential-helper', () => {
      const a = localAgentService.get('__default__', id)
      if (a.kind !== 'kit') throw new Error('This folder does not use the kit helper.')
      const path = stampedFile(a.path)
      if (lstatSync(join(a.path, 'scripts')).isSymbolicLink()) throw new Error('The kit scripts directory must not be a symbolic link.')
      if (path === null || !stampsMatch(readStamp(path), stamp)) throw new Error('The helper changed since it was opened. Reload before updating.')
      const replace = (rel: string): void => {
        const target = join(a.path, rel), mode = statSync(target).mode & 0o777
        atomicSecret(target, readFileSync(join(getTemplateRoot('agent'), rel), 'utf8'))
        chmodSync(target, mode)
      }
      const repos = reposHelperOutdated(a.path)
      // A reader that is current is left alone when the repositories helper is what is old.
      // With no reader, only the repositories helper is replaced; a reader is never created.
      replacedReader = path === join(a.path, HELPER_PATH) && (!repos || readerOutdated(path))
      if (replacedReader) replace(HELPER_PATH)
      if (repos) replace(REPOS_HELPER_PATH)
    })
    if (!replacedReader) return
    for (const listener of updatedListeners) {
      try { listener(id) } catch { /* a listener's failure is never the update's */ }
    }
  }
}
