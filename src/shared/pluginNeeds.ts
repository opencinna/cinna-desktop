/**
 * What a plugin needs besides credentials (kit contract 1.40.0): the MCP servers and repositories
 * its `.cinna-plugin/plugin.json` declares, where each stands for one agent, and the steps left.
 * Dependency-free: main, the preload and the renderer (composer and Addons tab) share one rule.
 */

/** Where one repository stands for the person: {@link PluginRepoNeedDto.state}. */
export type RepoNeedState = 'ready' | 'needs_choice' | 'needs_sign_in' | 'needs_reconnect' | 'needs_access' | 'unsupported_host' | 'unknown'
/** Where one MCP server stands for the agent: {@link PluginMcpNeedDto.state}. */
export type McpNeedState = 'ready' | 'needs_sign_in' | 'error' | 'blocked'
/** What a server in `needs_sign_in` asks of the user. */
export type McpNeedStep = 'oauth' | 'bearer' | 'env' | 'enable'
export type RepoAccess = 'read' | 'write'

/** One `repositories[]` entry of the manifest (the directory's `requires.repositories[]` has the same shape). */
export interface PluginRepositoryNeed {
  role: string
  /** Normalised; null: the user chooses it. */
  url: string | null
  /** The account the chosen one usually belongs to; only with `url: null`. */
  owner: string | null
  access: RepoAccess
  description: string | null
}

/** One `mcp[]` entry of the manifest. */
export interface PluginMcpNeed {
  server: string
  description: string | null
}

/** One `requires.mcp[]` entry of the addon directory. `url`: null unless it is a plain https address. */
export interface DirectoryMcpNeed extends PluginMcpNeed {
  transport: 'stdio' | 'http' | 'sse'
  url: string | null
  auth: 'none' | 'oauth' | 'bearer' | 'env'
}

export interface PluginMcpNeedDto {
  server: string
  description: string | null
  state: McpNeedState
  /** With `needs_sign_in`. */
  step?: McpNeedStep
  /** With `error` and `blocked`: why, for the user. */
  message?: string
  mcpProviderId?: string
  /** The connector is connecting or waiting for authorization: `ready` is not known yet. */
  pending?: true
}

export interface PluginRepoNeedDto {
  role: string
  /** The manifest's url; null: chosen by the user. */
  declaredUrl: string | null
  /** The fixed or the chosen url; null while nothing is chosen. */
  url: string | null
  /** The manifest leaves the repository to the user (`url: null`). */
  chosen: boolean
  ownerHint: string | null
  /** Read from {@link url}. */
  owner: string | null
  name: string | null
  access: RepoAccess
  description: string | null
  state: RepoNeedState
  /** With `needs_access`. Informational: `github:open-access` opens the page. */
  installUrl?: string
}

/** One delivered plugin of an agent that declares repositories or MCP servers. */
export interface PluginNeedsDto {
  /** The pin's name. */
  plugin: string
  title?: string
  entryUuid: string
  /** The person may change this agent, so may choose its repositories. */
  canChoose: boolean
  /** With `canChoose: false`: who may change the agent is not known yet (its listing is unread), so no one is said to choose. */
  chooseUnknown?: true
  mcp: PluginMcpNeedDto[]
  repositories: PluginRepoNeedDto[]
}

/** One repository `plugin-needs:preview` is asked about. */
export interface RepoPreviewInput {
  url: string | null
  access: RepoAccess
}
/** The answers come in the order asked. */
export interface RepoPreview {
  state: RepoNeedState
  installUrl?: string
}
export const MAX_REPO_PREVIEWS = 10

/** What the `plugin-needs:*` reads answer: a refusal is data. */
export type PluginNeedsResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** The words every sentence of the kit's `scripts/cinna_repos.py` that asks for setup contains: a turn saying them is waiting. */
export const SETUP_WAITING_PHRASE = 'Finish setup under the message box'
/** The end of every such sentence, whole: what a line must hold to be the helper speaking (its source holds it too, in a quoted constant). */
export const SETUP_WAITING_SENTENCE = `${SETUP_WAITING_PHRASE}, then say continue.`

/* ------------------------------------------------------ repository URLs */

export const MAX_REPO_URL_LENGTH = 300
const REPO_URL = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/

/**
 * A declared repository url normalised as core does (`plugin_needs.normalize_repo_url`), or why it
 * is none: scheme and host lowercased, trailing slashes and one `.git` dropped, owner and
 * repository in their own case. The problem never echoes the url, which may hold a secret.
 */
export function checkRepoUrl(value: string): { url: string; problem: null } | { url: null; problem: string } {
  const bad = (problem: string): { url: null; problem: string } => ({ url: null, problem })
  if ([...value].length > MAX_REPO_URL_LENGTH) return bad(`the url is longer than ${MAX_REPO_URL_LENGTH} characters`)
  if (value.slice(0, 8).toLowerCase() !== 'https://') return bad('the url must start with https://')
  let rest = value.slice(8)
  if (rest.split('/', 1)[0].includes('@')) return bad('the url must not contain a user name or password')
  rest = rest.replace(/\/+$/, '')
  if (rest.toLowerCase().endsWith('.git')) rest = rest.slice(0, -4)
  const match = REPO_URL.exec(`https://${rest}`)
  if (!match || [match[2], match[3]].some((part) => part === '.' || part === '..')) return bad('the url must look like https://<host>/<owner>/<repo>')
  return { url: `https://${match[1].toLowerCase()}/${match[2]}/${match[3]}`, problem: null }
}

