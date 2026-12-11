import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assembleAgentPrompt,
  assembleBareAgentPrompt,
  assembleBareNativePrompt,
  listKnowledgeTopics,
  parseKitGuideIndex,
  resolveDesktopPromptContext,
  stripHtmlComments,
  type DesktopPromptContext
} from './promptAssembly'
import { installRuntimeHost } from '../../host/runtimeHost'
import { installMessagesPromptGate } from '../messages/messagesPromptGate'
import type { CinnaAgentManifest } from '../../../shared/kit/manifest'

/** Where the catalog skill cache says a pinned revision is; `missing` unless a test puts one there. */
const catalogCache = vi.hoisted(() => ({ ready: new Map<string, string>() }))
// The building-mode guide index reads the bundled kit through `contractStore`,
// which resolves it from the host's app path; in development that is the repo.
installRuntimeHost({ isPackaged: false, getAppPath: () => process.cwd() } as never)

vi.mock('../catalogSkillCache', () => ({
  catalogSkillCache: {
    resolve: (ref: { packageUuid: string; revisionNumber: number | null }) => {
      const dir = catalogCache.ready.get(`${ref.packageUuid}/${ref.revisionNumber}`)
      return dir ? { state: 'ready', dir } : { state: 'missing' }
    }
  }
}))

/** Where the marketplace skill cache says a pinned snapshot is; `missing` unless a test puts one there. */
const marketplaceCache = vi.hoisted(() => ({ ready: new Map<string, string>() }))
vi.mock('../marketplaceSkillCache', () => ({
  marketplaceSkillCache: {
    resolve: (ref: { entryUuid: string; archiveSha256: string }) => {
      const dir = marketplaceCache.ready.get(`${ref.entryUuid}/${ref.archiveSha256}`)
      return dir ? { state: 'ready', dir } : { state: 'missing' }
    }
  }
}))

const skill = vi.hoisted(() => ({ available: true }))
vi.mock('../tasksSkillService', () => ({
  tasksSkillDeliveryFor: (engine: string) => !skill.available
    ? null
    : engine === 'codex'
      ? { kind: 'pointer', path: '/app/kit/skills/cinna-tasks/SKILL.md' }
      : { kind: 'skill' }
}))

/**
 * The assembled system prompt.
 *
 * The failures worth catching here are **omissions**: a section that silently
 * disappears when its file is missing, an author-facing comment that survives
 * into the prompt, a rule that quietly stops being stated. So the shape test is
 * a full snapshot rather than a handful of `toContain`s — a `toContain` for each
 * section passes happily while a *fourth* section vanishes.
 *
 * Every assertion below was mutation-checked against the code it covers.
 *
 * A re-check found one hole in that claim — the 64 KB section cap was asserted
 * by nothing, so removing it left the file green — and it is covered now. The
 * `knowledge/` sort remains a declared gap for a reason given at
 * `listKnowledgeTopics` below; it is the one thing here that cannot be
 * mutation-checked without mocking the filesystem.
 */

const CONTEXT: DesktopPromptContext = { locale: 'en-GB', timeZone: 'Europe/Berlin' }

let dir: string

function write(relPath: string, contents: string): void {
  const full = join(dir, relPath)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, contents)
}

