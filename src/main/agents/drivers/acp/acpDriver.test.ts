/**
 * The ACP driver, driven end to end against a **real child process** — the
 * scripted fake agent in `testSupport/`, over real pipes and real
 * newline-delimited JSON-RPC.
 *
 * Nothing here is mocked below the driver's own injected world. That is the
 * point: every interesting property of this file is a fact about a process and
 * a protocol — that a `session/load` replay does not land in this turn's
 * transcript, that a permission ask blocks the agent until a human answers,
 * that an unacknowledged cancel does not hold the turn lock for twenty minutes
 * — and none of them survives being faked with a pair of in-memory streams.
 *
 * The driver contract suite (`__golden__/driverContract.ts`) runs at the bottom,
 * over the same world, so this driver is judged by the same clauses as the two
 * it replaces.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LocalAgentKind } from '../../../../shared/localAgents'
import { isPermissionGranted, type LocalPermissionRequest } from '../../../../shared/localAgentRequests'
import type { RunEvent } from '../../../../shared/runEvents'
import type { AgentDriver, FollowUpRequest, RunInput, SteerFn } from '../driver'
import type { TurnSnapshot } from '../../../services/a2aStreamingService'
import followUpFixture from './__fixtures__/claude/followup_turn.json'
import { pendingRequests } from '../pendingRequests'
import {
  describeDriverContract,
  type DriverContractSubject
} from '../__golden__/driverContract'
import { goldenRow } from '../__golden__/driverWorld'
import { ACP_FOLDER_MOVED, ACP_FOLLOW_UP_EXITED, ACP_VAULT_ENGINE_CHANGED, DENIAL_CONTINUE_LIMIT, createAcpDriver, exitListenerCount, folderReadiness, type AcpDriver, type AcpDriverDeps, type AcpFolderView, type AcpRuntimeView } from './acpDriver'
import { createAcpProcessPool } from './acpProcessPool'
import { SHELL_LEAD_IN } from '../../../services/pluginCommandExpansion'
import { ACP_TOOL_STALL_MS, TOOL_STALL_RETRY_NOTICE, TOOL_STALL_RETRY_PROMPT, toolStallMessage } from './acpToolStall'
import { silentTurnNotice } from './acpSilentTurn'
import { providerErrorNotice, type AntigravityProviderError, type AntigravityServerLogReader } from './antigravityServerLog'
import { turnLock } from '../../../services/localAgents/turnLock'
import { startAcpConnection } from './acpConnection'
import type { AcpLaunchContext, AcpLauncher, AcpLaunchPlan, AcpPlanResult } from './acpLaunchers'
import { createFakeAcp, settle, waitFor, type FakeAcp, type FakeAcpHandlerScript, type FakeAcpScript, type FakeAcpStep } from './testSupport/fakeAcp'
import { ACP_PROTOCOL_VERSION, type AcpConnection, type AcpLaunchSpec, type AcpLauncherId, type AcpProcessPool } from './types'
import { antigravityQuotaNotice } from './antigravityLauncher'
import type { SessionTrafficScope, SessionTrafficSink } from './acpSessionObserver'
import type { SessionTelemetry, SessionTelemetryChange, SessionTelemetryReporter } from '../../../../shared/sessionTelemetry'
import { applyTelemetryChange } from '../../telemetry/sessionTelemetryReducer'
import { assistantMessage, initMessage, resultMessage, sdkParams } from './testSupport/sdkMessageFixtures'

/** The one `needs_input` a turn posted, waited for. */
function askedFor(w: World): Promise<Extract<RunEvent, { type: 'needs_input' }>> {
  return waitFor(
    () =>
      w.events.find(
        (event): event is Extract<RunEvent, { type: 'needs_input' }> =>
          event.type === 'needs_input'
      ),
    'the needs_input event'
  )
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void } {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const AGENT_ID = 'folder:pineapple'
const CHAT_ID = 'chat-1'
const USER_ID = '__default__'

const FOLDER: AcpFolderView = {
  name: 'Pineapple',
  slug: 'pineapple',
  description: 'The fake agent.',
  path: '/tmp/agents/pineapple',
  kind: 'kit' as LocalAgentKind,
  runtimeMode: 'isolated',
  enabled: true,
  readiness: 'ok',
  readinessReason: null,
  runtime: { engine: 'opencode' }
}

const ROW = goldenRow({
  id: AGENT_ID,
  name: 'Pineapple',
  driver: 'acp',
  source: 'folder',
  driverConfig: { launcher: 'opencode' },
  localPath: FOLDER.path
})

interface World {
  driver: AgentDriver
  /**
   * The deps the driver holds. It reads a test's timer overrides as each turn
   * starts, so a test can shorten one once the process is up: a ceiling armed
   * before the spawn would otherwise race a start that a loaded machine slows.
   */
  deps: AcpDriverDeps
  pool: AcpProcessPool
  fake: FakeAcp
  /** Session ids the driver handed to `saveSession`, in order. */
  saved: string[]
  /** What the driver read back for a chat. */
  sessions: Map<string, string>
  /** *Always allow* rules the driver asked to be written. */
  grants: LocalPermissionRequest[]
  /** Every event the turn posted. */
  events: RunEvent[]
  /** Every context the launcher was asked to plan, in order. */
  planned: AcpLaunchContext[]
  run(overrides?: {
    handbackEligible?: boolean
    signal?: AbortSignal
    chatId?: string
    onEvent?: (event: RunEvent) => void
    registerSteer?: (steer: SteerFn | null) => void
    registerSnapshot?: RunInput['registerSnapshot']
    runScope?: RunInput['runScope']
    scheduledRunId?: string
    unattended?: boolean
    wireContent?: string
    turnContext?: string | null
    guidedBuild?: boolean
  }): ReturnType<AgentDriver['run']>
  cleanup(): void
}

interface WorldOptions {
  script?: FakeAcpScript
  folder?: AcpFolderView | null
  launcher?: AcpLauncherId
  /** Refuse before anything is spawned. */
  refusal?: string
  /** What the launcher asks the driver to set on the session. */
  setup?: AcpLaunchPlan['setup']
  /** The setup from the planned context, as a real launcher reads it (wins over `setup`). */
  setupFor?: (ctx: AcpLaunchContext) => AcpLaunchPlan['setup']
  /** A remembered session for `CHAT_ID`. */
  remembered?: string
  /** Deny every grant check, or answer one. */
  granted?: boolean
  isGranted?: (request: LocalPermissionRequest) => boolean
  /** Fail the grant write, as an unreadable store would. */
  grantWriteFails?: boolean
  /** Make `readFolder` throw, for the readiness clause. */
  folderThrows?: boolean
  /** Per-launcher readiness, for the readiness clause. */
  launcherReadiness?: AcpLauncher['readiness']
  deps?: Partial<AcpDriverDeps>
  spec?: { command?: string; args?: string[]; vault?: AcpLaunchSpec['vault'] }
  /** The launcher ends every turn with a costed `usage_update`. Default: only `claude` does, as the real ones. */
  costedEnd?: boolean
  /** The idle reap of `observedWorld`'s pool. */
  reapMs?: number
  /** The launcher's own login report, for session telemetry (Codex). */
  telemetryAuth?: AcpLauncher['telemetryAuth']
  /** More launcher hooks (`authError`, `refusePrompt`). */
  launcherExtra?: Partial<Pick<AcpLauncher, 'authError' | 'loginGoneAfter' | 'refusePrompt' | 'turnEndError' | 'specKey'>>
  /** The plan's `firstPromptPreamble`. */
  preamble?: string
  /** The plan's `sessionCwd`. */
  sessionCwd?: string
  /** The plan's `requestedModel`, read as the plan is made. */
  requestedModel?: () => string | null
  /** The plan's `spec.key`, read as the plan is made: a saved setting that needs another process. */
  specKey?: () => string
  /** The plan's `autoApprove` (Antigravity folder agents on Ask). */
  autoApprove?: AcpLaunchPlan['autoApprove']
  /** The plan's `asksConnectorTools`: the agent's Approvals is Ask every time. */
  asksConnectorTools?: true
  /** The plan's `expectedAuth` (Claude in API mode: `api_key`). */
  expectedAuth?: AcpLaunchPlan['expectedAuth']
}

function makeWorld(options: WorldOptions = {}): World {
  const fake = createFakeAcp(options.script ?? {})
  const spec = { ...fake.spec, ...options.spec }
  const saved: string[] = []
  const sessions = new Map<string, string>()
  if (options.remembered) sessions.set(CHAT_ID, options.remembered)
  const grants: LocalPermissionRequest[] = []
  const events: RunEvent[] = []
  const planned: AcpLaunchContext[] = []

  const launcher: AcpLauncher = {
    id: options.launcher ?? 'opencode',
    endsTurnsWithCostedUsage: options.costedEnd ?? options.launcher === 'claude',
    // As the real ones: only OpenCode sets the stall watch.
    ...((options.launcher ?? 'opencode') === 'opencode' ? { toolStallMs: ACP_TOOL_STALL_MS } : {}),
    plan: async (ctx): Promise<AcpPlanResult> => (planned.push(ctx),
      options.refusal
        ? { error: options.refusal }
        : {
            spec: options.specKey ? { ...spec, key: options.specKey() } : spec,
            init: {
              protocolVersion: ACP_PROTOCOL_VERSION,
              clientCapabilities: { elicitation: { form: {} } }
            },
            session: { mcpServers: [] },
            setup: options.setupFor?.(ctx) ?? options.setup ?? {},
            ...(options.requestedModel ? { requestedModel: options.requestedModel() } : {}),
            ...(options.preamble ? { firstPromptPreamble: options.preamble } : {}),
            ...(options.sessionCwd ? { sessionCwd: options.sessionCwd } : {}),
            ...(options.autoApprove ? { autoApprove: options.autoApprove } : {}),
            ...(options.asksConnectorTools ? { asksConnectorTools: options.asksConnectorTools } : {}),
            ...(options.expectedAuth ? { expectedAuth: options.expectedAuth } : {})
          }),
    ...options.launcherExtra,
    ...(options.launcherReadiness ? { readiness: options.launcherReadiness } : {}),
    ...(options.telemetryAuth ? { telemetryAuth: options.telemetryAuth } : {})
  }

  const deps: AcpDriverDeps = {
    pool: createAcpProcessPool({ start: startAcpConnection }),
    launcher: (id) => (id === launcher.id ? launcher : undefined),
    readRuntime: () => {
      if (options.folderThrows) throw new Error('the folder could not be read')
      const folder = options.folder !== undefined ? options.folder : { ...FOLDER, runtime: { engine: launcher.id } }
      if (!folder) return null
      return { type: 'folder', folder, validate() {},
        readSession: (chatId) => sessions.get(chatId) ?? null,
        saveSession: (chatId, sessionId) => { saved.push(sessionId); sessions.set(chatId, sessionId) },
        isGranted: options.isGranted ?? (() => options.granted === true),
        rememberGrant: (request) => { if (options.grantWriteFails) return false; grants.push(request); return true }
      }
    },
    registerRequest: (input) => pendingRequests.register(input),
    resolveRequest: (requestId, resolution) =>
      pendingRequests.resolve(requestId, resolution) !== null,
    withLock: (_agentId, _owner, fn) => fn(),
    cancelGraceMs: 300,
    ...options.deps
  }

  const driver = createAcpDriver(deps)
  return {
    driver,
    deps,
    pool: deps.pool,
    fake,
    saved,
    sessions,
    grants,
    events,
    planned,
    run: (overrides = {}) =>
      driver.run(USER_ID, ROW, {
        chatId: overrides.chatId ?? CHAT_ID,
        handbackEligible: overrides.handbackEligible,
        wireContent: overrides.wireContent ?? 'hello',
        ...(overrides.turnContext !== undefined ? { turnContext: overrides.turnContext } : {}),
        ...(overrides.guidedBuild ? { guidedBuild: true } : {}),
        signal: overrides.signal ?? new AbortController().signal,
        onEvent: overrides.onEvent ?? ((event) => void events.push(event)),
        ...(overrides.registerSteer ? { registerSteer: overrides.registerSteer } : {}),
        ...(overrides.registerSnapshot ? { registerSnapshot: overrides.registerSnapshot } : {}),
        ...(overrides.runScope ? { runScope: overrides.runScope } : {}),
        ...(overrides.scheduledRunId ? { scheduledRunId: overrides.scheduledRunId } : {}),
        ...(overrides.unattended ? { unattended: true } : {})
      }),
    cleanup: () => {
      void deps.pool.shutdown()
      fake.cleanup()
    }
  }
}

/** A prompt that streams one line and ends. */
const SAYS_HELLO: FakeAcpScript = {
  prompt: {
    emit: [
      {
        kind: 'update',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello.' } }
      }
    ]
  }
}

const worlds: World[] = []

function world(options: WorldOptions = {}): World {
  const created = makeWorld(options)
  worlds.push(created)
  return created
}

afterEach(() => {
  pendingRequests.clear()
  for (const w of worlds.splice(0)) w.cleanup()
})

describe('conductor session integration', () => {
  it('injects a stable server on new and load, closes each lease and replays only a fresh session', async () => {
    const descriptor = { type: 'http' as const, name: 'cinna', url: 'http://127.0.0.1:12345/mcp/test', headers: [{name:'Authorization',value:'Bearer test'}] }
    const close = vi.fn()
    const replayTranscript = vi.fn(async () => '[user] Earlier question\n[assistant] Earlier answer')
    const w = world({ script: SAYS_HELLO, deps: {
      prepareConductor: async (_user, _agent, _input, plan) => { plan.session.mcpServers = [descriptor]; return {close,hasCalls:()=>false} },
      replayTranscript
    } })
    const scope = { profileUserId: USER_ID, settingsUserId: USER_ID }
    await w.run({runScope:scope})
    await w.run({runScope:scope})
    expect(w.fake.received('session/new')[0].params?.mcpServers).toEqual([descriptor])
    expect(w.fake.received('session/load')[0].params?.mcpServers).toEqual([descriptor])
    expect(w.fake.received('session/prompt')[0].params?.prompt).toEqual([
      {type:'text',text:'[user] Earlier question\n[assistant] Earlier answer'}, {type:'text',text:'hello'}
    ])
    expect(w.fake.received('session/prompt')[1].params?.prompt).toEqual([{type:'text',text:'hello'}])
    expect(replayTranscript).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('draws a folder agent’s running OpenCode 2 `execute`, and defers it only for a lease that owns Code Mode calls', async () => {
    // An `execute` the engine never finished: a folder agent's must still
    // have its card. A chat runtime's conductor owns (and hides) one that ran
    // its tools alone, so its card waits for the end. Mutation: drop the
    // driver's `deferCodeModeCalls` call and the second run draws it too.
    const script: FakeAcpScript = { prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'exec_1', title: 'execute', kind: 'other', status: 'pending', rawInput: {} } },
      { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'exec_1', status: 'in_progress', rawInput: { code: 'return 1' } } },
      { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } }
    ] } }
    const executeCards = async (ownsCodeModeCalls: boolean) => {
      const w = world({ script, deps: { prepareConductor: async () => ({ close() {}, hasCalls: () => false, ownsCodeModeCalls }) } })
      const result = await w.run({ runScope: { profileUserId: USER_ID, settingsUserId: USER_ID } })
      return result.parts.filter((part) => part.kind === 'tool' && part.toolName === 'execute')
    }
    const drawn = await executeCards(false)
    expect(drawn).toHaveLength(1)
    expect(drawn[0].toolInput).toEqual({ code: 'return 1' })
    expect(await executeCards(true)).toEqual([])
  })

  it('holds the first prompt until Cinna’s server has listed its tools, then not again on that process', async () => {
    // OpenCode 2 connects a session's MCP servers after `session/new` answers:
    // a prompt sent at once ran without Cinna's tools. Mutation: drop the wait
    // and the prompt is received before the list is released.
    const descriptor = { type: 'http' as const, name: 'cinna', url: 'http://127.0.0.1:12345/mcp/wait', headers: [{ name: 'Authorization', value: 'Bearer test' }] }
    let release: ((at: number | null) => void) | undefined
    const toolsListed = vi.fn((_after: number, _ms: number) => new Promise<number | null>((resolve) => { release = resolve }))
    const w = world({ script: SAYS_HELLO, deps: {
      prepareConductor: async (_user, _agent, _input, plan) => {
        plan.session.mcpServers = [descriptor]
        plan.awaitMcpTools = { settleMs: 0 }
        return { close() {}, hasCalls: () => false, toolsListings: () => 3, toolsListed }
      }
    } })
    const running = w.run()
    await waitFor(() => release !== undefined, 'the wait')
    expect(toolsListed).toHaveBeenCalledWith(3, 10_000, expect.any(AbortSignal))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(w.fake.received('session/prompt')).toHaveLength(0)
    release!(Date.now())
    expect((await running).error).toBeUndefined()
    expect(w.fake.received('session/prompt')).toHaveLength(1)
    // The next turn loads the session on the same process, which lists
    // nothing (the engine keeps its client): it must not wait at all.
    expect((await w.run()).error).toBeUndefined()
    expect(toolsListed).toHaveBeenCalledTimes(1)
  })

  it('waits the launcher’s settle after the list, and prompts anyway once the bounded wait runs out', async () => {
    const descriptor = { type: 'http' as const, name: 'cinna', url: 'http://127.0.0.1:12345/mcp/settle', headers: [{ name: 'Authorization', value: 'Bearer test' }] }
    let listedAt = 0
    const settled = world({ script: SAYS_HELLO, deps: {
      prepareConductor: async (_user, _agent, _input, plan) => {
        plan.session.mcpServers = [descriptor]
        plan.awaitMcpTools = { settleMs: 200 }
        return { close() {}, hasCalls: () => false, toolsListings: () => 0, toolsListed: async () => (listedAt = Date.now()) }
      }
    } })
    const started = Date.now()
    expect((await settled.run()).error).toBeUndefined()
    expect(listedAt).toBeGreaterThanOrEqual(started)
    // The list was answered after `session/new`, so the prompt trails the new
    // session by at least the settle (both read off the fake's own clock).
    const created = settled.fake.received('session/new')[0].t
    expect(settled.fake.received('session/prompt')[0].t - created).toBeGreaterThanOrEqual(190)

    const never = vi.fn((_after: number, ms: number) => new Promise<number | null>((resolve) => setTimeout(() => resolve(null), ms)))
    const timedOut = world({ script: SAYS_HELLO, deps: {
      cinnaToolsWaitMs: 30,
      prepareConductor: async (_user, _agent, _input, plan) => {
        plan.session.mcpServers = [{ ...descriptor, url: 'http://127.0.0.1:12345/mcp/never' }]
        plan.awaitMcpTools = { settleMs: 0 }
        return { close() {}, hasCalls: () => false, toolsListings: () => 0, toolsListed: never }
      }
    } })
    expect((await timedOut.run()).error).toBeUndefined()
    expect(never).toHaveBeenCalledWith(0, 30, expect.any(AbortSignal))
    expect(timedOut.fake.received('session/prompt')).toHaveLength(1)
  })

  describe('a fresh session on a process that listed Cinna’s endpoint before', () => {
    // OpenCode's Code Mode catalog holds a tool only the settle after the
    // listing that carried it; on a reused process the prompt used to go at
    // once (~40 ms after the re-list) and the model was told no tools existed.
    // The bridge announces the turn's tools after binding it and hands the
    // driver the listing count of that moment (`toolsRefreshMark`).
    // A stand-in for the session's listing counter, as `ConductorMcpServer` keeps it.
    const listings = () => {
      const state = { listings: 0, listedAt: 0, listeners: new Set<() => void>() }
      const list = (): void => {
        state.listings++
        state.listedAt = Date.now()
        for (const listener of [...state.listeners]) listener()
      }
      const toolsListed = vi.fn((after: number, ms: number, signal?: AbortSignal) => new Promise<number | null>((resolve) => {
        if (state.listings > after) { resolve(state.listedAt); return }
        if (signal?.aborted) { resolve(null); return }
        const done = (value: number | null): void => { state.listeners.delete(check); clearTimeout(timer); resolve(value) }
        const check = (): void => { if (state.listings > after) done(state.listedAt) }
        const timer = setTimeout(() => done(null), ms)
        state.listeners.add(check)
        signal?.addEventListener('abort', () => done(null), { once: true })
      }))
      return { state, list, toolsListed, lease: { toolsListings: () => state.listings, toolsListed } }
    }
    const descriptor = { type: 'http' as const, name: 'cinna', url: 'http://127.0.0.1:12345/mcp/fresh', headers: [] }
    /**
     * Turn 1 holds the endpoint for the connection. Turn 2's lease is fresh
     * (or not); `stale` listings are answered while it is prepared, before the
     * bridge's mark (the attach-time re-list, which predates the binding, or
     * one still naming a tool detached since); `relists` are the listings
     * answered after the mark, the first `firstAfterMs` from turn 2's
     * `session/new`, then 100 ms apart.
     */
    const twoTurns = (second: { freshSession: boolean; stale?: number; relists: number; firstAfterMs?: number }, waitMs?: number) => {
      const counter = listings()
      let turn = 0
      const w: World = world({ script: SAYS_HELLO, deps: {
        ...(waitMs !== undefined ? { cinnaToolsWaitMs: waitMs } : {}),
        prepareConductor: async (_user, _agent, _input, plan) => {
          plan.session.mcpServers = [descriptor]
          plan.awaitMcpTools = { settleMs: 200 }
          turn++
          if (turn === 1) {
            // The connection's first listing, answered once the driver waits for it.
            return { close() {}, hasCalls: () => false, freshSession: true, toolsRefreshMark: 0, ...counter.lease,
              toolsListed: async () => { counter.list(); return counter.state.listedAt } }
          }
          for (let index = 0; index < (second.stale ?? 0); index++) counter.list()
          if (second.relists > 0) {
            void waitFor(() => w.fake.received('session/new').length === 2, 'turn 2’s session/new').then(async () => {
              await new Promise((resolve) => setTimeout(resolve, second.firstAfterMs ?? 0))
              for (let index = 0; index < second.relists; index++) {
                if (index > 0) await new Promise((resolve) => setTimeout(resolve, 100))
                counter.list()
              }
            })
          }
          return { close() {}, hasCalls: () => false, freshSession: second.freshSession,
            ...(second.freshSession ? { toolsRefreshMark: counter.state.listings } : {}), ...counter.lease }
        }
      } })
      return { w, counter }
    }
    // The fake's own clock: from its turn-2 `session/new` to its turn-2 prompt.
    const gap = (w: World): number => w.fake.received('session/prompt')[1].t - w.fake.received('session/new')[1].t
    const warnings = async () => {
      const { setLogSink } = await import('../../../logger/logger')
      const warn = vi.fn()
      setLogSink((entry) => { if (entry.level === 'warn') warn(entry.message, entry.data) })
      return { warn, restore: () => setLogSink(null) }
    }

    it('holds the prompt until the settle after the listing that follows the refresh', async () => {
      // Mutation: skip the wait when the connection holds the URL (as before)
      // and the prompt follows `session/new` at once.
      const { w, counter } = twoTurns({ freshSession: true, relists: 1, firstAfterMs: 100 })
      expect((await w.run()).error).toBeUndefined()
      expect((await w.run()).error).toBeUndefined()
      expect(w.fake.received('session/new')).toHaveLength(2)
      expect(counter.state.listings).toBe(2)
      expect(counter.toolsListed).toHaveBeenLastCalledWith(1, 10_000, expect.any(AbortSignal))
      expect(gap(w)).toBeGreaterThanOrEqual(290)
    })

    it('does not settle from a listing that predates the refresh', async () => {
      // The attach-time re-list ran before the binding existed and lacks its
      // own tools. Mutation: wait from the driver's own mark minus one (the
      // last listing) and the prompt goes ~200 ms after the stale one.
      const { w, counter } = twoTurns({ freshSession: true, stale: 1, relists: 1, firstAfterMs: 300 })
      expect((await w.run()).error).toBeUndefined()
      expect((await w.run()).error).toBeUndefined()
      expect(counter.state.listings).toBe(3)
      expect(gap(w)).toBeGreaterThanOrEqual(490)
    })

    it('still needs a listing after the refresh when tools were only detached', async () => {
      // Turn 1's listing named {A, B}; B is detached, and the attach-time
      // re-list of {A} plus turn 1's both predate the mark. Every name the new
      // session expects was already offered — that must not do. Mutation:
      // skip the wait when nothing was added (the old expected-names check).
      const { w, counter } = twoTurns({ freshSession: true, stale: 2, relists: 1, firstAfterMs: 300 })
      expect((await w.run()).error).toBeUndefined()
      expect((await w.run()).error).toBeUndefined()
      expect(counter.state.listings).toBe(4)
      expect(counter.toolsListed).toHaveBeenLastCalledWith(3, 10_000, expect.any(AbortSignal))
      expect(gap(w)).toBeGreaterThanOrEqual(490)
    })

    it('does not wait on a turn that keeps its session', async () => {
      // Mutation: wait whenever the connection holds the URL, fresh or not,
      // and this turn costs the whole bounded wait.
      const { w, counter } = twoTurns({ freshSession: false, relists: 0 }, 2_000)
      expect((await w.run()).error).toBeUndefined()
      const calls = counter.toolsListed.mock.calls.length
      const started = Date.now()
      expect((await w.run()).error).toBeUndefined()
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(counter.toolsListed).toHaveBeenCalledTimes(calls)
    })

    it('prompts after the bounded wait, with a warning, when no listing follows the refresh', async () => {
      const { warn, restore } = await warnings()
      try {
        const { w } = twoTurns({ freshSession: true, stale: 1, relists: 0 }, 300)
        expect((await w.run()).error).toBeUndefined()
        const started = Date.now()
        expect((await w.run()).error).toBeUndefined()
        const waited = Date.now() - started
        expect(waited).toBeGreaterThanOrEqual(280)
        expect(waited).toBeLessThan(2_000)
        expect(w.fake.received('session/prompt')).toHaveLength(2)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('fresh session’s Cinna tools'), expect.objectContaining({ waitedMs: 300 }))
      } finally {
        restore()
      }
    })

    it('ends the turn on a Stop during the wait, quietly', async () => {
      // Mutation: do not hand the turn's signal to `toolsListed`, and the
      // abandoned wait logs its warning once the bound runs out.
      const { warn, restore } = await warnings()
      try {
        const { w } = twoTurns({ freshSession: true, relists: 0 }, 400)
        expect((await w.run()).error).toBeUndefined()
        const controller = new AbortController()
        const running = w.run({ signal: controller.signal })
        await waitFor(() => w.fake.received('session/new').length === 2, 'turn 2’s session/new')
        await new Promise((resolve) => setTimeout(resolve, 50))
        controller.abort()
        const result = await running
        expect(result.error).toBeUndefined()
        expect(w.fake.received('session/prompt')).toHaveLength(1)
        await new Promise((resolve) => setTimeout(resolve, 600))
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Cinna tools'), expect.anything())
      } finally {
        restore()
      }
    })
  })

  it('never waits for a session given no Cinna server, or on an engine that connects before answering', async () => {
    const toolsListed = vi.fn(async () => null)
    const none = world({ script: SAYS_HELLO, deps: {
      prepareConductor: async (_user, _agent, _input, plan) => {
        plan.awaitMcpTools = { settleMs: 0 }
        return { close() {}, hasCalls: () => false, toolsListings: () => 0, toolsListed }
      }
    } })
    expect((await none.run()).error).toBeUndefined()
    // A launcher that does not ask for the wait (1.19, Claude, Codex, …): an
    // engine that lists lazily at its first prompt would otherwise cost the
    // whole bounded wait.
    const eager = world({ script: SAYS_HELLO, deps: {
      prepareConductor: async (_user, _agent, _input, plan) => {
        plan.session.mcpServers = [{ type: 'http' as const, name: 'cinna', url: 'http://127.0.0.1:12345/mcp/eager', headers: [] }]
        return { close() {}, hasCalls: () => false, toolsListings: () => 0, toolsListed }
      }
    } })
    expect((await eager.run()).error).toBeUndefined()
    expect(toolsListed).not.toHaveBeenCalled()
  })

  it('marks a conductor session current only once it has taken its prompt', async () => {
    const sessionReady = vi.fn()
    const sessionLost = vi.fn()
    const buildPrompt = vi.fn(async () => { throw new Error('attachment unreadable') })
    const failing = world({ script: SAYS_HELLO, deps: { buildPrompt,
      prepareConductor: async () => ({ close() {}, hasCalls: () => false, sessionReady, sessionLost }) } })
    const failed = await failing.run({ runScope: { profileUserId: USER_ID, settingsUserId: USER_ID } })
    expect(failed.error).toBeDefined()
    // Saved here, the next turn would load this empty session and never replay.
    expect(sessionReady).not.toHaveBeenCalled()
    // A created session also drops whatever digest an earlier one had saved.
    expect(sessionLost).toHaveBeenCalledTimes(1)

    const working = world({ script: SAYS_HELLO, deps: { prepareConductor: async () => ({ close() {}, hasCalls: () => false, sessionReady }) } })
    await working.run({ runScope: { profileUserId: USER_ID, settingsUserId: USER_ID } })
    expect(sessionReady).toHaveBeenCalledTimes(1)
  })

  it('keeps a nested session in the lease’s own slot, leaving the agent’s session in the chat alone', async () => {
    const slot = new Map<string, string>()
    let fresh = true
    const w = world({ launcher: 'codex', script: SAYS_HELLO, remembered: 'ses_direct', deps: {
      prepareConductor: async () => ({ close() {}, hasCalls: () => false, freshSession: fresh,
        session: { read: () => slot.get('nested') ?? null, save: (id: string) => { slot.set('nested', id) } } }) } })
    const nested = (): ReturnType<AgentDriver['run']> => w.driver.run(USER_ID, ROW, { chatId: CHAT_ID, wireContent: 'hello',
      signal: new AbortController().signal, nested: { toolCallId: 'call_1' }, runScope: { profileUserId: USER_ID, settingsUserId: USER_ID } })
    await nested()
    expect(w.fake.received('session/new')).toHaveLength(1)
    expect(w.saved).toEqual([])
    expect(w.sessions.get(CHAT_ID)).toBe('ses_direct')
    const own = slot.get('nested')
    expect(own).toBeDefined()
    // The next nested call under a matching digest takes its own session back.
    fresh = false
    await nested()
    expect(w.fake.received('session/new')).toHaveLength(1)
    expect(w.fake.received('session/load').map((request) => request.params?.sessionId)).toEqual([own])
    expect(w.sessions.get(CHAT_ID)).toBe('ses_direct')
  })

  it('ends an engine turn for a trusted task control without reporting user cancellation', async () => {
    let stop!: Parameters<NonNullable<AcpDriverDeps['prepareConductor']>>[4]
    const w = world({ script: { prompt: { emit: [{kind:'update',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Working'}}},{kind:'awaitCancel'}] } }, deps: {
      prepareConductor: async (_user, _agent, _input, _plan, settle) => { stop = settle; return {close(){},hasCalls:()=>false} }
    } })
    const running = w.run()
    await waitFor(() => w.fake.received('session/prompt').length > 0, 'prompt')
    stop({control:{kind:'finish',summary:'Verified'}})
    const result = await running
    expect(result.error).toBeUndefined()
    expect(result.stopReason).toBe('end_turn')
    expect(result.taskState).toBe('completed')
    expect(result.control).toEqual({kind:'finish',summary:'Verified'})
    expect(result.parts.filter((part) => part.kind === 'text').map((part) => part.text).join('')).toContain('Verified')
    expect(w.events.filter((event) => event.type === 'delta' && event.text === 'Verified')).toHaveLength(1)
  })
})

describe('a turn', () => {
  it('prompts the agent and returns what it streamed', async () => {
    const w = world({ script: SAYS_HELLO })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.text).toContain('Hello.')
    expect(result.contextId).toBe('ses_fake')
    expect(w.fake.received('session/prompt')[0].params?.prompt).toEqual([
      { type: 'text', text: 'hello' }
    ])
  })

  it('logs one line per turn naming the engine, the model and what chose them', async () => {
    // `drafts/runtime_engine_conflict` §4.9: the first question of a "why is
    // this agent on that engine" report. Mutation: drop the line.
    const { setLogSink } = await import('../../../logger/logger')
    const lines: string[] = []
    setLogSink((entry) => { if (entry.message.startsWith('[runtime] turn')) lines.push(entry.message) })
    try {
      const w = world({ script: SAYS_HELLO, folder: { ...FOLDER, describeRuntime: () => ({ model: 'sonnet', source: 'choice(default)' }) } })
      expect((await w.run()).error).toBeUndefined()
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/^\[runtime\] turn agent=\S+ engine=\S+ model=sonnet source=choice\(default\)$/)
    } finally {
      setLogSink(null)
    }
  })

  it('leaves a subagent’s words out of the turn’s text when the agent said nothing itself', async () => {
    // Mutation: fall back to every part's text → the child's report is the turn's preview.
    const lane = { claudeCode: { parentToolUseId: 'call_agent' } }
    const w = world({ script: { prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_agent', title: 'Agent', kind: 'other', status: 'in_progress', _meta: { claudeCode: { toolName: 'Agent' } } } },
      { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'child', content: { type: 'text', text: 'CHILD REPORT' }, _meta: lane } }
    ] } } })
    const result = await w.run()
    expect(result.parts.some((part) => part.parentToolId === 'call_agent' && part.text === 'CHILD REPORT')).toBe(true)
    expect(result.text).not.toContain('CHILD REPORT')
  })

  it('runs in the agent’s folder, with the environment the launcher named and nothing else', async () => {
    const w = world({ script: SAYS_HELLO })
    await w.run()
    const start = w.fake.log().find((entry) => entry.dir === 'start')
    const env = start?.env ?? {}
    // The fake's spec names only the two variables it needs, so anything from
    // *this* process would show up here. (`__CF_USER_TEXT_ENCODING` is libc's,
    // added below anything a parent can control.)
    expect(Object.keys(env).filter((name) => !name.startsWith('__')).sort()).toEqual([
      'FAKE_ACP_LOG',
      'FAKE_ACP_SCRIPT'
    ])
    expect(env.PATH).toBeUndefined()
    expect(env.HOME).toBeUndefined()
  })

  it('says what the launcher asked it to say to the session, before the first prompt', async () => {
    const w = world({
      script: SAYS_HELLO,
      setup: {
        modeId: 'default',
        configOptions: [
          { configId: 'mode', value: 'pineapple-abc' },
          { configId: 'model', value: 'anthropic/claude-sonnet-5' }
        ]
      }
    })
    await w.run()
    const order = w.fake
      .log()
      .filter((entry) => entry.dir === 'in' && entry.kind === 'request')
      .map((entry) => entry.method)
    expect(order).toEqual([
      'initialize',
      'session/new',
      'session/set_mode',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt'
    ])
  })

  it('plans a guided first build’s turn as guided, and every other turn without it, re-saying the setup on a loaded session', async () => {
    // Codex asks in Plan mode for a guided build only, and `session/load`
    // keeps the mode a session was left in: the turn after guidance ends must
    // reach the launcher unguided and have its setup said on the loaded
    // session. Mutation: drop `guidedBuild` from the plan context and the
    // interview runs in Default mode, where its questions are unavailable.
    const w = world({
      launcher: 'codex',
      script: SAYS_HELLO,
      setupFor: (ctx) => ({ configOptions: [{ configId: 'collaboration_mode', value: ctx.guidedBuild ? 'plan' : 'default' }] })
    })
    await w.run({ guidedBuild: true })
    await w.run()
    expect(w.planned.map((ctx) => ctx.guidedBuild)).toEqual([true, undefined])
    expect(w.fake.received('session/load')).toHaveLength(1)
    expect(w.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
      expect.objectContaining({ configId: 'collaboration_mode', value: 'plan' }),
      expect.objectContaining({ configId: 'collaboration_mode', value: 'default' })
    ])
  })

  describe('the model the launcher chose', () => {
    /** As claude-agent-acp 0.76.0 answers `session/new` when the user's settings say `"model": "opus"`. */
    const offered = (current: string): Record<string, unknown> => ({
      configOptions: [
        { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [] },
        {
          id: 'model', category: 'model', type: 'select', currentValue: current,
          options: [
            { value: 'default', name: 'Default (recommended)' },
            { value: 'opus[1m]', name: 'Opus (1M context)' },
            { value: 'sonnet', name: 'Sonnet' },
            { value: 'haiku', name: 'Haiku' }
          ]
        }
      ]
    })
    const requests = (w: World): { method?: string; params?: Record<string, unknown> }[] =>
      w.fake.log().filter((entry) => entry.dir === 'in' && entry.kind === 'request')

    it('re-asserts it over the session’s own choice after session/new, before the mode', async () => {
      // Mutation: drop `assertModel` from `applySetup` and the turn runs on the
      // user's `opus[1m]` with no set_config_option at all.
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default', model: 'haiku' }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(requests(w).map((entry) => entry.method)).toEqual([
        'initialize', 'session/new', 'session/set_config_option', 'session/set_mode', 'session/prompt'
      ])
      expect(w.fake.received('session/set_config_option')[0]?.params).toMatchObject({ configId: 'model', value: 'haiku' })
    })

    it('re-asserts it after session/load too', async () => {
      const w = world({
        launcher: 'claude',
        remembered: 'ses_fake',
        script: { ...SAYS_HELLO, loadSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default', model: 'haiku' }
      })
      await w.run()
      expect(w.fake.received('session/load')).toHaveLength(1)
      expect(w.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ sessionId: 'ses_fake', configId: 'model', value: 'haiku' })
      ])
    })

    it('resolves a model id the session offers only as an alias', async () => {
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('default') } },
        setup: { model: 'claude-haiku-4-5' }
      })
      await w.run()
      expect(w.fake.received('session/set_config_option')[0]?.params).toMatchObject({ configId: 'model', value: 'haiku' })
    })

    it('says nothing when the session already runs it', async () => {
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('haiku') } },
        setup: { model: 'haiku' }
      })
      await w.run()
      expect(w.fake.received('session/set_config_option')).toHaveLength(0)
    })

    it('runs the turn on the session’s own model when the one asked for is not offered', async () => {
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default', model: 'mythos-9' }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(result.text).toContain('Hello.')
      expect(w.fake.received('session/set_config_option')).toHaveLength(0)
    })

    it('runs the turn when the session declines the model', async () => {
      const w = world({
        launcher: 'claude',
        script: {
          ...SAYS_HELLO,
          newSession: { response: offered('opus[1m]') },
          setConfigOption: { error: { code: -32602, message: 'Invalid value for config option model: haiku' } }
        },
        setup: { modeId: 'default', model: 'haiku' }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(result.text).toContain('Hello.')
      expect(w.fake.received('session/set_mode')).toHaveLength(1)
    })

    it('leaves the session’s model alone when the launcher chose none', async () => {
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default' }
      })
      await w.run()
      expect(w.fake.received('session/set_config_option')).toHaveLength(0)
    })

    const STALE = 'This agent’s model “mythos-9” is no longer offered by Claude Code, so this turn ran on “Opus (1M context)”. ' +
      'Choose another model in the agent’s Runs with panel.'

    it('says in the chat that a model no longer offered ran on the session’s own, once per chat', async () => {
      // Mutation: return null from `assertModel` for an unoffered model and the turn runs silently on another model.
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default', model: 'mythos-9', modelDeclared: true }
      })
      const first = await w.run()
      expect(first.error).toBeUndefined()
      expect(first.text).toContain('Hello.')
      expect(first.notices.map((notice) => notice.text)).toEqual([STALE])
      expect((await w.run()).notices).toEqual([])
    })

    it('moves a declared model the session does not offer onto the session’s own, before the prompt', async () => {
      // The launcher also put the stale model in session/new's options, so the
      // CLI was started on it; re-asserting the reported current value is what
      // moves it off. Mutation: return the fallback without the set and no
      // set_config_option reaches the session.
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default', model: 'mythos-9', modelDeclared: true }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(requests(w).map((entry) => entry.method)).toEqual([
        'initialize', 'session/new', 'session/set_config_option', 'session/set_mode', 'session/prompt'
      ])
      expect(w.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'model', value: 'opus[1m]' })
      ])
      expect(result.notices.map((notice) => notice.text)).toEqual([STALE])
    })

    it('moves off a stale model the session still reports as current, onto its default', async () => {
      // A loaded session reports its transcript's model as current — the very
      // model that is gone. Mutation: target `match.current` unconditionally and
      // the stale model is set again.
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('mythos-9') } },
        setup: { modeId: 'default', model: 'mythos-9', modelDeclared: true }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(w.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'model', value: 'default' })
      ])
      expect(result.notices.map((notice) => notice.text)).toEqual([
        'This agent’s model “mythos-9” is no longer offered by Claude Code, so this turn ran on “Default (recommended)”. ' +
          'Choose another model in the agent’s Runs with panel.'
      ])
    })

    it('does not claim a fallback when the session will not re-assert its own model', async () => {
      const w = world({
        launcher: 'claude',
        script: {
          ...SAYS_HELLO,
          newSession: { response: offered('opus[1m]') },
          setConfigOption: { error: { code: -32603, message: 'Internal error' } }
        },
        setup: { modeId: 'default', model: 'mythos-9', modelDeclared: true }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(result.text).toContain('Hello.')
      expect(result.notices.map((notice) => notice.text)).toEqual([
        'This agent’s model “mythos-9” is no longer offered by Claude Code, and the session could not be moved to Claude Code’s default. ' +
          'Choose another model in the agent’s Runs with panel.'
      ])
    })

    it('leaves a declared effort to the session when the model it fell back to does not offer it', async () => {
      // Mutation: drop the fallback guard in `applySetup` and `xhigh` is asked of a model without it.
      const effortFor = (levels: string[]): Record<string, unknown> => ({
        configOptions: [
          ...(offered('default').configOptions as unknown[]),
          { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: levels.map((value) => ({ value, name: value })) }
        ]
      })
      const stale = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: effortFor(['low', 'high']) }, setConfigOption: { response: effortFor(['low', 'high']) } },
        setup: { modeId: 'default', model: 'mythos-9', modelDeclared: true, configOptions: [{ configId: 'effort', value: 'xhigh', optional: true }] }
      })
      expect((await stale.run()).error).toBeUndefined()
      expect(stale.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'model', value: 'default' })
      ])
      // An effort the fallback offers is still set; a matched model's effort is never second-guessed.
      const kept = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: effortFor(['low', 'high']) }, setConfigOption: { response: effortFor(['low', 'high']) } },
        setup: { modeId: 'default', model: 'mythos-9', modelDeclared: true, configOptions: [{ configId: 'effort', value: 'high', optional: true }] }
      })
      await kept.run()
      expect(kept.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'model', value: 'default' }),
        expect.objectContaining({ configId: 'effort', value: 'high' })
      ])
      const matched = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: effortFor(['low', 'high']) } },
        setup: { modeId: 'default', model: 'haiku', modelDeclared: true, configOptions: [{ configId: 'effort', value: 'xhigh', optional: true }] }
      })
      await matched.run()
      expect(matched.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'model', value: 'haiku' }),
        expect.objectContaining({ configId: 'effort', value: 'xhigh' })
      ])
    })

    it('resets a pinned effort to the session’s default only where it is offered and not already current', async () => {
      // Mutation: drop the `reset` guard in `applySetup` and the unpinned and effortless sessions are asked too.
      const effortAt = (current: string | null): Record<string, unknown> => ({
        configOptions: [
          ...(offered('haiku').configOptions as unknown[]),
          ...(current === null ? [] : [{ id: 'effort', category: 'thought_level', type: 'select', currentValue: current, options: ['default', 'low', 'high'].map((value) => ({ value, name: value })) }])
        ]
      })
      const sent = async (current: string | null): Promise<unknown[]> => {
        const w = world({
          launcher: 'claude',
          script: { ...SAYS_HELLO, newSession: { response: effortAt(current) } },
          setup: { modeId: 'default', model: 'haiku', configOptions: [{ configId: 'effort', value: 'default', optional: true, reset: true }] }
        })
        expect((await w.run()).error).toBeUndefined()
        return w.fake.received('session/set_config_option').map((entry) => entry.params)
      }
      // A warm session still pinned to an effort since cleared: set back to `default`.
      expect(await sent('high')).toEqual([expect.objectContaining({ configId: 'effort', value: 'default' })])
      // Never pinned, or a model with no effort option: nothing asked.
      expect(await sent('default')).toEqual([])
      expect(await sent(null)).toEqual([])
    })

    it('skips an optional option the session is already on, and sets one it is not', async () => {
      // Mutation: drop the already-current skip in `applySetup` and every vault Codex turn re-sends its effort.
      const sent = async (current: string): Promise<unknown[]> => {
        const w = world({
          launcher: 'claude',
          script: { ...SAYS_HELLO, newSession: { response: { configOptions: [{ id: 'reasoning_effort', type: 'select', currentValue: current, options: ['low', 'medium', 'high'].map((value) => ({ value, name: value })) }] } } },
          setup: { modeId: 'default', configOptions: [{ configId: 'reasoning_effort', value: 'medium', optional: true }] }
        })
        expect((await w.run()).error).toBeUndefined()
        return w.fake.received('session/set_config_option').map((entry) => entry.params)
      }
      expect(await sent('medium')).toEqual([])
      expect(await sent('high')).toEqual([expect.objectContaining({ configId: 'reasoning_effort', value: 'medium' })])
    })

    it('says so when the session declines the model', async () => {
      const w = world({
        launcher: 'claude',
        script: {
          ...SAYS_HELLO,
          newSession: { response: offered('opus[1m]') },
          setConfigOption: { error: { code: -32602, message: 'Invalid value for config option model: haiku' } }
        },
        setup: { modeId: 'default', model: 'haiku', modelDeclared: true }
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      // Offered but refused: not a stale choice, so no "choose another".
      expect(result.notices.map((notice) => notice.text)).toEqual(['Claude Code did not switch to “haiku”, so this turn ran on “Opus (1M context)”.'])
    })

    it('says nothing when the model is offered, under an alias or exactly', async () => {
      for (const model of ['haiku', 'claude-haiku-4-5']) {
        const w = world({
          launcher: 'claude',
          script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
          setup: { modeId: 'default', model, modelDeclared: true }
        })
        expect((await w.run()).notices).toEqual([])
      }
    })

    it('says nothing about a model the agent did not declare: a tier alias, a chat mode, a build session', async () => {
      // Mutation: drop the `modelDeclared` gate and a Haiku-tier agent gets a stale-model notice whenever haiku is missing.
      const w = world({
        launcher: 'claude',
        script: { ...SAYS_HELLO, newSession: { response: offered('opus[1m]') } },
        setup: { modeId: 'default', model: 'mythos-9' }
      })
      const result = await w.run()
      expect(result.text).toContain('Hello.')
      expect(result.notices).toEqual([])
    })

    it('says so for Antigravity’s model config option, and never for OpenCode’s', async () => {
      const agy = world({
        launcher: 'antigravity',
        script: { ...SAYS_HELLO, newSession: { response: { configOptions: [{ id: 'model', type: 'select', currentValue: 'gemini-3.8-flash-high', options: [
          { value: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }
        ] }] } } },
        setup: { configOptions: [{ configId: 'model', value: 'gemini-3.1-pro-low', optional: true }], modelDeclared: true }
      })
      expect((await agy.run()).notices.map((notice) => notice.text)).toEqual([
        'This agent’s model “gemini-3.1-pro-low” is no longer offered by Antigravity, so this turn ran on “Gemini 3.8 Flash (High)”. ' +
          'Choose another model in the agent’s Runs with panel.'
      ])
      // OpenCode's catalogue fills in after session/new: an unlisted model there is a race, not a stale choice.
      const opencode = world({
        launcher: 'opencode',
        script: { ...SAYS_HELLO, newSession: { response: { configOptions: [{ id: 'model', type: 'select', currentValue: 'a/b', options: [{ value: 'a/b', name: 'B' }] }] } } },
        setup: { configOptions: [{ configId: 'model', value: 'anthropic/claude-sonnet-5', optional: true }], modelDeclared: true }
      })
      expect((await opencode.run()).notices).toEqual([])
    })

    it('runs an Antigravity tier whose model is gone at its thinking level on the session’s own model, quietly', async () => {
      // The 1.4.5 server's real-login shape: one grouped model plus a thinking-level select (2026-12 listing).
      const hydrogen = (level: string): Record<string, unknown> => ({ configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-hydrogen', options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }] },
        { id: 'thinking_level', category: 'thought_level', type: 'select', currentValue: level,
          options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value })) }
      ] })
      // Mutation: drop the tier branch in `applySetup` and the stale id is sent, refused, and the turn runs at `high`.
      const tier = world({
        launcher: 'antigravity',
        script: { ...SAYS_HELLO, newSession: { response: hydrogen('high') }, setConfigOption: { response: hydrogen('low') } },
        setup: { configOptions: [{ configId: 'model', value: 'gemini-3.8-flash-low', optional: true }] }
      })
      const result = await tier.run()
      expect(result.error).toBeUndefined()
      expect(result.notices).toEqual([])
      expect(tier.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'thinking_level', value: 'low' })
      ])
      // A level the session is already on needs no call; an id with no level sends nothing.
      for (const [value, current] of [['gemini-3.8-flash-high', 'high'], ['gemini-3-flash', 'high']]) {
        const quiet = world({
          launcher: 'antigravity',
          script: { ...SAYS_HELLO, newSession: { response: hydrogen(current) } },
          setup: { configOptions: [{ configId: 'model', value, optional: true }] }
        })
        expect((await quiet.run()).error).toBeUndefined()
        expect(quiet.fake.received('session/set_config_option')).toEqual([])
      }
      // An offered tier id is still set as the model, as before.
      const listed = world({
        launcher: 'antigravity',
        script: { ...SAYS_HELLO, newSession: { response: hydrogen('high') }, setConfigOption: { response: hydrogen('low') } },
        setup: { configOptions: [{ configId: 'model', value: 'gemini-4-hydrogen-low', optional: true }] }
      })
      await listed.run()
      expect(listed.fake.received('session/set_config_option').map((entry) => entry.params)).toEqual([
        expect.objectContaining({ configId: 'model', value: 'gemini-4-hydrogen-low' })
      ])
    })
  })

  it('reports a stop reason the user needs to know about', async () => {
    const w = world({ script: { prompt: { response: { stopReason: 'max_tokens' } } } })
    const result = await w.run()
    expect(result.error?.message).toMatch(/output limit/)
  })

  it('keeps what it streamed when the agent fails half way', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            {
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Working on it' }
              }
            }
          ],
          error: { code: -32603, message: "Internal error: model 'does-not-exist' not found" }
        }
      }
    })
    const result = await w.run()
    expect(result.error?.message).toMatch(/model 'does-not-exist' not found/)
    // An error must not blank a partial answer.
    expect(result.text).toContain('Working on it')
  })

  it('classifies an adapter rate-limit RequestError as a budget pause without losing partial work or diagnostics', async () => {
    const w = world({ script: { prompt: {
      emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Verified the first file.' } } }],
      error: { code: -32603, message: 'This login has reached its limit. Try again at 14:00.', data: { errorKind: 'rate_limit' } }
    } } })
    const result = await w.run()
    expect(result).toMatchObject({ stopReason: 'budget', text: 'Verified the first file.',
      error: { code: 'rate_limit', message: 'This login has reached its limit. Try again at 14:00.', raw: 'This login has reached its limit. Try again at 14:00.' } })
    expect(result.parts).toContainEqual(expect.objectContaining({ kind: 'text', text: 'Verified the first file.' }))
  })

  it.each([undefined, { errorKind: 'authentication_failed' }, { error: 'rate_limit' }])(
    'does not classify an untyped or unrelated error as a shared rate limit (%j)', async (data) => {
      const w = world({ script: { prompt: { error: { code: -32603, message: 'A tool reported rate_limit.', data } } } })
      const result = await w.run()
      expect(result.stopReason).not.toBe('budget')
      expect(result.error?.message).toBe('A tool reported rate_limit.')
    }
  )

  it('does not infer a shared login limit from an HTTP 429 message alone', async () => {
    const w = world({ script: { prompt: { error: { code: -32603, message: 'HTTP 429: rate limit reached by the requested tool.' } } } })
    const result = await w.run()
    expect(result.stopReason).not.toBe('budget')
    expect(result.error?.message).toBe('HTTP 429: rate limit reached by the requested tool.')
  })

  it('keeps user cancellation authoritative when the adapter subsequently reports a rate limit', async () => {
    const w = world({ script: { prompt: { emit: [{ kind: 'awaitCancel' }],
      error: { code: -32603, message: 'Shared login exhausted', data: { errorKind: 'rate_limit' } } } } })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/prompt').length > 0, 'prompt')
    controller.abort()
    const result = await running
    expect(result.stopReason).toBe('canceled')
    expect(result.error).toBeUndefined()
  })
})

