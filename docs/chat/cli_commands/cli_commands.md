# CLI Commands

## Purpose

Surfaces the shell commands that a Cinna agent exposes via its `CLI_COMMANDS.yaml` (see `CINNA_DESKTOP_CLI_COMMANDS_INTEGRATION.md`) as an in-input command picker. Typing `/` at the start of a word in the chat input opens a modal popup listing the active agent's CLI commands; selecting one inserts the invocation string (`/run:<slug>`) into the textarea so the user can send it.

## Core Concepts

- **CLI Command** — A named shell command declared in an agent's `docs/CLI_COMMANDS.yaml` (a file inside the remote agent's workspace, not in this repo). Exposed to external clients as an `AgentSkill` whose `id` starts with `cinna.run.` (or whose `tags` contain `cinna-run`). Invoking `/run:<slug>` in a chat runs the command server-side with no LLM turn. <!-- nocheck -->
- **Slug** — The portion of the skill id after `cinna.run.` — e.g. `cinna.run.check` → `check`. Used to form the invocation string when `examples[]` is absent on the skill.
- **Invocation string** — The text inserted into the textarea on selection. Sourced from `skill.examples[0]`, falling back to `/run:<slug>`.
- **Prompt-source agent** — Same rule as the `#` (example-prompts) picker: in an active chat it's the chat's bound agent, on the new-chat screen it's the agent currently selected via the agent selector or `@`-mention.
- **`/` trigger** — Typing `/` at the start of the input or after whitespace opens the CLI-command popup. The popup replaces the `/filter` token with the chosen command's invocation string when accepted.

## User Stories / Flows

1. User opens a chat bound to a cinna agent (or selects one on the new-chat screen)
2. User types `/` at the start of a word → a popup opens above the input listing the agent's CLI commands
3. User filters by typing characters (matched against slug, name, command string, and description)
4. User navigates with ArrowUp/ArrowDown and accepts with Enter or Tab → the `/filter` token is replaced by the full invocation string (e.g. `/run:check`)
5. User can edit further or send as-is — selecting does **not** auto-send
6. Pressing Escape, clicking outside, or moving the cursor past a whitespace boundary closes the popup without inserting

## Business Rules

- CLI commands only come from agents that expose `cinna.run.*` skills (or skills tagged `cinna-run`) on their agent card. Agents without such skills leave the `/` trigger inert.
- The agent card is fetched on demand from the main process with the agent's resolved access token. Fetch results are cached via TanStack Query with a 15 s stale time; card refreshes happen automatically when the prompt-source agent changes or the window regains focus (matches the backend's "re-fetch when the user returns to the agent screen" guidance).
- Empty `CLI_COMMANDS.yaml`, missing card, or a card-fetch error all collapse to "no commands" — the `/` trigger is silently disabled.
- The `/` trigger shares the popup-state slot in `ChatInput` with `@` and `#` — only one popup is open at a time; switching trigger characters replaces the popup's contents.
- Unlike `#`, there is no pre-input tag cloud — commands only surface via the modal popup.
- Selecting a command inserts text; the user must still press Enter or click Send to dispatch the message. The backend's `/run:*` routing then executes the shell command without an LLM turn — stdout and stderr stream back as A2A `tool_result`-kind parts and render in a `ToolResultBlock` directly under the bash tool invocation (see [A2A Streaming Pipeline](../../agents/agents/streaming_pipeline.md) and [Conversation UI](../conversation_ui/conversation_ui.md)).
- **CLI commands are dispatched verbatim.** A `/run:<slug>` message is only meaningful in a direct-A2A chat — it streams unmodified to the bound agent, whose backend parses the `/run:*` invocation server-side without an LLM turn. The composer applies no transformation to the wire content. The `/` popup only surfaces for the bound or selected agent, so it does not appear in orchestrated chats (which have no single bound agent).
- `/` is only recognised as a trigger at the start of input or after whitespace — typing a slash mid-word (e.g. inside a file path) does nothing.

## Plugin Commands in the `/` List

A kit folder agent's pinned [plugins](../../agents/local_agents/plugins.md) bring slash commands of their own. They are listed after the agent's own `/run:` commands, under headings: **This agent**, then **<Title> plugin** per plugin. The header reads **Commands** and a key-hint footer appears only for an agent that has any, decided on the unfiltered list so the headings and footer do not come and go while the user narrows the list by typing.