function manifest(overrides: Partial<CinnaAgentManifest> = {}): CinnaAgentManifest {
  return { name: 'Invoices', description: 'Checks invoices against POs.', ...overrides }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cinna-prompt-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('stripHtmlComments', () => {
  it('removes the kit templates’ author guidance', () => {
    expect(stripHtmlComments('a\n<!-- tell the author what to do -->\nb')).toBe('a\n\nb')
  })

  it('removes an unterminated comment rather than leaving the rest of the file behind', () => {
    // A half-typed comment is a state a real file is genuinely in. Leaving the
    // opener would carry the whole tail of the document into the prompt as an
    // instruction, which is worse than dropping it.
    expect(stripHtmlComments('keep this\n<!-- half written')).toBe('keep this')
  })

  it('leaves a lone `-->` alone', () => {
    expect(stripHtmlComments('an arrow --> like this')).toBe('an arrow --> like this')
  })
})

describe('listKnowledgeTopics', () => {
  /**
   * Known gap, stated rather than implied: the explicit `.sort()` in
   * `listKnowledgeTopics` is **not** verified by this test. `readdirSync`
   * already returns name order on APFS and on ext4 in practice, so removing the
   * sort leaves every assertion here passing — the failure it guards against
   * (a prompt whose bytes shuffle between runs, which would restart a live
   * engine on every rescan) only appears on a filesystem that returns entries
   * in creation order.
   */
  it('lists .md topics as agent-relative posix paths, nested included', () => {
    write('knowledge/README.md', 'about this folder')
    write('knowledge/invoice_rules.md', 'rules')
    write('knowledge/vendor_portal/api_quirks.md', 'quirks')
    write('knowledge/notes.txt', 'not markdown')
    expect(listKnowledgeTopics(dir)).toEqual([
      'knowledge/invoice_rules.md',
      'knowledge/vendor_portal/api_quirks.md'
    ])
  })

  it('is empty rather than throwing when there is no knowledge folder', () => {
    expect(listKnowledgeTopics(dir)).toEqual([])
  })
})

describe('assembleAgentPrompt', () => {
  it('reads as one document: workflow, scripts, credentials, knowledge, handovers, context', () => {
    write(
      'docs/WORKFLOW_PROMPT.md',
      [
        '<!--',
        'This file IS the agent. Replace every placeholder below.',
        '-->',
        '',
        '# Invoices',
        '',
        'You are Invoices. Check invoices against POs.',
        '',
        '## How you do it',
        '',
        '<!-- Numbered steps. For each: the exact command. -->',
        '',
        '1. Run `python scripts/fetch.py`.'
      ].join('\n')
    )
    write('scripts/README.md', '# Scripts\n\n| Script | What it does |\n|---|---|\n| fetch.py | Fetches. |')
    write('credentials/README.md', '# Credentials\n\nDeclare the slot first.')
    write('knowledge/invoice_rules.md', 'rules')

    const prompt = assembleAgentPrompt(
      dir,
      manifest({
        handovers: [{ target_slug: 'expenses', description: 'Anything about expense claims.' }]
      }),
      CONTEXT
    )
    expect(prompt).toMatchSnapshot()
  })

  it('does not carry the template’s author-facing comments into the prompt', () => {
    write(
      'docs/WORKFLOW_PROMPT.md',
      '# A\n\n<!-- Replace every placeholder below with what the agent really does -->\n\nreal text'
    )
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).not.toContain('Replace every placeholder')
    expect(prompt).toContain('real text')
  })

  it('names credentials/README.md instead of pasting it when the context asks for a pointer (Antigravity)', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    write('credentials/README.md', '# Credentials\n\nDeclare the slot first.')
    const prompt = assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentials: 'pointer' })
    expect(prompt).toContain('## Your credentials')
    expect(prompt).toContain('are in `credentials/README.md`')
    expect(prompt).not.toContain('Declare the slot first.')
    expect(prompt).not.toContain('Read a credential only through')
    // The running-now rule still stands.
    expect(prompt).toMatch(/never read `credentials\/\.env` yourself/i)
    expect(resolveDesktopPromptContext('antigravity').credentials).toBe('pointer')
    expect(resolveDesktopPromptContext('claude').credentials).toBe('inline')
  })

  it('tells a locked agent to ask the user for values, in both credentials modes (Credentials Lock R6)', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    write('credentials/README.md', '# Credentials\n\nDeclare the slot first.')
    const rule = "This agent's credentials are locked. Ask the user to enter values in Cinna (Finish setup), never by editing files in credentials/. Read files with `credential_file_path(\"<name>\")`, never by path."
    const section = (prompt: string) => prompt.split('\n\n---\n\n').find((part) => part.startsWith('## Your credentials'))
    const inline = assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentialsLocked: true })
    expect(section(inline)).toMatchSnapshot()
    expect(section(inline)).toContain(rule)
    const pointer = assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentials: 'pointer', credentialsLocked: true })
    expect(section(pointer)).toContain(rule)
    expect(section(pointer)).toContain('are in `credentials/README.md`')
    // Off (or absent): no such line.
    expect(assembleAgentPrompt(dir, manifest(), CONTEXT)).not.toContain('credentials are locked')
    expect(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentialsLocked: false })).not.toContain('credentials are locked')
  })

  it('lists the protected files of a locked agent after the rule, and none when it keeps none (Credentials Lock R6)', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    write('credentials/README.md', '# Credentials\n\nDeclare the slot first.')
    const section = (prompt: string) => prompt.split('\n\n---\n\n').find((part) => part.startsWith('## Your credentials')) ?? ''
    const listed = section(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentialsLocked: true, credentialsLockedFiles: ['vendor.p12', 'signing.pem'] }))
    expect(listed).toContain('never by path.\nProtected files: `signing.pem`, `vendor.p12`.')
    expect(section(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentials: 'pointer', credentialsLocked: true, credentialsLockedFiles: ['signing.pem'] }))).toContain('Protected files: `signing.pem`.')
    expect(section(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentialsLocked: true, credentialsLockedFiles: [] }))).not.toContain('Protected files')
    // The lock off: neither the rule nor a list, whatever the context carries.
    expect(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, credentialsLockedFiles: ['signing.pem'] })).not.toContain('signing.pem')
  })

  it('states the never-read-the-secret-files rule even when the folder has no credentials README', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    // The rule is the desktop's, not the folder's: an agent whose author
    // deleted `credentials/README.md` must not thereby lose it.
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).toMatch(/never read `credentials\/\.env` yourself/i)
  })

  it('says the agent has no instructions rather than producing a promptless agent', () => {
    // No `docs/WORKFLOW_PROMPT.md` at all. Without this branch the model gets
    // only the appendices and answers as a generic assistant, which reads as
    // "the agent is broken" rather than "the file is empty".
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).toContain('You are Invoices.')
    expect(prompt).toContain('no instructions yet')
  })

  it('names the artifacts folder as a second writable place only with the skill and a layout that has the role', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const line = 'build anything you will publish as an artifact under `artifacts/<name>/`'
    const both = assembleAgentPrompt(dir, manifest(), { ...CONTEXT, artifactsSkill: { kind: 'skill' }, artifactsFolder: 'artifacts' })
    expect(both).toContain(line)
    // An older contract (no role) or no artifacts on this instance: the plain rule.
    for (const context of [{ ...CONTEXT, artifactsSkill: { kind: 'skill' as const } }, { ...CONTEXT, artifactsFolder: 'artifacts' }]) {
      const prompt = assembleAgentPrompt(dir, manifest(), context)
      expect(prompt).not.toContain(line)
      expect(prompt).toContain('In conversation mode, write files only under `app-data/`. Everything else')
    }
  })

  it('carries the messages_send line ahead of building mode only where the tool is offered', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const line = "- When the user explicitly asks you to send, share or forward something to a person, use Cinna's `messages_send` tool; if it isn't listed, search for `messages_send`. Only a request to send, share, forward, message or email counts: a request to prepare something, get someone up to speed or make sure they have what they need does not. Never call it on your own initiative."
    const offered = assembleAgentPrompt(dir, manifest(), { ...CONTEXT, agentId: 'folder:invoices', messagesSend: true })
    expect(offered).toContain(`${line}\n\n## Building mode`)
    expect(offered.split(line)).toHaveLength(2)
    // No messages on this core, or no agent id (not the folder agent's own session): nothing about it.
    for (const context of [{ ...CONTEXT, agentId: 'folder:invoices' }, { ...CONTEXT, messagesSend: true }]) {
      expect(assembleAgentPrompt(dir, manifest(), context)).not.toContain('messages_send')
    }
    // Bare agents are offered no tool, so they get no line.
    write('AGENTS.md', '# Bare')
    expect(assembleBareAgentPrompt(dir, 'Bare', { ...CONTEXT, agentId: 'folder:bare', messagesSend: true })).not.toContain('messages_send')
  })

  it('offers the messages_send line from the support gate, and only for a named engine', () => {
    installMessagesPromptGate(() => true)
    try {
      expect(resolveDesktopPromptContext('claude').messagesSend).toBe(true)
      expect('messagesSend' in resolveDesktopPromptContext()).toBe(false)
      installMessagesPromptGate(() => false)
      expect('messagesSend' in resolveDesktopPromptContext('codex')).toBe(false)
      installMessagesPromptGate(() => { throw new Error('no db') })
      expect('messagesSend' in resolveDesktopPromptContext('codex')).toBe(false)
    } finally {
      installMessagesPromptGate(() => false)
    }
  })

  it('treats a file of nothing but comments as empty', () => {
    write('docs/WORKFLOW_PROMPT.md', '<!-- fill this in -->\n')
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).toContain('no instructions yet')
  })

  it('always states the desktop rules: conversation mode, uv run, app-data, locale, building mode', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).toContain('conversation mode')
    expect(prompt).toContain('uv run scripts/')
    expect(prompt).toContain('In conversation mode, write files only under `app-data/`')
    expect(prompt).toContain('en-GB')
    expect(prompt).toContain('Europe/Berlin')
    expect(prompt).toContain('## Building mode')
    expect(prompt).not.toContain('Do not switch to the Builder role')
  })

  it('lets only a person switch it into building mode, and keeps it there', () => {
    // The two limits on building mode: the switch is the person's, never the
    // agent's own idea or an unattended task's, and it lasts the conversation
    // rather than one reply.
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).toContain('do not refuse it, do not ask them to confirm it')
    expect(prompt).toContain('never for an unattended or handed-over task')
    expect(prompt).toContain('Stay in building mode for the rest of this conversation')
    // An edit that breaks the manifest makes the folder `invalid`, and an
    // invalid folder runs no further turn to repair it from.
    expect(prompt).toContain('Keep `cinna-agent.json` and `docs/CLI_COMMANDS.yaml` valid')
  })

  it('sends building mode to the folder’s AGENTS.md only when there is one', () => {
    // Naming a guide that does not exist is how a model ends up refusing the
    // work; a kit folder without `AGENTS.md` gets the definition's three files.
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const without = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(without).not.toContain('`AGENTS.md`')
    expect(without).toContain('`scripts/README.md` catalogues every script')

    write('AGENTS.md', '# A\n\nThe build loop.')
    const withGuide = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(withGuide).toContain('read `AGENTS.md` in this folder and follow it')
    // Named, never inlined: it is the builder's document, not the agent's.
    expect(withGuide).not.toContain('The build loop.')
  })

  it('points building mode at the kit’s desktop notes only when the workshop has them', () => {
    // Codex without a git repository never loads the workshop's AGENTS.md, so
    // this is how the desktop rules (never `kit.py refresh`, test through the
    // real agent) reach it. Named only when the file exists: a pointer to a
    // missing file is how a model refuses the work.
    const root = mkdtempSync(join(tmpdir(), 'cinna-prompt-workshop-'))
    try {
      const agentDir = join(root, 'Local', 'invoices')
      mkdirSync(join(agentDir, 'docs'), { recursive: true })
      writeFileSync(join(agentDir, 'docs', 'WORKFLOW_PROMPT.md'), '# A\n\nreal text')
      const bullet = (rel: string): string =>
        `- Before you build, read \`${rel}\`: it covers what is different about building inside Cinna Desktop, and where it and the kit disagree, it wins.`

      expect(assembleAgentPrompt(agentDir, manifest(), CONTEXT)).not.toContain('Before you build')

      // A directory by that name is not the file.
      const notes = join(root, '.cinna-kit', 'assistants', 'cinna-desktop.md')
      mkdirSync(notes, { recursive: true })
      expect(assembleAgentPrompt(agentDir, manifest(), CONTEXT)).not.toContain('Before you build')
      rmSync(notes, { recursive: true })

      writeFileSync(notes, '# Building inside Cinna Desktop')
      const prompt = assembleAgentPrompt(agentDir, manifest(), CONTEXT)
      const lines = prompt.split('\n')
      const at = lines.indexOf(bullet('../../.cinna-kit/assistants/cinna-desktop.md'))
      expect(at, prompt).toBeGreaterThan(0)
      // Right after the switching sentence, and named, never inlined.
      expect(lines[at - 1]).toMatch(/^- Say in one line that you are switching to building mode/)
      expect(prompt).not.toContain('# Building inside Cinna Desktop')
      expect(prompt).toBe(assembleAgentPrompt(agentDir, manifest(), CONTEXT))

      // A deeper agent still finds it, up to three levels up, and no further.
      const nested = join(root, 'Local', 'team', 'invoices')
      mkdirSync(nested, { recursive: true })
      expect(assembleAgentPrompt(nested, manifest(), CONTEXT)).toContain(
        bullet('../../../.cinna-kit/assistants/cinna-desktop.md')
      )
      const tooDeep = join(root, 'Local', 'a', 'b', 'invoices')
      mkdirSync(tooDeep, { recursive: true })
      expect(assembleAgentPrompt(tooDeep, manifest(), CONTEXT)).not.toContain('Before you build')

      // The bare-folder prompts are not kit agents and never carry it.
      writeFileSync(join(agentDir, 'AGENT.md'), '# Bare\n\nDo things.')
      expect(assembleBareAgentPrompt(agentDir, 'Invoices', CONTEXT)).not.toContain('Before you build')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reads every guide row of the bundled kit index', () => {
    // The guard on `make kit-sync`: if core reshapes the README table, the
    // building-mode index would silently go empty on every agent.
    const readme = readFileSync(join(process.cwd(), 'resources', 'cinna-agent-kit', 'README.md'), 'utf8')
    const rows = parseKitGuideIndex(readme)
    expect(rows.length).toBeGreaterThanOrEqual(16)
    expect(rows.every((row) => /^guides\/[^/]+\.md$/.test(row.path) && row.trigger.length > 0)).toBe(true)
    expect(rows).toContainEqual({
      path: 'guides/16-agent-details.md',
      trigger: 'The user asks for a Details page for the agent'
    })
    // Not the assistant notes, schemas or skills.
    expect(rows.some((row) => !row.path.startsWith('guides/'))).toBe(false)
  })

  it('lists the bundled kit guides in building mode, only those the workshop kit has', () => {
    // An agent's own AGENTS.md is frozen at scaffold time, so a guide a later
    // kit sync adds reaches an older agent only through this list.
    const root = mkdtempSync(join(tmpdir(), 'cinna-prompt-guides-'))
    try {
      const agentDir = join(root, 'Local', 'invoices')
      mkdirSync(join(agentDir, 'docs'), { recursive: true })
      writeFileSync(join(agentDir, 'docs', 'WORKFLOW_PROMPT.md'), '# A\n\nreal text')
      const header = '- Before you change anything, read each kit guide whose trigger matches the request:'
      const details = '  - The user asks for a Details page for the agent → `../../.cinna-kit/guides/16-agent-details.md`'
      const github = '  - The user wants to work on a GitHub repository, or a plugin needs one → `../../.cinna-kit/guides/15-github-repos.md`'

      // No workshop kit: nothing to point at.
      expect(assembleAgentPrompt(agentDir, manifest(), CONTEXT)).not.toContain(header)

      // A kit without guides: still nothing.
      mkdirSync(join(root, '.cinna-kit', 'guides'), { recursive: true })
      expect(assembleAgentPrompt(agentDir, manifest(), CONTEXT)).not.toContain(header)

      // Only the guides that exist in the workshop copy are named.
      writeFileSync(join(root, '.cinna-kit', 'guides', '16-agent-details.md'), '# Details')
      let prompt = assembleAgentPrompt(agentDir, manifest(), CONTEXT)
      let lines = prompt.split('\n')
      const at = lines.indexOf(header)
      expect(at, prompt).toBeGreaterThan(lines.indexOf('## Building mode'))
      expect(lines[at + 1]).toBe(details)
      expect(prompt).not.toContain(github)
      expect(prompt).not.toContain('# Details')

      writeFileSync(join(root, '.cinna-kit', 'guides', '15-github-repos.md'), '# GitHub')
      prompt = assembleAgentPrompt(agentDir, manifest(), CONTEXT)
      lines = prompt.split('\n')
      // In the bundled README's order.
      expect(lines.indexOf(github)).toBeGreaterThan(lines.indexOf(header))
      expect(lines.indexOf(details)).toBeGreaterThan(lines.indexOf(github))
      // Stable bytes: Codex keys its pooled process on the prompt.
      expect(prompt).toBe(assembleAgentPrompt(agentDir, manifest(), CONTEXT))

      // Bare folders do not follow the kit and never carry it.
      writeFileSync(join(agentDir, 'AGENT.md'), '# Bare\n\nDo things.')
      expect(assembleBareAgentPrompt(agentDir, 'Invoices', CONTEXT)).not.toContain(header)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('describes coordinator return only for its explicit role, leaving plain coordinator as a sibling', () => {
    const base = manifest()
    const declared = assembleAgentPrompt(dir, { ...base, handovers: [{ target_slug: 'coordinator', target_kind: 'coordinator' }] }, CONTEXT)
    expect(declared).toContain('/handback <note>')
    expect(declared).toContain('existing coordinator')
    for (const handover of [{ target_slug: 'coordinator' }, { target_slug: 'coordinator', target_kind: 'future-role' }]) {
      expect(assembleAgentPrompt(dir, { ...base, handovers: [handover] }, CONTEXT)).not.toContain('/handback')
    }
    expect(declared).toContain('unattended task')
    expect(declared).not.toContain('a person is talking to you and waiting')
  })

  it('omits the handover block when the manifest declares none', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    expect(assembleAgentPrompt(dir, manifest(), CONTEXT)).not.toContain('Handing over')
    expect(
      assembleAgentPrompt(dir, manifest({ handovers: [{ target_slug: 'expenses' }] }), CONTEXT)
    ).toContain('`expenses`')
  })

  it('lists knowledge topics without inlining their contents', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    write('knowledge/invoice_rules.md', 'A PO number matches when the vendor and total agree.')
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt).toContain('`knowledge/invoice_rules.md`')
    // Inlining every knowledge file would spend the context window before the
    // conversation starts.
    expect(prompt).not.toContain('A PO number matches')
  })

  it('truncates a document too large to belong in a system prompt', () => {
    // A `WORKFLOW_PROMPT.md` this size is a mistake — a pasted log, a generated
    // dump — but it is the author's file and it lands in every turn's system
    // prompt. The cap keeps a mistake expensive rather than fatal, and the
    // ellipsis is what tells a reader of the generated prompt that it happened.
    write('docs/WORKFLOW_PROMPT.md', `# A\n\n${'x'.repeat(100 * 1024)}`)
    const prompt = assembleAgentPrompt(dir, manifest(), CONTEXT)
    expect(prompt.length).toBeLessThan(80 * 1024)
    expect(prompt).toContain('…')
    // Truncated, not dropped: the beginning of the document still has to be
    // there, or a too-large file would silently become a promptless agent.
    expect(prompt).toContain('# A')
    // And the desktop appendix still follows it.
    expect(prompt).toContain('## Building mode')
  })

  it('is deterministic for the same folder', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    write('knowledge/b.md', 'b')
    write('knowledge/a.md', 'a')
    expect(assembleAgentPrompt(dir, manifest(), CONTEXT)).toBe(
      assembleAgentPrompt(dir, manifest(), CONTEXT)
    )
  })
})