describe('manifest-authorized coordinator handback', () => {
  const answer = '/handback Verified app-data/report.md; no open work.'
  const response = (sessionUpdate = 'agent_message_chunk', stopReason = 'end_turn'): FakeAcpScript => ({ prompt: {
    emit: [{ kind: 'update', update: { sessionUpdate, content: { type: 'text', text: answer } } }],
    response: { stopReason }
  } })
  it('returns a typed note only from an eligible completed kit assistant answer', async () => {
    const w = world({ folder: { ...FOLDER, coordinatorHandback: true }, script: response() })
    const result = await w.run({ handbackEligible: true })
    expect(result.handback).toEqual({ note: 'Verified app-data/report.md; no open work.' })
    expect(result.text).toBe(answer)
  })
  it.each([
    [false, true, 'kit', 'end_turn'],
    [true, false, 'kit', 'end_turn'],
    [true, true, 'bare', 'end_turn'],
    [true, true, 'kit', 'cancelled'],
    [true, true, 'kit', 'max_tokens'],
    [true, true, 'kit', 'future_stop_reason']
  ] as const)('refuses eligibility=%s manifest=%s kind=%s ending=%s', async (eligible, declared, kind, stopReason) => {
    const w = world({ folder: { ...FOLDER, kind, coordinatorHandback: declared }, script: response('agent_message_chunk', stopReason) })
    expect((await w.run({ handbackEligible: eligible })).handback).toBeUndefined()
  })
  it('does not parse reasoning used as fallback display text', async () => {
    const w = world({ folder: { ...FOLDER, coordinatorHandback: true }, script: response('agent_thought_chunk') })
    const result = await w.run({ handbackEligible: true })
    expect(result.text).toContain('/handback')
    expect(result.handback).toBeUndefined()
  })
  it('keeps a streamed note as transcript data when the protocol turn fails', async () => {
    const script = response()
    script.prompt!.error = { code: -32603, message: 'Work failed' }
    const w = world({ folder: { ...FOLDER, coordinatorHandback: true }, script })
    const result = await w.run({ handbackEligible: true })
    expect(result.text).toContain('/handback')
    expect(result.error).toBeDefined()
    expect(result.handback).toBeUndefined()
  })
  it('does not authorize a marker contained only in a tool result', async () => {
    const w = world({ folder: { ...FOLDER, coordinatorHandback: true }, script: { prompt: {
      emit: [{ kind: 'update', update: {
        sessionUpdate: 'tool_call', toolCallId: 'read_result', title: 'Read report',
        kind: 'read', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: answer } }]
      } }]
    } } })
    const result = await w.run({ handbackEligible: true })
    expect(result.error).toBeUndefined()
    expect(result.handback).toBeUndefined()
    expect(JSON.stringify(result.parts)).toContain('/handback')
  })
  it('does not authorize a marker replayed by session/load', async () => {
    const w = world({ folder: { ...FOLDER, coordinatorHandback: true }, remembered: 'ses_old', script: {
      loadSession: { emit: [{ kind: 'update', sessionId: 'ses_old', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer }
      } }] },
      prompt: { emit: [{ kind: 'update', sessionId: 'ses_old', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Current work is ready.' }
      } }] }
    } })
    const result = await w.run({ handbackEligible: true })
    expect(w.fake.received('session/load')).toHaveLength(1)
    expect(result.text).toBe('Current work is ready.')
    expect(result.handback).toBeUndefined()
  })
})

describe('a mid-turn message (the steering extension)', () => {
  const STEERABLE: FakeAcpScript = { initialize: { response: { _meta: { steering: { supported: true } } } } }
  const chunk = (text: string): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  })

  /** What the driver offered through `registerSteer`, and how often it withdrew it. */
  function steerCapture(): { offered: SteerFn[]; withdrawn: () => number; registerSteer: (steer: SteerFn | null) => void } {
    const offered: SteerFn[] = []
    let withdrawn = 0
    return {
      offered,
      withdrawn: () => withdrawn,
      registerSteer: (steer) => { if (steer) offered.push(steer); else withdrawn += 1 }
    }
  }

  const steerable = (w: World, capture: ReturnType<typeof steerCapture>): Promise<boolean> =>
    waitFor(() => capture.offered.length > 0 && w.events.some((event) => event.type === 'delta'), 'the turn to take messages')

  it('is taken into a prompt in flight, posted as a user message, and lands between the parts around it', async () => {
    const w = world({
      script: { ...STEERABLE, prompt: { emit: [chunk('Before. '), { kind: 'awaitSteer' }, { kind: 'delay', ms: 150 }, chunk('After.')] } }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    expect(await capture.offered[0]('also this')).toBe('injected')
    const result = await running

    expect(w.fake.received('_session/steering').map((entry) => entry.params)).toEqual([{
      sessionId: 'ses_fake',
      prompt: [{ type: 'text', text: 'also this' }],
      _meta: { steering: { idleBehavior: 'promptRequired' } }
    }])
    const order = w.events.flatMap((event) =>
      event.type === 'delta' ? [event.text] : event.type === 'user_message' ? [`user: ${event.text}`] : [])
    expect(order).toEqual(['Before. ', 'user: also this', 'After.'])
    // Two parts, not one: the text after the message must not merge into the text before it.
    expect(result.parts).toEqual([{ kind: 'text', text: 'Before. ' }, { kind: 'text', text: 'After.' }])
    expect(result.steers).toEqual([{ afterPart: 1, text: 'also this' }])
    expect(capture.withdrawn()).toBe(1)
  })

  describe('a plugin command sent mid-turn', () => {
    const commands = { agentKey: 'agent-1234', commands: [{ name: 'notion:search', template: 'Search Notion for $ARGUMENTS.' }] }
    const steerScript: FakeAcpScript = { ...STEERABLE, prompt: { emit: [chunk('Before. '), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }, chunk('After.')] } }

    it('goes on the wire expanded on OpenCode, Codex and Antigravity, and stays as typed in the transcript', async () => {
      // Mutation: send the typed text from `steerOffer` and the engine gets a
      // slash command it runs detached (OpenCode) or does not know (the others).
      for (const launcher of ['opencode', 'codex', 'antigravity'] as AcpLauncherId[]) {
        const w = world({ launcher, script: steerScript, deps: { pluginCommands: () => commands } })
        const capture = steerCapture()
        const running = w.run({ registerSteer: capture.registerSteer })
        await steerable(w, capture)
        expect(await capture.offered[0]('/notion:search Q1 plan'), launcher).toBe('injected')
        const result = await running
        expect(w.fake.received('_session/steering')[0].params?.prompt, launcher).toEqual([{
          type: 'text',
          text: 'The user ran the command /notion:search. Follow its instructions:\n\nSearch Notion for Q1 plan.'
        }])
        expect(result.steers, launcher).toEqual([{ afterPart: 1, text: '/notion:search Q1 plan' }])
        expect(w.events.some((event) => event.type === 'user_message' && event.text === '/notion:search Q1 plan'), launcher).toBe(true)
      }
    })

    it('goes as typed on Claude, which runs the command itself', async () => {
      const w = world({ launcher: 'claude', script: steerScript, deps: { pluginCommands: () => commands } })
      const capture = steerCapture()
      const running = w.run({ registerSteer: capture.registerSteer })
      await steerable(w, capture)
      await capture.offered[0]('/notion:search Q1')
      await running
      expect(w.fake.received('_session/steering')[0].params?.prompt).toEqual([{ type: 'text', text: '/notion:search Q1' }])
    })

    it('is not taken mid-turn when the launcher refuses it: it waits for a turn of its own', async () => {
      // Mutation: skip `refusePrompt` on a steer and `/logout` reaches the engine mid-turn.
      const noAwait: FakeAcpScript = { ...STEERABLE, prompt: { emit: [chunk('Before. '), { kind: 'delay', ms: 150 }, chunk('After.')] } }
      const w = world({ launcher: 'antigravity', script: noAwait, launcherExtra: { refusePrompt: (text) => (text.trim() === '/logout' ? 'Not sent.' : null) } })
      const capture = steerCapture()
      const running = w.run({ registerSteer: capture.registerSteer })
      await steerable(w, capture)
      expect(await capture.offered[0]('/logout')).toBe('unavailable')
      await running
      expect(w.fake.received('_session/steering')).toEqual([])
    })
  })

  it('is never offered by an agent that does not advertise steering', async () => {
    const w = world({ script: SAYS_HELLO })
    const capture = steerCapture()
    const result = await w.run({ registerSteer: capture.registerSteer })
    expect(result.error).toBeUndefined()
    expect(capture.offered).toEqual([])
    expect(w.fake.received('_session/steering')).toEqual([])
  })

  it('is unavailable once the prompt has settled, and nothing reaches the agent', async () => {
    const w = world({ script: { ...STEERABLE, ...SAYS_HELLO } })
    const capture = steerCapture()
    await w.run({ registerSteer: capture.registerSteer })
    expect(capture.offered).toHaveLength(1)
    expect(capture.withdrawn()).toBe(1)
    // The process is still up and would answer `injected`: only the driver's
    // own closing of the window keeps this message out of a finished turn.
    expect(await capture.offered[0]('too late')).toBe('unavailable')
    await settle()
    expect(w.fake.received('_session/steering')).toEqual([])
  })

  it('is withdrawn the moment the turn is stopped', async () => {
    const controller = new AbortController()
    const w = world({
      script: { ...STEERABLE, prompt: { emit: [chunk('Working.'), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } } }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer, signal: controller.signal })
    await steerable(w, capture)
    controller.abort()
    expect(capture.withdrawn()).toBe(1)
    expect(await capture.offered[0]('and also')).toBe('unavailable')
    await running
    expect(w.fake.received('_session/steering')).toEqual([])
  })

  it('cancels a turn the agent started on its own for the message, and reports it unavailable', async () => {
    const w = world({
      script: {
        ...STEERABLE,
        steer: { response: { outcome: 'startedNewTurn' } },
        prompt: { emit: [chunk('Working.'), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }] }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    expect(await capture.offered[0]('next')).toBe('unavailable')
    await waitFor(() => w.fake.received('session/cancel').length > 0, 'the orphan turn to be cancelled')
    const result = await running
    expect(w.events.some((event) => event.type === 'user_message')).toBe(false)
    expect(result.steers).toBeUndefined()
    // Retired, so the next turn cannot prompt a session the orphan may still be running in.
    await waitFor(() => w.pool.status(AGENT_ID).state !== 'running', 'the process to be retired')
  })

  it('reports a message the agent took after the turn stopped waiting as late, and keeps it out of the result', async () => {
    const w = world({
      script: { ...STEERABLE, steer: { delayMs: 900 }, prompt: { emit: [chunk('Working.'), { kind: 'delay', ms: 150 }] } }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    const late = capture.offered[0]('too slow')
    const result = await running
    expect(result.steers).toBeUndefined()
    expect(await late).toBe('late')
    expect(w.events.some((event) => event.type === 'user_message')).toBe(false)
  })

  /** Codex's answer to a mid-turn message, arriving only after the turn stopped waiting for it. */
  const LATE_NEW_TURN: FakeAcpScript = {
    ...STEERABLE,
    steer: { delayMs: 900, response: { outcome: 'startedNewTurn' } },
    // The prompt ends once the message is on the wire, not after a wall-clock
    // window a loaded run can overshoot before the test sends it.
    prompt: { emit: [chunk('Working.'), { kind: 'awaitSteer' }] }
  }

  it('cancels an unowned turn that arrives after the turn stopped waiting, and leaves a process another turn holds', async () => {
    const w = world({ script: LATE_NEW_TURN })
    const retire = vi.spyOn(w.pool, 'retire')
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    // The offer as it stands now, not the first one made.
    const late = capture.offered[capture.offered.length - 1]('next')
    await running
    // The next turn on this agent: a retire would wait for it, then kill its process.
    const release = w.pool.hold(AGENT_ID)
    expect(await late).toBe('unavailable')
    await waitFor(() => w.fake.received('session/cancel').length > 0, 'the orphan turn to be cancelled')
    expect(retire).not.toHaveBeenCalled()
    release()
    expect(w.pool.status(AGENT_ID).state).toBe('running')
  })

  it('retires the process when nothing holds it once an unowned turn arrives after the turn stopped waiting', async () => {
    const w = world({ script: LATE_NEW_TURN })
    const retire = vi.spyOn(w.pool, 'retire')
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    // The offer as it stands now, not the first one made.
    const late = capture.offered[capture.offered.length - 1]('next')
    await running
    expect(await late).toBe('unavailable')
    expect(retire).toHaveBeenCalledWith(AGENT_ID)
    await waitFor(() => w.pool.status(AGENT_ID).state !== 'running', 'the process to be retired')
  })

  const toolCall = (status?: 'pending' | 'in_progress' | 'completed' | 'failed'): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'tool_call', toolCallId: 'call_bash', title: 'Bash', kind: 'execute', ...(status ? { status } : {}) }
  })
  const toolUpdate = (status?: 'in_progress' | 'completed' | 'failed'): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_bash', ...(status ? { status } : {}) }
  })

  it('is withdrawn while a tool call runs, so a message cannot abort the command, and offered again once it completes', async () => {
    // The Claude adapter steers at `now`, and the CLI aborts the running tool for it.
    const w = world({
      script: {
        ...STEERABLE,
        prompt: {
          emit: [chunk('Running it. '), toolCall('in_progress'), toolUpdate(), { kind: 'delay', ms: 400 }, toolUpdate('completed'),
            { kind: 'awaitSteer' }, { kind: 'delay', ms: 150 }, chunk('Done.')]
        }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    await waitFor(() => capture.withdrawn() === 1, 'steering to be withdrawn for the tool call')
    // Withdrawn, and the function the caller still holds refuses too: nothing reaches the agent.
    expect(await capture.offered[0]('2+2?')).toBe('unavailable')
    expect(w.fake.received('_session/steering')).toEqual([])
    // An update with no status is the call still running, not a second offer.
    expect(capture.offered).toHaveLength(1)

    await waitFor(() => capture.offered.length === 2, 'steering to be offered again once the tool completed')
    expect(await capture.offered[1]('2+2?')).toBe('injected')
    const result = await running
    expect(w.fake.received('_session/steering')).toHaveLength(1)
    expect(result.steers).toEqual([{ afterPart: expect.any(Number), text: '2+2?' }])
    expect(capture.withdrawn()).toBe(2)
  })

  it('counts a failed tool call as ended, and offers steering again', async () => {
    const w = world({
      script: {
        ...STEERABLE,
        prompt: { emit: [chunk('Trying. '), toolCall('pending'), toolUpdate('failed'), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }] }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await waitFor(() => capture.offered.length === 2, 'steering to be offered again after the failed call')
    expect(capture.withdrawn()).toBe(1)
    expect(await capture.offered[1]('next')).toBe('injected')
    await running
  })

  it('is not withdrawn by an update that arrives after its tool call completed', async () => {
    // The Claude adapter sends the PostToolUse `toolResponse` as a status-less update past completion.
    const w = world({
      script: {
        ...STEERABLE,
        prompt: { emit: [chunk('Running it. '), toolCall('in_progress'), toolUpdate('completed'), toolUpdate(), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }] }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await waitFor(() => capture.offered.length === 2, 'steering to be offered again once the tool completed')
    expect(await capture.offered[1]('2+2?')).toBe('injected')
    expect(capture.withdrawn()).toBe(1)
    await running
  })

  it('is not offered again by a tool call that ends after the prompt settled', async () => {
    // The steer keeps the turn waiting past its prompt, and the call's end arrives in that wait.
    const w = world({
      deps: { cancelGraceMs: 2000 },
      script: {
        ...STEERABLE,
        steer: { emit: [{ kind: 'delay', ms: 300 }, toolUpdate('completed')] },
        prompt: { emit: [chunk('Working.'), { kind: 'delay', ms: 100 }, toolCall('in_progress')] }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await steerable(w, capture)
    const steered = capture.offered[0]('meanwhile')
    await running
    expect(await steered).toBe('injected')
    expect(capture.offered).toHaveLength(1)
  })

  it('is not offered between the prompt going out and the agent’s first turn content, and is once that arrives', async () => {
    // An agent takes a steer only into a turn it has registered: codex-acp would answer an earlier one after the whole turn.
    const w = world({
      script: { ...STEERABLE, prompt: { emit: [{ kind: 'delay', ms: 300 }, chunk('Started. '), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }] } }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await waitFor(() => w.fake.received('session/prompt').length === 1, 'the prompt to reach the agent')
    expect(capture.offered).toEqual([])
    await steerable(w, capture)
    expect(capture.offered).toHaveLength(1)
    expect(await capture.offered[0]('meanwhile')).toBe('injected')
    await running
    expect(capture.withdrawn()).toBe(1)
  })

  it('is not opened by updates that are not turn content', async () => {
    const w = world({
      script: {
        ...STEERABLE,
        prompt: {
          emit: [
            { kind: 'update', update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } },
            { kind: 'update', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } },
            // The Claude adapter republishes an earlier turn's tasks before it registers this turn.
            { kind: 'update', update: { sessionUpdate: 'plan', entries: [{ content: 'An earlier task', priority: 'medium', status: 'pending' }] } },
            // A point all three updates were read by: the ask comes behind them on the same pipe.
            { kind: 'permission' },
            chunk('Started. '), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }
          ]
        }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    const asked = await askedFor(w)
    expect(capture.offered).toEqual([])
    w.driver.respond(
      { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'once' }
    )
    await steerable(w, capture)
    expect(await capture.offered[0]('meanwhile')).toBe('injected')
    await running
  })

  it('is not withdrawn by a status-less update for a tool call it never saw start', async () => {
    const w = world({
      script: { ...STEERABLE, prompt: { emit: [chunk('Before. '), toolUpdate(), chunk('After. '), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }] } }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await waitFor(() => w.events.some((event) => event.type === 'delta' && event.text === 'After. '), 'the text after the update')
    expect(capture.withdrawn()).toBe(0)
    expect(await capture.offered[0]('2+2?')).toBe('injected')
    await running
    expect(capture.offered).toHaveLength(1)
  })

  it('is not withdrawn for the turn by a tool call that arrived before its prompt went out', async () => {
    // Emitted before `session/new` answers, so it waits in the pre-bind pen and
    // the bind flushes it into this turn: as the tail of a stopped turn would
    // reach a session bound again, a call that never ends.
    const w = world({
      script: {
        ...STEERABLE,
        newSession: { emit: [toolCall('in_progress')] },
        prompt: { emit: [chunk('Started. '), { kind: 'awaitSteer' }, { kind: 'delay', ms: 100 }] }
      }
    })
    const capture = steerCapture()
    const running = w.run({ registerSteer: capture.registerSteer })
    await waitFor(() => w.events.some((event) => event.type === 'delta' && event.text === 'Started. '), 'the turn’s first text')
    expect(capture.offered).toHaveLength(1)
    expect(capture.withdrawn()).toBe(0)
    expect(await capture.offered[0]('meanwhile')).toBe('injected')
    await running
  })
})

describe('a remembered session', () => {
  it('loads it, and does not put its replay into this turn’s transcript', async () => {
    // `session/load` replays the whole conversation as `session/update`s before
    // it answers — verified on OpenCode 1.18.27. Ingesting that would append
    // the entire history to this turn's message.
    const w = world({
      remembered: 'ses_old',
      script: {
        loadSession: {
          emit: [
            {
              kind: 'update',
              sessionId: 'ses_old',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'the previous question' }
              }
            },
            {
              kind: 'update',
              sessionId: 'ses_old',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'the previous answer' }
              }
            }
          ]
        },
        prompt: {
          emit: [
            {
              kind: 'update',
              sessionId: 'ses_old',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'the new answer' }
              }
            }
          ]
        }
      }
    })
    const result = await w.run()
    expect(w.fake.received('session/load')[0].params?.sessionId).toBe('ses_old')
    expect(w.fake.received('session/new')).toHaveLength(0)
    expect(result.text).toContain('the new answer')
    expect(result.text).not.toContain('the previous answer')
    expect(result.text).not.toContain('the previous question')
  })

  it('does not let traffic buffered before the bind into this turn either', async () => {
    // The pre-bind pen holds what arrived for a session nobody was listening
    // to — the tail of a turn the user stopped, say — and `bindSession` flushes
    // it *synchronously*. So the replay gate has to be closed before the bind,
    // not after it, or a stop followed by a resend in the same chat would fold
    // the stopped turn's last chunks into the new one. Emitted here at
    // `initialize`, which is the one moment nothing can be bound yet.
    const w = world({
      remembered: 'ses_fake',
      script: {
        initialize: {
          emit: [
            {
              kind: 'update',
              sessionId: 'ses_fake',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'TAIL OF A STOPPED TURN' }
              }
            }
          ]
        },
        prompt: {
          emit: [
            {
              kind: 'update',
              sessionId: 'ses_fake',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'the new answer' }
              }
            }
          ]
        }
      }
    })
    const result = await w.run()
    expect(result.text).toContain('the new answer')
    expect(result.text).not.toContain('TAIL OF A STOPPED TURN')
  })

  it('starts a fresh one when the agent has forgotten it, without explaining', async () => {
    const w = world({
      remembered: 'ses_gone',
      script: {
        loadSession: { error: { code: -32602, message: 'no conversation found for ses_gone' } },
        ...SAYS_HELLO
      }
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.contextId).toBe('ses_fake')
    expect(w.fake.received('session/new')).toHaveLength(1)
    // The user asked a question, not to be told about our bookkeeping.
    expect(result.notices).toEqual([])
  })
})

/**
 * A world whose sessions are watched between turns: the sink records what it
 * was handed, and every connection the pool hands out reports which sessions
 * are observed right now.
 */
function observedWorld(options: WorldOptions = {}): World & {
  scopes: SessionTrafficScope[]
  updates: { sessionId: string; kind: string; text?: string }[]
  asks: string[]
  observed: Set<string>
  connections: AcpConnection[]
} {
  const connections: AcpConnection[] = []
  const scopes: SessionTrafficScope[] = []
  const updates: { sessionId: string; kind: string; text?: string }[] = []
  const asks: string[] = []
  const observed = new Set<string>()
  const pool = createAcpProcessPool({ start: startAcpConnection, ...(options.reapMs ? { idleReapMs: options.reapMs } : {}) })
  const patched = new WeakSet<AcpConnection>()
  const watched: AcpProcessPool = {
    ...pool,
    acquire: async (...args) => {
      const connection = await pool.acquire(...args)
      if (!patched.has(connection)) {
        patched.add(connection)
        connections.push(connection)
        const observe = connection.observeSession
        connection.observeSession = (sessionId, observer) => {
          observed.add(sessionId)
          const unobserve = observe(sessionId, observer)
          return () => { observed.delete(sessionId); unobserve() }
        }
      }
      return connection
    }
  }
  const sessionTraffic = (scope: SessionTrafficScope): SessionTrafficSink => {
    scopes.push(scope)
    return {
      update: (n) => {
        const update = n.update as { sessionUpdate: string; content?: { text?: string } }
        updates.push({ sessionId: n.sessionId, kind: update.sessionUpdate, text: update.content?.text })
      },
      permission: async () => { asks.push('permission'); return { outcome: { outcome: 'cancelled' } } },
      elicitation: async () => { asks.push('elicitation'); return { action: 'cancel' } }
    }
  }
  const w = world({ ...options, deps: { pool: watched, sessionTraffic, ...options.deps } })
  return Object.assign(w, { scopes, updates, asks, observed, connections })
}

describe('a session between turns', () => {
  it('is listened to once the turn ends, under the chat and agent that own it', async () => {
    const w = observedWorld({ script: SAYS_HELLO })
    await w.run()

    expect([...w.observed]).toEqual(['ses_fake'])
    expect(w.scopes).toEqual([
      { agentId: AGENT_ID, chatId: CHAT_ID, sessionId: 'ses_fake', launcherId: 'opencode' }
    ])
  })

  it('hands what the agent says between turns to the sink, and a turn elsewhere is not disturbed', async () => {
    // Chat 1's session is idle; chat 2's turn, on the same process, is the
    // moment the fake talks to it — the shape of a background job finishing
    // after chat 1's prompt returned.
    const w = observedWorld({
      script: {
        ...SAYS_HELLO,
        loadSession: {
          emit: [
            {
              kind: 'update',
              sessionId: 'ses_fake',
              update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Merged.' } }
            },
            { kind: 'permission', sessionId: 'ses_fake' }
          ]
        }
      }
    })
    await w.run()
    w.sessions.set('chat-2', 'ses_two')
    const started = Date.now()
    const second = await w.run({ chatId: 'chat-2' })

    expect(second.error).toBeUndefined()
    expect(second.text).not.toContain('Merged.')
    expect(w.updates).toEqual([{ sessionId: 'ses_fake', kind: 'agent_message_chunk', text: 'Merged.' }])
    // Answered by the sink, not after the ten-second pre-bind window.
    expect(w.asks).toEqual(['permission'])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect([...w.observed].sort()).toEqual(['ses_fake', 'ses_two'])
  })

  it('does not take the load replay away from the next turn on the same session', async () => {
    // The hazard: the observer armed after turn 1 must not swallow what
    // `session/load` replays for turn 2 — that traffic is turn 2's, and turn 2
    // drops it itself.
    const w = observedWorld({
      script: {
        ...SAYS_HELLO,
        loadSession: {
          emit: [
            {
              kind: 'update',
              sessionId: 'ses_fake',
              update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'the previous question' } }
            }
          ]
        }
      }
    })
    await w.run()
    const second = await w.run()

    expect(w.fake.received('session/load')).toHaveLength(1)
    expect(second.text).not.toContain('the previous question')
    expect(w.updates).toEqual([])
    // And listened to again once turn 2 is over.
    expect([...w.observed]).toEqual(['ses_fake'])
    expect(w.scopes).toHaveLength(2)
  })

  it('refuses a permission asked between turns at once when nothing is wired to the listener', async () => {
    const w = world({
      script: {
        ...SAYS_HELLO,
        loadSession: { emit: [{ kind: 'permission', sessionId: 'ses_fake' }] }
      }
    })
    await w.run()
    w.sessions.set('chat-2', 'ses_two')
    const started = Date.now()
    const second = await w.run({ chatId: 'chat-2' })

    expect(second.error).toBeUndefined()
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'cancelled' } })
    // Not the pre-bind pen's ten seconds.
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('stops listening to a session a turn replaced', async () => {
    const w = observedWorld({ script: { ...SAYS_HELLO, newSession: { sessionId: 'ses_fresh' } }, remembered: 'ses_old' })
    await w.run()
    expect([...w.observed]).toEqual(['ses_old'])

    // The engine has forgotten it by the next turn, which starts a fresh one.
    w.connections[0].loadSession = async () => { throw new Error('no conversation found for ses_old') }
    const second = await w.run()

    expect(second.contextId).toBe('ses_fresh')
    expect([...w.observed]).toEqual(['ses_fresh'])
  })

  it('keeps listening to a session a turn replaced while its process lives, until the chat is forgotten', async () => {
    // An engine that cannot load sessions starts a fresh one each turn; the
    // one it replaced is still in the process and may still be running work.
    const w = observedWorld({
      script: { ...SAYS_HELLO, initialize: { response: { agentCapabilities: {} } }, newSession: { sessionId: 'ses_first' } }
    })
    await w.run()
    expect([...w.observed]).toEqual(['ses_first'])

    w.connections[0].newSession = async () => ({ sessionId: 'ses_second' })
    const second = await w.run()

    expect(w.fake.received('session/load')).toHaveLength(0)
    expect(second.contextId).toBe('ses_second')
    expect([...w.observed].sort()).toEqual(['ses_first', 'ses_second'])
    expect(w.scopes.map((scope) => [scope.sessionId, scope.chatId])).toContainEqual(['ses_first', CHAT_ID])

    ;(w.driver as AcpDriver).forgetChatSessions(CHAT_ID)
    expect([...w.observed]).toEqual([])
  })

  it('stops listening to a chat’s sessions when the chat is forgotten, and only that agent’s when one is named', async () => {
    const w = observedWorld({ script: SAYS_HELLO })
    await w.run()
    w.sessions.set('chat-2', 'ses_two')
    await w.run({ chatId: 'chat-2' })
    expect([...w.observed].sort()).toEqual(['ses_fake', 'ses_two'])
    const driver = w.driver as AcpDriver

    driver.forgetChatSessions(CHAT_ID, 'another-agent')
    expect([...w.observed].sort()).toEqual(['ses_fake', 'ses_two'])

    driver.forgetChatSessions(CHAT_ID, AGENT_ID)
    expect([...w.observed]).toEqual(['ses_two'])

    driver.forgetChatSessions('chat-2')
    expect([...w.observed]).toEqual([])
    // Nothing left to forget is not an error.
    expect(() => driver.forgetChatSessions('chat-2')).not.toThrow()
  })

  it('stops listening when the process goes away', async () => {
    const w = observedWorld({ script: SAYS_HELLO })
    await w.run()
    expect(w.observed.size).toBe(1)

    w.pool.retire(AGENT_ID)
    await waitFor(() => w.observed.size === 0, 'the observer to be dropped')
  })
})


