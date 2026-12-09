import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliRunOptions, CliRunOutcome } from './cliRunner'
import type { LocalDevState } from '../../shared/localDevState'
import {
  createSyncOverviewService,
  groupSyncOverview,
  type CliSyncSession,
  type OverviewProfile,
  type SyncOverviewDeps
} from './syncOverviewService'

const CLOUD = '/home/ada/CinnaAgents/Cloud'

function session(patch: Partial<CliSyncSession>): CliSyncSession {
  return {
    identifier: 'sync_1', name: 'cinna-abc', kind: 'cinna', agent_id: 'agent-1', agent_name: 'Helper',
    platform_url: 'https://cinna.example.com', workspace_path: `${CLOUD}/cinna.example.com~a/agents/helper`,
    account_root: `${CLOUD}/cinna.example.com~a`, state: 'connected', mode: 'background', last_sync_at: null,
    conflict_count: 0, ...patch
  }
}

const ada: OverviewProfile = { id: 'p-ada', label: 'Ada · cinna.example.com', host: 'cinna.example.com', subject: 'a' }
const bob: OverviewProfile = { id: 'p-bob', label: 'Bob · cinna.example.com', host: 'cinna.example.com', subject: 'b' }

function group(sessions: CliSyncSession[], profiles: OverviewProfile[], activeProfileId: string | null = null) {
  return groupSyncOverview({ available: true, sessions, profiles, activeProfileId, cloudDir: CLOUD, builds: [] })
}

describe('groupSyncOverview', () => {
  it('keeps two accounts on one server apart by their own folders', () => {
    const result = group([
      session({ identifier: 's-a', account_root: `${CLOUD}/cinna.example.com~a` }),
      session({ identifier: 's-b', account_root: `${CLOUD}/cinna.example.com~b` })
    ], [ada, bob])
    expect(result.groups.map((g) => [g.key, g.sessions.map((s) => s.identifier)])).toEqual([['p-ada', ['s-a']], ['p-bob', ['s-b']]])
  })

  it('gives a legacy host folder to the one profile on that host, and to nobody when two share it', () => {
    const legacy = session({ account_root: `${CLOUD}/cinna.example.com` })
    expect(group([legacy], [ada]).groups[0].key).toBe('p-ada')
    expect(group([legacy], [ada, bob]).groups.map((g) => g.label)).toEqual(['Unknown profile'])
  })

  it('keeps a moved-aside .old- workspace with its account', () => {
    const result = group([session({ account_root: `${CLOUD}/cinna.example.com~b.old-20261201` })], [ada, bob])
    expect(result.groups.map((g) => g.key)).toEqual(['p-bob'])
  })

  it('puts other kinds, no root and a foreign root under Unknown profile, with folder and server', () => {
    const result = group([
      session({ identifier: 'o', kind: 'other', agent_id: null, agent_name: null, name: 'my-sync', account_root: null, platform_url: null, workspace_path: null }),
      session({ identifier: 'n', account_root: null }),
      session({ identifier: 'f', account_root: '/elsewhere/cinna.example.com~a' })
    ], [ada])
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]).toMatchObject({ key: 'unknown', profileId: null, label: 'Unknown profile' })
    expect(result.groups[0].sessions.map((s) => [s.label, s.folder, s.server])).toEqual([
      ['my-sync', null, null], ['Helper', 'helper', 'cinna.example.com'], ['Helper', 'helper', 'cinna.example.com']
    ])
  })

  it('does not list paused sessions', () => {
    const result = group([session({ state: 'paused' })], [ada])
    expect(result).toMatchObject({ active: false, connected: false, groups: [] })
  })

  it('orders the signed-in profile first, the others by label, unknown last; builds join their profile', () => {
    const zed: OverviewProfile = { id: 'p-zed', label: 'Zed · other.example', host: 'other.example', subject: 'z' }
    const result = groupSyncOverview({
      available: true,
      sessions: [
        session({ identifier: 'u', account_root: null, state: 'connecting' }),
        session({ identifier: 'b', account_root: `${CLOUD}/cinna.example.com~b`, state: 'error' })
      ],
      profiles: [ada, bob, zed],
      activeProfileId: 'p-zed',
      cloudDir: CLOUD,
      builds: [{ chatId: 'c1', title: 'Build my helper', profileId: 'p-zed' }, { chatId: 'c2', title: null, profileId: 'p-ada' }]
    })
    expect(result.groups.map((g) => [g.key, g.active])).toEqual([['p-zed', true], ['p-ada', false], ['p-bob', false], ['unknown', false]])
    expect(result.groups[0].builds).toEqual([{ chatId: 'c1', title: 'Build my helper' }])
    expect(result.active).toBe(true)
    expect(result.connected).toBe(false)
  })
})