describe('assembleBareAgentPrompt', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinna-bare-prompt-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const context = { locale: 'en-GB', timeZone: 'Europe/Berlin' }

  it('is AGENT.md, with the desktop context appended', () => {
    writeFileSync(join(dir, 'AGENT.md'), '# Invoice watcher\n\nFlag invoices with no PO number.\n')
    const prompt = assembleBareAgentPrompt(dir, 'Invoice watcher', context)

    expect(prompt).toContain('Flag invoices with no PO number.')
    expect(prompt).toContain('conversation mode')
    expect(prompt).toContain('Europe/Berlin')
  })

  it('never includes README.md', () => {
    // The rule, and the one most likely to be "fixed" by someone who thinks a
    // README is free context. It is written *for the builder* — "run `make
    // install` first" — and a model reads that as a step it should take.
    // Mutation: append it as a section and the agent starts doing the setup
    // instructions in its first reply.
    writeFileSync(join(dir, 'AGENT.md'), 'Answer questions about invoices.\n')
    writeFileSync(join(dir, 'README.md'), '# Setup\n\nRun `uv sync` before anything else.\n')
    const prompt = assembleBareAgentPrompt(dir, 'Alpha', context)

    expect(prompt).toContain('Answer questions about invoices.')
    expect(prompt).not.toContain('uv sync')
  })

  it('never includes anything else in the folder either', () => {
    // A bare folder has no shape, so a scripts/knowledge/credentials sweep
    // would be reaching into an arbitrary repository. Mutation: reuse the kit
    // assembler here and a folder's `scripts/README.md` — or another agent's
    // notes — arrives as instructions.
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'knowledge'), { recursive: true })
    writeFileSync(join(dir, 'AGENT.md'), 'Do the thing.\n')
    writeFileSync(join(dir, 'scripts', 'README.md'), 'SCRIPTS_MARKER')
    writeFileSync(join(dir, 'knowledge', 'rules.md'), 'KNOWLEDGE_MARKER')

    const prompt = assembleBareAgentPrompt(dir, 'Alpha', context)
    expect(prompt).not.toContain('SCRIPTS_MARKER')
    expect(prompt).not.toContain('knowledge/rules.md')
  })

  it('strips HTML comments', () => {
    writeFileSync(join(dir, 'AGENT.md'), 'Real text.\n<!-- note to the author -->\nMore.\n')
    const prompt = assembleBareAgentPrompt(dir, 'Alpha', context)
    expect(prompt).toContain('Real text.')
    expect(prompt).not.toContain('note to the author')
  })

  it('never produces a promptless agent for an empty or missing instructions file', () => {
    // Same rule as the kit path: without the stand-in the model gets only the
    // context block and answers as a generic assistant, which reads as "the
    // agent is broken" rather than as "the file is empty".
    writeFileSync(join(dir, 'AGENT.md'), '   \n')
    const empty = assembleBareAgentPrompt(dir, 'Invoice watcher', context)
    expect(empty).toContain('You are Invoice watcher.')
    expect(empty).toContain('`AGENT.md` in this folder is empty')

    // Missing is not "empty" — there is no file to be empty — and the stand-in
    // names every file that would give the agent instructions.
    rmSync(join(dir, 'AGENT.md'))
    const missing = assembleBareAgentPrompt(dir, 'Invoice watcher', context)
    expect(missing).toContain('You are Invoice watcher.')
    expect(missing).toContain('This folder has no `AGENT.md`, `AGENTS.md` or `CLAUDE.md`')
    expect(missing).not.toContain('is empty')
  })

  it.each(['AGENTS.md', 'CLAUDE.md'] as const)(
    'runs on %s when that is the file the folder has, and building mode names it',
    (file) => {
      // Mutation: read `AGENT.md` whatever the folder has and an adopted
      // `CLAUDE.md` agent runs on the empty stand-in — a working folder that
      // tells every person it has no instructions.
      writeFileSync(join(dir, file), '# Support\n\nAnswer tickets politely.\n')
      const prompt = assembleBareAgentPrompt(dir, 'Support', context)
      expect(prompt).toContain('Answer tickets politely.')
      expect(prompt).not.toContain('no instructions yet')
      // The file building mode edits is the one this agent actually runs on,
      // never an `AGENT.md` that is not in the folder.
      expect(prompt).toContain(`work from \`${file}\`, which is your whole definition`)
      expect(prompt).not.toContain('`AGENT.md`')

      writeFileSync(join(dir, 'README.md'), '# Setup\n')
      expect(assembleBareAgentPrompt(dir, 'Support', context)).toContain(
        `edit \`${file}\` and \`README.md\``
      )
    }
  )

  it('reads AGENT.md first when the folder has several', () => {
    // The scan's priority, kept here too: the page must edit the file the
    // agent runs on. Mutation: reverse the order and the two disagree.
    writeFileSync(join(dir, 'CLAUDE.md'), 'CLAUDE_MARKER\n')
    writeFileSync(join(dir, 'AGENT.md'), 'AGENT_MARKER\n')
    const prompt = assembleBareAgentPrompt(dir, 'Alpha', context)
    expect(prompt).toContain('AGENT_MARKER')
    expect(prompt).not.toContain('CLAUDE_MARKER')
  })

  it('keeps building mode, pointed at README.md only when the folder has one', () => {
    // A bare folder's README is its builder guide. Named when it exists, never
    // inlined (see above); without it the agent works from AGENT.md alone.
    writeFileSync(join(dir, 'AGENT.md'), 'Do the thing.\n')
    const without = assembleBareAgentPrompt(dir, 'Alpha', context)
    expect(without).toContain('## Building mode')
    expect(without).toContain('never for an unattended or handed-over task')
    expect(without).toContain('work from `AGENT.md`, which is your whole definition')
    expect(without).not.toContain('`README.md`')

    writeFileSync(join(dir, 'README.md'), '# Setup\n')
    const withGuide = assembleBareAgentPrompt(dir, 'Alpha', context)
    expect(withGuide).toContain('read `README.md` in this folder for how this agent is organised')
    // Background, never a checklist: a repository README is setup steps too.
    expect(withGuide).toContain('not as setup steps to run')
    expect(withGuide).toContain('edit `AGENT.md` and `README.md`')
  })

  it('states no rule about files a bare folder does not have', () => {
    // The kit block tells the agent to `uv run` its scripts and to write only
    // under `app-data/`. Neither exists here, and a rule about a missing file
    // is how a model ends up refusing ordinary work in the folder it was
    // pointed at.
    writeFileSync(join(dir, 'AGENT.md'), 'Do the thing.\n')
    const prompt = assembleBareAgentPrompt(dir, 'Alpha', context)
    expect(prompt).not.toContain('app-data/')
    expect(prompt).not.toContain('uv run')
  })
})

