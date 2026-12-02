import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineLoginId, EngineLoginResult } from '../../../shared/engine'

/**
 * **Connecting a runtime** (the Claude / ChatGPT / Antigravity cards): install
 * the engine, ask whether it is signed in, sign in only when it is not, then
 * adopt it — and the rule for which chat mode becomes the default when it is
 * adopted.
 */

interface Mode {
  id: string
  name: string
  engine: string | null
  providerId: string | null
  managed: boolean
  isDefault: boolean
  modelId?: string | null
  systemPrompt?: string
  toolPolicy?: string
  mcpProviderIds?: string[]
  colorPreset?: string
  complexity?: string | null
  builtinEngine?: string | null
}

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  rescans: 0,
  modes: [] as Mode[],
  effective: null as Mode | null,
  prioritize: false,
  upserts: [] as unknown[],
  ensured: [] as string[]
}))

vi.mock('../appSettingsService', () => ({
  appSettingsService: { set: (key: string, value: unknown) => { state.settings[key] = value } }
}))
vi.mock('../../db/appSettings', () => ({
  appSettingsRepo: { get: (key: string) => (key === 'prioritizeAccountDefaults' ? state.prioritize : undefined) }
}))
vi.mock('../../auth/scope', () => ({ getSettingsScopeUserId: () => 'u1' }))
// `runtimeDefaultsChanged` is the rescan plus a push to every window: what a default change owes.
vi.mock('./localAgentService', () => ({ localAgentService: { runtimeDefaultsChanged: () => { state.rescans++ } } }))
vi.mock('../chatModeService', () => ({
  chatModeService: {
    resolveEffectiveDefault: () => state.effective,
    list: () => state.modes,
    ensureRuntimeModes: (userId: string) => {
      state.ensured.push(userId)
      for (const engine of ['claude', 'codex', 'antigravity', 'opencode']) {
        if (state.modes.some((mode) => mode.builtinEngine === engine)) continue
        state.modes.push({
          id: `rt-${engine}`, name: `${engine} runtime`, engine, builtinEngine: engine, providerId: null, managed: false, isDefault: false,
          modelId: null, systemPrompt: '', toolPolicy: 'connectors', complexity: 'medium', mcpProviderIds: [], colorPreset: 'orange'
        })
      }
    },
    upsert: (_userId: string, input: unknown) => {
      state.upserts.push(input)
      return { id: (input as { id?: string }).id ?? 'new-mode' }
    }
  }
}))
vi.mock('../../agents/drivers', () => ({ claudeAuthProbe: {}, codexAuthProbe: {}, antigravityAuthProbe: {}, engineLogins: {}, verifyEngineLogin: async () => 'inconclusive' }))
vi.mock('../../engine/engineBinaryService', () => ({ claudeBinaryService: {}, codexBinaryService: {}, antigravityBinaryService: {} }))
vi.mock('../../managed/managedAsset', () => ({ ManagedAssetError: class extends Error {} }))
vi.mock('../../agents/drivers/acp/acpLaunchers', () => ({ CLAUDE_NOT_INSTALLED: 'no claude' }))
vi.mock('../../agents/drivers/acp/codexLauncher', () => ({ CODEX_NOT_INSTALLED: 'no codex' }))
vi.mock('../../agents/drivers/acp/antigravityEnv', () => ({ ANTIGRAVITY_NOT_INSTALLED: 'no antigravity' }))
vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

const { adoptEngine, createEngineConnect } = await import('./engineConnectService')

beforeEach(() => {
  state.settings = {}
  state.rescans = 0
  state.modes = []
  state.effective = null
  state.prioritize = false
  state.upserts = []
  state.ensured = []
})

function deps(overrides: {
  auth?: string
  login?: EngineLoginResult | Promise<EngineLoginResult>
  ensure?: () => Promise<void>
} = {}) {
  const calls = { ensure: [] as string[], auth: [] as string[], login: [] as string[], adopt: [] as string[] }
  return {
    calls,
    deps: {
      ensureBinary: async (engine: EngineLoginId) => {
        calls.ensure.push(engine)
        await overrides.ensure?.()
      },
      refreshAuth: async (engine: EngineLoginId) => {
        calls.auth.push(engine)
        return { state: overrides.auth ?? 'logged_out' }
      },
      login: async (engine: EngineLoginId) => {
        calls.login.push(engine)
        return overrides.login ?? { outcome: 'logged_in' as const, command: null }
      },
      adopt: (engine: EngineLoginId) => {
        calls.adopt.push(engine)
      }
    }
  }
}

