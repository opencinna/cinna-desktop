import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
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
    ({ name: 'createJiraIssue', command: JSON.stringify(input), result, stream, mcp: true })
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
    const facts = extractFacts('IHC', [{ name: 'addCommentToJiraIssue', command: JSON.stringify({ body: 'publish_spec.py --key IHC-9' }), result: 'ok', stream: 'stdout', mcp: true }], [])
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
  const guard = createRequire(import.meta.url)('./atlassianMcpGuard.cjs') as {
    atlassianToolVerdict(tool: string): string
    refusedAsk(text: string, connectorTools?: readonly string[]): string | null
    guardedFetch(real: typeof fetch, log: Log): typeof fetch
  }

  it('allows the three tools and reads, and refuses every other tool', () => {
    for (const tool of ['getAccessibleAtlassianResources', 'createJiraIssue', 'addCommentToJiraIssue', 'getTransitionsForJiraIssue', 'searchJiraIssuesUsingJql', 'lookupJiraAccountId', 'atlassianUserInfo', 'search', 'fetch']) expect(guard.atlassianToolVerdict(tool), tool).toBe('allow')
    for (const tool of ['editJiraIssue', 'transitionJiraIssue', 'deleteJiraIssue', 'createConfluencePage', 'updateConfluencePage', 'addWorklogToJiraIssue', 'getOrCreateThing', 'somethingNew', 'getaway']) expect(guard.atlassianToolVerdict(tool), tool).toBe('refuse')
  })

  it('denies an ask only for an Atlassian tool that is not allowed', () => {
    const ask = (action: string): string => `The agent is asking to ${action}\nAllow once\nDeny`
    expect(guard.refusedAsk(ask('run a command'))).toBeNull()
    expect(guard.refusedAsk(ask('mcp__cinna__tasks_create'), ['editJiraIssue'])).toBeNull()
    expect(guard.refusedAsk(ask('mcp__cinna__editJiraIssue'), ['editJiraIssue'])).toBe('editJiraIssue')
    expect(guard.refusedAsk(ask('mcp__atlassian__createJiraIssue'))).toBeNull()
    expect(guard.refusedAsk(ask('mcp__claude_ai_Atlassian__createConfluencePage'))).toBe('createConfluencePage')
  })

  it('answers a refused tool call itself and passes everything else on', async () => {
    const log: Log = { requests: 0, calls: [] }
    const sent: string[] = []
    const guarded = guard.guardedFetch((async (input: unknown, init?: RequestInit) => { sent.push(`${String(input)} ${String(init?.body ?? '')}`); return new Response('ok') }) as typeof fetch, log)
    const url = 'https://mcp.atlassian.com/v2/mcp'
    const call = (name: string): RequestInit => ({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name } }) })
    expect(await (await guarded(url, call('editJiraIssue'))).json()).toMatchObject({ id: 3, error: { code: -32000 } })
    expect(sent).toEqual([])
    await guarded(url, call('createJiraIssue'))
    await guarded('https://example.com/mcp', call('editJiraIssue'))
    await guarded(url, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token' }) })
    await expect(guarded(url, { method: 'POST', body: new Blob(['x']) })).rejects.toThrow('refused')
    expect(sent).toHaveLength(3)
    expect(log).toEqual({ requests: 4, calls: [{ tool: 'editJiraIssue', verdict: 'refuse' }, { tool: 'createJiraIssue', verdict: 'allow' }, { tool: '(unreadable request)', verdict: 'refuse' }] })
  })
})

describe('toolShapeLines', () => {
  it('names each tool with its input properties', () => {
    expect(toolShapeLines([{ name: 'a', properties: ['x', 'y'] }, { name: 'b', properties: [] }])).toBe('a(x, y)\nb()')
  })
})
