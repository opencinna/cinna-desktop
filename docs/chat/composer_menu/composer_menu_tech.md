# Composer `[+]` Menu — Technical Details

## File Locations

### Renderer — components
- `src/renderer/src/components/chat/ComposerPlusMenu.tsx` — the `[+]` button + popover. Owns `open` and `view: 'root' | 'modes' | 'actions'` state, outside-click / Esc close, and the chat-mode sub-view. Purely presentational — all data/handlers arrive via props.
- `src/renderer/src/components/chat/ComposerPlusMenu.tsx` — the popover itself; `PlusCoordinateToggle { coordinating, pending?, onToggle }` is the **Coordinate by <conductor>** row (`role="menuitem"`, `aria-disabled` while pending, reserved `w-3.5` tick slot). Omitted entirely when there is no agent to coordinate.
- `src/renderer/src/components/agents/AgentPickerModal.tsx` — shared card-grid modal (portal-rendered, autofocused search, multi-select). Extended with the `activeFirst` prop for this feature; also used by Jobs (`LocalJobForm`, for agents and connectors; `JobEditForm` for the Cinna agent). The optional `catalogItems` / `installingCatalogId` / `catalogBusy` / `onInstallCatalog` / `catalogError` props render the bottom **Catalog** section (cards in the catalog tile's design with **Install** and a spinner, plus an inline error row; the `CatalogPickerItem` type lives here too).
- `src/renderer/src/components/chat/ChatInput.tsx` — composer host. Renders `ComposerPlusMenu` as the first footer-left element and the `AgentPickerModal` (gated by `capabilityPickerOpen`); wires `pickAttachments`, `chatModeMenu`, and the capability picker.
- `src/renderer/src/components/layout/ChatWorkspace.tsx` — owns new-chat selection state and the chat-mode select handlers; passes `chatModeMenu` to both `ChatInput` instances.

### Renderer — hooks
- `src/renderer/src/hooks/useCapabilityPicker.ts` — builds the picker's `items` / `selectedIds` / `toggle` / `hasCapabilities`. Encapsulates the `@`-mirroring routing (new-chat pending buffers vs active-chat on-demand). Owns its own on-demand read/mutation instances.
- `src/renderer/src/hooks/useCatalogPicker.ts` — backs the **Catalog** section: `catalogPickerItems` over `useCatalogEntries()` (the cached listing, never re-listed from here) keeps the cloud agents with no install and the desktop agents with a team entry and no local copy, never skills. `install(uuid)` hands a cloud agent to the app-wide install store it shares with the catalog dialog and Settings (`catalogInstall.store.ts`, one install at a time across all of them), which runs `catalog.quickInstall` → awaits `agents.syncRemote` → invalidates + `fetchQuery(['agents'])` → finds the new agent (`remoteTargetId === installId`) → calls `onInstalled`; a desktop agent goes to team sharing's `useGetFromLibrary`, whose result names the folder agent. Either way `onInstalled` is wired to `toggleCapability`, so the new agent is selected. Awaiting the sync is the reason it doesn't reuse the fire-and-forget `useRefreshCatalogState`; cache writes stay inside React Query's invalidate/fetch flow rather than a direct `setQueryData`. Returns `error` (surfaced inline in the modal) — only for the item this picker started, never a failure another surface left in the shared store. Skips the setup-status gate the catalog uses. Cinna-only via `useCatalogItems`' gating. See [Inline Catalog Install](../../agents/bundles_catalog/inline_install.md).
- `src/renderer/src/hooks/useAgents.ts` — `useAttachAgentToChat` (promote + add on-demand agent), `useChatOnDemandAgents`, `useRemoveOnDemandAgent`.
- `src/renderer/src/hooks/useMcp.ts` — `useMcpProviders`, `useAddOnDemandMcp`, `useChatOnDemandMcps`, `useRemoveOnDemandMcp`.
- `src/renderer/src/hooks/useChatAttachments.ts` — backs the **Attach files** action (`pick`).
- `src/renderer/src/hooks/useChatModes.ts` / `useDefaultChatMode` — chat-mode list + default for the **Chat mode** sub-menu.

### Removed (folded into this feature)
- `src/renderer/src/components/chat/AgentSelector.tsx` — old new-chat agent dropdown. <!-- nocheck -->
- `src/renderer/src/components/chat/ChatConfigMenu.tsx` — old chat-mode `+` button. <!-- nocheck -->
- `src/renderer/src/components/chat/AttachMenuPopup.tsx` — old right-side attach menu. <!-- nocheck -->

## Key Props / Interfaces

- `PlusActions { improvementRequest?: PlusAction }`, `PlusAction { disabled, reason?, onOpen() }` — the **Actions** sub-menu (`actions` prop). A disabled entry uses `aria-disabled` and `title={reason}` so it keeps its tooltip and focus. `ChatInput` passes it only when `useImprovementTargets` is non-empty; see [Improvement Request](../improvement_requests/improvement_requests_tech.md).
- `ComposerPlusMenu` props: `canAttachFiles`, `uploading`, `onAttachFiles`, `hasCapabilities`, `onOpenCapabilityPicker`, `modeMenu?` (`PlusModeMenu`), `activeModeColor?`.
- `PlusModeMenu` (exported from `ComposerPlusMenu.tsx`): `{ modes, activeId, onSelectMode(mode|null), renderIcon, composeSecondary }`. `onSelectMode(null)` deselects.
- `ChatInput` prop `chatModeMenu?: PlusModeMenu` — forwarded straight to `ComposerPlusMenu.modeMenu`. (Replaced the old `leftSlot` prop.)
- `AgentPickerModal` prop `activeFirst?: boolean` — enables the order snapshot + flat (ungrouped) card grid. Default `false` (Jobs caller unaffected).
- `useCapabilityPicker` args: `{ chatId, enabledAgents, enabledMcps, boundAgent, pendingAgentIds?, pendingMcpIds?, onTogglePendingAgent?, onTogglePendingMcp? }` → returns `CapabilityPicker { items, selectedIds, toggle, hasCapabilities }`.

## Active-First Ordering

Implemented in `AgentPickerModal.tsx`:
- `order: string[]` snapshot state; `selectedIdsRef` holds the live selection so toggling does not resort.
- A `useLayoutEffect` keyed on `[open, capSig, activeFirst]` recomputes the snapshot (stable sort, `selected` first) at open and when the item-set signature changes — runs before paint to avoid a reopen flash.
- `orderedItems` maps the snapshot back to items (appending any items added while open); `grouped` collapses to a single flat section when `activeFirst`.

## IPC Channels

This feature adds **no new IPC channels** — toggles route through existing ones (see the linked docs for signatures):
- On-demand agents/MCPs: `chat:on-demand-agent-add` / `-remove`, `chat:on-demand-mcp-add` / `-remove` — see [On-Demand MCP](../../mcp/on_demand/on_demand.md).
- `chat:set-router` — fired by the **Coordinate by <conductor>** row and by an agent pick that changes a chat's shape. `ChatInput` owns the mutation and calls `mutateAsync(...).catch(setSendError)` rather than a `mutate`-level `onError`, which is dropped if the caller has unmounted and would swallow the only explanation of a refusal. See [Chat Routing](../chat_routing/chat_routing_tech.md).
- New-chat picks are renderer-only buffers flushed at creation — see `src/renderer/src/hooks/useNewChatFlow.ts`.
- Chat-mode application: `chat:update` + `chat:set-mcp-providers` via `ChatWorkspace.handleActiveChatModeChange` — see [Chat Modes](../chat_modes/chat_modes.md).
- Attachments: the `files:*` channels — see [File Attachments](../file_attachments/file_attachments.md).

## State Management

- **New chat** selection lives in `ChatWorkspace`: `pendingAgentIds` (single ordered agent list; primary agent derived as the first for example prompts + comm badge), `pendingMcpIds`, `activeMode`. `togglePendingMcp` / `togglePendingAgent` are true add-or-remove toggles.
- **Active chat** selection is server state read via `useChatOnDemandAgents` / `useChatOnDemandMcps` (React Query); the bound root agent comes from `chatData.agentId`.
- `ComposerPlusMenu` keeps only ephemeral UI state (`open`, `view`).

## Security

No new surface. Capability toggles and mode changes go through pre-existing, ownership-checked IPC handlers in the main process; the renderer never gains direct DB or credential access.
