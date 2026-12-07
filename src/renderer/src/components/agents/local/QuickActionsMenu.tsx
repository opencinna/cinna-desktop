import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Blocks,
  CalendarClock,
  ChevronDown,
  ClipboardCheck,
  ClipboardCopy,
  FolderOpen,
  Key,
  KeyRound,
  TerminalSquare,
  Zap
} from 'lucide-react'
import { MENU_ITEM, MENU_SURFACE } from '../../ui/menuClasses'
import { usePopover } from '../../ui/usePopover'
import { useOpenIn } from '../../../hooks/useLocalTools'
import { useCopyAgentInitPrompt, useOpenAgentCredentials } from '../../../hooks/useLocalAgents'
import { EDIT_CREDENTIALS_TITLE, useEditCredentials } from './useEditCredentials'
import type { LocalAgentDto } from '../../../../../shared/localAgents'
import { unwrapIpcError } from '../../../utils/ipcError'

/**
 * How long "Copied" stands before the label reverts. The same number as the
 * app's other two copy buttons (`CloudSyncSettingsSection`, `SyncSetupModal`) —
 * one dwell time, not three.
 */
const COPIED_REVERT_MS = 1500

/** What the Quick actions menu can start: the settings tab that owns each add dialog. */
export type AgentAddTarget = 'credentials' | 'addons' | 'schedules'

/**
 * The header's **Quick actions** button: the first block gives the agent something (a
 * credential, an addon, a schedule), each opening its settings tab with that
 * tab's own add dialog up. Below it, the folder: Terminal, Reveal, the secrets
 * file, and the prompt to paste into an assistant this app cannot launch. The
 * tools it can launch are in the ⋯ menu's Open in (`AgentActionsMenu`).
 *
 * Main re-validates the folder against the registered agents roots, so a
 * refusal here is expected and shown rather than swallowed.
 */
interface QuickActionsMenuProps {
  agent: LocalAgentDto
  /**
   * Where a refusal is shown. The page owns one error slot for every header
   * action, so two failures cannot draw on top of each other and the next
   * action clears the last message — see `LocalAgentPage`.
   *
   * Every item that closes the menu reports here. The copy does not close it,
   * so it reports here only in the one case where this slot is not covered by
   * the popover: a failure landing after the user has closed the menu.
   */
  onError: (message: string | null) => void
  /**
   * The same slot, in a muted tone: what "Open .env" did when it could not do
   * what its label says and nothing went wrong either — see `openEnv`.
   */
  onNote: (message: string | null) => void
  /** Open the target's settings tab with its add dialog. */
  onAdd: (target: AgentAddTarget) => void
}

