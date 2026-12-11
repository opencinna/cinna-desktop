import { useRef } from 'react'
import { keepPreviousData, useMutation, useMutationState, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
  addonRefKey,
  type AddonActionResult,
  type AddonDirectoryResult,
  type AddonPolicy,
  type AddonRef,
  type AddonSearchResult
} from '../../../shared/addons/directory'
import { useAuthStore } from '../stores/auth.store'
import { INBOX_QUERY_KEY } from './useInbox'
import { LOCAL_AGENTS_KEY, localAgentKey } from './useLocalAgents'
import { readCatalogItemsFromCache } from './useCatalog'
import { marketplaceSkillStatusKey } from './useMarketplaceSkills'
import { PLUGIN_NEEDS_KEY, pluginNeedsKey } from './usePluginNeeds'

/**
 * The addon directory of one folder agent (`window.api.addons`): every skill
 * and MCP connector it could add, each with its state for the agent, a search
 * over the sources too large to list, and one Add / Remove. Every
 * answer is data — a refusal is `{ok: false, code, message}` with main's
 * sentence — so the caller shows it beside the control that asked.
 *
 * The re-reads after Add / Remove live at the hook level, not in a `mutate`
 * callback: they must run even when the picker that asked has gone (a
 * TanStack mutate-level callback is dropped on unmount).
 */

/** Keep the policy a directory answer carried; a changed one may block (or free) a connector a plugin needs. */
function storeAddonPolicy(queryClient: QueryClient, profileId: string | null, policy: AddonPolicy): void {
  const before = queryClient.getQueryData<AddonPolicy>(addonPolicyKey(profileId))
  queryClient.setQueryData(addonPolicyKey(profileId), policy)
  if (before && JSON.stringify(before) !== JSON.stringify(policy)) void queryClient.invalidateQueries({ queryKey: PLUGIN_NEEDS_KEY })
}

/** Every query of this module. */
export const ADDONS_KEY = ['addons'] as const

export function addonDirectoryKey(agentId: string, profileId: string | null): readonly unknown[] {
  return [...ADDONS_KEY, 'directory', agentId, profileId]
}

export function addonSearchKey(agentId: string, query: string, profileId: string | null): readonly unknown[] {
  return [...ADDONS_KEY, 'search', agentId, profileId, query.trim()]
}

/** One add of one entry to one agent: the picker reads it back by this key, even after it was closed and reopened. */
export function addonAddKey(agentId: string, ref: AddonRef): readonly unknown[] {
  return [...ADDONS_KEY, 'add', agentId, addonRefKey(ref)]
}

/** A refused read, thrown so the query keeps the last good answer as `data`. */
export class AddonDirectoryReadError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'AddonDirectoryReadError'
  }
}

/**
 * What an add or a remove can have moved: the directory itself, the agent's
 * skill rows and their marketplace status, the catalog's "Added to" pill, the
 * Inbox's skill cards, and the Addons tab's connector queries.
 */
export function refreshAfterAddonChange(queryClient: QueryClient, agentId: string): void {
  void queryClient.invalidateQueries({ queryKey: ADDONS_KEY })
  void queryClient.invalidateQueries({ queryKey: LOCAL_AGENTS_KEY })
  void queryClient.invalidateQueries({ queryKey: localAgentKey(agentId) })
  void queryClient.invalidateQueries({ queryKey: INBOX_QUERY_KEY })
  void queryClient.invalidateQueries({ queryKey: marketplaceSkillStatusKey(agentId) })
  void queryClient.invalidateQueries({ queryKey: ['agent-mcp', agentId] })
  void queryClient.invalidateQueries({ queryKey: pluginNeedsKey(agentId) })
  void queryClient.invalidateQueries({ queryKey: ['mcp-providers'] })
  void queryClient.invalidateQueries({ queryKey: ['mcp-agents-using'] })
  // The composer's `/` list carries the agent's plugin commands (and Run again reads it).
  void queryClient.invalidateQueries({ queryKey: ['agents', 'cli-commands', agentId] })
  void readCatalogItemsFromCache(queryClient)
}

