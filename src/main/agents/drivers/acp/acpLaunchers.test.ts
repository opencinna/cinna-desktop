/**
 * The two launchers: what gets spawned, what the config says, and what a
 * refusal reads like.
 *
 * Three of these assertions are the ones worth having. **No key in the config
 * bytes** (Invariant 4 — a credential travels only as an environment variable
 * the config names). **The model stated twice**, because OpenCode ignores the
 * agent entry's own `model` over ACP and would otherwise pick one silently.
 * And **`session/set_mode` on the Claude plan**, because the adapter honours
 * the user's own `defaultMode` — which can be `bypassPermissions` — unless the
 * client sets a mode before the first prompt.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineConfigInput } from '../../../engine/configGenerator'
import type { AcpRuntimeMode } from './types'
import {
  CLAUDE_API_TOKEN_REFUSED,
  CLAUDE_NOT_INSTALLED,
  claudeDesignPackReadRule,
  createClaudeLauncher,
  createOpencodeLauncher,
  isRefusal,
  type AcpLaunchContext,
  type AcpLaunchPlan,
  type AcpPlanResult
} from './acpLaunchers'
import { createCustomLauncher } from './customLauncher'
import { describeEngineSkip } from '../../../../shared/runtimeMessages'

const AGENT_ID = 'folder:pineapple'
const FOLDER = {
  name: 'Pineapple',
  slug: 'pineapple',
  description: 'The spike agent.',
  path: '/tmp/agents/pineapple',
  kind: 'kit' as const,
  runtimeMode: 'isolated' as const
}
const CTX: AcpLaunchContext = { userId: 'user-1', agentId: AGENT_ID, folder: FOLDER }

const API_KEY = 'sk-secret-do-not-write-me'

/** No engine is started to create the database: these plans are never spawned. */
const noBootstrap = async (): Promise<void> => {}

function configInput(overrides: Partial<EngineConfigInput> = {}): EngineConfigInput {
  return {
    providers: [
      {
        id: 'prov-1',
        type: 'anthropic',
        name: 'Anthropic',
        apiKey: API_KEY,
        baseUrl: null,
        models: [{ id: 'claude-sonnet-5', name: 'Sonnet 5' }]
      }
    ],
    agents: [
      {
        agentId: AGENT_ID,
        slug: 'pineapple',
        description: 'The spike agent.',
        prompt: 'You are the pineapple agent.',
        providerId: 'prov-1',
        modelId: 'claude-sonnet-5',
        permissions: null
      }
    ],
    ...overrides
  }
}

/** The per-agent directory name out of the written path, so the test does not re-derive its hash. */
function configDirOf(env: Record<string, string>): string {
  return env.OPENCODE_CONFIG_DIR.split('/').pop() as string
}

function plan(result: AcpPlanResult): AcpLaunchPlan {
  if (isRefusal(result)) throw new Error(`expected a plan, got a refusal: ${result.error}`)
  return result
}