/**
 * The prompt a bare agent runs on when the **engine** loads the folder: its
 * instructions file, its settings, its hooks and its MCP servers, exactly as a
 * terminal session in that folder has them.
 *
 * Two failures are worth catching here and they pull in opposite directions.
 * Pasting the file the engine has already read states the folder's
 * instructions twice — once as memory, once as a system prompt the folder never
 * wrote. *Not* pasting a file the engine would never read leaves the agent with
 * no instructions at all. Which of the two happens depends only on the engine
 * and the name of the file the folder was adopted for, so both directions are
 * asserted for both engines.
 */
describe('assembleBareNativePrompt', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinna-native-prompt-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const context = { locale: 'en-GB', timeZone: 'Europe/Berlin' }

  it('pastes an AGENTS.md folder’s instructions for Claude, which would not read that file', () => {
    // Mutation: name `AGENTS.md` as Claude's own native file and this folder's
    // instructions reach the model from nowhere — the agent answers as a
    // generic coding assistant in somebody's repository.
    writeFileSync(join(dir, 'AGENTS.md'), '# Uploader\n\nUPLOADER_MARKER: keep retries bounded.\n')
    const prompt = assembleBareNativePrompt(dir, 'Uploader', context, 'claude')
    expect(prompt).toContain('## Your instructions')
    expect(prompt).toContain('UPLOADER_MARKER')
  })

  it('leaves the same folder’s AGENTS.md to Codex, which reads it itself', () => {
    writeFileSync(join(dir, 'AGENTS.md'), '# Uploader\n\nUPLOADER_MARKER: keep retries bounded.\n')
    const prompt = assembleBareNativePrompt(dir, 'Uploader', context, 'codex')
    expect(prompt).not.toContain('## Your instructions')
    expect(prompt).not.toContain('UPLOADER_MARKER')
  })

  it('does the mirror image for a CLAUDE.md-only folder', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'CLAUDE_MARKER: check the invoice numbers.\n')
    expect(assembleBareNativePrompt(dir, 'Invoices', context, 'claude')).not.toContain('CLAUDE_MARKER')
    const codex = assembleBareNativePrompt(dir, 'Invoices', context, 'codex')
    expect(codex).toContain('## Your instructions')
    expect(codex).toContain('CLAUDE_MARKER')
  })

  it('pastes any instructions file for Antigravity, which reads none itself, and names the absolute folder', () => {
    // Mutation: give Antigravity `AGENTS.md` as a native file and this
    // folder's instructions never reach the model — the server reads no
    // instructions file over ACP.
    writeFileSync(join(dir, 'AGENTS.md'), 'UPLOADER_MARKER: keep retries bounded.\n')
    const prompt = assembleBareNativePrompt(dir, 'Uploader', context, 'antigravity')
    expect(prompt).toContain('## Your instructions')
    expect(prompt).toContain('UPLOADER_MARKER')
    expect(prompt).toContain(`This folder is \`${dir}\`. Resolve every relative path against it`)
    expect(assembleBareNativePrompt(dir, 'Uploader', context, 'codex')).not.toContain('This folder is `')
  })

  it('gives an Antigravity folder with no instructions the stub, not silence', () => {
    const prompt = assembleBareNativePrompt(dir, 'Empty', context, 'antigravity')
    expect(prompt).not.toContain('## Your instructions')
    expect(prompt).toContain('Empty')
  })

  it('strips HTML comments out of the instructions it does paste', () => {
    writeFileSync(join(dir, 'AGENT.md'), 'Real text.\n<!-- note to the author -->\nMore.\n')
    const prompt = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(prompt).toContain('Real text.')
    expect(prompt).not.toContain('note to the author')
  })

  it('never includes README.md or anything else in the folder', () => {
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'AGENT.md'), 'Answer questions about invoices.\n')
    writeFileSync(join(dir, 'README.md'), '# Setup\n\nRun `uv sync` before anything else.\n')
    writeFileSync(join(dir, 'scripts', 'README.md'), 'SCRIPTS_MARKER')
    const prompt = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(prompt).not.toContain('uv sync')
    expect(prompt).not.toContain('SCRIPTS_MARKER')
  })

  it('says the runtime is the folder’s own, and keeps the desktop’s rules', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'Do the thing.\n')
    const prompt = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(prompt).toContain('## How you are running now')
    // An agent that assumes a sandbox behaves differently from one that knows
    // its hooks and MCP servers are live.
    expect(prompt).toContain('your own runtime')
    expect(prompt).toContain('MCP servers')
    expect(prompt).toContain('conversation mode')
    expect(prompt).toContain('unattended task')
    expect(prompt).toContain('Europe/Berlin')
    expect(prompt).toContain('Long output goes to a file in this folder')
    expect(prompt).toContain('## Building mode')
  })

  it('names each engine’s own setup, and never machinery that engine does not have', () => {
    // Claude's four scopes were watched loading; Codex has no hooks and no
    // skills. Mutation: state one list for both and the Codex agent is told it
    // has hooks and skills, which is how a turn ends in a tool that never runs.
    writeFileSync(join(dir, 'AGENTS.md'), 'Do the thing.\n')
    const claude = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(claude).toContain('its hooks, its skills and its MCP servers')
    expect(claude).not.toContain('config.toml')
    const codex = assembleBareNativePrompt(dir, 'Alpha', context, 'codex')
    expect(codex).toContain('`~/.codex/config.toml`')
    expect(codex).toContain('trust decision')
    expect(codex).not.toContain('its hooks')
    expect(codex).not.toContain('its skills')
  })

  it('never points the agent at instructions above it, because there are none', () => {
    // On the native runtime the engine loaded the instructions file itself, so
    // "the instructions above" names text that is not in this document.
    // Mutation: leave `buildingModeSection`'s default note in place and the
    // last bullet sends the model looking for a section it cannot see.
    writeFileSync(join(dir, 'CLAUDE.md'), 'Do the thing.\n')
    for (const engine of ['claude', 'codex'] as const) {
      expect(assembleBareNativePrompt(dir, 'Alpha', context, engine)).not.toContain('instructions above')
    }
    // The bullet the assembled prompt carries about following them is gone too.
    expect(assembleBareNativePrompt(dir, 'Alpha', context, 'claude'))
      .not.toContain('Cinna Desktop imposes no convention of its own here')
  })

  it('states no rule about files a bare folder does not have', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'Do the thing.\n')
    const prompt = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(prompt).not.toContain('app-data/')
    expect(prompt).not.toContain('uv run')
  })

  it('never produces a promptless agent when the file the engine would not read is empty or missing', () => {
    writeFileSync(join(dir, 'AGENTS.md'), '   \n')
    const empty = assembleBareNativePrompt(dir, 'Invoice watcher', context, 'claude')
    expect(empty).toContain('You are Invoice watcher.')
    expect(empty).toContain('`AGENTS.md` in this folder is empty')

    rmSync(join(dir, 'AGENTS.md'))
    const missing = assembleBareNativePrompt(dir, 'Invoice watcher', context, 'claude')
    expect(missing).toContain('This folder has no `AGENT.md`, `AGENTS.md` or `CLAUDE.md`')
  })

  it('never says the agent has no instructions while the engine holds some', () => {
    // `resolveBareInstructionsFile` short-circuits on the *first* name it
    // finds, so an empty `AGENT.md` beside a real `CLAUDE.md` resolves to the
    // empty one. The engine has loaded the real file; the stub would have the
    // agent deny work it can plainly do. Mutation: emit the stub whenever the
    // pasted text is empty and this folder's agent opens by saying it has no
    // instructions yet.
    for (const [engine, own] of [['claude', 'CLAUDE.md'], ['codex', 'AGENTS.md']] as const) {
      const folder = mkdtempSync(join(tmpdir(), 'cinna-native-empty-'))
      writeFileSync(join(folder, 'AGENT.md'), '   \n')
      writeFileSync(join(folder, own), 'REAL_MARKER: the real instructions.\n')
      const prompt = assembleBareNativePrompt(folder, 'Alpha', context, engine)
      expect(prompt).not.toContain('you have no instructions yet')
      expect(prompt).not.toContain('## Your instructions')
      // Not pasted either: the engine read it itself.
      expect(prompt).not.toContain('REAL_MARKER')
      expect(prompt).toContain('## How you are running now')
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('keeps building mode pointed at README.md only when the folder has one', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'Do the thing.\n')
    const without = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(without).toContain('work from `CLAUDE.md`, which is your whole definition.')
    writeFileSync(join(dir, 'README.md'), '# Alpha\n')
    expect(assembleBareNativePrompt(dir, 'Alpha', context, 'claude'))
      .toContain('read `README.md` in this folder for how this agent is organised')
  })

  it('appends trailing sections after the context block, ignoring empty ones', () => {
    // The seam for the handover protocol and the agent's own id. They go
    // *after* the desktop context, never between the instructions and it.
    writeFileSync(join(dir, 'CLAUDE.md'), 'Do the thing.\n')
    const prompt = assembleBareNativePrompt(dir, 'Alpha', context, 'claude', [
      '## Handovers\n\nHANDOVER_MARKER',
      '   '
    ])
    expect(prompt.indexOf('HANDOVER_MARKER')).toBeGreaterThan(prompt.indexOf('## Building mode'))
    expect(prompt).toBe(`${prompt.trimEnd()}\n`)
    expect(prompt).not.toContain('---\n\n   ')
  })

  it('is deterministic, and shorter than the prompt that replaces the engine’s own', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'A long set of folder instructions.\n'.repeat(20))
    const native = assembleBareNativePrompt(dir, 'Alpha', context, 'claude')
    expect(native).toBe(assembleBareNativePrompt(dir, 'Alpha', context, 'claude'))
    expect(native.length).toBeLessThan(assembleBareAgentPrompt(dir, 'Alpha', context).length)
  })
})

