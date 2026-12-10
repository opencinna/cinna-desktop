/**
 * Marketplace plugins in local agents (unified addons U3): find the claude-
 * and codex-format plugins the marketplaces connected to cinna-core offer,
 * pin one into a kit agent's `marketplace_plugins[]` (contract 1.17.0), move
 * a pin to the entry's current snapshot, turn parts of it off, drop it, and
 * bring every pinned snapshot — and the managed connectors it carries — onto
 * this computer.
 *
 * Built like `marketplaceSkillService.ts`, and sharing its rules:
 *
 * * **Pins, not copies.** The archive core serves (`…/plugins/{id}/archive`)
 *   is downloaded once into the shared read-only cache
 *   (`marketplacePluginCache.ts`); the bytes must equal the server's
 *   `X-Archive-Sha256` **and** the pin's digest before the safe reader
 *   (`kit/skillArchive.ts` `readPluginArchive`) unpacks them.
 * * **Visibility.** A pin whose entry the person cannot see any more is
 *   `unavailable` in {@link marketplacePluginService.status}: no error, and the
 *   cached copy keeps being delivered. Core keeps only the newest snapshot of
 *   a plugin, so a pin left behind is `snapshot_missing` to download but works
 *   from the cache, and reads "Update available".
 * * **Who may change pins** is the catalog's rule (`changeability`).
 * * **Decomposed, not executed blindly.** Skills join the agent's skill
 *   delivery (`pluginSkills.ts`), Claude gets commands / agents / hooks through
 *   a wrapper plugin (`agentPluginWrappers.ts`), OpenCode its commands through
 *   its config, and every MCP server becomes a managed Cinna MCP provider
 *   (`pluginMcpProviders.ts`). A Python server runs through the managed uv,
 *   a Node or Docker one needs that runtime already installed
 *   (`stdioRuntimes.ts`), and core's `policy.stdio_mcp` can forbid them.
 *
 * Every answer is data; nothing a caller can cause is thrown, because a thrown
 * code does not survive IPC. Core service: no Electron, no window.
 */

import { createHash } from 'node:crypto'
import { getProfileScopeUserId, getSettingsScopeUserId } from '../auth/scope'
import { CinnaApiError, KitError } from '../errors'
import { CinnaSessionChanged } from '../auth/cinna-session'
import { CinnaReauthRequired } from '../auth/cinna-oauth'
import { createLogger } from '../logger/logger'
import { runtimeHost } from '../host/runtimeHost'
import { cinnaFetch, cinnaFetchBytes } from './cinna-http'
import { libraryService } from './libraryService'
import { instanceKey } from './pinnedSkillCache'
import { activeListing } from './catalogSkillUpdates'
import { changeability, detachUnusedCredentials, locateKit, pinnedKeys, settle, skillCredentials, skillCredentialsInBackground, type KitTarget } from './catalogSkillService'
import { pluginSettleKey } from '../../shared/serviceCredentials'
import { manifestPath, readManifest, readWithStamp, writeIfUnchanged } from '../kit/manifestIo'
import { MAX_ARCHIVE_BYTES, readPluginArchive, SkillArchiveError } from '../kit/skillArchive'
import { isCatalogPinName } from '../kit/skills'
import { batchPath, BATCH_MAX_IDS, DISCOVER_PAGE_SIZE } from './marketplaceSkillService'
import {
  archiveDigests,
  marketplacePluginCache,
  marketplacePluginCacheRefOf,
  marketplacePluginRefOf,
  pluginSnapshotKeyOf,
  PLUGIN_TREE_MODIFIED_SENTENCE,
  verifyPluginTree,
  type MarketplacePluginRef
} from './marketplacePluginCache'
import { cachedPlugins, disabledOf, pluginPinsOf, pluginSkillRows, type CachedPlugin } from './pluginSkills'
import { isGithubRepoUrl, normalizeRepoUrl, repoUrlParts } from '../../shared/pluginNeeds'
import { parseRepo } from './github/githubCoverage'
import { repositoriesOfPin } from './pluginNeeds/pin'
import { createPluginMcpProviders, planSharedMerge, pluginServerRow, sharedKeyOfSpec, SHARED_REMOTE_SPEC, type PluginMcpProviders, type ServerOutcome } from './pluginMcpProviders'
import { pluginTitleOf, readPluginAgents, readPluginCommand, readPluginTree, type PluginMcpServerSpec } from './pluginTree'
import { serverKeyOfConnector } from './addonDirectory/serverIdentity'
import { runtimeOfCommand, stdioRuntimes, STDIO_RUNTIME_TEXT } from './stdioRuntimes'
import { addonPolicies } from './addonDirectory/policy'
import { agentSkillRows } from '../kit/skills'
import { catalogSkillCache } from './catalogSkillCache'
import { marketplaceSkillCache } from './marketplaceSkillCache'
import { mcpProviderRepo, type McpProviderRow } from '../db/mcpProviders'
import { agentMcpRepo } from '../db/agentMcp'
import { agentAddonOffRepo, connectorsOffFor, pluginsOffFor } from '../db/agentAddonOff'
import { pluginOffKey } from '../../shared/addons/agentOff'
import { agentMcpService } from './agentMcpService'
import { mcpManager } from '../mcp/manager'
import {
  collectPluginWork,
  discardPluginWork,
  isSharedRemote,
  managedLaunchBlock,
  managedNeedsBearer,
  missingManagedEnv,
  PLUGIN_SHARED_REMOTE,
  pluginManagedBy,
  pluginOfManagedBy,
  snapshotKeyOfManagedBy
} from '../mcp/managed'
import type { McpProviderConfig } from '../mcp/types'
import { managedUvLayout } from '../localdev/toolchain'
import { effectiveEngine, type AgentEngine } from '../../shared/engine'
import { compatibilityOf, engineSupports, ENGINE_LABELS, listsUpFront } from '../../shared/addons/engineSupport'
import type { ConnectorTools, EstimateInput } from '../../shared/addons/contextEstimate'
import type { AddonComponents, AddonMcpServerComponent, AddonNextStep, AddonPolicy } from '../../shared/addons/directory'
import type { CinnaAgentManifest, MarketplacePluginPin } from '../../shared/kit/manifest'
import type {
  PluginActionResult,
  PluginDisabledInput,
  PluginPinStatus,
  PluginRefusal,
  PluginRefused,
  PluginRevealResult,
  PluginServerStatus,
  PluginStatusResult
} from '../../shared/addons/plugins'

const logger = createLogger('marketplace-plugins')

/** The plugin formats a local agent can pin (skills-format entries are marketplace skills). */
export const PLUGIN_TYPES = ['claude', 'codex'] as const
const DISCOVER_MAX_PAGES = 10

export function pluginDiscoverPath(type: string, skip: number, limit: number): string {
  return `/api/v1/llm-plugins/discover?plugin_type=${encodeURIComponent(type)}&skip=${skip}&limit=${limit}`
}

/** One entry's snapshot archive, by digest (every format). */
export function pluginArchivePath(entryUuid: string, sha256: string): string {
  return `/api/v1/llm-plugins/plugins/${encodeURIComponent(entryUuid)}/archive?sha256=${encodeURIComponent(sha256)}`
}

export const MARKETPLACE_PLUGIN_SENTENCES: Record<PluginRefusal, string> = {
  no_account: 'Marketplace plugins need a Cinna account.',
  not_found: 'That agent or plugin is no longer here.',
  not_kit_agent: 'Only an agent with a cinna-agent.json can hold plugins.',
  read_only: 'This agent is shared with you to use. Its plugins change when the team shares a new version.',
  access_unknown: 'This shared agent is not in your catalog listing, so its plugins cannot be changed here.',
  already_added: 'This agent already has this plugin.',
  unsupported: 'This plugin cannot be added: its marketplace has no copy of it to download.',
  preparing: 'Being prepared on the server',
  snapshot_missing: 'The server no longer keeps this version of the plugin.',
  download_failed: 'The plugin could not be downloaded.',
  hash_mismatch: 'The download did not match the marketplace’s copy, so nothing was kept.',
  invalid_archive: 'The plugin’s files could not be unpacked safely.',
  too_large: 'The plugin is larger than 16 MB.',
  manifest_modified: 'cinna-agent.json changed while the plugin was downloading. Try again.',
  write_failed: 'The plugin could not be saved on this computer.',
  reauth_required: 'Sign in to Cinna again to use marketplace plugins.',
  network: 'The marketplaces could not be reached. Try again.',
  blocked: STDIO_RUNTIME_TEXT.policy,
  runtime_failed: STDIO_RUNTIME_TEXT.uvFailed
}

export const PLUGIN_STATUS_TEXT = {
  unavailable: 'No longer available to you',
  update: 'Update available',
  notVisible: 'This plugin is no longer in a marketplace you can see.',
  hooksEngine: (engine: AgentEngine) => `Hooks run on Claude only, not on ${ENGINE_LABELS[engine]}.`,
  hooksPolicy: 'Plugin hooks are turned off by your admin.',
  notCached: 'This plugin is not on this computer yet.'
} as const

/** "This agent already has …": the same entry, or another marketplace's plugin of the same name. */
function alreadyAdded(existing: MarketplacePluginPin, pin: MarketplacePluginPin): PluginRefused {
  if (pinsEntry(existing, pin.entry_uuid)) return refused('already_added')
  const from = typeof existing.marketplace_name === 'string' && existing.marketplace_name.trim() !== '' ? existing.marketplace_name.trim() : 'another marketplace'
  return refused('already_added', `This agent already has a plugin named ${pin.name} from ${from}.`)
}

