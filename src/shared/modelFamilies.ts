/**
 * Work Complexity: choosing a model by the *kind of work* rather than by id.
 *
 * A provider catalogue is a list nobody outside this industry can read. Anthropic's
 * `models.list()` returns its whole line-up including access-gated tiers, OpenAI's
 * returns every `gpt-*` and `o*` id it has ever shipped, and Gemini's returns
 * everything that supports `generateContent` — dozens of entries, growing on their
 * own schedule, named `claude-haiku-4-5-20251001`. Asking a user to pick one is
 * asking them to have an opinion they have no way to form.
 *
 * So a local agent's manifest can say **`simple` | `medium` | `complex`** instead,
 * and this module turns that into an id against whatever the chosen credential
 * actually lists today. Two properties make that worth the indirection:
 *
 * - **It is portable.** `cinna-agent.json` is committed to the user's repository,
 *   read by their coding assistant and uploaded to a Cinna instance on publish. A
 *   model id means something only to the catalogue that lists it; `medium` means
 *   the same thing on the next machine, on a different credential and on a Cinna
 *   instance that has never heard of this one.
 * - **It survives releases.** The mapping is *patterns over families*, not a table
 *   of ids. `claude-sonnet-6` classifies as medium the day it ships, with no app
 *   update — which is the same machinery that answers "this agent names
 *   `gpt-5.4-mini` and the catalogue no longer lists it": see
 *   {@link sameFamilyFallback}.
 *
 * Nothing here reaches the network or the filesystem. It classifies ids and ranks
 * them; the live catalogue is always passed in, because the whole point is to
 * choose from what a particular credential can actually serve.
 */

import { isChatCapableModelId, isDefaultEligibleModelId } from './modelDefaults'

/** How hard the work is, as the user is asked to describe it. */
export type WorkComplexity = 'simple' | 'medium' | 'complex'

/** In the order they are offered — cheapest and fastest first. */
export const WORK_COMPLEXITIES: readonly WorkComplexity[] = ['simple', 'medium', 'complex']

/** Select labels. The parenthesised model name is appended by the caller. */
export const WORK_COMPLEXITY_LABELS: Record<WorkComplexity, string> = {
  simple: 'Simple',
  medium: 'Medium',
  complex: 'Complex'
}

/**
 * What each tier costs the user, as one short clause.
 *
 * Short because of where it has to fit: the panel shows it inline beside the
 * resolved model, in a line that truncates at the 800px minimum window. A longer
 * sentence would be a hint nobody finishes reading, which is what the previous
 * one was — it lived only in a `<option title>`, and macOS does not render those.
 *
 * Lives here rather than in the panel so the manifest's own documentation and
 * the picker cannot drift apart.
 */
export const WORK_COMPLEXITY_HINTS: Record<WorkComplexity, string> = {
  simple: 'fastest and cheapest',
  medium: 'the balanced default',
  complex: 'slowest and most expensive'
}

export function isWorkComplexity(value: unknown): value is WorkComplexity {
  return value === 'simple' || value === 'medium' || value === 'complex'
}

/** As much of a catalogue entry as classification needs. */
export interface CatalogueModel {
  id: string
}

/** One model id, understood. */
export interface ClassifiedModel {
  id: string
  tier: WorkComplexity
  /** The line the model belongs to: `haiku`, `mini`, `flash`. Fallback keys off this. */
  family: string
  /**
   * A **comparable rank**, not a display version: `major + minor/1000`, so
   * `claude-sonnet-4-5` (4.005) sorts above `claude-opus-4-1` (4.001) and a
   * two-digit minor (`4-10` → 4.010) still sorts above a one-digit one. Null when
   * the id names no version at all.
   */
  version: number | null
  /** The id ends in a pinned date (`-20251001`, `-2025-08-07`). */
  snapshot: boolean
  /** The id names a preview / experimental / beta build. */
  preview: boolean
  /**
   * The line-up a family belongs to within its tier. Lower is preferred, and it
   * outranks version: OpenAI's named tiers (`*-luna`, `*-terra`, `*-sol`, rank 0)
   * are the ones to run whenever the catalogue lists them, however new a legacy
   * `mini` / `gpt-*` / `o*` id (rank 1) is. Every other family is rank 1, so for
   * them the order is unchanged: version, then {@link preference}.
   */
  rank: number
  /** Tiebreak within a tier at equal version. Lower is preferred. */
  preference: number
}

