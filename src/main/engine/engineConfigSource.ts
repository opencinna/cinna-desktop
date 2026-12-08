/**
 * Turning this desktop's state — credentials, folder agents, runtimes — into
 * the pure input `configGenerator` wants.
 *
 * It sits between the ACP launcher (which knows about a process) and
 * `configGenerator` (which knows about OpenCode's config shape) so that neither
 * has to know about `providerService`, `localAgentService` or the manifest. The
 * practical payoff is that the launcher can be driven in a test with a
 * three-line fake supplier instead of a database.
 *
 * **This is the one place a decrypted API key is read**, and it hands the key
 * straight to `buildEngineConfig`, which puts it in the environment map and an
 * `{env:…}` reference in the config. Nothing here returns a key to a caller
 * that could log it.
 */

import { decryptApiKey } from '../security/keystore'
import { isCredentialUsable, requiresApiKey } from '../../shared/credentials'
import { llmProviderRepo } from '../db/llmProviders'
import { getManagedResourceScopes } from '../auth/scope'
import { getAdapter, getAllModels } from '../llm/registry'
import { mergeModelCache, type CachedModel, type ModelRefreshScope } from './modelCache'
import { localAgentService } from '../services/localAgents/localAgentService'
import { runtimeService } from '../services/localAgents/runtimeService'
import { providerService } from '../services/providerService'
import {
  assembleAgentPrompt,
  assembleBareAgentPrompt,
  resolveDesktopPromptContext
} from '../services/localAgents/promptAssembly'
import { createLogger } from '../logger/logger'
import { tasksSkillInfo } from '../services/tasksSkillService'
import { artifactsSkillInfo } from '../services/artifacts/artifactsSkill'
import { dashboardsSkillInfo } from '../services/dashboards/dashboardsSkill'
import { SKILLS_DIR } from '../kit/skills'
import { describeKitAgentSkillsPlugin, ensureKitAgentSkillsPlugin, type KitAgentSkillsPlugin } from '../services/agentSkillsPlugin'
import { cachedPlugins, type CachedPlugin } from '../services/pluginSkills'
import { pluginsOffFor } from '../db/agentAddonOff'
import { readPluginCommand } from '../services/pluginTree'
import { join } from 'node:path'
import { workshopKitOf } from '../services/localAgents/workshopKit'
import { desktopStateService } from '../services/localAgents/desktopStateService'
import { lockedFileNames } from '../services/credentialsLock/lockedFiles'
import { dashboardDesignReadDir, type DashboardDesignGuide } from '../services/dashboards/designPack'
import type { EngineAgentInput, EngineConfigInput, EngineProviderInput } from './configGenerator'
import { folderReadinessBlocksTurn } from '../../shared/localAgents'

/** Credentials Lock on for a kit agent (R6): its prompt says to ask the user for values. Never throws. */
function credentialsLockedOf(agent: { path: string; kind: 'kit' | 'bare' }): boolean {
  try {
    return !!desktopStateService.read(agent.path, agent.kind).credentialsLock
  } catch {
    return false
  }
}

const logger = createLogger('engine-config-source')

/**
 * Every credential the engine may use, with its key decrypted.
 *
 * Own **and** server-managed credentials, per the design: a managed credential
 * is a real key the user is entitled to use, and excluding it would make an
 * account-provisioned machine unable to run a local agent at all. What is left
 * out is a credential the user has switched **off**, and one that cannot make an
 * API call in the first place — no stored key, or a managed row this app already
 * marks `unsupported` (an Anthropic OAuth token, which is not an API key).
 *
 * "No stored key" is a disqualification only for the types that *have* keys.
 * A keyless credential (Ollama) is collected with an empty `apiKey`, and
 * `buildEngineConfig` puts the placeholder in the env map — which is why the
 * decryption below is conditional rather than a precondition.
 */
