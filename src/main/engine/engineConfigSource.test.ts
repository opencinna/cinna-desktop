import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialEnvName, type EngineConfigInput } from './configGenerator'

/**
 * Turning this desktop's state into the engine's config input.
 *
 * This module had **no test at all** when Phase 5 was interrupted, and it is
 * the one its own header calls "the one place a decrypted API key is read".
 * Everything around it was covered: `configGenerator` proves a key never
 * reaches the config file, `acpLaunchers` proves the child's environment is
 * narrow. Neither says anything about *which* credentials get collected, or
 * what happens to the rest when one of them will not decrypt.
 *
 * Two properties carry this file, and neither is visible in the types:
 *
 * 1. **One bad credential must not take the engine down with it.** A keychain
 *    entry that will not decrypt — a restored machine, a changed login
 *    keychain, an OS upgrade — is a per-credential problem. Failing the whole
 *    collection would mean one stale row makes every local agent unrunnable.
 * 2. **An agent whose runtime does not resolve is still collected.** It is
 *    `configGenerator` that decides to skip it, and it records *why* when it
 *    does. Dropping the agent here instead loses the reason, and the Runtime
 *    card can then only say the agent is absent rather than what to fix.
 *
 * Every assertion below was mutation-checked against the code it covers.
 */

interface ProviderRow {
  id: string
  apiKeyEncrypted: Buffer | null
  baseUrl: string | null
}

const state = vi.hoisted(() => ({
  dtos: [] as Record<string, unknown>[],
  rows: [] as Record<string, unknown>[],
  scopes: [] as string[],
  scopesAsked: 0,
  models: [] as { id: string; name: string; providerId: string }[],
  modelsThrows: false,
  modelFetches: 0,
  /** Provider ids whose adapter was asked directly — a `local` refresh. */
  adapterFetches: [] as string[],
  localThrows: false,
  agents: [] as Record<string, unknown>[],
  runtimes: {} as Record<string, { credentialId: string | null; modelId: string | null }>,
  decryptFails: new Set<string>(),
  logged: [] as { message: string; meta: unknown }[]
}))

