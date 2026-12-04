/**
 * What a folder agent runs on.
 *
 * A runtime is `{engine, credential, model}`. On the OpenCode engine — the
 * default, and every agent that names no engine — the credential and the model
 * are the whole of it, and resolution has exactly two steps, in this order:
 *
 * 1. the manifest's own `runtime` block, and
 * 2. the **Default runtime**, derived from the user's default chat mode.
 *
 * There is deliberately no third step. A "first credential that happens to have
 * a key" fallback would make an agent run on a credential the user never chose
 * and never saw, which is a billing surprise at best.
 *
 * On the **Claude** engine there is no credential at all: the `claude` binary
 * resolves its own login and this app never sees it. That path returns early in
 * {@link runtimeService.resolve} rather than threading a null credential through
 * a ladder written about credential rows.
 *
 * ## What goes in the manifest, and what does not
 *
 * The manifest gets a credential **reference** and a model id. Never a key —
 * Invariant 4, and also just: the file travels. It is committed to the user's
 * git repository, opened by their assistant and uploaded to a Cinna instance on
 * publish. The reference is the credential's **name**, because a name is the
 * one form of it that means anything in any of those places; our own row ids are
 * nanoids that mean nothing outside this machine's database.
 *
 * Reading it back tries three shapes, which is what makes a hand-written
 * manifest work: an id (what an older desktop might have written), a name (what
 * this one writes), and a provider type (`anthropic`, `openai` — what a person
 * writing the file by hand would naturally put, and what the kit's schema
 * documentation describes).
 *
 * ## Why the write goes through `update-field`
 *
 * The manifest has three concurrent writers by design (the desktop, the user's
 * assistant, cinna-core at publish time), so every desktop write to it is
 * stamped: the caller hands back the fingerprint of the bytes it read, and the
 * write is refused if the file changed since. The Runtime card is not special.
 * It reuses `localAgentService.updateField` → `manifestIo.writeIfUnchanged`
 * exactly like every other card, which is why this module only knows how to
 * *shape* the manifest and never touches the filesystem itself.
 */

import { chatModeService } from '../chatModeService'
import { appSettingsService } from '../appSettingsService'
import { defaultEngineService } from './defaultEngineService'
import { providerService, type ProviderDto } from '../providerService'
import { SECRET_LOOKALIKE } from '../../kit/validator'
import { findCredentialByReference, isCredentialUsable } from '../../../shared/credentials'
import { LocalAgentError } from '../../errors'
import type { AgentRuntimeRef, CinnaAgentManifest } from '../../../shared/kit/manifest'
import {
  antigravityModelForComplexity,
  claudeModelForComplexity,
  DEFAULT_AGENT_ENGINE,
  effectiveEngine,
  isAgentEngine,
  KEEP_ENGINE,
  type AgentEngine,
  type LocalAgentRuntimeInput,
  type ResolvedRuntime
} from '../../../shared/engine'
import {
  defaultRuntimeModelId,
  resolveRuntimeModel,
  type ResolvedModelChoice
} from '../../../shared/runtimeDefaults'
import { isWorkComplexity, type CatalogueModel, type WorkComplexity } from '../../../shared/modelFamilies'
import { describeRuntime, type RuntimeFacts } from '../../../shared/runtimeMessages'
import { resolveBareRunsOn, resolveRunsOn, type RunsOnDeps, type RunsOnResult } from './runsOn'
import type { RunsOnChoice } from '../../../shared/engine'

/** The engines that run on their own vendor login, as the credential refusal names them. */
const OWN_LOGIN_ENGINE_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' } as const

/** Longest a credential reference may be. The schema's own ceiling. */
const MAX_CREDENTIAL_REF = 200

/** Longest a model id may be. Generous; provider ids are far shorter. */
const MAX_MODEL_ID = 200
/** An effort is a short value a runtime offers (`high`, `xhigh`); anything longer is not one. */
const MAX_EFFORT = 40

const UNRESOLVED: ResolvedRuntime = {
  source: 'none',
  launcher: DEFAULT_AGENT_ENGINE,
  credentialRef: null,
  credentialId: null,
  credentialName: null,
  credentialType: null,
  modelId: null,
  modelSource: 'none',
  replacedModelId: null,
  reason: null
}

