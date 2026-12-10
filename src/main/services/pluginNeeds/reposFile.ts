/**
 * `CINNA_REPOS_FILE` (kit contract 1.40.0): the repositories an agent's plugins need, and where
 * each stands, for the agent's `scripts/cinna_repos.py`. One JSON file per agent outside its
 * folder, rewritten before every turn, kit command, scheduled run and dashboard refresh. The
 * path never changes, so a warm engine process reads what a plugin added later needs. Also
 * creates the helper in an agent made before it existed.
 *
 * Core: no Electron.
 */
import { createHash } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getProfileScopeUserId } from '../../auth/scope'
import { pluginsOffFor } from '../../db/agentAddonOff'
import { runtimeHost } from '../../host/runtimeHost'
import { getTemplateRoot } from '../../kit/contractStore'
import { manifestPath, readManifest } from '../../kit/manifestIo'
import { createLogger } from '../../logger/logger'
import { changeability } from '../catalogSkillService'
import { activeListing } from '../catalogSkillUpdates'
import { githubAuthService } from '../github/githubAuthService'
import { cachedPlugins, type CachedPlugin } from '../pluginSkills'
import { atomicSecret } from '../serviceCredentials/files'
import { REPOS_HELPER_PATH } from '../serviceCredentials/helper'
import { repoUrlParts, type RepoAccess, type RepoNeedState } from '../../../shared/pluginNeeds'
import { repositoriesOfPin, repositoryUrlOf } from './pin'

const logger = createLogger('plugin-repos')

/** The `schema` of the file this build writes. */
export const REPOS_FILE_SCHEMA = 1

export interface ReposFileEntry {
  /** `<plugin name>@<marketplace name>`. */
  plugin: string
  role: string
  url: string | null
  owner: string | null
  name: string | null
  access: RepoAccess
  /** Relative to the agent folder. */
  path: string | null
  cloned: boolean
  status: RepoNeedState
}

/** `<userData>/plugin-repos/<key>.json`: the agent's file, the same for the life of its id. */
export function reposFilePath(agentId: string): string {
  return join(runtimeHost.getPath('userData'), 'plugin-repos', `${createHash('sha256').update(agentId).digest('hex').slice(0, 32)}.json`)
}

function cloned(agentDir: string, path: string | null): boolean {
  try { return path !== null && existsSync(join(agentDir, path, '.git')) } catch { return false }
}

async function entriesOf(agentDir: string, plugins: readonly CachedPlugin[], userId: string | null): Promise<ReposFileEntry[]> {
  const roles = plugins.flatMap((plugin) => {
    const chosen = repositoriesOfPin(plugin.pin)
    const { name, marketplace_name: marketplace } = plugin.pin
    const label = typeof marketplace === 'string' && marketplace !== '' ? `${name}@${marketplace}` : name
    return plugin.tree!.repositories.map((need) => ({ label, need, url: repositoryUrlOf(need, chosen) }))
  })
  const states = await githubAuthService.repoStates(userId, roles.map(({ need, url }) => ({ url, access: need.access })))
  return roles.map(({ label, need, url }, index): ReposFileEntry => {
    const parts = repoUrlParts(url)
    const path = parts ? `app-data/repos/${parts.owner}__${parts.name}` : null
    return {
      plugin: label, role: need.role, url, owner: parts?.owner ?? null, name: parts?.name ?? null,
      access: need.access, path, cloned: cloned(agentDir, path), status: states[index].state
    }
  })
}

/** Create `scripts/cinna_repos.py` from the bundled template when the agent has none and the person may change it. */
async function ensureHelper(agentDir: string): Promise<void> {
  const path = join(agentDir, REPOS_HELPER_PATH), scripts = join(agentDir, 'scripts')
  const statOf = (target: string) => { try { return lstatSync(target) } catch { return null } }
  // Anything there, a dangling link included, is left alone.
  if (statOf(path)) return
  const folder = statOf(scripts)
  // A linked `scripts/` is no directory here.
  if (folder && !folder.isDirectory()) return
  if (await changeability(agentDir, activeListing(getProfileScopeUserId())) !== 'ok') return
  if (!folder) mkdirSync(scripts)
  // Refused if a file appeared meanwhile.
  copyFileSync(join(getTemplateRoot('agent'), REPOS_HELPER_PATH), path, constants.COPYFILE_EXCL)
  chmodSync(path, 0o755)
  logger.info('repository helper created in an agent', { path })
}

/**
 * Write the agent's repositories file and answer its path, or null when it could not be written
 * (logged: the run goes on without it). `userId`: the profile what holds the agent works for;
 * null when there is no one such profile, and every repository on GitHub then reads `unknown`.
 * An agent with no plugin that declares a repository gets an empty list, and GitHub is not asked.
 */
export async function prepareReposFile(agent: { id: string; path: string }, userId: string | null): Promise<string | null> {
  try {
    const plugins = cachedPlugins(readManifest(manifestPath(agent.path)), pluginsOffFor(agent.id)).filter((plugin) => plugin.tree !== null && plugin.tree.repositories.length > 0)
    const repositories = plugins.length > 0 ? await entriesOf(agent.path, plugins, userId) : []
    if (plugins.length > 0) {
      await ensureHelper(agent.path).catch((error) =>
        logger.warn('The repository helper could not be created', { agentId: agent.id, error: error instanceof Error ? error.message : String(error) }))
    }
    const path = reposFilePath(agent.id)
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
    atomicSecret(path, `${JSON.stringify({ schema: REPOS_FILE_SCHEMA, repositories }, null, 2)}\n`)
    return path
  } catch (error) {
    logger.warn('The plugin repositories file could not be written', { agentId: agent.id, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}
