/** E2E-only ACP process; a loopback controller holds and releases each real prompt. */
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { agent, ndJsonStream } from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const host = process.env.SCRIPT_ACP_CONTROLLER
if (!host || !host.startsWith('http://127.0.0.1:')) throw new Error('A loopback controller is required')
const pending = new Map()
const sessions = new Map()

/**
 * What OpenCode does after it answers `session/new` or `session/load`: connect
 * the session's MCP servers and list their tools. The driver waits for Cinna's
 * server to see that listing before the first prompt (`awaitCinnaTools`), so a
 * fake that listed only inside a prompt would cost every session that wait's
 * ceiling. Fire and forget; a server that is gone is the driver's problem.
 */
function listCinnaTools(servers) {
  const descriptor = (servers ?? []).find((server) => server.name === 'cinna' && server.type === 'http')
  if (!descriptor?.url?.startsWith('http://127.0.0.1:')) return
  setImmediate(async () => {
    const client = new Client({ name: 'script-e2e-list', version: '1' })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(descriptor.url), {
        requestInit: { headers: Object.fromEntries((descriptor.headers ?? []).map(({ name, value }) => [name, value])) }
      }))
      await client.listTools()
    } catch {
      /* the session's server is gone or refused: nothing to list */
    } finally {
      await client.close().catch(() => undefined)
    }
  })
}

/** POST to the controller and read its JSON answer; the controller may hold it. */
async function ask(path, body, signal) {
  const response = await fetch(`${host}${path}`, { method: 'POST', signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`Controller refused ${path}: ${response.status}`)
  return response.json()
}

/**
 * Send the controller's `updates` on this session, in order: bare `session/update`
 * payloads, or `{ sessionId, update }` for a frame another session sends (a
 * Claude subagent's child session).
 */
async function send(client, sessionId, updates) {
  for (const entry of updates ?? []) {
    const routed = typeof entry.sessionId === 'string' && entry.update && !('sessionUpdate' in entry)
    await client.notify('session/update', routed ? { sessionId: entry.sessionId, update: entry.update } : { sessionId, update: entry })
  }
}

const app = agent({ name: 'script-e2e-acp' })
  .onRequest('initialize', async (ctx) => {
    // The client's advertised capabilities are the witness for what the launcher sends.
    await ask('/initialize', ctx.params)
    return { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [] }
  })
  .onRequest('session/new', (ctx) => {
    const sessionId = `script-${randomUUID()}`
    sessions.set(sessionId, ctx.params.mcpServers ?? [])
    listCinnaTools(ctx.params.mcpServers)
    return { sessionId }
  })
  .onRequest('session/load', (ctx) => { sessions.set(ctx.params.sessionId, ctx.params.mcpServers ?? []); listCinnaTools(ctx.params.mcpServers); return {} })
  .onRequest('session/set_mode', () => ({}))
  .onRequest('session/set_config_option', () => ({ configOptions: [] }))
  .onRequest('session/prompt', async (ctx) => {
    const controller = new AbortController()
    const { sessionId } = ctx.params
    pending.set(sessionId, controller)
    try {
      // `{ text }` alone is a plain reply. `updates` go out before it, and
      // `after: true` asks the controller, once this prompt has returned, for
      // the traffic the agent then sends on its own (a background task ending,
      // a turn nobody prompted) — held until the test releases it.
      let reply = await ask('/prompt', { cwd: process.cwd(), pid: process.pid, ...ctx.params }, controller.signal)
      // `more: true` keeps the prompt open after its `updates`: the controller
      // holds `/more` until the test releases the next stage of the same turn.
      while (reply.more || reply.tools) {
        if (reply.tools) {
          const descriptor = sessions.get(sessionId)?.find((server) => server.name === 'cinna' && server.type === 'http')
          if (!descriptor?.url.startsWith('http://127.0.0.1:')) throw new Error('This folder did not receive Cinna MCP')
          const mcp = new Client({ name: 'script-handover-e2e', version: '1' })
          try {
            await mcp.connect(new StreamableHTTPClientTransport(new URL(descriptor.url), {
              requestInit: { headers: Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value])) }
            }))
            const listed = await mcp.listTools()
            const results = []
            for (const call of reply.tools) {
              const id = call.id ?? randomUUID()
              // `title`, `rawInput` and `meta` spell the call as an engine does (Claude's
              // `_meta.claudeCode.toolName`, Antigravity's `_meta.mcp` and `{arguments}`).
              const shown = { toolCallId: id, title: call.title ?? `mcp__cinna__${call.name}`, kind: 'other',
                rawInput: call.rawInput ?? call.args ?? {}, ...(call.meta ? { _meta: call.meta } : {}) }
              await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', ...shown, status: 'pending' } })
              // `ask`: the engine's own permission request before the call, and the call only when it is allowed.
              let outcome = null
              if (call.ask) {
                const answer = await ctx.client.request('session/request_permission', { sessionId, toolCall: { ...shown, status: 'pending' },
                  options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
                    { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }] })
                outcome = answer?.outcome?.outcome === 'selected' ? answer.outcome.optionId : 'cancelled'
                if (!outcome.startsWith('allow')) {
                  results.push({ name: call.name, outcome })
                  await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' } })
                  continue
                }
              }
              const result = await mcp.callTool({ name: call.name, arguments: call.args ?? {}, _meta: { 'claudecode/toolUseId': id } }, undefined, { signal: controller.signal })
              results.push({ name: call.name, result, outcome })
              await ctx.client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: id,
                status: result.isError ? 'failed' : 'completed', rawOutput: result } })
            }
            reply = await ask('/tools', { sessionId, results, offered: listed.tools.map((tool) => tool.name) }, controller.signal)
          } finally { await mcp.close() }
          continue
        }
        await send(ctx.client, sessionId, reply.updates)
        reply = await ask('/more', { sessionId }, controller.signal)
      }
      const { text, updates, after } = reply
      await send(ctx.client, sessionId, updates)
      if (text) {
        await ctx.client.notify('session/update', { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
      }
      if (after) {
        setTimeout(() => {
          ask('/after', { sessionId })
            .then((reply) => send(ctx.client, sessionId, reply.updates))
            .catch((error) => process.stderr.write(`script-e2e-acp: after failed: ${error}\n`))
        }, 20)
      }
      return { stopReason: 'end_turn' }
    } catch (error) {
      if (!controller.signal.aborted) throw error
      return { stopReason: 'cancelled' }
    } finally { pending.delete(sessionId) }
  })
  // The AIR extension's stop: the controller says what the agent sends first and what it answers.
  .onRequest('_session/async_task/stop', (params) => params, async (ctx) => {
    const { updates, result } = await ask('/stop', ctx.params)
    await send(ctx.client, ctx.params.sessionId, updates)
    return result
  })
  .onNotification('session/cancel', (ctx) => pending.get(ctx.params.sessionId)?.abort())
const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
connection.closed.then(() => process.exit(0)).catch(() => process.exit(1))
