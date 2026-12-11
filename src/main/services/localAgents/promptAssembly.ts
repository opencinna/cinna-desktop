import { isCoordinatorHandover } from '../../../shared/kit/handovers'
import { cinnaTasksSection, type CinnaTasksSkillDelivery, type CinnaToolCalls } from '../../../shared/handovers'
/**
 * The system prompt a folder agent runs on.
 *
 * The folder already contains everything the agent needs to know; it is just
 * spread across the files the kit teaches an author to write. This assembles
 * them into one document — the same move the cloud makes when it writes an
 * `AGENTS.md` into a runtime directory — and appends the part only the desktop
 * knows: that this is a conversation, on this machine, under these rules.
 *
 * The generated file is written **beside the engine config in the app data
 * directory**, never into the agent folder. Writing a generated file into the
 * user's folder would put a third writer into a tree that already has three
 * (Invariant 2), and it would travel to the cloud on publish.
 *
 * ## Why the HTML comments are stripped
 *
 * The kit's templates carry their author guidance in `<!-- … -->` blocks
 * addressed to *the person writing the agent* — "Replace every placeholder
 * below", "Numbered steps. For each: the exact command…". Markdown hides them
 * from a reader, so an author leaves them in place while filling the sections
 * around them. Fed to the model verbatim they read as instructions to the
 * agent, which is how a freshly scaffolded agent ends up answering with the
 * template's own worked example about invoices. Stripping them is therefore
 * not a liberty taken with the user's text — it is reading the kit's own
 * convention correctly.
 */

import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { CinnaAgentManifest } from '../../../shared/kit/manifest'
import {
  BARE_AGENT_INSTRUCTION_FILES,
  BARE_AGENT_README_FILE,
  bareInstructionsFileList,
  type BareInstructionsFile
} from '../../../shared/localAgents'
import { resolveBareInstructionsFile } from './externalScan'
import { tasksSkillDeliveryFor, type TasksSkillEngine } from '../tasksSkillService'
import { artifactsFolderRole, artifactsSkillDeliveryFor, cinnaArtifactsSection, type ArtifactsSkillDelivery } from '../artifacts/artifactsSkill'
import { messagesSendOffered } from '../messages/messagesPromptGate'
import { agentReferencePrefix, cinnaDashboardsSection, dashboardsSkillDeliveryFor, dashboardsSkillInfo, type DashboardsSkillDelivery } from '../dashboards/dashboardsSkill'
import { dashboardDesignGuide, type DashboardDesignGuide } from '../dashboards/designPack'
import { desktopStateService } from './desktopStateService'
import { deliverableSkills } from '../../kit/skills'
import { deliveredSkillRows } from '../pluginSkills'
import { getBundledContractDir } from '../../kit/contractStore'

/** Longest any one included document may be. A guard, not a design limit. */
const MAX_SECTION_BYTES = 64 * 1024

/** Deepest the knowledge listing walks. Topics are files, not a filesystem. */
const KNOWLEDGE_MAX_DEPTH = 3

/** Most knowledge topics to list. Beyond this the list stops being a list. */
const MAX_KNOWLEDGE_TOPICS = 200

/** A kit folder's guide for an assistant working *on* the agent. */
const KIT_BUILDER_GUIDE_FILE = 'AGENTS.md'

/**
 * The kit's notes on building inside Cinna Desktop, relative to a workshop
 * root: never `kit.py refresh`, test through the real agent, `desktop.json` is
 * the app's. Codex without a git repository treats the agent folder as the
 * project and never loads the workshop's `AGENTS.md`, which is the only other
 * place these rules reach the model.
 */
const KIT_DESKTOP_NOTES = ['.cinna-kit', 'assistants', 'cinna-desktop.md'] as const

/** Ancestors searched for the notes. Agents live at `<root>/Local/<slug>`. */
const KIT_DESKTOP_NOTES_MAX_ANCESTORS = 3

export interface DesktopPromptContext {
  /** BCP-47 tag from the OS, e.g. `en-GB`. */
  locale: string
  /** IANA zone from the OS, e.g. `Europe/Berlin`. */
  timeZone: string
  /**
   * The agent's own Cinna id, when the producer knows it.
   *
   * **Stable per agent**, which is the whole reason it may live in a system
   * prompt at all: Codex keys its pooled process on the prompt bytes, so a
   * per-turn value here would start a new process every turn. The per-turn ids
   * — chat and task — travel in the wire-only turn header instead
   * (`threadContextService.buildTurnHeader`).
   *
   * Optional because two callers assemble prompts for something that has no
   * agent row (a preview, a development session); without it the identity line
   * and the handover protocol are left out rather than written blank.
   */
  agentId?: string
  /**
   * How this engine's agent opens the `cinna-tasks` skill, or null/absent
   * when there is none to open — the Cinna tasks section then leaves its
   * delivery line out. Stable per engine and per build, so it may live here.
   */
  tasksSkill?: CinnaTasksSkillDelivery | null
  /**
   * How this engine's agent opens `cinna-artifacts`, or null/absent while the
   * active profile's instance keeps no artifacts — then the prompt says
   * nothing about them.
   */
  artifactsSkill?: ArtifactsSkillDelivery | null
  /**
   * The kit's `artifacts` folder (layout role, contract 1.13.0+) where a kit
   * agent builds what it publishes — a second writable place beside
   * `app-data/`, which is never published. Only with `artifactsSkill`.
   */
  artifactsFolder?: string | null
  /**
   * The session's profile can send user messages (its core advertises
   * `messages >= 1`), so a folder agent's own session is offered
   * `messages_send`; the prompt then carries its one line. Absent/false says
   * nothing about it.
   */
  messagesSend?: boolean
  /**
   * How this engine's agent opens `cinna-dashboards`, or null/absent when this
   * build has no skill. No profile gate: a desktop feature, for every kit
   * agent. Only the kit assembler ({@link assembleAgentPrompt}) uses it.
   */
  dashboardsSkill?: DashboardsSkillDelivery | null
  /** The bundled `check_component.py`, absolute. Only with `dashboardsSkill`. */
  dashboardsCheckScript?: string | null
  /** The desktop's dashboard design pack guide and example, absolute. Only with `dashboardsSkill`. */
  dashboardsDesign?: DashboardDesignGuide | null
  /**
   * How this engine's agent reaches its **own** skills, when the producer
   * names the engine: `skill` where the engine loads them itself (Claude
   * through the per-agent plugin, OpenCode through `skills.paths`), `pointer`
   * where it is pointed at each `SKILL.md` (Codex). Absent reads as `pointer`
   * — the listing is true on every engine.
   */
  ownSkills?: 'skill' | 'pointer'
  /**
   * The pin names of the plugins the agent turned off on this computer
   * (`agent_addon_off`): their skills are not listed, as if not pinned. Set by
   * the callers from the store, so this module stays a function of its inputs.
   */
  pluginsOff?: ReadonlySet<string>
  /**
   * How the credentials section reaches the agent: `inline`, the rule and
   * `credentials/README.md` pasted in, or `pointer`, one line naming the file.
   * Antigravity is `pointer`: its instructions travel in the first prompt,
   * where Google's filter refuses a prompt dense with credential and `.env`
   * wording (the inline section tipped every new chat into a refusal). Absent
   * reads as `inline`.
   */
  credentials?: 'inline' | 'pointer'
  /**
   * Credentials Lock is on for this agent (round 2, R6): the credentials section tells it to ask
   * the user to enter values in Cinna, never to edit files in `credentials/`. Set by the callers
   * from the agent's setting (userData, not the folder), so this module stays a function of its
   * inputs. Absent reads as off.
   */
  credentialsLocked?: boolean
  /**
   * With {@link credentialsLocked}: the filenames of the Secret files the lock keeps for this
   * agent (its attached local `file` records), listed after the rule. Absent or empty lists none.
   */
  credentialsLockedFiles?: string[]
  /**
   * How the model calls the `tasks_*` tools; absent reads as `direct`. Only
   * the OpenCode config source sets `codeMode`. Stable per engine, so it may
   * live in the prompt.
   */
  cinnaCalls?: CinnaToolCalls
}