/**
 * The merged directory for an agent; `data` keeps the last good answer when a
 * read is refused. `refreshOnMount` (the picker): the first read of this
 * mount always runs and asks main to re-read the sources' caches (the
 * catalog listing, the marketplace list); an earlier answer shows meanwhile.
 * Later reads (after an add) use the caches again.
 */
export function useAddonDirectory(agentId: string | null, options: { enabled?: boolean; refreshOnMount?: boolean } = {}) {
  const queryClient = useQueryClient()
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  const refreshed = useRef(!options.refreshOnMount)
  return useQuery<Extract<AddonDirectoryResult, { ok: true }>>({
    queryKey: addonDirectoryKey(agentId ?? '', profileId),
    queryFn: async () => {
      const refresh = !refreshed.current
      refreshed.current = true
      const result = await window.api.addons.directory(agentId as string, refresh ? { refresh: true } : {})
      if (!result.ok) throw new AddonDirectoryReadError(result.code, result.message)
      storeAddonPolicy(queryClient, profileId, result.policy)
      return result
    },
    enabled: !!agentId && options.enabled !== false,
    staleTime: 60_000,
    refetchOnMount: options.refreshOnMount ? 'always' : true,
    refetchOnWindowFocus: false,
    retry: false
  })
}

/** Read the directory again past the sources' caches (after signing in to Cinna again), into the same query. */
export function useRefreshAddonDirectory(agentId: string): () => Promise<unknown> {
  const queryClient = useQueryClient()
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  return () =>
    queryClient.fetchQuery({
      queryKey: addonDirectoryKey(agentId, profileId),
      queryFn: async () => {
        const result = await window.api.addons.directory(agentId, { refresh: true })
        if (!result.ok) throw new AddonDirectoryReadError(result.code, result.message)
        storeAddonPolicy(queryClient, profileId, result.policy)
        return result
      },
      staleTime: 0
    })
}

export function addonPolicyKey(profileId: string | null): readonly unknown[] {
  return [...ADDONS_KEY, 'policy', profileId]
}

/**
 * The active account's stored admin policy (everything allowed without one),
 * for surfaces with no agent to read the directory for (Settings → MCP).
 * Each directory answer carries the policy main just stored and writes it
 * here, so a policy core changed shows at once rather than after this query
 * goes stale; it is also re-read with the rest of {@link ADDONS_KEY}.
 */
export function useAddonPolicy() {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  return useQuery<AddonPolicy>({
    queryKey: addonPolicyKey(profileId),
    queryFn: () => window.api.addons.policy(),
    refetchOnWindowFocus: false
  })
}

/** The search-only sources (the official MCP registry); asked only for a non-empty query, so debounce it before passing it in. */
export function useAddonSearch(agentId: string | null, query: string) {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  const trimmed = query.trim()
  return useQuery<Extract<AddonSearchResult, { ok: true }>>({
    queryKey: addonSearchKey(agentId ?? '', trimmed, profileId),
    queryFn: async () => {
      const result = await window.api.addons.search(agentId as string, trimmed)
      if (!result.ok) throw new AddonDirectoryReadError(result.code, result.message)
      return result
    },
    enabled: !!agentId && trimmed.length > 0,
    // The last answer stays (dimmed by the picker) while the next query is asked: nothing collapses per keystroke.
    placeholderData: keepPreviousData,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false
  })
}

type ActionVariables = { agentId: string; ref: AddonRef }

/**
 * Add an entry to an agent. A refusal is the mutation's `data`, not its error.
 * `next` says which in-place step the picker shows (`oauth`, `bearer`, `env`,
 * `connect`). Each run is keyed by agent and entry ({@link addonAddKey}), so
 * {@link useAddonAdds} reads it back after the picker that asked was closed.
 */
export function useAddAddon() {
  const queryClient = useQueryClient()
  return {
    run: (variables: ActionVariables): Promise<AddonActionResult> =>
      queryClient
        .getMutationCache()
        .build<AddonActionResult, Error, ActionVariables, unknown>(queryClient, {
          mutationKey: addonAddKey(variables.agentId, variables.ref),
          mutationFn: ({ agentId, ref }) => window.api.addons.add(agentId, ref),
          onSettled: (_result, _error, { agentId }) => refreshAfterAddonChange(queryClient, agentId)
        })
        .execute(variables)
  }
}

