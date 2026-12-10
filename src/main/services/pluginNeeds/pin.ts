/** A pin's chosen repositories (`marketplace_plugins[].repositories`), read defensively: the manifest is hand-editable. Pure. */
import type { PluginRepositoryNeed } from '../../../shared/pluginNeeds'
import { normalizeRepoUrl } from '../../../shared/pluginNeeds'

/** Role to url as written; only text values, nothing for a malformed field. */
export function repositoriesOfPin(pin: unknown): Map<string, string> {
  const raw = pin !== null && typeof pin === 'object' ? (pin as Record<string, unknown>).repositories : null
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return new Map()
  return new Map(Object.entries(raw).flatMap(([role, url]) => (typeof url === 'string' ? [[role, url] as const] : [])))
}

/** The repository a role works with: the manifest's, else the pin's choice (normalised); null while none is chosen. */
export function repositoryUrlOf(need: PluginRepositoryNeed, chosen: ReadonlyMap<string, string>): string | null {
  return need.url ?? normalizeRepoUrl(chosen.get(need.role))
}