vi.mock('../logger/logger', () => ({
  createLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: (message: string, meta: unknown) => state.logged.push({ message, meta }),
    error: (message: string, meta: unknown) => state.logged.push({ message, meta })
  })
}))
vi.mock('../security/keystore', () => ({
  // The ciphertext in these tests is just the plaintext with a marker, so a
  // test can assert on the *decrypted* value without a real keychain.
  decryptApiKey: async (buffer: Buffer): Promise<string> => {
    const value = buffer.toString('utf8')
    if (state.decryptFails.has(value)) throw new Error('the keychain refused this item')
    return value
  }
}))
vi.mock('../db/llmProviders', () => ({
  llmProviderRepo: {
    listByUserIds: (userIds: string[]) =>
      state.rows.filter((row) => userIds.includes(row.userId as string))
  }
}))
vi.mock('../auth/scope', () => ({
  getManagedResourceScopes: () => {
    state.scopesAsked += 1
    return state.scopes
  }
}))
vi.mock('../llm/registry', () => ({
  getAllModels: async () => {
    state.modelFetches += 1
    if (state.modelsThrows) throw new Error('the gateway is unreachable')
    return state.models
  },
  getAdapter: (providerId: string) => ({
    listModels: async () => {
      state.adapterFetches.push(providerId)
      if (state.localThrows) throw new Error('nothing is listening')
      return state.models.filter((model) => model.providerId === providerId)
    }
  })
}))
vi.mock('../services/providerService', () => ({
  providerService: { listMerged: () => state.dtos }
}))
vi.mock('../services/localAgents/localAgentService', () => ({
  localAgentService: { list: () => ({ agents: state.agents, roots: [] }) }
}))
vi.mock('../services/localAgents/runtimeService', () => ({
  runtimeService: {
    resolve: (runtime: { credential?: string; engine?: string } | null | undefined) => ({
      source: 'manifest',
      // Defaulted here, not omitted: `collectEngineAgents` skips anything whose
      // engine is not `opencode`, so a mock that leaves this out silently
      // collects nothing at all.
      engine: runtime?.engine ?? 'opencode',
      credentialRef: null,
      credentialName: null,
      credentialType: null,
      reason: null,
      ...(state.runtimes[runtime?.credential ?? '_default'] ?? {
        credentialId: null,
        modelId: null
      })
    })
  }
}))
const tasksSkill = vi.hoisted(() => ({ available: false }))
vi.mock('../services/tasksSkillService', () => ({
  tasksSkillInfo: () => ({ available: tasksSkill.available, dir: '/kit/skills/cinna-tasks', skillFile: '/kit/skills/cinna-tasks/SKILL.md', skillsRoot: '/kit/skills', version: '1' })
}))
const artifactsSkill = vi.hoisted(() => ({ available: false }))
vi.mock('../services/artifacts/artifactsSkill', () => ({
  artifactsSkillInfo: () => ({ available: artifactsSkill.available, dir: '/kit/skills/cinna-artifacts', skillFile: '/kit/skills/cinna-artifacts/SKILL.md' })
}))
const dashboardsSkill = vi.hoisted(() => ({ available: false }))
vi.mock('../services/dashboards/dashboardsSkill', () => ({
  dashboardsSkillInfo: () => ({ available: dashboardsSkill.available, dir: '/kit/skills/cinna-dashboards', skillFile: '/kit/skills/cinna-dashboards/SKILL.md', checkScript: '/kit/skills/cinna-dashboards/scripts/check_component.py' })
}))
const linksFolder = vi.hoisted(() => ({
  fails: false,
  skills: {} as Record<string, string[]>,
  asked: [] as unknown[],
  contexts: [] as { agentId?: string; ownSkills?: string }[]
}))
vi.mock('../services/agentSkillsPlugin', () => ({
  describeKitAgentSkillsPlugin: ({ id }: { id: string }) => {
    const skills = linksFolder.skills[id] ?? []
    return skills.length === 0 ? null : { dir: `/userData/cinna-plugins/agents/${id.slice(7)}`, skills }
  },
  ensureKitAgentSkillsPlugin: (input: { id: string; path: string }) => {
    linksFolder.asked.push(input)
    const skills = linksFolder.skills[input.id] ?? []
    return linksFolder.fails || skills.length === 0 ? null : { dir: `/userData/cinna-plugins/agents/${input.id.slice(7)}`, skills }
  }
}))
vi.mock('../services/localAgents/promptAssembly', () => ({
  assembleAgentPrompt: (agentDir: string, _manifest: unknown, context: { agentId?: string; ownSkills?: string }) => {
    linksFolder.contexts.push(context)
    return `PROMPT FOR ${agentDir}`
  },
  assembleBareAgentPrompt: (agentDir: string) => `BARE PROMPT FOR ${agentDir}`,
  resolveDesktopPromptContext: () => ({
    locale: 'en-GB',
    timeZone: 'Europe/Berlin',
    ...(designPack.named ? { dashboardsDesign: { guide: '/app/dashboard-design/DESIGN.md', example: '/app/dashboard-design/example' } } : {})
  })
}))
const designPack = vi.hoisted(() => ({ named: false }))
vi.mock('../services/dashboards/designPack', () => ({
  dashboardDesignReadDir: () => '/app/dashboard-design'
}))

const {
  collectEngineAgents,
  collectEngineConfigInput,
  collectEngineProviders,
  refreshModelCache,
  resetModelCacheForTests
} =
  await import('./engineConfigSource')
// The **real** generator, deliberately not mocked: the question this file has
// to answer is what happens to a decrypted key on its way to disk, and a mocked
// generator answers it by assumption.
const { buildEngineConfig } = await import('./configGenerator')

function dto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p1',
    type: 'anthropic',
    name: 'Anthropic',
    enabled: true,
    defaultModelId: null,
    hasApiKey: true,
    managed: false,
    adminManaged: false,
    unsupported: false,
    createdAt: new Date(0),
    ...overrides
  }
}

function row(overrides: Partial<ProviderRow> & { userId?: string } = {}): Record<string, unknown> {
  return {
    id: 'p1',
    userId: 'default',
    apiKeyEncrypted: Buffer.from('sk-ant-THE-SECRET', 'utf8'),
    baseUrl: null,
    ...overrides
  }
}

function agent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'folder:aaa',
    slug: 'invoices',
    description: 'Reads invoices.',
    path: '/agents/invoices',
    readiness: 'ok',
    manifest: { name: 'Invoices' },
    runtime: null,
    ...overrides
  }
}

