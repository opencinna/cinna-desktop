import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { ArrowRight, Check, Circle, ExternalLink, FolderGit2, ListChecks, Loader2, LogIn, RefreshCw, Settings2, X } from 'lucide-react'
import { FindingText, NoticeButton, StableLabel, type ComposerNotice } from './ComposerNoticePanel'
import { accountRow, CopyCodeButton, GithubCodeSentence } from './composerGithubNotices'
import { openAgentAddons, PluginCredentialStep, type ComposerCredentialSetup } from './ComposerReadiness'
import { connectFailureSentence } from '../agents/local/AddonPickerDetail'
import { useRepositoryPicker } from '../agents/local/RepositoryPickerDialog'
import { useGithubCheckOnFocus, useGithubSignIn, useGithubStatus, type GithubSignIn } from '../../hooks/useGithub'
import { githubSignInState, useConnectorRuns, useOpenRepoAccess, type ConnectorRuns } from '../../hooks/usePluginNeeds'
import { useAuthStore } from '../../stores/auth.store'
import { useGithubNoticeStore } from '../../stores/githubNotice.store'
import { checklistLines, setupHolder, setupKey, usePluginSetupStore, type ChecklistState, type ChecklistStep } from '../../stores/pluginSetup.store'
import { skillsLackingCredentials } from '../../stores/skillCredentialPrompt.store'
import { pluginSettleKey } from '../../../../shared/serviceCredentials'
import type { LocalAgentDto } from '../../../../shared/localAgents'
import { pluginNeedNotes, pluginNeedSteps, SETUP_WAITING_SENTENCE, type PluginNeedNote, type PluginNeedsDto, type PluginNeedStep } from '../../../../shared/pluginNeeds'
import { repoName } from '../../utils/pluginNeedsText'

/**
 * The composer's plugin setup: one checklist row per plugin of the chat's agent that declares a
 * repository or an MCP server and still needs something of the user, its steps behind the row's
 * chevron (open from the start); and, once a checklist this chat showed has come to an end,
 * "`plugin` is ready.", with Continue when the chat's last turn stopped to wait for it. Never
 * blocks Send.
 */

/** What Continue sends to the chat, exactly. */
export const PLUGIN_SETUP_CONTINUE_MESSAGE = 'Setup is finished, go on'

/** The rows a chat message is read from, as the chat detail carries them. */
interface TurnMessage {
  id?: string
  role: string
  content: string
  parts?: ReadonlyArray<{ kind: string; text: string }> | null
  createdAt: Date | string | number
  sourceAgentId?: string | null
}

/**
 * A line holding the helper's whole closing sentence and no `{role}` placeholder: the helper's
 * source, printed by a tool, holds the sentence in a quoted constant and the placeholder in its
 * templates, and is not the helper speaking.
 */