interface FamilyRule {
  family: string
  tier: WorkComplexity
  /** Provider types this rule applies to. A gateway is matched against them all. */
  types: readonly string[]
  match: RegExp
  preference: number
  /** See {@link ClassifiedModel.rank}. Defaults to 1. */
  rank?: number
  /**
   * Matches anything, and therefore applies **only** to the types that declare
   * it. The "match a gateway against every rule" fallback exists because an id
   * is the only evidence there is about a proxied model — and a rule that
   * matches everything is not evidence. Without this exemption, adding Ollama's
   * catch-all would have silently given every unrecognised gateway model a tier
   * it never had.
   */
  catchAll?: boolean
}

/**
 * Provider types whose catalogue is one known namespace. Anything else — an
 * `openai_compatible` gateway, or a type added after this file — is matched
 * against every rule *except* the catch-alls ({@link FamilyRule.catchAll}),
 * because a gateway proxies other people's families and the id is the only
 * evidence there is — which a rule matching everything does not supply.
 *
 * `ollama` is in here despite being a proxy of sorts, because its catalogue is
 * the opposite case: every id in it is a local tag, and reading a cloud family
 * name out of one (`mistral-small3.2:24b` as a Mistral product tier rather than
 * a 24B) would be exactly wrong.
 */
const KNOWN_TYPES = new Set(['anthropic', 'openai', 'gemini', 'ollama'])

/**
 * Boundary-anchored so a family name cannot be found inside an unrelated word.
 * The one that actually bites: `gemini` contains `mini`, so a bare `/mini/` would
 * file every Gemini model under Simple.
 */
function token(word: string): RegExp {
  return new RegExp(`(?:^|[-_/])${word}(?:[-_./]|$)`, 'i')
}

/**
 * Parameter count, which is what a *local* model's tier is actually made of.
 *
 * The cloud rules above classify by product name because a vendor's line-up is a
 * product decision: Haiku is the cheap one because Anthropic says so. Ollama has
 * no line-up. It has whatever the user pulled, from every vendor at once, tagged
 * `name:size` — and the only thing that reliably predicts how a local model will
 * behave on the user's machine is how big it is. `qwen2.5-coder:1.5b` and
 * `qwen2.5-coder:32b` are the same product and belong in different tiers, which
 * no name-based rule could express.
 *
 * The boundaries: under 5B runs on a laptop at conversational speed; 5–19B is
 * the range that needs a decent GPU and is where most defaults sit; 20B and up
 * is a workstation model that will be slow or swap on anything less. They are
 * about *time*, not money — which is the same axis Work Complexity means by
 * "fastest" and "slowest", just paid for in seconds rather than tokens.
 *
 * The lookbehind is the whole trick, and it was a bug before it was a rule: the
 * size has to start a number, not continue one. Without it `deepseek-r1:1.5b`
 * matched the Medium rule on its `.5b` tail and a 1.5B model was classified as a
 * mid-size one — the decimal point read as a separator. `(?<![\d.])` says the
 * digits may not follow a digit or a dot, which leaves `:`, `-` and the `x` of an
 * MoE tag (`mixtral:8x7b`) as the things a size can begin after.
 *
 * A size in **millions** (`smollm2:135m`) is Simple whatever the figure: the
 * largest of them is an order of magnitude below the smallest `b`.
 */
const PARAMS_SMALL = /(?<![\d.])(?:(?:0\.\d+|[1-4](?:\.\d+)?)b|\d+(?:\.\d+)?m)(?:[-_.:]|$)/i
const PARAMS_MID = /(?<![\d.])(?:[5-9](?:\.\d+)?|1\d(?:\.\d+)?)b(?:[-_.:]|$)/i
const PARAMS_LARGE = /(?<![\d.])(?:[2-9]\d(?:\.\d+)?|\d{3,})b(?:[-_.:]|$)/i

