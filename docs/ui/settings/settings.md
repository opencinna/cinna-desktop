# Settings

## Purpose

Settings screen for managing chat modes, installation-wide agent folders/runtime and profile-owned Cinna agents, AI credentials, MCP server connections, the local development toolchain, user accounts and cloud sync. Accessed from the sidebar, which transforms into a vertical settings navigation menu split into two scope groups — see [Settings Scope](../../core/settings_scope/settings_scope.md).

## Core Concepts

- **Settings View** — A dedicated app view (`activeView: 'settings'`) that replaces the chat interface
- **Settings Tab** — A sub-section within settings, selected from the sidebar menu. The union is `SettingsMenu` in `ui.store.ts`, and `sectionTitles` in `SettingsPage.tsx` gives every member a title; the two are kept in step by hand, so a tab added to one and not the other is a compile error on the title lookup. Fifteen members: `'chats' | 'llm' | 'mcp' | 'local-agents' | 'local-dev' | 'accounts' | 'features' | 'development' | 'profile-agents' | 'profile-local-dev' | 'profile-chats' | 'profile-llm' | 'profile-catalog' | 'profile-sync' | 'trash'`
- **Default Group** — Sidebar section labeled "Default" containing the machine-local settings, in menu order: Chat Modes, Agents Config, Local Development, AI Credentials, MCP Providers, User Accounts, Features, Development. Always visible. "Machine-local" is the rule that puts the agent folders/runtime tab here rather than in the Profile group — the agents home follows the machine, not whoever is signed in.
- **Profile Group** — Sidebar section labeled "Profile {displayName}" containing profile-bound settings, in menu order: Chat Modes, Agents, Local Development, AI Credentials, Catalog, Cloud Sync. Only rendered when the active profile has profile-scope content (`showProfileGroup = isCinnaUser && !!profileLabel` in `Sidebar.tsx`), so today: Cinna users only. Cinna re-authentication is not a standalone menu item — it lives on the account's card in Settings → User Accounts.
- **Sidebar Menu Mode** — When settings are active, the sidebar replaces the chat list with the two-group vertical settings menu plus a footer "Trash" entry.

> **UI naming note:** The settings section for LLM providers (the `'llm'` / `'profile-llm'` tab) is labeled **"AI Credentials"** in the UI — in the sidebar menu item, the page title, and the "Add AI Credentials" button. "LLM Provider" is the canonical/technical name used in code (`useProviders`, `LLMProviderCard`, the `providers` store) and throughout these docs; "AI Credentials" is just the friendlier user-facing label (matching CinnaCore). They are the same thing. The sidebar menu item itself reads **AI Credentials** in both groups; "LLM Providers" survives only in code and in the technical docs.

## User Stories / Flows

### Entering Settings

1. User clicks the avatar in the sidebar footer to open the profile dropdown
2. User clicks the "Settings" entry in the dropdown
3. Sidebar transforms: chat list replaced by settings menu with "Back" button, a "Default" header followed by the machine-local menu items (Chat Modes, Agents Config, Local Development, AI Credentials, MCP Providers, User Accounts, Features, Development), and — for Cinna users — a "Profile {name}" header followed by the profile-bound items (Chat Modes, Agents, Local Development, AI Credentials, Catalog, Cloud Sync). A separator + "Trash" entry sits at the bottom.
4. Main content area shows the active settings section (Chat Modes by default)

### Navigating Between Sections

1. User clicks a menu item in the sidebar (e.g., "MCP Providers")
2. Previous section unmounts completely — any open forms or unsaved input are discarded
3. New section renders fresh with default state

### Returning to Chat

1. User clicks "Back" arrow button at top of sidebar settings menu
2. Sidebar reverts to chat list mode
3. Main content area returns to active chat or welcome screen

### Choosing the correct Agents settings

1. **Default → Agents Config** manages the machine's registered folders, runtime defaults and task concurrency; its internal tab id remains `local-agents`.
2. **Profile → Agents** manages only agents supplied by the active Cinna server. It is one titled section per server (its host, with a (?) tip saying what the list is, and **Refresh** beside the title, the same button Catalog, AI Credentials and Credentials use), a standard card per agent — type icon, name, description — and one switch, **Show *name* in Desktop**, that shows or hides it. While the agent is shown, the whole card apart from the switch opens its settings page, so there is no separate settings icon; a hidden agent is dimmed and opens nothing, because it is not in Desktop to configure. The switch keeps its place in both states. Hidden agents stay listed. Refresh/reauthentication failures and visibility-write errors stay visible beside the relevant controls.
3. **Agents sidebar → Add an agent → Advanced options → A2A agent** opens a modal for a direct connection. Enter a card URL and optional access token, optionally Test Connection, then Save Agent. Creation stays open on failure and closes only after successful save. Direct A2A, ACP and Managed connections are configured from their own agent page's **Settings** action; there is no separate Default Remote agents tab.

