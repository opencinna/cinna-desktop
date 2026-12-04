/**
 * A pinned plugin's MCP servers as **managed** Cinna MCP providers (unified
 * addons D5, README §6 q4): one `mcp_providers` row per server the plugin
 * snapshot's `.mcp.json` declares, `managed_by = plugin:<entry_uuid>@<sha>`,
 * attached to every agent that pins that snapshot with the server on. Never
 * native `.mcp.json` loading — one delivery path, one permission ask and one
 * credential form on every engine Cinna conducts.
 *
 * {@link createPluginMcpProviders}'s `sync` reconciles one agent:
 *
 * * Each enabled server of each cached pin gets its snapshot's row (created
 *   on first use) attached. Two agents on the same snapshot share the row;
 *   agents on different snapshots of the same plugin have a row each, so one
 *   never re-points or disconnects the other's server.
 * * A server turned off, or one a block names (the policy, a missing
 *   runtime), is **detached** from the agent and never deleted: its row and
 *   the values the user typed stay for when it comes back.
 * * A row is deleted only when no agent uses it and no pin anywhere
 *   references its snapshot (`deps.referenced`, read only then).
 * * A new snapshot's row starts with the values the user gave the same
 *   server of another snapshot of the plugin, so an Update asks nothing again.
 *
 * What a row holds: the command and args with `${CLAUDE_PLUGIN_ROOT}` already
 * the cached folder, a Python server pointed at the managed uv
 * (`stdioRuntimes.throughManagedUv`), the plugin's own env literals, and a
 * {@link ManagedSpec}: the folder, the names the user fills in (every `${VAR}`
 * placeholder — their values are encrypted, `mcp/managed.ts`) and an HTTP
 * server's declared headers. An `Authorization: Bearer ${X}` header makes the
 * connector a bearer one whose token is asked in its setup step.
 *
 * **One connector per remote OAuth server.** A server that is a plain URL —
 * remote, OAuth, no headers, no bearer token, no `${VAR}` ({@link sharedServerKey})
 * — is not a snapshot's: every plugin, snapshot and agent that declares the
 * same URL (`serverKeyOfConnector`) uses one connector, so one sign-in
 * serves them all and an Update never asks again. That connector is the
 * user's own one for the URL when there is one (never deleted or
 * disconnected here, and let go of only where a plugin attached it), else
 * the plugins' shared one (`managed_by = plugins:remote`), made on first use
 * and deleted once no agent uses it ({@link pluginServerRow}). Links a sync
 * makes are a plugin's (`attached_by 'plugin'`); a link the user made is
 * never this sync's to drop.
 *
 * Pure over its {@link PluginMcpDeps}; `marketplacePluginService` wires the
 * real repos. Core: no Electron.
 */

import {
  encryptManagedSecrets,
  isSharedRemote,
  managedSecrets,
  PLUGIN_SHARED_REMOTE,
  pluginManagedBy,
  pluginOfManagedBy,
  pluginWorkDir,
  missingManagedEnv,
  snapshotKeyOfManagedBy,
  type ManagedSpec
} from '../mcp/managed'
import { runtimeOfCommand, throughManagedUv } from './stdioRuntimes'
import { serverKeyOfConnector } from './addonDirectory/serverIdentity'
import type { McpProviderRow, UpsertInput } from '../db/mcpProviders'
import type { ManagedUvLayout } from '../localdev/toolchain'
import type { PluginMcpServerSpec } from './pluginTree'

