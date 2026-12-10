import type { SessionNotification } from '@agentclientprotocol/sdk'
import type { LiveActivity } from '../../../../shared/liveSessions'
import { laneOf } from './acpMessages'

const KINDS: Readonly<Record<string, LiveActivity>> = {
  execute: 'bash',
  read: 'read',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  search: 'search',
  fetch: 'web'
}

/** What engines call the tool that starts a subagent. */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['agent', 'task', 'spawn_agent'])

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** What a tool call's frame says the session is doing; undefined when it says nothing of it. */
function activityOf(update: Record<string, unknown>): LiveActivity | undefined {
  // A subagent's own call: the session, seen from outside, runs an agent.
  if (laneOf(update)) return 'agent'
  const meta = update._meta as { claudeCode?: { toolName?: unknown } } | null | undefined
  const name = (text(meta?.claudeCode?.toolName) ?? text(update.name) ?? text(update.title))?.toLowerCase()
  // The Claude adapter shows a compaction as a tool call of this name to a
  // client that does not declare `session.compaction` (this one does not).
  if (text(meta?.claudeCode?.toolName) === 'compact') return 'compact'
  if (name && SUBAGENT_TOOLS.has(name)) return 'agent'
  const kind = text(update.kind)
  return kind ? KINDS[kind] ?? 'work' : undefined
}

/**
 * Names what each tool call of a turn is (a command, an edit, a search…) from
 * its ACP `kind`, which the transcript's own events do not carry. Told once
 * per call, and again only when the call turns out to be something else. Feed
 * it each frame before the frame's own events go out.
 */
export function createLiveActivityWatch(report: (toolId: string, activity: LiveActivity) => void): (frame: SessionNotification) => void {
  const told = new Map<string, LiveActivity>()
  return (frame) => {
    const update = frame.update as unknown as Record<string, unknown>
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const toolId = text(update.toolCallId)
    if (!toolId) return
    const last = told.get(toolId)
    // An update that names no kind says nothing new of a call already told.
    const activity = activityOf(update) ?? last ?? 'work'
    // What a call was first seen to be outranks a later, vaguer word (a new title, `other`).
    if (activity === last || (last !== undefined && activity === 'work')) return
    told.set(toolId, activity)
    report(toolId, activity)
  }
}
