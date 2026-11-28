vi.mock('../../host/runtimeHost', async () => {
  const { createDesktopHost } = await import('../../host/desktop/runtimeHost')
  return { runtimeHost: createDesktopHost() }
})
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

vi.mock('electron', () => ({ app: { on: () => undefined } }))
vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../../index', () => ({ getMainWindow: () => null }))

const { classifyEvent, classifyExternalEvent, credentialsAgentDir, externalFallbackDirs, watcherService } =
  await import('./watcherService')
const { turnLock } = await import('./turnLock')

const ROOT = '/w'

afterEach(() => {
  watcherService.stopAll()
  turnLock.releaseAll()
})

/**
 * These assert *which* answer, not merely "not an agent". The three outcomes are
 * three different instructions — do nothing, rescan one agent, rescan the root —
 * and an assertion that cannot tell `ignore` from `root` would pass while every
 * `app-data/` write triggered a full re-index of the root.
 */
describe('classifyEvent — what a watch event means', () => {
  it('attributes a file inside an agent folder to that agent', () => {
    expect(classifyEvent(ROOT, 'alpha/docs/WORKFLOW_PROMPT.md')).toEqual({
      kind: 'agent',
      dir: join(ROOT, 'Local', 'alpha')
    })
    expect(classifyEvent(ROOT, 'alpha/cinna-agent.json')).toEqual({
      kind: 'agent',
      dir: join(ROOT, 'Local', 'alpha')
    })
  })

  it('treats a bare agent folder as a root-level change', () => {
    // The agent set changed — a scaffold, a delete, a rename. Only a whole-root
    // scan can insert or prune, so this must not be attributed to one agent.
    expect(classifyEvent(ROOT, 'alpha')).toEqual({ kind: 'root' })
  })

  it('ignores the agent’s own runtime directory — ignore, not rescan', () => {
    // `app-data/` churns constantly while a turn runs. Downgrading this to a
    // root rescan is the bug: it is the most expensive response there is, on
    // the one directory this service says it does not watch.
    expect(classifyEvent(ROOT, 'alpha/app-data/storage/STATUS.md')).toEqual({ kind: 'ignore' })
    expect(classifyEvent(ROOT, 'alpha/app-data/desktop.json')).toEqual({ kind: 'ignore' })
    expect(classifyEvent(ROOT, 'alpha/app-data')).toEqual({ kind: 'ignore' })
    expect(classifyEvent(ROOT, 'alpha/app-data/cache/anything.json')).toEqual({ kind: 'ignore' })
  })

  it('ignores the top-level artifacts/ an agent builds into, and nothing deeper of that name', () => {
    expect(classifyEvent(ROOT, 'alpha/artifacts/q3/index.html')).toEqual({ kind: 'ignore' })
    expect(classifyEvent(ROOT, 'alpha/artifacts')).toEqual({ kind: 'ignore' })
    expect(classifyEvent(ROOT, 'alpha/docs/artifacts/notes.md')).toEqual({ kind: 'agent', dir: join(ROOT, 'Local', 'alpha') })
  })

  it('ignores dot-entries, including the scaffolder’s staging folder', () => {
    expect(classifyEvent(ROOT, '.alpha.scaffold-1-2/cinna-agent.json')).toEqual({
      kind: 'ignore'
    })
    expect(classifyEvent(ROOT, '.DS_Store')).toEqual({ kind: 'ignore' })
  })

  it('falls back to the root when the platform gives no filename', () => {
    // Costly, but the alternative is missing a change entirely.
    expect(classifyEvent(ROOT, null)).toEqual({ kind: 'root' })
    expect(classifyEvent(ROOT, '')).toEqual({ kind: 'root' })
  })
})