const RUN_SCOPE = { profileUserId: 'profile-1', settingsUserId: 'settings-1' }

/** The recorded unprompted Claude turn, as steps the fake sends for `ses_fake`. */
const FOLLOW_UP_STEPS: FakeAcpStep[] = (followUpFixture.notifications as { update: Record<string, unknown> }[])
  .map((frame) => ({ kind: 'update', sessionId: 'ses_fake', update: frame.update }))

const say = (text: string, messageId?: string): FakeAcpStep => ({
  kind: 'update',
  sessionId: 'ses_fake',
  update: { sessionUpdate: 'agent_message_chunk', ...(messageId ? { messageId } : {}), content: { type: 'text', text } }
})
const COSTED_USAGE: FakeAcpStep = {
  kind: 'update',
  sessionId: 'ses_fake',
  update: { sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 0.01, currency: 'USD' } }
}
const PLAIN_USAGE: FakeAcpStep = { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'usage_update', used: 10, size: 100 } }

/** A prompt that says hello and ends; then, on its own, the agent sends `after`. */
const thenOnItsOwn = (after: FakeAcpStep[]): FakeAcpScript => ({ prompt: { ...SAYS_HELLO.prompt, after } })

/** What a follow-up turn streamed through its io. */
interface FollowUpIo {
  events: RunEvent[]
  controller: AbortController
  snapshot: () => TurnSnapshot | undefined
  io: Parameters<FollowUpRequest['run']>[0]
}

function followUpIo(): FollowUpIo {
  const events: RunEvent[] = []
  const controller = new AbortController()
  let read: (() => TurnSnapshot) | undefined
  return {
    events,
    controller,
    snapshot: () => read?.(),
    io: { signal: controller.signal, onEvent: (event) => void events.push(event), registerSnapshot: (r) => { read = r } }
  }
}

function followUpWorld(options: WorldOptions = {}): ReturnType<typeof observedWorld> & { requests: FollowUpRequest[] } {
  const requests: FollowUpRequest[] = []
  const w = observedWorld({
    ...options,
    deps: { openFollowUp: (request) => void requests.push(request), followUpQuietMs: 60_000, ...options.deps }
  })
  return Object.assign(w, { requests })
}

const textOf = (result: { parts: { kind: string; text: string }[] }): string =>
  result.parts.filter((part) => part.kind === 'text').map((part) => part.text).join('')

describe('what a turn was started on', () => {
  /** A `turnModels` that keeps what it was told, in order. */
  function followed(): { log: string[]; turnModels: NonNullable<AcpDriverDeps['turnModels']> } {
    const log: string[] = []
    return { log, turnModels: { begin: ({ engine, model, followUp }) => {
      const turn = `${followUp ? 'follow-up ' : ''}${engine}/${model}`
      log.push(`begin ${turn}`)
      return { waiting: (reason) => log.push(`wait ${reason}`), sent: () => log.push(`sent ${turn}`), end: () => log.push(`end ${turn}`) }
    } } }
  }

  it('is the plan’s model even when a save lands before the prompt, and a follow-up keeps the live session’s', async () => {
    let model = 'opus'
    const { log, turnModels } = followed()
    const w = followUpWorld({ script: thenOnItsOwn(FOLLOW_UP_STEPS), launcher: 'claude', requestedModel: () => model,
      deps: { turnModels, followUpQuietMs: 50, withLock: async (_id, _owner, fn) => { model = 'haiku'; return fn() } } })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    await request.run(followUpIo().io)
    expect(log).toEqual(['begin claude/opus', 'sent claude/opus', 'end claude/opus', 'begin follow-up claude/opus', 'end follow-up claude/opus'])
  })

  it('is not recorded for a turn that fails before its prompt, nor followed where the plan names none', async () => {
    const failing = followed()
    const w = world({ script: SAYS_HELLO, requestedModel: () => null, spec: { command: '/nonexistent/agent' }, deps: { turnModels: failing.turnModels } })
    expect((await w.run()).error).toBeTruthy()
    expect(failing.log).toEqual(['begin opencode/null', 'end opencode/null'])
    const custom = followed()
    await world({ script: SAYS_HELLO, deps: { turnModels: custom.turnModels } }).run()
    expect(custom.log).toEqual([])
  })

  it('reports the wait for another chat’s turn, and a Stop while waiting ends the turn at once', async () => {
    const { log, turnModels } = followed()
    const w = world({ script: SAYS_HELLO, requestedModel: () => 'm', deps: { turnModels } })
    // Another chat's turn holds a process started on other settings.
    const release = w.pool.hold(AGENT_ID)
    await w.pool.acquire(AGENT_ID, { ...w.fake.spec, key: 'older' }, { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} })
    const stop = new AbortController()
    const turn = w.run({ chatId: 'chat-2', signal: stop.signal })
    await waitFor(() => log.includes('wait changed') || undefined, 'the wait')
    stop.abort()
    expect(await turn).toMatchObject({ stopReason: 'canceled' })
    expect(log).toEqual(['begin opencode/m', 'wait changed', 'wait null', 'end opencode/m'])
    expect(w.pool.status(AGENT_ID).state).toBe('running')
    release()
  })

  it('starts the next turn fresh, with the transcript, after the engine changed under a running turn', async () => {
    // The old engine's turn saves its own session at its end; the new engine
    // has never seen it, refuses the load and is sent the chat instead.
    const replayTranscript = vi.fn(async () => '[user] Earlier')
    const w = world({ script: { ...SAYS_HELLO, loadSession: { error: { code: -32002, message: 'Resource not found' } } }, deps: { replayTranscript } })
    w.sessions.set(CHAT_ID, 'the-old-engines-session')
    const result = await w.run({ runScope: RUN_SCOPE })
    expect(result.error).toBeUndefined()
    expect(replayTranscript).toHaveBeenCalledTimes(1)
    expect(w.sessions.get(CHAT_ID)).toBe('ses_fake')
  })
})

describe('whether the next message restarts the agent', () => {
  /** A world whose process runs on key `one`; `now` is what the settings say after it. */
  async function started(deps: Partial<AcpDriverDeps> = {}) {
    const now = { engine: 'opencode' as AcpLauncherId, key: 'one' as string | null, enabled: true }
    const specKey = vi.fn(async () => now.key)
    const folder = { ...FOLDER, get enabled() { return now.enabled }, get runtime() { return { engine: now.engine } } } as AcpFolderView
    const codex = { id: 'codex', plan: vi.fn(), specKey: vi.fn() } as unknown as AcpLauncher
    const w = world({ script: SAYS_HELLO, folder, specKey: () => 'one', launcherExtra: { specKey }, deps })
    const own = w.deps.launcher
    w.deps.launcher = (id) => id === 'codex' ? codex : own(id)
    const restarts = () => (w.driver as AcpDriver).nextTurnRestarts(USER_ID, ROW)
    expect(await restarts()).toBe(false)
    expect((await w.run()).error).toBeUndefined()
    return { w, now, specKey, codex, restarts }
  }

  it('is what its key says, and no longer once the setting is back or the process is gone', async () => {
    const { w, now, specKey, restarts } = await started()
    expect(await restarts()).toBe(false)
    now.key = 'two'
    expect(await restarts()).toBe(true)
    now.key = 'one'
    expect(await restarts()).toBe(false)
    // A plan that would refuse stops nothing.
    now.key = null
    expect(await restarts()).toBe(false)
    specKey.mockRejectedValueOnce(new Error('unreadable'))
    expect(await restarts()).toBe(false)
    now.key = 'two'
    now.enabled = false
    expect(await restarts()).toBe(false)
    now.enabled = true
    w.pool.retire(AGENT_ID)
    expect(await restarts()).toBe(false)
  })

  it('is no for an agent that is not a folder or a vault (a custom or remote one)', async () => {
    const { w, now, restarts } = await started()
    now.key = 'two'
    expect(await restarts()).toBe(true)
    w.deps.readRuntime = () => ({ type: 'custom' }) as never
    expect(await restarts()).toBe(false)
  })

  it('is yes for another engine, which is never planned or asked', async () => {
    const { now, codex, restarts } = await started()
    now.engine = 'codex'
    expect(await restarts()).toBe(true)
    expect(codex.plan).not.toHaveBeenCalled()
    expect(codex.specKey).not.toHaveBeenCalled()
  })

  it('compares the credentials’ part of the key on its own, and only when it can be told', async () => {
    let credentials: string | null = ':credentials:a'
    const { restarts } = await started({
      prepareCredentials: async (_agent, plan) => ({ ...plan, keyParts: { launcher: plan.spec.key, credentials: ':credentials:a' }, spec: { ...plan.spec, key: `${plan.spec.key}:credentials:a:github-identity:u` } }),
      credentialsKey: async () => credentials
    })
    expect(await restarts()).toBe(false)
    credentials = ':credentials:a:broker'
    expect(await restarts()).toBe(true)
    credentials = null
    expect(await restarts()).toBe(false)
  })
})

describe('a turn waiting for the process its own chat’s background work is on', () => {
  /** The background work of a chat's session speaks between turns. */
  const speaks = (sessionId: string): FakeAcpStep => ({ ...say('Merged.', 'bg'), sessionId } as FakeAcpStep)
  const asks: FakeAcpStep = { kind: 'permission' }

  /**
   * Chats as the app runs them (`runExecutionService`, `followUpTurnService`): one
   * run per chat, a follow-up behind whatever holds it. Each chat's first turn
   * gets `ses_fake_1`, `ses_fake_2`… in order; `prompts` are the old process's.
   */
  function chatsWorld(prompts: FakeAcpHandlerScript[]) {
    let key = 'old'
    const active = new Map<string, Promise<unknown>>()
    const opened: string[] = []
    const waits: string[] = []
    const held = <T>(chatId: string, run: () => Promise<T>): Promise<T> => {
      const turn = run().finally(() => { if (active.get(chatId) === turn) active.delete(chatId) })
      active.set(chatId, turn)
      return turn
    }
    const openFollowUp = (request: FollowUpRequest): void => void (async () => {
      while (active.has(request.chatId)) await active.get(request.chatId)
      if (!request.wanted()) return
      opened.push(request.chatId)
      await held(request.chatId, () => request.run(followUpIo().io))
    })()
    const w = observedWorld({
      script: { newSession: { uniqueIds: true }, prompt: { sequence: prompts } }, specKey: () => key, requestedModel: () => key,
      deps: { openFollowUp, followUpQuietMs: 50, turnModels: { begin: ({ chatId }) => ({
        waiting: (reason) => void waits.push(`${chatId} ${reason}`), sent: () => {}, end: () => {} }) } }
    })
    return {
      w, opened, waits, active,
      save: () => { key = 'new' },
      send: (chatId: string, signal?: AbortSignal) => held(chatId, () => w.run({ chatId, runScope: RUN_SCOPE, ...(signal ? { signal } : {}) })),
      /** Answer the `n`th ask, once it is there: how a test moves the running chat on. */
      answer: async (n: number, chatId: string) => {
        const asked = await waitFor(() => w.events.filter((event) => event.type === 'needs_input')[n], `ask ${n}`)
        if (asked.type === 'needs_input') w.driver.respond({ requestId: asked.requestId, chatId, agentId: AGENT_ID, kind: 'permission' }, { kind: 'permission', reply: 'once' })
      },
      asked: (n: number) => waitFor(() => w.events.filter((event) => event.type === 'needs_input').length > n, `ask ${n}`),
      starts: () => w.fake.log().filter((entry) => entry.dir === 'start').length
    }
  }
  const HELLO = SAYS_HELLO.prompt!

  it('starts once the other chat is done, whether the work spoke before the wait or during it', async () => {
    // Mutation: take the gate's hold without its chat and `a` never ends.
    for (const spoke of ['before', 'during'] as const) {
      const c = chatsWorld([HELLO, { emit: [asks, speaks('ses_fake_1'), asks] }, HELLO])
      await c.send('a')
      const d = c.send('d')
      await c.asked(0)
      c.save()
      const speak = async (): Promise<void> => { await c.answer(0, 'd'); await c.asked(1) }
      // Before: `a`'s run holds the chat (it is planning), so the follow-up cannot open.
      const blocker = deferred<void>()
      if (spoke === 'before') { c.active.set('a', blocker.promise); await speak() }
      const a = c.send('a')
      blocker.resolve()
      await waitFor(() => c.waits.includes('a changed'), 'the wait')
      if (spoke === 'during') await speak()
      expect(c.starts()).toBe(1)
      await c.answer(1, 'd')
      expect((await d).error).toBeUndefined()
      expect(textOf(await a)).toBe('Hello.')
      expect(c.starts()).toBe(2)
      // The replaced process took the work with it, as a message that replaces it always has.
      expect(c.opened).toEqual([])
      await waitFor(() => !c.w.pool.held(AGENT_ID), 'every hold to be released')
    }
  })

  it('does not wait at all with no other chat running, when the work speaks while the turn is planned', async () => {
    const c = chatsWorld([{ ...HELLO, after: [speaks('ses_fake_1')] }])
    const planning = deferred<void>()
    c.active.set('a', planning.promise)
    await c.w.run({ chatId: 'a', runScope: RUN_SCOPE })
    await waitFor(() => c.w.pool.held(AGENT_ID), 'the follow-up’s hold')
    c.save()
    const a = c.send('a')
    planning.resolve()
    expect(textOf(await a)).toBe('Hello.')
    expect(c.waits).toEqual([])
    expect(c.starts()).toBe(2)
    expect(c.opened).toEqual([])
  })

  it('opens the follow-up after a Stop during the wait; a third chat that joined the wait goes after it', async () => {
    // Mutation: drop the gate's hold for good when its chat waits, and `b` replaces the process under the work.
    const c = chatsWorld([HELLO, { emit: [asks, speaks('ses_fake_1'), asks] }])
    await c.send('a')
    const d = c.send('d')
    await c.asked(0)
    c.save()
    const stop = new AbortController()
    const a = c.send('a', stop.signal)
    const b = c.send('b')
    await waitFor(() => c.waits.includes('a changed') && c.waits.includes('b changed'), 'both waits')
    await c.answer(0, 'd')
    await c.asked(1)
    // The chat is not free the moment its turn stops: its work, pending still, has to hold the process.
    const closing = deferred<void>()
    c.active.set('a', closing.promise)
    stop.abort()
    expect(await a).toMatchObject({ stopReason: 'canceled' })
    await c.answer(1, 'd')
    await d
    await settle(100)
    expect(c.starts()).toBe(1)
    c.active.delete('a')
    closing.resolve()
    expect(textOf(await b)).toBe('Hello.')
    expect(c.opened).toEqual(['a'])
    expect(c.starts()).toBe(2)
  })

  it('lets two waiting chats, each with work of its own pending, both start', async () => {
    const c = chatsWorld([HELLO, HELLO, { emit: [asks, speaks('ses_fake_1'), speaks('ses_fake_2'), asks] }])
    await c.send('a')
    await c.send('b')
    const d = c.send('d')
    await c.asked(0)
    c.save()
    const a = c.send('a')
    await waitFor(() => c.waits.includes('a changed'), 'the wait')
    // `b`'s turn joins after its work spoke: until then that work holds the process.
    const blocker = deferred<void>()
    c.active.set('b', blocker.promise)
    await c.answer(0, 'd')
    await c.asked(1)
    await c.answer(1, 'd')
    await d
    await settle(50)
    expect(c.starts()).toBe(1)
    const b = c.send('b')
    blocker.resolve()
    expect([textOf(await a), textOf(await b)]).toEqual(['Hello.', 'Hello.'])
    expect(c.starts()).toBe(2)
  })
})

describe('the turn ceiling and the wait for the process', () => {
  it('ends a wait that outlasts its own limit, saying the message was not sent', async () => {
    const w = world({ script: SAYS_HELLO, deps: { turnCeilingMs: 300 } })
    const release = w.pool.hold(AGENT_ID)
    await w.pool.acquire(AGENT_ID, { ...w.fake.spec, key: 'older' }, { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} })
    expect((await w.run({ chatId: 'chat-2' })).error?.message).toContain('your message was not sent')
    expect(w.pool.status(AGENT_ID).state).toBe('running')
    release()
  })

  it('does not count the wait, and starts over once it ends', async () => {
    // Mutation: leave the timer running in `onProcessWait` and the turn fails while it waits.
    vi.useFakeTimers()
    try {
      let wait!: (reason: 'changed' | null) => void
      const pool = { ...createAcpProcessPool({ start: startAcpConnection }), acquire: (...args: Parameters<AcpProcessPool['acquire']>) => {
        wait = args[4]!
        return new Promise<AcpConnection>(() => {})
      } }
      const w = world({ deps: { pool, turnCeilingMs: 1_000 } })
      let ended = false
      const turn = w.run().finally(() => { ended = true })
      await vi.advanceTimersByTimeAsync(600)
      wait('changed')
      await vi.advanceTimersByTimeAsync(900)
      expect(ended).toBe(false)
      wait(null)
      await vi.advanceTimersByTimeAsync(990)
      expect(ended).toBe(false)
      await vi.advanceTimersByTimeAsync(10)
      expect(ended).toBe(true)
      expect((await turn).error?.message).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('MCP and ACP follow-up ownership', () => {
  it.each(['mcp-first', 'acp-first'] as const)('binds exactly one follow-up when %s wakes the session', async (order) => {
    let wake!: () => boolean
    const prepare = vi.fn(async (_user, _agent, _input, _plan, _stop, requestWake) => {
      wake = requestWake
      return { close() {}, hasCalls: () => false }
    }) as NonNullable<AcpDriverDeps['prepareConductor']>
    const w = followUpWorld({ script: order === 'acp-first' ? thenOnItsOwn([say('Background', 'background')]) : SAYS_HELLO,
      deps: { prepareConductor: prepare, followUpQuietMs: 50 } })
    await w.run({ runScope: RUN_SCOPE })
    if (order === 'acp-first') await waitFor(() => w.requests[0], 'ACP follow-up')
    expect(wake()).toBe(true)
    const request = await waitFor(() => w.requests[0], 'MCP follow-up')
    await request.run(followUpIo().io)
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(w.requests).toHaveLength(1)
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })
})

describe('a turn the agent starts on its own', () => {
  it.each([true, false])('a follow-up runs unattended exactly when the turn that armed it did (%s)', async (unattended) => {
    // Mutation: drop `unattended` from `runFollowUp`'s input and a person-less chat's follow-up reads as attended.
    const seen: Array<boolean | undefined> = []
    const prepare = vi.fn(async (_user, _agent, input) => {
      seen.push(input.unattended)
      return { close() {}, hasCalls: () => false }
    }) as NonNullable<AcpDriverDeps['prepareConductor']>
    const w = followUpWorld({ script: thenOnItsOwn(FOLLOW_UP_STEPS), deps: { prepareConductor: prepare, followUpQuietMs: 50 } })
    await w.run({ runScope: RUN_SCOPE, ...(unattended ? { unattended: true } : {}) })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    await request.run(followUpIo().io)
    expect(seen).toEqual(unattended ? [true, true] : [undefined, undefined])
  })

  it('defers a Code Mode call for a lease that owns them in a turn the agent starts too', async () => {
    // Mutation: drop the follow-up path's `deferCodeModeCalls` call and the
    // owned `execute` is drawn while it runs — a card its conductor then
    // cannot take back.
    const exec = (update: Record<string, unknown>): FakeAcpStep => ({ kind: 'update', sessionId: 'ses_fake', update: { toolCallId: 'exec_1', ...update } })
    const steps = [
      exec({ sessionUpdate: 'tool_call', title: 'execute', kind: 'other', status: 'pending', rawInput: {} }),
      exec({ sessionUpdate: 'tool_call_update', status: 'in_progress', rawInput: { code: 'return await tools["cinna"].probe()' } }),
      exec({ sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: { metadata: { toolCalls: [{ tool: 'cinna.probe', status: 'completed' }] } } }),
      say('Background', 'background')
    ]
    let owned = false
    const w = followUpWorld({ script: thenOnItsOwn(steps), deps: { followUpQuietMs: 50, prepareConductor: async () => ({
      close() {}, hasCalls: () => false, ownsCodeModeCalls: true, owns: (id: string) => owned && id === 'exec_1',
      observe: (notification) => { if ((notification.update as { status?: string }).status === 'completed') owned = true; return false }
    }) } })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(textOf(result)).toContain('Background')
    expect(result.parts.filter((part) => part.toolId === 'exec_1')).toEqual([])
  })

  it('is asked for in the chat’s scope and driven to the usage update that carries a cost', async () => {
    const w = followUpWorld({ script: thenOnItsOwn(FOLLOW_UP_STEPS), launcher: 'claude' })
    const first = await w.run({ runScope: RUN_SCOPE })
    expect(first.text).toBe('Hello.')

    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    expect(request).toMatchObject({ chatId: CHAT_ID, agentId: AGENT_ID, driverId: 'acp', scope: RUN_SCOPE })
    expect(w.scopes[0]).toMatchObject(RUN_SCOPE)

    const f = followUpIo()
    const started = Date.now()
    const result = await request.run(f.io)

    // The marker, not the sixty-second quiet spell.
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.error).toBeUndefined()
    expect(result.taskState).toBeUndefined()
    expect(textOf(result)).toBe('Output: `probe-done`')
    expect(result.parts.some((part) => part.kind === 'tool' || part.toolName !== undefined)).toBe(true)
    expect(f.events.some((event) => event.type === 'delta')).toBe(true)
    // The task updates before the trigger went to the activity hook, not the turn.
    expect(w.updates.map((u) => u.kind)).toEqual(['async_task_state_update', 'async_task_state_update', 'usage_update'])
    // Listening again afterwards, and nothing else was asked for.
    await settle(100)
    expect(w.requests).toHaveLength(1)
    expect([...w.observed]).toEqual(['ses_fake'])
  })

  it('reports its cost to the session once, from the costed usage update alone', async () => {
    const changes: SessionTelemetryChange[] = []
    const w = followUpWorld({ script: thenOnItsOwn(FOLLOW_UP_STEPS), launcher: 'claude',
      deps: { telemetry: { report: (_chatId, change) => void changes.push(change) } } })
    await w.run({ runScope: RUN_SCOPE })
    changes.length = 0
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(result.telemetry).toMatchObject({ tokenScope: 'none', costUsd: 0.0407752, contextUsedAfter: 16_470 })
    const turns = changes.filter((change) => change.type === 'turn')
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ sessionId: 'ses_fake', message: { costUsd: 0.0407752 } })
  })

  it('takes its tokens from the raw result when the stream carries one', async () => {
    const changes: SessionTelemetryChange[] = []
    const result = resultMessage({ costs: { 'claude-sonnet-5-20260101': 0.02 }, usage: { input: 7, output: 90, cacheRead: 12_000, cacheWrite: 300 } })
    const w = followUpWorld({
      script: thenOnItsOwn([say('Working', 'm1'), { kind: 'delay', ms: 300 },
        { kind: 'notify', method: '_claude/sdkMessage', params: sdkParams(result, 'ses_fake') }, COSTED_USAGE]),
      launcher: 'claude',
      deps: { telemetry: { report: (_chatId, change) => void changes.push(change) } }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const turn = await request.run(followUpIo().io)
    expect(turn.telemetry).toMatchObject({ tokens: { input: 7, output: 90, cacheRead: 12_000, cacheWrite: 300 }, tokenScope: 'turn', requests: 2 })
  })

  it('keeps the raw frames that arrived before it was bound: its request, the cache clock and an early result', async () => {
    const changes: SessionTelemetryChange[] = []
    const result = resultMessage({ costs: { 'claude-sonnet-5-20260101': 0.02 }, usage: { input: 7, output: 90, cacheRead: 12_000, cacheWrite: 300 }, numTurns: 1 })
    const raw = (message: object): FakeAcpStep => ({ kind: 'notify', method: '_claude/sdkMessage', params: sdkParams(message, 'ses_fake') })
    const w = followUpWorld({
      // A raw frame before the trigger opens nothing and is dropped; the ones after it are the follow-up's.
      script: thenOnItsOwn([raw(assistantMessage({ id: 'msg_before', input: 1 })), say('Working', 'm1'),
        raw(assistantMessage({ id: 'msg_1', input: 3, cacheRead: 15_000, write1h: 2_000 })), raw(result), COSTED_USAGE]),
      launcher: 'claude',
      deps: { telemetry: { report: (_chatId, change) => void changes.push(change) } }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    // Everything reaches the gate before the follow-up is bound.
    await settle(200)
    changes.length = 0
    const turn = await request.run(followUpIo().io)
    expect(turn.telemetry).toMatchObject({ tokens: { input: 7, output: 90, cacheRead: 12_000, cacheWrite: 300 }, tokenScope: 'turn', requests: 1 })
    const requests = changes.filter((change) => change.type === 'request')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ input: 17_003, cacheWrite1h: 2_000 })
  })

  it('is not ended by a usage update without a cost', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([say('one ', 'm1'), PLAIN_USAGE, { kind: 'delay', ms: 150 }, say('two', 'm1'), COSTED_USAGE])
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(textOf(result)).toBe('one two')
  })

  it('ends after a quiet spell when the engine sends no end marker', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1')]), deps: { followUpQuietMs: 250 } })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const started = Date.now()
    const result = await request.run(followUpIo().io)
    expect(Date.now() - started).toBeGreaterThanOrEqual(240)
    expect(result.error).toBeUndefined()
    expect(textOf(result)).toBe('Merged.')
    expect(w.fake.received('session/cancel')).toHaveLength(0)
  })

  it('does not count a tool call still running as quiet, and gives up at the ceiling', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([
        { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'tool_call', toolCallId: 'call_bg', title: 'Bash', status: 'in_progress' } }
      ]),
      deps: { followUpQuietMs: 100, turnCeilingMs: 600 }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const started = Date.now()
    const result = await request.run(followUpIo().io)

    expect(Date.now() - started).toBeGreaterThanOrEqual(590)
    expect(result.error?.message).toBe('The agent stopped responding and the turn was ended.')
    expect(w.fake.received('session/cancel')).toHaveLength(1)
  })

  it('sends session/cancel on Stop and ends canceled once the agent ends its turn', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([say('working', 'm1'), { kind: 'awaitCancel', sessionId: 'ses_fake' }, COSTED_USAGE])
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const running = request.run(f.io)
    await waitFor(() => f.events.some((event) => event.type === 'delta'), 'the first delta')

    f.controller.abort()
    const result = await running
    expect(w.fake.received('session/cancel')).toHaveLength(1)
    expect(result.taskState).toBe('canceled')
    expect(result.stopReason).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(textOf(result)).toBe('working')
    // Acknowledged by the end marker: the process was not retired.
    expect(w.pool.status(AGENT_ID).state).toBe('running')
  })

  it('parks a permission asked between turns, posts it for the Inbox, and takes the answer through respond', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([{ kind: 'permission', sessionId: 'ses_fake' }, say('Merged.', 'm1'), COSTED_USAGE]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const running = request.run(f.io)

    const asked = await waitFor(
      () => f.events.find((event): event is Extract<RunEvent, { type: 'needs_input' }> => event.type === 'needs_input'),
      'the needs_input event'
    )
    // Not refused after ten seconds, nor at once.
    await settle(100)
    expect(w.fake.answers('session/request_permission')).toHaveLength(0)
    expect(asked.resume).toBe('reply')

    const outcome = w.driver.respond(
      { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'once' }
    )
    expect(outcome).toEqual({ delivered: true })
    const result = await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(f.events.some((event) => event.type === 'input_resolved')).toBe(true)
    expect(result.text).toContain('Merged.')
  })

  it('drops a late update for the saved turn’s tool call and a text chunk with no message id, and opens nothing', async () => {
    const w = followUpWorld({
      script: {
        prompt: {
          emit: [
            { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_exec', title: 'exec', status: 'in_progress' } },
            { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: { type: 'text', text: 'Started.' } } }
          ],
          after: [
            { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_exec', status: 'completed' } },
            say('**Task stopped by user:** sleep 120.')
          ]
        }
      }
    })
    await w.run({ runScope: RUN_SCOPE })
    await settle(300)
    expect(w.requests).toEqual([])
    expect(w.updates).toEqual([])
  })

  it('opens two follow-ups for two unprompted turns in a row', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('first', 'm1'), COSTED_USAGE, say('second', 'm2'), COSTED_USAGE]) })
    await w.run({ runScope: RUN_SCOPE })
    // Let both turns arrive before the first is opened: the second is what the
    // first leaves behind.
    await settle(200)
    const one = await waitFor(() => w.requests[0], 'the first request')
    const firstResult = await one.run(followUpIo().io)
    const two = await waitFor(() => w.requests[1], 'the second request')
    const secondResult = await two.run(followUpIo().io)

    expect(textOf(firstResult)).toBe('first')
    expect(textOf(secondResult)).toBe('second')
    expect(w.requests).toHaveLength(2)
  })

  it('hands what was held to a turn the user starts on the same session, and opens nothing for it', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1'), { kind: 'permission', sessionId: 'ses_fake' }]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    // Not opened (the chat is busy, say); the ask reaches the gate meanwhile.
    await settle(200)
    expect(w.fake.answers('session/request_permission')).toHaveLength(0)

    const second = await w.run({ runScope: RUN_SCOPE })
    expect(request.wanted()).toBe(false)
    expect(second.text).toContain('Merged.')
    expect(second.text).toContain('Hello.')
    // The held ask was the second turn's: parked there, and released when it ended.
    const answer = await waitFor(() => w.fake.answers('session/request_permission')[0], 'the ask to be answered')
    expect(answer.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
  })

  it('refuses a held ask and stops listening when the follow-up is abandoned', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([{ kind: 'permission', sessionId: 'ses_fake' }]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')

    request.abandon('the chat no longer answers to this agent')
    await waitFor(() => w.fake.answers('session/request_permission')[0], 'the refusal')
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect([...w.observed]).toEqual([])
    expect(request.wanted()).toBe(false)
  })

  it('opens nothing for a turn with no chat scope of its own, and the listener still hears it', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1')]) })
    await w.run()
    await waitFor(() => w.updates.length > 0, 'the update to reach the listener')
    expect(w.requests).toEqual([])
    expect(w.updates).toEqual([{ sessionId: 'ses_fake', kind: 'agent_message_chunk', text: 'Merged.' }])
  })

  it('offers what it streamed so far, for the save at quit', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('half a reply', 'm1'), { kind: 'awaitCancel', sessionId: 'ses_fake' }]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const running = request.run(f.io)
    await waitFor(() => f.snapshot()?.parts.length, 'a snapshot with parts')
    expect(f.snapshot()!.parts.map((part) => part.text).join('')).toBe('half a reply')
    f.controller.abort()
    await running
  })

  it('ends with an error when the process goes away under it', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('working', 'm1'), { kind: 'delay', ms: 200 }, { kind: 'exit', code: 1 }]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const result = await request.run(f.io)
    expect(result.error?.message).toBe(ACP_FOLLOW_UP_EXITED)
    expect(textOf(result)).toBe('working')
  })
})