/**
 * The mapping, in **match order** — first hit wins.
 *
 * The three size rules and the unsized catch-all sit **last** for the sake of
 * the one type that is matched against every rule: an `openai_compatible`
 * gateway proxying `claude-3-5-sonnet` should read as a Sonnet, not fall to a
 * size rule — while the same gateway proxying `llama-3.1-8b-instruct` still gets
 * sized, because nothing above it matches. For an `ollama` credential the list
 * is filtered to its own four rules first, so the order among them is all that
 * applies, and they are mutually exclusive but for the catch-all.
 *
 * **The catch-all resolves to Medium, not to nothing.** An unsized tag
 * (`deepseek-r1:latest`, `llama3:latest`) is the common case for a user who
 * pulled the default, and Ollama's default tag is almost always the 7–8B build.
 * Classifying it as null instead would be worse than a guess: a Work Complexity
 * tier resolves against the credential's catalogue, so a machine holding only
 * `:latest` tags would have every tier resolve empty and every agent on it left
 * with no model at all. `preference` is separate on
 * purpose: `nano` has to be tested before `mini` (so `-mini-nano` could not be
 * read as a mini) while `mini` is the one you would rather run at equal version.
 *
 * The access-gated Anthropic tiers are classified but never auto-chosen —
 * {@link bestInTier} drops them via `isDefaultEligibleModelId`, because they are
 * listed to accounts that cannot call them. They stay reachable by picking the
 * model by hand. OpenAI's `pro` builds get the same treatment for a different
 * reason (cost, not access): Complex, family `pro`, so a hand pin and
 * {@link sameFamilyFallback} still work, but never chosen for the user. Gemini's
 * `pro` is its ordinary top tier and is chosen as before — the exclusion lives in
 * `isDefaultEligibleModelId`, keyed on an OpenAI base, not on this rule.
 *
 * OpenAI's named tiers — `*-luna` Simple, `*-terra` Medium, `*-sol` Complex — sit
 * above `nano` / `mini` / `gpt` so `gpt-5.6-luna` is not read as a plain `gpt-*`,
 * and carry rank 0 so they beat the legacy members of their tier at any version.
 * Within a tier the order is therefore: Simple luna > mini > nano, Medium terra >
 * other `gpt-*`, Complex sol > o-series (`pro` never auto-chosen). Between mini
 * and nano, version still comes first, as it always has.
 *
 * Gemini 4 drops the Flash / Pro names (Google's model and pricing pages, 2026-12):
 * Hydrogen is the everyday model at Flash's price (Medium), Carbon the most capable
 * (Complex), Neon a faster, cheaper Complex. Argon is deprecated and Google routes it
 * to Carbon, so it is in Carbon's family and chosen last. They win over 3.x by
 * version. Simple stays on Flash-Lite: no Gemini 4 model is near its price.
 */
const RULES: readonly FamilyRule[] = [
  { family: 'haiku', tier: 'simple', types: ['anthropic'], match: /haiku/i, preference: 0 },
  { family: 'sonnet', tier: 'medium', types: ['anthropic'], match: /sonnet/i, preference: 0 },
  { family: 'opus', tier: 'complex', types: ['anthropic'], match: /opus/i, preference: 0 },
  { family: 'fable', tier: 'complex', types: ['anthropic'], match: /fable/i, preference: 1 },
  { family: 'mythos', tier: 'complex', types: ['anthropic'], match: /mythos/i, preference: 2 },
  { family: 'hydrogen', tier: 'medium', types: ['gemini'], match: /gemini-[\d.]+-hydrogen/i, preference: 0 },
  { family: 'carbon', tier: 'complex', types: ['gemini'], match: /gemini-[\d.]+-carbon/i, preference: 0 },
  { family: 'neon', tier: 'complex', types: ['gemini'], match: /gemini-[\d.]+-neon/i, preference: 1 },
  { family: 'carbon', tier: 'complex', types: ['gemini'], match: /gemini-[\d.]+-argon/i, preference: 2 },
  { family: 'flash-lite', tier: 'simple', types: ['gemini'], match: /flash-lite/i, preference: 0 },
  { family: 'flash', tier: 'medium', types: ['gemini'], match: /flash/i, preference: 0 },
  { family: 'ultra', tier: 'complex', types: ['gemini'], match: token('ultra'), preference: 1 },
  { family: 'luna', tier: 'simple', types: ['openai'], match: token('luna'), preference: 0, rank: 0 },
  { family: 'terra', tier: 'medium', types: ['openai'], match: token('terra'), preference: 0, rank: 0 },
  { family: 'sol', tier: 'complex', types: ['openai'], match: token('sol'), preference: 0, rank: 0 },
  { family: 'nano', tier: 'simple', types: ['openai'], match: token('nano'), preference: 1 },
  { family: 'mini', tier: 'simple', types: ['openai'], match: token('mini'), preference: 0 },
  { family: 'pro', tier: 'complex', types: ['openai', 'gemini'], match: token('pro'), preference: 0 },
  { family: 'o-series', tier: 'complex', types: ['openai'], match: /(?:^|[-_/])o\d+(?:[-_./]|$)/i, preference: 1 },
  { family: 'gpt', tier: 'medium', types: ['openai'], match: /(?:^|[-_/])(?:gpt|chatgpt)-/i, preference: 0 },
  // Local models, sized rather than named. See the note below on why parameter
  // count is the classification here, and why these rules come last.
  { family: 'local-large', tier: 'complex', types: ['ollama'], match: PARAMS_LARGE, preference: 0 },
  { family: 'local-mid', tier: 'medium', types: ['ollama'], match: PARAMS_MID, preference: 0 },
  { family: 'local-small', tier: 'simple', types: ['ollama'], match: PARAMS_SMALL, preference: 0 },
  { family: 'local', tier: 'medium', types: ['ollama'], match: /./, preference: 1, catchAll: true }
]

