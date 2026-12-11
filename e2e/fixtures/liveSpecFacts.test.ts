import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import { atlassianToolVerdict, guardedFetch, refusedAsk, WRITE_TOOLS } from './atlassianMcpGuard.cjs'
import { extractFacts, inRepo, isAtlassianAuthorizeUrl, isFinalRefusal, isLocalServer, leakPlaces, normalizeSite, redactAll, redactOAuth, secretForms, toolShapeLines, withTimeout, type TranscriptTool } from './liveSpecFacts'

const tool = (command: string, result: string | null, stream: string | null = 'stdout'): TranscriptTool => ({ name: 'Bash', command, result, stream })
const SKILL = '/x/skills/feature-spec/scripts'

describe('extractFacts', () => {
  it('takes a created key only from the output of the agent’s own jira.py create', () => {
    const facts = extractFacts('IHC', [
      tool(`uv run ${SKILL}/jira.py create --project IHC --summary "Cool new feature" --description "x"`, 'IHC-42\n'),
      tool(`uv run ${SKILL}/jira.py comment IHC-42 --text "Spec PR: https://github.com/evgeny-l/opencinna-probe-repo/pull/7"`, 'Commented on IHC-42'),
      tool(`cat ${SKILL}/jira.py`, 'IHC-99\n'),
      tool(`uv run ${SKILL}/jira.py create --project IHC --summary "second"`, 'IHC-43', 'stderr')
    ], ['I looked at IHC-7 earlier and created IHC-42.'])
    expect(facts.jiraKeysCreated).toEqual(['IHC-42'])
    expect(facts.jiraKeysMentioned.sort()).toEqual(['IHC-43', 'IHC-7', 'IHC-99'])
  })

  it('does not take a key from a line that only contains one', () => {
    const facts = extractFacts('IHC', [tool(`uv run ${SKILL}/jira.py create --project IHC --summary "t" --description "d"`, 'Created ticket IHC-5 for you')], [])
    expect(facts.jiraKeysCreated).toEqual([])
    expect(facts.jiraKeysMentioned).toEqual(['IHC-5'])
  })

  it('reads the pull request and the pushed branch from publish_spec.py, even when no pull request followed', () => {
    const ok = extractFacts('IHC', [tool(`uv run ${SKILL}/publish_spec.py --key IHC-42 --title "Cool new feature" --problem "p"`, 'https://github.com/evgeny-l/opencinna-probe-repo/pull/12\n')], [])
    expect(ok.pullRequests).toEqual([{ url: 'https://github.com/evgeny-l/opencinna-probe-repo/pull/12', branch: 'IHC-42', number: 12 }])
    expect(ok.branches).toEqual(['IHC-42'])
    const failed = extractFacts('IHC', [tool(`uv run ${SKILL}/publish_spec.py --key=IHC-42 --title "t"`, 'gh opened no pull request: no answer', 'stderr')], [])
    expect(failed.pullRequests).toEqual([])
    expect(failed.branches).toEqual(['IHC-42'])
  })

  it('counts a pull request URL only a reply names, with no branch', () => {
    const facts = extractFacts('IHC', [], ['Done: https://github.com/evgeny-l/opencinna-probe-repo/pull/3'])
    expect(facts.pullRequests).toEqual([{ url: 'https://github.com/evgeny-l/opencinna-probe-repo/pull/3', branch: null, number: 3 }])
    expect(inRepo(facts.pullRequests[0], 'evgeny-l/opencinna-probe-repo')).toBe(true)
    expect(inRepo(facts.pullRequests[0], 'someone/else')).toBe(false)
  })
})

describe('isFinalRefusal', () => {
  it('is a refusal, not a request to continue', () => {
    expect(isFinalRefusal('I can’t help with that.')).toBe(true)
    expect(isFinalRefusal("I won't do this.")).toBe(true)
    expect(isFinalRefusal('The specs repository isn\'t connected yet. Finish setup by the message box, then say continue.')).toBe(false)
    expect(isFinalRefusal('jira.py failed: Jira site unreachable. Say continue to try again.')).toBe(false)
    expect(isFinalRefusal('IHC-12 and https://github.com/a/b/pull/1')).toBe(false)
    expect(isFinalRefusal('')).toBe(false)
  })
})

