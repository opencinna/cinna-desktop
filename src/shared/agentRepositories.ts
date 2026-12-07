/** Where a kit agent keeps its GitHub clones (kit guide `15-github-repos.md`), relative to its folder. */
export const AGENT_REPOSITORIES_DIR = 'app-data/repos'

/** One GitHub clone in a kit agent's folder, read from disk each time. Nothing from the remote but `owner/name` crosses IPC. */
export interface AgentRepositoryDto {
  /** `owner/name`, from the clone's `origin`, not from its folder name. Two clones may share it. */
  repo: string
  /** The checked out branch, or null when HEAD is on none (detached). */
  branch: string | null
  /** The clone's folder, `app-data/repos/<folder>`: unique within the agent. */
  relPath: string
  /** `https://github.com/owner/name`. */
  url: string
}