const SAYS_WAITING = new RegExp(`(?<!["'\`])${SETUP_WAITING_SENTENCE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
const saysWaiting = (text: string): boolean =>
  text.split(/\r?\n/).some((line) => !line.includes('{role}') && SAYS_WAITING.test(line.replace(/\s+/g, ' ')))

/**
 * The chat's last turn, if it stopped to wait for a plugin's setup: the message (its id, and when
 * it was written, epoch ms) that says so, after the last message sent. For a finished turn: the
 * caller passes nothing while one runs. `agent`: only words of this agent count (`rootAgentId`
 * speaks where a message names none).
 */
export function setupWaitingSince(messages: readonly TurnMessage[] | undefined, agent?: { agentId: string | null; rootAgentId: string | null }): { id: string; at: number } | null {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const message = messages![i]
    // `system`: a message Cinna sent on the user's behalf.
    if (message.role === 'user' || message.role === 'system') return null
    if (message.role === 'error' || message.role === 'agent_transition') continue
    if (agent && (message.sourceAgentId ?? agent.rootAgentId) !== agent.agentId) continue
    // A tool's output may come as several parts of one kind in a row; what a tool was asked with, or thought, is not output.
    const parts = (message.parts ?? []).reduce<Array<{ kind: string; text: string }>>((runs, part) => {
      const last = runs[runs.length - 1]
      if (last && last.kind === part.kind) last.text += part.text
      else runs.push({ kind: part.kind, text: part.text })
      return runs
    }, []).filter((part) => part.kind !== 'thinking' && part.kind !== 'tool')
    if (saysWaiting(message.content) || parts.some((part) => saysWaiting(part.text))) return { id: message.id ?? String(new Date(message.createdAt).getTime()), at: new Date(message.createdAt).getTime() }
  }
  return null
}

/** A step's line: what is said, its whole account, and its one action. */
interface StepContent {
  text: ReactNode
  title?: string
  action?: ReactNode
}

/** One step: a glyph, one truncated line, and its action, held one button tall whatever it says (ux_rules rules 1 and 19). */
function StepLine({ stepKey, done, text, title, action }: StepContent & { stepKey: string; done: boolean }): React.JSX.Element {
  const Icon = done ? Check : Circle
  return (
    <li data-plugin-step={stepKey} data-step-done={done} className="flex items-center gap-2">
      <NoticeButton aria-hidden="true" tabIndex={-1} className="invisible w-0 !px-0 !border-x-0 overflow-hidden">{' '}</NoticeButton>
      <Icon size={12} role="img" aria-label={done ? 'Done' : 'To do'} className={`-ml-2 shrink-0 ${done ? 'text-[var(--color-success)]' : 'text-[var(--color-text-muted)]'}`} />
      <p title={title} className={`min-w-0 flex-1 truncate text-xs leading-snug ${done ? 'text-[var(--color-text-muted)]' : 'text-[var(--color-text)]'}`}>{text}</p>
      {!done && action && <div className="flex shrink-0 items-center gap-1">{action}</div>}
    </li>
  )
}

/** What a finished step's line says. */
function doneText(step: ChecklistStep): string {
  if (step.kind === 'credentials') return 'Credentials are connected.'
  if (step.kind === 'mcp') return `\`${step.need.server}\` is set up.`
  if (step.kind === 'github_account') return 'GitHub is connected.'
  if (step.kind === 'github_access') return `Access to ${step.repositories.map(repoName).join(', ')} is allowed.`
  return `The \`${step.need.role}\` repository is chosen.`
}

const SERVER_NEEDS = { oauth: 'needs you to sign in', bearer: 'needs an access token', env: 'needs settings filled in', enable: 'is turned off on this computer' } as const

interface StepActions {
  agentId: string
  signIn: GithubSignIn
  connectors: ConnectorRuns
  /** The connector is waiting for its sign-in in the browser. */
  awaitingSignIn: (providerId: string) => boolean
  access: { open: (owner: string | null) => void; error: (owner: string | null) => string | null }
  onChoose: (step: Extract<PluginNeedStep, { kind: 'choose' }>) => void
}

function mcpStep(step: Extract<PluginNeedStep, { kind: 'mcp' }>, actions: StepActions): StepContent {
  const { need } = step
  const id = need.mcpProviderId
  const name = `\`${need.server}\``
  if (need.state === 'needs_sign_in' && (need.step !== 'oauth' || !id)) {
    const sentence = SERVER_NEEDS[need.step ?? 'oauth']
    return {
      text: <FindingText text={`${name} ${sentence}.`} />,
      title: [`${need.server} ${sentence}.`, need.description].filter(Boolean).join(' '),
      action: <NoticeButton title={`Set up ${need.server} on the agent’s Addons tab`} onClick={() => openAgentAddons(actions.agentId)}>
        <Settings2 size={12} aria-hidden="true" />Set up…
      </NoticeButton>
    }
  }
  const pending = !!id && actions.connectors.pending(id)
  const failure = (id ? actions.connectors.error(id) : null) ?? (need.state === 'error' ? need.message ?? null : null)
  const waiting = !failure && !!id && actions.awaitingSignIn(id)
  const reason = failure ? connectFailureSentence(failure) : null
  const text = waiting ? 'Finish in your browser.' : reason ? `${name}: ${reason}` : `${name} ${SERVER_NEEDS.oauth}.`
  const signIn = need.state === 'needs_sign_in'
  return {
    text: <FindingText text={text} />,
    title: failure ?? [`${need.server} ${SERVER_NEEDS.oauth}.`, need.description].filter(Boolean).join(' '),
    // Nothing to connect (its connector is not made yet): a line with no action.
    action: id && <NoticeButton aria-disabled={pending || undefined} aria-busy={pending} title={signIn ? `Sign in to ${need.server}` : `Connect ${need.server} again`}
      onClick={() => { if (!pending) actions.connectors.connect(id) }}>
      <StableLabel pending={pending} label={signIn ? <><LogIn size={12} aria-hidden="true" />Sign in</> : <><RefreshCw size={12} aria-hidden="true" />Try again</>}
        pendingLabel={<><Loader2 size={12} className="animate-spin" aria-hidden="true" />Wait…</>} />
    </NoticeButton>
  }
}

