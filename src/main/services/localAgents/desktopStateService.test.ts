/**
 * Where an agent's machine-local state lives, and why there are two answers.
 *
 * The split is the load-bearing rule of bare agents: a kit folder's state is
 * inside it (the contract says that file is the desktop's), and a bare folder's
 * is not, because a bare folder is somebody's repository and the desktop writes
 * nothing into it. Everything that reads or writes an agent's state — the
 * scanner, the runner, the permission store — calls one function with one
 * argument, so this decision is made in exactly one place and cannot be made
 * differently by two callers.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

const { desktopStateService, desktopStatePath } = await import('./desktopStateService')

let dir: string
/** Captured while the folder is still bare — a test may give it a manifest. */
let barePath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cinna-state-'))
  barePath = desktopStatePath(dir, 'bare')
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  // The bare branch writes outside `dir`; clean up what this file created.
  rmSync(barePath, { force: true })
  rmSync(`${barePath}.delegations`, { force: true })
})

describe('desktopStatePath', () => {
  it('keeps a kit folder’s state inside the folder', () => {
    expect(desktopStatePath(dir, 'kit')).toBe(join(dir, 'app-data', 'desktop.json'))
  })

  it('is decided by the caller, never by what is lying in the folder', () => {
    // The bug this parameter replaced a probe for. `discoverBareAgents` tests
    // for `AGENT.md` and nothing else, so a folder carrying **both** files is
    // adopted as a bare agent — and a probe for `cinna-agent.json` would then
    // send its very first write into that folder, creating the untracked
    // `app-data/` this location exists to avoid.
    writeFileSync(join(dir, 'cinna-agent.json'), '{}')
    writeFileSync(join(dir, 'AGENT.md'), '# Both\n')
    expect(desktopStatePath(dir, 'bare').startsWith(dir)).toBe(false)

    desktopStateService.patch(dir, 'bare', { hidden: true })
    expect(existsSync(join(dir, 'app-data'))).toBe(false)
  })

  it('keeps a bare folder’s state out of the folder entirely', () => {
    // The rule this whole shape exists for. Mutation: always join the agent
    // dir, and adopting a repository of fifteen agents drops fifteen untracked
    // `app-data/` directories into somebody's working tree.
    const path = desktopStatePath(dir, 'bare')
    expect(path.startsWith(dir)).toBe(false)
    expect(path.endsWith('.json')).toBe(true)
  })

  it('gives two different bare folders two different files', () => {
    const other = mkdtempSync(join(tmpdir(), 'cinna-state-b-'))
    try {
      expect(desktopStatePath(dir, 'bare')).not.toBe(desktopStatePath(other, 'bare'))
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('is stable for the same folder across calls', () => {
    // The key *is* the identity of a bare agent's state. Mutation: key it on
    // anything time- or process-dependent and every restart loses the agent's
    // sessions, its token and its permission grants.
    expect(desktopStatePath(dir, 'bare')).toBe(desktopStatePath(dir, 'bare'))
  })
})

describe('bare agent state', () => {
  it('round-trips a name and a hidden flag without touching the folder', () => {
    desktopStateService.patch(dir, 'bare', { displayName: 'Invoice watcher', hidden: true })

    expect(existsSync(join(dir, 'app-data'))).toBe(false)
    const state = desktopStateService.read(dir, 'bare')
    expect(state.displayName).toBe('Invoice watcher')
    expect(state.hidden).toBe(true)
  })

  it('reads defaults for a folder that has never run', () => {
    const state = desktopStateService.read(dir, 'bare')
    expect(state.displayName).toBeNull()
    expect(state.hidden).toBe(false)
  })

  it('forgetAt removes the state of an agent whose folder is already gone', () => {
    // Without this, a deleted bare agent's sessions, token and grants sit under
    // `userData` forever — and are inherited by whatever is next created at the
    // same path, because the path is the key.
    //
    // The folder is removed **before** the call, which is the order the real
    // caller works in and the reason this takes a path rather than a directory:
    // `desktopStatePath` keys on `realpathSync`, so once the folder is gone the
    // key it derives is a different one wherever any component was a symlink —
    // and on macOS `tmpdir()` is exactly that (`/var` → `/private/var`). A
    // version that resolved the path here unlinked a file that never existed
    // and left the real one behind, on every machine this test runs on.
    desktopStateService.patch(dir, 'bare', { displayName: 'Gone soon' })
    const path = desktopStatePath(dir, 'bare')
    expect(existsSync(path)).toBe(true)

    rmSync(dir, { recursive: true, force: true })
    desktopStateService.forgetAt(path)
    expect(existsSync(path)).toBe(false)
  })

  it('forgetAt is silent about a file that is not there', () => {
    // The folder is already in the Trash by the time this runs; a missing state
    // file is not worth failing a delete over.
    expect(() => desktopStateService.forgetAt(join(dir, 'nowhere.json'))).not.toThrow()
  })

  it('keeps a bare agent’s engine, which is a key a picker can set', () => {
    // **The hole the engine axis opened here.** `toRuntimeRef` produces
    // `{ engine: 'claude' }` for an agent that chose only an engine, and this
    // store is where a bare agent's choice lands — so a narrowing that did not
    // know the key wrote it, forgot it on the next read, and the picker snapped
    // back to Default in front of the user with nothing reporting a failure.
    desktopStateService.write(dir, 'bare', {
      ...desktopStateService.read(dir, 'bare'),
      runtime: { engine: 'claude' }
    })
    expect(desktopStateService.read(dir, 'bare').runtime).toEqual({ engine: 'claude' })

    desktopStateService.write(dir, 'bare', {
      ...desktopStateService.read(dir, 'bare'),
      runtime: { engine: 'claude', complexity: 'complex' }
    })
    expect(desktopStateService.read(dir, 'bare').runtime).toEqual({
      engine: 'claude',
      complexity: 'complex'
    })
  })

  it('keeps only the runtime keys a picker can set', () => {
    desktopStateService.write(dir, 'bare', {
      ...desktopStateService.read(dir, 'bare'),
      runtime: { engine: 'codex', model: 'gpt-6-luna', effort: 'xhigh' }
    })
    expect(desktopStateService.read(dir, 'bare').runtime).toEqual({ engine: 'codex', model: 'gpt-6-luna', effort: 'xhigh' })
    // An effort with no model is not a choice the picker can make.
    desktopStateService.write(dir, 'bare', {
      ...desktopStateService.read(dir, 'bare'),
      runtime: { engine: 'codex', effort: 'xhigh' }
    })
    expect(desktopStateService.read(dir, 'bare').runtime).toEqual({ engine: 'codex' })

    // This file has one writer, so unlike a manifest there is nothing to
    // round-trip: anything else in the block is a leftover from a build whose
    // surface is gone, and handing it to the engine long afterwards is how a
    // stale permission map outlives the code that wrote it.
    desktopStateService.write(dir, 'bare', {
      ...desktopStateService.read(dir, 'bare'),
      runtime: {
        credential: 'Anthropic',
        complexity: 'medium',
        permissions: { bash: 'allow' }
      }
    })

    expect(desktopStateService.read(dir, 'bare').runtime).toEqual({
      credential: 'Anthropic',
      complexity: 'medium'
    })
  })

  it('reads a runtime that names nothing as no choice at all', () => {
    // `{}` and a missing key have to mean the same thing, or an agent whose
    // choice was cleared would take the manifest branch of `resolve` over a
    // block that says nothing.
    desktopStateService.write(dir, 'bare', {
      ...desktopStateService.read(dir, 'bare'),
      runtime: {}
    })
    expect(desktopStateService.read(dir, 'bare').runtime).toBeNull()
  })

  it('a folder that gains a manifest keeps the state it had', () => {
    // The second half of the same bug. A bare folder is one `git pull` from
    // gaining a `cinna-agent.json` — the update check ships beside this — and a
    // probe would have moved its state on that pull: `hidden` reverting (an
    // agent the user removed reappears), the rename lost, and its sessions,
    // token and standing permission grants orphaned. The kind comes from the
    // root row, so the file appearing changes nothing.
    desktopStateService.patch(dir, 'bare', { displayName: 'Bare', hidden: true })
    writeFileSync(join(dir, 'cinna-agent.json'), '{}')

    const state = desktopStateService.read(dir, 'bare')
    expect(state.displayName).toBe('Bare')
    expect(state.hidden).toBe(true)
    expect(existsSync(join(dir, 'app-data'))).toBe(false)
  })
})

describe('the contract’s shared_remote link', () => {
  it('keeps a bundle_id another host wrote through a rewrite of the file (contract 1.10.0)', () => {
    mkdirSync(join(dir, 'app-data'), { recursive: true })
    writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({
      shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: 'https://core.test/git/r1.git', bundle_id: 'b-42' }
    }))
    desktopStateService.patch(dir, 'kit', { claudeApproval: 'ask' })
    const written = JSON.parse(readFileSync(join(dir, 'app-data', 'desktop.json'), 'utf8'))
    expect(written.shared_remote).toEqual({ kind: 'cinna', repo_id: 'r1', clone_url: 'https://core.test/git/r1.git', bundle_id: 'b-42' })
  })
})

describe('the adoption session record', () => {
  const SESSION = {
    startedAt: '2026-10-16T10:00:00.000Z',
    headBefore: 'a'.repeat(40),
    teamHead: 'b'.repeat(40),
    base: 'c'.repeat(40),
    chatId: null,
    mode: 'rebase' as const
  }

  it('round-trips the record and the declined team head, and clears them with null', () => {
    desktopStateService.patch(dir, 'kit', { adoption: SESSION, teamChangesDeclinedHead: 'd'.repeat(40) })
    expect(desktopStateService.read(dir, 'kit').adoption).toEqual(SESSION)
    expect(desktopStateService.read(dir, 'kit').teamChangesDeclinedHead).toBe('d'.repeat(40))
    desktopStateService.patch(dir, 'kit', { adoption: { ...SESSION, chatId: 'chat-1' } })
    expect(desktopStateService.read(dir, 'kit').adoption?.chatId).toBe('chat-1')
    desktopStateService.patch(dir, 'kit', { adoption: null, teamChangesDeclinedHead: null })
    expect(desktopStateService.read(dir, 'kit').adoption).toBeNull()
    expect(desktopStateService.read(dir, 'kit').teamChangesDeclinedHead).toBeNull()
  })

  it('reads a malformed record as no session, never as one Finish or Discard could act on', () => {
    for (const raw of [
      'yes',
      {},
      { ...SESSION, headBefore: '' },
      { ...SESSION, teamHead: 42 },
      { startedAt: SESSION.startedAt, headBefore: SESSION.headBefore },
      { ...SESSION, mode: 'merge' }
    ]) {
      mkdirSync(join(dir, 'app-data'), { recursive: true })
      writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({ adoption: raw, teamChangesDeclinedHead: 7 }))
      expect(desktopStateService.read(dir, 'kit').adoption).toBeNull()
      expect(desktopStateService.read(dir, 'kit').teamChangesDeclinedHead).toBeNull()
    }
  })
})

