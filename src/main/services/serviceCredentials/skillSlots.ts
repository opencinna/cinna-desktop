/**
 * Credential slots a kit agent's skills and delivered marketplace plugins
 * declare (catalog U11; a plugin's `.cinna-plugin/plugin.json` and its skills,
 * `LocalAgentDto.pluginCredentials`), apart from the agent's own manifest slots.
 *
 * A skill names its credential by **slot**, which is a Service URI, and finds
 * it at run time with Core's `credentials.require_slot(slot)` (the
 * `core.cinna_api` shim under `resources/skill-runtime`). So the match is
 * strict: an attached record fills a skill slot only when its `type` is the
 * slot's type **and** its Service URI is the slot, exactly — no name
 * fallback, unlike an agent slot without `service_uri`.
 *
 * One exception, for a skill written in the agent's own folder: a slot the agent
 * declares too ({@link ownSlotFor}) is that agent slot, so `credentials/.env` or a
 * record attached for it fills the skill's as well. Such a skill reads it through the
 * agent's `scripts/cinna_credentials.py`, or through the shim, which falls back to the
 * agent's slot for a script under `<agent>/skills/`. Change the two together.
 *
 * Skill slots never block the agent or a turn, as in Core: a missing one is a
 * warning, and the script fails at call time with a sentence naming the slot.
 *
 * Pure: skill rows and attachment metadata in, states out. No values.
 */
import { envSlotFilled } from '../localAgents/agentFolderText'
import { ACCOUNT_UNAVAILABLE, type LocalAgentCredentialState, type LocalAgentPluginCredentials, type LocalAgentSkill, type LocalAgentSkillCredential } from '../../../shared/localAgents'
import type { ApiTokenSlotDeclaration, ServiceCredentialDto } from '../../../shared/serviceCredentials'
import { mergeApiTokenDeclarations } from '../../../shared/apiTokenAuth'
import type { SlotSpec } from './slotMatch'

/** One `(slot, type)` the agent's deliverable skills declare. */
export interface SkillSlot {
  slot: string
  type: string
  /** The declaring skills, in row order. */
  skills: string[]
  /** The declaring plugins (pin names), in pin order. */
  plugins: string[]
  /** A marketplace plugin or a marketplace skill is among the declaring ones. */
  marketplace: boolean
  /** Only skills written in the agent's folder declare it, so the agent's own slot may stand for it ({@link ownSlotFor}). */
  authoredOnly: boolean
  description: string | null
  /** The pinned catalog revisions among the declaring skills, for `provision-local`. */
  catalog: { packageUuid: string; revisionNumber: number }[]
  /** An `api_token` slot's `auth` / declared fields (a plugin manifest's, C5), merged as core merges them; absent when none declares them. */
  apiToken?: ApiTokenSlotDeclaration
}

/** Attachment metadata as `serviceCredentialService.metadataForPath` answers it. */
export type AttachedMetadata = Pick<ServiceCredentialDto, 'id' | 'type' | 'serviceUri'> & { state: string }

/**
 * Every slot the agent's **deliverable** skills declare, own and catalog, then its delivered
 * plugins' (`pluginCredentials`), one entry per `(slot, type)` in first-seen order. A skill that is
 * not given to any engine needs no credential.
 */
export function collectSkillSlots(skills: readonly LocalAgentSkill[] | undefined, pluginCredentials?: readonly LocalAgentPluginCredentials[]): SkillSlot[] {
  const out = new Map<string, SkillSlot>()
  const entryOf = (declared: LocalAgentSkillCredential): SkillSlot => {
    const key = `${declared.type}\n${declared.slot}`
    let entry = out.get(key)
    if (!entry) {
      entry = { slot: declared.slot, type: declared.type, skills: [], plugins: [], marketplace: false, authoredOnly: true, description: declared.description, catalog: [] }
      out.set(key, entry)
    }
    if (entry.description === null) entry.description = declared.description
    const apiToken = mergeApiTokenDeclarations(entry.apiToken, declared.apiToken)
    if (apiToken) entry.apiToken = apiToken
    return entry
  }
  for (const skill of skills ?? []) {
    if (!skill.deliverable) continue
    for (const declared of skill.credentials) {
      const entry = entryOf(declared)
      if (!entry.skills.includes(skill.name)) entry.skills.push(skill.name)
      if (skill.source !== 'authored') entry.authoredOnly = false
      if (skill.source === 'marketplace' || skill.source === 'plugin') entry.marketplace = true
      if (skill.source === 'catalog' && skill.packageUuid && typeof skill.revisionNumber === 'number'
        && !entry.catalog.some((c) => c.packageUuid === skill.packageUuid && c.revisionNumber === skill.revisionNumber)) {
        entry.catalog.push({ packageUuid: skill.packageUuid, revisionNumber: skill.revisionNumber })
      }
    }
  }
  for (const plugin of pluginCredentials ?? []) {
    for (const declared of plugin.credentials) {
      const entry = entryOf(declared)
      if (!entry.plugins.includes(plugin.plugin)) entry.plugins.push(plugin.plugin)
      entry.authoredOnly = false
      entry.marketplace = true
    }
  }
  return [...out.values()]
}

