/**
 * `CINNA_REPOS_FILE` (kit contract 1.40.0): the repositories an agent's plugins need, and where
 * each stands, for the agent's `scripts/cinna_repos.py`. One JSON file per agent and profile
 * (the profile changes what GitHub says) outside the agent's folder, rewritten before every
 * turn, kit command, scheduled run and dashboard refresh. For one profile the path never
 * changes, so a warm engine process reads what a plugin added later needs; a different profile
 * gets another path, which is why it is part of the engine's pool key (`drivers/index.ts`).
 * Also creates the helper in an agent made before it existed.
 *
 * Core: no Electron.
 */
import { createHash } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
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

const REPOS_DIR = 'plugin-repos'
const hashOf = (value: string, length: number): string => createHash('sha256').update(value).digest('hex').slice(0, length)

/**
 * `<userData>/plugin-repos/<agent>-<profile>.json`: the file of an agent for the profile it is held
 * for (`null`: none). `<agent>` is the first 32 hex digits of sha256(agent id), so all of an
 * agent's files share a prefix; `<profile>` the first 16 of sha256(profile id, or '').
 */
export function reposFilePath(agentId: string, userId: string | null): string {
  return join(runtimeHost.getPath('userData'), REPOS_DIR, `${hashOf(agentId, 32)}-${hashOf(userId ?? '', 16)}.json`)
}

/** Remove every repositories file of an agent, whatever the profile. Best effort: never throws. */
export function removeReposFiles(agentId: string): void {
  try {
    const dir = join(runtimeHost.getPath('userData'), REPOS_DIR), key = hashOf(agentId, 32)
    let names: string[]
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      if (name !== `${key}.json` && !(name.startsWith(`${key}-`) && name.endsWith('.json'))) continue
      try { rmSync(join(dir, name), { force: true }) } catch (error) {
        logger.warn('A plugin repositories file could not be removed', { name, error: error instanceof Error ? error.message : String(error) })
      }
    }
  } catch (error) {
    logger.warn('Plugin repositories files could not be removed', { agentId, error: error instanceof Error ? error.message : String(error) })
  }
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
 * Write the agent's repositories file for `userId` and answer its path. The path is always
 * answered: when the list could not be built or written (logged, the run goes on) a stale file at
 * that path is removed best effort, so the helper says the list couldn't be read instead of reading
 * old data. `userId`: the profile what holds the agent works for; null when there is no one such
 * profile, and every repository on GitHub then reads `unknown`. An agent with no plugin that
 * declares a repository gets an empty list, and GitHub is not asked.
 */
export async function prepareReposFile(agent: { id: string; path: string }, userId: string | null): Promise<string> {
  const path = reposFilePath(agent.id, userId)
  try {
    const plugins = cachedPlugins(readManifest(manifestPath(agent.path)), pluginsOffFor(agent.id)).filter((plugin) => plugin.tree !== null && plugin.tree.repositories.length > 0)
    const repositories = plugins.length > 0 ? await entriesOf(agent.path, plugins, userId) : []
    if (plugins.length > 0) {
      await ensureHelper(agent.path).catch((error) =>
        logger.warn('The repository helper could not be created', { agentId: agent.id, error: error instanceof Error ? error.message : String(error) }))
    }
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
    atomicSecret(path, `${JSON.stringify({ schema: REPOS_FILE_SCHEMA, repositories }, null, 2)}\n`)
  } catch (error) {
    logger.warn('The plugin repositories file could not be written', { agentId: agent.id, error: error instanceof Error ? error.message : String(error) })
    try { rmSync(path, { force: true }) } catch { /* nothing more to do */ }
  }
  return path
}
