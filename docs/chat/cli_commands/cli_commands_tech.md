# CLI Commands — Technical Details

## File Locations

### Shared

| File | Role |
|------|------|
| `src/shared/cliCommands.ts` | Pure parsing helpers. `CliCommand` interface (`slug`, `name`, `description`, `command`) and `extractCliCommands(skills)` — walks an agent card's `skills[]`, filters for `id.startsWith("cinna.run.")` or `tags` including `cinna-run`, and normalises each into a `CliCommand`. Imported from both main (card extraction) and preload (type surface). |

### Main Process

| File | Role |
|------|------|
| `src/main/services/agentService.ts` | `listCliCommands(userId, agentId)` — loads the agent row, resolves its access token, calls `fetchAgentCard(cardUrl, token)`, and returns `extractCliCommands(card.skills)`. Returns `[]` for non-A2A agents or agents without a `cardUrl`. Emits a trace log with `{ agentId, count, durationMs }` on success. Does not persist — the card cache is still driven by `testAgent`. |
| `src/main/ipc/agent_a2a.ipc.ts` | Registers `agent:list-cli-commands` handler. Wraps `agentService.listCliCommands` in `ipcErrorShape` and returns `{ success, commands, error? }`. Network-family failures (ECONN*, ETIMEDOUT, terminated, socket hang up, …) are logged at `debug` to avoid flooding the logger overlay during transient backend blips; other failures stay at `warn`. |
| `src/main/agents/a2a-client.ts` | Unchanged — `fetchAgentCard` is reused for the on-demand card fetch. |

### Preload

| File | Role |
|------|------|
| `src/preload/index.ts` | Exposes `window.api.agents.listCliCommands(agentId)` returning `{ success, commands: CliCommand[], error? }`. Imports `CliCommand` from `src/shared/cliCommands.ts`. |

### Renderer

| File | Role |
|------|------|
| `src/renderer/src/hooks/useCliCommands.ts` | TanStack Query hook. Query key `['agents', 'cli-commands', agentId]`, `enabled` gated on a truthy `agentId`, `staleTime: 15_000`, `retry: 1` (one retry covers a transient blip without amplifying outages), `refetchOnWindowFocus: true` (card refreshes when the user returns to the agent screen). Re-exports `CliCommand` for colocation with consumers. |
| `src/renderer/src/components/chat/CliCommandPopup.tsx` | Thin wrapper around the shared [Mention Popups](../mention_popups/mention_popups.md) primitive — binds `CliCommand`, declares the `Terminal` icon, `Agent Commands` header, `w-80` width, and a 2-line-clamped `cmd.description` secondary. Primary label is the invocation string (`cmd.command`, e.g. `/run:status`). |
| `src/renderer/src/components/chat/ChatInput.tsx` | Adds `/` to `TriggerChar` and to `findTriggerToken`. Invokes `useCliCommands(promptSourceAgent?.id)` alongside the existing prompt extraction; memoises the result array. New `filteredCommands`, `commandPopupOpen`, `selectCommand`, and a `commandGate` in `handleInput`. `activeListLength` and the Enter/Tab branch extended to cover the command popup. ARIA wiring (`aria-expanded`, `aria-controls`, `aria-activedescendant`) extended. |

### Plugin commands

| File | Role |
|------|------|
| `src/shared/cliCommands.ts` | `CliCommand.plugin` (`CliCommandPlugin`: `name`, `title`, `argumentHint`, `args`); `commandArgFields` (the form's fields), `composeCommandMessage` (quoting rules), `splitCommandArgs` (quote-aware `$1`…`$9` split, shared with main's expansion), `parseCommandInvocation`, `runAgainForm` |
| `src/main/services/pluginCommandMenu.ts` | `listPluginCommandEntries` — the entries, merged by `agentService.listCliCommands` after `listFolderCliCommands` when the agent's commands are `catalog` (not the development agent) |
| `src/main/services/pluginTree.ts` | `readPluginCommand` returns `argumentHint` and `args` besides template and description |
| `src/renderer/src/components/chat/CliCommandPopup.tsx` | `commandGroupLabel`, group headings via `getGroup`, trailing form button, key-hint footer; `MentionPopup` gained `footer` and `renderTrailing` |
| `src/renderer/src/components/chat/PluginCommandDialog.tsx` | The form: Insert and Send |
| `src/renderer/src/stores/pluginCommandRun.store.ts` | Per-chat published plugin commands and the Run again request, from the transcript's link (`MessageBubble.tsx`) to that chat's composer (`ChatInput.tsx`) |
| `src/renderer/src/hooks/useAddonDirectory.ts` | Addon changes invalidate `['agents','cli-commands',agentId]` |

### Sent command card

