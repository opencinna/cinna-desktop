/**
 * What the billed `VARIANT=mcp` lane (`live-plugin-requirements.spec.ts`) lets an agent call on Atlassian's MCP server,
 * and the guard that holds it to that.
 *
 * On "Ask every time" the app asks about a connector's tool, and the lane denies one outside the list
 * (`refusedAsk`). The guard is the second lock, for a call no ask was raised for: reading the transcript afterwards is
 * too late for a write. Loaded into the app's main process
 * as `-r <this file>`, it wraps the global `fetch` the MCP client uses: a `tools/call` outside the list is answered
 * here with an error and never leaves this computer. The lane reads `globalThis.__cinnaAtlassianMcp` and fails the run.
 *
 * Plain CommonJS: the unit test and the spec require the same file.
 */

/** The two tools of v2 that write which the lane needs; a sign-in granting only reading offers neither. */
const CREATE_TOOL = 'createJiraIssue'
const COMMENT_TOOL = 'addOrEditJiraIssueComment'
const WRITE_TOOLS = [CREATE_TOOL, COMMENT_TOOL]
/** The only project an issue may be created in. */
const WRITE_PROJECT = 'IHC'

/** The tools of v2 that only read. A name in neither this list nor `WRITE_TOOLS` is refused, `executeWrite` and `executeDestructive` included. */
const READ_TOOLS = [
  'getAccessibleAtlassianResources', 'atlassianUserInfo', 'getConfluenceContent', 'searchConfluence', 'getJiraIssue',
  'listJiraIssueComments', 'searchJiraIssuesUsingJql', 'getLoomObjectsContent', 'getGraphContext', 'getGraphObject',
  'getCollaborators', 'getPeopleInfo', 'getWorkActivity', 'getWorkPortfolio', 'discover', 'executeRead', 'search'
]

/**
 * `allow` for a tool that reads, for `createJiraIssue` into the lane's project, and for `addOrEditJiraIssueComment`
 * without a `commentId` (with one it edits a comment that exists); else `refuse`, unknown arguments included.
 */
function atlassianToolVerdict(tool, args) {
  if (!WRITE_TOOLS.includes(tool)) return READ_TOOLS.includes(tool) ? 'allow' : 'refuse'
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'refuse'
  if (tool === CREATE_TOOL) return args.projectKey === WRITE_PROJECT ? 'allow' : 'refuse'
  return 'commentId' in args ? 'refuse' : 'allow'
}

/** How a call is named in the log and in a failure: a write with what it is judged by. */
function callLabel(tool, args) {
  if (tool === CREATE_TOOL) return `${tool}(${args && typeof args.projectKey === 'string' ? args.projectKey.slice(0, 80) : 'no project'})`
  if (tool === COMMENT_TOOL && args && typeof args === 'object' && 'commentId' in args) return `${tool}(commentId)`
  return tool
}

/** The arguments a permission block shows as JSON, or null. */
function shownArguments(text) {
  try {
    // The block shows a value's line breaks as line breaks, which JSON does not allow inside a string.
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
    return JSON.parse(json.replace(/"(?:\\[\s\S]|[^"\\])*"/g, (value) => value.replace(/\r?\n/g, '\\n')))
  } catch {
    return null
  }
}

/**
 * Whether the lane may click Allow once on a permission block with this text. Only an MCP tool of Atlassian's is judged
 * (by its server's name, or as one of `connectorTools` served through Cinna); any other ask is allowed as before.
 * A write whose arguments the block does not show as JSON cannot be judged, so it is refused.
 * Answers the call it refuses, or null.
 */
function refusedAsk(text, connectorTools = []) {
  // The app's own words for a connected server's tool, then an MCP server the engine itself runs.
  const connector = /asking to use a connected MCP server’s tool\s*\n\s*(\S+)\s*\n\s*on ([^\n]+)/.exec(text)
  const mcp = connector ? null : /asking to mcp__(\S+)/.exec(text)
  if (!connector && !mcp) return null
  const at = mcp ? mcp[1].lastIndexOf('__') : -1
  const server = connector ? connector[2] : at === -1 ? '' : mcp[1].slice(0, at)
  const tool = connector ? connector[1] : at === -1 ? mcp[1] : mcp[1].slice(at + 2)
  if (!/atlassian|jira|confluence|rovo/i.test(server) && !connectorTools.includes(tool)) return null
  const args = shownArguments(text)
  return atlassianToolVerdict(tool, args) === 'refuse' ? callLabel(tool, args) : null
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
      const args = m.params && m.params.arguments
      return { tool: callLabel(tool, args), verdict: atlassianToolVerdict(tool, args) }
    })
    log.calls.push(...calls)
    if (!calls.some((c) => c.verdict === 'refuse')) return real(input, init)
    const answers = messages.filter((m) => m && m.id !== undefined).map((m) => ({
      jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Refused by the test lane: this tool is not allowed in this run.' }
    }))
    return new Response(JSON.stringify(Array.isArray(JSON.parse(body)) ? answers : answers[0]), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

module.exports = { WRITE_TOOLS, CREATE_TOOL, WRITE_PROJECT, atlassianToolVerdict, refusedAsk, guardedFetch }

if (process.versions.electron && process.type === 'browser') {
  globalThis.__cinnaAtlassianMcp = { requests: 0, calls: [] }
  globalThis.fetch = guardedFetch(globalThis.fetch, globalThis.__cinnaAtlassianMcp)
}