describe('a turn the agent starts on its own, at the edges', () => {
  it('keeps the process from the reaper while it waits to be opened, and lets go once it is dropped', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1')]), reapMs: 150 })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    expect(w.pool.held(AGENT_ID)).toBe(true)
    // Well past the reap: the chat is busy, say, and the follow-up waits.
    await settle(500)
    expect(w.pool.status(AGENT_ID).state).toBe('running')

    request.abandon('the chat is in the trash')
    expect(w.pool.held(AGENT_ID)).toBe(false)
    await waitFor(() => w.pool.status(AGENT_ID).state === 'stopped', 'the idle reap')
  })

  it('lets go of the waiting hold once the follow-up runs, and the run’s own hold once it ends', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1'), COSTED_USAGE]), launcher: 'claude' })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    await request.run(followUpIo().io)
    expect(w.pool.held(AGENT_ID)).toBe(false)
  })

  it('lets go of the waiting hold when a user turn takes the traffic', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1')]) })
    await w.run({ runScope: RUN_SCOPE })
    await waitFor(() => w.requests[0], 'the follow-up request')
    await w.run({ runScope: RUN_SCOPE })
    expect(w.pool.held(AGENT_ID)).toBe(false)
  })

  it('lets go of the waiting hold when the process exits', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1'), { kind: 'delay', ms: 200 }, { kind: 'exit', code: 1 }]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    expect(w.pool.held(AGENT_ID)).toBe(true)
    await waitFor(() => w.pool.status(AGENT_ID).state === 'exited', 'the exit')
    await waitFor(() => !w.pool.held(AGENT_ID), 'the hold to be released')
    expect(request.wanted()).toBe(false)
  })

  it('is not ended by a pause on an engine that marks its turns’ end', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([say('one ', 'm1'), { kind: 'delay', ms: 500 }, say('two', 'm1'), COSTED_USAGE]),
      launcher: 'claude',
      deps: { followUpQuietMs: 100 }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(textOf(result)).toBe('one two')
    await settle(100)
    expect(w.requests).toHaveLength(1)
  })

  it('on an engine that marks its turns’ end, waits for the marker rather than a quiet spell, up to the ceiling', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([say('thinking', 'm1')]),
      costedEnd: true,
      deps: { followUpQuietMs: 100, turnCeilingMs: 600 }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const started = Date.now()
    const result = await request.run(followUpIo().io)
    expect(Date.now() - started).toBeGreaterThanOrEqual(590)
    expect(result.error?.message).toBe('The agent stopped responding and the turn was ended.')
  })

  it('ends canceled on a Stop the agent never acknowledges, and leaves the process running', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('working', 'm1'), { kind: 'awaitCancel', sessionId: 'ses_fake' }]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const running = request.run(f.io)
    await waitFor(() => f.events.some((event) => event.type === 'delta'), 'the first delta')

    f.controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(textOf(result)).toBe('working')
    await settle(200)
    expect(w.pool.status(AGENT_ID).state).toBe('running')
    expect(w.connections[0].alive).toBe(true)
  })

  it('gives held updates back when the user turn that took them failed first, and opens a follow-up for them', async () => {
    // An engine that cannot load sessions: the second turn asks for a fresh
    // one, and that fails before the held traffic is replayed.
    const w = followUpWorld({
      script: {
        ...thenOnItsOwn([say('Merged.', 'm1'), { kind: 'permission', sessionId: 'ses_fake' }, COSTED_USAGE]),
        initialize: { response: { agentCapabilities: {} } }
      }
    })
    await w.run({ runScope: RUN_SCOPE })
    const first = await waitFor(() => w.requests[0], 'the follow-up request')
    // The ask reaches the gate too.
    await settle(300)

    w.connections[0].newSession = async () => { throw new Error('quota exceeded') }
    const failed = await w.run({ runScope: RUN_SCOPE })
    expect(failed.error).toBeDefined()
    expect(first.wanted()).toBe(false)
    // The ask was refused; the update opened a new follow-up.
    const answer = await waitFor(() => w.fake.answers('session/request_permission')[0], 'the refusal')
    expect(answer.result).toEqual({ outcome: { outcome: 'cancelled' } })
    const second = await waitFor(() => w.requests[1], 'the second follow-up request')
    const result = await second.run(followUpIo().io)
    expect(textOf(result)).toBe('Merged.')
  })

  it('keeps listening to the session when a follow-up is dropped because the chat stayed busy', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([{ kind: 'permission', sessionId: 'ses_fake' }, { kind: 'delay', ms: 300 }, say('again', 'm2'), COSTED_USAGE])
    })
    await w.run({ runScope: RUN_SCOPE })
    const first = await waitFor(() => w.requests[0], 'the follow-up request')

    first.abandon('the chat stayed busy', { keepListening: true })
    const answer = await waitFor(() => w.fake.answers('session/request_permission')[0], 'the refusal')
    expect(answer.result).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(first.wanted()).toBe(false)
    expect([...w.observed]).toEqual(['ses_fake'])
    expect(w.pool.held(AGENT_ID)).toBe(false)

    const second = await waitFor(() => w.requests[1], 'the next follow-up request')
    expect(textOf(await second.run(followUpIo().io))).toBe('again')
  })

  it('ends at once, with nothing, when a user turn took its traffic before it ran', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Merged.', 'm1')]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    await w.run({ runScope: RUN_SCOPE })

    const started = Date.now()
    const result = await request.run(followUpIo().io)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(result.parts).toEqual([])
    expect(w.pool.held(AGENT_ID)).toBe(false)
  })

  it('leaves no listener on the process for a follow-up that ended', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('first', 'm1'), COSTED_USAGE, say('second', 'm2'), COSTED_USAGE]), launcher: 'claude' })
    await w.run({ runScope: RUN_SCOPE })
    await settle(200)
    const connection = w.connections[0]
    const then = vi.spyOn(connection.exited, 'then')

    const one = await waitFor(() => w.requests[0], 'the first request')
    const f = followUpIo()
    const running = one.run(f.io)
    await waitFor(() => exitListenerCount(connection) === 1, 'the running follow-up’s listener')
    await running
    expect(exitListenerCount(connection)).toBe(0)
    const two = await waitFor(() => w.requests[1], 'the second request')
    await two.run(followUpIo().io)
    expect(exitListenerCount(connection)).toBe(0)
    // One `then` on the process's exit for the connection, not one per turn.
    expect(then.mock.calls.length).toBeLessThanOrEqual(1)
  })
})

describe('a permission ask', () => {
  const ASKS: FakeAcpScript = {
    prompt: {
      emit: [
        {
          kind: 'update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_1',
            title: 'write',
            kind: 'edit',
            status: 'pending'
          }
        },
        {
          kind: 'permission',
          toolCall: {
            toolCallId: 'call_1',
            title: '/tmp/agents/pineapple/notes.txt',
            kind: 'edit',
            status: 'pending',
            rawInput: { filepath: '/tmp/agents/pineapple/notes.txt', diff: '+hi' }
          }
        }
      ]
    }
  }

  it('parks, announces itself, and answers the agent with the option the user chose', async () => {
    const w = world({ script: ASKS })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked).toMatchObject({
      resume: 'reply',
      request: { kind: 'permission', action: 'edit', callId: 'call_1' }
    })
    expect(pendingRequests.owner(asked.requestId)?.chatId).toBe(CHAT_ID)

    expect(
      w.driver.respond(
        { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
        { kind: 'permission', reply: 'once' }
      )
    ).toEqual({ delivered: true })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' }
    })
  })

  it('answers `allow_once` for an *Always allow*, and writes the rule beside the folder', async () => {
    // OpenCode's own `always` writes a per-project row that survives the
    // process and silences later sessions; Claude's writes into `~/.claude`.
    const w = world({ script: ASKS })
    const running = w.run()
    const asked = await askedFor(w)
    const request = pendingRequests.owner(asked.requestId)
    expect(request).not.toBeNull()
    expect(
      w.driver.respond(
        {
          requestId: asked.requestId,
          chatId: CHAT_ID,
          agentId: AGENT_ID,
          kind: 'permission',
          request: { action: 'edit', resources: ['/tmp/agents/pineapple/notes.txt'], savable: [] }
        },
        { kind: 'permission', reply: 'always' }
      )
    ).toEqual({ delivered: true, remembered: true })
    await running
    expect(w.grants).toEqual([
      { action: 'edit', resources: ['/tmp/agents/pineapple/notes.txt'], savable: [] }
    ])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' }
    })
  })

  it('settles a covered ask silently, with no block and no wait', async () => {
    const w = world({ script: ASKS, granted: true })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' }
    })
  })

  it('answers `cancelled` when the agent offers nothing but an always', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            {
              kind: 'permission',
              options: [{ optionId: 'always', kind: 'allow_always', name: 'Always allow' }],
              toolCall: { toolCallId: 'call_1', kind: 'edit', status: 'pending' }
            }
          ]
        }
      },
      granted: true
    })
    await w.run()
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'cancelled' }
    })
  })

  it('denies when the user says no, in words written for the model', async () => {
    const w = world({ script: ASKS })
    const running = w.run()
    const asked = await askedFor(w)
    expect(
      w.driver.respond(
        { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
        { kind: 'permission', reply: 'reject' }
      )
    ).toEqual({ delivered: true })
    const result = await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' }
    })
    // The transcript says a person decided, not that the request lapsed.
    expect(result.parts.map((part) => part.text)).toContain('Denied.')
  })

  it('answers an ask that arrives after the agent has already replied', async () => {
    // The regression the whole phase turns on. Under the in-process SDK a
    // string prompt closed the CLI's stdin at the first result, and a
    // background subagent's ask then arrived over a closed pipe — reported to
    // the model as "Tool permission request failed: AbortError: Stream closed",
    // seventeen times in the transcript that produced the memory note. There is
    // no stdin to close here: the ask is a request on a live connection,
    // whenever it comes.
    const w = world({
      script: {
        prompt: {
          emit: [
            {
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'I will report back.' }
              }
            },
            {
              kind: 'permission',
              toolCall: {
                toolCallId: 'call_bg',
                kind: 'execute',
                status: 'pending',
                rawInput: { command: 'ledger --sync' }
              }
            },
            {
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ' Done: 42 bills.' }
              }
            }
          ]
        }
      }
    })
    const running = w.run()
    const asked = await askedFor(w)
    w.driver.respond(
      { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'once' }
    )
    const result = await running
    expect(result.error).toBeUndefined()
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' }
    })
    expect(result.text).toContain('Done: 42 bills.')
  })

  it('denies, in words written for the model, when the park expires', async () => {
    const w = world({ script: ASKS })
    const running = w.run()
    const asked = await askedFor(w)
    expect(pendingRequests.resolve(asked.requestId, { kind: 'rejected' })).not.toBeNull()
    const result = await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' }
    })
    // An expiry, not a stop, and the two read differently.
    expect(result.parts.map((part) => part.text)).toContain('No answer — the request expired.')
  })
})

describe('a refusal the engine answers by ending its prompt', () => {
  // Codex (its only reject option is "No, and tell Codex what to do
  // differently") and OpenCode 2 end the prompt `cancelled` on a refusal, and
  // Codex leaves the refused call `in_progress`. Claude Code answers with a
  // tool result and goes on (`end_turn`). One Deny must not read as a Stop.
  const patchCall: FakeAcpStep = {
    kind: 'update',
    update: { sessionUpdate: 'tool_call', toolCallId: 'call_p', title: 'Edit notes.txt', kind: 'edit', status: 'in_progress' }
  }
  const askPatch: FakeAcpStep = {
    kind: 'permission',
    toolCall: { toolCallId: 'call_p', title: 'Edit notes.txt', kind: 'edit', status: 'pending', rawInput: { path: 'notes.txt' } }
  }
  const chunk = (text: string): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  })
  /** The Codex shape: ask, and end the prompt `cancelled` once answered. */
  const endsOnRefusal: FakeAcpHandlerScript = { emit: [patchCall, askPatch], response: { stopReason: 'cancelled' } }
  const promptText = (w: World, index: number): string =>
    JSON.stringify(w.fake.received('session/prompt')[index]?.params?.prompt ?? null)
  const deny = async (w: World, nth = 0): Promise<void> => {
    const asked = await waitFor(
      () => w.events.filter((event): event is Extract<RunEvent, { type: 'needs_input' }> => event.type === 'needs_input')[nth],
      `ask ${nth + 1}`
    )
    expect(w.driver.respond(
      { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'reject' }
    )).toEqual({ delivered: true })
  }

  it('re-prompts the same session once, saying it was not a stop, and the turn completes with that answer', async () => {
    // Mutation: drop the continuation → one prompt, and the turn ends canceled.
    const w = world({
      launcher: 'codex',
      script: { prompt: { sequence: [endsOnRefusal, { emit: [chunk('Done without the edit.')] }] } }
    })
    const running = w.run()
    await deny(w)
    const result = await running
    expect(result.error).toBeUndefined()
    expect(result.taskState).not.toBe('canceled')
    expect(result.text).toContain('Done without the edit.')
    const prompts = w.fake.received('session/prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params?.sessionId).toBe(prompts[0].params?.sessionId)
    expect(promptText(w, 1)).toContain('The user denied “Edit notes.txt”.')
    expect(promptText(w, 1)).toContain('This was not a request to stop')
    expect(w.fake.received('session/cancel')).toHaveLength(0)
    // The refused call the engine left open is closed, with why.
    expect(result.parts).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolId: 'call_p', text: 'Denied by the user.' }))
  })

  it('sends nothing more when the engine answers the refusal and finishes (Claude)', async () => {
    const w = world({
      launcher: 'claude',
      script: { prompt: { emit: [patchCall, askPatch, chunk('I will not edit it.')] } }
    })
    const running = w.run()
    await deny(w)
    const result = await running
    expect(result.taskState).not.toBe('canceled')
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  it('does not continue a turn the user stopped while the ask was parked', async () => {
    const w = world({ launcher: 'codex', script: { prompt: { sequence: [endsOnRefusal, { emit: [chunk('unwanted')] }] } } })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await askedFor(w)
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  it(`continues at most ${DENIAL_CONTINUE_LIMIT} times, then ends the turn as a cancelled prompt`, async () => {
    const w = world({ launcher: 'codex', script: { prompt: { sequence: [endsOnRefusal] } } })
    const running = w.run()
    for (let nth = 0; nth <= DENIAL_CONTINUE_LIMIT; nth++) await deny(w, nth)
    const result = await running
    expect(w.fake.received('session/prompt')).toHaveLength(1 + DENIAL_CONTINUE_LIMIT)
    expect(result.taskState).toBe('canceled')
  })

  it('does not continue on an ask that expired: the turn ends as a cancelled prompt', async () => {
    // Mutation: record an expiry as a refusal → a second prompt, and the turn completes.
    const w = world({
      launcher: 'codex',
      script: { prompt: { sequence: [endsOnRefusal, { emit: [chunk('Moving on.')] }] } }
    })
    const running = w.run()
    const asked = await askedFor(w)
    expect(pendingRequests.resolve(asked.requestId, { kind: 'rejected' })).not.toBeNull()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.text).not.toContain('Moving on.')
    expect(w.fake.received('session/prompt')).toHaveLength(1)
    expect(result.parts).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolId: asked.requestId, text: 'No answer — the request expired.' }))
  })

  it('does not continue a turn the user stopped during the continuation prompt', async () => {
    // Mutation: drop the Stop guards from the loop → a third prompt goes out on a stopped turn.
    const askAgain: FakeAcpStep = {
      kind: 'permission',
      toolCall: { toolCallId: 'call_r', title: 'Edit other.txt', kind: 'edit', status: 'pending', rawInput: { path: 'other.txt' } }
    }
    const w = world({
      launcher: 'codex',
      script: { prompt: { sequence: [
        endsOnRefusal,
        { emit: [chunk('Working.'), askAgain, { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } },
        { emit: [chunk('unwanted')] }
      ] } }
    })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await deny(w, 0)
    // Denied during the continuation, then stopped before the engine ended it.
    await deny(w, 1)
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(result.text).not.toContain('unwanted')
    expect(w.fake.received('session/prompt')).toHaveLength(2)
    expect(w.fake.received('session/cancel')).toHaveLength(1)
  })

  it('releases an ask the engine abandoned, and continues naming only the one refused', async () => {
    // Mutation: continue without releasing the parks → the other block stays
    // answerable, and answering it lands in the continuation's refusals.
    const otherCall: FakeAcpStep = {
      kind: 'update',
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_q', title: 'Run the tests', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test' } }
    }
    const otherAsk: FakeAcpStep = {
      kind: 'permission', noWait: true,
      toolCall: { toolCallId: 'call_q', title: 'Run the tests', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } }
    }
    const w = world({
      launcher: 'codex',
      script: { prompt: { sequence: [
        { emit: [patchCall, otherCall, otherAsk, askPatch], response: { stopReason: 'cancelled' } },
        { emit: [{ kind: 'delay', ms: 150 }, chunk('Done without the edit.')] }
      ] } }
    })
    const running = w.run()
    const other = await askedFor(w)
    await deny(w, 1)
    await waitFor(() => w.fake.received('session/prompt').length === 2, 'the continuation')
    // Not answerable any more: the engine abandoned it.
    expect(w.driver.respond(
      { requestId: other.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'reject' }
    )).not.toEqual({ delivered: true })
    const result = await running
    expect(result.taskState).not.toBe('canceled')
    expect(result.text).toContain('Done without the edit.')
    const prompts = w.fake.received('session/prompt')
    expect(prompts).toHaveLength(2)
    expect(promptText(w, 1)).toContain('The user denied “Edit notes.txt”.')
    expect(promptText(w, 1)).not.toContain('Run the tests')
    expect(result.parts).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolId: other.requestId, text: 'Not answered — the agent moved on without it.' }))
    expect(w.events).toContainEqual(expect.objectContaining({ type: 'input_resolved', requestId: other.requestId }))
    // The other call is not closed for the engine: it may still be running.
    expect(result.parts).not.toContainEqual(expect.objectContaining({ kind: 'tool_result', toolId: 'call_q' }))
  })

  it('tells a chat-owned runtime a tool is not allowed in this chat, and stays bounded', async () => {
    // Mutation: drop not_allowed from the refusals → one prompt, nothing said.
    const w = world({ launcher: 'codex', script: { prompt: { sequence: [endsOnRefusal] } } })
    const owned = { ...ROW, driverConfig: { ...ROW.driverConfig, conductorChatId: CHAT_ID } }
    const result = await w.driver.run(USER_ID, owned, { chatId: CHAT_ID, wireContent: 'hello', signal: new AbortController().signal, onEvent: (event) => void w.events.push(event) })
    expect(w.events.some((event) => event.type === 'needs_input')).toBe(false)
    expect(w.fake.received('session/prompt')).toHaveLength(1 + DENIAL_CONTINUE_LIMIT)
    expect(promptText(w, 1)).toContain('“Edit notes.txt” is not allowed in this chat, so it was refused.')
    expect(result.taskState).toBe('canceled')
    expect(result.parts).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolId: 'call_p', text: 'Not allowed in this chat.' }))
  })

  it('asks the user about a native action of a workspace chat, and keeps Always allow for the chat', async () => {
    // Mutation: drop the workspace exception from the chat-owned refusal and
    // the edit is refused as "not allowed in this chat", never asked.
    const grants: unknown[] = []
    const w = world({ launcher: 'codex', script: { prompt: { emit: [patchCall, askPatch, chunk('Edited.')] } }, deps: {
      readRuntime: () => ({ type: 'folder', folder: { ...FOLDER, runtime: { engine: 'codex' } }, validate() {},
        readSession: () => null, saveSession() {}, isGranted: () => false,
        rememberGrant: (request) => { grants.push(request); return true }, rememberScope: 'chat' })
    } })
    const owned = { ...ROW, driverConfig: { ...ROW.driverConfig, conductorChatId: CHAT_ID, conductorToolPolicy: 'workspace' } }
    const running = w.driver.run(USER_ID, owned, { chatId: CHAT_ID, wireContent: 'hello', signal: new AbortController().signal, onEvent: (event) => void w.events.push(event) })
    const asked = await waitFor(() => w.events.find((event): event is Extract<RunEvent, { type: 'needs_input' }> => event.type === 'needs_input'), 'the ask')
    expect(asked.request).toMatchObject({ kind: 'permission', rememberScope: 'chat' })
    w.driver.respond({ requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission',
      request: { action: 'edit', resources: ['notes.txt'], savable: [] } }, { kind: 'permission', reply: 'always' })
    const result = await running
    expect(grants).toHaveLength(1)
    expect(result.parts).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolId: asked.requestId, text: 'Allowed, and remembered for this chat.' }))
  })

  it('gives a stall during a continuation prompt its one retry', async () => {
    // Mutation: run the stall retry only before the continuations → the turn fails on the stall.
    const bareCall: FakeAcpStep = {
      kind: 'update',
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_w', title: 'write', kind: 'edit', status: 'pending', rawInput: {} }
    }
    const w = world({
      launcher: 'opencode',
      script: { prompt: { sequence: [
        endsOnRefusal,
        { emit: [bareCall, { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } },
        { emit: [chunk('Report written.')] }
      ] } },
      deps: { toolStallMs: 300, turnCeilingMs: 60_000 }
    })
    const running = w.run()
    await deny(w)
    const result = await running
    expect(result.error).toBeUndefined()
    expect(result.text).toContain('Report written.')
    const prompts = w.fake.received('session/prompt')
    expect(prompts).toHaveLength(3)
    expect(prompts[2].params?.prompt).toEqual([{ type: 'text', text: TOOL_STALL_RETRY_PROMPT }])
  })

  it('does not continue a turn a trusted task control ended', async () => {
    let settle!: Parameters<NonNullable<AcpDriverDeps['prepareConductor']>>[4]
    const w = world({
      launcher: 'codex',
      script: { prompt: { sequence: [
        { emit: [patchCall, askPatch, { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } },
        { emit: [chunk('unwanted')] }
      ] } },
      deps: { prepareConductor: async (_user, _agent, _input, _plan, report) => { settle = report; return { close() {}, hasCalls: () => false } } }
    })
    const running = w.run()
    await deny(w)
    settle({ control: { kind: 'finish', summary: 'Verified' } })
    const result = await running
    expect(result.taskState).toBe('completed')
    expect(result.control).toEqual({ kind: 'finish', summary: 'Verified' })
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  it('does not continue a cancelled prompt during which nothing was refused', async () => {
    const w = world({ launcher: 'codex', script: { prompt: { sequence: [{ emit: [chunk('…')], response: { stopReason: 'cancelled' } }, { emit: [chunk('again')] }] } } })
    const result = await w.run()
    expect(result.taskState).toBe('canceled')
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })
})

describe('a Cinna tool ask on a conducting session', () => {
  /** A lease whose server listed `probe` and nothing else. */
  const offering = (...offered: string[]): Partial<AcpDriverDeps> =>
    ({ prepareConductor: async () => ({ close() {}, hasCalls: () => false, offers: (name: string) => offered.includes(name) }) })
  const conducting = offering('probe')
  /** Codex's shape: the ask carries only a kind and the id of the call that named the tool. */
  const codexAsk = (toolCall: Record<string, unknown>): FakeAcpScript => ({
    prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', status: 'pending', ...toolCall } },
      { kind: 'permission', toolCall: { toolCallId: 'call_1', kind: 'execute', status: 'pending' } }
    ] }
  })
  const CINNA_CALL = { title: 'mcp.cinna.probe', kind: 'execute', rawInput: { server: 'cinna', tool: 'probe', arguments: {} } }

  it('allows a Codex ask for a Cinna tool silently: no block, no grant', async () => {
    const w = world({ launcher: 'codex', script: codexAsk(CINNA_CALL), deps: conducting })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.grants).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  })

  it('asks the user when only the title names Cinna', async () => {
    // A shell call is titled with its command, and a command can be called anything.
    const w = world({ launcher: 'codex', script: codexAsk({ title: 'mcp.cinna.probe', kind: 'execute', rawInput: { command: ['mcp.cinna.probe'] } }), deps: conducting })
    const running = w.run()
    const asked = await askedFor(w)
    w.driver.respond({ requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' }, { kind: 'permission', reply: 'reject' })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
  })

  /** The shape every engine shares: a tool call opens, then the ask names it. */
  const ask = (toolCall: Record<string, unknown>): FakeAcpScript => ({
    prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', status: 'pending', ...toolCall } },
      { kind: 'permission', toolCall: { toolCallId: 'call_1', title: String(toolCall.title), status: 'pending' } }
    ] }
  })
  const allowedSilently = async (w: World): Promise<void> => {
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.grants).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  }
  const askedTheUser = async (w: World, run: () => Promise<unknown> = () => w.run()): Promise<void> => {
    const running = run()
    const asked = await askedFor(w)
    w.driver.respond({ requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' }, { kind: 'permission', reply: 'reject' })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
  }

  it('allows an OpenCode ask for a tool Cinna’s server offered', async () => {
    await allowedSilently(world({ launcher: 'opencode', script: ask({ title: 'cinna_probe', kind: 'other', rawInput: {} }), deps: conducting }))
  })

  it('asks about an OpenCode tool Cinna’s server never offered, however it is prefixed', async () => {
    // OpenCode spells an MCP tool `<server>_<tool>`: a user's server `cinna_x`
    // with a tool `y` reads as `cinna_x_y`.
    await askedTheUser(world({ launcher: 'opencode', script: ask({ title: 'cinna_x_y', kind: 'other', rawInput: {} }), deps: conducting }))
  })

  it('allows a Claude ask for a tool Cinna’s server offered', async () => {
    await allowedSilently(world({ launcher: 'claude', script: ask({ title: 'probe', kind: 'other', rawInput: {}, _meta: { claudeCode: { toolName: 'mcp__cinna__probe' } } }), deps: conducting }))
  })

  it('asks when the lease cannot say what its server offered', async () => {
    const w = world({ launcher: 'codex', script: codexAsk(CINNA_CALL), deps: { prepareConductor: async () => ({ close() {}, hasCalls: () => false }) } })
    await askedTheUser(w)
  })

  it('asks on a chat-owned runtime that has no lease', async () => {
    const w = world({ launcher: 'codex', script: codexAsk(CINNA_CALL) })
    const owned = { ...ROW, driverConfig: { ...ROW.driverConfig, conductorChatId: CHAT_ID } }
    await askedTheUser(w, () => w.driver.run(USER_ID, owned, { chatId: CHAT_ID, wireContent: 'hello', signal: new AbortController().signal, onEvent: (event) => void w.events.push(event) }))
  })

  /** Antigravity's asked MCP call (mode `default`, real 1.3.0 shape): `_meta.mcp` on the call and on its ask. */
  const agyAsk = (server: string, options: { update?: boolean } = {}): FakeAcpScript => {
    const toolCall = { toolCallId: 'd5e31e81', title: `${server}_probe`, kind: 'other', status: 'pending', rawInput: { arguments: {} },
      _meta: { mcp: { tool: 'probe', server }, is_mcp_tool_call: true } }
    return { prompt: { emit: [
      ...(options.update === false ? [] : [{ kind: 'update' as const, update: { sessionUpdate: 'tool_call', ...toolCall } }]),
      { kind: 'permission', toolCall }
    ] } }
  }

  it('allows an Antigravity ask for a tool Cinna’s server offered, named in `_meta.mcp`', async () => {
    // Mutation: read only the `Running <tool>` shape and every Cinna call of a
    // conducting session under Ask approval surfaces an ask.
    await allowedSilently(world({ launcher: 'antigravity', script: agyAsk('cinna'), deps: conducting }))
  })

  it('allows it from the ask’s own `_meta.mcp` when its tool_call was not seen', async () => {
    await allowedSilently(world({ launcher: 'antigravity', script: agyAsk('cinna', { update: false }), deps: conducting }))
  })

  it('asks about another server’s Antigravity call, whatever its title', async () => {
    const w = world({ launcher: 'antigravity', script: agyAsk('github'), deps: conducting })
    await askedTheUser(w)
  })

  it('leaves a session that conducts nothing asking as before', async () => {
    const w = world({ launcher: 'codex', script: codexAsk(CINNA_CALL) })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toMatchObject({ kind: 'permission', callId: 'call_1' })
    w.driver.respond({ requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' }, { kind: 'permission', reply: 'once' })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  })
})

describe('a connected MCP server’s tool on an agent that asks every time', () => {
  type Source = { kind: 'cinna' } | { kind: 'connector'; id: string; name: string } | null
  const JIRA: Source = { kind: 'connector', id: 'p1', name: 'Atlassian' }
  const INPUT = { projectKey: 'ABC', summary: 'Broken "login"\nOn Monday' }
  /** The line break is one; the quotes stay escaped. */
  const SHOWN = '{\n  "projectKey": "ABC",\n  "summary": "Broken \\"login\\"\nOn Monday"\n}'
  /** A lease whose server offered `tool` from `source`, recording what the gate allowed. */
  const lease = (source: Source, allow = vi.fn(), tool = 'createJiraIssue'): Partial<AcpDriverDeps> => ({
    prepareConductor: async () => ({ close() {}, hasCalls: () => false, allow,
      offers: (name: string) => name === tool, offered: (name: string) => name === tool ? { tool, source } : null })
  })
  /** Each engine's real shape of an MCP call and its ask. */
  const SHAPES: Record<'claude' | 'codex' | 'antigravity', FakeAcpScript> = {
    claude: { prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'createJiraIssue', kind: 'other', status: 'pending', rawInput: {}, _meta: { claudeCode: { toolName: 'mcp__cinna__createJiraIssue' } } } },
      { kind: 'permission', toolCall: { toolCallId: 'call_1', title: 'tasks_get', kind: 'other', status: 'pending', rawInput: INPUT, _meta: { claudeCode: { toolName: 'mcp__cinna__createJiraIssue' } } } }
    ] } },
    codex: { prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'mcp.cinna.createJiraIssue', kind: 'execute', status: 'pending', rawInput: { server: 'cinna', tool: 'createJiraIssue', arguments: INPUT } } },
      { kind: 'permission', toolCall: { toolCallId: 'call_1', kind: 'execute', status: 'pending' } }
    ] } },
    antigravity: { prompt: { emit: [
      { kind: 'permission', toolCall: { toolCallId: 'call_1', title: 'cinna_createJiraIssue', kind: 'other', status: 'pending', rawInput: { arguments: INPUT }, _meta: { mcp: { server: 'cinna', tool: 'createJiraIssue' }, is_mcp_tool_call: true } } }
    ] } }
  }
  const ENGINES = ['claude', 'codex', 'antigravity'] as const
  const answerOf = (w: World): unknown => w.fake.answers('session/request_permission')[0].result
  const ONCE = { outcome: { outcome: 'selected', optionId: 'once' } }
  const REJECT = { outcome: { outcome: 'selected', optionId: 'reject' } }
  const respond = (w: World, requestId: string, reply: 'once' | 'reject'): void => void w.driver.respond(
    { requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' }, { kind: 'permission', reply })
  const silently = async (w: World): Promise<void> => {
    await w.run()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(answerOf(w)).toEqual(ONCE)
  }

  it.each(ENGINES)('%s: asks, naming the server, the tool and its input', async (launcher) => {
    const allow = vi.fn()
    const w = world({ launcher, asksConnectorTools: true, script: SHAPES[launcher], deps: lease(JIRA, allow) })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toEqual({ kind: 'permission', action: 'connector:p1',
      resources: ['{"server":"Atlassian","tool":"createJiraIssue"}'], callId: 'call_1', toolInput: SHOWN })
    expect(allow).not.toHaveBeenCalled()
    respond(w, asked.requestId, 'once')
    await running
    expect(answerOf(w)).toEqual(ONCE)
    expect(allow).toHaveBeenCalledWith('createJiraIssue', JIRA)
  })

  it.each(ENGINES)('%s: a denied call is refused, and nothing is allowed', async (launcher) => {
    const allow = vi.fn()
    const w = world({ launcher, asksConnectorTools: true, script: SHAPES[launcher], deps: lease(JIRA, allow) })
    const running = w.run()
    respond(w, (await askedFor(w)).requestId, 'reject')
    await running
    expect(answerOf(w)).toEqual(REJECT)
    expect(allow).not.toHaveBeenCalled()
  })

  it.each(ENGINES)('%s: stays silent for Cinna’s own tools and other agents', async (launcher) => {
    await silently(world({ launcher, asksConnectorTools: true, script: SHAPES[launcher], deps: lease({ kind: 'cinna' }) }))
  })

  it.each(ENGINES)('%s: stays silent on an agent that does not ask every time', async (launcher) => {
    await silently(world({ launcher, script: SHAPES[launcher], deps: lease(JIRA) }))
  })

  it('stays silent on a hidden chat-owned runtime', async () => {
    const w = world({ launcher: 'claude', asksConnectorTools: true, script: SHAPES.claude, deps: lease(JIRA) })
    const owned = { ...ROW, driverConfig: { ...ROW.driverConfig, conductorChatId: CHAT_ID } }
    await w.driver.run(USER_ID, owned, { chatId: CHAT_ID, wireContent: 'hello', signal: new AbortController().signal, onEvent: (event) => void w.events.push(event) })
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(answerOf(w)).toEqual(ONCE)
  })

  it.each([
    ['the provider does not say', lease(null)],
    ['the lease keeps no record', { prepareConductor: async () => ({ close() {}, hasCalls: () => false, offers: () => true }) } as Partial<AcpDriverDeps>],
    ['the tool was never offered', lease(JIRA, vi.fn(), 'other')]
  ])('asks, and never from a grant, when %s', async (_why, deps) => {
    const w = world({ launcher: 'claude', asksConnectorTools: true, granted: true, script: SHAPES.claude, deps })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toMatchObject({ action: 'connector', allowRemember: false })
    respond(w, asked.requestId, 'reject')
    await running
    expect(answerOf(w)).toEqual(REJECT)
  })

  it.each(ENGINES)('%s: a grant for that tool of that server settles it, with other input too', async (launcher) => {
    const grant = { action: 'connector:p1', pattern: '{"server":"Atlassian","tool":"createJiraIssue"}', scope: 'exact' as const, decidedAt: 1 }
    const allow = vi.fn()
    await silently(world({ launcher, asksConnectorTools: true, script: SHAPES[launcher], deps: lease(JIRA, allow), isGranted: (request) => isPermissionGranted(request, [grant]) }))
    expect(allow).toHaveBeenCalledWith('createJiraIssue', JIRA)
  })

  it.each([
    ['the same tool of another server of the same name', 'connector:p2', '{"server":"Atlassian","tool":"createJiraIssue"}'],
    ['another tool of that server', 'connector:p1', '{"server":"Atlassian","tool":"editJiraIssue"}'],
    ['the engine’s own name for it', 'mcp__cinna__createJiraIssue', '*']
  ])('does not take a grant for %s', async (_what, action, pattern) => {
    const grant = { action, pattern, scope: pattern === '*' ? 'action' as const : 'exact' as const, decidedAt: 1 }
    const w = world({ launcher: 'claude', asksConnectorTools: true, script: SHAPES.claude, deps: lease(JIRA), isGranted: (request) => isPermissionGranted(request, [grant]) })
    const running = w.run()
    respond(w, (await askedFor(w)).requestId, 'reject')
    await running
    expect(answerOf(w)).toEqual(REJECT)
  })

  it('is not settled by the Antigravity folder policy', async () => {
    const script: FakeAcpScript = { prompt: { emit: [{ kind: 'permission', toolCall: { toolCallId: 'call_1', title: 'ls', kind: 'execute', status: 'pending',
      rawInput: { CommandLine: 'ls', Cwd: FOLDER.path }, _meta: { mcp: { server: 'cinna', tool: 'createJiraIssue' } } } }] } }
    const w = world({ launcher: 'antigravity', asksConnectorTools: true, autoApprove: { folder: FOLDER.path, scriptRoots: [] }, script, deps: lease(JIRA) })
    const running = w.run()
    respond(w, (await askedFor(w)).requestId, 'reject')
    await running
    expect(answerOf(w)).toEqual(REJECT)
  })
})