describe('the OpenCode launcher', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'acp-launcher-'))
  })

  const launcher = (input = configInput()) =>
    createOpencodeLauncher({
      binary: async () => ({ path: '/usr/local/bin/opencode', version: 'opencode v2.0.27' }),
      configInput: async () => input,
      configRoot: () => root,
      childEnv: async () => ({ PATH: '/usr/bin', HOME: '/Users/x' }),
      bootstrapDatabase: noBootstrap
    })

  it('reads the key a plan would carry, writing nothing, and moves it with the model', async () => {
    const asked = vi.fn()
    const bootstrap = vi.fn(noBootstrap)
    const resolved = { path: '/usr/local/bin/opencode', version: 'opencode v2.0.27' }
    const make = (input: EngineConfigInput, known: typeof resolved | null = resolved) => createOpencodeLauncher({
      binary: async () => { asked('binary'); return resolved }, binaryResolved: async () => known,
      configInput: async (_userId, readOnly) => { asked(readOnly); return input },
      configRoot: () => root, childEnv: async () => ({ PATH: '/usr/bin' }), bootstrapDatabase: bootstrap
    })
    const key = await make(configInput()).specKey!(CTX)
    expect(readdirSync(root)).toEqual([])
    expect(bootstrap).not.toHaveBeenCalled()
    expect(asked.mock.calls).toEqual([[{ agentId: AGENT_ID }]])
    expect(key).toBe(plan(await make(configInput()).plan(CTX)).spec.key)
    const input = configInput()
    input.agents[0].modelId = 'claude-opus-5-5'
    expect(await make(input).specKey!(CTX)).not.toBe(key)
    expect(await make(configInput({ agents: [] })).specKey!(CTX)).toBeNull()
    expect(await make(configInput(), null).specKey!(CTX)).toBeNull()
  })

  it('does not claim a cost-bearing end marker, so its follow-ups end on a quiet spell', () => {
    expect(launcher().endsTurnsWithCostedUsage).toBeFalsy()
  })

  it('sets the ten-minute stall watch: it opened a call with no input and fell silent', () => {
    expect(launcher().toolStallMs).toBe(10 * 60 * 1000)
  })

  it('declares form elicitation and child-session updates, so subagents report their start and end', async () => {
    const p = plan(await launcher().plan(CTX))
    expect(p.init.clientCapabilities).toEqual({
      elicitation: { form: {} },
      _meta: { 'opencode/child-session-updates': true }
    })
  })

  it('spawns `opencode acp` in the agent’s folder', async () => {
    const p = plan(await launcher().plan(CTX))
    expect(p.spec.command).toBe('/usr/local/bin/opencode')
    expect(p.spec.args).toEqual(['acp'])
    expect(p.spec.cwd).toBe(FOLDER.path)
  })

  it('keeps shared chat and utility modes in one stable config while sessions retain their own cwd', async () => {
    const input = configInput()
    const utilityId = `${AGENT_ID}:utility`
    input.agents[0].permissions = { '*': 'deny', 'cinna_*': 'allow' }
    input.agents.push({ ...input.agents[0], agentId: utilityId, slug: 'ai-function', prompt: 'Return only utility output.', permissionMode: 'replace', permissions: { '*': 'deny' } })
    const shared = createOpencodeLauncher({
      binary: async () => ({ path: '/usr/local/bin/opencode', version: 'opencode v2.0.27' }),
      configInput: async () => input, configRoot: () => root,
      childEnv: async () => ({ PATH: '/usr/bin', HOME: '/throwaway' }),
      bootstrapDatabase: noBootstrap,
      companionAgentIds: () => [utilityId]
    })
    const first = plan(await shared.plan(CTX))
    const second = plan(await shared.plan({ ...CTX, folder: { ...FOLDER, path: '/owned/chat-two' } }))
    expect(first.spec.key).toBe(second.spec.key)
    expect(first.spec.cwd).toBe(FOLDER.path)
    expect(second.spec.cwd).toBe('/owned/chat-two')
    const config = JSON.parse(readFileSync(first.spec.env.OPENCODE_CONFIG, 'utf8'))
    const modes = Object.values(config.agent) as { prompt: string; permission: Record<string, unknown> }[]
    expect(modes).toHaveLength(2)
    expect(modes.find((mode) => mode.prompt === 'Return only utility output.')?.permission).toEqual({ '*': 'deny' })
    expect(modes.find((mode) => mode.prompt === 'Return only utility output.')?.permission['cinna_*']).toBeUndefined()
    expect(first.setup.configOptions?.find((option) => option.configId === 'mode')?.value).toBe(second.setup.configOptions?.find((option) => option.configId === 'mode')?.value)
  })

  it('writes a config holding this agent alone, and names the credential in the environment', async () => {
    const p = plan(await launcher().plan(CTX))
    const configPath = p.spec.env.OPENCODE_CONFIG
    expect(configPath).toContain(root)
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(Object.keys(config.agent)).toHaveLength(1)
    const entry = Object.values(config.agent)[0] as Record<string, unknown>
    expect(entry.prompt).toBe('You are the pineapple agent.')
    expect(entry.mode).toBe('primary')
    // The conversation permission profile, merged in by `buildEngineConfig`.
    expect(entry.permission).toMatchObject({ webfetch: 'ask' })
    // OpenCode's subagents run under the top-level permission, not this entry.
    expect(config.permission).toEqual(entry.permission)
    expect(config.experimental).toEqual({ subagent_depth: 3 })
    const provider = config.provider.anthropic as Record<string, unknown>
    expect(provider.env).toEqual([expect.stringMatching(/^CINNA_ENGINE_KEY_/)])
  })

  it('hands OpenCode the bundled cinna-tasks folder and the agent’s own skills, and restarts when the set changes', async () => {
    // Mutation: drop `skillPaths` from the launcher's `buildEngineConfig` call
    // and an OpenCode ACP session has no `skills.paths` at all — not even
    // cinna-tasks.
    const withSkills = (skills: string[]) => {
      const input = configInput({ skillPaths: ['/app/kit/skills'] })
      input.agents[0] = { ...input.agents[0], skillPaths: ['/tmp/agents/pineapple/skills'], skills }
      return input
    }
    const p = plan(await launcher(withSkills(['pdf-tools'])).plan(CTX))
    const config = JSON.parse(readFileSync(p.spec.env.OPENCODE_CONFIG, 'utf8'))
    expect(config.skills).toEqual({ paths: ['/app/kit/skills', '/tmp/agents/pineapple/skills'] })
    const entry = Object.values(config.agent)[0] as { permission: Record<string, unknown> }
    expect(entry.permission.skill).toEqual({ '*': 'ask', 'cinna-tasks': 'allow', 'cinna-artifacts': 'allow', 'cinna-dashboards': 'allow', 'pdf-tools': 'allow' })

    // The same set again: the warm process is kept. One more skill: replaced.
    expect(plan(await launcher(withSkills(['pdf-tools'])).plan(CTX)).spec.key).toBe(p.spec.key)
    expect(plan(await launcher(withSkills(['pdf-tools', 'ledger'])).plan(CTX)).spec.key).not.toBe(p.spec.key)
  })

  it('never writes a key into the config bytes', async () => {
    const p = plan(await launcher().plan(CTX))
    const bytes = readFileSync(p.spec.env.OPENCODE_CONFIG, 'utf8')
    expect(bytes).not.toContain(API_KEY)
    // …and the key does reach the process, under the name the config referenced.
    const named = Object.entries(p.spec.env).find(([, value]) => value === API_KEY)
    expect(named?.[0]).toMatch(/^CINNA_ENGINE_KEY_/)
  })

  it('leaves no temp file behind, so the engine only ever reads a whole config', async () => {
    // The engine reads this file at start. A write interrupted halfway would
    // leave a truncated config for the next turn to spawn an agent on, which is
    // why it is a temp file and a rename — the same thing the shared server's
    // own writer did.
    const p = plan(await launcher().plan(CTX))
    const dir = p.spec.env.OPENCODE_CONFIG_DIR
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    // …and a second plan overwrites it without leaving one either.
    plan(await launcher().plan(CTX))
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(readdirSync(dir)).toEqual(['opencode.json'])
  })

  it('states the model in the config and again on the session', async () => {
    // The agent entry's own `model` is ignored over ACP (spike Q1), so a config
    // with only that would start every session on whatever the engine picks.
    const p = plan(await launcher().plan(CTX))
    const config = JSON.parse(readFileSync(p.spec.env.OPENCODE_CONFIG, 'utf8'))
    expect(config.model).toBe('anthropic/claude-sonnet-5')
    expect(p.setup.configOptions).toEqual([
      { configId: 'mode', value: expect.stringMatching(/^pineapple-/) },
      // Optional: the engine's model catalogue is populated asynchronously, so
      // this set can be refused for a model the config has already selected —
      // measured against the real binary, see the launcher.
      { configId: 'model', value: 'anthropic/claude-sonnet-5', optional: true }
    ])
  })

  it('sets both config variables, because only one of them reaches the v2 loader', async () => {
    const p = plan(await launcher().plan(CTX))
    expect(p.spec.env.OPENCODE_CONFIG_DIR).toBe(join(root, 'opencode', configDirOf(p.spec.env)))
    expect(p.spec.env.OPENCODE_CONFIG).toBe(join(p.spec.env.OPENCODE_CONFIG_DIR, 'opencode.json'))
  })

  it('declares form elicitation for the question tool, and sets no question variable', async () => {
    // 2.0.27 bridges `question` to `elicitation/create` only for a client that
    // declares the form capability.
    const p = plan(await launcher().plan(CTX))
    expect(p.init.clientCapabilities?.elicitation).toEqual({ form: {} })
    expect(p.spec.env.OPENCODE_CLIENT).toBeUndefined()
    expect(p.spec.env.OPENCODE_ENABLE_QUESTION_TOOL).toBeUndefined()
  })

  it('keeps the user’s personal skills out with the compatibility plugin off, and never moves the engine’s home', async () => {
    // Mutation: drop the `plugins` entry and `~/.claude/skills` and
    // `~/.agents/skills` reach every session (`opencode.launch.personal-skills`).
    const p = plan(await launcher().plan(CTX))
    const config = JSON.parse(readFileSync(p.spec.env.OPENCODE_CONFIG, 'utf8'))
    expect(config.plugins).toEqual(['-opencode.config.compatibility'])
    // Not needed: 2.0.30 knows `OPENCODE_DISABLE_CLAUDE_CODE` again, but the
    // plugin entry alone keeps the personal skills out (the contract's control).
    expect(p.spec.env.OPENCODE_DISABLE_CLAUDE_CODE).toBeUndefined()
    expect(p.spec.env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBeUndefined()
    // It would also move `~/…` tool paths and the cloud credential lookups.
    expect(p.spec.env.OPENCODE_TEST_HOME).toBeUndefined()
    expect(p.spec.env.XDG_DATA_HOME).toBeUndefined()
    expect(p.spec.env.HOME).toBe('/Users/x')
  })

  it('gives the engine Cinna’s own database, its directory made before anything is spawned', async () => {
    // Mutation: drop the `mkdirSync` and 2.x dies silently at start while the
    // client waits for ever; drop `OPENCODE_DB` and Cinna writes into, and
    // migrates, the user's own `~/.local/share/opencode/opencode.db`.
    const p = plan(await launcher().plan(CTX))
    expect(p.spec.env.OPENCODE_DB).toBe(join(root, 'opencode-data', 'opencode.db'))
    expect(statSync(join(root, 'opencode-data')).isDirectory()).toBe(true)
    // Every agent of this desktop shares it, as the user's own agents share theirs.
    const other = configInput()
    other.agents[0] = { ...other.agents[0], agentId: 'folder:other', slug: 'other' }
    expect(plan(await launcher(other).plan({ ...CTX, agentId: 'folder:other' })).spec.env.OPENCODE_DB).toBe(p.spec.env.OPENCODE_DB)
  })

  it('respawns a start that died on `database is locked`, up to three spawns, and nothing else', async () => {
    // Mutation: drop `earlyExitRetry` and about one concurrent 2.0.27 start in
    // twenty is lost at open (`opencode.launch.database-first-start`).
    const retry = plan(await launcher().plan(CTX)).spec.earlyExitRetry
    expect(retry?.attempts).toBe(3)
    // The lock itself never reaches stderr; the readiness line is all there is.
    expect(retry?.stderr.test('Error: Standalone server exited before reporting readiness')).toBe(true)
    expect(retry?.stderr.test('error: unknown command "acp"')).toBe(false)
  })

  describe('a missing database', () => {
    const withBootstrap = (bootstrapDatabase: (spec: AcpLaunchPlan['spec'], init: AcpLaunchPlan['init']) => Promise<void>, input = configInput()) =>
      createOpencodeLauncher({
        binary: async () => ({ path: '/usr/local/bin/opencode', version: 'opencode v2.0.27' }),
        configInput: async () => input,
        configRoot: () => root,
        childEnv: async () => ({ PATH: '/usr/bin', HOME: '/Users/x' }),
        bootstrapDatabase
      })

    it('is created by one engine while every concurrent start waits for it', async () => {
      // Mutation: drop the in-flight map (or the await in `plan`) and three
      // engines create the schema together — on 2.0.27 the losers exit with
      // "Standalone server exited before reporting readiness".
      let finish!: () => void
      const bootstrap = vi.fn((_spec: AcpLaunchPlan['spec'], _init: AcpLaunchPlan['init']) => new Promise<void>((resolve) => { finish = resolve }))
      const other = configInput()
      other.agents[0] = { ...other.agents[0], agentId: 'folder:other', slug: 'other' }
      let planned = 0
      const plans = [
        withBootstrap(bootstrap).plan(CTX),
        withBootstrap(bootstrap).plan(CTX),
        withBootstrap(bootstrap, other).plan({ ...CTX, agentId: 'folder:other' })
      ].map((pending) => pending.then((result) => { planned += 1; return result }))
      await vi.waitFor(() => expect(bootstrap).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(planned, 'a plan was handed out before the database existed').toBe(0)
      finish()
      const results = (await Promise.all(plans)).map(plan)
      expect(bootstrap).toHaveBeenCalledTimes(1)
      // The bootstrap runs the turn's own engine and environment, in the
      // database's folder rather than the user's, and declares what a turn does.
      const [spec, init] = bootstrap.mock.calls[0]
      expect(spec.command).toBe('/usr/local/bin/opencode')
      expect(spec.args).toEqual(['acp'])
      expect(spec.env).toEqual(results[0].spec.env)
      expect(spec.cwd).toBe(join(root, 'opencode-data'))
      expect(init).toEqual(results[0].init)
      // …and the same respawn on `database is locked` (see the test below).
      expect(spec.earlyExitRetry).toEqual(results[0].spec.earlyExitRetry)
      // Remembered once done, so an engine that writes no database (a fake) is
      // not started twice per turn.
      plan(await withBootstrap(bootstrap).plan(CTX))
      expect(bootstrap).toHaveBeenCalledTimes(1)
    })

    it('is not created again once the file exists', async () => {
      mkdirSync(join(root, 'opencode-data'), { recursive: true })
      writeFileSync(join(root, 'opencode-data', 'opencode.db'), '')
      const bootstrap = vi.fn(async () => {})
      plan(await withBootstrap(bootstrap).plan(CTX))
      expect(bootstrap).not.toHaveBeenCalled()
    })

    it('is not created by a warm-only plan, which starts nothing', async () => {
      // Mutation: bootstrap regardless of `warmOnly` and a background AI
      // function's warm check on a fresh profile starts an engine.
      const bootstrap = vi.fn(async () => {})
      plan(await withBootstrap(bootstrap).plan({ ...CTX, warmOnly: true }))
      expect(bootstrap).not.toHaveBeenCalled()
      plan(await withBootstrap(bootstrap).plan(CTX))
      expect(bootstrap).toHaveBeenCalledTimes(1)
    })

    it('forgets a failed creation: the plan still stands, and the next start tries again', async () => {
      // Mutation: cache the rejected promise and every later turn skips the
      // bootstrap — or, awaited, refuses for ever over one failed start.
      const bootstrap = vi.fn()
        .mockRejectedValueOnce(new Error('could not start opencode: ENOENT'))
        .mockResolvedValueOnce(undefined)
      const first = await withBootstrap(bootstrap).plan(CTX)
      // Not a refusal: the turn's own spawn reports the launch error as every
      // other launch failure is reported.
      expect(isRefusal(first)).toBe(false)
      expect(bootstrap).toHaveBeenCalledTimes(1)
      plan(await withBootstrap(bootstrap).plan(CTX))
      expect(bootstrap).toHaveBeenCalledTimes(2)
    })
  })

  it('waits for Cinna’s tools before the first prompt: the engine connects session MCP after answering', async () => {
    expect(plan(await launcher().plan(CTX)).awaitMcpTools).toEqual({ settleMs: 300 })
  })

  it('starts a new session when Cinna’s tools change: OpenCode 2 fixes its Code Mode catalog at `session/new`', async () => {
    // Mutation: drop `sessionToolsFixed` and an agent or MCP server attached
    // after a chat's first turn is never callable on OpenCode (live D2).
    expect(plan(await launcher().plan(CTX)).sessionToolsFixed).toBe(true)
  })

  it('emits Code Mode’s permissions for every agent, after the profile’s `*` ask', async () => {
    // Mutation: drop `CINNA_TOOL_PERMISSIONS` from the profile and every Cinna
    // call asks twice — the `execute` and the inner `cinna_<tool>`.
    const p = plan(await launcher().plan(CTX))
    const permission = (Object.values(JSON.parse(readFileSync(p.spec.env.OPENCODE_CONFIG, 'utf8')).agent)[0] as { permission: Record<string, unknown> }).permission
    expect(permission).toMatchObject({ execute: 'allow', question: 'allow', 'cinna_*': 'allow' })
    const order = Object.keys(permission)
    expect(order.indexOf('*')).toBeLessThan(order.indexOf('execute'))
  })

  it('declares no fs and no terminal capability', async () => {
    // Both are removed in ACP's draft v2; a client that never declared them is
    // forward-compatible.
    const p = plan(await launcher().plan(CTX))
    expect(p.init.clientCapabilities?.fs ?? null).toBeNull()
    expect(p.init.clientCapabilities?.terminal ?? null).toBeNull()
  })

  it('keys the spec on what the process was started with, and moves it when the config does', async () => {
    const first = plan(await launcher().plan(CTX))
    const same = plan(await launcher().plan(CTX))
    expect(same.spec.key).toBe(first.spec.key)

    const otherModel = configInput()
    otherModel.agents[0].modelId = 'claude-haiku-4-5-20251001'
    const moved = plan(await launcher(otherModel).plan(CTX))
    expect(moved.spec.key).not.toBe(first.spec.key)
  })

  it('moves the key when the inherited PATH changes, so installing the developer tools drops the shims', async () => {
    const first = plan(await launcher().plan(CTX))
    const shimmed = plan(await createOpencodeLauncher({
      binary: async () => ({ path: '/usr/local/bin/opencode', version: 'opencode v2.0.27' }),
      configInput: async () => configInput(),
      configRoot: () => root,
      childEnv: async () => ({ PATH: '/data/tool-shims:/usr/bin', HOME: '/Users/x' }),
      bootstrapDatabase: noBootstrap
    }).plan(CTX))
    expect(shimmed.spec.env.PATH).toBe('/data/tool-shims:/usr/bin')
    expect(shimmed.spec.key).not.toBe(first.spec.key)
  })

  it('moves the key when a credential is rotated, though the config bytes do not change', async () => {
    const first = plan(await launcher().plan(CTX))
    const rotated = configInput()
    rotated.providers[0].apiKey = 'sk-rotated'
    const moved = plan(await launcher(rotated).plan(CTX))
    expect(moved.spec.key).not.toBe(first.spec.key)
  })

  it('refuses in the engine’s own words when the agent has no usable credential', async () => {
    const noCredential = configInput()
    noCredential.providers = []
    const result = await launcher(noCredential).plan(CTX)
    expect(isRefusal(result) && result.error).toMatch(/credential is not available/)
  })

  it('refuses when the runtime names no model', async () => {
    const noModel = configInput()
    noModel.agents[0].modelId = ''
    const result = await launcher(noModel).plan(CTX)
    expect(isRefusal(result) && result.error).toMatch(/names no model/)
  })

  it('passes an unresolvable binary’s own sentence through', async () => {
    const result = await createOpencodeLauncher({
      binary: async () => {
        throw new Error('The engine path in Settings does not point at a file.')
      },
      configInput: async () => configInput(),
      configRoot: () => root,
      childEnv: async () => ({})
    }).plan(CTX)
    expect(isRefusal(result) && result.error).toBe(
      'The engine path in Settings does not point at a file.'
    )
  })

  it('refuses rather than throwing when the config inputs cannot be read', async () => {
    const result = await createOpencodeLauncher({
      binary: async () => ({ path: '/usr/local/bin/opencode', version: 'opencode v2.0.27' }),
      configInput: async () => {
        throw new Error('the database is locked')
      },
      configRoot: () => root,
      childEnv: async () => ({})
    }).plan(CTX)
    expect(isRefusal(result)).toBe(true)
  })

  it('refuses when the collector has never heard of this agent', async () => {
    const others = configInput()
    others.agents = []
    const result = await launcher(others).plan(CTX)
    expect(isRefusal(result) && result.error).toMatch(/changed while the turn was starting/)
  })
})

