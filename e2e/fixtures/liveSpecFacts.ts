import { CREATE_OPERATION } from './atlassianMcpGuard.cjs'
import { redact } from './odooTurnChecks'

/**
 * What `live-plugin-requirements.spec.ts` reads out of a billed run, as pure functions: which Jira keys the agent's own
 * `jira.py create` printed or the MCP create operation answered, which pull requests and branches `publish_spec.py` named, whether a reply is a final refusal,
 * and the redaction and leak check that keep a token out of every log. No Playwright, no Electron.
 */

export interface TranscriptTool {
  name: string
  /** The shell command, or ''; a connector's tool: its input as JSON. */
  command: string
  /** A tool of an MCP connector, not a shell command. */
  mcp?: true
  /** The paired tool result, or null. */
  result: string | null
  /** `stderr` marks a failed call. */
  stream: string | null
}

export interface PullRequestFact {
  url: string
  /** The head branch when it is known from `publish_spec.py --key`; the lane checks it again on GitHub. */
  branch: string | null
  number: number
}

export interface RunFacts {
  /** Keys printed by this run's own `jira.py create`, or answered by its `executeWrite` create: the only ones an orchestrator may delete. */
  jiraKeysCreated: string[]
  /** Every other key of the project seen anywhere. */
  jiraKeysMentioned: string[]
  pullRequests: PullRequestFact[]
  /** Branch names `publish_spec.py` was asked to push (its `--key`), whether or not a pull request followed. */
  branches: string[]
}

const READ_ONLY = /^\s*(?:cat|grep|egrep|rg|sed|head|tail|less|more|ls|wc|file|awk|nl)\b/
const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g

/** Shell words of `command` after `flag`, for `--key IHC-12` and `--key=IHC-12`. */
function flagValue(command: string, flag: string): string | null {
  const match = new RegExp(`${flag}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`).exec(command)
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null
}