describe('watching a real directory', () => {
  function workshopWithAgent(): { workshop: string; agentDir: string } {
    const workshop = mkdtempSync(join(tmpdir(), 'cinna-watch-'))
    const agentDir = join(workshop, 'Local', 'alpha')
    mkdirSync(join(agentDir, 'docs'), { recursive: true })
    writeFileSync(join(agentDir, 'cinna-agent.json'), '{}\n')
    return { workshop, agentDir }
  }

  function root(workshop: string) {
    return {
      id: 'r1',
      userId: '__default__',
      path: workshop,
      label: 'Agents',
      isDefault: true,
      kind: 'workshop',
      createdAt: new Date()
    }
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return true
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return predicate()
  }

  it('rescans after a file inside an agent changes', async () => {
    const { workshop, agentDir } = workshopWithAgent()
    const rescanAgent = vi.fn()
    const rescanRoot = vi.fn()
    watcherService.configure({
      rescanAgent,
      rescanRoot,
      agentIdForPath: () => 'folder:alpha',
      agentIdsForRoot: () => ['folder:alpha']
    })
    try {
      watcherService.watchRoot(root(workshop))
      expect(watcherService.watchedRootIds()).toEqual(['r1'])

      // The write is repeated rather than made once: a platform watcher takes a
      // moment to arm (macOS goes through FSEvents), and a write that lands in
      // that window is simply not reported. Re-writing until the callback
      // arrives tests that changes *do* reach the scanner, without asserting a
      // timing guarantee `fs.watch` never made.
      let lastWrite = 0
      const fired = await waitFor(() => {
        // Spaced well beyond the debounce window: writing on every poll would
        // reset the timer forever and the flush would never run.
        if (Date.now() - lastWrite > 1_500) {
          writeFileSync(join(agentDir, 'docs', 'WORKFLOW_PROMPT.md'), `changed ${Date.now()}\n`)
          lastWrite = Date.now()
        }
        return rescanAgent.mock.calls.length + rescanRoot.mock.calls.length > 0
      }, 12_000)

      // Either attribution is correct behaviour: a precise per-agent rescan, or
      // the whole-root fallback when the platform gave an unattributable event.
      expect(fired).toBe(true)
    } finally {
      watcherService.stopAll()
      rmSync(workshop, { recursive: true, force: true })
    }
  })

  /**
   * The guarantee: **nothing** rescans while a turn is streaming — not the
   * per-agent branch, and not the whole-root one.
   *
   * Asserting only `rescanAgent` was the hole: the root branch is where an
   * unattributable event lands, and a mid-turn root scan walks and re-indexes
   * every agent in the root, so it is the same hazard at a larger scale. The
   * burst below deliberately produces both kinds of event — files inside the
   * agent, and a new folder appearing in `Local/` — so both branches are live.
   *
   * The other half — that the deferred rescan runs once the lock releases — is
   * `turnLock.whenFree`, unit-tested in `turnLock.test.ts`; asserting it here
   * would depend on how the platform attributes a particular write, which is
   * exactly what `fs.watch` does not promise.
   */
  it('never rescans, by either route, while a turn holds an agent', async () => {
    const { workshop, agentDir } = workshopWithAgent()
    const rescanAgent = vi.fn()
    const rescanRoot = vi.fn()
    watcherService.configure({
      rescanAgent,
      rescanRoot,
      agentIdForPath: () => 'folder:alpha',
      agentIdsForRoot: () => ['folder:alpha']
    })
    const handle = turnLock.acquire('folder:alpha', 'turn')
    try {
      watcherService.watchRoot(root(workshop))

      // A turn writing its own files: several changes, in a burst…
      for (let i = 0; i < 5; i++) {
        writeFileSync(join(agentDir, 'docs', `note-${i}.md`), `pass ${i}\n`)
        writeFileSync(join(agentDir, 'cinna-agent.json'), `{"pass":${i}}\n`)
      }
      // …and a root-level change, which routes down the other branch.
      mkdirSync(join(workshop, 'Local', 'beta'), { recursive: true })

      // Well past the debounce, so any flush that was going to happen has.
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect(rescanAgent).not.toHaveBeenCalled()
      expect(rescanRoot).not.toHaveBeenCalled()
    } finally {
      handle.release()
      watcherService.stopAll()
      rmSync(workshop, { recursive: true, force: true })
    }
  })

  /**
   * The one target that is **not** deferred on the turn lock, and the reason it
   * is not: the turn holding that lock is very often the thing that just wrote
   * `report.md`. Waiting for it would delay exactly the event that says how it
   * is going, and a lock held for a twenty-minute turn would delay it by twenty
   * minutes.
   *
   * Positive assertion over a real watcher, so it is written the way the
   * per-agent one above is: write repeatedly until the platform delivers, and
   * do not assert a timing guarantee `fs.watch` never made.
   */
  it('asks for a task sync when a task file is written, and rescans nothing', async () => {
    const project = mkdtempSync(join(tmpdir(), 'cinna-tasks-watch-'))
    const tasksDir = join(project, '.cinna', 'tasks')
    const onTasks = vi.fn()
    const onHandover = vi.fn()
    const rescanAgent = vi.fn()
    const rescanRoot = vi.fn()
    watcherService.configure({
      rescanAgent,
      rescanRoot,
      agentIdForPath: () => 'folder:external:r3:.',
      agentIdsForRoot: () => ['folder:external:r3:.'],
      onHandover,
      onTasks
    })
    try {
      watcherService.watchRoot({ ...root(project), id: 'r3', kind: 'external' })
      let lastWrite = 0
      const fired = await waitFor(() => {
        if (Date.now() - lastWrite > 1_500) {
          mkdirSync(tasksDir, { recursive: true })
          writeFileSync(join(tasksDir, 'fix-login.md'), `---\ntitle: Fix ${Date.now()}\n---\n`)
          lastWrite = Date.now()
        }
        return onTasks.mock.calls.length > 0
      }, 12_000)

      expect(fired).toBe(true)
      expect(onTasks).toHaveBeenCalledWith(expect.objectContaining({ id: 'r3' }), project)

      // "Rescans nothing" is asserted on a second round. FSEvents sometimes
      // replays the temp folder's own creation as the watcher arms — an event
      // named after the root, which reads as a root-level change and rescans.
      // Events arrive in order and a flush runs every callback synchronously,
      // so that replay has been handled by the time the first `onTasks` lands;
      // from here on, the only events are the task file's.
      onTasks.mockClear()
      onHandover.mockClear()
      rescanAgent.mockClear()
      rescanRoot.mockClear()
      lastWrite = 0
      const again = await waitFor(() => {
        if (Date.now() - lastWrite > 1_500) {
          writeFileSync(join(tasksDir, 'fix-login.md'), `---\ntitle: Fix ${Date.now()}\n---\n`)
          lastWrite = Date.now()
        }
        return onTasks.mock.calls.length > 0
      }, 12_000)
      expect(again).toBe(true)
      expect(onTasks).toHaveBeenCalledWith(expect.objectContaining({ id: 'r3' }), project)
      expect(onHandover).not.toHaveBeenCalled()
      expect(rescanAgent).not.toHaveBeenCalled()
      expect(rescanRoot).not.toHaveBeenCalled()
    } finally {
      watcherService.stopAll()
      rmSync(project, { recursive: true, force: true })
    }
  })

  it('scans handovers while a turn holds the agent, instead of deferring them', async () => {
    const project = mkdtempSync(join(tmpdir(), 'cinna-handover-watch-'))
    const handoverDir = join(project, '.cinna', 'handovers', '20260917-1200-retry')
    const onHandover = vi.fn()
    const rescanAgent = vi.fn()
    const rescanRoot = vi.fn()
    watcherService.configure({
      rescanAgent,
      rescanRoot,
      agentIdForPath: () => 'folder:external:r2:.',
      agentIdsForRoot: () => ['folder:external:r2:.'],
      onHandover
    })
    const handle = turnLock.acquire('folder:external:r2:.', 'turn')
    try {
      watcherService.watchRoot({ ...root(project), id: 'r2', kind: 'external' })
      let lastWrite = 0
      const fired = await waitFor(() => {
        if (Date.now() - lastWrite > 1_500) {
          mkdirSync(handoverDir, { recursive: true })
          writeFileSync(join(handoverDir, 'report.md'), `mid-turn ${Date.now()}\n`)
          lastWrite = Date.now()
        }
        return onHandover.mock.calls.length > 0
      }, 12_000)

      expect(fired).toBe(true)
      expect(onHandover).toHaveBeenCalledWith(expect.objectContaining({ id: 'r2' }), project)
      // And it is still not a change to what the agent *is*.
      expect(rescanAgent).not.toHaveBeenCalled()
      expect(rescanRoot).not.toHaveBeenCalled()
    } finally {
      handle.release()
      watcherService.stopAll()
      rmSync(project, { recursive: true, force: true })
    }
  })

  it('runs the deferred root rescan once the last turn releases', async () => {
    const { workshop } = workshopWithAgent()
    const rescanRoot = vi.fn()
    watcherService.configure({
      rescanAgent: vi.fn(),
      rescanRoot,
      agentIdForPath: () => 'folder:alpha',
      agentIdsForRoot: () => ['folder:alpha']
    })
    const handle = turnLock.acquire('folder:alpha', 'turn')
    try {
      watcherService.watchRoot(root(workshop))
      let lastWrite = 0
      // Drive root-level events until one is delivered and deferred.
      await waitFor(() => {
        if (Date.now() - lastWrite > 1_500) {
          const marker = join(workshop, 'Local', `beta-${Date.now()}`)
          mkdirSync(marker, { recursive: true })
          lastWrite = Date.now()
        }
        return false
      }, 3_000)
      expect(rescanRoot).not.toHaveBeenCalled()

      handle.release()
      expect(await waitFor(() => rescanRoot.mock.calls.length > 0, 5_000)).toBe(true)
    } finally {
      watcherService.stopAll()
      rmSync(workshop, { recursive: true, force: true })
    }
  })

  /**
   * The end-to-end half of C2. `update_status.py` and `desktop.json` are written
   * repeatedly while an agent runs; each one used to schedule a full walk, parse
   * and re-index of every agent in the root.
   *
   * A negative assertion, so a missed platform event cannot make it flake — it
   * can only fail when an event *is* delivered and acted on, which is the bug.
   */
  it('does not rescan anything when only app-data/ changes', async () => {
    const { workshop, agentDir } = workshopWithAgent()
    const rescanAgent = vi.fn()
    const rescanRoot = vi.fn()
    watcherService.configure({
      rescanAgent,
      rescanRoot,
      agentIdForPath: () => 'folder:alpha',
      agentIdsForRoot: () => ['folder:alpha']
    })
    try {
      mkdirSync(join(agentDir, 'app-data', 'storage'), { recursive: true })
      watcherService.watchRoot(root(workshop))

      // macOS FSEvents replays a backlog of changes made just before the watch
      // was armed — the files this test's own setup wrote. Let it drain and
      // reset, so what follows is only about `app-data/`.
      await new Promise((resolve) => setTimeout(resolve, 900))
      rescanAgent.mockClear()
      rescanRoot.mockClear()

      for (let i = 0; i < 5; i++) {
        writeFileSync(join(agentDir, 'app-data', 'storage', 'STATUS.md'), `pass ${i}\n`)
        writeFileSync(join(agentDir, 'app-data', 'desktop.json'), `{"pass":${i}}\n`)
      }

      // Well past the debounce window.
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect(rescanAgent).not.toHaveBeenCalled()
      expect(rescanRoot).not.toHaveBeenCalled()
    } finally {
      watcherService.stopAll()
      rmSync(workshop, { recursive: true, force: true })
    }
  })

  it('stops watching on unwatch, and survives a root that does not exist', () => {
    watcherService.configure({
      rescanAgent: vi.fn(),
      rescanRoot: vi.fn(),
      agentIdForPath: () => null,
      agentIdsForRoot: () => []
    })
    watcherService.watchRoot(root('/nowhere/at/all'))
    expect(watcherService.watchedRootIds()).toEqual(['r1'])
    watcherService.unwatchRoot('r1')
    expect(watcherService.watchedRootIds()).toEqual([])
  })
})

