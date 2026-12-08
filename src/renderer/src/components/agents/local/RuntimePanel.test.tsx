import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { AgentActiveSession } from '../../../../../shared/agentSessions'
import type { LocalAgentDto, LocalAgentResolvedRuntime } from '../../../../../shared/localAgents'
import { effectiveEngine, type AgentEngine, type RunsOnChoice } from '../../../../../shared/engine'
import type { WorkComplexity } from '../../../../../shared/modelFamilies'

/**
 * The "Runs with" pickers, where the credential and the model have to agree.
 *
 * A model id only means something to the credential that lists it: the engine
 * builds `<credential>/<model>` verbatim, so an OpenAI credential paired with
 * `claude-sonnet-4-5` is a config that saves cleanly here and fails on the
 * agent's first turn. Both assertions below are about that pairing —
 *
 * 1. switching the credential drops a model the registry says belonged to the
 *    old one (and keeps a hand-written id the registry has never listed), and
 * 2. the `Default (…)` label names the model *this* credential would run,
 *    which is the default chat mode's only while the credential is too.
 */

const PROVIDERS = [
  {
    id: 'p-anthropic',
    type: 'anthropic',
    name: 'Anthropic',
    hasApiKey: true,
    enabled: true,
    unsupported: false,
    defaultModelId: null as string | null
  },
  {
    id: 'p-anthropic-2',
    type: 'anthropic',
    name: 'My Anthropic',
    hasApiKey: true,
    enabled: true,
    unsupported: false,
    defaultModelId: null as string | null
  },
  {
    id: 'p-openai',
    type: 'openai',
    name: 'OpenAI',
    hasApiKey: true,
    enabled: true,
    unsupported: false,
    defaultModelId: null as string | null
  }
]

const MODELS = [
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', providerId: 'p-anthropic' },
  { id: 'gpt-5', name: 'GPT-5', providerId: 'p-openai' }
]

/**
 * Calls back like a real mutation would: the panel moves the view and stores the
 * picker preference in `onSuccess`, so that a refused write cannot leave the
 * checkbox, the visible picker and the file disagreeing. A fake that never calls
 * back would make every one of those assertions vacuous.
 */
let writeFails = false
const resolveConflict = vi.fn()
const save = vi.fn(
  (_vars: unknown, options?: { onSuccess?: () => void; onError?: (e: Error) => void }) =>
    void (writeFails
      ? options?.onError?.(new Error('Could not write cinna-agent.json.'))
      : options?.onSuccess?.())
)
const setSetting = vi.fn()
/** The secrets line's "Add them in credentials/.env" — opens the file itself. */
const openCredentials = vi.fn()
let advanced = false
let settingsLoaded = true
/** Saved runtime paths (`localAgentsClaudePath`, `localAgentsCodexPath`). */
let runtimePaths: Record<string, string> = {}
let providers = PROVIDERS
let models: typeof MODELS | undefined = MODELS
let modelsFailed = false
let defaultMode: { providerId: string | null; modelId: string | null } | null = {
  providerId: 'p-anthropic',
  modelId: 'claude-sonnet-4-5'
}

/** The bare agent's writer: same choice, no stamp, its own channel. */
const saveBare = vi.fn(
  (_vars: unknown, options?: { onSuccess?: () => void; onError?: (e: Error) => void }) =>
    void (writeFails
      ? options?.onError?.(new Error('Could not save this agent’s local state.'))
      : options?.onSuccess?.())
)
/** Credentials Lock round 3: a locked agent's secrets link opens Edit credentials instead of the file. */
let credentialsLocked = false
let credentialsLockPending = false
const editCredentials = vi.fn()
vi.mock('./useEditCredentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useEditCredentials')>()),
  useEditCredentials: () => ({ locked: credentialsLocked, pending: credentialsLockPending, edit: editCredentials, backstop: vi.fn() })
}))
vi.mock('../../../hooks/useLocalAgents', () => ({
  useOpenAgentCredentials: () => ({ mutate: openCredentials }),
  useSetLocalAgentRuntime: () => ({ mutate: save, isPending: false }),
  useSetBareAgentRuntime: () => ({ mutate: saveBare, isPending: false }),
  useResolveRuntimeConflict: () => ({ mutate: resolveConflict, isPending: false })
}))
/** Main's running sessions, for whether a conflict's answer must wait for a turn. */
let activeSessions: AgentActiveSession[] = []
vi.mock('../../../hooks/useAgentSessions', () => ({ useAgentActiveSessions: () => ({ data: activeSessions, dataUpdatedAt: Infinity, refetch: async () => undefined }) }))
vi.mock('../../../hooks/useChatModes', () => ({ useDefaultChatMode: () => ({ data: defaultMode }) }))
vi.mock('../../../hooks/useModels', () => ({
  useModels: () => ({ data: models, isError: modelsFailed })
}))
vi.mock('../../../hooks/useProviders', () => ({ useProviders: () => ({ data: providers }) }))
/** Main's account answer for the summary badge; `asked` records whether the panel asked for it. */
const accountAnswer = vi.hoisted(() => ({ data: undefined as unknown, isError: false, asked: [] as (string | null)[], setup: undefined as unknown }))
vi.mock('../../../hooks/useServiceCredentials', () => ({
  useAgentCredentialAccounts: (folder: { id: string } | null) => {
    accountAnswer.asked.push(folder?.id ?? null)
    return folder ? { data: accountAnswer.data, isError: accountAnswer.isError } : { data: undefined, isError: false }
  },
  /** Main's per-slot setup answer, which names the account a held secret comes from. */
  useCredentialSetup: (_id: string, enabled: boolean) => ({ data: enabled ? accountAnswer.setup : undefined })
}))
/** The account line's action: the shared profile switch, refused here so its failure can be seen. */
const switchLogin = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ success: false, error: 'The profile could not be opened here.' })))
vi.mock('../../../hooks/useAuth', () => ({
  useUsers: () => ({ data: [{ id: 'u-a', hasPassword: false }] }),
  useLogin: () => ({ mutateAsync: switchLogin, isPending: false }),
  useCinnaReauth: () => ({ mutate: vi.fn(), isPending: false, error: null, data: undefined })
}))
/**
 * Detection decides whether the Claude Agent option is offered at all, so it is
 * a fixture rather than a constant: an absent `claude` must mean an absent
 * option, never one that fails after the click.
 */
let claudeInstalled = true
/** `undefined` is a third state: detection has not answered yet. */
let codexInstalled = false
let codexAuth: { state: 'logged_in' | 'logged_out' | 'unknown' } = { state: 'logged_in' }
let antigravityAuth: { state: 'logged_in' | 'logged_out' | 'unknown' } = { state: 'logged_in' }
let toolsLoaded = true
/**
 * What `claude auth status` said, or `undefined` for the query still in flight.
 *
 * **Undefined by default, and that is the honest default**: detection and the
 * login are two queries, the second is a spawned process, and the panel has to
 * be right in the window where only the first has answered. Every test that
 * does not set this is therefore exercising that window.
 */
let claudeAuth:
  | { state: string; authMethod: string | null; subscriptionType: string | null; email: string | null }
  | undefined
/** The in-app login's control, as `useEngineLogin` hands it to the panel. */
const loginStart = vi.fn()
const loginCancel = vi.fn()
const loginEngines: (string | null)[] = []
const loginReset = vi.fn()
let loginPending = false
let loginPhase: 'preparing' | 'waiting' | null = null
let loginFailure: { outcome: string; command: string | null; reason?: string } | null = null
vi.mock('../../../hooks/useLocalTools', () => ({
  useEngineLogin: (engine: string | null) => {
    loginEngines.push(engine)
    return {
      start: loginStart,
      cancel: loginCancel,
      pending: loginPending,
      phase: loginPending ? (loginPhase ?? 'preparing') : null,
      failure: loginFailure,
      reset: loginReset
    }
  },
  useLocalTools: () => ({
    data: !toolsLoaded
      ? undefined
      : codexInstalled
        ? [{ id: 'codex', kind: 'cli-assistant', label: 'Codex', available: true, path: '/usr/local/bin/codex', version: '0.153.4', source: 'path' }]
        : claudeInstalled
        ? [{ id: 'claude', kind: 'cli-assistant', label: 'Claude Code', available: true, path: '/usr/local/bin/claude', version: '2.1.266', source: 'path' }]
        : []
  }),
  useClaudeAuth: () => ({ data: claudeAuth }),
  useCodexAuth: () => ({ data: codexAuth }),
  useAntigravityAuth: () => ({ data: antigravityAuth })
}))
/** Main's runtime setup, as the panel asks for it when Runs on picks an engine. */
const runtimeSetup = vi.hoisted(() => vi.fn())
/** How main's last setup of each engine ended, as the hook reports it. */
const setupResults = vi.hoisted(() => ({}) as Record<string, unknown>)
vi.mock('../../../hooks/useRuntimeSetup', () => ({
  useRuntimeSetup: () => ({ setup: runtimeSetup, cancel: vi.fn(), phase: () => null, result: (engine: string) => setupResults[engine] ?? null })
}))
vi.mock('../../../hooks/useAppSettings', () => ({
  useAppSettings: () => ({
    data: settingsLoaded ? { localAgentsModelAdvanced: advanced, ...runtimePaths } : undefined
  }),
  useSetAppSetting: () => ({ mutate: setSetting })
}))
/**
 * The engine's *binary* — all the panel knows about the engine since phase 3
 * of the agent runtime plan. There is no shared server to be running and no
 * shared config to have skipped this agent; a launcher refuses one agent at the
 * top of its own turn, and the panel's own credential and model rungs say the
 * things the skip list used to echo.
 */
let binary: { state: string; version?: string | null; path?: string; error?: string } = {
  state: 'ready',
  version: '1.0.0',
  path: '/usr/local/bin/opencode'
}
/**
 * This machine's Default Runtime, as main resolves it.
 *
 * A fixture with three settings, because the panel has three behaviours: the
 * AI-credentials default (what every build before the setting did), the Claude
 * Agent default — where an agent that declares *nothing* is a Claude agent —
 * and `undefined`, the window before main has answered, in which the panel may
 * claim neither.
 */
let defaultRuntime: { engine: string } | undefined = { engine: 'opencode' }
/** The managed Codex CLI's state — what decides whether Codex can run, not PATH detection. */
let codexBinary: Record<string, unknown> | undefined = { state: 'unresolved' }
/** Ready by default: the pinned CLI is what every Claude case here runs on; PATH detection no longer decides it. */
let claudeBinary: Record<string, unknown> | undefined = { state: 'ready', path: '/data/runtimes/claude-2.1.318/claude', source: 'managed', version: '2.1.318 (Claude Code)' }
let antigravityBinary: Record<string, unknown> | undefined = { state: 'unresolved' }
vi.mock('../../../hooks/useEngine', () => ({
  useEngineBinary: () => ({ data: binary }),
  useCodexBinary: () => ({ data: codexBinary }),
  useClaudeBinary: () => ({ data: claudeBinary }),
  useAntigravityBinary: () => ({ data: antigravityBinary }),
  useDefaultRuntime: () => ({ data: defaultRuntime })
}))

/**
 * The CLI runtime's own model list, as main last recorded it, per engine;
 * `undefined` is the query in flight. Refresh requests are recorded with the
 * engine and whether the panel wanted one.
 */
