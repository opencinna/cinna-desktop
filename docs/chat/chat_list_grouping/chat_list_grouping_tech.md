# Chats List Grouping: Technical Details

## File Locations

- Shared contract: `src/shared/chatListSummary.ts` — `ChatListSummary.with.modeId`, the one field grouping added to the summary.
- Main: `src/main/services/chatListSummary.ts:buildChatListSummaries()` — sets `modeId` on the `mode` variant.
- Renderer — pure logic: `src/renderer/src/components/chat/chatGroups.ts`; the Active block's test reuses `unreadResultIndicator` from `src/renderer/src/components/ui/runResultIndicators.ts`.
- Renderer — components: `src/renderer/src/components/chat/ChatList.tsx` (`ChatList`, `GroupChatsMenu`, `usePointerOnList`), `src/renderer/src/components/chat/ChatGroupHeader.tsx` (`ChatGroupHeader`, `StartChatButton`), `WhoIcon` exported from `src/renderer/src/components/chat/ChatItemTooltip.tsx`.
- Renderer — state: `src/renderer/src/stores/ui.store.ts`; `src/renderer/src/stores/chat.store.ts` (`activeChatId`, `isStreaming`) for the Active block; the `renaming` flag in `src/renderer/src/components/chat/chatDragContext.ts`; the one-shot consumer in `src/renderer/src/components/layout/ChatWorkspace.tsx`.
- Shared with other surfaces: `usePopover('right')` from `src/renderer/src/components/ui/usePopover.ts`, `MENU_ITEM` from `src/renderer/src/components/ui/menuClasses.ts`.

## Database Schema

None. Grouping is computed in the renderer from the chat list, the summaries and the agent and mode lists.

## IPC Channels

