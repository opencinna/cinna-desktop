# Chats List Grouping

## Purpose

The sidebar's Chats list can be grouped by who each chat is with, by the day of its last message, or both, with every group collapsible. A long list of similarly titled chats becomes a short list of agents and days, and each agent or mode group doubles as the quickest way to start another chat with it.

## Core Concepts

- **Chats list options menu** — the list-icon button beside **+** in the Chats header, shown only while the pointer is on the header, the button has keyboard focus, or its menu is open (opacity only, so nothing shifts). Two independent switches, **Group by Agent** and **Group by Date**, each a labelled row with the app's switch at its right edge (a check mark would read as the current pick, not an on/off setting). Either, both or neither; neither is one flat list. Both off is the default. Below a separator, a third switch, **Show Active group**, off by default, draws running and unread chats in their own block above everything — see [the Active block](active_block.md). Under it a fourth, **Show Drafts group**, on by default, draws chats left with an unsent message in a block below Pinned — see [the Drafts block](drafts_block.md).
- **Search chats button** — a magnifier beside the options menu, revealed exactly like it (pointer on the header or keyboard focus; opacity only, so nothing shifts) and kept visible while All chats search is open. It opens [Chat Search](../chat_search/chat_search.md) over every chat; it is not a list filter, and the list itself never changes.
- **Who group** — one per counterpart, the same counterpart the [row summary](../chat_row_summary/chat_row_summary.md)'s who line names:
  - an **agent** — its type icon and name, the icon in the agent's [color](../../agents/agents/agent_colors.md) when the user chose one;
  - a **chat mode** — a chat icon in the mode's colour and the mode's name;
  - **Chat** — every chat with neither: plain chats with no mode, and chats whose agent or mode no longer exists. It is one group, not one per model.
- **Day group** — **Today**, **Yesterday**, **Last Week** (two to seven days ago) and **Previous chats**, always in that order, empty days omitted. Placed by the chat's **last message**, not by when the row was last touched — except a chat that is running, or was seen running this session and whose summary has not caught up yet, which is dated now and sits in Today (made if missing).
- **Both on** — the day groups nest inside each who group, so "Today" appears once per agent that has a chat today.
- **Group header** — a who header shows its icon and name, with no chevron; a collapsed who group is dimmed until hovered or focused. A day header shows a chevron and its name. Day headers are a lighter, smaller label than who headers, so the two levels read as two levels.
- **Start-chat button** — at the end of a who group's header, shown while the pointer is on the header or the button has keyboard focus.

## User Stories / Flows

### Group the list

1. The user opens **Chats list options** in the Chats header. The first switch takes focus; the arrow keys move between the switches and Escape closes the menu and returns focus to the button.
2. The user turns on **Group by Agent**. The list regroups at once and the menu stays open, so **Group by Date**, **Show Active group** and **Show Drafts group** can be set in the same visit.
3. The choice is remembered across restarts.

### Collapse a group

1. The user clicks anywhere on a group header. The group closes; another click opens it.
2. Every group starts open except **Previous chats** when another day sits beside it: the older history stays out of the way until asked for. A Previous chats that is its parent's only day starts open, since it is all there is to see.
3. The user's own open or closed choice is remembered across restarts and overrides that default. A day group is collapsed **within its parent only**: closing "Today" under one agent leaves "Today" under another open.

### Start a chat from a group

1. The user points at an agent group's header. A chat button appears at its end.
2. Clicking it opens the main new-chat screen with that agent selected and its composer focused, moves the sidebar to Chats and does not toggle the group — the same thing the Agents list's chat shortcut does.
3. On a chat-mode group the button opens the new-chat screen in that mode, with no agents; on the **Chat** group, in no mode at all.

### A chat pointed at from elsewhere