describe('who answers a Claude agent’s permission asks', () => {
  it('round-trips the choice, for either kind of folder', () => {
    desktopStateService.patch(dir, 'kit', { claudeApproval: 'ask' })
    expect(desktopStateService.read(dir, 'kit').claudeApproval).toBe('ask')
    desktopStateService.patch(dir, 'bare', { claudeApproval: 'auto' })
    expect(desktopStateService.read(dir, 'bare').claudeApproval).toBe('auto')
    // A kit folder's choice sits in the folder; a bare folder's does not.
    expect(existsSync(join(dir, 'app-data', 'desktop.json'))).toBe(true)
    expect(existsSync(barePath)).toBe(true)
  })

  it('reads no choice as no choice, and anything unknown the same way', () => {
    // Null survives the round trip rather than being written as today's
    // default, so an agent that never chose follows a future default.
    expect(desktopStateService.read(dir, 'kit').claudeApproval).toBeNull()
    desktopStateService.patch(dir, 'kit', { claudeApproval: null })
    expect(desktopStateService.read(dir, 'kit').claudeApproval).toBeNull()
    // A value another build wrote — or a hand edit reaching for the SDK's own
    // vocabulary — must not become the more permissive reading by accident.
    mkdirSync(join(dir, 'app-data'), { recursive: true })
    writeFileSync(
      join(dir, 'app-data', 'desktop.json'),
      JSON.stringify({ claudeApproval: 'bypassPermissions' })
    )
    expect(desktopStateService.read(dir, 'kit').claudeApproval).toBeNull()
  })

  it('crosses to the renderer in the summary, unlike the token', () => {
    const state = { ...desktopStateService.read(dir, 'kit'), claudeApproval: 'ask' as const }
    expect(desktopStateService.summarize(state).claudeApproval).toBe('ask')
  })
})


