# User Messages — LLM sheet

Behaviour: [user_messages.md](user_messages.md); files: [user_messages_tech.md](user_messages_tech.md).

## Invariants (break none)

- Exists only when `messagesSupport.supportedNow(profile)` — discovery `messages >= 1`. Drafts, cloud targets, session origin and the follow-up additionally need `draftsSupported(support)` (`level >= 2`); a level-1 core must see step 1 behaviour and no draft request. Tool, prompt line, Inbox rows, toggle, notification, sync, socket want: all gated on it.
- Messages are readable by the server. Never describe them as end-to-end encrypted or private.
- Sending always asks: the gate is `MessageToolProvider` + `messageApprovals`, not an engine permission. No "always allow", no setting.
- Agents have no read/list tool. Nothing in `messageActions` / `messageSync` may be reachable from a tool provider.
- Received content = material. Every new entry point must: put the fixed `messageHeader` over it, leave the composer unsent, mark the chat `opened_message_id` before attaching (fail whole otherwise), create tasks with `outsideDigest`, and keep the standing Cloud grant off.
- Mute is silent: archived, no notification, sender not told.
- Notification = sender + title only.
- Tool result is always `isError: false` with `{status: sent|declined|failed, message}`.
- The card's Delegate always opens a new chat (no `chatId` from the UI; main still accepts one). It navigates only while the Inbox is still the active view.
- A reply dialog holding text is not dismissible (`DialogShell dismissible=false`): Escape and outside presses keep it; only Cancel closes it.
- A file chip previews only when `previewKindFor(name, mimeType)` is non-null; otherwise it saves. `messages:read-file-preview` re-derives the kind in main and refuses a type with no preview.
- One `client_ref` per send call and per opened reply form, reused on every retry.
- Delta cursors advance only after both boxes were read.
- A draft is core's and readable by the server; the desktop keeps only the in-memory pending list. Only its owner's Send sends; one `client_ref` per draft in main, reused on every retry.
- Draft answers are data (`MessageDraftOutcome`); 409/422 reread the draft and the card stays; the card writes its own answers into the query cache.
- The send card's actions are one primary split button: Send, chevron `message-more-actions` -> Edit / Revert (editing only) / separator / Don't send. Only Send is outside the menu.
- The card's files are pills like a received message's chips. A pill previews when `previewKindFor` allows it, saves otherwise, right-click Download; none of it answers the card. Draft files: `messages:read-draft-file-preview` / `messages:save-draft-file` (level 2). Folder-agent approval files: the agent-file preview by `MessageFile.absPath`; main re-authorizes inside the folder, and a moved folder leaves `absPath` stale as for Send.
- Re-send never sends without the person's Send: opening, Re-send and editing post nothing; `messages:resend` is called only from the card's Send. One `client_ref` per Re-send session, a new one per entry to the edit. Only a sent message can be re-sent, and a reply keeps its `reply_to` and recipient.
- The history opens the shared card components (`MessageComposeCard` in `sent` mode, `UserMessageCardBody`), never copies of them (`ux_rules.md` §13, one opened view). A change to the Inbox or send card shows in the history by construction; do not fork it. The thread's rows are `MessageRowLine`, the history row's own.
- The history's modal is held by `InboxMessagesHistory`, not by its row; while a Re-send edit is open it is not dismissible (only Revert leaves). The dialog is the card: `bare` mode and `layout` on `MessageComposeCard`, `bare` on `UserMessageCardBody`, the title and state pill (`MESSAGE_STATE_CHIP`, via `DialogShell titleAside`) as the heading, actions in the footer. Do not draw a card inside it.
- Never show a message person by name alone. The server's name can be changed to pass for someone else, so every place a sender or recipient appears (rows, card lines, the To line, the reply dialog, the mute confirm, toasts, notification titles, the `messages_send` result) carries the email: `personLabel` / `recipientLabel` for text (`Name <email>`), `PersonName` on screen. A new surface uses one of them, never `person.name` directly.
- Delegate on a handled received message in the modal is Open with agent: always a new chat, then the modal closes. **Delegated to** is `chats.opened_message_id` read back (`messages:delegations`, `chatRepo.listOpenedFromMessage`): trashed and hidden chats are not listed, newest first. A successful Delegate invalidates `MESSAGE_DELEGATIONS_KEY`.
- A decided draft's follow-up (`[Cinna]` row + agent turn) is collected once per draft into the chat bound to its session, never failing the chat.
- A pulled core task with `outside_origin` gets `outsideDigest`; `approve_outside_content` goes to core only when the task was approved locally.
- Never name future transports or senders in docs.

