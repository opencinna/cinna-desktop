/**
 * The Python side skill scripts import on a desktop: `core.cinna_api`, the
 * stand-in for cinna-core's env-side package (catalog U11), shipped as
 * `resources/skill-runtime/core/cinna_api/`. A skill written for a cloud
 * agent does `from core.cinna_api import credentials, CredentialMissing` and
 * `credentials.require_slot("<service uri>")`; the shim reads the file
 * `CINNA_SLOTS_FILE` (older name `CINNA_CREDENTIALS_PATH`) names, which credential delivery writes.
 *
 * A copy of it goes first on `PYTHONPATH` for a kit agent's engine process,
 * whatever the engine (one hook in the ACP driver, where the credentials path
 * is set too), and for its kit commands and scheduled runs; a bare folder is
 * somebody's own repository and gets nothing. "Kit" is read as "carries
 * skills" (`prepare`'s `skillRuntime`): only a kit agent's DTO has `skills`.
 *
 * The copy, not the shipped folder: Python writes `__pycache__` beside a module
 * it imports, and the shipped folder sits inside the signed app bundle, which
 * must never change. So the runtime is copied once to
 * `<userData>/skill-runtime/<content hash>/` (staged beside it and swapped in,
 * like the `cinna-tasks` plugin) and rebuilt only when the shipped tree's hash
 * differs; development uses the same copy path.
 *
 * Core module: no Electron. Packaged it ships through `extraResources` as
 * `Resources/skill-runtime`; in development it is read from the repo, the
 * same rule as the bundled kit (`tasksSkillService`).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, type Dirent } from 'node:fs'
import { delimiter, join, relative, sep } from 'node:path'
import { runtimeHost } from '../host/runtimeHost'
import { GH_ENDPOINT_BEARER_ENV, GH_ENDPOINT_URL_ENV, GH_SHIM_DIR_NAME, githubCredentialHelperFor } from '../shell/ghShim'
import { ensureGithubGitConfig, GITHUB_IDENTITY_DIR_NAME, githubGitConfigPath, withGithubGitConfig } from '../shell/githubGitConfig'
import { contractTreeHash } from '../kit/contractTreeHash'
import { swapInto } from '../kit/treeSwap'
import { createLogger } from '../logger/logger'

const logger = createLogger('skill-runtime')

/** Content hash of the copied tree, inside the copy: present only once the copy is complete. */
const RUNTIME_HASH_FILE = '.cinna-runtime-hash'

/**
 * The credential variables of an engine env, each under both its names, which always carry the same
 * value: `[neutral, legacy]`. Claude Code's `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` (API Token mode)
 * removes names with words such as CREDENTIAL or TOKEN from its subprocesses, so readers take the
 * neutral name first and the legacy one second (an empty value counts as unset); the legacy names
 * stay for skills and kit helpers written before. A neutral name must carry none of those words.
 */
export const CREDENTIAL_ENV = {
  file: ['CINNA_SLOTS_FILE', 'CINNA_CREDENTIALS_PATH'],
  refreshUrl: ['CINNA_SLOTS_REFRESH_URL', 'CINNA_CREDENTIALS_TOKEN_URL'],
  bearer: ['CINNA_SLOTS_BEARER', 'CINNA_CREDENTIALS_TOKEN'],
  brokerUrl: ['CINNA_SLOTS_BROKER_URL', 'CINNA_CREDENTIALS_URL'],
  scratch: ['CINNA_SLOTS_SCRATCH', 'CINNA_CREDENTIALS_SCRATCH']
} as const

/** Names the file of the repositories an agent's plugins need (kit contract 1.40.0, `pluginNeeds/reposFile.ts`). */
export const REPOS_FILE_ENV = 'CINNA_REPOS_FILE'

/** The shipped runtime: the folder that holds the `core` package. Read only; never put on `PYTHONPATH`. */
export function skillRuntimeSourceDir(): string {
  return runtimeHost.isPackaged
    ? join(runtimeHost.resourcesPath, 'skill-runtime')
    : join(runtimeHost.getAppPath(), 'resources', 'skill-runtime')
}

/** Where the copies live: `<userData>/skill-runtime/`. */
export function skillRuntimeCopiesDir(): string {
  return join(runtimeHost.getPath('userData'), 'skill-runtime')
}

/**
 * The writable copy of the runtime to put on `PYTHONPATH`, made when missing or
 * when the shipped tree changed, or null when it could not be made (logged; the
 * engine then runs without it rather than with the bundle on its path). Older
 * copies are removed once a new one is in place.
 */