// ── The service against fakes ───────────────────────────────────────────────

const ROOT = '/data/localdev'
const BIN = `${ROOT}/bin/cinna`
const SOCK = '/home/ada/.mutagen/daemon/daemon.sock'

function outcome(patch: Partial<CliRunOutcome>): CliRunOutcome {
  return { exitCode: 0, result: null, stderr: '', stdout: '', timedOut: false, ...patch }
}

let files: Map<string, { mtimeMs: number; size: number }>
let present: Set<string>
let runCli: ReturnType<typeof vi.fn<(opts: CliRunOptions) => Promise<CliRunOutcome>>>
let published: unknown[]
let localDev: LocalDevState
let deps: SyncOverviewDeps

const ok = (sessions: unknown[]): CliRunOutcome => outcome({ result: { result: 'ok', schema: 1, sessions } })

beforeEach(() => {
  files = new Map([[BIN, { mtimeMs: 1, size: 100 }]])
  present = new Set([SOCK, `${ROOT}/mutagen-0.18.1/mutagen`, `${ROOT}/mutagen-0.9.0/mutagen`])
  runCli = vi.fn(async () => ok([session({})]))
  published = []
  localDev = { phase: 'ready', workspacePath: `${CLOUD}/cinna.example.com~a`, cliVersion: '0.9.0', cinnaBinPath: BIN, protocol: 'json' }
  deps = {
    root: () => ROOT,
    statFile: async (path) => files.get(path) ?? null,
    exists: (path) => present.has(path),
    readdir: async () => ['bin', 'mutagen-0.9.0', 'mutagen-0.18.1', 'uv-0.13.12'],
    toolchainEnv: async (pins) => ({ HOME: '/home/ada', PATH: `/data/localdev/bin:/data/localdev/mutagen-${pins.mutagenVersion}:/usr/bin` }),
    runCli,
    profiles: async () => [ada],
    activeProfileId: () => 'p-ada',
    cloudDir: () => CLOUD,
    builds: () => [],
    publish: (next) => published.push(next),
    localDevState: () => localDev,
    openPath: async () => '',
    setInterval: () => () => {}
  }
})