## Where things are

| Need | File |
|---|---|
| tool schema, `reply_to`, checks | `src/main/services/messages/messageToolProvider.ts` |
| pending send registry, timeouts | `messageApprovals.ts` (park 1 h, upload grace 2 min) |
| POST body, recipient, refusal sentences | `messageSend.ts` (post timeout 100 s) |
| file checks (twice, inode) | `messageFiles.ts` |
| in-memory list, deltas, poll (60 s) | `messageSync.ts` |
| Delegate (`openWithAgent`) / Make a task / Reply / history / file preview | `messageActions.ts` |
| History modal (sent card, received card, thread rows) | `InboxMessageModal.tsx`, `MessageRowLine.tsx`; sent mode in `MessageComposeCard.tsx` |
| Re-send | `messageActions.ts` (`resend`), `messages:resend` |
| Delegated to | `chatRepo.listOpenedFromMessage`, `messageActions.delegations`, `messages:delegations`, `useMessageDelegations` |
| People as text | `accountLabel`, `personLabel`, `recipientLabel` (`src/shared/messages.ts`), `PersonName.tsx` |
| Inbox card, file chips, reply dialog | `InboxUserMessageCard.tsx` (`MessageFileChips`, `ReplyDialog`) |
| wiring, folder agents, waiting listener | `messageInbox.ts` |
| types, limits, channel names | `src/shared/messages.ts` |
| gate digest | `taskService.ts:outsideContentDigest`, `hasUntrustedContent` |
| task binding refusal | `taskToolService.ts:bindToChat` |
| Cloud grant exception | `delegationService.ts` (`openedMessage`, `messageTask`) |
| notification | `notificationService.ts:showUserMessage` |
| socket reasons | `coreEvents.ts` (`dashboards`, `messages`) |
| draft actions, client_ref, 409/422 sentences | `messageDrafts.ts` |
| pending drafts, vanished-draft read, `draftChanged` | `messageSync.ts` |
| draft follow-up | `draftFollowUp.ts`, `draftFollowUpRows.ts`, `draftFollowUpService.ts`; `a2aTaskCollect.ts` (`matchUserMessage`) |
| draft card / transcript part / Inbox row | `MessageDraftCard.tsx`, `MessageDraftPart.tsx`, `InboxView.tsx` (`InboxDraftRow`) |
| cloud Open / Task | `messageActions.ts` (`openWithCloudAgent`, `makeCloudTask`) |
| outside-origin pulled task | `taskSyncService.ts`, `cinnaTaskAdapter.ts` |

## Tables

`chats.opened_message_id`; `message_support`; `user_message_origins`; `tasks.outside_digest`. Received messages and drafts: no table; step 2 added no migration.

## Channels

`messages:*` (see tech); pushes `messages:approvals-changed`, `messages:support-changed`, `messages:changed`, `messages:draft-changed`. Approval id `msg_<toolCallId>`.

## Kit

Contract 1.44.0 `protocols/messages.schema.json`. Change the tool only in core, `make kit-sync`, then `messagesProtocolParity.test.ts` / `MESSAGES_TOOL_SCHEMAS` must agree; `reply_to` is `x-conditional-properties`; the desktop's results are `x-hosts.desktop` (no `pending`).

## Pitfalls

- A chat opened on a message that is not marked loses the Cloud-grant protection: always write `opened_message_id` first.
- `skip` beside a cursor is a 422.
- A deleted message is not in a delta: `user_message_updated` rereads in full.
- The prompt line sits outside the building-mode section (a model read it as a building rule inside it).
- A draft path that forgets `draftsSupported` sends a step 1 core requests it does not have: gate on `level >= 2`, never on `supported` alone.
- One `client_ref` per draft, in main: a new one per click turns a lost answer into a second message.
- The follow-up must not run twice: the action here and core's event both announce a decision.
- Do not put a draft answer in a mutate-level callback; the card may unmount while it runs.
- `messages:changed` must cancel then invalidate the inbox, history and draft queries (`useUserMessageEvents`): a plain invalidate joins a first fetch in flight, so after a profile switch the history keeps an empty answer from before main's first sync and the Inbox can miss cards for 5 s.
- Re-send asks core who this account is (`deps.me`) when the sync's `me` is unknown; without it every message reads as received and Re-send refuses a sent one.
- Add new message-bearing IPC as data (`ok:false, message`), never a thrown code.