1. A task page's **⋯ → Show in the Chats list** names a chat whose group is collapsed.
2. The groups around it open — the who group and, when grouping by date too, its day — and stay open; the row then scrolls into view and is outlined as usual ([Sidebar Session Status](../session_status/session_status.md#a-row-pointed-at-from-elsewhere)).

### The open chat in a closed group

1. The user collapses a group, or opens a chat whose group is already collapsed (from search, a task page, or the list mounting over it).
2. The chat's row stays, alone, under the outermost closed header: straight under a closed who header with no day header, under the closed day when the who group is open, under Pinned for a pinned chat. It is selected and has the usual row menu.
3. Opening another chat ends the peek. Nothing was written to the open/closed state, so the group is as closed as the user left it.

## Business Rules

- **Grouping reads what the summary resolved.** The who group comes from the chat row summary, resolved in main, because only main can tell a hidden chat-owned runtime from an agent the user chose. A plain chat bound to such a runtime sits under its **mode**, never under a group named after the runtime.
- **A row does not wait for its summary.** A chat created a moment ago has no summary yet; it is grouped from the renderer's own agent and mode lists (still never by a chat-owned runtime), and dated by the row itself. Without that, a new chat would be missing from the grouped list until the next summary read.
- **Who groups are ordered by recency, never by a drag.** A group sits by its most recently updated chat, so the most recent conversation's group leads, and a group moves when a background turn finishes in one of its chats — the same way a row does in the flat list. A chat [dragged](../chat_list_order/chat_list_order.md) inside its group does not count: ordering groups by dragged places would move the group under the pointer on drop.
- **Days are local calendar days.** A chat at 23:50 is "Yesterday" at 00:10, and a daylight-saving day of 23 or 25 hours still counts as one. A last message dated after now (a clock moved back) is Today. Inside a day, chats the user has not dragged are sorted by the same last-message time that placed them there; the flat order sorts by the row's update time and the two can disagree. A drag reorders inside a day and never changes which day a chat is in. A running chat is dated now because the summaries are read again only when a turn ends: by last message alone an old chat sat in Previous chats, often closed, for the whole run, then fell back there for a moment after it. It stays in Today until its summary carries the new messages. A touch of the row with no run (a settings change moving `updatedAt`) still moves nothing.
- **Today rolls over by itself.** The list is re-read every second to follow running sessions, and the day boundaries are recomputed with each read, so a chat moves from Today to Yesterday at midnight without a restart.
- **The start button appears only where a chat can start.** For an agent it follows the Agents list's chat shortcut: the agent must still be listed and enabled, and a folder agent must not be one that is refused a turn (a manifest that does not parse, a duplicate id, a newer contract). Validation findings alone do not withhold it: such an agent runs, and its composer shows them. A deleted, disabled or refused agent's group keeps its count and has no button — a button that opens a composer the agent cannot answer in is worse than none. A chat mode or the plain **Chat** group can always start.
- **A pending agent pick beats a pending mode.** If both requests reach the new-chat screen together, the agent is selected and the mode request dropped; letting the mode run afterwards would clear the agents the pick had just selected. A mode deleted since the list was drawn is dropped too, without closing the chat that was open.
- **Nothing shifts under the pointer.** The start button has a fixed slot of its own; it is always rendered (invisible until hover or focus), so it is reachable by Tab and showing it moves nothing.
- **The open chat does not vanish with its group.** The open chat is `activeChatId`, whatever opened it. A closed group shows that row alone (see above), so the user never loses sight of where they are; hiding it made a selected chat appear nowhere in the list. The Active and Drafts blocks are unchanged. The peek writes nothing to the collapse state, and the row is not draggable and no drop target: a closed group has no neighbours to place a drop by. The header is unchanged (dimmed or chevron as before).
- **A peek scrolls into view once.** A chat opened from outside the list scrolls its peeked row into view a single time. Closing the open chat's group by hand scrolls nothing: the click is right under the row, and moving the list under the pointer is the jump the user did not ask for.
- **The previous chat's peek is held while the user is in the list.** While the pointer is on the list, a row menu is open or a row is being renamed, the chat open before keeps its peek (not scrolled to), as the Active block does. Opening a row below it would otherwise drop the row above and move everything under the pointer.
- **Show in the Chats list on a peeked chat opens its groups first**, then scrolls and flashes the row in its own place; the peeked copy does not take the request, or the flash would land on a row about to move.
- **Revealing only opens.** A reveal expands the groups it needs — only the Pinned block for a pinned chat, none for a chat in the [Active block](active_block.md) or the [Drafts block](drafts_block.md) — and never collapses others; a chat that is not listed yet is found when the list is next read.
- **An open row summary closes when a group above it opens or closes**, because the row has moved; it is positioned once, on opening.
- **A row says who it is with by a dot only where no header does.** A chat whose main agent has a chosen [color](../../agents/agents/agent_colors.md) shows a small dot of that color before its title — in the flat list, under date groups alone, in Pinned, in the Active block and in Drafts. Under a who group, nested days included, the rows have no dot: the header's tinted icon already names the agent, and a dot on every row beneath it would only repeat it. An agent left at None gives no dot anywhere. The dot sits in the row's left padding, so a title never moves when a dot arrives or goes, and dotted and plain rows keep their titles aligned.
- **Preferences are per machine, not per profile.** The three switches and the open/closed choices live in the renderer's local storage. Group keys carry agent and mode ids, so a key from another profile simply matches nothing. Keys of groups that no longer exist are not pruned.

### What it does not do

- It does not filter or hide chats: every listed chat appears in exactly one group, or in the Pinned block above them — pinned chats are never grouped — or, while it is active, in the [Active block](active_block.md) above Pinned, or, when it is none of those and holds an unsent message, in the [Drafts block](drafts_block.md) below Pinned — and then nowhere else. Hidden chats (job runs) stay hidden as before.
- It does not group by model, by job or by folder, and there is no manual ordering of groups — that is what [Job folders](../../jobs/jobs/jobs.md) are for. Chats inside a group can be reordered by hand; that is [Chats List Order](../chat_list_order/chat_list_order.md).
- It does not write the collapse state for a peeked chat, and does not peek a chat that is not open: a closed group never shows rows other than the open chat's (and the held previous one).
- It does not change what the row, its tooltip or its session status show.

## Architecture Overview

```
Chats list options menu -> ui.store (chatGroupByAgent / chatGroupByDate / chatShowActive, localStorage)
ChatList -> chats (polled) + summaries (unpolled) + agents / modes (fallback)
         -> Active block (running / unread, held under the pointer; see active_block.md)
         -> the rest -> pinnedChats() -> Pinned block (never grouped)
         -> Drafts block (unsent message, not pinned, not active; not held by the pointer; see drafts_block.md)
         -> groupChats() (unpinned, not active, not in Drafts) -> flat | who groups [-> day groups] | day groups
         -> ChatGroupHeader (collapse: ui.store.chatGroupCollapsed ?? chatGroupCollapsedByDefault)
                -> start button -> pendingAgentId | pendingModeId
                -> ChatWorkspace consumes the one-shot -> new-chat screen
revealChatId -> ChatList expands the chat's groups -> ChatItem scrolls and outlines
```

## Integration Points

- [Technical details](chat_list_grouping_tech.md) — keys, store fields, the pure grouping module and tests.
- [The Active block](active_block.md) — running and unread chats above Pinned, the menu's third switch, and why the block never changes under the pointer.
- [The Drafts block](drafts_block.md) — chats left with an unsent message, below Pinned, the menu's fourth switch (on by default); the pencil on rows drawn elsewhere.
- [Chats List Order](../chat_list_order/chat_list_order.md) — the Pinned block above the groups, dragging inside the innermost group, and the row menu.
- [Chat Row Summary](../chat_row_summary/chat_row_summary.md) — supplies who each chat is with and its last message time; the header icon is the tooltip's who icon.
- [Sidebar Session Status](../session_status/session_status.md) — the rows inside the groups, and the reveal request that opens them.
- [Agents Tab & Agent Page](../../agents/local_agents/agents_tab.md) — the chat shortcut whose behaviour and availability the agent group's button copies.
- [Chat Modes](../chat_modes/chat_modes.md) — the modes a mode group names and starts a chat in.
- [App Shell](../../ui/app_shell/app_shell.md) — the sidebar and the UI store that carry the preferences and the one-shot requests.