export async function collectEngineProviders(): Promise<EngineProviderInput[]> {
  const dtos = providerService.listMerged()
  const rows = new Map(
    llmProviderRepo.listByUserIds(getManagedResourceScopes()).map((row) => [row.id, row])
  )
  const models = modelsByProvider()
  const out: EngineProviderInput[] = []

  for (const dto of dtos) {
    /**
     * The off switch means off, here too.
     *
     * This check was missing for as long as the collector existed, and the
     * effect was worst for the credentials it mattered most for: a *canonical*
     * type (`anthropic`, `openai`) carries a working key into the config, so a
     * folder agent pinned to a credential the user had switched off in Settings
     * kept running — and kept billing — after they turned it off. A custom entry
     * (a gateway, gemini, ollama) was already inert by accident, because
     * `providerService.upsert` unregisters the adapter on disable and the models
     * map is built from the registry, so the entry existed and could address
     * nothing.
     *
     * The alternative position — that the config is a catalogue of what *can* be
     * addressed and the runner owns the gate — is coherent, and is what
     * `docs/agents/local_agents/engine.md` records for an agent's own `enabled`.
     * It is rejected for credentials: a user who turns a credential off has said
     * something about spending, not about cataloguing, and there is no runner
     * gate that would honour it. An agent left without a credential is reported
     * as skipped by `configGenerator`, which is how the Runtime card gets to say
     * *why* rather than the agent silently disappearing.
     */
    if (!dto.enabled) continue
    if (!isCredentialUsable(dto)) continue
    const row = rows.get(dto.id)
    if (!row) continue
    const needsKey = requiresApiKey(dto.type)
    if (needsKey && !row.apiKeyEncrypted) continue
    let apiKey = ''
    if (row.apiKeyEncrypted) {
      try {
        apiKey = await decryptApiKey(row.apiKeyEncrypted)
      } catch (err) {
        // A key that will not decrypt is a keychain problem, not a reason to fail
        // the whole engine start — the other credentials still work.
        logger.warn('skipping a credential the keystore would not decrypt', {
          providerId: dto.id,
          error: err instanceof Error ? err.message : String(err)
        })
        continue
      }
    }
    if (apiKey === '' && needsKey) continue
    out.push({
      id: dto.id,
      type: dto.type,
      name: dto.name,
      apiKey,
      baseUrl: row.baseUrl ?? null,
      models: models.get(dto.id) ?? []
    })
  }
  return out
}

/**
 * Models per credential, from the adapter registry.
 *
 * Only the **custom** provider entries need these — a canonical `anthropic` key
 * gets its catalog from models.dev. The registry is already populated for every
 * enabled credential with a key, so this costs nothing at start time; a
 * credential the registry has nothing for still works on a canonical key, and
 * on a custom key simply offers no models, which is visible rather than silent.
 */
function modelsByProvider(): Map<string, { id: string; name: string }[]> {
  const out = new Map<string, { id: string; name: string }[]>()
  for (const model of cachedModels) {
    const list = out.get(model.providerId) ?? []
    list.push({ id: model.id, name: model.name })
    out.set(model.providerId, list)
  }
  return out
}

/**
 * The last model snapshot, refreshed by {@link refreshModelCache}.
 *
 * `getAllModels()` is async and can reach the network for a gateway that
 * implements `/models`, so it is refreshed explicitly before a config build
 * rather than awaited from inside the synchronous collector — a start that
 * blocks on an unreachable gateway would be a start that never happens.
 */
let cachedModels: CachedModel[] = []

/** Shared snapshot for build-session readiness and the eventual ACP config. */
export function getCachedEngineModels(): readonly CachedModel[] { return cachedModels }

/** Adapters belonging to a keyless credential, which is to say a local server. */
function localProviderIds(): string[] {
  return providerService
    .listMerged()
    .filter((provider) => !requiresApiKey(provider.type))
    .map((provider) => provider.id)
}

/** Whether a full refresh has ever completed. See {@link collectEngineConfigInput}. */
let cloudCatalogueLoaded = false

/** True when the refresh completed; false when it was swallowed. */
export async function refreshModelCache(scope: ModelRefreshScope = 'all'): Promise<boolean> {
  try {
    const fresh =
      scope === 'all'
        ? (await getAllModels()).map((model) => ({
            id: model.id,
            name: model.name,
            providerId: model.providerId
          }))
        : await listLocalModels()
    cachedModels = mergeModelCache(
      cachedModels,
      fresh,
      providerService.listMerged().map((provider) => provider.id)
    )
    if (scope === 'all') cloudCatalogueLoaded = true
    return true
  } catch (err) {
    logger.warn('could not refresh the model list for the engine config', {
      error: err instanceof Error ? err.message : String(err)
    })
    return false
  }
}