let cliCatalogs: Record<string, unknown> = {}
let cliRefreshing = false
let cliRefreshResult: { error: string | null } | undefined
const refreshWanted: [string | null | undefined, boolean][] = []
const refreshRetry = vi.fn()
vi.mock('../../../hooks/useRuntimeModelCatalog', () => ({
  useRuntimeModelCatalog: (engine: string | null | undefined) => ({ data: engine ? cliCatalogs[engine] : undefined }),
  useRuntimeModelCatalogRefresh: (engine: string | null | undefined, wanted: boolean) => {
    refreshWanted.push([engine, wanted])
    return { isFetching: wanted && cliRefreshing, data: wanted ? cliRefreshResult : undefined, retry: refreshRetry }
  }
}))
const UNAVAILABLE = (engine: string): unknown => ({ engine, models: [], source: 'unavailable', updatedAt: null })
const CLAUDE_CATALOG = {
  engine: 'claude', source: 'session', updatedAt: Date.now(), defaultModelId: 'default',
  models: [
    { id: 'default', name: 'Default (recommended)' }, { id: 'opus', name: 'Opus 5.5' }, { id: 'fable', name: 'Fable 5' },
    { id: 'sonnet', name: 'Sonnet 5' }, { id: 'haiku', name: 'Haiku 4.5' }, { id: 'claude-opus-4-6', name: 'Opus 4.6' }
  ],
  effortsByModel: {
    default: [{ id: 'default', name: 'Default' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
    opus: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
    'claude-opus-4-6': [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    sonnet: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    haiku: []
  }
}
const CODEX_CATALOG = {
  engine: 'codex', source: 'session', updatedAt: Date.now(), defaultModelId: 'gpt-6-luna',
  models: [{ id: 'gpt-6-luna', name: 'GPT-6-Luna' }, { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra' }],
  effortsByModel: {
    'gpt-6-luna': [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'Extra high' }],
    'gpt-5.6-terra': [{ id: 'low', name: 'Low' }, { id: 'ultra', name: 'Ultra' }]
  }
}
const AGY_CATALOG = {
  engine: 'antigravity', source: 'session', updatedAt: Date.now(),
  models: [
    { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' }
  ]
}

const { RuntimePanel } = await import('./RuntimePanel')
const { useChatStore } = await import('../../../stores/chat.store')
const { useUIStore } = await import('../../../stores/ui.store')

/**
 * `resolvedRuntime` as main would answer it for a fixture with **no stored
 * choice** — the file decides, against this test's machine default. Main's own
 * resolver (`runsOn.ts`) is unit-tested beside it; a test here that needs a
 * stored choice or a conflict passes `resolved` itself.
 */
function resolvedFor(runtime: Record<string, string> | null, bare = false, unrecorded = false): LocalAgentResolvedRuntime {
  const machine = (defaultRuntime?.engine ?? 'opencode') as AgentEngine
  const engine = effectiveEngine(runtime, machine)
  const side = { engine, credentialName: null, modelId: null }
  return {
    engine,
    credentialId: null,
    source: runtime && (runtime.engine || runtime.credential || runtime.model) ? (bare ? 'choice' : 'file') : 'default',
    choice: null,
    // Only where a test asks for it: the suites written before conflicts
    // existed are about the line a healthy agent shows.
    conflict: unrecorded && !bare && engine !== machine ? { kind: 'unrecorded', file: side, app: { ...side, engine: machine } } : null
  }
}

/**
 * A kit agent. `runtime` is the file's block and, with no stored choice, also
 * the effective one; `options.effective` / `options.resolved` stand in for
 * what main resolves when a choice is stored. The getter reads the machine
 * default at render time, after the test has set it.
 */
function agent(
  runtime: Record<string, string> | null,
  options: { effective?: Record<string, string> | null; resolved?: LocalAgentResolvedRuntime; runsOn?: RunsOnChoice; unrecorded?: boolean } = {}
): LocalAgentDto {
  return {
    id: 'folder:a',
    kind: 'kit',
    readiness: 'ok',
    credentials: [],
    stamps: { 'cinna-agent.json': { size: 1, mtimeMs: 1 } },
    manifest: { runtime },
    runtime: options.effective !== undefined ? options.effective : runtime,
    get resolvedRuntime(): LocalAgentResolvedRuntime {
      return options.resolved ?? resolvedFor(options.effective !== undefined ? options.effective : runtime, false, options.unrecorded === true)
    }
  } as unknown as LocalAgentDto
}

/**
 * A bare agent: no manifest, so no stamp — the panel must still be editable,
 * which is the whole point of it having controls at all.
 */
function bareAgent(runtime: Record<string, string> | null): LocalAgentDto {
  return {
    id: 'folder:external:r1:support',
    kind: 'bare',
    readiness: 'ok',
    credentials: [],
    stamps: {},
    runtime,
    get resolvedRuntime(): LocalAgentResolvedRuntime {
      return resolvedFor(runtime, true)
    }
  } as unknown as LocalAgentDto
}

beforeEach(() => {
  cliCatalogs = { claude: UNAVAILABLE('claude'), codex: UNAVAILABLE('codex'), antigravity: UNAVAILABLE('antigravity') }
  cliRefreshing = false
  cliRefreshResult = undefined
  refreshWanted.length = 0
  refreshRetry.mockClear()
  defaultRuntime = { engine: 'opencode' }
  codexBinary = { state: 'unresolved' }
  claudeBinary = { state: 'ready', path: '/data/runtimes/claude-2.1.318/claude', source: 'managed', version: '2.1.318 (Claude Code)' }
  codexInstalled = false
  codexAuth = { state: 'logged_in' }
  antigravityBinary = { state: 'unresolved' }
  antigravityAuth = { state: 'logged_in' }
  claudeInstalled = true
  toolsLoaded = true
  claudeAuth = undefined
  loginStart.mockClear()
  loginCancel.mockClear()
  loginEngines.length = 0
  loginPending = false
  loginPhase = null
  loginFailure = null
  save.mockClear()
  resolveConflict.mockReset()
  activeSessions = []
  saveBare.mockClear()
  setSetting.mockClear()
  openCredentials.mockReset()
  advanced = false
  settingsLoaded = true
  runtimePaths = {}
  writeFails = false
  binary = { state: 'ready', version: '1.0.0', path: '/usr/local/bin/opencode' }
  providers = PROVIDERS
  models = MODELS
  modelsFailed = false
  defaultMode = { providerId: 'p-anthropic', modelId: 'claude-sonnet-4-5' }
})

/** What `commit` sent to the stamped write. */
/**
 * The three fields these tests are about: credential, model, tier.
 *
 * `engine` is deliberately dropped here rather than added to every expectation
 * below. The panel sends it on every save — it must, or a save about the model
 * would delete an engine choice the manifest already carries — but it is a
 * pass-through the tests in this helper's callers are not about. The two that
 * *are* about it read `save.mock.calls` directly, so the field cannot be
 * silently lost by a helper that never looked at it.
 */
function saved(): {
  credential: string | null
  modelId: string | null
  complexity: WorkComplexity | null
} {
  const [vars] = save.mock.calls[0] as [
    {
      runtime: {
        engine: string | null
        credential: string | null
        modelId: string | null
        complexity: WorkComplexity | null
        runsOn?: unknown
      }
    }
  ]
  // `runsOn` too: a Runs-on pick records its choice with every save, and the
  // tests below that are about it read `save.mock.calls` directly.
  const { engine: _engine, runsOn: _runsOn, ...rest } = vars.runtime
  void _engine
  void _runsOn
  return rest
}

describe('RuntimePanel', () => {
  it('drops the old credential’s model when the credential changes', () => {
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
    expect(saved()).toEqual({ credential: 'OpenAI', modelId: null, complexity: null })
  })

  it('keeps a model the registry has never listed — it is hand-written, not stale', () => {
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'some-gateway-model' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
    expect(saved()).toEqual({ credential: 'OpenAI', modelId: 'some-gateway-model', complexity: null })
  })

  it('offers the default mode’s model only where it could actually run', () => {
    const { unmount } = render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
    expect(screen.getByText('Default — follows the Default runtime, on Claude Sonnet 4.5.')).toBeTruthy()
    unmount()

    // Same page, OpenAI credential: the mode's Anthropic model is not on offer,
    // because the engine could not build that pair. What Default names instead
    // is the Medium floor on *this* credential — the step that replaced an agent
    // that simply had nothing to run on.
    render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
    expect(screen.queryByRole('option', { name: /Claude Sonnet/ })).toBeNull()
    expect(screen.getByText('Default — follows the Default runtime, on GPT-5.')).toBeTruthy()
    expect(screen.queryByText(/No model set/)).toBeNull()
  })

  it('still says nothing can run when the credential lists no model any tier claims', () => {
    // The floor is not a promise that something is always found: a gateway
    // listing one unrecognisable id has no Medium model, and the dead end is
    // real again — so the panel has to say so rather than showing a blank
    // Default and letting the first turn fail.
    models = [{ id: 'deepseek-chat', name: 'DeepSeek Chat', providerId: 'p-openai' }]
    defaultMode = { providerId: 'p-openai', modelId: null }
    render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
    expect(screen.getByRole('option', { name: 'Default (none set)' })).toBeTruthy()
    expect(screen.getByText(/No model set/)).toBeTruthy()
  })

  it('keeps the default’s model on a second credential of the same type', () => {
    // A personal Anthropic key alongside the account-provisioned one: the model
    // id is the provider's, not the row's, so this pairing runs. Dropping it
    // would take a working agent off the air on an upgrade.
    render(<RuntimePanel agent={agent({ credential: 'My Anthropic' })} />)
    expect(screen.getByText('Default — follows the Default runtime, on Claude Sonnet 4.5.')).toBeTruthy()
    expect(screen.queryByText(/No model set/)).toBeNull()
  })

  it('falls through to the credential’s own default when the mode says “First available”', () => {
    defaultMode = { providerId: 'p-anthropic', modelId: null }
    providers = [{ ...PROVIDERS[0], defaultModelId: 'claude-sonnet-4-5' }, ...PROVIDERS.slice(1)]
    render(<RuntimePanel agent={agent(null)} />)
    expect(screen.getByText('Default — follows the Default runtime, on Claude Sonnet 4.5.')).toBeTruthy()
    expect(screen.queryByText(/No model set/)).toBeNull()
  })

  it('names the model that does not belong to the credential already in the file', () => {
    // What the old bug wrote. The pair saves cleanly and fails at the first
    // turn, so the panel has to say so on open — not only on a change.
    render(<RuntimePanel agent={agent({ credential: 'OpenAI', model: 'claude-sonnet-4-5' })} />)
    expect(screen.getByText(/Pick a model OpenAI lists/)).toBeTruthy()
  })

  it('says why the model it dropped is gone', () => {
    // The clear rewrites a file the user commits; doing it wordlessly is the
    // silent-failure case ux_rules rule 6 is about.
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
    expect(screen.getByText(/Dropped “Claude Sonnet 4.5” — OpenAI does not list it/)).toBeTruthy()
  })

  it('does not call a model foreign to a sibling credential of the same type', () => {
    // `My Anthropic` contributes no rows to the registry — a disabled-but-keyed
    // credential, or one whose listModels call just failed. Same catalogue, so
    // the model stays, and the panel cannot both lend it and call it foreign.
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'My Anthropic' } })
    expect(saved()).toEqual({ credential: 'My Anthropic', modelId: 'claude-sonnet-4-5', complexity: null })
    expect(screen.queryByText(/Pick a model/)).toBeNull()
  })

  it('says the default credential cannot run rather than sending the user after models', () => {
    defaultMode = { providerId: 'p-oauth', modelId: 'claude-sonnet-4-5' }
    providers = [
      ...PROVIDERS,
      {
        id: 'p-oauth',
        type: 'anthropic',
        name: 'Managed Anthropic',
        hasApiKey: false,
        enabled: true,
        unsupported: true,
        defaultModelId: null
      }
    ]
    render(<RuntimePanel agent={agent(null)} />)
    expect(screen.getByText(/has no API key this app can use/)).toBeTruthy()
  })

  it('keeps the panel usable when the model registry fails to load', () => {
    models = undefined
    modelsFailed = true
    render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
    expect(screen.getByLabelText('Runs on')).toHaveProperty('disabled', false)
    expect(screen.getByText(/Could not load the model list/)).toBeTruthy()
  })

  it('edits nothing until the model registry has loaded', () => {
    // `useModels` is a network round trip per credential: until it lands, a
    // model the registry has not listed is indistinguishable from one that
    // belongs to another credential.
    models = undefined
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />)
    expect(screen.getByLabelText('Runs on')).toHaveProperty('disabled', true)
    expect(screen.getByLabelText('Model')).toHaveProperty('disabled', true)
    expect(screen.getByText('Loading the model list…')).toBeTruthy()
  })

  it('keeps the model when reverting to a Default that resolves to nothing', () => {
    // No default runtime to compare against — clearing here would drop a choice
    // from a file the user commits, on a change they may be about to undo.
    defaultMode = null
    render(<RuntimePanel agent={agent({ credential: 'OpenAI', model: 'gpt-5' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: '' } })
    expect(saved()).toEqual({ credential: null, modelId: 'gpt-5', complexity: null })
  })

  it('names the chosen credential’s own default model when it has one', () => {
    providers = [...PROVIDERS.slice(0, 2), { ...PROVIDERS[2], defaultModelId: 'gpt-5' }]
    render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
    expect(screen.getByText('Default — follows the Default runtime, on GPT-5.')).toBeTruthy()
    expect(screen.queryByText(/No model set/)).toBeNull()
  })

  /**
   * Work Complexity. The load-bearing claim is that the picker cannot
   * misrepresent the file: whichever of `model` / `complexity` the manifest
   * carries decides the view, and ticking Advanced converts rather than merely
   * switching, so the box and the file always agree.
   */
  describe('work complexity', () => {
    it('reports the model it resolves to, and flags a tier this credential cannot serve', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
      expect(screen.getByText('Default — follows the Default runtime, on Claude Sonnet 4.5.')).toBeTruthy()
      // Nothing Anthropic lists here is a haiku, and saying "Simple" with no
      // model behind it would be the catalogue's problem all over again.
      expect(screen.getByRole('option', { name: 'Simple (none listed)' })).toBeTruthy()
    })

    it('writes a tier and clears no credential doing it', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
      fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'medium' } })
      expect(saved()).toEqual({ credential: 'Anthropic', modelId: null, complexity: 'medium' })
    })

    it('keeps the tier when the credential changes — that is what makes it portable', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      expect(saved()).toEqual({ credential: 'OpenAI', modelId: null, complexity: 'medium' })
    })

    it('shows the model picker for an agent pinned to a model, whatever the preference says', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />)
      expect(screen.getByLabelText('Model')).toBeTruthy()
      expect(screen.queryByLabelText('Work complexity')).toBeNull()
    })

    it('shows the tier for an agent that names one, even with Advanced remembered', () => {
      advanced = true
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      expect(screen.getByLabelText('Work complexity')).toBeTruthy()
      expect(screen.queryByLabelText('Model')).toBeNull()
    })

    it('converts a pinned model to its tier when Advanced is unticked, and says so', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(saved()).toEqual({ credential: 'Anthropic', modelId: null, complexity: 'medium' })
      expect(screen.getByText(/Switched to Medium/)).toBeTruthy()
      expect(setSetting).toHaveBeenCalledWith({ key: 'localAgentsModelAdvanced', value: false })
    })

    it('pins the tier’s current model when Advanced is ticked, and says so', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(saved()).toEqual({
        credential: 'Anthropic',
        modelId: 'claude-sonnet-4-5',
        complexity: null
      })
      expect(screen.getByText(/Pinned “Claude Sonnet 4.5”/)).toBeTruthy()
    })

    it('remembers the preference without touching a manifest that declares neither', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(setSetting).toHaveBeenCalledWith({ key: 'localAgentsModelAdvanced', value: true })
      expect(save).not.toHaveBeenCalled()
    })

    /**
     * Re-render with the manifest the write produced — what the query
     * invalidation does after a save. Without it these two assert nothing: the
     * `agent` prop would still carry the choice that was just cleared, and the
     * manifest-derived view would answer correctly by accident.
     */
    const afterSave = (rerender: (ui: React.ReactElement) => void): void => {
      const runtime = saved()
      rerender(
        <RuntimePanel
          agent={agent({
            ...(runtime.credential ? { credential: runtime.credential } : {}),
            ...(runtime.modelId ? { model: runtime.modelId } : {}),
            ...(runtime.complexity ? { complexity: runtime.complexity } : {})
          })}
        />
      )
    }

    it('keeps the model picker when a choice leaves the manifest declaring nothing', () => {
      // The credential change drops the stale model, so the manifest now names
      // neither — and deriving the view from it would answer the user's click by
      // swapping the control they were working in for the other one.
      const { rerender } = render(
        <RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />
      )
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      expect(saved().modelId).toBeNull()
      afterSave(rerender)
      expect(screen.getByLabelText('Model')).toBeTruthy()
      expect(screen.queryByLabelText('Work complexity')).toBeNull()
    })

    it('keeps the tier picker when the tier is cleared to Default', () => {
      // The remembered preference is Advanced, so without the sticky view this
      // would flip to the model picker the moment the tier was cleared.
      advanced = true
      const { rerender } = render(
        <RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />
      )
      fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: '' } })
      expect(saved().complexity).toBeNull()
      afterSave(rerender)
      expect(screen.getByLabelText('Work complexity')).toBeTruthy()
      expect(screen.queryByLabelText('Model')).toBeNull()
    })

    it('drops a model no tier describes when Advanced is unticked, and says so', () => {
      // A gateway id the classifier does not recognise — the ordinary case for
      // `openai_compatible`. The checkbox is no longer held on for it: Advanced
      // is a view, not a mode the file can lock in. Unticking has no tier to
      // convert to, so it drops the model (keeping the credential and engine)
      // and the agent runs on Default — said, and warned of in the tooltip.
      const { rerender } = render(<RuntimePanel agent={agent({ credential: 'OpenAI', model: 'my-private-llm-7b' })} />)
      const checkbox = screen.getByRole('checkbox', { name: /Advanced/ })
      expect(checkbox).toHaveProperty('disabled', false)
      expect(checkbox.closest('label')?.title).toBe('No work complexity matches “my-private-llm-7b” — unticking drops it for Default.')
      expect(screen.queryByText(/Advanced stays on/)).toBeNull()
      fireEvent.click(checkbox)
      expect(save.mock.calls[0][0]).toMatchObject({ runtime: { engine: 'keep', credential: 'OpenAI', modelId: null, complexity: null } })
      expect(setSetting).toHaveBeenCalledWith({ key: 'localAgentsModelAdvanced', value: false })
      expect(screen.getByText('Dropped “my-private-llm-7b” — no complexity fits it, so Default now.')).toBeTruthy()
      // Mutation: drop the view's `model` tag and the untick is overridden back
      // to the model picker by the very model it is dropping.
      expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('checked', false)
      rerender(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
      expect(screen.getByLabelText('Work complexity')).toBeTruthy()
      // Mutation: never clear the tag and an assistant writing the same id back
      // leaves the tier picker over a running pinned model.
      rerender(<RuntimePanel agent={agent({ credential: 'OpenAI', model: 'my-private-llm-7b' })} />)
      expect(screen.getByLabelText('Model')).toBeTruthy()
    })

    it('overrides even a sticky tier view when the file names a model no tier fits', () => {
      // The sticky view normally wins, and here it must not: untick Advanced on
      // a convertible model (view = tier), then let an assistant rewrite the
      // manifest to a gateway id underneath. A tier picker over a *running*
      // pinned model is the misreport this panel exists to prevent, so the file
      // wins over the remembered view.
      const { rerender } = render(
        <RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />
      )
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      rerender(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      expect(screen.getByLabelText('Work complexity')).toBeTruthy()

      rerender(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'my-private-llm-7b' })} />)
      expect(screen.getByLabelText('Model')).toBeTruthy()
      expect(screen.queryByLabelText('Work complexity')).toBeNull()
      // Same render, not the next one: this is the panel's only path where a
      // control changes with no user action, so a frame showing the swapped
      // picker without the reason would be the misreport with extra steps.
      //
      // The earlier conversion's note used to hold the slot here and displace
      // this line — it described a write the file no longer reflected. A note
      // is now tied to the manifest state it is about, so a third-party edit
      // retires it and the standing explanation gets the slot it should have.
      // The box shows the view it is in, and stays usable.
      expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('checked', true)
      expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('disabled', false)
      expect(screen.queryByText(/Switched to Medium/)).toBeNull()
    })

    it('lets the tier picker back in once the unconvertible model is cleared', () => {
      // No instruction needed: clearing the model enables the checkbox on its
      // own, which is the whole reason the copy does not push a deletion.
      const { rerender } = render(
        <RuntimePanel agent={agent({ credential: 'OpenAI', model: 'my-private-llm-7b' })} />
      )
      rerender(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
      expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('disabled', false)
    })

    it('does not write a tier the credential cannot serve, but still opens the picker', () => {
      // Anthropic here lists only a sonnet, so Complex resolves to nothing.
      // Writing through would delete the user's tier out of a file they commit;
      // refusing the *view* as well would spring the checkbox back under the
      // pointer and leave them nowhere to go. The model picker can represent
      // this file honestly — its tier names no model — so the view moves and the
      // line carries the tier the file still holds.
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'complex' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(save).not.toHaveBeenCalled()
      expect(screen.getByText(/Still Complex in the file/)).toBeTruthy()
      expect(screen.getByLabelText('Model')).toBeTruthy()
      expect(setSetting).toHaveBeenCalledWith({ key: 'localAgentsModelAdvanced', value: true })
    })

    it('says which tier the file still holds, outranking the resolution line', () => {
      // The Model select now reads `Default` over a manifest that says Complex.
      // This line is the only thing that says otherwise, so it must not be
      // replaced by the healthy-state resolution note on the next render.
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'complex' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(screen.queryByText(/follows your default chat mode/)).toBeNull()
    })

    it('does not write while the model registry is unavailable', () => {
      // A transient failure must not delete the tier, and the note must not
      // assert the credential lists no model for it — with no catalogue read,
      // the panel cannot know that.
      models = []
      modelsFailed = true
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(save).not.toHaveBeenCalled()
      expect(screen.getByText(/Still Medium in the file/)).toBeTruthy()
    })

    it('does not move the picker when the write is refused', () => {
      // A read-only folder. The manifest still says `complexity: medium`, so a
      // panel showing the Model select over it would misreport the agent.
      writeFails = true
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(save).toHaveBeenCalled()
      expect(screen.getByText(/Could not write/)).toBeTruthy()
      expect(screen.getByLabelText('Work complexity')).toBeTruthy()
      expect(screen.queryByLabelText('Model')).toBeNull()
      // …and the preference did not move either, so the next agent is unaffected.
      expect(setSetting).not.toHaveBeenCalled()
    })

    it('round-trips a pinned dated snapshot without re-deriving it', () => {
      // `bestInTier` prefers a stable alias, so re-deriving would trade the
      // snapshot the user deliberately pinned for a floating id — by way of a
      // control that only claims to change which picker is shown.
      models = [
        { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5 (2025-10-01)', providerId: 'p-anthropic' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', providerId: 'p-anthropic' }
      ]
      const { rerender } = render(
        <RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-haiku-4-5-20251001' })} />
      )
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(saved()).toEqual({ credential: 'Anthropic', modelId: null, complexity: 'simple' })
      rerender(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'simple' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      const [, second] = save.mock.calls as unknown as [unknown, [{ runtime: unknown }]]
      expect(second[0].runtime).toEqual({
        engine: 'keep',
        credential: 'Anthropic',
        modelId: 'claude-haiku-4-5-20251001',
        complexity: null
      })
    })

    it('sends only the field the current view owns, so a both-set manifest still edits', () => {
      // The validator tolerates `model` + `complexity` together (a folder from a
      // newer tool), so such an agent is runnable — and used to make this picker
      // throw a refusal about a key the user cannot see.
      render(
        <RuntimePanel
          agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5', complexity: 'medium' })}
        />
      )
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'My Anthropic' } })
      const runtime = saved()
      expect(runtime.complexity).toBeNull()
      expect(runtime.modelId).toBe('claude-sonnet-4-5')
    })

    it('names the consequence, not just the model, so Default and a tier differ', () => {
      // They resolve to the same model here. What differs is that Default moves
      // when the default chat mode moves and a tier travels with the folder —
      // and that appeared nowhere while both read `… (Claude Sonnet 4.5)`.
      const { unmount } = render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
      expect(
        screen.getByText('Default — follows the Default runtime, on Claude Sonnet 4.5.')
      ).toBeTruthy()
      unmount()
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      expect(
        screen.getByText('Medium — the balanced default, on Claude Sonnet 4.5.')
      ).toBeTruthy()
    })

    it('waits for the remembered preference before choosing a picker', () => {
      // Rendering the tier and then flipping to the model select when the
      // settings query resolves would swap the control under the pointer.
      settingsLoaded = false
      advanced = true
      const { rerender } = render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
      // Neither picker, not a disabled wrong one: disabling stops interaction
      // but not the swap, and the swap is the rule-1 problem.
      expect(screen.queryByLabelText('Work complexity')).toBeNull()
      expect(screen.queryByLabelText('Model')).toBeNull()
      expect(screen.getByLabelText('Runs on')).toHaveProperty('disabled', true)

      settingsLoaded = true
      rerender(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
      // …and it resolves straight to the remembered one, never via the other.
      expect(screen.getByLabelText('Model')).toBeTruthy()
    })

    it('keeps the tier when the credential changes from the Advanced view', () => {
      // Reachable, and cruel: Complex resolves to nothing on Anthropic, so
      // ticking Advanced is a no-op that leaves the Model picker over a manifest
      // still saying `complexity: complex` — and the panel has just advised
      // "pick another complexity or another credential". Taking the second half
      // of that advice must not destroy the tier the note promised was still
      // there.
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'complex' })} />)
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(save).not.toHaveBeenCalled()
      expect(screen.getByLabelText('Model')).toBeTruthy()
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      expect(saved()).toEqual({ credential: 'OpenAI', modelId: null, complexity: 'complex' })
    })

    it('breaks only a genuine both-set collision, in the visible view’s favour', () => {
      render(
        <RuntimePanel
          agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5', complexity: 'medium' })}
        />
      )
      // Model view: the model survives, the unseen tier is what gives way.
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'My Anthropic' } })
      expect(saved()).toEqual({
        credential: 'My Anthropic',
        modelId: 'claude-sonnet-4-5',
        complexity: null
      })
    })

    it('keeps a conversion note across its own write, and retires it on a foreign edit', () => {
      // The note sits at priority 2, above almost everything. It describes a
      // specific state of the file, so it has to survive the write it describes
      // (including the window before the query refetches) and stop the moment
      // somebody else's edit makes it untrue.
      const { rerender } = render(
        <RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} />
      )
      fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
      expect(screen.getByText(/Switched to Medium/)).toBeTruthy()

      // The manifest catches up with what we wrote: still true, still shown.
      rerender(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'medium' })} />)
      expect(screen.getByText(/Switched to Medium/)).toBeTruthy()

      // A third state — an assistant edited the file — and the note goes.
      rerender(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'complex' })} />)
      expect(screen.queryByText(/Switched to Medium/)).toBeNull()
    })

    it('gives the reserved line to a binary this machine could not get', () => {
      // The one engine-level state left that a user can act on, and it takes
      // the slot the shared config's skip list used to fill.
      binary = { state: 'failed', error: 'Fix the engine path in Settings, or clear it.' }
      render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
      expect(screen.getByText('Fix the engine path in Settings, or clear it.')).toBeTruthy()
    })

    it('says there is no engine before it says anything about a credential', () => {
      // With no binary, "your default chat mode uses a switched-off credential"
      // is a true sentence about something that would not help — and the Engine
      // column is showing the failure in red at the same moment, so the line
      // below it talking about a credential left that cell explained only by a
      // hover title.
      binary = { state: 'failed', error: 'Fix the engine path in Settings, or clear it.' }
      render(<RuntimePanel agent={agent({ credential: 'Nonexistent' })} />)
      expect(screen.getByText('Fix the engine path in Settings, or clear it.')).toBeTruthy()
      expect(screen.queryByText(/no credential named/i)).toBeNull()
    })

    it('resolves a shared name to the same row the engine will, not the switched-off one', () => {
      // Two rows answering one reference is the ordinary state on an
      // account-provisioned machine. While the panel kept its own copy of the
      // tie-break, main learning to prefer an enabled row silently split the
      // two: the engine ran `On Anthropic` and this panel described `Off
      // Anthropic` — the wrong key, the wrong catalogue and a "switched off"
      // warning, on the one screen a user reads to find out what they are
      // billed for. Both sides call `findCredentialByReference` now.
      providers = [
        {
          id: 'p-off',
          type: 'anthropic',
          name: 'Shared',
          hasApiKey: true,
          enabled: false,
          unsupported: false,
          defaultModelId: null as string | null
        },
        {
          id: 'p-on',
          type: 'anthropic',
          name: 'Shared',
          hasApiKey: true,
          enabled: true,
          unsupported: false,
          defaultModelId: null as string | null
        }
      ]
      render(<RuntimePanel agent={agent({ credential: 'Shared' })} />)
      // The enabled row won, so there is nothing to warn about.
      expect(screen.queryByText(/is switched off/)).toBeNull()
    })

    it('says a switched-off credential is switched off, not short of a key', () => {
      // Two different remedies, and the wrong one sends the user looking for a
      // key they already have. The credential is fully usable — it is simply
      // off, which the engine now honours by leaving it out of the config
      // entirely (`collectEngineProviders`).
      providers = [...PROVIDERS, {
        id: 'p-off',
        type: 'anthropic',
        name: 'Paused Anthropic',
        hasApiKey: true,
        enabled: false,
        unsupported: false,
        defaultModelId: null as string | null
      }]
      render(<RuntimePanel agent={agent({ credential: 'Paused Anthropic' })} />)
      expect(
        screen.getByText(/This credential is switched off\. Turn it back on in Settings/)
      ).toBeTruthy()
      expect(screen.queryByText(/has no API key this app can use/)).toBeNull()
      expect(screen.queryByText(/not configured on this machine/)).toBeNull()
    })

    it('names a keyless credential rather than calling it unconfigured', () => {
      // It is configured; it just has no key this app can use. Resolving it to
      // nothing hid the message written for that case and pointed the tier
      // labels at the default credential's catalogue instead.
      providers = [...PROVIDERS, {
        id: 'p-dry',
        type: 'anthropic',
        name: 'Dry Anthropic',
        hasApiKey: false,
        enabled: true,
        unsupported: false,
        defaultModelId: null as string | null
      }]
      render(<RuntimePanel agent={agent({ credential: 'Dry Anthropic' })} />)
      expect(screen.getByText(/“Dry Anthropic” has no API key this app can use/)).toBeTruthy()
      expect(screen.queryByText(/not configured on this machine/)).toBeNull()
      // …and the select shows it, rather than rendering blank over a file that
      // plainly names a credential.
      expect(screen.getByLabelText('Runs on')).toHaveProperty('value', 'Dry Anthropic')
    })

    it('warns when the credential lists nothing in the tier the agent asks for', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'simple' })} />)
      // One vocabulary for the tiers: this sentence and "Still Complex in the
      // file" can occupy the same slot seconds apart.
      expect(screen.getByText(/Anthropic lists no model for Simple work/)).toBeTruthy()
    })

    /** An agent whose manifest declares one credential and has not got it. */
    function withSecret(): LocalAgentDto {
      return {
        ...agent({ credential: 'Anthropic' }),
        credentials: [
          {
            name: 'Vendor Portal',
            type: 'api_key',
            optional: false,
            envPrefix: 'VENDOR_PORTAL_',
            expectedKeys: ['VENDOR_PORTAL_TOKEN'],
            presentKeys: [],
            satisfied: false
          }
        ]
      } as unknown as LocalAgentDto
    }

    it('draws a secret an unavailable account holds with that account’s label, and leaves it out of "Add them"', () => {
      const alice = { key: 'k-a', userId: 'u-a', name: 'Alice Whitfield', email: 'alice@corp.com', host: 'core.corp', reason: 'locked', current: false, credentials: 1, aiCredential: false }
      accountAnswer.setup = { slots: [{ name: 'Vendor Portal', state: 'account_unavailable', account: alice }] }
      try {
        const held = withSecret()
        held.credentials[0] = { ...held.credentials[0], attachment: { credentialId: 'r', state: 'account_unavailable' } }
        render(<RuntimePanel agent={held} />)
        const label = screen.getByTestId('held-slot-label')
        expect(label.textContent).toBe('Alice is locked')
        expect(label.className).toContain('--color-warning')
        expect(label.parentElement!.getAttribute('title')).toBe('Alice is locked: its credential comes from that account. (Alice Whitfield <alice@corp.com> core.corp)')
        // Nothing to add in the file: the only unsatisfied secret is held.
        expect(screen.queryByText('Add them in credentials/.env')).toBeNull()
        expect(screen.getByText('Edit credentials/.env')).toBeTruthy()
      } finally { accountAnswer.setup = undefined }
    })

    it('draws a secret another build sealed as Enter again in the warning tone, naming the build, and leaves it out of "Add them"', () => {
      const sealed = withSecret()
      sealed.credentials[0] = { ...sealed.credentials[0], attachment: { credentialId: 'r', state: 'sealed_other_build', sealedBy: 'dev' } }
      render(<RuntimePanel agent={sealed} />)
      const label = screen.getByTestId('other-build-slot-label')
      expect(label.textContent).toBe('Enter again')
      expect(label.className).toContain('--color-warning')
      expect(label.parentElement!.getAttribute('title')).toBe('Vendor Portal — sealed by a development build of Cinna; enter it again to use it here.')
      expect(screen.queryByText('Add them in credentials/.env')).toBeNull()
      expect(screen.getByText('Edit credentials/.env')).toBeTruthy()
    })

    it('a locked agent: the link reads Edit credentials, opens the dialog on the first missing slot, and never the file', () => {
      credentialsLocked = true
      try {
        render(<RuntimePanel agent={withSecret()} />)
        expect(screen.queryByText('Add them in credentials/.env')).toBeNull()
        const link = screen.getByRole('button', { name: 'Edit credentials' })
        expect(link.getAttribute('title')).toBe('Credentials Lock keeps this agent’s values: edit them in Cinna')
        fireEvent.click(link)
        expect(editCredentials).toHaveBeenCalledWith(withSecret().credentials[0].name)
        expect(openCredentials).not.toHaveBeenCalled()
      } finally { credentialsLocked = false }
    })

    it('while the lock status is still being read, the link is inert: neither the file nor the dialog', () => {
      credentialsLockPending = true
      try {
        render(<RuntimePanel agent={withSecret()} />)
        const link = screen.getByRole('button', { name: 'Add them in credentials/.env' }) as HTMLButtonElement
        expect(link.disabled).toBe(true)
        fireEvent.click(link)
        expect(openCredentials).not.toHaveBeenCalled()
        expect(editCredentials).not.toHaveBeenCalled()
      } finally { credentialsLockPending = false }
    })

    it('opens credentials/.env itself, not the folder it sits in', () => {
      render(<RuntimePanel agent={withSecret()} />)
      fireEvent.click(screen.getByText('Add them in credentials/.env'))
      expect(openCredentials.mock.calls[0][0]).toBe('folder:a')
    })

    it('says so when the click only revealed the file — the editor step did not happen', () => {
      openCredentials.mockImplementation(
        (_id: string, options?: { onSuccess?: (r: { created: boolean; revealed: boolean }) => void }) =>
          options?.onSuccess?.({ created: true, revealed: true })
      )
      render(<RuntimePanel agent={withSecret()} />)
      fireEvent.click(screen.getByText('Add them in credentials/.env'))
      expect(screen.getByText(/shown in the file manager/)).toBeTruthy()
    })

    it('stays silent when the file actually opened', () => {
      openCredentials.mockImplementation(
        (_id: string, options?: { onSuccess?: (r: { created: boolean; revealed: boolean }) => void }) =>
          options?.onSuccess?.({ created: true, revealed: false })
      )
      render(<RuntimePanel agent={withSecret()} />)
      fireEvent.click(screen.getByText('Add them in credentials/.env'))
      expect(screen.queryByText(/file manager/)).toBeNull()
    })

    it('reports a refused open rather than leaving the click inert', () => {
      openCredentials.mockImplementation(
        (_id: string, options?: { onError?: (e: Error) => void }) =>
          options?.onError?.(
            new Error(
              "Error invoking remote method 'local-agent:open-credentials': LocalAgentError: credentials/.env could not be created."
            )
          )
      )
      render(<RuntimePanel agent={withSecret()} />)
      fireEvent.click(screen.getByText('Add them in credentials/.env'))
      // Unwrapped: the IPC plumbing never reaches the user (ux_rules rule 6).
      expect(screen.getByText('credentials/.env could not be created.')).toBeTruthy()
    })

    it('reports a substituted model rather than rewriting the file', () => {
      models = [
        { id: 'gpt-5.5-mini', name: 'GPT-5.5 Mini', providerId: 'p-openai' },
        { id: 'gpt-5', name: 'GPT-5', providerId: 'p-openai' }
      ]
      render(<RuntimePanel agent={agent({ credential: 'OpenAI', model: 'gpt-5.4-mini' })} />)
      expect(screen.getByText(/“gpt-5.4-mini” is no longer listed. Running on “GPT-5.5 Mini”./))
        .toBeTruthy()
      expect(save).not.toHaveBeenCalled()
    })
  })

  describe('an engine the panel cannot yet change', () => {
    it('carries a declared engine through a save about something else', () => {
      // **The panel rewrites the whole `runtime` block**, so every save has to
      // say "keep the engine" or it deletes the user's choice out of a file
      // they commit. Changing the *tier* is that case: it says nothing about
      // which engine runs the agent, so main is told to leave it as it is.
      // (Changing the Runs-on select is no longer "something else" — that
      // control now sets the engine, and the two tests below cover it.)
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
      fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'simple' } })
      const [vars] = save.mock.calls[0] as [
        { runtime: { engine: string | null; complexity: string | null } }
      ]
      expect(vars.runtime.engine).toBe('keep')
      expect(vars.runtime.complexity).toBe('simple')
    })

    it('offers Claude Agent with no claude on PATH: Cinna verifies its own, so detection does not gate it', () => {
      // Mutation: derive `claudeTool` from `useLocalTools` again and the option
      // disappears on every machine without a PATH install.
      claudeInstalled = false
      claudeBinary = { state: 'unresolved' }
      render(<RuntimePanel agent={agent(null)} />)
      expect(screen.getByRole('option', { name: 'Claude Agent' })).toBeTruthy()
    })

    it('keeps the option after a failure, marked with why — as Settings keeps its button', () => {
      // The option used to vanish here while Settings → Agents kept the button
      // reading "Unavailable": two surfaces disagreeing about whether the
      // runtime exists. Mutation: gate the option on `claudeTool` again.
      claudeBinary = { state: 'failed', error: 'The downloaded Claude Code did not match its expected checksum.' }
      const view = render(<RuntimePanel agent={agent(null)} />)
      const option = screen.getByRole('option', { name: 'Claude Agent (install failed)' }) as HTMLOptionElement
      // The mark is the label; the value is what is written to the file.
      expect(option.value).toBe('engine:claude')
      view.unmount()

      codexBinary = { state: 'failed', error: 'offline' }
      render(<RuntimePanel agent={agent(null)} />)
      expect((screen.getByRole('option', { name: 'Codex (install failed)' }) as HTMLOptionElement).value).toBe('engine:codex')
    })

    it.each([
      ['Claude Code', 'claude', 'localAgentsClaudePath', 'Claude', 'Claude Agent (path not usable)'],
      ['Codex', 'codex', 'localAgentsCodexPath', 'Codex', 'Codex (path not usable)']
    ])('a bad configured %s path is a path problem, not a failed install', (_label, engine, key, noun, option) => {
      // Nothing was installing: main stats the saved file and downloads nothing.
      // Mutation: ignore the saved path and every surface says "Install failed…
      // Try again in Settings → Agents → Runtime", which re-checks the same path.
      runtimePaths = { [key]: '/opt/nope' }
      const failed = { state: 'failed', error: `${noun} path is not a file — fix it in Local Development.` }
      if (engine === 'claude') claudeBinary = failed
      else codexBinary = failed
      render(<RuntimePanel agent={agent({ engine })} />)
      expect(screen.getByText(`Fix the ${noun} path in Settings → Local Development: it could not be run.`)).toBeTruthy()
      expect(screen.getAllByText('Path not usable').length).toBeGreaterThan(0)
      expect(screen.getByRole('option', { name: option })).toBeTruthy()
      expect(screen.queryByText(/Install failed|could not be installed/)).toBeNull()
    })

    it('keeps the option for an agent already on it, with nothing installed', () => {
      // Otherwise the select renders blank over a manifest that plainly says
      // what the agent runs on — the same rule the credential list follows for
      // a credential that is configured but keyless.
      claudeBinary = { state: 'failed', error: 'The downloaded Claude Code did not match its expected checksum.' }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByRole('option', { name: 'Claude Agent (install failed)' })).toBeTruthy()
      expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('engine:claude')
    })

    it('switching to Claude clears the credential and keeps the tier', () => {
      // The credential cannot travel — `runtimeService.validate` refuses to
      // write both, because that path spends none. The *tier* does: `medium`
      // means the same thing on either engine, so the user's answer to "how
      // hard is this work" is not something a change of runtime should discard.
      render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'complex' })} />)
      runtimeSetup.mockClear()
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'engine:claude' } })
      expect(runtimeSetup).toHaveBeenCalledWith('claude', { install: false })
      const [vars] = save.mock.calls[0] as [
        { runtime: { engine: string | null; credential: string | null; complexity: string | null } }
      ]
      expect(vars.runtime).toMatchObject({
        engine: 'claude',
        credential: null,
        complexity: 'complex'
      })
    })

    it('switching away from Claude clears the engine', () => {
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'medium' })} />)
      runtimeSetup.mockClear()
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      // A credential is not an engine with a login: nothing to set up.
      expect(runtimeSetup).not.toHaveBeenCalled()
      const [vars] = save.mock.calls[0] as [
        { runtime: { engine: string | null; credential: string | null; complexity: string | null } }
      ]
      expect(vars.runtime).toMatchObject({
        engine: null,
        credential: 'OpenAI',
        complexity: 'medium'
      })
    })

    it('offers Advanced on the Claude engine, over the tier picker it opens on', () => {
      // The CLI lists its own models now, so Advanced has a real list behind it.
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('disabled', false)
      expect(screen.getByLabelText('Work complexity')).toBeTruthy()
    })

    it('says what it runs on, and that the install failed when it did', () => {
      // `unknown` rather than the default `undefined`: this assertion is about
      // the install sentence, and the panel is deliberately silent until the
      // probe has answered something.
      claudeAuth = { state: 'unknown', authMethod: null, subscriptionType: null, email: null }
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
      // Both names in one sentence: the select says "Claude Agent", the column
      // beside it says "Claude Code", and nothing else ties them together.
      expect(
        // Not "your own … install": for the copy Cinna manages that names an
        // install the user does not have (ux_rules rule 9).
        screen.getByText(/Claude Agent runs on Claude Code, on opus/)
      ).toBeTruthy()
      expect(screen.queryByText(/your own Claude Code install/)).toBeNull()

      claudeBinary = { state: 'failed', error: 'The downloaded Claude Code did not match its expected checksum.' }
      cleanup()
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      // The full sentence lives in the reserved line, remedy first; the Engine
      // column only names the state, because it is fixed-width and cannot grow.
      expect(screen.getByText(/^Try again in Settings → Agents → Runtime: Claude Code could not be installed\./)).toBeTruthy()
      // Twice: the Engine cell and the summary badge say the same two words.
      expect(screen.getAllByText('Install failed').length).toBeGreaterThan(0)
      expect(screen.queryByText('Not installed')).toBeNull()
    })

    it.each([
      ['a managed copy', { source: 'managed', path: '/data/runtimes/claude-2.1.318/claude', version: '2.1.318 (Claude Code)' }, 'Claude Code 2.1.318 managed'],
      ['the user’s install at exactly the pin', { source: 'path-pinned', path: '/Users/x/.local/bin/claude', version: '2.1.318 (Claude Code)' }, 'Claude Code 2.1.318 (your install)'],
      ['an explicit path', { source: 'configured', path: '/opt/claude', version: '2.1.300 (Claude Code)' }, 'Claude Code 2.1.300 unverified']
    ])('names in the Engine cell which Claude Code runs: %s', (_label, ready, text) => {
      claudeInstalled = false // the PATH copy's 2.1.266 must never be what is reported
      claudeBinary = { state: 'ready', ...ready }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText(text)).toBeTruthy()
      expect(screen.queryByText(/2\.1\.266/)).toBeNull()
    })

    it('names the account and the plan that pays for it, once the probe has answered', () => {
      // The claim the panel could not make before `claude auth status` was
      // wired in: readiness was answerable only by spending a turn, so the line
      // said "install" — the weaker fact — and a logged-out machine read as
      // completely healthy until the first turn failed. The account is the half
      // a tier cannot supply: "Max plan" says a subscription pays and not which
      // one, on a machine that may hold more than one Claude login.
      claudeAuth = {
        state: 'logged_in',
        authMethod: 'claude.ai',
        subscriptionType: 'max',
        email: 'someone@example.com'
      }
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
      expect(
        screen.getByText(
          /Claude Agent runs on your own Claude Code login — someone@example\.com \(Max plan\), on opus/
        )
      ).toBeTruthy()
    })

    it('names the API token, never the login, when Claude Agent signs in with one', () => {
      // Mutation: drop the api_key branch and this reads "your own Claude Code login" over a key someone else pays for.
      runtimePaths = { claudeAuthMode: 'api_key', claudeApiCredentialId: 'p-anthropic' }
      claudeAuth = { state: 'logged_in', authMethod: 'api_key', subscriptionType: null, email: null }
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
      expect(screen.getByText(/Claude Agent runs on the API token “Anthropic”, on opus/)).toBeTruthy()
      cleanup()
      // No key to spend: main still answers logged_in, so the panel must not read healthy.
      providers = []
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
      expect(screen.getByText('API Token is on, but no Anthropic credential is usable — turns will not run.')).toBeTruthy()
    })

    it.each([
      ['no plan', { subscriptionType: null, email: 'someone@example.com' }, /login — someone@example\.com, on sonnet/],
      ['no account', { subscriptionType: 'max', email: null }, /login \(Max plan\), on sonnet/],
      ['neither', { subscriptionType: null, email: null }, /login, on sonnet/]
    ])('says only what the CLI named when it reported %s', (_label, over, expected) => {
      // Four shapes, spelled out rather than assembled from optional fragments:
      // a stray dash or an empty parenthesis on the line that exists to say who
      // pays is worse than the shorter true sentence. Nothing is inferred —
      // an install authenticated some other way is still logged in.
      claudeAuth = { state: 'logged_in', authMethod: 'claude.ai', ...over }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      const line = screen.getByText(expected)
      expect(line.textContent).not.toMatch(/—\s*\(|\(\s*\)|—\s*,/)
    })

    it('leads a logged-out machine with Log in, which runs the Claude login', () => {
      // The remedy is the button, first in the line; the text after it is short
      // because the slot is 414px at the 800px minimum. No terminal command:
      // the `claude` that runs is usually Cinna's managed copy, not on PATH.
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      const button = screen.getByRole('button', { name: 'Log in' })
      const line = screen.getByText('Claude Code is not logged in.')
      expect(button.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(screen.queryByText(/in a terminal/)).toBeNull()
      fireEvent.click(button)
      expect(loginStart).toHaveBeenCalledTimes(1)
      expect(loginEngines).toContain('claude')
      // The Engine column still reports which binary runs — that and its
      // version are facts, and the reserved line carries what they mean.
      expect(screen.getByText(/Claude Code 2\.1\.318 managed/)).toBeTruthy()
    })

    it('waits on the browser with Cancel, and a press while pending starts nothing', () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      loginPending = true
      loginPhase = 'waiting'
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText('Waiting for sign-in in your browser…')).toBeTruthy()
      const button = screen.getByRole('button', { name: 'Log in' })
      expect(button.getAttribute('aria-disabled')).toBe('true')
      fireEvent.click(button)
      expect(loginStart).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(loginCancel).toHaveBeenCalledTimes(1)
    })

    it('shows a failed login that main ran for a setup, with its command, as Settings does', () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      setupResults.claude = { outcome: 'login_failed', login: { outcome: 'timeout', command: "'/c' auth login" } }
      try {
        render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
        expect(screen.getByText('Sign-in timed out. You can also run this in a terminal:')).toBeTruthy()
        expect(screen.getByText("'/c' auth login")).toBeTruthy()
      } finally {
        delete setupResults.claude
      }
    })

    it('drops that failure once the engine is logged in', () => {
      claudeAuth = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: null }
      setupResults.claude = { outcome: 'login_failed', login: { outcome: 'timeout', command: "'/c' auth login" } }
      try {
        render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
        expect(screen.queryByText(/Sign-in timed out/)).toBeNull()
      } finally {
        delete setupResults.claude
      }
    })

    it('offers the terminal command, with a copy button, after a sign-in that did not finish', async () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      loginFailure = { outcome: 'timeout', command: "'/data/runtimes/claude-2.1.318/claude' auth login" }
      const writeText = vi.fn(async () => ({ success: true }))
      const host = window as unknown as { api: unknown }
      const previous = host.api
      host.api = { clipboard: { writeText } }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText('Sign-in timed out. You can also run this in a terminal:')).toBeTruthy()
      expect(screen.getByText("'/data/runtimes/claude-2.1.318/claude' auth login")).toBeTruthy()
      // Log in stays where it was, so the line does not shift.
      expect(screen.getByRole('button', { name: 'Log in' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
      expect(writeText).toHaveBeenCalledWith("'/data/runtimes/claude-2.1.318/claude' auth login")
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
      host.api = previous
    })

    it('says it is getting the engine ready while the binary resolves', () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      loginPending = true
      loginPhase = 'preparing'
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText('Getting Claude Code ready…')).toBeTruthy()
    })

    it('says why a login that could not prepare its binary failed, with no command row', () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      loginFailure = { outcome: 'failed', command: null, reason: 'Claude Code could not be installed.' }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText("Sign-in didn't finish: Claude Code could not be installed.")).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
    })

    it('keeps the last command row while a retry is pending, so the card does not shrink and grow', () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      loginFailure = { outcome: 'failed', command: "'/opt/claude' auth login" }
      const { rerender } = render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText("'/opt/claude' auth login")).toBeTruthy()
      // The retry: the hook reports no failure while its login is pending.
      loginFailure = null
      loginPending = true
      loginPhase = 'waiting'
      rerender(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText('Waiting for sign-in in your browser…')).toBeTruthy()
      expect(screen.getByText("'/opt/claude' auth login")).toBeTruthy()
      // Cancelled: the user's own press, and the row goes with it.
      loginPending = false
      loginFailure = { outcome: 'cancelled', command: "'/opt/claude' auth login" }
      rerender(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.queryByText("'/opt/claude' auth login")).toBeNull()
    })

    it('shows no command row after a cancel', () => {
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      loginFailure = { outcome: 'cancelled', command: "'/opt/claude' auth login" }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText('Claude Code is not logged in.')).toBeTruthy()
      expect(screen.queryByText("'/opt/claude' auth login")).toBeNull()
    })

    it('marks the Engine dot as awaiting auth when the login is the thing missing', () => {
      // The one glanceable indicator in the row sat neutral grey above a red
      // sentence saying that install cannot run — silent about a state the app
      // had just gone and found out. Warning, not danger: the install is fine
      // and one command fixes it. Not green either, ever: one option away in
      // this same slot green means *the process is running*.
      claudeAuth = { state: 'logged_out', authMethod: 'none', subscriptionType: null, email: null }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      const row = screen.getByText(/Claude Code 2\.1\.318 managed/).closest('div')
      expect(row?.parentElement?.innerHTML).toContain('--color-warning')
    })

    it.each([
      ['the probe has not answered', undefined],
      ['the probe could not answer', { state: 'unknown', authMethod: null, subscriptionType: null, email: null }],
      ['the install is logged in', { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: null }]
    ])('leaves the dot muted when %s', (_label, answer) => {
      // Neither absence nor uncertainty is evidence, and a healthy login must
      // not go green here for the reason above.
      claudeAuth = answer as typeof claudeAuth
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      const row = screen.getByText(/Claude Code 2\.1\.318 managed/).closest('div')
      const html = row?.parentElement?.innerHTML ?? ''
      expect(html).toContain('--color-text-muted')
      expect(html).not.toContain('--color-warning')
      expect(html).not.toContain('--color-success')
    })

    it('says nothing at all until the probe answers, rather than a sentence it will retract', () => {
      // The same rule as `toolsUnknown` one rung up. Filling the slot with the
      // reassuring install sentence meant a logged-out machine read healthy in
      // grey and was contradicted in red a tenth of a second later; the line is
      // reserved, so silence costs no movement and buys a sentence that is not
      // withdrawn.
      claudeAuth = undefined
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.queryByText(/runs on your own Claude Code/)).toBeNull()
      expect(screen.queryByText(/not logged in/)).toBeNull()
    })

    it('an answer of `unknown` is an answer: it gets the install sentence, not silence', () => {
      // Distinct from the state above, and the distinction is the point. The
      // probe ran and could not tell — a timeout, output this build cannot
      // read — and "Claude Agent runs on Claude Code" is the true thing to
      // say about that machine. Blanking here would lose the only line that
      // says what the agent runs on.
      claudeAuth = { state: 'unknown', authMethod: null, subscriptionType: null, email: null }
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByText(/Claude Agent runs on Claude Code, on sonnet/)).toBeTruthy()
      expect(screen.queryByText(/logged in/)).toBeNull()
    })

    it('names the opencode binary it found, and offers nothing to press', () => {
      // The row reports a *file*, not a process: since phase 3 each agent
      // spawns its own child per turn and the pool reaps it two minutes later,
      // so "running" would be true for a couple of minutes after a message and
      // false the rest of the time (ux_rules rules 2 and 12).
      render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
      expect(screen.getByText('opencode 1.0.0')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
    })

    it('says opencode once for a 2.x version line, which names it already', () => {
      binary = { state: 'ready', version: 'opencode v2.0.27', path: '/data/runtimes/opencode-2.0.27/opencode' }
      render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
      expect(screen.getByText('opencode v2.0.27')).toBeTruthy()
      expect(screen.queryByText(/opencode opencode/)).toBeNull()
    })

    it('says what will happen rather than nothing, before anything has looked', () => {
      binary = { state: 'unresolved' }
      render(<RuntimePanel agent={agent({ credential: 'OpenAI' })} />)
      expect(screen.getByText('On the first message')).toBeTruthy()
    })

    it('does not report the opencode binary to an agent that never runs on it', () => {
      // A fact about something unrelated (ux_rules rule 9). It used to be worse
      // than unrelated — the row reported the shared server's state and offered
      // a Start button that changed nothing for this agent — and there is no
      // button on either engine now.
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.queryByText(/opencode/)).toBeNull()
      expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
      expect(screen.getByText(/Claude Code 2\.1\.318 managed/)).toBeTruthy()
    })

    it('does not wait for the model registry it will never consult', () => {
      // There is no catalogue to resolve a tier against on this path, so gating
      // on one would leave both pickers disabled for ever — on precisely the
      // machine most likely to be using this engine: one with no AI credential
      // configured at all.
      models = undefined as never
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.getByLabelText('Runs on')).toHaveProperty('disabled', false)
      expect(screen.getByLabelText('Work complexity')).toHaveProperty('disabled', false)
    })

    it('can change the tier of an agent whose manifest also names a credential', () => {
      // **A manifest carrying both is legal to *read*** — the validator only
      // warns, because a folder written by a newer tool must keep running — and
      // the panel correctly shows no credential for it. But the tier's commit
      // was passing `declaredCredential` anyway, so the panel handed
      // `runtimeService.validate` the one pair it refuses, built from a control
      // that is not on screen. The write failed, the select snapped back, and
      // the tier was unchangeable for ever with nothing saying why.
      render(
        <RuntimePanel agent={agent({ engine: 'claude', credential: 'Anthropic' })} />
      )
      fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'complex' } })
      const [vars] = save.mock.calls[0] as [
        { runtime: { engine: string | null; credential: string | null; complexity: string | null } }
      ]
      expect(vars.runtime).toMatchObject({
        engine: 'keep',
        // Dropped, exactly as switching *to* Claude drops it: the panel stopped
        // showing it, so it must stop sending it.
        credential: null,
        complexity: 'complex'
      })
    })

    it('claims nothing about the machine before its binary state has answered', () => {
      // **"The query has not answered" and "the answer is no" are not the same
      // fact**, and collapsing them put the full red not-installed alarm on
      // screen for half a second on a machine that *has* Claude Code — the
      // default first visit for every agent on this engine, not an edge case.
      // Worse, the sentence names a remedy the user would satisfy by installing
      // something they already have (ux_rules rule 9, and rule 2's warning
      // about teaching people to skip alarms).
      // The state query, not PATH detection — which this engine stopped reading.
      claudeBinary = undefined
      render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
      expect(screen.queryByText(/not installed/i)).toBeNull()
      expect(screen.queryByText(/install failed/i)).toBeNull()
      expect(screen.queryByText(/could not be installed/)).toBeNull()
      // The row keeps its place and says only that it is still looking.
      expect(screen.getByText('Checking…')).toBeTruthy()
    })

    it('says nothing in the reserved line while detection is unanswered', () => {
      // Rather than the healthy sentence, which would assert an install just as
      // wrongly as the alarm denies one.
      // `unknown` on purpose: with the login probe unanswered the line is silent
      // for *that* reason, and this test would pass without checking anything.
      claudeAuth = { state: 'unknown', authMethod: null, subscriptionType: null, email: null }
      claudeBinary = undefined
      render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
      expect(screen.queryByText(/Claude Agent runs on Claude Code/)).toBeNull()
    })

    it('does not write back an engine value it does not recognise', () => {
      // The tolerant read, at the one layer that could turn a value a newer
      // tool wrote into one *this* build vouches for. Reading it as none and
      // clearing it is right: the agent falls to the default either way, and
      // echoing an unknown value back would be this desktop asserting it.
      render(<RuntimePanel agent={agent({ engine: 'future-engine' })} />)
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      const [vars] = save.mock.calls[0] as [{ runtime: { engine: string | null } }]
      expect(vars.runtime.engine).toBeNull()
    })
  })

  /**
   * A bare agent picks its runtime like any other; only the destination differs.
   * The panel used to be a second, control-less component for this kind, so the
   * assertions here are that the controls exist at all, that they write through
   * the channel with no stamp in it, and that the manifest one is left alone.
   */
  describe('a bare agent', () => {
    it('edits its runtime with no stamp to guard the write', () => {
      render(<RuntimePanel agent={bareAgent(null)} />)
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      expect(save).not.toHaveBeenCalled()
      const [vars] = saveBare.mock.calls[0] as [{ agentId: string; runtime: unknown }]
      expect(vars).toEqual({
        agentId: 'folder:external:r1:support',
        runtime: { engine: 'keep', credential: 'OpenAI', modelId: null, complexity: null }
      })
    })

    it('opens on the runtime it was given, exactly as a manifest one does', () => {
      render(<RuntimePanel agent={bareAgent({ credential: 'OpenAI', model: 'gpt-5' })} />)
      expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('OpenAI')
      expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('gpt-5')
    })

    it('says where the choice is kept, and claims no more than that', () => {
      render(<RuntimePanel agent={bareAgent(null)} />)
      expect(screen.getByText(/This choice is kept in Cinna, not in the folder/)).toBeTruthy()
      // Not "nothing is written to the folder": the Prompts tab is a live
      // editor over AGENT.md, one tab away (ux_rules rule 9).
      expect(screen.queryByText(/nothing is written to the folder/i)).toBeNull()
    })

    it('never claims the manifest went stale — there is no manifest', () => {
      writeFails = true
      render(<RuntimePanel agent={bareAgent(null)} />)
      fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
      expect(screen.getByText('Could not save this agent’s local state.')).toBeTruthy()
      expect(screen.queryByText(/cinna-agent.json changed on disk/)).toBeNull()
    })
  })
})

