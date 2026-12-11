import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowUpCircle, FolderOpen, Loader2, Plug, Trash2 } from 'lucide-react'
import type { McpProviderData } from '../../../../../preload'
import type { AddonNextStep } from '../../../../../shared/addons/directory'
import type { PluginDisabledInput, PluginPinStatus, PluginServerStatus } from '../../../../../shared/addons/plugins'
import { MARKETPLACE_SKILL_TEXT } from '../../../utils/marketplaceSkills'
import { AnimatedCollapse } from '../../ui/AnimatedCollapse'
import { CredentialStatusGlyph } from '../../settings/CredentialRow'
import type { CredentialHealth } from '../../settings/credentialPresentation'
import { mcpHealth } from '../../settings/mcpPresentation'
import { SettingsBadge, SettingsButton, SettingsIconButton, SettingsSwitch } from '../../settings/SettingsLayout'
import { AddonRow, agentSwitchName } from './AddonRow'
import { SlotNeedsLine } from './SkillRow'
import { EMPTY_SETUP_DRAFT, SetupStep, type SetupDraft } from './AddonPickerDetail'
import { ADDONS_KEY } from '../../../hooks/useAddonDirectory'
import { ConnectorTryAgain, PluginRepositories, type PluginNeedsActions } from './PluginRepositories'
import { isOutstanding, type PluginMcpNeedDto, type PluginNeedsDto, type PluginRepoNeedDto } from '../../../../../shared/pluginNeeds'
import { REPO_STATE_TEXT } from '../../../utils/pluginNeedsText'
import { heldByUnavailableAccount, type LocalAgentPluginCredentials, type LocalAgentSkillCredential } from '../../../../../shared/localAgents'

export const PLUGIN_ROW_TEXT = {
  unavailable: 'No longer available to you',
  hooksBlocked: 'Blocked by your admin',
  updateTo: (plugin: string, version: string | null | undefined) =>
    version ? `Update ${plugin} to version ${version}` : `Update ${plugin} to the marketplace’s latest copy`,
  remove: (plugin: string) => `Remove ${plugin}`,
  reveal: (plugin: string) => `Show the files of ${plugin}`,
  agentsDetail: 'Run by Claude',
  removeConfirm: (plugin: string) =>
    `Remove ${plugin} from this agent? It stays in its marketplace; you can add it again. Its skills, commands, hooks and connectors stop being available to this agent in new chats.`,
  removeButton: 'Remove',
  removing: 'Removing…',
  cancel: 'Cancel',
  setUp: 'Set up',
  /** A managed connector's step, as a sentence on its line. */
  need: {
    oauth: 'Needs you to sign in',
    bearer: 'Needs an access token',
    env: 'Needs settings filled in',
    connect: 'Not connected',
    enable: 'Turned off on this computer'
  } satisfies Record<AddonNextStep, string>,
  connectorNeeds: (server: string, need: string) => `${server}: ${need.charAt(0).toLowerCase()}${need.slice(1)}`,
  /** Its credential slots nothing fills yet: the one named, several counted. */
  finishSetup: 'Finish setup',
  finishSetupTitle: (plugin: string) => `Connect the credentials ${plugin} needs`,
  /** Its `.cinna-plugin/plugin.json` is there but declares nothing: why. */
  manifestFile: '.cinna-plugin/plugin.json',
  manifestProblem: (problem: string) => `Could not read .cinna-plugin/plugin.json: ${problem}`,
  ok: 'Every part of it reaches this agent'
} as const

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/**
 * "1 skill · 2 agents · 3 hook events · 1 connector · 2 commands": what the
 * plugin carries, every part counted. A plugin whose hooks file registers no
 * event (or an agents folder main could not name) still says the part as a
 * word ("hooks", "agents"), never "0 hook events".
 */
