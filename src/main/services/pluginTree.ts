/**
 * Reading a cached marketplace plugin's tree — what is in the folder
 * `marketplacePluginCache` unpacked, by the layout Claude and Codex plugins
 * share: `.claude-plugin/plugin.json` or `.codex-plugin/plugin.json`,
 * `skills/<name>/SKILL.md`, `commands/*.md`, `agents/*.md`,
 * `hooks/hooks.json`, and MCP servers in `.mcp.json` (or `mcpServers` in the
 * plugin manifest) — plus the component paths the manifest declares
 * (`"skills": "./carbone"`, `"commands": ["./a.md", "./more"]`, …), read by
 * core's rules (`plugin_components.py`) so the desktop sees the components
 * core reports: a declared path (a string or an array of them) is relative to
 * the plugin root and must stay inside it (no leading `/`, no `..`, no link on
 * the way), and it **supplements** the default folder, never replaces it.
 * Core's `components` only *describe* a plugin; the real
 * command, args and env of each MCP server are read here, from the bytes the
 * pin's digest names.
 *
 * Cinna's own declaration file, `.cinna-plugin/plugin.json` (kit contract
 * 1.35.0, `schema/cinna-plugin.schema.json`), names the credential slots, and
 * since 1.40.0 the repositories and MCP servers, the plugin needs; it is read
 * by core's rules (`_cinna_manifest`): an invalid file, or one of a newer
 * `schema`, declares nothing and is a problem sentence, never a failure of the
 * plugin. The three arrays are read apart: one that is bad hides no other.
 *
 * Read-only and defensive: a file that is missing, unreadable or not the
 * shape expected reads as absent; nothing here throws. Never follows a link
 * (the cache holds none: the archive reader refuses them).
 *
 * Core: no Electron.
 */

import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseCredentialDeclarations, type FrontmatterValue } from '../kit/skills'
import { createLogger } from '../logger/logger'
import { parseMcpNeeds, parseRepositories } from './pluginNeeds/manifest'
import type { LocalAgentSkillCredential } from '../../shared/localAgents'
import type { PluginMcpNeed, PluginRepositoryNeed } from '../../shared/pluginNeeds'

const logger = createLogger('plugin-tree')

/** One MCP server as the plugin declares it (`.mcp.json` shape). */
export interface PluginMcpServerSpec {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command: string | null
  args: string[]
  /** Values as written: `${VAR}` and `${CLAUDE_PLUGIN_ROOT}` unresolved. */
  env: Record<string, string>
  url: string | null
  headers: Record<string, string>
}

export interface PluginCommand {
  /** The file's name without `.md`: what the command is invoked as. */
  name: string
  /** Absolute path of the `.md`. */
  path: string
}

export interface PluginTree {
  dir: string
  manifest: { name: string | null; description: string | null; version: string | null }
  /**
   * The plugin's skill names: each folder under `skills/` and under a
   * declared `skills` path that holds a `SKILL.md` (a declared path that is
   * itself such a folder counts as one skill), else a `SKILL.md` at the root.
   */
  skills: string[]
  /** Each skill's folder (absolute), by name. */
  skillDirs: Record<string, string>
  /** Commands of `commands/` (recursive; nested ones named `sub:stem`) and of the declared `commands` paths. */
  commands: PluginCommand[]
  hasAgents: boolean
  /** Its agents by name (`agents/*.md`: the frontmatter `name`, else the file's name), sorted. */
  agents: string[]
  hasHooks: boolean
  /** The events `hooks/hooks.json` registers a hook for, sorted. */
  hookEvents: string[]
  mcpServers: PluginMcpServerSpec[]
  /** LSP server names of `.lsp.json` and the declared `lspServers`, sorted. */
  lspServers: string[]
  /**
   * The manifest's declared component paths that resolved inside the plugin,
   * as written relative to its root (`./x`): what a wrapper plugin re-declares
   * for Claude (`agentPluginWrappers.ts`).
   */
  declared: { commands: string[]; agents: string[]; hooks: string[]; lspServers: string[] }
  /** The credential slots `.cinna-plugin/plugin.json` declares, in file order; empty when it has none or is invalid. */
  credentials: LocalAgentSkillCredential[]
  /** Why `.cinna-plugin/plugin.json` declares nothing although it is there (invalid, or a newer `schema`); null otherwise. */
  credentialsProblem: string | null
  /** The repositories `.cinna-plugin/plugin.json` declares, in file order; a bad entry is dropped (and logged). */
  repositories: PluginRepositoryNeed[]
  /** The servers of {@link mcpServers} it says the plugin needs, in file order; a bad entry is dropped (and logged). */
  mcp: PluginMcpNeed[]
}