describe('a manifest engine this build cannot run', () => {
  // `runtime.engine` is a preference, never refused: the agent runs on
  // OpenCode, so Runs on shows what runs and the file's value is told behind
  // the (?) beside the label.
  it('selects what actually runs, and names the preference only in the tip', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'gemini', credential: 'OpenAI' })} />)
    const runsOn = screen.getByLabelText('Runs on') as HTMLSelectElement
    expect(runsOn.value).toBe('OpenAI')
    expect(screen.queryByRole('option', { name: /gemini/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'About Runs on' }))
    expect(screen.getByText('cinna-agent.json asks for gemini; this version runs it on OpenCode.')).toBeTruthy()
    expect((screen.getByRole('option', { name: 'Claude Agent' }) as HTMLOptionElement).disabled).toBe(false)
    expect((screen.getByLabelText('Work complexity') as HTMLSelectElement).disabled).toBe(false)
    expect(screen.queryByText(/Unsupported/)).toBeNull()
    expect(screen.queryByText(/Update required/)).toBeNull()
  })

  it('selects what runs — OpenCode on the fallback credential — when the file names no credential', () => {
    // Not "Default runtime (Claude Agent)": the agent runs on OpenCode, and
    // selecting Default made picking it a no-op, so gemini could not be dropped.
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'gemini' })} />)
    const runsOn = screen.getByLabelText('Runs on') as HTMLSelectElement
    expect(runsOn.selectedOptions[0]?.textContent).toBe('OpenCode (Anthropic)')
    expect(runsOn.selectedOptions[0]?.disabled).toBe(true)
    expect(screen.getByRole('option', { name: 'Default runtime (Claude Agent)' })).toBeTruthy()
  })

  it('drops the engine when Runs on picks Default runtime, and says it dropped it', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'gemini' })} />)
    const runsOn = screen.getByLabelText('Runs on') as HTMLSelectElement
    // A browser fires no change for the option already selected (jsdom does),
    // so Default must not be the one selected or picking it does nothing.
    expect(runsOn.value).not.toBe('')
    fireEvent.change(runsOn, { target: { value: '' } })
    const [vars] = save.mock.calls[0] as [{ runtime: unknown }]
    expect(vars.runtime).toMatchObject({ engine: null, credential: null })
    expect(screen.getByText(/Dropped engine “gemini”\./)).toBeTruthy()
  })

  it('has no tip for an engine it knows', () => {
    render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
    expect(screen.queryByRole('button', { name: 'About Runs on' })).toBeNull()
  })

  it('keeps the engine through a change of work complexity', () => {
    // Mutation: send `declaredEngine` (null here) instead of "keep" and main
    // erases `gemini` from the file on an unrelated save.
    render(<RuntimePanel agent={agent({ engine: 'gemini' })} />)
    fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'complex' } })
    const [vars] = save.mock.calls[0] as [{ runtime: { engine: unknown; complexity: unknown } }]
    expect(vars.runtime.engine).toBe('keep')
    expect(vars.runtime.complexity).toBe('complex')
  })

  it('replaces the engine when Runs on picks a credential, and says it dropped it', () => {
    render(<RuntimePanel agent={agent({ engine: 'gemini' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
    const [vars] = save.mock.calls[0] as [{ runtime: unknown }]
    expect(vars.runtime).toMatchObject({ engine: null, credential: 'OpenAI' })
    expect(screen.getByText(/Dropped engine “gemini”\./)).toBeTruthy()
  })

  it('replaces the engine when Runs on picks Claude Agent, and says it dropped it', () => {
    render(<RuntimePanel agent={agent({ engine: 'gemini' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'engine:claude' } })
    const [vars] = save.mock.calls[0] as [{ runtime: unknown }]
    expect(vars.runtime).toMatchObject({ engine: 'claude', credential: null })
    expect(screen.getByText(/Dropped engine “gemini”\./)).toBeTruthy()
  })

  it('summarises it as the OpenCode agent it runs as, not the machine default', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'gemini', credential: 'Anthropic', model: 'claude-sonnet-4-5' })} compact />)
    expect(screen.getByText('OpenCode with Anthropic')).toBeTruthy()
    expect(screen.getByTitle('Model: Claude Sonnet 4.5')).toBeTruthy()
    expect(screen.queryByText(/Unsupported runtime/)).toBeNull()
    expect(screen.queryByText('Update required')).toBeNull()
    expect(screen.queryByText(/Claude Agent/)).toBeNull()
  })

  it('does not wait for the machine default to know it runs on OpenCode', () => {
    defaultRuntime = undefined
    render(<RuntimePanel agent={agent({ engine: 'some-future-engine' })} compact />)
    expect(screen.queryByText('Loading runtime…')).toBeNull()
    expect(screen.getByText(/^OpenCode/)).toBeTruthy()
  })
})