/** True when `path` is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Read a text file, or null when it is missing, unreadable or a directory. */
function readTextFile(path: string): string | null {
  try {
    if (!statSync(path).isFile()) return null
    const text = readFileSync(path, 'utf8')
    return text.length > MAX_SECTION_BYTES ? `${text.slice(0, MAX_SECTION_BYTES)}\n…` : text
  } catch {
    return null
  }
}

/**
 * The kit's desktop notes as a POSIX path relative to `agentDir`
 * (`../../.cinna-kit/assistants/cinna-desktop.md` for an agent in a workshop),
 * from the nearest of up to {@link KIT_DESKTOP_NOTES_MAX_ANCESTORS} ancestors
 * that has them; null when none does. Only an existing file is ever named.
 */
function kitDesktopNotesPath(agentDir: string): string | null {
  let dir = resolve(agentDir)
  for (let level = 0; level < KIT_DESKTOP_NOTES_MAX_ANCESTORS; level++) {
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
    const notes = join(dir, ...KIT_DESKTOP_NOTES)
    if (isFile(notes)) return relative(resolve(agentDir), notes).split(sep).join('/')
  }
  return null
}

/** A guide row of the kit's `README.md` index: its kit-relative path and its trigger. */
export interface KitGuideRow {
  /** `guides/16-agent-details.md`, relative to the kit root. */
  path: string
  /** The "Read when" cell, without its closing full stop. */
  trigger: string
}

/** A `| \`guides/<file>.md\` | <trigger> |` row of the kit index table. */
const KIT_GUIDE_ROW = /^\|\s*`(guides\/[^`|]+\.md)`\s*\|\s*(.+?)\s*\|\s*$/

/**
 * The guide rows of a kit `README.md`, in their order. Only `guides/*` rows:
 * the `assistants/` notes are picked by the desktop itself, and the schema,
 * protocol and template rows are for host implementers, not a builder.
 */
export function parseKitGuideIndex(readme: string): KitGuideRow[] {
  const rows: KitGuideRow[] = []
  for (const line of readme.split('\n')) {
    const match = KIT_GUIDE_ROW.exec(line.trim())
    if (!match) continue
    rows.push({ path: match[1], trigger: match[2].replace(/\.$/, '') })
  }
  return rows
}

/** The bundled kit's guide rows, parsed once per process and bundle path. */
let bundledGuideIndexMemo: { dir: string; rows: KitGuideRow[] } | null = null

/**
 * The guide index of the kit **bundled with this build** — the copy every app
 * update replaces — so a guide a kit sync adds reaches every existing agent on
 * its next turn, where a line added to the agent template reaches only folders
 * scaffolded after it. Empty when the bundle cannot be read: the prompt then
 * goes without the index rather than failing.
 */
function bundledKitGuideIndex(): KitGuideRow[] {
  let dir: string
  try {
    dir = getBundledContractDir()
  } catch {
    return []
  }
  if (bundledGuideIndexMemo?.dir !== dir) {
    const readme = readTextFile(join(dir, 'README.md'))
    bundledGuideIndexMemo = { dir, rows: readme ? parseKitGuideIndex(readme) : [] }
  }
  return bundledGuideIndexMemo.rows
}

/**
 * The bundled kit's guide index as `trigger → path` lines, each path relative to
 * `agentDir` and named only when that guide exists in the nearest of up to
 * {@link KIT_DESKTOP_NOTES_MAX_ANCESTORS} ancestors' `.cinna-kit/` — the copy
 * the model can actually open. A kit the user downloaded without a guide never
 * gets a pointer to it. Empty when no ancestor has a kit.
 */
function kitGuideIndexLines(agentDir: string): string[] {
  const rows = bundledKitGuideIndex()
  if (rows.length === 0) return []
  const agent = resolve(agentDir)
  let dir = agent
  for (let level = 0; level < KIT_DESKTOP_NOTES_MAX_ANCESTORS; level++) {
    const parent = dirname(dir)
    if (parent === dir) return []
    dir = parent
    const kit = join(dir, KIT_DESKTOP_NOTES[0])
    if (!isDirectory(kit)) continue
    return rows
      .filter((row) => isFile(join(kit, ...row.path.split('/'))))
      .map((row) => {
        const rel = relative(agent, join(kit, ...row.path.split('/'))).split(sep).join('/')
        return `  - ${row.trigger} → \`${rel}\``
      })
  }
  return []
}