/**
 * The external classifier: the *inverted* filter, where only what can change
 * the agents list is acted on and everything else is dropped.
 *
 * An external root is somebody's ordinary working directory — a `.venv`, a
 * `data/` an agent writes on every run, a `.git` the update check touches — so
 * unlike a workshop, the default here is to ignore.
 */
describe('classifyExternalEvent', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cinna-classify-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function dir(...segments: string[]): string {
    const full = join(root, ...segments)
    mkdirSync(full, { recursive: true })
    return full
  }
  function file(rel: string): void {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, 'x')
  }

  it('acts on the files that say what an agent is', () => {
    // Mutation: drop a name and a `CLAUDE.md` folder's edits never rescan, so
    // its name and readiness stay whatever they were when it was adopted.
    for (const name of ['AGENT.md', 'AGENTS.md', 'CLAUDE.md', 'README.md']) {
      file(`local_agents/alpha/${name}`)
      expect(classifyExternalEvent(root, `local_agents/alpha/${name}`)).toEqual({ kind: 'root' })
    }
  })

  it('acts on those files whatever their case, as a case-insensitive disk reads them', () => {
    // On macOS a `claude.md` is the folder's `CLAUDE.md` to the scan. Mutation:
    // compare names case-sensitively and editing it never rescans, so the agent
    // keeps its old name and readiness until something unrelated does.
    for (const name of ['claude.md', 'Agents.md', 'agent.MD', 'readme.md', 'Cinna-Agent.json']) {
      expect(classifyExternalEvent(root, `local_agents/alpha/${name}`)).toEqual({ kind: 'root' })
    }
  })

  it('acts on the kit markers that decide whether AGENTS.md and CLAUDE.md count', () => {
    // A `cinna-agent.json` or a `.cinna-kit` appearing makes a folder's weak
    // instruction files stop counting, and going makes them count again.
    // Mutation: leave the manifest to the depth rule and the `.cinna-kit` to the
    // dot-entry rule, and a folder the kit just claimed stays listed as a bare
    // agent until something unrelated rescans.
    file('local_agents/alpha/cinna-agent.json')
    expect(classifyExternalEvent(root, 'local_agents/alpha/cinna-agent.json')).toEqual({
      kind: 'root'
    })
    dir('.cinna-kit')
    expect(classifyExternalEvent(root, '.cinna-kit')).toEqual({ kind: 'root' })
    // Gone: a removed marker cannot be stat'd, and still rescans.
    expect(classifyExternalEvent(root, 'local_agents/.cinna-kit')).toEqual({ kind: 'root' })
    // What is written inside it is still a dot-entry.
    file('.cinna-kit/kit.json')
    expect(classifyExternalEvent(root, '.cinna-kit/kit.json')).toEqual({ kind: 'ignore' })
  })

  /**
   * `.cinna/handovers/` is the one dot-directory in a project folder that is
   * ours, and the dot-segment rule above it would drop every path in it. These
   * pin the exemption, and pin how narrow it is: `.cinna/` alone is not enough,
   * because `localDevService` writes an unrelated `.cinna/account.json`.
   */
  it('names the agent folder behind a handover path, at the root and nested', () => {
    expect(classifyExternalEvent(root, '.cinna/handovers/20260917-1200-retry/brief.md')).toEqual({
      kind: 'handover',
      agentDir: root
    })
    expect(
      classifyExternalEvent(root, 'projects/uploader/.cinna/handovers/20260917-1200-retry/report.md')
    ).toEqual({ kind: 'handover', agentDir: join(root, 'projects', 'uploader') })
    // The directory itself appearing is the event macOS delivers for a new
    // handover, and it has to mean the same thing as a file inside it.
    expect(classifyExternalEvent(root, '.cinna/handovers/20260917-1200-retry')).toEqual({
      kind: 'handover',
      agentDir: root
    })
  })

  /**
   * `.cinna/tasks/` is the folder's task queue: the same pair rule as
   * handovers, its own target, because what it asks for is a task sync pass
   * rather than a handover scan.
   */
  it('names the agent folder behind a task file, at the root and nested', () => {
    expect(classifyExternalEvent(root, '.cinna/tasks/fix-login.md')).toEqual({ kind: 'tasks', agentDir: root })
    expect(classifyExternalEvent(root, 'projects/uploader/.cinna/tasks/_board.yaml')).toEqual({
      kind: 'tasks',
      agentDir: join(root, 'projects', 'uploader')
    })
    // The directory appearing, and an atomic write's temp file, mean the same.
    expect(classifyExternalEvent(root, '.cinna/tasks')).toEqual({ kind: 'tasks', agentDir: root })
    expect(classifyExternalEvent(root, '.cinna/tasks/.fix-login.md.1234.tmp')).toEqual({ kind: 'tasks', agentDir: root })
    // `tasks` is only ours under `.cinna`.
    expect(classifyExternalEvent(root, '.other/tasks/a.md')).toEqual({ kind: 'ignore' })
    expect(classifyExternalEvent(root, 'tasks/a.md')).not.toMatchObject({ kind: 'tasks' })
  })

  it('still ignores everything else under a dot-directory', () => {
    expect(classifyExternalEvent(root, '.cinna/account.json')).toEqual({ kind: 'ignore' })
    expect(classifyExternalEvent(root, '.cinna/other/thing.md')).toEqual({ kind: 'ignore' })
    expect(classifyExternalEvent(root, '.git/index')).toEqual({ kind: 'ignore' })
    expect(classifyExternalEvent(root, 'handovers/brief.md')).not.toMatchObject({ kind: 'handover' })
  })

  it('ignores an ordinary file an agent writes, at any depth in reach', () => {
    // The one this exists for. Assuming anything at depth ≤ 2 was a directory
    // made every `notes.md` an agent wrote cost a full walk, a state read per
    // agent, a DB transaction and a renderer refetch that replaced an identical
    // list — invisible, so never attributed to anything.
    file('notes.md')
    file('out/result.json')
    expect(classifyExternalEvent(root, 'notes.md')).toEqual({ kind: 'ignore' })
    expect(classifyExternalEvent(root, 'out/result.json')).toEqual({ kind: 'ignore' })
  })

  it('acts on a directory appearing within the walk’s reach', () => {
    dir('local_agents', 'beta')
    expect(classifyExternalEvent(root, 'local_agents')).toEqual({ kind: 'root' })
    expect(classifyExternalEvent(root, 'local_agents/beta')).toEqual({ kind: 'root' })
  })

  it('acts on a path that has gone, because a removed folder cannot be stat’d', () => {
    // The case the directory branch exists for, and the one that cannot be
    // inspected. Erring towards a rescan is erring towards a scan that is
    // idempotent and non-destructive by design.
    expect(classifyExternalEvent(root, 'local_agents/deleted')).toEqual({ kind: 'root' })
  })

  it('ignores anything deeper than the walk can reach', () => {
    dir('a', 'b', 'c')
    expect(classifyExternalEvent(root, 'a/b/c')).toEqual({ kind: 'ignore' })
  })

  it('ignores every dot-entry on the path', () => {
    // `.git` is the sharp one: the update check runs git in this very folder,
    // so without this every fetch would trigger a rescan of the root it just
    // read.
    file('.git/index')
    dir('.venv', 'lib')
    expect(classifyExternalEvent(root, '.git/index')).toEqual({ kind: 'ignore' })
    expect(classifyExternalEvent(root, '.venv/lib')).toEqual({ kind: 'ignore' })
  })

  it('rescans when the platform names nothing', () => {
    expect(classifyExternalEvent(root, null)).toEqual({ kind: 'root' })
  })
})

