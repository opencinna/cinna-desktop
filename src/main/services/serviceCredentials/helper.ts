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
const versionOf = (content: string): string | null => /^HELPER_VERSION\s*=\s*["']([^"']+)["']/m.exec(content)?.[1] ?? null
// Read once: the bundled kit does not change while the app runs.
let bundled: string | null | undefined
function bundledVersion(): string | null {
  if (bundled === undefined) bundled = versionOf(readFileSync(join(getTemplateRoot('agent'), HELPER_PATH), 'utf8'))
  return bundled
}

/** A kit agent's helper on disk, or null (not a kit agent, or no helper). */
function kitHelperPath(id: string): string | null {
  const a = localAgentService.get('__default__', id)
  if (a.kind !== 'kit') return null
  const path = join(a.path, HELPER_PATH)
  return existsSync(path) ? path : null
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
    const path = kitHelperPath(id)
    if (!path) return null
    // Older than the bundled reader, or too old to carry a version at all.
    const version = versionOf(readFileSync(path, 'utf8'))
    return { needsUpdate: version === null || compareVersionStrings(version, bundledVersion()) < 0, stamp: readStamp(path) }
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
    await turnLock.withLock(id, 'credential-helper', () => {
      const a = localAgentService.get('__default__', id)
      if (a.kind !== 'kit') throw new Error('This folder does not use the kit helper.')
      const path = join(a.path, HELPER_PATH)
      if (lstatSync(join(a.path, 'scripts')).isSymbolicLink()) throw new Error('The kit scripts directory must not be a symbolic link.')
      if (!stampsMatch(readStamp(path), stamp)) throw new Error('The helper changed since it was opened. Reload before updating.')
      const mode = statSync(path).mode & 0o777
      atomicSecret(path, readFileSync(join(getTemplateRoot('agent'), HELPER_PATH), 'utf8'))
      chmodSync(path, mode)
    })
    for (const listener of updatedListeners) {
      try { listener(id) } catch { /* a listener's failure is never the update's */ }
    }
  }
}