/** A pinned build date at the end of an id: `-20251001` or `-2025-08-07`. */
const SNAPSHOT = /[-_](?:\d{8}|\d{4}-\d{2}-\d{2})$/

/**
 * A build that may move or vanish under us. `latest` is deliberately absent: it is
 * an alias, which is the thing this module *prefers*, not a warning.
 */
const PREVIEW = /(?:^|[-_/])(?:preview|experimental|exp|nightly|beta|rc\d*)(?:[-_./]|$)/i

/**
 * The comparable rank described on {@link ClassifiedModel.version}.
 *
 * Every catalogue spells a version differently and all of them have to sort
 * against each other: Anthropic separates major from minor with a hyphen
 * (`claude-sonnet-4-5`), OpenAI uses a dot (`gpt-4.1`) or glues a letter on
 * (`gpt-4o`) or drops the prefix entirely (`o3`), Gemini uses a dot
 * (`gemini-2.5-flash`). The pinned date is stripped first so a snapshot ranks
 * level with the alias it snapshots, rather than reading `20251001` as a version.
 */
function versionOf(id: string): number | null {
  const tokens = id.replace(SNAPSHOT, '').split(/[-_/]/)
  for (let i = 0; i < tokens.length; i++) {
    const part = tokens[i]
    const dotted = /^(\d+)\.(\d+)$/.exec(part)
    if (dotted) return Number(dotted[1]) + Number(dotted[2]) / 1000
    const bare = /^(\d+)$/.exec(part)
    if (bare) {
      // `claude-sonnet-4-5`: the minor is the next token when it is a bare
      // number, and absent when it is a word (`gpt-4-turbo`).
      const next = tokens[i + 1]
      const minor = next !== undefined && /^\d+$/.test(next) ? Number(next) : 0
      return Number(bare[1]) + minor / 1000
    }
    const suffixed = /^(\d+)o$/i.exec(part)
    if (suffixed) return Number(suffixed[1])
    const oSeries = /^o(\d+)$/i.exec(part)
    if (oSeries) return Number(oSeries[1])
  }
  return null
}

/** What tier and family a model id belongs to, or null when nothing recognises it. */
export function classifyModel(modelId: string, providerType: string): ClassifiedModel | null {
  const id = modelId.trim()
  if (id === '') return null
  const type = providerType.trim().toLowerCase()
  const rules = KNOWN_TYPES.has(type)
    ? RULES.filter((rule) => rule.types.includes(type))
    : RULES.filter((rule) => !rule.catchAll)
  const rule = rules.find((candidate) => candidate.match.test(id))
  if (!rule) return null
  return {
    id: modelId,
    tier: rule.tier,
    family: rule.family,
    version: versionOf(id),
    snapshot: SNAPSHOT.test(id),
    preview: PREVIEW.test(id),
    rank: rule.rank ?? 1,
    preference: rule.preference
  }
}