/**
 * The file and the app (`drafts/runtime_engine_conflict`). The v0.12 report: a
 * file pinning `engine: "opencode"` on a Claude-default machine showed
 * "Default runtime (Claude Agent)" while every turn ran on OpenCode, and
 * picking Default kept the engine, so nothing in the panel could get out.
 */
describe('Runs on against the file (stored choice)', () => {
  type Sent = { runtime: Record<string, unknown> }
  const sent = (index = 0): Record<string, unknown> => (save.mock.calls[index] as [Sent])[0].runtime

  it('shows an OpenCode pin with no credential as OpenCode, not as the Default runtime', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'opencode', complexity: 'complex' }, { unrecorded: true })} />)
    const runsOn = screen.getByLabelText('Runs on') as HTMLSelectElement
    expect(runsOn.value).not.toBe('')
    expect(runsOn.selectedOptions[0]?.textContent).toBe('OpenCode (Anthropic)')
    expect(screen.getByRole('option', { name: 'Default runtime (Claude Agent)' })).toBeTruthy()
  })

  it('removes the engine and records the Default choice when Default runtime is picked', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'opencode', complexity: 'complex' }, { unrecorded: true })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: '' } })
    expect(sent()).toMatchObject({ engine: null, credential: null, complexity: 'complex', runsOn: { kind: 'default' } })
  })

  it('drops a bare model, with a note, when Default runtime is not OpenCode', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ model: 'gpt-5' }, { unrecorded: true })} />)
    const runsOn = screen.getByLabelText('Runs on') as HTMLSelectElement
    expect(runsOn.selectedOptions[0]?.textContent).toBe('OpenCode (Anthropic)')
    fireEvent.change(runsOn, { target: { value: '' } })
    expect(sent()).toMatchObject({ engine: null, credential: null, modelId: null, runsOn: { kind: 'default' } })
    expect(screen.getByText(/^Dropped “.+” — Claude Agent runs on /)).toBeTruthy()
  })

  it('keeps a bare model when Default runtime is OpenCode', () => {
    // A model no registry lists is hand-written, so the credential change keeps it too.
    render(<RuntimePanel agent={agent({ credential: 'OpenAI', model: 'my-own-model' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: '' } })
    expect(sent()).toMatchObject({ engine: null, credential: null, modelId: 'my-own-model', runsOn: { kind: 'default' } })
  })

  it('records the pick on every Runs-on choice', () => {
    render(<RuntimePanel agent={agent({ complexity: 'simple' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'engine:claude' } })
    expect(sent(0).runsOn).toEqual({ kind: 'engine', engine: 'claude' })
    cleanup()
    save.mockClear()
    render(<RuntimePanel agent={agent({ complexity: 'simple' })} />)
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'OpenAI' } })
    expect(sent(0).runsOn).toEqual({ kind: 'credential', name: 'OpenAI' })
  })

  it('records no choice for a complexity change', () => {
    render(<RuntimePanel agent={agent({ complexity: 'simple' })} />)
    fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'complex' } })
    expect(sent()).not.toHaveProperty('runsOn')
  })

  it('selects the stored choice over the file, and edits complexity against the file', () => {
    // File: OpenCode on OpenAI. Stored: Default runtime (Claude Agent). Launch
    // follows the choice; a tier change must still write the file's own
    // credential back, not the choice's absence of one.
    defaultRuntime = { engine: 'claude' }
    const file = { credential: 'OpenAI', complexity: 'simple' }
    render(<RuntimePanel agent={agent(file, {
      effective: { complexity: 'simple' },
      resolved: {
        engine: 'claude', credentialId: null, source: 'choice', choice: { kind: 'default' },
        conflict: {
          kind: 'choice',
          file: { engine: 'opencode', credentialName: 'OpenAI', modelId: 'gpt-5' },
          app: { engine: 'claude', credentialName: null, modelId: 'sonnet' }
        }
      }
    })} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'complex' } })
    expect(sent()).toMatchObject({ engine: 'keep', credential: 'OpenAI', complexity: 'complex' })
    expect(sent()).not.toHaveProperty('runsOn')
  })

  it('selects a stored OpenCode engine choice as OpenCode', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'opencode' }, {
      resolved: { engine: 'opencode', credentialId: null, source: 'choice', choice: { kind: 'engine', engine: 'opencode' }, conflict: null }
    })} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).selectedOptions[0]?.textContent).toBe('OpenCode (Anthropic)')
  })
})