/** The skill slot as `slotMatch` takes it: its Service URI is the slot, so only the strict tier applies. */
export function skillSlotSpec(slot: Pick<LocalAgentSkillCredential, 'slot' | 'type'>): SlotSpec {
  return { name: slot.slot, type: slot.type, serviceUri: slot.slot }
}

/** Whether an attached record fills the slot's `(type, service_uri)` exactly. */
export function strictlyMatches(slot: Pick<LocalAgentSkillCredential, 'slot' | 'type'>, record: Pick<ServiceCredentialDto, 'type' | 'serviceUri'>): boolean {
  return record.type === slot.type && record.serviceUri === slot.slot
}

/**
 * How the attachments judge one skill slot: the strictly matching attachment
 * (a ready one first), whether it fills the slot, and an attachment with the
 * slot's Service URI but another type — which `by_slot` would find and which
 * does not fit.
 */
export function judgeSkillSlot<T extends AttachedMetadata>(
  slot: Pick<LocalAgentSkillCredential, 'slot' | 'type'>,
  attached: readonly T[]
): { attachment: T | null; filled: boolean; typeMismatch: T | null } {
  const matching = attached.filter((record) => strictlyMatches(slot, record))
  // A record of an account that cannot supply it now (`account_unavailable`, scan only) is judged
  // last: it never fills the slot, and it names the slot as held rather than missing.
  const attachment = matching.find((record) => record.state === 'ready')
    ?? matching.find((record) => record.state !== ACCOUNT_UNAVAILABLE) ?? matching[0] ?? null
  const typeMismatch = matching.length === 0 ? attached.find((record) => record.serviceUri === slot.slot && record.state !== ACCOUNT_UNAVAILABLE) ?? null : null
  return { attachment, filled: attachment?.state === 'ready', typeMismatch }
}

/**
 * Whether the user already chose something for this slot: any attachment
 * with its Service URI, ready or not, of its type or not. Auto-attach then
 * leaves the slot alone — it never adds a second record beside the user's
 * choice, and never replaces it.
 */
export function slotClaimed(slot: Pick<LocalAgentSkillCredential, 'slot'>, attached: readonly Pick<ServiceCredentialDto, 'serviceUri'>[]): boolean {
  return attached.some((record) => record.serviceUri === slot.slot)
}

/** The types whose values `credentials/.env` can hold whole; the shim's `_ENV_TYPES` is the same list. */
const ENV_TYPES: ReadonlySet<string> = new Set(['api_token', 'email_imap', 'email_smtp', 'odoo', 'ssh_key'])

/**
 * The agent's own slot that is the same credential as an authored skill's: the same type, and its
 * Service URI is the skill's slot, or its name is when it declares no Service URI. Null for a type
 * `.env` cannot hold (OAuth, key files, issued keys): those keep the strict match.
 */
export function ownSlotFor<T extends Pick<LocalAgentCredentialState, 'name' | 'type' | 'serviceUri'>>(
  slot: Pick<LocalAgentSkillCredential, 'slot' | 'type'>,
  own: readonly T[]
): T | null {
  if (!ENV_TYPES.has(slot.type)) return null
  return own.find((s) => s.type === slot.type && (s.serviceUri ? s.serviceUri === slot.slot : s.name === slot.slot)) ?? null
}

/** Whether an agent slot holds its values: its attachment is ready, or with none `.env` fills it. Optional does not count as filled. */
export function ownSlotFilled(slot: Pick<LocalAgentCredentialState, 'attachment' | 'expectedKeys' | 'presentKeys'>): boolean {
  if (slot.attachment) return slot.attachment.state === 'ready'
  return envSlotFilled(slot)
}

/**
 * The skill rows with each declared slot judged against the attachments (the scan's `filled`), an
 * authored skill's also against the agent's `own` slots ({@link ownSlotFor}).
 */
export function judgeSkillRows(skills: LocalAgentSkill[], attached: readonly AttachedMetadata[], own: readonly LocalAgentCredentialState[] = []): LocalAgentSkill[] {
  for (const skill of skills) {
    skill.credentials = skill.credentials.map((declared) => {
      const { attachment, filled } = judgeSkillSlot(declared, attached)
      const strict = attachment ? { credentialId: attachment.id, state: attachment.state } : null
      const ownSlot = !filled && skill.source === 'authored' ? ownSlotFor(declared, own) : null
      if (!ownSlot) return { ...declared, filled, attachment: strict }
      const held = ownSlot.attachment ? { credentialId: ownSlot.attachment.credentialId, state: ownSlot.attachment.state } : null
      return ownSlotFilled(ownSlot) ? { ...declared, filled: true, attachment: held } : { ...declared, filled, attachment: strict ?? held }
    })
  }
  return skills
}

/** Each delivered plugin's declared slots judged against the attachments, as {@link judgeSkillRows} does a skill's. */
export function judgePluginCredentials(plugins: LocalAgentPluginCredentials[], attached: readonly AttachedMetadata[]): LocalAgentPluginCredentials[] {
  for (const plugin of plugins) {
    plugin.credentials = plugin.credentials.map((declared) => {
      const { attachment, filled } = judgeSkillSlot(declared, attached)
      return { ...declared, filled, attachment: attachment ? { credentialId: attachment.id, state: attachment.state } : null }
    })
  }
  return plugins
}