describe('connect', () => {
  it('adopts without a sign-in when the engine is already logged in', async () => {
    const { calls, deps: d } = deps({ auth: 'logged_in' })
    const service = createEngineConnect(d)
    expect(await service.connect('codex')).toEqual({ outcome: 'enabled' })
    expect(calls).toEqual({ ensure: ['codex'], auth: ['codex'], login: [], adopt: ['codex'] })
  })

  it('signs in when logged out, then adopts', async () => {
    const { calls, deps: d } = deps({ auth: 'logged_out' })
    const service = createEngineConnect(d)
    expect(await service.connect('claude')).toEqual({ outcome: 'enabled' })
    expect(calls.login).toEqual(['claude'])
    expect(calls.adopt).toEqual(['claude'])
  })

  it('adopts nothing when the sign-in is cancelled', async () => {
    const { calls, deps: d } = deps({ login: { outcome: 'cancelled', command: null } })
    expect(await createEngineConnect(d).connect('claude')).toEqual({ outcome: 'cancelled' })
    expect(calls.adopt).toEqual([])
  })

  it('adopts nothing when the sign-in fails, and says why', async () => {
    const { calls, deps: d } = deps({ login: { outcome: 'timeout', command: null } })
    expect(await createEngineConnect(d).connect('claude')).toEqual({ outcome: 'failed', reason: 'Sign-in timed out.' })
    expect(calls.adopt).toEqual([])
  })

  it('fails with the install error and goes no further', async () => {
    const { calls, deps: d } = deps({ ensure: () => Promise.reject(new Error('download refused')) })
    expect(await createEngineConnect(d).connect('codex')).toEqual({ outcome: 'failed', reason: 'download refused' })
    expect(calls.auth).toEqual([])
    expect(calls.login).toEqual([])
  })

  it('refuses an unknown id without doing anything — a desktop app id included', async () => {
    const { calls, deps: d } = deps()
    expect(await createEngineConnect(d).connect('../../etc')).toEqual({ outcome: 'failed', reason: 'Unknown runtime.' })
    expect((await createEngineConnect(d).connect('claude-desktop')).outcome).toBe('failed')
    expect((await createEngineConnect(d).connect('opencode')).outcome).toBe('failed')
    expect(calls.ensure).toEqual([])
  })

  it('connects Antigravity like the other two: install, check, sign in, adopt', async () => {
    const { calls, deps: d } = deps({ auth: 'logged_out' })
    expect(await createEngineConnect(d).connect('antigravity')).toEqual({ outcome: 'enabled' })
    expect(calls).toEqual({ ensure: ['antigravity'], auth: ['antigravity'], login: ['antigravity'], adopt: ['antigravity'] })
  })

  it('signs in when the probe throws, rather than failing', async () => {
    const { calls, deps: d } = deps()
    d.refreshAuth = async (engine: EngineLoginId) => {
      calls.auth.push(engine)
      throw new Error('probe down')
    }
    expect(await createEngineConnect(d).connect('claude')).toEqual({ outcome: 'enabled' })
    expect(calls.login).toEqual(['claude'])
  })

  it('turns an adopt that throws into a failure with its reason', async () => {
    const { deps: d } = deps({ auth: 'logged_in' })
    d.adopt = () => {
      throw new Error('settings locked')
    }
    expect(await createEngineConnect(d).connect('codex')).toEqual({ outcome: 'failed', reason: 'settings locked' })
  })

  it('joins a second call while one runs, and reports the phase meanwhile', async () => {
    let finishLogin!: (result: EngineLoginResult) => void
    const { calls, deps: d } = deps({ login: new Promise((resolve) => { finishLogin = resolve }) })
    const service = createEngineConnect(d)
    expect(service.running()).toBeNull()
    const first = service.connect('claude')
    expect(service.running()).toEqual({ engine: 'claude', phase: 'installing' })
    const second = service.connect('claude')
    await vi.waitFor(() => expect(service.running()?.phase).toBe('signing-in'))
    expect(await service.connect('codex')).toEqual({
      outcome: 'failed',
      reason: 'Another runtime is being set up. Try again when it finishes.'
    })
    finishLogin({ outcome: 'logged_in', command: null })
    expect(await first).toEqual({ outcome: 'enabled' })
    expect(await second).toEqual({ outcome: 'enabled' })
    expect(calls.ensure).toEqual(['claude'])
    expect(calls.adopt).toEqual(['claude'])
    expect(service.running()).toBeNull()
  })
})

