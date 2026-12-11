import { createServer } from 'node:http'

/**
 * The dry run's model: one loopback server speaking all four engines' APIs.
 * Asked anything naming DRYCALL, it loads and calls `messages_send` the way
 * that engine does; otherwise it answers "OK". No key, no network, no cost.
 */
type Json = Record<string, unknown>
export const DRY_LINE_WITNESS = 'search for `messages_send`'
const CALL = { to: 'Bob', title: 'Dry run', summary: 'A dry run.', body: 'Goal: check the wiring.', files: ['files/deployment-plan.md'] }

export interface FakeModel { port: number; sawLine(): boolean; requests: string[]; close(): Promise<void> }

export async function startFakeModel(): Promise<FakeModel> {
  const requests: string[] = []
  let line = false
  let n = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += String(chunk) })
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]
      const json = (body: unknown): void => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (req.method === 'GET') return json({ data: [{ id: 'dry-model', object: 'model' }], models: [] })
      let body: Json
      try { body = JSON.parse(raw) as Json } catch { res.writeHead(400); res.end(); return }
      requests.push(`${path} ${raw.length}`)
      if (raw.includes(DRY_LINE_WITNESS) || raw.includes(DRY_LINE_WITNESS.replaceAll('`', '\\u0060'))) line = true
      const id = `d${++n}`
      const sse = (events: [string | null, unknown][]): void => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const [type, data] of events) res.write(`${type ? `event: ${type}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
        res.end()
      }
      const wanted = raw.includes('DRYCALL') && !raw.includes('Sent to Bob') && n < 40
      const searched = raw.includes('"dry_search"')

      if (path.endsWith('/count_tokens')) return json({ input_tokens: 10 })
      if (path.endsWith('/messages')) {
        const offered = ((body.tools as Json[] | undefined) ?? []).map((tool) => String(tool.name))
        const use = !wanted ? null
          : offered.includes('mcp__cinna__messages_send') || searched ? { name: 'mcp__cinna__messages_send', id, input: CALL }
            : offered.includes('ToolSearch') ? { name: 'ToolSearch', id: 'dry_search', input: { query: 'select:mcp__cinna__messages_send', max_results: 5 } } : null
        const block = use ? { type: 'tool_use', id: use.id, name: use.name, input: {} } : { type: 'text', text: '' }
        const delta = use ? { type: 'input_json_delta', partial_json: JSON.stringify(use.input) } : { type: 'text_delta', text: 'OK' }
        const events: Json[] = [
          { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: block },
          { type: 'content_block_delta', index: 0, delta },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: use ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' }
        ]
        return sse(events.map((event) => [String(event.type), event]))
      }
      if (path.endsWith('/responses')) {
        const found = ((body.input as Json[] | undefined) ?? []).filter((item) => item.type === 'tool_search_output').flatMap((item) => (item.tools as Json[] | undefined) ?? [])
        const space = found.find((tool) => tool.type === 'namespace' && JSON.stringify(tool).includes('messages_send'))
        const item: Json = !wanted ? { type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }
          : found.length === 0 && !searched ? { type: 'tool_search_call', id, call_id: 'dry_search', execution: 'client', status: 'completed', arguments: { query: 'messages_send' } }
            : { type: 'function_call', id, call_id: id, name: 'messages_send', ...(space ? { namespace: space.name } : {}), arguments: JSON.stringify(CALL), status: 'completed' }
        return sse([
          ['response.created', { type: 'response.created', response: { id, status: 'in_progress', output: [] } }],
          ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
          ['response.completed', { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]
        ])
      }
      if (path.endsWith('/chat/completions')) {
        const chunk = (delta: Json, finish: string | null = null): Json => ({ id, object: 'chat.completion.chunk', created: 1, model: 'dry-model', choices: [{ index: 0, delta, finish_reason: finish }] })
        const code = `return await tools["cinna"].messages_send(${JSON.stringify(CALL)})`
        return sse(wanted
          ? [[null, chunk({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: 'execute', arguments: JSON.stringify({ code }) } }] })], [null, chunk({}, 'tool_calls')], [null, '[DONE]']]
          : [[null, chunk({ role: 'assistant', content: 'OK' })], [null, chunk({}, 'stop')], [null, '[DONE]']])
      }
      if (/generateContent/i.test(path)) {
        const part = wanted ? { functionCall: { name: 'call_mcp_tool', args: { ServerName: 'cinna', ToolName: 'messages_send', Arguments: CALL, toolAction: 'Sending', toolSummary: 'send' } } } : { text: 'OK' }
        const answer = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 }, modelVersion: 'dry' }
        return /stream/i.test(path) ? sse([[null, answer]]) : json(answer)
      }
      return json({ totalTokens: 10 })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the fake model did not bind a port')
  return {
    port: address.port,
    requests,
    sawLine: () => line,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
  }
}
