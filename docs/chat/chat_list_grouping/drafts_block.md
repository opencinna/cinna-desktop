# Chats List: the Drafts Block

## Purpose

A message typed into a chat and not sent is easy to forget once the user moves to another chat. Chats left with an unsent message are drawn together in a **Drafts** block in the sidebar's Chats list, below Pinned, so the user can come back to them. It is on by default, can be switched off from the **Chats list options** menu, and is drawn only while it has a row.

## Core Concepts

- **Drafts block** — a **Drafts** label with a pencil icon, then its rows, then a divider, below [Pinned](../chat_list_order/chat_list_order.md) and above every [group](chat_list_grouping.md). No chevron, never collapsed, never reordered by the user.
- **Draft** — the composer's unsent content for that chat ([Conversation UI](../conversation_ui/conversation_ui.md#leaving-and-returning-to-a-draft)): text, attached files, notes, path chips or pasted text. Picks alone (mode, agent, MCP servers) and blank text are not a draft.
- **Show Drafts group** — the fourth switch in the **Chats list options** menu, below **Show Active group**. On until switched off; remembered per machine, not per profile. Off, every chat stays in its place and a draft is the pencil on its row.
- **Pencil** — a small pencil after the title of a row that has a draft but is drawn elsewhere (Pinned, [Active](active_block.md), a group). Rows inside the block carry none, because the header already says it.
- **Not held by the pointer** — unlike Active, the block changes with the pointer on the list. A chat comes and goes here by the user's own click or send; waiting for the pointer read as a random delay, since the click that leaves a chat leaves the pointer on the list. An open row menu or a rename still holds it.

## User Stories / Flows

### Leave a chat with a draft

1. The user types in a chat, then opens another. The chat leaves its group and appears in **Drafts** at once. A running or unread one due in Active waits for that block in its place, with the pencil, rather than passing through Drafts.
2. The row's tooltip has a **Draft** line with the start of the message (two lines, from the text, else the first pasted text, file, note or path). A chat with nothing else to say still gets a tooltip for it.
3. Sending the draft, or emptying it from elsewhere, takes the row out of the block.

### Come back to it

1. The user clicks the row. The composer restores the draft; the row stays in the block while the chat is open, so editing, even emptying the box on the way to a rewrite, moves nothing.
2. The row leaves when the user looks elsewhere with nothing written, or when the message has gone out: a draft carries a `sent` mark, set when a send ends with the box empty and cleared as soon as something is written again. Emptying the box by hand on the way to a rewrite is not "sent" and moves nothing. Since it was opened from the block, its groups open and its row scrolls into view and is outlined — the same reveal as for [Active](active_block.md#see-what-needs-attention).

### Discard a draft

1. Right-click a row with a draft and pick **Discard draft**. The text, notes, path chips, pasted text and attached files are cleared and uploaded files are removed, as the chip's × would.
2. The row leaves the block at once. **Pin** does the same: the chat goes to Pinned with its draft kept and a pencil. **Discard draft** exists only on rows that have a draft.

## Business Rules

- **Each chat is drawn once, and Pinned and Active come first.** Only chats that are neither pinned nor in the Active block go to Drafts; a draft on a pinned or active row is the pencil. Those blocks are what the user arranged or what needs attention, and a chat should not move out of them because of a half-typed sentence.
- **With Show Active group off, a running or unread chat with a draft goes to Drafts**, since there is no Active block to hold it.
- **The chat on screen does not join.** Typing would otherwise move the row under the pointer on every first keystroke. It joins when the user looks elsewhere. A chat already in the block stays while open, until its message is sent. This holds even for a chat opened from Active: it does not go straight to Drafts, but joins once the user looks elsewhere.
- **A draft being sent is not a draft.** Once the user has left the chat, its row is not in the block and has no pencil while dispatch runs, so a message on its way does not flash into the list.
- **A vault chat's words stay out of the sidebar.** Its row can carry the pencil and sit in the block, but the tooltip shows no excerpt: the vault may be locked.
- **Drafts are not kept across a restart.** They live in renderer memory with the composer; the block is empty on launch.
- **Rows keep their order; newcomers go on top**, ordered among themselves as the flat list would, like Active. Rows cannot be dragged and take no drop.
- **A reveal of a chat in the block** finds its row there; no group opens.

### What it does not do

- It does not save drafts anywhere durable, or restore them after a restart.
- It does not count mode, agent or MCP picks as a draft.
- It has no count or badge.
- It does not show the draft of the chat on screen.

## Architecture Overview

```
composerDraft.store (memory) -> useDraftChats(chats) -> written / sending ids
  -> in Active or pinned? -> no block; pencil on the row
  -> chat on screen? -> only if already in the block and not `sent`
  -> hold? (row menu | renaming) -> keep current rows
  -> else settleActiveIds(current, drafted) -> Drafts block rows
Discard draft | Pin -> row removed at once
```

## Integration Points

- [Technical details](chat_list_grouping_tech.md#the-drafts-block) — the hook, the membership test and the tests.
- [The Active block](active_block.md) — the block above that takes priority.
- [Chats List Order](../chat_list_order/chat_list_order.md) — Pinned, and the row menu that holds **Discard draft**.
- [Chat Row Summary](../chat_row_summary/chat_row_summary.md) — the tooltip that gains the Draft line.
- [Conversation UI](../conversation_ui/conversation_ui.md#leaving-and-returning-to-a-draft) — where the draft lives and how it is restored.
