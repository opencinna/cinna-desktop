/**
 * Whether a folder agent's engine, reloading a remembered session in a new
 * process, reads its skills, commands and plugins again.
 *
 * Claude does: its plugins and skills come with the session options, which a
 * `session/load` into a fresh process applies. Codex, OpenCode and Antigravity
 * fix a session's skill list when it is created (in its instructions or system
 * prompt), so only a fresh session — the transcript replayed — carries a new
 * one. Capability discovery asks this after an install (`capabilityDiscovery/index.ts`).
 *
 * In the drivers folder because it branches on the engine, which only the
 * drivers may (`kindBranches.test.ts`).
 */
export function reloadPicksUpNewAddons(engine: string): boolean {
  return engine === 'claude'
}
