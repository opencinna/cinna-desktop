import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FolderInput,
  Sparkles,
  Store,
  Waypoints,
  X
} from 'lucide-react'
import { useSkillLinkOfferStore } from '../../../stores/skillLinkOffer.store'
import { useUIStore } from '../../../stores/ui.store'
import {
  useAddAgentFolder,
  useAgentRoots,
  useCreateLocalAgent,
  usePickAgentFolder
} from '../../../hooks/useLocalAgents'
import {
  describeAgentSlug,
  bareInstructionsFileList,
  type DiscoveredBareAgent,
  type LocalAgentDto
} from '../../../../../shared/localAgents'
import { unwrapIpcError } from '../../../utils/ipcError'
import { isUnsettledClick, useSettleGuard } from '../../../hooks/useSettleGuard'
import { addSkillToCreatedAgent } from '../../chat/skillLinkNewAgent'
import { useAgentPresence } from './useAgentPresence'

interface NewLocalAgentModalProps {
  onClose: () => void
  /** Opens the Agent Catalog. Passed only for Cinna accounts; the card shows only when set. */
  onCatalog?: () => void
  onManaged?: () => void
  onA2A?: () => void
  onRemoteAcp?: () => void
  onCustom?: () => void
  onCreateFolder?: () => boolean
  /**
   * The step the dialog opens at. `choose` from the sidebar's `+`; the empty
   * agent pane opens `name` ("Create a local agent") or `advanced` ("Other
   * types of agents") directly. Back from `advanced` still goes to `choose`,
   * which is where the catalog is.
   */
  initialStep?: 'choose' | 'name' | 'advanced'
}

const INPUT =
  'w-full bg-[var(--color-bg)] text-[var(--color-text)] px-2.5 py-1.5 rounded-md text-xs ' +
  'border border-[var(--color-border)] focus:border-[var(--color-accent)] focus:outline-none ' +
  'placeholder:text-[var(--color-text-muted)]'
const LABEL = 'block text-xs font-medium text-[var(--color-text)]'
const BACK =
  'px-3 py-1.5 rounded-md text-xs font-medium text-[var(--color-text-secondary)] ' +
  'hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors disabled:opacity-50'
const TILE =
  'flex h-full w-full flex-col overflow-hidden rounded-lg border border-[var(--color-border)] text-xs'
const TILE_BUTTON =
  'flex w-full flex-1 flex-col items-start gap-1.5 p-3 text-left ' +
  'transition-colors hover:bg-[var(--color-bg-hover)] disabled:cursor-not-allowed disabled:opacity-40'

/** The name a first agent is offered with, when the user has no agent of any kind. */
export const FIRST_AGENT_NAME = 'My Personal Assistant'

/** The name step's heading and line when first run opens it (dialog `aria-label` too). */
export const FIRST_AGENT_WELCOME_TITLE = 'Welcome to Cinna!'
export const FIRST_AGENT_WELCOME_TEXT =
  'If you’re new, let’s start by building your first agent. What would you like to name it?'

/** Dialog `aria-label` and heading per step. Tests and E2E find it by this. */
const DIALOG_LABEL: Record<Step['kind'], string> = {
  choose: 'Add an agent',
  advanced: 'Advanced options',
  name: 'New agent',
  folder: 'Add a folder'
}

/**
 * `choose` → `name` | `advanced`, and `advanced` → `folder`. Both `name` and
 * `folder` end the dialog: they close it and land on the agent they produced.
 *
 * `choose` offers the two paths most people want — Install from catalog (Cinna
 * accounts only; it hands off to the catalog modal) and New agent. Everything
 * else — adding an existing folder, A2A, remote ACP, command-line and Managed
 * agents — sits one click further, on `advanced`, as a grid of tiles. The
 * folder step's Back returns to `advanced`, which is where the user came from.
 *
 * The fork at the front exists because the two ways to get an agent have
 * nothing in common: one **writes** a kit folder into the agents home and hands
 * it to an assistant to build; the other **reads** a folder the user already
 * owns and changes nothing in it. Putting an "or point at an existing folder"
 * link under a name field would have made the second one look like an option on
 * the first, which it is not.
 */
type Step =
  | { kind: 'choose' }
  | { kind: 'advanced' }
  | { kind: 'name' }
  | { kind: 'folder'; pick: PickedFolder }

/** The folder the user picked, and what is in it. Never a path they typed. */
interface PickedFolder {
  path: string
  folderName: string
  found: DiscoveredBareAgent[]
  /** The walk hit its cap, so `found` is the first N by path, not all of them. */
  truncated: boolean
  /**
   * The folder is already registered, so this pick **re-selects** which of its
   * agents are in the app rather than adopting it. Rows already added are then
   * ticked and editable — unticking one takes it out of the list — instead of
   * ticked and disabled.
   */
  reselecting: { rootId: string; label: string } | null
}

