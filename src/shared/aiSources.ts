import type { EngineLoginId } from './engine'

/**
 * **The ways to give Cinna an AI source**, as the Welcome step and the
 * "Connect Cinna to AI" dialog list them: the three subscription engines, a
 * local Ollama, a Cinna server and an API key.
 *
 * What crosses IPC here is facts and outcomes only. Detection is a boolean per
 * engine (no path, no account), and a connect returns how it ended as data.
 */

/**
 * What main found on this machine, from cheap facts only: the vendor's desktop
 * app bundle, the pinned or Settings binary already on disk, or the CLI on
 * PATH. Never a login probe, nothing under `~/Library`, no Keychain — a
 * privacy dialog at first launch is what the bare-Mac check fails on.
 */
export interface AiSourceDetection {
  engines: Record<EngineLoginId, { detected: boolean }>
  /**
   * An Ollama answering with at least one model, for which no credential
   * exists yet. `host` is the one that answered (what the credential is saved
   * with) and `model` the first of its models (what the Default chat mode
   * names); both null when not detected.
   */
  ollama: { detected: boolean; host: string | null; model: string | null }
}

/** Nothing found — what a failed or late detection reads as. */
export const NO_AI_SOURCES: AiSourceDetection = {
  engines: { claude: { detected: false }, codex: { detected: false }, antigravity: { detected: false } },
  ollama: { detected: false, host: null, model: null }
}

/**
 * Where a running engine connect is: the pinned CLI downloading, its login
 * being asked, or the vendor's sign-in waiting in the browser.
 */
export type EngineConnectPhase = 'installing' | 'checking' | 'signing-in'

export interface EngineConnectRunning {
  engine: EngineLoginId
  phase: EngineConnectPhase
}

/** How one connect ended. Returned as data — a thrown error's code does not survive IPC. */
export interface EngineConnectResult {
  outcome: 'enabled' | 'cancelled' | 'failed'
  reason?: string
}

/** What the connect step says, by phase. */
export const ENGINE_CONNECT_PHASE_LABEL: Record<EngineConnectPhase, string> = {
  installing: 'Installing…',
  checking: 'Checking…',
  'signing-in': 'Sign in in your browser…'
}

/** The runtime cards, in the fixed order the list shows them. */
export const AI_SOURCE_ENGINES: readonly EngineLoginId[] = ['claude', 'codex', 'antigravity']

/** A runtime card's name and its one sub-line. */
export const AI_SOURCE_ENGINE_CARD: Record<EngineLoginId, { name: string; note: string }> = {
  claude: { name: 'Claude', note: 'Requires a paid Claude subscription.' },
  codex: { name: 'ChatGPT', note: 'Requires a paid ChatGPT subscription.' },
  antigravity: { name: 'Antigravity', note: 'Google account; free tiers are very limited.' }
}
