import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ANTIGRAVITY_API_KEY_TIER_MODEL, antigravityModelName, isEngineLoginId, type AgentEngine } from '../../shared/engine'
import {
  asVaultStandIn,
  vaultDefaultModelId,
  type RuntimeEffortChoice,
  type RuntimeModelCatalog,
  type RuntimeModelChoice,
  type RuntimeModelCatalogRefresh
} from '../../shared/runtimeModelCatalog'
import { runtimeModelCatalogRepo } from '../db/runtimeModelCatalogs'
import { runtimeHost } from '../host/runtimeHost'
import { getShellEnv } from '../shell/env'
import { createLogger } from '../logger/logger'

/**
 * The models (and effort levels) each CLI runtime last advertised, per profile.
 *
 * Learned from what a session already said — `session/new`, `session/load`, a
 * `config_option_update` — or from an on-demand refresh that opens a session
 * and asks nothing ({@link refreshRuntimeModelCatalog}). Kept in memory and in
 * `runtime_model_catalogs`, so the Advanced picker and the "no longer offered"
 * warning have something true to say after a restart. Codex alone has a
 * second, read-only source before any session: its own `models_cache.json`.
 *
 * Core: no Electron. Paths come from `runtimeHost`.
 */

const logger = createLogger('runtime-model-catalog')

const catalogs = new Map<string, RuntimeModelCatalog>()

/**
 * Which login a runtime's catalogue belongs to, or null for the only one it
 * has. Claude on an API token may list other models than on a subscription, so
 * each auth mode keeps its own catalogue (`claude` and `claude:api_key`).
 * Installed by the drivers' wiring from `claudeAuthService`; absent in a hub
 * without drivers and in unit tests.
 */
export type RuntimeModelCatalogVariant = (engine: AgentEngine) => string | null
let variant: RuntimeModelCatalogVariant | null = null

export function installRuntimeModelCatalogVariant(next: RuntimeModelCatalogVariant | null): void {
  variant = next
}

/**
 * The storage slot: the engine, or `<engine>:<variant>` for a non-default login.
 * A vault signs in by itself, so each keeps its own (`<engine>@vault:<id>`):
 * in one slot, whichever ran last would answer for the other.
 */
function slotOf(engine: AgentEngine, vaultId?: string): string {
  if (vaultId) return `${engine}@vault:${vaultId}`
  let current: string | null = null
  try {
    current = variant?.(engine) ?? null
  } catch {
    current = null
  }
  return current ? `${engine}:${current}` : engine
}

const key = (userId: string, engine: AgentEngine, vaultId?: string): string => JSON.stringify([userId, slotOf(engine, vaultId)])
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

/** The ids and categories that name a reasoning-effort option: Claude's `effort`, Codex's `reasoning_effort`, ACP's `thought_level`. */
const EFFORT_IDS = new Set(['effort', 'reasoning_effort', 'thought_level'])

