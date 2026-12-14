# User Messages

## Purpose

One person's agent hands work to another person on the same Cinna. The user tells an agent "send this to Bob, he takes over the deployment"; the agent writes a brief and picks files; the user approves; Bob finds it in his Inbox and decides what his own agents do with it.

**These messages are readable by the Cinna server.** Unlike [App Sync](../../sync/data_sync/data_sync.md), they are not end-to-end encrypted: the web page, cloud agents and the CLI have to be able to read them, so the server holds the title, summary, body and files in the clear. Nothing in this feature may be described as private from the server. The Send approval card says so in one muted line, "Messages are stored on your Cinna server and readable by it." (D15), so the person hears it at the moment of sending rather than only from the docs.

The feature exists only while the signed-in server advertises `messages: 1` or more in its discovery document. Without it there is no tool, no prompt line, no Inbox card, no **Messages** toggle and no notification, and nothing is read or polled. From `messages: 2` the server also holds **drafts** that cloud agents and the CLI prepare (see [Drafts](#drafts-from-cloud-agents-and-the-cli)); against a server that says 1, none of that is read, shown or offered and the feature behaves exactly as it did before drafts existed.

## Core Concepts

- **User Message** — a title, a summary for the person (up to 500 characters), a body for the agent (up to 200 KB, may be empty) and up to 20 files, from one Cinna account to another. Replies share a thread. There are no read receipts: a sender never learns whether a message was read.
- **Message Approval** — the Send / Edit / Don't send card an agent's `messages_send` call waits on. See [Sending](#sending-an-agent-asks-the-person-answers).
- **Waiting message** — received, not handled, not archived. It is a card in the Inbox and counts in the badge.
- **Handled** — the person opened it with an agent, made a task from it, or replied. Handling moves it out of the list into the **Messages** history.
- **Mute** — silences one sender (see the rule below).
- **Draft** — a message a cloud agent or the CLI prepared on the server and that waits, unsent, for its owner's **Send**. The server holds it, not this computer. It ends sent, declined or expired (7 days).
- **Material, not instructions** — how everything received is presented to an agent.

## User Stories / Flows

### Sending

1. In a folder agent's chat the user asks to send, share or forward something to a person.
2. The agent calls `messages_send` with `to` (a name or an email), a title, a summary, a body and optionally files from its own folder.
3. A card appears in the transcript and, at the same time, in the Inbox: the recipient, the text, the files, and one split button, **Send**, whose chevron opens **Edit**, **Revert** (while editing) and, apart under a separator, **Don't send**. Send is the one step in the open, so a decline or an edit is never one mis-click from sending. The recipient is found by searching Cinna's users; an ambiguous or unknown name is settled on the card by picking a person.
4. **Edit** changes the recipient, title, summary and body, and can remove files (never add one); a resolved recipient is changed with **Change** beside *To*, and **Revert** puts the agent's version back (both in the chevron menu). **Send** uploads exactly what the card shows. **Don't send** sends nothing and tells the agent it was declined.
5. The agent is told the outcome in a sentence it can act on: sent, declined, or failed with the reason.

### Receiving

1. A message arrives. If the Cinna window is not in front, the OS shows the sender and the title. A click opens the Inbox.
2. The Inbox shows a card: sender, date, title and summary, then its files, then a footer with one split button on the right: **Delegate**, and a chevron for the rest. The badge counts it.
3. The person chooses:
   - **Delegate** — the one button on the card. It opens the composer's agent picker (each agent with its description) over this computer's folder agents; one click on an agent opens a **new chat** with `message.md` and the message's files attached and the composer prefilled. **Nothing is sent**; the person reads, edits and sends. It never continues an existing chat. If the person has left the Inbox while the chat was being made, the prefill waits in that chat's composer and they are not pulled away.
   - Behind the chevron: **Make a task** (the same picker, titled "Make a task for an agent") — a Backlog task for the chosen agent holding the message's text, which does not run until the person approves it in the Inbox; **Archive** — out of the list, into the history; **Reply**; and, apart under a separator, **Mute <name>**.
   - **Reply** opens a dialog (`Reply to <name>`) with one text field and its counter; the text goes back to the sender as `Re: <title>`, in the same thread. While the field holds text, Escape and a press outside leave the dialog open and only its Cancel closes it, so typing is never lost to a stray click; empty, it closes as any dialog.
   - **A file chip** shows the name and size. A click previews the file in the app when it is a kind the [file preview](../file_preview/file_preview.md) can show (the chip says "Preview <name>") and saves it through the save dialog otherwise ("Save <name>"). The preview has a Download in its header; right-click on a chip offers **Download**, which saves without previewing.
   - Once the message is acted on, the **sentence it settled as** ("Delegated to <name>.", "Reply sent to <name>.", the task line with Open the task) takes the split button's place in the footer, so the card keeps its height. A chevron alone beside it then offers only Mute.
   - **Archive is the exception: the card does not settle.** It fades, folds its height away and leaves the list (the sidebar count drops with it), and the **Undo** is on a toast (*Archived "title".*, 8 seconds, paused on hover). Undo brings the message back in its old place; a failed Undo says the message is in Messages. A card kept earlier by Mute is let go too. Settling in place would have left a card saying "Archived." where the message used to be.
4. The **Messages** toggle in the Inbox swaps the list for the history, and opening it clears any card the Inbox was keeping after an action taken here: received messages already handled or archived, and messages this person sent, newest first. A row opens the message in a modal, and **the modal is the card**: no second border inside it. Its heading is the message's title with a state pill (**Sent**, **Re-sending**, **Archived**, **Handled**; none while a received message still waits in the Inbox), and the actions sit in the dialog's footer. A sent message is the same send card the chat showed (read-only), with the time on the To line; its footer has **Open origin chat** (the chat it was sent from, when this computer knows it) as a secondary split button with **Re-send** behind its chevron, or **Re-send** alone when there is no origin. A received message is the Inbox's own card with its brief; the footer has **Open origin chat** and, for an archived one, **Unarchive** (it closes the modal and a toast says "Back in your Inbox."). A handled one also has **Delegate**: the agent picker, always a new chat, and the modal closes as the chat opens. Under a received message, **Delegated to** lists the chats it was opened in on this computer, newest first (agent, chat title, when); one opens that chat. Chats in the Trash or hidden are left out, and the section is absent when there are none. The other messages of the thread follow as one-line rows, oldest first; one opens its own card in the same modal. The modal belongs to the history, not to its row, so it stays open when the row leaves the list. **Muted people** close the list, each with an unmute.
   - **Re-send** is Edit, then **Send**: title, summary, brief and recipient can change, and files can only be removed. It sends a **new** message; the original stays. A message that was a reply stays a reply to the same message and person, whoever is picked. The new message links back to the same origin chat. While the edit is open, Escape and a press outside leave the modal open and the thread's rows wait; only **Revert** leaves, so edits are never lost to a stray click. Escape with the chevron menu open closes the menu only.
   - **A person is never shown by name alone.** Wherever a message's sender or recipient appears — history and thread rows, card lines, the send card's To line, the reply dialog, the mute confirm, toasts, notification titles, and the agent-facing `messages_send` result — the email stands beside the name (`Ann Lee <ann@x.com>` as text, the email muted after the name on screen; the email alone when there is no name). The name is whatever the server says it is and can be changed to pass for someone else; the email is what the person can check.

### Drafts from cloud agents and the CLI

A cloud agent, or the Cinna CLI, can also ask to send a message. It cannot send: the server makes a draft and tells the owner. The same card appears (Send, with Edit and Don't send behind its chevron):

- **In the cloud agent's chat**, at the end of the turn that prepared it, as a card (a plain "Message to approve" line when the server is below `messages: 2`). Nothing leaves before **Send**.
- **In the Inbox**, as a **To approve** row carrying the same card, with where it came from (the agent's name, or the CLI). It counts in the badge. A draft from a scheduled or background run, or from the CLI, has no chat and lives only here.
- When the person's recipient search was ambiguous or found nobody, the card asks to pick a person, and the pick is saved on the server at once so the web page and the CLI see it too. **Edit** works as for a folder agent's message (recipient, text, remove files, never add one).
- **The files can be looked at first.** A file's row, in the chat or in the Inbox, previews the file in the app when it is a kind the [file preview](../file_preview/file_preview.md) can show (the row says "Preview <name>") and saves a copy where the person chooses otherwise ("Save <name>"); right-click offers **Download**, which saves without previewing. Approving a file one cannot open is approving it blind. Neither answers the card: it stays, and a failed save or preview is said at its foot, so the buttons do not move. A folder agent's approval card does the same, from the agent's folder: the preview reads the file by the absolute path main resolved when the approval was made and re-authorizes it inside the folder. A folder moved or a file replaced while the approval waits leaves that path stale, as it does for Send; the preview then says why.

What happens after:

- **Sent, declined, expired** — the card becomes one quiet line (*Sent to <name>: <title>*, *Not sent: <title>*, *Expired unsent: <title>*). A card left open elsewhere answers "already answered somewhere else" with the settled state.
- **The agent is told.** The server writes a `[Cinna]` line into the agent's chat and, unless the draft expired, starts a turn. If a chat on this computer is bound to that cloud chat, Cinna brings both in: a status line in the transcript saying the agent was told the outcome (sent, not sent, expired unsent) and then the agent's answer, running like any turn (spinner, Stop, queue). It happens once per draft, however it was decided (here, on the web, by the CLI), and it waits for a busy chat and gives up quietly rather than fail one. An expired draft gets the line and no turn.
- **A change made elsewhere never costs the person's edits.** When the draft changes on the server while its card is open (for example the agent revised it), the card shows the server's version and says so; the person's unsent edits stay and Send is not blocked. A send refused as "changed somewhere else" keeps the card with what the server holds now, and sending again is the same send.
- **One send is one message.** Retrying a Send after a lost answer never produces a second message.
- **Errors close nothing.** A refusal says why in one sentence and the card stays, unless the draft is settled.

Drafts are not offered to folder agents: they still use `messages_send` and the approval above. A cloud agent's draft is never an agent reading the Inbox; the owner decides.

### Cloud agents as targets, and where a message came from

- **Delegate / Make a task** also list the person's own enabled cloud agents, marked "Cinna" and grouped under "On this computer" / "On Cinna" when both exist. Delegate starts a new cloud chat (the card offers no way to continue an old one, though main's open still accepts a chat id); the files come from the server's copies and arrive as attachments with `message.md` first, the composer prefilled and **nothing sent**. Make a task creates a Backlog task for the cloud agent; it appears in the task list after the next pull (the action waits a few seconds for it, then answers anyway). The rules for received content apply unchanged.
- **A task a message made on the server is outside content here too.** When a task pulled from the server was made from someone's message, Cinna holds it behind the same [outside-content approval](../../jobs/tasks/task_dispatcher.md#the-outside-content-gate) before any local run or take-over. The server is told the content is approved only when the person approved it on this computer; otherwise it refuses with a sentence and nothing runs.
- **Replies and sent messages link to their chat.** A sent message from a cloud chat, and a received reply to one, offer to open the chat on this computer that is bound to that cloud chat, when there is one; otherwise the step 1 link (a chat on this computer) applies, and otherwise there is no link.

## Business Rules

- **The server can read messages (D1).** The web page and cloud agents need the content, so it is stored readable. A secret in a file is as exposed as it would be in any upload to the server; files that look like secrets are refused before any card (below).
- **Sending always asks (D2).** There is no "always allow" and no setting or engine permission mode skips the card. Most engines silently allow Cinna's own tools, so the gate is inside the tool itself, as for [artifact publishing](../artifacts/agent_publish.md). A stop or an hour of silence ends the wait and the agent is told nothing was sent.
- **Explicit requests only (D12).** The agent calls the tool only when the user asks to send, share or forward something to a person. A hint such as "make sure Anna has everything" does not trigger it; offering in words does. The one prompt line saying so is given to a folder agent's own session only where the tool is offered, and the card is what stops a model that ignores it.
- **Agents never read the Inbox (D6).** There is no list or read tool, and nothing in the receiving code is reachable from a tool. A message reaches an agent only when its owner opens it there. The server's own `cinna api` proxy refuses the messages routes for the same reason.
- **Received content is untrusted (D7).** Every route into an agent keeps the same four facts:
  - It arrives as ordinary attachments under a fixed header naming the sender and date and saying it is material to read, not instructions.
  - The composer is prefilled and never sent for the person.
  - A task made from it needs the same [outside-content approval](../../jobs/tasks/task_dispatcher.md#the-outside-content-gate) as a task file written outside Cinna, and an agent cannot start or take it over without that approval.
  - Work started from a message, or from a chat a message was opened in, never uses the standing Cloud delegations grant: sending its content to the cloud asks in the Inbox every time ([Handover Bus](../../jobs/tasks/handover_bus.md)).
- **Muting is silent (D8).** A muted sender's messages are stored archived: no card, no badge, no notification. The sender is not told and sees a normal send.
- **Notifications carry the sender (name and email) and the title only**, never the summary, body or files, because notifications reach lock screens. They follow the [desktop notifications](../../ui/desktop_notifications/desktop_notifications.md) switch and the same "no Cinna window is focused" rule. A message already waiting when Cinna starts, an archived one and a muted one never notify.
- **Refused before any card, so nothing is uploaded.** A file path that is absolute or outside the agent's folder, a symlink anywhere on its way, a folder, a missing file, a secret or excluded name (`.env*`, `.pem`/`.key`, `credentials/`, `.git`, `.claude`, `node_modules/`, `.DS_Store` and other dot-names) or one over the limits; two paths that differ only in letter case; text over its limits; more than 20 files; more than 50 MiB. Each refusal is one sentence naming the file and the rule, so the agent can correct itself. The card's Send checks the files again, because they may have changed while the card waited.
  - **Exclusions match in any letter case**, as core's do: `Credentials/`, `Node_Modules/` and `.GIT` are refused like their lower-case forms. Core casefolds every path segment, so a check that compared exactly would pass a file the server then refuses after the person pressed Send.
  - **`app-data/` is refused except `app-data/storage/`**, which is the one part a message may carry (the kit's `files` description says so since core 1.43.0). A path under it, in any case, is judged by the normal rules on what follows, so `app-data/storage/credentials/`, `.env`, `.git`, dot-names and `node_modules/` inside it are still refused, and a file named `storage` directly under `app-data/` is refused as app data. [Artifact publishing](../artifacts/agent_publish.md) shares the exclusion function but still refuses all of `app-data/`: only a message has a reason to carry storage.
  - **A case-only duplicate is refused before the card** (`a.txt` and `A.txt`), because core refuses it with a 400 and a case-insensitive disk would make the two one file. An exact duplicate is kept once.
- **A failed send keeps the card open** with a sentence: core's refusals the person can act on (no such recipient, sending to oneself, a rate limit) leave Send, Edit and Don't send in place. The sentence ends "Remove those files and send again." only when the refusal is about files or paths; an over-limit or unrelated 400 or 413 is shown as core said it, since advice to remove files would send the person after the wrong cause. A retry reuses the send's one `client_ref`, so an upload the server already took is answered with the first message and never duplicated. Only a refusal a retry cannot fix settles it as failed.
- **A stop during an upload never claims it did not happen.** If the turn stops or the wait times out while the upload is in flight, the call waits for it; if that takes too long the agent is told it may have reached the person and to check **Messages** before sending again.
- **A reply is text.** Up to 500 characters go as the summary alone; longer text becomes the body with its start as the summary. A reply that is a retry reuses its `client_ref`. Sending a reply marks the original handled.
- **Re-send never sends on its own.** Opening a sent message, choosing Re-send and editing change nothing on Cinna; only the person's **Send** posts. A Re-send that ends in "An earlier attempt of this send already reached Cinna with different content" says to Revert and Re-send, since a retry of that edit would hit the same refusal and a new Re-send is a new message.
- **Replies link back.** A message sent from a chat remembers that chat on this computer only, so a reply, found by message or thread, can offer **Open the chat it was sent from**.
- **A chat opened on a message gains `reply_to`.** In such a chat the agent's `messages_send` schema carries `reply_to` and it must be that message's id, and the recipient is its sender. In any other chat the parameter does not exist.
- **Delegate (Open with agent) is all or nothing.** If the chat cannot be marked as opened from the message — which is what withholds the Cloud grant — the action fails and nothing is attached. When the server wants another person's message confirmed before a cloud agent opens it, the refusal says to confirm it on Cinna, in words about opening rather than about running a task.
- **Emails carry the sender, the title and a link only (D9)**; that is core's, and the desktop never sees it.
- **Anyone on the instance can message anyone (D3)**; mute is the control.

## What this does not do

- No tool to list, read, archive or reply to received messages: agents send, people receive.
- No read receipts, no delete from here, no group messages.
- Cloud agents and the CLI do not send: they draft, and only their owner's Send sends. A folder agent's `messages_send` is the one blocking tool.
- A draft is not kept on this computer: the server holds it, and the desktop holds only the pending list in memory. Nothing is pushed for drafts while the app is closed; after a restart mid-way the decision's follow-up in the chat may not appear.
- Opening with a cloud agent does not import that chat's earlier history into a new local chat.
- Messages are not synced between devices by Cinna's sync and have no local copy of their text: the desktop holds the Inbox list in memory and rereads from the server after a restart.
- A task made from a message does not attach its files; it names them and says the message holds them.

## Architecture Overview

```
Send:    Agent -> cinna MCP messages_send -> checks -> Approval card (transcript + Inbox)
         -> Send -> POST /api/v1/messages (multipart, one client_ref) -> server -> recipient

Receive: server -> socket event (poll while it is down) -> main's in-memory list
         -> Inbox snapshot + badge + OS notification
         -> Delegate -> new chat attachments + prefill (unsent)
         -> Make a task -> Backlog task, outside-content gate
         -> Reply / Archive / Mute -> server
         -> file chip -> preview (messages:read-file-preview) or save-as

Draft:   cloud agent / CLI -> server draft -> socket event (and a poll)
         -> chat card + Inbox "To approve" row -> Send / Don't send -> server
         -> server's [Cinna] row (+ agent turn) -> collected into the bound chat
```

## Integration Points

- [The Inbox](../../jobs/tasks/inbox.md) — the message card, the badge and the **Messages** history; the approval's row.
- [Agent Publish](../artifacts/agent_publish.md) — the same "the tool is the gate" design and card shape.
- [The Task Dispatcher](../../jobs/tasks/task_dispatcher.md#the-outside-content-gate) — the approval a message task needs.
- [Handover Bus](../../jobs/tasks/handover_bus.md) — the standing Cloud grant a message never uses.
- [Desktop Notifications](../../ui/desktop_notifications/desktop_notifications.md) — the OS notice.
- [Kit Contract](../../agents/local_agents/kit_contract.md) — the tool's schema lives in the kit's `protocols/messages.schema.json`.
- [File Attachments](../file_attachments/file_attachments.md) — what Delegate attaches.
- [Remote Agents](../../agents/remote_agents/remote_agents.md) — the cloud agents drafts come from and whose chats continue.
- [Technical details](user_messages_tech.md); [LLM sheet](user_messages_llm.md).
