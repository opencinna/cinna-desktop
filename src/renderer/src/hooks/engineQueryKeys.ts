import type { EngineLoginId } from '../../../shared/engine'

/**
 * Query keys shared by `useEngine` and `useLocalTools`. A leaf module: it
 * imports no hook, because those two used each other's keys at module top
 * level and the cycle left `ENGINE_AUTH_KEY` reading an uninitialised binding
 * in the dev renderer (a white screen the production bundle hides).
 * `hooksImportCycles.test.ts` keeps it that way.
 */

export const ENGINE_BINARY_KEY = ['engine-binary'] as const

export const CODEX_BINARY_KEY = ['codex-binary'] as const

export const CLAUDE_BINARY_KEY = ['claude-binary'] as const

export const ANTIGRAVITY_BINARY_KEY = ['antigravity-binary'] as const

export const DEFAULT_RUNTIME_KEY = ['default-runtime'] as const

/**
 * A sibling of `LOCAL_TOOLS_KEY` (`['local-tools']`), not a child of it.
 *
 * `['local-tools', 'claude-auth']` would be matched by any
 * `invalidateQueries({ queryKey: ['local-tools'] })`. Nothing does that today,
 * but detection is `staleTime: Infinity` while this one spawns a process, so
 * the first person to add an invalidation for detection would silently start
 * re-spawning `claude` with it.
 */
export const CODEX_AUTH_KEY = ['codex-auth'] as const

/** The Antigravity login answer (`window.api.localTools.antigravityAuth`). */
export const ANTIGRAVITY_AUTH_KEY = ['antigravity-auth'] as const

export const CLAUDE_AUTH_KEY = ['claude-auth'] as const

/** Each login's own auth answer — a table, not a branch on the engine id. */
export const ENGINE_AUTH_KEY: Record<EngineLoginId, readonly string[]> = {
  claude: CLAUDE_AUTH_KEY,
  codex: CODEX_AUTH_KEY,
  antigravity: ANTIGRAVITY_AUTH_KEY
}