/** What one ACP answer or update says about models and efforts; null when it says nothing about models. */
export function parseRuntimeModelCatalog(metadata: unknown, engine?: AgentEngine): {
  models: RuntimeModelChoice[]
  /**
   * The efforts offered for {@link currentModel} — the only model an answer
   * describes them for. Empty when the answer has config options but no effort
   * option (that model offers none); undefined for the legacy `models` shape.
   */
  efforts?: RuntimeEffortChoice[]
  currentModel?: string
} | null {
  const data = record(metadata)
  if (!data) return null
  const options = Array.isArray(data.configOptions) ? data.configOptions.map(record) : null
  const modelOption = options?.find(option => option?.category === 'model' || option?.id === 'model')
  const effortOption = options?.find(option => option !== modelOption &&
    (option?.category === 'thought_level' || (typeof option?.id === 'string' && EFFORT_IDS.has(option.id))))
  const models: RuntimeModelChoice[] = []
  const addOptions = (items: unknown[]): void => {
    for (const value of items) {
      const item = record(value)
      if (!item) continue
      if (Array.isArray(item.options)) addOptions(item.options)
      const id = typeof item.value === 'string' ? item.value : typeof item.modelId === 'string' ? item.modelId : null
      if (!id || models.some(model => model.id === id)) continue
      models.push({ id, name: typeof item.name === 'string' && item.name ? item.name : id,
        ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}) })
    }
  }
  const legacy = record(data.models)
  let currentModel: string | undefined
  // **Antigravity: the flat per-variant list, not the grouped picker.** On a
  // real login the 1.4.5 server folds `gemini-3.8-flash-low/-medium/-high`
  // into one `model` value plus a `thought_level` option, and keeps the flat
  // ids in the superseded `models` field; a concrete id set as `model` passes
  // through. Cinna names Antigravity models by those ids (the tiers, the
  // Advanced picker, which has no effort slot), so the flat list is the
  // catalogue. A grouped answer with no flat list (`config_option_update`)
  // says nothing in those terms and must not replace it.
  if (engine === 'antigravity' && effortOption) {
    if (!legacy || !Array.isArray(legacy.availableModels)) return null
    addOptions(legacy.availableModels)
    if (typeof legacy.currentModelId === 'string' && legacy.currentModelId) currentModel = legacy.currentModelId
    return { models, efforts: [], ...(currentModel ? { currentModel } : {}) }
  }
  if (modelOption && Array.isArray(modelOption.options)) {
    addOptions(modelOption.options)
    if (typeof modelOption.currentValue === 'string' && modelOption.currentValue) currentModel = modelOption.currentValue
    // codex-acp puts a current model Codex does not list on top with a null
    // description; a listed one always has a string, if an empty one
    // (contract `codex.config.unlisted-model`).
    if (engine === 'codex') {
      const added = modelOption.options.map(record).find(item => item?.value === currentModel && item?.description === null)
      const model = added && models.find(entry => entry.id === added.value)
      if (model) model.unlisted = true
    }
  } else if (legacy && Array.isArray(legacy.availableModels)) {
    addOptions(legacy.availableModels)
    if (typeof legacy.currentModelId === 'string' && legacy.currentModelId) currentModel = legacy.currentModelId
  } else return null // Unrelated updates must not erase the previously advertised catalog.
  const efforts: RuntimeEffortChoice[] = []
  const addEfforts = (items: unknown[]): void => {
    for (const value of items) {
      const item = record(value)
      if (!item) continue
      if (Array.isArray(item.options)) addEfforts(item.options)
      const id = typeof item.value === 'string' ? item.value : null
      if (!id || efforts.some(effort => effort.id === id)) continue
      efforts.push({ id, name: typeof item.name === 'string' && item.name ? item.name : id })
    }
  }
  if (effortOption && Array.isArray(effortOption.options)) addEfforts(effortOption.options)
  return { models, ...(options ? { efforts } : {}), ...(currentModel ? { currentModel } : {}) }
}

/**
 * Observe session/new, session/load, or config_option_update; never starts a runtime.
 *
 * `defaultModel` is set only by a session the desktop named no model for (the
 * on-demand refresh): its `currentValue` is then the runtime's own default. A
 * turn's session may already sit on the agent's model, so it keeps the default
 * learned before.
 */
