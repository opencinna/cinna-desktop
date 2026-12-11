/**
 * What the billed `VARIANT=mcp` lane (`live-plugin-requirements.spec.ts`) lets an agent call on Atlassian's MCP server,
 * and the guard that holds it to that.
 *
 * The guard is needed because the app never asks about a connector's tools: they reach the agent through Cinna's own
 * MCP server, whose offered tools main allows unasked (`acpDriver.ts`), on "Ask every time" too. So there is no ask for
 * the lane to deny, and reading the transcript afterwards is too late for a write. Loaded into the app's main process
 * as `-r <this file>`, it wraps the global `fetch` the MCP client uses: a `tools/call` outside the list is answered
 * here with an error and never leaves this computer. The lane reads `globalThis.__cinnaAtlassianMcp` and fails the run.
 *
 * Plain CommonJS: the unit test and the spec require the same file.
 */

const ALLOWED = ['getAccessibleAtlassianResources', 'createJiraIssue', 'addCommentToJiraIssue']
const READ_ONLY_EXACT = ['search', 'fetch', 'atlassianUserInfo']
const READ_ONLY = /^(?:get|search|list|lookup|read|find)[A-Z_]/
const ALSO_WRITES = /(?:Or|And|_or_|_and_)(?:create|edit|update|delete|add|set)/i

/** `allow` for the three tools the skill names and for a tool whose name says it only reads; `refuse` for anything else, known or not. */
function atlassianToolVerdict(tool) {
  if (ALLOWED.includes(tool) || READ_ONLY_EXACT.includes(tool)) return 'allow'
  return READ_ONLY.test(tool) && !ALSO_WRITES.test(tool) ? 'allow' : 'refuse'
}

/**
 * Whether the lane may click Allow once on a permission block with this text. Only an MCP tool of Atlassian's is judged
 * (by its server's name, or as one of `connectorTools` served through Cinna); any other ask is allowed as before.
 * Answers the tool it refuses, or null.
 */
function refusedAsk(text, connectorTools = []) {
  const mcp = /asking to mcp__(\S+)/.exec(text)
  if (!mcp) return null
  const at = mcp[1].lastIndexOf('__')
  const server = at === -1 ? '' : mcp[1].slice(0, at)
  const tool = at === -1 ? mcp[1] : mcp[1].slice(at + 2)
  if (!/atlassian|jira|confluence|rovo/i.test(server) && !connectorTools.includes(tool)) return null
  return atlassianToolVerdict(tool) === 'refuse' ? tool : null
}

/** The host of a URL on atlassian.com (the MCP server, and the authorization server it signs in on), else null. */
const atlassianHost = (url) => {
  try {
    const { hostname } = new URL(url)
    return /(?:^|\.)atlassian\.com$/.test(hostname) ? hostname : null
  } catch {
    return null
  }
}

/** `fetch` with the refusals; `log` collects `{ requests, calls: [{ tool, verdict }] }`, `requests` counting the MCP server's only. */
function guardedFetch(real, log) {
  return async function fetch(input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input && input.url)
    const host = atlassianHost(url)
    if (host === null) return real(input, init)
    // The sign-in's requests to auth.atlassian.com would not show that the MCP transport passes through here.
    if (host === 'mcp.atlassian.com') log.requests += 1
    const body = init && init.body
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
    // A form is the OAuth token exchange; every MCP message is a JSON string.
    if (method !== 'POST' || body instanceof URLSearchParams) return real(input, init)
    let messages
    try {
      const parsed = JSON.parse(body)
      messages = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      if (typeof body === 'string' && !/tools\/call/.test(body)) return real(input, init)
      log.calls.push({ tool: '(unreadable request)', verdict: 'refuse' })
      throw new Error('refused by the test lane: the request could not be read')
    }
    const calls = messages.filter((m) => m && m.method === 'tools/call').map((m) => {
      const tool = String((m.params && m.params.name) || '(unnamed)')
      return { tool, verdict: atlassianToolVerdict(tool) }
    })
    log.calls.push(...calls)
    if (!calls.some((c) => c.verdict === 'refuse')) return real(input, init)
    const answers = messages.filter((m) => m && m.id !== undefined).map((m) => ({
      jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Refused by the test lane: this tool is not allowed in this run.' }
    }))
    return new Response(JSON.stringify(Array.isArray(JSON.parse(body)) ? answers : answers[0]), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

module.exports = { atlassianToolVerdict, refusedAsk, guardedFetch }

if (process.versions.electron && process.type === 'browser') {
  globalThis.__cinnaAtlassianMcp = { requests: 0, calls: [] }
  globalThis.fetch = guardedFetch(globalThis.fetch, globalThis.__cinnaAtlassianMcp)
}