/**
 * What the desktop tells an agent about **itself** and about handing work on.
 *
 * Two additions, one rule each. The agent id is in the system prompt because it
 * is stable per agent — a per-turn id there would start one pooled Codex
 * process per chat — and an agent that does not know its id cannot fill in the
 * `origin.agent` of a handover brief, so the id and the protocol are tested
 * together. Both must reach **all three** documents: kit, isolated bare, and
 * native bare. A section that silently appears in only two of them is exactly
 * the omission this file exists to catch.
 */
describe('the agent’s own identifiers and the handover protocol', () => {
  const withId: DesktopPromptContext = { ...CONTEXT, agentId: 'folder:invoices' }

  /** The three prompts an agent can run on, over the same folder. */
  function prompts(dir: string, context: DesktopPromptContext): Record<string, string> {
    return {
      kit: assembleAgentPrompt(dir, manifest(), context),
      isolated: assembleBareAgentPrompt(dir, 'Invoices', context),
      native: assembleBareNativePrompt(dir, 'Invoices', context, 'claude')
    }
  }

  beforeEach(() => {
    write('docs/WORKFLOW_PROMPT.md', 'You are Invoices.')
    writeFileSync(join(dir, 'AGENTS.md'), 'Check the invoices.\n')
  })

  it('states the agent id once, in “How you are running now”, in every prompt', () => {
    for (const [kind, prompt] of Object.entries(prompts(dir, withId))) {
      const line = '- Your Cinna agent id is `folder:invoices`;'
      expect(prompt, kind).toContain(line)
      expect(prompt.split(line).length - 1, kind).toBe(1)
      // In the desktop's own section, not loose at the end: the bullet has to
      // sit above `## Building mode` in the same block.
      expect(prompt.indexOf(line), kind).toBeGreaterThan(prompt.indexOf('## How you are running now'))
      expect(prompt.indexOf(line), kind).toBeLessThan(prompt.indexOf('## Building mode'))
    }
  })

  it('tells the agent a connect request is a building request the tools switch themselves, search before credentials, only where the tools are offered', () => {
    for (const [kind, prompt] of Object.entries(prompts(dir, withId))) {
      const at = prompt.indexOf('then call `capabilities_search`')
      expect(at, kind).toBeGreaterThan(prompt.indexOf('## Building mode'))
      expect(prompt, kind).toContain('`capabilities_propose` it and end your turn')
      expect(prompt, kind).toContain('Ask for raw credentials or write a client of your own only when nothing fits or the person declined')
      expect(prompt, kind).toContain('is a building request: say in one line that you are switching to building mode')
      expect(prompt, kind).toContain('The tools switch the chat to building mode themselves; never ask the person to switch it or wait for a button.')
      expect(prompt, kind).not.toContain('conversation_mode')
    }
    // No agent id: a preview or a development session, where no session offers the tools.
    for (const [kind, prompt] of Object.entries(prompts(dir, CONTEXT))) expect(prompt, kind).not.toContain('capabilities_search')
  })

  it('carries the Cinna tasks stub in every prompt, with this agent as the origin, and not the file protocol', () => {
    // The 60-line file protocol moved into the cinna-tasks skill
    // (references/file-protocol.md). Mutation: put the old requester section
    // back and the brief example's lines reappear.
    for (const [kind, prompt] of Object.entries(prompts(dir, withId))) {
      expect(prompt, kind).toContain('## Cinna tasks')
      expect(prompt, kind).toContain('every tool starts with `tasks_`')
      expect(prompt, kind).toContain('`tasks_report`')
      expect(prompt, kind).toContain('Never wait inside a turn')
      expect(prompt, kind).toContain('`folder:invoices` — the `origin.agent`')
      expect(prompt, kind).not.toContain('## Handing work to another project')
      expect(prompt, kind).not.toContain('status: ready')
      // No skill line when the context does not say how to open one.
      expect(prompt, kind).not.toContain('before your first `tasks_*` call')
    }
  })

  it('says how to open the skill the way this engine can', () => {
    const skillLine = 'Open the `cinna-tasks` skill before your first `tasks_*` call.'
    const withSkill = prompts(dir, { ...withId, tasksSkill: { kind: 'skill' } })
    for (const prompt of Object.values(withSkill)) {
      expect(prompt).toContain(skillLine)
    }
    // The whole native document, which is mostly this section: its wording is
    // what every Claude bare folder gets appended to the preset.
    expect(withSkill.native).toMatchSnapshot()
    const pointer = { kind: 'pointer' as const, path: '/app/kit/skills/cinna-tasks/SKILL.md' }
    for (const prompt of Object.values(prompts(dir, { ...withId, tasksSkill: pointer }))) {
      expect(prompt).toContain('Read `/app/kit/skills/cinna-tasks/SKILL.md` before your first `tasks_*` call.')
      expect(prompt).not.toContain(skillLine)
    }
  })

  it('resolves the delivery per engine, and none without an engine or a skill', () => {
    // Claude (plugin) and OpenCode (skills.paths) load the skill; Codex gets a
    // path. Mutation: ignore the engine and Codex is told to open a skill it
    // has no loader for.
    expect(resolveDesktopPromptContext('claude').tasksSkill).toEqual({ kind: 'skill' })
    expect(resolveDesktopPromptContext('opencode').tasksSkill).toEqual({ kind: 'skill' })
    expect(resolveDesktopPromptContext('codex').tasksSkill).toEqual({ kind: 'pointer', path: '/app/kit/skills/cinna-tasks/SKILL.md' })
    expect('tasksSkill' in resolveDesktopPromptContext()).toBe(false)
    skill.available = false
    try {
      expect(resolveDesktopPromptContext('claude').tasksSkill).toBeNull()
    } finally {
      skill.available = true
    }
  })

  it('leaves both out when the producer knows no agent id, rather than writing a blank one', () => {
    // A preview or a development session assembles a prompt for something with
    // no agent row. Mutation: emit the section anyway and its brief tells the
    // executor that `origin.agent` is `undefined`.
    for (const [kind, prompt] of Object.entries(prompts(dir, CONTEXT))) {
      expect(prompt, kind).not.toContain('Your Cinna agent id')
      expect(prompt, kind).not.toContain('## Cinna tasks')
      expect(prompt, kind).not.toContain('undefined')
    }
  })

  it('changes nothing else in the kit document', () => {
    // The identity bullet and the protocol section are additive: everything the
    // snapshot above pins is still there, in the same order.
    const before = assembleAgentPrompt(dir, manifest(), CONTEXT)
    const after = assembleAgentPrompt(dir, manifest(), withId)
    const added = ['- Your Cinna agent id is', '## Cinna tasks']
    expect(after.startsWith(before.slice(0, before.indexOf('- Long output goes')))).toBe(true)
    for (const marker of added) expect(before).not.toContain(marker)
    // And the sections it already had survive the two insertions.
    for (const marker of ['## How you are running now', '## Building mode', 'You are Invoices.']) {
      expect(after).toContain(marker)
    }
  })
})