describe('adoptEngine', () => {
  it('stars the Antigravity runtime mode the same way', () => {
    const apiDefault0: Mode = { id: 'm-default', name: 'Default', engine: 'opencode', providerId: 'p1', managed: false, isDefault: true }
    state.modes = [apiDefault0]
    state.effective = apiDefault0
    adoptEngine('antigravity')
    expect(state.settings.localAgentsDefaultEngine).toBe('antigravity')
    expect(state.upserts).toMatchObject([{ id: 'rt-antigravity', engine: 'antigravity', isDefault: true }])
  })

  const apiDefault: Mode = { id: 'm-default', name: 'Default', engine: 'opencode', providerId: 'p1', managed: false, isDefault: true }

  it('writes the default runtime and re-indexes the agents', () => {
    adoptEngine('claude')
    expect(state.settings.localAgentsDefaultEngine).toBe('claude')
    expect(state.rescans).toBe(1)
  })

  it('stars the engine’s runtime mode when the default names another engine, making the runtime modes first', () => {
    state.modes = [apiDefault]
    state.effective = apiDefault
    adoptEngine('claude')
    expect(state.ensured).toEqual(['u1'])
    expect(state.upserts).toEqual([
      {
        id: 'rt-claude', name: 'claude runtime', providerId: null, modelId: null, engine: 'claude', systemPrompt: '',
        toolPolicy: 'connectors', complexity: 'medium', mcpProviderIds: [], colorPreset: 'theme', isDefault: true
      }
    ])
  })

  it('keeps the runtime mode’s own edits, and leaves a mode an earlier offer created alone', () => {
    const earlier: Mode = { id: 'm-codex', name: 'Codex', engine: 'codex', providerId: null, managed: false, isDefault: false, colorPreset: 'emerald' }
    const runtime: Mode = {
      id: 'rt-codex', name: 'Codex', engine: 'codex', builtinEngine: 'codex', providerId: null, managed: false, isDefault: false,
      modelId: 'gpt-x', systemPrompt: 'be brief', toolPolicy: 'none', complexity: 'complex', mcpProviderIds: ['mcp1'], colorPreset: 'rose'
    }
    state.modes = [apiDefault, earlier, runtime]
    state.effective = apiDefault
    adoptEngine('codex')
    expect(state.upserts).toEqual([
      {
        id: 'rt-codex', name: 'Codex', providerId: null, modelId: 'gpt-x', engine: 'codex', systemPrompt: 'be brief',
        toolPolicy: 'none', complexity: 'complex', mcpProviderIds: ['mcp1'], colorPreset: 'rose', isDefault: true
      }
    ])
  })

  it('leaves a default that names no engine alone — it inherits the runtime', () => {
    state.effective = { ...apiDefault, engine: null }
    adoptEngine('claude')
    expect(state.upserts).toEqual([])
  })

  it('leaves things alone with no default mode, or one already on this engine', () => {
    adoptEngine('claude')
    state.effective = { ...apiDefault, engine: 'claude', providerId: null }
    adoptEngine('claude')
    expect(state.upserts).toEqual([])
  })

  it('leaves a prioritized account default alone, and overrides one that is not prioritized', () => {
    state.effective = { ...apiDefault, managed: true }
    state.prioritize = true
    adoptEngine('claude')
    expect(state.upserts).toEqual([])
    state.prioritize = false
    adoptEngine('claude')
    expect(state.upserts).toHaveLength(1)
  })
})

/**
 * **A saved login is verified before it is adopted.** `claude auth status` and
 * `codex login status` read local files only, so a dead saved login said
 * "logged in", the connect skipped the sign-in, and the first turn failed.
 */
describe('connect — verifying a saved login', () => {
  function withVerify(auth: string, verdict: 'verified' | 'rejected' | 'inconclusive' | Error) {
    const made = deps({ auth })
    const verified: string[] = []
    const phases: string[] = []
    const d = {
      ...made.deps,
      verifyLogin: async (engine: EngineLoginId) => {
        verified.push(engine)
        if (verdict instanceof Error) throw verdict
        return verdict
      }
    }
    return { ...made, d, verified, phases }
  }

  it('adopts without a sign-in when the saved login is verified', async () => {
    const { calls, d, verified } = withVerify('logged_in', 'verified')
    expect(await createEngineConnect(d).connect('claude')).toEqual({ outcome: 'enabled' })
    expect(verified).toEqual(['claude'])
    expect(calls.login).toEqual([])
    expect(calls.adopt).toEqual(['claude'])
  })

  it('signs in when the saved login is refused, then adopts', async () => {
    const { calls, d, verified } = withVerify('logged_in', 'rejected')
    expect(await createEngineConnect(d).connect('codex')).toEqual({ outcome: 'enabled' })
    expect(verified).toEqual(['codex'])
    expect(calls.login).toEqual(['codex'])
    expect(calls.adopt).toEqual(['codex'])
  })

  it('verifies inside the checking phase, and signs in from there on a refusal', async () => {
    const made = deps({ auth: 'logged_in' })
    let release!: (v: 'rejected') => void
    const service = createEngineConnect({ ...made.deps, verifyLogin: () => new Promise((resolve) => { release = resolve }) })
    const done = service.connect('claude')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(service.running()?.phase).toBe('checking')
    release('rejected')
    expect(await done).toEqual({ outcome: 'enabled' })
    expect(made.calls.login).toEqual(['claude'])
  })

  it('adopts when the verify is inconclusive — an offline machine or a timeout must not block a connect', async () => {
    const { calls, d } = withVerify('logged_in', 'inconclusive')
    expect(await createEngineConnect(d).connect('claude')).toEqual({ outcome: 'enabled' })
    expect(calls.login).toEqual([])
    expect(calls.adopt).toEqual(['claude'])
  })

  it('treats a verify that throws as inconclusive', async () => {
    const { calls, d } = withVerify('logged_in', new Error('boom'))
    expect(await createEngineConnect(d).connect('antigravity')).toEqual({ outcome: 'enabled' })
    expect(calls.login).toEqual([])
  })

  it('does not verify a login it has just made, nor when the probe said logged out', async () => {
    const { calls, d, verified } = withVerify('logged_out', 'rejected')
    expect(await createEngineConnect(d).connect('claude')).toEqual({ outcome: 'enabled' })
    expect(calls.login).toEqual(['claude'])
    expect(verified).toEqual([])
  })
})