/** The pin of the agent that a new `pin` collides with: the same entry, or the same name. */
function collision(pins: readonly MarketplacePluginPin[], pin: MarketplacePluginPin): MarketplacePluginPin | null {
  return pins.find((existing) => pinsEntry(existing, pin.entry_uuid)) ?? pins.find((existing) => rec(existing)?.name === pin.name) ?? null
}

function refused(code: PluginRefusal, message?: string): PluginRefused {
  return { ok: false, code, message: message ?? MARKETPLACE_PLUGIN_SENTENCES[code] }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const rec = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const strs = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])

/* ---------------------------------------------------------------- entries */

/** core's `components` (snake_case) as the directory's shape; undefined when absent. */
export function componentsOf(raw: unknown): AddonComponents | undefined {
  const c = rec(raw)
  if (!c) return undefined
  const hooks = rec(c.hooks)
  return {
    skills: (Array.isArray(c.skills) ? c.skills : []).flatMap((s) => {
      const skill = rec(s)
      const name = textOrNull(skill?.name)
      return name ? [{ name, hasScripts: skill?.has_scripts === true }] : []
    }),
    commands: strs(c.commands),
    agents: strs(c.agents),
    hooks: hooks ? { events: strs(hooks.events) } : null,
    mcpServers: (Array.isArray(c.mcp_servers) ? c.mcp_servers : []).flatMap((s): AddonMcpServerComponent[] => {
      const server = rec(s)
      const name = textOrNull(server?.name)
      if (!server || !name) return []
      const transport = server.transport === 'http' || server.transport === 'sse' ? server.transport : 'stdio'
      const runtime = server.runtime === 'node' || server.runtime === 'python' || server.runtime === 'docker' ? server.runtime : null
      const auth = server.auth === 'oauth' || server.auth === 'bearer' || server.auth === 'env' ? server.auth : 'none'
      const env = (Array.isArray(server.env) ? server.env : []).flatMap((e) => {
        const item = rec(e)
        const envName = textOrNull(item?.name)
        return envName ? [{ name: envName, secret: item?.secret === true }] : []
      })
      return [{ name, transport, runtime, auth, env }]
    }),
    lspServers: strs(c.lsp_servers)
  }
}

/** One plugin row of `/discover` or the batch lookup, as core sends it. */
export interface MarketplacePluginEntry {
  entryUuid: string
  name: string
  /** The marketplace's display title, when it sends one. */
  title: string | null
  description: string
  pluginType: string
  marketplaceUuid: string
  marketplaceName: string
  marketplaceOwner: string | null
  author: string | null
  repositoryUrl: string | null
  homepage: string | null
  category: string | null
  version: string | null
  commitHash: string | null
  supported: boolean
  unsupportedReason: string | null
  archiveSha256: string | null
  archiveSize: number | null
  /** `pending` | `ready` | `failed`, or null when core has none for it. */
  snapshotStatus: 'pending' | 'ready' | 'failed' | null
  snapshotReason: string | null
  runsCode: boolean | null
  components: AddonComponents | null
}

export function toPluginEntry(raw: unknown): MarketplacePluginEntry | null {
  const row = rec(raw)
  const entryUuid = textOrNull(row?.id)
  if (!row || !entryUuid) return null
  const digest = textOrNull(row.archive_sha256)
  const size = row.archive_size
  const status = row.snapshot_status === 'pending' || row.snapshot_status === 'ready' || row.snapshot_status === 'failed' ? row.snapshot_status : null
  return {
    entryUuid,
    name: textOrNull(row.name) ?? '',
    title: textOrNull(row.title) ?? textOrNull(row.display_name),
    description: textOrNull(row.description) ?? '',
    pluginType: textOrNull(row.plugin_type) ?? '',
    marketplaceUuid: textOrNull(row.marketplace_id) ?? '',
    marketplaceName: textOrNull(row.marketplace_name) ?? '',
    marketplaceOwner: textOrNull(row.marketplace_owner),
    author: textOrNull(row.author_name),
    repositoryUrl: textOrNull(row.repository_url),
    homepage: textOrNull(row.homepage),
    category: textOrNull(row.category),
    version: textOrNull(row.version),
    commitHash: textOrNull(row.commit_hash) ?? textOrNull(row.source_commit_hash),
    supported: row.supported !== false,
    unsupportedReason: textOrNull(row.unsupported_reason),
    archiveSha256: digest && /^[0-9a-fA-F]{64}$/.test(digest) ? digest.toLowerCase() : null,
    archiveSize: typeof size === 'number' && Number.isFinite(size) ? size : null,
    snapshotStatus: status,
    snapshotReason: textOrNull(row.snapshot_reason),
    runsCode: typeof row.runs_code === 'boolean' ? row.runs_code : null,
    components: componentsOf(row.components) ?? null
  }
}

const isPluginType = (type: string): boolean => (PLUGIN_TYPES as readonly string[]).includes(type)

interface EntryPage {
  data?: unknown
  count?: unknown
}

/** The visible plugin entries among `ids`, by lowercase id. */
async function lookupEntries(profile: string, ids: readonly string[]): Promise<Map<string, MarketplacePluginEntry>> {
  const unique = [...new Set(ids.map((id) => id.trim().toLowerCase()).filter((id) => id !== ''))]
  const found = new Map<string, MarketplacePluginEntry>()
  for (let at = 0; at < unique.length; at += BATCH_MAX_IDS) {
    const page = await cinnaFetch<EntryPage>(profile, batchPath(unique.slice(at, at + BATCH_MAX_IDS)))
    const rows = Array.isArray(page?.data) ? page.data : []
    for (const entry of rows.map(toPluginEntry)) if (entry) found.set(entry.entryUuid.toLowerCase(), entry)
  }
  return found
}

function readRefusal(err: unknown): PluginRefused {
  if (err instanceof CinnaReauthRequired) return refused('reauth_required')
  if (err instanceof CinnaApiError) {
    if (err.code === 'reauth_required') return refused('reauth_required')
    if (err.code === 'not_cinna_user' || err.code === 'missing_server_url') return refused('no_account')
  }
  logger.warn('marketplace plugins could not be read', { error: err instanceof Error ? err.message : String(err) })
  return refused('network')
}

/* ------------------------------------------------------------- downloads */

interface NotAvailable {
  ok: false
  notAvailable: true
}

type FetchOutcome = { ok: true } | PluginRefused | NotAvailable

const inFlight = new Map<string, Promise<FetchOutcome>>()

function detailCode(err: CinnaApiError): string | null {
  try {
    const parsed = JSON.parse(err.detail ?? '') as { detail?: { code?: unknown } }
    return typeof parsed?.detail?.code === 'string' ? parsed.detail.code : null
  } catch {
    return null
  }
}

