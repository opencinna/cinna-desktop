# On-Demand MCP Connections

## Purpose

Let users engage an MCP server inside a specific chat *only when they need it*, without permanently adding it to a chat mode. Keeps the default chat's token budget lean: MCP tool schemas are only sent to the LLM when the user explicitly opts in by `@-mention`ing the MCP from the chat input.

## Core Concepts

- **Baseline MCPs** — The chat-mode-driven MCP set tracked in `chat_mcp_providers`. Available for every send unless the chat mode is changed.
- **On-Demand MCP** — An MCP server the user `@-mentions` inside the chat composer. Attached to the chat in a separate table (`chat_on_demand_mcps`) so the user's per-chat engagements don't tangle with the chat mode's baseline.
- **Engagement** — Picking an MCP from the `@` popup. Persists for the rest of the chat session until the user removes it via the chip.
- **Pending Announce** — Per-engagement flag, set on every add, that once marked an MCP as "user just engaged this — tell the LLM once" for the LLM stream loop's silent system note. That loop is gone and nothing reads the flag now (`peekPending` / `clearPending` have no caller); it is kept as compatibility state — see the rule below.
- **MCP Chip** — A pill rendered with the other capability chips below the composer, one per MCP active in the chat. On-demand engagements are removable (`×` detaches them); baseline servers (from the chat mode) are shown **locked** (no `×`) so the strip reflects everything the runtime actually gets, not just the user's own picks. The strip is the only place a chat's baseline can be seen; it is changed on the chat mode. A folder agent's own [addons](../../agents/local_agents/addons.md) are **not** drawn while they are fine: they come with the agent and are listed in its chip's menu (Addons). One whose connect failed is still drawn, locked and after the baseline, with its red dot, in a chat bound to that agent and on the new-chat screen while it is selected. A connector the agent turned off is not the agent's here, so the user can engage it for the chat like any other
- **`@` Popup MCP Section** — The agent-mention popup grows a second section labelled "MCP" inside active chats; selecting an MCP row engages it for the chat (an agent row instead attaches an on-demand agent).
- **`[+]` Capability Picker** — The mouse-driven equivalent of the `@` popup: the left-side `[+]` composer menu → **Add agents / MCP** opens a searchable card modal (`AgentPickerModal` in `activeFirst` multi-select mode). Selecting/deselecting a card runs the exact same engage/detach calls (`addOnDemandMcp` / `removeOnDemandMcp`, or the pending-buffer toggle on the new-chat screen) — so the `@` popup and the `[+]` picker are interchangeable entry points. Selected cards float to the top when the modal opens and hold position while toggling. In active chats it shows on-demand engagements + the bound root agent as "selected" (the root stays non-removable, mirroring `@`).

## User Stories / Flows

### Pre-engaging an MCP from the new-chat screen

1. User is on the default new-chat screen (no chat exists yet). They want their first message to use the GitHub MCP.
2. User types `@gith` in the composer. The popup opens with an "MCP" section containing the matching GitHub MCP entry alongside any agents.
3. User selects the entry. The `@gith` token disappears and a "GitHub" chip (connector/`Plug` icon, fixed accent color) appears next to whichever other selectors (agent picker, chat-mode chip) are visible.
4. User types their first message and presses Enter.
5. `useNewChatFlow.startNewChat` creates the chat row, flushes the buffered MCP onto it via `chat:on-demand-mcp-add`, then starts the run as usual. The chat's runtime is offered the MCP's tools on this very first turn.
6. A confirmed first-send dispatch consumes the submitted buffer only if its selection is unchanged. Navigating away before sending keeps the new-chat or agent-page draft; preparation failure retains it for retry. New picks made during preparation remain in that source draft.

### Engaging an MCP mid-chat

1. User is in a regular chat (LLM root, no MCP attached) and realises they need GitHub access for the next message.
2. User types `@gith` in the composer. The popup opens with an "MCP" section containing the matching GitHub MCP entry.
3. User selects the entry with Enter / click. The `@gith` token disappears from the composer; a "GitHub" chip appears in the composer's capability-chip strip.
4. User types `list my pull requests` and presses Enter.
5. Adding the chip makes `conductorBridge` re-list the chat's tools: the GitHub MCP's tools join the ones Cinna's MCP endpoint offers the chat's runtime session, and the session hears `tools/list_changed`. Nothing is added to the user's message — the old one-shot `[System note: … specifically enabled the MCP server …]` prefix went with the LLM stream loop.
6. The runtime uses the new tools to answer. The GitHub chip stays in place, and the tools with it, for follow-up turns.

### Detaching an MCP