/** The catalogue of one credential, out of the aggregate registry. */
function catalogueFor(
  models: readonly CatalogueModel[] | readonly { id: string; providerId: string }[],
  providerId: string | null
): CatalogueModel[] {
  if (!providerId) return []
  return (models as readonly { id: string; providerId?: string }[])
    .filter((model) => model.providerId === providerId)
    .map((model) => ({ id: model.id }))
}

/**
 * `runtime.engine`, if it is one this build knows.
 *
 * The tolerant half of the contract's read/write asymmetry: an engine value
 * this build does not recognise is not a declared engine here, and
 * `effectiveEngine` runs such an agent on OpenCode rather than refusing it. A
 * folder written by a newer tool must not be bricked by a field this one has
 * never heard of.
 */
function declaredEngine(runtime: AgentRuntimeRef | null | undefined): AgentEngine | null {
  const value = typeof runtime?.engine === 'string' ? runtime.engine.trim() : ''
  return isAgentEngine(value) ? value : null
}

/** `runtime.complexity`, if it is one of the three the contract allows. */
function declaredComplexity(runtime: AgentRuntimeRef | null | undefined): WorkComplexity | null {
  const value = runtime?.complexity
  return isWorkComplexity(value) ? value : null
}

/**
 * A credential that can actually drive an API call.
 *
 * Delegates to the shared predicate rather than restating it: a keyless
 * credential (Ollama) has no key and is still perfectly able to run an agent,
 * and this module and the "Runs with" panel must not be able to disagree about
 * that — the panel would offer a credential the engine then skipped.
 */
function isUsable(provider: ProviderDto): boolean {
  return isCredentialUsable(provider)
}

/**
 * Why the **Default runtime's** credential cannot run, or null when it can.
 *
 * The sentence names whichever setting chose it — `lead` is that half — because
 * a user reading "…is switched off" on an agent page needs to know they are
 * being told about a machine-wide pin or about their default chat mode, not
 * about this agent's manifest. The ranking is `shared/runtimeMessages`': a
 * credential with no key is not made runnable by switching it on.
 *
 * These two branches used to test `isUsable` alone, so the whole Default
 * runtime — the path every agent that declares no credential takes — said
 * *nothing* when its credential was switched off. The agent then failed on its
 * first turn with the panel claiming it was fine.
 */
function defaultCredentialProblem(provider: ProviderDto, lead: string): string | null {
  if (!isUsable(provider)) return `${lead}, which has no API key this app can use.`
  if (!provider.enabled) return `${lead}, which is switched off.`
  return null
}

/**
 * Find the credential a manifest reference names.
 *
 * A delegate, not an implementation. The resolution — and in particular the
 * tie-break between two rows answering one name — lives in
 * {@link findCredentialByReference}, because the "Runs with" panel resolves the
 * same reference on the other side of the bridge. It *was* written twice, and
 * the two copies drifted the moment one of them learned about `enabled`: the
 * panel named a credential, a catalogue and a model the engine was not using,
 * on the one screen a user reads to find out which key they are billed for.
 *
 * The name stays here because this is where every caller and every test looks
 * for it, and because a `ProviderDto`-shaped signature is what they pass.
 */
export function findCredential(
  providers: ProviderDto[],
  reference: string
): ProviderDto | null {
  return findCredentialByReference(providers, reference)
}

/**
 * This machine's default-credential override, or `''`.
 *
 * Read through a `try`: `resolveDefault` runs on paths that must not fail
 * because a settings read did (engine config assembly, the Runs with panel),
 * and "no override" is the correct answer when the store cannot be reached.
 */
function readCredentialOverride(): string {
  try {
    return appSettingsService.getAll().localAgentsDefaultCredentialId.trim()
  } catch {
    return ''
  }
}