/**
 * The non-recursive fallback's watch set for an external root.
 *
 * Pure, so the rule is assertable on macOS, where the recursive watcher
 * attaches and this path never runs — which is exactly why it needs a test:
 * a defect here is invisible until someone runs the app on Linux.
 */
describe('externalFallbackDirs', () => {
  it('watches each agent folder and the folder holding them', () => {
    expect(
      externalFallbackDirs('/root', ['/root/local_agents/alpha', '/root/local_agents/beta']).sort()
    ).toEqual(['/root/local_agents', '/root/local_agents/alpha', '/root/local_agents/beta'])
  })

  it('never watches above the root when the root is itself the agent', () => {
    // The single-adopted-folder shape. The agent's parent is the directory
    // *containing* the registered root — outside the boundary every other part
    // of this feature keeps, and worse, `fs.watch` names files relative to the
    // watched directory while the callback classifies against the root's path,
    // so a sibling project's build would have arrived looking like a path
    // inside the root.
    expect(externalFallbackDirs('/home/projects/support', ['/home/projects/support'])).toEqual([])
  })

  it('drops an agent path that is not inside the root at all', () => {
    expect(externalFallbackDirs('/root', ['/elsewhere/alpha'])).toEqual([])
  })

  it('lists each directory once', () => {
    const dirs = externalFallbackDirs('/root', ['/root/a/one', '/root/a/two', '/root/a/three'])
    expect(new Set(dirs).size).toBe(dirs.length)
  })
})

