import { describe, expect, it } from 'vitest'
import { estimateAddon, estimateLabel, estimateTooltip, formatTokens, tokensOfChars, toolChars } from './contextEstimate'
import { listsUpFront } from './engineSupport'

const tool = (name: string, description = '', inputSchema: unknown = { type: 'object' }): { name: string; description: string; inputSchema: unknown } => ({ name, description, inputSchema })

describe('context estimate', () => {
  it('counts a character in four as a token, rounded up', () => {
    expect(tokensOfChars(0)).toBe(0)
    expect(tokensOfChars(1)).toBe(1)
    expect(tokensOfChars(8)).toBe(2)
    expect(tokensOfChars(9)).toBe(3)
  })

  it('measures a tool as its name, description and input schema in JSON', () => {
    const t = tool('search', 'Find things', { type: 'object', properties: { q: { type: 'string' } } })
    expect(toolChars(t)).toBe(JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }).length)
  })

  it('sums a connected connector’s tools', () => {
    const tools = [tool('a', 'x'.repeat(100)), tool('b')]
    const chars = toolChars(tools[0]) + toolChars(tools[1])
    expect(estimateAddon({ key: 'mcp:1', connectors: [{ name: 'GitHub', tools }] })).toEqual({
      key: 'mcp:1',
      tokens: Math.ceil(chars / 4),
      parts: { tools: Math.ceil(chars / 4), skills: 0, commands: 0, agents: 0 },
      notConnected: []
    })
  })

  it('knows nothing of a connector that is not connected', () => {
    expect(estimateAddon({ key: 'mcp:1', connectors: [{ name: 'GitHub', tools: null }] })).toEqual({
      key: 'mcp:1', tokens: null, parts: { tools: null, skills: 0, commands: 0, agents: 0 }, notConnected: ['GitHub']
    })
  })

  it('adds a plugin’s skills, commands and agents to its connected connectors, naming the ones left out', () => {
    const estimate = estimateAddon({
      key: 'plugin:p',
      connectors: [{ name: 'up', tools: [tool('t')] }, { name: 'down', tools: null }],
      skills: [{ name: 'skill', description: 'd'.repeat(39) }],
      commands: [{ name: 'cmd', description: 'e'.repeat(5) }],
      agents: [{ name: 'agent', description: null }]
    })
    expect(estimate.parts).toEqual({ tools: tokensOfChars(toolChars(tool('t'))), skills: 11, commands: 2, agents: 2 })
    expect(estimate.tokens).toBe(tokensOfChars(toolChars(tool('t'))) + 15)
    expect(estimate.notConnected).toEqual(['down'])
  })

  it('counts what it knows of a plugin whose connectors are all down', () => {
    const estimate = estimateAddon({ key: 'plugin:p', connectors: [{ name: 'down', tools: null }], skills: [{ name: 'abcd', description: 'efgh' }] })
    expect(estimate.parts.tools).toBeNull()
    expect(estimate.tokens).toBe(2)
  })

  it('reads zero, not unknown, for a plugin with nothing up front', () => {
    expect(estimateAddon({ key: 'plugin:p', connectors: [] }).tokens).toBe(0)
  })

  it('formats exactly under a thousand and with one decimal above', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1000)).toBe('1.0k')
    expect(formatTokens(2412)).toBe('2.4k')
    expect(estimateLabel({ tokens: 2412 })).toBe('≈ 2.4k tokens')
    expect(estimateLabel({ tokens: null })).toBeNull()
    expect(estimateLabel(undefined)).toBeNull()
  })

  it('explains the breakdown, and what it left out', () => {
    expect(estimateTooltip({ key: 'plugin:p', tokens: 2400, parts: { tools: 1900, skills: 300, commands: 200, agents: 0 }, notConnected: ['Linear'] }))
      .toBe('About 2,400 tokens in front of the model in every session: tool definitions 1,900 · skill descriptions 300 · commands 200. Skill bodies load only when used. Not counting Linear — not connected.')
    expect(estimateTooltip({ key: 'mcp:1', tokens: 120, parts: { tools: 120, skills: 0, commands: 0, agents: 0 }, notConnected: [] }))
      .toBe('About 120 tokens in front of the model in every session: tool definitions 120.')
    expect(estimateTooltip({ key: 'mcp:1', tokens: null, parts: { tools: null, skills: 0, commands: 0, agents: 0 }, notConnected: ['x'] })).toBeNull()
  })

  it('lists commands and agents up front only on Claude', () => {
    expect(listsUpFront('claude', 'commands')).toBe(true)
    expect(listsUpFront('claude', 'agents')).toBe(true)
    for (const engine of ['opencode', 'codex', 'antigravity'] as const) {
      expect(listsUpFront(engine, 'commands')).toBe(false)
      expect(listsUpFront(engine, 'agents')).toBe(false)
    }
  })
})
