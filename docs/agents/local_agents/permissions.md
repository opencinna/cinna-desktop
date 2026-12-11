# Local Agent Permissions — what an agent may do, and what it must ask first

> **The engine half of this is verified against the real binary — see [The OpenCode Engine Contract](opencode_contract.md) §2 and §4.** That document records how a pattern in the profile is actually matched, which rule wins when two match, what the shell tool is gated on, and the proof that OpenCode's own saved grants are user-global. Every rule below rests on one of those observations; none of them is inferred from the OpenAPI document.

## Purpose

What a folder agent is allowed to do on the user's machine, who decides, and where the decision is kept. The selected engine supplies its base policy: OpenCode uses a **static profile** generated into its config, while Claude, Codex and [Antigravity](antigravity_engine.md) use their own approval mechanisms. A **standing grant** records what the user has since said may stop being asked, and is shared infrastructure for all four engines. On the [Claude](claude_engine.md) engine, the agent's **Approvals** setting decides whether Claude Code's own reviewer answers first, and by default it does.

## Core Concepts

- **Permission Profile** — the `permission` block written onto every OpenCode agent entry in the generated config (`CONVERSATION_PERMISSIONS`). Identical for every OpenCode folder agent unless that agent's `cinna-agent.json` overrides it. It is not per-conversation and not editable from the UI
- **Permission Ask** — the engine parking mid-turn on an ACP `session/request_permission` request, rendered as a [Parked Request](agent_turn.md#permissions-and-questions-are-tool-parts-there-is-no-permission-part-kind) in the transcript with **Allow once / Always allow / Deny**
- **Action** — the name the engine that raised the ask gave the operation. On the OpenCode engine that is a coarse one (`bash`, `edit`, `write`, `read`, `webfetch`, `external_directory`), coarser than the tool: the `write` tool asks under `edit`. On the [Claude](claude_engine.md) engine it is that engine's own tool name (`Bash`, `Edit`, `WebFetch`). Codex uses namespaced `codex:<kind>` actions, and Antigravity `antigravity:<kind>`. **The engine vocabularies remain separate**, so a rule written on one engine cannot silently authorise the other; what they share is only the sentence the user reads
- **Standing Grant** — one remembered decision: this agent may take this action on this resource without asking again. `{action, pattern, scope, decidedAt}`, stored in that agent's desktop state — `app-data/desktop.json` for a kit folder, a file under `<userData>/external-agents/` for a [bare](bare_agents.md) one, since adoption does not write desktop state into that folder
- **Grant Scope** — how widely a grant's pattern reaches: `exact` (the resource character for character), `origin` (a URL prefix the desktop synthesised), `action` (the whole action, from an ask that named no resource). **Recorded, never inferred from the pattern's characters**
- **Approvals** — separate per-agent settings for [Claude](claude_engine.md), [Codex](codex_engine.md) and [Antigravity](antigravity_engine.md). Codex on Ask settles the same kind of asks for a folder agent (see its approvals rule below). Antigravity defaults to **Ask for approval** (its `default` mode asks for every command and edit; for a folder agent Cinna answers in-folder edits, the agent's own scripts and a few read-only commands itself); **Automatic** is its `yolo` mode, where nothing is asked and no sandbox applies. Codex defaults to **Ask for approval** for sandbox escalations; **Automatic** delegates those to Codex's reviewer, within the same workspace-write sandbox. On Claude: who answers an ask *before* the desktop does. **Automatic** (the default) puts Claude Code's own reviewer in front — the classifier a terminal `claude` runs with auto mode on — and the desktop's block is the backstop for what it declines; **Ask every time** brings every command, edit, write and fetch to the block. A per-agent choice, set on the Permissions section of the agent page's Security tab, stored beside the grants for either kind of folder and never in a manifest; null is *no choice made* and reads as the default. There is no third value: the SDK's `bypassPermissions` and `dontAsk` would take the grants and the block out of the decision and are unreachable
- **Handovers** — a per-agent setting on the same tab, for a [bare](bare_agents.md) folder on any engine: whether a `brief.md` left in that folder's `.cinna/handovers/` runs without asking. It is not a permission the engine enforces and not part of the profile — it decides whether the desktop starts a turn at all — but it belongs here because it is the broadest standing permission a folder can be given: running a brief unattended runs whatever a file in that folder says, under that folder's own settings, hooks and MCP servers. It defaults to asking, lives in the agent's desktop state under `<userData>` rather than in the folder, and *Run automatically* is refused while git tracks or fails to ignore that directory — or, with no `git` binary, while the folder is inside any repository. A brief that says `execution: ask` is gated whatever the setting. See [File Handovers](../../jobs/tasks/file_handovers.md)
- **Delegations** — a kit agent's permission to receive local delegated work without an Inbox gate. **Cloud delegations** — a bare or kit requesting agent's permission to send work to cloud assignees without that gate. Both default to asking and live under `userData` rather than in a kit or adopted folder. Where one is set, a request that says `execution: auto` or says nothing runs without the gate; only an explicit `execution: ask` from the requester still asks. See [Handover Bus](../../jobs/tasks/handover_bus.md).
- **Permissions section** — the second section of the agent page's **Security** tab (the tab was once called Permissions; Agent Vault is its first section): what the profile allows, what the manifest has overridden, the list of standing grants with a per-row revoke, read from the vault's own store for a vault agent (locked: no rows, only a locked phrase; its Approvals mode is shown, not chosen; see [Agent Vault](../vault/vault.md)), and — for a bare folder — the **Handovers** setting above. For a Claude, Codex or Antigravity agent the OpenCode profile paragraph gives way to its own Approvals setting and its control, since the profile describes rules that are not in force on that engine. Its examples name files the folder actually has — for a bare agent, "editing its own `AGENT.md`" rather than the manifest and `credentials/.env`, because two fictional examples out of three is how a reader comes to discount the third, and the third is the sentence about a command reaching anything they can

## User Stories / Flows

### Ordinary work inside the folder, on OpenCode
1. The agent reads a file in its folder, writes a script, runs it. Nothing is asked and nothing appears in the transcript beyond the tool calls themselves
2. That is the profile, not a grant. Nobody had to allow it and there is nothing to revoke

### Something the folder boundary does not cover
1. The agent wants to open a file outside its own folder, fetch a URL, edit its own manifest or workflow prompt, run a command that names a key file, or run `sudo` / `rm -r`
2. The engine parks and a permission block appears **inside the streaming answer**, naming the action as a phrase — "The agent is asking to fetch from the web", not "asking to run webfetch" — with the resources listed under it
3. The user answers. The turn is still streaming; the answer goes back by request id, out of band

### Telling it to stop asking
1. The user clicks **Always allow**
2. Under the buttons, and only where the grant is wider than the ask, a line says what will be remembered — a URL widened to its origin, or an ask with no resources at all that can only be remembered as the whole action. For a path or a command the pattern *is* the resource listed two rows above, so the line is not shown; a sub-line that repeats what it sits under is noise
3. The rule is written to that agent's folder **while the user waits**, the engine is told `once`, and the transcript records "Allowed, and remembered for this agent."

### The same ask, later
1. A matching ask arrives on a later turn
2. **Nothing is written to the transcript.** No block appears, the engine is answered `once` automatically, and the tool call it authorises shows up on its own exactly as it would for anything the profile allows outright
3. A block that appeared and answered itself milliseconds later would be a widget the user cannot act on, in the middle of streaming text

### Reviewing what an agent may do
1. Open the agent page, choose **Settings → Permissions**. The tab states the profile in plain words, names any part of it the folder's own manifest has replaced, and lists every standing grant newest first
2. Each row can be revoked; **Forget all** clears them. The agent asks again next time it needs it
3. The tab carries a count badge, so a standing grant is discoverable without opening the tab

### The rule could not be saved
1. The store refuses the write — the folder has gone away, the disk is read-only
2. **The action still goes ahead.** The user said yes, and a failed write must not cancel a decision they made
3. The block says "Allowed once — the rule could not be saved." They are asked again next time

### Choosing who approves, on Claude
1. On a Claude agent's **Settings → Permissions** tab, the user reads one paragraph describing both settings — *Automatic*, which in testing approved everything it was shown including a force push and a change to the global git config, and *Ask every time* — and picks one from the **Approvals** select. No choice made shows as *Automatic*
2. The change saves at once and the control stays on the pick for the whole round trip. A refused save (the agent is mid-turn) is one line under the control and the select shows the stored value again
3. On *Automatic*, the next turn's routine commands run without a block; what the reviewer would decline reaches the grants and the block as on *Ask every time*. On a model without a reviewer the turn asks every time regardless and a notice in the transcript says why
4. On *Ask every time*, every command, edit, write and fetch is a block — or silent, where a grant already covers it — exactly as on the other engine

## Business Rules

### Codex approvals retain the sandbox and their complete request scope

Codex defaults to **Ask for approval**, with workspace writes permitted. Network access is disabled until escalated for chats, conductors, AI functions and vault agents, and **enabled in the sandbox** for a folder agent (kit or bare, either mode) and a build session: a folder agent's scripts call live APIs, and the sandbox would otherwise refuse them without even asking. **Automatic** uses Codex's reviewer inside that same workspace-write policy. Normal temporary-directory allowances remain, and reads do not all require escalation. The adapter calls the first mode `workspace-write` (it was `read-only` before codex-acp 2.0, whose `read-only` is now a real read-only sandbox Cinna never selects). `runtime.permissions` is an OpenCode profile override and is not translated for Codex.

On Ask, for a folder agent, Cinna settles some escalated asks itself, before the grants, silently, allow-once and writing nothing: an `execute` ask (or a retry of an already-started command, which carries no kind, when its call was opened as `execute`) that the shared own-command rule accepts (the agent's own script or a read-only basic, in its folder; see [Antigravity](#antigravity-approvals-ask-about-everything-or-nothing-and-promise-no-sandbox) and [Run commands](../../chat/run_commands/run_commands.md), which read the same rule). It additionally requires a cwd that real-paths inside the folder, no `additionalPermissions` or `url` in the ask, no network ask, and no `'` in the command (the adapter's unwrapping does not undo shell quote escapes, so such a line may not read as what runs). Edits are not settled: the sandbox writes in the folder without asking. Everything else asks, and a grant still has to match exactly. Chats, AI functions, conductors, build sessions and vault Codex are never settled. Without this, an own script run with a new argument or output file would ask every time, because Codex grants are exact.

The independent `codexApproval` value is stored with desktop state, never in the manifest. Both new and loaded sessions receive the selected mode before a prompt; a refusal stops startup. Grants answer only asks forwarded to Cinna.

Codex execute grants hold raw input, title, content and locations as **one exact scope**. The initial raw-input-only shape omitted SOCKS host and protocol carried in the adapter's presentation fields, allowing a saved grant for one host to cover another. Splitting command, cwd and extra privileges into separate resources would also let unrelated grants combine into broader rights. Edit asks retain every touched path; all must be covered. Unknown requests with no usable scope get an exact request-ID resource, never a whole-action grant. See [Codex security](codex_engine_tech.md#security).

### The card shows the command, never the grant key

The one-JSON-resource scope above is what is matched and remembered, and shown as is it read `{"rawInput":{"command":…}}`. A Codex or Antigravity command ask therefore shows the command in mono and, beneath it in muted text, `in <cwd>` plus an optional worded note for scope the command line does not carry (`with extra permissions: network`, `network access to host (TCP)`). The same label is used in the agent page's remembered permissions, the custom agent's remembered permissions and the ask line sent to a bridge. It is display only (`describePermissionResource`): the key is unchanged, so a grant covers exactly what it did. A shape the reader does not recognise is shown verbatim, so an unknown ask never hides part of what it covers.

### Antigravity approvals ask about everything or nothing, and promise no sandbox

`antigravityApproval` is `ask` (or null) or `auto`, stored beside the grants like Codex's and independent of it. Ask sets the server's `default` mode after every new and loaded session, so each command and each edit raises a `session/request_permission`. For a folder agent Cinna then settles some of those asks itself before the grants, silently and writing nothing: an edit whose files are all inside the folder, the agent's own script (any regular file in the folder or in a pinned skill's folder, so write-then-run is not asked, as OpenCode's profile also accepts), and a short list of read-only commands on in-folder paths. Hidden files, `.cinna/`, `.git/`, `credentials/`, secret-looking files and the instruction files still ask, as does anything the rule cannot parse. The server's own `auto_edit` mode is not used because it approves an edit to any path. Details in [Antigravity engine](antigravity_engine.md#models-and-approvals). Automatic sets `yolo`, where the server asks nothing. Cinna configures no sandbox for Antigravity in either mode, and the Permissions section of the agent page's Security tab copy says that rather than promising one: Automatic means unreviewed commands under the user's Google account. Chat modes, AI Functions, chat conductors and build sessions always run in `default`, and the folder rule never applies to them: they ask about everything.

A command grant is one resource, `{command, cwd}`: the command line **and** the directory it runs in, so allowing `ls` in one folder never allows it in another. An edit grant must cover every path in the ask's `locations`. Any other ask is held to its exact `rawInput`, else to its request id. The server's `allow_always` option (which carries its own security warning) is never chosen: a saved grant is answered `allow_once`, as on every engine.

**A question can arrive as a permission ask.** Antigravity's built-in `ask_question` raises `session/request_permission` with a call id starting `interaction_`, the question as its title and the answers as its options. That ask never reaches the grant store or the Allow/Deny block: it is shown as a single-choice question, and the chosen option is sent back. No answer is sent as *cancelled*. See [The Antigravity Engine](antigravity_engine.md#models-and-approvals).

### A session conducting a chat is not asked about Cinna's own tools

A session with a conductor lease — Cinna's MCP server attached and answering for a chat — has its permission asks for **Cinna's own tools**, the ones that server offered it, allowed silently: no block, no grant written, nothing in the transcript. This covers the hidden chat-owned runtime and a user's folder agent conducting a chat alike. Those tools are the conductor's whole job and the user attached them; an ask per call is an opaque widget with nothing to decide. Codex raises one for **every** MCP call (`codex.permission.mcp-call-asks`), so before this rule a Codex-conducted chat stopped on an Allow button for each specialist it called.

**The tool is identified only from what the adapter set for the call, never from its title**, because this answer is given without asking and a model must not be able to steer it:

- **Codex** — `rawInput.server === "cinna"` with a non-empty `rawInput.tool`, from the call's `tool_call` / `tool_call_update` (the last complete `rawInput` stands). The title is not enough: a shell call is titled with its command, and a command can be named `mcp.cinna.x`
- **Claude** — `_meta.claudeCode.toolName` starting `mcp__cinna__`. Its `rawInput` is the tool's input, model writing, so a `server: "cinna"` there means nothing
- **Antigravity** — the `_meta.mcp {server, tool}` the server sets on an asking call (`default` mode), on its `tool_call` and on the ask itself; Cinna's when `server === "cinna"`. A call that does not ask (`yolo`) is titled `Running <tool>` with no server at all. That bare name counts only on a call whose opening kind is `other`, since a shell call is titled with its command line, and the offered-tool check below then decides. The ask itself is read first, so an ask whose `tool_call` was not seen is still recognised
- **OpenCode** — the title of the call's **opening** `tool_call` only, starting `cinna_`: a registered tool name the model cannot invent. A later update's title can be model-written (OpenCode titles a bash call with its command), so a call first met as an update gets no title at all. In practice this branch no longer sees Cinna's tools: OpenCode 2 runs them inside Code Mode's `execute`, and the profile's `cinna_*` allow settles them in the engine, which never asks ([below](#an-agent-works-freely-inside-its-own-folder))

**And the tool must be one Cinna's server offered this session.** The name the adapter evidence yields (prefix stripped) is checked against the names the lease's MCP server served in the last `tools/list` it answered for that session; a name it never served is not Cinna's, whatever its prefix says. The prefix alone was not enough: OpenCode spells an MCP tool `<server>_<tool>`, so a user's own server named `cinna_x` with a tool `y` arrives as `cinna_x_y` — indistinguishable by name from a Cinna tool `x_y`. Before anything has been listed, and once the session's server is disposed, nothing is offered.

Anything else — a custom command, an engine this build does not know, a call whose evidence is missing, a tool the server did not offer, or **a session with no lease at all** — is left to the ordinary path (standing grant, else the block). That includes a chat-owned runtime without a lease: being chat-owned allows nothing by itself. The silent allow is decided per ask and records nothing, so no permission outlives the turn.

A **chat-owned** runtime has a second, earlier gate: an ask that does not name a Cinna tool at all is **rejected** silently, since that runtime may only ever use Cinna's tools. That gate is the older, looser predicate (the adapter's name, or the title when the engine reports none), so an ask it lets through but the adapter evidence or the offered list does not confirm falls through to the ordinary path rather than being allowed. **A chat in the Workspace tool policy is the exception:** its runtime has the engine's own file and shell tools, so this gate is skipped and its native asks take the ordinary path below — standing grant, else the block. See [Workspace chats](#workspace-chats).

#### A connected server's tools are asked about, on an agent that asks every time

"Cinna's own tools" is narrower than "whatever the endpoint offers". Cinna's MCP server also relays the tools of connected MCP servers (plugin-managed or user-added). On an agent whose **Approvals** is *Ask every time* (Claude, Codex and Antigravity; Ask is the default on the last two), a call to one of those is **not** allowed silently: a standing grant, else the block. That is work outside Cinna on someone else's server, and the user said to ask. Cinna's own tools, other agents, chat-owned runtimes and agents on *Automatic* stay silent.

- **Whose tool it is comes only from Cinna's own record**: `ToolProvider.toolSource`, kept per offered name in `ConductorMcpSession.offered` from the last `tools/list`. Never a title, an input, or the server's own hints; `readOnlyHint` is not passed on and not read. A tool whose source the record does not place is **asked about with no Always allow**, because there is nothing a grant could be tied to.
- **The grant** is action `connector:<MCP provider id>` with the resource `{server, tool}` as JSON, matched exactly: that tool of that server, with any input. A renamed server, or a plugin update that creates a new connector row, asks again.
- **The call is re-checked when it runs.** An allow tells the session which source was approved (`allow()`); if the call is now served by a different source, it runs nothing and says so, so a yes given for one server never covers another. The record resets on every prepare.
- **The input is display-only**: capped at 20,000 characters, never part of the grant, and kept in the transcript and in the Inbox request, so what the user approved stays readable.
- **The ask comes before `tools/call`** reaches Cinna's server, so the engine's MCP call timeout is not running while the user decides (the Codex contract asserts this).
- **Unattended runs** (scheduled, handovers, nested) park the same way and expire after an hour as a refusal. A Codex or Antigravity agent's scheduled run that uses connector tools therefore waits for an answer until the tool is always-allowed or the agent is set to Automatic.

Limits, deliberately:

- **OpenCode has no Approvals setting.** Its `cinna_*` allow (`CINNA_TOOL_PERMISSIONS`) settles these calls in the engine, unchanged. Asking there would need Cinna's MCP server to hold the call itself (`executeTool` in `conductorBridge.ts`), because Code Mode's inner ask names only `execute`, and then OpenCode's MCP call timeout would run while the user decides.
- **As for commands, Cinna asks about what the engine forwards.** An allow rule in Claude settings that a native folder loads pre-approves the tool.
- **Claude on Automatic with a model lacking auto mode (Haiku)** asks about commands, edits and fetches but not connector tools: the gate follows the setting, not the engine's mode.

### An agent works freely inside its own folder

The generated rules in this section apply to OpenCode; Codex's sandbox policy is described above.

A session's `location.directory` **is** the agent folder, so every resource the engine names is relative to it and a shell command starts there. `read`, `edit`, `write` and `bash` are therefore `allow`.

This is a deliberate widening. The profile before it allowed writes only under `app-data/` and only three shapes of command, which meant the agent could not write a script it had just been asked to write without a dialog. **A permission prompt that fires constantly is not a control; it is a thing users learn to click through.** What is left asking is what the folder boundary does not cover.

**Two allows reach outside the folder, both for the platform's own skill.** The `cinna-tasks` skill ([The Cinna Task Protocol](../../jobs/tasks/task_protocol.md)) lives in the app's bundled kit, which OpenCode is pointed at through `skills.paths`. Opening that skill (`skill`, pattern `cinna-tasks`, and likewise `cinna-artifacts` while the instance keeps [artifacts](../../chat/artifacts/agent_publish.md)) is allowed while every other skill asks, and `external_directory` allows each platform skill's own folder in the bundle (`skills/cinna-tasks/`, `skills/cinna-artifacts/`) while everything else outside the agent folder still asks. Without them every turn that used the task tools would stop at least once for a click on text the app itself ships. A manifest that sets its own `external_directory` replaces that entry whole, allow included, as any override does.

**A kit agent's own skills get the same two allows, scoped to them.** Its deliverable skills reach OpenCode through a links folder under `userData` ([Agent Skills](skills.md)), so each one is allowed by name in `skill` after `cinna-tasks`, and reads under that links folder are allowed in `external_directory`. `'*': 'ask'` stays first and the last matching rule wins, so a skill the agent did not author still asks. A manifest's own `skill` entry replaces the whole entry, these allows included.

**A kit agent may read the workshop kit.** Its `AGENTS.md` and the [guided first build](guided_build.md) send it to the kit copy two folders above the agent (`.cinna-kit`, present when it holds `kit.json`), and an ask per guide read stopped every building chat (found live on OpenCode). The folder is allowed in `external_directory` beside the skill read paths. The same allow would let the file tools edit it, so `edit` and `write` ask for `*.cinna-kit/*`: the copy is managed and a refresh replaces it whole, so an edit there is a mistake and one dialog says so. Only the file tools are held: the shell is allowed everywhere and a command aimed at the kit runs as any command does. On Antigravity the same reads go through Cinna's own-command rule instead ([Antigravity engine](antigravity_engine.md#models-and-approvals)): read-only basics under the kit and `kit.py validate` run unasked, everything else there asks.

**A kit agent may read the dashboard design pack** the same way, for the same reason: the dashboards prompt section sends it to `DESIGN.md` and the `example/` component in the desktop's `resources/dashboard-design/` ([Dashboards](../../ui/dashboards/dashboards.md#the-design-pack)), outside its folder, and an ask per read would stop every dashboard build. Only a kit agent whose prompt names the pack gets any of it; Codex needs nothing. Per engine, and always reads only:

- **OpenCode** — the pack's folder joins the skill read paths in `external_directory`, and `edit` and `write` ask for the folder (absolute, and its last two segments under a leading `*`), added after the manifest's own overrides so a manifest `edit`/`write` cannot drop the guard while the read allow stays. The shell is not held, as for the kit.
- **Claude** — one scoped rule in `allowedTools`, `Read(//<pack path>/**)`, and never a bare `Read` (which would shadow the permission request for every read, see [Claude engine](claude_engine_tech.md)) nor an added directory (which would open the pack to edits). Claude Code applies it to Glob and Grep as well; an edit or write there still asks.
- **Antigravity** — the own-command rule: reads under the pack and one `cp` out of it ([Antigravity engine](antigravity_engine.md#models-and-approvals)).

**Cinna's own tools are allowed in the engine, because OpenCode reaches them only through Code Mode.** OpenCode 2 puts every MCP server a session is given behind its built-in `execute` tool: the model writes code that calls `tools.cinna.<tool>(…)`, and the engine checks each inner call again as `cinna_<tool>` — in an ask that names the `execute` call and its code, not the tool, so the driver's Cinna auto-allow above cannot recognise it. There is no ACP switch to turn Code Mode off; the only one found is declaring the server in `opencode.json`, which would put Cinna's bearer token on disk and start a server per chat, and was rejected. So every profile ends with `execute`, `question` and `cinna_*` on `allow` (`CINNA_TOOL_PERMISSIONS`), and a chat runtime's replace policy is `{'*': 'deny', 'cinna_*': 'allow'}` plus those. With `execute` on deny a chat runtime would have no tools at all; on ask, every Cinna call would ask twice. Two costs, both accepted: **`fetch` inside `execute` is never permission-gated**, so an agent can reach the network without the `webfetch` ask — a folder agent's shell already could, but for a chat runtime, whose shell is denied, it is new; and a server named `cinna` or `cinna_…` (not `cinnabar`) in the user's global OpenCode config or a project `opencode.json` in the session's folder would match `cinna_*` — Cinna injects no other MCP server. The model has to be told the calling convention as well: the prompt's Cinna-tasks section names each call as `tools.cinna.tasks_report` and so on, because the engine's Code Mode catalog is cut to a token budget and does not list every tool, and a model told only the bare name went looking for it as a file.

### The catch-all has to be written down

`'*': 'ask'` is an explicit entry. OpenCode's own base rule is allow-everything for every permission name — read back off a running engine, not assumed — so a profile that enumerates only the tools it knows about leaves *every other tool* on allow, which is the opposite of what enumerating them was for.

### The last matching rule wins, not the most specific

The engine resolves a permission with a `findLast` over the concatenated rule list, and the desktop's block is merged **after** OpenCode's own base profile. Two consequences, both load-bearing:

- Our `'*': 'ask'` lands after their allow-everything, which is what makes it take effect
- Inside one permission name, `'*': 'allow'` must come **first** and the narrow shapes after it. Swap them and every narrow entry is dead — and dead in the direction of allow, silently

It also means our `read: {'*': 'allow'}` switches off the engine's own built-in `.env` protection. The desktop's secret-file entries are the only defence left, which is why they are not a duplicate of something the engine already does.

### The pattern language is not a glob, and a missed pattern fails open

A pattern is regex-escaped, then `*` becomes `.*` and `?` becomes `.`, anchored end to end. So `*` crosses `/` freely and **there is no `**`**.

`**/.env` compiles to something that *requires a slash*, so it never matches a `.env` at the agent-folder root — and the root is exactly where a resource is the bare string `.env`, because resources are relative to the worktree and the worktree is the agent folder. Written that way, the entry simply does not apply and the `'*'` rule above it decides: **a missed pattern fails open, and silently.** The profile therefore spells secret files as `*.env` / `*.pem` / `*.key`, spells identity files as exact relative paths, and spells `**` nowhere at all.

### Secret files are denied for writes as well as reads — for the file tools

`credentials/.env`, and anything matching `*.env`, `*.pem`, `*.key`, are `deny` under `read`, `edit` **and** `write`. Reads because the desktop never reads credential values and neither should the agent it runs — the kit's rule is that a value is read from inside a script and never printed, and an `ask` here would put a one-click path to pasting the user's secrets into a transcript behind a dialog nobody reads carefully. Writes because the folder is now writable: without the entry, `'*': 'allow'` would have made `credentials/.env` editable by the agent, which is a regression the widening could have shipped silently. The desktop's own `.env` editor is how a key gets written.

`credentials/.env` is listed even though `*.env` already covers it, so a reader does not have to run the matcher in their head to see that it is denied.

### Searching the folder never asks, and `grep` reaches what `read` denies

`grep` and `glob` are `allow`. Under `'*': 'ask'` they asked, and an unattended task's agent that grepped its own output to check its work stopped the turn on a click nobody was there to give. `glob` returns names only.

**`grep` is the accepted trade-off, and the secret-file rule does not hold through it.** OpenCode 2's grep runs ripgrep with hidden files included and matches its permission rule against the search **pattern**, never a path, so the `*.env` / `*.pem` / `*.key` entries that deny `read` cannot be written for it: a grep whose pattern matches a line in `credentials/.env` returns that line, value included. The shell's `grep -r` was already allowed by `bash: allow`, so the tool opens nothing the shell had not; what changed is that it no longer asks either. A search outside the project still raises `external_directory`.

### The agent's own identity files ask

`cinna-agent.json`, `docs/WORKFLOW_PROMPT.md`, `AGENT.md`, `AGENTS.md` and `CLAUDE.md` are what the agent *is* — the system prompt the conversation is running on, and the manifest binding it to a credential. The assembled prompt reserves rewriting them for [building mode](engine.md#the-desktop-context-block-and-building-mode), which only the person's own request enters — and **an instruction is not a control.** This entry is what still stands between an agent that talks itself into building and its own prompt. Rewriting them is the one edit inside the folder worth a dialog, and now it is worth exactly one, because *Always allow* remembers it. <!-- nocheck -->

`AGENT.md`, `AGENTS.md` and `CLAUDE.md` are the [bare agent](bare_agents.md) entries — a bare agent's instructions file is whichever of the three its folder has first — and the list covers both folder shapes and all three names at once rather than being built per agent. So every kit agent asks too: the kit scaffolds `AGENTS.md` and `CLAUDE.md` into each agent as its builder guides, and asking before those are rewritten is right for the same reason. One dialog on a file that is not this agent's identity costs far less than the profile's own stated rule quietly not holding for the one kind of agent whose whole identity is a single file.

**The entry is OpenCode's alone.** This profile is generated for OpenCode. On [Claude](claude_engine.md) and [Codex](codex_engine.md) nothing singles these files out — their approval settings govern every edit alike — so an agent that switches into building mode unasked is held back by the prompt text and nothing else. That is a known gap, accepted rather than overlooked.

**`README.md` is deliberately not on the list.** For a bare agent the README is the builder's guide — what an assistant opening the folder is briefed from, and what building mode names for the agent itself to read, as background — so rewriting it is as much a build step as rewriting the instructions file. Only the instructions files ask, and that is a considered position:

- The list is **global**, so adding `README.md` would ask on every kit agent's plain documentation — which the template ships. That is the fires-constantly failure the profile was widened to undo
- "Update the README" is ordinary work to ask an agent pointed at a repository for, in a way "rewrite your own instructions" never is
- The blast radii differ in kind. The instructions file changes what the agent *is* on the next turn, silently and durably, with no human in the path. `README.md` changes text a **person** then reads and pastes, and in the git working tree this shape targets it is visible in `git status` and revertible

What would reverse it: an init prompt consumed automatically rather than pasted by a person. The human is then no longer the control, and `README.md` belongs here — as a bare-only profile, since the first reason still stands.

### `sudo` and `rm -r` are an accident boundary, not a security one

They ask, and the honest reason is small: the accident they exist for is a confused model tidying up. A pattern over a command line is walked around with a `&&`, and anything that runs a shell can do anything the user can. `rm -r *`, `rm -rf *` and `rm -fr *` are three separate entries because each is a literal prefix — `rm -r *` does not match `rm -rf /tmp/x` — and none of them catches `rm --recursive` or `find . -delete`.

The two `.env` shapes under `bash` — `*.env*` and `*credentials/.env*` — are the same kind of guard. What the engine matches there is the full command text of each command node, **redirection included**, which is why `printf 'K=v' >> credentials/.env` asks. So they catch the obvious spelling of the mistake this exists for — a model that decides to `cat` a key file while debugging — and not a path built from a shell variable, a `base64 -d`, or a script that reads the key itself; nothing over a command line could. `*credentials/.env*` and not `*credentials/*`, deliberately: the kit ships `credentials/README.md` and expects the agent to read it, and a prompt on that would teach the user to click through these.

### The folder is a boundary for the file tools, not for the shell

This is the trade `bash: allow` makes, and it is stated here rather than left to be discovered. The engine gates a command by its **text**, and raises `external_directory` only for the path arguments of a fixed list of commands (`cd`, `rm`, `cp`, `mv`, `cat`, …). So `python3 -c "open('~/.ssh/id_rsa')"` raises nothing, and neither does a path assembled at runtime.

The desktop says this on the Permissions card in the user's own words — a command is like a terminal left open in that folder — rather than describing the profile as a fence it is not. **Anyone tempted to call this profile a sandbox should read this rule again.**

### OpenCode subagents run under the agent's policy

A subagent an OpenCode agent starts is a different agent to the engine: its own session, run as the agent it names, under *that* agent's rules, with nothing inherited from the one that called it. The profile above is written on the agent's own entry, so left like that it would govern the root and none of its subagents, and the built-in ones (`general`, `explore`, the latter allowed to run shell commands outside the folder) would run on the engine's own defaults. A nested subagent's call was seen not asking where the root's did.

So the generated config also carries the same policy at its top level, which the engine pushes onto every agent: the built-ins take it in place of their own rules, and a folder's `.opencode/agent/*.md` subagent without a `permission` of its own gets exactly it. Subagents may now nest three levels deep (`experimental.subagent_depth: 3`; the engine's default is 1, which refuses a subagent's own `subagent` call), and every level asks under the same policy as the root, so the depth opens no way around it.

- **One config can hold several agents' policies** (a chat runtime with its title utility), and the top level cannot tell which one spawned a subagent. When they all agree, that policy is used; when they differ, the top level denies everything, which no agent's own policy is looser than. Today that costs nothing: every multi-entry config consists of replace policies, under which the `subagent` call is itself refused
- **Known gap, not closed:** a subagent definition in the folder with its own `permission` frontmatter is applied after the top level and wins, and so can a user's global or project OpenCode config. The root's `subagent` call still asks before it runs, which is the only check on such a subagent

### `always` never reaches the engine

OpenCode's own *Always* writes `{projectID: "global", action, resource: "*"}` into the engine's session database: no directory, no session, no agent, surviving restarts. On 1.x, where it was measured, that database was the user's own `~/.local/share/opencode/opencode.db`, shared with their personal OpenCode; Cinna's processes now run on a database of their own (`OPENCODE_DB`, [The Local Engine](engine.md#cinnas-opencode-keeps-its-own-database)), shared by every Cinna OpenCode agent. A grant made in one agent folder was watched authorising a *different* folder agent with no prompt at all. The full observation is [the OpenCode contract](opencode_contract.md) §4, and it was re-taken over ACP — see [the ACP contract](acp_contract.md).

Replying `once` persists nothing there — verified the same way. So the desktop opts out of the engine's store completely: the rule is kept beside the agent, the engine is told `once`, and its saved store stays empty forever. `projectID: "global"` never gets a chance to matter.

This is **finer** granularity than OpenCode offers, not merely equivalent: the engine's own `save` only ever offers `["*"]`, while a desktop-held rule names one command, one path or one origin, for one agent.

The lock is now in the option picker, and it is stronger than the two it replaces. The answer path still converts `always` into a stored grant plus `once`, and over ACP `pickPermissionOption` **filters `allow_always` out of the agent's own option list before it searches** — so there is no id to send even by accident, and an agent that offered nothing else usable is answered `cancelled` rather than handed an invented id. The same measurement was re-taken over the new transport: one `allow_always` in one folder silenced every later ask in that folder, **including in a new session in the same process**.

### A grant is matched by string work, never by a regular expression

The scope is recorded because of a bug in the first cut of this feature. Matching compiled the pattern to a regex with `*` left as `.*`, and a resource is very often a command line the *model* wrote. `rm -rf build/*`, remembered by a user who read exactly that string on the button, also covered `rm -rf build/../../Documents` — auto-answered `once`, with no block in the transcript and nothing to see afterwards. Compiling agent-authored text to a regex was a second problem on the same line: `*a*a*a*a*a*` against a long resource is catastrophic backtracking on the main thread.

The fix is to stop guessing which asterisks are wildcards:

- **`exact`** — the resource character for character, `*` included. Everything the engine named is stored this way, including a command line, which is **not** widened to its first word (`git *` reads as harmless and covers `git config --global …`)
- **`origin`** — the one case where a grant is wider than the ask. A webfetch ask names one URL with its query string, which would never match again, so it is stored as `https://host/*`; the origin is the unit a user actually reasons about
- **`action`** — an ask that named no resources at all can only be remembered as the whole action, and the button says so in words

A row with no scope at all — written by another build, or edited by hand — **reads as `exact`, never as a wildcard.** A rule that answers a permission ask without asking must not be able to widen itself by omission.

### Every resource must be covered, not any

An ask naming two paths is one decision about both. Allowing it because one of them was granted earlier would let a second resource ride in on the first one's grant. So a grant is stored **per resource** — which is also the unit the user can revoke: forgetting the path they regret does not forget the one they meant.

### The grant is built from the engine's ask, not from the renderer's payload

The pending-request registry carries the ask the engine made, and that is what a grant is derived from. The renderer is the user's own window, so this is not a trust boundary — it is that an answer sent from a stale block would otherwise store a rule for resources the engine never asked about.

### "Remembered" is only claimed where the rule is on disk

The write happens on the answer path, while the user is still waiting, so a store that refused it can change what they are told. The IPC result carries `remembered`, the transcript's decision line is derived from it, and a failed write settles as an ordinary `once`. **A block that claimed a rule the store refused would be the exact shape of lie this widget's tests exist to prevent.**

### An automatic allow retries once, then rejects

An auto-answered ask has no registry entry and no park timer — that is the point, there is no dialog to abandon. So nothing else will unpark the session if the reply does not land, and the turn would run to the 20-minute ceiling: twenty minutes of nothing on screen.

One retry, because the engine is a local process and the realistic failure is transient; an engine that has actually stopped ends the turn through its own close path instead. If the retry fails too, a `reject` is posted — the agent is told denied by the same path a deliberate Deny takes, and the user gets an answer rather than a hang.

### A Deny is not a stop

A Deny tells the agent and the turn continues, on every engine. Claude Code answers a refusal with a tool result and goes on by itself; Codex and OpenCode 2 end their prompt `cancelled` instead, so when Cinna refused an ask (a Deny, a failed registry, a non-Cinna tool on a chat-owned runtime) and did not ask for the cancel, it re-prompts the same session within the same turn, saying the refusal was not a stop — at most 3 times. A refusal sent because the user pressed Stop, a task control ended the turn, or the ceiling fired, is not followed up.

**An expired ask ends the turn as before.** It comes after the hour-long park window, and a continuation would only run on into the turn ceiling and end as a misleading "stopped responding" failure.

Before re-prompting, Cinna releases any other ask still waiting from the prompt the engine ended: the engine abandoned it, so its block settles as *Not answered — the agent moved on without it*, can no longer be answered, and is not reported to the agent as a refusal. The refused call the engine left open is closed as failed with the reason; other calls still open (a subagent, a background task) are left to their own updates. A stall during a continuation still gets the turn's one automatic retry.

**Steering stays closed during a continuation**, as during a stall retry: a message sent then queues and is delivered after the turn ends.

### A refused answer leaves the controls where they were

The optimistic removal used to happen before the outcome was read, so an answer main refused took the buttons with it: the block greyed out, the error line said the request had expired, and there was no other way to answer it. A refusal now leaves the block exactly as it was, with the error on a line **below** the buttons. It used to render above them, so the line appearing pushed the controls down under the pointer the user was about to retry with.

### A block keeps its buttons while its own answer is in flight

An ask can be reported settled before the answer call that settled it has returned: the stream's `input_resolved`, and the optimistic update beside it, may land first. A block that followed only whether the ask was still open dropped its buttons in that gap, collapsed for a frame and moved everything below it. So a block stays live while its own answer is in flight and turns into its decision line when that answer returns. For the same reason the transcript always gives the block its request id; whether the block is answerable is a separate flag, and having an id does not make a replayed block live.

### A block settled elsewhere says how, and keeps its height until it can

A live ask can also be settled without this window's answer: its park expired, or it was answered in another window. The block then shows the turn's own outcome line in place of its buttons — "No answer — the request expired.", or "Not answered — the turn was stopped." where the user pressed Stop, which the driver distinguishes because a release it caused is not a decision nobody made — and it is the same line a reopened chat shows. The stream says an ask is settled and says how in two separate messages, so between them the block keeps its live look and height with every button disabled. It holds only while the turn is streaming, because a replayed block that recorded no outcome would otherwise hold for ever. Before this, a block settled elsewhere lost its buttons without a word about what had happened and collapsed by the height of the button row, about 43 px, jumping whatever sat below it.

### A second ask does not move the first one's buttons

Asks can arrive back to back. With the transcript following the bottom, the second ask's block scrolled the first one's buttons away and put its own *Allow once* exactly where the pointer was, so a click meant for one ask approved the other. While an ask on the current stream is waiting for an answer, the transcript stops following new content: the view stays where it is, and the *Jump to latest* pill says there is more below. The block that raised the ask is still followed into view, and a change to the viewport itself — the composer gaining a line — is still followed, so the buttons never slide under the composer. A block that went live from the registry alone, after a reload, does not hold the view, and neither does a nested agent's ask, which has no block on screen. The mechanics are in [Transcript Scrolling](../../chat/conversation_ui/scroll_following.md).

### Known issues in the block

- **Answering one of two stacked asks moves the other.** The answered block's button row is replaced by its shorter decision line, so a block below it moves up by about 12 px. The hold stops new content from moving a block; it does nothing about a block above it changing height
- **A block the stream did not announce turns live late, and grows.** After a reload, or for an ask raised before this window subscribed to the turn, the block renders read-only first and becomes the live card only when the registry read lists it — on mount after a reload, up to one 700 ms poll tick mid-stream — growing by about 43 px as its buttons appear
- **A nested agent's ask cannot be answered.** An orchestrated folder agent's ask is recorded but has no control, so it ends at its park timeout — see [Orchestrated Agents](../../chat/orchestrated_agents/orchestrated_agents.md)

### On Claude, Automatic stands in front of both mechanisms, and the block is a backstop there

A Claude agent runs with the CLI's own reviewer in front of the desktop unless told otherwise, and that reviewer was not seen to decline: across seven probes chosen to be declined — a force push, a global git config rewrite, a write under the home directory, commands injected through the system prompt that the user's turn justified none of — the desktop's callback never fired ([the Claude contract, §10](claude_contract.md#10-auto-mode--the-classifier-in-front-of-canusetool-and-what-it-approved)). The callback is still passed, so a grant and the block stand behind whatever it would refuse; but every surface that describes the setting says *backstop* and *without a gate* rather than *asks for anything unusual*, because the second would describe a gate that was not seen to close.

Automatic is the default all the same. Before the setting existed every Claude agent ran the SDK's `default` mode, which asks for every `Bash`, `Edit` and `Write` — including the `ls` and `git status` a terminal `claude` in auto mode runs without a word — and a user who had never seen those prompts in the terminal read the desktop as broken. A prompt that fires on `ls` is the failure this whole document's profile exists to prevent on the other engine, and the same rule holds here.

### The Approvals setting is stored beside the grants, never in a manifest, for either kind of folder

Which engine runs an agent is what the agent *is* and travels in a kit manifest; how far this machine trusts it is the same kind of fact as a standing grant. So the choice lives where the grants do — `app-data/desktop.json` in a kit folder, the file under `<userData>` for a bare one — through one unstamped write that touches nothing the folder publishes, so a kit agent's setting needs no stamp and a bare agent's is not refused. Null means *no choice made* and is stored as null, not as today's default, so a change of default reaches every agent that never chose. A value on disk that is not one of the two settings — a hand edit reaching for the SDK's own vocabulary — reads as null, never as the more permissive setting by accident, and the setter refuses to write one.

### Grants live in the folder, and that is what makes them the agent's

Deleting the folder takes its grants with it; a folder that moves keeps them. `app-data/` is in the contract's `cloud_import_excludes`, so a grant cannot travel inside a published bundle and arrive pre-approved on somebody else's machine.

Reads go to disk on every call rather than through a cache. An ask is a human-paced event and the file is a few hundred bytes; a cache would exist only to go stale against the user's own editor, the agent's own writes to that file, and the revoke button.

### Revoking is not destructive, so it does not confirm

Nothing is lost that the agent cannot ask for again, which is what the empty state promises. A failure is reported in a line under the list rather than in a dialog, and the mutation is owned by the card rather than by the row — a row unmounts the moment its grant is forgotten, and a handler owned there would go with it.

### A manifest can replace part of the profile, and the card says so

`runtime.permissions` in `cinna-agent.json` is merged **shallowly**, one permission name at a time, replacing a whole entry rather than deep-merging its pattern map — a deep merge would let a manifest add `"*": "allow"` *underneath* our `bash` rules and quietly widen them. Where a manifest does override something, the Permissions card names which permissions were replaced, because the fixed paragraph above it is no longer the whole truth and quietly describing rules that are not in force is worse than saying nothing.

> **Flagged, unchanged from Phase 5:** the justification for allowing an override at all is that the folder is the user's own. That stops being true the moment a folder is installed from the cloud into a shell-capable engine. Revisit before cloud install lands.

### Delegation grants belong to this machine

The receiving kit agent owns **Delegations**; the agent sending the brief owns **Cloud delegations**, because it chooses the content leaving the machine and the work that may cost money. Delegations reads Ask before running / Run automatically, like Handovers; Cloud delegations reads Ask before sending / Send without asking. They are separate from engine approvals: admitting a turn does not authorize every operation inside it. The grant decides and the request can only take it away: `execution: ask` always opens the gate, while `auto` and a request that names no `execution` both follow the grant. A rule that also required the request to say `auto` left a granted agent gating every request written from a template that said `ask`.

Both grants are stored in a desktop-state `.delegations` sidecar under `userData`, for kit and bare agents alike. Only literal `auto` grants permission. A manifest, pulled folder or synced task cannot grant them; removing the agent's local state removes the sidecar. Bare incoming work retains **Handovers** and its git checks.


### Workspace chats

A chat whose mode uses the **Workspace** tool policy ([Chat Modes](../../chat/chat_modes/chat_modes.md#workspace-tool-policy)) runs the engine's file and shell tools in a folder of the chat's own. **That folder is a working directory, not a sandbox**: a shell started in it can reach any path the user can, so the protection is the ask, not the folder. The block is the ordinary one, with one difference.

- **"Always allow" is kept for this chat.** The grant is stored with the chat's runtime, keyed by its agent id and chat, in the same store local agents use, and deleted with the chat; it is never user-global and never reaches another chat. The block says "remembered for this chat" (and "Always allow remembers … for this chat only") where an agent's says "agent". The reason it is per chat: a chat runtime is generated, not something the user chose to trust, and a grant that outlived the chat or leaked into the next one would be an approval nobody remembers giving. Every other chat policy keeps nothing: it is asked about Cinna's tools alone, and those are allowed silently.
- **Every engine is held to asking.** Claude is forced to `ask` whatever the CLI's own default would be; Codex runs `workspace-write`; OpenCode's rule list leads with `'*': 'ask'`, so a pattern that misses asks instead of allowing; Antigravity runs in its asking mode. Cinna's own tools stay silent, as above; a chat-owned runtime is never asked about connector tools either.
- **Codex asks less than the others, on purpose.** Its sandbox lets a command or patch *inside* the chat folder run **without an ask**, refuses a write outside it, and asks when the model escalates. A Codex Workspace chat can therefore change its own folder's files with no block in the transcript. It never uses Codex's `agent` approval mode: the reviewer that mode runs would approve on the user's behalf.
- **A user's own settings can pre-approve.** A Claude Workspace chat loads the user's `~/.claude`; an allow list or default mode there can approve an action Cinna would otherwise ask about, because Cinna sees only the asks the CLI forwards. A Codex one loads `~/.codex/config.toml` likewise. A block that never appears may be the user's own rule.
- **OpenCode saves nothing itself.** Its own saved grants are user-global, so answers go to the engine as once and the desktop keeps the per-chat grant.
- **Antigravity chats of one user, profile and mode share a process**, so its native tools can read and change other chats' folders; each action asks.

## What this deliberately does not do

- **It does not prune OpenCode's own saved store.** If the engine's database already carries a grant, the engine allows without asking and nothing here is consulted; the desktop can only gate what it is *asked* about. Grants from the user's personal OpenCode usage no longer reach Cinna's sessions, which run on Cinna's own database — assuming 2.x keeps saved grants in that database as 1.x did, which has not been watched — and Cinna itself never answers *Always*. See [the contract](opencode_contract.md) §4.2
- **It does not keep secret values from `grep`.** See "Searching the folder never asks, and `grep` reaches what `read` denies"
- **It is not a sandbox, and does not claim to be.** See "The folder is a boundary for the file tools, not for the shell"
- **It does not offer profile editing in the UI.** The profile is generated; the only per-agent override is `runtime.permissions` in the manifest, edited as a file
- **It does not survive a publish.** A grant is machine-local by construction, like everything else about a folder agent — see [Local Agents Are Not Synced](local_only.md)
- **It holds no history.** A revoked grant leaves no record that it existed; the list is the current state, not a log
- **On Claude, Codex and Antigravity it does not guard the agent's own identity files.** Only OpenCode's profile asks before `cinna-agent.json`, `docs/WORKFLOW_PROMPT.md`, `AGENT.md`, `AGENTS.md` or `CLAUDE.md` is rewritten; elsewhere the prompt's building-mode rule is the only barrier. See "The agent's own identity files ask" <!-- nocheck -->
- **On the [Claude](claude_engine.md) engine it does not govern the whole tool surface.** Read-only tools never raise a permission request there at all — a `Read` runs with no ask — so the grants there cover the mutating surface only, on either Approvals setting. Gating everything would need a different mechanism, and this says so rather than claiming a completeness it does not have
- **It offers no way to take the desktop out of the decision.** The SDK's `bypassPermissions` and `dontAsk` are not on the Approvals select, are refused by the setter, and read as *no choice* off disk. Either would run every tool with no grant consulted and no record in the transcript, and a turn run that way is indistinguishable afterwards from one that was not
- **It does not feed the reviewer the user's own environment context.** The `autoMode.environment` lines in `~/.claude/settings.json` are what `settingSources: []` withholds, and the Claude engine never reads that file; the reviewer was seen running with `repoVisibility: unknown` and nothing else

## Architecture Overview

```
Static half — generated at the top of every OpenCode turn
  configGenerator (CONVERSATION_PERMISSIONS + manifest runtime.permissions)
      └─► <userData>/acp/opencode/<hash of agent id>/opencode.json
             └─► the agent's own `opencode acp` child process

Dynamic half — one ask, mid-turn, on either engine
  agent: session/request_permission        (a BLOCKING request; the park is the
      └─► acpDriver.answerPermission        unresolved response, so there is no
             │                              reply endpoint and no id to correlate)
             ├── chat-owned, not a Cinna tool? ──► rejected, nothing written
             ├── lease offered it, adapter says Cinna tool? ──► allowed, nothing written
             ├── standing grant covers it? ──► answered `allow_once` at once,
             │                                 nothing written to the transcript
             └── otherwise ──► block in the transcript + pendingRequests.register
                                        │  + needs_input on the turn's stream
                                        │
   Renderer  PermissionRequestBlock ── agent:answer-request ──► IPC
                                        │  driverFor(row).respond
                                        │  always ─► rememberGrant
                                        │            (app-data/desktop.json, or
                                        │             <userData> for a bare agent)
                                        │            then settle as `once`
                                        └──► the blocked request is answered with an
                                             option id — never `allow_always`, which
                                             is filtered out of the options entirely

  Agent page ── local-agent:grants-list / grant-forget / grants-clear ──►
                permissionGrantService ──► app-data/desktop.json

Claude engine — the reviewer in front of all of the above
  Agent page ── Approvals select ── local-agent:set-claude-approval ──►
                desktopStateService.patch {claudeApproval} (beside the grants)
  launcher: session/set_mode  auto | default   (from claudeApproval ?? 'auto',
                                                after EVERY new and load)
      auto    ──► the CLI's own reviewer ──► approved (everything, in the probes)
                                        └─► declined ──┐
      default ──────────────────────────────────────────┤
                                                        ▼
                                         session/request_permission (as above)
  current_mode_update ≠ asked ──► notice: "Automatic approvals are not available here…"
```

## Integration Points

- [The Local Engine, Runtimes & Prompt Assembly](engine.md) — generates the profile into the config, and owns the merge with a manifest's `runtime.permissions`
- [The Agent Turn Runner](agent_turn.md) — where an ask becomes a parked request, how the answer travels out of band, and why there is no `permission` part kind
- [The Codex Engine](codex_engine.md) — workspace sandbox, separate approval default, and exact command/network grant boundaries
- [The Claude Engine](claude_engine.md) — a sibling engine writing into this same grant store, under its own action vocabulary; the Approvals setting that puts the CLI's reviewer in front of it; and why *Always allow* is never persisted into that tool's own rules either
- [The OpenCode Engine Contract](opencode_contract.md) — the matcher, the rule-resolution order, the shell tool's gating, and the proof behind §4
- [Agents Tab & Agent Page](agents_tab.md) — the page the Permissions section of the agent page's Security tab lives on
- [Handover Bus](../../jobs/tasks/handover_bus.md) — per-target admission, requester-owned cloud consent and asynchronous results
- [File Handovers](../../jobs/tasks/file_handovers.md) — the **Handovers** setting on this tab: what it permits, why it is the folder's own setup that then runs, and what git has to say before it may be given
- [Kit Contract & Manifest Layer](kit_contract.md) — `runtime.permissions` in the manifest schema, and `cloud_import_excludes` keeping `app-data/` out of a publication
- [Local Agents Are Not Synced](local_only.md) — why a grant is machine-local by construction
- Sub-doc: [Technical Details](permissions_tech.md)

## Command-line ACP agents

[Command-line agents](../custom_agents/custom_agents.md) use the same grant-pattern and once-only wire decision rules. Their remembered permissions live under the app’s external-agents state for the captured profile/owner/agent/configuration binding, rather than a local folder. Always writes there before resolving the ACP park; a failed grant write still allows once with remembered false. The command editor lists and revokes current-binding grants, including for disabled configurations. Reconfiguration or ownership changes invalidate captured answers and cannot reuse old grants.
