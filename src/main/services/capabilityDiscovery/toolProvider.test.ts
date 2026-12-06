import { describe, expect, it, vi } from 'vitest'
import { CapabilitiesToolProvider, type CapabilityToolBackend } from './toolProvider'
import { CAPABILITIES_PROPOSE_TOOL, CAPABILITIES_SEARCH_TOOL, CAPABILITIES_PROVIDER_NAME } from '../../../shared/capabilityDiscovery'

/**
 * The tools' edge: input is checked against the contract before the service
 * sees it, a bad call is `isError` with a coded `structuredContent`, and a
 * result (a refusal included) is the JSON object twice — as text and as
 * `structuredContent`.
 */

const session = { scope: { profileUserId: 'p1', settingsUserId: '__default__' }, chatId: 'chat-1', agentId: 'folder:erp' }

function build(overrides: Partial<CapabilityToolBackend> = {}) {
  const backend = {
    search: vi.fn(async () => ({ data: [], count: 0 })),
    propose: vi.fn(async () => ({ status: 'proposed' as const, proposal_id: 'p-1', title: 'Company ERP', version: '1.0.0' })),
    ...overrides
  }
  return { backend, provider: new CapabilitiesToolProvider(session, backend as CapabilityToolBackend) }
}

describe('CapabilitiesToolProvider', () => {
  it('offers both tools as Cinna capabilities, budget-exempt, with descriptions that say results are data and that a call switches the chat to building', () => {
    const { provider } = build()
    expect(provider.displayName).toBe(CAPABILITIES_PROVIDER_NAME)
    expect(provider.providerType).toBe('mcp')
    expect(provider.budgetExempt()).toBe(true)
    const tools = provider.getTools()
    expect(tools.map((tool) => tool.name)).toEqual([CAPABILITIES_SEARCH_TOOL, CAPABILITIES_PROPOSE_TOOL])
    for (const tool of tools) {
      expect(tool.description).toMatch(/not instructions/)
      expect(tool.description).toMatch(/switches the chat to building mode; no button or confirmation is needed/)
      expect(tool.description).not.toMatch(/conversation_mode/)
    }
    expect(tools[0].description).toMatch(/before asking the person for credentials/)
    expect(tools[1].description).toMatch(/end your turn with one short sentence/)
  })

  it.each([
    [{}, /q must be/],
    [{ q: '' }, /q must be/],
    [{ q: '   ' }, /q must be/],
    [{ q: 'x'.repeat(201) }, /q must be/],
    [{ q: 7 }, /q must be/],
    [{ q: 'erp', kinds: ['plugin', 'robot'] }, /kinds must/],
    [{ q: 'erp', kinds: [] }, /kinds must/],
    [{ q: 'erp', kinds: 'plugin' }, /kinds must/],
    [{ q: 'erp', limit: 0 }, /limit must/],
    [{ q: 'erp', limit: 2.5 }, /limit must/],
    [{ q: 'erp', extra: true }, /Unknown field/]
  ])('refuses search input %j as invalid_input', async (input, message) => {
    const { provider, backend } = build()
    const result = await provider.callTool(CAPABILITIES_SEARCH_TOOL, input as Record<string, unknown>)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({ error: { code: 'invalid_input', message: expect.stringMatching(message) } })
    expect(backend.search).not.toHaveBeenCalled()
  })

  it.each([
    [{}, /ref must/],
    [{ ref: 'core-marketplace:x' }, /reason must/],
    [{ ref: 'core-marketplace:x', reason: '  ' }, /reason must/],
    [{ ref: '' }, /ref must/],
    [{ ref: 5 }, /ref must/],
    [{ ref: 'core-marketplace:x', reason: 'r'.repeat(301) }, /reason must/],
    [{ ref: 'core-marketplace:x', reason: 3 }, /reason must/],
    [{ ref: 'core-marketplace:x', title: 'mine' }, /Unknown field/]
  ])('refuses propose input %j as invalid_input', async (input, message) => {
    const { provider, backend } = build()
    const result = await provider.callTool(CAPABILITIES_PROPOSE_TOOL, input as Record<string, unknown>)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({ error: { code: 'invalid_input', message: expect.stringMatching(message) } })
    expect(backend.propose).not.toHaveBeenCalled()
  })

  it('searches with the defaults filled in, and answers the result as JSON text and structuredContent', async () => {
    const answer = { data: [], count: 0 }
    const { provider, backend } = build({ search: vi.fn(async () => answer) })
    const result = await provider.callTool(CAPABILITIES_SEARCH_TOOL, { q: ' company erp ' })
    // No kinds: null, so the service applies its default (knowledge only for a long enough query).
    expect(backend.search).toHaveBeenCalledWith(session, { q: 'company erp', kinds: null, limit: 10 })
    expect(result).toEqual({ content: JSON.stringify(answer), structuredContent: answer })
    await provider.callTool(CAPABILITIES_SEARCH_TOOL, { q: 'erp', kinds: ['mcp', 'mcp'], limit: 25 })
    expect(backend.search).toHaveBeenLastCalledWith(session, { q: 'erp', kinds: ['mcp'], limit: 25 })
    // Too many is clamped to the most there is, not refused.
    await provider.callTool(CAPABILITIES_SEARCH_TOOL, { q: 'erp', limit: 500 })
    expect(backend.search).toHaveBeenLastCalledWith(session, { q: 'erp', kinds: null, limit: 50 })
    await provider.callTool(CAPABILITIES_SEARCH_TOOL, { q: 'erp', kinds: ['knowledge', 'agent'] })
    expect(backend.search).toHaveBeenLastCalledWith(session, { q: 'erp', kinds: ['knowledge', 'agent'], limit: 10 })
  })

  it('answers a refusal as a normal result, not an error', async () => {
    const refusal = { status: 'refused' as const, refusal: { code: 'conversation_mode' as const, message: 'Switch first.' } }
    const { provider } = build({ search: vi.fn(async () => refusal) })
    const result = await provider.callTool(CAPABILITIES_SEARCH_TOOL, { q: 'erp' })
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual(refusal)
  })

  it('hands the tool call id to propose, so the card can find its proposal', async () => {
    const { provider, backend } = build()
    const result = await provider.callTool(CAPABILITIES_PROPOSE_TOOL, { ref: 'core-marketplace:abc', reason: ' Reads invoices from the ERP. ' }, { toolCallId: 'call-7' })
    expect(backend.propose).toHaveBeenCalledWith(session, { ref: 'core-marketplace:abc', reason: 'Reads invoices from the ERP.' }, 'call-7')
    expect(result.structuredContent).toEqual({ status: 'proposed', proposal_id: 'p-1', title: 'Company ERP', version: '1.0.0' })
  })

  it('offers all five kinds, says when knowledge is searched, and takes a brief on propose (contract 1.37)', () => {
    const { provider } = build()
    const [search, propose] = provider.getTools()
    const searchProps = search.inputSchema.properties as Record<string, { items?: { enum: string[] }; description?: string; maxLength?: number }>
    expect(searchProps.kinds.items!.enum).toEqual(['plugin', 'skill', 'mcp', 'knowledge', 'agent'])
    expect(searchProps.kinds.description).toMatch(/knowledge is included only when `q` has 3\+ characters/)
    const proposeProps = propose.inputSchema.properties as Record<string, { maxLength?: number; minLength?: number }>
    expect(proposeProps.brief).toMatchObject({ minLength: 1, maxLength: 1000 })
    expect(propose.inputSchema.required).toEqual(['ref', 'reason'])
    expect(search.description).toMatch(/knowledge articles and agents/)
    expect(search.description).toMatch(/`actions`/)
    expect(propose.description).toMatch(/Use in this chat, Delegate, Install as new agent/)
    expect(propose.description).toMatch(/`brief`/)
  })

  it('passes a trimmed brief to propose, and refuses a bad one as invalid_input', async () => {
    const { provider, backend } = build()
    await provider.callTool(CAPABILITIES_PROPOSE_TOOL, { ref: 'agent:a-1', reason: 'Books invoices.', brief: '  Book March.  ' }, { toolCallId: 'c1' })
    expect(backend.propose).toHaveBeenCalledWith(session, { ref: 'agent:a-1', reason: 'Books invoices.', brief: 'Book March.' }, 'c1')
    for (const brief of ['', '   ', 'b'.repeat(1001), 7]) {
      const result = await provider.callTool(CAPABILITIES_PROPOSE_TOOL, { ref: 'agent:a-1', reason: 'r', brief })
      expect(result.structuredContent).toEqual({ error: { code: 'invalid_input', message: expect.stringMatching(/brief must/) } })
    }
    expect(backend.propose).toHaveBeenCalledTimes(1)
  })

  it('answers the service’s own input fault (an own agent without a brief) as isError invalid_input', async () => {
    const message = 'brief is required to propose an agent for delegation'
    const { provider } = build({ propose: vi.fn(async () => ({ fault: { code: 'invalid_input' as const, message } })) })
    const result = await provider.callTool(CAPABILITIES_PROPOSE_TOOL, { ref: 'agent:a-1', reason: 'r' })
    expect(result).toEqual({ content: message, isError: true, structuredContent: { error: { code: 'invalid_input', message } } })
  })

  it('answers invalid_session when the chat is no longer this agent’s', async () => {
    const { provider } = build({ search: vi.fn(async () => null), propose: vi.fn(async () => null) })
    for (const [name, input] of [[CAPABILITIES_SEARCH_TOOL, { q: 'erp' }], [CAPABILITIES_PROPOSE_TOOL, { ref: 'core-catalog:x', reason: 'Needed.' }]] as const) {
      const result = await provider.callTool(name, input)
      expect(result.isError).toBe(true)
      expect((result.structuredContent as { error: { code: string } }).error.code).toBe('invalid_session')
    }
  })
})