describe('the conflict block', () => {
  const CHOICE = {
    engine: 'claude', credentialId: null, source: 'choice', choice: { kind: 'default' },
    conflict: {
      kind: 'choice',
      file: { engine: 'opencode', credentialName: 'Anthropic', modelId: 'claude-sonnet-4-5' },
      app: { engine: 'claude', credentialName: null, modelId: 'opus' }
    }
  } as const
  const UNRECORDED = {
    engine: 'opencode', credentialId: null, source: 'file', choice: null,
    conflict: {
      kind: 'unrecorded',
      file: { engine: 'opencode', credentialName: 'Anthropic', modelId: null },
      app: { engine: 'claude', credentialName: null, modelId: 'opus' }
    }
  } as const
  const conflictAgent = (resolved: typeof CHOICE | typeof UNRECORDED, file: Record<string, string>, effective: Record<string, string> | null = file) =>
    agent(file, { effective, resolved: resolved as unknown as LocalAgentResolvedRuntime })

  const block = (): HTMLElement => {
    const found = document.querySelector<HTMLElement>('[data-runtime-conflict]')
    if (!found) throw new Error('no conflict block')
    return found
  }
  /** The panel's reserved line: the first child after the grid with a fixed h-4. */
  const reservedLine = (): HTMLElement => document.querySelector<HTMLElement>('section[aria-label="Runs with"] > div.mt-2.h-4')!

  it('says what the file asks for and what runs, naming the models, with Update file and Use OpenCode', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={conflictAgent(CHOICE, { engine: 'opencode', model: 'claude-sonnet-4-5', complexity: 'complex' }, { complexity: 'complex' })} />)
    // The short form in the block; the whole sentence, naming the file, as its title and description.
    const line = screen.getByText('File asks for OpenCode (Claude Sonnet 4.5); runs on Claude Agent.')
    expect(block().contains(line)).toBe(true)
    expect(line.getAttribute('title')).toBe('cinna-agent.json asks for OpenCode (Claude Sonnet 4.5); this agent runs on Claude Agent (opus).')
    expect(line.getAttribute('aria-description')).toBe(line.getAttribute('title'))
    fireEvent.click(screen.getByRole('button', { name: 'Update file' }))
    expect(resolveConflict.mock.calls[0][0]).toEqual({ agentId: 'folder:a', action: 'update_file', stamp: { size: 1, mtimeMs: 1 } })
    fireEvent.click(screen.getByRole('button', { name: 'More ways to settle the runtime' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use OpenCode' }))
    expect(resolveConflict.mock.calls[1][0]).toMatchObject({ action: 'use_file' })
  })

  it('offers Use Default and Keep OpenCode for a pin the app never chose', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={conflictAgent(UNRECORDED, { engine: 'opencode' })} />)
    expect(screen.getByText('File pins OpenCode; Default is Claude Agent.').getAttribute('title'))
      .toBe('cinna-agent.json pins OpenCode; your Default runtime is Claude Agent (opus).')
    fireEvent.click(screen.getByRole('button', { name: 'Use Default' }))
    expect(resolveConflict.mock.calls[0][0]).toMatchObject({ action: 'use_default' })
    fireEvent.click(screen.getByRole('button', { name: 'More ways to settle the runtime' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Keep OpenCode' }))
    expect(resolveConflict.mock.calls[1][0]).toMatchObject({ action: 'use_file' })
  })

  it('draws its actions with the composer’s notice buttons, not the line’s', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={conflictAgent(UNRECORDED, { engine: 'opencode' })} />)
    for (const name of ['Use Default', 'More ways to settle the runtime']) {
      const classes = screen.getByRole('button', { name }).className.split(' ')
      expect(classes).toEqual(expect.arrayContaining(['composer-notice-button', 'composer-notice-button-primary']))
      expect(classes).not.toContain('h-4')
    }
  })

  it('keeps the conflict off the reserved line', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={conflictAgent(CHOICE, { engine: 'opencode', complexity: 'complex' }, { complexity: 'complex' })} />)
    const line = reservedLine()
    expect(line).toBeTruthy()
    expect(line.textContent).not.toMatch(/File asks for/)
    expect(line.contains(screen.getByRole('button', { name: 'Update file' }))).toBe(false)
  })

  it('pins the actions to the block’s end, and a refusal keeps them where they were', () => {
    defaultRuntime = { engine: 'claude' }
    resolveConflict.mockImplementation((_input: unknown, options: { onSuccess: (outcome: unknown) => void }) =>
      options.onSuccess({ ok: false, code: 'manifest_modified', name: 'KitError', message: 'changed' }))
    render(<RuntimePanel agent={conflictAgent(UNRECORDED, { engine: 'opencode' })} />)
    const primary = screen.getByRole('button', { name: 'Use Default' })
    const group = primary.closest<HTMLElement>('[data-conflict-actions]')!
    expect(group.className.split(' ')).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0']))
    expect(group.contains(screen.getByRole('button', { name: 'More ways to settle the runtime' }))).toBe(true)
    // A refusal stands in for the sentence; the same buttons, in the same group, still pinned.
    fireEvent.click(primary)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('cinna-agent.json just changed — check this again.')
    expect(block().contains(alert)).toBe(true)
    expect(alert.nextElementSibling).toBe(group)
    expect(screen.getByRole('button', { name: 'Use Default' })).toBe(primary)
    expect(group.className.split(' ')).toContain('ml-auto')
  })

  it('waits while the agent’s turn runs, and says so', () => {
    defaultRuntime = { engine: 'claude' }
    activeSessions = [{ agentId: 'folder:a', chatId: 'c1', title: null }]
    render(<RuntimePanel agent={conflictAgent(UNRECORDED, { engine: 'opencode' })} />)
    const button = screen.getByRole('button', { name: 'Use Default' })
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(button.getAttribute('title')).toBe('Wait for this agent’s turn to finish.')
    expect(screen.getByRole('button', { name: 'More ways to settle the runtime' }).getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(button)
    expect(resolveConflict).not.toHaveBeenCalled()
  })

  it('keeps its place as an inert note once the answer lands, until the next edit', () => {
    defaultRuntime = { engine: 'claude' }
    resolveConflict.mockImplementation((_input: unknown, options: { onSuccess: (outcome: unknown) => void }) =>
      options.onSuccess({ ok: true, note: 'Dropped “claude-sonnet-4-5”.' }))
    const file = { engine: 'opencode', complexity: 'complex' }
    const view = render(<RuntimePanel agent={conflictAgent(CHOICE, file, { complexity: 'complex' })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Update file' }))
    // Main answered; the agent comes back with no conflict.
    const settled = { ...CHOICE, conflict: null } as unknown as typeof CHOICE
    view.rerender(<RuntimePanel agent={conflictAgent(settled, { complexity: 'complex' })} />)
    expect(block().getAttribute('data-runtime-conflict')).toBe('settled')
    expect(block().hasAttribute('inert')).toBe(true)
    expect(block().textContent).toBe('\u00a0Dropped “claude-sonnet-4-5”.')
    // Said once: not on the reserved line as well.
    expect(reservedLine().textContent).not.toMatch(/Dropped/)
    expect(screen.queryByRole('button', { name: 'Update file' })).toBeNull()
    // The panel's next edit puts it away.
    fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'simple' } })
    expect(document.querySelector('[data-runtime-conflict]')).toBeNull()
  })

  it('says what changed when the answer dropped nothing', () => {
    defaultRuntime = { engine: 'claude' }
    resolveConflict.mockImplementation((_input: unknown, options: { onSuccess: (outcome: unknown) => void }) =>
      options.onSuccess({ ok: true }))
    const view = render(<RuntimePanel agent={conflictAgent(UNRECORDED, { engine: 'opencode' })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use Default' }))
    const settled = { ...UNRECORDED, source: 'choice', choice: { kind: 'default' }, conflict: null } as unknown as typeof UNRECORDED
    view.rerender(<RuntimePanel agent={conflictAgent(settled, {})} />)
    expect(block().textContent).toContain('Follows the Default runtime now.')
  })

  it('is absent with no conflict', () => {
    defaultRuntime = { engine: 'claude' }
    render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} />)
    expect(document.querySelector('[data-runtime-conflict]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'More ways to settle the runtime' })).toBeNull()
  })

  it('locks the model and effort while a stored choice disagrees, and leaves complexity editable', () => {
    // The running side is Claude with its list known, so nothing but the conflict disables these.
    defaultRuntime = { engine: 'claude' }
    advanced = true
    cliCatalogs = { ...cliCatalogs, claude: CLAUDE_CATALOG }
    render(<RuntimePanel agent={conflictAgent(CHOICE, { engine: 'opencode', model: 'opus', effort: 'high' }, null)} />)
    expect((screen.getByLabelText('Model') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByRole('checkbox', { name: /Advanced/ }) as HTMLInputElement).disabled).toBe(true)
    cleanup()
    advanced = false
    render(<RuntimePanel agent={conflictAgent(CHOICE, { engine: 'opencode', complexity: 'simple' }, { complexity: 'simple' })} />)
    expect((screen.getByLabelText('Work complexity') as HTMLSelectElement).disabled).toBe(false)
  })

  it('describes the side that runs on the line and the badge, not the file’s model', () => {
    // File: OpenCode on Anthropic with claude-sonnet-4-5, which Claude Code's
    // list lacks. Stored: Claude Agent, which runs on its own default. Judging
    // the file's model would say "Model no longer offered — choose another"
    // and send the user to a Model select the conflict has locked.
    defaultRuntime = { engine: 'claude' }
    cliCatalogs = { ...cliCatalogs, claude: CLAUDE_CATALOG }
    claudeAuth = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: null, email: null }
    const file = { engine: 'opencode', credential: 'Anthropic', model: 'claude-sonnet-4-5' }
    const resolved = {
      engine: 'claude', credentialId: null, source: 'choice', choice: { kind: 'engine', engine: 'claude' },
      conflict: {
        kind: 'choice',
        file: { engine: 'opencode', credentialName: 'Anthropic', modelId: 'claude-sonnet-4-5' },
        app: { engine: 'claude', credentialName: null, modelId: null }
      }
    } as unknown as LocalAgentResolvedRuntime
    const conflicted = agent(file, { effective: { engine: 'claude' }, resolved })
    render(<RuntimePanel agent={conflicted} />)
    const line = reservedLine().textContent ?? ''
    expect(line).toMatch(/^Claude Agent runs on your own Claude Code login, on /)
    expect(line).not.toMatch(/claude-sonnet-4-5|Sonnet 4\.5/)
    expect(screen.queryByText('Model no longer offered — choose another.')).toBeNull()
    cleanup()
    render(<RuntimePanel agent={conflicted} compact />)
    expect(screen.queryByText('Model unavailable')).toBeNull()
  })

  it('does not bring an answered agent’s note back after another agent', () => {
    defaultRuntime = { engine: 'claude' }
    resolveConflict.mockImplementation((_input: unknown, options: { onSuccess: (outcome: unknown) => void }) =>
      options.onSuccess({ ok: true }))
    const settled = { ...UNRECORDED, source: 'choice', choice: { kind: 'default' }, conflict: null } as unknown as typeof UNRECORDED
    const view = render(<RuntimePanel agent={conflictAgent(UNRECORDED, { engine: 'opencode' })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use Default' }))
    view.rerender(<RuntimePanel agent={conflictAgent(settled, {})} />)
    expect(block().getAttribute('data-runtime-conflict')).toBe('settled')
    // The page shows another agent in the same panel, then this one again.
    view.rerender(<RuntimePanel agent={{ ...conflictAgent(settled, {}), id: 'folder:b' }} />)
    expect(document.querySelector('[data-runtime-conflict]')).toBeNull()
    view.rerender(<RuntimePanel agent={conflictAgent(settled, {})} />)
    expect(document.querySelector('[data-runtime-conflict]')).toBeNull()
  })

  it('stands beside an engine that cannot run, which keeps the reserved line', () => {
    defaultRuntime = { engine: 'claude' }
    claudeBinary = { state: 'failed', error: 'Could not download Claude Code.' }
    render(<RuntimePanel agent={conflictAgent(CHOICE, { engine: 'opencode' }, null)} />)
    expect(reservedLine().textContent).not.toMatch(/File asks for/)
    expect(reservedLine().textContent).not.toBe('')
    expect(block().contains(screen.getByRole('button', { name: 'Update file' }))).toBe(true)
  })
})

describe('runtime badges on the agent chat page', () => {
  it('names a verified Claude subscription and the selected model without editing controls', () => {
    claudeAuth = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: 'max', email: 'me@example.com' }
    render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'complex' })} compact />)
    expect(screen.getByText('Claude Agent with subscription')).toBeTruthy()
    expect(screen.getByText('opus')).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(save).not.toHaveBeenCalled()
  })
  it('does not claim a subscription when authentication is unknown', () => {
    claudeAuth = undefined
    render(<RuntimePanel agent={agent({ engine: 'claude' })} compact />)
    expect(screen.getByText('Claude Agent')).toBeTruthy()
    expect(screen.queryByText(/with subscription/)).toBeNull()
  })
  it('uses the same credential and model as the full form', () => {
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5' })} compact />)
    expect(screen.getByText('OpenCode with Anthropic')).toBeTruthy()
    expect(screen.getByTitle('Model: Claude Sonnet 4.5')).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
  })
  describe('an AI credential another profile provisioned', () => {
    const alice = { key: 'k-a', userId: 'u-a', name: 'Alice Smith', email: 'alice@corp.com', host: 'core.corp', reason: 'signed_out', current: false, credentials: 0, aiCredential: true }
    beforeEach(() => { accountAnswer.data = undefined; accountAnswer.isError = false; accountAnswer.asked = [] })
    it('names that account, as the composer does, instead of "AI credential needed"', () => {
      accountAnswer.data = { accounts: [alice] }
      render(<RuntimePanel agent={agent({ credential: 'Team key' })} compact />)
      const badge = screen.getByText('Alice is signed out')
      expect(badge.getAttribute('title')).toBe('Alice is signed out: its AI credential comes from that account. (Alice Smith <alice@corp.com> core.corp)')
      expect(screen.queryByText('AI credential needed')).toBeNull()
    })
    it('says the same on the full panel’s status line, with the same action, instead of "not configured"', async () => {
      accountAnswer.data = { accounts: [alice] }
      render(<RuntimePanel agent={agent({ credential: 'Team key' })} />)
      const line = screen.getByText('Alice is signed out')
      expect(line.className).toContain('--color-warning')
      expect(screen.queryByText(/not configured on this machine|No AI credential/)).toBeNull()
      // The composer's button, whose refusal stands in for the label, cause first.
      fireEvent.click(screen.getByRole('button', { name: 'Switch to Alice' }))
      await waitFor(() => expect(switchLogin).toHaveBeenCalledWith({ userId: 'u-a' }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toBe('Switch failed: The profile could not be opened here.')
      expect(alert.getAttribute('title')).toBe('Couldn’t switch to Alice Smith <alice@corp.com> core.corp: The profile could not be opened here.')
    })
    it('keeps the full panel’s status line silent until main has answered', () => {
      const view = render(<RuntimePanel agent={agent({ credential: 'Team key' })} />)
      expect(screen.queryByText(/not configured on this machine/)).toBeNull()
      accountAnswer.data = { accounts: [] }
      view.rerender(<RuntimePanel agent={agent({ credential: 'Team key' })} />)
      expect(screen.getByText(/not configured on this machine/)).toBeTruthy()
    })
    it('waits for main’s answer, and says "needed" once it names no account or fails', () => {
      const view = render(<RuntimePanel agent={agent({ credential: 'Team key' })} compact />)
      expect(screen.queryByText('AI credential needed')).toBeNull()
      accountAnswer.data = { accounts: [] }
      view.rerender(<RuntimePanel agent={agent({ credential: 'Team key' })} compact />)
      expect(screen.getByText('AI credential needed')).toBeTruthy()
      accountAnswer.data = undefined
      accountAnswer.isError = true
      view.rerender(<RuntimePanel agent={agent({ credential: 'Team key' })} compact />)
      expect(screen.getByText('AI credential needed')).toBeTruthy()
    })
    it('asks only when the summary would say the credential is needed', () => {
      render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} compact />)
      expect(accountAnswer.asked.every((id) => id === null)).toBe(true)
    })
  })
})