describe('sync overview service', () => {
  it('lists the sessions with the newest managed Mutagen on PATH and autostart off', async () => {
    const service = createSyncOverviewService(deps)
    const overview = await service.get()
    expect(overview).toMatchObject({ available: true, connected: true, active: true })
    expect(overview.groups[0].sessions[0]).toMatchObject({ identifier: 'sync_1', label: 'Helper', agentId: 'agent-1' })
    const call = runCli.mock.calls[0][0]
    expect(call.args).toEqual(['sync', 'sessions', '--json'])
    expect(call.env.PATH).toContain('mutagen-0.18.1')
    expect(call.env.MUTAGEN_DISABLE_AUTOSTART).toBe('1')
    expect(published).toHaveLength(1)
    await service.refresh()
    expect(published).toHaveLength(1)
    service.dispose()
  })

  it('spawns nothing without a managed cinna', async () => {
    files.clear()
    const service = createSyncOverviewService(deps)
    expect(await service.get()).toMatchObject({ available: false, active: false })
    expect(runCli).not.toHaveBeenCalled()
    service.dispose()
  })

  it('spawns nothing without a Mutagen daemon socket', async () => {
    present.delete(SOCK)
    const service = createSyncOverviewService(deps)
    expect(await service.get()).toMatchObject({ available: true, active: false })
    expect(runCli).not.toHaveBeenCalled()
    service.dispose()
  })

  it('treats an old CLI (usage, exit 2) as unavailable and asks again only once the binary changes', async () => {
    runCli.mockResolvedValue(outcome({ exitCode: 2, stderr: 'Usage: cinna sync [OPTIONS] COMMAND' }))
    const service = createSyncOverviewService(deps)
    expect(await service.get()).toMatchObject({ available: false, active: false })
    await service.refresh()
    await service.refresh()
    expect(runCli).toHaveBeenCalledTimes(1)
    files.set(BIN, { mtimeMs: 2, size: 120 })
    runCli.mockResolvedValue(ok([session({})]))
    expect(await service.refresh()).toMatchObject({ available: true, active: true })
    expect(runCli).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('retries a Mutagen the daemon refuses with each other installed version, and remembers the one that answered', async () => {
    const refused = outcome({ exitCode: 1, result: { result: 'error', code: 'mutagen_unavailable', detail: 'daemon version mismatch' } })
    runCli.mockImplementation(async (opts) => (String(opts.env.PATH).includes('mutagen-0.9.0') ? ok([session({})]) : refused))
    const service = createSyncOverviewService(deps)
    expect(await service.get()).toMatchObject({ available: true, active: true })
    expect(runCli.mock.calls.map((call) => String(call[0].env.PATH).match(/mutagen-([\d.]+)/)?.[1])).toEqual(['0.18.1', '0.9.0'])
    runCli.mockClear()
    await service.refresh()
    // The version that answered goes first next time.
    expect(runCli).toHaveBeenCalledTimes(1)
    expect(String(runCli.mock.calls[0][0].env.PATH)).toContain('mutagen-0.9.0')
    service.dispose()
  })

  it('tries only one Mutagen per poll once every installed version was refused', async () => {
    const refused = outcome({ exitCode: 1, result: { result: 'error', code: 'mutagen_unavailable', detail: 'daemon version mismatch' } })
    runCli.mockResolvedValue(refused)
    const service = createSyncOverviewService(deps)
    await service.get()
    expect(runCli).toHaveBeenCalledTimes(2)
    runCli.mockClear()
    await service.refresh()
    expect(runCli).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('does not take a crash without a result line for an old CLI: it is asked again', async () => {
    runCli.mockResolvedValue(outcome({ exitCode: 1, stderr: 'Traceback (most recent call last): ...' }))
    const service = createSyncOverviewService(deps)
    expect(await service.get()).toMatchObject({ active: false })
    runCli.mockResolvedValue(ok([session({})]))
    expect(await service.refresh()).toMatchObject({ available: true, active: true })
    expect(runCli).toHaveBeenCalledTimes(2)
    service.dispose()
  })

  it('joins a refresh to the read already running', async () => {
    let release: (value: CliRunOutcome) => void = () => {}
    runCli.mockImplementation(() => new Promise((resolve) => { release = resolve }))
    const service = createSyncOverviewService(deps)
    const first = service.get()
    const second = service.refresh()
    const third = service.refresh()
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(1))
    release(ok([]))
    await Promise.all([first, second, third])
    expect(runCli).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('answers a refused Stop with the CLI detail, as data', async () => {
    const service = createSyncOverviewService(deps)
    await service.get()
    runCli.mockResolvedValueOnce(outcome({ exitCode: 1, result: { result: 'error', code: 'stop_failed', detail: 'pause failed: daemon busy' } }))
    expect(await service.stop('sync_1')).toEqual({ ok: false, error: 'pause failed: daemon busy' })
    expect(runCli.mock.calls[1][0].args).toEqual(['sync', 'stop', 'sync_1', '--json'])
    service.dispose()
  })

  it('refuses an identifier it did not list, without spawning', async () => {
    const service = createSyncOverviewService(deps)
    await service.get()
    runCli.mockClear()
    expect(await service.stop('other_session')).toMatchObject({ ok: false })
    expect(await service.stop('--help')).toMatchObject({ ok: false })
    expect(runCli).not.toHaveBeenCalled()
    service.dispose()
  })
})

describe('synced agents', () => {
  const agentsOutcome = (sizes: boolean): CliRunOutcome => outcome({
    result: {
      result: 'ok', schema: 1,
      agents: [{ agent_id: 'agent-1', name: 'Helper', workspace_path: `${CLOUD}/cinna.example.com~a/agents/helper`, state: 'paused', detail: null,
        last_sync_at: '2026-12-01T10:00:00Z', held_back: [{ path: 'files/big', size: 300 }], sizes: sizes ? { workspace: 10, reclaimable: 4 } : null }]
    }
  })

  it('reads them in the account workspace and allows actions only on listed agents', async () => {
    runCli.mockResolvedValue(agentsOutcome(false))
    const service = createSyncOverviewService(deps)
    const result = await service.syncedAgents(false)
    expect(result).toEqual({ supported: true, agents: [expect.objectContaining({ agentId: 'agent-1', state: 'paused', heldBack: [{ path: 'files/big', size: 300 }], sizes: null })] })
    expect(runCli.mock.calls[0][0]).toMatchObject({ cwd: localDev.phase === 'ready' ? localDev.workspacePath : '', args: ['account', 'synced-agents', '--json'] })
    runCli.mockClear()
    expect(await service.freeSpace('agent-2')).toMatchObject({ ok: false, code: 'unknown_agent' })
    expect(runCli).not.toHaveBeenCalled()
    service.dispose()
  })

  it('returns a failed read as data, and the same workspace read again is not a profile change', async () => {
    runCli.mockResolvedValueOnce(outcome({ exitCode: 1, result: { result: 'error', code: 'failed', detail: 'No account workspace here.' } }))
    const service = createSyncOverviewService(deps)
    expect(await service.syncedAgents(false)).toEqual({ supported: true, agents: null, error: 'No account workspace here.' })
    runCli.mockImplementationOnce(async () => {
      // The state object is rebuilt with the same values while the CLI runs.
      localDev = { ...localDev } as LocalDevState
      return agentsOutcome(false)
    })
    expect(await service.syncedAgents(false)).toMatchObject({ supported: true, agents: [expect.anything()] })
    runCli.mockImplementationOnce(async () => {
      if (localDev.phase === 'ready') localDev = { ...localDev, workspacePath: `${CLOUD}/cinna.example.com~b` }
      return agentsOutcome(false)
    })
    expect(await service.syncedAgents(false)).toMatchObject({ supported: true, agents: null })
    service.dispose()
  })

  it('says unsupported for an old CLI', async () => {
    runCli.mockResolvedValue(outcome({ exitCode: 2 }))
    const service = createSyncOverviewService(deps)
    expect(await service.syncedAgents(true)).toEqual({ supported: false })
    service.dispose()
  })

  it('returns unsynced changes as data with the files', async () => {
    runCli.mockResolvedValueOnce(agentsOutcome(false))
    const service = createSyncOverviewService(deps)
    await service.syncedAgents(false)
    runCli.mockResolvedValueOnce(outcome({ exitCode: 1, result: { result: 'error', code: 'unsynced_changes', detail: 'Nothing removed.', files: ['a.txt'], file_count: 1 } }))
    expect(await service.removeLocalCopy('agent-1')).toEqual({ ok: false, code: 'unsynced_changes', error: 'Nothing removed.', files: ['a.txt'], fileCount: 1 })
    expect(runCli.mock.calls[1][0].args).toEqual(['agent', 'unsync', 'agent-1', '--delete-files', '--yes', '--json'])
    service.dispose()
  })

  it('opens only a folder inside the account workspace', async () => {
    const openPath = vi.fn(async () => '')
    deps.openPath = openPath
    runCli.mockResolvedValueOnce(agentsOutcome(false))
    const service = createSyncOverviewService(deps)
    await service.syncedAgents(false)
    expect(await service.openFolder('agent-1')).toEqual({ ok: true })
    expect(openPath).toHaveBeenCalledWith(`${CLOUD}/cinna.example.com~a/agents/helper`)
    service.dispose()
  })
})