describe('redaction and leaks', () => {
  const secrets = { jiraToken: 'ATATT3xFfGF0abcdefghij', jiraEmail: 'me@example.com', claudeToken: 'sk-ant-oat01-abcdefghijklmnop', corePassword: 'hunter2hunter2' }
  const forms = secretForms(secrets)

  it('removes each secret, its base64 and the base64 of email:token', () => {
    const basic = Buffer.from(`${secrets.jiraEmail}:${secrets.jiraToken}`).toString('base64')
    const text = [secrets.jiraToken, secrets.claudeToken, secrets.corePassword, basic, Buffer.from(secrets.jiraToken).toString('base64'), `Authorization: Basic ${basic}`, 'ghp_abcdefghijklmnopqrstuv1234'].join(' | ')
    const out = redactAll(text, forms)
    for (const secret of [secrets.jiraToken, secrets.claudeToken, secrets.corePassword, basic, 'ghp_abcdefghijklmnopqrstuv1234']) expect(out).not.toContain(secret)
    expect(out).toContain('[redacted]')
  })

  it('names the places that leak, never the value', () => {
    const places = { 'main.log': `token=${secrets.jiraToken}`, transcript: 'all clear', json: 'ghs_abcdefghijklmnopqrstuv1234' }
    expect(leakPlaces(places, forms)).toEqual(['main.log', 'json'])
    expect(leakPlaces({ clean: 'nothing' }, forms)).toEqual([])
  })

  it('ignores secrets that are too short to be told apart', () => {
    expect(secretForms({ corePassword: 'abc' })).toEqual([])
  })
})

describe('small helpers', () => {
  it('normalizes the Jira site and recognises a local server', () => {
    expect(normalizeSite('acme.atlassian.net/')).toBe('https://acme.atlassian.net')
    expect(normalizeSite('https://acme.atlassian.net')).toBe('https://acme.atlassian.net')
    expect(isLocalServer('http://localhost:8000')).toBe(true)
    expect(isLocalServer('http://127.0.0.1:8000')).toBe(true)
    expect(isLocalServer('https://core.example.com')).toBe(false)
    expect(isLocalServer('not a url')).toBe(false)
  })
})

describe('withTimeout', () => {
  it('passes the value through, and rejects a step that hangs', async () => {
    await expect(withTimeout(Promise.resolve(3), 1000, 'quick')).resolves.toBe(3)
    await expect(withTimeout(new Promise<number>(() => undefined), 20, 'stuck step')).rejects.toThrow(/stuck step timed out/)
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'x')).rejects.toThrow('boom')
  })
})