export function pluginSummary(plugin: PluginPinStatus): string {
  const parts: string[] = []
  if (plugin.skills.length) parts.push(count(plugin.skills.length, 'skill', 'skills'))
  if (plugin.agents.length) parts.push(count(plugin.agents.length, 'agent', 'agents'))
  else if (plugin.hasAgents) parts.push('agents')
  if (plugin.hookEvents.length) parts.push(count(plugin.hookEvents.length, 'hook event', 'hook events'))
  else if (plugin.hasHooks) parts.push('hooks')
  if (plugin.mcpServers.length) parts.push(count(plugin.mcpServers.length, 'connector', 'connectors'))
  if (plugin.commands.length) parts.push(count(plugin.commands.length, 'command', 'commands'))
  return parts.join(' · ')
}

/** One of the row's lines under the summary; `part`: it is a connector's, which its own line says when the row is open. */
export interface PluginIssue {
  tone: 'error' | 'warning'
  text: string
  /** A fragment of `text` drawn as code. */
  code?: string
  part?: boolean
}

function IssueText({ issue }: { issue: PluginIssue }): React.JSX.Element {
  const at = issue.code ? issue.text.indexOf(issue.code) : -1
  if (!issue.code || at < 0) return <>{issue.text}</>
  return (
    <>
      {issue.text.slice(0, at)}
      <code className="rounded bg-[var(--color-bg-tertiary)] px-1.5 py-px font-mono text-[12px]">{issue.code}</code>
      {issue.text.slice(at + issue.code.length)}
    </>
  )
}

/**
 * The plugin's problems, most serious first: what its warning lines say, and
 * what the glyph sums up. Partly compatible is not one: it is a fact of the
 * engine, said in a muted line of its own ({@link pluginFact}).
 */
export function pluginIssues(plugin: PluginPinStatus, providers?: readonly McpProviderData[]): PluginIssue[] {
  const issues: PluginIssue[] = []
  if (plugin.cache === 'failed') issues.push({ tone: 'error', text: plugin.cacheMessage ?? 'The copy on this computer could not be used.' })
  if (plugin.availability === 'unavailable') issues.push({ tone: 'warning', text: PLUGIN_ROW_TEXT.unavailable })
  for (const server of plugin.mcpServers) {
    if (server.disabled) continue
    if (server.blocked) issues.push({ tone: 'warning', part: true, text: PLUGIN_ROW_TEXT.connectorNeeds(server.name, server.blocked) })
    else if (server.setup) issues.push({ tone: 'warning', part: true, text: PLUGIN_ROW_TEXT.connectorNeeds(server.name, PLUGIN_ROW_TEXT.need[server.setup]) })
    else {
      const failed = connectorFailure(server, providers)
      // Refused with the plugin's own cache sentence (its files changed): said once, on the plugin's line above.
      if (failed && !(plugin.cache === 'failed' && failed === plugin.cacheMessage)) issues.push({ tone: 'error', part: true, text: PLUGIN_ROW_TEXT.connectorNeeds(server.name, failed) })
    }
  }
  if (plugin.compatibility.level === 'incompatible') issues.push({ tone: 'warning', text: plugin.compatibility.reason })
  return issues
}

/** A managed connector that is on, needs no step, and whose last connect failed: what its line says; null otherwise. */
function connectorFailure(server: PluginPinStatus['mcpServers'][number], providers: readonly McpProviderData[] | undefined): string | null {
  const provider = server.mcpProviderId ? providers?.find((p) => p.id === server.mcpProviderId) : undefined
  if (!provider) return null
  const health = mcpHealth(provider)
  return health.tone === 'error' ? health.label : null
}

/**
 * The plugin's credential slots that nothing fills (`filled === false`; not judged is not missing), without those an
 * unavailable account holds — the composer's account row tells those.
 */
export function pluginMissingCredentials(credentials: LocalAgentPluginCredentials | null | undefined): LocalAgentSkillCredential[] {
  return credentials?.credentials.filter((slot) => slot.filled === false && !heldByUnavailableAccount(slot)) ?? []
}