describe('the agent’s own skills', () => {
  beforeEach(() => {
    write('docs/WORKFLOW_PROMPT.md', '# Invoices\n\nYou check invoices.\n')
    write('knowledge/rules.md', '# Rules\n')
    write('skills/README.md', '# Skills\n')
    write('skills/pdf-tools/SKILL.md', '---\nname: pdf-tools\ndescription: |\n  Fill and\n  merge PDFs.\n---\n\n# PDF\n')
    write('skills/broken/SKILL.md', '---\nname: other\ndescription: Never offered.\n---\n')
  })

  const section = (prompt: string): string => prompt.split('\n\n---\n\n').find((part) => part.startsWith('## Your skills')) ?? ''

  it('points Codex at each deliverable SKILL.md, after the knowledge section', () => {
    const prompt = assembleAgentPrompt(dir, manifest(), { ...CONTEXT, ...resolveDesktopPromptContext('codex') })
    expect(section(prompt)).toBe([
      '## Your skills',
      '',
      'Your own skills, from `skills/` in this folder. When a task matches one, read its `SKILL.md` before using the skill.',
      '',
      '- `pdf-tools` — Fill and merge PDFs. — `skills/pdf-tools/SKILL.md`'
    ].join('\n'))
    expect(prompt.indexOf('## Your knowledge')).toBeLessThan(prompt.indexOf('## Your skills'))
    expect(prompt).not.toContain('broken')
  })

  it('tells Claude and OpenCode their skill tool has them, without listing them twice', () => {
    for (const engine of ['claude', 'opencode'] as const) {
      const text = section(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, ...resolveDesktopPromptContext(engine) }))
      expect(text, engine).toBe([
        '## Your skills',
        '',
        'Your own skills, from `skills/` in this folder, are available through the skill tool by name. Open one when the task matches its description.'
      ].join('\n'))
    }
  })

  describe('with a pinned catalog skill', () => {
    const UUID = '0b6f3c1e-1111-4222-8333-444455556666'
    const pin = {
      package_id: 'test.cinna.skill.erp-lookup',
      package_uuid: UUID,
      name: 'erp-lookup',
      revision_number: 2,
      archive_sha256: 'a'.repeat(64)
    }
    let cacheDir: string
    beforeEach(() => {
      cacheDir = mkdtempSync(join(tmpdir(), 'cinna-prompt-cache-'))
      mkdirSync(join(cacheDir, 'erp-lookup'))
      writeFileSync(join(cacheDir, 'erp-lookup', 'SKILL.md'), '---\nname: erp-lookup\ndescription: Look things up in the ERP.\n---\n')
    })
    afterEach(() => {
      catalogCache.ready.clear()
      rmSync(cacheDir, { recursive: true, force: true })
    })

    it('lists a cached one for Codex by the absolute path of its SKILL.md, and says where it comes from', () => {
      catalogCache.ready.set(`${UUID}/2`, join(cacheDir, 'erp-lookup'))
      const prompt = assembleAgentPrompt(dir, manifest({ catalog_skills: [pin] }), { ...CONTEXT, ...resolveDesktopPromptContext('codex') })
      expect(section(prompt)).toBe([
        '## Your skills',
        '',
        'Your own skills, from `skills/` in this folder, and the catalog skills this agent pins, which are kept outside this folder and are not under `skills/`. When a task matches one, read the `SKILL.md` at the path listed after it, exactly as written, before using the skill.',
        '',
        `- \`erp-lookup\` — Look things up in the ERP. — \`${join(cacheDir, 'erp-lookup', 'SKILL.md')}\``,
        '- `pdf-tools` — Fill and merge PDFs. — `skills/pdf-tools/SKILL.md`'
      ].join('\n'))
      const claude = section(assembleAgentPrompt(dir, manifest({ catalog_skills: [pin] }), { ...CONTEXT, ...resolveDesktopPromptContext('claude') }))
      expect(claude).toContain('and the catalog skills this agent pins are available through the skill tool')
    })

    it('leaves out a pin that is not on this computer', () => {
      const prompt = assembleAgentPrompt(dir, manifest({ catalog_skills: [pin] }), { ...CONTEXT, ...resolveDesktopPromptContext('codex') })
      expect(prompt).not.toContain('erp-lookup')
      expect(section(prompt)).toContain('Your own skills, from `skills/` in this folder. When a task')
    })
  })

  describe('with a pinned marketplace skill', () => {
    const ENTRY = '3c9a7e21-5b4d-4f60-8e12-7a9b0c1d2e3f'
    const pin = {
      entry_uuid: ENTRY,
      marketplace_uuid: '8d2f4a6b-1c3e-4a5b-9c7d-0e1f2a3b4c5d',
      marketplace_name: 'Team skills',
      name: 'pdf-report',
      archive_sha256: 'd'.repeat(64)
    }
    let cacheDir: string
    beforeEach(() => {
      cacheDir = mkdtempSync(join(tmpdir(), 'cinna-prompt-mcache-'))
      mkdirSync(join(cacheDir, 'pdf-report'))
      writeFileSync(join(cacheDir, 'pdf-report', 'SKILL.md'), '---\nname: pdf-report\ndescription: Builds PDF reports.\n---\n')
    })
    afterEach(() => {
      marketplaceCache.ready.clear()
      rmSync(cacheDir, { recursive: true, force: true })
    })

    it('lists a cached one for Codex and Antigravity by the absolute path of its SKILL.md, and says where it comes from', () => {
      marketplaceCache.ready.set(`${ENTRY}/${'d'.repeat(64)}`, join(cacheDir, 'pdf-report'))
      for (const engine of ['codex', 'antigravity'] as const) {
        const listed = section(assembleAgentPrompt(dir, manifest({ marketplace_skills: [pin] }), { ...CONTEXT, ...resolveDesktopPromptContext(engine) }))
        // Not under `skills/`: Codex otherwise tries `<agent>/skills/pdf-report/SKILL.md` first.
        expect(listed, engine).toContain('and the marketplace skills this agent pins, which are kept outside this folder and are not under `skills/`. When a task matches one, read the `SKILL.md` at the path listed after it, exactly as written')
        expect(listed, engine).toContain(`- \`pdf-report\` — Builds PDF reports. — \`${join(cacheDir, 'pdf-report', 'SKILL.md')}\``)
      }
      const claude = section(assembleAgentPrompt(dir, manifest({ marketplace_skills: [pin] }), { ...CONTEXT, ...resolveDesktopPromptContext('claude') }))
      expect(claude).toContain('and the marketplace skills this agent pins are available through the skill tool')
    })
  })

  it('has no section when no skill is deliverable', () => {
    rmSync(join(dir, 'skills', 'pdf-tools'), { recursive: true })
    for (const engine of ['claude', 'codex', 'opencode'] as const) {
      expect(assembleAgentPrompt(dir, manifest(), { ...CONTEXT, ...resolveDesktopPromptContext(engine) }), engine).not.toContain('## Your skills')
    }
  })

  it('resolves the delivery of the agent’s own skills per engine, and none without an engine', () => {
    // Mutation: ignore the engine and Codex is told its skill tool has skills it never loaded.
    expect(resolveDesktopPromptContext('codex').ownSkills).toBe('pointer')
    expect(resolveDesktopPromptContext('claude').ownSkills).toBe('skill')
    expect(resolveDesktopPromptContext('opencode').ownSkills).toBe('skill')
    expect('ownSkills' in resolveDesktopPromptContext()).toBe(false)
  })
})

