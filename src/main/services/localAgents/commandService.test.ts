vi.mock('../../host/runtimeHost', async () => {
  const { createDesktopHost } = await import('../../host/desktop/runtimeHost')
  return { runtimeHost: createDesktopHost() }
})
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PINNED_UV_VERSION } from '../../localdev/toolchain'

/**
 * `commandService` against the real bundled kit contract (`resources/`), a
 * real temp folder, and — for most cases — a real subprocess: mocking
 * `spawn` risks pinning the wrong call site (a lesson this project has paid
 * for before, see the handover), and "does `sh -c` actually run and capture
 * output" is exactly the kind of claim a mock cannot prove. `spawn` is only
 * ever forced to throw for the one case a real environment cannot reliably
 * reproduce.
 *
 * `localAgentService` is mocked at the module boundary: what it resolves is
 * already covered by its own tests, and this file only needs to prove
 * `commandService` reacts correctly to what `locate()` returns or throws.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => repoRoot,
    getVersion: () => '0.0.0-test',
    getPath: () => join(workshop, 'userData'),
    on: () => undefined
  }
}))
vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))
// Real login-shell resolution is slow and machine-dependent; a command's
// actual PATH behaviour is exercised through real `spawn` below regardless.
// A test that needs a PATH with no uv (or a fake one) sets `shellEnv.current`.
const shellEnv = vi.hoisted(() => ({ current: null as NodeJS.ProcessEnv | null }))
vi.mock('../../shell/env', () => ({
  getShellEnv: async () => shellEnv.current ?? process.env,
  shellEnvForChild: (env: NodeJS.ProcessEnv) => env
}))

// The shim helper as on a Mac without the developer tools, when a test turns
// it on: its directory first, then the real managed-uv fallback it applies.
// Its own tests cover when it shims; here only that commands go through it.
const shimsOn = vi.hoisted(() => ({ current: false }))
vi.mock('../../shell/developerToolShims', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shell/developerToolShims')>()
  const { withManagedUvFallback } = await import('../../shell/managedUvPath')
  return {
    ...actual,
    withDeveloperToolShims: async (env: Record<string, string | undefined>) => withManagedUvFallback(shimsOn.current
      ? { ...env, PATH: `${join(workshop, 'userData', actual.SHIM_DIR_NAME)}:${env.PATH ?? ''}` }
      : env)
  }
})

// The real toolchain module (the managed uv's layout under userData), except
// that installing the managed uv is the test's: nothing is ever downloaded.
const ensureUv = vi.hoisted(() => ({ current: async (): Promise<unknown> => { throw new Error('test bug: ensureUv not configured') } }))
vi.mock('../../localdev/toolchain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../localdev/toolchain')>()
  return { ...actual, toolchain: { ...actual.toolchain, ensureUv: () => ensureUv.current() } }
})

const locateImpl = vi.hoisted(() => ({
  current: null as null | ((userId: string, agentId: string) => { root: { path: string }; agentDir: string })
}))
vi.mock('./localAgentService', () => ({
  localAgentService: {
    locate: (userId: string, agentId: string) => {
      if (!locateImpl.current) throw new Error('test bug: locateImpl not configured')
      return locateImpl.current(userId, agentId)
    }
  }
}))

const spawnShouldThrow = vi.hoisted(() => ({ current: false }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      if (spawnShouldThrow.current) throw new Error('synthetic spawn failure')
      return actual.spawn(...args)
    }
  }
})

// Same shape as `spawnShouldThrow`: the real contract store, except when a
// test needs `getLayoutView` to fail the way a broken install would.
const layoutShouldThrow = vi.hoisted(() => ({ current: false }))
vi.mock('../../kit/contractStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../kit/contractStore')>()
  return {
    ...actual,
    getLayoutView: (...args: Parameters<typeof actual.getLayoutView>) => {
      if (layoutShouldThrow.current) throw new Error('synthetic contract failure')
      return actual.getLayoutView(...args)
    }
  }
})

const { commandService, resolveCommandRunner, MAX_OUTPUT_BYTES } = await import('./commandService')
const { SHIM_DIR_NAME } = await import('../../shell/developerToolShims')
const { turnLock } = await import('./turnLock')
const { LocalAgentError } = await import('../../errors')
const { clearContractCache } = await import('../../kit/contractStore')

const USER = '__default__'
const AGENT_ID = 'folder:alpha'

let workshop: string
let agentDir: string

function writeCatalog(yaml: string): void {
  writeFileSync(join(agentDir, 'docs', 'CLI_COMMANDS.yaml'), yaml)
}

beforeEach(() => {
  workshop = mkdtempSync(join(tmpdir(), 'cinna-command-'))
  agentDir = join(workshop, 'Local', 'alpha')
  mkdirSync(join(agentDir, 'docs'), { recursive: true })
  locateImpl.current = (_userId, agentId) => {
    if (agentId !== AGENT_ID) {
      throw new LocalAgentError('not_found', 'That agent is no longer in your agents folder.')
    }
    return { root: { path: workshop }, agentDir }
  }
  spawnShouldThrow.current = false
  layoutShouldThrow.current = false
  shellEnv.current = null
  shimsOn.current = false
  turnLock.releaseAll()
})

afterEach(() => {
  turnLock.releaseAll()
  clearContractCache()
  rmSync(workshop, { recursive: true, force: true })
})

describe('resolveCommandRunner — the actual dispatch point `agent_a2a.ipc.ts` calls', () => {
  const fallback = async (): Promise<{ text: string; parts: []; notices: [] }> => ({
    text: 'fallback',
    parts: [],
    notices: []
  })

  it('leaves an agent without a command catalog untouched, even if the text looks like a command', () => {
    // A card's commands are the agent's own business: `/run:check` goes to it
    // as a message, exactly as an A2A agent received it before.
    expect(resolveCommandRunner('card', '/run:check', USER, AGENT_ID, fallback)).toBe(fallback)
    expect(resolveCommandRunner('none', '/run:check', USER, AGENT_ID, fallback)).toBe(fallback)
  })

  it('leaves a catalog agent’s turn untouched when the message is not a bare /run:', () => {
    const result = resolveCommandRunner('catalog', 'run check please', USER, AGENT_ID, fallback)
    expect(result).toBe(fallback)
  })

  it('swaps in a command-backed turn for a catalog agent’s /run:<name> message', async () => {
    writeCatalog('commands:\n  - name: greet\n    description: x\n    command: echo dispatched\n')
    const result = resolveCommandRunner('catalog', '/run:greet', USER, AGENT_ID, fallback)
    expect(result).not.toBe(fallback)
    const turn = await result({ signal: new AbortController().signal, onEvent: () => {} })
    expect(turn.parts[0]?.commandInvocation).toBe('/run:greet')
    expect(turn.parts[0]?.text).toContain('dispatched')
  })

  it('a scheduled /run:<name> waits for a busy agent; an interactive one is refused', async () => {
    writeCatalog('commands:\n  - name: greet\n    description: x\n    command: echo dispatched\n')
    // Not `credentials`: a shared hold waits a credential write out briefly, so
    // that owner would only refuse after the bounded wait, not at once.
    const held = turnLock.acquire(AGENT_ID, 'editor')
    const refused = await resolveCommandRunner('catalog', '/run:greet', USER, AGENT_ID, fallback)({ signal: new AbortController().signal, onEvent: () => {} })
    expect(refused.error?.message).toMatch(/busy/i)
    const queued = resolveCommandRunner('catalog', '/run:greet', USER, AGENT_ID, fallback, true)({ signal: new AbortController().signal, onEvent: () => {} })
    await new Promise((resolve) => setTimeout(resolve, 20))
    held.release()
    const turn = await queued
    expect(turn.parts[0]?.text).toContain('dispatched')
  })
})

describe('matchRunCommand', () => {
  it('extracts the name from a bare /run: message', () => {
    expect(commandService.matchRunCommand('/run:check')).toBe('check')
    expect(commandService.matchRunCommand('  /run:rotate_status  ')).toBe('rotate_status')
  })

  it('does not match a message that merely starts with a reference', () => {
    // "/run:check please" is chat text, not an invocation — the whole
    // trimmed message must equal the reference, matching the exact grammar
    // `validateAgentFolder` checks `status_refresh_command` against.
    expect(commandService.matchRunCommand('/run:check please')).toBeNull()
    expect(commandService.matchRunCommand('please /run:check')).toBeNull()
    expect(commandService.matchRunCommand('hello')).toBeNull()
    expect(commandService.matchRunCommand('')).toBeNull()
  })
})

describe('error paths', () => {
  it('command not found in the catalog: no subprocess runs, the failure names the file', async () => {
    writeCatalog('commands:\n  - name: other\n    description: x\n    command: echo hi\n')
    const result = await commandService.run(USER, AGENT_ID, 'missing')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('No command named "missing" in docs/CLI_COMMANDS.yaml.')
    expect(result.exitCode).toBeNull()
  })

  it('the agent folder is gone: locate()’s failure is reported, not thrown', async () => {
    const result = await commandService.run(USER, 'folder:does-not-exist', 'anything')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('That agent is no longer in your agents folder.')
  })

  it('the kit contract cannot be loaded: reported, not thrown, and no lock is taken', async () => {
    writeCatalog('commands:\n  - name: check\n    description: x\n    command: true\n')
    layoutShouldThrow.current = true
    const result = await commandService.run(USER, AGENT_ID, 'check')
    expect(result.ok).toBe(false)
    expect(result.aborted).toBe(false)
    expect(result.error).toMatch(/catalog could not be read: synthetic contract failure/)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('the localized binary is not on PATH: a real shell 127, captured as output', async () => {
    writeCatalog(
      'commands:\n  - name: ghost\n    description: x\n    command: cinna-test-definitely-not-a-real-binary-xyz\n'
    )
    const result = await commandService.run(USER, AGENT_ID, 'ghost')
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(127)
    expect(result.error).toContain('exited with code 127')
    expect(result.output.toLowerCase()).toContain('not found')
  })

  it('a non-zero exit is reported with the real exit code', async () => {
    writeCatalog('commands:\n  - name: fail\n    description: x\n    command: exit 3\n')
    const result = await commandService.run(USER, AGENT_ID, 'fail')
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(3)
    expect(result.error).toBe('"exit 3" exited with code 3.')
  })

  it('a spawn that throws is reported, not left to crash the caller', async () => {
    writeCatalog('commands:\n  - name: quick\n    description: x\n    command: echo hi\n')
    spawnShouldThrow.current = true
    const result = await commandService.run(USER, AGENT_ID, 'quick')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('"echo hi" could not run: synthetic spawn failure')
    // The lock must not be left held by a path that never got to run anything.
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('a command that runs past its ceiling is stopped, not left to hang the lock forever', async () => {
    writeCatalog('commands:\n  - name: slow\n    description: x\n    command: sleep 5\n')
    const result = await commandService.run(USER, AGENT_ID, 'slow', undefined, 80)
    expect(result.ok).toBe(false)
    // The ceiling actually applied (80ms → "1s"), not the 5-minute default.
    expect(result.error).toMatch(/did not finish within 1s/)
    // A timeout is not a cancel: nothing on the caller's side fired.
    expect(result.aborted).toBe(false)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  }, 10_000)

  it('a running subprocess — and what it already forked — is killed on abort, promptly', async () => {
    // `sleep 2 && touch <marker>` runs as a *grandchild* of the spawned
    // process (the shell IS the direct child under `shell:true`). Killing
    // only the shell leaves `sleep` running orphaned, holding the piped
    // stdio open — this is the exact defect `killTree` exists to close, and
    // the wall-clock assertion below is what actually catches its absence:
    // the marker-never-appears assertion alone passed even with the bug,
    // because the killed shell can never reach `&& touch` regardless of
    // whether `sleep` itself died. See `killTree`'s docstring.
    const marker = join(workshop, 'should-not-exist')
    writeCatalog(
      `commands:\n  - name: slow\n    description: x\n    command: sleep 2 && touch ${JSON.stringify(marker)}\n`
    )
    const controller = new AbortController()
    const pending = commandService.run(USER, AGENT_ID, 'slow', controller.signal)
    // Let the child actually start before aborting — this is the realistic
    // `agent:cancel-message` shape, distinct from the next test.
    await new Promise((r) => setTimeout(r, 50))
    const abortedAt = Date.now()
    controller.abort()
    const result = await pending
    expect(Date.now() - abortedAt).toBeLessThan(1500)
    expect(result.ok).toBe(false)
    // A cancel is reported as one — `streamToAgent` suppresses the error
    // surface on abort, but a direct caller of `run()` needs the flag to tell
    // a cancel from a failure of the command itself.
    expect(result.aborted).toBe(true)
    expect(result.error).toMatch(/was cancelled/)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
    const { existsSync } = await import('node:fs')
    expect(existsSync(marker)).toBe(false)
  })

  it('an abort fired before the subprocess even starts is not lost', async () => {
    // Aborting in the same synchronous tick as the call: the abort signal
    // fires before `execute()` has reached its `addEventListener`, so a
    // listener alone would miss it — see the pre-check in `execute()`.
    writeCatalog('commands:\n  - name: slow\n    description: x\n    command: sleep 2\n')
    const controller = new AbortController()
    const pending = commandService.run(USER, AGENT_ID, 'slow', controller.signal)
    controller.abort()
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.aborted).toBe(true)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })
})

describe('success', () => {
  it('captures real stdout and localises python → uv run when a pyproject.toml is present', async () => {
    writeFileSync(join(agentDir, 'pyproject.toml'), '[project]\nname = "alpha"\n')
    writeCatalog(
      'commands:\n  - name: check\n    description: x\n    command: python -c "print(1)"\n'
    )
    const result = await commandService.run(USER, AGENT_ID, 'check')
    // `uv` is very unlikely to be installed in CI, so this legitimately fails
    // to run — what matters here is that localisation actually happened, not
    // that `uv` exists on this machine. See the separate localCommand assertion.
    expect(result.localCommand).toBe('uv run -c "print(1)"')
  })

  it('runs a real command and returns its output', async () => {
    writeCatalog('commands:\n  - name: greet\n    description: x\n    command: echo hello-from-command\n')
    const result = await commandService.run(USER, AGENT_ID, 'greet')
    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('hello-from-command')
  })

  it('truncates output past the cap rather than growing the row without bound', async () => {
    // A plain hole until now: `truncate()` existed and was never exercised —
    // every other test's output is a few bytes, so a mutation deleting the
    // whole truncation branch would have passed the entire suite.
    const over = MAX_OUTPUT_BYTES + 50_000
    writeCatalog(
      `commands:\n  - name: noisy\n    description: x\n    command: head -c ${over} /dev/zero | tr '\\0' 'a'\n`
    )
    const result = await commandService.run(USER, AGENT_ID, 'noisy')
    expect(result.ok).toBe(true)
    expect(result.output.endsWith('…output truncated…')).toBe(true)
    expect(result.output.startsWith('a'.repeat(100))).toBe(true)
    // Exactly the cap plus the marker — what is kept is bounded, whatever
    // the script printed. (That the bound is enforced as chunks arrive
    // rather than once at the end — the heap, not just the row — is a
    // property of `execute()`'s `append` a black-box run cannot distinguish;
    // it is stated in `MAX_OUTPUT_BYTES`'s docstring and checked by reading.)
    expect(result.output.length).toBe(MAX_OUTPUT_BYTES + '\n…output truncated…'.length)
  }, 10_000)
})

describe('the turn lock', () => {
  it('is held for the length of the subprocess, and released once it ends', async () => {
    writeCatalog('commands:\n  - name: slow\n    description: x\n    command: sleep 0.2\n')
    const pending = commandService.run(USER, AGENT_ID, 'slow')
    expect(turnLock.isLocked(AGENT_ID)).toBe(true)
    await pending
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('runs a second command for the same agent beside the first, not after it', async () => {
    writeCatalog(
      'commands:\n  - name: slow\n    description: x\n    command: sleep 0.3\n  - name: quick\n    description: x\n    command: echo hi\n'
    )
    const started = Date.now()
    const first = commandService.run(USER, AGENT_ID, 'slow')
    const second = commandService.run(USER, AGENT_ID, 'quick')
    const secondResult = await second
    expect(secondResult.ok).toBe(true)
    expect(secondResult.busy).toBe(false)
    // The quick one finished while the slow one still held its share.
    expect(turnLock.isLocked(AGENT_ID)).toBe(true)
    expect(Date.now() - started).toBeLessThan(300)
    expect((await first).ok).toBe(true)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('runs beside a model turn on the same agent', async () => {
    writeCatalog('commands:\n  - name: quick\n    description: x\n    command: echo hi\n')
    const turn = turnLock.acquireShared(AGENT_ID, 'turn')
    try {
      const result = await commandService.run(USER, AGENT_ID, 'quick')
      expect(result).toMatchObject({ ok: true, busy: false })
    } finally { turn.release() }
  })

  it('is refused as busy while an exclusive folder write holds the agent', async () => {
    writeCatalog('commands:\n  - name: quick\n    description: x\n    command: echo hi\n')
    const editor = turnLock.acquire(AGENT_ID, 'editor')
    try {
      const result = await commandService.run(USER, AGENT_ID, 'quick')
      expect(result).toMatchObject({ ok: false, busy: true })
      expect(result.error).toMatch(/busy/i)
    } finally { editor.release() }
  })

  it('blocks an editor write while a command is running, not just another command', async () => {
    // The module header claims this specifically — that a command and the
    // page editors share the same lock, `owner` string aside — and until now
    // nothing had actually run the 'command'-vs-'editor' pair: every other
    // test here only pits a command against another command.
    // `localAgentService.ts`'s save path takes the lock the same way,
    // `turnLock.acquire(agentId, 'editor')`; this drives that call directly
    // rather than standing up the editor's own save machinery.
    writeCatalog('commands:\n  - name: slow\n    description: x\n    command: sleep 0.2\n')
    const pending = commandService.run(USER, AGENT_ID, 'slow')
    expect(() => turnLock.acquire(AGENT_ID, 'editor')).toThrow(/busy/i)
    await pending
    // And released afterwards — an editor write is not permanently locked out.
    const handle = turnLock.acquire(AGENT_ID, 'editor')
    handle.release()
  })

  it('a dashboard refresh command is preempted by an editor write: the write proceeds and the run comes back aborted', async () => {
    writeCatalog('commands:\n  - name: slow\n    description: x\n    command: sleep 5\n')
    const started = Date.now()
    const pending = commandService.run(USER, AGENT_ID, 'slow', undefined, undefined, { yieldingOwner: 'dashboard' })
    expect(turnLock.isLocked(AGENT_ID)).toBe(true)
    const editor = turnLock.acquire(AGENT_ID, 'editor')
    const result = await pending
    expect(result).toMatchObject({ ok: false, aborted: true, busy: false })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(turnLock.isExclusivelyLocked(AGENT_ID)).toBe(true)
    editor.release()
  })
})

describe('runForTurn', () => {
  it('shapes a successful run into one command_result part, invocation set', async () => {
    writeCatalog('commands:\n  - name: greet\n    description: x\n    command: echo hi-there\n')
    const turn = await commandService.runForTurn(USER, AGENT_ID, 'greet')
    expect(turn.error).toBeUndefined()
    expect(turn.parts).toHaveLength(1)
    expect(turn.parts[0].kind).toBe('command_result')
    expect(turn.parts[0].commandInvocation).toBe('/run:greet')
    expect(turn.parts[0].text).toContain('hi-there')
  })

  it('shapes a failed run into a turn error, not a command_result part', async () => {
    const turn = await commandService.runForTurn(USER, AGENT_ID, 'missing')
    expect(turn.parts).toHaveLength(0)
    expect(turn.error).toBeDefined()
    expect(turn.error?.message).toContain('No command named "missing"')
  })
})

it('injects the credential path under the command lock and redacts script output', async () => {
  const { installCommandCredentialPreparation } = await import('./commandService')
  const { rememberCredentialSecrets, clearCredentialRedaction } = await import('../../security/serviceCredentialRedaction')
  const path = join(workshop, 'credential-fixture.json')
  writeFileSync(path, 'command-fixture-secret-123')
  rememberCredentialSecrets({ token: 'command-fixture-secret-123' })
  installCommandCredentialPreparation(async () => { expect(turnLock.isLocked(AGENT_ID)).toBe(true); return { path } })
  try {
    writeCatalog('commands:\n  - name: secret\n    description: Read the dummy fixture\n    command: cat "$CINNA_CREDENTIALS_PATH"\n')
    const result = await commandService.run(USER, AGENT_ID, 'secret')
    expect(result.ok).toBe(true)
    expect(result.output).toBe('***REDACTED***')
  } finally { installCommandCredentialPreparation(async () => ({})); clearCredentialRedaction() }
})

it('gives a kit agent’s command its plugins’ repositories file', async () => {
  const { installCommandCredentialPreparation } = await import('./commandService')
  writeCatalog('commands:\n  - name: repos\n    description: Print the file\n    command: printf %s "$CINNA_REPOS_FILE"\n')
  try {
    installCommandCredentialPreparation(async () => ({ skillRuntime: true, reposFile: '/ud/plugin-repos/a.json' }))
    expect((await commandService.run(USER, AGENT_ID, 'repos')).output).toContain('/ud/plugin-repos/a.json')
  } finally { installCommandCredentialPreparation(async () => ({})) }
})

it('puts the skill runtime copy on PYTHONPATH for a kit agent’s command, and nothing for a bare folder', async () => {
  const { installCommandCredentialPreparation } = await import('./commandService')
  writeCatalog('commands:\n  - name: path\n    description: Print the Python path\n    command: printf %s "$PYTHONPATH"\n')
  try {
    installCommandCredentialPreparation(async () => ({ skillRuntime: true }))
    const kit = await commandService.run(USER, AGENT_ID, 'path')
    expect(kit.ok).toBe(true)
    const first = kit.output.split(':')[0]
    expect(first.startsWith(join(workshop, 'userData', 'skill-runtime') + '/')).toBe(true)
    expect(existsSync(join(first, 'core', 'cinna_api', 'credentials.py'))).toBe(true)
    installCommandCredentialPreparation(async () => ({ skillRuntime: false }))
    const bare = await commandService.run(USER, AGENT_ID, 'path')
    expect(bare.output).not.toContain('skill-runtime')
  } finally { installCommandCredentialPreparation(async () => ({})) }
})

describe('scheduled command execution', () => {
  it('separates stdout and stderr and retains real execution times', async () => {
    const before = Date.now()
    const outcome = await commandService.runScheduled(USER, AGENT_ID, "printf ' OK\\n'; printf warning >&2")
    expect(outcome).toMatchObject({ stdout: ' OK\n', stderr: 'warning', exitCode: 0,
      timedOut: false, aborted: false, stdoutIsExactOk: true, stdoutTruncated: false, stderrTruncated: false })
    expect(outcome.startedAt).toBeGreaterThanOrEqual(before)
    expect(outcome.finishedAt).toBeGreaterThanOrEqual(outcome.startedAt)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('keeps nonzero exit evidence even with OK output', async () => {
    const outcome = await commandService.runScheduled(USER, AGENT_ID, 'printf OK; exit 7')
    expect(outcome).toMatchObject({ stdout: 'OK', stderr: '', exitCode: 7, aborted: false })
  })

  it('marks stdout truncation independently of stderr and never retains an unbounded stream', async () => {
    const outcome = await commandService.runScheduled(USER, AGENT_ID,
      `printf OK; head -c ${MAX_OUTPUT_BYTES + 1000} /dev/zero | tr '\\000' ' '; printf warning >&2`)
    expect(outcome.stdout.trim()).toBe('OK')
    expect(Buffer.byteLength(outcome.stdout)).toBe(MAX_OUTPUT_BYTES)
    expect(outcome.stdoutTruncated).toBe(true)
    expect(outcome.stdoutIsExactOk).toBe(false)
    expect(outcome.stderr).toBe('warning')
    expect(outcome.stderrTruncated).toBe(false)
  })

  it('retains stdout when stderr alone overflows', async () => {
    const outcome = await commandService.runScheduled(USER, AGENT_ID,
      `head -c ${MAX_OUTPUT_BYTES + 1000} /dev/zero >&2; printf OK`)
    expect(outcome.stdout).toBe('OK')
    expect(outcome.stdoutTruncated).toBe(false)
    expect(outcome.stderrTruncated).toBe(true)
    expect(Buffer.byteLength(outcome.stderr)).toBe(MAX_OUTPUT_BYTES)
  })

  it('records spawn failures and releases the command lock', async () => {
    spawnShouldThrow.current = true
    const outcome = await commandService.runScheduled(USER, AGENT_ID, 'printf OK')
    expect(outcome.spawnError).toBe('synthetic spawn failure')
    expect(outcome.exitCode).toBeNull()
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('cancels before spawn if already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const outcome = await commandService.runScheduled(USER, AGENT_ID, 'printf must-not-run', controller.signal)
    expect(outcome).toMatchObject({ stdout: '', stderr: '', aborted: true, exitCode: null })
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('kills a timed-out process tree before releasing the lock', async () => {
    const started = Date.now()
    const outcome = await commandService.runScheduled(USER, AGENT_ID, 'sleep 3; printf late', undefined, 40)
    expect(outcome.timedOut).toBe(true)
    expect(outcome.stdout).toBe('')
    expect(Date.now() - started).toBeLessThan(2000)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('resolves a raw command without requiring a catalog', () => {
    const result = commandService.resolve(USER, AGENT_ID, 'printf OK')
    expect(result.localCommand).toBe('printf OK')
    expect(result.revision).toHaveLength(64)
    expect(commandService.resolve(USER, AGENT_ID, 'printf OK')).toEqual(result)
    expect(commandService.resolve(USER, AGENT_ID, 'printf changed').revision).not.toBe(result.revision)
  })

  it('binds review to the catalog entry and localized command', () => {
    writeFileSync(join(agentDir, 'pyproject.toml'), '[project]\nname = "example"\n')
    writeCatalog('commands:\n  - name: check\n    description: first\n    command: python scripts/check.py\n')
    const original = commandService.resolve(USER, AGENT_ID, '/run:check')
    expect(original.localCommand).toBe('uv run scripts/check.py')
    writeCatalog('commands:\n  - name: check\n    description: changed\n    command: python scripts/check.py\n')
    expect(commandService.resolve(USER, AGENT_ID, '/run:check').revision).not.toBe(original.revision)
    writeCatalog('commands:\n  - name: check\n    description: first\n    command: printf changed\n')
    expect(commandService.resolve(USER, AGENT_ID, '/run:check').revision).not.toBe(original.revision)
  })

  it('rejects malformed and missing catalog references before admission', () => {
    writeCatalog('commands: []\n')
    expect(() => commandService.resolve(USER, AGENT_ID, '/run:missing')).toThrow('No unique command')
    expect(() => commandService.resolve(USER, AGENT_ID, '/run:check please')).toThrow('exact /run:')
    expect(() => commandService.resolve(USER, AGENT_ID, '\u0000')).toThrow('null bytes')
  })

  it('executes the reviewed resolved command even if the catalog changes later', async () => {
    writeCatalog('commands:\n  - name: check\n    description: first\n    command: printf reviewed\n')
    const reviewed = commandService.resolve(USER, AGENT_ID, '/run:check')
    writeCatalog('commands:\n  - name: check\n    description: changed\n    command: printf changed\n')
    const outcome = await commandService.runScheduled(USER, AGENT_ID, reviewed.localCommand)
    expect(outcome.stdout).toBe('reviewed')
  })

  it('queues behind an exclusive folder write instead of failing, then runs side by side', async () => {
    const editor = turnLock.acquire(AGENT_ID, 'editor')
    const first = commandService.runScheduled(USER, AGENT_ID, 'sleep 0.2; printf first', new AbortController().signal)
    const second = commandService.runScheduled(USER, AGENT_ID, 'printf second', new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    editor.release()
    const [a, b] = await Promise.all([first, second])
    expect(a).toMatchObject({ stdout: 'first', exitCode: 0, aborted: false })
    expect(b).toMatchObject({ stdout: 'second', exitCode: 0, aborted: false })
    expect([a.spawnError, b.spawnError]).toEqual([undefined, undefined])
    // Both admitted together once the write left: the second did not wait for the first.
    expect(b.startedAt).toBeLessThan(a.finishedAt)
    expect(turnLock.isLocked(AGENT_ID)).toBe(false)
  })

  it('does not queue behind a model turn on the same agent', async () => {
    const chat = turnLock.acquireShared(AGENT_ID, 'turn')
    try {
      const outcome = await commandService.runScheduled(USER, AGENT_ID, 'printf beside', new AbortController().signal)
      expect(outcome).toMatchObject({ stdout: 'beside', exitCode: 0, started: true })
    } finally { chat.release() }
  })

  it('reports an abort while queued as aborted, not as a failure', async () => {
    const chat = turnLock.acquire(AGENT_ID, 'editor')
    const controller = new AbortController()
    const pending = commandService.runScheduled(USER, AGENT_ID, 'printf must-not-run', controller.signal)
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()
    const outcome = await pending
    expect(outcome).toMatchObject({ stdout: '', aborted: true, exitCode: null, started: false })
    expect(outcome.spawnError).toBeUndefined()
    expect(turnLock.isLocked(AGENT_ID)).toBe(true)
    chat.release()
  })

  it('marks a run that got the lock as started, whether it finished or was aborted mid-run', async () => {
    const done = await commandService.runScheduled(USER, AGENT_ID, 'printf OK', new AbortController().signal)
    expect(done).toMatchObject({ exitCode: 0, aborted: false, started: true })
    const controller = new AbortController()
    const pending = commandService.runScheduled(USER, AGENT_ID, 'sleep 3', controller.signal)
    await vi.waitFor(() => expect(turnLock.isLocked(AGENT_ID)).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 50))
    controller.abort()
    expect(await pending).toMatchObject({ aborted: true, started: true })
  })
})

 it('classifies exact OK before redacting a whitespace-padded credential', async () => {
  const { rememberCredentialSecrets, clearCredentialRedaction } = await import('../../security/serviceCredentialRedaction')
  try {
    rememberCredentialSecrets({ api_key: '   OK   ' })
    const outcome = await commandService.runScheduled(USER, AGENT_ID, "printf '   OK   '")
    expect(outcome.stdout).toBe('***REDACTED***')
    expect(outcome.stdoutIsExactOk).toBe(true)
  } finally { clearCredentialRedaction() }
})

describe('the managed uv on a command\'s PATH', () => {
  const managedDir = (): string => join(workshop, 'userData', 'localdev', `uv-${PINNED_UV_VERSION}`)

  it('appends the managed uv directory last on the spawned PATH', async () => {
    writeCatalog('commands:\n  - name: path\n    description: x\n    command: printf "%s" "$PATH"\n')
    const result = await commandService.run(USER, AGENT_ID, 'path')
    expect(result.ok).toBe(true)
    const entries = result.output.split(':')
    expect(entries.at(-1)).toBe(managedDir())
    expect(entries.filter((entry) => entry === managedDir())).toHaveLength(1)
  })

  it('puts the developer-tool shims first on the spawned PATH, so a first `uv run` never reaches the install_name_tool stub', async () => {
    shimsOn.current = true
    writeCatalog('commands:\n  - name: path\n    description: x\n    command: printf "%s" "$PATH"\n')
    const result = await commandService.run(USER, AGENT_ID, 'path')
    expect(result.ok).toBe(true)
    const entries = result.output.split(':')
    expect(entries[0]).toBe(join(workshop, 'userData', SHIM_DIR_NAME))
    expect(entries.at(-1)).toBe(managedDir())
  })

  it('runs the user\'s own uv when one is on PATH, and keeps the ordinary exit text when it fails', async () => {
    const bin = join(workshop, 'own-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'uv'), '#!/bin/sh\necho "own uv $*"\nexit 3\n', { mode: 0o755 })
    shellEnv.current = { ...process.env, PATH: `${bin}:/usr/bin:/bin` }
    writeCatalog('commands:\n  - name: which\n    description: x\n    command: command -v uv\n  - name: own\n    description: x\n    command: uv run scripts/x.py\n')
    const which = await commandService.run(USER, AGENT_ID, 'which')
    expect(which.output.trim()).toBe(join(bin, 'uv'))
    const own = await commandService.run(USER, AGENT_ID, 'own')
    expect(own.output).toContain('own uv run scripts/x.py')
    expect(own.error).toBe('"uv run scripts/x.py" exited with code 3.')
  })
})

describe('uv could not start', () => {
  // In order: the pre-warm's state is the process's, and only these tests set it.
  const NO_UV_PATH = '/usr/bin:/bin'
  const UNAVAILABLE = 'uv is not available, so this command could not start.'

  beforeEach(() => {
    shellEnv.current = { ...process.env, PATH: NO_UV_PATH }
    writeCatalog('commands:\n  - name: status\n    description: x\n    command: uv run scripts/status.py\n')
  })

  it('says Cinna is still installing its copy when the pre-warm recorded no failure', async () => {
    const result = await commandService.run(USER, AGENT_ID, 'status')
    expect(result.exitCode).toBe(127)
    expect(result.error).toBe(`${UNAVAILABLE} Cinna is still installing its copy; try again in a moment.`)
  })

  it('names a download failure', async () => {
    const { ToolchainError } = await import('../../errors')
    const { prewarm } = await import('./uvPrewarm')
    await prewarm() // drains the retry the previous failure started
    ensureUv.current = async () => { throw new ToolchainError('download_failed', 'Could not download uv: HTTP 503.') }
    await prewarm()
    const result = await commandService.run(USER, AGENT_ID, 'status')
    expect(result.error).toBe(`${UNAVAILABLE} Cinna could not download its copy of uv (Could not download uv: HTTP 503.). Check the network connection and run it again.`)
  })

  it('says to install uv on a platform Cinna has no build for', async () => {
    const { ToolchainError } = await import('../../errors')
    const { prewarm } = await import('./uvPrewarm')
    await prewarm() // drains the retry the previous failure started
    ensureUv.current = async () => { throw new ToolchainError('unsupported_platform', 'Cinna has no verified uv build for win32-x64.') }
    await prewarm()
    const result = await commandService.run(USER, AGENT_ID, 'status')
    expect(result.error).toBe(`${UNAVAILABLE} Cinna has no uv build for this platform; install uv (https://docs.astral.sh/uv/) and run it again.`)
  })

  it('keeps the ordinary text for a 127 that a uv on PATH passed through from its own child', async () => {
    const bin = join(workshop, 'own-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'uv'), '#!/bin/sh\necho "jq: command not found" >&2\nexit 127\n', { mode: 0o755 })
    shellEnv.current = { ...process.env, PATH: `${bin}:${NO_UV_PATH}` }
    const result = await commandService.run(USER, AGENT_ID, 'status')
    expect(result.exitCode).toBe(127)
    expect(result.error).toBe('"uv run scripts/status.py" exited with code 127.')
  })

  it('leaves any other command\'s 127 as it was', async () => {
    writeCatalog('commands:\n  - name: ghost\n    description: x\n    command: cinna-test-definitely-not-a-real-binary-xyz run\n')
    const result = await commandService.run(USER, AGENT_ID, 'ghost')
    expect(result.error).toBe('"cinna-test-definitely-not-a-real-binary-xyz run" exited with code 127.')
  })
})

describe('the hold records whom the command runs for (the GitHub loopback reads it)', () => {
  it('a chat’s /run: records the turn’s profile; a scheduled run its owner, as a run no chat shows; run() what it is given', async () => {
    writeCatalog('commands:\n  - name: slow\n    description: x\n    command: sleep 0.2\n')
    const fallback = async () => ({ text: '', parts: [], notices: [] })
    const inChat = resolveCommandRunner('catalog', '/run:slow', USER, AGENT_ID, fallback, false, 'profile-a')({ signal: new AbortController().signal, onEvent: () => {} })
    await vi.waitFor(() => expect(turnLock.latestOrigin(AGENT_ID)).toEqual({ userId: 'profile-a' }))
    await inChat
    const scheduled = commandService.runScheduled(USER, AGENT_ID, 'sleep 0.2', new AbortController().signal, undefined, 'profile-b')
    await vi.waitFor(() => expect(turnLock.latestOrigin(AGENT_ID)).toEqual({ userId: 'profile-b', chatless: 'schedule' }))
    await scheduled
    const status = commandService.run(USER, AGENT_ID, 'slow', undefined, undefined, false, { userId: 'profile-c', chatless: 'command' })
    await vi.waitFor(() => expect(turnLock.latestOrigin(AGENT_ID)).toEqual({ userId: 'profile-c', chatless: 'command' }))
    await status
    expect(turnLock.latestOrigin(AGENT_ID)).toBeNull()
  })
})