describe('the stored Runs-on choice (`runsOn`)', () => {
  it('round-trips every kind, beside the rest of the kit folder’s state', () => {
    for (const runsOn of [
      { kind: 'default' },
      { kind: 'engine', engine: 'codex' },
      { kind: 'engine', engine: 'opencode' },
      { kind: 'credential', name: 'Team OpenAI' }
    ] as const) {
      desktopStateService.patch(dir, 'kit', { runsOn })
      expect(desktopStateService.read(dir, 'kit').runsOn).toEqual(runsOn)
    }
    // A later patch of something else keeps it.
    desktopStateService.patch(dir, 'kit', { claudeApproval: 'ask' })
    expect(desktopStateService.read(dir, 'kit').runsOn).toEqual({ kind: 'credential', name: 'Team OpenAI' })
    expect(JSON.parse(readFileSync(join(dir, 'app-data', 'desktop.json'), 'utf8')).runsOn).toEqual({ kind: 'credential', name: 'Team OpenAI' })
  })

  it('reads absent, malformed and unknown values as no choice — follow the file', () => {
    expect(desktopStateService.read(dir, 'kit').runsOn).toBeNull()
    mkdirSync(join(dir, 'app-data'), { recursive: true })
    for (const raw of [
      'default',
      { kind: 'engine', engine: 'gemini' },
      { kind: 'engine' },
      { kind: 'credential', name: '   ' },
      { kind: 'credential', name: 'x'.repeat(201) },
      { kind: 'something-new' },
      ['default']
    ]) {
      writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({ runsOn: raw }))
      expect(desktopStateService.read(dir, 'kit').runsOn).toBeNull()
    }
    // Trimmed, like the manifest's own references.
    writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({ runsOn: { kind: 'engine', engine: ' claude ' } }))
    expect(desktopStateService.read(dir, 'kit').runsOn).toEqual({ kind: 'engine', engine: 'claude' })
  })
})