function downloadRefusal(err: unknown): PluginRefused | NotAvailable {
  if (err instanceof CinnaReauthRequired) return refused('reauth_required')
  if (err instanceof CinnaApiError) {
    if (err.code === 'reauth_required' && err.status === 403) return refused('download_failed', 'The server did not allow this download.')
    if (err.code === 'reauth_required') return refused('reauth_required')
    const code = detailCode(err)
    if (err.status === 404 && code === 'snapshot_missing') return refused('snapshot_missing')
    if (err.status === 404) return { ok: false, notAvailable: true }
    if (err.status === 409 && code === 'snapshot_pending') return refused('preparing')
    if (err.status === 409) return refused('unsupported')
    if (err.code === 'not_cinna_user' || err.code === 'missing_server_url') return refused('no_account')
    return refused('download_failed', `The plugin could not be downloaded: ${err.message}`.slice(0, 300))
  }
  if (err instanceof CinnaSessionChanged) return refused('download_failed', 'The Cinna account changed during the download.')
  if (err instanceof SkillArchiveError) return refused('invalid_archive', err.message)
  return refused('download_failed', `The plugin could not be downloaded: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300))
}

/**
 * Fetch one pinned snapshot into the active instance's cache. The bytes must
 * equal both the server's `X-Archive-Sha256` and the pin's digest before they
 * are unpacked; any failure leaves the cache as it was and is remembered for
 * the plugin's row. One download per snapshot at a time.
 */
function fetchSnapshot(profile: string, host: string, target: MarketplacePluginRef): Promise<FetchOutcome> {
  const instance = instanceKey(host)
  const safe = marketplacePluginCacheRefOf(target)
  if (safe === null) return Promise.resolve(refused('download_failed', 'This pin does not name a marketplace plugin that can be downloaded.'))
  const key = `${instance}/${safe.uuid}/${safe.sha}/${safe.name}`
  const running = inFlight.get(key)
  if (running) return running
  const run = (async (): Promise<FetchOutcome> => {
    if (marketplacePluginCache.has(instance, target)) return { ok: true }
    let outcome: FetchOutcome
    try {
      const answer = await cinnaFetchBytes(profile, pluginArchivePath(safe.uuid, safe.sha), { maxBytes: MAX_ARCHIVE_BYTES })
      if (!answer.ok) {
        outcome = refused('too_large')
      } else {
        const digest = sha256(answer.bytes)
        const declared = (answer.headers.get('x-archive-sha256') ?? '').trim().toLowerCase()
        if (declared === '' || digest !== declared || digest !== safe.sha) {
          logger.warn('marketplace plugin digest mismatch', { name: target.name })
          outcome = refused('hash_mismatch')
        } else {
          const archive = readPluginArchive(answer.bytes, safe.name)
          try {
            // Every file's digest goes in the marker: a launch re-checks the tree against it.
            marketplacePluginCache.install(instance, { ...target, files: archiveDigests(archive) }, archive)
            outcome = { ok: true }
          } catch (err) {
            logger.warn('marketplace plugin could not be cached', { name: target.name, error: String(err) })
            outcome = refused('write_failed')
          }
        }
      }
    } catch (err) {
      outcome = downloadRefusal(err)
    }
    if (outcome.ok) marketplacePluginCache.clearFailure(target)
    else if ('notAvailable' in outcome) marketplacePluginCache.recordNotAvailable(target)
    else marketplacePluginCache.recordFailure(target, outcome.message)
    return outcome
  })().finally(() => inFlight.delete(key))
  inFlight.set(key, run)
  return run
}

function phrased(outcome: FetchOutcome): { ok: true } | PluginRefused {
  if (outcome.ok) return outcome
  if ('notAvailable' in outcome) return refused('not_found', PLUGIN_STATUS_TEXT.notVisible)
  return outcome
}

/* ---------------------------------------------------------------- agents */

function pinsOf(manifest: CinnaAgentManifest): MarketplacePluginPin[] {
  return Array.isArray(manifest.marketplace_plugins) ? manifest.marketplace_plugins : []
}

function pinsEntry(pin: unknown, uuid: string): boolean {
  const value = rec(pin)?.entry_uuid
  return typeof value === 'string' && value.trim().toLowerCase() === uuid.trim().toLowerCase()
}

function locate(userId: string, agentId: string): KitTarget | PluginRefused {
  const kit = locateKit(userId, agentId)
  return 'ok' in kit ? refused(kit.code === 'not_kit_agent' ? 'not_kit_agent' : 'not_found') : kit
}

function writePins(
  dir: string,
  change: (manifest: CinnaAgentManifest, pins: MarketplacePluginPin[]) => MarketplacePluginPin[] | PluginRefused
): { ok: true } | PluginRefused {
  const path = manifestPath(dir)
  try {
    const { manifest, stamp } = readWithStamp(path)
    const next = change(manifest, pinsOf(manifest))
    if (!Array.isArray(next)) return next
    writeIfUnchanged(path, { ...manifest, marketplace_plugins: next }, stamp)
    return { ok: true }
  } catch (err) {
    if (err instanceof KitError && err.code === 'manifest_modified') return refused('manifest_modified')
    if (err instanceof KitError) return refused('write_failed', err.message)
    throw err
  }
}

function account(): { profile: string; host: string } | PluginRefused {
  const profile = getProfileScopeUserId()
  const host = libraryService.hostOf(profile)
  return host === null ? refused('no_account') : { profile, host }
}

/** Why an entry cannot be pinned as it stands, or null. */
function entryRefusal(entry: MarketplacePluginEntry): PluginRefused | null {
  if (!isPluginType(entry.pluginType)) return refused('unsupported')
  if (entry.snapshotStatus === 'pending' && entry.archiveSha256 === null) return refused('preparing')
  if (!entry.supported || entry.archiveSha256 === null || !isCatalogPinName(entry.name)) return refused('unsupported')
  return null
}

function pinOf(entry: MarketplacePluginEntry): MarketplacePluginPin {
  return {
    entry_uuid: entry.entryUuid.toLowerCase(),
    marketplace_uuid: entry.marketplaceUuid,
    marketplace_name: entry.marketplaceName,
    name: entry.name,
    archive_sha256: entry.archiveSha256 ?? '',
    version: entry.version,
    commit_hash: entry.commitHash
  }
}

async function guarded<T extends { ok: boolean }>(verb: string, run: () => Promise<T | PluginRefused>): Promise<T | PluginRefused> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof CinnaReauthRequired || (err instanceof CinnaApiError && err.code === 'reauth_required')) return refused('reauth_required')
    if (err instanceof CinnaApiError) {
      if (err.code === 'not_cinna_user' || err.code === 'missing_server_url') return refused('no_account')
      logger.warn(`marketplace plugin ${verb}: the server could not be read`, { error: err.message })
      return refused('network')
    }
    logger.error(`marketplace plugin ${verb} failed`, { error: err instanceof Error ? err.message : String(err) })
    return refused('write_failed', `Something went wrong: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300))
  }
}

/* ------------------------------------------------------- managed servers */

const managedProviders: PluginMcpProviders = createPluginMcpProviders({
  rows: (userId) => mcpProviderRepo.list(userId),
  upsert: (userId, input) => mcpProviderRepo.upsert(userId, input),
  remove: async (userId, id) => {
    await mcpManager.disconnect(id).catch(() => undefined)
    mcpProviderRepo.delete(userId, id)
  },
  disconnect: async (id) => {
    await mcpManager.disconnect(id).catch(() => undefined)
  },
  attached: (userId, agentId) => agentMcpRepo.listProviderIds(userId, agentId),
  attach: (_userId, agentId, id) => {
    agentMcpRepo.attach(agentId, id, 'plugin')
  },
  detach: (_userId, agentId, id) => {
    agentMcpRepo.detach(agentId, id)
  },
  attachedByPlugin: (agentId, id) => agentMcpRepo.attachedBy(agentId, id) === 'plugin',
  absorb: (userId, from, into) => mcpProviderRepo.absorb(userId, from, into),
  agentsUsing: (id) => agentMcpRepo.agentIdsFor(id),
  referenced: () => {
    const pinned = pinnedKeys((manifest) => pinsOf(manifest).map(pluginSnapshotKeyOf))
    return pinned.ok ? pinned.keep : null
  },
  declaredServers: () => {
    const pinned = pinnedServerKeys()
    return pinned.ok ? pinned.keep : null
  },
  uv: () => managedUvLayout()
})

/**
 * The server key of every remote server any agent's pin declares, enabled,
 * disabled or blocked. A pin whose snapshot is not readable here (missing,
 * failed, modified) declares nothing: an agent whose snapshot is gone keeps
 * its link to a shared row (the sync leaves it), and that link is what keeps
 * the row. Only a manifest that cannot be read makes the answer unknown — a
 * failed download elsewhere must not keep every unused shared row forever.
 * The exception is a pin turned off for an agent (`agent_addon_off`) whose
 * snapshot is not readable: an off pin without a cache released its shared
 * link, so it must still count as declaring it — and since what it declares
 * cannot be read, the answer is unknown. Matched by pin name across agents,
 * which errs on the side of keeping.
 */
function pinnedServerKeys(): ReturnType<typeof pinnedKeys> {
  const offNames = agentAddonOffRepo.pluginNamesAnyAgent()
  let offUnreadable = false
  const pinned = pinnedKeys((manifest) =>
    cachedPlugins(manifest).flatMap((plugin) => {
      if (!plugin.dir || !plugin.tree) {
        if (offNames.has(plugin.pin.name)) offUnreadable = true
        return []
      }
      const dir = plugin.dir
      return plugin.tree.mcpServers.map((spec) => sharedKeyOfSpec(spec, dir))
    })
  )
  if (pinned.ok && offUnreadable) return { ok: false, reason: 'a plugin turned off for an agent is not readable on this computer' }
  return pinned
}

/**
 * Delete every managed plugin connector of `userId` that no agent uses and no
 * pin anywhere references (`collectUnreferenced`) — after a Remove or an
 * Update, so a connector the user had switched off (detached, never looked at
 * by the agent's sync) goes with the last pin of its snapshot. Skipped when
 * any agent's pins cannot be read. Never throws.
 */