export function ensureSkillRuntime(source: string = skillRuntimeSourceDir()): string | null {
  const root = skillRuntimeCopiesDir()
  let target = root
  try {
    const { hash } = contractTreeHash(source)
    target = join(root, hash.slice(0, 16))
    const hashFile = join(target, RUNTIME_HASH_FILE)
    if (existsSync(hashFile) && readFileSync(hashFile, 'utf8').trim() === hash) return target

    mkdirSync(root, { recursive: true })
    const staging = join(root, `.tmp-${process.pid}-${Date.now()}`)
    rmSync(staging, { recursive: true, force: true })
    cpSync(source, staging, { recursive: true, filter: (from) => !relative(source, from).split(sep).includes('__pycache__') })
    writeFileSync(join(staging, RUNTIME_HASH_FILE), `${hash}\n`)
    swapInto(staging, target)
    const entries: Dirent[] = readdirSync(root, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name !== hash.slice(0, 16)) rmSync(join(root, entry.name), { recursive: true, force: true })
    }
    logger.info('skill runtime copied', { target, hash })
    return target
  } catch (error) {
    logger.warn('the skill runtime could not be copied', { target, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * `env` with `dir` prepended to `PYTHONPATH`, the existing value kept after
 * it (an agent's own path entries still resolve; a `core` package of its own
 * that comes later is shadowed by the shim). Never listed twice.
 */
export function withSkillRuntime(env: Record<string, string>, dir: string): Record<string, string> {
  const rest = (env.PYTHONPATH ?? '').split(delimiter).filter((entry) => entry !== '' && entry !== dir)
  return { ...env, PYTHONPATH: [dir, ...rest].join(delimiter) }
}

/**
 * A folder agent's engine env for one turn. Every credential variable below is set, and dropped,
 * under both names of {@link CREDENTIAL_ENV}. `CINNA_SLOTS_FILE` is set to the file credential
 * delivery wrote (or removed when it wrote none), and for a kit agent (`skillRuntime`) the skill runtime on
 * `PYTHONPATH`, so its skill scripts find credentials by slot as they do in cinna-core. Every
 * engine (Claude, Codex, OpenCode) is launched with it and passes it to its tools' shell.
 *
 * With an OAuth record (Google, `oauth2_app`) attached (`tokenEndpoint`), `CINNA_SLOTS_REFRESH_URL` (the base the skill
 * runtime appends `/{id}/access-token` to) and `CINNA_SLOTS_BEARER` (the agent's bearer for it);
 * inherited values are always dropped first.
 *
 * For a kit agent (`githubEndpoint`), `CINNA_GITHUB_URL` (the `/github` base of the same listener) and
 * `CINNA_GITHUB_BEARER` (the same bearer), which Cinna's `gh` wrapper calls, plus the G4
 * `GIT_CONFIG_COUNT/KEY/VALUE` entries that point git's github.com credential helper at the wrapper
 * (after any entries the env already had). Without the endpoint, any of those entries of ours are
 * removed, so the child keeps the user's own keychain / GCM login. The bearer's name must not read
 * as a secret to an engine's env filter ({@link GH_ENDPOINT_BEARER_ENV}): the earlier
 * `CINNA_GITHUB_AUTH` was stripped from Claude's Bash under `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`
 * (API Token mode), so gh and git fell back to the user's own login. An inherited value under
 * that old name is still dropped. The P0 probe pushed through `GIT_CONFIG_KEY_n` under Codex 0.167.0;
 * whether Codex passes `GIT_CONFIG_KEY_n` through the ACP adapter is still to be confirmed by a
 * live turn.
 *
 * With the endpoint's `identityProfile` (the profile the agent is held for when prepared),
 * `GIT_CONFIG_GLOBAL` names that profile's `<userData>/github-identity/<profile>.gitconfig`, which
 * gives git the OpenCinna noreply identity where it has none of its own (`githubGitConfig.ts`),
 * when that file exists (the prepare wrote it, {@link prepareGithubGitConfig}). Never over a
 * `GIT_CONFIG_GLOBAL` the user set; ours goes without the endpoint.
 *
 * For a kit agent (`reposFile`), `CINNA_REPOS_FILE` names the file of the repositories its plugins
 * need; an inherited value is always dropped. The path is per agent and profile, so it is part of a
 * pool key (`reposKeySuffix` in `drivers/index.ts`); for one profile it never changes.
 *
 * Credentials Lock (`broker`): `CINNA_SLOTS_BROKER_URL` (the full `POST /credentials/all` URL),
 * `CINNA_SLOTS_BEARER` (the same per-agent bearer) and `CINNA_SLOTS_SCRATCH` (the
 * agent's scratch directory for key files), and never `CINNA_SLOTS_FILE`; inherited values
 * of all of them are dropped first. Locking and unlocking never change them, so a pooled engine
 * is not respawned; turning the setting on or off does, once, through {@link credentialKeySuffix}.
 */
export function engineCredentialEnv(
  base: Record<string, string>,
  prepared: { path?: string; skillRuntime: boolean; reposFile?: string; tokenEndpoint?: { url: string; token: string }; githubEndpoint?: GithubEndpoint; broker?: CredentialBroker },
  runtimeDir: () => string | null = ensureSkillRuntime,
  ghWrapper: () => string | null = ghWrapperPath,
  gitConfig: (userId: string) => string | null = githubGitConfigFor
): Record<string, string> {
  const env = { ...base }
  for (const name of Object.values(CREDENTIAL_ENV).flat()) delete env[name]
  delete env[REPOS_FILE_ENV]
  if (prepared.reposFile) env[REPOS_FILE_ENV] = prepared.reposFile
  delete env[GH_ENDPOINT_URL_ENV]
  delete env[GH_ENDPOINT_BEARER_ENV]
  delete env.CINNA_GITHUB_AUTH
  const set = (names: readonly string[], value: string): void => { for (const name of names) env[name] = value }
  if (prepared.broker) {
    set(CREDENTIAL_ENV.brokerUrl, prepared.broker.url)
    set(CREDENTIAL_ENV.bearer, prepared.broker.token)
    set(CREDENTIAL_ENV.scratch, prepared.broker.scratch)
  } else if (prepared.path) set(CREDENTIAL_ENV.file, prepared.path)
  if (prepared.tokenEndpoint) { set(CREDENTIAL_ENV.refreshUrl, prepared.tokenEndpoint.url); set(CREDENTIAL_ENV.bearer, prepared.tokenEndpoint.token) }
  if (prepared.githubEndpoint) { env[GH_ENDPOINT_URL_ENV] = prepared.githubEndpoint.url; env[GH_ENDPOINT_BEARER_ENV] = prepared.githubEndpoint.token }
  const dir = prepared.skillRuntime ? runtimeDir() : null
  const withRuntime = dir ? withSkillRuntime(env, dir) : env
  const profile = prepared.githubEndpoint?.identityProfile
  const withIdentity = withGithubGitConfig(withRuntime, profile ? gitConfig(profile) : null)
  return githubCredentialHelperFor(withIdentity, prepared.githubEndpoint ? ghWrapper() : null)
}

/**
 * The credential part of an engine's pool key: the generation (the session fingerprint, the
 * same locked or not), and `:broker` while Credentials Lock is on. Turning the lock on or off
 * changes the env (path versus broker URL), so it must change the key and respawn a warm
 * engine once; locking and unlocking change neither.
 */
export function credentialKeySuffix(prepared: { generation: string; broker?: unknown }): string {
  return `:credentials:${prepared.generation}${prepared.broker ? ':broker' : ''}`
}

/**
 * The pool-key part for the repositories file: its path is per agent and profile and sits in the
 * engine's env, so a warm engine started for one profile must not serve another's turn. Empty
 * without `CINNA_REPOS_FILE`. Consecutive turns for the same profile give the same suffix.
 */
export function reposKeySuffix(env: Record<string, string | undefined>): string {
  const file = env[REPOS_FILE_ENV]
  return file ? `:repos:${file.split(/[\\/]/).pop()}` : ''
}

/** A locked agent's credential broker: the full `/credentials/all` URL, its bearer and scratch directory. */
export interface CredentialBroker { url: string; token: string; scratch: string }

/**
 * A kit agent's GitHub endpoint: the loopback `/github` base, the agent's bearer, and the profile
 * whose commit identity its git gets (absent: none).
 */
export interface GithubEndpoint { url: string; token: string; identityProfile?: string }

/** `<userData>/github-identity/`. */
export function githubIdentityDir(): string {
  return join(runtimeHost.getPath('userData'), GITHUB_IDENTITY_DIR_NAME)
}

/** The profile's identity `.gitconfig` when it is on disk (macOS and Linux), else null. */
export function githubGitConfigFor(userId: string): string | null {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null
  const path = githubGitConfigPath(githubIdentityDir(), userId)
  return existsSync(path) ? path : null
}

/**
 * Write the profile's identity `.gitconfig` managed block for main's own HOME and XDG_CONFIG_HOME
 * (`home`: the login shell's env), the same for every engine and launch whatever each narrows its
 * env to. Called by a kit agent's prepare before {@link engineCredentialEnv}; nothing on Windows.
 */
export function prepareGithubGitConfig(userId: string, home: { HOME?: string; XDG_CONFIG_HOME?: string }): string | null {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null
  return ensureGithubGitConfig(githubIdentityDir(), userId, home)
}

/**
 * Cinna's `gh` wrapper when it is on disk (macOS and Linux; `withDeveloperToolShims` writes it
 * before the engine env reaches here), else null: a helper naming a missing file would break every
 * github.com remote.
 */
export function ghWrapperPath(): string | null {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null
  const path = join(runtimeHost.getPath('userData'), GH_SHIM_DIR_NAME, 'gh')
  return existsSync(path) ? path : null
}
