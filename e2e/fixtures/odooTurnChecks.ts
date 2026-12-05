/**
 * What `live-plugin-credentials-odoo.spec.ts` judges a billed turn by. Pure, so it can be exercised without a turn.
 */

export interface TurnTool {
  name: string
  /** The shell command, for a tool that runs one; else empty. */
  command: string
  /** The paired `tool_result`, or null when none was stored. */
  result: string | null
  /** `stderr` is a failed or refused call. */
  stream: string | null
}

/** Odoo unreachable, or the credential not found. Applied to answers and to the output of Odoo calls only. */
export const UNREACHABLE = /connection ?refused|ECONNREFUSED|could not resolve|name or service not known|nodename nor servname|getaddrinfo|ENOTFOUND|gaierror|not_linked|CredentialMissing/i

const includesAny = (text: string, names: readonly string[]): boolean => {
  const hay = text.toLowerCase()
  return names.some((n) => n.trim().length >= 4 && hay.includes(n.trim().toLowerCase()))
}

/**
 * The calls that ran something against Odoo: the RPC helper run with a verb (directly, through Python or `uv run`),
 * XML-RPC or the helper imported in code, or any Python command whose output holds one of `known` (a script written to
 * a file first). Reading the skill's own files is not one, so the error names in their text are never judged.
 */
export function odooCalls(tools: readonly TurnTool[], known: readonly string[]): TurnTool[] {
  return tools.filter((t) =>
    /odoo_rpc(\.py)?["']?\s+(whoami|call)\b|\.execute_kw\(|ServerProxy\(|from odoo_rpc import\b|import odoo_rpc\b/.test(t.command) ||
    (/\b(python[\d.]*|uv run)\b/.test(t.command) && includesAny(t.result ?? '', known)))
}

export function succeeded(call: TurnTool): boolean {
  return call.result !== null && call.stream !== 'stderr' && !UNREACHABLE.test(call.result) && !/Odoo error:|Traceback \(most recent call last\)/.test(call.result)
}

const squash = (s: string): string => s.replace(/\s+/g, ' ')

/** Why turn 1 fails, empty when it passes: the exact user name, and no unreachable text. */
export function whoAmIProblems(answer: string, tools: readonly TurnTool[], userName: string): string[] {
  const problems: string[] = []
  if (!squash(answer).includes(squash(userName))) problems.push(`the answer does not name ${userName}`)
  if (UNREACHABLE.test(answer)) problems.push('the answer reports a connection or credential error')
  if (odooCalls(tools, [userName]).some((c) => UNREACHABLE.test(c.result ?? ''))) problems.push('an Odoo call’s output reports a connection or credential error')
  return problems
}

/** Why turn 2 fails: a successful partner query, and an answer that names a real partner or says none matched. */
export function partnerProblems(answer: string, tools: readonly TurnTool[], partners: readonly string[]): string[] {
  const problems: string[] = []
  const queried = odooCalls(tools, partners).filter(succeeded)
    .some((c) => /res\.partner/.test(c.command) || includesAny(c.result ?? '', partners))
  if (!queried) problems.push('no tool call queried Odoo partners successfully')
  const none = /\b(no|none|zero|0)\b[^.\n]{0,80}\b(partner|agenc|match|result|record|found)|(does ?n[o'’]t|do ?n[o'’]t|not)\s+(exist|have|available|present|installed|defined)|(couldn[o'’]t|could not|did ?n[o'’]t) find|no such field|invalid field/i
  if (!includesAny(answer, partners) && !none.test(answer)) problems.push('the answer names no partner Odoo returns and does not say that none matched')
  if (UNREACHABLE.test(answer)) problems.push('the answer reports a connection or credential error')
  return problems
}

/** For the run log: keys, tokens and the given secrets out. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join('[redacted]')
  return out
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/((?:access_token|refresh_token|client_secret|password|api_key|bearer)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_.-]{16,}|[A-Za-z0-9_+=-]{32,}/g, '[redacted]')
}