describe('Codex approval state', () => {
  it('keeps Codex and Claude decisions independent in both storage locations', () => {
    for (const kind of ['kit', 'bare'] as const) {
      desktopStateService.patch(dir, kind, { codexApproval: 'auto', claudeApproval: 'ask' })
      const state = desktopStateService.read(dir, kind)
      expect(state.codexApproval).toBe('auto')
      expect(state.claudeApproval).toBe('ask')
      expect(desktopStateService.summarize(state).codexApproval).toBe('auto')
      desktopStateService.patch(dir, kind, { codexApproval: null })
      expect(desktopStateService.read(dir, kind).claudeApproval).toBe('ask')
    }
  })
  it('does not interpret an unknown Codex mode as automatic approval', () => {
    mkdirSync(join(dir, 'app-data'), { recursive: true })
    writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({ codexApproval: 'agent-full-access' }))
    expect(desktopStateService.read(dir, 'kit').codexApproval).toBeNull()
  })
})


describe('delegation standing permissions', () => {
  it('stores kit permissions outside the kit and ignores permissions planted inside it', () => {
    mkdirSync(join(dir, 'app-data'), { recursive: true })
    writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({ cloudDelegations: 'auto', delegations: 'auto' }))
    expect(desktopStateService.read(dir, 'kit').cloudDelegations).toBeNull()
    expect(desktopStateService.read(dir, 'kit').delegations).toBeNull()
    desktopStateService.patch(dir, 'kit', { cloudDelegations: 'auto', delegations: 'ask' })
    expect(desktopStateService.read(dir, 'kit')).toMatchObject({ cloudDelegations: 'auto', delegations: 'ask' })
    expect(readFileSync(join(dir, 'app-data', 'desktop.json'), 'utf8')).not.toContain('cloudDelegations')
    expect(JSON.parse(readFileSync(`${barePath}.delegations`, 'utf8'))).toEqual({ cloudDelegations: 'auto', delegations: 'ask' })
  })
  it('grants only literal auto from machine state', () => {
    mkdirSync(join(barePath, '..'), { recursive: true })
    writeFileSync(`${barePath}.delegations`, JSON.stringify({ cloudDelegations: true, delegations: 'allow' }))
    expect(desktopStateService.read(dir, 'bare')).toMatchObject({ cloudDelegations: null, delegations: null })
  })
  it('keeps Credentials Lock with them: planted in the folder it is ignored, a malformed one stays on, and a patch keeps it', () => {
    mkdirSync(join(dir, 'app-data'), { recursive: true })
    writeFileSync(join(dir, 'app-data', 'desktop.json'), JSON.stringify({ credentialsLock: { lockAfterMs: 0 } }))
    expect(desktopStateService.read(dir, 'kit').credentialsLock).toBeNull()
    desktopStateService.setCredentialsLock(dir, { lockAfterMs: 30_000 })
    expect(desktopStateService.read(dir, 'kit').credentialsLock).toEqual({ lockAfterMs: 30_000 })
    // A write of the rest of the state that does not name the lock keeps it; the folder file never gets it.
    desktopStateService.patch(dir, 'kit', { cloudDelegations: 'auto' })
    expect(desktopStateService.read(dir, 'kit')).toMatchObject({ credentialsLock: { lockAfterMs: 30_000 }, cloudDelegations: 'auto' })
    expect(readFileSync(join(dir, 'app-data', 'desktop.json'), 'utf8')).not.toContain('"lockAfterMs": 30000')
    writeFileSync(`${barePath}.delegations`, JSON.stringify({ credentialsLock: { lockAfterMs: 'soon' } }))
    expect(desktopStateService.read(dir, 'kit').credentialsLock).toEqual({ lockAfterMs: 300_000 })
    writeFileSync(`${barePath}.delegations`, JSON.stringify({ credentialsLock: true }))
    expect(desktopStateService.read(dir, 'kit').credentialsLock).toBeNull()
    desktopStateService.setCredentialsLock(dir, null)
    expect(desktopStateService.read(dir, 'kit').credentialsLock).toBeNull()
  })
})