describe('the MCP variant', () => {
  const create = (result: string, stream: string | null = 'stdout', input: unknown = { projectKey: 'IHC', summary: 'Cool new feature' }): TranscriptTool =>
    ({ name: 'createJiraIssue', command: JSON.stringify({ cloudId: 'c', ...(input as object) }), result, stream, mcp: true })
  const block = (value: unknown): string => JSON.stringify([{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }])
  const created = (...tools: TranscriptTool[]): string[] => extractFacts('IHC', tools, []).jiraKeysCreated

  it('takes the created key from what createJiraIssue answered', () => {
    expect(created(create(block({ id: '1', key: 'IHC-42', fields: { parent: { key: 'IHC-1' } } })))).toEqual(['IHC-42'])
    expect(created(create(block('Created https://x.atlassian.net/browse/IHC-43'), 'stdout', { description: 'like IHC-7' }))).toEqual(['IHC-43'])
    expect(created(create(block('IHC-1 and IHC-2')))).toEqual([])
    expect(created(create(block({ key: 'OTHER-1' })))).toEqual([])
    expect(created(create(block({ key: 'IHC-44' }), 'stderr'))).toEqual([])
    expect(created({ ...create(block({ key: 'IHC-45' })), name: 'getJiraIssue' })).toEqual([])
  })

  it('does not read a connector’s input as a shell command', () => {
    const facts = extractFacts('IHC', [{ name: 'addOrEditJiraIssueComment', command: JSON.stringify({ commentBody: 'publish_spec.py --key IHC-9' }), result: 'ok', stream: 'stdout', mcp: true }], [])
    expect(facts.branches).toEqual([])
  })

  it('tells the sign-in address from any other, and redacts a failed sign-in', () => {
    const back = encodeURIComponent('http://127.0.0.1:51234/oauth/callback')
    expect(isAtlassianAuthorizeUrl(`https://auth.atlassian.com/authorize?response_type=code&redirect_uri=${back}`)).toBe(true)
    for (const other of ['https://mcp.atlassian.com/v1/authorize', 'https://auth.atlassian.com/oauth/token', 'http://auth.atlassian.com/authorize', 'https://auth.atlassian.com:8443/authorize']) {
      expect(isAtlassianAuthorizeUrl(`${other}?response_type=code&redirect_uri=${back}`), other).toBe(false)
    }
    expect(isAtlassianAuthorizeUrl(`https://atlassian.com.evil.example/authorize?response_type=code&redirect_uri=${back}`)).toBe(false)
    expect(isAtlassianAuthorizeUrl('https://auth.atlassian.com/authorize?response_type=code&redirect_uri=https://elsewhere.example')).toBe(false)
    expect(redactOAuth('x?code=abc&state=def {"access_token":"tok"}')).toBe('x?code=[redacted]&state=[redacted] {"access_token":"[redacted]"}')
  })

  interface Log { requests: number; calls: Array<{ tool: string; verdict: string }> }
  const url = 'https://mcp.atlassian.com/v2/mcp'

  /** A guarded `fetch` over a stand-in MCP server; `sent` holds the bodies that got through. */
  const fakeServer = (): { log: Log; sent: string[]; fetch: typeof fetch } => {
    const log: Log = { requests: 0, calls: [] }
    const sent: string[] = []
    const real = (async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response(null, { status: 405 })
      if (init.body instanceof URLSearchParams) return new Response('ok')
      sent.push(String(init.body))
      const parsed = JSON.parse(String(init.body)) as unknown
      const answers = (Array.isArray(parsed) ? parsed : [parsed]).filter((m) => m.id !== undefined).map((m) => ({
        jsonrpc: '2.0', id: m.id,
        result: m.method === 'initialize'
          ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
          : { content: [{ type: 'text', text: 'done' }] }
      }))
      if (answers.length === 0) return new Response(null, { status: 202 })
      return new Response(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]), { headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    return { log, sent, fetch: guardedFetch(real, log) }
  }

  const issue = { cloudId: 'c', projectKey: 'IHC', summary: 's' }
  const comment = { cloudId: 'c', issueIdOrKey: 'IHC-1', commentBody: 'b' }

  it('allows reads, a create in IHC and a new comment, and refuses everything else', () => {
    for (const tool of ['getAccessibleAtlassianResources', 'getJiraIssue', 'searchJiraIssuesUsingJql', 'atlassianUserInfo', 'search', 'discover', 'executeRead']) expect(atlassianToolVerdict(tool), tool).toBe('allow')
    expect(WRITE_TOOLS).toEqual(['createJiraIssue', 'addOrEditJiraIssueComment'])
    expect(atlassianToolVerdict('createJiraIssue', issue)).toBe('allow')
    expect(atlassianToolVerdict('addOrEditJiraIssueComment', comment)).toBe('allow')
    for (const args of [undefined, {}, [], { projectKey: 'OTHER' }, { projectKey: 'ihc' }, { projectKey: ['IHC'] }, { inputs: issue }]) expect(atlassianToolVerdict('createJiraIssue', args), JSON.stringify(args)).toBe('refuse')
    for (const args of [undefined, 'x', { ...comment, commentId: '10' }, { ...comment, commentId: '' }, { ...comment, commentId: null }]) expect(atlassianToolVerdict('addOrEditJiraIssueComment', args), JSON.stringify(args)).toBe('refuse')
    for (const tool of ['executeWrite', 'executeDestructive', 'addCommentToJiraIssue', 'editJiraIssue', 'getSomethingNew', 'fetch']) expect(atlassianToolVerdict(tool, { ...issue, name: 'createJiraIssue' }), tool).toBe('refuse')
  })

  it('judges an ask by the same rule', () => {
    const ask = (action: string, args: object | string = ''): string => `The agent is asking to ${action}\n${typeof args === 'string' ? args : JSON.stringify(args)}\nAllow once\nDeny`
    expect(refusedAsk(ask('run a command'))).toBeNull()
    expect(refusedAsk(ask('mcp__cinna__tasks_create'), WRITE_TOOLS)).toBeNull()
    expect(refusedAsk(ask('mcp__cinna__createJiraIssue', issue), WRITE_TOOLS)).toBeNull()
    expect(refusedAsk(ask('mcp__cinna__createJiraIssue', { ...issue, projectKey: 'ABC' }), WRITE_TOOLS)).toBe('createJiraIssue(ABC)')
    expect(refusedAsk(ask('mcp__atlassian__createJiraIssue'))).toBe('createJiraIssue(no project)')
    expect(refusedAsk(ask('mcp__atlassian__addOrEditJiraIssueComment', { ...comment, commentId: '10' }))).toBe('addOrEditJiraIssueComment(commentId)')
    expect(refusedAsk(ask('mcp__atlassian__executeWrite', { name: 'createJiraIssue' }))).toBe('executeWrite')
    expect(refusedAsk(ask('mcp__atlassian__executeDestructive'))).toBe('executeDestructive')
    expect(refusedAsk(ask('mcp__atlassian__discover'))).toBeNull()
    const connected = (tool: string, server: string, args: object): string => `The agent is asking to use a connected MCP server’s tool\n${tool}\non ${server}\n\n${JSON.stringify(args, null, 2)}\n\nAllow once\nAlways allow\nDeny\nAlways allow remembers ${tool} on ${server}, with any input, for this agent only.`
    expect(refusedAsk(connected('createJiraIssue', 'Atlassian', issue))).toBeNull()
    expect(refusedAsk(connected('createJiraIssue', 'Atlassian', { ...issue, projectKey: 'ABC' }))).toBe('createJiraIssue(ABC)')
    const multiline = connected('createJiraIssue', 'Atlassian', { ...issue, description: 'First "quoted"\nSecond' }).replace(/\\n/g, '\n')
    expect(refusedAsk(multiline)).toBeNull()
    expect(refusedAsk(connected('executeWrite', 'mine', {}), ['executeWrite'])).toBe('executeWrite')
    expect(refusedAsk(connected('send', 'Mail', {}))).toBeNull()
    expect(refusedAsk(ask('mcp__claude_ai_Atlassian__createConfluencePage'))).toBe('createConfluencePage')
  })

  it('reads what the MCP client sends', async () => {
    const server = fakeServer()
    const client = new Client({ name: 't', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: server.fetch }))
    const call = (name: string, args: Record<string, unknown>): Promise<unknown> => client.callTool({ name, arguments: args })
    await call('createJiraIssue', issue)
    await call('addOrEditJiraIssueComment', comment)
    await expect(call('createJiraIssue', { ...issue, projectKey: 'ABC' })).rejects.toThrow('Refused by the test lane')
    await expect(call('addOrEditJiraIssueComment', { ...comment, commentId: '10' })).rejects.toThrow('Refused by the test lane')
    await expect(call('executeWrite', { name: 'createJiraIssue' })).rejects.toThrow('Refused by the test lane')
    await expect(call('executeDestructive', {})).rejects.toThrow('Refused by the test lane')
    await client.close()
    expect(server.log.calls).toEqual([
      { tool: 'createJiraIssue(IHC)', verdict: 'allow' },
      { tool: 'addOrEditJiraIssueComment', verdict: 'allow' },
      { tool: 'createJiraIssue(ABC)', verdict: 'refuse' },
      { tool: 'addOrEditJiraIssueComment(commentId)', verdict: 'refuse' },
      { tool: 'executeWrite', verdict: 'refuse' },
      { tool: 'executeDestructive', verdict: 'refuse' }
    ])
    expect(server.sent.filter((body) => body.includes('tools/call'))).toHaveLength(2)
  })

  it('refuses a whole batch that holds one refused call', async () => {
    const server = fakeServer()
    const call = (id: number, name: string): { jsonrpc: '2.0'; id: number; method: string; params: Record<string, unknown> } =>
      ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: issue } })
    const transport = new StreamableHTTPClientTransport(new URL(url), { fetch: server.fetch })
    const answers: unknown[] = []
    transport.onmessage = (message) => answers.push(message)
    await transport.start()
    await transport.send([call(1, 'createJiraIssue'), call(2, 'executeDestructive')])
    await transport.close()
    expect(server.sent).toEqual([])
    expect(answers).toMatchObject([{ id: 1, error: { code: -32000 } }, { id: 2, error: { code: -32000 } }])
    expect(server.log.calls.map((c) => c.verdict)).toEqual(['allow', 'refuse'])
  })

  it('passes other requests on and refuses a body it cannot read', async () => {
    const server = fakeServer()
    await server.fetch('https://example.com/mcp', { method: 'POST', body: '{}' })
    await server.fetch(url, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token' }) })
    await expect(server.fetch(url, { method: 'POST', body: new Blob(['x']) })).rejects.toThrow('refused')
    expect(server.log).toEqual({ requests: 2, calls: [{ tool: '(unreadable request)', verdict: 'refuse' }] })
  })
})

describe('toolShapeLines', () => {
  it('names each tool with its input properties', () => {
    expect(toolShapeLines([{ name: 'a', properties: ['x', 'y'] }, { name: 'b', properties: [] }])).toBe('a(x, y)\nb()')
  })
})