async function releaseUnreferenced(userId: string): Promise<void> {
  try {
    const pinned = pinnedKeys((manifest) => pinsOf(manifest).map(pluginSnapshotKeyOf))
    if (!pinned.ok) return
    const removed = await managedProviders.collectUnreferenced(userId, pinned.keep)
    if (removed > 0) logger.info('unreferenced plugin connectors removed', { removed })
  } catch (err) {
    logger.warn('unreferenced plugin connectors could not be removed', { error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Fold the per-snapshot connectors plugins made for a plain remote OAuth
 * server before such servers were shared into one connector per server and
 * scope (`planSharedMerge`): the user's own for the URL, else the shared one,
 * else the best of them promoted (signed in first, then newest). The others'
 * agent links move to it, a sign-in moves when it has none, and they are
 * deleted. Synchronous, before any profile activates (nothing is connected
 * yet). Idempotent; never throws — a step that fails is logged and the rest go on.
 */
function mergeSharedRemoteConnectors(): void {
  let steps: ReturnType<typeof planSharedMerge>
  try {
    const scopes = new Set(mcpProviderRepo.listAllManaged().filter((row) => pluginOfManagedBy(row.managedBy)).map((row) => row.userId))
    steps = planSharedMerge([...scopes].flatMap((userId) => mcpProviderRepo.list(userId)))
  } catch (err) {
    logger.warn('plugin connectors could not be read to share them', { error: err instanceof Error ? err.message : String(err) })
    return
  }
  for (const step of steps) {
    try {
      if (step.kind === 'promote') {
        mcpProviderRepo.setManaged(step.userId, step.id, PLUGIN_SHARED_REMOTE, SHARED_REMOTE_SPEC)
        logger.info('plugin connector now shared by its server', { providerId: step.id })
      } else {
        void mcpManager.disconnect(step.from).catch(() => undefined)
        if (mcpProviderRepo.absorb(step.userId, step.from, step.to)) logger.info('plugin connector folded into the shared one', { providerId: step.from, into: step.to })
      }
    } catch (err) {
      logger.warn('a plugin connector could not be shared', { step: step.kind, error: err instanceof Error ? err.message : String(err) })
    }
  }
}

/**
 * Remove the writable working copies (`plugin-work/<entry>/<sha>`) of every
 * snapshot no pin anywhere references and no managed connector still runs
 * (after an Update or a Remove). Skipped when any agent's pins cannot be
 * read. Never throws.
 */
function pruneWorkCopies(): void {
  try {
    const pinned = pinnedKeys((manifest) => pinsOf(manifest).map(pluginSnapshotKeyOf))
    if (!pinned.ok) return
    const keep = new Set(pinned.keep)
    for (const row of mcpProviderRepo.listAllManaged()) {
      const key = snapshotKeyOfManagedBy(row.managedBy)
      if (key !== null) keep.add(key)
    }
    const removed = collectPluginWork(keep)
    if (removed > 0) logger.info('plugin working copies removed', { removed })
  } catch (err) {
    logger.warn('plugin working copies could not be pruned', { error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * One chain of pin writes and syncs per agent: an add, update, remove,
 * set-disabled or background ensure runs only once the one before it on the
 * same agent has settled, so a slow ensure can never sync from a manifest a
 * remove already changed.
 */
const agentChains = new Map<string, Promise<unknown>>()

function serialized<T>(agentId: string, run: () => Promise<T>): Promise<T> {
  const before = agentChains.get(agentId) ?? Promise.resolve()
  const next = before.then(run, run)
  const settled = next.then(
    () => undefined,
    () => undefined
  )
  agentChains.set(agentId, settled)
  void settled.then(() => {
    if (agentChains.get(agentId) === settled) agentChains.delete(agentId)
  })
  return next
}

/** Live sessions of the agent re-list their tools after its connectors moved. */
function refreshAgentTools(agentId: string): void {
  void import('./conductorBridge')
    .then(({ conductorBridge }) => conductorBridge.refreshAgent(agentId))
    .catch((error) => logger.warn('Could not refresh agent tools', { agentId, error: String(error) }))
}

/**
 * Why a server cannot be installed here — the policy, a missing Node or
 * Docker — synchronously from this session's probes (`known`), which the
 * async callers settle first.
 */
function serverBlock(policy: AddonPolicy, known: { node: boolean; docker: boolean }) {
  return (spec: { transport: string; command: string | null }): string | null => {
    if (spec.transport !== 'stdio') return null
    if (!policy.stdioMcp) return STDIO_RUNTIME_TEXT.policy
    const runtime = runtimeOfCommand(spec.command)
    if (runtime === 'node' && !known.node) return STDIO_RUNTIME_TEXT.node
    if (runtime === 'docker' && !known.docker) return STDIO_RUNTIME_TEXT.docker
    return null
  }
}

/** This session's answer for Node and Docker, asked only when some server is a local one (each probe runs once a session). */
async function knownRuntimes(servers: readonly Pick<PluginMcpServerSpec, 'transport'>[]): Promise<{ node: boolean; docker: boolean }> {
  if (!servers.some((spec) => spec.transport === 'stdio')) return { node: true, docker: true }
  const [node, docker] = await Promise.all([stdioRuntimes.available('node'), stdioRuntimes.available('docker')])
  return { node, docker }
}

/**
 * Reconcile the agent's managed connectors with its plugins as they are on
 * disk now. The runtimes are settled first, then the manifest is read: the
 * sync works from what is pinned after the last await, never from a copy
 * read before one. A plugin the agent turned off on this computer
 * (`agent_addon_off`) is synced as if every one of its servers were turned
 * off on the pin: the links a plugin made are released, nothing is deleted.
 */
async function syncServers(userId: string, agentId: string, dir: string): Promise<ServerOutcome[]> {
  const known = await knownRuntimes(cachedPlugins(readManifest(manifestPath(dir))).flatMap((plugin) => plugin.tree?.mcpServers ?? []))
  const plugins = cachedPlugins(readManifest(manifestPath(dir)))
  const pluginsOff = pluginsOffFor(agentId)
  const block = serverBlock(addonPolicies.get(userId), known)
  const before = agentMcpRepo.listProviderIds(userId, agentId).join(',')
  const outcomes = await managedProviders.sync(
    userId,
    agentId,
    plugins.map((plugin) => ({
      entryUuid: plugin.pin.entry_uuid,
      sha: plugin.pin.archive_sha256,
      dir: plugin.dir,
      servers: plugin.tree?.mcpServers ?? [],
      disabled: pluginsOff.has(plugin.pin.name) ? (plugin.tree?.mcpServers ?? []).map((spec) => spec.name) : disabledOf(plugin.pin).mcpServers,
      ...(pluginsOff.has(plugin.pin.name) ? { off: true } : {})
    })),
    block
  )
  if (agentMcpRepo.listProviderIds(userId, agentId).join(',') !== before) refreshAgentTools(agentId)
  return outcomes
}

/** The plugin's connectors that need nothing more of the user: what its Add starts at once. */
function readyToStart(outcomes: readonly ServerOutcome[], entryUuid: string): string[] {
  const uuid = entryUuid.toLowerCase()
  return outcomes.flatMap((outcome) =>
    outcome.entryUuid.toLowerCase() === uuid && outcome.mcpProviderId && !outcome.blocked && outcome.missingEnv.length === 0 && !outcome.needsBearer
      ? [outcome.mcpProviderId]
      : []
  )
}

/**
 * A remote OAuth connector with no tokens whose server has said it needs the
 * user (a non-interactive connect asked for a sign-in), or whose sign-in is
 * under way: its step is the sign-in (as `thisComputer.setupOf` reads it).
 */
function needsSignIn(row: McpProviderRow): boolean {
  if (row.transportType === 'stdio' || row.authType === 'bearer' || row.authTokensEncrypted) return false
  return mcpManager.needsUser(row.id) || mcpManager.getConnection(row.id)?.status === 'awaiting-auth'
}

/** One MCP server of a plugin as the agent has it, and why it needs the user when it does. */
interface ServerStanding {
  status: PluginServerStatus
  /** The user turned its connector off for this agent (`agent_addon_off`). */
  connectorOff: boolean
}

/**
 * Where each MCP server of each of `plugins` stands for the agent: blocked here, turned off, the
 * connector it runs as, and the step that connector needs. Shared by the plugin's row
 * ({@link marketplacePluginService.status}) and the plugin needs. `pluginsOff`: the plugins turned
 * off for the agent, whose connectors are not the plugin's to show. Keyed by pin, then server name.
 */
async function serverStandings(
  userId: string,
  agentId: string,
  plugins: readonly CachedPlugin[],
  pluginsOff: ReadonlySet<string>
): Promise<Map<CachedPlugin, Map<string, ServerStanding>>> {
  const connectorsOff = connectorsOffFor(agentId)
  const known = await knownRuntimes(plugins.flatMap((plugin) => plugin.tree?.mcpServers ?? []))
  const block = serverBlock(addonPolicies.get(userId), known)
  const attached = new Set(agentMcpRepo.listProviderIds(userId, agentId))
  const providerRows = mcpProviderRepo.list(userId)
  const attachedRows = providerRows.filter((row) => attached.has(row.id))
  // Decrypted up front: the values a row still needs, for the attached managed rows the list below shows.
  const missingOf = new Map(await Promise.all(providerRows.filter((row) => row.managedBy && attached.has(row.id))
    .map(async (row) => [row.id, await missingManagedEnv(row)] as const)))
  return new Map(plugins.map((plugin) => {
    const pin = plugin.pin
    const off = disabledOf(pin)
    const standings = (plugin.tree?.mcpServers ?? []).map((spec): [string, ServerStanding] => {
      const disabled = off.mcpServers.includes(spec.name)
      const found = pluginsOff.has(pin.name) ? undefined : pluginServerRow(attachedRows, { entryUuid: pin.entry_uuid, sha: pin.archive_sha256, dir: plugin.dir }, spec)
      // Not the plugin's to show: a connector still attached while the plugin is off is the user's own
      // (the sync let go of every link it made), and one the user turned off for the agent keeps its
      // own switch — each is its own card on the Addons tab, never folded into this row.
      const row = found && connectorsOff.has(found.id) && agentMcpRepo.attachedBy(agentId, found.id) !== 'plugin' ? undefined : found
      const blocked = disabled ? null : block(spec)
      const missing = row ? (missingOf.get(row.id) ?? []) : []
      const setup: AddonNextStep | undefined =
        row && !row.enabled ? 'enable' : missing.length > 0 ? 'env' : row && managedNeedsBearer(row) ? 'bearer' : row && needsSignIn(row) ? 'oauth' : undefined
      const status: PluginServerStatus = {
        name: spec.name,
        transport: spec.transport,
        disabled,
        ...(row && !disabled ? { mcpProviderId: row.id } : {}),
        ...(blocked ? { blocked } : {}),
        ...(setup ? { setup } : {}),
        ...(missing.length > 0 ? { missingEnv: missing } : {})
      }
      return [spec.name, { status, connectorOff: !!found && connectorsOff.has(found.id) }]
    })
    return [plugin, new Map(standings)]
  }))
}

/** The add's next step: settings values, or an access token, one of the plugin's new connectors still needs. */
function nextOf(outcomes: readonly ServerOutcome[], entryUuid: string): AddonNextStep | null {
  const uuid = entryUuid.toLowerCase()
  const mine = outcomes.filter((outcome) => outcome.entryUuid.toLowerCase() === uuid)
  if (mine.some((outcome) => outcome.missingEnv.length > 0)) return 'env'
  if (mine.some((outcome) => outcome.needsBearer)) return 'bearer'
  return null
}

/**
 * The downloaded snapshot `target` as it will run: its tree, why its servers
 * cannot be delivered here (the policy, a missing Node or Docker — judged by
 * the real commands in its `.mcp.json`, not core's description), and the
 * managed uv when one is Python. Answers a refusal, or the tree's servers.
 */
async function readyToPin(userId: string, target: MarketplacePluginRef): Promise<PluginRefused | { ok: true }> {
  const state = marketplacePluginCache.resolve(target)
  if (state.state !== 'ready') return refused('write_failed')
  if (!verifyPluginTree(state.dir)) return refused('invalid_archive', PLUGIN_TREE_MODIFIED_SENTENCE)
  const servers = readPluginTree(state.dir).mcpServers
  const block = serverBlock(addonPolicies.get(userId), await knownRuntimes(servers))
  const blocked = servers.map(block).find((reason) => reason !== null)
  if (blocked) return refused('blocked', blocked)
  if (servers.some((spec) => spec.transport === 'stdio' && runtimeOfCommand(spec.command) === 'python')) {
    try {
      await stdioRuntimes.ensureUv()
    } catch (err) {
      logger.warn('the managed uv could not be installed for a plugin', { error: err instanceof Error ? err.message : String(err) })
      return refused('runtime_failed')
    }
  }
  return { ok: true }
}

/**
 * The engine the agent runs on, as a turn would start it: the stored Runs-on
 * choice, else its manifest's, else this machine's Default Runtime — the one
 * resolver (`runtimeService.resolveRunsOn`), loaded on use.
 */
async function agentEngine(dir: string, manifest: CinnaAgentManifest): Promise<AgentEngine> {
  try {
    const [{ runtimeService }, { desktopStateService }] = await Promise.all([
      import('./localAgents/runtimeService'),
      import('./localAgents/desktopStateService')
    ])
    return runtimeService.resolveRunsOn(manifest.runtime ?? null, desktopStateService.read(dir, 'kit').runsOn ?? null).resolved.engine
  } catch {
    let fallback: AgentEngine = 'opencode'
    try {
      const { defaultEngineService } = await import('./localAgents/defaultEngineService')
      fallback = defaultEngineService.current()
    } catch {
      /* the historical default */
    }
    return effectiveEngine(manifest.runtime ?? null, fallback)
  }
}

/**
 * After an Add or an Update of the plugin `name` (plugin credential slots, D4): in the background, detach what
 * auto-attach put there for slots nothing declares any more, then fill the slots exactly one record fits, and
 * settle with `plugin:<name>` so the composer prompts for what the plugin still lacks. Never blocks or fails the verb.
 */
function fillPluginSlots(agentId: string, name: string): Promise<unknown> {
  const filled = detachUnusedCredentials(agentId).then(() => skillCredentials(agentId, { skill: pluginSettleKey(name) }))
  void filled.catch(() => undefined)
  return filled
}

/**
 * An add's progress, for a caller that shows it (a capability proposal's
 * card): `download` (download and verify), `pin`, `connectors`, `credentials`.
 */
export type PluginAddProgress = (step: 'download' | 'pin' | 'connectors' | 'credentials', status: 'running' | 'done' | 'failed', detail?: string | null) => void

/** {@link marketplacePluginService.ensurePinned}'s work, inside the agent's chain. */
async function ensurePinnedNow(
  userId: string,
  agentId: string
): Promise<{ ok: true; fetched: string[]; failed: Array<{ name: string; code: PluginRefusal; message: string }> } | PluginRefused> {
  try {
    const kit = locate(userId, agentId)
    if ('ok' in kit) return kit
    const pins = pluginPinsOf(readManifest(manifestPath(kit.dir)))
    if (pins.length === 0) {
      // No pins left: the sync releases whatever managed connectors the agent still holds.
      await syncServers(userId, agentId, kit.dir)
      return { ok: true, fetched: [], failed: [] }
    }
    const wanted = pins.map(marketplacePluginRefOf).filter((target) => marketplacePluginCache.resolve(target).state !== 'ready')
    const fetched: string[] = []
    const failed: Array<{ name: string; code: PluginRefusal; message: string }> = []
    if (wanted.length > 0) {
      const who = account()
      if ('ok' in who) {
        for (const target of wanted) {
          marketplacePluginCache.recordFailure(target, who.message)
          failed.push({ name: target.name, code: who.code, message: who.message })
        }
      } else {
        for (const target of wanted) {
          const outcome = phrased(await fetchSnapshot(who.profile, who.host, target))
          if (outcome.ok) fetched.push(target.name)
          else failed.push({ name: target.name, code: outcome.code, message: outcome.message })
        }
      }
    }
    const python = cachedPlugins(readManifest(manifestPath(kit.dir))).some((plugin) =>
      (plugin.tree?.mcpServers ?? []).some((spec) => spec.transport === 'stdio' && runtimeOfCommand(spec.command) === 'python')
    )
    if (python) await stdioRuntimes.ensureUv().catch((err) => logger.warn('the managed uv could not be installed', { error: String(err) }))
    // Read again inside the sync: the downloads and uv took time, and the pins are what they are now.
    await syncServers(userId, agentId, kit.dir)
    settle(kit.rootId, agentId)
    return { ok: true, fetched, failed }
  } catch (err) {
    logger.warn('pinned marketplace plugins could not be checked', { agentId, error: err instanceof Error ? err.message : String(err) })
    return refused('write_failed', 'The pinned plugins could not be checked.')
  }
}

export const marketplacePluginService = {
  /**
   * Every claude- and codex-format plugin entry this person can see
   * (`/discover`), page by page, so the picker filters locally.
   */
  async discover(): Promise<{ ok: true; entries: MarketplacePluginEntry[] } | PluginRefused> {
    const who = account()
    if ('ok' in who) return who
    try {
      const entries: MarketplacePluginEntry[] = []
      for (const type of PLUGIN_TYPES) {
        for (let page = 0; page < DISCOVER_MAX_PAGES; page++) {
          const answer = await cinnaFetch<EntryPage>(who.profile, pluginDiscoverPath(type, page * DISCOVER_PAGE_SIZE, DISCOVER_PAGE_SIZE))
          const rows = Array.isArray(answer?.data) ? answer.data : []
          for (const entry of rows.map(toPluginEntry)) if (entry && isPluginType(entry.pluginType || type)) entries.push({ ...entry, pluginType: entry.pluginType || type })
          const count = typeof answer?.count === 'number' ? answer.count : 0
          if (rows.length < DISCOVER_PAGE_SIZE || (page + 1) * DISCOVER_PAGE_SIZE >= count) break
        }
      }
      return { ok: true, entries }
    } catch (err) {
      return readRefusal(err)
    }
  },

  /**
   * Pin the current snapshot of the plugin `entryUuid` into a kit agent:
   * checks (kit agent, may change it, a ready snapshot, not pinned yet, the
   * servers' runtimes and the policy), the managed uv for a Python server,
   * the download into the cache, the pin through the manifest guard, then the
   * managed connectors. `next: 'env'` when a connector needs settings filled in.
   */
  async addToAgent(userId: string, agentId: string, entryUuid: string, options: { onProgress?: PluginAddProgress } = {}): Promise<PluginActionResult> {
    const progress = (step: Parameters<PluginAddProgress>[0], status: Parameters<PluginAddProgress>[1], detail?: string | null): void => {
      try { options.onProgress?.(step, status, detail) } catch { /* a progress listener never fails the add */ }
    }
    return serialized(agentId, () => guarded('add', async () => {
      const who = account()
      if ('ok' in who) return who
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      if (entryUuid.trim() === '') return refused('not_found', PLUGIN_STATUS_TEXT.notVisible)
      const entry = (await lookupEntries(who.profile, [entryUuid])).get(entryUuid.trim().toLowerCase())
      if (!entry) return refused('not_found', PLUGIN_STATUS_TEXT.notVisible)
      const notPinnable = entryRefusal(entry)
      if (notPinnable) return notPinnable
      const pin = pinOf(entry)
      const access = await changeability(kit.dir, activeListing(who.profile))
      if (access !== 'ok') return refused(access)
      const taken = collision(pinsOf(readManifest(manifestPath(kit.dir))), pin)
      if (taken) return alreadyAdded(taken, pin)

      const target = marketplacePluginRefOf(pin)
      progress('download', 'running')
      const fetched = phrased(await fetchSnapshot(who.profile, who.host, target))
      if (!fetched.ok) { progress('download', 'failed', fetched.message); return fetched }
      // What the snapshot really runs decides, before anything is pinned or attached.
      const ready = await readyToPin(userId, target)
      if (!ready.ok) { progress('download', 'failed', ready.message); return ready }
      progress('download', 'done')
      progress('pin', 'running')
      const written = writePins(kit.dir, (_fresh, pins) => {
        const clash = collision(pins, pin)
        return clash ? alreadyAdded(clash, pin) : [...pins, pin]
      })
      if (!written.ok) { progress('pin', 'failed', written.message); return written }
      progress('pin', 'done')
      // A switch left from an earlier pin of the name (removed outside Cinna): a plugin added again starts on.
      try {
        agentAddonOffRepo.set(agentId, pluginOffKey(pin.name), false)
      } catch (err) {
        logger.warn('the added plugin’s old off switch could not be cleared', { agentId, name: pin.name, error: err instanceof Error ? err.message : String(err) })
      }
      settle(kit.rootId, agentId)
      logger.info('marketplace plugin added', { agentId, name: pin.name })
      progress('connectors', 'running')
      const outcomes = await syncServers(userId, agentId, kit.dir)
      // Its connectors start now, not at the first turn: a cold `npx -y` download outlasts a turn's wait.
      const starting = await agentMcpService.connectAfterAdd(userId, agentId, readyToStart(outcomes, pin.entry_uuid))
      progress('connectors', 'done')
      const filling = fillPluginSlots(agentId, pin.name)
      // Only a caller that shows the step waits for the slots to be filled; the picker does not.
      if (options.onProgress) {
        progress('credentials', 'running')
        await filling.then(() => progress('credentials', 'done'), (err) => progress('credentials', 'failed', err instanceof Error ? err.message : String(err)))
      }
      return {
        ok: true as const,
        name: pin.name,
        archiveSha256: pin.archive_sha256,
        next: nextOf(outcomes, pin.entry_uuid),
        ...(starting.length > 0 ? { starting } : {})
      }
    }))
  },

  /** Move the pin `name` to its entry's current snapshot (only where the person may change the agent). */
  async update(userId: string, agentId: string, name: string): Promise<PluginActionResult> {
    return serialized(agentId, () => guarded('update', async () => {
      const who = account()
      if ('ok' in who) return who
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const current = pinsOf(readManifest(manifestPath(kit.dir))).find((pin) => pin?.name === name)
      if (!current || typeof current.entry_uuid !== 'string') return refused('not_found')
      const entry = (await lookupEntries(who.profile, [current.entry_uuid])).get(current.entry_uuid.trim().toLowerCase())
      if (!entry) return refused('not_found', PLUGIN_STATUS_TEXT.notVisible)
      const notPinnable = entryRefusal(entry)
      if (notPinnable) return notPinnable
      const access = await changeability(kit.dir, activeListing(who.profile))
      if (access !== 'ok') return refused(access)
      const latest = entry.archiveSha256 ?? ''
      // The pin keeps its name: it is what the wrapper and the commands are called.
      const target: MarketplacePluginRef = { entryUuid: entry.entryUuid, name, archiveSha256: latest }
      if (typeof current.archive_sha256 === 'string' && current.archive_sha256.toLowerCase() === latest) {
        // Already current — unless the cached copy was changed on disk: then it is downloaded again.
        const state = marketplacePluginCache.resolve(target)
        if (state.state !== 'ready' || verifyPluginTree(state.dir)) return { ok: true as const, name, archiveSha256: latest, next: null }
        logger.warn('a cached marketplace plugin was changed on disk; downloading it again', { agentId, name })
        marketplacePluginCache.discard(target)
        // Its working copy was made from the changed tree: copied again from the restored one at the next launch.
        discardPluginWork(pluginManagedBy(target.entryUuid, latest))
        const restored = phrased(await fetchSnapshot(who.profile, who.host, target))
        if (!restored.ok) return restored
        settle(kit.rootId, agentId)
        const outcomes = await syncServers(userId, agentId, kit.dir)
        fillPluginSlots(agentId, name)
        return { ok: true as const, name, archiveSha256: latest, next: nextOf(outcomes, current.entry_uuid) }
      }
      const fetched = phrased(await fetchSnapshot(who.profile, who.host, target))
      if (!fetched.ok) return fetched
      const ready = await readyToPin(userId, target)
      if (!ready.ok) return ready
      const written = writePins(kit.dir, (_fresh, pins) => {
        const index = pins.findIndex((pin) => pin?.name === name)
        if (index === -1) return refused('not_found')
        const moved: MarketplacePluginPin = { ...pins[index], archive_sha256: latest, commit_hash: entry.commitHash, version: entry.version }
        return pins.map((pin, at) => (at === index ? moved : pin))
      })
      if (!written.ok) return written
      settle(kit.rootId, agentId)
      logger.info('marketplace plugin updated', { agentId, name })
      const outcomes = await syncServers(userId, agentId, kit.dir)
      await releaseUnreferenced(userId)
      pruneWorkCopies()
      fillPluginSlots(agentId, name)
      return { ok: true as const, name, archiveSha256: latest, next: nextOf(outcomes, current.entry_uuid) }
    }))
  },

  /**
   * Drop the pin `name` and its managed connectors from the agent (a
   * connector another agent's pin still uses stays for that agent). The
   * cached snapshot stays until the next app start's {@link collectGarbage}.
   */
  async remove(userId: string, agentId: string, name: string): Promise<PluginActionResult> {
    return serialized(agentId, () => guarded('remove', async () => {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const access = await changeability(kit.dir, activeListing(getProfileScopeUserId()))
      if (access !== 'ok') return refused(access)
      let dropped: MarketplacePluginPin | null = null
      const written = writePins(kit.dir, (_fresh, pins) => {
        const index = pins.findIndex((pin) => pin?.name === name)
        if (index === -1) return refused('not_found')
        dropped = pins[index]
        return pins.filter((_, at) => at !== index)
      })
      if (!written.ok) return written
      // Its switch goes with it: a plugin added again later starts on.
      try {
        agentAddonOffRepo.set(agentId, pluginOffKey(name), false)
      } catch (err) {
        logger.warn('the removed plugin’s off switch could not be cleared', { agentId, name, error: err instanceof Error ? err.message : String(err) })
      }
      settle(kit.rootId, agentId)
      const pin = dropped as MarketplacePluginPin | null
      // The sync releases what no remaining pin wants (and deletes a row no pin anywhere references);
      // a row switched off earlier is detached already, so the sync never sees it: collected here.
      await syncServers(userId, agentId, kit.dir)
      await releaseUnreferenced(userId)
      pruneWorkCopies()
      logger.info('marketplace plugin removed', { agentId, name })
      // What auto-attach put there for its slots goes, unless something else still declares them.
      void detachUnusedCredentials(agentId)
      return { ok: true as const, name, archiveSha256: typeof pin?.archive_sha256 === 'string' ? pin.archive_sha256 : '', next: null }
    }))
  },

  /**
   * Turn parts of the pinned plugin `name` off or back on: each key given
   * replaces the pin's own (`disabled.hooks`, `disabled.mcp_servers`,
   * `disabled.skills`); an empty `disabled` is dropped from the pin. The
   * managed connectors follow at once; skills, commands and hooks on the
   * agent's next session.
   */
  async setDisabled(userId: string, agentId: string, name: string, disabled: PluginDisabledInput): Promise<PluginActionResult> {
    return serialized(agentId, () => guarded('set-disabled', async () => {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const access = await changeability(kit.dir, activeListing(getProfileScopeUserId()))
      if (access !== 'ok') return refused(access)
      let sha = ''
      let entryUuid = ''
      const names = (value: unknown): string[] | undefined =>
        Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === 'string' && v.trim() !== ''))].sort() : undefined
      const written = writePins(kit.dir, (_fresh, pins) => {
        const index = pins.findIndex((pin) => pin?.name === name)
        if (index === -1) return refused('not_found')
        const pin = pins[index]
        sha = typeof pin.archive_sha256 === 'string' ? pin.archive_sha256 : ''
        entryUuid = typeof pin.entry_uuid === 'string' ? pin.entry_uuid : ''
        const before = rec(pin.disabled) ?? {}
        const next: Record<string, unknown> = { ...before }
        if (typeof disabled.hooks === 'boolean') next.hooks = disabled.hooks
        const servers = names(disabled.mcpServers)
        if (servers) next.mcp_servers = servers
        const skills = names(disabled.skills)
        if (skills) next.skills = skills
        if (next.hooks === false) delete next.hooks
        if (Array.isArray(next.mcp_servers) && next.mcp_servers.length === 0) delete next.mcp_servers
        if (Array.isArray(next.skills) && next.skills.length === 0) delete next.skills
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { disabled: _old, ...rest } = pin
        const moved: MarketplacePluginPin = Object.keys(next).length > 0 ? { ...rest, disabled: next } : (rest as MarketplacePluginPin)
        return pins.map((p, at) => (at === index ? moved : p))
      })
      if (!written.ok) return written
      settle(kit.rootId, agentId)
      const outcomes = await syncServers(userId, agentId, kit.dir)
      // A server turned back on starts now, as after an Add: turning it off disconnected it, and
      // nothing else would until the agent's next turn (one already up or connecting is left alone).
      const starting = await agentMcpService.connectAfterAdd(userId, agentId, readyToStart(outcomes, entryUuid))
      // A skill turned off takes its slots with it, one turned back on brings them: no prompt either way.
      void detachUnusedCredentials(agentId).then(() => skillCredentials(agentId))
      return { ok: true as const, name, archiveSha256: sha, next: nextOf(outcomes, entryUuid), ...(starting.length > 0 ? { starting } : {}) }
    }))
  },

  /**
   * Save which repository the plugin `name` works with as `role` (contract 1.40.0,
   * `marketplace_plugins[].repositories`), or forget it (`url` null). The role must be one the
   * plugin leaves to the user, the url a github.com repository. Roles the plugin no longer
   * declares go on the way; the field goes when nothing is chosen.
   */
  async setRepository(userId: string, agentId: string, name: string, role: string, url: string | null): Promise<PluginActionResult> {
    return serialized(agentId, () => guarded('set-repository', async () => {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const access = await changeability(kit.dir, activeListing(getProfileScopeUserId()))
      if (access !== 'ok') return refused(access)
      const chosen = url === null ? null : normalizeRepoUrl(url)
      const parts = repoUrlParts(chosen)
      if (url !== null && (!isGithubRepoUrl(chosen) || !parseRepo(`${parts?.owner}/${parts?.name}`))) return refused('unsupported', 'Choose a repository on GitHub.')
      const plugin = cachedPlugins(readManifest(manifestPath(kit.dir))).find((candidate) => candidate.pin.name === name)
      if (!plugin) return refused('not_found')
      if (!plugin.tree) return refused('not_found', PLUGIN_STATUS_TEXT.notCached)
      const roles = plugin.tree.repositories.filter((need) => need.url === null).map((need) => need.role)
      if (!roles.includes(role)) return refused('not_found', 'This plugin doesn’t let you choose that repository.')
      let sha = ''
      const written = writePins(kit.dir, (_fresh, pins) => {
        const index = pins.findIndex((pin) => pin?.name === name)
        if (index === -1) return refused('not_found')
        sha = typeof pins[index].archive_sha256 === 'string' ? pins[index].archive_sha256 : ''
        const before = repositoriesOfPin(pins[index])
        const next = Object.fromEntries(roles.flatMap((declared) => {
          const value = declared === role ? chosen : before.get(declared)
          return value ? [[declared, value]] : []
        }))
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { repositories: _old, ...rest } = pins[index]
        const moved = (Object.keys(next).length > 0 ? { ...rest, repositories: next } : rest) as MarketplacePluginPin
        return pins.map((pin, at) => (at === index ? moved : pin))
      })
      if (!written.ok) return written
      settle(kit.rootId, agentId)
      logger.info('marketplace plugin repository chosen', { agentId, name, role, cleared: chosen === null })
      return { ok: true as const, name, archiveSha256: sha, next: null }
    }))
  },

  /** {@link serverStandings}: where the plugins' MCP servers stand for the agent. Cached data only, no marketplace read. */
  serverStandings,

  /**
   * Turn the pinned plugin `name` off for the agent on this computer, or back
   * on (`agent_addon_off`, not the manifest: it works on a team agent shared
   * to use only too, and needs no access check). Off, it is delivered as if
   * not pinned — no skills, commands, agents or hooks, and its servers are
   * released from the agent as when turned off on the pin — while its row,
   * its cached copy, Update and Remove stay. As with the per-part switches,
   * the connectors follow at once (live sessions re-list their tools); skills,
   * commands and hooks reach the engine at the agent's next session. Turned
   * back on, its connectors that need nothing more start at once (`starting`).
   */
  async setAgentOff(userId: string, agentId: string, name: string, off: boolean): Promise<{ ok: true; starting: string[] } | PluginRefused> {
    return serialized(agentId, () => guarded('set-agent-off', async () => {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const pin = pluginPinsOf(readManifest(manifestPath(kit.dir))).find((candidate) => candidate.name === name)
      if (!pin) return refused('not_found')
      const key = pluginOffKey(name)
      const changed = agentAddonOffRepo.set(agentId, key, off)
      if (!changed) return { ok: true as const, starting: [] }
      settle(kit.rootId, agentId)
      let outcomes: ServerOutcome[]
      try {
        outcomes = await syncServers(userId, agentId, kit.dir)
      } catch (err) {
        // The switch never says other than what is delivered: put it back, and the links with it.
        agentAddonOffRepo.set(agentId, key, !off)
        settle(kit.rootId, agentId)
        await syncServers(userId, agentId, kit.dir).catch((again: unknown) =>
          logger.warn('the plugin’s connectors could not be restored after a failed switch', { agentId, name, error: again instanceof Error ? again.message : String(again) })
        )
        throw err
      }
      logger.info(off ? 'marketplace plugin turned off for agent' : 'marketplace plugin turned on for agent', { agentId, name })
      const starting = off ? [] : await agentMcpService.connectAfterAdd(userId, agentId, readyToStart(outcomes, pin.entry_uuid))
      // Off, its slots are no one's: detached. Back on, they fill where one record fits, without a prompt.
      void (off ? detachUnusedCredentials(agentId) : skillCredentials(agentId))
      return { ok: true as const, starting }
    }))
  },

  /**
   * What each pinned plugin puts in front of the model up front, as the
   * context estimate's input (`shared/addons/contextEstimate.ts`): its enabled
   * connectors with their tools when connected, its delivered skills' names
   * and descriptions, and its commands and agents where the agent's engine
   * lists them up front (`listsUpFront`). A plugin turned off for the agent is
   * estimated as it would be on. `null` for a plugin not on this computer
   * (nothing known). Never throws: `[]` when the pins cannot be read.
   */
  async contextInputs(userId: string, agentId: string): Promise<Array<{ name: string; input: EstimateInput | null }>> {
    try {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return []
      const manifest = readManifest(manifestPath(kit.dir))
      const plugins = cachedPlugins(manifest)
      if (plugins.length === 0) return []
      const pluginsOff = pluginsOffFor(agentId)
      const engine = await agentEngine(kit.dir, manifest)
      const own = new Set(agentSkillRows(kit.dir, manifest, catalogSkillCache.resolve, marketplaceSkillCache.resolve).map((row) => row.name))
      const on = plugins.filter((plugin) => !pluginsOff.has(plugin.pin.name))
      const delivered = pluginSkillRows(on, own).rows
      const providerRows = mcpProviderRepo.list(userId)
      return plugins.map((plugin) => {
        const { pin, dir, tree } = plugin
        if (!dir || !tree) return { name: pin.name, input: null }
        const off = disabledOf(pin)
        const skillRows = pluginsOff.has(pin.name) ? pluginSkillRows([plugin], own).rows : delivered
        const connectors: ConnectorTools[] = tree.mcpServers
          .filter((spec) => !off.mcpServers.includes(spec.name))
          .map((spec) => {
            const row = pluginServerRow(providerRows, { entryUuid: pin.entry_uuid, sha: pin.archive_sha256, dir }, spec)
            const connected = row && mcpManager.getConnection(row.id)?.status === 'connected'
            return { name: spec.name, tools: connected ? mcpManager.getToolsForProviders([row.id]) : null }
          })
        return {
          name: pin.name,
          input: {
            key: pluginOffKey(pin.name),
            connectors,
            skills: engineSupports(engine, 'skills')
              ? skillRows.filter((row) => row.pluginName === pin.name && row.deliverable).map((row) => ({ name: row.name, description: row.description }))
              : [],
            commands: listsUpFront(engine, 'commands')
              ? tree.commands.map((command) => ({ name: `${pin.name}:${command.name}`, description: readPluginCommand(command.path)?.description ?? null }))
              : [],
            agents: listsUpFront(engine, 'agents') ? readPluginAgents(dir) : []
          }
        }
      })
    } catch (err) {
      logger.warn('the plugins’ context could not be estimated', { agentId, error: err instanceof Error ? err.message : String(err) })
      return []
    }
  },

  /**
   * Bring every snapshot the agent pins onto this computer, then reconcile
   * its managed connectors (and the managed uv for a Python server). Called
   * when a session is built for the agent, after it arrives by sharing, and
   * for a "Try again". **Never throws.**
   */
  async ensurePinned(userId: string, agentId: string): Promise<{ ok: true; fetched: string[]; failed: Array<{ name: string; code: PluginRefusal; message: string }> } | PluginRefused> {
    return serialized(agentId, () => ensurePinnedNow(userId, agentId))
  },

  /**
   * Whether a plugin's (managed) connector may be started at app start with
   * nobody asking: attached to some agent, every value it needs given, not
   * forbidden by the policy, its cached files unchanged, and its Node or
   * Docker on this computer. Agents connect the rest on use, or never.
   */
  async startsUnattended(row: McpProviderRow): Promise<boolean> {
    if (!row.managedBy) return true
    if (agentMcpRepo.agentIdsFor(row.id).length === 0) return false
    if ((await missingManagedEnv(row)).length > 0 || managedNeedsBearer(row)) return false
    if (managedLaunchBlock(row) !== null) return false
    if (row.transportType !== 'stdio') return true
    const runtime = runtimeOfCommand(row.command)
    return runtime === 'node' || runtime === 'docker' ? stdioRuntimes.available(runtime) : true
  },

  /**
   * The sentence a plugin's connector that {@link startsUnattended} holds
   * back is refused with, when what holds it back is a launch block alone
   * (the policy forbids local servers, its cached files changed): attached
   * to some agent and every value it needs given. App start connects such a
   * row anyway, so the manager refuses it before anything runs and its card
   * reads why. Null for anything else (not attached, a value or token still
   * to give, nothing blocking it).
   *
   * `launch`: the config the row is about to be connected with. Its
   * `blockedReason` is then the block, so the answer and the config cannot
   * disagree about a policy that changed between the two reads.
   */
  async launchBlockOf(row: McpProviderRow, launch?: Pick<McpProviderConfig, 'blockedReason'>): Promise<string | null> {
    if (!row.managedBy) return null
    if (agentMcpRepo.agentIdsFor(row.id).length === 0) return null
    if ((await missingManagedEnv(row)).length > 0 || managedNeedsBearer(row)) return null
    return launch ? (launch.blockedReason ?? null) : managedLaunchBlock(row)
  },

  /**
   * Who uses the plugins' shared remote connector `row` (or the user's own one a plugin's sync attached, on the agents it did for): the titles of the
   * plugins (on the agents it is attached to) that declare its server, and
   * those agents' names, for its card in Settings → MCP. Read from the
   * agents' pins and cached plugin folders; never throws (what cannot be read is left out).
   */
  sharedConnectorUse(userId: string, row: McpProviderRow): { titles: string[]; agents: string[] } {
    const titles = new Set<string>()
    const agents: string[] = []
    try {
      const key = serverKeyOfConnector(row)
      for (const agent of agentMcpRepo.agentsUsing(userId, row.id)) {
        // The user's own connector counts only where a plugin's sync attached it; the shared one, wherever it is.
        if (!isSharedRemote(row.managedBy) && agentMcpRepo.attachedBy(agent.id, row.id) !== 'plugin') continue
        agents.push(agent.name)
        if (!key) continue
        try {
          const kit = locate(userId, agent.id)
          if ('ok' in kit) continue
          for (const plugin of cachedPlugins(readManifest(manifestPath(kit.dir)))) {
            if (!plugin.dir || !plugin.tree) continue
            if (!plugin.tree.mcpServers.some((spec) => sharedKeyOfSpec(spec, plugin.dir!) === key)) continue
            titles.add(pluginTitleOf(plugin.dir) ?? plugin.pin.name)
          }
        } catch {
          /* this agent's plugins are left out */
        }
      }
    } catch (err) {
      logger.warn('the users of a shared plugin connector could not be read', { providerId: row.id, error: err instanceof Error ? err.message : String(err) })
    }
    return { titles: [...titles].sort((a, b) => a.localeCompare(b)), agents }
  },

  /** {@link ensurePinned} in the background, never awaited and never failing the caller. */
  ensurePinnedInBackground(userId: string, agentId: string): void {
    // A plugin fetched now declares its slots now: they fill where one record fits, without a prompt.
    void marketplacePluginService.ensurePinned(userId, agentId)
      .then((outcome) => (outcome.ok && outcome.fetched.length > 0 ? skillCredentialsInBackground(agentId) : undefined))
      .catch(() => undefined)
  },

  /**
   * Every pinned plugin of the agent as its row shows it: against its
   * marketplace (one batch lookup — `unavailable` reads "No longer available
   * to you"; a failed lookup is `unknown`, never an error), on this computer,
   * against the agent's engine, and part by part (skills delivered or why
   * not, hooks, each managed connector and the step it needs).
   */
  async status(userId: string, agentId: string): Promise<PluginStatusResult> {
    try {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const manifest = readManifest(manifestPath(kit.dir))
      const plugins = cachedPlugins(manifest)
      if (plugins.length === 0) return { ok: true, plugins: [] }
      // Turned off for the agent on this computer: still listed, delivering nothing.
      const pluginsOff = pluginsOffFor(agentId)
      let found: Map<string, MarketplacePluginEntry> | null = null
      const who = account()
      if (!('ok' in who)) {
        try {
          found = await lookupEntries(who.profile, plugins.map((plugin) => plugin.pin.entry_uuid))
        } catch (err) {
          logger.info('plugin status: the marketplaces could not be asked', { error: err instanceof Error ? err.message : String(err) })
        }
      }
      const engine = await agentEngine(kit.dir, manifest)
      const policy = addonPolicies.get(userId)
      const own = agentSkillRows(kit.dir, manifest, catalogSkillCache.resolve, marketplaceSkillCache.resolve)
      const { rows, skipped } = pluginSkillRows(plugins.filter((plugin) => !pluginsOff.has(plugin.pin.name)), new Set(own.map((row) => row.name)))
      const standings = await serverStandings(userId, agentId, plugins, pluginsOff)
      return {
        ok: true,
        plugins: plugins.map((plugin): PluginPinStatus => {
          const pin = plugin.pin
          const off = disabledOf(pin)
          const pluginOff = pluginsOff.has(pin.name)
          const entry = found ? (found.get(pin.entry_uuid.trim().toLowerCase()) ?? null) : undefined
          const pinnedSha = pin.archive_sha256.toLowerCase()
          const availability: PluginPinStatus['availability'] =
            entry === undefined ? 'unknown' : entry === null ? 'unavailable' : entry.archiveSha256 && entry.archiveSha256 !== pinnedSha ? 'update_available' : 'current'
          const tree = plugin.tree
          const components: AddonComponents = {
            skills: (tree?.skills ?? []).map((skill) => ({ name: skill, hasScripts: false })),
            commands: (tree?.commands ?? []).map((command) => command.name),
            agents: tree?.hasAgents ? (tree.agents.length > 0 ? tree.agents : ['agents']) : [],
            hooks: tree?.hasHooks ? { events: tree.hookEvents.length > 0 ? tree.hookEvents : ['hooks'] } : null,
            mcpServers: (tree?.mcpServers ?? []).map((spec) => ({ name: spec.name, transport: spec.transport, runtime: null, auth: 'none', env: [] })),
            lspServers: []
          }
          const servers = [...(standings.get(plugin)?.values() ?? [])].map((standing) => standing.status)
          const hooksOn = !!tree?.hasHooks && !off.hooks && !pluginOff
          const hooksReason = !hooksOn ? undefined : !policy.pluginHooks ? PLUGIN_STATUS_TEXT.hooksPolicy : !engineSupports(engine, 'hooks') ? PLUGIN_STATUS_TEXT.hooksEngine(engine) : undefined
          const resolved = marketplacePluginCache.resolve(marketplacePluginRefOf(pin))
          // A copy changed on disk is not delivered: it reads failed, and Update downloads it again.
          const state = plugin.modified ? { state: 'failed' as const, message: PLUGIN_TREE_MODIFIED_SENTENCE } : resolved
          return {
            name: pin.name,
            ...(pluginOff ? { off: true as const } : {}),
            title: entry?.title ?? pin.name,
            entryUuid: pin.entry_uuid,
            marketplaceName: typeof pin.marketplace_name === 'string' ? pin.marketplace_name : '',
            version: typeof pin.version === 'string' ? pin.version : null,
            archiveSha256: pinnedSha,
            availability,
            ...(availability === 'update_available' && entry ? { latestSha256: entry.archiveSha256 ?? undefined, latestVersion: entry.version } : {}),
            availabilityText: availability === 'unavailable' ? PLUGIN_STATUS_TEXT.unavailable : availability === 'update_available' ? PLUGIN_STATUS_TEXT.update : null,
            cache: state.state,
            ...(state.state === 'failed' ? { cacheMessage: state.message } : {}),
            engine,
            compatibility: compatibilityOf(components, { hooks: off.hooks, mcpServers: off.mcpServers, skills: off.skills }, engine),
            skills: (tree?.skills ?? []).map((skill) => {
              const disabled = off.skills.includes(skill)
              const delivered = rows.some((row) => row.pluginName === pin.name && row.name === skill && row.deliverable)
              const skip = skipped.find((item) => item.plugin === pin.name && item.skill === skill)
              const unsupported = !engineSupports(engine, 'skills')
              return {
                name: skill,
                disabled,
                delivered: !pluginOff && !disabled && delivered && !unsupported,
                ...(skip && !disabled && !pluginOff ? { reason: skip.reason } : {})
              }
            }),
            commands: (tree?.commands ?? []).map((command) => command.name),
            hasAgents: !!tree?.hasAgents,
            agents: tree?.agents ?? [],
            hasHooks: !!tree?.hasHooks,
            hookEvents: tree?.hookEvents ?? [],
            hooksDisabled: off.hooks,
            hooksDelivered: hooksOn && !hooksReason,
            ...(hooksReason ? { hooksReason } : {}),
            hooksBlockedByPolicy: hooksOn && !policy.pluginHooks,
            mcpServers: servers
          }
        })
      }
    } catch (err) {
      logger.warn('marketplace plugin status could not be read', { agentId, error: err instanceof Error ? err.message : String(err) })
      return refused('write_failed', 'The pinned plugins could not be checked.')
    }
  },

  /**
   * Show the pinned plugin `name`'s cached folder in the file manager,
   * through the host. Refused as data when the agent has no such pin or the
   * snapshot is not (validly) on this computer.
   */
  reveal(userId: string, agentId: string, name: string): PluginRevealResult {
    try {
      const kit = locate(userId, agentId)
      if ('ok' in kit) return kit
      const pin = pluginPinsOf(readManifest(manifestPath(kit.dir))).find((candidate) => candidate.name === name)
      if (!pin) return refused('not_found')
      const state = marketplacePluginCache.resolve(marketplacePluginRefOf(pin))
      if (state.state !== 'ready') return refused('not_found', PLUGIN_STATUS_TEXT.notCached)
      runtimeHost.shell.showItemInFolder(state.dir)
      return { ok: true }
    } catch (err) {
      logger.warn('a pinned plugin could not be revealed', { agentId, error: err instanceof Error ? err.message : String(err) })
      return refused('write_failed', 'The plugin’s folder could not be shown.')
    }
  },

  /**
   * Remove every cached snapshot no registered kit agent pins. Skipped when
   * any agent's pins cannot be read. Run once per app start, beside the
   * skills caches'. **Never throws.**
   */
  collectGarbage(): { ok: true; removed: number } | { ok: false; reason: string } {
    // First, synchronously: the plugins' connectors of one remote server become one.
    mergeSharedRemoteConnectors()
    try {
      const managed = mcpProviderRepo.listAllManaged()
      if (marketplacePluginCache.isEmpty() && managed.length === 0) {
        // No snapshot is cached and no connector runs one: no working copy is of any use.
        collectPluginWork(new Set())
        return { ok: true, removed: 0 }
      }
      const pinned = pinnedKeys((manifest) => pinsOf(manifest).map(pluginSnapshotKeyOf))
      if (!pinned.ok) return pinned
      // A managed connector no pin references and no agent uses goes first; one still standing keeps its folder.
      const keep = new Set(pinned.keep)
      const scope = getSettingsScopeUserId()
      const declaredPins = pinnedServerKeys()
      const declared = declaredPins.ok ? declaredPins.keep : null
      for (const row of managed) {
        const key = snapshotKeyOfManagedBy(row.managedBy)
        if (key !== null && pinned.keep.has(key)) continue
        // The pins read are this settings scope's agents': another scope's connector is not judged by them.
        if (row.userId !== scope) {
          if (key !== null) keep.add(key)
          continue
        }
        // A shared connector a pin still declares (off or blocked too) keeps its sign-in.
        const sharedKey = isSharedRemote(row.managedBy) ? serverKeyOfConnector(row) : null
        if (isSharedRemote(row.managedBy) && (declared === null || sharedKey === null || declared.has(sharedKey))) continue
        if (agentMcpRepo.agentIdsFor(row.id).length === 0) {
          void mcpManager.disconnect(row.id).catch(() => undefined)
          mcpProviderRepo.delete(row.userId, row.id)
          logger.info('unreferenced plugin connector removed', { providerId: row.id })
          continue
        }
        if (key !== null) keep.add(key)
      }
      // A working copy goes with its snapshot: kept exactly where the cached folder is.
      const work = collectPluginWork(keep)
      if (work > 0) logger.info('unreferenced plugin working copies removed', { removed: work })
      return { ok: true, ...marketplacePluginCache.collectGarbage(keep) }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  },

  /** Tests: forget downloads in flight and the agents' chains. */
  _reset(): void {
    inFlight.clear()
    agentChains.clear()
  }
}