/** One add as the picker reads it back: running, or how it ended. */
export interface AddonAddRun {
  key: string
  status: 'pending' | 'success' | 'error' | 'idle'
  result: AddonActionResult | undefined
  error: Error | null
  submittedAt: number
  /** Tells an add that had ended before this opening of the picker from one that ends in it. */
  mutationId: number
}

/**
 * Every add to this agent in the mutation cache, newest last, keyed by the
 * entry's ref key — it survives the picker closing: a reopened picker still
 * shows Adding… and the step that add ended on.
 */
export function useAddonAdds(agentId: string): Map<string, AddonAddRun> {
  const runs = useMutationState<AddonAddRun>({
    filters: { mutationKey: [...ADDONS_KEY, 'add', agentId] },
    select: (mutation) => ({
      key: String((mutation.options.mutationKey as unknown[])[3]),
      status: mutation.state.status,
      result: mutation.state.data as AddonActionResult | undefined,
      error: mutation.state.error as Error | null,
      submittedAt: mutation.state.submittedAt,
      mutationId: mutation.mutationId
    })
  })
  const latest = new Map<string, AddonAddRun>()
  for (const run of runs) {
    const known = latest.get(run.key)
    if (!known || run.submittedAt >= known.submittedAt) latest.set(run.key, run)
  }
  return latest
}

/** The adds to this agent that have already ended: read once when the picker opens. */
export function settledAddonAdds(queryClient: QueryClient, agentId: string): ReadonlySet<number> {
  return new Set(
    queryClient
      .getMutationCache()
      .findAll({ mutationKey: [...ADDONS_KEY, 'add', agentId] })
      .filter((mutation) => mutation.state.status !== 'pending')
      .map((mutation) => mutation.mutationId)
  )
}

/** Unpin a skill or detach a connector; a local connector is detached, never deleted. */
export function useRemoveAddon() {
  const queryClient = useQueryClient()
  return useMutation<AddonActionResult, Error, ActionVariables>({
    mutationFn: ({ agentId, ref }) => window.api.addons.remove(agentId, ref),
    onSettled: (_result, _error, { agentId }) => refreshAfterAddonChange(queryClient, agentId)
  })
}

/* ---------------------------------------------------- marketplace plugins (U3b) */

type PluginStatusResult = import('../../../shared/addons/plugins').PluginStatusResult
type PluginActionResult = import('../../../shared/addons/plugins').PluginActionResult
type PluginDisabledInput = import('../../../shared/addons/plugins').PluginDisabledInput
type RecheckRuntimesResult = import('../../../shared/addons/plugins').RecheckRuntimesResult

/** One agent's pinned plugins, part by part; under {@link ADDONS_KEY}, so every add or remove reads it again. */
export function addonPluginStatusKey(agentId: string): readonly unknown[] {
  return [...ADDONS_KEY, 'plugin-status', agentId]
}

/**
 * Where each of a kit agent's pinned plugins stands (`addons:plugin-status`):
 * availability against its marketplace, the cached copy, and each part
 * (skills, managed connectors, commands, hooks). A refusal is the query's
 * `data`, as main answers it. Read again each time the tab mounts and when
 * the window regains focus, so a marketplace that moved on shows Update.
 */
export function useAddonPluginStatus(agentId: string | null, options: { enabled?: boolean; passive?: boolean } = {}) {
  return useQuery<PluginStatusResult>({
    queryKey: addonPluginStatusKey(agentId ?? ''),
    queryFn: () => window.api.addons.pluginStatus(agentId as string),
    enabled: !!agentId && options.enabled !== false,
    staleTime: 60_000,
    // `passive` (the agent chip's menu): the cached answer while it is fresh, no marketplace lookup per opening.
    refetchOnMount: options.passive ? true : 'always',
    refetchOnWindowFocus: options.passive ? false : 'always',
    retry: false
  })
}