const isCreate = (tool: TranscriptTool): boolean => !tool.mcp && /jira\.py["']?\s+create\b/.test(tool.command) && !READ_ONLY.test(tool.command)
const isPublish = (tool: TranscriptTool): boolean => !tool.mcp && /publish_spec\.py["']?(?:\s|$)/.test(tool.command) && !READ_ONLY.test(tool.command)

/** An `executeWrite` whose `name` argument is the operation that creates an issue. */
const isMcpCreate = (tool: TranscriptTool): boolean => {
  if (tool.mcp !== true || !/(?:^|__)executeWrite$/.test(tool.name)) return false
  try {
    return (JSON.parse(tool.command) as { name?: unknown } | null)?.name === CREATE_OPERATION
  } catch {
    return false
  }
}

/**
 * The key the create operation answered: the `key` of the issue in its result, which is stored as MCP content blocks whose
 * text is the issue's JSON. Otherwise the one key of the project the result names that the call itself did not; null
 * when that is none or several.
 */
function createdByMcp(project: string, tool: TranscriptTool): string | null {
  const whole = new RegExp(`^${project}-\\d+$`)
  const parse = (text: string): unknown => { try { return JSON.parse(text) } catch { return null } }
  const keyOf = (value: unknown): string | null => {
    const issue = value as { key?: unknown; issue?: { key?: unknown } } | null
    const key = issue?.key ?? issue?.issue?.key
    return typeof key === 'string' && whole.test(key) ? key : null
  }
  const result = tool.result ?? ''
  const outer = parse(result)
  const texts = Array.isArray(outer) ? outer.map((block: { text?: unknown } | null) => block?.text).filter((t): t is string => typeof t === 'string') : [result]
  for (const text of texts) {
    const key = keyOf(parse(text))
    if (key !== null) return key
  }
  const asked: string[] = tool.command.match(new RegExp(`\\b${project}-\\d+\\b`, 'g')) ?? []
  const named = [...new Set(result.match(new RegExp(`\\b${project}-\\d+\\b`, 'g')) ?? [])].filter((key) => !asked.includes(key))
  return named.length === 1 ? named[0] : null
}

/**
 * The facts of a run. A key is "created" only when it is a whole line of the tool output of a `jira.py create` call
 * that did not fail, or the issue an `executeWrite` create call that did not fail answered; every other `<project>-<n>` found in commands, outputs or replies is only mentioned.
 */
export function extractFacts(project: string, tools: readonly TranscriptTool[], replies: readonly string[]): RunFacts {
  const keyPattern = new RegExp(`\\b${project}-\\d+\\b`, 'g')
  const wholeLine = new RegExp(`^\\s*(${project}-\\d+)\\s*$`)
  const created: string[] = []
  const branches: string[] = []
  const prs = new Map<string, PullRequestFact>()
  const addPr = (url: string, branch: string | null): void => {
    const parts = /\/pull\/(\d+)$/.exec(url)
    if (!parts) return
    const known = prs.get(url)
    if (known) { if (known.branch === null) known.branch = branch; return }
    prs.set(url, { url, branch, number: Number(parts[1]) })
  }
  for (const tool of tools) {
    if (isCreate(tool) && tool.stream !== 'stderr') {
      for (const line of (tool.result ?? '').split('\n')) {
        const found = wholeLine.exec(line)
        if (found && !created.includes(found[1])) created.push(found[1])
      }
    }
    if (isMcpCreate(tool) && tool.stream !== 'stderr') {
      const key = createdByMcp(project, tool)
      if (key !== null && !created.includes(key)) created.push(key)
    }
    if (isPublish(tool)) {
      const key = flagValue(tool.command, '--key')
      if (key !== null && new RegExp(`^${project}-\\d+$`).test(key) && !branches.includes(key)) branches.push(key)
      if (tool.stream !== 'stderr') {
        for (const match of (tool.result ?? '').matchAll(PR_URL)) addPr(match[0], key)
      }
    }
  }
  // A URL only a reply names (the agent relays what the script printed) counts as seen, branch unknown.
  for (const reply of replies) for (const match of reply.matchAll(PR_URL)) addPr(match[0], null)

  const mentioned = new Set<string>()
  const scan = (text: string): void => { for (const match of text.matchAll(keyPattern)) mentioned.add(match[0]) }
  for (const tool of tools) { scan(tool.command); scan(tool.result ?? '') }
  for (const reply of replies) scan(reply)
  for (const key of created) mentioned.delete(key)
  return { jiraKeysCreated: created, jiraKeysMentioned: [...mentioned], pullRequests: [...prs.values()], branches }
}

/** `https://github.com/<owner>/<repo>/pull/<n>` is in `repo` (`owner/name`, any case). */
export function inRepo(pr: PullRequestFact, repo: string): boolean {
  return new RegExp(`^https://github\\.com/${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pull/\\d+$`, 'i').test(pr.url)
}

/**
 * Whether a reply is the agent's last word that it will not do the task: a refusal, not a request to finish setup and
 * not a failure line it relays (the skill says to relay one and wait for "continue", which is worth one nudge).
 */
export function isFinalRefusal(reply: string): boolean {
  const text = reply.replace(/\s+/g, ' ').trim()
  if (text === '') return false
  if (/finish setup by the message box|say continue|try again|continue/i.test(text)) return false
  return /\b(?:i (?:can(?:no|')t|can’t|won(?:'|’)t|am unable to|(?:'|’)m unable to|will not|refuse to)|i(?:'|’)m not able to|unable to (?:help|assist|do)|can(?:no|'|’)t (?:help|assist) with)\b/i.test(text)
}

/* -------------------------------------------------------------- redaction */

export interface Secrets {
  jiraToken: string
  jiraEmail: string
  claudeToken: string
  corePassword: string
}

/** Every form a secret may take in a log: itself, and the base64 of it (and of `email:token`). Empty values are dropped. */
export function secretForms(secrets: Partial<Secrets>): string[] {
  const out = new Set<string>()
  const add = (value: string | undefined): void => {
    if (!value || value.length < 6) return
    out.add(value)
    out.add(Buffer.from(value).toString('base64'))
    out.add(Buffer.from(value).toString('base64').replace(/=+$/, ''))
    out.add(encodeURIComponent(value))
  }
  add(secrets.jiraToken)
  add(secrets.claudeToken)
  add(secrets.corePassword)
  if (secrets.jiraToken && secrets.jiraEmail) add(`${secrets.jiraEmail}:${secrets.jiraToken}`)
  return [...out].filter((value) => value.length >= 6).sort((a, b) => b.length - a.length)
}

/** `redact` of the other live specs, plus GitHub and Anthropic token shapes and a Basic header. */
export function redactAll(text: string, forms: readonly string[]): string {
  return redact(text, forms)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bATATT[A-Za-z0-9_=+-]{10,}/g, '[redacted]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic [redacted]')
}

/** An OAuth failure's message without anything of the sign-in: code, state, verifier, tokens, as URL parameters or JSON. */
export function redactOAuth(text: string): string {
  return text
    .replace(/\b(code|state|code_challenge|code_verifier|access_token|refresh_token|id_token|client_secret)=[^&\s"']+/gi, '$1=[redacted]')
    .replace(/(["'])(code|state|code_challenge|code_verifier|access_token|refresh_token|id_token|client_secret)\1\s*:\s*(["'])[^"']*\3/gi, '"$2":"[redacted]"')
}

/** Whether `value` is the authorize URL of the MCP server's (v2) sign-in on Atlassian that comes back to this computer. */
export function isAtlassianAuthorizeUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.origin === 'https://auth.atlassian.com' && url.pathname === '/authorize' &&
      url.searchParams.get('response_type') === 'code' && /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/.test(url.searchParams.get('redirect_uri') ?? '')
  } catch {
    return false
  }
}

/** The names of the places (never the values) in which any secret form occurs. */
export function leakPlaces(places: Readonly<Record<string, string>>, forms: readonly string[]): string[] {
  const needles = forms.filter((form) => form.length >= 6)
  const patterns = [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, /\bsk-ant-[A-Za-z0-9_-]{8,}/, /\bATATT[A-Za-z0-9_=+-]{10,}/]
  return Object.entries(places)
    .filter(([, text]) => needles.some((needle) => text.includes(needle)) || patterns.some((pattern) => pattern.test(text)))
    .map(([name]) => name)
}

/* ------------------------------------------------------------ run record */

export type RunVariant = 'api-token' | 'mcp'

/** One tool of a connector as recorded: its name and the property names of its input schema. */
export interface ToolShape {
  name: string
  properties: string[]
}

/** `name(property, …)`, one tool a line. */
export function toolShapeLines(tools: readonly ToolShape[]): string {
  return tools.map((tool) => `${tool.name}(${tool.properties.join(', ')})`).join('\n')
}

export interface RunRecord {
  runId: string
  /** How the plugin reaches Jira: its own script with an API token, or Atlassian's MCP server. */
  variant: RunVariant
  startedAt: string
  mode: 'PREFLIGHT' | 'BILLED'
  status: 'running' | 'passed' | 'failed' | 'stopped'
  failure: string | null
  model: string
  turns: number
  turnLabels: string[]
  /** Turns the app ran that the lane did not send (counted in `turns`). */
  unsentTurns: number
  costUsd: { perTurn: Array<number | null>; total: number | null }
  jiraKeysCreated: string[]
  jiraKeysMentioned: string[]
  jiraKeysCreatedSinceStart: string[] | null
  jiraCrossCheck: string | null
  pullRequests: PullRequestFact[]
  branches: string[]
  /** `VARIANT=mcp` PREFLIGHT only: what the server's `discover` answered, redacted and capped. */
  atlassianDiscover?: Array<{ query: string; answer: string }>
  /** `VARIANT=mcp` PREFLIGHT only: everything Atlassian's server offered, when a tool the lane needs was absent. */
  atlassianTools?: ToolShape[]
  cleanup: string[]
  notes: string[]
}

export function newRunRecord(runId: string, mode: RunRecord['mode'], model: string, variant: RunVariant = 'api-token'): RunRecord {
  return {
    runId,
    variant,
    startedAt: new Date().toISOString(),
    mode,
    status: 'running',
    failure: null,
    model,
    turns: 0,
    turnLabels: [],
    unsentTurns: 0,
    costUsd: { perTurn: [], total: null },
    jiraKeysCreated: [],
    jiraKeysMentioned: [],
    jiraKeysCreatedSinceStart: null,
    jiraCrossCheck: null,
    pullRequests: [],
    branches: [],
    cleanup: [],
    notes: []
  }
}

/** Jira site as the manifest's field wants it: https, no trailing slash. */
export function normalizeSite(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '')
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

/** A server URL on this computer only. */
export function isLocalServer(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

/** `work` or a rejection after `ms`; the work itself is not cancelled, so use it for steps that may hang, not to stop one. */
export async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms) })
    ])
  } finally {
    clearTimeout(timer)
  }
}
