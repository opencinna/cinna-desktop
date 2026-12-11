# User Messages — LLM sheet

Behaviour: [user_messages.md](user_messages.md); files: [user_messages_tech.md](user_messages_tech.md).

## Invariants (break none)

- Exists only when `messagesSupport.supportedNow(profile)` — discovery `messages >= 1`. Tool, prompt line, Inbox rows, toggle, notification, sync, socket want: all gated on it.
- Messages are readable by the server. Never describe them as end-to-end encrypted or private.
- Sending always asks: the gate is `MessageToolProvider` + `messageApprovals`, not an engine permission. No "always allow", no setting.
- Agents have no read/list tool. Nothing in `messageActions` / `messageSync` may be reachable from a tool provider.
- Received content = material. Every new entry point must: put the fixed `messageHeader` over it, leave the composer unsent, mark the chat `opened_message_id` before attaching (fail whole otherwise), create tasks with `outsideDigest`, and keep the standing Cloud grant off.
- Mute is silent: archived, no notification, sender not told.
- Notification = sender + title only.
- Tool result is always `isError: false` with `{status: sent|declined|failed, message}`.
- One `client_ref` per send call and per opened reply form, reused on every retry.
- Delta cursors advance only after both boxes were read.
- Never name future transports or senders in docs.

## Where things are

| Need | File |
|---|---|
| tool schema, `reply_to`, checks | `src/main/services/messages/messageToolProvider.ts` |
| pending send registry, timeouts | `messageApprovals.ts` (park 1 h, upload grace 2 min) |
| POST body, recipient, refusal sentences | `messageSend.ts` (post timeout 100 s) |
| file checks (twice, inode) | `messageFiles.ts` |
| in-memory list, deltas, poll (60 s) | `messageSync.ts` |
| Open with agent / Make a task / Reply / history | `messageActions.ts` |
| wiring, folder agents, waiting listener | `messageInbox.ts` |
| types, limits, channel names | `src/shared/messages.ts` |
| gate digest | `taskService.ts:outsideContentDigest`, `hasUntrustedContent` |
| task binding refusal | `taskToolService.ts:bindToChat` |
| Cloud grant exception | `delegationService.ts` (`openedMessage`, `messageTask`) |
| notification | `notificationService.ts:showUserMessage` |
| socket reasons | `coreEvents.ts` (`dashboards`, `messages`) |

## Tables

`chats.opened_message_id`; `message_support`; `user_message_origins`; `tasks.outside_digest`. Received messages: no table.

## Channels

`messages:*` (see tech); pushes `messages:approvals-changed`, `messages:support-changed`, `messages:changed`. Approval id `msg_<toolCallId>`.

## Kit

Contract 1.42.0 `protocols/messages.schema.json`. Change the tool only in core, `make kit-sync`, then `messagesProtocolParity.test.ts` / `MESSAGES_TOOL_SCHEMAS` must agree; `reply_to` is `x-conditional-properties`.

## Pitfalls

- A chat opened on a message that is not marked loses the Cloud-grant protection: always write `opened_message_id` first.
- `skip` beside a cursor is a 422.
- A deleted message is not in a delta: `user_message_updated` rereads in full.
- The prompt line sits outside the building-mode section (a model read it as a building rule inside it).
- Add new message-bearing IPC as data (`ok:false, message`), never a thrown code.