/** True when `path` is a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Remove HTML comments and collapse the blank runs they leave behind.
 *
 * Deliberately tolerant of an unterminated `<!--`: a half-written comment at
 * the end of a document is a state an author's file is genuinely in while they
 * are typing, and the alternative — leaving the opener and everything after it
 * — puts the tail of the document into the prompt as an instruction.
 */
export function stripHtmlComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*$/, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Every `.md` under `knowledge/`, as agent-relative POSIX paths.
 *
 * The *list* is what goes into the prompt, not the contents: knowledge is
 * reference material the agent reads when it needs it, and inlining a folder of
 * business rules into every turn's system prompt is how a context window is
 * spent before the conversation starts.
 */
export function listKnowledgeTopics(agentDir: string): string[] {
  const root = join(agentDir, 'knowledge')
  const out: string[] = []

  const walk = (dir: string, depth: number): void => {
    if (out.length >= MAX_KNOWLEDGE_TOPICS) return
    // Explicitly typed: `ReturnType<typeof readdirSync>` resolves to the Buffer
    // overload, which types `entry.name` as a Buffer and makes every string
    // comparison below a type error with a misleading message.
    let entries: Dirent<string>[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_KNOWLEDGE_TOPICS) return
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < KNOWLEDGE_MAX_DEPTH) walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      // `knowledge/README.md` explains the folder to a human author; it is not
      // a topic, and listing it sends the agent to read about itself.
      if (dir === root && entry.name.toLowerCase() === 'readme.md') continue
      out.push(relative(agentDir, full).split(sep).join('/'))
    }
  }

  walk(root, 0)
  return out
}

/**
 * The agent's deliverable skills — its own (`skills/<name>/SKILL.md`) and the
 * pinned catalog and marketplace skills whose copy is cached — or nothing.
 *
 * Claude gets them through the per-agent plugin and OpenCode through
 * `skills.paths`, so their prompt only says the skill tool has them — listing
 * them again would double what the engine already tells the model. Codex has
 * no skill loader: it gets the list, each with the file to read first — the
 * agent-relative path of an own skill, the absolute path of a cached pinned one.
 */
function skillsSection(agentDir: string, manifest: CinnaAgentManifest, context: DesktopPromptContext): string | null {
  const skills = deliverableSkills(deliveredSkillRows(agentDir, manifest, context.pluginsOff))
  if (skills.length === 0) return null
  const kinds = [
    skills.some((skill) => skill.source === 'catalog') ? 'catalog' : null,
    skills.some((skill) => skill.source === 'marketplace') ? 'marketplace' : null
  ].filter((kind): kind is string => kind !== null)
  const pinnedParts = [
    kinds.length > 0 ? `the ${kinds.join(' and ')} skills this agent pins` : null,
    skills.some((skill) => skill.source === 'plugin') ? 'the skills of the plugins it pins' : null
  ].filter((part): part is string => part !== null)
  const pinned = pinnedParts.length > 0 ? pinnedParts.join(' and ') : null
  if (context.ownSkills === 'skill') {
    return [
      '## Your skills',
      '',
      pinned
        ? `Your own skills, from \`skills/\` in this folder, and ${pinned} are available through the skill tool by name. Open one when the task matches its description.`
        : 'Your own skills, from `skills/` in this folder, are available through the skill tool by name. Open one when the task matches its description.'
    ].join('\n')
  }
  return [
    '## Your skills',
    '',
    pinned
      // A pinned skill's copy is cached outside the folder: say so, or the model looks for it under `skills/` first.
      ? `Your own skills, from \`skills/\` in this folder, and ${pinned}, which are kept outside this folder and are not under \`skills/\`. When a task matches one, read the \`SKILL.md\` at the path listed after it, exactly as written, before using the skill.`
      : 'Your own skills, from `skills/` in this folder. When a task matches one, read its `SKILL.md` before using the skill.',
    '',
    ...skills.map((skill) => `- \`${skill.name}\` — ${skill.description.replace(/\s+/g, ' ')} — \`${skill.path}\``)
  ].join('\n')
}

/** The handover block, from the manifest's declared sibling delegations. */
function handoverSection(manifest: CinnaAgentManifest): string | null {
  const handovers = Array.isArray(manifest.handovers) ? manifest.handovers : []
  const siblings = handovers.filter((handover) => handover?.target_kind === undefined &&
    typeof handover?.target_slug === 'string' && handover.target_slug !== '')
  const coordinator = handovers.some(isCoordinatorHandover)
  if (!siblings.length && !coordinator) return null
  const sections = ['## Handing over', '']
  if (siblings.length) {
    sections.push('These sibling agents handle work that is not yours. When a request belongs to one of them, say so and name it rather than attempting it yourself.', '',
      ...siblings.map((handover) => `- \`${handover.target_slug}\`${typeof handover.description === 'string' && handover.description.trim() ? ` — ${handover.description.trim()}` : ''}`))
  }
  if (coordinator) sections.push('',
    'When a Cinna task coordinator has handed this task to you, you may return a note after completing your work: end your answer with a standalone `/handback <note>` line (at most 4000 characters). The note should say what you did, verified, and left open. This returns to that existing coordinator; it does not finish the whole task or authorize another agent. In an ordinary conversation this marker has no control effect. Ask any necessary human question before returning the task.')
  return sections.join('\n')
}

/**
 * The agent's own id, as one bullet of "How you are running now".
 *
 * An agent that does not know its id cannot fill in `origin.agent` of a
 * handover brief, and cannot answer another agent that asks who it is. Left
 * out entirely when the producer did not pass one: a bullet saying the id is
 * `undefined` is worse than no bullet.
 */
function agentIdBullets(context: DesktopPromptContext): string[] {
  return context.agentId
    ? [`- Your Cinna agent id is \`${context.agentId}\`; use it when another agent or a file protocol asks who you are.`]
    : []
}