describe('Codex runtime', () => {
  it('selects Codex, clears the credential/model, and preserves complexity', () => {
    codexInstalled = true
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', complexity: 'complex' })} />)
    runtimeSetup.mockClear()
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'engine:codex' } })
    expect((save.mock.calls[0][0] as { runtime: unknown }).runtime).toMatchObject({ engine: 'codex', credential: null, modelId: null, complexity: 'complex' })
    // A pick is a gesture: main checks the sign-in (and signs in on a definite
    // "no"), but never installs from here.
    expect(runtimeSetup).toHaveBeenCalledWith('codex', { install: false })
  })
  it('runs without a provider catalogue and explains reasoning effort', () => {
    codexInstalled = true
    models = undefined
    providers = []
    render(<RuntimePanel agent={agent({ engine: 'codex', complexity: 'complex' })} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('engine:codex')
    expect(screen.getByText(/high reasoning effort/)).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: /Advanced/ })).toBeTruthy()
    expect((screen.getByLabelText('Work complexity') as HTMLSelectElement).disabled).toBe(false)
  })
  it('shows the login remedy, and keeps an explicitly selected Codex visible when its install failed', () => {
    codexBinary = { state: 'ready', path: '/data/runtimes/codex-0.167.0/codex', source: 'managed', version: 'codex-cli 0.167.0' }
    codexAuth = { state: 'logged_out' }
    const view = render(<RuntimePanel agent={agent({ engine: 'codex' })} />)
    expect(screen.getByText('Codex is not logged in.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(loginStart).toHaveBeenCalledTimes(1)
    expect(loginEngines).toContain('codex')
    codexBinary = { state: 'failed', error: 'The downloaded Codex did not match its expected checksum.' }
    view.rerender(<RuntimePanel agent={agent({ engine: 'codex' })} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('engine:codex')
    // The remedy is Cinna's own retry. 'Install it' would send the user to put
    // a codex on their PATH, which no spawned session runs on.
    expect(screen.getByText(/Try again in Settings → Agents → Runtime: Codex could not be installed/)).toBeTruthy()
    expect(screen.queryByText(/Codex CLI is needed/)).toBeNull()
    // The Engine cell agrees with the sentence beside it: Cinna installs this
    // CLI, so "Not installed" would name a step the user never had.
    expect(screen.getByText('Install failed')).toBeTruthy()
    expect(screen.queryByText('Not installed')).toBeNull()
  })
  it('raises no alarm on a machine with no codex on PATH: the managed CLI is what runs', () => {
    // Mutation: read PATH detection again and this machine — no `codex`
    // installed, nothing fetched yet — is told in red to install a CLI, and the
    // Codex option disappears from the picker for every agent not already on it.
    codexInstalled = false
    codexBinary = { state: 'unresolved' }
    const view = render(<RuntimePanel agent={agent({ engine: 'codex' })} />)
    expect(screen.queryByText(/is needed|could not be installed|Not installed/)).toBeNull()
    expect(screen.getByText('Codex 0.167.0 managed')).toBeTruthy()
    view.unmount()
    render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
    expect(screen.getByLabelText('Runs on').querySelector('option[value="engine:codex"]')).not.toBeNull()
  })
  it('names an explicit Codex path by its own version, not the pin', () => {
    codexBinary = { state: 'ready', path: '/opt/codex', source: 'configured', version: 'codex-cli 0.156.0' }
    render(<RuntimePanel agent={agent({ engine: 'codex' })} />)
    // `codexVersionLabel`, the Settings picker's words — Claude's twin already
    // read "2.1.300 unverified" here.
    expect(screen.getByText('Codex 0.156.0 unverified')).toBeTruthy()
    expect(screen.queryByText(/managed/)).toBeNull()
  })
  it('does not call a saved, unchecked Codex path "managed"', () => {
    // Mutation: build the label inline again and this reads `0.167.0 managed`.
    runtimePaths = { localAgentsCodexPath: '/opt/codex' }
    codexBinary = { state: 'unresolved' }
    render(<RuntimePanel agent={agent({ engine: 'codex' })} />)
    expect(screen.getByText('Codex unverified')).toBeTruthy()
    expect(screen.queryByText(/managed/)).toBeNull()
  })
})

describe('Antigravity runtime', () => {
  const READY = { state: 'ready', path: '/data/runtimes/antigravity-1.3.0/agy_acp_server.par', source: 'managed', version: null }

  it('is offered beside Codex, and selecting it clears the credential and model and keeps complexity', () => {
    render(<RuntimePanel agent={agent({ credential: 'Anthropic', model: 'claude-sonnet-4-5', complexity: 'complex' })} />)
    runtimeSetup.mockClear()
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'engine:antigravity' } })
    expect((save.mock.calls[0][0] as { runtime: unknown }).runtime).toMatchObject({ engine: 'antigravity', credential: null, modelId: null, complexity: 'complex' })
    expect(runtimeSetup).toHaveBeenCalledWith('antigravity', { install: false })
  })

  it('names the managed pin in the Engine cell and says it runs on the Google login', () => {
    antigravityBinary = READY
    models = undefined
    providers = []
    cliCatalogs.antigravity = AGY_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'antigravity', model: 'gemini-4-hydrogen-high' })} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('engine:antigravity')
    expect(screen.getByText(/^Antigravity \S+ managed$/)).toBeTruthy()
    expect(screen.getByText('Antigravity uses your Google login, on Gemini 4 Hydrogen (High).')).toBeTruthy()
    // No effort: Antigravity offers none, so no second select.
    expect(screen.queryByLabelText('Effort')).toBeNull()
    expect(screen.queryByRole('button', { name: 'About Antigravity’s terms' })).toBeNull()
  })

  it('leads a signed-out line with Log in and the terms (?) beside it, and logs in to Antigravity', () => {
    antigravityBinary = READY
    antigravityAuth = { state: 'logged_out' }
    render(<RuntimePanel agent={agent({ engine: 'antigravity' })} />)
    const line = screen.getByText('Antigravity is not logged in.').parentElement!
    // Inside the reserved h-4 line, beside Log in — not a row of its own under it.
    expect(line.className).toContain('h-4')
    expect(line.contains(screen.getByRole('button', { name: 'About Antigravity’s terms' }))).toBe(true)
    expect(line.contains(screen.getByRole('button', { name: 'Log in' }))).toBe(true)
    expect(screen.queryByText(/Google’s software/)).toBeNull()
    // Before Log in, whose spinner widens it while the sign-in runs.
    expect(screen.getByRole('button', { name: 'About Antigravity’s terms' }).compareDocumentPosition(screen.getByRole('button', { name: 'Log in' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(loginStart).toHaveBeenCalledTimes(1)
    expect(loginEngines).toContain('antigravity')
  })

  it('keeps the terms (?) while the sign-in runs, so pressing Log in moves nothing', () => {
    antigravityBinary = READY
    antigravityAuth = { state: 'logged_out' }
    loginPending = true
    loginPhase = 'waiting'
    render(<RuntimePanel agent={agent({ engine: 'antigravity' })} />)
    expect(screen.getByText('Waiting for sign-in in your browser…')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'About Antigravity’s terms' })).toBeTruthy()
  })

  it('names the model a work complexity runs in the status line, and the server default without one', () => {
    antigravityBinary = READY
    antigravityAuth = { state: 'logged_in' }
    const view = render(<RuntimePanel agent={agent({ engine: 'antigravity', complexity: 'simple' })} />)
    expect(screen.getByText('Antigravity uses your Google login, on Gemini 4 Hydrogen (low).')).toBeTruthy()
    view.unmount()
    render(<RuntimePanel agent={agent({ engine: 'antigravity' })} />)
    expect(screen.getByText('Antigravity uses your Google login, on Gemini 4 Hydrogen (high).')).toBeTruthy()
    // The empty tier option names what it runs, like Codex's "Default (medium effort)".
    expect(screen.getByRole('option', { name: 'Default (Hydrogen high)' })).toBeTruthy()
  })

  it('names the tier’s model on the chat-page badge, and an explicit model over the tier', () => {
    antigravityBinary = READY
    antigravityAuth = { state: 'logged_in' }
    const view = render(<RuntimePanel agent={agent({ engine: 'antigravity', complexity: 'medium' })} compact />)
    expect(screen.getByText('Gemini 4 Hydrogen (medium)')).toBeTruthy()
    expect(screen.queryByText('Default model')).toBeNull()
    view.unmount()
    render(<RuntimePanel agent={agent({ engine: 'antigravity', model: 'gemini-3-pro', complexity: 'medium' })} compact />)
    expect(screen.getByText('gemini-3-pro')).toBeTruthy()
  })

  it('keeps a failed install selectable, marked, with Cinna’s own retry named', () => {
    antigravityBinary = { state: 'failed', error: 'offline' }
    render(<RuntimePanel agent={agent({ engine: 'antigravity' })} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('engine:antigravity')
    expect(screen.getByRole('option', { name: 'Antigravity (install failed)' })).toBeTruthy()
    expect(screen.getByText(/Try again in Settings → Agents → Runtime: Antigravity could not be installed/)).toBeTruthy()
    expect(screen.getByText('Install failed')).toBeTruthy()
  })

  it('names Antigravity as the machine default on an agent that names nothing', () => {
    defaultRuntime = { engine: 'antigravity' }
    antigravityBinary = READY
    render(<RuntimePanel agent={agent(null)} />)
    expect(screen.getByRole('option', { name: 'Default runtime (Antigravity)' })).toBeTruthy()
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('')
    expect(screen.getByText('Antigravity uses your Google login, on Gemini 4 Hydrogen (high).')).toBeTruthy()
  })
})

it('names the machine default separately from a pinned Codex runtime', () => {
  codexInstalled = true
  render(<RuntimePanel agent={agent({ engine: 'codex' })} />)
  const picker = screen.getByLabelText('Runs on') as HTMLSelectElement
  expect(picker.value).toBe('engine:codex')
  expect(picker.querySelector('option[value=""]')?.textContent).not.toContain('Codex')
})

describe('Advanced on the CLI runtimes', () => {
  const runtimeSaved = (): Record<string, unknown> => {
    const [vars] = save.mock.calls[0] as [{ runtime: Record<string, unknown> }]
    const { engine: _engine, ...rest } = vars.runtime
    void _engine
    return rest
  }
  const LOGGED_IN = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: null, email: null }
  beforeEach(() => {
    models = undefined
    providers = []
    claudeAuth = LOGGED_IN
    codexBinary = { state: 'ready', path: '/data/codex', source: 'managed', version: 'codex-cli 0.167.0' }
    antigravityBinary = { state: 'ready', path: '/data/agy', source: 'managed', version: null }
  })

  it('lists the tool’s models verbatim, its own default as one of them, and the chosen model’s own efforts', () => {
    cliCatalogs.claude = { ...CLAUDE_CATALOG, models: CLAUDE_CATALOG.models.map((m) => m.id === 'default' ? { ...m, description: 'Opus 5.5' } : m) }
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'opus' })} />)
    const model = screen.getByLabelText('Model') as HTMLSelectElement
    // Unset is Cinna's floor; the tool's `default` is a choice of its own, named as the tool's.
    expect([...model.options].map((option) => option.value)).toEqual(['', 'default', 'opus', 'fable', 'sonnet', 'haiku', 'claude-opus-4-6'])
    expect([...model.options].map((option) => option.textContent).slice(0, 2)).toEqual(['Not set — Sonnet 5', 'Claude Code default (Opus 5.5)'])
    expect([...model.options].map((option) => option.textContent)).toContain('Opus 4.6')
    expect(model.title).toBe('opus')
    const effort = screen.getByLabelText('Effort') as HTMLSelectElement
    expect([...effort.options].map((option) => option.value)).toEqual(['', 'low', 'high', 'max'])
    fireEvent.change(effort, { target: { value: 'high' } })
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'opus', complexity: null, effort: 'high' })
  })

  it('keeps an effort the new model offers, drops one it does not and says so, and drops it with the model', () => {
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'opus', effort: 'high' })} />)
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-4-6' } })
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'claude-opus-4-6', complexity: null, effort: 'high' })
    save.mockClear()
    // Mutation: keep the effort whatever the new model offers and Haiku is written with an effort it has no option for.
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'haiku' } })
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'haiku', complexity: null })
    expect(screen.getByText('Dropped “high” effort — Haiku 4.5 does not offer it.')).toBeTruthy()
  })

  it('offers no efforts for a model that has none, in the same disabled select', () => {
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'haiku' })} />)
    const effort = screen.getByLabelText('Effort') as HTMLSelectElement
    expect(effort.disabled).toBe(true)
    expect([...effort.options].map((option) => option.value)).toEqual([''])
  })

  it('keeps one footprint while the list loads: both selects, disabled, and the line says so', () => {
    cliCatalogs.claude = undefined
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'opus' })} />)
    const model = screen.getByLabelText('Model') as HTMLSelectElement
    expect(model.disabled).toBe(true)
    expect(model.options[0].textContent).toBe('Checking models…')
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).disabled).toBe(true)
    expect(screen.getByText('Checking Claude Code’s models…')).toBeTruthy()
  })

  it('says why the list is unavailable on the reserved line, with the same two disabled selects', () => {
    cliRefreshResult = { error: 'Claude Code could not be started to list its models.' }
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'opus' })} />)
    expect((screen.getByLabelText('Model') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('opus')
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).disabled).toBe(true)
    const line = screen.getByText('Couldn’t list Claude Code’s models.')
    expect(line.getAttribute('title')).toBe('Claude Code could not be started to list its models.')
    // Mutation: drop the Refresh button and a failed list waits ten minutes with nothing to press.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(refreshRetry).toHaveBeenCalledTimes(1)
  })

  it('does not convert a tier while the list is unknown, and keeps the reason on the line', () => {
    // Mutation: drop the unknown-list guard and Simple is pinned to `haiku` behind "Couldn't list…".
    cliRefreshResult = { error: 'Claude Code is not logged in.' }
    render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'simple' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(save).not.toHaveBeenCalled()
    expect(setSetting).toHaveBeenCalledWith({ key: 'localAgentsModelAdvanced', value: true })
    expect(screen.getByText('Couldn’t list Claude Code’s models.')).toBeTruthy()
  })

  it('converts a Codex tier only by its own session’s list, never the CLI cache', () => {
    cliCatalogs.codex = { ...CODEX_CATALOG, source: 'cli-cache' }
    render(<RuntimePanel agent={agent({ engine: 'codex', complexity: 'complex' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(save).not.toHaveBeenCalled()
    cleanup()
    render(<RuntimePanel agent={agent({ engine: 'codex', model: 'gpt-6-luna', effort: 'low' })} />)
    expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('disabled', true)
    // …and asks for a session's list so it can.
    expect(refreshWanted.at(-1)).toEqual(['codex', true])
  })

  it('spends the focus request once the list has settled with no Model select, and drops it when the panel goes', () => {
    // Mutation: keep waiting for a Model select and a later Advanced tick steals focus long after the click.
    cliCatalogs.claude = CLAUDE_CATALOG
    useUIStore.getState().setPendingRuntimeModelFocusId('folder:a')
    render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'simple' })} />)
    expect(useUIStore.getState().pendingRuntimeModelFocusId).toBeNull()
    cleanup()
    cliCatalogs.claude = undefined
    useUIStore.getState().setPendingRuntimeModelFocusId('folder:a')
    const { unmount } = render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'simple' })} />)
    // Still reading the list: it waits…
    expect(useUIStore.getState().pendingRuntimeModelFocusId).toBe('folder:a')
    unmount()
    // …and leaving the agent drops it.
    expect(useUIStore.getState().pendingRuntimeModelFocusId).toBeNull()
  })

  it('focuses the Model select when the composer’s Choose model asked for it', () => {
    cliCatalogs.claude = CLAUDE_CATALOG
    useUIStore.getState().setPendingRuntimeModelFocusId('folder:a')
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'claude-opus-4-1' })} />)
    expect(document.activeElement).toBe(screen.getByLabelText('Model'))
    expect(useUIStore.getState().pendingRuntimeModelFocusId).toBeNull()
  })

  it('asks main for the list when the picker shows and none is known, or the agent names a model; not for a fresh one', () => {
    // Mutation: drop the picker half of `wantCliRefresh` and an Advanced view over an unknown list never fetches one.
    advanced = true
    render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
    expect(refreshWanted.at(-1)).toEqual(['claude', true])
    cleanup()
    refreshWanted.length = 0
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
    expect(refreshWanted.at(-1)).toEqual(['claude', false])
    cleanup()
    refreshWanted.length = 0
    cliCatalogs.claude = { ...CLAUDE_CATALOG, updatedAt: Date.now() - 25 * 60 * 60 * 1000 }
    render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
    expect(refreshWanted.at(-1)).toEqual(['claude', true])
    cleanup()
    // The compact badge row shows no picker, but a named model with no list to judge it by still asks.
    refreshWanted.length = 0
    cliCatalogs.codex = UNAVAILABLE('codex')
    render(<RuntimePanel compact agent={agent({ engine: 'codex', model: 'gpt-6-luna' })} />)
    expect(refreshWanted.at(-1)).toEqual(['codex', true])
  })

  it('converts a Claude tier to its alias and back to the tier its family belongs to', () => {
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'simple' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'haiku', complexity: null })
    expect(screen.getByText('Pinned “Haiku 4.5” — what Simple ran on.')).toBeTruthy()
    cleanup()
    save.mockClear()
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'claude-opus-4-6' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: null, complexity: 'complex' })
    expect(screen.getByText('Switched to Complex — the tier “Opus 4.6” belongs to.')).toBeTruthy()
  })

  it('pins the tool’s default, and says so, when the tier’s model is no longer listed', () => {
    cliCatalogs.claude = { ...CLAUDE_CATALOG, models: CLAUDE_CATALOG.models.filter((model) => model.id !== 'haiku') }
    render(<RuntimePanel agent={agent({ engine: 'claude', complexity: 'simple' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'default', complexity: null })
    expect(screen.getByText('Pinned “Default (recommended)” — Claude Code no longer offers “haiku”, what Simple ran on.')).toBeTruthy()
  })

  it('converts a Codex tier to its default model at the tier’s effort, and back from a low/medium/high effort', () => {
    cliCatalogs.codex = CODEX_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'codex', complexity: 'complex' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'gpt-6-luna', complexity: null, effort: 'high' })
    expect(screen.getByText('Pinned “GPT-6-Luna” at high effort — what Complex ran on.')).toBeTruthy()
    cleanup()
    save.mockClear()
    render(<RuntimePanel agent={agent({ engine: 'codex', model: 'gpt-6-luna', effort: 'low' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: null, complexity: 'simple' })
  })

  it('asks Codex again when its list cannot name the default, for an agent on a tier too', () => {
    // Mutation: drop `cliDefaultUnknown` from `wantCliRefresh` and the tier never converts while turns keep the list fresh.
    cliCatalogs.codex = { ...CODEX_CATALOG, defaultModelId: 'gone', updatedAt: Date.now() }
    render(<RuntimePanel agent={agent({ engine: 'codex', complexity: 'medium' })} />)
    expect(refreshWanted.at(-1)).toEqual(['codex', true])
    cleanup()
    cliCatalogs.codex = { ...CODEX_CATALOG, updatedAt: Date.now() }
    render(<RuntimePanel agent={agent({ engine: 'codex', complexity: 'medium' })} />)
    expect(refreshWanted.at(-1)).toEqual(['codex', false])
  })

  it('converts an Antigravity tier to its thinking level and back', () => {
    cliCatalogs.antigravity = AGY_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'antigravity', complexity: 'medium' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: 'gemini-4-hydrogen-medium', complexity: null })
    cleanup()
    save.mockClear()
    render(<RuntimePanel agent={agent({ engine: 'antigravity', model: 'gemini-4-hydrogen-low' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(runtimeSaved()).toEqual({ credential: null, modelId: null, complexity: 'simple' })
  })

  it('drops a choice no tier describes when Advanced is unticked, keeping the engine, and says so', () => {
    // Mutation: restore the held-on checkbox and neither click writes anything.
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'fable' })} />)
    const checkbox = screen.getByRole('checkbox', { name: /Advanced/ })
    expect(checkbox).toHaveProperty('disabled', false)
    expect(checkbox.closest('label')?.title).toBe('No work complexity matches “Fable 5” — unticking drops it for Default.')
    fireEvent.click(checkbox)
    expect(save.mock.calls[0][0]).toMatchObject({ runtime: { engine: 'keep', credential: null, modelId: null, complexity: null } })
    expect(screen.getByText('Dropped “Fable 5” — no complexity fits it, so Default now.')).toBeTruthy()
    cleanup()
    save.mockClear()
    // An effort no tier has: the effort goes, the model's own tier stays.
    cliCatalogs.codex = CODEX_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'codex', model: 'gpt-6-luna', effort: 'xhigh' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    const [vars] = save.mock.calls[0] as [{ runtime: Record<string, unknown> }]
    expect(vars.runtime).toEqual({ engine: 'keep', credential: null, modelId: null, complexity: null })
    expect(screen.getByText('Switched to Default — the tier “GPT-6-Luna” belongs to. Dropped “xhigh” effort.')).toBeTruthy()
  })

  it('keeps a tiered model’s tier and drops only the effort when Advanced is unticked', () => {
    // Mutation: drop the model-only tier lookup and this lands on Default instead of Complex.
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'opus', effort: 'high' })} />)
    const checkbox = screen.getByRole('checkbox', { name: /Advanced/ })
    expect(checkbox.closest('label')?.title).toBe('No work complexity has “high” effort — unticking drops the effort and keeps the model’s tier.')
    fireEvent.click(checkbox)
    expect(save.mock.calls[0][0]).toMatchObject({ runtime: { engine: 'keep', credential: null, modelId: null, complexity: 'complex' } })
  })

  it('waits, disabled and silent, to convert a Codex model until its list names the default', () => {
    cliCatalogs.codex = undefined
    render(<RuntimePanel agent={agent({ engine: 'codex', model: 'gpt-6-luna' })} />)
    expect(screen.getByRole('checkbox', { name: /Advanced/ })).toHaveProperty('disabled', true)
    expect(screen.queryByText(/Advanced stays on/)).toBeNull()
  })

  it('warns that a declared model is no longer offered, on the line and the summary badge', () => {
    // Mutation: drop `staleModel` from `cliCatalogLine` and the agent reads healthy while every turn runs elsewhere.
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'claude-opus-4-1' })} />)
    const line = screen.getByText('Model no longer offered — choose another.')
    expect(line.getAttribute('title')).toContain('“claude-opus-4-1”')
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy()
    // Still selectable, so the select does not misreport the file.
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('claude-opus-4-1')
    cleanup()
    render(<RuntimePanel compact agent={agent({ engine: 'claude', model: 'claude-opus-4-1' })} />)
    expect(screen.getByText('Model unavailable')).toBeTruthy()
  })

  it('marks a retired Antigravity model in the picker beside the offered ones, and one pick replaces it', () => {
    // Mutation: drop the `(no longer offered)` label and the retired id reads as one more offered model.
    cliCatalogs.antigravity = AGY_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'antigravity', model: 'gemini-3.8-flash-low' })} />)
    expect(screen.getByText('Model no longer offered — choose another.')).toBeTruthy()
    const select = screen.getByLabelText('Model') as HTMLSelectElement
    expect(select.value).toBe('gemini-3.8-flash-low')
    expect(Array.from(select.options).map((option) => option.text)).toEqual(expect.arrayContaining([
      'gemini-3.8-flash-low (no longer offered)',
      'Gemini 4 Hydrogen (High)', 'Gemini 4 Hydrogen (Medium)', 'Gemini 4 Hydrogen (Low)'
    ]))
    fireEvent.change(select, { target: { value: 'gemini-4-hydrogen-low' } })
    expect(runtimeSaved()).toMatchObject({ modelId: 'gemini-4-hydrogen-low' })
  })

  it('never warns against a list it does not have, nor about a model under its alias', () => {
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'claude-opus-4-1' })} />)
    expect(screen.queryByText(/no longer offered/)).toBeNull()
    cleanup()
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'claude-haiku-4-5' })} />)
    expect(screen.queryByText(/no longer offered/)).toBeNull()
  })
})