/** What this engine leaves out of a partly compatible plugin, as a muted fact; null otherwise. */
export function pluginFact(plugin: PluginPinStatus): string | null {
  return plugin.compatibility.level === 'partly_compatible' ? plugin.compatibility.reason : null
}

/**
 * Whether the plugin counts toward the tab badge's problems: its copy here
 * cannot be used, it is no longer available, or a connector of it that is on
 * needs a step, is blocked, or failed to connect. Partly compatible is a fact of the engine, not
 * something to fix, and does not count. A repository the person still has to choose or open counts (`needs`).
 */
export function pluginHasProblem(plugin: PluginPinStatus, providers?: readonly McpProviderData[], credentials?: LocalAgentPluginCredentials | null, needs?: PluginNeedsDto | null): boolean {
  // Turned off for the agent: nothing of it runs, so nothing of it needs attention.
  if (plugin.off) return false
  return (
    pluginMissingCredentials(credentials).length > 0 ||
    (!!needs && isOutstanding(needs)) ||
    plugin.availability === 'unavailable' ||
    plugin.cache === 'failed' ||
    plugin.mcpServers.some((server) => !server.disabled && (!!server.blocked || !!server.setup || connectorFailure(server, providers) !== null))
  )
}

/** Whether the row goes to the top of the list: a problem, or an Update waiting. */
export function pluginNeedsAttention(plugin: PluginPinStatus, providers?: readonly McpProviderData[], credentials?: LocalAgentPluginCredentials | null, needs?: PluginNeedsDto | null): boolean {
  if (plugin.off) return false
  return plugin.availability === 'update_available' || pluginHasProblem(plugin, providers, credentials, needs)
}

/** The repositories the person still has something to do for: choose one, sign in, allow access. */
export function pluginMissingRepositories(needs: PluginNeedsDto | null | undefined): PluginRepoNeedDto[] {
  return needs?.repositories.filter((need) => need.state === 'needs_sign_in' || need.state === 'needs_reconnect' || need.state === 'needs_access' || (need.state === 'needs_choice' && needs.canChoose)) ?? []
}

function pluginHealth(issues: readonly PluginIssue[], plugin: PluginPinStatus, repositories: readonly PluginRepoNeedDto[]): CredentialHealth {
  const error = issues.find((issue) => issue.tone === 'error')
  if (error) return { tone: 'error', label: error.text }
  if (issues.length > 0) return { tone: 'warning', label: issues.map((issue) => issue.text).join('. ') }
  if (repositories.length > 0) return { tone: 'warning', label: repositories.map((need) => `${need.role}: ${REPO_STATE_TEXT[need.state]}`).join('. ') }
  // Partly compatible is healthy: the glyph says what this engine takes, without a warning.
  return { tone: 'ok', label: pluginFact(plugin) ?? PLUGIN_ROW_TEXT.ok }
}

/** What a plugin row can do, owned by the tab so a verb in flight outlives the row's re-render. */
export interface PluginRowActions {
  /** Update and Remove are not the user's: the agent is shared with them to use only, or its access is not read yet. */
  readOnly: boolean
  busy: 'update' | 'remove' | 'parts' | 'off' | null
  /** Another row's verb is running. */
  locked: boolean
  error: string | null
  confirming: boolean
  onUpdate: () => void
  onAskRemove: () => void
  onCancelRemove: () => void
  onRemove: () => void
  /** Write the pin's `disabled` (each key given replaces the pin's own). */
  onSetDisabled: (disabled: PluginDisabledInput) => void
  /** Show the plugin's copy on this computer in the file manager; a refusal is the row's {@link error}. */
  onReveal: () => void
  /**
   * Turn the plugin off for this agent on this computer, or back on
   * (`addons:set-agent-off`; works on a team agent shared to use only too,
   * so it is offered whatever `readOnly` says). Absent: no switch.
   */
  onSetOff?: (off: boolean) => void
  /**
   * Whether it is off for the agent as the tab knows it: the agent's switches
   * (read before the plugin status catches up), or the value {@link onSetOff}
   * asked for while it runs, so the switch holds it; a refusal puts it back.
   * Absent: `plugin.off`.
   */
  agentOff?: boolean
}

