import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A chat's last run beside the agent's settings now: the real runtime
 * resolution on both engines' terms, over a recorded row and a model list.
 */

const world = vi.hoisted(() => ({
  record: null as { runEngine: string | null; runModel: string | null } | null,
  runtime: null as Record<string, string> | null,
  row: { id: 'a', source: 'folder', driverConfig: {} } as Record<string, unknown>,
  models: [] as { id: string; name: string; providerId: string }[],
  catalogs: {} as Record<string, unknown>,
  chatAgent: 'a',
  kind: 'kit',
  catalogThrows: false
}))
vi.mock('../auth/chatScope', () => ({ visibleChat: (_p: string, id: string) => ({ id, agentId: world.chatAgent, title: 'T', deletedAt: null }) }))
vi.mock('../db/agents', () => ({ agentSessionRepo: { getByChatAndAgent: () => world.record } }))
vi.mock('../engine/engineConfigSource', () => ({ getCachedEngineModels: () => world.models }))
vi.mock('./agentService', () => ({ agentService: { findAgent: () => ({ row: world.row, userId: 'u' }) } }))
vi.mock('./localAgents/localAgentService', () => ({ localAgentService: { get: () => ({ runtime: world.runtime, kind: world.kind }) } }))
vi.mock('./providerService', () => ({ providerService: { listMerged: () => [{ id: 'p', type: 'openai', name: 'OpenAI', enabled: true, hasApiKey: true, unsupported: false, defaultModelId: null }] } }))
vi.mock('./localAgents/defaultEngineService', () => ({ defaultEngineService: { current: () => 'opencode' } }))
vi.mock('./chatModeService', () => ({ chatModeService: { resolveEffectiveDefault: () => null } }))
vi.mock('./appSettingsService', () => ({ appSettingsService: { getAll: () => ({ localAgentsDefaultCredentialId: '' }) } }))
vi.mock('../vault/vaultService', () => ({
  vaultRefOf: (row: { source: string; driverConfig: { vault?: { vaultId: string; engine: string } } }) => row.source === 'vault' ? row.driverConfig.vault : null,
  vaultService: {}
}))
const catalogOf = (engine: string): unknown => { if (world.catalogThrows) throw new Error('unreadable'); return known(engine) }
const known = (engine: string): unknown => world.catalogs[engine] ?? { engine, models: [], source: 'unavailable', updatedAt: null }
vi.mock('./runtimeModelCatalog', () => ({
  getRuntimeModelCatalog: async (_u: string, engine: string) => catalogOf(engine),
  getVaultRuntimeModelCatalog: async (_u: string, engine: string) => catalogOf(engine)
}))

const { chatLastRun, describeActiveSessions } = await import('./agentRunModels')
const { agentTurnRegistry } = await import('./agentTurnRegistry')
const { activeRunsByChat } = await import('./runExecutionState')

const SCOPE = { profileUserId: 'u', settingsUserId: '__default__' }
const lastRun = async () => (await chatLastRun(SCOPE, 'c', 'a')).lastRun
/** Whether a run recorded as `[engine, model]` differs from an agent on `runtime`. */
const differs = async (record: [string, string | null], runtime: Record<string, string>): Promise<boolean | undefined> => {
  world.record = { runEngine: record[0], runModel: record[1] }
  world.runtime = runtime
  return (await lastRun())?.differs
}

beforeEach(() => {
  world.record = null
  world.chatAgent = 'a'
  world.kind = 'kit'
  world.catalogThrows = false
  world.row = { id: 'a', source: 'folder', driverConfig: {} }
  world.models = []
  world.catalogs = { claude: { engine: 'claude', source: 'session', updatedAt: 1, models: [
    { id: 'default', name: 'Default' }, { id: 'opus', name: 'Opus 5.5' }, { id: 'sonnet', name: 'Sonnet 5' }, { id: 'claude-opus-4-6', name: 'Opus 4.6' }
  ] } }
})

