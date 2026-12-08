import { useState } from 'react'
import { useAgentActiveSessions } from '../../../hooks/useAgentSessions'
import { codexEffortForRuntime, declaredEffort, type AgentEngine } from '../../../../../shared/engine'
import type { AgentActiveSession } from '../../../../../shared/agentSessions'

/**
 * What a turn runs with besides its engine and model, which main compares
 * itself (`runsOn.differs`): the AI credential and the effort, on Codex a work
 * complexity's too. One string, equal when a turn would run the same.
 */
export function otherSettings(
  engine: AgentEngine, credentialId: string | null, runtime: { model?: unknown; effort?: unknown; complexity?: unknown } | null | undefined
): string {
  return JSON.stringify([engine, credentialId, engine === 'codex' ? codexEffortForRuntime(runtime) : declaredEffort(runtime)])
}

/** A save made on this panel. */
interface PanelSave {
  agentId: string
  /** When it was clicked: a turn planned after that may already have read it. */
  at: number
  /** {@link otherSettings} as they stood before it. */
  before: string
}

/** A running chat the agent's settings moved away from. */
export interface UntouchedSession {
  session: AgentActiveSession
  /** By a save on this visit to the panel. */
  savedHere: boolean
}

/**
 * The agent's running chats whose turn was started on something else than the
 * agent has now: another engine or model (main's word), or — after a save here
 * — other settings than those before the first save made during that run, so
 * a change that was taken back is none. A turn still starting, or waiting for
 * the process, runs on nothing yet and is never named.
 */
export function untouchedSessions(agentId: string, sessions: readonly AgentActiveSession[] | undefined, saves: readonly PanelSave[], now: string): UntouchedSession[] {
  return (sessions ?? []).flatMap((session) => {
    const { runsOn } = session
    if (session.agentId !== agentId || !runsOn) return []
    const first = saves.find((save) => save.agentId === agentId && save.at >= runsOn.plannedAt)
    if (!runsOn.differs && (!first || first.before === now)) return []
    return [{ session, savedHere: first !== undefined }]
  })
}

/** What the Runs with line says while a chat still runs on what the agent used before. */
export interface RunningSessionLine {
  /** Short, so it and Open fit the 800px line. */
  text: string
  /** The whole sentence, and the note the line stands in for. */
  title: string
  /** Where Open goes: the newest such chat. */
  session: AgentActiveSession
}

/** Characters the chat's title and the model's name share on the line, and the least and most the title gets. */
const NAMES_SHOWN = 30
const TITLE_LEAST = 6
const TITLE_MOST = 16
const clip = (title: string, most: number): string => title.length > most ? `${title.slice(0, most - 1).trimEnd()}…` : title

/** The line itself; `note` is what the last save dropped or pinned, which it outranks. */
export function runningSessionLine(untouched: readonly UntouchedSession[], note: string | null = null): RunningSessionLine | null {
  const latest = untouched[0]
  if (!latest?.session.runsOn) return null
  const { session } = latest
  const { differs, name } = latest.session.runsOn
  const several = untouched.length > 1
  const savedHere = untouched.some((each) => each.savedHere)
  const on = differs && !several ? name : 'the old settings'
  const sentence = (title: string | null): string => {
    const who = several ? `${untouched.length} chats finish` : `${title ? `“${title}”` : 'A chat'} finishes`
    if (!savedHere) return `${who} on ${on}, then ${several ? 'use' : 'uses'} this.`
    return `Saved for the next run. ${who} on ${on}.`
  }
  const most = Math.min(TITLE_MOST, Math.max(TITLE_LEAST, NAMES_SHOWN - on.length))
  const whole = sentence(session.title)
  return { text: sentence(session.title && clip(session.title, most)), title: note ? `${note} ${whole}` : whole, session }
}

/**
 * {@link untouchedSessions} of a panel's agent, kept fresh by main's pushes.
 * `now` is its {@link otherSettings}. Call `saving()` as a save is clicked and
 * what it returns once it landed.
 */
export function useUntouchedSessions(agentId: string, now: string): { untouched: UntouchedSession[]; saving: () => () => void } {
  const { data, dataUpdatedAt, refetch } = useAgentActiveSessions()
  const [saves, setSaves] = useState<PanelSave[]>([])
  const [landedAt, setLandedAt] = useState(0)
  return {
    // A read from before the save landed compares with the settings it replaced.
    untouched: dataUpdatedAt >= landedAt ? untouchedSessions(agentId, data, saves, now) : [],
    saving: () => {
      const save: PanelSave = { agentId, at: Date.now(), before: now }
      return () => {
        setSaves((list) => [...list, save])
        setLandedAt(Date.now())
        void refetch()
      }
    }
  }
}