1. User clicks the `×` on the GitHub chip below the composer.
2. The chip disappears immediately and the chat's on-demand row is deleted.
3. The next send no longer includes GitHub's tools.

### Re-engaging after detach

1. User detaches GitHub, then later decides they need it again.
2. User `@-mentions` GitHub from the popup. The chip reappears (the row is re-inserted with `pendingAnnounce = true`, which nothing reads) and its tools are offered again from the next turn.

### Engaging an MCP that's also in the chat mode baseline

1. The current chat mode already includes the GitHub MCP, so it's already on screen as a locked chip and shows as selected (locked) in the `[+]` picker — the user can see there's nothing to add.
2. If they `@-mention` it anyway, the on-demand row is inserted with `pendingAnnounce = true`. The next send doesn't gain extra tools (GitHub was already attached via the baseline) and the runtime continues to see one tool set. The chip is drawn once, and stays locked — detaching the on-demand row wouldn't remove GitHub from the chat, so no `×` is offered.

### Engaging an MCP that's disconnected

1. User selects an MCP whose connection status isn't `connected` (e.g. OAuth pending, errored).
2. The chip keeps its fixed color but grows a small **red status dot** after the name; hovering the dot shows a card with the specifics (the connection error, or `not connected ({status})`). The MCP is still attached to the chat, but the stream loop won't be able to pull any tools from it until the connection recovers — the LLM simply won't see new tools for that send. The dot clears live when the connection recovers.

## Business Rules

- Local ACP sessions receive attached connectors through the Cinna MCP bridge. Remote agents retain their own tool sets. Synthetic No tools modes expose no connectors.
- The on-demand set is persisted per chat (`chat_on_demand_mcps`) and survives reload, app restart, and chat reopen. It is intentionally *not* per-message.
- New-chat screen picks live in a renderer-session draft, isolated by profile and new-chat/agent surface, until the chat is created. Navigation and component remount do not clear them; restart does. See [Draft ownership](../../chat/conversation_ui/conversation_ui_tech.md#draft-ownership). `useNewChatFlow.startNewChat` flushes the buffer via `chat:on-demand-mcp-add` *before* the first send dispatches, so tools are available before the first prompt.
- Detaching an on-demand MCP removes the row outright; there is no "soft disable" intermediate state.
- The retained pendingAnnounce field is compatibility state. Runtime tool discovery uses the injected MCP endpoint and list-change notifications, not a one-shot system-note prefix.
- The popup's "MCP" section is hidden outside active chats — the new-chat agent picker is unaffected.
- Only MCPs with `enabled = true` in settings appear in the popup. Disabled MCPs can't connect and would just engage a dead chip.
- The chip color is **fixed** (accent, matching the in-transcript MCP tool badge) — it no longer encodes connection status. Connection health is surfaced separately and only when there's a problem: a red status dot (with hover detail) after the name for any non-`connected` status.
- The stream loop unions the baseline set with the on-demand set and de-duplicates by provider id, so a chat mode that already includes the MCP doesn't double-list tools.
- The chip strip and the `[+]` picker render that same union, with one deliberate gap: the agent's addons that are on are not chips (its chip menu lists them) unless their connect failed, so the picker is where they are all visible. Mode-owned entries and the agent's addons that are on are locked in both (no `×`, toggling is a no-op) — the chat mode or the agent owns them, and letting the picker "deselect" one would file an on-demand duplicate rather than detach anything. Same rule the bound root agent already follows.
- The `@` popup keyboard nav indexes the flattened agent-then-MCP list: ArrowUp/Down moves across both sections; Enter / Tab selects the highlighted row regardless of section.

## Architecture Overview

Picker → buffered draft or owned on-demand table → conductorBridge unions baseline/on-demand IDs (plus the session's agent's addons) → connected MCP manager tools → authenticated ACP endpoint. Adds/removals and connector tool changes emit tools/list_changed. The runtime re-lists tools; no adapter-loop prefix is consumed.

## Integration Points

- [MCP Connections](../connections/connections.md) — Owns the MCP connection lifecycle; on-demand engagement reuses the live connection rather than opening a fresh one.
- [Messaging](../../chat/messaging/messaging.md) — the runtime conductor bridge unions baseline/on-demand connected tools.
- [Chat Routing](../../chat/chat_routing/chat_routing.md) — Local eligibility and synthetic tools policy determine whether a session can consume the attached tools.
- [Mention Popups](../../chat/mention_popups/mention_popups.md) — The `@` popup gains an "MCP" section inside active chats; the new-chat agent picker is unchanged.
- [Chat Modes](../../chat/chat_modes/chat_modes.md) — Baseline MCPs come from the active chat mode; on-demand engagements layer on top without mutating the mode.