export function recordRuntimeModelCatalog(
  userId: string,
  engine: AgentEngine,
  metadata: unknown,
  options: { defaultModel?: boolean; vaultId?: string } = {}
): void {
  const { vaultId } = options
  const parsed = parseRuntimeModelCatalog(metadata, engine)
  if (!parsed) return
  const previous = storedCatalog(userId, engine, vaultId)
  // A default only the user's Codex config names is in the answer only while the
  // session is on it: keep it, or the refresh's own walk and the next turn on
  // another model would lose it.
  const configured = options.defaultModel ? undefined
    : previous?.models.find(model => model.unlisted && model.id === previous.defaultModelId)
  if (configured && !parsed.models.some(model => model.id === configured.id)) parsed.models.unshift(configured)
  // Only the current model's entry moves: a turn on a model with no effort
  // option must not erase what other models offer.
  const effortsByModel: Record<string, RuntimeEffortChoice[]> = {}
  for (const model of parsed.models) {
    const known = previous?.effortsByModel?.[model.id]
    if (known) effortsByModel[model.id] = known
  }
  if (parsed.currentModel && parsed.efforts !== undefined) effortsByModel[parsed.currentModel] = parsed.efforts
  const defaultModelId = options.defaultModel ? parsed.currentModel : previous?.defaultModelId
  const next: RuntimeModelCatalog = {
    engine,
    models: parsed.models,
    ...(Object.keys(effortsByModel).length > 0 ? { effortsByModel } : {}),
    ...(defaultModelId ? { defaultModelId } : {}),
    source: 'session',
    updatedAt: Date.now()
  }
  catalogs.set(key(userId, engine, vaultId), next)
  try {
    runtimeModelCatalogRepo.save(userId, slotOf(engine, vaultId), next)
  } catch (error) {
    // A cache: the in-memory copy still serves this run.
    logger.warn('could not persist a runtime model catalog', { engine, error: error instanceof Error ? error.message : String(error) })
  }
}

/** This process's copy, else the persisted one (remembered here once read). */
function storedCatalog(userId: string, engine: AgentEngine, vaultId?: string): RuntimeModelCatalog | null {
  const cached = catalogs.get(key(userId, engine, vaultId))
  if (cached) return cached
  try {
    const stored = runtimeModelCatalogRepo.get(userId, slotOf(engine, vaultId))
    if (stored && Array.isArray(stored.models) && stored.engine === engine) {
      catalogs.set(key(userId, engine, vaultId), stored)
      return stored
    }
  } catch (error) {
    logger.warn('could not read a persisted runtime model catalog', { engine, error: error instanceof Error ? error.message : String(error) })
  }
  return null
}

/**
 * One name per Codex model, whichever list it came from. The CLI's cache says
 * `GPT-5.6-Luna`; codex-acp says `5.6 Luna` for the same model (its
 * `formatModelDisplayName` drops a leading `GPT-` and spaces the rest). Both
 * come out as `GPT-5.6-Luna`; a name that was never a `GPT-` one is left alone.
 */
export function codexModelName(id: string, name: string): string {
  if (!/^gpt-/i.test(id)) return name
  const words = (text: string): string[] => text.replace(/^gpt-/i, '').split(/[-/\s]+/).filter(Boolean)
  const shown = words(name)
  // What codex-acp left of one: the id's own words, or a version first.
  const gpt = /^gpt-/i.test(name) || /^\d/.test(name) || shown.join(' ').toLowerCase() === words(id).join(' ').toLowerCase()
  return gpt ? ['GPT', ...shown.map(word => word.charAt(0).toUpperCase() + word.slice(1))].join('-') : name
}

/** A list as it is handed out. Codex's names are settled here, so a list saved by an earlier version reads the same. */
const copy = (catalog: RuntimeModelCatalog): RuntimeModelCatalog => ({
  ...catalog,
  models: catalog.models.map(model => ({ ...model, ...(catalog.engine === 'codex' ? { name: codexModelName(model.id, model.name) } : {}) })),
  ...(catalog.effortsByModel
    ? { effortsByModel: Object.fromEntries(Object.entries(catalog.effortsByModel).map(([id, list]) => [id, list.map(effort => ({ ...effort }))])) }
    : {})
})

const unavailable = (engine: AgentEngine): RuntimeModelCatalog => ({ engine, models: [], source: 'unavailable', updatedAt: null })

/**
 * The catalogue as it stands: the last session's (this run or persisted), else —
 * for Codex — the CLI's own `models_cache.json`, else `unavailable`.
 */
export async function getRuntimeModelCatalog(userId: string, engine: AgentEngine): Promise<RuntimeModelCatalog> {
  const stored = storedCatalog(userId, engine)
  if (stored) return copy(stored)
  if (engine === 'codex') {
    const cached = readCodexModelsCache(await codexHome())
    if (cached) return copy(cached)
  }
  return unavailable(engine)
}