/** A nested connector's in-place form: open or not, and what is typed in it — kept by the row, above its collapse. */
interface ConnectorSetup {
  open: boolean
  draft: SetupDraft
}

const CLOSED_SETUP: ConnectorSetup = { open: false, draft: EMPTY_SETUP_DRAFT }

const noop = (): void => undefined

/** One part of an expanded plugin: its name, what it says, and its switch. */
function PartLine({
  id,
  label,
  detail,
  glyph,
  action,
  checked,
  disabled,
  title,
  onToggle,
  children
}: {
  id: string
  label: React.ReactNode
  detail?: React.ReactNode
  glyph?: React.ReactNode
  /** A verb before the switch. */
  action?: React.ReactNode
  checked: boolean
  disabled: boolean
  title: string
  onToggle: () => void
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <li className="py-1.5">
      <div className="flex min-h-7 items-center gap-2">
        {glyph}
        {/* Names the switch without being its label: a click on the name (opening the row, reading it) never turns the part off. */}
        <span id={`${id}-name`} className="min-w-0 shrink truncate text-[13px] text-[var(--color-text)]">
          {label}
        </span>
        {detail && <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text-muted)]">{detail}</span>}
        {!detail && <span className="flex-1" />}
        {action}
        <SettingsSwitch id={id} checked={checked} disabled={disabled} onToggle={onToggle} title={title} labelledBy={`${id}-name`} />
      </div>
      {children}
    </li>
  )
}