No new channel. `chat:list` (polled) and `chat:list-summaries` (unpolled) as in [Chat Row Summary](../chat_row_summary/chat_row_summary_tech.md#ipc-channels); `modeId` rides on the latter. The fallback lists come from the existing `useAgents`, `useChatModes` and `useLocalAgents` queries.

## Services & Key Methods

`chatGroups.ts` is pure — `now` is a parameter — so the sidebar only renders its result.

- `dateBucket(date, now)` — local-midnight difference, rounded (DST), `<= 0` today, `1` yesterday, `<= 7` last week, else previous.
- `chatWho(chat, summary, fallback)` — `{ key, who }`. With a summary: `agent:<agentId>`, `mode:<modeId ?? name>`, else `none` with the name "Chat". Without one: the chat's `agentId` in `fallback.agents` unless that row is a `conductor`, then its `modeId` in `fallback.modes`, then `none`. The `?? name` is reachable only for a mode summary without an id, which main no longer produces.
- `chatDate(chat, summary, ranAt?)` — `summary.lastMessageAt`, else the row's `updatedAt`; or `ranAt`, when the list last saw the chat running, if later. `ChatList` keeps `ranAt` per chat in a ref for the session (stamped `now` for every chat with `activeRunId` or the streaming open chat); a newer summary simply outdates the entry.
- `groupChats(chats, summaries, fallback, { byAgent, byDate, ranAt? }, now)` — `ChatGrouping`: `flat`, `date` (day groups under the parent key `DATE_ONLY_PARENT` = `all`) or `who` (each with `dates` when `byDate`). Pinned chats are dropped first — `pinnedChats()` draws them — and the rest sorted by `listRank` (dragged place, else `updatedAt`); inside a day by `dayRank(chat, summary, ranAt?)` (dragged place, else `chatDate`); `ranAt` reaches both through `byDay`. Who groups are then sorted by their most recent chat's `updatedAt`, ignoring dragged places; days keep their fixed order and the bucket always comes from `chatDate`. The rank functions are in [Chats List Order](../chat_list_order/chat_list_order_tech.md#rank-arithmetic-chatgroupsts).
- `groupKeysOf(grouping, chatId)` — the keys that must be open to show a chat, outermost first.
- `canStartChat(who, agents, folderAgents)` — true for `mode` and `none`; for an agent, a non-conductor row in `agents` that is `enabled`, and whose `folderAgents` entry, if any, is not refused a turn by `folderReadinessBlocksTurn` — so a folder that only fails validation can still start a chat, and an unparseable manifest, a duplicate id or `contract_too_new` cannot. It deliberately never reads the agent's `source`: a folder row is always enabled and only folder agents are in `folderAgents`, and a branch on `source` would trip the kind-branch ratchet.

### Group keys

| Group | Key |
| --- | --- |
| Agent | `agent:<agentId>` |
| Chat mode | `mode:<modeId>` |
| Plain | `none` |
| Day | `<parentKey>\|<bucket>` — `all\|today` with no who level, `agent:a1\|yesterday` inside one |
| Pinned block | `pinned` (`PINNED_GROUP`), default open |

Open/closed state is a map from these keys to the user's choice (`true` = closed), which is why a day collapses per parent. A key with no entry follows `chatGroupCollapsedByDefault(group, siblings)`: closed only for the `previous` bucket with more than one day at its level. A click stores the opposite of what is drawn, so it overrides the default either way.

## Renderer Components

- `ChatList` — computes `groupChats` in a `useMemo` over the list, summaries, fallback lists and both switches, with `new Date()` taken inside it. The memo is not a cache in practice: every one-second poll yields a new `chats` array (its `Date` fields defeat TanStack's structural sharing), which is also what moves Today at midnight. Pinned is drawn before the grouping, and each row also gets its innermost group key and a drop handler ([Chats List Order](../chat_list_order/chat_list_order_tech.md#chatlist)). Rows get a running `index` in drawn order, so a group opening or closing above a row changes its index and closes its open tooltip (see [ChatItem](../chat_row_summary/chat_row_summary_tech.md#chatitem)). Collapsed groups render their header only, plus the peek below.
- Peek — `peek(place, list, underWho)` in `ChatList`, called where a closed group would draw nothing: the who group (with `place` the open chat's day key when it has day groups, so the row keeps the element it has when the group is open), Pinned (`PINNED_GROUP`), and a closed day. It draws `list` rows that are `selectedChatId` (`activeChatId`) or `heldPeek`, as `ChatItem` with `peeked`, no `dragGroup`/`onDropChat`, inside the open group's own wrapper so opening or closing remounts nothing (a closed who group with days is the exception and remounts). `heldPeek` is set in render when `selectedChatId` changes while `pointerIn.inside`, `menuOpen` or `renaming`, and cleared when all three are off. `scrollPeekFor` (set to the new open chat, initially the current one) feeds `ChatItem`'s `scrollIntoView`/`onScrolled`, which calls `scrollIntoView({ block: 'nearest' })` once; an effect clears it when the list and summaries are loaded and nothing was drawn peeked. `ChatItem` with `peeked` does not consume `revealChatId`, so a reveal waits until the groups the reveal effect expands draw the row in place.
- Reveal — an effect on `revealChatId` and the grouping calls `expandChatGroups(groupKeysOf(...))`, or `[PINNED_GROUP]` for a pinned chat. It does not clear the request; the `ChatItem` that shows itself does, as before.
- `GroupChatsMenu` — its trigger is `opacity-0` unless the Chats header (`group/chats-header`) is hovered, it has `focus-visible`, or the menu is open. `usePopover('right')`, portaled to `body`, `role="menu"` with four `MenuSwitchItem` rows (`menuitemcheckbox`, the shared `SwitchTrack` at the right) — Group by Agent, Group by Date, then a `role="separator"` Show Active group and Show Drafts group. A pick toggles without closing. Keyboard: the first item is focused once the popover is positioned, ArrowUp/ArrowDown wrap over all three, Escape closes and refocuses the trigger.
- `ChatGroupHeader` — the whole row toggles on click; an inner `button[data-chat-group]` carries `aria-expanded` and is named by its visible label. There is no count. A who group has a fixed 16 px trailing slot holding the `StartChatButton` when `available`; the button is always in the DOM at `opacity-0`, shown by `group-hover/header` or `focus-visible`. A day group has no slot.
- `StartChatButton` — stops propagation (no toggle), then `setActiveView('chat')`, `setPendingAgentId(agentId)` for an agent or `setPendingModeId(modeId ?? NO_CHAT_MODE)` otherwise, `setSidebarTab('chats')`, `setActiveJobId(null)`.
- `WhoIcon` — exported with a `className` prop (default `mt-0.5`, the tooltip's alignment) so the header and the tooltip draw the same icon. For an agent it passes `useChosenAgentColor()(who.agentId)` to `AgentTypeIcon`, so a chosen color tints both.
- Row dot — `ChatList`'s `agentColorOf(chat)` is the chosen color (`useChosenAgentColor('fill')`, the raw preset hex in both themes) of `summaries[chat.id].with.agentId ?? chat.agentId`. `rows`, `byList` and `days` take an `underWho` flag, passed `true` only from the who branch, which withholds it; the Active block, Pinned, flat and date-only rows pass it to `ChatItem`'s `agentColor`, drawn as a 4 px dot absolutely positioned in the row's left padding (`left-[3px]`), out of the flow. See [Agent Colors — Technical Details](../../agents/agents/agent_colors_tech.md).

### The Active block

Described in [the Active block](active_block.md). All in `ChatList`, with the membership test and ordering pure in `chatGroups.ts`:

- `isActiveChat(chat, streamingChatId)` — `activeRunId` set, or `chat.id === streamingChatId` (the chat store's `activeChatId` while `isStreaming`), or `unreadResultIndicator(lastRunResult, running)` non-null. The row computes its icon from the same two inputs (`ChatItem`: `isRunning`, `unreadResultIndicator`), which is what keeps block and icon in agreement; change one and change the other. `ActivityChat` is `GroupableChat` plus the two optional list fields.
- `settleActiveIds(shown, active)` — ids still active keep their order; the rest are sorted by `listRank` and put in front.
- `activeIds` is component state, recomputed **during render** — `settleActiveIds` over `chats.filter(isActiveChat)` minus the chat on screen (`activeChatId` while `activeView === 'chat'`) unless it is already in `activeIds`, or `[]` while `chatShowActive` is off — and set only when the result differs, and only when `!pointerIn.inside && !menuOpen && !renaming`. While any of the three holds, the previous ids stand. `activeRows` maps the ids back to current chat objects (so icons stay live and a deleted chat simply drops out); `listed` is `chats` minus those, and it is `listed`, not `chats`, that feeds `groupChats` and `pinnedChats`.
- `usePointerOnList()` — `inside` is set by a document `mousemove` listener: true only when that very native event was the last one the scroller's React `onMouseMove` recorded. React events bubble through portals, so a row's portaled `ChatRowMenu` or tooltip counts as on the list. `mouseout` with no `relatedTarget` (leaving the window) and window `blur` set it false. Enter/leave on the list was not used: an element unmounting under a still pointer fires no leave — the same reasoning as `useSidebarHoverDock` ([App Shell](../../ui/app_shell/app_shell_tech.md#sidebar-docking)).
- Rename hold — `ChatItem` sets the context's `renaming` true while its own rename input is open (effect with cleanup). `menuOpen` is the existing row-menu flag from [Chats List Order](../chat_list_order/chat_list_order_tech.md#chatdragcontextts).
- Rows — `role="group"` `aria-label="Active"`, a `Zap` icon and a 10 px label, rows indented `pl-3`, a bottom border. `ChatItem` gets `summary`, `index` (counted first, so the running `position` covers it) and `folderAgentId`, but no `dragGroup` or `onDropChat`, which makes it neither a drag source nor a drop target.
- Reveal on leaving — a click on a row of the Active or Drafts block records `openedFromBlock` through `ChatItem`'s `onOpen` prop, just before it selects the chat. An effect on `selectedChatId` clears the ref whenever the selected chat is not the recorded one, so any other open (a row below, a task page, the list mounting over an already open chat, e.g. back from Settings) is not counted. An effect on `activeIds` and `draftIds` compares the two lists together with the previous ones (`blocksBefore`): if `openedFromBlock` just left both, is still the chat store's `activeChatId` and is still in `chats`, it clears the ref and calls `setRevealChatId`; the existing reveal effect then expands `groupKeysOf` (or Pinned) and the row scrolls and outlines itself. A chat selected from its group is never recorded, so its own turn passing through the block reveals nothing. Switching the block off counts as leaving.
- Reveal into the block — the reveal effect finds an active (or drafted) chat in neither `pinned` nor `grouping`, so it expands nothing; the row in the block consumes the request.

### Row fade

Rows fade in over 180 ms (CSS on mount) and out over 110 ms. `useFadingRows(tree, keys, list)` (`src/renderer/src/components/chat/useFadingRows.ts`) gets the list's element tree and every drawn row as `place/chatId`. When a key goes (a move to another block, a delete, a closed group), it keeps returning the previous tree for `ROW_FADE_OUT_MS`, then the current one; rows and group headers that stayed slide from their old places over 180 ms (`slideFrom`, Web Animations). `LeavingRowsContext` names the rows on their way out: they get `data-leaving`, take no pointer events and do not consume `revealChatId`, which belongs to the row taking their place. The Active and Drafts blocks (`.chat-row-block`) fade with their last row. Only the drawing waits, never the state. No fade with Extra UI animation off or under reduced motion.

### The Drafts block

Described in [the Drafts block](drafts_block.md). In `ChatList`, beside the Active block's code, with the draft reading in two small files:

- `useDraftChats(chats)` (`src/renderer/src/hooks/useDraftChats.ts`) — returns `{ written, sending, sent }` id sets, from `composerDraft.store` under `composerDraftKey(profileId, 'chat:<id>')`. A draft counts when `composerDraftHasContent` (now in `src/renderer/src/stores/composerDraft.store.ts`; `composerDraftExcerpt` and `discardComposerDraft` stay in `src/renderer/src/utils/composerDraftContent.ts`): non-blank text, pastes, path refs, notes or attachments; mode/agent/MCP picks do not. The store selector returns one JSON string of the three id lists, so a keystroke re-renders the list only when a draft starts or ends.
- `draftIds` is component state, settled **during render** whenever `!menuOpen && !renaming` (not held by the pointer), with `settleActiveIds`. A chat `isActiveChat` would put in Active does not join while that block is held. A chat is a candidate when it is not in the just-settled Active ids and not `isPinned` (exported from `chatGroups.ts`), and: it is not the chat on screen (`viewingChatId`: `activeChatId` while `activeView === 'chat'`) and `written` and not `sending`; or it is on screen and already in `draftIds` and not `sent`. The chat on screen never joins, including from Active. `sent` is a field of the draft: `endSend` sets it when the send ends with nothing in the draft, and any write that leaves content clears it, so an emptied box mid-rewrite is not `sent`. With `chatShowDrafts` off there are no candidates. With Show Active group off `activeIds` is empty, so such chats are candidates.
- `draftRows` map the ids to current chats; `listed` excludes both blocks' rows and feeds `groupChats` and `pinnedChats`. The block is rendered after Pinned: `role="group"` `aria-label="Drafts"`, a `PencilLine` icon and a 10 px label, rows indented `pl-3`, no `dragGroup` or `onDropChat`.
- `hasDraft(chat)` — not the chat on screen, `written`, not `sending`. Every row gets it; `draftMark` (true in Active, Pinned and groups, absent in Drafts) draws the `PencilLine` after the title (`data-chat-draft`, `aria-label="Unsent draft"`).
- `ChatItem` reads the draft's excerpt (`composerDraftExcerpt`: text, else first paste, attachment filename, note title or path, whitespace collapsed, 160 characters) from the store only when `hasDraft` and the chat has no `vaultId`, and passes it to `ChatItemTooltip` as `draft`, which draws a **Draft** row clamped to two lines. An excerpt alone is enough for the row to have a tooltip.
- `ChatRowMenu` takes `onDiscardDraft` and draws **Discard draft** (Eraser icon) only when it is set, between Open Folder and the separator; it closes at once. `ChatItem` wires it to `discardComposerDraft(key)`, which empties text, notes, path refs, pastes and files, drops queued uploads and removes uploaded files through `files.remove`, and does nothing while the draft is `sending`.

### The `pendingModeId` one-shot (`ChatWorkspace`)

The mode twin of `pendingAgentId`, consumed only by the non-embedded workspace:

- `pendingAgentId` set → clear `pendingModeId` and do nothing else. The agent effect has already selected its agent; applying the mode after it would reset the pending agents to none.
- A real mode id waits for `chatModes` to load, and is cleared without effect if the mode is not in it.
- Otherwise: `setActiveChatId(null)`, no pending agents, `setModeSelection({ id })` — or `'none'` for `NO_CHAT_MODE` (`'__none__'`) — clear the request, focus the input on the next frame.

## Configuration

`ui.store.ts`, all read at store creation:

| Field | localStorage key | Value |
| --- | --- | --- |
| `chatGroupByAgent` | `cinna-chat-group-by-agent` | `1` on, anything else off |
| `chatGroupByDate` | `cinna-chat-group-by-date` | `1` on, anything else off |
| `chatShowActive` | `cinna-chat-show-active` | `1` on, anything else (including absent) off |
| `chatShowDrafts` | `cinna-chat-show-drafts` | `0` off, anything else (including absent) on |
| `chatGroupCollapsed` | `cinna-chat-groups-collapsed` | JSON object of group key → boolean (`true` = closed); non-booleans dropped, an array or unparsable value reads as `{}` |

Actions: `toggleChatGroupByAgent`, `toggleChatGroupByDate`, `toggleChatShowActive`, `toggleChatShowDrafts`, `setChatGroupCollapsed(key, collapsed)`, `expandChatGroups(keys)` (writes an explicit `false`, so it also opens a group closed only by default; returns the same state when every key is already `false`), `setPendingModeId`. `pendingModeId` itself is not persisted.

## Security

Nothing new crosses IPC but the chat mode id, which the renderer already holds.

## Verification

- `src/renderer/src/components/chat/chatGroups.test.ts` — `chatGroupCollapsedByDefault` (Previous chats closed only beside another day); calendar days rather than 24-hour spans, day 7 vs 8, future dates; flat when off, last-message dating and empty days omitted, sort inside a day, who order with nested days, the no-summary fallback that skips a conductor; `canStartChat` for a folder agent valid, invalid and not yet in the local list, enabled/disabled, a conductor, an unlisted agent, mode and plain.
- `src/renderer/src/components/chat/chatGroups.test.ts` — 'dates a chat by when it was last seen running…': a run dates the chat now, and a newer last message outdates it.
- `src/renderer/src/components/chat/ChatList.test.tsx` (`a run moves its chat to Today at once`) — a running or streaming old chat goes to Today at once, Today is made if missing, it stays after the run until its summary updates, and a row touch with no run moves nothing.
- `src/renderer/src/components/chat/ChatList.test.tsx` (`the open chat peeks out of a closed group`) — the open chat's row alone under a closed header, no collapse state written, not draggable, scroll once, peek held while the pointer is on the list.
- `src/renderer/src/components/chat/ChatList.test.tsx` (`grouping`) — the menu's checked state and persistence, group headers, no button for an agent that cannot chat, the agent and mode start buttons, collapse persistence, date groups and nesting, menu keyboard over all three items, reveal opening a collapsed group.
- `src/renderer/src/components/chat/chatGroups.test.ts` (`the Active block`) — `isActiveChat` for a running chat, the streaming open chat, unread needs-input and failed, and not a read result or a cancel; `settleActiveIds` keeping rows in place and putting newcomers on top.
- `src/renderer/src/components/chat/ChatList.test.tsx` (`the Active block`) — the block above Pinned with each chat once (a Pinned block whose only chat is active is not drawn); no block with nothing active or with the switch off, and its persistence; the hold under the pointer, released by a move elsewhere; the chat on screen kept out through its own turn and joining once the view moves elsewhere, a chat opened from the block revealed on leaving, one not open not revealed, a chat opened elsewhere (behind a task page, in the block at mount) not counted as opened from the block; the hold during a rename keeping the input and its text.
- `src/renderer/src/components/chat/ChatList.drafts.test.tsx` — a chat joining Drafts below Pinned once left, not while typed in; pinned and active chats keeping their blocks with a pencil; moves with the pointer on the list; a chat opened from the block kept while rewritten and released once sent; blank text, picks and a message being sent not counting; the tooltip's Draft line, also for an otherwise empty row and never for a vault chat; Discard draft clearing the draft and its uploads at once, offered only with a draft.
- `e2e/specs/chat-list-drafts.spec.ts` — the built app: typing moves nothing, the block at once with the pointer on the list, a pinned chat's pencil, the tooltip, the text restored on return, Discard draft.
- `src/renderer/src/components/layout/ChatWorkspace.drafts.test.tsx` — a mode request and `NO_CHAT_MODE` open the new-chat screen once with no agents; a pending agent wins and the mode request is dropped.
- `src/main/services/chatListSummary.test.ts` — `modeId` on the mode variant, including a conductor-bound chat.
- Not covered by a test: the daylight-saving rounding in `dateBucket`, the hover-only visibility of the start button (CSS), and the midnight rollover in a running app.