/**
 * A vault's catalogue: what its own last session listed. Before its first one,
 * a stand-in to pick from (`standIn`): for Antigravity the tiers a Gemini API
 * key is offered, as the host's Google login lists other models; for the rest
 * the host's list. Never starts anything.
 */
export async function getVaultRuntimeModelCatalog(userId: string, engine: AgentEngine, vaultId: string): Promise<RuntimeModelCatalog> {
  const stored = storedCatalog(userId, engine, vaultId)
  if (stored) return withHostDetails(copy(stored), await getRuntimeModelCatalog(userId, engine))
  if (engine === 'antigravity') {
    const { simple, medium, complex } = ANTIGRAVITY_API_KEY_TIER_MODEL
    return {
      engine, models: [complex, medium, simple].map((id) => ({ id, name: antigravityModelName(id) })),
      defaultModelId: complex, source: 'session', updatedAt: null, standIn: 'built-in'
    }
  }
  return asVaultStandIn(await getRuntimeModelCatalog(userId, engine))
}

/**
 * A turn's session tells only its own model's efforts and never the default, so
 * what a vault has not learned comes from the host's list, for models both have.
 * Not Codex's default: it depends on the login, and Codex lists its own default
 * first (contract `codex.config.model-list-default`).
 */
function withHostDetails(own: RuntimeModelCatalog, host: RuntimeModelCatalog): RuntimeModelCatalog {
  const effortsByModel = { ...own.effortsByModel }
  for (const { id } of own.models) {
    const efforts = effortsByModel[id] ?? host.effortsByModel?.[id]
    if (efforts) effortsByModel[id] = efforts
  }
  const defaultModelId = vaultDefaultModelId(own.models, own.defaultModelId ?? (own.engine === 'codex' ? undefined : host.defaultModelId))
  return {
    ...own,
    ...(Object.keys(effortsByModel).length > 0 ? { effortsByModel } : {}),
    ...(defaultModelId ? { defaultModelId } : {})
  }
}

/** Forget a vault's lists: it was deleted, or it signs in another way now and may be offered other models. */
export function forgetVaultRuntimeModelCatalogs(vaultId: string): void {
  const suffix = `@vault:${vaultId}`
  for (const id of [...catalogs.keys()]) if ((JSON.parse(id) as [string, string])[1].endsWith(suffix)) catalogs.delete(id)
  try {
    runtimeModelCatalogRepo.deleteBySuffix(suffix)
  } catch (error) {
    logger.warn('could not forget a vault’s model catalogs', { error: error instanceof Error ? error.message : String(error) })
  }
}

/** The user's Codex profile directory: `CODEX_HOME` from the login shell or this process, else `~/.codex`. */
async function codexHome(): Promise<string> {
  let shellHome: string | undefined
  try {
    shellHome = (await getShellEnv()).CODEX_HOME
  } catch {
    shellHome = undefined
  }
  return shellHome || process.env.CODEX_HOME || join(runtimeHost.getPath('home'), '.codex')
}

/** `<home>/models_cache.json` as a catalogue, or null when it is missing or unreadable. Read-only. */
export function readCodexModelsCache(home: string): RuntimeModelCatalog | null {
  let text: string
  try {
    text = readFileSync(join(home, 'models_cache.json'), 'utf8')
  } catch {
    return null
  }
  return parseCodexModelsCache(text)
}

/**
 * Codex's `models_cache.json`: the models the CLI lists (`visibility: "list"`),
 * in its priority order — the first is the one a fresh session starts on — and
 * every reasoning effort any of them supports. Null when the text holds none.
 */