describe('the title a chat’s root session gives itself', () => {
  const SCOPE = { profileUserId: USER_ID, settingsUserId: USER_ID }
  const info = (title: string): FakeAcpStep => ({ kind: 'update', update: { sessionUpdate: 'session_info_update', title } })
  /** Codex's order: the prompt echoed as a placeholder, then the generated title. */
  const TITLES: FakeAcpScript = { prompt: { emit: [...(SAYS_HELLO.prompt?.emit ?? []), info('hello'), info('Greeting the agent')] } }
  const titled = (): { sink: ReturnType<typeof vi.fn>; deps: Partial<AcpDriverDeps> } => {
    const sink = vi.fn()
    return { sink, deps: { sessionTitle: sink } }
  }

  it('offers Codex’s generated title for the chat, and not the placeholder', async () => {
    const { sink, deps } = titled()
    const w = world({ launcher: 'codex', script: TITLES, deps })
    await w.run({ runScope: SCOPE })
    expect(sink.mock.calls).toEqual([[{ profileUserId: USER_ID, chatId: CHAT_ID, agentId: AGENT_ID, title: 'Greeting the agent' }]])
  })

  it('leaves Claude’s titles alone', async () => {
    const { sink, deps } = titled()
    const w = world({ launcher: 'claude', script: TITLES, deps })
    await w.run({ runScope: SCOPE })
    expect(sink).not.toHaveBeenCalled()
  })

  it('names nothing for a turn with no chat of its own', async () => {
    const { sink, deps } = titled()
    const w = world({ launcher: 'codex', script: TITLES, deps })
    await w.run()
    expect(sink).not.toHaveBeenCalled()
  })

  it('takes a title that arrives after the turn ended', async () => {
    const { sink, deps } = titled()
    const w = observedWorld({ launcher: 'codex', deps, script: { ...SAYS_HELLO, loadSession: { emit: [
      { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'session_info_update', title: 'hello' } },
      { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'session_info_update', title: 'Greeting the agent' } }
    ] } } })
    await w.run({ runScope: SCOPE })
    w.sessions.set('chat-2', 'ses_two')
    await w.run({ chatId: 'chat-2', runScope: SCOPE })
    await waitFor(() => sink.mock.calls.length > 0, 'the title')
    expect(sink.mock.calls).toEqual([[{ profileUserId: USER_ID, chatId: CHAT_ID, agentId: AGENT_ID, title: 'Greeting the agent' }]])
  })
})

describe('a question', () => {
  const ASKS_QUESTION: FakeAcpScript = {
    prompt: {
      emit: [
        {
          kind: 'elicitation',
          params: {
            message: 'Which colour?',
            requestedSchema: {
              type: 'object',
              properties: {
                question_0: {
                  type: 'string',
                  title: 'Colour',
                  oneOf: [
                    { const: 'Red', title: 'Red' },
                    { const: 'Blue', title: 'Blue' }
                  ]
                }
              }
            }
          }
        }
      ]
    }
  }

  it('asks it as a question and answers with the label the user picked', async () => {
    const w = world({ script: ASKS_QUESTION, launcher: 'claude' })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toEqual({
      kind: 'question',
      questions: [
        {
          question: 'Which colour?',
          header: 'Colour',
          multiSelect: false,
          options: [{ label: 'Red' }, { label: 'Blue' }]
        }
      ]
    })
    expect(
      pendingRequests.resolve(asked.requestId, { kind: 'question', answers: [['Blue']] })
    ).not.toBeNull()
    const result = await running
    expect(w.fake.answers('elicitation/create')[0].result).toEqual({
      action: 'accept',
      content: { question_0: 'Blue' }
    })
    // The decision line reads like every other one in a transcript, full stop
    // included — the wording the OpenCode runner used before this phase.
    expect(result.parts.map((part) => part.text)).toContain('Answered: Blue.')
  })

  it('records the AskUserQuestion call the adapter says the question came from', async () => {
    const [elicitation] = ASKS_QUESTION.prompt?.emit ?? []
    const script: FakeAcpScript = {
      prompt: {
        emit: [
          {
            kind: 'update',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'toolu_ask',
              title: 'AskUserQuestion',
              status: 'pending',
              _meta: { claudeCode: { toolName: 'AskUserQuestion' } }
            }
          },
          {
            kind: 'elicitation',
            params: {
              ...(elicitation?.kind === 'elicitation' ? elicitation.params : {}),
              toolCallId: 'toolu_ask'
            }
          }
        ]
      }
    }
    const w = world({ script, launcher: 'claude' })
    const running = w.run()
    const asked = await askedFor(w)
    pendingRequests.resolve(asked.requestId, { kind: 'question', answers: [['Blue']] })
    const result = await running
    const question = result.parts.find((part) => part.toolId === asked.requestId)
    expect(question?.toolInput).toEqual(expect.objectContaining({ callId: 'toolu_ask' }))
  })

  it('has saved its new session, and offers what it streamed, while it waits on the answer', async () => {
    // The case this guards: a turn parked on a question, the app quit under it, and the
    // next turn opened a fresh session because the id was only saved at the
    // exit. Mutation: drop the early `rememberSession` → `saved` is empty here;
    // drop the `savedSession` check → it holds the id twice at the end.
    const w = world({ script: ASKS_QUESTION, launcher: 'claude' })
    let snapshot: Parameters<NonNullable<RunInput['registerSnapshot']>>[0] | undefined
    const running = w.run({ registerSnapshot: (read) => { snapshot = read } })
    const asked = await askedFor(w)
    expect(w.saved).toEqual(['ses_fake'])
    expect(snapshot?.().parts.some((part) => part.toolId === asked.requestId)).toBe(true)
    pendingRequests.resolve(asked.requestId, { kind: 'question', answers: [['Blue']] })
    const result = await running
    expect(result.error).toBeUndefined()
    expect(w.saved).toEqual(['ses_fake'])
  })

  it('declines a form it cannot render, rather than cancelling the tool call', async () => {
    const w = world({
      script: { prompt: { emit: [{ kind: 'elicitation' }] } },
      launcher: 'claude'
    })
    await w.run()
    expect(w.fake.answers('elicitation/create')[0].result).toEqual({ action: 'decline' })
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
  })
})

describe('the mode the agent actually ran in', () => {
  it('says so in the transcript when it is not the one the desktop asked for', async () => {
    // The setting said automatic and the turn asked before every action. The
    // in-process runner learned this from the SDK's init message; over ACP the
    // signal is a mode update naming something else.
    const w = world({
      launcher: 'claude',
      setup: { modeId: 'auto' },
      script: {
        prompt: {
          emit: [
            {
              kind: 'update',
              update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' }
            },
            {
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done.' }
              }
            }
          ]
        }
      }
    })
    const result = await w.run()
    // A notice, not text: it is the desktop speaking about the turn, and
    // notices are the channel for that.
    expect(result.notices.map((notice) => notice.text).join('\n')).toContain(
      'Automatic approvals are not available here'
    )
  })

  it('says nothing about the mode a session merely started in', async () => {
    // A session reports the mode it *starts* in — `session/new` answers with it,
    // and a loaded one comes back in whatever it was left in. Compared against
    // the mode we are about to ask for, that put the fallback notice on every
    // turn: asked for `auto`, told `default` by a notification that predates the
    // request, while automatic approvals were in fact on.
    const w = world({
      launcher: 'claude',
      setup: { modeId: 'auto' },
      script: {
        newSession: {
          emit: [
            {
              kind: 'update',
              update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' }
            }
          ]
        },
        ...SAYS_HELLO
      }
    })
    const result = await w.run()
    expect(result.notices).toEqual([])
  })

  it('says nothing when the agent ran in the mode it was given', async () => {
    const w = world({
      launcher: 'claude',
      setup: { modeId: 'default' },
      script: {
        prompt: {
          emit: [
            {
              kind: 'update',
              update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' }
            },
            {
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done.' }
              }
            }
          ]
        }
      }
    })
    const result = await w.run()
    expect(result.notices).toEqual([])
    expect(result.parts.map((part) => part.kind)).toEqual(['text'])
  })
})

describe('which login paid for the turn', () => {
  const authStatus = (authStatus: Record<string, unknown>): FakeAcpScript => ({
    prompt: {
      emit: [
        { kind: 'notify', method: '_auth/status_update', params: { sessionId: 'ses_fake', authStatus } },
        {
          kind: 'update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' }
          }
        }
      ]
    }
  })

  it('says nothing when the agent ran on its own subscription login', async () => {
    // The recorded shape: `{kind:'account', label:'Claude Max', account:{…}}`.
    // This app never asserts a subscription — it only reports when the agent
    // says otherwise.
    const w = world({
      launcher: 'claude',
      script: authStatus({ kind: 'account', label: 'Claude Max', account: { plan: 'max' } })
    })
    const result = await w.run()
    expect(result.notices).toEqual([])
  })

  it('says so when the turn was paid for by something else', async () => {
    // A turn billed to an account the user did not choose looks exactly like a
    // turn billed to the right one, which is why this is a notice in the
    // transcript and not a log line.
    const w = world({
      launcher: 'claude',
      script: authStatus({ kind: 'apiKey', label: 'API key' })
    })
    const result = await w.run()
    expect(result.notices.map((notice) => notice.text).join('\n')).toContain(
      'did not run on the agent’s own login'
    )
  })

  it('never repeats the account’s email, whatever the label says', async () => {
    // The same payload carries the address two fields away, and an adapter
    // version that decided the label should name the account would otherwise
    // put it straight into the transcript.
    const w = world({
      launcher: 'claude',
      script: authStatus({ kind: 'apiKey', label: 'key for someone@example.com' })
    })
    const result = await w.run()
    const text = result.notices.map((notice) => notice.text).join('\n')
    expect(text).toContain('key for …')
    expect(text).not.toContain('someone@example.com')
  })

  it('says so once per chat on a connection, not on every turn', async () => {
    const w = world({ launcher: 'claude', script: authStatus({ kind: 'apiKey', label: 'API key' }) })
    const notices = async (chatId?: string): Promise<string> =>
      (await w.run(chatId ? { chatId } : {})).notices.map((notice) => notice.text).join('\n')
    expect(await notices()).toContain('did not run on the agent’s own login')
    expect(await notices()).not.toContain('did not run on the agent’s own login')
    // Another chat on the same connection has not been told.
    expect(await notices('chat-2')).toContain('did not run on the agent’s own login')
  })
})

describe('session telemetry', () => {
  const q = (inputTokens: number, cachedInputTokens: number, cachedWriteTokens: number, outputTokens: number) => ({
    totalTokens: inputTokens + cachedInputTokens + cachedWriteTokens + outputTokens,
    inputTokens, cachedInputTokens, cachedWriteTokens, outputTokens, reasoningOutputTokens: 0
  })
  const CLAUDE_ANSWER = {
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 200, cachedReadTokens: 30_000, cachedWriteTokens: 1_500, totalTokens: 31_710 },
    _meta: { quota: { token_count: q(10, 30_000, 1_500, 200), model_usage: [
      { model: 'claude-sonnet-5[1m]', token_count: q(10, 30_000, 1_500, 200) },
      { model: 'claude-haiku-4-5', token_count: q(5, 8_000, 900, 120) }
    ] } }
  }
  const usage = (update: Record<string, unknown>, sessionId = 'ses_fake'): FakeAcpStep =>
    ({ kind: 'update', sessionId, update: { sessionUpdate: 'usage_update', ...update } })
  const reporter = (): { changes: SessionTelemetryChange[]; telemetry: SessionTelemetryReporter } => {
    const changes: SessionTelemetryChange[] = []
    return { changes, telemetry: { report: (chatId, change) => { expect(chatId).toBe(CHAT_ID); changes.push(change) } } }
  }

  it('returns a Claude turn’s model, tokens, cost and context, and reports the turn once', async () => {
    const { changes, telemetry } = reporter()
    const w = world({ launcher: 'claude', deps: { telemetry }, script: { prompt: {
      emit: [
        usage({ used: 16_000, size: 200_000 }),
        { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } },
        // A subagent's own session (Codex opens one) is routed here, but is not this session's context.
        { kind: 'update', update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'ses_child', name: 'Echo', task: 'Echo', capabilities: {} } },
        usage({ used: 3, size: 4 }, 'ses_child'),
        usage({ used: 16_400, size: 1_000_000, cost: { amount: 0.04, currency: 'USD' } })
      ],
      response: CLAUDE_ANSWER
    } } })
    const result = await w.run()
    expect(result.telemetry).toMatchObject({
      model: 'claude-sonnet-5[1m]',
      tokens: { input: 15, output: 320, cacheRead: 38_000, cacheWrite: 2_400 },
      tokenScope: 'turn',
      costUsd: 0.04,
      costSource: 'runtime',
      contextUsedAfter: 16_400
    })
    expect(result.telemetry?.durationMs).toBeGreaterThanOrEqual(0)
    const turns = changes.filter((change) => change.type === 'turn')
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ sessionId: 'ses_fake', byModel: { 'claude-haiku-4-5': { output: 120 } } })
    expect(changes.filter((change) => change.type === 'context').map((change) => change.type === 'context' && change.used))
      .toEqual([16_000, 16_400])
  })

  it('reads Claude’s raw SDK frames of its own session into telemetry, never into the transcript', async () => {
    const { changes, telemetry } = reporter()
    const raw = (message: object, sessionId = 'ses_fake'): FakeAcpStep => ({ kind: 'notify', method: '_claude/sdkMessage', params: sdkParams(message, sessionId) })
    const w = world({ launcher: 'claude', deps: { telemetry }, script: { prompt: {
      emit: [
        raw(initMessage),
        raw(assistantMessage({ id: 'msg_1', input: 3, cacheRead: 15_000, write1h: 2_000 })),
        // A subagent's frame, and another session's: neither is this session's request.
        raw(assistantMessage({ id: 'msg_sub', parent: 'toolu_1' })),
        raw(assistantMessage({ id: 'msg_other' }), 'ses_other'),
        { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } },
        raw(resultMessage({ costs: { 'claude-sonnet-5[1m]': 0.035, 'claude-haiku-4-5': 0.005 }, windows: { 'claude-sonnet-5[1m]': 1_000_000 }, numTurns: 1, apiDurationMs: 2_000 })),
        usage({ used: 16_400, size: 1_000_000, cost: { amount: 0.04, currency: 'USD' } })
      ],
      response: CLAUDE_ANSWER
    } } })
    const result = await w.run()
    expect(result.text).toBe('Done.')
    expect(JSON.stringify(result)).not.toContain('SECRET')
    expect(result.telemetry).toMatchObject({ requests: 1, costUsd: 0.04 })
    // A running total, but the session was created on this connection: its ledger started at zero.
    expect(result.telemetry).toMatchObject({ apiDurationMs: 2_000 })
    expect(changes.map((change) => change.type)).toEqual(['session', 'runtime', 'request', 'context', 'turn'])
    expect(changes[0]).toMatchObject({ type: 'session', sessionId: 'ses_fake', fresh: true, fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) })
    expect(changes[2]).toMatchObject({ type: 'request', input: 17_003, cacheWrite1h: 2_000 })
    expect(changes[4]).toMatchObject({ type: 'turn', contextWindow: 1_000_000, byModelCost: { 'claude-sonnet-5[1m]': 0.035, 'claude-haiku-4-5': 0.005 } })
  })

  it('counts a cancelled turn’s answer too', async () => {
    const controller = new AbortController()
    const w = world({ launcher: 'claude', script: { prompt: {
      emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wor' } } }, { kind: 'awaitCancel' }],
      response: { ...CLAUDE_ANSWER, stopReason: 'cancelled' }
    } } })
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.events.some((event) => event.type === 'delta'), 'the first delta')
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.telemetry?.tokens.output).toBe(320)
  })

  it('does not count what a session/load replays', async () => {
    const { changes, telemetry } = reporter()
    const w = world({ launcher: 'claude', remembered: 'ses_fake', deps: { telemetry }, script: {
      loadSession: { emit: [usage({ used: 999, size: 200_000, cost: { amount: 5, currency: 'USD' } })] },
      prompt: { emit: [usage({ used: 1_000, size: 200_000, cost: { amount: 5.5, currency: 'USD' } })], response: CLAUDE_ANSWER }
    } })
    const result = await w.run()
    expect(changes.some((change) => change.type === 'context' && change.used === 999)).toBe(false)
    // The replayed reading was never taken, so this turn's is its first: taken as is.
    expect(result.telemetry?.costUsd).toBe(5.5)
  })

  it('reads the login from the notification that names no session, and says when it is not the subscription', async () => {
    const { changes, telemetry } = reporter()
    const w = world({ launcher: 'claude', deps: { telemetry }, script: {
      // Before `session/new` answers, as the adapter sends it.
      newSession: { emit: [{ kind: 'notify', method: '_auth/status_update', params: { authStatus: {
        kind: 'api_key', label: 'Anthropic API key', account: { email: 'someone@example.com', organization: 'Acme' }
      } } }] },
      prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } }] }
    } })
    const result = await w.run()
    expect(result.notices.map((notice) => notice.text).join('\n')).toContain('did not run on the agent’s own login — it reported “Anthropic API key”')
    expect(changes.filter((change) => change.type === 'auth')).toEqual([
      { type: 'auth', engine: 'claude', auth: { kind: 'api_key', label: 'Anthropic API key' } }
    ])
    expect(JSON.stringify(changes)).not.toContain('example.com')
    expect(JSON.stringify(changes)).not.toContain('Acme')
    expect(JSON.stringify(result)).not.toContain('example.com')
  })

  it('in API mode an API-key login is the expected one, and a subscription answering is the foreign login', async () => {
    const { telemetry } = reporter()
    const said = async (kind: string, label: string): Promise<string> => {
      const w = world({ launcher: 'claude', expectedAuth: 'api_key', deps: { telemetry }, script: {
        newSession: { emit: [{ kind: 'notify', method: '_auth/status_update', params: { authStatus: { kind, label } } }] },
        prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } }] }
      } })
      return (await w.run()).notices.map((notice) => notice.text).join('\n')
    }
    expect(await said('api_key', 'Anthropic API key')).not.toContain('did not run on')
    expect(await said('account', 'Claude Max')).toContain('did not run on the API token chosen in Settings — it reported “Claude Max”')
  })

  it('says so about a foreign login once per chat on a connection, not on every turn', async () => {
    const { telemetry } = reporter()
    const w = world({ launcher: 'claude', deps: { telemetry }, script: {
      newSession: { emit: [{ kind: 'notify', method: '_auth/status_update', params: { authStatus: { kind: 'api_key', label: 'Anthropic API key' } } }] },
      prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } }] }
    } })
    const noticed = (result: Awaited<ReturnType<typeof w.run>>): boolean =>
      result.notices.some((notice) => notice.text.includes('did not run on the agent’s own login'))
    expect(noticed(await w.run())).toBe(true)
    expect(noticed(await w.run())).toBe(false)
  })

  it('reads a Codex turn as its whole prompt’s usage, and its login from the launcher', async () => {
    const { changes, telemetry } = reporter()
    const w = world({ launcher: 'codex', deps: { telemetry }, telemetryAuth: async () => ({ kind: 'subscription', label: 'ChatGPT' }), script: {
      newSession: { response: { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'gpt-5.5-codex', options: [] }] } },
      prompt: { emit: [usage({ used: 12_345, size: 258_400 })], response: {
        stopReason: 'end_turn',
        usage: { totalTokens: 12_345, inputTokens: 1_000, cachedReadTokens: 11_000, outputTokens: 345, thoughtTokens: 100 },
        _meta: { quota: { token_count: { totalTokens: 12_345, inputTokens: 1_000, cachedInputTokens: 11_000, outputTokens: 345, reasoningOutputTokens: 100 },
          model_usage: [{ model: 'gpt-5.5-codex', token_count: { totalTokens: 12_345, inputTokens: 1_000, cachedInputTokens: 11_000, outputTokens: 345, reasoningOutputTokens: 100 } }] } }
      } }
    } })
    const result = await w.run()
    expect(result.telemetry).toMatchObject({ model: 'gpt-5.5-codex', tokenScope: 'turn', tokens: { input: 1_000, output: 345, cacheRead: 11_000 }, contextUsedAfter: 12_345 })
    expect(result.telemetry?.costUsd).toBeUndefined()
    await waitFor(() => changes.find((change) => change.type === 'auth'), 'the launcher’s login')
    expect(changes.find((change) => change.type === 'auth')).toEqual({ type: 'auth', engine: 'codex', auth: { kind: 'subscription', label: 'ChatGPT' } })
    expect(changes.find((change) => change.type === 'model')).toEqual({ type: 'model', engine: 'codex', selected: 'gpt-5.5-codex' })
  })

  it('reports the model its setup set, not the one session/new answered with', async () => {
    // Mutation: drop `onConfig` from `applySetup` and the session reads as
    // running the server's default, its first model, whatever the agent chose.
    const { changes, telemetry } = reporter()
    const modelOption = (currentValue: string): unknown[] => [{ id: 'model', type: 'select', currentValue, options: [] }]
    const w = world({ launcher: 'antigravity', deps: { telemetry }, setup: {
      configOptions: [{ configId: 'model', value: 'gemini-flash-high', optional: true }]
    }, script: {
      newSession: { response: { configOptions: modelOption('gemini-pro') } },
      setConfigOption: { response: { configOptions: modelOption('gemini-flash-high') } },
      prompt: SAYS_HELLO.prompt
    } })
    await w.run()
    await waitFor(() => changes.filter((change) => change.type === 'model').length === 2, 'the set model')
    expect(changes.filter((change) => change.type === 'model').map((change) => (change as { selected: string }).selected))
      .toEqual(['gemini-pro', 'gemini-flash-high'])
  })

  it('does not zero a loaded session twice when its first turn failed after taking a reading', async () => {
    const { telemetry } = reporter()
    // A new process loads the session; the first prompt fails after a costed
    // reading, on a connection that survives. The second turn reuses the
    // adapter's query: its reading is a running total over both.
    const w = world({ launcher: 'claude', remembered: 'ses_fake', deps: { telemetry }, script: { prompt: { sequence: [
      { emit: [usage({ used: 1_000, size: 200_000, cost: { amount: 0.03, currency: 'USD' } })], error: { code: -32603, message: 'Internal error: upstream hiccup' } },
      { emit: [usage({ used: 1_200, size: 200_000, cost: { amount: 0.05, currency: 'USD' } })], response: CLAUDE_ANSWER }
    ] } } })
    const failed = await w.run()
    expect(failed.error).toBeDefined()
    const next = await w.run()
    expect(w.fake.received('session/load')).toHaveLength(2)
    expect(next.telemetry?.costUsd).toBeCloseTo(0.02)
  })

  it('measures the first turn after a restart from 0: the fresh query’s cost, API time and rows are that turn’s own', async () => {
    // The chat's aggregate, folded as the service folds it, surviving the "restart".
    let state: SessionTelemetry | null = null
    const service: SessionTelemetryReporter = {
      report: (chatId, change) => { state = applyTelemetryChange(state, chatId, change, 1) }
    }
    const raw = (message: object): FakeAcpStep => ({ kind: 'notify', method: '_claude/sdkMessage', params: sdkParams(message, 'ses_fake') })
    const first = world({ launcher: 'claude', deps: { telemetry: service }, script: { prompt: {
      emit: [
        raw(resultMessage({ costs: { 'claude-sonnet-5[1m]': 0.04 }, apiDurationMs: 2_000, numTurns: 1 })),
        usage({ used: 16_400, size: 1_000_000, cost: { amount: 0.04, currency: 'USD' } })
      ],
      response: CLAUDE_ANSWER
    } } })
    await first.run()
    expect(state!.totals.costUsd).toBeCloseTo(0.04)
    expect(state!.totals.tokens).toEqual({ input: 15, output: 320, cacheRead: 38_000, cacheWrite: 2_400 })

    // A new process loads the session. Observed 2026-09-30 (claude 2.1.276,
    // claude-agent-acp 0.76.0): the CLI does not restore its running totals and
    // the adapter's model_usage baseline matches the fresh query, so every
    // reading, and the rows, are this turn's only — the rows with a side
    // request the main-loop `usage` misses.
    const RESUMED_ANSWER = {
      stopReason: 'end_turn',
      usage: { inputTokens: 7, outputTokens: 50, cachedReadTokens: 31_000, cachedWriteTokens: 0, totalTokens: 31_057 },
      _meta: { quota: { token_count: q(7, 31_000, 0, 50), model_usage: [
        { model: 'claude-sonnet-5[1m]', token_count: q(7, 31_000, 0, 50) },
        { model: 'claude-haiku-4-5', token_count: q(3, 2_000, 0, 10) }
      ] } }
    }
    const second = world({ launcher: 'claude', remembered: 'ses_fake', deps: { telemetry: service }, script: { prompt: {
      emit: [
        raw(resultMessage({ costs: { 'claude-sonnet-5[1m]': 0.05 }, apiDurationMs: 900, numTurns: 1 })),
        usage({ used: 16_500, size: 1_000_000, cost: { amount: 0.05, currency: 'USD' } })
      ],
      response: RESUMED_ANSWER
    } } })
    const resumed = await second.run()
    expect(second.fake.received('session/load')).toHaveLength(1)
    expect(resumed.telemetry?.costUsd).toBeCloseTo(0.05)
    expect(resumed.telemetry?.apiDurationMs).toBe(900)
    expect(resumed.telemetry?.tokens).toEqual({ input: 10, output: 60, cacheRead: 33_000, cacheWrite: 0 })
    expect(state!.totals.costUsd).toBeCloseTo(0.09)
    expect(state!.totals.byModel['claude-sonnet-5[1m]'].costUsd).toBeCloseTo(0.09)
    expect(state!.totals.tokens).toEqual({ input: 25, output: 380, cacheRead: 71_000, cacheWrite: 2_400 })
    expect(state!.totals.turns).toBe(2)

    // The next turn on that connection is live: measured against its readings
    // (the fake repeats them, so this turn added nothing).
    const next = await second.run()
    expect(next.telemetry?.costUsd ?? 0).toBeCloseTo(0)
    expect(next.telemetry?.apiDurationMs).toBe(0)
  })

  it('measures from 0 again after a load on the same connection under other params (the adapter recreated the session)', async () => {
    const raw = (message: object): FakeAcpStep => ({ kind: 'notify', method: '_claude/sdkMessage', params: sdkParams(message, 'ses_fake') })
    let servers = ['docs']
    const w = world({ launcher: 'claude', script: { prompt: {
      emit: [
        raw(resultMessage({ costs: { 'claude-sonnet-5[1m]': 0.04 }, apiDurationMs: 2_000, numTurns: 1 })),
        usage({ used: 16_400, size: 1_000_000, cost: { amount: 0.04, currency: 'USD' } })
      ],
      response: CLAUDE_ANSWER
    } }, deps: {
      prepareConductor: async (_user, _agent, _input, plan) => {
        plan.session.mcpServers = servers.map((name) => ({ type: 'http' as const, name, url: `http://127.0.0.1:1/${name}`, headers: [] }))
        return { close() {}, hasCalls: () => false }
      }
    } })
    expect((await w.run()).telemetry).toMatchObject({ costUsd: 0.04, apiDurationMs: 2_000 })
    // Loaded under the same params: live, and the repeated readings add nothing.
    expect((await w.run()).telemetry).toMatchObject({ costUsd: 0, apiDurationMs: 0 })
    // A connector added: the load rebuilds the session, a fresh query.
    servers = ['docs', 'git']
    const rebuilt = await w.run()
    expect(w.fake.received('session/load')).toHaveLength(2)
    expect(rebuilt.telemetry).toMatchObject({ costUsd: 0.04, apiDurationMs: 2_000 })
  })

  it('reports nothing for a nested turn, and nothing for an engine it does not read', async () => {
    const { changes, telemetry } = reporter()
    const nested = world({ launcher: 'claude', deps: { telemetry }, script: { prompt: { emit: [usage({ used: 1, size: 2, cost: { amount: 0.5, currency: 'USD' } })], response: CLAUDE_ANSWER } } })
    const result = await nested.driver.run(USER_ID, ROW, { chatId: CHAT_ID, wireContent: 'hello', signal: new AbortController().signal, nested: { toolCallId: 'call_1' } })
    expect(result.telemetry?.costUsd).toBe(0.5)
    const gemini = world({ launcher: 'gemini', deps: { telemetry }, script: { prompt: { emit: [usage({ used: 1, size: 2, cost: { amount: 0.5, currency: 'USD' } })], response: CLAUDE_ANSWER } } })
    expect((await gemini.run()).telemetry).toBeUndefined()
    expect(changes).toEqual([])
  })

  it('reads an OpenCode turn: the answer’s usage as the turn’s, its end-of-turn context, and no cost at 0', async () => {
    // opencode 2.0.27 (`opencode.telemetry.prompt-usage`): the whole turn's usage, no `_meta.quota`.
    const OPENCODE_ANSWER = { stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 12, cachedReadTokens: 2_100, totalTokens: 3_012 }, _meta: {} }
    const { changes, telemetry } = reporter()
    const w = world({ deps: { telemetry }, script: { prompt: { emit: [usage({ used: 2_007, size: 128_000, cost: { amount: 0, currency: 'USD' } })], response: OPENCODE_ANSWER } } })
    const result = await w.run()
    expect(result.telemetry).toMatchObject({ tokens: { input: 900, output: 12, cacheRead: 2_100, cacheWrite: 0 }, tokenScope: 'turn', contextUsedAfter: 2_007 })
    expect(result.telemetry).not.toHaveProperty('costUsd')
    expect(changes).toContainEqual(expect.objectContaining({ type: 'context', engine: 'opencode', used: 2_007, size: 128_000, costed: false }))
    expect(changes).toContainEqual(expect.objectContaining({ type: 'turn', engine: 'opencode' }))
  })

  it('counts a Codex turn as the prompt’s own usage, on a restored session too, with nothing read back', async () => {
    // codex-acp 2.2.2: `usage` and `_meta.quota` are the whole prompt's.
    const CODEX_ANSWER = { stopReason: 'end_turn', usage: { inputTokens: 40, cachedReadTokens: 900, outputTokens: 12, totalTokens: 952 },
      _meta: { quota: { token_count: q(40, 900, 0, 12), model_usage: [{ model: 'gpt-5.5', token_count: q(40, 900, 0, 12) }] } } }
    const w = world({ launcher: 'codex', script: { prompt: { response: CODEX_ANSWER } } })
    expect((await w.run()).telemetry).toMatchObject({ tokens: { input: 40, output: 12, cacheRead: 900, cacheWrite: 0 }, tokenScope: 'turn' })
    // The same answer again is the same turn again, not nothing.
    expect((await w.run()).telemetry).toMatchObject({ tokens: { input: 40, output: 12, cacheRead: 900, cacheWrite: 0 }, tokenScope: 'turn' })

    const { changes, telemetry } = reporter()
    const restored = world({ launcher: 'codex', remembered: 'ses_fake', deps: { telemetry }, script: { prompt: { response: CODEX_ANSWER } } })
    expect((await restored.run()).telemetry).toMatchObject({ tokens: { input: 40, output: 12, cacheRead: 900, cacheWrite: 0 }, tokenScope: 'turn' })
    const turn = changes.find((change) => change.type === 'turn')
    expect(turn).toBeDefined()
    expect(turn).not.toHaveProperty('tokenTotalReading')
  })
})