/** Forget that a full refresh happened. **Tests only.** */
export function resetModelCacheForTests(): void {
  cloudCatalogueLoaded = false
  cachedModels = []
}

/** Ask each local credential's adapter directly, so no cloud call is made. */
async function listLocalModels(): Promise<CachedModel[]> {
  const out: CachedModel[] = []
  for (const providerId of localProviderIds()) {
    const adapter = getAdapter(providerId)
    if (!adapter) continue
    try {
      for (const model of await adapter.listModels()) {
        out.push({ id: model.id, name: model.name, providerId })
      }
    } catch (err) {
      // A local server that is not running right now. Deliberately not an
      // error: the merge below keeps whatever it last reported.
      logger.debug('a local credential listed no models', {
        providerId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
  return out
}

/**
 * Every folder agent, with its resolved runtime and its assembled prompt.
 *
 * An agent whose runtime resolves to nothing is still included: `configGenerator`
 * reports it as skipped, which is what lets the Runtime card say *why* an agent
 * cannot run instead of the agent merely being absent from the engine.
 * `readOnly`: that agent alone, its skills plugin described rather than built.
 */
export function collectEngineAgents(userId: string, readOnly?: { agentId: string }): EngineAgentInput[] {
  // OpenCode reaches the `tasks_*` tools only through `execute`, and the
  // prompt has to say so (`CinnaToolCalls`).
  const context = { ...resolveDesktopPromptContext('opencode'), cinnaCalls: 'codeMode' as const }
  const providers = providerService.listMerged()
  const out: EngineAgentInput[] = []

  for (const agent of localAgentService.list(userId).agents) {
    if (readOnly && agent.id !== readOnly.agentId) continue
    // A folder that cannot be read as an agent, or whose contract this build
    // does not understand, is not handed to a model. One that merely fails
    // validation is: chat with it still works, and its findings are shown.
    if (folderReadinessBlocksTurn(agent)) continue
    // The cached catalogue, not a fresh fetch: a Work Complexity tier is
    // resolved against what the credential actually lists, and `refreshModelCache`
    // has already run for this build (or deliberately not, on a reconcile —
    // see `collectEngineConfigInput`). Handing `resolve` the same snapshot the
    // rest of the config is built from is what keeps a reconcile from deciding
    // the config changed because a gateway was briefly unreachable.
    const runtime = runtimeService.resolve(agent.runtime, providers, cachedModels)
    // **Every folder agent is collected, whichever engine it names.** This
    // used to skip anything but OpenCode, because one shared config served
    // every agent at once and a Claude runtime resolves to no credential — so
    // the generator would have reported a perfectly healthy agent as
    // "its credential is not available to it", a sentence about a key it does
    // not spend.
    //
    // Since phase 3 the caller is the OpenCode *launcher*, planning one turn
    // for one agent it was chosen for — and it is chosen by reading the folder,
    // so it is never asked about an agent on another engine. Filtering here
    // would only decide what a question nobody asks gets answered with.
    // A kit agent's own skills plugin (only a kit DTO carries `skills`), built
    // before the prompt so the prompt only says "the skill tool has them" when
    // the links folder exists. Scanned fresh by the builder, as Claude's is.
    const ownPlugin = agent.skills ? (readOnly ? describeKitAgentSkillsPlugin : ensureKitAgentSkillsPlugin)({ id: agent.id, path: agent.path }) : null
    // The one kit-versus-bare decision for this agent: it picks the prompt
    // assembler, and the dashboard design pack's read allow follows it, since
    // only the kit assembler names the pack.
    const bare = agent.kind === 'bare'
    // The plugins turned off for this agent on this computer: delivered as if not pinned.
    const pluginsOff = pluginsOffFor(agent.id)
    out.push({
      agentId: agent.id,
      slug: agent.slug,
      description: agent.description,
      // A bare folder has no manifest, so nothing in the kit assembler applies
      // to it — see `assembleBareAgentPrompt` for why its `README.md` is
      // deliberately left out of what the model is told.
      // Per agent, not per collection: the context carries this agent's own id,
      // which is what its handover briefs have to state as `origin.agent`.
      prompt:
        bare
          ? assembleBareAgentPrompt(agent.path, agent.name, { ...context, agentId: agent.id })
          : assembleAgentPrompt(agent.path, agent.manifest, {
              ...context,
              agentId: agent.id,
              ownSkills: ownPlugin ? 'skill' : 'pointer',
              pluginsOff,
              ...(credentialsLockedOf(agent) ? { credentialsLocked: true, credentialsLockedFiles: lockedFileNames(agent) } : {})
            }),
      providerId: runtime.credentialId ?? '',
      modelId: runtime.modelId ?? '',
      permissions:
        agent.runtime?.permissions && typeof agent.runtime.permissions === 'object'
          ? (agent.runtime.permissions as Record<string, unknown>)
          : null,
      ...ownSkills(ownPlugin),
      ...workshopKit(agent),
      ...(bare ? {} : dashboardsDesign(context.dashboardsDesign ?? null)),
      ...kitAgentPluginCommands(agent, pluginsOff)
    })
  }
  return out
}

/**
 * The dashboard design pack for OpenCode's read allow: a kit agent's (the
 * caller decides that with the prompt assembler), when its prompt names the
 * pack's guide (`dashboardsDesign` in the prompt context).
 */
function dashboardsDesign(design: DashboardDesignGuide | null): Pick<EngineAgentInput, 'dashboardsDesignPath'> {
  if (!design) return {}
  const dir = dashboardDesignReadDir()
  return dir ? { dashboardsDesignPath: dir } : {}
}

/** The workshop kit for OpenCode's read allow ({@link workshopKitOf}). */
function workshopKit(agent: { path: string }): Pick<EngineAgentInput, 'workshopKitPath'> {
  const kit = workshopKitOf(agent.path)
  return kit ? { workshopKitPath: kit } : {}
}

/**
 * A folder agent's plugin commands: what OpenCode's config lists, and what
 * `acpDriver` expands itself on OpenCode, Codex and Antigravity
 * (`pluginCommandExpansion`). Only a kit agent's DTO carries `skills`; a bare
 * one has no pins.
 */
export function kitAgentPluginCommands(agent: { skills?: unknown; manifest: unknown }, pluginsOff: ReadonlySet<string>): Pick<EngineAgentInput, 'commands'> {
  return pluginCommands(agent.skills ? cachedPlugins(agent.manifest, pluginsOff) : [])
}

/**
 * A kit agent's pinned plugins' commands for OpenCode, as core hands a cloud
 * agent's plugin `commands/*.md` to it: the file's body is the template, its
 * frontmatter `description` the description. Only plugins on this computer.
 */
export function pluginCommands(plugins: readonly CachedPlugin[]): Pick<EngineAgentInput, 'commands'> {
  const commands = plugins.flatMap((plugin) =>
    (plugin.tree?.commands ?? []).flatMap((command) => {
      const read = readPluginCommand(command.path)
      return read ? [{ name: `${plugin.pin.name}:${command.name}`, template: read.template, description: read.description }] : []
    })
  )
  return commands.length > 0 ? { commands } : {}
}

/**
 * A kit agent's own skills for OpenCode: the `skills/` of its links folder —
 * the same one Claude loads as a plugin, holding a link per **deliverable**
 * skill — and the names to allow. Never the real `skills/`: OpenCode follows
 * the links (probed on 1.18.27) but would also register a broken or reserved
 * skill from the real folder by its frontmatter name, and an authored
 * `cinna-tasks` there replaced the platform's. Nothing for a bare agent, for
 * one with no deliverable skill, or when the links folder could not be written.
 */
function ownSkills(plugin: KitAgentSkillsPlugin | null): Pick<EngineAgentInput, 'skillPaths' | 'skills' | 'skillReadPaths'> {
  if (!plugin) return {}
  return {
    skillPaths: [join(plugin.dir, SKILLS_DIR)],
    skills: plugin.skills,
    ...(plugin.readPaths?.length ? { skillReadPaths: plugin.readPaths } : {})
  }
}

/**
 * Everything `configGenerator` needs, gathered from this desktop.
 *
 * `refreshModels` exists because the model list is the one input here that is
 * **not local**: every adapter's `listModels()` is a real network round trip —
 * Anthropic's SDK, OpenAI's SDK, a `fetch` for Gemini — so refreshing costs one
 * request per configured credential.
 *
 * That is right at engine start and wrong on a reconcile. The engine is
 * reconciled at the point of use, which is once per turn, and a per-turn fan-out
 * of provider API calls would put network latency in front of every message the
 * user sends. Skipping it there is safe rather than merely cheap: a running
 * engine's cache was populated by the start that launched it, and
 * {@link refreshModelCache} keeps the last good list when a refresh fails — so
 * the reconcile compares against the same model list the running config was
 * built from, instead of one that drops out whenever a gateway is briefly
 * unreachable and takes the engine down for a restart it did not need.
 *
 * `readOnly` answers for that agent alone from what is already known: no model
 * list is asked for and nothing is written (`AcpLauncher.specKey`).
 */
export async function collectEngineConfigInput(
  userId: string,
  options: { refreshModels?: boolean; readOnly?: { agentId: string } } = {}
): Promise<EngineConfigInput> {
  /**
   * **The cloud catalogue is asked for once, and then never again in this
   * session; the local one is asked for every time.**
   *
   * The two halves have different reasons. A vendor's line-up is stable and
   * costs a real network round trip per configured credential, so asking on
   * every turn would put that latency in front of every message the user sends
   * — which is what `refreshModels: false` has always meant. A *local*
   * catalogue is not a line-up at all but the set of models on this machine,
   * which the user changes with `ollama pull` between one turn and the next, and
   * which is empty whenever the local server happened not to be running a moment
   * ago. Without re-asking, starting Cinna before Ollama meant every folder
   * agent on it hung on its first turn until the desktop's own ceiling expired.
   *
   * **The once is load-bearing, and it was briefly lost.** Under the shared
   * server the full refresh happened at engine start (`refreshModels: true`)
   * and the reconcile asked only for local models. When the server went, so did
   * the only caller that ever passed `true` — leaving a cache with no cloud
   * models in it at all, so an agent whose manifest names a Work Complexity
   * tier on a cloud credential resolved against an empty catalogue, took the
   * `no_model` skip, and was refused every turn with "its runtime names no
   * model". Hence the flag rather than a literal: the first collection of a
   * session asks for everything, and a refresh that *failed* does not count, so
   * a machine that was offline at the wrong moment tries again on its next turn.
   */
  const scope: ModelRefreshScope =
    options.refreshModels === false && cloudCatalogueLoaded ? 'local' : 'all'
  if (!options.readOnly) await refreshModelCache(scope)
  return { providers: await collectEngineProviders(), agents: collectEngineAgents(userId, options.readOnly), skillPaths: collectSkillPaths() }
}

/**
 * The platform skills OpenCode loads, each by its own folder: `cinna-tasks`
 * when the bundle has it, and `cinna-artifacts` only while the active
 * profile's instance keeps artifacts (`artifactsSkill`), and
 * `cinna-dashboards` whenever the bundle has it (a desktop feature, no
 * profile gate; the config is one for every agent, so a bare folder's agent
 * sees it listed too, though only a kit agent's prompt names it). Not the
 * bundle's `skills/` root, which would hand every agent `cinna-artifacts`
 * whether or not it is offered the tool. OpenCode scans each path for
 * `{*.md,**\/SKILL.md}` and names a root `SKILL.md` after its folder.
 */
function collectSkillPaths(): string[] {
  const paths: string[] = []
  try {
    const info = tasksSkillInfo()
    if (info.available) paths.push(info.dir)
  } catch {
    /* no tasks skill */
  }
  try {
    const artifacts = artifactsSkillInfo()
    if (artifacts.available) paths.push(artifacts.dir)
  } catch {
    /* no artifacts skill */
  }
  try {
    const dashboards = dashboardsSkillInfo()
    if (dashboards.available) paths.push(dashboards.dir)
  } catch {
    /* no dashboards skill */
  }
  return paths
}