/** `${CLAUDE_PLUGIN_ROOT}` (and Codex's spelling) in a plugin's values. */
const ROOT_PLACEHOLDERS = /\$\{(CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}/g
const ANY_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const BEARER_HEADER = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/

export interface PluginMcpDeps {
  rows(userId: string): McpProviderRow[]
  upsert(userId: string, input: UpsertInput): { id: string; created: boolean; row: McpProviderRow }
  /** Delete a row (disconnecting it first). */
  remove(userId: string, id: string): Promise<void>
  /** Drop a live connection so the next connect uses the new config. */
  disconnect(id: string): Promise<void>
  attached(userId: string, agentId: string): string[]
  /** Attach as a plugin's link (`attached_by 'plugin'`); a link that exists stays as it is. */
  attach(userId: string, agentId: string, id: string): void
  detach(userId: string, agentId: string, id: string): void
  /** Whether a plugin's sync made the agent's link to `id` (not the user). */
  attachedByPlugin(agentId: string, id: string): boolean
  /**
   * Fold connector `from` into `into` (`mcpProviderRepo.absorb`): links move as
   * a plugin's, the sign-in moves when `into` has none, `from` is deleted.
   * Synchronous; the caller disconnects `from` after.
   */
  absorb(userId: string, from: string, into: string): boolean
  /** Agents (any) a row is attached to. */
  agentsUsing(id: string): string[]
  /**
   * Every `entry/sha` some agent's pin names (lowercase), or null when the
   * pins cannot all be read — then nothing is deleted.
   */
  referenced(): ReadonlySet<string> | null
  /**
   * The server key of every remote server any pin declares, enabled, disabled
   * or blocked, or null when the pins cannot all be read — then no shared
   * connector is deleted.
   */
  declaredServers(): ReadonlySet<string> | null
  uv(): Pick<ManagedUvLayout, 'uvBin' | 'uvxBin'>
}

/** One plugin pin of the agent, as the sync sees it. */
export interface PluginServers {
  entryUuid: string
  /** The pin's snapshot digest: which row the agent's servers are. */
  sha: string
  /** The cached plugin folder; null when the snapshot is not usable on this computer (its rows are left as they are). */
  dir: string | null
  servers: PluginMcpServerSpec[]
  /** Server names turned off on this agent's pin. */
  disabled: readonly string[]
  /**
   * The whole plugin is turned off for the agent on this computer
   * (`agent_addon_off`). With a usable `dir` the caller lists every server in
   * `disabled`; without one, its links are released rather than kept.
   */
  off?: boolean
}

/** What one server became for the agent. */
export interface ServerOutcome {
  entryUuid: string
  name: string
  mcpProviderId?: string
  /** Not delivered: the sentence why (policy, a missing runtime). */
  blocked?: string
  missingEnv: string[]
  /** The connector's bearer token is still to be given. */
  needsBearer?: boolean
}

const rootFilled = (value: string, dir: string): string => value.replace(ROOT_PLACEHOLDERS, dir)

/** The names a value needs from the user: its `${VAR}`s that are not the plugin root. */
function placeholdersIn(value: string): string[] {
  return [...value.matchAll(ANY_PLACEHOLDER)].map((match) => match[1]).filter((name) => name !== 'CLAUDE_PLUGIN_ROOT' && name !== 'PLUGIN_ROOT')
}

export type ManagedRowSpec = Pick<UpsertInput, 'transportType' | 'command' | 'args' | 'url' | 'env' | 'authType'> & { managedSpec: ManagedSpec }

/**
 * The row a server becomes for the cached folder `dir`. The plugin's env
 * values are its own (literals, and templates such as `${API_KEY}` filled at
 * launch); the user's values live apart, by the slot names this answers.
 */
export function managedRowSpec(
  spec: PluginMcpServerSpec,
  dir: string,
  uv: Pick<ManagedUvLayout, 'uvBin' | 'uvxBin'>,
  /** This snapshot's writable working copy (`pluginWorkDir`), for a uv project with no lock; null: none. */
  work: string | null = null
): ManagedRowSpec {
  const env: Record<string, string> = {}
  const slots = new Set<string>()
  for (const [name, raw] of Object.entries(spec.env)) {
    const value = rootFilled(raw, dir)
    env[name] = value
    for (const asked of placeholdersIn(value)) slots.add(asked)
  }
  for (const value of [spec.command ?? '', ...spec.args, spec.url ?? '']) for (const name of placeholdersIn(rootFilled(value, dir))) slots.add(name)
  if (spec.transport === 'stdio') {
    const command = rootFilled(spec.command ?? '', dir)
    const args = spec.args.map((arg) => rootFilled(arg, dir))
    const run = runtimeOfCommand(command) === 'python' ? throughManagedUv(command, args, uv, dir, work) : { command, args }
    const usesWork = 'usesWork' in run && run.usesWork === true && work !== null
    return {
      transportType: 'stdio',
      command: run.command,
      args: run.args,
      url: null,
      env,
      managedSpec: { root: dir, slots: [...slots].sort(), ...(usesWork ? { work } : {}) }
    }
  }
  const headers: Record<string, string> = {}
  let bearer = false
  for (const [name, raw] of Object.entries(spec.headers)) {
    const value = rootFilled(raw, dir)
    if (name.toLowerCase() === 'authorization' && BEARER_HEADER.test(value.trim())) {
      // The token is the connector's bearer token, given in its setup step.
      bearer = true
      continue
    }
    headers[name] = value
    for (const asked of placeholdersIn(value)) slots.add(asked)
  }
  const hasHeaders = Object.keys(headers).length > 0
  return {
    transportType: spec.transport === 'sse' ? 'sse' : 'streamable-http',
    command: null,
    args: null,
    url: rootFilled(spec.url ?? '', dir),
    env: Object.keys(env).length > 0 ? env : null,
    // Declared headers are the server's own auth: never an OAuth round-trip on top.
    authType: bearer || hasHeaders ? 'bearer' : 'oauth',
    managedSpec: {
      root: dir,
      slots: [...slots].sort(),
      ...(hasHeaders ? { headers } : {}),
      ...(bearer ? { bearer: true } : {})
    }
  }
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** The `managed_spec` of the plugins' shared remote connector: no folder, nothing for the user to fill in. */
export const SHARED_REMOTE_SPEC: ManagedSpec = { slots: [] }

const NO_UV = { uvBin: '', uvxBin: '' }

/**
 * The server key (`serverKeyOfConnector`) a plugin server — as its row spec,
 * or a row — is shared by: a remote OAuth server with no declared headers, no
 * bearer token and nothing to fill in. Null for one that stays per snapshot
 * (local, headers, a bearer token, a `${VAR}`).
 */
export function sharedServerKey(row: { transportType: string; url?: string | null; authType?: string | null; managedSpec?: ManagedSpec | null }): string | null {
  if (row.transportType === 'stdio' || (row.authType ?? 'oauth') !== 'oauth') return null
  const spec = row.managedSpec
  if (spec?.bearer || Object.keys(spec?.headers ?? {}).length > 0 || (spec?.slots ?? []).length > 0) return null
  if (row.url?.includes('${')) return null
  return serverKeyOfConnector({ transportType: row.transportType, url: row.url ?? null })
}

/** {@link sharedServerKey} of a plugin's server as it reads in the snapshot at `dir`. */
export function sharedKeyOfSpec(spec: PluginMcpServerSpec, dir: string): string | null {
  return spec.transport === 'stdio' ? null : sharedServerKey(managedRowSpec(spec, dir, NO_UV))
}

const oldestFirst = (a: McpProviderRow, b: McpProviderRow): number => a.createdAt.getTime() - b.createdAt.getTime()

/** The user's own remote OAuth connector for server `key` (the oldest), if any. */
function userRowFor(rows: readonly McpProviderRow[], key: string): McpProviderRow | undefined {
  return rows
    .filter((row) => !row.managedBy && row.transportType !== 'stdio' && row.authType === 'oauth' && serverKeyOfConnector(row) === key)
    .sort(oldestFirst)[0]
}

/**
 * The one connector plugins use for remote server `key`: the user's own
 * (remote, OAuth) for that URL, else the plugins' shared one; none yet when
 * neither exists. Synchronous, so a lookup and the create after it cannot
 * be split by another sync.
 */
export function sharedRowFor(rows: readonly McpProviderRow[], key: string): McpProviderRow | undefined {
  return userRowFor(rows, key) ?? sharedRemoteRowsFor(rows, key)[0]
}

/** The plugins' shared connectors for server `key`, oldest first (one, unless something went wrong). */
function sharedRemoteRowsFor(rows: readonly McpProviderRow[], key: string): McpProviderRow[] {
  return rows.filter((row) => isSharedRemote(row.managedBy) && serverKeyOfConnector(row) === key).sort(oldestFirst)
}

/**
 * The shared connectors to fold into the user's own connector for the same
 * server, once the user has one (added from the directory, the registry, or
 * by hand — or its URL changed to the server's): `[from, into]` pairs. Each is
 * folded with `absorb`: its agents' links move to the user's connector, and
 * its sign-in too when the user's has none, so no agent is asked to sign in
 * again and none holds two connectors for one server. Pure.
 */
export function sharedRowsToFold(rows: readonly McpProviderRow[], userRow: McpProviderRow): Array<{ from: string; into: string }> {
  if (userRow.managedBy || userRow.transportType === 'stdio' || userRow.authType !== 'oauth') return []
  const key = serverKeyOfConnector(userRow)
  if (!key || userRowFor(rows, key)?.id !== userRow.id) return []
  return sharedRemoteRowsFor(rows, key).map((row) => ({ from: row.id, into: userRow.id }))
}

/**
 * The connector a plugin's server is, among `rows`: for a shareable server
 * the one it shares ({@link sharedRowFor}), else its snapshot's
 * (`plugin:<entry>@<sha>`, by name). What the sync attaches and what the
 * plugin's status reads.
 */
export function pluginServerRow(
  rows: readonly McpProviderRow[],
  plugin: { entryUuid: string; sha: string; dir: string | null },
  spec: PluginMcpServerSpec
): McpProviderRow | undefined {
  const key = sharedKeyOfSpec(spec, plugin.dir ?? '')
  if (key) return sharedRowFor(rows, key)
  const managedBy = pluginManagedBy(plugin.entryUuid, plugin.sha)
  return rows.find((row) => row.managedBy === managedBy && row.name === spec.name)
}

/** One step of {@link planSharedMerge}. */
export type SharedMergeStep =
  | { kind: 'promote'; userId: string; id: string }
  | { kind: 'absorb'; userId: string; from: string; to: string }

/**
 * Fold the per-snapshot connectors made before plugins shared remote OAuth
 * servers into one per server and scope. Per server key: the target is the
 * user's own connector for it, else the shared one, else the best legacy row
 * (one signed in first, then the newest) promoted to the shared one; every
 * other legacy row is absorbed into it (links moved, its sign-in moved when
 * the target has none, then deleted). `rows`: every row of the scopes
 * concerned. Pure; empty once nothing is left to fold.
 */
export function planSharedMerge(rows: readonly McpProviderRow[]): SharedMergeStep[] {
  const groups = new Map<string, McpProviderRow[]>()
  for (const row of rows) {
    if (!pluginOfManagedBy(row.managedBy)) continue
    const key = sharedServerKey(row)
    if (!key) continue
    const group = `${row.userId}\n${key}`
    groups.set(group, [...(groups.get(group) ?? []), row])
  }
  const steps: SharedMergeStep[] = []
  // A shared connector beside the user's own for the same server: folded into the user's.
  for (const userRow of rows) {
    if (userRow.managedBy) continue
    for (const fold of sharedRowsToFold(rows.filter((row) => row.userId === userRow.userId), userRow)) {
      steps.push({ kind: 'absorb', userId: userRow.userId, from: fold.from, to: fold.into })
    }
  }
  for (const [group, legacy] of groups) {
    const [userId, key] = group.split('\n') as [string, string]
    const existing = sharedRowFor(rows.filter((row) => row.userId === userId), key)
    const ranked = [...legacy].sort((a, b) => Number(!!b.authTokensEncrypted) - Number(!!a.authTokensEncrypted) || b.createdAt.getTime() - a.createdAt.getTime())
    const target = existing ?? ranked[0]
    if (!existing) steps.push({ kind: 'promote', userId, id: target.id })
    // The signed-in ones first, so the first sign-in moved is the one the target keeps.
    for (const row of ranked) if (row.id !== target.id) steps.push({ kind: 'absorb', userId, from: row.id, to: target.id })
  }
  return steps
}

export function createPluginMcpProviders(deps: PluginMcpDeps) {
  /**
   * Detach `id` from the agent. A row nothing uses any more: the user's own is
   * left as it is (connected or not); the plugins' shared one is deleted; a
   * snapshot's is disconnected, and deleted when `deletable` (no pin
   * references its snapshot). The plugins' shared one is deleted only when no
   * pin still declares its server (off or blocked included), else it is
   * disconnected, its sign-in kept. `holdShared`: a pin whose declarations
   * cannot be read may still declare it, so it is never deleted.
   */
  async function release(userId: string, agentId: string, row: McpProviderRow, deletable: () => boolean, holdShared = false): Promise<void> {
    deps.detach(userId, agentId, row.id)
    if (!row.managedBy) return
    if (deps.agentsUsing(row.id).length > 0) return
    if (isSharedRemote(row.managedBy) ? !holdShared && !sharedDeclared(row) : deletable()) await deps.remove(userId, row.id)
    else await deps.disconnect(row.id)
  }

  /** Whether a pin still declares the server of shared connector `row`; unreadable pins count as yes. */
  function sharedDeclared(row: McpProviderRow): boolean {
    const declared = deps.declaredServers()
    const key = serverKeyOfConnector(row)
    return declared === null || key === null || declared.has(key)
  }

  /** Values the user gave this server on another snapshot of the plugin, for a new row. */
  async function inherited(userId: string, entryUuid: string, name: string, slots: readonly string[]): Promise<Pick<UpsertInput, 'envSecretEncrypted' | 'bearerTokenEncrypted'>> {
    const uuid = entryUuid.trim().toLowerCase()
    const siblings = deps
      .rows(userId)
      .filter((row) => row.name === name && pluginOfManagedBy(row.managedBy)?.entryUuid === uuid)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    const values: Record<string, string> = {}
    for (const given of await Promise.all(siblings.map((row) => managedSecrets(row)))) {
      for (const slot of slots) if (!(slot in values) && given[slot]) values[slot] = given[slot]
    }
    const token = siblings.find((row) => row.bearerTokenEncrypted)?.bearerTokenEncrypted ?? null
    return { envSecretEncrypted: await encryptManagedSecrets(values), ...(token ? { bearerTokenEncrypted: token } : {}) }
  }

  return {
    /**
     * Reconcile the agent's managed connectors with its plugin pins. `block`
     * answers why a server may not be delivered here (policy, a missing
     * runtime), or null. Answers what each server became.
     */
    async sync(
      userId: string,
      agentId: string,
      plugins: readonly PluginServers[],
      block: (spec: PluginMcpServerSpec) => string | null
    ): Promise<ServerOutcome[]> {
      const outcomes: ServerOutcome[] = []
      const keep = new Set<string>()
      // An off pin whose snapshot is not readable here declares nothing `declaredServers` can see, yet
      // may declare a shared connector it lets go of: that one is only disconnected, its sign-in kept.
      let holdShared = false
      for (const plugin of plugins) {
        const managedBy = pluginManagedBy(plugin.entryUuid, plugin.sha)
        if (!plugin.dir) {
          // Turned off for the agent: it keeps nothing, so the release below lets go of its snapshot rows,
          // and of a plugin-made link to a shared connector (or the user's) that no pin still on keeps —
          // an on pin that is readable keeps what it declares, and one that is not keeps every such link.
          if (plugin.off) {
            holdShared = true
            continue
          }
          // Not usable on this computer: what the agent has of this plugin stays until the snapshot is.
          // A shared connector (or the user's, attached by a plugin) cannot be told apart by plugin: all stay.
          const uuid = plugin.entryUuid.trim().toLowerCase()
          for (const id of deps.attached(userId, agentId)) {
            const row = deps.rows(userId).find((candidate) => candidate.id === id)
            if (!row) continue
            if (pluginOfManagedBy(row.managedBy)?.entryUuid === uuid || isSharedRemote(row.managedBy) || (!row.managedBy && deps.attachedByPlugin(agentId, id))) keep.add(id)
          }
          continue
        }
        const off = new Set(plugin.disabled)
        for (const spec of plugin.servers) {
          const row = deps.rows(userId).find((candidate) => candidate.managedBy === managedBy && candidate.name === spec.name)
          if (off.has(spec.name)) continue
          const blocked = block(spec)
          if (blocked) {
            outcomes.push({ entryUuid: plugin.entryUuid, name: spec.name, blocked, missingEnv: [] })
            continue
          }
          const sharedKey = sharedKeyOfSpec(spec, plugin.dir)
          if (sharedKey) {
            // One connector per remote server: found, or made, and attached with no await in between,
            // so two agents' syncs cannot make two. Never re-pointed or disconnected from here.
            const found = sharedRowFor(deps.rows(userId), sharedKey)
            // The user's own connector for the server beside the shared one: the shared one folds into it
            // (links, and its sign-in when the user's has none), before anything awaits.
            const folded = found ? sharedRowsToFold(deps.rows(userId), found).filter((fold) => deps.absorb(userId, fold.from, fold.into)) : []
            const shared =
              found ??
              deps.upsert(userId, {
                name: spec.name,
                transportType: spec.transport === 'sse' ? 'sse' : 'streamable-http',
                command: null,
                args: null,
                url: managedRowSpec(spec, plugin.dir, NO_UV).url,
                env: null,
                authType: 'oauth',
                enabled: true,
                managedBy: PLUGIN_SHARED_REMOTE,
                managedSpec: SHARED_REMOTE_SPEC
              }).row
            if (!deps.attached(userId, agentId).includes(shared.id)) deps.attach(userId, agentId, shared.id)
            keep.add(shared.id)
            for (const fold of folded) await deps.disconnect(fold.from)
            outcomes.push({ entryUuid: plugin.entryUuid, name: spec.name, mcpProviderId: shared.id, missingEnv: [] })
            continue
          }
          const wanted = managedRowSpec(spec, plugin.dir, deps.uv(), pluginWorkDir(managedBy, spec.name))
          let current = row
          let made = false
          if (!row) {
            const given = await inherited(userId, plugin.entryUuid, spec.name, wanted.managedSpec.slots)
            // Re-read after the keystore: another agent's sync of this snapshot may have made the row meanwhile.
            current = deps.rows(userId).find((candidate) => candidate.managedBy === managedBy && candidate.name === spec.name)
            if (!current) {
              current = deps.upsert(userId, {
                name: spec.name,
                ...wanted,
                enabled: true,
                managedBy,
                ...given
              }).row
              made = true
            }
          }
          if (
            current && !made && (
            current.transportType !== wanted.transportType ||
            (current.command ?? null) !== (wanted.command ?? null) ||
            !sameJson(current.args, wanted.args) ||
            (current.url ?? null) !== (wanted.url ?? null) ||
            !sameJson(current.env, wanted.env) ||
            (wanted.authType !== undefined && current.authType !== wanted.authType) ||
            !sameJson(current.managedSpec, wanted.managedSpec))
          ) {
            // The same snapshot from another folder (another instance's cache): the user's values stay.
            const id = current.id
            current = deps.upsert(userId, { id, name: spec.name, ...wanted, enabled: current.enabled }).row
            await deps.disconnect(id)
          }
          if (!current) continue
          if (!deps.attached(userId, agentId).includes(current.id)) deps.attach(userId, agentId, current.id)
          keep.add(current.id)
          const needsBearer = current.managedSpec?.bearer === true && !current.bearerTokenEncrypted
          outcomes.push({
            entryUuid: plugin.entryUuid,
            name: spec.name,
            mcpProviderId: current.id,
            missingEnv: await missingManagedEnv(current),
            ...(needsBearer ? { needsBearer } : {})
          })
        }
      }
      // Everything managed this agent holds that no pinned, enabled, deliverable server wants now.
      let referenced: ReadonlySet<string> | null | undefined
      const deletable = (row: McpProviderRow) => (): boolean => {
        if (referenced === undefined) referenced = deps.referenced()
        const key = snapshotKeyOfManagedBy(row.managedBy)
        return referenced !== null && (key === null || !referenced.has(key))
      }
      for (const id of deps.attached(userId, agentId)) {
        if (keep.has(id)) continue
        const row = deps.rows(userId).find((candidate) => candidate.id === id)
        if (!row) continue
        // A connector the user attached by hand is never this sync's to drop; one a plugin attached is.
        const plugins = !!pluginOfManagedBy(row.managedBy) || isSharedRemote(row.managedBy)
        if (!plugins && !deps.attachedByPlugin(agentId, id)) continue
        await release(userId, agentId, row, deletable(row), holdShared)
      }
      return outcomes
    },

    /**
     * Delete every managed row of `userId` that no agent uses and no pin
     * references (`referenced`, `entry/sha`) — and the plugins' shared
     * remote connector once no agent uses it. Answers how many went.
     */
    async collectUnreferenced(userId: string, referenced: ReadonlySet<string>): Promise<number> {
      let removed = 0
      for (const row of deps.rows(userId)) {
        if (!pluginOfManagedBy(row.managedBy) && !isSharedRemote(row.managedBy)) continue
        const key = snapshotKeyOfManagedBy(row.managedBy)
        if (key !== null && referenced.has(key)) continue
        if (deps.agentsUsing(row.id).length > 0) continue
        if (isSharedRemote(row.managedBy) && sharedDeclared(row)) continue
        await deps.remove(userId, row.id)
        removed++
      }
      return removed
    }
  }
}

export type PluginMcpProviders = ReturnType<typeof createPluginMcpProviders>