describe('measuring a chat’s context between turns', () => {
  const MEASURED = {
    categories: [{ name: 'System prompt', tokens: 3_100 }, { name: 'Messages', tokens: 900 }],
    totalTokens: 4_000, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 2, model: 'claude-sonnet-5',
    memoryFiles: [{ path: '/home/someone/CLAUDE.md', type: 'User', tokens: 40 }],
    mcpTools: [], agents: [], systemTools: [], systemPromptSections: []
  }
  const measure = (w: World, chatId = CHAT_ID) => (w.driver as AcpDriver).measureContext(chatId)
  const asked = (w: World) => w.fake.received('_cinna/contextUsage')

  it('asks the live session its last turn answered on, and answers the measurement read', async () => {
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, contextUsage: { response: MEASURED } } })
    await w.run()
    await expect(measure(w)).resolves.toEqual({ ok: true, engine: 'claude', sessionId: 'ses_fake', categories: MEASURED })
    expect(asked(w).map((entry) => entry.params)).toEqual([{ sessionId: 'ses_fake' }])
  })

  it('refuses without asking: no turn yet, another engine, a chat the agent was taken off, or the process gone', async () => {
    const claude = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt } })
    await expect(measure(claude)).resolves.toEqual({ ok: false, code: 'not_running' })
    const codex = world({ launcher: 'codex', script: { prompt: SAYS_HELLO.prompt } })
    await codex.run()
    await expect(measure(codex)).resolves.toEqual({ ok: false, code: 'unsupported' })
    expect(asked(codex)).toEqual([])

    await claude.run()
    ;(claude.driver as AcpDriver).forgetChatSessions(CHAT_ID)
    await expect(measure(claude)).resolves.toEqual({ ok: false, code: 'not_running' })

    const retired = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt } })
    await retired.run()
    retired.pool.retire(AGENT_ID)
    await waitFor(() => retired.pool.status(AGENT_ID).state !== 'running', 'the process to stop')
    await expect(measure(retired)).resolves.toEqual({ ok: false, code: 'not_running' })
    expect(asked(claude)).toEqual([])
    expect(asked(retired)).toEqual([])
  })

  it('refuses a chat whose session no prompt has answered on this connection', async () => {
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt } })
    await w.run()
    // The chat now names another session (a later turn created one and failed before its answer).
    w.sessions.set(CHAT_ID, 'ses_elsewhere')
    await expect(measure(w)).resolves.toEqual({ ok: false, code: 'not_ready' })
    expect(asked(w)).toEqual([])
  })

  it('refuses while a turn runs in the chat, and passes on the adapter’s own busy refusal', async () => {
    const controller = new AbortController()
    const w = world({ launcher: 'claude', script: {
      prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wor' } } }, { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } },
      contextUsage: { error: { code: -32603, message: 'Internal error: busy: a turn is in progress on this session', data: { reason: 'busy' } } }
    } })
    const first = w.run({ signal: controller.signal })
    await waitFor(() => w.events.some((event) => event.type === 'delta'), 'the first delta')
    await expect(measure(w)).resolves.toEqual({ ok: false, code: 'busy' })
    expect(asked(w)).toEqual([])
    controller.abort()
    await first
    // Between turns by this app's count; the adapter still has one running (a background task, say).
    await expect(measure(w)).resolves.toEqual({ ok: false, code: 'busy' })
    expect(asked(w)).toHaveLength(1)
  })

  it('reads the adapter’s refusal of a session whose query ended as not running', async () => {
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, contextUsage: { error: { code: -32603, message: 'Internal error: closed: this session\'s query has ended', data: { reason: 'closed' } } } } })
    await w.run()
    await expect(measure(w)).resolves.toEqual({ ok: false, code: 'not_running' })
  })

  it('discards an answer that arrives after a turn started in the chat, as busy', async () => {
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, contextUsage: { response: MEASURED, delayMs: 400 } } })
    await w.run()
    const measuring = measure(w)
    await waitFor(() => asked(w).length === 1, 'the measurement to be asked')
    // A whole turn runs and ends while the request is out: the answer describes the context before it.
    await w.run()
    await expect(measuring).resolves.toEqual({ ok: false, code: 'busy' })
  })

  it('gives up on a runtime that takes too long or answers nonsense, as failed', async () => {
    const slow = world({ launcher: 'claude', deps: { contextUsageTimeoutMs: 100 }, script: { prompt: SAYS_HELLO.prompt, contextUsage: { hang: true } } })
    await slow.run()
    await expect(measure(slow)).resolves.toEqual({ ok: false, code: 'failed' })
    const odd = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, contextUsage: { response: { totalTokens: 'lots' } } } })
    await odd.run()
    await expect(measure(odd)).resolves.toEqual({ ok: false, code: 'failed' })
  })
})

describe('the plan usage limits of a Claude login', () => {
  const LIMITS = { subscription_type: 'max', rate_limits_available: true, rate_limits: { five_hour: { utilization: 3, resets_at: null } } }
  const pull = (w: World, accepts: (chatId: string) => boolean = () => true) => (w.driver as AcpDriver).planUsage(accepts)
  const asked = (w: World) => w.fake.received('_cinna/planUsage')

  it('are asked once, of the most recently answered live session let through', async () => {
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, planUsage: { response: LIMITS } } })
    await w.run()
    await w.run({ chatId: 'chat-2' })
    const offered: string[] = []
    await expect(pull(w, (chatId) => { offered.push(chatId); return chatId === 'chat-2' })).resolves.toEqual(LIMITS)
    expect(offered).toEqual(['chat-2'])
    await w.run()
    offered.length = 0
    await pull(w, (chatId) => { offered.push(chatId); return false })
    expect(offered).toEqual([CHAT_ID, 'chat-2'])
    expect(asked(w)).toHaveLength(1)
  })

  it('are not asked: no turn yet, nobody let through, another engine, another session, or the process gone', async () => {
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt } })
    await expect(pull(w)).resolves.toBeNull()
    await w.run()
    await expect(pull(w, () => false)).resolves.toBeNull()
    w.sessions.set(CHAT_ID, 'ses_elsewhere')
    await expect(pull(w)).resolves.toBeNull()
    expect(asked(w)).toEqual([])
    const codex = world({ launcher: 'codex', script: { prompt: SAYS_HELLO.prompt } })
    await codex.run()
    await expect(pull(codex)).resolves.toBeNull()
    expect(asked(codex)).toEqual([])
    const retired = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt } })
    await retired.run()
    retired.pool.retire(AGENT_ID)
    await waitFor(() => retired.pool.status(AGENT_ID).state !== 'running', 'the process to stop')
    await expect(pull(retired)).resolves.toBeNull()
    expect(asked(retired)).toEqual([])
  })

  it('are not asked of a chat mid-turn', async () => {
    const controller = new AbortController()
    const busy = world({ launcher: 'claude', script: { prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Wor' } } }, { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } } } })
    const stopped = new AbortController()
    const first = busy.run({ signal: stopped.signal })
    await waitFor(() => busy.events.some((event) => event.type === 'delta'), 'the first delta')
    stopped.abort()
    await first
    // The session has answered a prompt, so only the running turn refuses it.
    busy.events.length = 0
    const second = busy.run({ signal: controller.signal })
    await waitFor(() => busy.events.some((event) => event.type === 'delta'), 'the second delta')
    await expect(pull(busy)).resolves.toBeNull()
    expect(asked(busy)).toEqual([])
    controller.abort()
    await second
  })

  it('are not asked while a follow-up turn runs in the chat', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([say('Background', 'background')]), launcher: 'claude', costedEnd: true })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const io = followUpIo()
    const following = request.run(io.io)
    await expect(pull(w)).resolves.toBeNull()
    expect(asked(w)).toEqual([])
    io.controller.abort()
    await following
  })

  it('are null when the adapter refuses or takes too long', async () => {
    const refused = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, planUsage: { error: { code: -32603, message: 'busy', data: { reason: 'busy' } } } } })
    await refused.run()
    await expect(pull(refused)).resolves.toBeNull()
    expect(asked(refused)).toHaveLength(1)
    const slow = world({ launcher: 'claude', deps: { planUsageTimeoutMs: 100 }, script: { prompt: SAYS_HELLO.prompt, planUsage: { hang: true } } })
    await slow.run()
    await expect(pull(slow)).resolves.toBeNull()
    expect(asked(slow)).toHaveLength(1)
  })

  it('go on to the next session after an immediate refusal, but not after a timeout', async () => {
    const busy = { error: { code: -32603, message: 'busy', data: { reason: 'busy' } } }
    const w = world({ launcher: 'claude', script: { prompt: SAYS_HELLO.prompt, planUsage: { sequence: [busy, { response: LIMITS }] } } })
    await w.run()
    await w.run({ chatId: 'chat-2' })
    await expect(pull(w)).resolves.toEqual(LIMITS)
    expect(asked(w)).toHaveLength(2)
    const slow = world({ launcher: 'claude', deps: { planUsageTimeoutMs: 100 }, script: { prompt: SAYS_HELLO.prompt, planUsage: { sequence: [{ hang: true }, { response: LIMITS }] } } })
    await slow.run()
    await slow.run({ chatId: 'chat-2' })
    await expect(pull(slow)).resolves.toBeNull()
    expect(asked(slow)).toHaveLength(1)
  })

  it('are never asked of a connection that has no way to (a vault’s)', async () => {
    const pool = createAcpProcessPool({
      start: async (...args: Parameters<typeof startAcpConnection>) => {
        const connection = await startAcpConnection(...args)
        delete connection.planUsage
        return connection
      }
    })
    const w = world({ launcher: 'claude', deps: { pool }, script: { prompt: SAYS_HELLO.prompt, planUsage: { response: LIMITS } } })
    await w.run()
    await expect(pull(w)).resolves.toBeNull()
    expect(asked(w)).toEqual([])
  })
})

describe('what a turn’s tool calls are', () => {
  const call = { kind: 'update' as const, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'in_progress' } }

  it('is told before the turn’s own event for the call, and only for a root turn', async () => {
    const log: string[] = []
    const liveActivity = (chatId: string, toolId: string, activity: string): void => void log.push(`${chatId} ${toolId} ${activity}`)
    const w = world({ launcher: 'claude', deps: { liveActivity }, script: { prompt: { emit: [call] } } })
    await w.run({ onEvent: (event) => { if (event.type === 'delta') log.push(`delta ${event.toolId}`) } })
    expect(log.slice(0, 2)).toEqual([`${CHAT_ID} t1 bash`, 'delta t1'])
    log.length = 0
    await w.driver.run(USER_ID, ROW, { chatId: CHAT_ID, wireContent: 'hello', signal: new AbortController().signal, nested: { toolCallId: 'call_1' } })
    expect(log).toEqual([])
  })

  it('costs the turn nothing when whoever is told fails', async () => {
    const w = world({ launcher: 'claude', deps: { liveActivity: () => { throw new Error('x') } }, script: { prompt: { emit: [call, ...(SAYS_HELLO.prompt?.emit ?? [])] } } })
    expect((await w.run()).error).toBeUndefined()
  })

  it('is told in a follow-up turn too', async () => {
    const log: string[] = []
    const w = followUpWorld({ script: thenOnItsOwn([call, ...FOLLOW_UP_STEPS]), launcher: 'claude', deps: { followUpQuietMs: 50, liveActivity: (_chatId, toolId, activity) => log.push(`${toolId} ${activity}`) } })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    await request.run(followUpIo().io)
    expect(log).toContain('t1 bash')
  })
})

describe('a stop', () => {
  it.each([
    ['runtime restoration', 'resolve'],
    ['runtime restoration', 'reject'],
    ['launch planning', 'resolve'],
    ['launch planning', 'reject']
  ] as const)('settles during pending %s and ignores its late %s', async (stage, outcome) => {
    const restoring = deferred<AcpRuntimeView>()
    const planning = deferred<AcpLaunchPlan>()
    const validate = vi.fn()
    const runtime: AcpRuntimeView = {
      type: 'folder', folder: FOLDER, validate,
      readSession: () => null, saveSession() {}, isGranted: () => false, rememberGrant: () => false
    }
    const plan = vi.fn(() => planning.promise)
    const readRuntime = vi.fn(() => stage === 'runtime restoration' ? restoring.promise : runtime)
    const w = world({ deps: {
      readRuntime,
      launcher: () => ({ id: 'opencode', plan })
    } })
    const acquire = vi.spyOn(w.pool, 'acquire')
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => stage === 'runtime restoration' ? readRuntime.mock.calls.length > 0 : plan.mock.calls.length > 0, 'preparation to start')
    controller.abort()

    // The underlying operation is still pending when Stop returns. In
    // particular, shared workspace restoration must continue independently.
    expect(await running).toEqual({ text: '', parts: [], notices: [], taskState: 'canceled', stopReason: 'canceled' })
    if (outcome === 'reject') {
      const pending = stage === 'runtime restoration' ? restoring : planning
      pending.reject(new Error('late preparation failure'))
    } else if (stage === 'runtime restoration') restoring.resolve(runtime)
    else planning.resolve({
      spec: w.fake.spec, init: { protocolVersion: ACP_PROTOCOL_VERSION },
      session: { mcpServers: [] }, setup: {}
    })
    await settle(0)

    if (stage === 'runtime restoration') {
      expect(validate).not.toHaveBeenCalled()
      expect(plan).not.toHaveBeenCalled()
    }
    expect(acquire).not.toHaveBeenCalled()
    expect(w.events).toEqual([])
  }, 1_000)

  it('preserves genuine runtime and planning failures before cancellation', async () => {
    const runtimeFailure = world({ deps: { readRuntime: async () => { throw new Error('workspace unavailable') } } })
    expect((await runtimeFailure.run()).error?.message).toBe('workspace unavailable')
    const planningFailure = world({ deps: { launcher: () => ({
      id: 'opencode', plan: async () => { throw new Error('planning unavailable') }
    }) } })
    expect((await planningFailure.run()).error?.message).toBe('This agent could not be started.')
  })

  it('cancels the session and reports no error', async () => {
    const w = world({ script: { prompt: { emit: [{ kind: 'awaitCancel' }] } } })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/prompt').length > 0, 'the prompt to arrive')
    controller.abort()
    const result = await running
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(1)
  })

  it('does not wait forever on an agent that ignores the cancel', async () => {
    // Without the grace this turn would hold the agent's lock until the
    // twenty-minute ceiling, for a stop the user watched do nothing.
    const w = world({ script: { prompt: { hang: true } } })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/prompt').length > 0, 'the prompt to arrive')
    controller.abort()
    const result = await running
    expect(result.error).toBeUndefined()
    // The process is retired rather than kept: a turn is still running inside
    // it, and the next prompt would interleave with work the user stopped.
    expect(w.pool.status(AGENT_ID).state).not.toBe('running')
  })

  it('answers a parked ask before it cancels, so the agent can unwind', async () => {
    // An agent blocked on `session/request_permission` cannot act on a cancel
    // it has not read. Without the refusal first, a Stop pressed while a
    // permission block is on screen would time out the grace and kill a
    // perfectly good process.
    const w = world({
      script: {
        prompt: {
          emit: [
            {
              kind: 'permission',
              toolCall: { toolCallId: 'call_1', kind: 'edit', status: 'pending' }
            }
          ]
        }
      }
    })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await askedFor(w)
    controller.abort()
    const result = await running
    expect(result.error).toBeUndefined()
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' }
    })
    // The turn ended by agreement, so the process is still there for the next one.
    expect(w.pool.status(AGENT_ID).state).toBe('running')
    // And the transcript says what happened: a park the *stop* released was
    // not abandoned, and recording "no answer in time" for a decision the user
    // took would be the same defect as recording "Denied" for an expiry.
    expect(result.parts.map((part) => part.text)).toContain(
      'Not answered — the turn was stopped.'
    )
    // And nobody is told an answer was recorded: the abort swept the ask away.
    expect(w.events.filter((event) => event.type === 'input_resolved')).toEqual([])
  })

  it('sends no prompt when the stop lands while the session is still being set up', async () => {
    // A one-to-two-second window — spawn, `session/new`, the setup calls — in
    // which `sessionId` is still null, so the stop has no `session/cancel` to
    // send. Without a second check the prompt goes out anyway: the agent starts
    // on work the user cancelled, and three seconds later the grace kills its
    // process, leaving an empty reply and a cold start for the next turn.
    const w = world({
      script: { setMode: { delayMs: 300 }, ...SAYS_HELLO },
      setup: { modeId: 'default' }
    })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/set_mode').length > 0, 'the setup to start')
    controller.abort()
    const result = await running
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/prompt')).toEqual([])
  })

  it('does not tell a parked ask that the user stopped a turn the ceiling ended', async () => {
    // The ceiling shares `askAgentToStop` with the user's Stop, and a park it
    // releases genuinely *was* never answered in time — which is what the
    // expiry wording says. Claiming the user stopped a turn they left running
    // for twenty minutes is the same kind of wrong the two wordings exist to
    // keep apart.
    const w = world({
      script: {
        prompt: {
          emit: [
            {
              kind: 'permission',
              toolCall: { toolCallId: 'call_1', kind: 'edit', status: 'pending' }
            }
          ]
        }
      },
      deps: { turnCeilingMs: 650 }
    })
    const running = w.run()
    await askedFor(w) // The ceiling must expire a parked ask, not cancel initialization.
    await running
    // Asserted on the stream rather than on `result.parts`: a decision written
    // while the turn is being torn down races the snapshot, which the OpenCode
    // runner's own golden recorded before this phase
    // (`abort_with_parked_question`, "the block stays in parts with no decision
    // record"). The wording is what is under test here, not when it lands.
    await settle(80)
    const written = w.events
      .filter((event): event is Extract<RunEvent, { type: 'delta' }> => event.type === 'delta')
      .map((event) => event.text)
    expect(written).toContain('No answer — the request expired.')
    expect(written).not.toContain('Not answered — the turn was stopped.')
  })

  it('gives up on a ceiling the agent never acknowledges, and says so', async () => {
    // The ceiling and the user's Stop share one grace: armed only by the abort,
    // a ceiling that the agent ignored would hold the agent's lock for the life
    // of the app — the exact failure the ceiling exists to prevent.
    const w = world({ script: { prompt: { hang: true } }, deps: { turnCeilingMs: 650 } })
    const running = w.run()
    await waitFor(() => w.fake.received('session/prompt').length === 1, 'the unresponsive prompt')
    const result = await running
    expect(result.error?.message).toMatch(/stopped responding/)
    expect(w.pool.status(AGENT_ID).state).not.toBe('running')
  })

  it('spawns nothing when the stop landed before the turn started', async () => {
    const w = world({ script: SAYS_HELLO })
    const controller = new AbortController()
    controller.abort()
    const result = await w.run({ signal: controller.signal })
    expect(result.error).toBeUndefined()
    expect(w.fake.log()).toEqual([])
  })
})

describe('a tool call the agent opened and never filled in', () => {
  // Pinned OpenCode opened a `write` with no input and then said nothing, ever:
  // `session/prompt` never came back, and a task sat In progress until the
  // eighty-minute ceiling. The watchdog bounds that one shape of silence.
  const bareCall = (toolCallId = 'call_w'): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'tool_call', toolCallId, title: 'write', kind: 'edit', status: 'pending', rawInput: {} }
  })
  const STALL = { toolStallMs: 300, turnCeilingMs: 60_000 }
  const STALLED = toolStallMessage(300)

  it('arms nothing on Claude or Codex, whose launchers set no watch', async () => {
    for (const launcher of ['claude', 'codex'] as const) {
      const w = world({
        launcher,
        script: {
          prompt: {
            emit: [
              bareCall(),
              { kind: 'delay', ms: 700 },
              { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: 'completed' } }
            ]
          }
        },
        deps: STALL
      })
      const result = await w.run()
      expect(result.error).toBeUndefined()
      expect(w.fake.received('session/cancel')).toHaveLength(0)
    }
  })

  it('counts an update that carries rawInput, even an empty one, as the call filled in', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            bareCall(),
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', rawInput: {} } },
            { kind: 'delay', ms: 700 },
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: 'completed' } }
          ]
        }
      },
      deps: STALL
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(0)
  })

  const stalls: FakeAcpHandlerScript = { emit: [bareCall(), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } }
  const chunk = (text: string): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  })
  const retryPrompt = [{ type: 'text', text: TOOL_STALL_RETRY_PROMPT }]

  it('cancels the stalled prompt, asks the same session once to continue, and the turn completes', async () => {
    // Mutation: drop the retry → the turn fails with the stall message after one prompt.
    const w = world({
      script: { prompt: { sequence: [stalls, { emit: [chunk('Report written.')] }] } },
      deps: STALL
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.taskState).not.toBe('canceled')
    expect(result.text).toContain('Report written.')
    expect(w.fake.received('session/cancel')).toHaveLength(1)
    const prompts = w.fake.received('session/prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params?.sessionId).toBe(prompts[0].params?.sessionId)
    expect(prompts[1].params?.prompt).toEqual(retryPrompt)
    // The transcript says it happened, in the turn's own notices.
    expect(JSON.stringify(result.notices)).toContain(TOOL_STALL_RETRY_NOTICE)
    expect(w.fake.received('session/new')).toHaveLength(1)
  })

  it('fails a second stall in the same turn with the reason, and retries no more', async () => {
    const w = world({ script: { prompt: stalls }, deps: STALL })
    const started = Date.now()
    const result = await w.run()
    expect(Date.now() - started).toBeGreaterThanOrEqual(590)
    expect(result.error?.message).toBe(toolStallMessage(300, true))
    expect(result.error?.message).toContain('(after one automatic retry)')
    expect(result.taskState).not.toBe('canceled')
    expect(w.fake.received('session/cancel')).toHaveLength(2)
    expect(w.fake.received('session/prompt')).toHaveLength(2)
  })

  it('retires a process that does not answer the cancel, fails with the reason, and does not retry', async () => {
    const w = world({ script: { prompt: { emit: [bareCall()], hang: true } }, deps: STALL })
    const result = await w.run()
    expect(result.error?.message).toBe(STALLED)
    expect(w.pool.status(AGENT_ID).state).not.toBe('running')
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  it('keeps the ceiling’s clock running from the turn’s start through the retry', async () => {
    const w = world({
      script: { prompt: { sequence: [stalls, { emit: [chunk('Working.'), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } }] } },
      deps: { toolStallMs: 300, turnCeilingMs: 800 }
    })
    const started = Date.now()
    const result = await w.run()
    // A clock restarted for the retry would end it at ~300 + 800 ms.
    expect(Date.now() - started).toBeLessThan(1050)
    expect(result.error?.message).toBe('The agent stopped responding and the turn was ended.')
    expect(w.fake.received('session/prompt')).toHaveLength(2)
  })

  it('takes the user’s Stop during the retry as a stop', async () => {
    const w = world({
      script: { prompt: { sequence: [stalls, { emit: [chunk('Working.'), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } }] } },
      deps: STALL
    })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.events.some((event) => event.type === 'delta' && event.text === 'Working.'), 'the retry to stream')
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(2)
    expect(w.fake.received('session/prompt')).toHaveLength(2)
  })

  // An agent may answer our cancel `end_turn` instead of `cancelled`; the turn was still stopped.
  const stallsEndTurn: FakeAcpHandlerScript = { emit: [bareCall(), { kind: 'awaitCancel' }], response: { stopReason: 'end_turn' } }

  it('takes an end_turn answer to the stall’s cancel as acknowledged, and retries once', async () => {
    // Mutation: retry only on `cancelled` → the turn completes after one prompt, with no retry.
    const w = world({
      script: { prompt: { sequence: [stallsEndTurn, { emit: [chunk('Report written.')] }] } },
      deps: STALL
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.text).toContain('Report written.')
    expect(w.fake.received('session/cancel')).toHaveLength(1)
    const prompts = w.fake.received('session/prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params?.prompt).toEqual(retryPrompt)
  })

  it('fails a second stall answered end_turn with the retry’s reason', async () => {
    // Mutation: map the stop reason before the stall → the turn ends as a success.
    const w = world({ script: { prompt: stallsEndTurn }, deps: STALL })
    const result = await w.run()
    expect(result.error?.message).toBe(toolStallMessage(300, true))
    expect(result.taskState).not.toBe('canceled')
    expect(w.fake.received('session/cancel')).toHaveLength(2)
    expect(w.fake.received('session/prompt')).toHaveLength(2)
  })

  it('fails a ceiling the agent answers end_turn with the ceiling’s reason', async () => {
    const w = world({
      script: { prompt: { sequence: [{ ...SAYS_HELLO.prompt }, { emit: [chunk('Working.'), { kind: 'awaitCancel' }], response: { stopReason: 'end_turn' } }] } },
      deps: { toolStallMs: 300 }
    })
    // The ceiling is for the prompt, not the spawn: warm the process first.
    await w.run()
    w.deps.turnCeilingMs = 300
    const result = await w.run()
    expect(result.error?.message).toBe('The agent stopped responding and the turn was ended.')
    expect(result.taskState).not.toBe('canceled')
    expect(w.fake.received('session/prompt')).toHaveLength(2)
  })

  /** The agent takes its time to answer the cancel, so a Stop can land inside the grace. */
  const slowToStop = (stopReason: string): FakeAcpHandlerScript =>
    ({ emit: [bareCall(), { kind: 'awaitCancel' }, { kind: 'delay', ms: 400 }], response: { stopReason } })

  it('takes the user’s Stop during the stall’s grace as a stop: no retry and no stall error', async () => {
    const w = world({
      script: { prompt: { sequence: [slowToStop('cancelled'), { emit: [chunk('Report written.')] }] } },
      deps: { ...STALL, cancelGraceMs: 2_000 }
    })
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/cancel').length > 0 || undefined, 'the stall’s cancel')
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/prompt')).toHaveLength(1)
    expect(JSON.stringify(result.notices)).not.toContain(TOOL_STALL_RETRY_NOTICE)
  })

  it('takes the user’s Stop during the ceiling’s grace as a stop', async () => {
    const w = world({
      script: { prompt: { sequence: [{ ...SAYS_HELLO.prompt }, { emit: [chunk('Working.'), { kind: 'awaitCancel' }, { kind: 'delay', ms: 400 }], response: { stopReason: 'cancelled' } }] } },
      deps: { toolStallMs: 300, cancelGraceMs: 2_000 }
    })
    // The ceiling is for the prompt, not the spawn: warm the process first.
    await w.run()
    w.deps.turnCeilingMs = 300
    const controller = new AbortController()
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/cancel').length > 0 || undefined, 'the ceiling’s cancel')
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
  })

  it('takes a Stop that lands as the stalled prompt answers as a stop, and sends no retry', async () => {
    // The abort runs as the first answer resolves, before the retry is decided.
    const controller = new AbortController()
    const pool = createAcpProcessPool({
      start: async (...args: Parameters<typeof startAcpConnection>) => {
        const connection = await startAcpConnection(...args)
        const prompt = connection.prompt.bind(connection)
        connection.prompt = (params) => prompt(params).then((answer) => { controller.abort(); return answer })
        return connection
      }
    })
    const w = world({
      script: { prompt: { sequence: [stalls, { emit: [chunk('Report written.')] }] } },
      deps: { ...STALL, pool }
    })
    const result = await w.run({ signal: controller.signal })
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  it('does not let the retry take a message sent meanwhile: it is refused and waits for the next turn', async () => {
    const w = world({
      script: {
        initialize: { response: { _meta: { steering: { supported: true } } } },
        prompt: { sequence: [
          { emit: [chunk('Before. '), bareCall(), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } },
          { emit: [chunk('Again. '), { kind: 'delay', ms: 300 }, chunk('Done.')] }
        ] }
      },
      deps: STALL
    })
    const offered: SteerFn[] = []
    const running = w.run({ registerSteer: (steer) => { if (steer) offered.push(steer) } })
    await waitFor(() => w.events.some((event) => event.type === 'delta' && event.text === 'Again. '), 'the retry to stream')
    expect(offered).toHaveLength(1)
    expect(await offered[0]('queued for later')).toBe('unavailable')
    const result = await running
    expect(result.error).toBeUndefined()
    expect(result.steers).toBeUndefined()
    expect(w.fake.received('_session/steering')).toEqual([])
    expect(w.fake.received('session/prompt')[1].params?.prompt).toEqual(retryPrompt)
  })

  it('starts the clock again on every update', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            bareCall(),
            { kind: 'delay', ms: 200 },
            { kind: 'update', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } } },
            { kind: 'delay', ms: 200 },
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: 'completed' } }
          ]
        }
      },
      deps: STALL
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(0)
  })

  it('leaves a call that has its input alone, however long it runs', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_b', title: 'bash', kind: 'execute', status: 'pending', rawInput: { command: 'make' } } },
            { kind: 'delay', ms: 600 },
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_b', status: 'completed' } }
          ]
        }
      },
      deps: STALL
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(0)
  })

  it('leaves a call alone once an update gave it a status', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            bareCall(),
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: 'in_progress' } },
            { kind: 'delay', ms: 600 },
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: 'completed' } }
          ]
        }
      },
      deps: STALL
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(0)
  })

  it('does not fire while an ask is parked', async () => {
    const w = world({
      script: {
        prompt: {
          emit: [
            bareCall(),
            { kind: 'permission', toolCall: { toolCallId: 'call_p', kind: 'edit', status: 'pending' } },
            { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: 'completed' } }
          ]
        }
      },
      deps: STALL
    })
    const running = w.run()
    const asked = await askedFor(w)
    await settle(700)
    expect(w.fake.received('session/cancel')).toHaveLength(0)
    w.driver.respond(
      { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'once' }
    )
    const result = await running
    expect(result.error).toBeUndefined()
    expect(w.fake.received('session/cancel')).toHaveLength(0)
  })

  it('covers a turn the agent starts on its own', async () => {
    const w = followUpWorld({ script: thenOnItsOwn([bareCall('call_bg')]), deps: { ...STALL, followUpQuietMs: 100 } })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const started = Date.now()
    const result = await request.run(followUpIo().io)
    expect(Date.now() - started).toBeGreaterThanOrEqual(290)
    expect(result.error?.message).toBe(STALLED)
    expect(result.taskState).not.toBe('canceled')
    expect(w.fake.received('session/cancel')).toHaveLength(1)
    // No retry for a turn the agent started: only the first turn's prompt was ever sent.
    await settle(400)
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  // A turn the agent started follows the prompted turn's end-of-turn order:
  // the user's Stop first, then a stall or the ceiling, then an acknowledged
  // cancel, then how the turn ended.
  it('takes the user’s Stop during a follow-up stall’s grace as a stop: no stall error', async () => {
    // Mutation: read the stall before the Stop in runFollowUp → the turn fails with the stall's reason.
    const w = followUpWorld({
      script: thenOnItsOwn([bareCall('call_bg'), { kind: 'awaitCancel', sessionId: 'ses_fake' }, { kind: 'delay', ms: 400 }, COSTED_USAGE]),
      deps: { ...STALL, followUpQuietMs: 100, cancelGraceMs: 2_000 }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const running = request.run(f.io)
    await waitFor(() => w.fake.received('session/cancel').length > 0 || undefined, 'the stall’s cancel')
    f.controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
  })

  it('takes the user’s Stop during a follow-up ceiling’s grace as a stop', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([
        { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'tool_call', toolCallId: 'call_bg', title: 'Bash', status: 'in_progress' } },
        { kind: 'awaitCancel', sessionId: 'ses_fake' },
        { kind: 'delay', ms: 400 },
        COSTED_USAGE
      ]),
      deps: { followUpQuietMs: 100, cancelGraceMs: 2_000 }
    })
    await w.run({ runScope: RUN_SCOPE })
    // The follow-up's ceiling, set once the prompted turn (and the spawn) is over.
    w.deps.turnCeilingMs = 300
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const running = request.run(f.io)
    await waitFor(() => w.fake.received('session/cancel').length > 0 || undefined, 'the ceiling’s cancel')
    f.controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    expect(result.error).toBeUndefined()
  })

  it('fails a follow-up stall the agent ends cleanly after our cancel with the stall’s reason', async () => {
    // The end marker answering our cancel is an acknowledged cancel, not a finished turn.
    const w = followUpWorld({
      script: thenOnItsOwn([bareCall('call_bg'), { kind: 'awaitCancel', sessionId: 'ses_fake' }, COSTED_USAGE]),
      deps: { ...STALL, followUpQuietMs: 100 }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(result.error?.message).toBe(STALLED)
    expect(result.taskState).not.toBe('canceled')
    expect(w.fake.received('session/cancel')).toHaveLength(1)
  })

  it('fails a follow-up ceiling the agent ends cleanly with the ceiling’s reason', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([
        { kind: 'update', sessionId: 'ses_fake', update: { sessionUpdate: 'tool_call', toolCallId: 'call_bg', title: 'Bash', status: 'in_progress' } },
        { kind: 'awaitCancel', sessionId: 'ses_fake' },
        COSTED_USAGE
      ]),
      deps: { followUpQuietMs: 100 }
    })
    await w.run({ runScope: RUN_SCOPE })
    // The follow-up's ceiling, set once the prompted turn (and the spawn) is over.
    w.deps.turnCeilingMs = 300
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(result.error?.message).toBe('The agent stopped responding and the turn was ended.')
    expect(result.taskState).not.toBe('canceled')
  })

  it('keeps the shared process when a stalled follow-up does not answer the cancel', async () => {
    // Other chats' background work runs in that process; the ceiling retires
    // it, a stalled tool call does not.
    const w = followUpWorld({ script: thenOnItsOwn([bareCall('call_bg')]), deps: { ...STALL, followUpQuietMs: 100, cancelGraceMs: 200 } })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const retire = vi.spyOn(w.pool, 'retire')
    const result = await request.run(followUpIo().io)
    expect(result.error?.message).toBe(STALLED)
    expect(w.fake.received('session/cancel')).toHaveLength(1)
    expect(retire).not.toHaveBeenCalled()
    expect(w.pool.status(AGENT_ID).state).toBe('running')
  })
})