/**
 * The Cinna tasks stub as its own section, or nothing.
 *
 * Both folder kinds get it, on every engine: a kit agent is a requester too
 * (§3.8). It names the agent's id for `origin.agent`, so a context without one
 * gets no section — the same rule as {@link agentIdBullets}. The protocol
 * itself is in the `cinna-tasks` skill; the section says how to open it.
 */
function handoverSections(context: DesktopPromptContext): string[] {
  return context.agentId
    ? [cinnaTasksSection(context.agentId, context.tasksSkill ?? null, context.cinnaCalls), ...cinnaArtifactsSection(context.artifactsSkill ?? null)]
    : []
}

/**
 * Building mode: the person asked to change the agent, so this conversation
 * becomes the build session.
 *
 * A local agent is something its user builds and uses in the same breath —
 * "you got the rebate wrong, add that to your workflow" is the ordinary next
 * message after a wrong answer. The rule this replaced refused exactly that
 * and sent the user to another assistant, turning the one person entitled to
 * change the agent away from the window they were already in. So the request
 * *is* the decision: no confirmation is asked, and the mode sticks for the rest
 * of the conversation, because refining an agent is several rounds of change
 * and try.
 *
 * What stays out is the case the old rule existed for: an agent that decides
 * **by itself** that it is the builder, or an unattended task asking for a
 * change nobody is there to see. Neither switches. On OpenCode the identity
 * files still ask (`configGenerator.ts`, `IDENTITY_FILES`), and that — not this
 * text — is the control; Claude and Codex have only this text.
 *
 * The last line matters on every engine: the system prompt was assembled before
 * the agent's own edits, so within a turn the edited file, not the prompt, is
 * what holds.
 *
 * `guide` finishes the "say you are switching, then …" sentence and names a
 * builder document only when the folder has one: a rule that points at a
 * missing file is how a model ends up refusing the work. `desktopNotes` is the
 * same rule for the kit's desktop notes: a path only when the file exists.
 */
function buildingModeSection(
  guide: string,
  editable: string,
  /**
   * How the agent's own instructions reached it, for the last bullet. The
   * default is true of every assembled prompt: the document the model is
   * reading *is* the pre-edit copy. A bare folder on its native runtime has no
   * instructions "above" — the engine loaded the file itself — so that path
   * says so instead of pointing at text that is not there.
   */
  memoryNote = 'the instructions above were read before your edits',
  /** Agent-relative path of the kit's desktop notes, when the workshop has them. */
  desktopNotes: string | null = null,
  /**
   * The kit's guide index ({@link kitGuideIndexLines}), kit agents only. Inlined
   * rather than left behind the kit `README.md` hop: an agent's own `AGENTS.md`
   * is frozen at scaffold time, so for an older folder this list is the only
   * place a newly synced guide is named.
   */
  kitGuides: string[] = []
): string[] {
  return [
    '## Building mode',
    '',
    'When the person asks you to change how you work — correct an answer for next time, add a trigger or a step, fix or add a script, extend what you do — switch to **building mode** and make the change yourself. The request is their decision to build you: do not refuse it, do not ask them to confirm it, and do not send them to another tool.',
    '',
    '- Only a person\'s request switches you. Never switch on your own initiative, and never for an unattended or handed-over task.',
    `- Say in one line that you are switching to building mode, then ${guide}`,
    ...(desktopNotes
      ? [
          `- Before you build, read \`${desktopNotes}\`: it covers what is different about building inside Cinna Desktop, and where it and the kit disagree, it wins.`
        ]
      : []),
    ...(kitGuides.length > 0
      ? [
          '- Before you change anything, read each kit guide whose trigger matches the request:',
          ...kitGuides
        ]
      : []),
    `- In building mode you may edit ${editable}. Say which files you changed.`,
    `- Stay in building mode for the rest of this conversation: the person may keep refining you and trying the result. When they ask for your actual job, do it the way your edited files now say — ${memoryNote}.`
  ]
}

/**
 * Building mode's capability rule (capability discovery D4): search the
 * addons before asking for credentials or writing a client, propose and stop.
 * Only where the `capabilities_*` tools are offered — a folder agent's own
 * session, which is where its id is known (as for the Cinna tasks section).
 */
function capabilitiesBullets(context: DesktopPromptContext): string[] {
  if (!context.agentId) return []
  return [
    '- A request to connect a system or add a capability ("connect to our company ERP") is a building request: say in one line that you are switching to building mode, then call `capabilities_search`. When the work needs access to a system or a tool you do not have, call it before anything else. If a result fits, `capabilities_propose` it and end your turn. Ask for raw credentials or write a client of your own only when nothing fits or the person declined. The tools switch the chat to building mode themselves; never ask the person to switch it or wait for a button.'
  ]
}

/** The prompt line of `messages_send` (user messages, "Wording to ship"). */
export const MESSAGES_SEND_PROMPT_LINE =
  "When the user explicitly asks you to send, share or forward something to a person, use Cinna's `messages_send` tool; if it isn't listed, search for `messages_send`. Only a request to send, share, forward, message or email counts: a request to prepare something, get someone up to speed or make sure they have what they need does not. Never call it on your own initiative."

/**
 * `messages_send`'s line, a paragraph of its own ahead of building mode
 * (inside it, a model read the line as a building rule). Only where the tool
 * is offered: a folder agent's own session — where its id is known — on a
 * profile whose core carries messages.
 */
function messagesSendBullets(context: DesktopPromptContext): string[] {
  return context.messagesSend && context.agentId ? [`- ${MESSAGES_SEND_PROMPT_LINE}`, ''] : []
}

/**
 * What only the desktop knows: how this local turn receives requests and
 * asks for human input, what this machine's rules are, and when the
 * conversation may turn into building the agent.
 *
 * The `app-data/` rule is scoped to conversation mode, since building a kit
 * agent means editing `docs/`, `scripts/` and the manifest. The kit folder's own
 * `AGENTS.md` routes on the same two roles — Builder when the user asks to
 * change the agent — so building mode hands over to it where it exists, and
 * names the kit's desktop notes where the workshop carries them.
 */
