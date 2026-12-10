import { describe, expect, it, vi } from 'vitest'
import type { VaultEngine, VaultState } from '../../../../shared/vault/protocol'

vi.mock('../../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  setLogValueRedactor: () => {}
}))

const { createVaultAntigravityLauncher, createVaultCodexLauncher, createVaultOpencodeLauncher } = await import('./vaultEngineLaunchers')
const { createVaultClaudeLauncher, vaultReadiness, withVaultSpecKey, VAULT_ANTIGRAVITY_SIGNED_OUT, VAULT_OPENCODE_NO_PROVIDER } = await import('./vaultLauncher')
type Deps = import('./vaultLauncher').VaultLauncherDeps

/**
 * The vault launchers of Codex and OpenCode, and every engine's readiness,
 * against a stub vaultd: what a plan asks of the guest, what it hands the
 * driver, and that how the agent runs comes from the vault's kv (D34), never
 * from the host row's display copies.
 */

interface Vault {
  state: VaultState
  runtimes: { engine: VaultEngine; version: string; kind: 'executable' | 'archive' | 'adapter'; sha256: string }[]
  auth: Partial<Record<VaultEngine, { loggedIn: boolean; method?: 'api_key'; keyName?: string }>>
  kv: Record<string, unknown>
  /** What this app pins; default: exactly what is installed. */
  pins?: { engine: VaultEngine; version: string; kind: 'executable' | 'archive' | 'adapter'; sha256: string | null }[]
}

function depsFor(engine: VaultEngine, vault: Vault, row: { model?: string | null; approval?: 'auto' | 'ask'; kind?: 'kit' | 'bare' } = {}): Deps & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    vaultOf: () => ({ vaultId: 'v1', engine, kind: row.kind ?? 'kit', model: row.model ?? null, approval: row.approval ?? 'ask' }),
    stateOf: () => vault.state,
    pins: (e) => vault.pins?.filter((pin) => pin.engine === e) ?? defaultPins(e, vault.runtimes),
    client: async () => ({
      request: (async (method: string, params: Record<string, unknown>) => {
        calls.push(method)
        if (method === 'runtime.status') return { runtimes: vault.runtimes }
        if (method === 'auth.status') return vault.auth[params['engine'] as VaultEngine] ?? { loggedIn: false }
        if (method === 'kv.get') return { value: vault.kv[params['key'] as string] ?? null }
        throw new Error(`unexpected ${method}`)
      }) as never
    })
  }
}

/** By default the app pins exactly what is installed (the last row of each kind), and an adapter for Claude and Codex. */
function defaultPins(engine: VaultEngine, runtimes: Vault['runtimes']): NonNullable<Vault['pins']> {
  const last = (adapter: boolean) => runtimes.filter((r) => r.engine === engine && (r.kind === 'adapter') === adapter).at(-1)
  const executable = last(false)
  const adapter = last(true)
  return [
    { engine, kind: executable?.kind ?? 'archive', version: executable?.version ?? '1', sha256: executable?.sha256 ?? null },
    ...(engine === 'claude' || engine === 'codex' ? [{ engine, kind: 'adapter' as const, version: adapter?.version ?? '1', sha256: adapter?.sha256 ?? null }] : [])
  ]
}

const ctx = { userId: 'u', agentId: 'folder:a' } as never
const codexRuntimes: Vault['runtimes'] = [
  { engine: 'codex', version: '0.167.0', kind: 'archive', sha256: 'c0de' },
  { engine: 'codex', version: '2.5.0-9c888c3b', kind: 'adapter', sha256: 'ada9' }
]

