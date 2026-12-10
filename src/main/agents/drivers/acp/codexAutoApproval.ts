/**
 * Which of a Codex folder agent's permission asks Cinna answers itself.
 *
 * Codex on **Ask for approval** (`approvalPolicy: on-request`) runs commands in
 * its workspace sandbox and raises a `session/request_permission` when the
 * model escalates one out of it. Cinna's Codex grants are exact (the whole ask),
 * so the agent's own script run with new arguments or a new output file would
 * ask every time. This module settles the narrow part of those asks that the
 * neutral own-command rule (`services/localAgents/ownCommandPolicy.ts`) accepts,
 * silently and allow-once, like Antigravity's (`antigravityAutoApproval.ts`).
 *
 * Only an `execute` ask, and only when **all** of these hold. codex-acp leaves
 * `kind` out of the ask about a command that already started (a retry), so a
 * kind-less ask counts as `execute` only when the call's own opening
 * `tool_call` was `execute` (`openingKind`); what is judged is still the ask's
 * command and cwd, never the earlier call's.
 * - `rawInput.command` is a string with no `'` (the adapter strips Codex's
 *   `<shell> -lc '…'` wrapper, `CommandReporter.permission` in codex-acp, but
 *   not the `'\''` / `'"'"'` escapes inside it, so a line holding a quote may
 *   not read as what runs) and the rule accepts it;
 * - `rawInput.cwd` real-paths inside the folder (the rule checks it);
 * - `rawInput` has no `additionalPermissions` and no `url` key;
 * - the ask is not a network ask: no `url`, no content (the adapter only adds
 *   content for a network host or extra permissions), and a title that does
 *   not name network access.
 *
 * Edits are never settled here: Codex's sandbox writes inside the folder
 * without asking. Pure apart from the filesystem, which is injectable for
 * tests. **Fails closed**: anything else falls through to the grants and then
 * to the user.
 */

import { isAbsolute } from 'node:path'
import {
  nodeOwnCommandFs,
  ownCommandAllowed,
  type OwnCommandFs,
  type OwnCommandPolicy
} from '../../../services/localAgents/ownCommandPolicy'

/** The part of the ask the rule reads. */
export interface CodexAskedCall {
  kind?: string | null
  title?: string | null
  rawInput?: unknown
  content?: readonly unknown[] | null
}

/** The keys of a command ask's rawInput that carry more than "run this command". */
const WIDER_KEYS = ['additionalPermissions', 'url'] as const

/**
 * Whether Cinna answers this Codex ask `allow` without asking: an escalated
 * command that is the agent's own script, or one of the rule's read-only
 * basics, run in its folder, asking for nothing more.
 */
export function codexAutoApproves(
  policy: OwnCommandPolicy,
  call: CodexAskedCall,
  openingKind: string | null = null,
  fs: OwnCommandFs = nodeOwnCommandFs
): boolean {
  try {
    if ((call.kind ?? openingKind) !== 'execute') return false
    if (Array.isArray(call.content) && call.content.length > 0) return false
    if (typeof call.title === 'string' && /network access/i.test(call.title)) return false
    const input = call.rawInput
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false
    const raw = input as Record<string, unknown>
    if (WIDER_KEYS.some((key) => key in raw)) return false
    const { command, cwd } = raw
    if (typeof command !== 'string' || typeof cwd !== 'string' || !isAbsolute(cwd)) return false
    if (command.includes("'")) return false
    return ownCommandAllowed(policy, cwd, command, fs)
  } catch {
    return false
  }
}