function desktopContextSection(agentDir: string, context: DesktopPromptContext): string {
  const guide = isFile(join(agentDir, KIT_BUILDER_GUIDE_FILE))
    ? `read \`${KIT_BUILDER_GUIDE_FILE}\` in this folder and follow it — it is the guide to building this agent.`
    : 'keep your definition coherent: `docs/WORKFLOW_PROMPT.md` is what you do, `scripts/README.md` catalogues every script, and `cinna-agent.json` describes you truthfully.'
  return [
    '## How you are running now',
    '',
    'You are running locally, inside Cinna Desktop, and you start in **conversation mode**. Reply to the current request. It may come from a person or an unattended task; request human input through the available question or permission mechanism when needed, and do not assume a person is watching.',
    '',
    `- Run scripts from the agent folder with \`uv run scripts/<name>.py\`, never a bare \`python\`.`,
    context.artifactsSkill && context.artifactsFolder
      ? `- In conversation mode, write files only under \`app-data/\`, and build anything you will publish as an artifact under \`${context.artifactsFolder}/<name>/\` (\`app-data/\` is never published). Everything else in this folder is your definition, and may be open in an editor right now.`
      : '- In conversation mode, write files only under `app-data/`. Everything else in this folder is your definition, and may be open in an editor right now.',
    '- Never print, echo or log a credential value, and never read `credentials/.env` yourself — the scripts do that.',
    `- The user's locale is ${context.locale} and their time zone is ${context.timeZone}. Format dates, times and numbers the way they would expect, and read a bare date as being in that zone.`,
    '- Long output goes to a file under `app-data/storage/` with a short summary in your reply, not into the reply itself.',
    ...agentIdBullets(context),
    '',
    ...messagesSendBullets(context),
    ...buildingModeSection(
      guide,
      'whatever in this folder the change needs — `docs/`, `scripts/`, `knowledge/`, `config/`, `cinna-agent.json`, `pyproject.toml` — but never `app-data/desktop.json`, which belongs to Cinna Desktop',
      undefined,
      kitDesktopNotesPath(agentDir),
      kitGuideIndexLines(agentDir)
    ),
    ...capabilitiesBullets(context),
    // A folder whose manifest or command catalog fails validation still runs
    // (`folderReadinessBlocksTurn`); its findings are shown beside the person's
    // message box. A manifest that does not parse at all is the exception.
    '- Keep `cinna-agent.json` and `docs/CLI_COMMANDS.yaml` valid. A validation failure is shown to the person next to their message box until it is fixed; a `cinna-agent.json` that is not valid JSON stops your next turn, and the person cannot ask you to fix it.'
  ].join('\n')
}

/** The credentials section's line for an agent whose Credentials Lock is on (R6). */
export const CREDENTIALS_LOCKED_RULE =
  "This agent's credentials are locked. Ask the user to enter values in Cinna (Finish setup), never by editing files in credentials/. Read files with `credential_file_path(\"<name>\")`, never by path."

/** The line after {@link CREDENTIALS_LOCKED_RULE} naming the protected Secret files; null for none. */
export function credentialsLockedFilesLine(files: readonly string[] | undefined): string | null {
  const names = [...new Set(files ?? [])].filter((name) => typeof name === 'string' && name !== '').sort()
  return names.length ? `Protected files: ${names.map((name) => `\`${name}\``).join(', ')}.` : null
}

/**
 * Assemble the whole prompt.
 *
 * Deterministic given a folder and a context, which is what lets a snapshot
 * test be worth having: the interesting failures here are *omissions* — a
 * section that silently disappears when a file is missing — and a snapshot
 * catches those where an "it contains the workflow prompt" assertion does not.
 */
export function assembleAgentPrompt(
  agentDir: string,
  manifest: CinnaAgentManifest,
  context: DesktopPromptContext
): string {
  const sections: string[] = []

  const workflow = readTextFile(join(agentDir, 'docs', 'WORKFLOW_PROMPT.md'))
  const strippedWorkflow = workflow ? stripHtmlComments(workflow) : ''
  if (strippedWorkflow !== '') {
    sections.push(strippedWorkflow)
  } else {
    // Never silently produce a promptless agent: without this the model gets
    // only the appendices and answers as a generic assistant, which looks like
    // the agent "not working" rather than like an empty file.
    const name = typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : 'this agent'
    const description = typeof manifest.description === 'string' ? manifest.description : ''
    sections.push(
      [
        `# ${name}`,
        '',
        `You are ${name}.${description ? ` ${description}` : ''}`,
        '',
        '`docs/WORKFLOW_PROMPT.md` is empty, so you have no instructions yet. Say that plainly when asked to do work, and suggest that the person tell you what you should do, so you can write it in building mode.'
      ].join('\n')
    )
  }

  const scripts = readTextFile(join(agentDir, 'scripts', 'README.md'))
  if (scripts) {
    sections.push(['## Your scripts', '', stripHtmlComments(scripts)].join('\n'))
  }

  const credentials = readTextFile(join(agentDir, 'credentials', 'README.md'))
  // Credentials Lock (R6): the agent asks the user instead of writing a value into a file, reads
  // files through the reader, and is told which files the lock keeps.
  const filesLine = context.credentialsLocked ? credentialsLockedFilesLine(context.credentialsLockedFiles) : null
  const locked = context.credentialsLocked
    ? ['', CREDENTIALS_LOCKED_RULE, ...(filesLine ? [filesLine] : [])]
    : []
  if (credentials && context.credentials === 'pointer') {
    sections.push(
      [
        '## Your credentials',
        '',
        'How this agent reads its credentials, and the rules for them, are in `credentials/README.md`. Read it before you write or run a script that needs one.',
        ...locked
      ].join('\n')
    )
  } else if (credentials) {
    sections.push(
      [
        '## Your credentials',
        '',
        'Read a credential only through `cinna_credentials.py`, from inside a script. **Never open `credentials/.env`, `credentials.json` or any `.env` file yourself, and never print, echo or log a value** — not in a reply, not in an error message, not in a debug line.',
        ...locked,
        '',
        stripHtmlComments(credentials)
      ].join('\n')
    )
  }

  const topics = listKnowledgeTopics(agentDir)
  if (topics.length > 0) {
    sections.push(
      [
        '## Your knowledge',
        '',
        'Reference material in this folder. Read a file when the topic it names is relevant; do not assume its contents.',
        '',
        ...topics.map((topic) => `- \`${topic}\``)
      ].join('\n')
    )
  }

  const skills = skillsSection(agentDir, manifest, context)
  if (skills) sections.push(skills)

  const handovers = handoverSection(manifest)
  if (handovers) sections.push(handovers)

  sections.push(desktopContextSection(agentDir, context))
  sections.push(...handoverSections(context))
  sections.push(...dashboardsSections(agentDir, manifest, context))

  return `${sections.join('\n\n---\n\n')}\n`
}

