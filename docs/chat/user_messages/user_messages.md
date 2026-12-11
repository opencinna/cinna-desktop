# User Messages

## Purpose

One person's agent hands work to another person on the same Cinna. The user tells an agent "send this to Bob, he takes over the deployment"; the agent writes a brief and picks files; the user approves; Bob finds it in his Inbox and decides what his own agents do with it.

**These messages are readable by the Cinna server.** Unlike [App Sync](../../sync/data_sync/data_sync.md), they are not end-to-end encrypted: the web page, cloud agents and the CLI have to be able to read them, so the server holds the title, summary, body and files in the clear. Nothing in this feature may be described as private from the server. The Send approval card says so in one muted line, "Messages are stored on your Cinna server and readable by it." (D15), so the person hears it at the moment of sending rather than only from the docs.

The feature exists only while the signed-in server advertises `messages: 1` in its discovery document. Without it there is no tool, no prompt line, no Inbox card, no **Messages** toggle and no notification, and nothing is read or polled.

## Core Concepts

- **User Message** — a title, a summary for the person (up to 500 characters), a body for the agent (up to 200 KB, may be empty) and up to 20 files, from one Cinna account to another. Replies share a thread. There are no read receipts: a sender never learns whether a message was read.
- **Message Approval** — the Send / Edit / Don't send card an agent's `messages_send` call waits on. See [Sending](#sending-an-agent-asks-the-person-answers).
- **Waiting message** — received, not handled, not archived. It is a card in the Inbox and counts in the badge.
- **Handled** — the person opened it with an agent, made a task from it, or replied. Handling moves it out of the list into the **Messages** history.
- **Mute** — silences one sender (see the rule below).
- **Material, not instructions** — how everything received is presented to an agent.

## User Stories / Flows

### Sending

1. In a folder agent's chat the user asks to send, share or forward something to a person.
2. The agent calls `messages_send` with `to` (a name or an email), a title, a summary, a body and optionally files from its own folder.
3. A card appears in the transcript and, at the same time, in the Inbox: the recipient, the text, the files, and **Don't send**, **Edit** and **Send**. The recipient is found by searching Cinna's users; an ambiguous or unknown name is settled on the card by picking a person.
4. **Edit** changes the recipient, title, summary and body, and can remove files (never add one); a resolved recipient is changed with **Change** beside *To*, and **Revert** puts the agent's version back. **Send** uploads exactly what the card shows. **Don't send** sends nothing and tells the agent it was declined.
5. The agent is told the outcome in a sentence it can act on: sent, declined, or failed with the reason.

### Receiving

1. A message arrives. If the Cinna window is not in front, the OS shows the sender and the title. A click opens the Inbox.
2. The Inbox shows a card: sender, date, title, summary and the files (each can be saved). The badge counts it.
3. The person chooses:
   - **Open with agent…** — pick one of this computer's folder agents, and a new chat or one of its recent chats. The chat opens with `message.md` and the message's files attached, and the composer prefilled. **Nothing is sent**; the person reads, edits and sends.
   - **Make a task…** — a Backlog task for a chosen agent holding the message's text. It does not run until the person approves it in the Inbox.
   - **Reply** — text back to the sender, as `Re: <title>`, in the same thread.
   - **Archive** — out of the list, into the history.
   - **Mute <name>** — behind ⋯.
4. The **Messages** toggle in the Inbox swaps the list for the history: received messages already handled or archived, and messages this person sent, newest first. A row expands into its thread. An archived one can be unarchived. A sent message links back to the chat it was sent from, when this computer knows it. **Muted people** close the list, each with an unmute.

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
- **Notifications carry the sender and the title only**, never the summary, body or files, because notifications reach lock screens. They follow the [desktop notifications](../../ui/desktop_notifications/desktop_notifications.md) switch and the same "no Cinna window is focused" rule. A message already waiting when Cinna starts, an archived one and a muted one never notify.
- **Refused before any card, so nothing is uploaded.** A file path that is absolute or outside the agent's folder, a symlink anywhere on its way, a folder, a missing file, a secret or excluded name (`.env*`, `.pem`/`.key`, `credentials/`, `.git`, `.claude`, `node_modules/`, `.DS_Store` and other dot-names) or one over the limits; two paths that differ only in letter case; text over its limits; more than 20 files; more than 50 MiB. Each refusal is one sentence naming the file and the rule, so the agent can correct itself. The card's Send checks the files again, because they may have changed while the card waited.
  - **Exclusions match in any letter case**, as core's do: `Credentials/`, `Node_Modules/` and `.GIT` are refused like their lower-case forms. Core casefolds every path segment, so a check that compared exactly would pass a file the server then refuses after the person pressed Send.
  - **`app-data/` is refused except `app-data/storage/`**, which is the one part a message may carry (the kit's `files` description says so since core 1.43.0). A path under it, in any case, is judged by the normal rules on what follows, so `app-data/storage/credentials/`, `.env`, `.git`, dot-names and `node_modules/` inside it are still refused, and a file named `storage` directly under `app-data/` is refused as app data. [Artifact publishing](../artifacts/agent_publish.md) shares the exclusion function but still refuses all of `app-data/`: only a message has a reason to carry storage.
  - **A case-only duplicate is refused before the card** (`a.txt` and `A.txt`), because core refuses it with a 400 and a case-insensitive disk would make the two one file. An exact duplicate is kept once.
- **A failed send keeps the card open** with a sentence: core's refusals the person can act on (no such recipient, sending to oneself, a rate limit) leave Send, Edit and Don't send in place. The sentence ends "Remove those files and send again." only when the refusal is about files or paths; an over-limit or unrelated 400 or 413 is shown as core said it, since advice to remove files would send the person after the wrong cause. A retry reuses the send's one `client_ref`, so an upload the server already took is answered with the first message and never duplicated. Only a refusal a retry cannot fix settles it as failed.
- **A stop during an upload never claims it did not happen.** If the turn stops or the wait times out while the upload is in flight, the call waits for it; if that takes too long the agent is told it may have reached the person and to check **Messages** before sending again.
- **A reply is text.** Up to 500 characters go as the summary alone; longer text becomes the body with its start as the summary. A reply that is a retry reuses its `client_ref`. Sending a reply marks the original handled.
- **Replies link back.** A message sent from a chat remembers that chat on this computer only, so a reply, found by message or thread, can offer **Open the chat it was sent from**.
- **A chat opened on a message gains `reply_to`.** In such a chat the agent's `messages_send` schema carries `reply_to` and it must be that message's id, and the recipient is its sender. In any other chat the parameter does not exist.
- **Open with agent is all or nothing.** If the chat cannot be marked as opened from the message — which is what withholds the Cloud grant — the action fails and nothing is attached.
- **Emails carry the sender, the title and a link only (D9)**; that is core's, and the desktop never sees it.
- **Anyone on the instance can message anyone (D3)**; mute is the control.

## What this does not do

- No tool to list, read, archive or reply to received messages: agents send, people receive.
- No read receipts, no delete from here, no group messages.
- Cloud agents do not have `messages_send`; it is a folder agent's tool.
- Messages are not synced between devices by Cinna's sync and have no local copy of their text: the desktop holds the Inbox list in memory and rereads from the server after a restart.
- A task made from a message does not attach its files; it names them and says the message holds them.

## Architecture Overview

```
Send:    Agent -> cinna MCP messages_send -> checks -> Approval card (transcript + Inbox)
         -> Send -> POST /api/v1/messages (multipart, one client_ref) -> server -> recipient

Receive: server -> socket event (poll while it is down) -> main's in-memory list
         -> Inbox snapshot + badge + OS notification
         -> Open with agent -> chat attachments + prefill (unsent)
         -> Make a task -> Backlog task, outside-content gate
         -> Reply / Archive / Mute -> server
```

## Integration Points

- [The Inbox](../../jobs/tasks/inbox.md) — the message card, the badge and the **Messages** history; the approval's row.
- [Agent Publish](../artifacts/agent_publish.md) — the same "the tool is the gate" design and card shape.
- [The Task Dispatcher](../../jobs/tasks/task_dispatcher.md#the-outside-content-gate) — the approval a message task needs.
- [Handover Bus](../../jobs/tasks/handover_bus.md) — the standing Cloud grant a message never uses.
- [Desktop Notifications](../../ui/desktop_notifications/desktop_notifications.md) — the OS notice.
- [Kit Contract](../../agents/local_agents/kit_contract.md) — the tool's schema lives in the kit's `protocols/messages.schema.json`.
- [File Attachments](../file_attachments/file_attachments.md) — what Open with agent attaches.
- [Technical details](user_messages_tech.md); [LLM sheet](user_messages_llm.md).
