import { userActivation } from '../auth/activation'
import { getProfileScopeUserId } from '../auth/scope'
import { runtimeHost } from '../host/runtimeHost'
import { createLogger } from '../logger/logger'
import { githubAuthService } from '../services/github/githubAuthService'
import { GITHUB_URLS, type GithubDeviceFlowDto, type GithubRepoListDto, type GithubResult, type GithubStatusDto, type GithubUrlTarget } from '../../shared/github'
import { ipcHandle } from './_wrap'

const logger = createLogger('github')

/** A window regaining focus asks for a coverage read; one per profile per 10 s reaches GitHub. */
export const CHECK_AGAIN_INTERVAL_MS = 10_000
const lastCheck = new Map<string, number>()
/** A repository picker's list, read from GitHub at most this often per profile and owner; Allow access reads it anew. */
export const LIST_REPOS_INTERVAL_MS = CHECK_AGAIN_INTERVAL_MS
const lists = new Map<string, Map<string, { at: number; list: Promise<GithubRepoListDto> }>>()

function listRepos(userId: string, owner: string | null): Promise<GithubRepoListDto> {
  const key = owner?.toLowerCase() ?? ''
  const mine = lists.get(userId) ?? new Map<string, { at: number; list: Promise<GithubRepoListDto> }>()
  lists.set(userId, mine)
  const kept = mine.get(key)
  if (kept && Date.now() - kept.at < LIST_REPOS_INTERVAL_MS) return kept.list
  const entry = { at: Date.now(), list: githubAuthService.listRepos(userId, owner) }
  mine.set(key, entry)
  // A failed read is not kept: Try again reads again.
  entry.list.catch(() => { if (mine.get(key) === entry) mine.delete(key) })
  return entry.list
}

/** An account name a renderer sent, or null for every account. */
function ownerOf(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value) ? value : null
}

/** Only github.com pages leave through these handlers, whatever a stored need says. */
function isGithubPage(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com'
  } catch {
    return false
  }
}

/**
 * Every verb acts on the active profile, which main resolves itself (no `userId` from the renderer,
 * as `localdev:*`). A refusal comes back as data: a thrown error's message crosses IPC rewritten
 * and its code not at all.
 */
async function outcome<T>(fn: (userId: string) => T | Promise<T>, fallback: string): Promise<GithubResult<T>> {
  try {
    userActivation.requireActivated()
    return { ok: true, value: await fn(getProfileScopeUserId()) }
  } catch (error) {
    return { ok: false, error: error instanceof Error && error.message ? error.message : fallback }
  }
}

async function open(url: string): Promise<void> {
  if (!isGithubPage(url)) throw new Error('That link is not a GitHub page.')
  try {
    await runtimeHost.shell.openExternal(url)
  } catch (error) {
    logger.warn('Could not open a GitHub page', { error: error instanceof Error ? error.message : String(error) })
    throw new Error(`Couldn’t open your browser. Go to ${url} yourself.`)
  }
}

/** GitHub (OpenCinna) sign-in, coverage and the composer's needs, for the active profile. */
export function registerGithubHandlers(): void {
  ipcHandle('github:status', (): Promise<GithubResult<GithubStatusDto>> =>
    outcome((userId) => githubAuthService.status(userId), 'Couldn’t read the GitHub sign-in.'))

  // Starts the device flow (or answers the one already pending) and opens github.com/login/device.
  // The code stays in `status.device` when the browser does not open, so the row still shows it.
  ipcHandle('github:sign-in', (): Promise<GithubResult<GithubDeviceFlowDto>> =>
    outcome(async (userId) => {
      const device = await githubAuthService.startDeviceFlow(userId)
      await open(device.verificationUri)
      return device
    }, 'The GitHub sign-in couldn’t start. Try again.'))

  ipcHandle('github:cancel-sign-in', (): Promise<GithubResult<null>> =>
    outcome((userId) => { githubAuthService.cancelDeviceFlow(userId); return null }, 'Couldn’t cancel the sign-in.'))

  ipcHandle('github:sign-out', (): Promise<GithubResult<null>> =>
    outcome((userId) => { githubAuthService.signOut(userId); lists.delete(userId); return null }, 'Couldn’t sign out of GitHub.'))

  ipcHandle('github:check-again', (): Promise<GithubResult<GithubStatusDto>> =>
    outcome((userId) => {
      const now = Date.now()
      if (now - (lastCheck.get(userId) ?? -Infinity) < CHECK_AGAIN_INTERVAL_MS) return githubAuthService.status(userId)
      lastCheck.set(userId, now)
      return githubAuthService.checkAgain(userId)
    }, 'Couldn’t read the GitHub installations.'))

  ipcHandle('github:dismiss', (_event, key: unknown): Promise<GithubResult<null>> =>
    outcome((userId) => {
      if (typeof key !== 'string' || !key) throw new Error('Nothing to dismiss.')
      githubAuthService.dismiss(userId, key)
      return null
    }, 'Couldn’t dismiss it.'))

  // Opens the install (or configure) page main stored for that need; the URL never comes from the renderer.
  ipcHandle('github:open-install', (_event, key: unknown): Promise<GithubResult<null>> =>
    outcome(async (userId) => {
      const need = typeof key === 'string' ? (await githubAuthService.status(userId)).needs.find((n) => n.key === key && n.kind === 'install') : undefined
      if (!need?.installUrl) throw new Error('This GitHub request is gone. Run the command again.')
      await open(need.installUrl)
      return null
    }, 'Couldn’t open GitHub.'))

  // The repositories the profile's installations cover, for a picker.
  ipcHandle('github:list-repos', (_event, owner: unknown): Promise<GithubResult<GithubRepoListDto>> =>
    outcome((userId) => listRepos(userId, ownerOf(owner)), 'Couldn’t read your repositories.'))

  // Opens the page where the app is let into more repositories; main builds the URL.
  ipcHandle('github:open-access', (_event, owner: unknown): Promise<GithubResult<null>> =>
    outcome(async (userId) => {
      await open(await githubAuthService.accessPageFor(userId, ownerOf(owner)))
      // What was listed before is about to change.
      lists.delete(userId)
      return null
    }, 'Couldn’t open GitHub.'))

  ipcHandle('github:open-url', (_event, target: unknown): Promise<GithubResult<null>> =>
    outcome(async () => {
      if (typeof target !== 'string' || !Object.hasOwn(GITHUB_URLS, target)) throw new Error('That GitHub page isn’t offered.')
      await open(GITHUB_URLS[target as GithubUrlTarget])
      return null
    }, 'Couldn’t open GitHub.'))
}
