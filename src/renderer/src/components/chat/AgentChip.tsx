import { createContext, useCallback, useContext, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { AtSign, Blocks, Bot, ChevronRight, FolderOpen, Lock, Paperclip, SquareArrowOutUpRight, Workflow, X } from 'lucide-react'
import { CONTEXT_MENU_ITEM, ContextMenu, useContextMenuAction } from '../ui/ContextMenu'
import { MenuSwitchItem } from '../ui/MenuSwitchItem'
import { MENU_SURFACE } from '../agents/local/OpenInMenu'
import { ContextSubmenuItem } from '../ui/ContextSubmenu'
import { ADDON_KIND } from '../agents/local/AddonRow'
import { addonListItems } from '../agents/local/AgentAddonsTab'
import { ConfirmDialog } from '../dashboards/DashboardDialog'
import { useQuery } from '@tanstack/react-query'
import { useAgentMcpProviders, useChatMcpProviders, useChatOnDemandMcps } from '../../hooks/useMcp'
import { useAddonContextEstimate, useAddonPluginStatus, useAgentAddonOff, useSetAgentAddonOff } from '../../hooks/useAddonDirectory'
import { openAgentTab } from '../../utils/agentNavigation'
import { unwrapIpcError } from '../../utils/ipcError'
import { mcpOffKey, pluginOffKey } from '../../../../shared/addons/agentOff'
import { estimateLabel } from '../../../../shared/addons/contextEstimate'
import { CredentialStatusGlyph } from '../settings/CredentialRow'
import { mcpHealth } from '../settings/mcpPresentation'
import type { CredentialHealth } from '../settings/credentialPresentation'
import type { McpProviderData } from '../../../../preload'
import type { PluginPinStatus } from '../../../../shared/addons/plugins'
import { hasAgentPage, useOpenAgentPage } from '../../hooks/useOpenAgentPage'
import { useLocalAgents, useOpenAgentPath, useOpenAgentUploads } from '../../hooks/useLocalAgents'
import { useVaultLock, useVaultStatus } from '../../hooks/useVault'
import { credentialsLockResultText, useCredentialsUnlocked, useLockCredentialsNow } from '../../hooks/useCredentialsLock'

/**
 * The width range of a chip under the composer (agent and MCP chips alike).
 * At most 12rem, a longer name truncated and whole in its `title`; when the
 * row is short of room the chips shrink, down to 4.5rem — the icon, a few
 * characters and the remove button — and past that the chip strip scrolls
 * (`ChatInput`). The composer's chip row never wraps.
 */
export const agentChipClass = 'shrink min-w-[4.5rem] max-w-[12rem]'

/**
 * The hidden Default runtime, which has no identity of its own to colour by:
 * the accent colours. Every agent the user picked — bound or attached,
 * coordinating or not — is in its per-agent hash colour.
 */
export const ACCENT_CHIP = {
  border: 'var(--color-accent)',
  bg: 'color-mix(in oklab, var(--color-accent) 10%, transparent)'
}

/**
 * "Set as Coordinator" for one chip. Absent when the agent already
 * coordinates (or the chip is not an agent the chat could hand the role to).
 */
export interface ChipCoordinatorAction {
  /** Why the item is disabled, shown as a line under it; null when it can be picked. */
  disabledReason: string | null
  /** Rejects with a user-readable reason, which the menu shows in place. */
  onSet: () => unknown
}

/** What a chip's menu (a click, a right-click, Shift+F10) offers. */
export interface AgentChipMenu {
  /** The agent the menu acts on. */
  agent: { id: string; name: string; source?: string | null; enabled?: boolean }
  /** In a chat the user routes, "Address Next Message"; absent for the agent already addressed. */
  address?: () => void
  setCoordinator?: ChipCoordinatorAction
  /**
   * The chat the chip stands in, when there is one (not the new-chat screen
   * or a task page): turning an addon off from the menu says it leaves this
   * chat's session now — unless the connector stays in it anyway, through
   * the chat mode's baseline or an on-demand row, which every agent's
   * session in the chat is handed (`conductorBridge`).
   */
  chat?: { chatId: string }
}

interface AgentChipProps {
  name: string
  /**
   * The agent's per-agent hash colour, the colour it has in the transcript;
   * {@link ACCENT_CHIP} only for the hidden Default runtime.
   */
  colors: { border: string; bg: string }
  /** The chat's coordinator: both sides one pixel heavier, in the chip's own border colour. */
  coordinator?: boolean
  /** In a chat the user routes: the agent the next message goes to. */
  addressed?: boolean
  /** The chip's `title` and accessible name — the role is in it ("Beta — Coordinator"). */
  label: string
  onRemove?: () => void
  /**
   * Opened by a click on the chip (anywhere but its ×), a right-click,
   * Shift+F10 or the ContextMenu key; absent for a chip that is not an agent.
   */
  menu?: AgentChipMenu
  /** In place of the bot: a chat's runtime chip on a runtime mode carries that mode's glyph. */
  icon?: React.ReactNode
}

/**
 * One agent chip under the composer — the bound agent and every attached one
 * are this component (ux_rules §13).
 *
 * Two marks, never meaning the same thing and neither changing the chip's
 * size, so the chips beside it do not slide when either moves (ux_rules §1):
 *
 *  - **Coordinator**: an inset 1px shadow on the left and right, in the chip's
 *    own border colour — the sides read 2px against 1px. A wider border would
 *    widen the chip.
 *  - **Addressed** (`human` chats): a 2px ring in the foreground colour. Not
 *    the agent's colour: two agents can hash to the same preset, and a ring in
 *    the chip's own colour then reads as nothing but a thicker border.
 *
 * Both are box-shadows, composed by Tailwind's shadow and ring layers rather
 * than one overwriting the other.
 */
export function AgentChip({
  name, colors, coordinator, addressed, label, onRemove, menu, icon
}: AgentChipProps): React.JSX.Element {
  const chipRef = useRef<HTMLDivElement>(null)
  const host = useContext(MenuHostContext)
  const local = useChipMenuState()
  const menus = host ?? local

  const openAt = (x: number, y: number, restore: HTMLElement | null): void => {
    if (menu) menus.open({ x, y, anchor: chipRef.current, restore, menu })
  }
  const onContextMenu = (event: MouseEvent<HTMLElement>): void => {
    if (!menu) return
    event.preventDefault()
    // A keyboard-raised contextmenu event carries no pointer position.
    if (event.clientX === 0 && event.clientY === 0) {
      const rect = event.currentTarget.getBoundingClientRect()
      openAt(rect.left, rect.top, document.activeElement as HTMLElement | null)
    } else openAt(event.clientX, event.clientY, null)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!menu || !((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu')) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    openAt(rect.left, rect.top, document.activeElement as HTMLElement | null)
  }

  const style = { color: colors.border, borderColor: colors.border, backgroundColor: colors.bg, '--chip-border': colors.border } as CSSProperties
  const content = (
    <>
      {icon ?? <Bot size={12} className="shrink-0" aria-hidden="true" />}
      {/* No `title` of its own: it would hide the chip's, which carries the role. */}
      <span className="min-w-0 truncate text-[11px] font-medium whitespace-nowrap">{name}</span>
    </>
  )

  return (
    <>
      <div
        ref={chipRef}
        data-coordinator={coordinator || undefined}
        // A label, not text: a click opens the menu, and a drag across the
        // row must not select the names.
        className={`flex items-center gap-1 pl-1.5 ${onRemove ? 'pr-1' : 'pr-2'} py-1 rounded-lg border select-none ${agentChipClass} transition-shadow${
          coordinator ? ' shadow-[inset_1px_0_0_var(--chip-border),inset_-1px_0_0_var(--chip-border)]' : ''
        }${addressed ? ' ring-2 ring-[var(--color-text)]' : ''}`}
        style={style}
        title={label}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
      >
        {menu ? (
          <button
            type="button"
            onClick={(event) => {
              // Enter or Space raise a click with no pointer position.
              if (event.detail === 0) {
                const rect = event.currentTarget.getBoundingClientRect()
                openAt(rect.left, rect.top, event.currentTarget)
              } else openAt(event.clientX, event.clientY, null)
            }}
            aria-label={label}
            aria-haspopup="menu"
            // `cursor-pointer` explicitly: preflight gives every `button` a
            // default cursor, so a chip that is a control looked exactly as
            // inert as one that is not.
            className="flex flex-1 items-center gap-1 min-w-0 rounded cursor-pointer
              hover:bg-black/10 [[data-theme=light]_&]:hover:bg-black/5 transition-colors
              focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
          >
            {content}
          </button>
        ) : content}
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="shrink-0 ml-0.5 p-0.5 rounded hover:bg-black/10 [[data-theme=light]_&]:hover:bg-black/5 transition-colors"
            aria-label={`Remove agent ${name}`}
          >
            <X size={11} />
          </button>
        )}
      </div>
      {!host && local.element}
    </>
  )
}

interface ChipMenuRequest {
  x: number
  y: number
  anchor: HTMLElement | null
  /** Where focus goes back on close: the focused chip control, for a menu opened from the keyboard. */
  restore: HTMLElement | null
  menu: AgentChipMenu
}

/** One of the agent's addons the chip menu's Addons view turns off, asked first. */
export interface AddonTurnOff {
  agent: { id: string; name: string }
  /** The switch key: `plugin:<name>` or `mcp:<id>`. */
  key: string
  kind: 'plugin' | 'mcp'
  name: string
  /** It leaves a live session of this chat now (else the copy says only what changes from now on). */
  inSession: boolean
}

/** The confirm's copy: what leaves now, what at the next session, and where it comes back (ux_rules rule 5). */
export const ADDON_TURN_OFF_TEXT = {
  title: (name: string, agent: string) => `Turn off ${name} for ${agent}?`,
  mcp: 'It leaves this chat’s session now and stays off in every future session with this agent. Turn it back on in the agent’s Settings → Addons.',
  // The connectors follow at once (live sessions re-list their tools); skills, commands and hooks are
  // handed to the engine when a session is built, so they go with the next one — as the per-part switches.
  plugin: 'Its connectors leave this chat’s session now; its skills and commands are gone from the next session. It stays off for this agent until you turn it back on in the agent’s Settings → Addons.',
  // No chat yet (the new-chat screen, a task page), or a connector the chat keeps through its mode or an on-demand row.
  mcpLater: 'It stays off in every session with this agent from now on. Turn it back on in the agent’s Settings → Addons.',
  pluginLater: 'It stays off in every session with this agent from now on. Its skills and commands go from the next session. Turn it back on in the agent’s Settings → Addons.',
  confirm: 'Turn off',
  pending: 'Turning off…',
  failed: 'It could not be turned off.'
} as const

function useChipMenuState(): { open: (request: ChipMenuRequest) => void; element: ReactNode } {
  const [request, setRequest] = useState<ChipMenuRequest | null>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  // Turning an addon off: asked in a dialog held here, so it outlives the menu that asked (rule 5).
  const [turningOff, setTurningOff] = useState<AddonTurnOff | null>(null)
  const open = useCallback((next: ChipMenuRequest) => {
    restoreRef.current = next.restore
    setRequest(next)
  }, [])
  const close = useCallback(() => {
    setRequest(null)
    restoreRef.current?.focus({ preventScroll: true })
    restoreRef.current = null
  }, [])
  const askTurnOff = useCallback((item: AddonTurnOff) => {
    setTurningOff(item)
    setRequest(null)
  }, [])
  const element = (
    <>
      {request && (
        <AgentChipContextMenu x={request.x} y={request.y} anchor={request.anchor} menu={request.menu} onClose={close} onTurnOff={askTurnOff} />
      )}
      {turningOff && <TurnOffAddonDialog key={`${turningOff.agent.id}|${turningOff.key}`} item={turningOff} onDone={() => setTurningOff(null)} />}
    </>
  )
  return { open, element }
}

/**
 * The confirm for turning one of the agent's addons off from its chip menu.
 * It owns the switch, and closes on success only; while it runs, Escape, an
 * outside click and Cancel do nothing; a refusal is its last line (rules 5, 6).
 */
function TurnOffAddonDialog({ item, onDone }: { item: AddonTurnOff; onDone: () => void }): React.JSX.Element {
  const setAgentOff = useSetAgentAddonOff()
  const [error, setError] = useState<string | null>(null)
  const confirm = (): void => {
    if (setAgentOff.isPending) return
    setError(null)
    setAgentOff
      .mutateAsync({ agentId: item.agent.id, key: item.key, off: true })
      .then((result) => {
        if (result.ok) onDone()
        else setError(result.message || ADDON_TURN_OFF_TEXT.failed)
      })
      .catch((err) => setError(unwrapIpcError(err, ADDON_TURN_OFF_TEXT.failed)))
  }
  return (
    <ConfirmDialog
      title={ADDON_TURN_OFF_TEXT.title(item.name, item.agent.name)}
      body={
        item.kind === 'plugin'
          ? item.inSession ? ADDON_TURN_OFF_TEXT.plugin : ADDON_TURN_OFF_TEXT.pluginLater
          : item.inSession ? ADDON_TURN_OFF_TEXT.mcp : ADDON_TURN_OFF_TEXT.mcpLater
      }
      // Undone in place with the same switch: not a destructive step.
      tone="neutral"
      confirmLabel={ADDON_TURN_OFF_TEXT.confirm}
      pendingLabel={ADDON_TURN_OFF_TEXT.pending}
      pending={setAgentOff.isPending}
      error={error}
      onConfirm={confirm}
      onClose={() => {
        if (!setAgentOff.isPending) onDone()
      }}
    />
  )
}

const MenuHostContext = createContext<{ open: (request: ChipMenuRequest) => void } | null>(null)

/**
 * Holds the chips' right-click menu above the chips themselves. "Set as
 * Coordinator" moves the picked chip optimistically — an attached chip becomes
 * the bound one — which unmounts the chip it was opened on; the menu has to
 * outlive it to show a failure in place (ux_rules §6). Without a host, a chip
 * keeps its own menu.
 */
export function AgentChipMenuHost({ children }: { children: ReactNode }): React.JSX.Element {
  const { open, element } = useChipMenuState()
  const [value] = useState(() => ({ open }))
  return (
    <MenuHostContext.Provider value={value}>
      {children}
      {element}
    </MenuHostContext.Provider>
  )
}

/** The Addons submenu's surface: its own width, room for a name, its size line and the switch. */
const ADDONS_SUBMENU_SURFACE = MENU_SURFACE.replace('w-56', 'w-60')

/** The Addons submenu's lines. */
export const CHIP_ADDONS_TEXT = {
  item: 'Addons',
  none: 'No addons',
  add: 'Add addons',
  turnedOff: (n: number) => `Show ${n} turned off`
} as const

/**
 * An addon's connection state for its menu item, when it is not connected:
 * the connector's own, or a plugin's first on connector that is not — the
 * glyph and sentence its Addons tab card shows (`mcpHealth`). Null when fine.
 */
function chipAddonHealth(
  item: { kind: 'plugin'; plugin: PluginPinStatus } | { kind: 'mcp'; provider: McpProviderData },
  providers: readonly McpProviderData[] | undefined
): CredentialHealth | null {
  const candidates =
    item.kind === 'mcp'
      ? [item.provider]
      : item.plugin.mcpServers.flatMap((server) => {
          const found = !server.disabled && server.mcpProviderId ? providers?.find((p) => p.id === server.mcpProviderId) : undefined
          return found ? [found] : []
        })
  for (const provider of candidates) {
    const health = mcpHealth(provider)
    if (health.tone !== 'ok') return health
  }
  return null
}

/**
 * The agent's on addons, for the chip menu: its plugins and the connectors
 * the user attached (a plugin's own connectors go with it), plugins first and
 * then connectors, each by name; and how many are off. Read from the same
 * queries the Addons tab reads.
 */
function useChipAddons(agentId: string | null): {
  on: Array<{ key: string; kind: 'plugin' | 'mcp'; name: string; mcpProviderId: string | null; connectorIds: string[]; health: CredentialHealth | null }>
  off: number
  loaded: boolean
} {
  const { data: ids } = useAgentMcpProviders(agentId)
  // The connectors' names, from the list Settings → MCP and the chips read (`useMcpProviders`), only for a folder agent.
  const { data: providers } = useQuery({ queryKey: ['mcp-providers'], queryFn: () => window.api.mcp.list(), enabled: !!agentId })
  const pluginStatus = useAddonPluginStatus(agentId, { passive: true })
  const status = pluginStatus.data
  const agentOff = useAgentAddonOff(agentId)
  const offKeys = agentOff.data
  const items = addonListItems(ids, providers, undefined, status?.ok ? status.plugins : [])
  const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  const plugins = items.flatMap((item) =>
    item.kind === 'plugin'
      ? [{ key: pluginOffKey(item.plugin.name), kind: 'plugin' as const, name: item.title, off: item.plugin.off === true, mcpProviderId: null, connectorIds: item.plugin.mcpServers.flatMap((server) => (!server.disabled && server.mcpProviderId ? [server.mcpProviderId] : [])), health: chipAddonHealth(item, providers) }]
      : []
  )
  const connectors = items.flatMap((item) =>
    item.kind === 'mcp'
      ? [{ key: mcpOffKey(item.provider.id), kind: 'mcp' as const, name: item.title, off: !!offKeys?.has(mcpOffKey(item.provider.id)), mcpProviderId: item.provider.id, connectorIds: [], health: chipAddonHealth(item, providers) }]
      : []
  )
  const all = [...plugins.sort(byName), ...connectors.sort(byName)]
  return {
    on: all.filter((item) => !item.off).map(({ off: _off, ...rest }) => rest),
    off: all.filter((item) => item.off).length,
    // Every read the count depends on is in (or has failed), so "Addons N" is drawn once, never moving.
    loaded:
      ids !== undefined &&
      providers !== undefined &&
      (status !== undefined || pluginStatus.isError) &&
      (offKeys !== undefined || agentOff.isError)
  }
}

function AgentChipContextMenu({
  x, y, anchor, menu, onClose, onTurnOff
}: {
  x: number
  y: number
  anchor: HTMLElement | null
  menu: AgentChipMenu
  onClose: () => void
  /** Ask to turn one of the agent's addons off: the host closes the menu and opens the confirm. */
  onTurnOff: (item: AddonTurnOff) => void
}): React.JSX.Element {
  const { busy, error, run } = useContextMenuAction(onClose)
  const openAgentPage = useOpenAgentPage()
  const openAgentPath = useOpenAgentPath()
  const openAgentUploads = useOpenAgentUploads()
  // A folder agent is one the folder scan lists — membership, as the Chats
  // list's Open Folder asks it, rather than another branch on the id's kind.
  const { data: folders } = useLocalAgents()
  const { agent, setCoordinator } = menu
  const reason = setCoordinator?.disabledReason ?? null
  const reasonId = useId()
  const folder = folders?.agents.find((item) => item.id === agent.id)
  // A vault agent's folder is inside its VM: Open Agent Folder and Open Uploads
  // could only fail. It offers Lock now instead, while its vault is open.
  const isVault = agent.source === 'vault' || !!folder?.vault
  const isFolder = !!folder && !isVault
  const { data: vaultStatus } = useVaultStatus(isVault ? agent.id : null)
  const vaultState = vaultStatus?.state ?? folder?.vault?.state ?? null
  const canLock = isVault && vaultState === 'unlocked'
  const lock = useVaultLock()
  // Credentials Lock: a folder agent whose credentials are unlocked right now can be locked from here.
  const credentialsUnlocked = useCredentialsUnlocked(isFolder ? agent.id : null)
  const lockCredentials = useLockCredentialsNow()
  // Addons: a cascading submenu beside this menu, which stays open.
  const addons = useChipAddons(isFolder ? agent.id : null)
  // Read with the menu, so the sizes are in by the time the submenu opens.
  const { data: estimates } = useAddonContextEstimate(isFolder ? agent.id : null)
  // The connectors this chat keeps whatever the agent's switches say: its mode's baseline and on-demand rows.
  const chatId = isFolder ? (menu.chat?.chatId ?? null) : null
  const { data: chatBaseline } = useChatMcpProviders(chatId)
  const { data: chatOnDemand } = useChatOnDemandMcps(chatId)
  const keptInChat = new Set([...(chatBaseline ?? []).map((link) => link.mcpProviderId), ...(chatOnDemand ?? []).map((row) => row.mcpProviderId)])
  const openAddonsTab = (): void => {
    openAgentTab(agent.id, 'addons')
    onClose()
  }
  return (
    <ContextMenu x={x} y={y} anchor={anchor} label={`Agent ${agent.name}`} error={error} onClose={onClose}>
      {menu.address && (
        <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} disabled={busy}
          onClick={() => { menu.address?.(); onClose() }}>
          <AtSign size={12} aria-hidden="true" />Address Next Message
        </button>
      )}
      {setCoordinator && (
        <>
          <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM}
            disabled={busy || !!reason}
            aria-describedby={reason ? reasonId : undefined}
            onClick={() => void run(async () => setCoordinator.onSet(), 'Could not change the coordinator.')}>
            <Workflow size={12} aria-hidden="true" />Set as Coordinator
          </button>
          {/* Visible, not a `title`: the arrow keys skip a disabled item, so a
              tooltip on it is out of the keyboard's reach. There from the
              menu's first frame, so nothing below it moves. */}
          {reason && (
            <p id={reasonId} className="-mt-1 pb-1.5 pl-7 pr-2 text-[10px] leading-snug text-[var(--color-text-muted)]">
              {reason}
            </p>
          )}
        </>
      )}
      {/* What the chip does in this chat, then where the agent lives. */}
      {(menu.address || setCoordinator) && (hasAgentPage(agent) || isFolder) && (
        <div role="separator" className="my-1 border-t border-[var(--color-border)]" />
      )}
      {hasAgentPage(agent) && (
        <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} disabled={busy}
          onClick={() => { openAgentPage(agent); onClose() }}>
          <SquareArrowOutUpRight size={12} aria-hidden="true" />Go to Agent
        </button>
      )}
      {isFolder && (
        <ContextSubmenuItem
          label={`Addons for ${agent.name}`}
          disabled={busy}
          surfaceClassName={ADDONS_SUBMENU_SURFACE}
          trigger={
            <>
              <Blocks size={12} aria-hidden="true" />
              <span className="flex-1">{CHIP_ADDONS_TEXT.item}</span>
              {/* The space joins the count to the name for a screen reader ("Addons 3"); flex hides it. */}
              {addons.loaded && <>{' '}<span className="text-[var(--color-text-muted)]">{addons.on.length}</span></>}
              <ChevronRight size={12} aria-hidden="true" className="text-[var(--color-text-muted)]" />
            </>
          }
        >
          {addons.on.map((item) => {
            const Icon = ADDON_KIND[item.kind].icon
            const size = estimateLabel(estimates?.get(item.key))
            return (
              <MenuSwitchItem
                key={item.key}
                label={item.name}
                checked
                icon={<Icon size={12} aria-hidden="true" className="shrink-0" />}
                description={size ?? undefined}
                status={item.health ? { glyph: <CredentialStatusGlyph health={item.health} size={12} />, label: item.health.label } : undefined}
                onToggle={() =>
                  onTurnOff({
                    agent: { id: agent.id, name: agent.name },
                    key: item.key,
                    kind: item.kind,
                    name: item.name,
                    // A connector the chat keeps through its mode or an on-demand row does not leave it; a plugin
                    // leaves only when one of its on connectors does (a plugin with none has nothing to leave).
                    inSession:
                      !!chatId &&
                      !(item.kind === 'plugin'
                        ? item.connectorIds.every((id) => keptInChat.has(id))
                        : item.mcpProviderId && keptInChat.has(item.mcpProviderId))
                  })
                }
              />
            )
          })}
          {addons.loaded && addons.on.length === 0 && addons.off === 0 && (
            <p className="px-2 py-1.5 text-xs text-[var(--color-text-muted)]">{CHIP_ADDONS_TEXT.none}</p>
          )}
          {addons.loaded && (addons.off > 0 || addons.on.length === 0) && (
            <>
              {addons.on.length > 0 && <div role="separator" className="my-1 border-t border-[var(--color-border)]" />}
              {/* Opens the agent's Settings → Addons, where the off ones are listed with their switches. */}
              <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} onClick={openAddonsTab}>
                <SquareArrowOutUpRight size={12} aria-hidden="true" />
                {addons.off > 0 ? CHIP_ADDONS_TEXT.turnedOff(addons.off) : CHIP_ADDONS_TEXT.add}
              </button>
            </>
          )}
        </ContextSubmenuItem>
      )}
      {isFolder && (
        <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} disabled={busy}
          onClick={() => void run(() => openAgentPath.mutateAsync({ agentId: agent.id }), 'Could not open the agent folder.')}>
          <FolderOpen size={12} aria-hidden="true" />Open Agent Folder
        </button>
      )}
      {isFolder && (
        <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} disabled={busy}
          onClick={() => void run(() => openAgentUploads.mutateAsync(agent.id), 'Could not open the uploads folder.')}>
          <Paperclip size={12} aria-hidden="true" />Open Uploads
        </button>
      )}
      {isFolder && credentialsUnlocked && (
        <>
          <div role="separator" className="my-1 border-t border-[var(--color-border)]" />
          <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} disabled={busy}
            onClick={() => void run(async () => {
              const result = await lockCredentials.mutateAsync(agent.id)
              if (!result.ok) throw new Error(credentialsLockResultText(result))
            }, 'Could not lock the credentials.')}>
            <Lock size={12} aria-hidden="true" />Lock Credentials Now
          </button>
        </>
      )}
      {canLock && (
        <>
          <div role="separator" className="my-1 border-t border-[var(--color-border)]" />
          <button type="button" role="menuitem" className={CONTEXT_MENU_ITEM} disabled={busy}
            onClick={() => void run(() => lock.mutateAsync(agent.id), 'Could not lock the vault.')}>
            <Lock size={12} aria-hidden="true" />Lock Now
          </button>
        </>
      )}
    </ContextMenu>
  )
}