/**
 * The `cinna-dashboards` section of a kit agent, or nothing: the check script
 * and the agent's own reference prefix (README §5.5, "The agent is told which
 * form to print"). The bundle id is the manifest's `bundle.bundle_id`, else
 * this machine's `app-data/desktop.json` `shared_remote.bundle_id`; with
 * neither, the id form. A manifest with no id and no bundle id gets nothing:
 * no reference it printed could resolve.
 */
function dashboardsSections(agentDir: string, manifest: CinnaAgentManifest, context: DesktopPromptContext): string[] {
  if (!context.dashboardsSkill || !context.dashboardsCheckScript) return []
  let sharedRemoteBundleId: string | null = null
  try {
    sharedRemoteBundleId = desktopStateService.read(agentDir, 'kit').shared_remote?.bundle_id ?? null
  } catch {
    /* no desktop state: the manifest alone decides */
  }
  const referencePrefix = agentReferencePrefix(manifest, sharedRemoteBundleId)
  if (!referencePrefix) return []
  return cinnaDashboardsSection({ delivery: context.dashboardsSkill, checkScript: context.dashboardsCheckScript, referencePrefix, design: context.dashboardsDesign ?? null })
}

/**
 * The desktop context block for a **bare** agent.
 *
 * Three of the kit block's rules are dropped rather than reworded, because each
 * of them describes a folder convention a bare folder never agreed to: `uv run`
 * (the kit scaffolds a `pyproject.toml`; this folder may be a shell script or
 * nothing at all), "write only under `app-data/`" (there is no `app-data/`, and
 * the desktop deliberately keeps its own state out of this folder), and the
 * `credentials/.env` rule (there are no declared slots to read through). Stating
 * a rule about a file that does not exist is how a model ends up refusing to do
 * ordinary work in the folder it was pointed at.
 *
 * Building mode is kept, pointed at this shape's own builder document: the
 * folder's `README.md` where it has one — the same file the init prompt briefs
 * an outside assistant from — and otherwise the instructions file itself.
 *
 * `instructionsFile` is the one the folder resolved to; a folder with none is
 * named `AGENT.md`, the file building mode would write to give it instructions.
 */
function bareDesktopContextSection(
  agentDir: string,
  instructionsFile: BareInstructionsFile,
  context: DesktopPromptContext
): string {
  return [
    '## How you are running now',
    '',
    'You are running locally, inside Cinna Desktop, and you start in **conversation mode**. Reply to the current request. It may come from a person or an unattended task; request human input through the available question or permission mechanism when needed, and do not assume a person is watching.',
    '',
    '- Your working directory is this agent folder. It may be open in an editor right now, so in conversation mode prefer reading over rewriting, and say what you changed.',
    '- Follow whatever the instructions above say about how to run this folder\'s own scripts and tools. Cinna Desktop imposes no convention of its own here.',
    '- Never print, echo or log a credential value, and never read a `.env` file or any other secret file to answer a question about it.',
    `- The user's locale is ${context.locale} and their time zone is ${context.timeZone}. Format dates, times and numbers the way they would expect, and read a bare date as being in that zone.`,
    '- Long output goes to a file in this folder with a short summary in your reply, not into the reply itself.',
    ...agentIdBullets(context),
    '',
    ...buildingModeSection(...bareBuildingModeWording(agentDir, instructionsFile)),
    ...capabilitiesBullets(context)
  ].join('\n')
}

/**
 * Building mode's two moving parts for a bare folder: which document the agent
 * should read to understand how it is built, and what it may edit.
 *
 * Shared by the assembled prompt and the native one so the wording cannot drift
 * between them — the folder shape the sentences describe is the same either way.
 */
function bareBuildingModeWording(
  agentDir: string,
  instructionsFile: BareInstructionsFile
): [guide: string, editable: string] {
  const hasReadme = isFile(join(agentDir, BARE_AGENT_README_FILE))
  return [
    hasReadme
      // "Read it for", not "follow it": a repository README is setup steps as
      // much as guidance, and a model told to follow it runs `make install`
      // before making a one-line change to its instructions file.
      ? `read \`${BARE_AGENT_README_FILE}\` in this folder for how this agent is organised and developed — as background, not as setup steps to run.`
      : `work from \`${instructionsFile}\`, which is your whole definition.`,
    `\`${instructionsFile}\`${hasReadme ? ` and \`${BARE_AGENT_README_FILE}\`` : ''}, and anything else in this folder the change needs`
  ]
}

/**
 * What a bare agent says instead of nothing when its instructions file is
 * missing or empty.
 *
 * Never silently produce a promptless agent: without this the model gets only
 * the context block and answers as a generic assistant, which reads as "the
 * agent is broken" rather than as "the file is empty".
 */
function bareInstructionsStub(name: string, instructionsFile: BareInstructionsFile | null): string {
  const absence =
    instructionsFile === null
      ? `This folder has no ${bareInstructionsFileList((file) => `\`${file}\``)}, so you have no instructions yet.`
      : `\`${instructionsFile}\` in this folder is empty, so you have no instructions yet.`
  return [
    `# ${name}`,
    '',
    `You are ${name}.`,
    '',
    `${absence} Say that plainly when asked to do work, and suggest that the person tell you what you should do, so you can write it in building mode.`
  ].join('\n')
}