type Json = Record<string, unknown>

const rec = (value: unknown): Json | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null)
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null)

function realDir(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function realFile(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Core reads every plugin JSON file as `utf-8-sig`, strictly: one leading BOM is dropped and bytes that
 * are not UTF-8 make the file unreadable. A fatal `TextDecoder` does both (it strips one BOM).
 */
function decodeJsonFile(path: string): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
}

function readJson(path: string): Json | null {
  if (!realFile(path)) return null
  try {
    return rec(JSON.parse(decodeJsonFile(path)))
  } catch {
    return null
  }
}

/**
 * Parse `text` and say whether the root object's `schema` was written as a JSON integer, which
 * `JSON.parse` loses (`1.0` and `1e0` are the number 1): Python's `json` reads those as floats and
 * core rejects them. The source text of each number comes with the reviver's third argument, kept
 * per holder object so a nested `schema` key is not mistaken for the root's; a duplicate key is
 * revived once, as its last value, as in Python. Null when the engine gives no source text (then
 * the caller keeps the plain number rule).
 */
export function parseWithSchemaKind(text: string): { value: unknown; schemaIsInteger: boolean | null } {
  const written = new WeakMap<object, boolean>()
  let supported = true
  const value = JSON.parse(text, function (this: unknown, key: string, val: unknown, context?: { source?: string }) {
    if (key === 'schema' && typeof val === 'number' && this !== null && typeof this === 'object') {
      if (typeof context?.source === 'string') written.set(this, /^-?\d+$/.test(context.source))
      else supported = false
    }
    return val
  })
  const root = value !== null && typeof value === 'object' ? (value as object) : null
  return { value, schemaIsInteger: supported && root !== null && written.has(root) ? written.get(root)! : null }
}

function entries(dir: string): Dirent[] {
  try {
    const list: Dirent[] = readdirSync(dir, { withFileTypes: true })
    return list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  } catch {
    return []
  }
}

/** The plugin manifest: Claude's, else Codex's. */
function readManifest(dir: string): Json | null {
  return readJson(join(dir, '.claude-plugin', 'plugin.json')) ?? readJson(join(dir, '.codex-plugin', 'plugin.json'))
}

function stringRecord(value: unknown): Record<string, string> {
  const record = rec(value)
  if (!record) return {}
  return Object.fromEntries(Object.entries(record).filter((pair): pair is [string, string] => typeof pair[1] === 'string'))
}

/** One server entry of an `mcpServers` map, or null when it names nothing that runs. */
export function mcpServerSpecOf(name: string, raw: unknown): PluginMcpServerSpec | null {
  const server = rec(raw)
  if (!server || name.trim() === '') return null
  const command = text(server.command)
  const url = text(server.url)
  const type = text(server.type) ?? text(server.transport)
  const transport: PluginMcpServerSpec['transport'] = command
    ? 'stdio'
    : type === 'sse'
      ? 'sse'
      : url
        ? 'http'
        : 'stdio'
  if (transport === 'stdio' && !command) return null
  if (transport !== 'stdio' && !url) return null
  return {
    name,
    transport,
    command,
    args: Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === 'string') : [],
    env: stringRecord(server.env),
    url,
    headers: stringRecord(server.headers)
  }
}

/** The paths a declared component value names: a string, or the strings of an array. */
function declaredPaths(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  return []
}

/**
 * `root/raw` for a declared path, or null when it could lead out of the
 * plugin (core's `_safe_entry_path` + `contained_path`): a leading `/` or a
 * `..` segment, a link on any segment, or a target resolving outside `root`.
 * Only a leading `./` is dropped; an empty path is the root itself.
 */
export function declaredPathIn(root: string, raw: string): string | null {
  const candidate = raw.trim()
  if (candidate.startsWith('/') || candidate.startsWith('\\')) return null
  const parts = candidate.split(/[\\/]/)
  if (parts.includes('..')) return null
  let current = root
  for (const part of parts) {
    if (part === '' || part === '.') continue
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) return null
    } catch {
      /* absent: the reader finds nothing there */
    }
  }
  const rel = relative(resolve(root), resolve(current))
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return current
}