describe('Advanced on the CLI runtimes — defaults and the Codex cache', () => {
  beforeEach(() => {
    models = undefined
    providers = []
    claudeAuth = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: null, email: null }
    codexBinary = { state: 'ready', path: '/data/codex', source: 'managed', version: 'codex-cli 0.167.0' }
  })

  it('treats the tool’s own default as a choice with no tier: unticking drops it for Default', () => {
    cliCatalogs.claude = CLAUDE_CATALOG
    render(<RuntimePanel agent={agent({ engine: 'claude', model: 'default' })} />)
    const checkbox = screen.getByRole('checkbox', { name: /Advanced/ })
    expect(checkbox).toHaveProperty('disabled', false)
    fireEvent.click(checkbox)
    expect(save.mock.calls[0][0]).toMatchObject({ runtime: { engine: 'keep', modelId: null, complexity: null } })
    expect(screen.getByText('Dropped “Default (recommended)” — no complexity fits it, so Default now.')).toBeTruthy()
  })

  it('names what an unset Codex model runs on, from the list it has', () => {
    cliCatalogs.codex = { ...CODEX_CATALOG, source: 'cli-cache' }
    advanced = true
    render(<RuntimePanel agent={agent({ engine: 'codex' })} />)
    expect((screen.getByLabelText('Model') as HTMLSelectElement).options[0].textContent).toBe('Not set — GPT-6-Luna (Codex default)')
  })

  it('gives the failure and Refresh, never "Checking…" for ever, when only the cache is known and the refresh failed', () => {
    // Mutation: drop the pending-with-error rung and the line says nothing while the tooltip says "Checking…".
    cliCatalogs.codex = { ...CODEX_CATALOG, source: 'cli-cache' }
    cliRefreshResult = { error: 'Codex is not logged in.' }
    render(<RuntimePanel agent={agent({ engine: 'codex', model: 'gpt-6-luna', effort: 'low' })} />)
    const checkbox = screen.getByRole('checkbox', { name: /Advanced/ })
    expect(checkbox).toHaveProperty('disabled', true)
    expect(checkbox.closest('label')?.title).toBe('Couldn’t list Codex’s models: Codex is not logged in.')
    expect(screen.getByText('Couldn’t list Codex’s models.').getAttribute('title')).toBe('Codex is not logged in.')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(refreshRetry).toHaveBeenCalled()
    expect(screen.queryByText(/Checking/)).toBeNull()
  })
})

