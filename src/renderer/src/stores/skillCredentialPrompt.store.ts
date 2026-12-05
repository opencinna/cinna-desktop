import { create } from 'zustand'
import { heldByUnavailableAccount, type LocalAgentDto, type LocalAgentSkillCredential } from '../../../shared/localAgents'
import { PLUGIN_SETTLE_PREFIX } from '../../../shared/serviceCredentials'

/**
 * The skills (and marketplace plugins, as `plugin:<pin name>`) the composer should prompt for,
 * per agent, after Add to agent or Update: main names them once its background fill of the agent's skill slots
 * settles (`skillSlotsSettled` on `service-credentials:changed`), and the
 * composer's skill-credential row reads what each still lacks from the agent's
 * own DTO. A prompt goes on the row's ×, or once the skill is gone or its slots are all
 * filled (the composer drops it). App-session lifetime, like `finishSetup.store`; the Addons tab's
 * Skills row stays the standing hint once a prompt is dismissed.
 */
interface SkillCredentialPromptStore {
  /** Skill names to prompt for, per agent id, in the order they were raised. */
  prompts: Record<string, string[]>
  /**
   * How many times main's skill-slot fill has settled for each agent this session, bumped on every
   * `skillSlotsSettled` once the agent's DTO is re-read, whether or not anything was raised. A
   * skill-link offer that ran Add waits for it to pass the value it saw at the click.
   */
  settled: Record<string, number>
  /** Prompt for these skills of `agentId` (added to any already raised). */
  raise: (agentId: string, skills: readonly string[]) => void
  /** One settled fill: raise `skills` (those still lacking a credential) and bump the counter, in one update. */
  settle: (agentId: string, skills: readonly string[]) => void
  /** Stop prompting for these skills of `agentId` (gone from the agent, or every slot filled). */
  drop: (agentId: string, skills: readonly string[]) => void
  /** Put the agent's prompt away (the row's ×). */
  dismiss: (agentId: string) => void
}

function raised(prompts: Record<string, string[]>, agentId: string, skills: readonly string[]): Record<string, string[]> {
  if (skills.length === 0) return prompts
  return { ...prompts, [agentId]: [...new Set([...(prompts[agentId] ?? []), ...skills])] }
}

function without(prompts: Record<string, string[]>, agentId: string): Record<string, string[]> {
  const { [agentId]: _gone, ...rest } = prompts
  return rest
}

export const useSkillCredentialPromptStore = create<SkillCredentialPromptStore>((set) => ({
  prompts: {},
  settled: {},
  raise: (agentId, skills) => {
    if (skills.length === 0) return
    set((state) => ({ prompts: raised(state.prompts, agentId, skills) }))
  },
  settle: (agentId, skills) =>
    set((state) => ({
      prompts: raised(state.prompts, agentId, skills),
      settled: { ...state.settled, [agentId]: (state.settled[agentId] ?? 0) + 1 }
    })),
  drop: (agentId, skills) =>
    set((state) => {
      const current = state.prompts[agentId]
      if (!current || !skills.some((name) => current.includes(name))) return state
      const kept = current.filter((name) => !skills.includes(name))
      return { prompts: kept.length ? { ...state.prompts, [agentId]: kept } : without(state.prompts, agentId) }
    }),
  dismiss: (agentId) =>
    set((state) => (agentId in state.prompts ? { prompts: without(state.prompts, agentId) } : state))
}))

/** One prompted skill or plugin that still lacks a credential: what the composer's row names. */
export interface LackingCredentials {
  /** The prompt's key: the skill's name, or `plugin:<pin name>` ({@link pluginSettleKey}). */
  key: string
  /** What the row calls it: the skill's folder name, or the plugin's pin name. */
  name: string
  kind: 'skill' | 'plugin'
  missing: LocalAgentSkillCredential[]
}

/**
 * Of the prompt keys `names` — skill names, or `plugin:<pin name>` for a marketplace plugin — those
 * on `folder` that are delivered and still lack a credential, in the order named, each with its
 * unfilled slots: only slots the scan judged unfilled (`filled === false`; not judged is not missing).
 * A skill must be deliverable; a plugin is read from `pluginCredentials`, which lists only delivered
 * ones. What the composer's row shows, what the watcher raises, and what is kept when the row prunes.
 */
export function skillsLackingCredentials(
  folder: Pick<LocalAgentDto, 'skills' | 'pluginCredentials'>,
  names: readonly string[]
): LackingCredentials[] {
  // A slot an account that cannot supply it now holds is the composer's account row's to tell.
  const unfilled = (credentials: readonly LocalAgentSkillCredential[]): LocalAgentSkillCredential[] =>
    credentials.filter((slot) => slot.filled === false && !heldByUnavailableAccount(slot))
  return names.flatMap((key): LackingCredentials[] => {
    if (key.startsWith(PLUGIN_SETTLE_PREFIX)) {
      const name = key.slice(PLUGIN_SETTLE_PREFIX.length)
      const plugin = folder.pluginCredentials?.find((p) => p.plugin === name)
      const missing = plugin ? unfilled(plugin.credentials) : []
      return missing.length > 0 ? [{ key, name, kind: 'plugin', missing }] : []
    }
    const skill = folder.skills?.find((s) => s.name === key && s.deliverable)
    const missing = skill ? unfilled(skill.credentials) : []
    return skill && missing.length > 0 ? [{ key, name: skill.name, kind: 'skill', missing }] : []
  })
}