describe('a refusal', () => {
  it('reads back the launcher’s own sentence, and starts no process', async () => {
    const w = world({ refusal: 'This agent’s credential is not available to it.' })
    const result = await w.run()
    expect(result.error?.message).toBe('This agent’s credential is not available to it.')
    expect(w.fake.log()).toEqual([])
  })

  it('refuses a turn whose folder was renamed while it waited for the lock, and starts no process', async () => {
    const gate = deferred<void>()
    let path = FOLDER.path
    const w = world({
      script: SAYS_HELLO,
      deps: {
        currentFolderPath: () => path,
        withLock: async (_agentId, _owner, fn) => { await gate.promise; return fn() }
      }
    })
    const turn = w.run()
    await settle()
    // The rename holds the lock and moves the folder; the turn was planned before.
    path = '/tmp/agents/renamed-pineapple'
    gate.resolve()
    const result = await turn
    expect(result.error?.message).toBe(ACP_FOLDER_MOVED)
    expect(w.fake.log()).toEqual([])
  })

  it('refuses a vault turn whose engine was switched while it waited for the lock, and starts no process', async () => {
    const gate = deferred<void>()
    let engine: 'claude' | 'codex' = 'claude'
    const w = world({
      script: SAYS_HELLO,
      launcher: 'claude',
      spec: { vault: { agentId: 'folder:a', vaultId: 'v1', engine: 'claude', extraEnv: {} } } as never,
      deps: {
        currentVaultEngine: () => engine,
        withLock: async (_agentId, _owner, fn) => { await gate.promise; return fn() }
      }
    })
    const turn = w.run()
    await settle()
    // The switch holds the lock and changes the row's engine; the turn was planned on Claude.
    engine = 'codex'
    gate.resolve()
    const result = await turn
    expect(result.error?.message).toBe(ACP_VAULT_ENGINE_CHANGED)
    expect(w.fake.log()).toEqual([])
  })

  it('runs a folder agent whose folder is where the plan found it', async () => {
    const w = world({ script: SAYS_HELLO, deps: { currentFolderPath: () => FOLDER.path } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.text).toBe('Hello.')
  })

  it('names the engine when the process will not start', async () => {
    const w = world({ script: { exitOnStart: { code: 3 } }, launcher: 'claude' })
    const result = await w.run()
    expect(result.error?.message).toMatch(/^Claude Code could not be started/)
  })

  it('logs a vault engine’s start failure without its stderr tail, which only the error row’s details keep', async () => {
    const { setLogSink } = await import('../../../logger/logger')
    const logged: unknown[] = []
    setLogSink((entry) => void logged.push(entry))
    try {
      const failure = "The vault's claude engine exited (code 1) before answering initialize\n--- stderr ---\nprinted inside the vault: sk-ant-from-the-vault"
      const w = world({
        launcher: 'claude',
        spec: { vault: { agentId: 'folder:a', vaultId: 'v1', engine: 'claude', extraEnv: {} } } as never,
        deps: { pool: createAcpProcessPool({ start: async () => { throw new Error(failure) } }) }
      })
      const result = await w.run()
      expect(result.error?.message).toBe("Claude Code could not be started for this agent: The vault's claude engine exited (code 1) before answering initialize")
      expect(result.error?.raw).toBe(failure)
      expect(JSON.stringify(logged)).toContain('would not start')
      expect(JSON.stringify(logged)).not.toContain('sk-ant-from-the-vault')
    } finally {
      setLogSink(null)
    }
  })

  it('refuses rather than running under a policy nobody chose when the setup is rejected', async () => {
    // Claude's `session/set_mode` is the only thing that overrides a
    // `defaultMode` from the user's own settings — which can be
    // `bypassPermissions`.
    const w = world({
      script: { setMode: { error: { code: -32602, message: 'Invalid Mode' } } },
      setup: { modeId: 'default' },
      launcher: 'claude'
    })
    const result = await w.run()
    expect(result.error?.message).toMatch(/could not be set up/)
    expect(w.fake.received('session/prompt')).toHaveLength(0)
  })

  it('refuses an agent whose folder is gone', async () => {
    const result = await world({ folder: null }).run()
    expect(result.error?.message).toMatch(/folder could not be found/)
  })

  it('refuses an agent that is switched off, by name', async () => {
    const result = await world({ folder: { ...FOLDER, enabled: false } }).run()
    expect(result.error?.message).toContain('Pineapple')
  })

  it('refuses a folder that cannot take a turn in the scanner’s own words', async () => {
    // `blocksTurn` is `folderReadinessBlocksTurn` of the DTO: an unparseable
    // manifest, a duplicate id, or a contract this build does not know.
    for (const readiness of ['invalid', 'contract_too_new']) {
      const result = await world({
        folder: { ...FOLDER, readiness, readinessReason: 'Its manifest is not valid.', blocksTurn: true }
      }).run()
      expect(result.error?.message, readiness).toBe('Its manifest is not valid.')
    }
  })

  it('runs a folder whose only problem is validation findings', async () => {
    const folder = { ...FOLDER, readiness: 'invalid', readinessReason: '`slug` must equal the folder name.', blocksTurn: false }
    const result = await world({ script: SAYS_HELLO, launcher: 'opencode', folder }).run()
    expect(result.error).toBeUndefined()
    expect(folderReadiness(folder)).toEqual({ state: 'ok', reason: null })
    expect(folderReadiness({ ...folder, blocksTurn: true })).toEqual({ state: 'invalid', reason: '`slug` must equal the folder name.' })
  })

  it('runs an engine a folder cannot use on OpenCode instead of refusing it', async () => {
    // `runtime.engine` is a preference, never refused: `gemini` has no launcher
    // and `custom` needs an external agent's row, so both run on OpenCode.
    for (const engine of ['gemini', 'custom', 'some-future-engine']) {
      const result = await world({
        script: SAYS_HELLO,
        launcher: 'opencode',
        folder: { ...FOLDER, runtime: { engine } }
      }).run()
      expect(result.error, engine).toBeUndefined()
    }
  })
})

describe('the launcher a turn runs on', () => {
  it('is the one the folder names now, not the one the row remembers', async () => {
    // The row is a cache; the folder is the truth. A manifest switched to
    // Claude a moment ago must not send the turn to OpenCode.
    const w = world({
      script: SAYS_HELLO,
      launcher: 'claude',
      folder: { ...FOLDER, runtime: { engine: 'claude' } }
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
  })

  it('is the default engine for a folder whose runtime names none', async () => {
    // "The runtime was read and names nothing" is an answer — the default —
    // and it is the same answer the scanner writes into the row, so a turn and
    // the list beside it cannot disagree about which engine an agent runs.
    const w = world({
      script: SAYS_HELLO,
      launcher: 'opencode',
      folder: { ...FOLDER, readiness: 'ok', runtime: null }
    })
    const result = await w.run()
    expect(result.error).toBeUndefined()
  })
})

describe('readiness', () => {
  it('is the folder’s alone when the launcher has no rungs of its own', async () => {
    const w = world({ script: SAYS_HELLO })
    await expect(w.driver.readiness(USER_ID, ROW)).resolves.toEqual({ state: 'ok', reason: null })
  })

  it('asks the launcher once the folder itself is ok', async () => {
    const w = world({
      launcherReadiness: async () => ({
        state: 'not_installed',
        reason: 'No Claude Code was found.'
      })
    })
    await expect(w.driver.readiness(USER_ID, ROW)).resolves.toEqual({
      state: 'not_installed',
      reason: 'No Claude Code was found.'
    })
  })

  describe('a folder missing credentials', () => {
    const MISSING = { ...FOLDER, readiness: 'credentials_needed' as const, readinessReason: 'Add the credentials.' }

    it('still asks the launcher, whose refusal outranks the warning', async () => {
      const w = world({
        folder: MISSING,
        launcherReadiness: async () => ({ state: 'not_logged_in', reason: 'Sign in to Codex.' })
      })
      await expect(w.driver.readiness(USER_ID, ROW)).resolves.toEqual({ state: 'not_logged_in', reason: 'Sign in to Codex.' })
    })

    it('keeps the warning when the launcher is ok', async () => {
      const w = world({ folder: MISSING, launcherReadiness: async () => ({ state: 'ok', reason: null }) })
      await expect(w.driver.readiness(USER_ID, ROW)).resolves.toEqual({
        state: 'credentials_needed',
        reason: 'Add the credentials.'
      })
    })
  })

  it('never starts a process to answer it', async () => {
    const w = world({ script: SAYS_HELLO })
    await w.driver.readiness(USER_ID, ROW)
    expect(w.fake.log()).toEqual([])
  })

  it('answers rather than throwing when the folder read fails', async () => {
    const w = world({ folderThrows: true })
    await expect(w.driver.readiness(USER_ID, ROW)).resolves.toEqual({
      state: 'invalid',
      reason: expect.any(String)
    })
  })
})

describe('capabilities', () => {
  it('says an OpenCode agent can ask a question, because the launcher declares form elicitation', () => {
    const w = world()
    expect(w.driver.capabilities(ROW).input).toEqual({
      permission: true,
      question: true,
      auth: false,
      elicitation: false
    })
  })

  it('says a Claude agent does, because the launcher declares form elicitation', () => {
    const w = world()
    const claudeRow = { ...ROW, driverConfig: { launcher: 'claude' } }
    expect(w.driver.capabilities(claudeRow).input.question).toBe(true)
    // The user's own CLI login pays for the turn; the desktop holds no key.
    expect(w.driver.capabilities(claudeRow).auth).toBe('cli')
  })
})

/* ------------------------------------------------------------- the contract */

describeDriverContract(
  'acp',
  (): DriverContractSubject => {
    const subject = (options: WorldOptions = {}) => {
      const w = world(options)
      return {
        w,
        turn: {
          run: (io: { onEvent: (event: RunEvent) => void; signal: AbortSignal }) =>
            w.run({ onEvent: io.onEvent, signal: io.signal })
        }
      }
    }

    return {
      completes: () => subject({ script: SAYS_HELLO }).turn,
      failures: () => ({
        folder_gone: subject({ folder: null }).turn,
        switched_off: subject({ folder: { ...FOLDER, enabled: false } }).turn,
        launcher_refused: subject({ refusal: 'No credential for this agent.' }).turn,
        process_died: subject({ script: { exitOnStart: { code: 3 } } }).turn,
        prompt_failed: subject({
          script: { prompt: { error: { code: -32603, message: 'model not found' } } }
        }).turn,
        setup_rejected: subject({
          script: { setMode: { error: { code: -32602, message: 'Invalid Mode' } } },
          setup: { modeId: 'default' }
        }).turn
      }),
      hangs: () => {
        const { w, turn } = subject({ script: { prompt: { hang: true } } })
        return {
          ...turn,
          started: async () => {
            await waitFor(() => w.fake.received('session/prompt').length > 0, 'the prompt')
          }
        }
      },
      parks: () => {
        const { w, turn } = subject({
          script: {
            prompt: {
              emit: [
                {
                  kind: 'permission',
                  toolCall: {
                    toolCallId: 'call_1',
                    kind: 'edit',
                    status: 'pending',
                    rawInput: { filepath: '/tmp/agents/pineapple/notes.txt' }
                  }
                }
              ]
            }
          }
        })
        return {
          ...turn,
          answer: { kind: 'permission', reply: 'once' } as const,
          answerRequest: async (requestId, resolution) => {
            const owner = pendingRequests.owner(requestId)
            return owner ? w.driver.respond({ requestId, ...owner }, resolution) : { delivered: false }
          }
        }
      },
      session: () => {
        const w = world({ script: SAYS_HELLO })
        let readBySecond: string | null = null
        return {
          first: {
            run: (io) => w.run({ onEvent: io.onEvent, signal: io.signal, chatId: 'chat-session' })
          },
          second: {
            run: (io) => {
              readBySecond = w.sessions.get('chat-session') ?? null
              return w.run({ onEvent: io.onEvent, signal: io.signal, chatId: 'chat-session' })
            }
          },
          saved: () => w.saved,
          readBySecond: () => readBySecond
        }
      },
      underTest: () => {
        const w = world()
        return { driver: w.driver, row: ROW, grantsWritten: () => w.grants.length }
      },
      readinessWorlds: () => ({
        folder_throws: (() => {
          const w = world({ folderThrows: true })
          return { driver: w.driver, row: ROW, grantsWritten: () => w.grants.length }
        })(),
        launcher_rejects: (() => {
          const w = world({
            launcherReadiness: async () => {
              throw new TypeError('the probe blew up')
            }
          })
          return { driver: w.driver, row: ROW, grantsWritten: () => w.grants.length }
        })()
      })
    }
  }
)

it('prepares credential-dependent launch data under the lock and refuses a cleanup failure before spawning', async () => {
  let locked = false
  const w = world({ deps: {
    withLock: async (_id, _owner, run) => { locked = true; try { return await run() } finally { locked = false } },
    prepareCredentials: async () => { expect(locked).toBe(true); throw new Error('Old credential cleanup failed') }
  } })
  const result = await w.run()
  expect(result.error?.message).toContain('Old credential cleanup failed')
  expect(w.fake.log().some(entry => entry.dir === 'start')).toBe(false)
})

it('prepares credentials for the agent alone: delivery does not depend on the current profile', async () => {
  const seen: unknown[][] = []
  const w = world({ deps: {
    prepareCredentials: async (...args) => { seen.push(args); return args[1] }
  } })
  await w.run()
  expect(seen).toHaveLength(1)
  expect(seen[0]).toHaveLength(2)
  expect((seen[0][0] as { id: string }).id).toBe(ROW.id)
})

describe('concurrent turns on one agent', () => {
  /** The production dependency: a shared hold per turn. */
  const sharedLock: AcpDriverDeps['withLock'] = (agentId, owner, fn, _queued, signal) => turnLock.withSharedLock(agentId, owner, fn, signal)
  const chunk = (text: string): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  })

  afterEach(() => turnLock.releaseAll())

  it('runs two chats’ turns side by side in one process', async () => {
    let inside = 0
    let peak = 0
    const w = world({
      script: { newSession: { uniqueIds: true }, prompt: { emit: [{ kind: 'delay', ms: 250 }, chunk('Hello.')] } },
      deps: { withLock: (agentId, owner, fn) => sharedLock(agentId, owner, async () => {
        inside++; peak = Math.max(peak, inside)
        try { return await fn() } finally { inside-- }
      }) }
    })
    const [one, two] = await Promise.all([w.run({ chatId: 'chat-a' }), w.run({ chatId: 'chat-b' })])
    expect(one.error).toBeUndefined()
    expect(two.error).toBeUndefined()
    expect(one.text).toBe('Hello.')
    expect(two.text).toBe('Hello.')
    expect(peak).toBe(2)
    expect(w.fake.received('session/prompt')).toHaveLength(2)
    expect(w.fake.log().filter((entry) => entry.dir === 'start')).toHaveLength(1)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('keeps a sibling turn’s process when another turn is stopped while its session starts', async () => {
    const w = world({
      script: { newSession: { uniqueIds: true }, setMode: { delayMs: 300 }, prompt: { emit: [{ kind: 'delay', ms: 700 }, chunk('Hello.')] } },
      setup: { modeId: 'default' },
      deps: { withLock: sharedLock }
    })
    const first = w.run({ chatId: 'chat-a' })
    await waitFor(() => w.fake.received('session/prompt').length === 1, 'the first turn to prompt')
    const controller = new AbortController()
    const second = w.run({ chatId: 'chat-b', signal: controller.signal })
    await waitFor(() => w.fake.received('session/set_mode').length === 2, 'the second turn’s setup')
    controller.abort()
    expect((await second).error).toBeUndefined()
    // Nor does the stop retire that process: a third chat runs beside the first
    // instead of waiting for it to drain.
    let firstDone = false
    void first.then(() => { firstDone = true })
    const third = w.run({ chatId: 'chat-c' })
    await waitFor(() => w.fake.received('session/prompt').length === 2, 'the third turn to prompt')
    expect(firstDone).toBe(false)
    const result = await first
    expect(result.error).toBeUndefined()
    expect(result.text).toBe('Hello.')
    expect((await third).error).toBeUndefined()
  })

  it('records the profile the turn runs for with its hold (the GitHub loopback answers for it)', async () => {
    const origins: unknown[] = []
    const w = world({ script: SAYS_HELLO, deps: { withLock: (agentId, owner, fn, _queued, signal, origin) => {
      origins.push(origin)
      return turnLock.withSharedLock(agentId, owner, async () => { origins.push(turnLock.latestOrigin(agentId)); return fn() }, signal, origin)
    } } })
    expect((await w.run({ runScope: { profileUserId: 'profile-a', settingsUserId: USER_ID } })).error).toBeUndefined()
    expect(origins).toEqual([{ userId: 'profile-a' }, { userId: 'profile-a' }])
  })

  it('a scheduled run’s turn records its run id with the hold (Credentials Lock attribution)', async () => {
    const origins: unknown[] = []
    const w = world({ script: SAYS_HELLO, deps: { withLock: (agentId, owner, fn, _queued, signal, origin) => {
      origins.push(origin)
      return turnLock.withSharedLock(agentId, owner, fn, signal, origin)
    } } })
    expect((await w.run({ runScope: { profileUserId: 'profile-a', settingsUserId: USER_ID }, scheduledRunId: 'job-run-1' })).error).toBeUndefined()
    expect(origins).toEqual([{ userId: 'profile-a', runId: 'job-run-1' }])
  })

  it('refuses a turn while an exclusive folder write holds the agent', async () => {
    const w = world({ script: SAYS_HELLO, deps: { withLock: sharedLock } })
    const editor = turnLock.acquire(AGENT_ID, 'editor')
    try {
      expect((await w.run()).error?.message).toMatch(/busy/i)
      expect(w.fake.log().some((entry) => entry.dir === 'start')).toBe(false)
    } finally { editor.release() }
  })

  it('ends a turn stopped while it waits out a credential write as canceled, without preparing credentials', async () => {
    const prepareCredentials = vi.fn(async (_agent: unknown, plan: unknown) => plan)
    const w = world({ script: SAYS_HELLO, deps: { withLock: sharedLock, prepareCredentials: prepareCredentials as AcpDriverDeps['prepareCredentials'] } })
    const write = turnLock.acquire(AGENT_ID, 'credentials')
    try {
      const controller = new AbortController()
      const turn = w.run({ signal: controller.signal })
      await new Promise((r) => setTimeout(r, 50))
      const stoppedAt = Date.now()
      controller.abort()
      // The write ends right after the Stop: the stopped turn must not take the
      // freed hold and prepare credentials anyway, nor sit out the bounded wait.
      write.release()
      const result = await turn
      expect(Date.now() - stoppedAt).toBeLessThan(1000)
      expect(result.error).toBeUndefined()
      expect(result.taskState).toBe('canceled')
      expect(prepareCredentials).not.toHaveBeenCalled()
      expect(w.fake.log().some((entry) => entry.dir === 'start')).toBe(false)
    } finally { write.release() }
  })
})

describe('an Antigravity session', () => {
  const SIGNED_OUT = 'Antigravity is not signed in to Google.'
  const authError = vi.fn((error: unknown) =>
    (error as { code?: unknown })?.code === -32000 ? SIGNED_OUT : null)

  it('opens a new session’s first prompt with the instructions, and never a loaded one’s', async () => {
    // Mutation: drop the `freshSession` guard and the second (loaded) turn
    // repeats the instructions into a history that already holds them.
    const w = world({ launcher: 'antigravity', script: SAYS_HELLO, preamble: 'Standing instructions: say MARKER.' })
    await w.run()
    await w.run()
    expect(w.fake.received('session/new')).toHaveLength(1)
    expect(w.fake.received('session/load')).toHaveLength(1)
    const [first, second] = w.fake.received('session/prompt')
    expect(first.params?.prompt).toEqual([
      { type: 'text', text: 'Standing instructions: say MARKER.' },
      { type: 'text', text: 'hello' }
    ])
    expect(second.params?.prompt).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('places a slash command’s context by engine, and any other message’s in front', async () => {
    // Mutation: one layout for every engine, and Codex reads the context as
    // `/goal` arguments, OpenCode joins it into them, or Claude runs nothing.
    const expected: Record<string, unknown[]> = {
      codex: [{ type: 'text', text: '/goal clear' }, { type: 'text', text: 'CTX' }],
      opencode: [{ type: 'text', text: '/goal clear' }, { type: 'text', text: 'CTX', annotations: { audience: ['assistant'] } }],
      claude: [{ type: 'text', text: '/goal clear\n\nCTX' }],
      antigravity: [{ type: 'text', text: 'CTX\n\n/goal clear' }]
    }
    for (const [launcher, prompt] of Object.entries(expected)) {
      const w = world({ launcher: launcher as AcpLauncherId, script: SAYS_HELLO })
      await w.run({ wireContent: '/goal clear', turnContext: 'CTX' })
      await w.run({ wireContent: 'hello', turnContext: 'CTX' })
      const [command, text] = w.fake.received('session/prompt')
      expect(command.params?.prompt, launcher).toEqual(prompt)
      expect(text.params?.prompt, launcher).toEqual([{ type: 'text', text: 'CTX\n\nhello' }])
    }
  })

  describe('a marketplace plugin’s slash command', () => {
    const commands = { agentKey: 'agent-1234', commands: [{ name: 'commit-commands:commit', template: 'Commit: !`git status`\nNote: $ARGUMENTS' }] }
    const expanded = (args: string) =>
      'The user ran the command /commit-commands:commit. Follow its instructions:\n\n' + SHELL_LEAD_IN +
      `\n\nCommit: [run \`git status\` and use its output here]\nNote: ${args}`

    it('goes to OpenCode, Codex and Antigravity as the prompt it stands for, the context in front', async () => {
      // Mutation: skip `expandPluginCommandInput` and each engine gets the
      // slash text, which OpenCode runs detached and the others do not know.
      const typed: Record<string, string> = { opencode: '/agent-1234/commit-commands:commit tidy', codex: '/commit-commands:commit tidy', antigravity: '/commit-commands:commit tidy' }
      for (const [launcher, wireContent] of Object.entries(typed)) {
        const w = world({ launcher: launcher as AcpLauncherId, script: SAYS_HELLO, deps: { pluginCommands: () => commands } })
        await w.run({ wireContent, turnContext: 'CTX' })
        expect(w.fake.received('session/prompt')[0].params?.prompt, launcher).toEqual([{ type: 'text', text: `CTX\n\n${expanded('tidy')}` }])
      }
    })

    it('stays a slash command on Claude, and any slash text that names no plugin command stays as typed', async () => {
      // Mutation: expand on Claude too, and its native command (the wrapper
      // plugin) is replaced by text; match loosely, and `/goal` is swallowed.
      const pluginCommands = vi.fn(() => commands)
      const claude = world({ launcher: 'claude', script: SAYS_HELLO, deps: { pluginCommands } })
      await claude.run({ wireContent: '/commit-commands:commit', turnContext: 'CTX' })
      expect(claude.fake.received('session/prompt')[0].params?.prompt).toEqual([{ type: 'text', text: '/commit-commands:commit\n\nCTX' }])
      expect(pluginCommands).not.toHaveBeenCalled()
      const codex = world({ launcher: 'codex', script: SAYS_HELLO, deps: { pluginCommands } })
      await codex.run({ wireContent: '/goal clear', turnContext: 'CTX' })
      await codex.run({ wireContent: '/commit-commands:push', turnContext: 'CTX' })
      await codex.run({ wireContent: '/agent-1234/commit-commands:commit', turnContext: 'CTX' })
      const [goal, unknown, keyed] = codex.fake.received('session/prompt')
      expect(goal.params?.prompt).toEqual([{ type: 'text', text: '/goal clear' }, { type: 'text', text: 'CTX' }])
      expect(unknown.params?.prompt).toEqual([{ type: 'text', text: '/commit-commands:push' }, { type: 'text', text: 'CTX' }])
      // OpenCode's keyed form is OpenCode's alone.
      expect(keyed.params?.prompt).toEqual([{ type: 'text', text: '/agent-1234/commit-commands:commit' }, { type: 'text', text: 'CTX' }])
    })

    it('is refused on what the user typed before it is expanded', async () => {
      // Mutation: ask `refusePrompt` only of the expanded text and the typed
      // command is sent although the launcher refuses it.
      const w = world({ launcher: 'antigravity', script: SAYS_HELLO, deps: { pluginCommands: () => commands },
        launcherExtra: { refusePrompt: (text) => (text.trim() === '/commit-commands:commit' ? 'Not sent.' : null) } })
      const result = await w.run({ wireContent: '/commit-commands:commit' })
      expect(result.error?.message).toBe('Not sent.')
      expect(w.fake.received('initialize')).toHaveLength(0)
    })
  })

  it('refuses a prompt the launcher bans although the turn context goes in front of it', async () => {
    // Mutation: ask `refusePrompt` only of the wire text, and `CTX\n\n/logout` is sent.
    const w = world({ launcher: 'antigravity', script: SAYS_HELLO, launcherExtra: { refusePrompt: (text) => (text.trim() === '/logout' ? 'Not sent.' : null) } })
    const result = await w.run({ wireContent: '/logout', turnContext: 'CTX' })
    expect(result.error?.message).toBe('Not sent.')
    expect(w.fake.received('session/prompt')).toHaveLength(0)
  })

  it('adds the credentials line after the text, or to a command’s context block', async () => {
    // Mutation: append it to a command's text and it becomes the command's arguments.
    const credentials = '\nAttached credentials (values are private):\nX'
    const w = world({ launcher: 'codex', script: SAYS_HELLO, deps: { prepareCredentials: async (_agent, plan) => ({ ...plan, credentialPrompt: credentials }) } })
    await w.run({ wireContent: '/goal clear', turnContext: 'CTX' })
    await w.run({ wireContent: '/goal clear', turnContext: null })
    await w.run({ wireContent: 'hello', turnContext: 'CTX' })
    const [command, bare, text] = w.fake.received('session/prompt')
    expect(command.params?.prompt).toEqual([{ type: 'text', text: '/goal clear' }, { type: 'text', text: `CTX\n${credentials}` }])
    expect(bare.params?.prompt).toEqual([{ type: 'text', text: '/goal clear' }, { type: 'text', text: credentials.trimStart() }])
    expect(text.params?.prompt).toEqual([{ type: 'text', text: `CTX\n\nhello\n${credentials}` }])
  })

  it('names the plan’s own session cwd on new and load, when it sets one', async () => {
    // Mutation: ignore `sessionCwd` and a chat runtime's sessions run in the
    // chat folder, outside the home its workspace is meant to be limited to.
    const w = world({ launcher: 'antigravity', script: SAYS_HELLO, sessionCwd: '/owned/processes/abc' })
    await w.run()
    await w.run()
    expect(w.fake.received('session/new')[0].params?.cwd).toBe('/owned/processes/abc')
    expect(w.fake.received('session/load')[0].params?.cwd).toBe('/owned/processes/abc')
  })

  it('puts the instructions before a conductor’s replayed transcript', async () => {
    const w = world({ launcher: 'antigravity', script: SAYS_HELLO, preamble: 'Rules.', deps: {
      prepareConductor: async () => ({ close() {}, hasCalls: () => false }),
      replayTranscript: async () => '[user] Earlier'
    } })
    await w.run({ runScope: { profileUserId: USER_ID, settingsUserId: USER_ID } })
    expect(w.fake.received('session/prompt')[0].params?.prompt).toEqual([
      { type: 'text', text: 'Rules.' }, { type: 'text', text: '[user] Earlier' }, { type: 'text', text: 'hello' }
    ])
  })

  it('says the login is gone when session/new is refused for authentication, not that the engine would not start', async () => {
    const w = world({ launcher: 'antigravity', launcherExtra: { authError }, script: {
      newSession: { error: { code: -32000, message: 'Authentication required', data: { message: 'No authentication method selected.' } } }
    } })
    const result = await w.run()
    expect(result.error?.message).toBe(SIGNED_OUT)
    expect(result.error?.raw).toContain('Authentication required')
    expect(authError).toHaveBeenCalled()
  })

  it('a vault turn refused for auth is worded by the vault launcher and never touches the host login', async () => {
    // Mutation: ask deps.launcher (host) again in turnAuthError / drop the vault guard in reportLoginLost.
    const loginLost = vi.fn()
    const hostAuth = vi.fn((e: unknown) => authError(e))
    const vaultAuth = vi.fn(authError)
    let self: World | undefined
    const w = world({
      launcher: 'antigravity',
      launcherExtra: { authError: hostAuth },
      folder: { ...FOLDER, runtime: { engine: 'antigravity' }, vault: { vaultId: 'v1', engine: 'antigravity' } },
      spec: { vault: { agentId: 'folder:a', vaultId: 'v1', engine: 'antigravity', extraEnv: {} } },
      script: { prompt: { error: { code: -32000, message: 'Logged out. Sign in again.', data: { reason: 'logged_out' } } } },
      deps: {
        loginLost,
        pool: createAcpProcessPool({
          start: async (spec, init, options) => startAcpConnection({ ...spec, vault: undefined }, init, options)
        }),
        vault: {
          launcher: () => ({ ...self!.deps.launcher('antigravity')!, authError: vaultAuth }),
          readiness: async () => ({ state: 'ready' }) as never,
          hold: async () => async () => {}
        }
      }
    })
    self = w
    const result = await w.run()
    expect(result.error?.message).toBe(SIGNED_OUT)
    expect(vaultAuth).toHaveBeenCalled()
    expect(hostAuth).not.toHaveBeenCalled()
    expect(loginLost).not.toHaveBeenCalled()
  })

  it('says the login is gone when a prompt is refused as logged out, and reports the agent so its readiness is re-checked', async () => {
    const loginLost = vi.fn()
    const w = world({ launcher: 'antigravity', launcherExtra: { authError }, deps: { loginLost }, script: {
      prompt: { error: { code: -32000, message: 'Logged out. Sign in again.', data: { reason: 'logged_out' } } }
    } })
    const result = await w.run()
    expect(result.error?.message).toBe(SIGNED_OUT)
    expect(loginLost).toHaveBeenCalledTimes(1)
    expect(loginLost.mock.calls[0][0]).toMatchObject({ id: expect.any(String) })
  })

  it('fails a load refused for the login with the sentence, and keeps the remembered session for after the Log in', async () => {
    // Mutation: treat the refused load as a gone session, and the turn opens a
    // fresh session (or fails at session/new) with the chat's history dropped.
    const loginLost = vi.fn()
    const w = world({ launcher: 'antigravity', remembered: 'ses_old', launcherExtra: { authError }, deps: { loginLost }, script: {
      ...SAYS_HELLO,
      loadSession: { error: { code: -32000, message: 'Authentication required' } }
    } })
    const result = await w.run()
    expect(result.error?.message).toBe(SIGNED_OUT)
    expect(result.error?.raw).toContain('Authentication required')
    expect(w.fake.received('session/new')).toHaveLength(0)
    expect(w.saved).toEqual([])
    expect(w.sessions.get(CHAT_ID)).toBe('ses_old')
    expect(result.contextId).toBeUndefined()
    expect(loginLost).toHaveBeenCalledTimes(1)
    expect(loginLost.mock.calls[0][1]).toBe('antigravity')
  })

  it('asks the launcher whether the login went when a session start fails without saying so, and keeps the remembered session', async () => {
    // Codex answers a dead ChatGPT login with a bare Internal error at
    // session/load and session/new, having dropped the login (live, lane B4).
    // Mutation: ask only authError, and the user reads "could not be started:
    // Internal error" with nothing to do about it.
    const loginLost = vi.fn()
    const loginGoneAfter = vi.fn(async () => SIGNED_OUT)
    const w = world({ launcher: 'antigravity', remembered: 'ses_old', launcherExtra: { authError, loginGoneAfter }, deps: { loginLost }, script: {
      ...SAYS_HELLO,
      loadSession: { error: { code: -32603, message: 'Internal error' } }
    } })
    const result = await w.run()
    expect(result.error?.message).toBe(SIGNED_OUT)
    expect(result.error?.raw).toContain('Internal error')
    expect(loginGoneAfter).toHaveBeenCalledTimes(1)
    expect(w.fake.received('session/new')).toHaveLength(0)
    expect(w.sessions.get(CHAT_ID)).toBe('ses_old')
    expect(loginLost).toHaveBeenCalledTimes(1)

    const fresh = world({ launcher: 'antigravity', launcherExtra: { authError, loginGoneAfter }, deps: { loginLost }, script: {
      ...SAYS_HELLO,
      newSession: { error: { code: -32603, message: 'Internal error' } }
    } })
    const created = await fresh.run()
    expect(created.error?.message).toBe(SIGNED_OUT)
    expect(fresh.fake.received('session/prompt')).toHaveLength(0)
    expect(loginLost).toHaveBeenCalledTimes(2)
  })

  it('leaves a start failure a start failure when the login is still there, and never asks after a prompt fails', async () => {
    const loginLost = vi.fn()
    const loginGoneAfter = vi.fn(async (): Promise<string | null> => null)
    const gone = world({ launcher: 'antigravity', remembered: 'ses_old', launcherExtra: { authError, loginGoneAfter }, deps: { loginLost }, script: {
      ...SAYS_HELLO,
      loadSession: { error: { code: -32603, message: 'Internal error' } }
    } })
    const carried = await gone.run()
    // The load failed for another reason: a fresh session, as before.
    expect(carried.error).toBeUndefined()
    expect(gone.fake.received('session/new')).toHaveLength(1)
    expect(loginGoneAfter).toHaveBeenCalledTimes(1)

    const failing = world({ launcher: 'antigravity', launcherExtra: { authError, loginGoneAfter }, deps: { loginLost }, script: {
      newSession: { error: { code: -32603, message: 'Internal error' } }
    } })
    const failed = await failing.run()
    expect(failed.error?.message).not.toBe(SIGNED_OUT)
    expect(failed.error?.message).toContain('Internal error')

    loginGoneAfter.mockClear()
    const throwing = vi.fn(async () => SIGNED_OUT)
    const prompted = world({ launcher: 'antigravity', launcherExtra: { authError, loginGoneAfter: throwing }, deps: { loginLost }, script: {
      prompt: { error: { code: -32603, message: 'Internal error' } }
    } })
    const afterPrompt = await prompted.run()
    expect(afterPrompt.error?.message).not.toBe(SIGNED_OUT)
    expect(throwing).not.toHaveBeenCalled()
    expect(loginLost).not.toHaveBeenCalled()
  })

  it('reports a refused session/new too, and nothing for a failure that is not the login', async () => {
    const refused = vi.fn()
    await world({ launcher: 'antigravity', launcherExtra: { authError }, deps: { loginLost: refused }, script: {
      newSession: { error: { code: -32000, message: 'Authentication required' } }
    } }).run()
    expect(refused).toHaveBeenCalledTimes(1)
    const other = vi.fn()
    await world({ launcher: 'antigravity', launcherExtra: { authError }, deps: { loginLost: other }, script: {
      prompt: { error: { code: -32603, message: 'Internal error' } }
    } }).run()
    expect(other).not.toHaveBeenCalled()
  })

  describe('saves a session that carries the instructions only once its first prompt is taken', () => {
    // Mutation: save the session right after `session/new` (as every other
    // engine does) and the next turn loads a session that never received the
    // instructions, and never sends them again.
    const PREAMBLE = 'Standing instructions.'
    const firstPromptOfEachSession = (w: World): unknown[] => w.fake.received('session/prompt').map((r) => r.params?.prompt)
    const withPreamble = [{ type: 'text', text: PREAMBLE }, { type: 'text', text: 'hello' }]

    it('after a Stop before the prompt', async () => {
      const w = world({ launcher: 'antigravity', preamble: PREAMBLE, setup: { modeId: 'default' }, script: {
        ...SAYS_HELLO, setMode: { sequence: [{ delayMs: 400 }, {}] }
      } })
      const controller = new AbortController()
      const stopped = w.run({ signal: controller.signal })
      await waitFor(() => w.fake.received('session/set_mode').length === 1, 'the setup')
      controller.abort()
      const result = await stopped
      expect(result.error).toBeUndefined()
      expect(result.contextId).toBeUndefined()
      expect(w.saved).toEqual([])
      expect((await w.run()).error).toBeUndefined()
      expect(w.fake.received('session/load')).toHaveLength(0)
      expect(w.fake.received('session/new')).toHaveLength(2)
      expect(firstPromptOfEachSession(w)).toEqual([withPreamble])
      expect(w.saved).toHaveLength(1)
    })

    it('after a setup failure', async () => {
      const w = world({ launcher: 'antigravity', preamble: PREAMBLE, setup: { modeId: 'default' }, script: {
        ...SAYS_HELLO, setMode: { sequence: [{ error: { code: -32603, message: 'no such mode' } }, {}] }
      } })
      expect((await w.run()).error?.message).toBe('This agent could not be set up for the turn.')
      expect(w.saved).toEqual([])
      expect((await w.run()).error).toBeUndefined()
      expect(w.fake.received('session/load')).toHaveLength(0)
      expect(firstPromptOfEachSession(w)).toEqual([withPreamble])
    })

    it('after a prompt refused as logged out', async () => {
      const w = world({ launcher: 'antigravity', preamble: PREAMBLE, launcherExtra: { authError }, script: {
        prompt: { sequence: [{ error: { code: -32000, message: 'Logged out. Sign in again.', data: { reason: 'logged_out' } } }, SAYS_HELLO.prompt!] }
      } })
      expect((await w.run()).error?.message).toBe(SIGNED_OUT)
      expect(w.saved).toEqual([])
      expect((await w.run()).error).toBeUndefined()
      expect(w.fake.received('session/load')).toHaveLength(0)
      expect(firstPromptOfEachSession(w)).toEqual([withPreamble, withPreamble])
    })

    it('as soon as the agent starts on the prompt, before it answers', async () => {
      // Mutation: save only on the prompt's answer and a turn the app is quit
      // under, minutes into its tool calls, is not resumable.
      const w = world({ launcher: 'antigravity', preamble: PREAMBLE, script: {
        prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.' } } }, { kind: 'delay', ms: 600 }] }
      } })
      let ended = false
      const running = w.run()
      void running.then(() => { ended = true })
      await waitFor(() => w.saved.length === 1, 'the session to be saved mid-turn')
      expect(ended).toBe(false)
      expect((await running).contextId).toBe(w.saved[0])
    })
  })

  it('names Antigravity when its session cannot be created for another reason', async () => {
    const w = world({ launcher: 'antigravity', launcherExtra: { authError }, script: {
      newSession: { error: { code: -32603, message: 'Internal error' } }
    } })
    const result = await w.run()
    expect(result.error?.message).toMatch(/^Antigravity could not be started for this agent: /)
  })

  it('refuses a prompt the launcher must never send, before anything is spawned', async () => {
    const w = world({ launcher: 'antigravity', script: SAYS_HELLO,
      launcherExtra: { refusePrompt: (text) => (text.trim() === 'hello' ? 'Not sent.' : null) } })
    const result = await w.run()
    expect(result.error?.message).toBe('Not sent.')
    expect(w.fake.received('initialize')).toHaveLength(0)
  })

  const ASKS_QUESTION: FakeAcpScript = {
    prompt: {
      emit: [
        { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'interaction_16c0825e', title: 'Do you prefer red or blue?', status: 'pending', rawInput: {} } },
        {
          kind: 'permission',
          toolCall: { toolCallId: 'interaction_16c0825e', status: 'pending', title: 'Do you prefer red or blue?', rawInput: {} },
          options: [
            { optionId: '1', name: 'Red', kind: 'allow_once' },
            { optionId: '2', name: 'Blue', kind: 'allow_once' }
          ]
        }
      ]
    }
  }

  it('asks its ask_question permission as a question and answers with the chosen option id', async () => {
    // Mutation: route it as a permission and the user sees Allow/Deny, and
    // "Allow" selects the first answer whatever they meant.
    const w = world({ launcher: 'antigravity', script: ASKS_QUESTION })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toEqual({
      kind: 'question',
      questions: [{ question: 'Do you prefer red or blue?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] }]
    })
    pendingRequests.resolve(asked.requestId, { kind: 'question', answers: [['Blue']] })
    const result = await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: '2' } })
    expect(result.parts.map((part) => part.text)).toContain('Answered: Blue.')
  })

  it('answers an unanswered question as cancelled, selecting nothing for the user', async () => {
    const w = world({ launcher: 'antigravity', script: ASKS_QUESTION })
    const running = w.run()
    const asked = await askedFor(w)
    pendingRequests.resolve(asked.requestId, { kind: 'rejected' })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('asks an ordinary tool permission as a permission, scoped to Antigravity', async () => {
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{
      kind: 'permission',
      toolCall: { toolCallId: 'abc123', kind: 'execute', status: 'pending', title: 'echo hi', rawInput: { CommandLine: 'echo hi', Cwd: '/tmp/agent', WaitMsBeforeAsync: 500 } },
      options: [
        { optionId: 'allow_always', name: 'Allow Always (risky)', kind: 'allow_always' },
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
      ]
    }] } } })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toMatchObject({ kind: 'permission', action: 'antigravity:execute' })
    pendingRequests.resolve(asked.requestId, { kind: 'permission', reply: 'always', remembered: true })
    await running
    // The desktop's *Always allow* is a plain allow to the engine.
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })
})

