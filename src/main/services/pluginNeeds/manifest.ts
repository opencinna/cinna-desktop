/**
 * The `repositories` and `mcp` arrays of a plugin's `.cinna-plugin/plugin.json`, read by core's
 * rules (`plugin_needs.py`): a bad entry is dropped with a message and never fails the plugin or
 * the other arrays. No message echoes a url or a description, which may hold a secret. Pure.
 */
import { checkRepoUrl, type PluginMcpNeed, type PluginRepositoryNeed, type RepoAccess } from '../../../shared/pluginNeeds'

export const MAX_NEEDS = 10
export const MAX_NEED_DESCRIPTION = 300
const ROLE = /^[a-z][a-z0-9_-]{0,39}$/
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const LONE_SURROGATE = /\p{Surrogate}/u
const WHERE = 'in .cinna-plugin/plugin.json'

export interface ParsedNeeds<T> {
  entries: T[]
  messages: string[]
}
type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string }
const bad = (problem: string): { ok: false; problem: string } => ({ ok: false, problem })

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** Blank means absent. */
function description(value: unknown): Parsed<string | null> {
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value !== 'string' || LONE_SURROGATE.test(value)) return bad('the description must be text')
  const text = value.trim()
  if ([...text].length > MAX_NEED_DESCRIPTION) return bad(`the description is longer than ${MAX_NEED_DESCRIPTION} characters`)
  return { ok: true, value: text || null }
}

function repository(raw: unknown, roles: ReadonlySet<string>): Parsed<PluginRepositoryNeed> {
  const entry = record(raw)
  if (!entry) return bad('it must be an object with a role and a url')
  const role = entry.role
  if (typeof role !== 'string' || !ROLE.test(role)) {
    return bad("it needs a role of lower case letters, digits, '_' or '-', starting with a letter, at most 40 characters")
  }
  if (roles.has(role)) return bad(`the role '${role}' is declared twice`)
  if (!Object.hasOwn(entry, 'url')) return bad('it needs a url (null when the user chooses the repository)')
  let url: string | null = null
  if (entry.url !== null) {
    if (typeof entry.url !== 'string') return bad('the url must be text or null')
    const checked = checkRepoUrl(entry.url)
    if (checked.problem !== null) return bad(checked.problem)
    url = checked.url
  }
  const owner = entry.owner ?? null
  if (owner !== null && (typeof owner !== 'string' || !OWNER.test(owner))) return bad('the owner must be an account name')
  const access = entry.access ?? 'read'
  if (access !== 'read' && access !== 'write') return bad('access must be read or write')
  const described = description(entry.description)
  if (!described.ok) return described
  return { ok: true, value: { role, url, owner: url === null ? (owner as string | null) : null, access: access as RepoAccess, description: described.value } }
}

/** A present `repositories` value. */
export function parseRepositories(raw: unknown): ParsedNeeds<PluginRepositoryNeed> {
  if (!Array.isArray(raw)) return { entries: [], messages: [`The repositories ${WHERE} were ignored: it must be a list of entries, each with a role and a url`] }
  const entries: PluginRepositoryNeed[] = []
  const messages: string[] = []
  if (raw.length > MAX_NEEDS) messages.push(`Only the first ${MAX_NEEDS} repositories ${WHERE} are used`)
  const roles = new Set<string>()
  raw.slice(0, MAX_NEEDS).forEach((item: unknown, index) => {
    const parsed = repository(item, roles)
    if (!parsed.ok) {
      messages.push(`The repository entry ${index + 1} ${WHERE} was ignored: ${parsed.problem}`)
      return
    }
    roles.add(parsed.value.role)
    entries.push(parsed.value)
    if (parsed.value.url !== null && (record(item)?.owner ?? null) !== null) {
      messages.push(`The repository entry ${index + 1} ${WHERE} has both a url and an owner: the owner is ignored`)
    }
  })
  return { entries, messages }
}

/** A present `mcp` value. `servers`: the names of the MCP servers the plugin defines. */
export function parseMcpNeeds(raw: unknown, servers: ReadonlySet<string>): ParsedNeeds<PluginMcpNeed> {
  if (!Array.isArray(raw)) return { entries: [], messages: [`The MCP servers ${WHERE} were ignored: it must be a list of entries, each with a server`] }
  const entries: PluginMcpNeed[] = []
  const messages: string[] = []
  if (raw.length > MAX_NEEDS) messages.push(`Only the first ${MAX_NEEDS} MCP servers ${WHERE} are used`)
  const seen = new Set<string>()
  raw.slice(0, MAX_NEEDS).forEach((item: unknown, index) => {
    const parsed = mcpNeed(item, servers, seen)
    if (!parsed.ok) {
      messages.push(`The MCP entry ${index + 1} ${WHERE} was ignored: ${parsed.problem}`)
      return
    }
    seen.add(parsed.value.server)
    entries.push(parsed.value)
  })
  return { entries, messages }
}

function mcpNeed(raw: unknown, servers: ReadonlySet<string>, seen: ReadonlySet<string>): Parsed<PluginMcpNeed> {
  const entry = record(raw)
  if (!entry) return bad('it must be an object with a server')
  const server = entry.server
  if (typeof server !== 'string' || server.trim() === '' || LONE_SURROGATE.test(server)) return bad('it needs a server name')
  if (!servers.has(server)) {
    const chars = [...server]
    return bad(`the plugin defines no MCP server named '${chars.length > 64 ? `${chars.slice(0, 64).join('')}…` : server}'`)
  }
  if (seen.has(server)) return bad(`the server '${server}' is listed twice`)
  const described = description(entry.description)
  return described.ok ? { ok: true, value: { server, description: described.value } } : described
}