export function parseCodexModelsCache(text: string): RuntimeModelCatalog | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  const root = record(data)
  const entries = Array.isArray(root?.models) ? root.models : Array.isArray(data) ? data : []
  const listed = entries.map(record)
    .filter((entry): entry is Record<string, unknown> => !!entry && entry.visibility === 'list' && typeof entry.slug === 'string' && entry.slug !== '')
    .map((entry, index) => ({ entry, index, priority: typeof entry.priority === 'number' ? entry.priority : Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
  if (listed.length === 0) return null
  const models: RuntimeModelChoice[] = []
  const effortsByModel: Record<string, RuntimeEffortChoice[]> = {}
  for (const { entry } of listed) {
    const id = entry.slug as string
    if (models.some(model => model.id === id)) continue
    models.push({ id, name: typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : id,
      ...(typeof entry.description === 'string' && entry.description ? { description: entry.description } : {}) })
    const efforts: RuntimeEffortChoice[] = []
    for (const level of Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : []) {
      const effort = record(level)?.effort
      if (typeof effort === 'string' && effort && !efforts.some(known => known.id === effort)) {
        efforts.push({ id: effort, name: effort.charAt(0).toUpperCase() + effort.slice(1) })
      }
    }
    effortsByModel[id] = efforts
  }
  const fetched = typeof root?.fetched_at === 'string' ? Date.parse(root.fetched_at) : NaN
  return {
    engine: 'codex',
    models,
    effortsByModel,
    defaultModelId: models[0].id,
    source: 'cli-cache',
    updatedAt: Number.isFinite(fetched) ? fetched : null
  }
}

/* ---------------------------------------------------------- on-demand refresh */

/**
 * Opens a session on one runtime the way a turn would and returns its
 * `session/new` answer, asking nothing. Installed by the drivers' wiring, which
 * owns the launchers; with none installed (a hub without drivers, a unit test)
 * a refresh says so instead of starting anything.
 */
export type RuntimeModelCatalogProbe = (
  userId: string,
  engine: AgentEngine,
  /**
   * Called with each answer as it arrives: first the `session/new` answer
   * (`first`), recorded at once so the model list does not wait for the efforts;
   * then the answer to setting each offered model in turn, each describing that
   * model's efforts.
   */
  onAnswer: (answer: unknown, first: boolean) => void
) => Promise<{ ok: true } | { error: string }>

let probe: RuntimeModelCatalogProbe | null = null
const inflight = new Map<string, Promise<RuntimeModelCatalogRefresh>>()

export function installRuntimeModelCatalogProbe(next: RuntimeModelCatalogProbe | null): void {
  probe = next
}

/**
 * Ask a runtime for its catalogue now: spawn, `initialize`, `session/new` in a
 * throwaway folder, record, stop. **Single-flight per profile and runtime** —
 * a second caller joins the first. The answer is data, never thrown: the
 * catalogue as it stands afterwards, and why the refresh failed, if it did.
 */
export function refreshRuntimeModelCatalog(userId: string, engine: AgentEngine): Promise<RuntimeModelCatalogRefresh> {
  const id = key(userId, engine)
  const running = inflight.get(id)
  if (running) return running
  const run = (async (): Promise<RuntimeModelCatalogRefresh> => {
    let error: string | null = null
    if (!isEngineLoginId(engine)) error = 'OpenCode lists the models of its AI credentials instead.'
    else if (!probe) error = 'This runtime cannot be asked for its models here.'
    else {
      try {
        let listed = false
        const answer = await probe(userId, engine, (metadata, first) => {
          if (first) {
            listed = !!parseRuntimeModelCatalog(metadata, engine)
            recordRuntimeModelCatalog(userId, engine, metadata, { defaultModel: true })
          } else if (listed) recordRuntimeModelCatalog(userId, engine, metadata)
        })
        if ('error' in answer) error = answer.error
        else if (!listed) error = 'The runtime did not list any models.'
      } catch (err) {
        logger.warn('a runtime model catalog refresh failed', { engine, error: err instanceof Error ? err.message : String(err) })
        error = err instanceof Error && err.message ? err.message : 'The runtime could not be started.'
      }
    }
    return { catalog: await getRuntimeModelCatalog(userId, engine), error }
  })()
  inflight.set(id, run)
  void run.finally(() => { if (inflight.get(id) === run) inflight.delete(id) }).catch(() => undefined)
  return run
}

/** Tests only: forget this process's copies (the persisted ones stay). */
export function resetRuntimeModelCatalogsForTests(): void {
  catalogs.clear()
  inflight.clear()
}
