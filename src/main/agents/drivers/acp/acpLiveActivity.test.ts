import { describe, expect, it } from 'vitest'
import type { SessionNotification } from '@agentclientprotocol/sdk'
import { createLiveActivityWatch } from './acpLiveActivity'
import { compactionToolCall } from '../../../../../node_modules/@agentclientprotocol/claude-agent-acp/dist/tool-calls/reporters/compaction.js'

function watch() {
  const told: [string, string][] = []
  const observe = createLiveActivityWatch((toolId, activity) => told.push([toolId, activity]))
  return { told, see: (update: Record<string, unknown>) => observe({ sessionId: 's', update } as unknown as SessionNotification) }
}
const call = (id: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'x', ...patch })

describe('what a tool call is', () => {
  it.each([
    ['execute', 'bash'], ['read', 'read'], ['edit', 'edit'], ['delete', 'edit'], ['move', 'edit'], ['search', 'search'], ['fetch', 'web'],
    ['think', 'work'], ['switch_mode', 'work'], ['other', 'work'], [undefined, 'work']
  ])('reads the kind %s as %s', (kind, activity) => {
    const w = watch()
    w.see(call('t', kind ? { kind } : {}))
    expect(w.told).toEqual([['t', activity]])
  })

  it('reads the adapter’s own compaction call as a compaction', () => {
    const w = watch()
    w.see(compactionToolCall.started('c', false) as Record<string, unknown>)
    w.see(compactionToolCall.finished('c', 'completed', {}, false, false) as Record<string, unknown>)
    expect(w.told).toEqual([['c', 'compact']])
  })

  it.each([
    ['Claude', { kind: 'think', title: 'Look around', _meta: { claudeCode: { toolName: 'Agent' } } }],
    ['OpenCode', { kind: 'think', title: 'task' }],
    ['Codex', { kind: 'other', name: 'spawn_agent', title: 'Spawn' }]
  ])('reads %s’s subagent call as an agent', (_engine, patch) => {
    const w = watch()
    w.see(call('t', patch))
    expect(w.told).toEqual([['t', 'agent']])
  })

  it('reads a subagent’s own calls as an agent, whatever they are', () => {
    const w = watch()
    w.see(call('t', { kind: 'execute', _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: 'a' } } }))
    w.see(call('u', { kind: 'read', _meta: { cinna: { parentToolCallId: 'a' } } }))
    expect(w.told).toEqual([['t', 'agent'], ['u', 'agent']])
  })

  it('tells a call once, again only when it turns out to be something else', () => {
    const w = watch()
    w.see({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } })
    w.see(call('t', { kind: 'other' }))
    w.see({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'in_progress' })
    w.see({ sessionUpdate: 'tool_call_update', toolCallId: 't', kind: 'execute' })
    w.see({ sessionUpdate: 'tool_call_update', toolCallId: 't', kind: 'other', status: 'completed' })
    expect(w.told).toEqual([['t', 'work'], ['t', 'bash']])
  })
})