export function QuickActionsMenu({ agent, onError, onNote, onAdd }: QuickActionsMenuProps): React.JSX.Element {
  const openIn = useOpenIn()
  const copyInitPrompt = useCopyAgentInitPrompt()
  const openCredentials = useOpenAgentCredentials()
  // Credentials Lock on (round 3): the item edits the values in Cinna instead of opening the file.
  const editCredentials = useEditCredentials(agent)
  const menu = usePopover<HTMLButtonElement>('below-right')
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Read by the mutation's callbacks, which resolve after the click that
  // started them and cannot see the `menu.open` their closure captured.
  // Assigned in an effect rather than during render: a render that React
  // discards (a transition, a Suspense boundary above this page) still runs
  // its body, and the ref would then describe a render that never committed.
  const menuOpen = useRef(menu.open)
  // Which agent the page shows now. The macOS `open -t` fallback can take up to
  // 15 s, and the page re-renders rather than remounts on an agent switch — so
  // a result for the agent the user left must not be written under the one
  // they moved to.
  const shownAgentId = useRef(agent.id)
  useEffect(() => {
    shownAgentId.current = agent.id
  }, [agent.id])

  // Both the confirmation and the reason belong to one opening of the menu:
  // either one still showing the next time it opens would describe an
  // interaction the user has already left.
  useEffect(() => {
    menuOpen.current = menu.open
    if (!menu.open) {
      setCopied(false)
      setCopyError(null)
    }
  }, [menu.open])
  useEffect(() => () => clearTimeout(copiedTimer.current ?? undefined), [])

  const launch = (request: Parameters<typeof openIn.mutate>[0]): void => {
    onError(null)
    menu.setOpen(false)
    openIn.mutate(request, {
      onError: (err) => onError(unwrapIpcError(err, 'Could not open that.'))
    })
  }

  const add = (target: AgentAddTarget): void => {
    onError(null)
    menu.setOpen(false)
    onAdd(target)
  }

  /**
   * Open `credentials/.env` itself — the file, not its folder. Finder hides
   * dotfiles by default, so "Reveal folder" landed the user in a folder that
   * looked empty. Main creates the file when it is missing and falls back to
   * the file manager where nothing opens `.env`; that fallback is the one
   * outcome the user cannot tell from a failure, so it is said in the page
   * slot (ux_rules rule 6) — as a note, since nothing failed.
   *
   * Disabled while in flight, like the runtime panel's secrets link: that
   * fallback waits up to 15 s, and a second click would launch a second editor.
   */
  const openEnv = (): void => {
    // Inert until the lock status is known: a click before it never opens a locked agent's file.
    if (editCredentials.pending) return
    const agentId = agent.id
    onError(null)
    menu.setOpen(false)
    if (editCredentials.locked) {
      editCredentials.edit()
      return
    }
    openCredentials.mutate(agentId, {
      onSuccess: (result) => {
        if (shownAgentId.current !== agentId) return
        // Main found the lock on (a stale or unread status here): Edit credentials, not the file.
        if (result.editCredentials) {
          editCredentials.backstop()
          return
        }
        // Only the fallback is worth a line. A plain success writes nothing:
        // the slot may by now hold a refusal from the ⋯ menu, and a note of
        // `null` would clear it with nothing done about it.
        if (result.revealed)
          onNote('Nothing here opens .env, so credentials/.env was shown in the file manager.')
      },
      onError: (err) => {
        if (shownAgentId.current !== agentId) return
        onError(unwrapIpcError(err, 'credentials/.env could not be opened.'))
      }
    })
  }

  /**
   * Copy the init prompt — the one item here that does not close the menu, in
   * either direction.
   *
   * Nothing else on screen changes when a clipboard is written, so closing
   * would make the action silent; the label is the confirmation. And a failure
   * cannot use the page's error slot the way the launchers do: that slot sits
   * under the header, which this `below-right` popover covers — so the reason
   * is rendered *inside* the menu, below every control, where it can be read
   * without moving anything the user is about to click (UX rules 1 and 6).
   *
   * Both callbacks resolve after the click that started them, so both ask
   * where the user now is. A confirmation that arrives once the menu has
   * closed is dropped — it would re-arm on the next opening, describing a
   * click made in a session the user has left. A *failure* is never dropped:
   * it goes to the page slot instead, which is not covered once the menu is
   * gone, because the clipboard still holds whatever it held before and the
   * user believes otherwise.
   */
  const copyPrompt = (): void => {
    onError(null)
    setCopyError(null)
    copyInitPrompt.mutate(agent.id, {
      onSuccess: () => {
        if (!menuOpen.current) return
        setCopied(true)
        clearTimeout(copiedTimer.current ?? undefined)
        copiedTimer.current = setTimeout(() => setCopied(false), COPIED_REVERT_MS)
      },
      onError: (err) => {
        const message = unwrapIpcError(err, 'Could not copy the prompt.')
        if (menuOpen.current) setCopyError(message)
        else onError(message)
      }
    })
  }

  const items = (
    <>
      <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => add('credentials')}>
        <Key size={12} />
        Add credential
      </button>
      <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => add('addons')}>
        <Blocks size={12} />
        Add addon
      </button>
      {/* A bare folder has no Schedules tab. */}
      {agent.kind !== 'bare' && (
        <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => add('schedules')}>
          <CalendarClock size={12} />
          Add schedule
        </button>
      )}
      <div className="my-1 border-t border-[var(--color-border)]" />
      <button
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        onClick={() => launch({ folder: agent.path, action: 'terminal' })}
      >
        <TerminalSquare size={12} />
        Terminal
      </button>
      <button
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        onClick={() => launch({ folder: agent.path, action: 'reveal' })}
      >
        <FolderOpen size={12} />
        Reveal folder
      </button>
      {/*
        Only a kit folder has a `credentials/.env`: a bare folder declares no
        credential slots and the desktop never seeds the file there, which is
        why the Folder tab hides its Credentials card for the same agent.
      */}
      {agent.kind !== 'bare' && (
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          disabled={editCredentials.pending || (!editCredentials.locked && openCredentials.isPending)}
          title={editCredentials.locked ? EDIT_CREDENTIALS_TITLE : "Open credentials/.env in your text editor, creating it if it isn't there yet"}
          onClick={openEnv}
        >
          <KeyRound size={12} />
          {/*
            The whole name, as every other surface on this page says it (rule 7):
            "Open .env" named a file nothing else here calls that. A locked agent's
            values are not in that file: the item edits them in Cinna.
          */}
          {editCredentials.locked ? 'Edit credentials' : 'Open credentials/.env'}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        disabled={copyInitPrompt.isPending}
        title="Copy a briefing that points any coding assistant at this folder"
        onClick={copyPrompt}
      >
        {/*
          Three states, all inside the row the item already occupies, so none of
          them grows the menu (rule 1): dimmed-and-unchanged would read as
          *unavailable* rather than working.

          And not "Copy init prompt": this page's Prompts tab holds the agent's
          own prompt documents, so "prompt" here already means
          `WORKFLOW_PROMPT.md`. The label names the audience instead (rule 7),
          and fits the menu's 191px of item width where "…another assistant"
          would truncate.
        */}
        {copied ? (
          <ClipboardCheck size={12} className="text-[var(--color-accent)]" />
        ) : (
          <ClipboardCopy size={12} />
        )}
        {copied ? 'Copied' : copyInitPrompt.isPending ? 'Copying…' : 'Copy prompt for another tool'}
      </button>
      {/*
        The label swap is the confirmation, and a changed accessible name is
        not reliably announced — so the one audience for whom the label *is*
        the message would be the one that never hears it. The failure has
        `role="alert"` below; this is its counterpart for the success.
      */}
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? 'Copied' : ''}
      </span>
      {/*
        After every control: appearing pushes nothing the user is about to
        click, and the popover grows downward away from its trigger.
      */}
      {copyError && (
        <div className="mt-1 border-t border-[var(--color-border)] pt-1.5">
          <div role="alert" className="px-2 pb-1 text-[10px] text-[var(--color-danger)]">
            {copyError}
          </div>
        </div>
      )}
    </>
  )

  return (
    <div>
      <button
        ref={menu.triggerRef}
        type="button"
        className="flex items-center gap-1.5 rounded-md border border-[var(--color-border)] px-2.5 py-1.5
          text-xs font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-bg-hover)]"
        onClick={() => menu.setOpen(!menu.open)}
        aria-haspopup="menu"
        aria-expanded={menu.open}
      >
        <Zap size={12} />
        Quick actions
        <ChevronDown size={12} className="text-[var(--color-text-muted)]" />
      </button>
      {menu.open &&
        menu.style &&
        createPortal(
          <div
            ref={menu.popoverRef}
            role="menu"
            aria-label="Quick actions"
            style={menu.style}
            className={MENU_SURFACE}
          >
            {items}
          </div>,
          document.body
        )}
    </div>
  )
}
