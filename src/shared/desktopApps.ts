import { isEngineLoginId, type AgentEngine, type EngineLoginId } from './engine'

/**
 * A vendor desktop app found on this Mac — Claude Desktop, ChatGPT — whose
 * subscription the matching CLI engine can use. Only the id, the name shown
 * and the engine cross IPC; the bundle path stays in main.
 */
export type DesktopAppId = 'claude-desktop' | 'chatgpt'

export interface DetectedDesktopApp {
  id: DesktopAppId
  label: string
  engine: EngineLoginId
}

/** One CLI engine as the notice judges it: its login probe, and whether its binary is here. */
export interface CliRuntimeSetup {
  auth: 'logged_in' | 'logged_out' | 'unknown'
  /** A binary is on this machine: the one the turns run (`ready`), or the user's own on PATH. */
  installed: boolean
}

/** What {@link hasWorkingRuntime} decides from. */
export interface RuntimeSetup {
  defaultEngine: AgentEngine
  /** Some AI credential is enabled and usable — what OpenCode runs on. */
  hasActiveCredential: boolean
  cli: Record<EngineLoginId, CliRuntimeSetup>
}

/**
 * Whether this machine already has something chats and agents can run on —
 * in which case the new-chat screen's "no connection to AI" notice says
 * nothing.
 *
 * The notice is for a machine with **no** working runtime. It is not a nudge
 * to move a working setup onto a subscription: which engine or key a user's
 * chats spend is their choice. So any one of these is enough:
 *
 * - the Default runtime is OpenCode and a credential it can run on exists;
 * - `claude`, `codex` or Antigravity is signed in — Default runtime or not;
 * - one of them is installed and its probe could not tell. Uncertain is not a
 *   reason to nag. A probe with **no binary** also answers `unknown` (there is
 *   nothing to ask), and that one is not working — it is the machine the
 *   notice exists for.
 *
 * All three login engines count alike; a caller must feed every one of them.
 */
export function hasWorkingRuntime(setup: RuntimeSetup): boolean {
  if (settledByCredential(setup.defaultEngine, setup.hasActiveCredential)) return true
  return (Object.values(setup.cli) as CliRuntimeSetup[]).some(
    (cli) => cli.auth === 'logged_in' || (cli.auth === 'unknown' && cli.installed)
  )
}

/**
 * The Default runtime runs on an AI credential (not on a CLI login) and one is
 * enabled — working, without asking any CLI. The login engines are exactly the
 * ones that do not run on a credential.
 */
export function settledByCredential(defaultEngine: AgentEngine, hasActiveCredential: boolean): boolean {
  return hasActiveCredential && !isEngineLoginId(defaultEngine)
}