/** The `mcpServers` / `lspServers` map of a parsed file or inline value: wrapped or bare. */
function serverMap(value: unknown): Json {
  const record = rec(value)
  if (!record) return {}
  const wrapped = rec(record.mcpServers) ?? rec(record.lspServers)
  if (wrapped) return wrapped
  return Object.fromEntries(Object.entries(record).filter(([, server]) => rec(server) !== null))
}

/**
 * Every server of `defaultFile` and of the manifest's declared value (an
 * inline map, a path to a JSON file, or an array of either), later ones
 * replacing earlier ones by name — core's `_collect_servers`.
 */
function collectServers(dir: string, defaultFile: string, declared: unknown): Json {
  const servers: Json = { ...serverMap(readJson(join(dir, defaultFile))) }
  if (declared === undefined) return servers
  if (rec(declared)) return { ...servers, ...serverMap(declared) }
  for (const item of Array.isArray(declared) ? declared : [declared]) {
    if (rec(item)) Object.assign(servers, serverMap(item))
    else if (typeof item === 'string') {
      const path = declaredPathIn(dir, item)
      if (path) Object.assign(servers, serverMap(readJson(path)))
    }
  }
  return servers
}

/** A plugin's MCP servers: `.mcp.json` (wrapped or bare) and the manifest's `mcpServers`. */
function serversOf(dir: string, manifest: Json | null): PluginMcpServerSpec[] {
  const map = collectServers(dir, '.mcp.json', manifest?.mcpServers)
  return Object.entries(map)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([name, raw]) => mcpServerSpecOf(name, raw) ?? [])
}

/** `*.md` under `base` (or `base` itself, a `.md` file) as `[name, path]`; nested names are `sub:stem`. */
function mdFiles(base: string, recursive: boolean, prefix: string[] = []): Array<[string, string]> {
  if (prefix.length === 0 && realFile(base)) {
    const file = base.split(sep).pop() ?? ''
    return file.endsWith('.md') && file.length > 3 ? [[file.slice(0, -3), base]] : []
  }
  if (!realDir(base)) return []
  const found: Array<[string, string]> = []
  for (const entry of entries(base)) {
    const path = join(base, entry.name)
    if (entry.isFile() && entry.name.endsWith('.md') && entry.name.length > 3) found.push([[...prefix, entry.name.slice(0, -3)].join(':'), path])
    else if (recursive && entry.isDirectory() && !entry.name.startsWith('.')) found.push(...mdFiles(path, true, [...prefix, entry.name]))
  }
  return found
}

/** The default folder's `.md` files, then each declared path's — core's `_md_component`. */
function mdComponent(dir: string, defaultDir: string, declared: unknown, recursive: boolean): Array<[string, string]> {
  const found = mdFiles(join(dir, defaultDir), recursive)
  for (const raw of declaredPaths(declared)) {
    const base = declaredPathIn(dir, raw)
    if (base) found.push(...mdFiles(base, recursive))
  }
  return found
}

/** The skill folders of `skills/`, of the declared `skills` paths, else the root — core's `_skills`. */
function skillsOf(dir: string, declared: unknown, pluginName: string): Array<{ name: string; dir: string }> {
  const dirs: string[] = []
  const children = (base: string): string[] =>
    entries(base)
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && realFile(join(base, entry.name, 'SKILL.md')))
      .map((entry) => join(base, entry.name))
  dirs.push(...children(join(dir, 'skills')))
  for (const raw of declaredPaths(declared)) {
    const base = declaredPathIn(dir, raw)
    if (!base || !realDir(base)) continue
    if (realFile(join(base, 'SKILL.md'))) dirs.push(base)
    else dirs.push(...children(base))
  }
  const root = resolve(dir)
  if (dirs.length === 0 && realFile(join(dir, 'SKILL.md'))) dirs.push(dir)
  const found: Array<{ name: string; dir: string }> = []
  const seenDirs = new Set<string>()
  for (const skillDir of dirs) {
    const real = resolve(skillDir)
    if (seenDirs.has(real)) continue
    seenDirs.add(real)
    const name = skillNameOf(skillDir, real === root ? pluginName : (real.split(sep).pop() ?? ''))
    if (name && !found.some((skill) => skill.name === name)) found.push({ name, dir: skillDir })
  }
  return found
}