describe('a model written on an agent that names no engine', () => {
  // `effectiveEngine` reads a bare model with no engine as OpenCode (contract
  // rule), so a CLI write that sets a model on such a file has to name the
  // engine it was made on, or the agent leaves the runtime it was showing.
  const written = (): Record<string, unknown> => (save.mock.calls[0][0] as { runtime: Record<string, unknown> }).runtime
  /** The file as main would write it, back into the panel. */
  const asFile = (runtime: Record<string, unknown>): Record<string, string> =>
    Object.fromEntries(
      Object.entries({ engine: runtime.engine, model: runtime.modelId, complexity: runtime.complexity, effort: runtime.effort })
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    )
  beforeEach(() => {
    models = undefined
    providers = []
    claudeAuth = { state: 'logged_in', authMethod: 'claude.ai', subscriptionType: null, email: null }
    codexBinary = { state: 'ready', path: '/data/codex', source: 'managed', version: 'codex-cli 0.167.0' }
    antigravityBinary = { state: 'ready', path: '/data/agy', source: 'managed', version: null }
  })

  it('pins Claude Agent when Advanced converts a tier, so the panel stays on Claude', () => {
    // The reported bug: Complex → Advanced wrote `{ model: 'opus' }` with the
    // engine kept as absent, and the panel flipped to OpenCode listing only "Opus".
    defaultRuntime = { engine: 'claude' }
    cliCatalogs.claude = CLAUDE_CATALOG
    const { rerender } = render(<RuntimePanel agent={agent({ complexity: 'complex' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(written()).toMatchObject({ engine: 'claude', modelId: 'opus', complexity: null })
    expect(screen.getByText('Runs on Claude Agent now. Pinned “Opus 5.5” — what Complex ran on.')).toBeTruthy()
    rerender(<RuntimePanel agent={agent(asFile(written()))} />)
    expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('engine:claude')
    expect([...(screen.getByLabelText('Model') as HTMLSelectElement).options].map((option) => option.value)).toContain('sonnet')
  })

  it('pins Codex and Antigravity the same way', () => {
    defaultRuntime = { engine: 'codex' }
    cliCatalogs.codex = CODEX_CATALOG
    render(<RuntimePanel agent={agent({ complexity: 'complex' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(written()).toMatchObject({ engine: 'codex', modelId: 'gpt-6-luna', effort: 'high' })
    cleanup()
    save.mockClear()
    defaultRuntime = { engine: 'antigravity' }
    cliCatalogs.antigravity = AGY_CATALOG
    render(<RuntimePanel agent={agent({ complexity: 'medium' })} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Advanced/ }))
    expect(written()).toMatchObject({ engine: 'antigravity', modelId: 'gemini-4-hydrogen-medium' })
  })

  it('pins the engine when a model is picked in the Advanced view, and keeps one the file names', () => {
    defaultRuntime = { engine: 'claude' }
    cliCatalogs.claude = CLAUDE_CATALOG
    advanced = true
    render(<RuntimePanel agent={agent(null)} />)
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'haiku' } })
    expect(written()).toMatchObject({ engine: 'claude', modelId: 'haiku' })
    expect(screen.getByText('Runs on Claude Agent now.')).toBeTruthy()
    cleanup()
    save.mockClear()
    // A file that names its engine keeps it as it is.
    render(<RuntimePanel agent={agent({ engine: 'claude' })} />)
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'haiku' } })
    expect(written()).toMatchObject({ engine: 'keep', modelId: 'haiku' })
  })
})

describe('a chat still running on the old settings', () => {
  const running = (chatId: string, over: Partial<NonNullable<AgentActiveSession['runsOn']>> | null = {}, title = 'Reconcile August'): AgentActiveSession =>
    ({ agentId: 'folder:a', chatId, title, ...(over ? { runsOn: { engine: 'claude', model: 'opus', name: 'Opus 5.5', differs: true, plannedAt: 1, ...over } } : {}) })
  const line = (): HTMLElement | null => screen.queryByText(/ finish(es)? on /)
  const effort = (value: string): void => void fireEvent.change(screen.getByLabelText('Effort'), { target: { value } })
  const onClaude = (): void => {
    defaultRuntime = { engine: 'claude' }
    cliCatalogs.claude = CLAUDE_CATALOG
    claudeAuth = { state: 'logged_in' } as never
    advanced = true
  }

  it('is named on the reserved line with Open when coming back to the panel, and leaves with the run', () => {
    onClaude()
    activeSessions = [running('c-2', {}, 'Reconcile August invoices'), { ...running('c-other'), agentId: 'folder:b' }]
    const { rerender } = render(<RuntimePanel agent={agent({ engine: 'claude', model: 'haiku' })} />)
    expect(line()!.textContent).toBe('“Reconcile Augus…” finishes on Opus 5.5, then uses this.')
    expect(line()!.title).toBe('“Reconcile August invoices” finishes on Opus 5.5, then uses this.')
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(useChatStore.getState().activeChatId).toBe('c-2')
    activeSessions = [running('c-2'), running('c-1')]
    rerender(<RuntimePanel agent={agent({ engine: 'claude', model: 'haiku' })} />)
    expect(line()!.textContent).toBe('2 chats finish on the old settings, then use this.')
    activeSessions = []
    rerender(<RuntimePanel agent={agent({ engine: 'claude', model: 'haiku' })} />)
    expect(line()).toBeNull()
  })

  it('speaks of the old settings after an effort save, says nothing once it is taken back, and never names a turn planned later, starting or waiting', () => {
    // Mutation: compare with the last save's settings instead of the first's, and B → A still reads as a change.
    onClaude()
    activeSessions = [
      running('c-later', { differs: false, plannedAt: Date.now() + 60_000 }), running('c-starting', null),
      { ...running('c-waiting', null), waiting: { reason: 'changed', on: null } }, running('c-old', { differs: false }, 'Old one')
    ]
    const a = { engine: 'claude', model: 'opus', effort: 'low' }
    const b = { ...a, effort: 'high' }
    const { rerender } = render(<RuntimePanel agent={agent(a)} />)
    expect(line()).toBeNull()
    effort('high')
    rerender(<RuntimePanel agent={agent(b)} />)
    expect(line()!.title).toBe('Saved for the next run. “Old one” finishes on the old settings.')
    effort('low')
    rerender(<RuntimePanel agent={agent(a)} />)
    expect(line()).toBeNull()
  })

  it('says nothing after the model went A → B → A, which main no longer calls a difference', () => {
    onClaude()
    activeSessions = [running('c-1', { differs: false })]
    const { rerender } = render(<RuntimePanel agent={agent({ engine: 'claude', model: 'opus' })} />)
    const pick = (model: string, differs: boolean): void => {
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: model } })
      activeSessions = [running('c-1', { differs })]
      rerender(<RuntimePanel agent={agent({ engine: 'claude', model })} />)
    }
    pick('haiku', true)
    expect(line()!.textContent).toBe('Saved for the next run. “Reconcile August” finishes on Opus 5.5.')
    pick('opus', false)
    expect(line()).toBeNull()
  })

  it('counts several, outranks what the save pinned (kept in the tooltip), and gives way to a refused save', () => {
    onClaude()
    activeSessions = [running('c-3'), running('c-2')]
    render(<RuntimePanel agent={agent(null)} />)
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'haiku' } })
    expect(line()!.textContent).toBe('Saved for the next run. 2 chats finish on the old settings.')
    expect(line()!.title).toBe('Runs on Claude Agent now. Saved for the next run. 2 chats finish on the old settings.')
    writeFails = true
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'haiku' } })
    expect(line()).toBeNull()
    expect(screen.getByText('Could not write cinna-agent.json.')).toBeTruthy()
  })

  it('sends the runtime block it was drawn from, so an agent’s own edit elsewhere does not refuse the save', () => {
    render(<RuntimePanel agent={agent({ credential: 'Anthropic' })} />)
    fireEvent.change(screen.getByLabelText('Work complexity'), { target: { value: 'simple' } })
    expect(save.mock.calls[0][0]).toMatchObject({ expectedRuntime: { credential: 'Anthropic' } })
  })
})
