/**
 * How a local ordinary job routes its run — the one rule main's executor and
 * the renderer's form/Details preview both read.
 *
 * A job runs unattended, so nobody is there to route by hand: the `human`
 * router a multi-agent chat may default to is never produced here. One agent
 * with no connectors is `direct` to that agent; anything more is coordinated,
 * conducted by the first agent in the job's order that can conduct, or by the
 * hidden Default runtime when none of them can (all remote) — the same rule
 * `chatRouting` applies to a chat.
 *
 * Pure, like `chatRouting.ts`: no React, no I/O, no Electron.
 */

/** Why a job with no agent cannot run. The message is the IPC contract. */
export const JOB_NO_AGENT_MESSAGE = 'Add an agent to run this job.'

export interface JobRoutingInput {
  /** The job's agents, in the order the user picked them. */
  agentIds: readonly string[]
  mcpIds: readonly string[]
  /** Whether an agent can conduct a chat — `canConduct` from `chatRouting.ts` on its row. */
  canConduct: (agentId: string) => boolean
}

export type JobRouting =
  /** No agent: the job cannot run (`JOB_NO_AGENT_MESSAGE`). */
  | { router: 'none' }
  /** One agent, no connectors. */
  | { router: 'direct'; rootAgentId: string }
  /** `rootAgentId` null: no attached agent can conduct, so the Default runtime does. */
  | { router: 'coordinator'; rootAgentId: string | null }

export function jobRouting(input: JobRoutingInput): JobRouting {
  const [first] = input.agentIds
  if (first === undefined) return { router: 'none' }
  if (input.agentIds.length === 1 && input.mcpIds.length === 0) return { router: 'direct', rootAgentId: first }
  return { router: 'coordinator', rootAgentId: input.agentIds.find((id) => input.canConduct(id)) ?? null }
}