/**
 * A skill's name as core lists it: the folder's name when its `SKILL.md`
 * names itself so, else the frontmatter `name`, else the fallback (the
 * folder's name; the plugin's for a root skill).
 */
function skillNameOf(skillDir: string, fallback: string): string {
  try {
    const raw = readFileSync(join(skillDir, 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '').slice(0, 8192)
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    const named = front ? /^name:\s*(.+)$/m.exec(front[1])?.[1]?.trim().replace(/^["']|["']$/g, '') : null
    if (named) return named
  } catch {
    /* the fallback */
  }
  return fallback
}

/** The name an agent file gives itself in its frontmatter (`name:`), else its file name without `.md`. */
function agentNameOf(path: string, file: string): string {
  try {
    const raw = readFileSync(path, 'utf8').slice(0, 4096)
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    const named = front ? /^name:\s*(.+)$/m.exec(front[1])?.[1]?.trim().replace(/^["']|["']$/g, '') : null
    if (named) return named.slice(0, 200)
  } catch {
    /* the file's name */
  }
  return file.slice(0, -3)
}

/** The events of a hooks map (`{ "hooks": { "<Event>": [...] } }`, or the bare map) with at least one entry. */
function hookEventsIn(value: unknown): string[] {
  const file = rec(value)
  const map = rec(file?.hooks) ?? (file && !('hooks' in file) ? file : null)
  if (!map) return []
  return Object.entries(map)
    .filter(([name, entry]) => name.trim() !== '' && Array.isArray(entry) && entry.length > 0)
    .map(([name]) => name)
}

/**
 * What a plugin calls itself, read from its cached folder: the manifest's
 * `displayName`, else its `name`; null when it gives neither.
 */
export function pluginTitleOf(dir: string): string | null {
  const manifest = readManifest(dir)
  return text(manifest?.displayName) ?? text(manifest?.name)
}

/**
 * The declared paths that resolve inside the plugin to something that exists,
 * as written — minus one naming the default location itself (Claude refuses a
 * manifest that declares `./hooks/hooks.json` again, and a default folder is
 * read anyway).
 */
function declaredInside(dir: string, value: unknown, defaultPath: string): string[] {
  return declaredPaths(value).filter((raw) => {
    const path = declaredPathIn(dir, raw)
    return path !== null && (realDir(path) || realFile(path)) && resolve(path) !== resolve(dir, defaultPath)
  })
}

/** Where Cinna's declaration file sits in a plugin, relative to its root. */
export const CINNA_PLUGIN_FILE = '.cinna-plugin/plugin.json'
/** The `schema` of `.cinna-plugin/plugin.json` this build reads. */
export const CINNA_PLUGIN_SCHEMA = 1
/** Folders whose newer-schema file was logged already: a scan reads it again and again. */
const loggedNewerSchema = new Set<string>()
/** Folders whose dropped `repositories` / `mcp` entries were logged already. */
const loggedDroppedNeeds = new Set<string>()

/** What `.cinna-plugin/plugin.json` declares. `problem`: why `credentials` (or the whole file) declares nothing. */
export interface CinnaPluginManifest {
  credentials: LocalAgentSkillCredential[]
  problem: string | null
  repositories: PluginRepositoryNeed[]
  mcp: PluginMcpNeed[]
}

/**
 * `.cinna-plugin/plugin.json` (core's `_cinna_manifest`): nothing and no problem when the file is
 * absent; nothing and a problem sentence when it is not a JSON object or its `schema` is not 1 (a
 * newer one is logged too); no credentials and a problem sentence when its `credentials` do not
 * parse. `repositories` and `mcp` (checked against `servers`, the plugin's MCP server names) drop
 * their bad entries one by one, logged once per folder and never shown. Other top-level keys, and
 * unknown keys of an entry, are ignored. Never throws.
 */
export function readCinnaPluginManifest(dir: string, servers: ReadonlySet<string>): CinnaPluginManifest {
  const path = join(dir, '.cinna-plugin', 'plugin.json')
  let exists = false
  try {
    lstatSync(path)
    exists = true
  } catch {
    exists = false
  }
  const none = (problem: string | null): CinnaPluginManifest => ({ credentials: [], problem, repositories: [], mcp: [] })
  if (!exists) return none(null)
  let data: Json | null = null
  let schemaIsInteger: boolean | null = null
  if (realFile(path)) {
    try {
      const parsed = parseWithSchemaKind(decodeJsonFile(path))
      data = rec(parsed.value)
      schemaIsInteger = parsed.schemaIsInteger
    } catch {
      data = null
    }
  }
  if (!data) return none(`${CINNA_PLUGIN_FILE} is not a readable JSON object`)
  const schema = data.schema
  if (typeof schema !== 'number' || !Number.isInteger(schema) || schemaIsInteger === false) return none(`${CINNA_PLUGIN_FILE} needs an integer 'schema'`)
  if (schema > CINNA_PLUGIN_SCHEMA) {
    if (!loggedNewerSchema.has(dir)) {
      loggedNewerSchema.add(dir)
      logger.info('Ignoring a plugin declaration file of a newer schema', { path, schema, reads: CINNA_PLUGIN_SCHEMA })
    }
    return none(`${CINNA_PLUGIN_FILE} schema ${schema} is not supported (this version of Cinna reads schema ${CINNA_PLUGIN_SCHEMA})`)
  }
  if (schema < CINNA_PLUGIN_SCHEMA) return none(`${CINNA_PLUGIN_FILE} schema must be ${CINNA_PLUGIN_SCHEMA}`)
  const repositories = data.repositories === undefined ? { entries: [], messages: [] } : parseRepositories(data.repositories)
  const mcp = data.mcp === undefined ? { entries: [], messages: [] } : parseMcpNeeds(data.mcp, servers)
  const dropped = [...repositories.messages, ...mcp.messages]
  if (dropped.length > 0 && !loggedDroppedNeeds.has(dir)) {
    loggedDroppedNeeds.add(dir)
    logger.info('Ignoring parts of a plugin declaration file', { path, dropped })
  }
  const needs = { repositories: repositories.entries, mcp: mcp.entries }
  // The schema types `credentials` as an array: a present null is invalid here, though SKILL.md takes it.
  const parsed = 'credentials' in data && data.credentials === null
    ? { credentials: [], problem: 'it must be a list of entries, each with a slot and a type' }
    : parseCredentialDeclarations(data.credentials as FrontmatterValue | undefined, CINNA_PLUGIN_FILE)
  if (parsed.problem !== null) return { credentials: [], problem: `The credentials in ${CINNA_PLUGIN_FILE} are invalid: ${parsed.problem}`, ...needs }
  return { credentials: parsed.credentials, problem: null, ...needs }
}

/** What a cached plugin folder holds. */
export function readPluginTree(dir: string): PluginTree {
  const manifest = readManifest(dir)
  const skills = skillsOf(dir, manifest?.skills, text(manifest?.name) ?? (dir.split(sep).pop() ?? ''))
  const seenCommands = new Set<string>()
  const commands = mdComponent(dir, 'commands', manifest?.commands, true)
    .filter(([name]) => (seenCommands.has(name) ? false : (seenCommands.add(name), true)))
    .map(([name, path]) => ({ name, path }))
  const agents = [...new Set(mdComponent(dir, 'agents', manifest?.agents, false).map(([file, path]) => agentNameOf(path, `${file}.md`)))].sort()
  const hooksFile = join(dir, 'hooks', 'hooks.json')
  const events = new Set(hookEventsIn(readJson(hooksFile)))
  let declaredHooksFile = false
  if (rec(manifest?.hooks)) hookEventsIn(manifest?.hooks).forEach((event) => events.add(event))
  for (const raw of declaredPaths(manifest?.hooks)) {
    const path = declaredPathIn(dir, raw)
    if (!path || !realFile(path)) continue
    declaredHooksFile = true
    hookEventsIn(readJson(path)).forEach((event) => events.add(event))
  }
  const lspServers = Object.keys(collectServers(dir, '.lsp.json', manifest?.lspServers)).sort()
  const mcpServers = serversOf(dir, manifest)
  const cinna = readCinnaPluginManifest(dir, new Set(mcpServers.map((server) => server.name)))
  return {
    dir,
    manifest: { name: text(manifest?.name), description: text(manifest?.description), version: text(manifest?.version) },
    skills: skills.map((skill) => skill.name),
    skillDirs: Object.fromEntries(skills.map((skill) => [skill.name, skill.dir])),
    commands,
    hasAgents: agents.length > 0,
    agents,
    hasHooks: realFile(hooksFile) || declaredHooksFile || events.size > 0,
    hookEvents: [...events].sort(),
    mcpServers,
    lspServers,
    declared: {
      commands: declaredInside(dir, manifest?.commands, 'commands'),
      agents: declaredInside(dir, manifest?.agents, 'agents'),
      hooks: declaredInside(dir, manifest?.hooks, join('hooks', 'hooks.json')),
      lspServers: declaredInside(dir, manifest?.lspServers, '.lsp.json')
    },
    credentials: cinna.credentials,
    credentialsProblem: cinna.problem,
    repositories: cinna.repositories,
    mcp: cinna.mcp
  }
}

/** The frontmatter `description` of a component `.md` (an agent, a command), or null. Never throws. */
function descriptionOf(path: string): string | null {
  try {
    const raw = readFileSync(path, 'utf8').slice(0, 8192)
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    const described = front ? /^description:\s*(.+)$/m.exec(front[1])?.[1]?.trim().replace(/^["']|["']$/g, '') : null
    return described || null
  } catch {
    return null
  }
}

/**
 * A plugin's agents with what Claude lists of each up front (its name and its
 * frontmatter `description`), for the context estimate. Read-only, never throws.
 */
export function readPluginAgents(dir: string): Array<{ name: string; description: string | null }> {
  const manifest = readManifest(dir)
  const seen = new Set<string>()
  const out: Array<{ name: string; description: string | null }> = []
  for (const [file, path] of mdComponent(dir, 'agents', manifest?.agents, false)) {
    const name = agentNameOf(path, `${file}.md`)
    if (seen.has(name)) continue
    seen.add(name)
    out.push({ name, description: descriptionOf(path) })
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** A frontmatter scalar `key: value` of a command file, unquoted; null when absent or empty. */
function frontmatterScalar(front: string, key: string): string | null {
  const value = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(front)?.[1]?.trim().replace(/^["']|["']$/g, '').trim()
  return value || null
}

/**
 * A command's named arguments from its `args:` frontmatter — `args: task_url`,
 * `args: a, b`, `args: [a, b]` or a YAML list under the key. Not part of
 * Claude's command format, but plugins write it (the Notion plugin's
 * `tasks/build.md`), and the composer's command form draws a field per name.
 */
function frontmatterArgs(front: string): string[] {
  const inline = /^args:[ \t]*(.*)$/m.exec(front)
  if (!inline) return []
  let items: string[]
  if (inline[1].trim() !== '') {
    items = inline[1].trim().replace(/^\[|\]$/g, '').split(/[,\s]+/)
  } else {
    const after = front.slice(inline.index + inline[0].length).split(/\r?\n/).slice(1)
    items = []
    for (const line of after) {
      const item = /^\s+-\s*(.+)$/.exec(line)
      if (!item) break
      items.push(item[1])
    }
  }
  return items
    .map((item) => item.trim().replace(/^["']|["']$/g, ''))
    .filter((item) => /^[\w.-]{1,40}$/.test(item))
    .slice(0, 9)
}

/** A command file as the engines and the composer read it. */
export interface PluginCommandFile {
  /** The body after the frontmatter: OpenCode's template, Cinna's expansion. */
  template: string
  description: string | null
  /** Claude's `argument-hint` frontmatter, e.g. `[pr-number] [priority]` or `query terms`. */
  argumentHint: string | null
  /** Named arguments from an `args:` frontmatter (see {@link frontmatterArgs}). */
  args: string[]
}

/** A command file's body and its frontmatter, for an engine that takes commands as config (OpenCode) and the composer's `/` list. */
export function readPluginCommand(path: string): PluginCommandFile | null {
  let raw: string
  try {
    if (!realFile(path)) return null
    raw = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!match) return { template: raw, description: null, argumentHint: null, args: [] }
  return {
    template: raw.slice(match[0].length),
    description: frontmatterScalar(match[1], 'description'),
    argumentHint: frontmatterScalar(match[1], 'argument-hint'),
    args: frontmatterArgs(match[1])
  }
}
