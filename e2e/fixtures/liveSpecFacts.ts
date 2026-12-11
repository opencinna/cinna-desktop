import { redact } from './odooTurnChecks'

/**
 * What `live-plugin-requirements.spec.ts` reads out of a billed run, as pure functions: which Jira keys the agent's own
 * `jira.py create` printed, which pull requests and branches `publish_spec.py` named, whether a reply is a final refusal,
 * and the redaction and leak check that keep a token out of every log. No Playwright, no Electron.
 */

export interface TranscriptTool {
  name: string
  /** The shell command, or ''. */
  command: string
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
  /** Keys printed by this run's own `jira.py create`: the only ones an orchestrator may delete. */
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

const isCreate = (tool: TranscriptTool): boolean => /jira\.py["']?\s+create\b/.test(tool.command) && !READ_ONLY.test(tool.command)
const isPublish = (tool: TranscriptTool): boolean => /publish_spec\.py["']?(?:\s|$)/.test(tool.command) && !READ_ONLY.test(tool.command)

/**
 * The facts of a run. A key is "created" only when it is a whole line of the tool output of a `jira.py create` call
 * that did not fail; every other `<project>-<n>` found in commands, outputs or replies is only mentioned.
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

/** The names of the places (never the values) in which any secret form occurs. */
export function leakPlaces(places: Readonly<Record<string, string>>, forms: readonly string[]): string[] {
  const needles = forms.filter((form) => form.length >= 6)
  const patterns = [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, /\bsk-ant-[A-Za-z0-9_-]{8,}/, /\bATATT[A-Za-z0-9_=+-]{10,}/]
  return Object.entries(places)
    .filter(([, text]) => needles.some((needle) => text.includes(needle)) || patterns.some((pattern) => pattern.test(text)))
    .map(([name]) => name)
}

/* ------------------------------------------------------------ run record */

export interface RunRecord {
  runId: string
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
  cleanup: string[]
  notes: string[]
}

export function newRunRecord(runId: string, mode: RunRecord['mode'], model: string): RunRecord {
  return {
    runId,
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