/**
 * The system prompt a bare agent runs on **when the engine does not load the
 * folder itself** — today that is OpenCode alone, through the generated engine
 * config; Claude and Codex bare folders run on
 * {@link assembleBareNativePrompt}. Its instructions file — the first
 * of `AGENT.md`, `AGENTS.md` or `CLAUDE.md` the folder has, resolved the way the
 * scan resolves it — and nothing else the folder contains.
 *
 * The asymmetry with {@link assembleAgentPrompt} is the whole design. A kit
 * folder has a known shape, so the assembler can safely reach into `scripts/`,
 * `credentials/` and `knowledge/` and know what it will find. A bare folder has
 * no shape at all: it is somebody's repository. Concatenating whatever `.md`
 * files happen to be lying in it would put a changelog, a licence or another
 * agent's notes into the system prompt as instructions.
 *
 * **`README.md` is deliberately not included.** A folder's README is written
 * for the person developing the agent — how to install it, how to run it, what
 * it needs — not for the agent, which would read "run `make install` first" as
 * a step it should take. It is the *builder's* document: the init prompt
 * (`localAgentService.initPrompt`) briefs an outside assistant from it, and
 * building mode names it for the agent to read only once the person has asked
 * for a change.
 *
 * HTML comments are stripped for the same reason they are in a kit folder: they
 * are addressed to a reader of the source, and a model reads them as
 * instructions.
 */
export function assembleBareAgentPrompt(
  agentDir: string,
  name: string,
  context: DesktopPromptContext
): string {
  const sections: string[] = []
  const instructionsFile = resolveBareInstructionsFile(agentDir)
  const raw = instructionsFile === null ? null : readTextFile(join(agentDir, instructionsFile))
  const instructions = raw ? stripHtmlComments(raw) : ''

  if (instructions !== '') {
    sections.push(instructions)
  } else {
    sections.push(bareInstructionsStub(name, instructionsFile))
  }

  sections.push(
    bareDesktopContextSection(
      agentDir,
      instructionsFile ?? BARE_AGENT_INSTRUCTION_FILES[0],
      context
    )
  )
  sections.push(...handoverSections(context))
  return `${sections.join('\n\n---\n\n')}\n`
}

/**
 * The engines a bare folder can run **natively** on, and the instructions file
 * each of them reads by itself.
 *
 * This is the whole reason {@link assembleBareNativePrompt} takes an engine:
 * Claude Code loads `CLAUDE.md` as memory, Codex loads `AGENTS.md`, and neither
 * loads the other's. A folder adopted through `AGENTS.md` therefore still needs
 * its instructions pasted in for Claude, and a `CLAUDE.md`-only folder needs
 * them pasted in for Codex — while pasting the file the engine has already read
 * would state the same instructions twice, once as memory and once as a system
 * prompt the folder never wrote.
 *
 * Claude's half was **watched on 2026-09-17 against claude 2.1.274** under
 * `settingSources: ['user','project','local']`: `CLAUDE.md` came back in the
 * first answer with no tool call, while `AGENTS.md` and `AGENT.md` reached the
 * model only after it ran `ls`/`cat` itself — so they are not memory, and this
 * map must keep pasting them. Codex reading `AGENTS.md` is decided but
 * unwatched (no Codex install on that machine).
 */
const NATIVE_INSTRUCTIONS_FILE = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  // Antigravity reads **no** instructions file over ACP — `GEMINI.md`,
  // `AGENTS.md` and its rules were all absent from the captured request — so
  // the folder's file is always pasted in.
  antigravity: null
} as const satisfies Record<string, BareInstructionsFile | null>

/** An engine that can run a bare folder on the folder's own setup. */
export type NativeRuntimeEngine = keyof typeof NATIVE_INSTRUCTIONS_FILE

/**
 * What "the folder's own setup" actually means, per engine — and it is not the
 * same list twice.
 *
 * Claude's four scopes were watched loading on the wire (its memory file, its
 * hooks, its `.claude/agents` and its `.mcp.json`, under
 * `settingSources: ['user','project','local']`). Codex has no hooks and no
 * skills to load, so naming them there would describe machinery the engine
 * does not have; what it does read is the folder's `AGENTS.md`, the user's
 * `~/.codex/config.toml` and this project's trust decision. Telling an agent
 * it has a capability it has not is how a turn ends in a tool that never runs.
 */
const NATIVE_RUNTIME_SENTENCE = {
  claude:
    "this folder's settings, its hooks, its skills and its MCP servers are loaded, and so are the user's own.",
  codex:
    "this folder's `AGENTS.md`, the user's `~/.codex/config.toml` and this project's trust decision all apply.",
  antigravity:
    "the user's own Antigravity skills and MCP servers are loaded. Antigravity does not read this folder's instruction files itself, so they are given here."
} as const satisfies Record<NativeRuntimeEngine, string>

/**
 * The desktop context block for a bare agent on its **native** runtime.
 *
 * Shorter than {@link bareDesktopContextSection} by design: everything the
 * folder already says — its instructions, its tools, its conventions — reaches
 * the engine through the engine's own loading, so this block is only what the
 * desktop knows and the folder cannot: that this is a Cinna conversation or an
 * unattended task, where human input comes from, this machine's locale, and
 * where long output belongs.
 *
 * The one thing it does say about the runtime is that it *is* the folder's own,
 * because an agent that assumes a sandbox behaves differently from one that
 * knows its hooks and MCP servers are live.
 */
function bareNativeContextSection(
  agentDir: string,
  instructionsFile: BareInstructionsFile,
  context: DesktopPromptContext,
  engine: NativeRuntimeEngine
): string {
  return [
    '## How you are running now',
    '',
    `You are running locally, inside Cinna Desktop, in this folder, on **your own runtime** — the same setup a terminal session in this folder has: ${NATIVE_RUNTIME_SENTENCE[engine]}`,
    '',
    'You start in **conversation mode**. Reply to the current request. It may come from a person or an unattended task; request human input through the available question or permission mechanism when needed, and do not assume a person is watching.',
    '',
    '- Your working directory is this agent folder. It may be open in an editor right now, so in conversation mode prefer reading over rewriting, and say what you changed.',
    ...(engine === 'antigravity' ? [antigravityWorkingDirectory(agentDir)] : []),
    '- Never print, echo or log a credential value, and never read a `.env` file or any other secret file to answer a question about it.',
    `- The user's locale is ${context.locale} and their time zone is ${context.timeZone}. Format dates, times and numbers the way they would expect, and read a bare date as being in that zone.`,
    '- Long output goes to a file in this folder with a short summary in your reply, not into the reply itself.',
    ...agentIdBullets(context),
    '',
    ...buildingModeSection(
      ...bareBuildingModeWording(agentDir, instructionsFile),
      'your instructions were loaded when this session started, before your edits'
    ),
    ...capabilitiesBullets(context)
  ].join('\n')
}