function accountStep(step: Extract<PluginNeedStep, { kind: 'github_account' }>, signIn: GithubSignIn): StepContent {
  const row = accountRow(step.reconnect ? 'reconnect' : 'sign_in', signIn)
  if (signIn.phase.kind !== 'pending') return { text: row.text, title: row.title, action: row.action }
  const code = signIn.phase.userCode
  return {
    // The code comes first, so the line may truncate after it; its copy button stands outside the cut.
    text: <GithubCodeSentence code={code} copyButton={null} />,
    title: row.title,
    action: <>
      <CopyCodeButton code={code} />
      <NoticeButton onClick={signIn.cancel}><X size={12} aria-hidden="true" />Cancel</NoticeButton>
    </>
  }
}

function stepContent(step: PluginNeedStep, actions: StepActions): StepContent {
  if (step.kind === 'mcp') return mcpStep(step, actions)
  if (step.kind === 'github_account') return accountStep(step, actions.signIn)
  if (step.kind === 'github_access') {
    const repos = step.repositories.map(repoName).join(', ')
    const failure = actions.access.error(step.owner)
    const names = step.repositories.map(repoName)
    const said = names.length === 1 ? `\`${names[0]}\` needs access on GitHub.` : `\`${names[0]}\` and ${names.length - 1} more need access on GitHub.`
    return {
      text: failure ?? <FindingText text={said} />,
      title: failure ?? `Cinna’s GitHub app needs access to ${repos}. Allow access opens GitHub, where you choose the repositories Cinna may use.`,
      action: <NoticeButton title={`Allow access to ${repos}`} onClick={() => actions.access.open(step.owner)}>
        <ExternalLink size={12} aria-hidden="true" />Allow access
      </NoticeButton>
    }
  }
  const { need, ready } = step
  return {
    text: <FindingText text={`Choose the \`${need.role}\` repository.`} />,
    title: [`Choose the ${need.role} repository.`, need.description].filter(Boolean).join(' '),
    action: <NoticeButton aria-disabled={!ready || undefined} title={ready ? `Choose the ${need.role} repository` : 'Sign in to GitHub first'}
      onClick={() => { if (ready) actions.onChoose(step) }}>
      <FolderGit2 size={12} aria-hidden="true" />Choose…
    </NoticeButton>
  }
}

function noteText(note: PluginNeedNote): string {
  if (note.kind === 'mcp_blocked') return `\`${note.need.server}\` is not available. ${note.need.message ?? ''}`.trim()
  if (note.kind === 'unsupported_host') return `The \`${note.need.role}\` repository is not on GitHub, so Cinna can’t connect it for you.`
  return `The agent’s owner chooses the \`${note.need.role}\` repository.`
}

/** One plugin's setup, worked out for this render. */
interface PluginChecklist extends ChecklistState {
  needs: PluginNeedsDto
  lines: ReturnType<typeof checklistLines>
}

function Checklist({ checklist, folder, credentialSetup, actions }: {
  checklist: PluginChecklist
  folder: LocalAgentDto
  credentialSetup: ComposerCredentialSetup
  actions: StepActions
}): React.JSX.Element {
  return (
    // Many steps scroll in here, so the panel never grows over the chat.
    <ul data-plugin-steps={checklist.plugin} aria-label={`Setup of ${checklist.plugin}`} className="max-h-[10.5rem] space-y-1 overflow-y-auto p-0.5">
      {checklist.lines.map(({ step, done }) =>
        done ? <StepLine key={step.key} stepKey={step.key} done text={<FindingText text={doneText(step)} />} title={doneText(step).replaceAll('`', '')} />
        : step.kind === 'credentials'
          ? <PluginCredentialStep key={step.key} folder={folder} plugin={checklist.plugin} setup={credentialSetup}>
              {(content) => <StepLine stepKey={step.key} done={false} {...content} />}
            </PluginCredentialStep>
          : <StepLine key={step.key} stepKey={step.key} done={false} {...stepContent(step, actions)} />
      )}
      {pluginNeedNotes(checklist.needs).map((note, index) => {
        const text = noteText(note)
        return <li key={`note-${index}`} data-plugin-note={note.kind} title={text.replaceAll('`', '')} className="truncate text-[11px] leading-snug text-[var(--color-text-muted)]"><FindingText text={text} /></li>
      })}
    </ul>
  )
}