/** Credentials Lock auto-protection's hook: changes under an agent's `credentials/`, and the start. */
describe('onCredentialsDirChanged', () => {
  it('names the agent folder that holds the first credentials segment, from the watched directory', () => {
    expect(credentialsAgentDir('/w', '/w/Local', 'alpha/credentials/.env')).toBe(join('/w', 'Local', 'alpha'))
    // A per-directory watcher on `credentials/` names the bare file.
    expect(credentialsAgentDir('/w', '/w/Local/alpha/credentials', '.env')).toBe(join('/w', 'Local', 'alpha'))
    expect(credentialsAgentDir('/w', '/w/Local/alpha', 'credentials')).toBe(join('/w', 'Local', 'alpha'))
    // An external root that is itself the agent.
    expect(credentialsAgentDir('/w', '/w', 'credentials/.env')).toBe('/w')
    expect(credentialsAgentDir('/w', '/w/Local', 'alpha/docs/WORKFLOW_PROMPT.md')).toBeNull()
    expect(credentialsAgentDir('/w', '/w/Local', null)).toBeNull()
    expect(credentialsAgentDir('/w', '/w/Local', '../../elsewhere/credentials/.env')).toBeNull()
  })

  it('tells the listener about every agent when a root starts being watched, and about a credentials change', async () => {
    const workshop = mkdtempSync(join(tmpdir(), 'cinna-watch-cred-'))
    const agentDir = join(workshop, 'Local', 'alpha')
    mkdirSync(join(agentDir, 'credentials'), { recursive: true })
    writeFileSync(join(agentDir, 'cinna-agent.json'), '{}\n')
    const seen: string[] = []
    const off = watcherService.onCredentialsDirChanged((id) => seen.push(id))
    watcherService.configure({ rescanAgent: vi.fn(), rescanRoot: vi.fn(), agentIdForPath: (dir) => (dir === agentDir ? 'folder:alpha' : null), agentIdsForRoot: () => ['folder:alpha', 'folder:beta'] })
    try {
      watcherService.watchRoot({ id: 'r1', userId: '__default__', path: workshop, label: 'Agents', isDefault: true, kind: 'workshop', createdAt: new Date() } as never)
      expect(seen).toEqual(['folder:alpha', 'folder:beta'])
      seen.length = 0
      // Repeated, as above: a platform watcher takes a moment to arm.
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline && !seen.includes('folder:alpha')) {
        writeFileSync(join(agentDir, 'credentials', '.env'), `A=${Date.now()}\n`)
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      expect(seen).toContain('folder:alpha')
      expect(seen.every((id) => id === 'folder:alpha')).toBe(true)
    } finally {
      off()
      watcherService.stopAll()
      rmSync(workshop, { recursive: true, force: true })
    }
  }, 20_000)
})