/**
 * Antigravity's command directory can be a folder of its own home rather than
 * this one (it sorts its workspace list, and `~/.gemini/...` sorts before most
 * projects), so a native folder's agent is told the absolute path outright.
 */
function antigravityWorkingDirectory(agentDir: string): string {
  return `- This folder is \`${agentDir}\`. Resolve every relative path against it, and run every shell command in it — start each command with \`cd ${JSON.stringify(agentDir)} &&\` — whatever directory a tool reports as current.`
}

/**
 * The system prompt for a bare agent running on the folder's **own** setup.
 *
 * The counterpart of {@link assembleBareAgentPrompt}, and the difference is
 * what the engine has already done for itself. On the native runtime the engine
 * loads the folder's instructions file, its settings, its hooks, its skills and
 * its MCP servers exactly as a terminal session in that folder would, so this
 * prompt is appended to the engine's own preset rather than replacing it, and
 * it carries only the part the desktop knows.
 *
 * The instructions file is pasted in for one case alone: the engine running
 * this turn would not read *that* file (see {@link NATIVE_INSTRUCTIONS_FILE}).
 * Nothing here says "the instructions above", because on the engine's own
 * native file there is nothing above.
 *
 * `trailingSections` is the seam for text that belongs after the context block —
 * a handover protocol, an agent identifier — so adding one does not reshape
 * this function. Empty sections are dropped rather than left as stray rules.
 */
export function assembleBareNativePrompt(
  agentDir: string,
  name: string,
  context: DesktopPromptContext,
  engine: NativeRuntimeEngine,
  trailingSections: string[] = []
): string {
  const sections: string[] = []
  const instructionsFile = resolveBareInstructionsFile(agentDir)

  // The file this engine reads by itself, or null when it reads none.
  const nativeFile: BareInstructionsFile | null = NATIVE_INSTRUCTIONS_FILE[engine]
  if (nativeFile === null || instructionsFile !== nativeFile) {
    const raw = instructionsFile === null ? null : readTextFile(join(agentDir, instructionsFile))
    const instructions = raw ? stripHtmlComments(raw) : ''
    if (instructions !== '') {
      sections.push(['## Your instructions', '', instructions].join('\n'))
    } else if (nativeFile === null || !isFile(join(agentDir, nativeFile))) {
      // Nothing anywhere: say so, rather than answer as a generic assistant.
      sections.push(bareInstructionsStub(name, instructionsFile))
    }
    // Otherwise the file the folder was *adopted* for is empty while the file
    // this engine reads itself is not — an empty `AGENT.md` beside a real
    // `CLAUDE.md`, which `resolveBareInstructionsFile` short-circuits on. The
    // engine has the instructions; claiming the agent has none would make it
    // deny work it can plainly do.
  }

  sections.push(
    bareNativeContextSection(
      agentDir,
      instructionsFile ?? BARE_AGENT_INSTRUCTION_FILES[0],
      context,
      engine
    )
  )
  // Through the same seam phase 1 left for it, so the protocol and anything a
  // later phase appends land in one place, after the desktop's context.
  for (const section of [...handoverSections(context), ...trailingSections]) {
    if (section.trim() !== '') sections.push(section.trim())
  }
  return `${sections.join('\n\n---\n\n')}\n`
}

/**
 * The machine's locale and time zone, with fallbacks that never throw — and,
 * when the caller names the engine, how that engine's agent opens the
 * `cinna-tasks` skill.
 */
export function resolveDesktopPromptContext(engine?: TasksSkillEngine): DesktopPromptContext {
  let locale = 'en-US'
  let timeZone = 'UTC'
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions()
    if (resolved.locale) locale = resolved.locale
    if (resolved.timeZone) timeZone = resolved.timeZone
  } catch {
    /* keep the fallbacks */
  }
  let tasksSkill: CinnaTasksSkillDelivery | null = null
  let artifactsSkill: ArtifactsSkillDelivery | null = null
  let dashboardsSkill: DashboardsSkillDelivery | null = null
  let dashboardsCheckScript: string | null = null
  let dashboardsDesign: DashboardDesignGuide | null = null
  try {
    if (engine) tasksSkill = tasksSkillDeliveryFor(engine)
  } catch {
    /* no skill line rather than no prompt */
  }
  try {
    if (engine) artifactsSkill = artifactsSkillDeliveryFor(engine)
  } catch {
    /* no artifacts line rather than no prompt */
  }
  try {
    if (engine) {
      const info = dashboardsSkillInfo()
      dashboardsSkill = dashboardsSkillDeliveryFor(engine, info)
      if (dashboardsSkill) {
        dashboardsCheckScript = info.checkScript
        dashboardsDesign = dashboardDesignGuide()
      }
    }
  } catch {
    /* no dashboards section rather than no prompt */
  }
  // Codex has no skill loader, and Antigravity's reads only its own skill
  // folders; Claude and OpenCode load the agent's skills natively.
  const ownSkills = engine === 'codex' || engine === 'antigravity' ? 'pointer' : 'skill'
  // Antigravity's instructions are its first prompt, screened by Google's filter.
  const credentials = engine === 'antigravity' ? 'pointer' : 'inline'
  const artifactsFolder = artifactsSkill ? artifactsFolderRole() : null
  const messagesSend = engine ? messagesSendOffered() : false
  return {
    locale,
    timeZone,
    ...(engine
      ? {
          tasksSkill,
          ownSkills,
          credentials,
          ...(artifactsSkill ? { artifactsSkill, ...(artifactsFolder ? { artifactsFolder } : {}) } : {}),
          ...(messagesSend ? { messagesSend } : {}),
          ...(dashboardsSkill && dashboardsCheckScript ? { dashboardsSkill, dashboardsCheckScript, ...(dashboardsDesign ? { dashboardsDesign } : {}) } : {})
        }
      : {})
  }
}