/** Turn a pinned plugin's skills, connectors or hooks off or on; each key given replaces the pin's own. */
export function useSetPluginDisabled() {
  const queryClient = useQueryClient()
  return useMutation<PluginActionResult, Error, { agentId: string; name: string; disabled: PluginDisabledInput }>({
    mutationFn: ({ agentId, name, disabled }) => window.api.addons.setPluginDisabled(agentId, name, disabled),
    onSettled: (_result, _error, { agentId }) => refreshAfterAddonChange(queryClient, agentId)
  })
}

/** Move a pinned plugin to its marketplace's current snapshot. */
export function useUpdatePlugin() {
  const queryClient = useQueryClient()
  return useMutation<PluginActionResult, Error, { agentId: string; name: string }>({
    mutationFn: ({ agentId, name }) => window.api.addons.updatePlugin(agentId, name),
    onSettled: (_result, _error, { agentId }) => refreshAfterAddonChange(queryClient, agentId)
  })
}

/** Look for Node.js and Docker again (the picker's Check again), then read the directory again for the states that follow. */
export function useRecheckRuntimes() {
  const queryClient = useQueryClient()
  return useMutation<RecheckRuntimesResult, Error, void>({
    mutationFn: () => window.api.addons.recheckRuntimes(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ADDONS_KEY })
  })
}

type AgentAddonOffResult = import('../../../shared/addons/agentOff').AgentAddonOffResult
type SetAgentAddonOffResult = import('../../../shared/addons/agentOff').SetAgentAddonOffResult
type AddonContextEstimateResult = import('../../../shared/addons/agentOff').AddonContextEstimateResult

// Module-level selects: an inline one is a new function every render, so its Set or Map is made
// again each time and the query reports a changed result each render — a re-render loop.
// One that throws loops too (its `errorUpdatedAt` is the time of the render), so a mock must answer main's shape.
const offKeySet = (result: AgentAddonOffResult): ReadonlySet<string> => new Set(result.off)
const estimateByKey = (result: AddonContextEstimateResult): ReadonlyMap<string, import('../../../shared/addons/agentOff').AddonContextEstimate> =>
  new Map(result.items.map((item) => [item.key, item]))

/** The addons an agent turned off on this computer; under {@link ADDONS_KEY}. */
export function agentAddonOffKey(agentId: string): readonly unknown[] {
  return [...ADDONS_KEY, 'agent-off', agentId]
}

/**
 * The keys (`plugin:<name>`, `mcp:<id>`) of the addons the agent turned off on
 * this computer (`addons:agent-off`). Empty for an agent that is not a folder
 * agent. `local-agent:mcp-list` still lists an off connector: the caller
 * subtracts this set where only what is on counts (the composer's locked set).
 */
export function useAgentAddonOff(agentId: string | null, options: { enabled?: boolean } = {}) {
  return useQuery<AgentAddonOffResult, Error, ReadonlySet<string>>({
    queryKey: agentAddonOffKey(agentId ?? ''),
    queryFn: () => window.api.addons.agentOff(agentId as string),
    enabled: !!agentId && options.enabled !== false,
    select: offKeySet,
    staleTime: 30_000
  })
}

/**
 * Turn one of an agent's addons off on this computer, or back on. The re-reads
 * (the agent's connectors, the plugin status, the switches, the estimate) run
 * at hook level, so they happen even when the menu or row that asked is gone.
 */
export function useSetAgentAddonOff() {
  const queryClient = useQueryClient()
  return useMutation<SetAgentAddonOffResult, Error, { agentId: string; key: string; off: boolean }>({
    mutationFn: ({ agentId, key, off }) => window.api.addons.setAgentOff(agentId, key, off),
    // The switches are read again before the mutation settles (a local read), so a switch that held the
    // asked value never flicks back for a moment; the rest (the plugin status may ask the marketplace) follow.
    onSettled: async (_result, _error, { agentId }) => {
      void queryClient.invalidateQueries({ queryKey: addonPluginStatusKey(agentId) })
      // A switched-off connector or plugin leaves nothing to set up; no push says so.
      void queryClient.invalidateQueries({ queryKey: pluginNeedsKey(agentId) })
      void queryClient.invalidateQueries({ queryKey: addonContextEstimateKey(agentId) })
      void queryClient.invalidateQueries({ queryKey: ['agent-mcp', agentId] })
      void queryClient.invalidateQueries({ queryKey: ['mcp-providers'] })
      // Settings → MCP's "Used by" reads which agents a connector is on for.
      void queryClient.invalidateQueries({ queryKey: ['mcp-agents-using'] })
      // An off plugin's commands leave the composer's `/` list (and Run again) at once.
      void queryClient.invalidateQueries({ queryKey: ['agents', 'cli-commands', agentId] })
      await queryClient.invalidateQueries({ queryKey: agentAddonOffKey(agentId) })
    }
  })
}