- **Enter inserts `/<plugin>:<command> `** with the caret after the space, for typing arguments by hand. It does not send, even when the whole command is already typed while the list is open: a second Enter sends. The one exception is a command that takes no arguments, typed out exactly (the token is the command's whole invocation) with nothing else in the composer: a plugin command with no fields, or any of the agent's own `/run:` commands. Enter then sends at once, on the composer's own path (refusals and the queue apply), since there is nothing left to type. Any text, paste, path chip, attachment or note beside the token, a partly typed name, or a command that takes arguments still inserts: sending would carry the other content with the command, or skip the arguments. Tab and click always insert.
- **→, or the row's trailing button, opens a form** (`PluginCommandDialog`): the command's name, plugin and description, and a field per argument. The fields come from the command file: named `args:` give one field each; an `argument-hint` made only of bracketed tokens (`[pr] [priority]`) gives one per token; any other hint gives one free-text field with the hint as placeholder; neither gives no field. **Insert** puts the composed message in the composer to be edited; **Send** sends it on the composer's own path, refusals and queue included. When the composer holds other text around the `/token`, the form offers **Insert** only, as the primary button (Enter in the last field inserts): Send would carry that text with the command, which would no longer lead the message or would take the text as its arguments. The form never runs anything itself. → on an agent's own command moves the caret as usual.
- **A value is double-quoted only when it must be** (whitespace, or a leading `"`) in the composed message, so it stays one argument (`$1`) to the engine that splits on quotes. A backslash alone does not quote, since quoting would change `$ARGUMENTS`; empty trailing values are dropped, empty ones between kept as `""`.
- **A sent command is a card.** A user message that opens with `/<plugin>:<command>` or `/run:<slug>` renders in its bubble as a command card, not as text: a terminal icon and the invocation, an (i) that shows the command's description on hover or keyboard focus, a sub-line (**<Title> plugin**, or **This agent** for a `/run:` command), and its arguments. A command that takes one argument (one `args:` entry, one bracketed hint token, or a free-text hint) shows only the value, as text across the card's width with no label: the common case, where the argument is a message. Arguments that do not fit the fields, and any `/run:` command's arguments, show the same way, exactly as sent. Two or more arguments are labeled rows (field label and value as sent), up to the last filled one. Text keeps its line breaks and stays selectable, and long text is clamped with Show more / Show less like a plain user bubble, with the header and Run again staying put. No arguments, no body. Copy text and Save to Notes still take the message verbatim.
- **Which command the card shows is decided when the message is sent, not when it is read.** The composer sends the `/` entry it offered along with the text, and the message is stored with it, so a card keeps its description, plugin title and fields after the plugin is removed or the agent changes. A message from before commands were stored, or whose command did not survive (below), gets a card only while the chat's composer still offers a matching command, and is plain text otherwise. A redacted message, or one edited in the queue, is saved with different text from the one the command was offered for, so it has no stored command and falls back the same way. The stored command is checked in main (types and sizes, and that the text opens with its invocation); one that fails is dropped and the message is sent regardless, since a card is only presentation.
- **Run again** is a button on the card, shown for a plugin command the chat's agent still offers; it opens the same form pre-filled. (It was a small link in the bubble's footer; the card replaced it.) The composer publishes its commands per chat, so a command the agent no longer has (plugin removed or turned off for the agent) shows no button, while the card itself stays. A `/run:` command has no form and so no button. When the sent arguments do not fit the command's fields, or composing the fields would not reproduce the sent argument text exactly (`$ARGUMENTS` sees the string, so a re-quoted value would send something else), the form is one free-text field holding them exactly as sent, so Send repeats what was sent.
- **Turning a plugin off for the agent, or adding or removing one, refreshes the list at once.**
- **What the list promises.** An entry is one a send will run on OpenCode, Codex and Antigravity (Cinna expands it) and on Claude (its wrapper plugin). The list is not filtered by Claude's wrapper rules: a pin the wrapper skips (reserved or duplicate name) is still listed.

**Future, not built:** engines report their own commands when a session starts (ACP `available_commands_update`, such as Claude's built-ins). Cinna drops them today; showing them as a third group in the `/` list is a candidate next step.

## Architecture Overview

```
Renderer:
  promptSourceAgent (boundAgent ?? selectedAgent)
    └─ useCliCommands(agent.id)            [TanStack Query]
         │
         ▼
  ChatInput
    '/' in textarea → CliCommandPopup
      select → replace '/filter' with command.command (e.g. "/run:check")

Main process:
  agent:list-cli-commands IPC
    └─ agentService.listCliCommands(userId, agentId)
         │
         ├─ fetchAgentCard(agent.cardUrl, accessToken)
         └─ extractCliCommands(card.skills)   [shared/cliCommands.ts]
```

## Integration Points

- [Agents](../../agents/agents/agents.md) — The `/` picker works for any A2A agent with a card URL; access tokens are resolved the same way as normal A2A messaging.
- [Remote Agents](../../agents/remote_agents/remote_agents.md) — Cinna-synced agents are the primary source of CLI commands (the backend enforces the `CLI_COMMANDS.yaml` contract).
- [Example Prompts](../example_prompts/example_prompts.md) — Shares the trigger-popup state machine with `@` and `#` inside `ChatInput`.
- [Command Results](../command_results/command_results.md) — The assistant-side family: a platform command's output renders as a `Command:` block; the user's own `/` message renders as the card described here.
- [Conversation UI](../conversation_ui/conversation_ui.md) — The card is a user bubble's content in place of its text.
- [Messaging](../messaging/messaging.md) — A selected command becomes ordinary message text; the normal send flow dispatches it to the agent, which executes the shell command server-side.
- [Keyboard Shortcuts](../../ui/keyboard_shortcuts/keyboard_shortcuts.md) — The `/` trigger reuses the ArrowUp/Down/Enter/Tab/Esc popup conventions documented there.