describe('the Claude launcher', () => {
  const deps = {
    binary: async () => ({ path: '/opt/homebrew/bin/claude' }),
    binaryKnown: async () => ({ state: 'ready' as const }),
    claudeAuth: async () => ({ state: 'logged_in' }),
    adapterEntry: () => '/app/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js',
    nodeRuntime: () => ({
      command: '/Applications/Cinna.app/Contents/MacOS/Cinna',
      args: ['--require', '/app/preload.cjs'],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }),
    claudeEnv: async () => ({ PATH: '/usr/bin', HOME: '/Users/x' }),
    // The wiring hands each mode its own document: an isolated session's whole
    // assembled prompt, a native one's desktop context alone.
    systemPrompt: (_userId: string, _agentId: string, mode: AcpRuntimeMode) =>
      mode === 'native' ? 'How you are running now: in this folder.' : 'You are the pineapple agent.',
    model: () => 'sonnet',
    approval: () => 'ask' as const,
    folderAgents: () => ({})
  }

  /** The same agent, adopted for its instructions file rather than scaffolded. */
  const BARE_CTX: AcpLaunchContext = {
    userId: 'user-1',
    agentId: AGENT_ID,
    folder: { ...FOLDER, kind: 'bare', runtimeMode: 'native' }
  }

  const claudeOptions = (p: AcpLaunchPlan): Record<string, unknown> =>
    (p.session.meta?.claudeCode as { options: Record<string, unknown> }).options

  it('reads the key a plan would carry without building the session, and keeps it over a model change', async () => {
    const built = vi.fn()
    const binary = vi.fn(deps.binary)
    const launcher = createClaudeLauncher({ ...deps, binary, binaryResolved: deps.binary, model: () => 'opus', tasksSkillPlugin: () => { built(); return null },
      systemPrompt: () => { built(); return '' } })
    const key = await launcher.specKey!(CTX)
    expect(binary).not.toHaveBeenCalled()
    expect(built).not.toHaveBeenCalled()
    expect(key).toBe(plan(await createClaudeLauncher(deps).plan(CTX)).spec.key)
    const out = createClaudeLauncher({ ...deps, binaryResolved: deps.binary, claudeAuth: async () => ({ state: 'logged_out' }) })
    expect(await out.specKey!(CTX)).toBeNull()
  })

  it('asks for the raw SDK frames telemetry reads, beside the session options, on both branches', async () => {
    const filter = [
      { type: 'system', subtype: 'init' },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'system', subtype: 'background_tasks_changed' },
      { type: 'assistant' },
      { type: 'result' }
    ]
    for (const ctx of [CTX, BARE_CTX]) {
      const p = plan(await createClaudeLauncher(deps).plan(ctx))
      const claudeCode = p.session.meta?.claudeCode as { emitRawSDKMessages: unknown; options: Record<string, unknown> }
      expect(claudeCode.emitRawSDKMessages).toEqual(filter)
      expect(claudeCode.options).toMatchObject({ model: 'sonnet' })
      expect(Object.keys(claudeCode).sort()).toEqual(['emitRawSDKMessages', 'options'])
    }
  })

  it('turns the adapter’s prompt suggestions off on both branches', async () => {
    // Adapter 0.101.0 asks for one after every turn — a model request — and shows it only to the AIR UI.
    for (const ctx of [CTX, BARE_CTX]) {
      expect(claudeOptions(plan(await createClaudeLauncher(deps).plan(ctx))).promptSuggestions, ctx.folder.runtimeMode).toBe(false)
    }
  })

  it('reads -32000 Authentication required as a login gone — the local status says nothing of it — and marks it', () => {
    const authLost = vi.fn()
    const launcher = createClaudeLauncher({ ...deps, authLost })
    // Claude Code's answer to a prompt on a revoked or expired saved login (drafts/auth_verify).
    expect(launcher.authError!({ code: -32000, message: 'Authentication required' })).toBe(describeEngineSkip('claude_not_logged_in'))
    expect(authLost).toHaveBeenCalledTimes(1)
    expect(launcher.authError!({ code: -32000, message: 'Rate limit reached' })).toBeNull()
    expect(launcher.authError!(new Error('Authentication required'))).toBeNull()
    expect(authLost).toHaveBeenCalledTimes(1)
    // A marker that throws must not take the sentence with it.
    expect(createClaudeLauncher({ ...deps, authLost: () => { throw new Error('x') } }).authError!({ code: -32000, message: 'Authentication required' }))
      .toBe(describeEngineSkip('claude_not_logged_in'))
  })

  it('reads a refusal on an API token as the key refused, never as a login, and does not mark the login', () => {
    const authLost = vi.fn()
    const launcher = createClaudeLauncher({ ...deps, authLost, apiKeyMode: () => true })
    // The adapter raises the same -32000 for an invalid key ("… run /login").
    expect(launcher.authError!({ code: -32000, message: 'Authentication required' })).toBe(CLAUDE_API_TOKEN_REFUSED)
    expect(authLost).not.toHaveBeenCalled()
    // A mode reader that throws reads as the subscription.
    expect(createClaudeLauncher({ ...deps, authLost, apiKeyMode: () => { throw new Error('x') } })
      .authError!({ code: -32000, message: 'Authentication required' })).toBe(describeEngineSkip('claude_not_logged_in'))
  })

  it('ends every turn with a usage update that carries a cost, so its follow-ups need no quiet spell', () => {
    expect(createClaudeLauncher(deps).endsTurnsWithCostedUsage).toBe(true)
  })

  it('sets no stall watch: the adapter never sends in_progress, so a running no-argument tool looks bare', () => {
    expect(createClaudeLauncher(deps).toolStallMs).toBeUndefined()
  })

  it('runs the adapter through this build’s own Node, with the user’s claude named', async () => {
    const p = plan(await createClaudeLauncher(deps).plan(CTX))
    expect(p.spec.command).toBe('/Applications/Cinna.app/Contents/MacOS/Cinna')
    expect(p.spec.args).toEqual([
      '--require', '/app/preload.cjs',
      '/app/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'
    ])
    expect(p.spec.env.ELECTRON_RUN_AS_NODE).toBe('1')
    // Left unset, the adapter runs a `claude` it ships itself.
    expect(p.spec.env.CLAUDE_CODE_EXECUTABLE).toBe('/opt/homebrew/bin/claude')
  })

  it('declares form elicitation, which is what keeps AskUserQuestion enabled', async () => {
    const p = plan(await createClaudeLauncher(deps).plan(CTX))
    expect(p.init.clientCapabilities?.elicitation).toEqual({ form: {} })
  })

  it('asks for background tasks and native subagent sessions beside elicitation', async () => {
    const p = plan(await createClaudeLauncher(deps).plan(CTX))
    expect(p.init.clientCapabilities).toEqual({
      elicitation: { form: {} },
      _meta: { jetbrains: { air: { version: 1, capabilities: ['asyncTasks', 'nativeSubagentSessions'] } } }
    })
  })

  it('carries a kit folder’s prompt and the isolation pair as SDK options', async () => {
    const p = plan(await createClaudeLauncher(deps).plan(CTX))
    const options = claudeOptions(p)
    expect(options.systemPrompt).toBe('You are the pineapple agent.')
    expect(options.model).toBe('sonnet')
    // `settingSources: []` alone leaves the user's own MCP connectors attached.
    expect(options.settingSources).toEqual([])
    expect(options.strictMcpConfig).toBe(true)
    expect(options.mcpServers).toEqual({})
    // Omitted rather than passed empty, so a folder without subagents hands the
    // adapter what it was handed before the option existed.
    expect('agents' in options).toBe(false)
  })

  it('gives a native folder the runtime a terminal session in it has', async () => {
    // The whole of phase 1, on the wire: the folder's own `CLAUDE.md`, hooks,
    // skills, plugins, `.claude/agents` and `.mcp.json` reach the session
    // because these three settings scopes load and nothing overrides the MCP
    // config. Mutation: put either `strictMcpConfig` or `mcpServers` back and
    // the folder's own MCP servers silently stop attaching.
    const folderAgents = vi.fn(() => ({ reviewer: { description: 'reviews', prompt: 'review' } }))
    const p = plan(await createClaudeLauncher({ ...deps, folderAgents }).plan(BARE_CTX))
    const options = claudeOptions(p)
    expect(options.settingSources).toEqual(['user', 'project', 'local'])
    expect('strictMcpConfig' in options).toBe(false)
    expect('mcpServers' in options).toBe(false)
    // Not shimmed and not even read: settings load the folder's subagents, and
    // passing them as well would hand the adapter every definition twice.
    expect('agents' in options).toBe(false)
    expect(folderAgents).not.toHaveBeenCalled()
    // The preset is the engine's own coding prompt; the desktop appends only
    // what the folder cannot know about this turn.
    expect(options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'How you are running now: in this folder.'
    })
    expect(options.model).toBe('sonnet')
  })

  it('keeps the isolated folder’s session exactly as it was, beside the native branch', async () => {
    const kit = claudeOptions(plan(await createClaudeLauncher(deps).plan(CTX)))
    expect(kit.settingSources).toEqual([])
    expect(kit.strictMcpConfig).toBe(true)
    expect(kit.mcpServers).toEqual({})
    expect(typeof kit.systemPrompt).toBe('string')
  })

  it('re-asserts the agent’s model after the session starts, on both branches, outside the environment', async () => {
    // The adapter `setModel`s the user's own `~/.claude/settings.json` `model`
    // over `options.model`, under any `settingSources` (claude-agent-acp 0.76.0
    // `getAvailableModels`): an agent set to Haiku ran on `claude-opus-5[1m]`.
    // Mutation: drop `model` from the setup and both branches lose it.
    for (const ctx of [CTX, BARE_CTX]) {
      const p = plan(await createClaudeLauncher({ ...deps, model: () => 'haiku' }).plan(ctx))
      expect(p.setup.model).toBe('haiku')
      // Not through `ANTHROPIC_MODEL`: the env is the warm process's key.
      expect(p.spec.env.ANTHROPIC_MODEL).toBeUndefined()
    }
    const sonnet = plan(await createClaudeLauncher(deps).plan(CTX))
    const haiku = plan(await createClaudeLauncher({ ...deps, model: () => 'haiku' }).plan(CTX))
    expect(haiku.spec.key).toBe(sonnet.spec.key)
  })

  it('does not re-assert the desktop’s floor model on a native folder, whose user settings may name one; a sealed session still gets it', async () => {
    const floor = { ...deps, model: () => 'sonnet', modelIsFloor: () => true }
    const native = plan(await createClaudeLauncher(floor).plan(BARE_CTX))
    expect('model' in native.setup).toBe(false)
    // Nor recorded as what the turn ran on: the user's settings decided that.
    expect(native.requestedModel).toBeNull()
    const sealed = plan(await createClaudeLauncher(floor).plan(CTX))
    expect(sealed.setup.model).toBe('sonnet')
    expect(sealed.requestedModel).toBe('sonnet')
    const named = plan(await createClaudeLauncher({ ...deps, model: () => 'haiku', modelIsFloor: () => false }).plan(BARE_CTX))
    expect(named.setup.model).toBe('haiku')
  })

  it('marks the model as the agent’s own only when it declares one', async () => {
    expect(plan(await createClaudeLauncher({ ...deps, model: () => 'opus', modelDeclared: () => true }).plan(CTX)).setup.modelDeclared).toBe(true)
    expect('modelDeclared' in plan(await createClaudeLauncher({ ...deps, model: () => 'haiku', modelDeclared: () => false }).plan(CTX)).setup).toBe(false)
    expect('modelDeclared' in plan(await createClaudeLauncher({ ...deps, model: () => null, modelDeclared: () => true }).plan(CTX)).setup).toBe(false)
  })

  it('sets a declared effort through the session’s optional effort option, after the model, and only beside one', async () => {
    // Mutation: drop the effort configOption and an agent set to high effort runs on the CLI's default.
    const p = plan(await createClaudeLauncher({ ...deps, model: () => 'opus', effort: () => 'high' }).plan(CTX))
    expect(p.setup.model).toBe('opus')
    expect(p.setup.configOptions).toEqual([{ configId: 'effort', value: 'high', optional: true }])
    // None declared beside a model: the session's `default`, as a reset, so a warm session
    // pinned to an effort since cleared does not keep it (the key does not name the effort).
    // Mutation: drop the reset and `none` carries no effort option at all.
    const none = plan(await createClaudeLauncher({ ...deps, model: () => 'opus', effort: () => null }).plan(CTX))
    expect(none.setup.configOptions).toEqual([{ configId: 'effort', value: 'default', optional: true, reset: true }])
    expect(none.spec.key).toBe(p.spec.key)
    const noModel = plan(await createClaudeLauncher({ ...deps, model: () => null, effort: () => 'high' }).plan(CTX))
    expect(noModel.setup.configOptions).toBeUndefined()
  })

  it('leaves the session’s model alone when the desktop chose none', async () => {
    for (const ctx of [CTX, BARE_CTX]) {
      const p = plan(await createClaudeLauncher({ ...deps, model: () => null }).plan(ctx))
      expect('model' in p.setup).toBe(false)
      expect('model' in claudeOptions(p)).toBe(false)
    }
  })

  it('sets the session mode on a native folder too, where the folder’s own defaultMode would otherwise win', async () => {
    // `_meta.claudeCode.options.permissionMode` was watched being ignored — a
    // session sent `default` came up in the project's `acceptEdits` — so
    // `session/set_mode` is the only thing that enforces the desktop's choice,
    // and a bare folder is exactly where the folder's `settings.local.json`
    // now loads. Mutation: drop `setup` for the native branch and a bare
    // folder runs in whatever mode its own settings file names.
    expect(plan(await createClaudeLauncher(deps).plan(BARE_CTX)).setup.modeId).toBe('default')
    const auto = plan(
      await createClaudeLauncher({ ...deps, approval: () => 'auto' as const }).plan(BARE_CTX)
    )
    expect(auto.setup.modeId).toBe('auto')
  })

  it('still plans a native turn when the prompt cannot be read, on the preset alone', async () => {
    const p = plan(
      await createClaudeLauncher({
        ...deps,
        systemPrompt: () => {
          throw new Error('the folder moved')
        }
      }).plan(BARE_CTX)
    )
    expect(claudeOptions(p).systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  it('loads the desktop’s cinna-tasks plugin on both branches, and nothing when there is none', async () => {
    // A desktop-owned local plugin is not a user or project setting, so
    // `settingSources: []` does not hide it (claude.session.options-plugins).
    // Mutation: pass it on one branch only and the other loses the skill.
    const withPlugin = { ...deps, tasksSkillPlugin: () => '/data/cinna-plugins/cinna-tasks' }
    for (const ctx of [CTX, BARE_CTX]) {
      const options = claudeOptions(plan(await createClaudeLauncher(withPlugin).plan(ctx)))
      expect(options.plugins).toEqual([{ type: 'local', path: '/data/cinna-plugins/cinna-tasks' }])
      // Default argv delivery, the one the contract checks; no `pluginDelivery`.
      expect('pluginDelivery' in options).toBe(false)
    }
    for (const ctx of [CTX, BARE_CTX]) {
      expect('plugins' in claudeOptions(plan(await createClaudeLauncher(deps).plan(ctx)))).toBe(false)
      const none = { ...deps, tasksSkillPlugin: () => null }
      expect('plugins' in claudeOptions(plan(await createClaudeLauncher(none).plan(ctx)))).toBe(false)
      const broken = { ...deps, tasksSkillPlugin: () => { throw new Error('disk full') } }
      expect('plugins' in claudeOptions(plan(await createClaudeLauncher(broken).plan(ctx)))).toBe(false)
    }
  })

  it('loads the cinna-artifacts plugin after cinna-tasks only when it is delivered', async () => {
    // Mutation: drop the dep from the plugin list and an agent offered artifacts_publish never gets the skill.
    const both = { ...deps, tasksSkillPlugin: () => '/data/cinna-plugins/cinna-tasks', artifactsSkillPlugin: () => '/data/cinna-plugins/cinna-artifacts' }
    for (const ctx of [CTX, BARE_CTX]) {
      expect(claudeOptions(plan(await createClaudeLauncher(both).plan(ctx))).plugins).toEqual([
        { type: 'local', path: '/data/cinna-plugins/cinna-tasks' },
        { type: 'local', path: '/data/cinna-plugins/cinna-artifacts' }
      ])
    }
    const closed = { ...both, artifactsSkillPlugin: () => null }
    expect(claudeOptions(plan(await createClaudeLauncher(closed).plan(CTX))).plugins).toEqual([{ type: 'local', path: '/data/cinna-plugins/cinna-tasks' }])
  })

  it('loads the cinna-dashboards plugin after cinna-artifacts for the session the dep answers for', async () => {
    // Mutation: drop the dep from the plugin list and a kit agent never gets the skill.
    const asked: [string, string][] = []
    const all = {
      ...deps,
      tasksSkillPlugin: () => '/data/cinna-plugins/cinna-tasks',
      artifactsSkillPlugin: () => '/data/cinna-plugins/cinna-artifacts',
      dashboardsSkillPlugin: (userId: string, agentId: string) => {
        asked.push([userId, agentId])
        return '/data/cinna-plugins/cinna-dashboards'
      }
    }
    expect(claudeOptions(plan(await createClaudeLauncher(all).plan(CTX))).plugins).toEqual([
      { type: 'local', path: '/data/cinna-plugins/cinna-tasks' },
      { type: 'local', path: '/data/cinna-plugins/cinna-artifacts' },
      { type: 'local', path: '/data/cinna-plugins/cinna-dashboards' }
    ])
    expect(asked).toEqual([[CTX.userId, CTX.agentId]])
    const notKit = { ...all, dashboardsSkillPlugin: () => null }
    expect(claudeOptions(plan(await createClaudeLauncher(notKit).plan(CTX))).plugins).toEqual([
      { type: 'local', path: '/data/cinna-plugins/cinna-tasks' },
      { type: 'local', path: '/data/cinna-plugins/cinna-artifacts' }
    ])
    const broken = { ...all, dashboardsSkillPlugin: () => { throw new Error('disk full') } }
    expect(claudeOptions(plan(await createClaudeLauncher(broken).plan(CTX))).plugins).toHaveLength(2)
  })

  it('allows a kit agent’s reads of the dashboard design pack with one scoped Read rule, on both branches', async () => {
    // Mutation: drop `readRules` from either branch's options and that
    // agent's first read of DESIGN.md is an ask outside its folder.
    const asked: [string, string][] = []
    const withPack = {
      ...deps,
      dashboardsDesignDir: (userId: string, agentId: string) => {
        asked.push([userId, agentId])
        return '/Applications/Cinna Desktop.app/Contents/Resources/dashboard-design'
      }
    }
    for (const ctx of [CTX, BARE_CTX]) {
      const options = claudeOptions(plan(await createClaudeLauncher(withPack).plan(ctx)))
      expect(options.allowedTools).toEqual(['Read(//Applications/Cinna Desktop.app/Contents/Resources/dashboard-design/**)'])
      expect(options).not.toHaveProperty('additionalDirectories')
    }
    expect(asked).toEqual([[CTX.userId, CTX.agentId], [BARE_CTX.userId, BARE_CTX.agentId]])
    // Not a kit agent's session, or a dep that throws: no rule at all.
    expect(claudeOptions(plan(await createClaudeLauncher({ ...withPack, dashboardsDesignDir: () => null }).plan(CTX)))).not.toHaveProperty('allowedTools')
    expect(claudeOptions(plan(await createClaudeLauncher({ ...withPack, dashboardsDesignDir: () => { throw new Error('gone') } }).plan(CTX)))).not.toHaveProperty('allowedTools')
  })

  it('writes the pack rule as Claude Code matches an absolute path, on Windows too', () => {
    expect(claudeDesignPackReadRule('/opt/cinna/resources/dashboard-design/')).toBe('Read(//opt/cinna/resources/dashboard-design/**)')
    expect(claudeDesignPackReadRule('C:\\Program Files\\Cinna\\resources\\dashboard-design')).toBe('Read(//c/Program Files/Cinna/resources/dashboard-design/**)')
  })

  it('loads a kit agent’s own skills plugin beside cinna-tasks, on the isolated branch only', async () => {
    const asked: [string, string][] = []
    const withBoth = {
      ...deps,
      tasksSkillPlugin: () => '/data/cinna-plugins/cinna-tasks',
      agentSkillsPlugin: (userId: string, agentId: string) => {
        asked.push([userId, agentId])
        return '/data/cinna-plugins/agents/0123'
      }
    }
    expect(claudeOptions(plan(await createClaudeLauncher(withBoth).plan(CTX))).plugins).toEqual([
      { type: 'local', path: '/data/cinna-plugins/cinna-tasks' },
      { type: 'local', path: '/data/cinna-plugins/agents/0123' }
    ])
    expect(asked).toEqual([['user-1', AGENT_ID]])
    // A native folder loads its own skills from its settings: not even asked.
    expect(claudeOptions(plan(await createClaudeLauncher(withBoth).plan(BARE_CTX))).plugins).toEqual([
      { type: 'local', path: '/data/cinna-plugins/cinna-tasks' }
    ])
    expect(asked).toHaveLength(1)
    // Alone, and a dep that fails is a session without the agent's skills, not a refused turn.
    const alone = { ...deps, agentSkillsPlugin: () => '/data/cinna-plugins/agents/0123' }
    expect(claudeOptions(plan(await createClaudeLauncher(alone).plan(CTX))).plugins).toEqual([
      { type: 'local', path: '/data/cinna-plugins/agents/0123' }
    ])
    const broken = { ...deps, agentSkillsPlugin: () => { throw new Error('disk full') } }
    expect('plugins' in claudeOptions(plan(await createClaudeLauncher(broken).plan(CTX)))).toBe(false)
  })

  it('offers the folder’s own subagents when it has some', async () => {
    const p = plan(
      await createClaudeLauncher({
        ...deps,
        folderAgents: () => ({ reviewer: { description: 'reviews', prompt: 'review' } })
      }).plan(CTX)
    )
    const options = (p.session.meta?.claudeCode as { options: Record<string, unknown> }).options
    expect(options.agents).toEqual({ reviewer: { description: 'reviews', prompt: 'review' } })
  })

  it('sets the session mode from the desktop’s approval choice, and only ever to two values', async () => {
    const ask = plan(await createClaudeLauncher(deps).plan(CTX))
    expect(ask.setup.modeId).toBe('default')
    const auto = plan(
      await createClaudeLauncher({ ...deps, approval: () => 'auto' as const }).plan(CTX)
    )
    expect(auto.setup.modeId).toBe('auto')
    expect(await createClaudeLauncher(deps).plan(CTX)).toMatchObject({ asksConnectorTools: true })
    expect(await createClaudeLauncher({ ...deps, approval: () => 'auto' as const }).plan(CTX)).not.toHaveProperty('asksConnectorTools')
  })

  it('refuses with the resolver’s own sentence when the pinned Claude Code could not be had', async () => {
    const result = await createClaudeLauncher({
      ...deps,
      binary: async () => ({ error: 'Claude path will not run — fix it in Local Development.' })
    }).plan(CTX)
    expect(isRefusal(result) && result.error).toMatch(/^Claude path will not run — fix it in Local Development\.$/)
  })

  it('is ready while the CLI is merely on its way, and not installed only after a failed install', async () => {
    const ready = (known: { state: 'pending' } | { state: 'failed'; error: string }) =>
      createClaudeLauncher({ ...deps, binaryKnown: async () => known }).readiness!()
    // A readiness that refused `pending` would block the send that fetches it.
    expect(await ready({ state: 'pending' })).toEqual({ state: 'ok', reason: null })
    expect(await ready({ state: 'failed', error: 'offline' })).toEqual({
      state: 'not_installed', reason: CLAUDE_NOT_INSTALLED, detail: 'offline'
    })
  })

  it('asks the login of the binary it resolved, not before it', async () => {
    const order: string[] = []
    await createClaudeLauncher({
      ...deps,
      binary: async () => { order.push('binary'); return { path: '/opt/homebrew/bin/claude' } },
      claudeAuth: async () => { order.push('auth'); return { state: 'logged_in' } }
    }).plan(CTX)
    expect(order).toEqual(['binary', 'auth'])
  })

  it('refuses a definite logged-out install', async () => {
    const result = await createClaudeLauncher({
      ...deps,
      claudeAuth: async () => ({ state: 'logged_out' })
    }).plan(CTX)
    expect(isRefusal(result) && result.error).toMatch(/not logged in/)
  })

  it('names the in-app login that fixes a logged-out readiness, and no terminal command', async () => {
    const readiness = await createClaudeLauncher({
      ...deps,
      claudeAuth: async () => ({ state: 'logged_out' })
    }).readiness!()
    expect(readiness).toMatchObject({ state: 'not_logged_in', login: 'claude' })
    expect(readiness.reason).toMatch(/Log in/)
    expect(readiness.reason).not.toMatch(/terminal/)
  })

  it('runs on an install whose login could not be determined', async () => {
    // A probe that could not answer is not evidence of a logged-out install,
    // and refusing a working engine on our own uncertainty is worse than not
    // checking. The turn's own error still catches a real refusal.
    const result = await createClaudeLauncher({
      ...deps,
      claudeAuth: async () => ({ state: 'unknown' })
    }).plan(CTX)
    expect(isRefusal(result)).toBe(false)
  })

  it('refuses in words when the adapter is missing from the installation', async () => {
    const result = await createClaudeLauncher({
      ...deps,
      adapterEntry: () => {
        throw new Error('not found')
      }
    }).plan(CTX)
    expect(isRefusal(result) && result.error).toMatch(/adapter is missing/)
  })

  it('still plans a turn when an input store throws', async () => {
    // A folder that moved, or a manifest half-written by an assistant. An agent
    // with no assembled prompt still answers; one whose approval could not be
    // read is asked about, which is the safe direction.
    const p = plan(
      await createClaudeLauncher({
        ...deps,
        systemPrompt: () => {
          throw new Error('the folder moved')
        },
        approval: () => {
          throw new Error('unreadable state')
        }
      }).plan(CTX)
    )
    const options = (p.session.meta?.claudeCode as { options: Record<string, unknown> }).options
    expect('systemPrompt' in options).toBe(false)
    expect(p.setup.modeId).toBe('default')
  })

  it('keys the spec on the adapter and the binary it drives', async () => {
    const first = plan(await createClaudeLauncher(deps).plan(CTX))
    const same = plan(await createClaudeLauncher(deps).plan(CTX))
    expect(same.spec.key).toBe(first.spec.key)
    const otherBinary = plan(
      await createClaudeLauncher({ ...deps, binary: async () => ({ path: '/usr/bin/claude' }) }).plan(CTX)
    )
    expect(otherBinary.spec.key).not.toBe(first.spec.key)
  })

  /**
   * API mode (Settings → Local Agents, Claude Agent signs in with API Token):
   * the picked credential reaches the child through `claudeEnv`, no `claude`
   * login is asked, and no credential is a refusal — never the subscription.
   */
  describe('API mode', () => {
    const apiAuth = { mode: 'api_key' as const, fingerprint: 'api_key:abc', credential: { apiKey: 'sk-ant-picked', baseUrl: null } }
    const withKey = {
      ...deps,
      claudeEnv: async (apiKey?: { apiKey: string; baseUrl: string | null } | null) =>
        ({ PATH: '/usr/bin', HOME: '/Users/x', ...(apiKey ? { ANTHROPIC_API_KEY: apiKey.apiKey } : {}) }),
      launchAuth: () => apiAuth
    }

    it('hands the picked credential to claudeEnv, expects an API-key login and carries the fingerprint', async () => {
      const claudeEnv = vi.fn(withKey.claudeEnv)
      const p = plan(await createClaudeLauncher({ ...withKey, claudeEnv }).plan(CTX))
      expect(claudeEnv).toHaveBeenCalledWith({ apiKey: 'sk-ant-picked', baseUrl: null })
      expect(p.spec.env.ANTHROPIC_API_KEY).toBe('sk-ant-picked')
      expect(p.spec.authFingerprint).toBe('api_key:abc')
      expect(p.expectedAuth).toBe('api_key')
    })

    it('needs no claude login: a logged-out install still runs, and readiness never asks to log in', async () => {
      const claudeAuth = vi.fn(async () => ({ state: 'logged_out' }))
      const launcher = createClaudeLauncher({ ...withKey, claudeAuth })
      expect(isRefusal(await launcher.plan(CTX))).toBe(false)
      expect(await launcher.readiness!()).toEqual({ state: 'ok', reason: null })
      expect(claudeAuth).not.toHaveBeenCalled()
    })

    it('refuses with the resolver’s sentence when there is no credential, and never falls back to the subscription', async () => {
      const claudeEnv = vi.fn(withKey.claudeEnv)
      const result = await createClaudeLauncher({
        ...withKey,
        claudeEnv,
        launchAuth: () => ({ mode: 'api_key' as const, fingerprint: 'api_key:none', error: 'No Anthropic credential — Settings → Local Agents.' })
      }).plan(CTX)
      expect(isRefusal(result) && result.error).toBe('No Anthropic credential — Settings → Local Agents.')
      expect(claudeEnv).not.toHaveBeenCalled()
    })

    it('a resolver that throws refuses rather than running on the subscription', async () => {
      const result = await createClaudeLauncher({ ...withKey, launchAuth: () => { throw new Error('boom') } }).plan(CTX)
      expect(isRefusal(result) && result.error).toMatch(/Settings → Local Agents/)
    })

    it('the subscription passes no key, expects an account login, and keys apart from API mode', async () => {
      const claudeEnv = vi.fn(withKey.claudeEnv)
      const sub = plan(await createClaudeLauncher({ ...withKey, claudeEnv, launchAuth: () => ({ mode: 'subscription' as const, fingerprint: 'subscription' }) }).plan(CTX))
      expect(claudeEnv).toHaveBeenCalledWith(null)
      expect(sub.spec.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(sub.expectedAuth).toBe('account')
      expect(sub.spec.authFingerprint).toBe('subscription')
      const api = plan(await createClaudeLauncher(withKey).plan(CTX))
      expect(api.spec.key).not.toBe(sub.spec.key)
    })
  })
})

describe('a custom ACP agent', () => {
  it('sets no stall watch: nothing is known about how its engine reports a running call', () => {
    expect(createCustomLauncher({ childEnv: async () => ({}), defaultLocalCwd: () => '/tmp' }).toolStallMs).toBeUndefined()
  })
})