/**
 * A name in, a folder out, and the user lands on the new agent's page.
 *
 * The name is the only thing the form asks for. The description, the folder
 * name and which agents folder to use are all real choices — but they are
 * choices almost nobody makes at creation time, because the agent is about to
 * be built and *that* is where its description gets written. They sit under
 * "More options". A description given here is still what the AI draft is fed;
 * without one there is nothing to draft from, so the draft simply does not run.
 *
 * Create is the last step: one name, one Enter, and the dialog closes onto the
 * agent's page in chat mode. There is no "open it in a tool" step — the page
 * header already has the Open-in button, and the in-app runtime runs the
 * agent's turns directly, so the next thing to do is talk to it. A runtime that
 * is not ready is the page's to explain (the composer's notice panel and Runs
 * with panel), not this dialog's.
 */
export function NewLocalAgentModal({
  onClose,
  onCatalog,
  onManaged,
  onCustom,
  onRemoteAcp,
  onA2A,
  onCreateFolder,
  initialStep = 'choose'
}: NewLocalAgentModalProps): React.JSX.Element {
  const { data: roots } = useAgentRoots()
  const createAgent = useCreateLocalAgent()
  // Handed to the skill's add, which outlives this dialog: the client does too.
  const queryClient = useQueryClient()
  const setActiveLocalAgentId = useUIStore((s) => s.setActiveLocalAgentId)
  const setPendingDraftAgentId = useUIStore((s) => s.setPendingDraftAgentId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const setAgentPageMode = useUIStore((s) => s.setAgentPageMode)
  const cardRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  const pickFolder = usePickAgentFolder()
  const addFolder = useAddAgentFolder()

  const [step, setStep] = useState<Step>({ kind: initialStep })
  /** Root-relative paths ticked in the folder step. */
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  /** The name for a single adopted folder. Ignored when several are ticked. */
  const [folderAgentName, setFolderAgentName] = useState('')
  // Opened at the name step by someone with no agent of any kind — the empty
  // pane's card, or the end of first run — the field starts as a first agent's
  // name, selected: Enter takes it, typing replaces it. A skill link's title
  // (New agent with this skill) wins; with any agent present it starts empty.
  // Read once, at mount, like the skill title: the field never changes under
  // the user, and the folder-name preview shows its slug on the first paint.
  // A Cinna account whose first remote sync has not finished is not "no agent"
  // yet (`settled`): its server's agents may still arrive.
  const presence = useAgentPresence()
  const [prefilled] = useState(
    () => initialStep === 'name' && presence.settled && presence.none && !useUIStore.getState().newAgentSkill
  )
  // New agent with this skill (a skill link): the skill's title is the suggested name.
  const [name, setName] = useState(
    () => useUIStore.getState().newAgentSkill?.title ?? (prefilled ? FIRST_AGENT_NAME : '')
  )
  // …and its heading names the skill, read once: the queue clears at Create's click.
  const [skillTitle] = useState(() => useUIStore.getState().newAgentSkill?.title ?? null)
  // First run's welcome: the same name step, greeting a new user instead of
  // reading "New agent". Read once, like the prefill beside it; only with it,
  // so a user who turns out to have agents gets the ordinary step.
  const [welcome] = useState(() => prefilled && useUIStore.getState().addAgentWelcome)
  const welcomeStep = welcome && step.kind === 'name'
  const dialogLabel = welcomeStep
    ? FIRST_AGENT_WELCOME_TITLE
    : step.kind === 'name' && skillTitle ? `New agent with ${skillTitle}` : DIALOG_LABEL[step.kind]
  const [description, setDescription] = useState('')
  const [moreOpen, setMoreOpen] = useState(false)
  // `null` means "still following the name"; a string is the user's own.
  const [slugOverride, setSlugOverride] = useState<string | null>(null)
  const [rootId, setRootId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The advanced tiles open under the pointer that clicked "Advanced options".
  const settled = useSettleGuard(step.kind)

  // `slugOverride` holds what the user is typing, not the finished slug:
  // normalising on every keystroke makes a hyphen impossible to type, since
  // the rule strips a trailing one. The finished value is derived here and
  // written back on blur.
  const slug = describeAgentSlug(slugOverride ?? name).slug
  const targetRoot = useMemo(
    () => (roots ?? []).find((root) => root.id === (rootId ?? '')) ?? (roots ?? [])[0] ?? null,
    [roots, rootId]
  )

  useEffect(() => {
    if (step.kind !== 'name') return
    nameRef.current?.focus()
    // Only on the step the prefill was made for, and only while it is still
    // the prefill: Back to the choice and New agent again keeps what was typed.
    if (prefilled && nameRef.current?.value === FIRST_AGENT_NAME) nameRef.current.select()
  }, [step.kind, prefilled])

  /** Whether the dialog is still on screen when a create answers. */
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  /**
   * Close, unless a create or an add is in flight. Landing on the agent and
   * asking for its draft happen in the call's own `onSuccess`, which TanStack
   * drops once this dialog has unmounted — so a dismiss mid-call would leave a
   * folder created, the user not taken to it, and the draft never started.
   * Read through a ref so the window listeners below see the current answer.
   */
  const busyRef = useRef(false)
  busyRef.current = createAgent.isPending || addFolder.isPending
  const dismiss = useCallback((): void => {
    if (!busyRef.current) onClose()
  }, [onClose])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') dismiss()
    }
    const onClick = (e: MouseEvent): void => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) dismiss()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onClick)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onClick)
    }
  }, [dismiss])

  const canCreate = name.trim() !== '' && slug !== '' && !createAgent.isPending

  /**
   * Land on the new agent's page, in chat mode. Chat, not whatever mode the
   * page was last left in: a new agent's next step is talking to it, and a
   * settings view left open on another agent would hide that.
   */
  const landOn = (agent: LocalAgentDto, drafted: boolean): void => {
    setActiveLocalAgentId(agent.id)
    setAgentPageMode('chat')
    // The page runs the AI call and shows its progress, so closing this form
    // never cancels or hides it. Only with a description: the draft's whole
    // input is that sentence, and the name alone would draft fiction.
    if (drafted) setPendingDraftAgentId(agent.id)
    setActiveView('local-agent')
  }

  /**
   * Open the OS picker, then show what was found.
   *
   * A refusal — no `AGENT.md` anywhere, everything already added, a folder that
   * overlaps a registered root — keeps the dialog on the advanced step and says
   * why, rather than closing (UX rule 6). Cancelling the picker is not a
   * refusal and says nothing at all.
   */
  const handlePickFolder = (): void => {
    setError(null)
    pickFolder.mutate(undefined, {
      onSuccess: (result) => {
        if (result.cancelled) return
        if (result.refusal !== null) {
          setError(result.refusal)
          return
        }
        /**
         * What starts ticked, and the two answers are different questions.
         *
         * A **first** adopt ticks everything: the user pointed at the folder to
         * get its agents, and opting one out is the rarer half.
         *
         * A **re-selection** opens on the state the app is actually in — the
         * agents that are in the list, ticked; the ones that are not, not. So
         * confirming without touching anything changes nothing, and an agent
         * the user removed earlier is not silently put back by a dialog they
         * opened to add a different one.
         *
         * There is no single-agent exception: a re-selection shows the checkbox
         * list however many agents the folder holds, because the one thing it
         * must be able to do is untick.
         */
        const reselecting = result.reselecting
        const preticked = result.found.filter((f) =>
          reselecting ? f.alreadyAdded : !f.alreadyAdded
        )
        setChosen(new Set(preticked.map((f) => f.relPath)))
        setFolderAgentName(result.found.length === 1 ? result.found[0].name : '')
        setStep({
          kind: 'folder',
          pick: {
            path: result.path,
            folderName: result.folderName,
            found: result.found,
            truncated: result.truncated,
            reselecting
          }
        })
      },
      onError: (err) => setError(unwrapIpcError(err, 'Could not open that folder.'))
    })
  }

  /** Adopt what was ticked, then land on the first of them. */
  const handleAddFolder = (pick: PickedFolder): void => {
    // Empty is a real answer when re-selecting — "take them all out of the
    // list" — and nothing to do on a first adopt.
    if ((chosen.size === 0 && pick.reselecting === null) || addFolder.isPending) return
    setError(null)
    /**
     * The name field belongs to a first adopt, and only there.
     *
     * It is prefilled from the folder, so sending it on a re-selection wrote
     * that value over an agent already in the list — renaming it silently, from
     * a dialog that says nothing about names. Main refuses it for an agent it is
     * not adding; this is the same rule on the side that composes the payload.
     */
    const single = pick.reselecting === null && pick.found.length === 1 && chosen.size === 1
    /** Agents this save puts into the list — what there is to land on. */
    const adding = pick.found.filter(
      (entry) => !entry.alreadyAdded && chosen.has(entry.relPath)
    ).length
    addFolder.mutate(
      {
        path: pick.path,
        relPaths: [...chosen],
        ...(single && folderAgentName.trim() !== '' ? { name: folderAgentName.trim() } : {})
      },
      {
        // Nothing was scaffolded, and the user is landed on what they just
        // added (ux_rules rule 3), the way the New agent branch is. Closing
        // straight to the empty pane left them reading "Select an agent from the
        // sidebar, or create one with +" with the agent they had just added
        // sitting unselected behind it. With several, the first: the sidebar
        // shows the rest under the new root either way.
        onSuccess: (result) => {
          // Newly added first, so this is the agent they came for. A
          // re-selection that only *removed* agents returns none, and lands the
          // user nowhere rather than on somebody else's page.
          const first = result.agentIds[0]
          if (first !== undefined && adding > 0) {
            setActiveLocalAgentId(first)
            setAgentPageMode('chat')
            setActiveView('local-agent')
          }
          onClose()
        },
        onError: (err) => setError(unwrapIpcError(err, 'Could not add that folder.'))
      }
    )
  }

  const handleCreate = (): void => {
    if (!canCreate) return
    setError(null)
    const trimmedDescription = description.trim()
    // Read at the click: closing the dialog clears the queue, and the create may outlast it.
    const skill = useUIStore.getState().newAgentSkill
    // Taken off the queue now, so the dialog closing after the create (or the
    // list unmounting mid-create) does not raise the offer again beside it.
    if (skill) useUIStore.getState().setNewAgentSkill(null)
    // `mutateAsync`, not `mutate` callbacks: TanStack drops those once this
    // dialog unmounts, and the skill's add must run regardless. Landing and
    // the error stay this dialog's, as before: only while it is on screen.
    createAgent
      .mutateAsync({
        name: name.trim(),
        // Absent, not empty: main writes the name in its place, and the
        // contract is "optional", not "may be blank".
        ...(trimmedDescription === '' ? {} : { description: trimmedDescription }),
        slug,
        rootId: targetRoot?.id
      })
      .then(
        (agent) => {
          if (skill) void addSkillToCreatedAgent(agent.id, skill, queryClient)
          if (!mountedRef.current) return
          landOn(agent, trimmedDescription !== '')
          onClose()
        },
        (err: unknown) => {
          if (!mountedRef.current) {
            // Closed meanwhile and no agent exists: the offer goes back where it came from rather than vanishing.
            if (skill?.chatKey) useSkillLinkOfferStore.getState().raise(skill.link, skill.chatKey)
            return
          }
          // Still open: the next Create (or a cancel) has the skill again.
          if (skill) useUIStore.getState().setNewAgentSkill(skill)
          setError(unwrapIpcError(err, 'Could not create that agent.'))
        }
      )
  }

  const closeButton = (
    <button
      type="button"
      onClick={dismiss}
      disabled={createAgent.isPending || addFolder.isPending}
      className="p-1 rounded hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      title="Cancel"
      aria-label="Cancel"
    >
      <X size={14} />
    </button>
  )

  return createPortal(
    // Anchored to the top, not centred: a step change or an error then only
    // grows the dialog downwards, and nothing above the pointer moves (UX rule 1).
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 px-4 pt-[8vh]">
      <div
        ref={cardRef}
        role="dialog"
        aria-label={dialogLabel}
        className="w-full max-w-[30rem] max-h-[84vh] overflow-y-auto rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)] shadow-lg p-6"
      >
        {step.kind === 'advanced' ? (
          /* One compact row instead of the icon header: the tile grid has to fit
             an 800x600 window with a refusal in it. */
          <div className="-mt-1 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setError(null)
                setStep({ kind: 'choose' })
              }}
              aria-label="Back"
              title="Back"
              className="-ml-1.5 p-1 rounded text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors"
            >
              <ChevronLeft size={16} />
            </button>
            <div className="min-w-0 flex-1 truncate text-base font-semibold text-[var(--color-text)]">
              {DIALOG_LABEL.advanced}
            </div>
            {closeButton}
          </div>
        ) : (
          <>
            <div className="flex justify-end">{closeButton}</div>

            <div className="text-center space-y-2 -mt-2">
              <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-[var(--color-accent)]/10">
                {welcomeStep ? <Sparkles size={28} className="text-[var(--color-accent)]" /> : <Bot size={28} className="text-[var(--color-accent)]" />}
              </div>
              <div className="text-lg font-semibold text-[var(--color-text)]">
                {dialogLabel}
              </div>
              {welcomeStep && (
                <div id="first-agent-welcome-text" className="text-xs text-[var(--color-text-secondary)]">
                  {FIRST_AGENT_WELCOME_TEXT}
                </div>
              )}
              {step.kind === 'folder' && <PickedPath path={step.pick.path} />}
            </div>
          </>
        )}

        {step.kind === 'choose' ? (
          <div className="mt-5 space-y-3">
            {/* Side by side and the same size: two equal ways in. New agent
                takes the full width when there is no catalog to offer. */}
            <div className={`grid gap-2 ${onCatalog ? 'grid-cols-2' : 'grid-cols-1'}`}>
              {onCatalog && (
                <Tile
                  icon={Store}
                  title="Install from catalog"
                  sub="Browse agents published on your Cinna server."
                  autoFocus
                  settled
                  onClick={onCatalog}
                />
              )}
              <Tile
                icon={Sparkles}
                title="New agent"
                sub="A folder of its own to chat with and shape as you go."
                autoFocus={!onCatalog}
                settled
                onClick={() => {
                  if (onCreateFolder && !onCreateFolder()) return
                  setError(null)
                  setStep({ kind: 'name' })
                }}
              />
            </div>
            {/* Nothing on this step can fail, so it has no error slot: a refused
                folder is reported on the advanced step, where it was picked. */}
            <button
              type="button"
              onClick={() => {
                setError(null)
                setStep({ kind: 'advanced' })
              }}
              className="flex items-center gap-1 text-[11px] font-medium text-[var(--color-accent)] transition-colors hover:text-[var(--color-accent-hover)]"
            >
              Advanced options
              <ChevronRight size={12} />
            </button>
          </div>
        ) : step.kind === 'advanced' ? (
          // `data-settled`: E2E waits on it before clicking a tile, since a
          // click that lands earlier is ignored on purpose.
          <div data-settled={settled} className="mt-4 grid grid-cols-2 gap-2">
            {/* A refusal replaces this tile's sub-line rather than landing
                below the grid, where a short window would put it off-screen. */}
            <Tile
              icon={FolderInput}
              title={pickFolder.isPending ? 'Choosing…' : 'Add a folder'}
              sub="A project folder with agent instructions. Nothing in it changes."
              error={error}
              autoFocus
              disabled={pickFolder.isPending}
              settled={settled}
              onClick={handlePickFolder}
            />
            {onA2A && (
              <Tile
                icon={Waypoints}
                title="A2A agent"
                sub="Connect using an Agent Card URL."
                settled={settled}
                onClick={onA2A}
              />
            )}
            {onRemoteAcp && (
              <Tile
                icon={Waypoints}
                title="Remote ACP agent"
                sub="Connect to Cinna-core or another ACP server by WebSocket."
                settled={settled}
                onClick={onRemoteAcp}
              />
            )}
            {onCustom && (
              <Tile
                icon={Bot}
                title="Command-line agent"
                sub="Run an ACP agent locally or through SSH."
                settled={settled}
                onClick={onCustom}
              />
            )}
            {onManaged && (
              <Tile
                icon={Bot}
                title="Managed (Claude)"
                sub="Connect an agent and environment in your Claude workspace."
                settled={settled}
                onClick={onManaged}
              />
            )}
          </div>
        ) : step.kind === 'folder' ? (
          <FolderStep
            pick={step.pick}
            chosen={chosen}
            setChosen={setChosen}
            name={folderAgentName}
            setName={setFolderAgentName}
            error={error}
            isPending={addFolder.isPending}
            onBack={() => {
              setError(null)
              setStep({ kind: 'advanced' })
            }}
            onAdd={() => handleAddFolder(step.pick)}
          />
        ) : (
          <form
            className="mt-5 space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              handleCreate()
            }}
          >
            <div className="space-y-1.5">
              <label htmlFor="new-agent-name" className={LABEL}>
                Name
              </label>
              <input
                id="new-agent-name"
                ref={nameRef}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Invoice watcher"
                className={INPUT}
              />
              {/*
                The folder name, live, and nothing else. `describeAgentSlug` also
                returns a sentence explaining an adjusted slug ("needs at least
                two letters, so this becomes 1-agent"); it used to render here
                and appeared on the first keystroke and vanished on the second,
                resizing the dialog twice. The slug is never blocking — it always
                resolves to something — so the sentence taught nothing the
                preview does not already show. See docs/development/ui_guidelines/ux_rules.md.
              */}
              <div className="truncate font-mono text-[10px] text-[var(--color-text-muted)]">
                {targetRoot ? `${targetRoot.label}/Local/` : 'Local/'}
                <span className="text-[var(--color-text-secondary)]">{slug || '…'}</span>
              </div>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setMoreOpen((open) => !open)}
                aria-expanded={moreOpen}
                className="flex items-center gap-1 text-[11px] font-medium text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text)]"
              >
                {moreOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                More options
              </button>
              {moreOpen && (
                <div className="mt-3 space-y-3 border-l-2 border-[var(--color-border)] pl-3">
                  <div className="space-y-1.5">
                    <label htmlFor="new-agent-description" className={LABEL}>
                      What should it do?{' '}
                      <span className="font-normal text-[var(--color-text-muted)]">optional</span>
                    </label>
                    <textarea
                      id="new-agent-description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      rows={2}
                      placeholder="Watch the invoice inbox and flag anything without a purchase-order number."
                      className={`${INPUT} resize-none`}
                    />
                    <div className="text-[10px] text-[var(--color-text-muted)]">
                      One sentence. With it, the prompts are drafted for you; without it, they
                      start as templates for you to fill in.
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="new-agent-slug" className={LABEL}>
                      Folder name
                    </label>
                    <input
                      id="new-agent-slug"
                      type="text"
                      value={slugOverride ?? slug}
                      onChange={(e) => setSlugOverride(e.target.value)}
                      onBlur={() => setSlugOverride((current) => (current === null ? null : slug))}
                      spellCheck={false}
                      className={`${INPUT} font-mono`}
                    />
                  </div>
                  {(roots ?? []).length > 1 && (
                    <div className="space-y-1.5">
                      <label htmlFor="new-agent-root" className={LABEL}>
                        Agents folder
                      </label>
                      <select
                        id="new-agent-root"
                        value={targetRoot?.id ?? ''}
                        onChange={(e) => setRootId(e.target.value)}
                        className={INPUT}
                      >
                        {(roots ?? []).map((root) => (
                          <option key={root.id} value={root.id}>
                            {root.label} — {root.path}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Reserved: a create error must not push Cancel / Create down (UX rule 1). */}
            <div role="alert" className="min-h-8 text-[10px] text-[var(--color-danger)]">
              {error}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={dismiss}
                disabled={createAgent.isPending}
                className="px-3 py-1.5 rounded-md text-xs font-medium text-[var(--color-text-muted)]
                  hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text)] transition-colors
                  disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!canCreate}
                className="px-3 py-1.5 rounded-md text-xs font-medium bg-[var(--color-accent)] text-white
                  hover:bg-[var(--color-accent-hover)] transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              >
                {createAgent.isPending ? 'Creating…' : 'Create'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body
  )
}

interface FolderStepProps {
  pick: PickedFolder
  chosen: Set<string>
  setChosen: (next: Set<string>) => void
  name: string
  setName: (next: string) => void
  error: string | null
  isPending: boolean
  onBack: () => void
  onAdd: () => void
}

/**
 * What was found in the picked folder, and what to do with it.
 *
 * Two shapes, one component, because they are the same question asked of one
 * folder or of fifteen:
 *
 * - **One agent** — the folder the user picked *is* the agent. The only thing
 *   left to decide is its name, which is prefilled from the `AGENT.md` heading
 *   or the folder name, so Enter is a complete answer (UX rule 3).
 * - **Several** — a repository of agents. Names come from each folder's own
 *   `AGENT.md`; naming fifteen of them at adoption time is work nobody asked
 *   for, and renaming one afterwards is a single action on its page.
 *
 * An agent already added **under another root** is shown, ticked and disabled,
 * rather than filtered out: a list that silently loses the row the user came to
 * add reads as the folder having been scanned wrong.
 *
 * Picking a folder that is **already registered** is not a clash but a
 * re-selection — the only surface that lists a repository's agents one by one,
 * and so the only place a sixteenth can be added after fifteen were. Its own
 * agents are then ticked and editable, and unticking one takes it out of the
 * list exactly as ⋯ → Remove from the list would. The folder on disk is
 * untouched in every direction.
 */
function FolderStep({
  pick,
  chosen,
  setChosen,
  name,
  setName,
  error,
  isPending,
  onBack,
  onAdd
}: FolderStepProps): React.JSX.Element {
  /**
   * The name step belongs to a first adopt of a one-agent folder.
   *
   * A re-selection always gets the checkbox list, however many agents the folder
   * holds: the one thing it must be able to do is untick, and a step with a text
   * field and no checkbox cannot. It also must not offer a name field at all —
   * the field is prefilled from the folder, and sending it back renamed an agent
   * the user had named themselves.
   */
  const single = pick.found.length === 1 && pick.reselecting === null
  /**
   * A row the user cannot touch: already an agent under a **different** root.
   * This pick speaks for one folder's contents, and that agent belongs to
   * another — so it stays ticked and disabled, and is shown rather than filtered
   * out, because a list that silently loses the row the user came for reads as a
   * bad scan.
   *
   * Outside a re-selection every added row is somebody else's by definition:
   * the folder being picked is not registered, so nothing in it can be its own.
   */
  const locked = (entry: DiscoveredBareAgent): boolean =>
    entry.addedElsewhere || (entry.alreadyAdded && pick.reselecting === null)
  const addable = pick.found.filter((entry) => !locked(entry))
  const allChosen = addable.length > 0 && addable.every((entry) => chosen.has(entry.relPath))
  /** What pressing the button will do, for a folder that is already registered. */
  const adding = pick.found.filter((entry) => !entry.alreadyAdded && chosen.has(entry.relPath))
  const leaving = pick.found.filter(
    (entry) => entry.alreadyAdded && !locked(entry) && !chosen.has(entry.relPath)
  )
  /**
   * Removing agents from the list is a destructive action, so it confirms —
   * named, recoverable half first, and the half that is not recoverable stated
   * (ux_rules rule 5). It is a step inside this dialog rather than a second
   * dialog over it: the list the user just edited is the context for the
   * question, and it stays on screen behind the confirmation.
   */
  const [confirming, setConfirming] = useState(false)
  const named = (entries: DiscoveredBareAgent[]): string => {
    const names = entries.map((entry) => entry.name)
    if (names.length <= 3) return names.join(', ')
    return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
  }
  const summary =
    adding.length > 0 && leaving.length > 0
      ? `${adding.length} to add, ${leaving.length} to remove from the list.`
      : adding.length > 0
        ? `${adding.length} to add.`
        : leaving.length > 0
          ? `${leaving.length} to remove from the list.`
          : ''

  const toggle = (relPath: string): void => {
    const next = new Set(chosen)
    if (next.has(relPath)) next.delete(relPath)
    else next.add(relPath)
    setChosen(next)
  }

  return (
    <form
      className="mt-5 space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        // The confirmation is the second press, never a dialog that appears
        // under the pointer of the first one.
        if (leaving.length > 0 && !confirming) {
          setConfirming(true)
          return
        }
        onAdd()
      }}
    >
      {single ? (
        <div className="space-y-1.5">
          <label htmlFor="folder-agent-name" className={LABEL}>
            Name
          </label>
          <input
            id="folder-agent-name"
            autoFocus
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={pick.found[0]?.name ?? pick.folderName}
            className={INPUT}
          />
          <div className="text-[10px] text-[var(--color-text-muted)]">
            {/* The file main found in this folder, not the first name on the list. */}
            {pick.found[0]?.hasReadme
              ? `${pick.found[0]?.instructionsFile ?? bareInstructionsFileList()} is its instructions. README.md briefs an assistant that opens the folder to work on it.`
              : `${pick.found[0]?.instructionsFile ?? bareInstructionsFileList()} is its instructions. Add a README.md to brief an assistant that opens the folder.`}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className={LABEL}>
              {pick.found.length} agents in {pick.folderName}
            </span>
            <button
              type="button"
              disabled={addable.length === 0}
              onClick={() =>
                setChosen(allChosen ? new Set() : new Set(addable.map((entry) => entry.relPath)))
              }
              // Sized to the wider of the two labels, so the control does not
              // move under the pointer that just hit it — "Select all" is 48px
              // and "Clear all" 43px, and right-aligned that is a 5.5px jump on
              // the click (ux_rules rule 1). Same trick as the primary button's
              // `min-w`, which is why ticking fifteen boxes barely moves Back.
              className="min-w-[3.5rem] text-right text-[11px] text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text)] disabled:opacity-40"
            >
              {allChosen ? 'Clear all' : 'Select all'}
            </button>
          </div>
          {/*
            The cap, said out loud. `discoverBareAgents` stops at 200 and the
            header above would otherwise read "200 agents in <folder>" over a
            list that is the first 200 by path — every count in it true, and all
            of them true of the wrong set. A user who ticks Select all and finds
            the agents they came for missing reads that as the scanner having
            failed to see those folders, which is the exact diagnosis the cap
            exists to prevent.
          */}
          {pick.truncated && (
            <div className="text-[10px] text-[var(--color-warning)]">
              This is the first {pick.found.length} folders found. Pick a folder closer to the
              agents to see the rest.
            </div>
          )}
          {/* Fifteen rows is the shape this was built against, so the list
              scrolls inside a fixed box rather than growing the dialog past
              the window (UX rule 1). */}
          <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border border-[var(--color-border)] p-1">
            {pick.found.map((entry) => (
              <label
                key={entry.relPath}
                title={locked(entry) ? 'Already added in another agents folder' : entry.path}
                className={`flex items-start gap-2 rounded px-2 py-1.5 text-xs ${
                  locked(entry)
                    ? 'cursor-default opacity-50'
                    : 'cursor-pointer hover:bg-[var(--color-bg-hover)]'
                }`}
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-[var(--color-accent)]"
                  // Frozen while the confirmation is up: the question names
                  // agents, and a list that can still change under it would ask
                  // about one set and act on another.
                  disabled={locked(entry) || isPending || confirming}
                  checked={locked(entry) || chosen.has(entry.relPath)}
                  onChange={() => toggle(entry.relPath)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[var(--color-text)]">{entry.name}</span>
                  <span className="block truncate font-mono text-[10px] text-[var(--color-text-muted)]">
                    {entry.relPath}
                  </span>
                </span>
                {locked(entry) && (
                  <Check size={12} className="mt-0.5 shrink-0 text-[var(--color-text-muted)]" />
                )}
              </label>
            ))}
          </div>
        </div>
      )}

      {/*
        What this list *is*, for a folder that is already registered — and what
        the button is about to do to it. One line of each, both always rendered
        so ticking a box cannot move the buttons under the pointer (UX rule 1).
        Removal is the half that needs saying: it is the same act as ⋯ → Remove
        from the list, and a job that used the agent has to be pointed at it
        again even if it comes back.
      */}
      {pick.reselecting !== null && !confirming && (
        <div className="space-y-0.5">
          <div className="text-[10px] text-[var(--color-text-muted)]">
            Already in the app as “{pick.reselecting.label}”. This is the whole list — the folder on
            disk is never touched either way.
          </div>
          {/* Reserved and single-line: what the button is about to do changes
              with every tick, and a line that wraps would move the buttons under
              the pointer that is ticking (UX rule 1). The consequence itself is
              the confirmation's job, not this line's. */}
          <div className="h-4 truncate text-[10px] text-[var(--color-warning)]" title={summary}>
            {summary}
          </div>
        </div>
      )}

      {confirming && (
        <div className="space-y-1.5 rounded-md border border-[var(--color-danger)]/40 bg-[var(--color-danger)]/5 p-2.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-danger)]">
            <AlertTriangle size={13} />
            Remove {leaving.length === 1 ? 'an agent' : `${leaving.length} agents`} from the list
          </div>
          {/*
            The same copy the ⋯ → Remove dialog owns, for the same act. The
            recoverable half first — the folders are not touched and this dialog
            puts them back — then the half that is not: `job_agents` cascades
            with the row and does not come back with it (ux_rules rule 5).
          */}
          {/*
            Two whole sentences rather than eight interleaved ternaries. The
            singular branch of the woven version read "The folder stay exactly
            where it is" — a form of bug that only shows up on screen, in the
            branch a reader of the code is least likely to render in their head.
          */}
          <p className="text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
            <strong className="font-medium text-[var(--color-text)]">{named(leaving)}</strong>{' '}
            {leaving.length === 1
              ? 'leaves the list. Its folder stays exactly where it is, and ticking it here again puts it back. Existing chats stay but can no longer reach this agent, and any job that uses one will refuse to run — and will need it selected again even if you add it back. MCP connectors attached to it are detached.'
              : 'leave the list. Their folders stay exactly where they are, and ticking them here again puts them back. Existing chats stay but can no longer reach these agents, and any job that uses one will refuse to run — and will need it selected again even if you add it back. MCP connectors attached to them are detached.'}
          </p>
        </div>
      )}

      {/* Reserved: a refusal must not push the buttons down (UX rule 1). */}
      <div role="alert" className="min-h-8 text-[10px] text-[var(--color-danger)]">
        {error}
      </div>

      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => (confirming ? setConfirming(false) : onBack())}
          disabled={isPending}
          className={BACK}
        >
          {confirming ? 'Back to the list' : 'Back'}
        </button>
        <button
          type="submit"
          // Nothing ticked is nothing to adopt on a first pick, and a real
          // answer on a re-selection — "take them all out of the list" — which
          // this dialog now performs. Disabling it there would promise a
          // removal in one line and refuse it silently in the next.
          disabled={(chosen.size === 0 && pick.reselecting === null) || isPending}
          className={`min-w-[6.5rem] px-3 py-1.5 rounded-md text-xs font-medium text-white transition-colors
            disabled:opacity-30 disabled:cursor-not-allowed ${
              confirming
                ? 'bg-[var(--color-danger)] hover:opacity-90'
                : 'bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)]'
            }`}
        >
          {isPending
            ? pick.reselecting !== null
              ? 'Saving…'
              : 'Adding…'
            : confirming
              ? `Remove and save`
              : pick.reselecting !== null
                ? 'Save selection'
                : chosen.size > 1
                  ? `Add ${chosen.size} agents`
                  : 'Add agent'}
        </button>
      </div>
    </form>
  )
}

interface TileProps {
  icon: typeof Bot
  title: string
  sub: string
  onClick: () => void
  /** Shown in place of `sub`, in the danger colour, when set. */
  error?: string | null
  disabled?: boolean
  autoFocus?: boolean
  /** False right after the step opened: a pointer click is then ignored. */
  settled: boolean
}

/**
 * One choice on the advanced step: icon on top, title, one sub-line. The
 * accessible name starts with the title, which is how tests and E2E find it.
 *
 * An error takes the sub-line's place, outside the button so it is announced as
 * an alert (a button's children are presentational) and so the title — the
 * thing just clicked — does not move.
 */
function Tile({
  icon: Icon,
  title,
  sub,
  onClick,
  error,
  disabled,
  autoFocus,
  settled
}: TileProps): React.JSX.Element {
  return (
    <div className={TILE}>
      <button
        type="button"
        autoFocus={autoFocus}
        disabled={disabled}
        onClick={(event) => {
          if (isUnsettledClick(settled, event)) return
          onClick()
        }}
        className={`${TILE_BUTTON} ${error ? 'pb-0' : ''}`}
      >
        <Icon size={16} className="shrink-0 text-[var(--color-accent)]" />
        <span className="block font-medium text-[var(--color-text)]">{title}</span>
        {/* Always two lines tall, so every tile in a grid is the same size. */}
        {!error && (
          <span className="h-[2lh] line-clamp-2 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
            {sub}
          </span>
        )}
      </button>
      {error && (
        <div
          role="alert"
          className="px-3 pt-1.5 pb-3 text-[11px] leading-relaxed text-[var(--color-danger)]"
        >
          {error}
        </div>
      )}
    </div>
  )
}

/**
 * The picked folder's path, with the **end** guaranteed to survive.
 *
 * An ordinary `truncate` cuts from the right, which on a path removes the only
 * part that identifies it: `/Users/me/Documents/work/clients/acme/support-agent`
 * becomes `/Users/me/Documents/work/clients/…`, and every folder the user might
 * have picked looks the same. This is the confirm step for adopting a folder,
 * so "which folder" is the one question it has to answer.
 *
 * Two spans rather than a bidi trick: the parent directory shrinks and
 * ellipsises, the basename never shrinks. No `direction: rtl`, so a leading `/`
 * cannot jump to the far end and no right-to-left locale renders it backwards.
 * The full path stays in `title` for hover — but hover is not confirmation,
 * which is why it is not the fix on its own.
 */
function PickedPath({ path }: { path: string }): React.JSX.Element {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const parent = cut > 0 ? path.slice(0, cut + 1) : ''
  const leaf = cut > 0 ? path.slice(cut + 1) : path

  return (
    <div
      className="flex min-w-0 justify-center font-mono text-[10px] text-[var(--color-text-muted)]"
      title={path}
    >
      <span className="truncate">{parent}</span>
      <span className="shrink-0">{leaf}</span>
    </div>
  )
}