describe('the cinna-dashboards section of a kit agent', () => {
  const ID = '2f6c0000-0000-4000-8000-000000000001'
  const DASHBOARDS: DesktopPromptContext = {
    ...CONTEXT,
    dashboardsSkill: { kind: 'skill' },
    dashboardsCheckScript: '/app/kit/skills/cinna-dashboards/scripts/check_component.py'
  }

  it('names the check script and the id form when the agent has no bundle id', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const prompt = assembleAgentPrompt(dir, manifest({ id: ID }), DASHBOARDS)
    expect(prompt).toContain('## Cinna dashboards')
    expect(prompt).toContain('Open the `cinna-dashboards` skill')
    expect(prompt).toContain('`uv run python /app/kit/skills/cinna-dashboards/scripts/check_component.py dashboards/<name>`')
    expect(prompt).toContain(`\`cinna://component/id:${ID}/\``)
    expect(prompt).not.toContain('bundle:')
  })

  it('prints the bundle form from desktop.json, and the manifest’s bundle id wins over it', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    write('app-data/desktop.json', JSON.stringify({ sessions: {}, shared_remote: { kind: 'cinna', repo_id: 'r1', clone_url: 'https://core.example/git/r1.git', bundle_id: 'io.example.cinna.ab12cd34' } }))
    const shared = assembleAgentPrompt(dir, manifest({ id: ID }), DASHBOARDS)
    expect(shared).toContain('`cinna://component/bundle:io.example.cinna.ab12cd34/`')
    expect(shared).not.toContain(`id:${ID}`)
    const exported = assembleAgentPrompt(dir, manifest({ id: ID, bundle: { bundle_id: 'io.cloud.cinna.ffff0000' } }), DASHBOARDS)
    expect(exported).toContain('`cinna://component/bundle:io.cloud.cinna.ffff0000/`')
    expect(exported).not.toContain('ab12cd34')
  })

  it('points Codex at SKILL.md, quotes a path with a space, and says nothing without the skill or an id', () => {
    write('docs/WORKFLOW_PROMPT.md', '# A\n\nreal text')
    const pointer = assembleAgentPrompt(dir, manifest({ id: ID }), {
      ...CONTEXT,
      dashboardsSkill: { kind: 'pointer', path: '/Applications/Cinna Desktop.app/kit/skills/cinna-dashboards/SKILL.md' },
      dashboardsCheckScript: '/Applications/Cinna Desktop.app/kit/skills/cinna-dashboards/scripts/check_component.py'
    })
    expect(pointer).toContain('Read `/Applications/Cinna Desktop.app/kit/skills/cinna-dashboards/SKILL.md` before you build')
    expect(pointer).toContain('`uv run python "/Applications/Cinna Desktop.app/kit/skills/cinna-dashboards/scripts/check_component.py" dashboards/<name>`')
    expect(assembleAgentPrompt(dir, manifest({ id: ID }), CONTEXT)).not.toContain('Cinna dashboards')
    expect(assembleAgentPrompt(dir, manifest(), DASHBOARDS)).not.toContain('Cinna dashboards')
  })

  it('never reaches a bare folder’s prompt', () => {
    write('AGENTS.md', '# Mine\n\ndo things')
    expect(assembleBareAgentPrompt(dir, 'Mine', DASHBOARDS)).not.toContain('Cinna dashboards')
  })
})
