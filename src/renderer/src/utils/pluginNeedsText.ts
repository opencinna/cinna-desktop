import type { PluginRepoNeedDto, RepoNeedState } from '../../../shared/pluginNeeds'

/** What a repository a plugin needs is called: `owner/repo`, or (not on a host Cinna knows) its address. */
export function repoName(repo: Pick<PluginRepoNeedDto, 'owner' | 'name' | 'url'>): string {
  return repo.owner && repo.name ? `${repo.owner}/${repo.name}` : repo.url ?? ''
}

/** Where a repository stands, as a fact beside its name (the picker's What it needs, the Addons tab). */
export const REPO_STATE_TEXT: Record<RepoNeedState, string> = {
  ready: 'Ready',
  needs_choice: 'Not chosen yet',
  needs_sign_in: 'Needs the GitHub sign-in',
  needs_reconnect: 'The GitHub sign-in expired',
  needs_access: 'Needs access on GitHub',
  unsupported_host: 'Not on GitHub, so Cinna can’t connect it',
  unknown: 'Couldn’t be checked'
}

/** Glyph tone of each state; null: text alone. */
export const REPO_STATE_TONE: Record<RepoNeedState, 'ok' | 'warning' | null> = {
  ready: 'ok', needs_choice: 'warning', needs_sign_in: 'warning', needs_reconnect: 'warning', needs_access: 'warning', unsupported_host: null, unknown: null
}

/** On an agent shared to use only: its repositories are its owner's to choose. */
export const OWNER_CHOOSES = 'The agent’s owner chooses it'
