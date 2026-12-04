import { useState } from 'react'
import { Trash2, ChevronDown, Wrench, Shield, Unlink, Power } from 'lucide-react'
import { useUpsertMcpProvider, useDeleteMcpProvider, useConnectMcp, useDisconnectMcp } from '../../hooks/useMcp'
import { AnimatedCollapse } from '../ui/AnimatedCollapse'
import { switchThumbClass, switchTrackClass } from '../ui/SwitchTrack'
import { mcpHealth } from './mcpPresentation'
import { DeleteMcpProviderDialog } from './DeleteMcpProviderDialog'
import { formatEnvVars, parseEnvVars } from '../../utils/envVars'
import { AddonRow, agentSwitchName } from '../agents/local/AddonRow'
import { EnvSlotFields } from '../agents/local/AddonPickerDetail'
import { CredentialStatusGlyph } from './CredentialRow'
import { SettingsBadge, SettingsButton, SettingsIconButton, SettingsSwitch } from './SettingsLayout'
import { STDIO_RUNTIME_TEXT } from '../../../../shared/stdioRuntimeText'
import { useAddonPolicy } from '../../hooks/useAddonDirectory'

/** "A", "A and B", "A, B and C". */
function listOf(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

export const MCP_CARD_TEXT = {
  fromPlugin: (title: string | undefined) => (title ? `From ${title}` : 'From a plugin'),
  fromPluginTitle: 'A plugin on an agent added it; it goes when the plugin is removed from the agent’s Addons tab',
  /** The plugins' shared remote connector: one title, else how many. */
  fromPlugins: (titles: readonly string[]) => (titles.length === 1 ? `From ${titles[0]}` : titles.length > 1 ? `From ${titles.length} plugins` : 'From a plugin'),
  /** The user's own connector that plugins use. */
  usedByPlugins: (titles: readonly string[]) => (titles.length === 1 ? `Used by ${titles[0]}` : titles.length > 1 ? `Used by ${titles.length} plugins` : 'Used by a plugin'),
  /** The tooltip: the plugins named when there are several, then the agents they are on. */
  sharedTitle: (titles: readonly string[], agents: readonly string[], removal: boolean): string =>
    (titles.length > 1 ? `Plugins: ${listOf(titles)}. ` : '') +
    (agents.length > 0 ? `One sign-in shared by the plugins on ${listOf(agents)}.` : 'One sign-in shared by your agents’ plugins.') +
    (removal && agents.length > 0 ? ' Removed when the last of those plugins is removed.' : '')
} as const

interface MCPProviderCardProps {
  provider: {
    id: string
    name: string
    transportType: string
    command?: string
    args?: string[]
    url?: string
    env?: Record<string, string>
    enabled: boolean
    hasAuth: boolean
    authType: string
    status: string
    tools: Array<{ name: string; description: string }>
    error?: string
    /** A plugin owns it: only its settings values, sign-in and on/off are editable. */
    managedBy?: string
    /** The owning plugin's title (the sharing plugins' titles, joined), when main sends it; the badge says "From a plugin" otherwise. */
    managedByTitle?: string
    /** The plugins' shared remote connector: the agents that use it, named in the badge's tooltip. */
    managedByAgents?: string[]
    /** The shared connector: the plugins that use it (the badge names one, counts several). */
    managedByTitles?: string[]
    /** The user's own connector that plugins use: their titles and the agents' names. */
    usedByTitles?: string[]
    usedByAgents?: string[]
    /**
     * Its settings whose values main keeps to itself (a plugin's connector, or
     * a local one made from a directory entry), with whether each has one: the
     * form asks one password field per name instead of KEY=VALUE text.
     */
    envSlots?: Array<{ name: string; hasValue: boolean }>
  }
  /**
   * Set where the card lists a connector attached to an agent (its Addons
   * tab): the card is drawn as one of that tab's addon rows (`AddonRow`),
   * and offers Detach instead of Delete — the connector itself stays in
   * Settings → MCP. The toggle and the edit form behave as in Settings.
   * Detach asks first, inside the card (as a skill row's Remove does);
   * `pending` while it runs, and a refusal is the card's last line (rule 6).
   */
  detach?: { onDetach: () => void; pending?: boolean; error?: string | null }
  /**
   * With `detach`, on an agent's Addons tab: the card's switch is this
   * **agent's** (the connector stays attached; off, no session of the agent
   * is offered it), not the connector's own, which stays in Settings → MCP.
   * While the connector is switched off on this computer the card keeps its
   * warning glyph and offers **Turn on**, which flips the connector's own
   * switch, so the user is never stuck. `off`: the title line reads muted.
   * `estimate`: what it puts in front of the model, on the title line. A
   * failed switch is the card's last line (rule 6).
   */
  agentSwitch?: {
    on: boolean
    pending?: boolean
    onToggle: () => void
    error?: string | null
    estimate?: { label: string; tooltip: string | null } | null
  }
}

export function MCPProviderCard({ provider, detach, agentSwitch }: MCPProviderCardProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  // The agent tab's "Turn on on this computer" icon, clicked: its slot keeps its width until the
  // pointer leaves the actions, so the row's expand toggle never slides under the pointer (rule 1).
  const [turnOnHeld, setTurnOnHeld] = useState(false)
  const [name, setName] = useState(provider.name)
  const [transportType, setTransportType] = useState(provider.transportType)
  const [command, setCommand] = useState(provider.command ?? '')
  const [args, setArgs] = useState((provider.args ?? []).join(' '))
  const [url, setUrl] = useState(provider.url ?? '')
  const [envStr, setEnvStr] = useState(formatEnvVars(provider.env))
  // Typed values for `envSlots`, never prefilled — empty keeps the stored value.
  const [slotValues, setSlotValues] = useState<Record<string, string>>({})
  const slots = provider.envSlots ?? []
  const [authType, setAuthType] = useState(provider.authType === 'bearer' ? 'bearer' : 'oauth')
  // Never prefilled with the stored token — write-only, left blank to keep it.
  const [bearerToken, setBearerToken] = useState('')
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [confirmingDetach, setConfirmingDetach] = useState(false)

  const upsert = useUpsertMcpProvider()
  const deleteMcp = useDeleteMcpProvider()
  const connectMcp = useConnectMcp()
  const disconnectMcp = useDisconnectMcp()

  // One glyph and tone for a connector wherever it is listed (rule 13).
  const statusGlyph = <CredentialStatusGlyph health={mcpHealth(provider)} />

  const statusLabel =
    provider.status === 'awaiting-auth'
      ? 'Waiting for authorization...'
      : provider.status === 'error'
        ? provider.error ?? 'Error'
        : undefined

  // Local edits diverge from the persisted record. The toggle bypasses the
  // form (it only flips `enabled`) so when the form is dirty we freeze the
  // toggle to avoid silently overwriting the user's in-progress changes.
  const isDirty =
    name !== provider.name ||
    transportType !== provider.transportType ||
    command !== (provider.command ?? '') ||
    args !== (provider.args ?? []).join(' ') ||
    url !== (provider.url ?? '') ||
    envStr !== formatEnvVars(provider.env) ||
    Object.values(slotValues).some((value) => value !== '') ||
    authType !== (provider.authType === 'bearer' ? 'bearer' : 'oauth') ||
    bearerToken.trim() !== ''

  // A plugin's connector: what it runs is the plugin's, shown but not editable.
  const managed = !!provider.managedBy

  const handleSave = (): void => {
    // With slots, every name is sent (a name left out is dropped); an empty value keeps the stored one.
    const envObj =
      slots.length > 0 ? Object.fromEntries(slots.map((slot) => [slot.name, slotValues[slot.name] ?? ''])) : parseEnvVars(envStr)
    const saved = (): void => {
      setBearerToken('')
      setSlotValues({})
    }

    if (managed) {
      // The stored command and args exactly as they are (never re-split on spaces); only the values change.
      upsert.mutate(
        {
          id: provider.id,
          name: provider.name,
          transportType: provider.transportType,
          command: provider.command,
          args: provider.args,
          url: provider.url,
          env: envObj,
          enabled: provider.enabled,
          authType: provider.authType === 'bearer' ? 'bearer' : 'oauth',
          bearerToken: bearerToken.trim() || undefined
        },
        { onSuccess: saved }
      )
      return
    }

    upsert.mutate(
      {
        id: provider.id,
        name,
        transportType,
        command: transportType === 'stdio' ? command : undefined,
        args: transportType === 'stdio' ? args.split(/\s+/).filter(Boolean) : undefined,
        url: transportType !== 'stdio' ? url : undefined,
        env:
          transportType === 'stdio' && Object.keys(envObj).length > 0 ? envObj : undefined,
        enabled: provider.enabled,
        authType: transportType !== 'stdio' ? (authType as 'oauth' | 'bearer') : undefined,
        bearerToken: bearerToken.trim() || undefined
      },
      { onSuccess: saved }
    )
  }

  const handleToggle = (): void => {
    upsert.mutate({
      id: provider.id,
      name: provider.name,
      transportType: provider.transportType,
      command: provider.command,
      args: provider.args,
      url: provider.url,
      env: provider.env,
      enabled: !provider.enabled
    })
  }

  // Refused by the admin's policy: while it still forbids local servers Reconnect could only repeat the refusal,
  // so none is offered; once it allows them, Reconnect clears a refusal recorded in a race with the change.
  // Needs Node.js or Docker keeps it, as the retry once the runtime is installed.
  const stdioAllowed = useAddonPolicy().data?.stdioMcp !== false
  const policyBlocked = provider.status === 'error' && provider.error === STDIO_RUNTIME_TEXT.policy && !stdioAllowed

  const handleReconnect = (): void => {
    connectMcp.mutate(provider.id)
  }

  const handleDisconnect = (): void => {
    disconnectMcp.mutate(provider.id)
  }

  const inputClass =
    'w-full bg-[var(--color-bg)] text-[var(--color-text)] px-2.5 py-1.5 rounded-md text-[14px] border border-[var(--color-border)] focus:border-[var(--color-accent)] focus:outline-none'

  // This switch is the connector's own, for every agent on this computer (a plugin row's is per agent).
  const toggleTitle = isDirty
    ? 'Save or discard your edits first'
    : provider.enabled
      ? `Turn off ${provider.name} on this computer`
      : `Turn on ${provider.name} on this computer`
  const toggle = (
    <button
      onClick={(e) => { e.stopPropagation(); if (!isDirty) handleToggle() }}
      disabled={isDirty}
      title={toggleTitle}
      role="switch"
      aria-checked={provider.enabled}
      aria-label={provider.enabled ? `Turn off ${provider.name}` : `Turn on ${provider.name}`}
      className={`${switchTrackClass(provider.enabled)} ${isDirty ? 'opacity-50 cursor-not-allowed' : ''}`}
    >
      <div className={switchThumbClass(provider.enabled)} />
    </button>
  )

  const form = (
        <AnimatedCollapse open={expanded}>
          <div className="border-t border-[var(--color-border)] px-4 py-3 space-y-2.5">
            <div>
              <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">Name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} readOnly={managed} className={inputClass} />
            </div>

            <div>
                <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">Transport</label>
                <select value={transportType} onChange={(e) => setTransportType(e.target.value)} disabled={managed} className={inputClass}>
                  <option value="stdio">stdio</option>
                  <option value="sse">SSE (deprecated)</option>
                  <option value="streamable-http">Streamable HTTP</option>
                </select>
            </div>

            {transportType === 'stdio' ? (
              <>
                <div>
                  <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">Command</label>
                  <input value={command} onChange={(e) => setCommand(e.target.value)} readOnly={managed} placeholder="e.g., npx" className={inputClass} />
                </div>
                <div>
                  <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">Arguments</label>
                  <input value={args} onChange={(e) => setArgs(e.target.value)} readOnly={managed} placeholder="space separated" className={inputClass} />
                </div>
                {slots.length > 0 ? (
                  <div role="group" aria-label={`Settings for ${provider.name}`}>
                    <p className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">Settings</p>
                    <EnvSlotFields stacked idPrefix={`mcp-card-${provider.id}-env`} slots={slots} values={slotValues} onChange={setSlotValues} />
                  </div>
                ) : (
                  <div>
                    <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">Env Vars (KEY=VALUE per line)</label>
                    <textarea
                      value={envStr}
                      onChange={(e) => setEnvStr(e.target.value)}
                      rows={2}
                      placeholder="API_KEY=xxx"
                      className={`${inputClass} resize-none font-mono`}
                    />
                  </div>
                )}
              </>
            ) : (
              <>
                <div>
                  <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">URL</label>
                  <input value={url} onChange={(e) => setUrl(e.target.value)} readOnly={managed} placeholder="https://mcp.example.com" className={inputClass} />
                </div>
                <div>
                  <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">
                    Authentication
                  </label>
                  <div className="flex gap-1 rounded-md border border-[var(--color-border)] p-0.5">
                    {(['oauth', 'bearer'] as const).map((t) => (
                      <button
                        key={t}
                        disabled={managed}
                        onClick={() => setAuthType(t)}
                        className={`flex-1 px-2 py-1 rounded text-[13px] font-medium transition-colors ${
                          authType === t
                            ? 'bg-[var(--color-accent)] text-white'
                            : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]'
                        }`}
                      >
                        {t === 'oauth' ? 'OAuth' : 'Bearer Token'}
                      </button>
                    ))}
                  </div>
                </div>
                {authType === 'bearer' && (
                  <div>
                    <label className="block text-[12px] text-[var(--color-text-muted)] mb-0.5">
                      Bearer Token
                    </label>
                    <input
                      type="password"
                      value={bearerToken}
                      onChange={(e) => setBearerToken(e.target.value)}
                      placeholder={
                        provider.hasAuth
                          ? 'Leave blank to keep the current token'
                          : "Paste the server's access token"
                      }
                      className={inputClass}
                    />
                  </div>
                )}
              </>
            )}

            <div className="flex justify-end gap-2">
              {provider.status === 'connected' ? (
                <button
                  onClick={handleDisconnect}
                  className="px-3 py-1.5 rounded-md text-[14px] font-medium border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
                >
                  Disconnect
                </button>
              ) : provider.status !== 'awaiting-auth' && !policyBlocked ? (
                <button
                  onClick={handleReconnect}
                  disabled={connectMcp.isPending}
                  className="min-w-[120px] px-3 py-1.5 rounded-md text-[14px] font-medium border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors disabled:opacity-50"
                >
                  {connectMcp.isPending ? 'Connecting...' : 'Reconnect'}
                </button>
              ) : null}

              <button
                onClick={handleSave}
                className="px-3 py-1.5 rounded-md text-[14px] font-medium bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white transition-colors"
              >
                Save
              </button>
            </div>

            {statusLabel && (
              <p className={`text-[12px] ${
                provider.status === 'awaiting-auth' ? 'text-[var(--color-warning)]' : 'text-[var(--color-danger)]'
              }`}>
                {statusLabel}
              </p>
            )}

            {provider.tools.length > 0 && (
              <div>
                <p className="text-[12px] text-[var(--color-text-muted)] mb-1 flex items-center gap-1">
                  <Wrench size={10} /> {provider.tools.length} tools
                </p>
                <div className="space-y-0.5">
                  {provider.tools.map((tool) => (
                    <div key={tool.name} className="flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-[var(--color-bg)] text-[12px]">
                      <span className="font-mono text-[var(--color-accent)]">{tool.name}</span>
                      <span className="text-[var(--color-text-muted)] truncate">{tool.description}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </AnimatedCollapse>

  )

  // On an agent's Addons tab the card is one row of the tab's single list:
  // the shell every addon shares, with the connector's own toggle, Detach and
  // edit form (ux_rules rule 13). Settings → MCP keeps its own header.
  if (detach) {
    const detachLabel = `Detach ${provider.name} from this agent`
    const switchNameId = `mcp-${provider.id}-agent-switch-name`
    const turnOnLabel = `Turn on ${provider.name} on this computer`
    return (
      <AddonRow
        kind="mcp"
        title={provider.name}
        source={<SettingsBadge title="Set up in Settings → MCP on this computer">On this computer</SettingsBadge>}
        status={statusGlyph}
        dataAttributes={{ 'data-mcp-row': provider.id }}
        expandable={{ expanded, onToggle: () => setExpanded(!expanded) }}
        estimate={agentSwitch?.estimate}
        muted={agentSwitch ? !agentSwitch.on : false}
        actions={
          <div
            className="flex items-center gap-1.5"
            onMouseLeave={() => setTurnOnHeld(false)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTurnOnHeld(false)
            }}
          >
            {agentSwitch ? (
              <>
                {/* Switched off on this computer: the glyph says so, and this turns it back on there. */}
                {!provider.enabled ? (
                  <SettingsIconButton
                    onClick={(event) => {
                      // A keyboard press has no pointer to protect: the slot is not held for it.
                      setTurnOnHeld(event.detail !== 0)
                      handleToggle()
                    }}
                    disabled={upsert.isPending || isDirty}
                    title={turnOnLabel}
                    aria-label={turnOnLabel}
                  >
                    <Power size={14} />
                  </SettingsIconButton>
                ) : (
                  turnOnHeld && (
                    // Turned on: an inert copy of the icon keeps the slot until the pointer leaves.
                    <span aria-hidden data-turn-on-placeholder className="invisible flex">
                      <SettingsIconButton onClick={() => undefined} disabled title="" aria-label="">
                        <Power size={14} />
                      </SettingsIconButton>
                    </span>
                  )
                )}
                <span id={switchNameId} className="sr-only">{agentSwitchName(provider.name)}</span>
                <SettingsSwitch
                  id={`mcp-${provider.id}-agent-switch`}
                  checked={agentSwitch.on}
                  disabled={agentSwitch.pending}
                  onToggle={agentSwitch.onToggle}
                  title={agentSwitch.on ? `Turn ${provider.name} off for this agent` : `Turn ${provider.name} on for this agent`}
                  labelledBy={switchNameId}
                />
              </>
            ) : toggle}
            <SettingsIconButton
              danger
              onClick={() => setConfirmingDetach(true)}
              disabled={detach.pending || confirmingDetach}
              title={detachLabel}
              aria-label={detachLabel}
            >
              <Unlink size={14} />
            </SettingsIconButton>
          </div>
        }
      >
        {form}
        <AnimatedCollapse open={confirmingDetach}>
          <div role="group" aria-label={detachLabel} className="border-t border-[var(--color-border)] px-4 py-3">
            <p className="mb-3 text-[13px]">
              Detach {provider.name} from this agent? The connector stays in Settings → MCP, and other agents keep it.
            </p>
            <div className="flex gap-2">
              <SettingsButton disabled={detach.pending} onClick={detach.onDetach}>
                {detach.pending ? 'Detaching…' : 'Detach'}
              </SettingsButton>
              <SettingsButton disabled={detach.pending} onClick={() => setConfirmingDetach(false)}>
                Cancel
              </SettingsButton>
            </div>
          </div>
        </AnimatedCollapse>
        {detach.error && (
          <p role="alert" className="border-t border-[var(--color-border)] px-4 py-2 text-[13px] text-[var(--color-danger)]">
            {detach.error}
          </p>
        )}
        {agentSwitch?.error && (
          <p role="alert" className="border-t border-[var(--color-border)] px-4 py-2 text-[13px] text-[var(--color-danger)]">
            {agentSwitch.error}
          </p>
        )}
      </AddonRow>
    )
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] overflow-hidden">
      {/* Outside the clickable header: a portal's clicks still bubble up the React tree. */}
      {confirmingDelete && (
        <DeleteMcpProviderDialog
          provider={provider}
          remove={deleteMcp}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}
      <div
        className="flex items-center gap-2 px-4 py-2.5 cursor-pointer hover:bg-[var(--color-bg-hover)] transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        {/* A button, so the keyboard can open the form; its click bubbles to the header. The
            status is the same glyph the agent's Addons tab draws (rule 13), its name the sentence. */}
        <button
          type="button"
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
        >
          <span className="min-w-0 truncate font-medium text-[14px]">{provider.name}</span>
          {managed && (
            <SettingsBadge
              title={provider.managedByAgents ? MCP_CARD_TEXT.sharedTitle(provider.managedByTitles ?? [], provider.managedByAgents, true) : MCP_CARD_TEXT.fromPluginTitle}
            >
              {provider.managedByAgents ? MCP_CARD_TEXT.fromPlugins(provider.managedByTitles ?? []) : MCP_CARD_TEXT.fromPlugin(provider.managedByTitle)}
            </SettingsBadge>
          )}
          {!managed && provider.usedByAgents && (
            <SettingsBadge title={MCP_CARD_TEXT.sharedTitle(provider.usedByTitles ?? [], provider.usedByAgents, false)}>
              {MCP_CARD_TEXT.usedByPlugins(provider.usedByTitles ?? [])}
            </SettingsBadge>
          )}
          {statusGlyph}
        </button>

        {provider.hasAuth && (
          <Shield
            size={12}
            className="text-[var(--color-accent)]"
            aria-label={
              provider.authType === 'bearer' ? 'Bearer token configured' : 'OAuth authenticated'
            }
          />
        )}

        {toggle}

        {/* A plugin's connector goes with its plugin: it is removed from the agent's Addons tab, not here. */}
        {!managed && (
          <button
            onClick={(e) => { e.stopPropagation(); setConfirmingDelete(true) }}
            aria-label={`Delete MCP ${provider.name}`}
            className="p-1 rounded hover:bg-[var(--color-danger)]/20 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] transition-colors"
          >
            <Trash2 size={12} />
          </button>
        )}

        <div className={`p-1 text-[var(--color-text-muted)] transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}>
          <ChevronDown size={12} />
        </div>
      </div>

      {form}
    </div>
  )
}
