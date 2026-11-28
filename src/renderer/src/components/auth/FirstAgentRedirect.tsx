import { useEffect, useRef, useState } from 'react'
import { useWorkingRuntime } from '../../hooks/useWorkingRuntime'
import { useAgentsHomeQuestion, useAgentsHomeSettling } from '../../hooks/useLocalAgents'
import { useAgentPresence } from '../agents/local/useAgentPresence'
import { useUIStore } from '../../stores/ui.store'
import { useAuthStore } from '../../stores/auth.store'

/**
 * The longest the redirect waits, from the end of first run, for the facts it
 * decides on — whether something runs, whether any agent exists, whether the
 * agents home is usable — before it gives up and leaves the user where they
 * are. They are local reads that normally answer within a few hundred
 * milliseconds of the shell painting; past this, the user has been looking at
 * the new-chat screen long enough that switching it away would be a jump.
 */
export const FIRST_AGENT_REDIRECT_WAIT_MS = 2_000

/**
 * The same bound for a Cinna account, which also waits for the first remote
 * agent sync of the launch: activation fires it without waiting, and the
 * server's agents land only when it ends. Deciding on the local rows before
 * that would offer a first agent to someone whose agents are on their way.
 */
export const FIRST_AGENT_REDIRECT_CINNA_WAIT_MS = 5_000

type Phase =
  /** First run ended `connected`; the facts are not in yet. */
  | 'deciding'
  /** On the Agents tab; the dialog opens once the agents home has settled. */
  | 'opening'
  /** Done, whichever way: nothing more happens. */
  | 'done'

/**
 * **Straight from first run into creating the first agent.** Mounted by the
 * gate only when first run ended `connected`, so it is a one-shot intent held
 * in memory: never after *Skip for now*, never on a later launch, never from
 * the Connect dialog past first run.
 *
 * When the facts are in it decides once: if something can run
 * (`useWorkingRuntime`, the notice's own test) and the user has no agent of any
 * kind (`useAgentPresence`, the empty pane's), it switches to the Agents tab
 * and opens Add an agent at its name step — the same dialog the empty pane's
 * card opens, so the first agent is made exactly as every later one is. A
 * Cinna account that brought agents gets nothing, and so does one whose server
 * provisioned nothing that runs (the no-connection notice covers it).
 *
 * - **Facts that are late drop it** ({@link FIRST_AGENT_REDIRECT_WAIT_MS}, or
 *   {@link FIRST_AGENT_REDIRECT_CINNA_WAIT_MS} for a Cinna account, whose agent
 *   presence is unknown until its first remote sync has finished — see
 *   `useAgentPresence().settled`), and so does a fact being re-read: an answer
 *   about to change is not decided on.
 * - **The user acting first drops it.** The first pointer or key press in the
 *   shell before the dialog opened means they have started on something; a
 *   dialog landing over that is the jump ux_rules rule 1 forbids.
 * - **One dialog at a time.** An agents home that needs consent or set-up
 *   first only lands the user on the Agents tab, whose sidebar raises that
 *   question; the Add an agent dialog is not stacked on it. A home that is
 *   being created by opening the tab is waited for, so the dialog's folder
 *   preview paints its real path.
 */
export function FirstAgentRedirect(): null {
  const runtime = useWorkingRuntime()
  const presence = useAgentPresence()
  const homeAccess = useAgentsHomeQuestion()
  const homeSettling = useAgentsHomeSettling()
  // Read once: the bound is set when the wait starts.
  const [waitMs] = useState(() =>
    useAuthStore.getState().currentUser?.type === 'cinna_user' ? FIRST_AGENT_REDIRECT_CINNA_WAIT_MS : FIRST_AGENT_REDIRECT_WAIT_MS
  )
  const [phase, setPhase] = useState<Phase>('deciding')
  // Guards the actions against StrictMode's double effect run.
  const acted = useRef<Phase>('deciding')

  const live = phase !== 'done'
  useEffect(() => {
    if (!live) return
    const drop = (): void => {
      acted.current = 'done'
      setPhase('done')
    }
    const timer = setTimeout(drop, waitMs)
    window.addEventListener('pointerdown', drop, true)
    window.addEventListener('mousedown', drop, true)
    window.addEventListener('keydown', drop, true)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointerdown', drop, true)
      window.removeEventListener('mousedown', drop, true)
      window.removeEventListener('keydown', drop, true)
    }
  }, [live, waitMs])

  const factsIn =
    runtime.known && !runtime.refreshing && presence.settled && !presence.refreshing
  const failed = presence.failed

  useEffect(() => {
    if (phase !== 'deciding' || acted.current !== 'deciding') return
    if (failed) {
      acted.current = 'done'
      setPhase('done')
      return
    }
    if (!factsIn) return
    if (!runtime.working || !presence.none) {
      acted.current = 'done'
      setPhase('done')
      return
    }
    acted.current = 'opening'
    showAgentsTab()
    setPhase('opening')
  }, [phase, factsIn, failed, runtime.working, presence.none])

  useEffect(() => {
    if (phase !== 'opening' || acted.current !== 'opening') return
    if (homeAccess && homeAccess !== 'ready') {
      // The sidebar asks about the folder; one dialog at a time.
      acted.current = 'done'
      setPhase('done')
      return
    }
    if (homeSettling) return
    acted.current = 'done'
    useUIStore.getState().setAddAgentDialog('name')
    setPhase('done')
  }, [phase, homeAccess, homeSettling])

  return null
}

/**
 * The Agents tab with nothing selected, as pressing the tab gives it (see
 * `SidebarTabs.handleSwitchTab`): the sidebar list, which renders the Add an
 * agent dialog, and the empty pane behind it.
 */
function showAgentsTab(): void {
  const ui = useUIStore.getState()
  ui.setActiveCinnaRunId(null)
  ui.setActiveTaskId(null)
  ui.setSidebarTab('agents')
  ui.setActiveLocalAgentId(null)
  ui.setActiveView('local-agent')
}