| File | Role |
|------|------|
| `src/shared/cliCommands.ts` | `sentCommandFor(text, commands)` — the offered command whose invocation the trimmed text opens (followed by whitespace or the end); `sanitizeSentCommand(raw, content)` — main's check of the renderer's command: every field the right type and under its cap (strings 300, hint 500, at most 9 args of 100), `command` starts with `/` and opens `content`; anything else is `null`, never an error |
| `src/shared/ipcPayloads.ts` | `RunSendPayload.command?: CliCommand \| null`, used by `run:start` and `run:send`; never reaches the engine |
| `src/main/db/sentCommands.ts` | In-memory registry between the IPC boundary and the saved row: `rememberCommandOf(payload)` (sanitizes, remembers, returns the payload without `command`), `rememberSentCommand`, `takeSentCommand`, `forgetSentCommand`. Keyed by chat and trimmed text, oldest first, 16 per chat and 64 chats |
| `src/main/services/runQueueService.ts`, `src/main/services/runExecutionService.ts` | `submit` and `start` call `rememberCommandOf` past their refusals; a refused turn, a queued item taken back, removed or edited, and a batch (several queued texts joined into one row) call `forgetSentCommand` |
| `src/main/db/messages.ts` | `messageRepo.saveUser` calls `takeSentCommand(chatId, content)` and writes the result to `messages.command` |
| `src/renderer/src/components/chat/SentCommandCard.tsx` | `SentCommandCard`, `resolveSentCommand(content, stored, offered)` (stored command if it still opens the text, else the offered one, else null), `sentCommandBody(content, command)` — `none`; `text` (the value alone) when `runAgainForm` gives one field, which covers a single `args:` entry, a single hint token, a free-text hint and the as-sent fallback, and for any `/run:` command; else `rows` (label and value per field up to the last filled one). The text body sits in `BubbleClampBox` |
| `src/renderer/src/components/chat/BubbleClampBox.tsx` | The user bubble's clamp (box, fade, Show more / Show less over `useBubbleClamp`), shared by `UserMessageContent` and the card's text body |
| `src/renderer/src/components/chat/MessageBubble.tsx` | Takes `command` from the message row; renders the card in place of `UserMessageContent` when `resolveSentCommand` finds one |
| `src/renderer/src/stores/pluginCommandRun.store.ts` | `usePublishedCommands` — the chat's published commands, `/run:` ones included (the card needs them for old messages); Run again still reads the plugin ones |

The registry exists because a user row is saved on several paths (a started turn, a queued message sent later by the drain, a mid-turn steer saved with the turn, a late message saved on its own), and threading the command through each would touch all of them. It is in memory only, as the queue is: a message cannot outlive the app between submit and save. The entry is taken by text, so two identical messages in a row each get theirs in order; an entry left behind by a send that ended without a row would otherwise give its command to the next identical message, which is why every refusal path forgets it.

`ChatInput.tsx:enterCommand` is the Enter branch of the `/` list: it compares the token under the caret with `command.command`, requires no fields (`commandArgFields`) and an otherwise empty composer (no text, `pastes`, `pathRefs`, `pendingAttachments`, `pendingNotes`), and sends through `handleSendRef` (or, when the text had to be set first, the send-once effect via `tellAgentPendingRef`). Otherwise it calls `selectCommand`.

`ChatInput.tsx` keeps the form's `/token` span (`commandForm`), so Insert and Send replace exactly that token; Run again has no span and goes through `tellAgent` or appends to the draft. Mid-turn sends of these commands: [Marketplace Plugins](../../agents/local_agents/plugins.md).

## Database Schema

CLI commands are fetched fresh from the agent card every time they are requested; the list itself is not persisted. The one stored piece is on a sent message: `messages.command`, a nullable JSON text column holding the `CliCommand` the user row was sent with (schema in `src/main/db/schema.ts`, added by `migrateMessages` in `src/main/db/migrations/messages.ts`, null for every older row and for any row sent without a matching `/` entry). It is display metadata only; the engine receives the message text.

## IPC Channels

| Channel | Direction | Payload | Response |
|---------|-----------|---------|----------|
| `agent:list-cli-commands` | renderer → main | `agentId: string` | `{ success: boolean; commands: CliCommand[]; error?: string }` |

## Services & Key Methods

- `src/main/services/agentService.ts::listCliCommands(userId, agentId)` — fetches the agent card and returns parsed CLI commands. Throws `AgentError('not_found')` if the agent row isn't owned by the user; returns `[]` for non-A2A agents or missing card URLs. Emits a structured trace log (`CLI commands fetched`, `{ agentId, count, durationMs }`) so the logger overlay can correlate user actions with the external card fetch.
- `src/shared/cliCommands.ts::extractCliCommands(skills)` — pure parser. Accepts `unknown` (defensive against raw card JSON), filters by skill id prefix `cinna.run.` or tag `cinna-run`, and derives `command` from `examples[0]` with a `/run:<slug>` fallback.

## Renderer Components

### CliCommandPopup

- Thin wrapper over the shared `MentionPopup<T>` primitive — see [Mention Popups](../mention_popups/mention_popups.md) for the listbox shell, ARIA semantics, theming, and outside-click handling
- Wrapper-specific config: `Terminal` icon, `Agent Commands` header, `w-80` width, 2-line-clamped secondary

### ChatInput extensions

- `TriggerChar` union extended to `'@' | '#' | '/'`
- `findTriggerToken` scans backward for any of the three trigger characters
- `commandPopupOpen = triggerChar === '/' && commands.length > 0`
- `filteredCommands` matches **only** `slug` and `command` (the signature parts) — `name` and `description` are intentionally excluded so a filter like `/status` does not pull in commands whose human-readable text happens to contain "status"
- `selectCommand(cmd)` replaces the `/filter` token with `cmd.command` (no auto-send, consistent with `#`)
- `commands` memoised via `useMemo(() => cliCommands ?? [], [cliCommands])` so the filter `useMemo` stays stable across renders that leave the query data unchanged

## Configuration

- No new settings, env vars, or feature flags. Discovery is entirely driven by the agent card's `skills[]` and the `cinna.run.*` / `cinna-run` convention documented in `CINNA_DESKTOP_CLI_COMMANDS_INTEGRATION.md`.

## Security

- Access tokens for the card fetch are resolved by `resolveAccessToken` in `src/main/agents/drivers/a2aConnection.ts`, which `agentService.listCliCommands` imports. Which token it returns is decided by the agent's `capabilities.auth`: a synced agent uses the user's Cinna JWT, and a hand-added agent uses its encrypted per-agent token. No secrets cross the IPC boundary.
- Inserted invocation strings travel as plain text through the normal messaging pipeline; there is no client-side shell execution or expansion.