### Capabilities

1. Open Features: **Capabilities** is the first section, above AI Functions. It has two switches, **Notes** and **Dashboards**, each described by what it adds and that turning it off keeps the data.
2. Turning one on adds its sidebar tab and entry points at once; turning it off removes them. See [Capabilities](../capabilities/capabilities.md).

### Appearance preferences

1. Open Features → Interface to choose **System**, **Dark** or **Light**, or change **Extra UI animation**. Dark is the theme fallback; extra animation is on by default.
2. Changes apply and save immediately across local profiles and app windows. These renderer preferences remain usable while the service-backed settings query is unavailable.
3. System follows live OS appearance; the sidebar footer Theme shortcut selects a fixed opposite theme. Extra animation governs quick stationary-text chat curtains, the new-chat logo's draw and sweep, and the shared decorative grid, border and header effects, and respects reduced motion. Switching it off does not disable composer draft restoration or message actions. See [Appearance](../appearance/appearance.md).
4. **Sidebar docking**, between Theme and Extra UI animation, chooses **Fixed** or **On Hover**; its explanation sits behind the label's info tip. It is stored and shared like the theme, and the top-bar sidebar button's right-click menu sets the same value. See [App Shell](../app_shell/app_shell.md#using-the-sidebar-on-hover).
5. **Branding**, right under Theme, chooses **Cinna Original** or **Account Branded** (default): whether the look your Cinna server publishes is shown. It is an installation-wide app setting (`serverBranding`) and takes effect in every window at once. See [Brand Themes](../brand_themes/brand_themes.md).

### Sticky table headers

1. Open Features → Interface → **Sticky table headers** (on by default, saved per device like the theme) to keep a long table's header row in view while a chat scrolls past it. See [Conversation UI](../../chat/conversation_ui/conversation_ui.md).

### Tasks button

1. Open Features → Interface → **Tasks button**, the row right after Sticky table headers (on by default).
2. Off removes the top bar's Tasks button; the [Tasks view](../../jobs/tasks_view/tasks_view.md) is then not reachable, and turning it off while that view is open returns to the chats rather than leaving a page with no way back to it.
3. Like the appearance preferences, it is a renderer preference saved immediately, machine-wide and shared between app windows, and stays usable while service-backed settings are unavailable.

### Audio input

1. Open Features → Voice and Audio → **Audio input**, the first row, above **Cloud transcription** (off by default). It is always there, so choosing a Cloud transcription mode never inserts a row above the control under the pointer ([UX rule 1](../../development/ui_guidelines/ux_rules.md#1-nothing-jumps-while-the-user-is-acting)). It is enabled only where [voice input](../../chat/voice_input/voice_input.md) is available — macOS with the bundled speech helper, or any platform once Cloud transcription is on with a usable service (the Cinna server, or a Gemini credential of the user's own under AI Credentials). The Cloud transcription controls never read the signed-in account: the Cinna server is always selectable, with no availability, minutes or server-name row, and whether the server offers transcription is found out when a dictation starts ([UX rule 21](../../development/ui_guidelines/ux_rules.md#21-an-app-wide-setting-never-depends-on-the-signed-in-account)). Where it is not, the switch is disabled and unchecked, and its (?) says to turn on Cloud transcription below. The speech status is fetched at app start so the row is right when the tab opens.
2. Off removes the composer's microphone button. The button's own right-click menu has the same switch; turning it off there shows an info toast that links back to this row.
3. Its (?) text says what the user is agreeing to: macOS's own recognition, on this Mac, the recording sent nowhere by Cinna, and the service provided by Apple rather than by Cinna. Keep that promise true: recognition is on-device only.
4. Directly under it, **Enable media controls** (off by default) lets the headphone button (EarPods/AirPods click, the play/pause key) drive dictation. It shows only while Audio input is on, and its (?) says the cost: while a Cinna window with a chat is focused, other apps such as a browser video lose the play/pause key.
5. Like the Tasks button, both are renderer preferences (`cinna-show-voice-input`, `cinna-voice-media-controls` in localStorage), saved immediately, machine-wide and shared between app windows.

### Desktop notifications

1. Open Features → OS Integration → **Desktop notifications**, the row right after Enable Tray Icon (on by default). What it covers is behind the (?) tip; the switch's tooltip names the current state.
2. On, the OS notifies when a chat the user opened, or a task they started, finishes, needs their input or fails while no Cinna window is focused. Off, nothing new is shown from that moment; main reads the boolean `desktopNotifications` when a turn ends, so there is no restart and no live reaction to the write.
3. It is installation-wide, like Enable Tray Icon. Which stops notify is in [Desktop Notifications](../desktop_notifications/desktop_notifications.md).

### Agent sidebar sections

1. Open Features → Interface → **Show sections in Agents sidebar** (on by default).
2. Switch it off to show a flat agent list, or click the switch's associated label to toggle it. Ordering, profile ownership and visibility stay the same.
3. The boolean `showAgentSidebarSections` is installation-wide and survives restart. Controls disable during loading/saving. Failed optimistic writes roll back and display the failure; an unknown setting names the need to restart the running app. This feedback prevents a rejected write from appearing to be an inert switch.

### Local agents and chats in all profiles

1. Open Features → Interface → **Show local agents and chats in all profiles**, the row right after Show sections in Agents sidebar (on by default). Both modes are explained behind the (?) tip, not under the label; the switch's tooltip names the current mode.
2. **On:** chats owned by the guest profile — made while signed out, or new chats whose agents, chat mode and credential are all local — are listed and fully usable in every profile, so signing out keeps them. **Off:** each chat stays in the profile it was started in.
3. Local agents are available in every profile either way; the switch governs chats only. The boolean `showLocalDataInAllProfiles` is installation-wide; changing it re-fetches the Chats list, trash and open chat at once, and moves no chat. Rules in [Settings Scope](../../core/settings_scope/settings_scope.md#shared-local-chats).

## Autonomous task concurrency

Default → Agents Config → Tasks exposes **Autonomous task concurrency**, a device-wide integer from one to eight, default two. It limits separate autonomous-task and runner-agent admission queues; it does not cap all ordinary chat turns. Busy local agents wait cancelably for their lock. The control uses the existing app-settings read/write path and disables while loading or saving. Its explanation is behind the (?) beside its label. A read or save failure is rendered under the select only while one exists. See [autonomous configuration](../../jobs/tasks/autonomous_tasks_tech.md#configuration).

## Local Development scopes

- **Build page → Settings → Local Development Runtime** is a separate details view, reached from the footer build entry or an internal builder's Settings action. Its Default Runtime/Claude Agent/Codex/Antigravity/OpenCode cards, optional OpenCode credential and Work complexity configure building only. Settings are installation-wide; complexity defaults to Complex even when the engine is inherited. **Start chat** returns to the preserved build draft. This is not another application settings tab; see [Account Build Sessions](../../agents/local_dev/build_sessions.md). The same view ends with **Synced agents**, the signed-in profile's agents synced to this computer (state, last sync, sizes, held-back files, Open folder, Stop sync, Free up space, Remove local copy); see [Local Development](../../agents/local_dev/local_dev.md#seeing-what-syncs-on-this-computer).

- **Default → Local Development** shows the desktop-managed CLI version and binary, terminal PATH integration, and Developer Tools. The installed CLI is read from the desktop toolchain independently of the active account's workspace readiness. A build compatibility blocker routes here and names the JSON workspace minimum, **0.4.0**, the installed version and any need for the server administrator to advance its CLI pin.
- **Profile → Local Development** shows the active Cinna account's workspace, setup status, setup/repair actions, and consent. Switching accounts remounts the profile page; activation clears and reconciles local-development state for the new account.
- Developer Tools includes the resolved OpenCode version and editable OpenCode Path, and the same pair for Codex, for Claude Code and for Antigravity, each row built like the one beside it. **The Codex, Claude Code and Antigravity rows report the binary Cinna runs, not whatever is on the user's PATH** (Antigravity has no PATH form at all). Every session runs on the pinned version — the copy Cinna downloads and verifies, or the user's own install when it reports exactly that version — so a PATH copy at any other version, still what **Open in** launches, says nothing about whether an agent can run, and reporting it here would describe a binary no session uses. The cell reads `<version> managed`, `<version> (your install)`, `<version> unverified` for a configured path, *Installs on first use* (*Checked on first use* with a path saved), *Checking…* / *Downloading…* or *Unavailable*. **A runtime's failure is said under its own path field**, one truncated line with the whole sentence on hover: the runtimes' failures used to be stacked as unlabelled red paragraphs above all the fields, where pressing Enter on a bad path moved the field being edited down a line.
- **Local Agents → Claude Agent signs in with** chooses `Subscription` (the user's own Claude login) or `API Token` (an Anthropic AI credential) for every Claude-engine session on this machine; it never travels with an agent folder. See [The Claude Engine](../../agents/local_agents/claude_engine.md#signing-in-subscription-or-api-token).
- **Claude Path** is the same field for Claude Code: empty in the normal case, an absolute path replaces the pinned CLI and is **not verified**, and a saved or cleared path takes effect at once, dropping the remembered login verdict with it. It is for a platform Cinna has no build for — Windows — or for trying a newer Claude Code; the Claude login is the same either way. See [The Claude Engine](../../agents/local_agents/claude_engine.md#which-claude-runs).
- **Codex Path** is empty in the normal case. An absolute path replaces the managed copy and is **not verified**: it runs folder agents at whatever version it is, while plain Codex chats and AI Functions refuse any version but the pinned one. It is for a platform Cinna has no build for, or for trying a newer Codex; the login is the same either way. Its tip says all of this before the user sets it. A saved or cleared path takes effect at once — the binary is resolved again and the rows follow — where a saved OpenCode Path waits for the next turn and says so in place.
- **Antigravity Path** is empty in the normal case. An absolute path to an `agy_acp_server.par`, with its `localharness_external` beside it, replaces the managed server and is **not verified**: Cinna never asks a server its version (the digest is its proof for the managed copy), so the row can only say *unverified*, and the path only has to be an executable file. Saving or clearing it takes effect at once and drops the remembered login verdict. The Google login is the same either way. See [The Antigravity Engine](../../agents/local_agents/antigravity_engine.md).
- All four path fields are one component: committed on blur or Enter, discarded on Escape, nothing validated per keystroke, and every message a consequence of an action rendered below the control and last in the card, so its arrival moves nothing above it.
- The Developer Tools Cinna CLI row prefers the installed desktop-managed executable, labels it **(managed)** and shows its actual version/path; a shell CLI is shown only when no managed result is available. Path edits survive refresh and failed saves, including an empty draft; Escape discards.
- **Refresh** rereads detected tools, managed CLI and the connected server's advertised target. **Update** appears for a recognized newer server target and updates the shared managed tooling; it does not select PyPI latest, downgrade, replace an editable checkout or treat an unknown installed version as absent. Pending feedback is a disabled **Updating…** spinner and status line. Success refreshes the readouts; failures stay inline with retry available.
- CLI Update preserves unanswered/declined setup and shared host consent. It performs no Agents Home preparation, workspace setup or account-token work. An existing ready context is refreshed after success; a failure there requires toolchain attention. **Set up**, **Repair** and — for a workspace that belongs to another Cinna account — **Reconnect workspace** remain Profile actions. Reconnect is the primary button for that one reason and Repair is demoted beside it, because Repair cannot clear it.
- Build-page and runtime-details **Check again** explicitly rereads managed CLI capabilities without installing or changing consent. **Checking…** remains visible through the check and at least 600 ms for an immediate result; duplicate clicks are blocked. Capability failures are reported as check errors, never presented as evidence of an old CLI.
- Runtime's choice buttons are a grid of equal columns — two where they do not fit, one row once the card is wide enough — so four or five choices never wrap into a stretched last button. With **Antigravity** selected and logged out, the status line's action slot holds **Log in** (then **Cancel** while signing in) with Google's terms behind a (?) beside it, in place of the install action. Antigravity is the one runtime whose login has no terminal form, so this row is where it lives.
- Runtime keeps its default choice buttons, with credential/**Open files with** selectors in the rightmost third. Tasks is separate; Add an agents folder sits beside Rescan. Grouped Features and Runtime rows use 16 px inset dividers.
- Consent remains stored per server host. The Profile page explicitly says that accounts on the same server share the answer.

## Business Rules

- Switching application settings sections always resets the page — open forms, partial input, expanded cards are all discarded on navigation
- **Explanation behind the (?), status under the control, nothing reserved for nothing** ([UX Rules](../../development/ui_guidelines/ux_rules.md), rules 1 and 12). What a setting is for sits in a tip beside its label, because a paragraph under every label pushed the controls below the fold on every visit after the first. Under a control there is either a one-line status that has something true to say in every state, reserved at exactly one line, or a message rendered only while it applies, last in its card, so its arrival moves nothing the user is about to click. An always-present slot that is empty in the healthy state is not a reservation: it read as padding, a card with the wrong bottom edge
- Application settings is entered from the profile dropdown ("Settings" item); there is no dedicated Settings button in the sidebar footer
- A "Back" button replaces the chat list at the top of the sidebar while in settings view
- The Interface popover (Console / Verbose / Theme toggles) remains accessible from the sidebar footer regardless of view — see [App Shell](../app_shell/app_shell.md)
- Default settings tab is "Chat Modes" (`settingsTab: 'chats'`)
- Settings view state (`settingsTab`) persists across view switches — returning to settings reopens the last active section
- When the active profile loses access to a Profile-scope tab (e.g. user signs out of a Cinna account while `settingsTab === 'profile-agents'`), the sidebar auto-resets the selection to `'chats'` so no orphaned menu item is highlighted. `PROFILE_SCOPE_TABS` in `ui.store.ts` is the guard's list — all six profile tabs (`profile-agents`, `profile-local-dev`, `profile-chats`, `profile-llm`, `profile-catalog`, `profile-sync`). A profile tab added to the union but not to that array leaves the sidebar highlighting a menu item the group no longer renders

## Architecture Overview

```
UserMenu (profile dropdown in sidebar footer)
  └── "Settings" → setActiveView('settings')

Sidebar (settings menu mode)
  ├── Back button → setActiveView('chat')
  ├── "Default" header (defaultMenuItems in Sidebar.tsx)
  │     └── 'chats' | 'local-agents' | 'local-dev' | 'llm' | 'mcp' | 'accounts' | 'features' | 'development'
  ├── "Profile {name}" header (profileMenuItems; Cinna users only)
  │     └── 'profile-chats' | 'profile-agents' | 'profile-local-dev' | 'profile-llm' | 'profile-catalog' | 'profile-sync'
  └── (separator) → 'trash'

MainArea
  └── SettingsPage (shell)
        ├── Section title (sectionTitles[settingsTab])
        ├── ChatModesSection (when tab = 'chats')
        ├── LLMSettingsSection (when tab = 'llm')
        ├── LocalAgentsSettingsSection (when tab = 'local-agents')
        ├── LocalDevSettingsSection (when tab = 'local-dev')
        ├── MCPSettingsSection (when tab = 'mcp')
        ├── UserAccountsSection (when tab = 'accounts')   # hosts the per-account password modal + Cinna re-auth button
        ├── FeaturesSettingsSection (when tab = 'features')
        ├── DevelopmentSettingsSection (when tab = 'development')
        ├── ProfileLocalDevSettingsSection (when tab = 'profile-local-dev')
        ├── AgentsSettingsSection (when tab = 'profile-agents')
        ├── ProfileChatModesSection (when tab = 'profile-chats')
        ├── ProfileLLMSection (when tab = 'profile-llm')
        ├── CatalogSettingsSection (when tab = 'profile-catalog')
        ├── CloudSyncSettingsSection (when tab = 'profile-sync')
        └── TrashSection (when tab = 'trash')
```

Every section is rendered with a `key` equal to its tab id (the Profile Local Development page uses the active account id), which is what makes tab switching a remount rather than a re-render — see the reset rule under Business Rules.

## Integration Points

- **UI Store** — `activeView`, `settingsTab`, and the `PROFILE_SCOPE_TABS` constant drive sidebar mode, group rendering, and the stale-tab guard
- [Settings Scope](../../core/settings_scope/settings_scope.md) — defines which menu items belong to the Default vs Profile group
- [Appearance](../appearance/appearance.md) — Renderer-stored theme and extra animation, independent of app-settings service writes.
- [App Shell](../app_shell/app_shell.md) — Hosts the profile dropdown (settings entry) and the sidebar's settings-menu mode
- [Chat Modes](../../chat/chat_modes/chat_modes.md) — Chat modes section manages named presets
- [Switching an AI Credential Off](../../llm/adapters/credential_enablement.md) — the AI Credentials tab's off switch: the confirm that names what stops, and the line the card keeps while it is off
- [Auto Chat Titles](../../chat/auto_titles/auto_titles.md) — The Features tab hosts the "AI Functions" subsection where this opt-in toggle lives
- [AI Spending Level](../../llm/ai_spending_level/ai_spending_level.md) — The Features tab's "AI Functions" group hosts the Eco / Mid / Greedy control (`aiSpendingLevel`)
- [Desktop Notifications](../desktop_notifications/desktop_notifications.md) — The Features tab's "OS Integration" section hosts the `desktopNotifications` switch
- [Path Mentions](../../chat/path_mentions/path_mentions.md) — On macOS the Features tab's "OS Integration" section (the last one) ends with a **Mention in Cinna** switch, which installs or removes the Finder Quick Action
- [Guided First Build](../../agents/local_agents/guided_build.md) — The Features tab's "AI Functions" group hosts the **Guide the first build of new agents** switch (`guidedFirstBuild`, default on)
- [Hints](../hints/hints.md) — The Features tab's "Interface" group hosts the `showHints` toggle and the "Reset hints" button that clears the localStorage retirement counters
- [Agents](../../agents/agents/agents.md) — Add an agent in the Agents sidebar creates direct A2A connections; each agent page exposes its own Settings action
- [Local Agents](../../agents/local_agents/agents_tab.md) — Agents section (Default group): the registered agent folders, the local engine and its binary path, and the detected developer tools, in three titled sections
- [The Codex Engine](../../agents/local_agents/codex_engine.md) — the managed Codex CLI behind the Runtime row's Codex status line (the selected card's *Install* / *Retry* / *Log in*, and *Fix path* on the line), the Developer Tools Codex row and the Codex Path
- [The Claude Engine](../../agents/local_agents/claude_engine.md) — the pinned Claude Code behind the same three surfaces for Claude Agent, and the Claude Path
- [The Antigravity Engine](../../agents/local_agents/antigravity_engine.md) — the pinned Antigravity server behind the same three surfaces, the Runtime row's Log in, and the Antigravity Path
- [Local Development](../../agents/local_dev/local_dev.md) — Local Development section: the managed uv / cinna-cli / Mutagen toolchain, its consent and repair actions
- [Bundles Catalog](../../agents/bundles_catalog/bundles_catalog.md) — Catalog section (Profile group): the one catalog of agents and skills, with Get, Update, Open, Add to agent… and Uninstall
- [Data Sync](../../sync/data_sync/data_sync.md) — Cloud Sync section (Profile group) manages device pairing and sync state
- [Remote Agents](../../agents/remote_agents/remote_agents.md) — Agents section (Profile group) lists Cinna-synced remote agents with per-profile enable/disable overrides
- [Adapters](../../llm/adapters/adapters.md) — LLM settings section manages provider configuration consumed by the adapter layer
- [MCP Connections](../../mcp/connections/connections.md) — MCP settings section manages server connections
- [User Accounts](../../auth/user_accounts/user_accounts.md) — Accounts section manages local user profiles
- [UI Guidelines](../../development/ui_guidelines/ui_guidelines_llm.md) — The settings type scale and the settings section pattern, with the shared `SettingsLayout` primitives (`SettingsSection`, `SettingsCard`, `SettingsRows`, `SettingsLabel` and its (?) tip, `SettingsToggleRow`, `SettingsStatusRow`, `settingsInputClass`) a new tab is built from — the Default Agents, Features and Development tabs are built on them, and the older tabs match the same scale with their own markup; expandable card pattern, button layout rules, color system

## Chat runtimes and AI Functions

Default → Chat Modes offers a Saved modes section with runtime, model, tools policy and instructions. CLI runtime choices use cached session-advertised models with explicit-ID fallback; OpenCode uses AI credentials. No tools and Connected tools both exclude native filesystem/shell tools for synthetic chats.

Features → AI Functions contains Default multi-agent routing (You route / AI routes), its own credential/model selectors, and the current Runs on value. Routing defaults apply when a chat becomes multi-agent; existing routers remain unchanged. AI Functions defaults to a fresh no-tools session on the Default runtime when no credential is selected, independently of chat modes. An explicit credential that is missing, inactive or has no model falls back to the Default runtime, and the Runs on line says why. See [AI Functions](../../llm/ai_functions/ai_functions.md).