export interface PluginSetupOptions {
  chatId: string | null
  /** The folder agent the composer sends to; null for any other target. */
  folder: LocalAgentDto | null
  needs: readonly PluginNeedsDto[] | undefined
  /** From `useComposerNotices`, which owns Finish setup and the OAuth sign-ins. */
  credentialSetup: ComposerCredentialSetup | null
  /** The message in which the chat's last, finished turn stopped to wait for setup ({@link setupWaitingSince}); null otherwise. */
  waiting: { id: string } | null
  /** A turn runs, or a message is on its way. */
  busy: boolean
  awaitingSignIn: (providerId: string) => boolean
  /** Sends a message as the user's, through the composer; resolves whether it went. */
  send: (text: string) => Promise<boolean> | boolean
}

/**
 * The checklist rows and the "is ready" rows of the composer, the repository picker they open, and
 * the keys of the GitHub rows that would say the same thing as one of their steps. Every mutation is
 * owned here, so by the composer, which outlives the rows.
 */
export function usePluginSetup({ chatId, folder, needs, credentialSetup, waiting, busy, awaitingSignIn, send }: PluginSetupOptions): {
  notices: ComposerNotice[]
  dialog: ReactNode
  hiddenKeys: ReadonlySet<string>
} {
  const { data: status } = useGithubStatus()
  const signIn = useGithubSignIn(status)
  const connectors = useConnectorRuns()
  const access = useOpenRepoAccess()
  const agentId = folder?.id ?? null
  const profileId = useAuthStore((s) => s.currentUser?.id)
  // Marks are kept per profile and agent: another profile's × is not this one's.
  const holder = agentId ? setupHolder(profileId, agentId) : null
  const picker = useRepositoryPicker(agentId)
  const [sendFailed, setSendFailed] = useState(false)
  const seen = usePluginSetupStore((s) => s.seen)
  const dismissed = usePluginSetupStore((s) => s.dismissed)
  const scope = agentId ? `${chatId ?? 'new'}\n${agentId}` : null
  const readyHere = usePluginSetupStore((s) => (scope ? s.ready[scope] : undefined))
  const outstandingHere = usePluginSetupStore((s) => (scope ? s.outstanding[scope] : undefined))
  const github = githubSignInState(status)
  const waitingId = waiting?.id ?? null

  const checklists: PluginChecklist[] = !folder || !credentialSetup ? [] : (needs ?? []).map((need) => {
    const missing = skillsLackingCredentials(folder, [pluginSettleKey(need.plugin)])[0]?.missing ?? []
    const current: ChecklistStep[] = [
      ...(missing.length > 0 ? [{ kind: 'credentials' as const, key: 'credentials' as const, slots: missing.map((slot) => slot.slot) }] : []),
      ...pluginNeedSteps(need, github)
    ]
    const key = setupKey(holder!, need.plugin)
    const lines = checklistLines(need, current, seen[key] ?? [])
    const left = lines.filter((line) => !line.done).length
    return {
      plugin: need.plugin, needs: need, lines, left, steps: lines.map((line) => line.step),
      // A state that could not be read counts as ready; a connector still connecting is not known to be.
      complete: left === 0 && !need.mcp.some((server) => server.pending),
      // Put away, until a turn that was not waiting then ends waiting for it.
      // Only a waiting message this chat had not met at the ×; a chat that did not see it knows its own first.
      shown: left > 0 && (dismissed[key] === undefined || dismissed[key].back.includes(scope!) ||
        (waiting !== null && scope! in dismissed[key].waiting && waiting.id !== dismissed[key].waiting[scope!]))
    }
  })
  const shown = checklists.filter((checklist) => checklist.shown)

  // Laid out before the paint: the last step's line gives way to "is ready" in one go.
  const loaded = needs !== undefined && credentialSetup !== null
  const signature = JSON.stringify(checklists.map(({ plugin, steps, left, complete, shown: visible }): ChecklistState => ({ plugin, steps, left, complete, shown: visible })))
  useLayoutEffect(() => {
    if (!scope || !holder || !loaded) return
    const store = usePluginSetupStore.getState()
    const rows = JSON.parse(signature) as ChecklistState[]
    store.settle(scope, holder, rows)
    for (const row of rows) {
      if (store.dismissed[setupKey(holder, row.plugin)] === undefined) continue
      if (row.shown) store.bringBack(scope, holder, row.plugin)
      else if (row.left > 0) store.know(scope, holder, row.plugin, waitingId)
    }
  }, [scope, holder, loaded, signature, waitingId])
  useEffect(() => {
    if (!scope || !busy) return
    usePluginSetupStore.getState().clearReady(scope)
    setSendFailed(false)
  }, [scope, busy])
  // An agent's page keeps nothing for the next visit; a chat does.
  useEffect(() => {
    if (!scope || chatId !== null) return
    return () => usePluginSetupStore.getState().forget(scope)
  }, [scope, chatId])
  useEffect(() => setSendFailed(false), [scope])

  const steps = shown.flatMap((checklist) => checklist.lines.filter((line) => !line.done).map((line) => line.step))
  useGithubCheckOnFocus(steps.some((step) => step.kind === 'github_access'))

  const hiddenKeys = new Set(steps.flatMap((step) =>
    step.kind === 'github_account' ? ['github:account'] : step.kind === 'github_access' ? [`github:install:${step.owner.toLowerCase()}`] : []))
  // A checklist that ends in this very render is ready already, so its row is swapped in place, not after the store's turn.
  const ready = scope ? [...new Set([...(readyHere ?? []), ...(outstandingHere ?? [])])].filter((plugin) => checklists.some((checklist) => checklist.plugin === plugin && checklist.left === 0 && checklist.complete)) : []
  // Not while any checklist of the agent has steps left, put away or not: the turn would only meet the same wall.
  const canContinue = ready.length > 0 && chatId !== null && waiting !== null && !busy && checklists.every((checklist) => checklist.left === 0)
  if (canContinue) hiddenKeys.add('github:resolved')

  if (!folder || !scope || !holder || !credentialSetup) return { notices: [], dialog: picker.dialog, hiddenKeys }
  const store = usePluginSetupStore.getState()

  const readyRow = (plugin: string, index: number): ComposerNotice => {
    // One Continue, however many plugins came to an end.
    const go = canContinue && index === 0
    const tail = go && sendFailed ? ' The message couldn’t be sent yet.' : ''
    return {
      key: `plugin-setup:${plugin}`, tone: 'accent', panelLabel: 'Plugin setup', icon: Check, singleLine: true,
      text: <span data-plugin-ready={plugin}><FindingText text={`\`${plugin}\` is ready.${tail}`} /></span>,
      title: `${plugin} is ready.${tail}${go ? ` Continue sends “${PLUGIN_SETUP_CONTINUE_MESSAGE}” to this chat.` : ''}`,
      onDismiss: () => store.clearReady(scope, plugin), dismissLabel: go ? 'Dismiss without sending' : 'Dismiss',
      action: go ? <NoticeButton title={`Send “${PLUGIN_SETUP_CONTINUE_MESSAGE}”`} onClick={() => {
        void Promise.resolve(send(PLUGIN_SETUP_CONTINUE_MESSAGE)).then((sent) => {
          if (!sent) { setSendFailed(true); return }
          store.clearReady(scope)
          // One answer is enough: the same turn is not asked to go on twice.
          useGithubNoticeStore.getState().clearResolved(`${chatId}\n${folder.id}`)
        }, () => setSendFailed(true))
      }}>
        <ArrowRight size={12} aria-hidden="true" />Continue
      </NoticeButton> : undefined
    }
  }

  const row = (checklist: PluginChecklist, index: number): ComposerNotice => {
    const { plugin, left } = checklist
    const sentence = `\`${plugin}\` needs ${left === 1 ? 'one more step' : `${left} more steps`}.`
    return {
      key: `plugin-setup:${plugin}`, tone: 'warning', icon: ListChecks, singleLine: true,
      text: <span data-plugin-setup-row={plugin}><FindingText text={sentence} /></span>,
      title: sentence.replaceAll('`', ''),
      detailsName: `Steps of ${plugin}`,
      // Several checklists would push the box off a short window: only the first opens by itself.
      detailsOpen: index === 0,
      details: <Checklist checklist={checklist} folder={folder} credentialSetup={credentialSetup} actions={{
        agentId: folder.id, signIn, connectors, awaitingSignIn, access,
        onChoose: (step) => picker.open(plugin, step.need)
      }} />,
      onDismiss: () => store.dismiss(scope, holder, plugin, waiting?.id ?? null), dismissLabel: `Dismiss the setup of ${plugin}`
    }
  }
  // One row per plugin, in checklist order: a plugin that finishes keeps its place.
  const order = checklists.map((checklist) => checklist.plugin)
  const rows = [
    ...shown.map((checklist, index) => ({ plugin: checklist.plugin, notice: row(checklist, index) })),
    ...ready.map((plugin, index) => ({ plugin, notice: readyRow(plugin, index) }))
  ].sort((a, b) => order.indexOf(a.plugin) - order.indexOf(b.plugin))
  return { notices: rows.map((entry) => entry.notice), dialog: picker.dialog, hiddenKeys }
}
