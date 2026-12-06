# Capability Discovery

## Purpose

A folder agent that needs access to a system it has no tool for can look through what the account may add (plugins, skills, MCP connectors), propose one in the chat, and carry on once the person has decided. The person sees a card built from the catalog's own data, never from the agent's words, and the agent hears the outcome in a `[Cinna]` message instead of asking for raw credentials or writing a client of its own.

## Core Concepts

- **Capability** — one addon (a plugin, a skill or an MCP connector) from any source the agent's [addon directory](addons.md) lists, other than connectors already on this computer. Named by a **ref**, `<source>:<id>`, exactly as search returns it.
- **Search and propose** — the two tools `capabilities_search` and `capabilities_propose` on the `cinna` MCP server, beside the task, artifact and brief tools ([Agent Task Tools](../../jobs/tasks/agent_task_tools.md)). Search returns catalog rows (title, summary, publisher, source and its trust class, what it adds, what credentials it needs, whether it runs code, whether it is already installed, and the next action). Propose takes one ref and a short plain-text reason.
- **Proposal** — what a propose call creates: a persisted record with a state, shown as a **card** in the transcript at the call's place. It belongs to the chat and the profile and survives a reload and a relaunch.
- **Building mode of a chat** — a per-chat flag, off for a new chat. It turns on when the person starts a build from **Start building** (that chat opens in it), when a capability call in the chat switches it, or from the optional **Switch to building** on an old refused row. It is not the prompt's "Building mode" section ([engine](engine.md)), which the agent follows on its own judgement; this one is held by the app, because the app cannot see the agent decide something.
- **Trusted source** — a source the person has said to install from without asking, for one agent or for all of theirs.
- **Continuation** — the `[Cinna] …` message the app posts into the chat when a proposal reaches a final state. It starts the agent's next turn.

## User Stories / Flows

1. **Switched by the call.** The person asks for something that needs a system the agent lacks. The agent says in one line that it is switching to building mode and searches. A capability call in a conversation-mode chat switches the chat itself and goes on: no refusal, no button, no click. The transcript gets one status line, "Switched this chat to building mode", saved while the agent's turn is still running and so shown when the turn ends; it starts no turn of its own, because the agent's turn is the one that continues. A **Switch to building** button survives only on a refused search row saved by an older version; clicking it still works. Chats opened by **Start building** are already in building mode.
2. **A proposal.** The agent proposes a ref and ends its turn. The card shows the catalog's title, publisher, source and what the item adds and needs; the agent's reason is on its own labelled plain-text line. **Install** and **Dismiss** are the actions. The title carries a small badge for the kind (plugin, skill, connector).
3. **Install.** **Install** waits for the agent's running turn to end (the step list starts with that wait), then adds the item, step by step: download and verify, pin, start connectors and prepare credentials for a plugin; link for a skill; connect for an MCP connector. A failure marks the step that failed and offers **Retry** and **Dismiss**; dismissing a failed install is told to the agent as any dismissal, but the failure, already reported, is not reported again.
4. **Sign in.** If the item still needs credentials once added, the card lists each as a **Sign in** row. When there is exactly one and it is an OAuth application's, a manual install opens the system browser itself; the row then reads that it is waiting for the browser and offers to reopen it. The card follows the credential changing, so finishing in the browser needs no click back. **Skip sign-in** settles the proposal as installed with those credentials left unconnected, and the agent is told so.
5. **Continuation.** After the agent's turn ends, the next one starts from a `[Cinna]` message naming what was installed, which credentials are connected, and any new skills, commands and servers. In the transcript it is one centred status line, with the words actually sent behind a chevron.
6. **Dismiss.** The agent is told the person dismissed it and not to set it up by hand without asking.
7. **Always install from a source.** For a source the admin curates, **Install** has a menu over it, "Always install from *source*", for this agent or for all the person's agents. Later proposals from it install on their own, with a one-line note on the card and an **Undo** while it stays installed. **Undo** removes the item and tells the agent.
8. **Settings → Profile → Agents** lists the trusted sources under **Auto-install sources**, each with a one-click stop. Stopping one means its next proposal asks again.

## Business Rules