/**
 * Best-first order within a tier or a family.
 *
 * **Preview beats version**, deliberately and in that order: a stable
 * `gemini-2.0-flash` is a better thing to run an agent on unattended than a
 * `gemini-2.5-flash-preview-04-17` that may be withdrawn, and a tier whose whole
 * membership is preview still resolves to its best preview. After that: newest,
 * then the family we would rather run at equal version, then a stable alias over
 * a pinned snapshot of it, then the id — so the answer is deterministic and a
 * test can assert it. Rank sits between preview and version — see
 * {@link ClassifiedModel.rank}.
 */
function compareClassified(a: ClassifiedModel, b: ClassifiedModel): number {
  return (
    Number(a.preview) - Number(b.preview) ||
    a.rank - b.rank ||
    (b.version ?? -1) - (a.version ?? -1) ||
    a.preference - b.preference ||
    Number(a.snapshot) - Number(b.snapshot) ||
    a.id.localeCompare(b.id)
  )
}

/** Classify a catalogue, dropping what nothing recognises. */
function classifyAll(
  models: readonly CatalogueModel[],
  providerType: string
): ClassifiedModel[] {
  const out: ClassifiedModel[] = []
  for (const model of models) {
    const classified = classifyModel(model.id, providerType)
    if (classified) out.push(classified)
  }
  return out
}

/**
 * The model a tier resolves to on one credential's live catalogue, or null when it
 * lists nothing in that tier.
 *
 * Two exclusions, both from `modelDefaults`: a non-chat model (an embedding, a
 * TTS voice) is never a runtime, and an access-gated tier is listed to accounts
 * that cannot call it — auto-selecting one produces a 404 on the agent's first
 * turn rather than an error the user can act on. The second also refuses OpenAI's
 * `pro` builds, on cost: Complex with only `o3-pro` listed resolves to null. Neither is hidden from the
 * by-hand model picker; they are only excluded from being *chosen for* the user.
 */
export function bestInTier(
  tier: WorkComplexity,
  models: readonly CatalogueModel[],
  providerType: string
): string | null {
  const eligible = models.filter(
    (model) => isChatCapableModelId(model.id) && isDefaultEligibleModelId(model.id)
  )
  const candidates = classifyAll(eligible, providerType).filter(
    (model) => model.tier === tier
  )
  if (candidates.length === 0) return null
  candidates.sort(compareClassified)
  return candidates[0].id
}

/**
 * The nearest surviving sibling of a model the catalogue no longer lists.
 *
 * The case this exists for: an agent pinned to `gpt-5.4-mini`, opened after that
 * id was retired. Refusing to run is wrong — the user asked for a small OpenAI
 * model and one is right there — and so is silently jumping to a different tier.
 * Same family, nearest version, **preferring the version above**: a retired id is
 * retired because something replaced it, and the replacement is the one above.
 *
 * `isDefaultEligibleModelId` is deliberately *not* applied here, unlike
 * {@link bestInTier}. Gating is about what may be chosen on the user's behalf; a
 * user who pinned a model in that family already chose it, and the honest
 * substitute for one gated model is the next one in its own line.
 *
 * The manifest is never rewritten from this. It is a resolution, reported where
 * the user can see it, so the file keeps saying what they wrote.
 */
export function sameFamilyFallback(
  modelId: string,
  models: readonly CatalogueModel[],
  providerType: string
): string | null {
  const target = classifyModel(modelId, providerType)
  if (!target) return null

  const candidates = classifyAll(
    models.filter((model) => model.id !== modelId && isChatCapableModelId(model.id)),
    providerType
  ).filter((model) => model.family === target.family)
  if (candidates.length === 0) return null

  const wanted = target.version
  if (wanted === null) {
    candidates.sort(compareClassified)
    return candidates[0].id
  }

  // `>=` on purpose: the same version by a different spelling — the dated
  // snapshot of an alias that was withdrawn — is the closest thing there is.
  const above = candidates.filter((model) => model.version !== null && model.version >= wanted)
  const below = candidates.filter((model) => model.version !== null && model.version < wanted)
  const pool = above.length > 0 ? above : below.length > 0 ? below : candidates

  pool.sort((a, b) => {
    const da = a.version === null ? Number.POSITIVE_INFINITY : Math.abs(a.version - wanted)
    const db = b.version === null ? Number.POSITIVE_INFINITY : Math.abs(b.version - wanted)
    return da - db || compareClassified(a, b)
  })
  return pool[0].id
}