beforeEach(() => {
  state.dtos = []
  state.rows = []
  state.scopes = ['default']
  state.scopesAsked = 0
  state.models = []
  state.modelsThrows = false
  state.modelFetches = 0
  state.adapterFetches = []
  state.localThrows = false
  state.agents = []
  state.runtimes = { _default: { credentialId: 'p1', modelId: 'claude-sonnet-4-5' } }
  state.decryptFails = new Set()
  state.logged = []
  resetModelCacheForTests()
})

describe('collectEngineProviders', () => {
  it('decrypts the key of a usable credential and passes it through', async () => {
    state.dtos = [dto()]
    state.rows = [row()]
    const [provider] = await collectEngineProviders()
    expect(provider).toMatchObject({
      id: 'p1',
      type: 'anthropic',
      name: 'Anthropic',
      apiKey: 'sk-ant-THE-SECRET',
      baseUrl: null
    })
  })

  it('carries a gateway’s base URL through from the row, not the DTO', async () => {
    // `baseUrl` is not on `ProviderDto` at all — it lives only on the row — so
    // this is the one path by which an OpenAI-compatible credential can reach
    // the generator in a usable state. Reading it from the DTO would be
    // `undefined` and the generator would skip the credential as having no
    // base URL, which reads to the user as "my gateway stopped working".
    state.dtos = [dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' })]
    state.rows = [row({ id: 'gw', baseUrl: 'https://gw.example.com/v1' })]
    expect((await collectEngineProviders())[0].baseUrl).toBe('https://gw.example.com/v1')
  })

  it('excludes a credential with no key, and one this app cannot call', async () => {
    state.dtos = [
      dto({ id: 'no-key', hasApiKey: false }),
      // A managed Anthropic OAuth token: a real credential, but not an API key.
      dto({ id: 'oauth', unsupported: true }),
      dto({ id: 'fine' })
    ]
    state.rows = [row({ id: 'no-key' }), row({ id: 'oauth' }), row({ id: 'fine' })]
    expect((await collectEngineProviders()).map((provider) => provider.id)).toEqual(['fine'])
  })

  it('excludes a credential the user switched off, however good its key is', async () => {
    // The one exclusion that has nothing to do with whether the credential
    // *works*. A canonical type carries a real, decryptable key into the config,
    // so without this check a folder agent pinned to a credential the user had
    // turned off in Settings kept running — and kept billing — after they turned
    // it off. `enabled: false` on a keyless row is asserted too, because that is
    // the path the Ollama work added and the one where the old behaviour looked
    // harmless (the entry existed but could address nothing).
    state.dtos = [
      dto({ id: 'off', enabled: false }),
      dto({ id: 'off-keyless', type: 'ollama', hasApiKey: false, enabled: false }),
      dto({ id: 'fine' })
    ]
    state.rows = [
      row({ id: 'off' }),
      row({ id: 'off-keyless', apiKeyEncrypted: null, baseUrl: 'http://127.0.0.1:11434' }),
      row({ id: 'fine' })
    ]
    expect((await collectEngineProviders()).map((provider) => provider.id)).toEqual(['fine'])
  })

  it('excludes a credential whose row holds no ciphertext, and one that decrypts to nothing', async () => {
    state.dtos = [dto({ id: 'no-cipher' }), dto({ id: 'empty' }), dto({ id: 'fine' })]
    state.rows = [
      row({ id: 'no-cipher', apiKeyEncrypted: null }),
      row({ id: 'empty', apiKeyEncrypted: Buffer.from('', 'utf8') }),
      row({ id: 'fine' })
    ]
    expect((await collectEngineProviders()).map((provider) => provider.id)).toEqual(['fine'])
  })

  it('excludes a credential with no row in any scope this user can reach', async () => {
    // `listMerged` unions the Default scope with the active profile's managed
    // rows; `listByUserIds` is scoped. A DTO with no reachable row must not
    // become a provider entry with an undefined key.
    state.dtos = [dto({ id: 'other-profile' }), dto({ id: 'fine' })]
    state.rows = [row({ id: 'other-profile', userId: 'someone-else' }), row({ id: 'fine' })]
    expect((await collectEngineProviders()).map((provider) => provider.id)).toEqual(['fine'])
    expect(state.scopesAsked).toBeGreaterThan(0)
    // Excluded by the `row?` guard, **not** by a TypeError caught downstream.
    // Both exclude the credential, so only the log tells them apart — and the
    // difference matters: the accidental version writes a keychain warning on
    // every start for a row that is simply out of scope, which is exactly the
    // noise that trains a user to ignore the log.
    expect(state.logged).toEqual([])
  })

  it('collects a server-managed credential alongside the user’s own', async () => {
    // Excluding managed credentials would leave an account-provisioned machine
    // unable to run a local agent at all — the user has no other key to offer.
    state.scopes = ['default', 'profile-1']
    state.dtos = [dto({ id: 'mine' }), dto({ id: 'managed', managed: true, adminManaged: true })]
    state.rows = [
      row({ id: 'mine' }),
      row({ id: 'managed', userId: 'profile-1', apiKeyEncrypted: Buffer.from('sk-managed') })
    ]
    expect((await collectEngineProviders()).map((provider) => provider.id).sort()).toEqual([
      'managed',
      'mine'
    ])
    expect((await collectEngineProviders()).find((p) => p.id === 'managed')?.apiKey).toBe('sk-managed')
  })

  it('skips only the credential the keystore refused, and keeps the rest', async () => {
    // The property that matters. A keychain that has lost one item — a
    // restored machine, a changed login keychain — must not make every local
    // agent unrunnable.
    state.decryptFails = new Set(['sk-broken'])
    state.dtos = [dto({ id: 'broken' }), dto({ id: 'fine' })]
    state.rows = [
      row({ id: 'broken', apiKeyEncrypted: Buffer.from('sk-broken') }),
      row({ id: 'fine' })
    ]
    expect((await collectEngineProviders()).map((provider) => provider.id)).toEqual(['fine'])
  })

  it('never puts a key in the log line it writes about a refused credential', async () => {
    state.decryptFails = new Set(['sk-broken'])
    state.dtos = [dto({ id: 'broken' })]
    state.rows = [row({ id: 'broken', apiKeyEncrypted: Buffer.from('sk-broken') })]
    await collectEngineProviders()
    expect(state.logged).toHaveLength(1)
    expect(JSON.stringify(state.logged)).not.toContain('sk-broken')
    expect(JSON.stringify(state.logged)).toContain('broken')
  })

  it('attaches the registry’s models to the credential they belong to', async () => {
    state.models = [
      { id: 'gpt-4o', name: 'GPT-4o', providerId: 'gw' },
      { id: 'claude-sonnet-4-5', name: 'Sonnet', providerId: 'p1' }
    ]
    await refreshModelCache()
    state.dtos = [dto(), dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' })]
    state.rows = [row(), row({ id: 'gw', baseUrl: 'https://gw.example.com/v1' })]
    const collected = await collectEngineProviders()
    // Not merely "has models" — the wrong credential's models would produce a
    // config that offers a model the key cannot address.
    expect(collected.find((provider) => provider.id === 'gw')?.models).toEqual([
      { id: 'gpt-4o', name: 'GPT-4o' }
    ])
    expect(collected.find((provider) => provider.id === 'p1')?.models).toEqual([
      { id: 'claude-sonnet-4-5', name: 'Sonnet' }
    ])
  })
})

describe('refreshModelCache', () => {
  it('keeps the last good model list when a refresh fails, rather than throwing or emptying it', async () => {
    // `getAllModels` can reach the network for a gateway that implements
    // `/models`. A start that fails because a gateway is briefly down would be
    // a start that never happens, for a list that is optional — and *emptying*
    // the cache on failure is the other wrong answer: it would silently strip
    // every model from a custom provider entry, leaving a credential that can
    // address nothing until the next successful refresh.
    state.models = [{ id: 'gpt-4o', name: 'GPT-4o', providerId: 'gw' }]
    await refreshModelCache()

    state.modelsThrows = true
    // False rather than a throw: the caller has nothing to do about it, and the
    // one caller that *does* care — the first collection of a session — reads it
    // to decide whether to ask again next turn.
    await expect(refreshModelCache()).resolves.toBe(false)

    state.dtos = [dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' })]
    state.rows = [row({ id: 'gw', baseUrl: 'https://gw.example.com/v1' })]
    expect((await collectEngineProviders())[0].models).toEqual([{ id: 'gpt-4o', name: 'GPT-4o' }])
  })
})

describe('collectEngineAgents', () => {
  it('hands OpenCode the links folder of a kit agent’s deliverable skills — never its real skills/', () => {
    // An authored `cinna-tasks` in the real folder replaced the platform skill
    // on 1.18.27 (a later `skills.paths` entry wins). Mutation: hand OpenCode
    // `<agent>/skills` again and this fails.
    linksFolder.fails = false
    linksFolder.asked = []
    linksFolder.skills = { 'folder:kit': ['pdf-tools'] }
    state.agents = [
      agent({ id: 'folder:kit', kind: 'kit', skills: [] }),
      agent({ id: 'folder:none', kind: 'kit', skills: [] }),
      agent({ id: 'folder:bare', kind: 'bare' })
    ]
    const [kit, none, bare] = collectEngineAgents('user-1')
    expect(kit).toMatchObject({ skillPaths: [join('/userData/cinna-plugins/agents/kit', 'skills')], skills: ['pdf-tools'] })
    expect(JSON.stringify(kit)).not.toContain(join('/agents/invoices', 'skills'))
    // The one shared builder, asked by identity only — the same input the
    // Claude launcher gives it (drivers/index.test.ts), so the two never
    // rebuild the shared folder with a different skill set or name. A bare
    // agent is never asked.
    expect(linksFolder.asked).toEqual([
      { id: 'folder:kit', path: '/agents/invoices' },
      { id: 'folder:none', path: '/agents/invoices' }
    ])
    expect('skillPaths' in none || 'skills' in none).toBe(false)
    expect('skillPaths' in bare || 'skills' in bare).toBe(false)

    // No links folder, no skills: never a fallback to the real folder.
    linksFolder.fails = true
    expect('skillPaths' in collectEngineAgents('user-1')[0]).toBe(false)
    linksFolder.fails = false
    linksFolder.skills = {}
  })

  it('allows a kit agent’s reads of the dashboard design pack exactly when its prompt names the pack', () => {
    // Mutation: hand every agent the pack, or none, and this fails.
    state.agents = [agent({ id: 'folder:kit', kind: 'kit', skills: [] }), agent({ id: 'folder:bare', kind: 'bare' })]
    designPack.named = true
    const [kit, bare] = collectEngineAgents('user-1')
    expect(kit.dashboardsDesignPath).toBe('/app/dashboard-design')
    expect('dashboardsDesignPath' in bare).toBe(false)
    designPack.named = false
    expect('dashboardsDesignPath' in collectEngineAgents('user-1')[0]).toBe(false)
  })

  it('tells the prompt the skill tool has the agent’s skills only when the links folder was written', () => {
    // Mutation: always pass `skill` and the prompt promises skills OpenCode
    // was never given.
    linksFolder.skills = { 'folder:kit': ['pdf-tools'] }
    state.agents = [agent({ id: 'folder:kit', kind: 'kit', skills: [] })]
    linksFolder.contexts = []
    collectEngineAgents('user-1')
    expect(linksFolder.contexts.at(-1)).toMatchObject({ agentId: 'folder:kit', ownSkills: 'skill' })
    linksFolder.fails = true
    collectEngineAgents('user-1')
    expect(linksFolder.contexts.at(-1)).toMatchObject({ agentId: 'folder:kit', ownSkills: 'pointer' })
    linksFolder.fails = false
    linksFolder.skills = {}
  })

  it('carries the assembled prompt, the slug and the resolved runtime', () => {
    state.agents = [agent()]
    const [collected] = collectEngineAgents('user-1')
    expect(collected).toMatchObject({
      agentId: 'folder:aaa',
      slug: 'invoices',
      description: 'Reads invoices.',
      prompt: 'PROMPT FOR /agents/invoices',
      providerId: 'p1',
      modelId: 'claude-sonnet-4-5'
    })
  })

  it('does not hand a model a folder that cannot be read as an agent, but does one that only fails validation', () => {
    // An unparseable manifest or a duplicate id is not an agent at all, and a
    // folder built against a newer kit may mean something this app does not
    // understand yet. Validation findings alone still run: they are shown.
    const findings = (...codes: string[]) => ({ errors: codes.map((code) => ({ code, message: code, path: null })), warnings: [], infos: [] })
    state.agents = [
      agent({ id: 'folder:unparseable', readiness: 'invalid', identity: 'unresolved', validation: findings('manifest.unparseable') }),
      agent({ id: 'folder:dupe', readiness: 'invalid', identity: 'manifest', validation: findings('manifest.id.duplicate') }),
      agent({ id: 'folder:new', readiness: 'contract_too_new' }),
      agent({ id: 'folder:findings', readiness: 'invalid', identity: 'manifest', validation: findings('manifest.slug.mismatch') }),
      agent({ id: 'folder:warn', readiness: 'credentials_needed' }),
      agent({ id: 'folder:ok' })
    ]
    expect(collectEngineAgents('user-1').map((entry) => entry.agentId)).toEqual([
      'folder:findings',
      // `credentials_needed` is a warning about the *agent's* own `.env`, not
      // about the folder's validity, so it still runs and says so at the turn.
      'folder:warn',
      'folder:ok'
    ])
  })

  it('still collects an agent whose runtime resolves to nothing', () => {
    // So that `configGenerator` skips it *with a reason* the Runtime card can
    // show. Dropping it here makes the agent merely absent from the engine,
    // which is the version of this the user cannot act on.
    state.runtimes = { _default: { credentialId: null, modelId: null } }
    state.agents = [agent()]
    const [collected] = collectEngineAgents('user-1')
    expect(collected.agentId).toBe('folder:aaa')
    expect(collected.providerId).toBe('')
    expect(collected.modelId).toBe('')
  })

  it('collects an agent on another engine too, because nobody asks about it', () => {
    // This used to skip anything but OpenCode: one shared config served every
    // agent, and a Claude runtime resolves to no credential, so collecting it
    // made the generator report a healthy agent as `credential_unavailable` —
    // a sentence about a key it does not spend.
    //
    // Since phase 3 the caller is the OpenCode *launcher*, planning one turn
    // for the one agent it was chosen for, and it is chosen by reading the
    // folder — so it is never asked about an agent on another engine. The
    // filter decided what an unasked question was answered with.
    state.agents = [
      agent({ id: 'folder:claude', runtime: { engine: 'claude' } }),
      agent({ id: 'folder:ok' })
    ]
    expect(collectEngineAgents('user-1').map((entry) => entry.agentId)).toEqual([
      'folder:claude',
      'folder:ok'
    ])
  })

  it('passes a manifest permission override through, and nothing else', () => {
    state.agents = [
      agent({ id: 'folder:a', runtime: { permissions: { bash: { '*': 'allow' } } } }),
      agent({ id: 'folder:b', runtime: { permissions: 'not an object' } }),
      agent({ id: 'folder:c', runtime: {} })
    ]
    const collected = collectEngineAgents('user-1')
    expect(collected[0].permissions).toEqual({ bash: { '*': 'allow' } })
    // A string here would be spread over the permission profile by
    // `mergePermissions` and produce a config OpenCode rejects.
    expect(collected[1].permissions).toBeNull()
    expect(collected[2].permissions).toBeNull()
  })
})

describe('collectEngineConfigInput', () => {
  it('refreshes the model list before collecting, so a custom entry has models', async () => {
    // The cache is module state that outlives a test, so seeding it with a
    // *different* list first is what makes this assertion able to fail:
    // collecting before refreshing would otherwise read a cache that happened
    // to hold the right answer already, and the test would prove nothing.
    state.models = [{ id: 'previous-run', name: 'Previous', providerId: 'gw' }]
    await refreshModelCache()

    state.models = [{ id: 'gpt-4o', name: 'GPT-4o', providerId: 'gw' }]
    state.dtos = [dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' })]
    state.rows = [row({ id: 'gw', baseUrl: 'https://gw.example.com/v1' })]
    state.agents = [agent()]

    const input: EngineConfigInput = await collectEngineConfigInput('user-1')
    // Refreshed *by this call*: `collectEngineProviders` reads a cache, so a
    // build that collected before refreshing would give a gateway credential an
    // empty model map on the first start after launch — and a custom provider
    // entry with no models can address nothing.
    expect(input.providers[0].models).toEqual([{ id: 'gpt-4o', name: 'GPT-4o' }])
    expect(input.agents).toHaveLength(1)
  })

  it('names each platform skill folder for OpenCode only while it is delivered', async () => {
    tasksSkill.available = true
    expect((await collectEngineConfigInput('user-1')).skillPaths).toEqual(['/kit/skills/cinna-tasks'])
    // cinna-artifacts only while the profile's instance keeps artifacts — never the whole bundle folder.
    artifactsSkill.available = true
    expect((await collectEngineConfigInput('user-1')).skillPaths).toEqual(['/kit/skills/cinna-tasks', '/kit/skills/cinna-artifacts'])
    // cinna-dashboards whenever the bundle has it: a desktop feature, no profile gate.
    dashboardsSkill.available = true
    expect((await collectEngineConfigInput('user-1')).skillPaths).toEqual(['/kit/skills/cinna-tasks', '/kit/skills/cinna-artifacts', '/kit/skills/cinna-dashboards'])
    tasksSkill.available = false
    artifactsSkill.available = false
    dashboardsSkill.available = false
    expect((await collectEngineConfigInput('user-1')).skillPaths).toEqual([])
  })
})

describe('collectEngineConfigInput — the model refresh', () => {
  it('asks the cloud once a session, and only the local ones after that', async () => {
    // Every *cloud* adapter's `listModels()` is a network request, so this flag
    // is what keeps a per-turn reconcile off the network. The count is the
    // assertion: "the models are still right" would hold either way, because the
    // cache is warm — which is exactly how a flag that is quietly ignored
    // survives.
    //
    // **And the first time is not skipped**, which is the half that was lost
    // when the shared server went: it was the only caller that ever asked for
    // everything, so the cache ended up with no cloud models in it at all and a
    // Work Complexity tier on a cloud credential resolved against nothing.
    state.models = [{ id: 'gpt-4o', name: 'GPT-4o', providerId: 'gw' }]

    await collectEngineConfigInput('user-1', { refreshModels: false })
    expect(state.modelFetches).toBe(1)

    await collectEngineConfigInput('user-1', { refreshModels: false })
    expect(state.modelFetches).toBe(1)

    await collectEngineConfigInput('user-1')
    expect(state.modelFetches).toBe(2)
  })

  it('asks again next turn when the one full refresh failed', async () => {
    // A machine that was offline at the wrong moment must not spend the rest of
    // the session with an empty cloud catalogue.
    state.modelsThrows = true
    await collectEngineConfigInput('user-1', { refreshModels: false })
    expect(state.modelFetches).toBe(1)

    state.modelsThrows = false
    state.models = [{ id: 'gpt-4o', name: 'GPT-4o', providerId: 'gw' }]
    await collectEngineConfigInput('user-1', { refreshModels: false })
    expect(state.modelFetches).toBe(2)

    // …and once it has worked, it stops asking.
    await collectEngineConfigInput('user-1', { refreshModels: false })
    expect(state.modelFetches).toBe(2)
  })

  /**
   * …but it is not "skip the refresh", it is "skip the **cloud** refresh".
   *
   * A keyless credential's catalogue is the set of models on this machine, which
   * the user changes with `ollama pull` between one turn and the next and which
   * is empty whenever the local server was not running when the engine started.
   * A reconcile that asked nothing meant every folder agent on it hung on its
   * first turn — `ModelUnavailableError` reaches no engine event, so the desktop
   * waits out its own twenty-minute ceiling with nothing on screen.
   *
   * The call is loopback and costs about a millisecond, which is why it is
   * affordable on a path that a manifest field edit reaches.
   */
  it('still asks the local credentials, and only those', async () => {
    state.dtos = [
      dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' }),
      dto({ id: 'ollama', type: 'ollama', name: 'Ollama', hasApiKey: false })
    ]
    state.rows = [row({ id: 'gw' }), row({ id: 'ollama', apiKeyEncrypted: null })]
    state.models = [{ id: 'gemma4:latest', name: 'gemma4:latest', providerId: 'ollama' }]
    // Past the one full refresh a session gets, so what is measured below is the
    // *reconcile* rather than the first collection.
    await refreshModelCache()
    state.adapterFetches = []
    const before = state.modelFetches

    await collectEngineConfigInput('user-1', { refreshModels: false })

    expect(state.modelFetches).toBe(before)
    expect(state.adapterFetches).toEqual(['ollama'])
  })

  it('asks no adapter directly when there is no local credential', async () => {
    state.dtos = [dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' })]
    state.rows = [row({ id: 'gw' })]
    await refreshModelCache()
    const before = state.modelFetches

    await collectEngineConfigInput('user-1', { refreshModels: false })

    expect(state.modelFetches).toBe(before)
    expect(state.adapterFetches).toEqual([])
  })

  /**
   * A local server that is not running right now must not empty the entry it
   * last filled — that is `mergeModelCache`'s keep-rule, reached through the
   * real collector rather than asserted on the pure function alone.
   */
  it('keeps a local credential’s models when the server has stopped', async () => {
    state.dtos = [dto({ id: 'ollama', type: 'ollama', name: 'Ollama', hasApiKey: false })]
    state.rows = [row({ id: 'ollama', apiKeyEncrypted: null })]
    state.models = [{ id: 'gemma4:latest', name: 'gemma4:latest', providerId: 'ollama' }]
    await refreshModelCache()

    state.localThrows = true
    const input = await collectEngineConfigInput('user-1', { refreshModels: false })

    expect(input.providers[0].models).toEqual([{ id: 'gemma4:latest', name: 'gemma4:latest' }])
  })
})

describe('a decrypted key, from the keystore to disk', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinna-engine-e2e-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /**
   * The seam no other test covers.
   *
   * `configGenerator.test.ts` proves a key never reaches the config — but for
   * *its own* hand-written input. `acpLaunchers.test.ts` proves the child gets
   * the key in its environment — but it mocks this module out entirely, so the
   * key it checks is a literal in the test file. Nothing anywhere runs a key
   * that came out of `decryptApiKey` through the real collector, the real
   * generator and onto a real file. That is the path that actually ships.
   */
  it('reaches the process environment and never the config file on disk', async () => {
    const SECRET = 'sk-ant-api03-THE-ONE-THAT-MUST-NOT-LAND'
    const GATEWAY_SECRET = 'gw-THE-OTHER-ONE-THAT-MUST-NOT-LAND'
    // Both entry shapes, because they are not the same code path: a canonical
    // key emits `{options}` alone, while a custom one also writes `npm`,
    // `name` and a model map — three more fields a key could ride out on, and
    // the sweep below is only meaningful if a custom entry is in the file.
    state.dtos = [dto(), dto({ id: 'gw', type: 'openai_compatible', name: 'Gateway' })]
    state.rows = [
      row({ apiKeyEncrypted: Buffer.from(SECRET, 'utf8') }),
      row({
        id: 'gw',
        baseUrl: 'https://gw.example.com/v1',
        apiKeyEncrypted: Buffer.from(GATEWAY_SECRET, 'utf8')
      })
    ]
    state.agents = [agent()]

    const built = buildEngineConfig(await collectEngineConfigInput('user-1'))

    // In the environment handed to spawn, by name — this is the whole point of
    // naming the variable rather than carrying a value, and a generator that
    // inlined the key instead would still satisfy "the engine can
    // authenticate".
    expect(Object.values(built.env)).toContain(SECRET)
    expect(Object.values(built.env)).toContain(GATEWAY_SECRET)
    // The custom entry really is in this config, or the sweep below proves
    // nothing about the fields only it has.
    expect(JSON.stringify(built.config)).toContain('@ai-sdk/openai-compatible')

    // Not in the config, anywhere in it. The sweep is over **every byte of
    // what this generation produced**, not over the one field a key is expected
    // in: a key that leaks does so through a field nobody thought to check.
    // The bytes rather than a file, since phase 3 — the ACP launcher is what
    // writes them now, and `acpLaunchers.test.ts` sweeps the file it wrote.
    const bytes = JSON.stringify(built.config)
    expect(bytes).not.toContain(SECRET)
    expect(bytes).not.toContain(GATEWAY_SECRET)
    for (const prompt of built.prompts.values()) {
      expect(prompt).not.toContain(SECRET)
      expect(prompt).not.toContain(GATEWAY_SECRET)
    }
    // The indirection is still *there* — a generator that simply dropped the
    // credential would also pass the sweep above. It is the variable's name in
    // an `env` array rather than an `{env:…}` placeholder, because the engine's
    // v2 config reader substitutes nothing and would have sent the placeholder
    // itself as the key.
    expect(bytes).toContain(`"${credentialEnvName('p1')}"`)
    expect(bytes).not.toContain('{env:')
  })

})

describe('a read-only collection', () => {
  it('is the turn’s own input for that agent alone, asking for no model list and building no plugin', async () => {
    state.dtos = [dto()]
    state.rows = [row()]
    state.agents = [agent({ skills: [] }), agent({ id: 'folder:other' })]
    linksFolder.skills[(state.agents[0] as { id: string }).id] = ['ledger']
    const turn = await collectEngineConfigInput('user-1')
    expect(turn.agents[0].skills).toEqual(['ledger'])
    // A refresh now would ask every provider.
    resetModelCacheForTests()
    const asked = [state.modelFetches, state.adapterFetches.length, linksFolder.asked.length]
    const id = turn.agents[0].agentId
    expect(await collectEngineConfigInput('user-1', { refreshModels: false, readOnly: { agentId: id } })).toEqual({ ...turn, agents: [turn.agents[0]] })
    expect([state.modelFetches, state.adapterFetches.length, linksFolder.asked.length]).toEqual(asked)
  })
})