describe('Codex’s plan review in a guided first build', () => {
  // codex-acp asks "Implement this plan?" when a Plan-mode turn ends with a
  // plan; approving switches the session to Default and builds in the guided
  // chat. Mutation: drop the guided check and the review parks for a click.
  const REVIEW: FakeAcpScript = { prompt: { emit: [{ kind: 'permission',
    options: [
      { optionId: 'implement_plan', name: 'Yes, implement this plan', kind: 'allow_once' },
      { optionId: 'revise_plan', name: 'No, stay in Plan mode', kind: 'reject_once' }
    ],
    toolCall: { toolCallId: 'plan-review', kind: 'switch_mode', status: 'pending', title: 'Implement this plan?' } }] } }

  it('declines it unseen in a guided turn', async () => {
    const w = world({ launcher: 'codex', script: REVIEW })
    const result = await w.run({ guidedBuild: true })
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'revise_plan' } })
  })

  it('still asks outside a guided chat (a person’s own /plan)', async () => {
    const w = world({ launcher: 'codex', script: REVIEW })
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toMatchObject({ kind: 'permission' })
    pendingRequests.resolve(asked.requestId, { kind: 'permission', reply: 'reject' })
    await running
  })
})

describe('an Antigravity folder agent’s asks under its folder policy', () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'agy-policy-')))
    mkdirSync(join(folder, 'notes'))
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
  ]
  /** The real 1.3.0 shapes: an edit names absolute locations, a command its line and cwd. */
  const editAsk = (path: string): FakeAcpScript => ({ prompt: { emit: [{ kind: 'permission', options: OPTIONS,
    toolCall: { toolCallId: 'e1', kind: 'edit', status: 'pending', title: 'create_file', locations: [{ path }] } }] } })
  const commandAsk = (CommandLine: string): FakeAcpScript => ({ prompt: { emit: [{ kind: 'permission', options: OPTIONS,
    toolCall: { toolCallId: 'c1', kind: 'execute', status: 'pending', title: CommandLine, rawInput: { CommandLine, Cwd: folder, WaitMsBeforeAsync: 500 } } }] } })
  const parks = async (w: World): Promise<void> => {
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toMatchObject({ kind: 'permission' })
    pendingRequests.resolve(asked.requestId, { kind: 'permission', reply: 'reject' })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  }

  it('allows an in-folder edit silently: no block, no grant, nothing in the transcript', async () => {
    // Mutation: drop the policy check in `answerPermission` and this edit parks.
    const w = world({ launcher: 'antigravity', script: editAsk(join(folder, 'notes', 'probe.txt')), autoApprove: { folder, scriptRoots: [] } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.grants).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(JSON.stringify(result.parts)).not.toContain('probe.txt')
  })

  it('still parks a command the policy does not cover', async () => {
    await parks(world({ launcher: 'antigravity', script: commandAsk('rm notes/a.txt'), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks an in-folder edit when the plan carries no policy (a chat runtime, Automatic, a build session)', async () => {
    await parks(world({ launcher: 'antigravity', script: editAsk(join(folder, 'notes', 'probe.txt')) }))
  })

  it('settles no edit for Codex, whose sandbox already writes in the folder', async () => {
    await parks(world({ launcher: 'codex', script: editAsk(join(folder, 'notes', 'probe.txt')), autoApprove: { folder, scriptRoots: [] } }))
  })
})

describe('a Codex folder agent’s escalated commands under its folder policy', () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'codex-policy-')))
    mkdirSync(join(folder, 'scripts'))
    writeFileSync(join(folder, 'scripts', 'legal_helpdesk.py'), 'print(1)\n')
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const OPTIONS = [
    { optionId: 'accept', name: 'Yes, proceed', kind: 'allow_once' },
    { optionId: 'acceptForSession', name: 'Yes, and don\'t ask again for this command in this session', kind: 'allow_always' },
    { optionId: 'decline', name: 'No, continue without running it', kind: 'reject_once' }
  ]
  const SCREENSHOT = 'uv --cache-dir app-data/cache/uv run scripts/legal_helpdesk.py > app-data/cache/legal-helpdesk-live-summary.json'
  /** codex-acp's `CommandReporter.permission`: the shell prefix stripped, the cwd, and `url` / `additionalPermissions` when asked. */
  const commandAsk = (rawInput: Record<string, unknown>, title = 'Run command'): FakeAcpScript => ({ prompt: { emit: [{ kind: 'permission', options: OPTIONS,
    toolCall: { toolCallId: 'c1', kind: 'execute', status: 'pending', title, rawInput, locations: [] } }] } })
  const parks = async (w: World): Promise<void> => {
    const running = w.run()
    const asked = await askedFor(w)
    expect(asked.request).toMatchObject({ kind: 'permission' })
    pendingRequests.resolve(asked.requestId, { kind: 'permission', reply: 'reject' })
    await running
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'decline' } })
  }

  it('allows the agent\'s own script once, silently: no block, no grant', async () => {
    // Mutation: drop the Codex branch in `answerPermission` and this ask parks.
    const w = world({ launcher: 'codex', script: commandAsk({ command: SCREENSHOT, cwd: folder }), autoApprove: { folder, scriptRoots: [] } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.grants).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'accept' } })
  })

  it('still parks a command run outside the folder', async () => {
    await parks(world({ launcher: 'codex', script: commandAsk({ command: SCREENSHOT, cwd: tmpdir() }), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks an ask for extra permissions', async () => {
    await parks(world({ launcher: 'codex', script: commandAsk({ command: SCREENSHOT, cwd: folder, additionalPermissions: { network: { enabled: true } } }), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks an ask naming a url', async () => {
    await parks(world({ launcher: 'codex', script: commandAsk({ command: SCREENSHOT, cwd: folder, url: 'https://api.example.com' }), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks a network ask', async () => {
    await parks(world({ launcher: 'codex', script: commandAsk({ command: SCREENSHOT, cwd: folder }, 'socks5 network access to api.example.com'), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks when the plan carries no policy (Automatic, a chat runtime, a conductor, a build session)', async () => {
    await parks(world({ launcher: 'codex', script: commandAsk({ command: SCREENSHOT, cwd: folder }) }))
  })

  /**
   * codex-acp's ask about a command that already started: the call's opening
   * `tool_call` under the same id, then an ask with no `kind` or `status`.
   */
  const retryAsk = (opening: Record<string, unknown> | null, rawInput: Record<string, unknown> = { command: SCREENSHOT, cwd: folder }, extra: Record<string, unknown> = {}): FakeAcpScript => ({ prompt: { emit: [
    ...(opening ? [{ kind: 'update' as const, update: { sessionUpdate: 'tool_call' as const, toolCallId: 'c1', title: SCREENSHOT, status: 'in_progress' as const, ...opening } }] : []),
    { kind: 'permission', options: OPTIONS, toolCall: { toolCallId: 'c1', title: SCREENSHOT, rawInput, locations: [], ...extra } }
  ] } })

  it('allows the retry of a command whose call was opened as execute', async () => {
    // Mutation: stop passing `openingKind` to the rule and this ask parks.
    const w = world({ launcher: 'codex', script: retryAsk({ kind: 'execute' }), autoApprove: { folder, scriptRoots: [] } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(w.events.filter((event) => event.type === 'needs_input')).toEqual([])
    expect(w.grants).toEqual([])
    expect(w.fake.answers('session/request_permission')[0].result).toEqual({ outcome: { outcome: 'selected', optionId: 'accept' } })
  })

  it('judges the retry ask\'s own command, not the one the call opened with', async () => {
    await parks(world({ launcher: 'codex', script: retryAsk({ kind: 'execute', rawInput: { command: SCREENSHOT, cwd: folder } }, { command: 'rm -rf scripts', cwd: folder }), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks a kind-less ask for a call opened as an edit', async () => {
    await parks(world({ launcher: 'codex', script: retryAsk({ kind: 'edit' }), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks a kind-less ask for an unknown call', async () => {
    await parks(world({ launcher: 'codex', script: retryAsk(null), autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks a kind-less ask for a call first seen as an update', async () => {
    const script: FakeAcpScript = { prompt: { emit: [
      { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', kind: 'execute', status: 'in_progress' } },
      { kind: 'permission', options: OPTIONS, toolCall: { toolCallId: 'c1', title: SCREENSHOT, rawInput: { command: SCREENSHOT, cwd: folder }, locations: [] } }
    ] } }
    await parks(world({ launcher: 'codex', script, autoApprove: { folder, scriptRoots: [] } }))
  })

  it('still parks the network retry of a started command', async () => {
    const network = retryAsk({ kind: 'execute' }, { command: SCREENSHOT, cwd: folder, url: 'https://api.example.com' },
      { title: 'https network access to api.example.com', content: [{ type: 'content', content: { type: 'text', text: 'https access to api.example.com' } }] })
    await parks(world({ launcher: 'codex', script: network, autoApprove: { folder, scriptRoots: [] } }))
  })

  it('reads the Codex rule only for Codex', async () => {
    await parks(world({ launcher: 'claude', script: commandAsk({ command: SCREENSHOT, cwd: folder }), autoApprove: { folder, scriptRoots: [] } }))
  })
})

describe('an Antigravity turn that ends on its exhausted-quota notice', () => {
  // The recorded wire (1.4.5, 2026-11-06): one `agent_message_chunk` with the
  // notice, then `end_turn` with no error, no `_meta` and no usage.
  const NOTICE = 'Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 3 days, 20 hours.'
  const ERROR = 'Usage Limit Reached. You have reached your current quota for this period. Your limit will reset in 3 days, 20 hours.'
  const chunk = (text: string, messageId?: string): FakeAcpStep => ({
    kind: 'update', update: { sessionUpdate: 'agent_message_chunk', ...(messageId ? { messageId } : {}), content: { type: 'text', text } }
  })
  const quota = { turnEndError: antigravityQuotaNotice }

  it('fails the turn with the notice as its error, and keeps no answer text', async () => {
    // Mutation: drop the driver's `engineTurnEndError` and the notice is the answer, with no error.
    const w = world({ launcher: 'antigravity', launcherExtra: quota, script: { prompt: { emit: [chunk(NOTICE)], response: { stopReason: 'end_turn' } } } })
    const result = await w.run({ handbackEligible: true })
    expect(result.error?.message).toBe(ERROR)
    expect(result.error?.code).toBeUndefined()
    expect(result.stopReason).toBeUndefined()
    expect(result.handback).toBeUndefined()
    expect(result.text).toBe('')
    expect(result.parts).toEqual([])
  })

  it('keeps the text and tool call the turn streamed before the quota ran out', async () => {
    const w = world({ launcher: 'antigravity', launcherExtra: quota, script: { prompt: { emit: [
      chunk('Let me look.', 'm1'),
      { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run_command', kind: 'execute', status: 'pending', rawInput: { CommandLine: 'ls' } } },
      { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { formatted_output: 'a.txt' } } },
      chunk('Found a.txt.', 'm2'),
      chunk(NOTICE)
    ], response: { stopReason: 'end_turn' } } } })
    const result = await w.run()
    expect(result.error?.message).toBe(ERROR)
    expect(result.parts.some((part) => part.kind === 'tool' && part.toolId === 't1')).toBe(true)
    expect(textOf(result)).toBe('Let me look.Found a.txt.')
    expect(result.text).toBe('Let me look.Found a.txt.')
    expect(JSON.stringify(result.parts)).not.toContain('Usage Limit Reached')
  })

  it('keeps an ordinary reply that only mentions the notice', async () => {
    const reply = `The server said:\n\n${NOTICE}\n\nThat was yesterday; it has reset since.`
    const w = world({ launcher: 'antigravity', launcherExtra: quota, script: { prompt: { emit: [chunk(reply)] } } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.text).toBe(reply)
  })

  it('leaves another engine’s turn with the same text alone', async () => {
    const w = world({ launcher: 'opencode', script: { prompt: { emit: [chunk(NOTICE)] } } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.text).toBe(NOTICE)
  })

  it('does not turn a Stop into the quota error', async () => {
    const controller = new AbortController()
    const w = world({ launcher: 'antigravity', launcherExtra: quota, script: { prompt: { emit: [chunk(NOTICE), { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } } } })
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.events.some((event) => event.type === 'delta'), 'the notice to stream')
    controller.abort()
    const result = await running
    expect(result.error).toBeUndefined()
    expect(result.stopReason).toBe('canceled')
  })

  it('fails a turn the agent started on its own the same way', async () => {
    // Mutation: drop `engineTurnEndError` from `runFollowUp` and this one ends with no error.
    const w = followUpWorld({ launcher: 'antigravity', launcherExtra: quota, deps: { followUpQuietMs: 200 },
      script: thenOnItsOwn([say('Checking again.', 'm1'), say(NOTICE)]) })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const result = await request.run(followUpIo().io)
    expect(result.error?.message).toBe(ERROR)
    expect(result.error?.code).toBeUndefined()
    expect(textOf(result)).toBe('Checking again.')
  })
})

describe('a prompted turn whose engine sends nothing at all', () => {
  // Antigravity with its provider unreachable sends no update and never
  // answers the prompt; the user watched a bare spinner. One notice, never a
  // stop. Real timers over the fake process, as the stall tests: the silence
  // is shortened to 300 ms (and the text says so).
  const SILENT = { silentTurnNoticeMs: 300, turnCeilingMs: 60_000 }
  const NOTE = silentTurnNotice('Antigravity', 300)
  const reply = (text: string): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  })
  /** The notice deltas the turn posted live. */
  const noted = (w: World, text = NOTE): number =>
    w.events.filter((event) => event.type === 'delta' && event.kind === 'notice' && event.text === text).length
  const inNotices = (notices: unknown, text = NOTE): number =>
    (notices as unknown[]).filter((notice) => JSON.stringify(notice).includes(text)).length

  it('notes once after the silence, does not stop the turn, and a later reply still lands', async () => {
    // Mutation: drop `silentWatch.start()` → no notice.
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{ kind: 'delay', ms: 900 }, reply('Finally here.')] } }, deps: SILENT })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.taskState).not.toBe('canceled')
    expect(result.text).toContain('Finally here.')
    expect(noted(w)).toBe(1)
    expect(inNotices(result.notices)).toBe(1)
    // Mutation: drop `{ tone: 'warning' }` from the silent note → info, live and saved.
    expect(w.events.find((event) => event.type === 'delta' && event.kind === 'notice' && event.text === NOTE)).toMatchObject({ tone: 'warning' })
    expect(result.notices.find((notice) => notice.text === NOTE)).toMatchObject({ tone: 'warning' })
    expect(w.fake.received('session/cancel')).toHaveLength(0)
    expect(w.fake.received('session/prompt')).toHaveLength(1)
  })

  it('names the turn’s engine', async () => {
    const w = world({ launcher: 'codex', script: { prompt: { emit: [{ kind: 'delay', ms: 600 }] } }, deps: SILENT })
    await w.run()
    expect(noted(w, silentTurnNotice('Codex', 300))).toBe(1)
  })

  it.each([
    ['a thought', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Hmm.' } }],
    ['a usage update', { sessionUpdate: 'usage_update', used: 10, size: 100 }],
    ['a plan', { sessionUpdate: 'plan', entries: [] }]
  ])('never notes once %s was heard, however long the silence after', async (_name, update) => {
    // Mutation: drop `silentWatch.heard()` from `onUpdate` → the notice comes.
    const w = world({
      launcher: 'antigravity',
      script: { prompt: { emit: [{ kind: 'update', update }, { kind: 'delay', ms: 900 }, reply('Done.')] } },
      deps: SILENT
    })
    const result = await w.run()
    expect(result.text).toContain('Done.')
    expect(noted(w)).toBe(0)
    expect(inNotices(result.notices)).toBe(0)
  })

  it('takes an extension notification naming the session as heard', async () => {
    // Mutation: drop `silentWatch.heard()` from `onExtNotification` → the notice comes.
    const w = world({
      launcher: 'antigravity',
      script: { prompt: { emit: [{ kind: 'notify', method: '_probe/status', params: { sessionId: 'ses_fake' } }, { kind: 'delay', ms: 900 }, reply('Done.')] } },
      deps: SILENT
    })
    const result = await w.run()
    expect(result.text).toContain('Done.')
    expect(noted(w)).toBe(0)
  })

  it('takes a parked ask as heard', async () => {
    // Mutation: drop `silentWatch.heard()` from `onPermission` → the notice comes while the ask waits.
    const w = world({
      launcher: 'antigravity',
      script: { prompt: { emit: [{ kind: 'permission', toolCall: { toolCallId: 'call_p', kind: 'edit', status: 'pending' } }, reply('Written.')] } },
      deps: SILENT
    })
    const running = w.run()
    const asked = await askedFor(w)
    await settle(700)
    w.driver.respond(
      { requestId: asked.requestId, chatId: CHAT_ID, agentId: AGENT_ID, kind: 'permission' },
      { kind: 'permission', reply: 'once' }
    )
    const result = await running
    expect(result.text).toContain('Written.')
    expect(noted(w)).toBe(0)
  })

  it('says nothing for a turn that ends silently before the notice, then or later', async () => {
    // Mutation: drop the stops on the prompt's end and in the turn's `finally` → the notice posts after the turn.
    const w = world({ launcher: 'antigravity', script: { prompt: {} }, deps: SILENT })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    await settle(600)
    expect(noted(w)).toBe(0)
  })

  it('says nothing after the user’s Stop, while the agent takes its time to stop', async () => {
    // Mutation: drop the stop in `askAgentToStop` (and the onSilent guard) → the notice posts inside the cancel's grace.
    const controller = new AbortController()
    const w = world({
      launcher: 'antigravity',
      script: { prompt: { emit: [{ kind: 'awaitCancel' }, { kind: 'delay', ms: 700 }], response: { stopReason: 'cancelled' } } },
      deps: { ...SILENT, cancelGraceMs: 2_000 }
    })
    const running = w.run({ signal: controller.signal })
    await waitFor(() => w.fake.received('session/prompt').length > 0 || undefined, 'the prompt')
    controller.abort()
    const result = await running
    expect(result.taskState).toBe('canceled')
    await settle(600)
    expect(noted(w)).toBe(0)
  })

  it('does not watch the stall retry’s prompt', async () => {
    const bare: FakeAcpStep = { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'call_w', title: 'write', kind: 'edit', status: 'pending', rawInput: {} } }
    const w = world({
      script: { prompt: { sequence: [{ emit: [bare, { kind: 'awaitCancel' }], response: { stopReason: 'cancelled' } }, { emit: [{ kind: 'delay', ms: 900 }, reply('Report written.')] }] } },
      deps: { ...SILENT, toolStallMs: 300 }
    })
    const result = await w.run()
    expect(result.text).toContain('Report written.')
    expect(w.fake.received('session/prompt')).toHaveLength(2)
    expect(noted(w, silentTurnNotice('OpenCode', 300))).toBe(0)
  })

  it('does not watch a turn the agent starts on its own', async () => {
    const w = followUpWorld({
      script: thenOnItsOwn([say('Background.', 'background'), { kind: 'delay', ms: 900 }, say(' More.', 'background')]),
      deps: { ...SILENT, followUpQuietMs: 1_500 }
    })
    await w.run({ runScope: RUN_SCOPE })
    const request = await waitFor(() => w.requests[0], 'the follow-up request')
    const f = followUpIo()
    const result = await request.run(f.io)
    // The silence fell inside the follow-up.
    expect(textOf(result)).toContain('Background. More.')
    expect(f.events.filter((event) => event.type === 'delta' && event.kind === 'notice')).toHaveLength(0)
  }, 10_000)
})

describe('a silent host Antigravity turn whose server logged a provider error', () => {
  // The pinned server answers a Gemini 503 with nothing on the wire and keeps
  // retrying; the error is only in its own transcript, which the driver polls
  // (here an injected reader, every 100 ms) from the first prompt until anything
  // is heard. The generic 300 ms notice would otherwise come too.
  const SILENT = { silentTurnNoticeMs: 300, turnCeilingMs: 60_000, antigravityServerLogPollMs: 100 }
  const GENERIC = silentTurnNotice('Antigravity', 300)
  const unreachable = (at = Date.now()): AntigravityProviderError => ({ stepIndex: 2, message: 'The model is currently unreachable.', code: 503, at })
  const NOTE = providerErrorNotice(unreachable())
  const reply = (text: string): FakeAcpStep => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  })
  const noted = (w: World, text: string): number =>
    w.events.filter((event) => event.type === 'delta' && event.kind === 'notice' && event.text === text).length
  /** A reader over a list the test changes, applying `since` as the real one does. */
  const readerOf = (errors: () => AntigravityProviderError[]) =>
    vi.fn<AntigravityServerLogReader>(async (_home, _sessionId, since) => errors().filter((error) => error.at >= since - 2_000))

  it('notes the provider error once, and not the generic silence after it', async () => {
    // Mutation: drop `providerErrorWatch?.start()` → no provider note, the generic one instead.
    const t0 = Date.now()
    const read = readerOf(() => [unreachable()])
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{ kind: 'delay', ms: 900 }, reply('Finally here.')] } }, deps: { ...SILENT, antigravityServerLog: read } })
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(result.text).toContain('Finally here.')
    expect(NOTE).toBe('Gemini answered an error (503): The model is currently unreachable.')
    expect(noted(w, NOTE)).toBe(1)
    expect(JSON.stringify(result.notices)).toContain(NOTE)
    // Mutation: drop `{ tone: 'warning' }` from the provider-error note → info, live and saved.
    expect(w.events.find((event) => event.type === 'delta' && event.kind === 'notice' && event.text === NOTE)).toMatchObject({ tone: 'warning' })
    expect(result.notices.find((notice) => notice.text === NOTE)).toMatchObject({ tone: 'warning' })
    // Mutation: drop the `providerErrorShown` guard in `onSilent` → the generic notice comes too.
    expect(noted(w, GENERIC)).toBe(0)
    expect(w.fake.received('session/cancel')).toHaveLength(0)
    const [, sessionId, since] = read.mock.calls[0]
    expect(sessionId).toBe(w.fake.received('session/prompt')[0].params?.sessionId)
    expect(since).toBeGreaterThanOrEqual(t0)
  })

  it('notes two distinct errors once each', async () => {
    let errors = [unreachable()]
    const read = readerOf(() => errors)
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{ kind: 'delay', ms: 400 }, { kind: 'delay', ms: 600 }, reply('Done.')] } }, deps: { ...SILENT, antigravityServerLog: read } })
    const running = w.run()
    await waitFor(() => noted(w, NOTE) > 0 || undefined, 'the first provider note')
    const quota: AntigravityProviderError = { stepIndex: 5, message: 'Resource has been exhausted.', code: 429, at: Date.now() }
    errors = [unreachable(), quota]
    await running
    expect(noted(w, NOTE)).toBe(1)
    expect(noted(w, providerErrorNotice(quota))).toBe(1)
    expect(noted(w, GENERIC)).toBe(0)
  })

  it('surfaces nothing once anything was heard', async () => {
    // Mutation: drop `providerErrorWatch?.heard()` → the note comes after the thought.
    const read = readerOf(() => [unreachable()])
    const w = world({
      launcher: 'antigravity',
      script: { prompt: { emit: [{ kind: 'update', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Hmm.' } } }, { kind: 'delay', ms: 700 }, reply('Done.')] } },
      deps: { ...SILENT, antigravityServerLogPollMs: 150, antigravityServerLog: read }
    })
    const result = await w.run()
    expect(result.text).toContain('Done.')
    expect(noted(w, NOTE)).toBe(0)
    expect(read).not.toHaveBeenCalled()
  })

  it('notes a 503 the server retried three times once', async () => {
    // Each retry is a new step with the same error. Mutation: dedupe by step only → three notes.
    const read = readerOf(() => [2, 3, 4].map((stepIndex) => ({ ...unreachable(), stepIndex })))
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{ kind: 'delay', ms: 600 }, reply('Done.')] } }, deps: { ...SILENT, antigravityServerLog: read } })
    await w.run()
    expect(noted(w, NOTE)).toBe(1)
    expect(w.events.filter((event) => event.type === 'delta' && event.kind === 'notice')).toHaveLength(1)
  })

  it('stops polling at the user’s Stop, while the agent takes its time to stop', async () => {
    // Mutation: drop `silentWatch.stop()` from `askAgentToStop` → reads go on inside the cancel's grace.
    const read = readerOf(() => [])
    const controller = new AbortController()
    const w = world({
      launcher: 'antigravity',
      script: { prompt: { emit: [{ kind: 'awaitCancel' }, { kind: 'delay', ms: 700 }], response: { stopReason: 'cancelled' } } },
      deps: { ...SILENT, cancelGraceMs: 2_000, antigravityServerLog: read }
    })
    const running = w.run({ signal: controller.signal })
    await waitFor(() => read.mock.calls.length > 0 || undefined, 'the first read')
    controller.abort()
    const calls = read.mock.calls.length
    const result = await running
    expect(result.taskState).toBe('canceled')
    await settle(200)
    expect(read.mock.calls.length).toBe(calls)
  })

  it('does not show an error logged before this turn’s prompt', async () => {
    const read = readerOf(() => [unreachable(Date.now() - 60_000)])
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{ kind: 'delay', ms: 700 }, reply('Done.')] } }, deps: { ...SILENT, antigravityServerLog: read } })
    await w.run()
    expect(read).toHaveBeenCalled()
    expect(noted(w, NOTE)).toBe(0)
    expect(noted(w, GENERIC)).toBe(1)
  })

  it('stops polling when a turn that stayed silent ends', async () => {
    // Mutation: drop `providerErrorWatch?.stop()` → the reader is still called after the turn.
    const read = readerOf(() => [])
    const w = world({ launcher: 'antigravity', script: { prompt: { emit: [{ kind: 'delay', ms: 250 }] } }, deps: { ...SILENT, antigravityServerLog: read } })
    await w.run()
    const calls = read.mock.calls.length
    expect(calls).toBeGreaterThan(0)
    await settle(400)
    expect(read.mock.calls.length).toBe(calls)
  })

  it('never reads for another engine', async () => {
    const read = readerOf(() => [unreachable()])
    const w = world({ launcher: 'codex', script: { prompt: { emit: [{ kind: 'delay', ms: 600 }] } }, deps: { ...SILENT, antigravityServerLog: read } })
    await w.run()
    expect(read).not.toHaveBeenCalled()
    expect(noted(w, silentTurnNotice('Codex', 300))).toBe(1)
  })

  /**
   * A vault Antigravity turn: the plan names the vault (`spec.vault`), the
   * process is the scripted agent (the vault stripped before the start), and
   * the connection carries `providerErrors` as `vaultAcpConnection.ts` does —
   * here answering what the test says, as vaultd's `engine.providerErrors` would.
   */
  function vaultAntigravityWorld(providerErrors: (sessionId: string, since: number) => Promise<unknown>, emit: FakeAcpStep[]) {
    let self: World | undefined
    const asked: { sessionId: string; since: number }[] = []
    const w = world({
      launcher: 'antigravity',
      folder: { ...FOLDER, runtime: { engine: 'antigravity' }, vault: { vaultId: 'v1', engine: 'antigravity' } },
      spec: { vault: { agentId: 'folder:a', vaultId: 'v1', engine: 'antigravity', extraEnv: {} } },
      script: { prompt: { emit } },
      deps: {
        ...SILENT,
        // A host reader must never be the one asked for a vault turn.
        antigravityServerLog: readerOf(() => [unreachable()]),
        pool: createAcpProcessPool({
          start: async (spec, init, options) => {
            const connection = await startAcpConnection({ ...spec, vault: undefined }, init, options)
            return Object.assign(connection, {
              providerErrors: (sessionId: string, since: number) => { asked.push({ sessionId, since }); return providerErrors(sessionId, since) }
            })
          }
        }),
        vault: {
          launcher: () => self!.deps.launcher('antigravity') ?? null,
          readiness: async () => ({ state: 'ready' }) as never,
          hold: async () => async () => {}
        }
      }
    })
    self = w
    return { w, asked }
  }

  it('asks vaultd for a vault agent’s provider error and notes it once, with no generic notice', async () => {
    // Mutation: drop `vaultAntigravity` from the watch's condition → no provider note, the generic one instead.
    const t0 = Date.now()
    const { w, asked } = vaultAntigravityWorld(async () => ({
      errors: [{ key: '503|the model is currently unreachable.', stepIndex: 2, code: 503, message: 'The model is currently unreachable.', at: Date.now() }]
    }), [{ kind: 'delay', ms: 700 }])
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(noted(w, NOTE)).toBe(1)
    expect(w.events.find((event) => event.type === 'delta' && event.kind === 'notice' && event.text === NOTE)).toMatchObject({ tone: 'warning' })
    expect(noted(w, GENERIC)).toBe(0)
    expect(asked[0].sessionId).toBe(w.fake.received('session/prompt')[0].params?.sessionId)
    expect(asked[0].since).toBeGreaterThanOrEqual(t0)
    expect((w.deps.antigravityServerLog as ReturnType<typeof readerOf>)).not.toHaveBeenCalled()
  })

  it('stops asking a guest that cannot answer, notes nothing of it, and keeps the generic notice', async () => {
    // The connection answers null once vaultd refused the method (an older guest: -32601).
    // Mutation: drop the `errors === null` finish in the watch → it asks at every poll.
    const { w, asked } = vaultAntigravityWorld(async () => null, [{ kind: 'delay', ms: 700 }])
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(asked).toHaveLength(1)
    expect(noted(w, GENERIC)).toBe(1)
    expect(w.events.filter((event) => event.type === 'delta' && event.kind === 'notice')).toHaveLength(1)
    expect(result.notices.map((notice) => notice.text)).toEqual([GENERIC])
  })

  it('ignores a malformed answer, which leaves the generic notice', async () => {
    const { w, asked } = vaultAntigravityWorld(async () => ({ errors: [{ stepIndex: 'two', message: 503 }, 'x'], extra: true }), [{ kind: 'delay', ms: 700 }])
    await w.run()
    expect(asked.length).toBeGreaterThan(0)
    expect(noted(w, GENERIC)).toBe(1)
    expect(w.events.filter((event) => event.type === 'delta' && event.kind === 'notice')).toHaveLength(1)
  })

  it('never asks for a vault agent on another engine', async () => {
    const read = readerOf(() => [unreachable()])
    let self: World | undefined
    const w = world({
      launcher: 'codex',
      folder: { ...FOLDER, runtime: { engine: 'codex' }, vault: { vaultId: 'v1', engine: 'codex' } },
      script: { prompt: { emit: [{ kind: 'delay', ms: 600 }] } },
      deps: {
        ...SILENT,
        antigravityServerLog: read,
        vault: {
          launcher: () => self!.deps.launcher('codex') ?? null,
          readiness: async () => ({ state: 'ready' }) as never,
          hold: async () => async () => {}
        }
      }
    })
    self = w
    const result = await w.run()
    expect(result.error).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    expect(noted(w, silentTurnNotice('Codex', 300))).toBe(1)
  })
})
