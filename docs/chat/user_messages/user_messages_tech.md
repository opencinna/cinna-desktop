# User Messages — Technical Details

Behaviour and rules: [User Messages](user_messages.md). Sheet for agents working in the code: [user_messages_llm.md](user_messages_llm.md).

## File Locations

**Shared**
- `src/shared/messages.ts` — every type and channel name of both halves, `MESSAGE_LIMITS`, `MESSAGE_APPROVAL_PREFIX` (`msg_`), `isWaitingMessage`, `personName`, the reply limits (`REPLY_SUMMARY_LIMIT` 500, `REPLY_SUMMARY_CUT` 480, `REPLY_TEXT_MAX`).
- `src/shared/inbox.ts` — `InboxSnapshot.userMessages`.
- `src/shared/desktopNotifications.ts` — `NotificationOpenChat` is a chat or `{ view: 'inbox' }`.

**Main — sending**
- `src/main/services/messages/messageToolProvider.ts` — `MESSAGES_TOOL_SCHEMAS`, `MESSAGES_REPLY_TO_SCHEMA`, `MessageToolProvider`: argument and file checks, the approval, the upload.
- `src/main/services/messages/messageAgentTools.ts` — `messageToolProviderFor(session)`: null unless the session is a folder agent's own and the profile's support is true. Wired in `services/conductorBridge.ts` beside artifacts.
- `src/main/services/messages/messageApprovals.ts` — the in-memory registry of pending sends, keyed `msg_<toolCallId>`.
- `src/main/services/messages/messageSend.ts` — `messageMultipart`, `resolveRecipient`, `messageSendError` (core's refusal to a sentence), `MESSAGE_POST_TIMEOUT_MS` (100 s).
- `src/main/services/messages/messageFiles.ts` — `checkMessageFiles`, `readMessageFiles`.
- `src/main/services/messages/messagesSupport.ts` and `messageService.ts` — the support answer per profile; `messagesPromptGate.ts` — the gate prompt assembly reads.
- `src/main/kit/messagesProtocol.ts` — the schema's kit path and `MESSAGES_PROTOCOL_VERSION`.
- `src/main/services/localAgents/promptAssembly.ts` — `MESSAGES_SEND_PROMPT_LINE`, `messagesSendBullets`.

**Main — receiving**
- `src/main/services/messages/messageSync.ts` — `createMessageSync`: the in-memory copy, full read, deltas, poll, `onNewWaiting`.
- `src/main/services/messages/messageActions.ts` — `createMessageActions`: history, thread, Open with agent, Make a task, Reply, Archive, Mute, save a file, and the pure helpers (`messageHeader`, `messageMarkdown`, `taskDescription`, `replyTitle`, `replyParts`, `attachmentNames`).
- `src/main/services/messages/messageInbox.ts` — the production wiring of both, `folderAgents`, `onUserMessagesWaiting`, `followActiveProfileMessages`.
- `src/main/services/inboxService.ts` — `waitingUserMessages` into `InboxSnapshot.userMessages`.
- `src/main/services/dashboards/remote/coreEvents.ts` — the socket, now held by named reasons.
- `src/main/host/desktop/notificationService.ts` — `showUserMessage`, `userMessageNotificationContent`.
- `src/main/ipc/messages.ipc.ts`; `src/main/hub/core.ts` starts the follow when a profile is ready and on every support change.
- `src/main/db/userMessages.ts` — `userMessageOriginRepo`; `src/main/db/chats.ts` (`chatRepo.setOpenedMessageId`).

**Renderer**
- `components/messages/MessageApprovalCard.tsx` (`MessageApprovalForRequest`), `MessageSendToolBlock.tsx` (the transcript's tool row), `MessagesHost.tsx`; mounted from `App.tsx`; `MessageStream.tsx` renders the block.
- `components/inbox/InboxUserMessageCard.tsx`, `InboxMessagesHistory.tsx`, `InboxView.tsx` (the row kind `message`, the **Messages** toggle, the approval row `msg_…`).
- `hooks/useMessages.ts` (support, approvals, history, thread, agents), `hooks/useInbox.ts` (`inboxWaitingCount`), `hooks/useNotificationOpenChat.ts` (opens the Inbox).

## Database Schema

`src/main/db/migrations/user-messages.ts` (creation and one nullable column, no DML):
- `chats.opened_message_id` — the message opened in the chat, written by Open with agent only, never at insert, leaves `updated_at`. Its presence adds `reply_to` to the tool and removes the standing Cloud grant.
- `message_support` — the last *supported* answer per (profile, server) so a relaunch offers the tool before core answers; a definite "no" deletes the row.
- `user_message_origins` — (user, message id) to the chat a sent message came from, with the thread id; read by message or thread id.

`src/main/db/migrations/tasks.ts`: `tasks.outside_digest` — sha256 of a message task's title and description, untrusted until `trusted_digest` equals it; never synced.

The received messages themselves have **no table**: main keeps them in memory and rereads after a restart.

## IPC Channels

All `ipcHandle`, in `messages.ipc.ts`; every answer is data, refusals included.
- `messages:support`; `messages:approvals` (chat), `messages:approval` (request id), `messages:answer-approval` (`{requestId, action: send|cancel, edits?}`), `messages:search-users`.
- `messages:refresh`, `messages:agents`, `messages:mark-read`, `messages:archive`, `messages:mute`, `messages:history`, `messages:thread`, `messages:open-with-agent`, `messages:make-task`, `messages:reply`, `messages:save-file`. Waiting messages arrive with `inbox:list`.
- Pushed: `messages:approvals-changed`, `messages:support-changed`, `messages:changed` (`{profileId}`).

## Services & Key Methods

- **Offering the tool.** `messageToolProviderFor` returns null off a folder agent's own session or without support; `messagesPromptGate` closes the prompt line in the same cases, so an agent never reads about a tool it lacks. Support is a signed-in `cinna_user` profile whose `/.well-known/cinna-desktop` says `messages >= 1`; the last yes is persisted, a failing discovery retries with a growing delay capped at 30 s.
- **`MessageToolProvider.callTool`.** Unknown arguments, over-limit text and bad files fail before any card (result `failed`, never `isError`). The result is always `{status, message}` with `sent`, `declined` or `failed`. The approval announces itself as `needs_input` with the `msg_` id on the root turn so the Inbox records it; `openQuestions.ts` excludes `msg_` and `art_` from the open-question list. `reply_to` must equal the chat's `opened_message_id`.
- **`messageApprovals`.** One answer at a time; parks for `REQUEST_PARK_TIMEOUT_MS` (an hour) or an abort. A send core refused for an actionable reason is a `retry` attempt (card stays, sentence shown); `terminal` (`client_ref_conflict`, `client_ref_used`) settles failed. A stop or timeout while an upload is in flight waits for it, up to `UPLOAD_GRACE_MS` (2 minutes); past that the call settles `failed` with `SEND_STILL_IN_PROGRESS`, never a claim that nothing was sent.
- **Files.** `checkMessageFiles` walks each path's segments through `exclusionFor` (shared with artifact publishing, now case-insensitive), skipping the first two when they are `app-data/storage` in any case; a case-folded set refuses a case-only duplicate. `messageSendError` adds the "Remove those files" advice only when core's detail starts `These files cannot be uploaded`, `Duplicate path` or `Invalid path`, or mentions a path. `checkMessageFiles` (before the card) and `readMessageFiles` (at Send): the read opens the file and compares device and inode with what the check saw, so a swap while the card waited is caught.
- **`messageSync`.** Starts from `follow(profileId)` when the profile is ready and its core supports messages; stops when it does not or the profile closes. First a full paginated read of `box=inbox` and `box=archived` (no cursor), then deltas per box with `updated_since` and `updated_since_id`, never `skip` beside a cursor (core answers 422). **Cursors move only after both boxes were read**, so a failed archived read cannot drop inbox messages. Deletions are not in deltas: `user_message_updated` rereads in full, `user_message_received` reads a delta. `me` (`/users/me`) decides direction. A standing `coreEvents` want with reason `messages` keeps the socket; while it is not live, a delta every `MESSAGE_POLL_MS` (60 s), and one on reconnect and window focus. Core's JSON is read as untrusted shapes. Every change publishes `messages:changed`; a newly waiting message after the first read goes to `onNewWaiting`.
- **`coreEvents`.** `want(userId, on, reason)` holds the connection per reason (`dashboards`, `messages`); it closes (debounced) only when the last reason lets go, and a new session reopens it for every reason the old one held. Events handled: `user_message_received`, `user_message_updated`, each with `meta.message_id` only.
- **`messageActions.openWithAgent`.** Reads the full message, downloads the files (`MESSAGE_LIMITS.fileBytes` cap), creates a chat bound to the agent or checks the chosen one is that agent's, **marks it `opened_message_id` before attaching anything and fails whole if it cannot**, ingests `message.md` plus the files as ordinary attachments (`attachmentNames`: base names, unique, none called `message.md`) through `fileService.ingestSyntheticContent`, then marks the message handled (a failure there only leaves it waiting). Returns the chat, attachments and prefill; the renderer fills the composer draft. Offers only enabled local folder agents that take attachments, not vault agents.
- **`messageActions.makeTask`.** `taskAuthoringService.prepare` and `taskService.create` with `status: 'new'`, `deviceLocal: true` and `outsideDigest`. Handled afterwards.
- **`messageActions.reply`.** Needs a `client_ref` from the renderer (one per opened reply form); title `Re: …` within 200 characters; refused when the sender's account is gone. It refreshes the sync afterwards, since core marked the original handled.
- **The outside-content digest.** `taskService.ts:outsideContentDigest` is the file's digest, else `outsideDigest`; `hasUntrustedContent` and `outsideContentRefusal` use it. `taskDispatchService.ts` reads the gate's digest through the same function, so a message task gets one card per digest like a file. `taskToolService.ts:bindToChat` refuses a task with untrusted content that has no file, and passes `allowOutsideContent` only for a file task, so an agent cannot take a message task over through `tasks_report`.
- **The Cloud grant.** `delegationService.ts` treats a request as outside when the session's chat, or the chain root's chat, has `opened_message_id`, or when the running task has `outsideDigest` or was created in such a chat. An outside request asks in the Inbox with the grant set.
- **Notifications.** `showUserMessage`: setting `desktopNotifications` on, a profile open and the active one, no focused window, not already shown (`SHOWN_RUNS_LIMIT` ids). Title is the sender, body the message title (or **Sent you a message**); a click raises the window and pushes `{view: 'inbox'}`, kept as pending like a chat click until the renderer takes it. Under `CINNA_BACKGROUND_WINDOW` it is logged, not shown.

## Configuration

- Server side: discovery `messages: 1`; the limits in `MESSAGE_LIMITS` mirror core's (title 200, summary 500, body 200 KB, 20 files, 25 MiB each, 50 MiB total).
- The desktop notifications switch governs the OS notice; nothing else is configurable.
- Kit contract 1.42.0: `protocols/messages.schema.json`, `kit.json` `protocols.messages`. `src/main/services/messagesProtocolParity.test.ts` holds the registered tool, and with `reply_to` the one property named in `x-conditional-properties`, to the bundled schema. A disagreement is settled in core, never in the bundle.

## Security

- The token never leaves main; `cinna-http` logs the path without its query (a user search term is the person's).
- Received content is untrusted: header, unsent prefill, outside-content approval, no standing Cloud grant, no tool that reads messages. None of these may be loosened by one route (a new "open" path included) without the others.
- Sending always asks; no setting reaches it.
- Messages are readable by the server. The desktop stores no received text and no sent text; only the origin chat id.
- Files are checked twice, never follow a symlink, and secrets are refused. The Send card carries `message-storage-note`, the one-line server-readability notice (D15).

## Verification

Unit: `messageToolProvider`, `messageApprovals`-by-provider, `messageFiles`, `messageSend`, `messagesSupport`, `messageSync`, `messageActions`, `messagesProtocolParity`, `notificationService`, `coreEvents`, `taskDispatchService`, `taskService`, `taskToolService`, `delegationService` tests; renderer `MessageSendToolBlock.test.tsx`, `InboxView.userMessages.test.tsx`. E2E specs are in `e2e/specs/`, written by another change.