/** A managed connector's line: its state, what it needs, and — for a value or a key — the form in place. */
function ConnectorPart({
  pluginName,
  server,
  provider,
  disabled,
  setup,
  required,
  needsActions,
  onSetup,
  onToggle
}: {
  pluginName: string
  server: PluginServerStatus
  provider: McpProviderData | null
  disabled: boolean
  /** Its form, kept by the row so a collapse loses nothing typed. */
  setup: ConnectorSetup
  /** The plugin's own declaration that it needs this connector, with where it stands; absent otherwise. */
  required?: PluginMcpNeedDto
  needsActions?: PluginNeedsActions
  onSetup: (setup: ConnectorSetup) => void
  onToggle: () => void
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const close = (): void => onSetup(CLOSED_SETUP)
  // Done: the plugin's status (and the directory) say where the connector stands now.
  const done = (): void => {
    close()
    void queryClient.invalidateQueries({ queryKey: ADDONS_KEY })
  }
  const on = !server.disabled
  const step = on && !server.blocked ? server.setup : undefined
  // A step the form can take here: values, a key, a sign-in, or Turn on. A connect is Settings → MCP's.
  const formStep = step === 'env' || step === 'bearer' || step === 'enable' || step === 'oauth' ? step : undefined
  const need = server.blocked ?? (step ? PLUGIN_ROW_TEXT.need[step] : null)
  const health: CredentialHealth | null = !on
    ? null
    : server.blocked
      ? { tone: 'warning', label: server.blocked }
      : step
        ? { tone: 'warning', label: PLUGIN_ROW_TEXT.need[step] }
        : provider
          ? mcpHealth(provider)
          : null
  const id = `plugin-${pluginName}-mcp-${server.name}`
  return (
    <PartLine
      id={id}
      label={
        // The connector glyph the picker gives a connector (AddonRow's Plug), so the line reads as an MCP server.
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Plug size={12} aria-hidden className="shrink-0 text-[var(--color-text-muted)]" />
          <span className="truncate">{server.name}</span>
          {required && <SettingsBadge title={required.description ?? `The plugin needs ${server.name}`}>Required</SettingsBadge>}
        </span>
      }
      action={required?.state === 'error' && required.mcpProviderId && needsActions ? <ConnectorTryAgain name={server.name} providerId={required.mcpProviderId} connectors={needsActions.connectors} /> : undefined}
      glyph={health ? <CredentialStatusGlyph health={health} size={12} /> : <span className="w-3 shrink-0" />}
      detail={
        need ? (
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate" title={need}>{need}</span>
            {formStep && server.mcpProviderId && !setup.open && (
              <button
                type="button"
                onClick={() => onSetup({ ...setup, open: true })}
                aria-label={`Set up ${server.name}`}
                className="shrink-0 font-medium text-[var(--color-accent)] underline-offset-2 hover:underline"
              >
                {PLUGIN_ROW_TEXT.setUp}
              </button>
            )}
          </span>
        ) : (
          server.transport === 'stdio' ? 'Runs on this computer' : 'Remote server'
        )
      }
      checked={on}
      disabled={disabled}
      title={on ? `Turn ${server.name} off for this agent` : `Turn ${server.name} on for this agent`}
      onToggle={onToggle}
    >
      {setup.open && formStep && server.mcpProviderId && (
        <div data-plugin-setup={server.name} className="mt-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2.5">
          <SetupStep
            title={server.name}
            next={formStep}
            mcpProviderId={server.mcpProviderId}
            added
            draft={setup.draft}
            onDraftChange={(draft) => onSetup({ ...setup, draft })}
            onDone={done}
            onDirty={noop}
            onLater={() => onSetup({ ...setup, open: false })}
            onMoved={done}
          />
        </div>
      )}
    </PartLine>
  )
}

/**
 * One pinned marketplace plugin on the Addons tab, in the {@link AddonRow}
 * shell every addon shares (ux_rules rule 13): the kind, its title, its
 * version, the marketplace badge and the status glyph, with Update (when the
 * marketplace has a newer snapshot), Reveal (its copy on this computer) and
 * Remove as icon actions. A line says what it carries ("2 skills · 3 hook
 * events · 1 connector"), and its problems follow — no longer available, a
 * connector that needs a value, a copy on this computer that was changed —
 * below the parts when it is open, so a switch never moves when a line goes.
 * A connector's own problem is its line inside the open row, not a second
 * one under it.
 *
 * Expanded, each part has its switch, which writes the pin's `disabled`:
 * every skill, every managed connector — nested here, never a row of its own,
 * with the in-place form for a value or a key it still needs, whose input
 * outlives a collapse — and the hooks, whose switch is disabled with "Blocked
 * by your admin" when the admin forbids plugin hooks. Commands and agents are
 * listed; they have no switch of their own.
 */
export function PluginRow({
  plugin,
  providers,
  actions,
  estimate,
  credentials,
  needs,
  needsActions,
  onFinishSetup
}: {
  plugin: PluginPinStatus
  /** Settings → MCP's connectors, for each managed connector's live state. */
  providers: readonly McpProviderData[] | undefined
  actions: PluginRowActions
  /** What it puts in front of the model up front, on the title line; nothing when unknown. */
  estimate?: { label: string; tooltip: string | null } | null
  /** Its entry in the agent's `pluginCredentials` (delivered plugins only); absent otherwise. */
  credentials?: LocalAgentPluginCredentials | null
  /** The repositories and connectors it declares (`plugin-needs:list`); absent for a plugin that declares none. */
  needs?: PluginNeedsDto | null
  needsActions?: PluginNeedsActions
  /** Opens the agent's Finish setting up dialog; offered beside a credential slot nothing fills. */
  onFinishSetup?: () => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [setups, setSetups] = useState<Record<string, ConnectorSetup>>({})
  const title = plugin.title || plugin.name
  const problem = credentials?.problem ? PLUGIN_ROW_TEXT.manifestProblem(credentials.problem) : null
  const issues: PluginIssue[] = [...pluginIssues(plugin, providers), ...(problem ? [{ tone: 'warning' as const, text: problem, code: PLUGIN_ROW_TEXT.manifestFile }] : [])]
  const missing = pluginMissingCredentials(credentials)
  const missingTitle = missing.map((slot) => `${slot.slot} (${slot.type})${slot.description ? ` — ${slot.description}` : ''}`).join('\n')
  const repositories = pluginMissingRepositories(needs)
  // Open, the Repositories group says each one's state: the Needs line keeps to credentials then.
  const listedRepositories = expanded ? [] : repositories
  const needsTitle = [missingTitle, ...listedRepositories.map((need) => `${need.role}: ${REPO_STATE_TEXT[need.state]}`)].filter(Boolean).join('\n')
  // Open, a connector says its own problem on its line: the row does not say it again.
  const shownIssues = expanded ? issues.filter((issue) => !issue.part) : issues
  const fact = pluginFact(plugin)
  const summary = pluginSummary(plugin)
  const update = plugin.availability === 'update_available'
  const off = actions.agentOff ?? plugin.off === true
  // Off for the agent, its parts' switches wait: turning one would change nothing it runs.
  const partsLocked = actions.busy !== null || actions.locked || actions.readOnly || off
  const switchNameId = `plugin-${plugin.name}-agent-switch-name`
  const offSkills = plugin.skills.filter((skill) => skill.disabled).map((skill) => skill.name)
  const offServers = plugin.mcpServers.filter((server) => server.disabled).map((server) => server.name)
  const toggled = (list: string[], name: string): string[] => (list.includes(name) ? list.filter((item) => item !== name) : [...list, name])
  const adminHooks = plugin.hooksBlockedByPolicy

  return (
    <AddonRow
      kind="plugin"
      title={title}
      version={plugin.version ? MARKETPLACE_SKILL_TEXT.version(plugin.version) : null}
      dataAttributes={{ 'data-plugin-row': plugin.name, 'data-plugin-availability': plugin.availability }}
      source={
        <SettingsBadge title={MARKETPLACE_SKILL_TEXT.fromTitle(plugin.marketplaceName)}>{MARKETPLACE_SKILL_TEXT.from(plugin.marketplaceName)}</SettingsBadge>
      }
      status={<CredentialStatusGlyph health={pluginHealth(issues, plugin, repositories)} />}
      expandable={{ expanded, onToggle: () => setExpanded((open) => !open) }}
      estimate={estimate}
      muted={off}
      actions={
        <>
          {missing.length > 0 && onFinishSetup && (
            <SettingsButton onClick={onFinishSetup} title={PLUGIN_ROW_TEXT.finishSetupTitle(title)}>
              {PLUGIN_ROW_TEXT.finishSetup}
            </SettingsButton>
          )}
          {!actions.readOnly && update && (
            <SettingsIconButton
              onClick={actions.onUpdate}
              disabled={actions.busy !== null || actions.locked || actions.confirming}
              title={PLUGIN_ROW_TEXT.updateTo(title, plugin.latestVersion)}
              aria-label={PLUGIN_ROW_TEXT.updateTo(title, plugin.latestVersion)}
            >
              {actions.busy === 'update' ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <ArrowUpCircle size={14} />}
            </SettingsIconButton>
          )}
          {plugin.cache === 'ready' && (
            <SettingsIconButton onClick={actions.onReveal} title={PLUGIN_ROW_TEXT.reveal(title)} aria-label={PLUGIN_ROW_TEXT.reveal(title)}>
              <FolderOpen size={14} />
            </SettingsIconButton>
          )}
          {!actions.readOnly && (
            <SettingsIconButton
              danger
              onClick={actions.onAskRemove}
              disabled={actions.busy !== null || actions.locked || actions.confirming}
              title={PLUGIN_ROW_TEXT.remove(title)}
              aria-label={PLUGIN_ROW_TEXT.remove(title)}
            >
              <Trash2 size={14} />
            </SettingsIconButton>
          )}
          {actions.onSetOff && (
            <>
              <span id={switchNameId} className="sr-only">{agentSwitchName(title)}</span>
              <SettingsSwitch
                id={`plugin-${plugin.name}-agent-switch`}
                checked={!off}
                disabled={actions.busy !== null || actions.locked}
                onToggle={() => actions.onSetOff?.(!off)}
                title={off ? `Turn ${title} on for this agent` : `Turn ${title} off for this agent`}
                labelledBy={switchNameId}
              />
            </>
          )}
        </>
      }
      subline={
        // Off for the agent is the title line's badge, not this line: toggling never grows or shrinks the row.
        (summary || fact || missing.length > 0 || listedRepositories.length > 0) && (
          <div className="-mt-1 px-4 pb-2.5">
            {summary && (
              <p data-plugin-summary className="truncate text-[13px] text-[var(--color-text-secondary)]">
                {summary}
              </p>
            )}
            {fact && (
              <p data-plugin-fact className="truncate text-[13px] text-[var(--color-text-muted)]" title={fact}>
                {fact}
              </p>
            )}
            {(missing.length > 0 || listedRepositories.length > 0) && (
              // The Skills row's Needs line itself: the slots as code with their glyphs, +N. Finish setup is the title line's first action.
              <div className="-mx-4 -mb-2.5 mt-1">
                <SlotNeedsLine
                  dataAttr="data-plugin-credentials"
                  slots={missing}
                  title={needsTitle}
                  others={listedRepositories.map((need) => ({ name: need.role, label: REPO_STATE_TEXT[need.state] }))}
                />
              </div>
            )}
          </div>
        )
      }
    >
      <AnimatedCollapse open={expanded}>
        <div data-plugin-parts className="space-y-2 border-t border-[var(--color-border)] px-4 py-2.5">
          {plugin.skills.length > 0 && (
            <section aria-label={`Skills of ${title}`}>
              <h4 className="text-[12px] font-medium text-[var(--color-text-muted)]">Skills</h4>
              <ul>
                {plugin.skills.map((skill) => (
                  <PartLine
                    key={skill.name}
                    id={`plugin-${plugin.name}-skill-${skill.name}`}
                    label={skill.name}
                    detail={!skill.disabled && skill.reason ? <span className="text-[var(--color-warning)]" title={skill.reason}>{skill.reason}</span> : undefined}
                    checked={!skill.disabled}
                    disabled={partsLocked}
                    title={skill.disabled ? `Turn ${skill.name} on for this agent` : `Turn ${skill.name} off for this agent`}
                    onToggle={() => actions.onSetDisabled({ skills: toggled(offSkills, skill.name) })}
                  />
                ))}
              </ul>
            </section>
          )}
          {plugin.mcpServers.length > 0 && (
            <section aria-label={`Connectors of ${title}`}>
              <h4 className="text-[12px] font-medium text-[var(--color-text-muted)]">Connectors</h4>
              <ul>
                {plugin.mcpServers.map((server) => (
                  <ConnectorPart
                    key={server.name}
                    pluginName={plugin.name}
                    server={server}
                    provider={providers?.find((p) => p.id === server.mcpProviderId) ?? null}
                    disabled={partsLocked}
                    setup={setups[server.name] ?? CLOSED_SETUP}
                    required={needs?.mcp.find((need) => need.server === server.name)}
                    needsActions={needsActions}
                    onSetup={(setup) => setSetups((all) => ({ ...all, [server.name]: setup }))}
                    onToggle={() => actions.onSetDisabled({ mcpServers: toggled(offServers, server.name) })}
                  />
                ))}
              </ul>
            </section>
          )}
          {needs && needsActions && <PluginRepositories title={title} needs={needs} actions={needsActions} />}
          {plugin.commands.length > 0 && (
            <p className="text-[13px] text-[var(--color-text)]">
              <span className="mr-1.5 text-[12px] font-medium text-[var(--color-text-muted)]">Commands</span>
              {plugin.commands.map((command, index) => (
                <span key={command}>
                  {index > 0 && ', '}
                  <code className="rounded bg-[var(--color-bg-tertiary)] px-1.5 py-px font-mono text-[12px] text-[var(--color-text-secondary)]">/{command}</code>
                </span>
              ))}
            </p>
          )}
          {plugin.hasAgents && (
            <p data-plugin-agents className="text-[13px] text-[var(--color-text)]">
              <span className="mr-1.5 text-[12px] font-medium text-[var(--color-text-muted)]">Agents</span>
              {plugin.agents.map((agent, index) => (
                <span key={agent}>
                  {index > 0 && ', '}
                  <code className="rounded bg-[var(--color-bg-tertiary)] px-1.5 py-px font-mono text-[12px] text-[var(--color-text-secondary)]">{agent}</code>
                </span>
              ))}
              <span className={`${plugin.agents.length ? 'ml-1.5 ' : ''}whitespace-nowrap text-[12px] text-[var(--color-text-muted)]`}>{PLUGIN_ROW_TEXT.agentsDetail}</span>
            </p>
          )}
          {plugin.hasHooks && (
            <section aria-label={`Hooks of ${title}`}>
              <ul>
                <PartLine
                  id={`plugin-${plugin.name}-hooks`}
                  label="Hooks"
                  detail={adminHooks ? PLUGIN_ROW_TEXT.hooksBlocked : !plugin.hooksDisabled && plugin.hooksReason ? plugin.hooksReason : undefined}
                  checked={!plugin.hooksDisabled && !adminHooks}
                  disabled={partsLocked || adminHooks}
                  title={adminHooks ? PLUGIN_ROW_TEXT.hooksBlocked : plugin.hooksDisabled ? `Turn the hooks of ${title} on` : `Turn the hooks of ${title} off`}
                  onToggle={() => actions.onSetDisabled({ hooks: !plugin.hooksDisabled })}
                >
                  {plugin.hookEvents.length > 0 && (
                    <p data-plugin-hook-events title={plugin.hookEvents.join(', ')} className="truncate pl-0.5 text-[12px] text-[var(--color-text-muted)]">
                      {plugin.hookEvents.join(', ')}
                    </p>
                  )}
                </PartLine>
              </ul>
            </section>
          )}
        </div>
      </AnimatedCollapse>
      {shownIssues.length > 0 && (
        <ul data-plugin-issues className="space-y-0.5 border-t border-[var(--color-border)] px-4 py-2 text-[13px]">
          {shownIssues.map((issue) => (
            <li key={issue.text} className={issue.tone === 'error' ? 'text-[var(--color-danger)]' : 'text-[var(--color-warning)]'}>
              <IssueText issue={issue} />
            </li>
          ))}
        </ul>
      )}
      <AnimatedCollapse open={actions.confirming}>
        <div role="group" aria-label={PLUGIN_ROW_TEXT.remove(title)} className="border-t border-[var(--color-border)] px-4 py-3">
          <p className="mb-3 text-[13px]">{PLUGIN_ROW_TEXT.removeConfirm(title)}</p>
          <div className="flex gap-2">
            <SettingsButton disabled={actions.busy === 'remove'} onClick={actions.onRemove}>
              {actions.busy === 'remove' ? PLUGIN_ROW_TEXT.removing : PLUGIN_ROW_TEXT.removeButton}
            </SettingsButton>
            <SettingsButton disabled={actions.busy === 'remove'} onClick={actions.onCancelRemove}>
              {PLUGIN_ROW_TEXT.cancel}
            </SettingsButton>
          </div>
        </div>
      </AnimatedCollapse>
      {actions.error && (
        <p role="alert" className="border-t border-[var(--color-border)] px-4 py-2 text-[13px] text-[var(--color-danger)]">
          {actions.error}
        </p>
      )}
    </AddonRow>
  )
}