describe('the plugin repositories file', () => {
  it('never reaches a vault, whatever this process inherited', async () => {
    vi.stubEnv('CINNA_REPOS_FILE', '/host/userData/plugin-repos/a.json')
    try {
      const kv = { 'cinna.launch': { kind: 'kit', model: 'm', provider: 'openai', approval: 'auto' } }
      const runtimes: Vault['runtimes'] = [...codexRuntimes, ...(['claude', 'opencode', 'antigravity'] as const).map((engine) => ({ engine, version: '1', kind: 'executable' as const, sha256: engine })),
        { engine: 'claude', version: '1', kind: 'adapter', sha256: 'c1' }]
      const auth = Object.fromEntries((['claude', 'codex', 'opencode', 'antigravity'] as const).map((engine) => [engine, { loggedIn: true, method: 'api_key' as const }]))
      const launchers = { claude: createVaultClaudeLauncher, codex: createVaultCodexLauncher, opencode: createVaultOpencodeLauncher, antigravity: createVaultAntigravityLauncher }
      for (const [engine, create] of Object.entries(launchers)) {
        const plan = await create(depsFor(engine as VaultEngine, { state: 'unlocked', runtimes, auth, kv })).plan(ctx)
        if (!('spec' in plan)) throw new Error(`${engine}: ${JSON.stringify(plan)}`)
        expect(plan.spec.vault, engine).toBeDefined()
        expect(JSON.stringify(plan), engine).not.toMatch(/CINNA_REPOS_FILE|plugin-repos/)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('Codex in a vault', () => {
  it('reads its key from the open vault, with reads alone, and none from a locked one', async () => {
    const vault: Vault = {
      state: 'unlocked', runtimes: codexRuntimes, auth: { codex: { loggedIn: true, method: 'api_key' } },
      kv: { 'cinna.launch': { kind: 'kit', model: 'gpt-5.6-luna', approval: 'auto' } }
    }
    const deps = depsFor('codex', vault)
    const launcher = withVaultSpecKey(createVaultCodexLauncher(deps))
    const key = await launcher.specKey!(ctx)
    expect([...new Set(deps.calls)].sort()).toEqual(['auth.status', 'kv.get', 'runtime.status'])
    const plan = await launcher.plan(ctx)
    expect('spec' in plan && plan.spec.key).toBe(key)
    vault.kv = { 'cinna.launch': { kind: 'kit', model: 'other', approval: 'auto' } }
    expect(await launcher.specKey!(ctx)).not.toBe(key)
    vault.state = 'locked' as VaultState
    expect(await launcher.specKey!(ctx)).toBeNull()
  })

  it('plans the vault engine, opening in the mode the vault holds (not the row\'s)', async () => {
    const vault: Vault = {
      state: 'unlocked', runtimes: codexRuntimes,
      auth: { codex: { loggedIn: true, method: 'api_key', keyName: 'OPENAI_API_KEY' } },
      kv: { 'cinna.launch': { kind: 'kit', model: 'gpt-5.6-luna', approval: 'auto' }, 'cinna.instructions': 'You are Payroll.' }
    }
    // The row says ask; the vault says auto.
    const plan = await createVaultCodexLauncher(depsFor('codex', vault, { approval: 'ask', model: 'o-row' })).plan(ctx)
    if (!('spec' in plan)) throw new Error(JSON.stringify(plan))
    expect(plan.spec.vault).toEqual({ agentId: 'folder:a', vaultId: 'v1', engine: 'codex', extraEnv: {} })
    expect(plan.spec.command).toBe('')
    expect(plan.sessionCwd).toBe('/vault/agent')
    expect(plan.setup).toEqual({ modeId: 'agent', configOptions: [{ configId: 'reasoning_effort', value: 'medium', optional: true }] })
    expect(plan.session).toEqual({ mcpServers: [] })
    expect(plan.spec.authFingerprint).toBe('vault:v1:api_key')

    // A changed prompt or model in the vault is a new process.
    const again = await createVaultCodexLauncher(depsFor('codex', { ...vault, kv: { ...vault.kv, 'cinna.instructions': 'Changed.' } })).plan(ctx)
    expect('spec' in again && again.spec.key).not.toBe(plan.spec.key)
  })

  it('refuses a vault with no codex adapter, and one with no key, in words that name the remedy', async () => {
    const missing = await createVaultCodexLauncher(depsFor('codex', { state: 'unlocked', runtimes: codexRuntimes.slice(0, 1), auth: {}, kv: {} })).plan(ctx)
    expect(missing).toEqual({ error: 'Codex is not installed in this vault. Use Update dependencies on the agent’s Security tab.' })
    const signedOut = await createVaultCodexLauncher(depsFor('codex', { state: 'unlocked', runtimes: codexRuntimes, auth: { codex: { loggedIn: false, keyName: 'OPENAI_API_KEY' } }, kv: {} })).plan(ctx)
    expect(signedOut).toEqual({ error: 'Codex is not signed in inside this vault. Add an OpenAI API key on the agent’s Security tab.' })
  })

  it('a launcher for one engine never starts an agent on another', async () => {
    const plan = await createVaultClaudeLauncher(depsFor('codex', { state: 'unlocked', runtimes: codexRuntimes, auth: {}, kv: {} })).plan(ctx)
    expect(plan).toEqual({ error: 'This agent runs on Codex, not Claude.' })
  })
})

describe('OpenCode in a vault', () => {
  const runtimes: Vault['runtimes'] = [{ engine: 'opencode', version: '2.2.5', kind: 'archive', sha256: '0c0d' }]

  it('selects the vault\'s agent entry and model on the session', async () => {
    const vault: Vault = {
      state: 'unlocked', runtimes,
      auth: { opencode: { loggedIn: true, method: 'api_key', keyName: 'ANTHROPIC_API_KEY' } },
      kv: { 'cinna.launch': { kind: 'kit', model: 'claude-haiku-4-5', approval: 'ask', provider: 'anthropic' } }
    }
    const plan = await createVaultOpencodeLauncher(depsFor('opencode', vault, { model: 'gpt-host-row' })).plan(ctx)
    if (!('spec' in plan)) throw new Error(JSON.stringify(plan))
    expect(plan.spec.vault).toMatchObject({ engine: 'opencode', vaultId: 'v1' })
    expect(plan.setup).toEqual({ configOptions: [{ configId: 'mode', value: 'cinna' }, { configId: 'model', value: 'anthropic/claude-haiku-4-5', optional: true }] })
  })

  it('refuses when the vault names no provider it can reach', async () => {
    const vault: Vault = { state: 'unlocked', runtimes, auth: { opencode: { loggedIn: false } }, kv: { 'cinna.launch': { kind: 'kit', model: 'gemini-3', approval: 'ask', provider: 'gemini' } } }
    expect(await createVaultOpencodeLauncher(depsFor('opencode', vault)).plan(ctx)).toEqual({ error: VAULT_OPENCODE_NO_PROVIDER })
    expect(await vaultReadiness(depsFor('opencode', vault), { vaultId: 'v1', engine: 'opencode', kind: 'kit', model: null, approval: 'ask' })).toEqual({ state: 'invalid', reason: VAULT_OPENCODE_NO_PROVIDER })
  })
})

describe('Antigravity in a vault', () => {
  it('signs in with the vault\'s Gemini key after initialize, on the mode, model and prompt the vault holds', async () => {
    const vault: Vault = {
      state: 'unlocked', runtimes: [{ engine: 'antigravity', version: '1.4.5', kind: 'archive', sha256: 'a9a9' }],
      auth: { antigravity: { loggedIn: true, method: 'api_key', keyName: 'GEMINI_API_KEY' } },
      kv: { 'cinna.launch': { kind: 'kit', model: 'gemini-3-flash', approval: 'auto' }, 'cinna.instructions': 'You are Payroll.' }
    }
    const plan = await createVaultAntigravityLauncher(depsFor('antigravity', vault, { approval: 'ask' })).plan(ctx)
    if (!('spec' in plan)) throw new Error(JSON.stringify(plan))
    expect(plan.spec.vault).toEqual({ agentId: 'folder:a', vaultId: 'v1', engine: 'antigravity', extraEnv: {}, authMethod: 'gemini-api-key' })
    expect(plan.setup).toEqual({ modeId: 'yolo', modelDeclared: true, configOptions: [{ configId: 'model', value: 'gemini-3-flash', optional: true }] })
    expect(plan.firstPromptPreamble).toContain('You are Payroll.')
    expect(plan.session.meta).toEqual({ agy: { disabledTools: ['invoke_subagent', 'schedule', 'start_subagent'] } })
  })
})

describe('model, effort and work complexity from the vault (the host launchers’ mapping)', () => {
  const claudeRuntimes: Vault['runtimes'] = [
    { engine: 'claude', version: '2.1.318', kind: 'executable', sha256: 'c1a0' },
    { engine: 'claude', version: '0.101.0', kind: 'adapter', sha256: 'ada0' }
  ]
  const claudeVault = (launch: Record<string, unknown>): Vault => ({
    state: 'unlocked', runtimes: claudeRuntimes,
    auth: { claude: { loggedIn: true, method: 'api_key', keyName: 'ANTHROPIC_API_KEY' } },
    kv: { 'cinna.launch': { kind: 'kit', approval: 'ask', ...launch } }
  })
  const plan = async (launcher: ReturnType<typeof createVaultClaudeLauncher>) => {
    const result = await launcher.plan(ctx)
    if (!('spec' in result)) throw new Error(JSON.stringify(result))
    return result
  }

  it('Claude: the model, then the effort beside it as an optional config option', async () => {
    const result = await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ model: 'opus', effort: 'high' }), { model: 'row-model' })))
    expect(result.setup).toEqual({ modeId: 'default', model: 'opus', modelDeclared: true, configOptions: [{ configId: 'effort', value: 'high', optional: true }] })
  })

  it('Claude: a complexity runs on its alias with no effort; neither keeps the CLI’s default; an effort alone is ignored', async () => {
    const reset = [{ configId: 'effort', value: 'default', optional: true, reset: true }]
    expect((await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ complexity: 'simple' }))))).setup).toEqual({ modeId: 'default', model: 'haiku', configOptions: reset })
    expect((await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({}))))).setup).toEqual({ modeId: 'default' })
    expect((await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ effort: 'high' }))))).setup).toEqual({ modeId: 'default' })
    // An unknown effort never reaches the session; the session's own is reset instead.
    expect((await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ model: 'opus', effort: 'turbo' }))))).setup).toEqual({ modeId: 'default', model: 'opus', modelDeclared: true, configOptions: reset })
  })

  it('Claude: a changed model is a new process; a changed effort is set on the session, not a new process', async () => {
    const base = await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ model: 'opus' }))))
    const otherModel = await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ model: 'sonnet' }))))
    const withEffort = await plan(createVaultClaudeLauncher(depsFor('claude', claudeVault({ model: 'opus', effort: 'low' }))))
    expect(otherModel.spec.key).not.toBe(base.spec.key)
    expect(withEffort.spec.key).toBe(base.spec.key)
    expect(withEffort.setup.configOptions).toEqual([{ configId: 'effort', value: 'low', optional: true }])
    // Cleared again, the same warm process: the session's effort goes back to its `default`.
    expect(base.setup.configOptions).toEqual([{ configId: 'effort', value: 'default', optional: true, reset: true }])
  })

  it('Codex: the effort beside a model, else the complexity’s, else medium — on every session', async () => {
    const codexVault = (launch: Record<string, unknown>): Vault => ({
      state: 'unlocked', runtimes: codexRuntimes,
      auth: { codex: { loggedIn: true, method: 'api_key', keyName: 'OPENAI_API_KEY' } },
      kv: { 'cinna.launch': { kind: 'kit', approval: 'ask', ...launch } }
    })
    const effortOf = async (launch: Record<string, unknown>) =>
      (await plan(createVaultCodexLauncher(depsFor('codex', codexVault(launch))))).setup.configOptions
    expect(await effortOf({ model: 'gpt-5.6', effort: 'xhigh' })).toEqual([{ configId: 'reasoning_effort', value: 'xhigh', optional: true }])
    expect(await effortOf({ complexity: 'simple' })).toEqual([{ configId: 'reasoning_effort', value: 'low', optional: true }])
    expect(await effortOf({ complexity: 'complex' })).toEqual([{ configId: 'reasoning_effort', value: 'high', optional: true }])
    expect(await effortOf({})).toEqual([{ configId: 'reasoning_effort', value: 'medium', optional: true }])
  })

  it('Antigravity: a complexity names the level an API key offers; a named model wins', async () => {
    const agVault = (launch: Record<string, unknown>): Vault => ({
      state: 'unlocked', runtimes: [{ engine: 'antigravity', version: '1.4.5', kind: 'archive', sha256: 'a9a9' }],
      auth: { antigravity: { loggedIn: true, method: 'api_key', keyName: 'GEMINI_API_KEY' } },
      kv: { 'cinna.launch': { kind: 'kit', approval: 'ask', ...launch } }
    })
    const setupOf = async (launch: Record<string, unknown>) => {
      const result = await createVaultAntigravityLauncher(depsFor('antigravity', agVault(launch))).plan(ctx)
      if (!('spec' in result)) throw new Error(JSON.stringify(result))
      return result.setup
    }
    expect(await setupOf({ complexity: 'simple' })).toEqual({ modeId: 'default', configOptions: [{ configId: 'model', value: 'gemini-3.8-flash-low', optional: true }] })
    expect(await setupOf({ model: 'gemini-3.8-pro', complexity: 'simple' })).toEqual({ modeId: 'default', configOptions: [{ configId: 'model', value: 'gemini-3.8-pro', optional: true }], modelDeclared: true })
    expect(await setupOf({})).toEqual({ modeId: 'default' })
  })
})