export const runtimeService = {
  /**
   * The Default runtime: this machine's credential override, else whatever the
   * user's default chat mode points at.
   *
   * Without the override it reads through `chatModeService.resolveEffectiveDefault`,
   * so it honours the local/account precedence toggle and a managed mode's
   * per-profile model override. AI Functions have a separate credential/model
   * binding; they use this runtime only when their own binding is empty.
   *
   * **`localAgentsDefaultCredentialId` breaks that tie on purpose.** Which
   * credential this machine's engine spends is a property of the machine, not
   * of a chat preference that syncs with the profile — a user on a shared or
   * metered key needs to say "agents run on this one" without changing what
   * their chats do. Empty (the default) keeps the old behaviour exactly.
   *
   * An override naming a credential this machine no longer has falls **through**
   * to the chat mode rather than resolving to nothing: a deleted provider is a
   * stale setting, and stranding every agent on this machine is a worse answer
   * than quietly using the runtime they had before the override was set.
   */
  resolveDefault(providers: ProviderDto[] = providerService.listMerged()): ResolvedRuntime {
    const overrideId = readCredentialOverride()
    const override = overrideId
      ? (providers.find((provider) => provider.id === overrideId) ?? null)
      : null
    if (override) {
      return {
        source: 'default',
        launcher: DEFAULT_AGENT_ENGINE,
        credentialRef: null,
        credentialId: override.id,
        credentialName: override.name,
        credentialType: override.type,
        // The credential's own default model, through the shared chain — the
        // same call `resolveDefault` makes for a chat mode left on "First
        // available", so an override and a mode resolve models the same way.
        modelId: defaultRuntimeModelId(override, null),
        modelSource: 'inherited',
        replacedModelId: null,
        reason: defaultCredentialProblem(
          override,
          `Agents on this machine are set to use “${override.name}”`
        )
      }
    }

    const mode = chatModeService.resolveEffectiveDefault()
    if (!mode) {
      return {
        ...UNRESOLVED,
        reason: 'Set a default chat mode in Settings to give your agents a runtime.'
      }
    }
    const provider = providers.find((candidate) => candidate.id === mode.providerId) ?? null
    if (!provider) {
      return {
        ...UNRESOLVED,
        modelId: mode.modelId,
        modelSource: mode.modelId ? 'declared' : 'none',
        reason: `Your default chat mode points at a credential this machine no longer has.`
      }
    }
    return {
      source: 'default',
      launcher: DEFAULT_AGENT_ENGINE,
      credentialRef: null,
      credentialId: provider.id,
      credentialName: provider.name,
      credentialType: provider.type,
      // Through the shared chain, not `mode.modelId` raw: a default mode left on
      // "First available" carries no model, and the credential's own default is
      // the answer — on *this* path too. The Runs with panel calls the same
      // function on the same inputs, which is what stops the label and the
      // engine's config naming different models.
      //
      // The Medium floor is deliberately *not* applied here. This method
      // describes the user's default chat mode; the floor is a property of
      // resolving one agent, and applying it twice — once to the fallback and
      // again in `resolve` — would floor against the *default* credential's
      // catalogue and then lend that model to an agent on a different key.
      modelId: defaultRuntimeModelId(provider, mode.modelId),
      modelSource: 'inherited',
      replacedModelId: null,
      reason: defaultCredentialProblem(
        provider,
        `Your default chat mode uses “${provider.name}”`
      )
    }
  },

  /**
   * Resolve one agent's runtime: manifest first, Default runtime second.
   *
   * A manifest block that names a credential this machine does not have falls
   * through to the default **for the credential**, but keeps its own model when
   * it declares one — an agent that asked for a particular model asked for it
   * regardless of which key pays for it. A manifest that names only a model
   * likewise borrows the default's credential.
   *
   * The default's *model*, though, is borrowed only where it can actually run:
   * `inheritedModelId` in `shared/runtimeDefaults` owns that chain, and the
   * Runs with panel calls the same function so its `Default (…)` label and this
   * resolution cannot drift apart.
   */
  resolve(
    runtime: AgentRuntimeRef | null | undefined,
    providers: ProviderDto[] = providerService.listMerged(),
    models: readonly { id: string; providerId: string }[] = []
  ): ResolvedRuntime {
    const ref = typeof runtime?.credential === 'string' ? runtime.credential.trim() : ''
    const model = typeof runtime?.model === 'string' ? runtime.model.trim() : ''
    const complexity = declaredComplexity(runtime)
    /**
     * **The manifest first, this machine's Default Runtime second.**
     *
     * `effectiveEngine` is the shared rule, not a local one: a runtime naming a
     * credential or a concrete model is an OpenCode runtime whatever the
     * machine default says, so switching the default to Claude Agent cannot
     * take an agent off the key its own file names. The "Runs with" panel calls
     * the same function on the same fields, which is what stops the panel
     * labelling an agent one way while the launcher starts the other.
     */
    const engine = effectiveEngine(runtime, defaultEngineService.current())
    /** Whether the engine came from the file or from the machine setting. */
    const engineDeclared = declaredEngine(runtime) !== null

    // **The Claude engine resolves nothing about credentials, because it has
    // none.** Returning early rather than threading `engine` through the ladder
    // below is the point: every branch down there — the Default runtime, the
    // missing-credential fallback, `describeRuntime` — is written about a
    // credential row with a key, an `enabled` flag and a catalogue. Run this
    // path through them and the panel reports an agent as broken because the
    // user's default chat mode points at a switched-off key that this agent was
    // never going to spend.
    //
    // A `credential` alongside `engine: "claude"` is ignored here and warned
    // about by the validator; `validate` refuses to *write* one. Reading is
    // tolerant, writing is strict — the same asymmetry `complexity` has.
    // Antigravity too: it runs on the user's Google login, with no credential.
    if (engine === 'claude' || engine === 'codex' || engine === 'antigravity') {
      return {
        // **What chose this engine, honestly.** An agent whose manifest says
        // `engine: "claude"` is on its own runtime; one that says nothing and
        // lands here because this machine's Default Runtime is Claude Agent is
        // on the *default*, and `source` is the field every caller reads to
        // tell those apart.
        source: engineDeclared ? 'manifest' : 'default',
        launcher: engine,
        credentialRef: null,
        credentialId: null,
        credentialName: null,
        credentialType: null,
        // A declared model wins over a tier, matching `resolveRuntimeModel`'s
        // own precedence, so the two paths cannot disagree about which of the
        // pair the user meant.
        // Antigravity's tiers are thinking levels of the login's model; Codex has no tier
        // table (its effort carries the tier), so no model is its default.
        modelId: model !== '' ? model
          : engine === 'claude' ? claudeModelForComplexity(complexity)
          : engine === 'antigravity' ? antigravityModelForComplexity(complexity) : null,
        modelSource: model !== '' ? 'declared' : complexity ? 'tier' : 'floor',
        replacedModelId: null,
        // Readiness — installed, logged in — is not a credential question and is
        // answered before a turn rather than here. See `describeEngineSkip`.
        reason: null
      }
    }

    // **Below the Claude branch on purpose.** `resolveDefault` reads the user's
    // default chat mode and this machine's credential override — neither of
    // which means anything on a path with no credential. Computing it first was
    // not merely wasted work: a throw in either store turned a Claude agent
    // into an OpenCode one at the dispatch above, silently, and the agent then
    // answered "this agent is not available in the running engine yet" for ever.
    const fallback = this.resolveDefault(providers)

    const provider = ref === '' ? null : findCredential(providers, ref)
    const missingCredential = ref !== '' && !provider

    const chosen = provider ?? null
    const credentialId = chosen?.id ?? fallback.credentialId
    /**
     * The row the Default runtime resolved to, not just its id.
     *
     * `fallback` is a `ResolvedRuntime` and carries no `enabled`/`hasApiKey`, so
     * the facts below used to answer both questions with "did the default
     * resolve to anything at all" — which is true of a credential with no key
     * and of one that is switched off. On the path where `fallback.reason` is
     * used verbatim that did no harm; on the path where it is not (a manifest
     * declaring a model or a tier but no credential) it meant the panel reported
     * a runtime that could not run as healthy.
     */
    const fallbackProvider =
      fallback.credentialId === null
        ? null
        : (providers.find((candidate) => candidate.id === fallback.credentialId) ?? null)
    const effectiveType = chosen?.type ?? fallback.credentialType

    // Every model decision — a declared id, a tier, the Default runtime, the
    // Medium floor — goes through the one shared function the Runs with panel
    // also calls. That sharing is the point of the module: the bug this area was
    // rebuilt around was a panel predicting a runtime the engine did not build.
    const choice: ResolvedModelChoice = resolveRuntimeModel({
      chosen: chosen
        ? { id: chosen.id, type: chosen.type, defaultModelId: chosen.defaultModelId }
        : null,
      fallback: {
        credentialId: fallback.credentialId,
        credentialType: fallback.credentialType,
        modelId: fallback.modelId
      },
      declaredModel: model === '' ? null : model,
      declaredComplexity: complexity,
      catalogue: catalogueFor(models, credentialId)
    })

    // A manifest that declares nothing is the Default runtime — but the floor
    // may still have found it a model, so the result is `fallback` with that
    // model rather than `fallback` verbatim.
    const source = ref === '' && model === '' && complexity === null ? 'default' : 'manifest'

    /**
     * The sentence comes from `shared/runtimeMessages`, which the "Runs with"
     * panel also calls. This method used to build its own — a ladder that
     * decided the same precedence and worded it slightly differently, and that
     * **nothing read**: `collectEngineAgents` takes `credentialId` and `modelId`
     * and nothing else. Two ladders that agree are one edit away from two
     * ladders that do not, and only one of them was visible enough for anybody
     * to notice.
     */
    const facts = (over: Partial<RuntimeFacts> = {}): RuntimeFacts => ({
      credentialRef: ref === '' ? null : ref,
      credentialResolved: provider !== null,
      credentialName: chosen?.name ?? fallback.credentialName,
      credentialUsable: chosen
        ? isUsable(chosen)
        : fallbackProvider
          ? isUsable(fallbackProvider)
          : fallback.credentialId !== null,
      credentialEnabled: chosen
        ? chosen.enabled
        : fallbackProvider
          ? fallbackProvider.enabled
          : fallback.credentialId !== null,
      complexity,
      modelId: choice.modelId,
      modelSource: choice.origin,
      replacedModelId: choice.replaced,
      catalogueKnown: catalogueFor(models, credentialId).length > 0,
      ...over
    })

    // A credential this machine does not have falls back to the default's, and
    // the tier resolves against *that* credential's catalogue — the same one
    // the panel resolves against, because the panel falls back to the same
    // credential. Handling this branch separately is what let the two disagree:
    // the panel would label the select `Simple (Claude Haiku 4.5)` while the
    // engine built the default mode's Sonnet, so a user reading the panel was
    // billed for a tier they had not chosen.
    if (missingCredential) {
      return {
        ...fallback,
        source: fallback.credentialId ? 'default' : 'none',
        launcher: engine,
        credentialRef: ref,
        modelId: choice.modelId,
        modelSource: choice.origin,
        replacedModelId: choice.replaced,
        reason: describeRuntime(facts())?.text ?? null
      }
    }

    return {
      source: source === 'default' && !fallback.credentialId ? 'none' : source,
      launcher: engine,
      credentialRef: ref === '' ? null : ref,
      credentialId,
      credentialName: chosen?.name ?? fallback.credentialName,
      credentialType: effectiveType,
      modelId: choice.modelId,
      modelSource: choice.origin,
      replacedModelId: choice.replaced,
      // An agent on the Default runtime inherits that runtime's own complaint;
      // otherwise the shared ladder answers from this agent's own facts.
      reason:
        source === 'default' && !chosen && fallback.reason
          ? fallback.reason
          : (describeRuntime(facts())?.text ?? null)
    }
  },

  /**
   * The effective runtime block and the resolved runtime of one folder agent —
   * the stored Runs-on choice against the file (`runsOn.ts`), with this
   * machine's real inputs: the Default runtime and the credential ladder of
   * {@link resolve} itself, so what the DTO says and what a turn builds come
   * from one resolution.
   *
   * Never throws: the scanner calls it for every agent on every pass. A
   * credential list that cannot be read resolves no credential on either side,
   * which compares as equal rather than inventing a conflict.
   */
  resolveRunsOn(file: AgentRuntimeRef | null | undefined, choice: RunsOnChoice | null): RunsOnResult {
    return resolveRunsOn(file, choice, this.runsOnDeps())
  },

  /**
   * What the Default runtime spends, as one comparable string (credential and
   * model). A caller that may have moved it — a chat-mode edit — compares it
   * before and after, and refreshes the agents only when it changed.
   */
  defaultRuntimeKey(): string {
    try {
      const fallback = this.resolveDefault()
      return `${fallback.credentialId ?? ''}|${fallback.modelId ?? ''}`
    } catch {
      return ''
    }
  },

  /**
   * Everything a folder agent's `resolvedRuntime` is resolved against outside
   * its own folder and the settings, as one comparable string: the Default
   * runtime ({@link defaultRuntimeKey}) and the credential list a manifest's
   * credential name is looked up in. A signal that something *may* have moved
   * (a credential saved, an account sync, a chat-mode edit, a profile switch)
   * compares it with the last one the agents were resolved under, so a sync
   * that changed nothing re-scans nothing.
   */
  resolutionInputsKey(): string {
    let credentials: unknown[] = []
    try {
      credentials = providerService.listMerged()
        .map((p) => [p.id, p.type, p.name, p.enabled, p.hasApiKey, p.unsupported, p.defaultModelId, p.baseUrl])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    } catch {
      credentials = []
    }
    return JSON.stringify([this.defaultRuntimeKey(), credentials])
  },

  /** {@link resolveRunsOn} for a bare agent, whose runtime is already the app's own. */
  resolveBareRunsOn(runtime: AgentRuntimeRef | null | undefined): RunsOnResult {
    return resolveBareRunsOn(runtime, this.runsOnDeps())
  },

  /** The real inputs of `runsOn.ts`: one credential list per call, read on first need. */
  runsOnDeps(): RunsOnDeps {
    let providers: ProviderDto[] | null = null
    return {
      defaultEngine: defaultEngineService.current(),
      resolve: (runtime) => {
        try {
          providers ??= providerService.listMerged()
          const resolved = this.resolve(runtime, providers)
          return { credentialId: resolved.credentialId, credentialName: resolved.credentialName, modelId: resolved.modelId }
        } catch {
          return { credentialId: null, credentialName: null, modelId: null }
        }
      }
    }
  },

  /**
   * Check one Runtime-card choice and hand back its three normalised values.
   *
   * Shared by both writers — the manifest one below and the bare agent's, whose
   * choice lands in its desktop state instead — so a rule stated here is a rule
   * for every folder agent. Splitting it out is what stops the second writer
   * being the place the checks quietly do not apply:
   *
   * - a key-shaped `credential` is refused, using the **validator's own**
   *   pattern, so the desktop can never write a value its own validator would
   *   then flag as a leaked secret. The manifest is the file that travels, but a
   *   pasted key is a pasted key: it does not become safe by landing in
   *   `userData` instead;
   * - a model **and** a tier together are refused rather than resolved by
   *   precedence — note the asymmetry with the validator, which only *warns*
   *   about a manifest carrying both: reading is tolerant so a folder written by
   *   a newer tool still runs, while writing is strict so this desktop never
   *   authors the ambiguity it tolerates in others.
   */
  validate(
    input: LocalAgentRuntimeInput,
    /**
     * The engine the file names now, whatever string it is. What a "keep"
     * (`KEEP_ENGINE`, or an absent key) resolves to, and what the
     * engine-and-credential check below is run against in that case.
     */
    current: unknown = undefined
  ): {
    /** `KEEP_ENGINE` when the file's value — `current` — is to stay as it is. */
    engine: AgentEngine | null | typeof KEEP_ENGINE
    credential: string | null
    modelId: string | null
    complexity: WorkComplexity | null
    /** Null whenever there is no model: an effort without one is never written. */
    effort: string | null
  } {
    const credential = normaliseRef(input?.credential, 'The credential', MAX_CREDENTIAL_REF)
    const modelId = normaliseRef(input?.modelId, 'The model', MAX_MODEL_ID)
    const effort = modelId === null ? null : normaliseRef(input?.effort, 'The effort', MAX_EFFORT)
    const complexity = input?.complexity ?? null
    // Absent means keep, exactly like the explicit value: an `undefined` key
    // does not survive every serialisation, and a save that lost it must not
    // turn into "remove the engine".
    const engine = input?.engine === undefined ? KEEP_ENGINE : input.engine

    if (engine !== null && engine !== KEEP_ENGINE && !isAgentEngine(engine)) {
      throw new LocalAgentError('invalid_input', 'That is not an engine this app can run.')
    }
    // The pair check runs on the engine the file will carry, kept or written.
    const resultingEngine = engine === KEEP_ENGINE ? (typeof current === 'string' ? current.trim() : '') : engine
    // Refused rather than resolved by precedence, and refused on **both** write
    // paths because this method is shared by them. A manifest carrying both is
    // only a validator *warning* — reading stays tolerant so a folder written by
    // a newer tool keeps running — but this desktop never authors the ambiguity
    // it tolerates in others.
    if ((resultingEngine === 'claude' || resultingEngine === 'codex' || resultingEngine === 'antigravity') && credential !== null) {
      throw new LocalAgentError(
        'invalid_input',
        `An agent on the ${OWN_LOGIN_ENGINE_NAMES[resultingEngine]} engine runs on that install’s own login, so it does not use a credential configured here.`
      )
    }

    if (credential !== null && SECRET_LOOKALIKE.test(credential)) {
      throw new LocalAgentError(
        'invalid_input',
        'That looks like an API key. An agent stores which credential to use, never the key itself.'
      )
    }
    if (complexity !== null && !isWorkComplexity(complexity)) {
      throw new LocalAgentError(
        'invalid_input',
        'Work complexity must be simple, medium or complex.'
      )
    }
    if (complexity !== null && modelId !== null) {
      throw new LocalAgentError(
        'invalid_input',
        'A runtime names a model or a work complexity, not both.'
      )
    }
    return { engine, credential, modelId, complexity, effort }
  },

  /**
   * The same choice as a standalone `AgentRuntimeRef`, for a **bare** agent.
   *
   * A bare folder has no manifest to merge into, so there is nothing to preserve
   * and no unknown keys to round-trip: the value is built from the three fields
   * and nothing else. Declaring none of them is `null` rather than `{}`, so
   * "no choice made" reads the same in the state file as it does in the UI —
   * and `resolve` takes the Default runtime branch for it without a special
   * case of its own.
   */
  toRuntimeRef(
    input: LocalAgentRuntimeInput,
    /** What the state file holds now: a kept engine is read from here. */
    current: AgentRuntimeRef | null = null
  ): AgentRuntimeRef | null {
    const validated = this.validate(input, current?.engine)
    const { credential, modelId, complexity, effort } = validated
    const engine =
      validated.engine === KEEP_ENGINE
        ? typeof current?.engine === 'string' && current.engine.trim() !== ''
          ? current.engine
          : null
        : validated.engine
    if (engine === null && credential === null && modelId === null && complexity === null) {
      return null
    }
    const runtime: AgentRuntimeRef = {}
    if (engine !== null) runtime.engine = engine
    if (credential !== null) runtime.credential = credential
    if (modelId !== null) runtime.model = modelId
    if (effort !== null) runtime.effort = effort
    if (complexity !== null) runtime.complexity = complexity
    return runtime
  },

  /**
   * Apply a Runtime-card choice to a manifest object, in place.
   *
   * The checks are {@link validate}'s, shared with the bare agent's writer.
   * What is specific to a manifest is what happens either side of them:
   * clearing every field removes the `runtime` key entirely rather than leaving
   * `{}` behind, so "no choice made" reads the same in the file as it does in
   * the UI and a diff of the manifest shows the choice going away.
   *
   * Unknown keys inside an existing `runtime` block — `permissions`, or
   * something a newer contract adds — are preserved, per the manifest's
   * round-trip rule.
   */
  applyToManifest(manifest: CinnaAgentManifest, input: LocalAgentRuntimeInput): void {
    const existing =
      manifest.runtime && typeof manifest.runtime === 'object' ? { ...manifest.runtime } : {}
    const { engine, credential, modelId, complexity, effort } = this.validate(input, existing.engine)

    // A kept engine is left in `existing` — verbatim, whatever the file says,
    // including a name this build cannot run — and so survives as an unknown
    // key would. Only an explicit choice replaces or removes it.
    if (engine !== KEEP_ENGINE) delete existing.engine
    delete existing.credential
    delete existing.model
    delete existing.effort
    delete existing.complexity

    if (
      (engine === null || engine === KEEP_ENGINE) &&
      credential === null &&
      modelId === null &&
      complexity === null &&
      Object.keys(existing).length === 0
    ) {
      delete manifest.runtime
      return
    }

    const next: AgentRuntimeRef = { ...existing }
    if (engine !== null && engine !== KEEP_ENGINE) next.engine = engine
    if (credential !== null) next.credential = credential
    if (modelId !== null) next.model = modelId
    if (effort !== null) next.effort = effort
    if (complexity !== null) next.complexity = complexity
    manifest.runtime = next
  }
}

function normaliseRef(value: unknown, label: string, max: number): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') {
    throw new LocalAgentError('invalid_input', `${label} must be text.`)
  }
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (trimmed.length > max) {
    throw new LocalAgentError('invalid_input', `${label} is too long (max ${max} characters).`)
  }
  return trimmed
}