/** {@link checkRepoUrl}'s url, or null. Takes anything. */
export function normalizeRepoUrl(value: unknown): string | null {
  return typeof value === 'string' ? checkRepoUrl(value).url : null
}

/** The parts of a repository url, or null when it is none. */
export function repoUrlParts(url: string | null): { host: string; owner: string; name: string } | null {
  const normal = normalizeRepoUrl(url)
  const match = normal === null ? null : REPO_URL.exec(normal)
  return match ? { host: match[1], owner: match[2], name: match[3] } : null
}

/** The one repository host Cinna can connect to. */
export const GITHUB_REPO_HOST = 'github.com'
export function isGithubRepoUrl(url: string | null): boolean {
  return repoUrlParts(url)?.host === GITHUB_REPO_HOST
}

/* ----------------------------------------------------------- the steps */

/** The profile's GitHub sign-in, when the caller knows it. */
export type GithubSignInState = 'connected' | 'signed_out' | 'expired'

/**
 * One thing left to do for a plugin, in the order a checklist lists them (credentials, which come
 * from the agent's own DTO, go before these). `key` is unique within the plugin and stable while
 * the step's state changes.
 */
export type PluginNeedStep =
  | { kind: 'mcp'; key: string; need: PluginMcpNeedDto }
  | { kind: 'github_account'; key: string; reconnect: boolean }
  | { kind: 'github_access'; key: string; owner: string; repositories: PluginRepoNeedDto[] }
  | { kind: 'choose'; key: string; need: PluginRepoNeedDto; /** False: sign in to GitHub first. */ ready: boolean }

/**
 * The steps left. One GitHub account step however many roles need it, one access step per owner.
 * `github`: the profile's sign-in, so a repository still to be chosen brings the sign-in step its
 * picker needs. Not steps: an unsupported host, a blocked server, an unknown state, and a choice
 * that is not this person's ({@link pluginNeedNotes}).
 */
export function pluginNeedSteps(needs: Pick<PluginNeedsDto, 'canChoose' | 'chooseUnknown' | 'mcp' | 'repositories'>, github?: GithubSignInState | null): PluginNeedStep[] {
  const steps: PluginNeedStep[] = needs.mcp
    .filter((need) => need.state === 'needs_sign_in' || need.state === 'error')
    .map((need) => ({ kind: 'mcp', key: `mcp:${need.server}`, need }))
  const choices = needs.canChoose ? needs.repositories.filter((need) => need.state === 'needs_choice') : []
  const reconnect = needs.repositories.some((need) => need.state === 'needs_reconnect')
  const signIn = needs.repositories.some((need) => need.state === 'needs_sign_in')
  const choiceWaits = choices.length > 0 && (github === 'signed_out' || github === 'expired')
  const account = reconnect || signIn || choiceWaits
  if (account) steps.push({ kind: 'github_account', key: 'github', reconnect: reconnect || (!signIn && github === 'expired') })
  const owners = new Map<string, { owner: string; repositories: PluginRepoNeedDto[] }>()
  for (const need of needs.repositories) {
    if (need.state !== 'needs_access' || need.owner === null) continue
    const key = need.owner.toLowerCase()
    const group = owners.get(key) ?? { owner: need.owner, repositories: [] }
    group.repositories.push(need)
    owners.set(key, group)
  }
  for (const [key, group] of owners) steps.push({ kind: 'github_access', key: `access:${key}`, ...group })
  for (const need of choices) steps.push({ kind: 'choose', key: `choose:${need.role}`, need, ready: !account })
  return steps
}

/** Whether anything is left for the person to do, credentials apart. */
export function isOutstanding(needs: Pick<PluginNeedsDto, 'canChoose' | 'chooseUnknown' | 'mcp' | 'repositories'>, github?: GithubSignInState | null): boolean {
  return pluginNeedSteps(needs, github).length > 0
}

/** Said beside the steps, never counted as one and never a reason to show a checklist alone. */
export type PluginNeedNote =
  | { kind: 'unsupported_host'; need: PluginRepoNeedDto }
  | { kind: 'owner_chooses'; need: PluginRepoNeedDto }
  | { kind: 'mcp_blocked'; need: PluginMcpNeedDto }

export function pluginNeedNotes(needs: Pick<PluginNeedsDto, 'canChoose' | 'chooseUnknown' | 'mcp' | 'repositories'>): PluginNeedNote[] {
  return [
    ...needs.mcp.filter((need) => need.state === 'blocked').map((need): PluginNeedNote => ({ kind: 'mcp_blocked', need })),
    ...needs.repositories.flatMap((need): PluginNeedNote[] =>
      need.state === 'unsupported_host' ? [{ kind: 'unsupported_host', need }]
        : need.state === 'needs_choice' && !needs.canChoose && !needs.chooseUnknown ? [{ kind: 'owner_chooses', need }] : [])
  ]
}