describe('readiness of a vault agent, per engine', () => {
  const info = (engine: VaultEngine) => ({ vaultId: 'v1', engine, kind: 'kit' as const, model: null, approval: 'ask' as const })

  it('locked first, then the runtime, then the login', async () => {
    expect(await vaultReadiness(depsFor('codex', { state: 'locked', runtimes: [], auth: {}, kv: {} }), info('codex'))).toMatchObject({ state: 'vault_locked' })
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: [], auth: {}, kv: {} }), info('codex'))).toMatchObject({ state: 'not_installed', reason: expect.stringContaining('Codex is not installed') })
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: codexRuntimes, auth: { codex: { loggedIn: false, keyName: 'OPENAI_API_KEY' } }, kv: {} }), info('codex')))
      .toEqual({ state: 'not_logged_in', reason: 'Codex is not signed in inside this vault. Add an OpenAI API key on the agent’s Security tab.' })
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: codexRuntimes, auth: { codex: { loggedIn: true, method: 'api_key' } }, kv: {} }), info('codex'))).toEqual({ state: 'ok', reason: null })
  })

  it('a tampered vault is not locked: no Unlock, and the reason names the build that made it', async () => {
    const tampered: Vault = { state: 'tampered', runtimes: codexRuntimes, auth: {}, kv: {} }
    const otherBuild = vi.fn(async () => 'dev' as const)
    const deps = { ...depsFor('codex', tampered), otherBuild }
    expect(await vaultReadiness(deps, info('codex'), 'u')).toEqual({
      state: 'vault_tampered', reason: "This vault was made by a development build of Cinna. This version can't open it: each build keeps its own vault keys."
    })
    expect(otherBuild).toHaveBeenCalledWith('u', 'v1')
    expect(deps.calls).toEqual([])
    // Tampered for any other reason, or the origin unknown: the plain sentence.
    expect(await vaultReadiness({ ...depsFor('codex', tampered), otherBuild: async () => null }, info('codex'), 'u'))
      .toEqual({ state: 'vault_tampered', reason: "This vault failed its integrity check and can't be opened." })
    expect(await vaultReadiness({ ...depsFor('codex', tampered), otherBuild: async () => { throw new Error('boom') } }, info('codex'), 'u'))
      .toEqual({ state: 'vault_tampered', reason: "This vault failed its integrity check and can't be opened." })
    // A turn planned on it fails with the same sentence, not "locked".
    expect(await createVaultCodexLauncher(deps).plan(ctx)).toEqual({
      error: "This vault was made by a development build of Cinna. This version can't open it: each build keeps its own vault keys."
    })
  })

  it('refuses a runtime that is not the one this app pins: another version, other bytes, or not the one vaultd runs', async () => {
    const auth = { codex: { loggedIn: true, method: 'api_key' as const } }
    const notPinned = { state: 'not_installed', reason: 'The Codex in this vault isn’t the one this app pins. Use Update dependencies on the agent’s Security tab.' }
    const pins = codexRuntimes.map((r) => ({ ...r }))
    // Same version, other bytes (a tampered executable that reached the vault).
    const tampered = [{ ...codexRuntimes[0]!, sha256: 'bad0' }, codexRuntimes[1]!]
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: tampered, auth, kv: {}, pins }), info('codex'))).toEqual(notPinned)
    expect(await createVaultCodexLauncher(depsFor('codex', { state: 'unlocked', runtimes: tampered, auth, kv: {}, pins })).plan(ctx)).toEqual({ error: notPinned.reason })
    // An adapter of another version.
    const oldAdapter = [codexRuntimes[0]!, { ...codexRuntimes[1]!, version: '2.4.0-00000000' }]
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: oldAdapter, auth, kv: {}, pins }), info('codex'))).toEqual(notPinned)
    // The pinned row is there, but another was installed after it: vaultd runs the last one.
    const shadowed = [...codexRuntimes, { ...codexRuntimes[0]!, version: '0.166.0', sha256: 'old0' }]
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: shadowed, auth, kv: {}, pins }), info('codex'))).toEqual(notPinned)
    // Exactly the pins: ready.
    expect(await vaultReadiness(depsFor('codex', { state: 'unlocked', runtimes: codexRuntimes, auth, kv: {}, pins }), info('codex'))).toEqual({ state: 'ok', reason: null })
  })

  it('OpenCode needs no adapter; it asks for its provider\'s key', async () => {
    const vault: Vault = {
      state: 'unlocked', runtimes: [{ engine: 'opencode', version: '2.2.5', kind: 'archive', sha256: 'x' }],
      auth: { opencode: { loggedIn: false, keyName: 'ANTHROPIC_API_KEY' } },
      kv: { 'cinna.launch': { kind: 'kit', model: 'claude-haiku-4-5', approval: 'ask', provider: 'anthropic' } }
    }
    expect(await vaultReadiness(depsFor('opencode', vault), info('opencode')))
      .toEqual({ state: 'not_logged_in', reason: 'OpenCode is not signed in inside this vault. Add an Anthropic API key on the agent’s Security tab.' })
  })

  it('Antigravity without a Gemini key is signed out, and says why; with one it is ready', async () => {
    const vault: Vault = { state: 'unlocked', runtimes: [{ engine: 'antigravity', version: '1.4.5', kind: 'archive', sha256: 'x' }], auth: { antigravity: { loggedIn: false, keyName: 'GEMINI_API_KEY' } }, kv: {} }
    expect(VAULT_ANTIGRAVITY_SIGNED_OUT).toBe('Set a Gemini API key; Google sign-in isn’t supported inside a vault yet.')
    expect(await vaultReadiness(depsFor('antigravity', vault), info('antigravity'))).toEqual({ state: 'not_logged_in', reason: VAULT_ANTIGRAVITY_SIGNED_OUT })
    expect(await createVaultAntigravityLauncher(depsFor('antigravity', vault)).plan(ctx)).toEqual({ error: VAULT_ANTIGRAVITY_SIGNED_OUT })
    vault.auth.antigravity = { loggedIn: true, method: 'api_key', keyName: 'GEMINI_API_KEY' }
    expect(await vaultReadiness(depsFor('antigravity', vault), info('antigravity'))).toEqual({ state: 'ok', reason: null })
  })
})