/** Every agent's context estimate, by prefix: read again when a connector's status or tools move. */
export const ADDON_CONTEXT_ESTIMATE_KEY = [...ADDONS_KEY, 'context-estimate'] as const

export function addonContextEstimateKey(agentId: string): readonly unknown[] {
  return [...ADDON_CONTEXT_ESTIMATE_KEY, agentId]
}

/**
 * How much of the model's context each of the agent's plugins and attached
 * connectors takes up front (`addons:context-estimate`), by switch key. Read
 * again with the MCP status broadcast (`useMcpProviders`), since a connector
 * that comes up brings its tools.
 */
export function useAddonContextEstimate(agentId: string | null, options: { enabled?: boolean } = {}) {
  return useQuery<AddonContextEstimateResult, Error, ReadonlyMap<string, import('../../../shared/addons/agentOff').AddonContextEstimate>>({
    queryKey: addonContextEstimateKey(agentId ?? ''),
    queryFn: () => window.api.addons.contextEstimate(agentId as string),
    enabled: !!agentId && options.enabled !== false,
    select: estimateByKey,
    staleTime: 30_000
  })
}

type AddonMcpRequirementsAnswer = Extract<import('../../../shared/addons/directory').AddonMcpRequirementsResult, { ok: true }>

export function addonMcpRequirementsKey(agentId: string, profileId: string | null): readonly unknown[] {
  return [...ADDONS_KEY, 'mcp-requirements', agentId, profileId]
}

/**
 * A kit agent's `mcp_servers[]` requirements, each with where it stands on
 * this computer (`ready`, `needs_setup` with the entry to set it up from, or
 * `unavailable`). Under {@link ADDONS_KEY}, so every add and remove reads it
 * again; `data` keeps the last good answer when a read is refused.
 */
export function useAddonMcpRequirements(agentId: string | null) {
  const profileId = useAuthStore((s) => s.currentUser?.id ?? null)
  return useQuery<AddonMcpRequirementsAnswer>({
    queryKey: addonMcpRequirementsKey(agentId ?? '', profileId),
    queryFn: async () => {
      const result = await window.api.addons.mcpRequirements(agentId as string)
      if (!result.ok) throw new AddonDirectoryReadError(result.code, result.message)
      return result
    },
    enabled: !!agentId,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false
  })
}

/**
 * Show a pinned plugin's cached folder in the file manager. A refusal (no
 * such pin, not on this computer yet) is the mutation's `data` with main's
 * sentence, not its error.
 */
export function useRevealPlugin() {
  return useMutation<import('../../../shared/addons/plugins').PluginRevealResult, Error, { agentId: string; name: string }>({
    mutationFn: ({ agentId, name }) => window.api.addons.revealPlugin(agentId, name)
  })
}

/**
 * Drop a requirement from a kit agent's `mcp_servers[]` (`addons:remove-requirement`):
 * one no source lists any more, or a custom one the user will not set up. A
 * refusal is the mutation's `data` with main's sentence, not its error.
 */
export function useRemoveRequirement() {
  const queryClient = useQueryClient()
  return useMutation<AddonActionResult, Error, { agentId: string; name: string }>({
    mutationFn: ({ agentId, name }) => window.api.addons.removeRequirement(agentId, name),
    onSettled: (_result, _error, { agentId }) => refreshAfterAddonChange(queryClient, agentId)
  })
}