- **The agent's words never decide.** The ref is resolved again through this agent's own directory; the card and the continuation are built from that entry. The agent's reason is displayed, as plain text, and nothing else of its text is. This is why a tool result is called catalog data in the tool's own description: an item's title or summary is third-party text.
- **Building mode is never refused on desktop.** The first version refused in conversation mode so that only the person could turn the flag on, as a barrier between a prompt-injected agent and a stream of cards. The refusal cost a click and a turn for what was plainly a building request, so it was dropped. What still bounds a stream of cards is the open-proposal limit, the admin's policy and the person's own Install. The flag is never switched back off.
- **Unattended chats switch too** (tasks, schedules). Nobody is there to see the status line, and under `auto_allowed` a trusted source may then install without anyone asking. This is current behaviour, flagged to the product owner, not a settled decision.
- **Refusals are results, and every refusal is persisted** so its card can be drawn: `disabled` (the admin's policy), `conversation_mode` (kept in the contract and in old rows; desktop no longer produces it), `limit` (five proposals already open in the chat), `not_found`, `not_runnable`, `not_allowed` (the admin forbids what it runs: hooks or a local server, or the entry is blocked), `already_installed`. Only a call that is malformed or from a chat that is no longer this agent's conversation is an error.
- **Policy.** The admin's `agent_proposals` setting is `off` (both tools refuse `disabled`), `propose` (every proposal asks) or `auto_allowed` (a trusted source installs without asking). A core that sends none reads as `auto_allowed`; see [the admin's policy](addons.md#the-admins-policy).
- **Install waits for the turn.** The engine's process is replaced to pick up what was added, which would end a reply that is still being written. Nothing is installed under a running turn.
- **Automatic install has five guards, all of which hold or the proposal is an ordinary one:** policy `auto_allowed`; the source is admin-curated (marketplaces, not the catalog and not a public registry); the item is a plugin or a skill; it has no hooks and no local-process server; the person trusted that source for this agent or for all; and fewer than three automatic installs have happened in the chat. When a trusted source fell short on a guard, the card says which. The menu to trust a source is offered only for items that pass the item-level guards, so the person is never invited to trust something that could not be installed unasked.
- **An automatic install never opens a browser.** Its sign-ins wait as rows on the card until the person acts.
- **At most five open proposals per chat** (waiting, installing or waiting for a sign-in). Parallel proposals are counted again after their lookups, so a burst cannot exceed it.
- **One continuation per proposal**, posted once and only after the chat's turn ends. A continuation whose turn could not start is released and posted at the next app start (for proposals settled in the last day). An install the app quit during is marked failed at start, with no continuation, because nobody is in the chat to tell. An install nobody is running that has not moved for fifteen minutes reads as failed.
- **An Undo while the continuation is still waiting for the turn** posts the removal's continuation too, so the agent never keeps believing the item is installed.
- **The next turn must load what was added.** Before a ready or undone continuation, the agent's engine process is retired. On Claude the session is reloaded into the new process, which reads its plugins and skills again. On the other engines a session fixes its skill list when it starts, so the agent's chats are made to start a fresh session (the transcript is replayed into it), every chat of the agent and not only this one, since the others would otherwise resume with the old list. See [engine](engine.md).
- **Guest and local profiles are offered the public MCP registries only.** They have no Cinna account, so there is no core catalog, marketplace or trust to offer; the same tools work over the registries.
- **An older core is not an error.** Search asks core's capability search; a missing route (404 without a coded detail, or 405), a failure to answer, or no Cinna account falls back to searching the agent's own addon directory, scored by how many query words an entry mentions. A coded "not found" from core is an answer: nothing matched.
- **What this does not do.** It does not install things the person did not see unless a trusted admin source says so; it does not add connectors already on this computer; it is not offered to vault agents, nested runs or another agent's chat; it does not edit the agent's instructions; it never switches the engine.

## Where it differs from core's contract

The tool names, row fields, refusal codes and `[Cinna]` wording follow the cinna-core `capabilities/1` protocol. Four things are desktop's own:

- **Proposal ids are local.** The `proposal_id` a propose call returns names a row in this computer's database, not one on the server.
- **Resolve through the directory, source from core.** The ref is resolved through the desktop's addon directory, because that entry carries what the install needs anyway. For a Cinna account the trusted item's source is then taken from core's capability resolve, because core names a marketplace by its own id and the person's trust rests on that id; if core cannot answer, the directory's source stands. A plugin ref arrives from core as `core-marketplace:<id>` while the directory lists it as a marketplace plugin; both spellings find it.
- **Desktop step names**: wait for the turn, download, pin, connectors, credentials, link, connect.
- **No socket event.** The card is kept current by the app's own proposal-updated and building-changed events.

## Architecture Overview

```
Agent turn ── capabilities_search / capabilities_propose (cinna MCP server, conductor bridge)
     │                    │
     │                    ▼
     │         capability service ── core search ─┐ (older core / guest: addon directory)
     │              │  resolve through the directory, judge, persist, broadcast
     ▼              ▼
 transcript ◄── proposal card ── Install / Dismiss / Sign in / Skip sign-in / Retry / Undo
                       │ (waits for the turn to end)
                       ▼
          addon directory add ──► plugin / skill / connector service, credentials, browser sign-in
                       │
                       ▼
          retire process, reset sessions ──► [Cinna] continuation ──► next agent turn
```

## Integration Points

- [Agent Addons](addons.md) and [its technical details](addons_tech.md): the directory, the add and remove paths, and the admin's policy a proposal is judged by.
- [Marketplace Plugins](plugins.md), [Agent Skills](skills.md): what an install of each kind does.
- [Service Credentials](../service_credentials/README.md): the sign-in rows are skill and plugin credential slots, signed in the way Finish setup and the composer do ("Sign in").
- [Agent Task Tools](../../jobs/tasks/agent_task_tools.md): the `cinna` server the tools join, with the same session gate as the artifact and brief tools.
- [Turn Completion](../../chat/messaging/turn_completion.md): the `cinna` turn origin the continuation carries.
- [Engine](engine.md): the session rebuild and the building-mode prompt rule that tells the agent to search first.
- [E2E](../../development/e2e/e2e_llm.md): the scripted and the billed live spec.

See [Technical Details](capability_discovery_tech.md).