describe('chatLastRun', () => {
  it('compares what was asked for: a tier is its model, an effort is nothing', async () => {
    // Mutation: compare `runtime.model` alone and Complex → opus reads as a change.
    expect(await differs(['claude', 'opus'], { engine: 'claude', complexity: 'complex' })).toBe(false)
    expect(await differs(['claude', 'opus'], { engine: 'claude', model: 'opus', effort: 'high' })).toBe(false)
    expect(await differs(['claude', 'opus'], { engine: 'claude', model: 'claude-opus-5-5' })).toBe(false)
    expect(await differs(['claude', 'opus'], { engine: 'claude', model: 'claude-opus-4-6' })).toBe(true)
    expect(await differs(['claude', 'opus'], { engine: 'claude', complexity: 'simple' })).toBe(true)
    expect(await differs(['codex', null], { engine: 'codex', complexity: 'complex' })).toBe(false)
    expect(await differs(['codex', null], { engine: 'codex', model: 'gpt-6-luna' })).toBe(true)
    expect(await differs(['codex', 'gpt-6-luna'], { engine: 'codex' })).toBe(true)
  })

  it('takes a bare Claude folder naming no model for its user’s own default, not the desktop’s floor', async () => {
    world.kind = 'bare'
    expect(await differs(['claude', null], { engine: 'claude' })).toBe(false)
    expect((await lastRun())?.current.name).toBe('Claude Agent’s default model')
    expect(await differs(['claude', null], { engine: 'claude', model: 'sonnet' })).toBe(true)
    expect(await differs(['claude', 'opus'], { engine: 'claude', complexity: 'complex' })).toBe(false)
    world.kind = 'kit'
    expect(await differs(['claude', 'sonnet'], { engine: 'claude' })).toBe(false)
  })

  it('names both, and the engines when one name is on two of them', async () => {
    await differs(['claude', 'opus'], { engine: 'codex' })
    expect(await lastRun()).toEqual({
      last: { engine: 'claude', model: 'opus', name: 'Opus 5.5' }, current: { engine: 'codex', model: null, name: 'Codex’s default model' }, differs: true
    })
    expect(await differs(['codex', 'gpt-6'], { credential: 'OpenAI', model: 'gpt-6' })).toBe(true)
    expect([(await lastRun())?.last.name, (await lastRun())?.current.name]).toEqual(['gpt-6 on Codex', 'gpt-6 on OpenCode'])
  })

  it('does not take an OpenCode tier with no model list read yet for a change', async () => {
    const tier = { credential: 'OpenAI', complexity: 'complex' }
    expect(await differs(['opencode', 'gpt-5'], tier)).toBe(false)
    expect(await differs(['claude', 'opus'], tier)).toBe(true)
    world.models = [{ id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', providerId: 'p' }]
    const now = (await lastRun())!.current.model
    expect(now).not.toBeNull()
    expect(await differs(['opencode', now], tier)).toBe(false)
    expect(await differs(['opencode', 'other'], tier)).toBe(true)
  })

  it('reads a vault agent’s display copies, on the vault’s terms', async () => {
    world.row = { id: 'a', source: 'vault', driverConfig: { vault: { vaultId: 'v', engine: 'claude', model: null, complexity: null } } }
    expect(await differs(['claude', null], {})).toBe(false)
    expect(await differs(['claude', 'opus'], {})).toBe(true)
    world.row = { id: 'a', source: 'vault', driverConfig: { vault: { vaultId: 'v', engine: 'antigravity', model: null, complexity: 'simple' } } }
    expect(await differs(['antigravity', 'gemini-3.8-flash-low'], {})).toBe(false)
  })

  it('says nothing of a chat with no record, or an agent that is not the chat’s own', async () => {
    world.runtime = { engine: 'claude' }
    expect(await lastRun()).toBeNull()
    world.record = { runEngine: null, runModel: null }
    expect(await lastRun()).toBeNull()
    world.record = { runEngine: 'codex', runModel: null }
    expect(await lastRun()).not.toBeNull()
    world.chatAgent = 'b'
    expect(await lastRun()).toBeNull()
  })
})

describe('describeActiveSessions', () => {
  it('says what a running turn was started on once its prompt is out, whatever the chat’s record says', async () => {
    world.runtime = { engine: 'claude', model: 'sonnet' }
    world.record = { runEngine: 'claude', runModel: 'haiku' }
    activeRunsByChat.set('c', { id: 'r', agentId: 'a' } as never)
    const turn = agentTurnRegistry.begin({ agent: { id: 'a' } as never, chatId: 'c', engine: 'claude', model: 'opus', followUp: false })
    try {
      expect((await describeActiveSessions(SCOPE))[0].runsOn).toBeUndefined()
      turn.sent()
      expect((await describeActiveSessions(SCOPE))[0].runsOn).toMatchObject({ name: 'Opus 5.5', differs: true })
      // One that cannot be described is still listed as running.
      world.catalogThrows = true
      expect(await describeActiveSessions(SCOPE)).toEqual([expect.objectContaining({ chatId: 'c', agentId: 'a' })])
    } finally {
      turn.end()
      activeRunsByChat.clear()
    }
  })
})
