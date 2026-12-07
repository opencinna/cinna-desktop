# User Accounts

## Purpose

Local user accounts for the desktop app, similar to OS-level login. Users can create password-protected profiles; account data (its chats, remote agents, tokens) is scoped to the active user, while the machine's own setup — providers, MCP servers, chat modes, local agents — and, by default, the chats made with it are shared by every profile (see [Settings Scope](../../core/settings_scope/settings_scope.md)). Switching users changes the account context. Accounts can be managed (edited, deleted) from the Settings screen.

## Core Concepts

| Term | Definition |
|------|-----------|
| **Default User** | Built-in guest account (`id: __default__`) with no password — always present, cannot be deleted or edited. Shown with a "Guest" badge in all UI surfaces |
| **Local User** | A user-created account with username, display name, and password (`type: local_user`) |
| **Cinna User** | A user account linked to a remote Cinna server via OAuth (`type: cinna_user`) — see [Cinna Accounts](../cinna_accounts/cinna_accounts.md) |
| **User Type** | Discriminator field: `local_user` for local accounts, `cinna_user` for Cinna server-linked accounts |
| **Session** | In-memory record of the active user ID in the main process; persisted to disk as `session.json` |
| **Unlocked User** | A password-protected user who has authenticated in the current window session — won't be asked for password again until app restart |

## User Stories / Flows

### First Launch
1. App starts with default user active (no login screen)
2. User sees the normal new-chat page immediately
3. User menu in the top-right title bar shows "Default User / Guest"

### Create Account
1. User clicks the user menu dropdown in the title bar
2. Clicks "Add Account" — centered modal opens (wider layout, `w-96`)
3. Chooses account type via **horizontal cards**: "Local Account" or "Cinna Account" (see [Cinna Accounts](../cinna_accounts/cinna_accounts.md))
4. For local: fills in username, display name (optional), and optional password — fields have labels above them
5. Account is created and app immediately switches to the new user
6. All data queries refetch — the new user starts with no chats of its own; the guest's chats are listed alongside while **Show local agents and chats in all profiles** is on

### Switch User (No Password / Already Unlocked)
1. User opens the user menu dropdown — all profiles shown in a stable list, active profile highlighted with accent color
2. Default user always shows a "Guest" badge next to the name
3. Clicks another user's name
4. App switches immediately — chats, providers, agents all reload for that user; list order stays the same, only the highlight moves

### Switch User (Password Required)
1. User opens the user menu dropdown — all profiles shown in a stable list, active profile highlighted
2. Clicks a password-protected user who hasn't authenticated this session
3. Dropdown closes; full-screen login overlay appears (OS-style: centered avatar + password input with blurred backdrop)
4. After correct password, app switches to that user
5. That user is marked "unlocked" for the rest of the window session (or until sign-out)

### App Restart with Password-Protected User
1. App remembers last active user from `session.json`
2. If last user has a password: full-screen login screen shown
3. User enters password or clicks "Continue as Guest" to use default account
4. If last user was default or passwordless: app loads directly to new-chat page

### Sign Out
1. User clicks "Sign Out" in the dropdown (only shown for non-default users)
2. A confirmation modal appears. For a **Cinna account** it opens with a switch, **Delete data from this device**, **on every time the dialog opens** (the default is the destructive choice, so a keep-data sign-out is always a deliberate flip). The dialog is anchored from the top rather than centred, so flipping the switch moves only its bottom edge and never the title or the switch under the pointer. A local account has no switch and always takes the delete path
3. **Switch on (delete).** The warning says all **local** chat history, providers, agents, and settings for this account will be permanently erased, except its name, email and server and its credentials' names, which stay while a local agent still uses them (see What sign-out keeps); chats shared from the guest profile are not the account's and survive. Cinna accounts add that the cloud account is not affected. If the account has a password, the user must enter it to confirm. On confirmation the account is fully deleted (same cascade-delete flow as Settings → Delete Account) and the session falls back to the default user
4. **Switch off (keep data).** The text says the account is signed out, its chats, agents and settings stay on this device and it stays in the profile list. **No password is asked** — nothing is deleted, and a local password keeps locking the profile (the dialog says so). A passwordless profile gets a warning instead: anyone using the computer can open it, with a pointer to Settings → User Accounts to set one. On confirmation main (`auth:logout { userId }`) flushes one final sync push while the encryption key is still in memory, marks the account's credentials signed out, drops unlocks, clears the account's Cinna tokens and returns to Guest. The profile row, its data and this device's sync enrollment (cursors, device key, state) stay, so a later sign-in resumes sync on a still-trusted device instead of asking for a recovery key. A failed flush is logged and does not stop the sign-out. Main refuses (shown as a line under the switch, which is always reserved so the buttons do not move) unless the id is still the current Cinna profile, since a profile switch can race the dialog
5. All data refetches for the default user's context

Settings → User Accounts → **Delete Account** is unchanged: it always deletes.

#### Signed out, and signing back in

A Cinna profile with no stored tokens **is signed out**, and that survives a restart: nothing but the missing tokens is remembered. Such a profile carries a **"Signed out"** tag in the profile menu and on its Settings → User Accounts card (whose connection icon is muted, no longer the danger colour). Switching into it (profile menu or the composer's **Switch to** action) does not open the "Cinna session expired" prompt, since nothing expired: it opens the global prompt as **Sign in to Cinna** ("*Name* on *host* is signed out on this device. Sign in again to use this account's agents and credentials.") with a **Sign in** button. That runs the same OAuth as Re-authenticate ([Cinna Re-authentication](../cinna_accounts/reauthentication.md)) against the same profile and re-links it in place; no second profile appears. "Not now" dismisses it, and a later switch into the profile asks again. The prompt keeps its sign-in wording even if a reauth-required error arrives while it is open.

#### What sign-out keeps

"Erased" is true of the profile's own rows, not of every trace of the account. When a local folder agent has Core credentials attached under the account, the app keeps, in installation-wide settings that outlive the profile: the account key's name (profile, name, email, server) and each attached reference's type, Service URI and name. Without them the agent's slot would read as missing, and Finish setup would offer a duplicate, as soon as the profile that held it was gone. They hold no token, secret or credential value, and are kept only while some agent still references the account key and pruned once none does, when every agent root can be listed. A deleted profile therefore leaves the agent a warning ("*Alice* was removed: its credentials come from that account") rather than nothing, and **Detach** is how the user lets go of them. A Sign Out that keeps the data keeps all of it, the profile row included, so nothing is retained *instead*: the agent reads "*Alice* is signed out: its credentials come from that account" and **Switch to Alice** is the way back. See [Unavailable accounts](../../agents/service_credentials/README.md#unavailable-accounts).

### Manage Accounts (Settings)
1. User navigates to Settings → "User Accounts" (last menu item in the main settings block, after MCP Providers). The page has two sections: **Profiles** (its (?) explains that each account has its own chats, providers, agents and settings) and **GitHub**
2. Profiles lists all accounts as expandable cards — default user shows "Guest" badge, not expandable
3. Click a card to expand and see/edit account details

The **GitHub** section is the current profile's OpenCinna sign-in (sign in, reconnect, sign out, the repositories Cinna can reach); it follows the profile switch, and deleting a profile deletes its sign-in with it. See [GitHub Repos](../../agents/github_repos/github_repos.md).

### Edit Account (Settings)
1. User expands an account card in Settings → User Accounts
2. **Local users**: can change display name (via "Save Changes") and manage the local password (via "Set/Change Local Password")
3. **Cinna users**: profile fields are read-only (username/email from OAuth), but read-only details are shown — host, hosting type (Self-Hosted for every account the app creates now; an older `cloud` row still reads "Cloud"), connection status. The card also hosts an in-place **Re-authenticate** button (see [Cinna Re-authentication](../cinna_accounts/reauthentication.md)). User can set a local password for session lock
4. Click "Save Changes" to apply display-name edits

### Set / Change Local Password (Settings)
1. User expands an account card and clicks **"Set Local Password"** (or **"Change Local Password"** when one already exists) in the card footer
2. A modal opens (website-style password setup):
   - If the account already has a password, a **Current password** field is required and verified server-side before any change is applied
   - The new password is always entered twice (**New password** + **Confirm new password**); a mismatch is rejected inline
   - Submitting an **empty** new password **removes** the password — the modal confirms with a "password removed" message and the account stops asking for a password
3. The modal carries a note that the password is **local only** — it gates unlocking this account inside this app and is never sent to any server
4. Applies to both local and Cinna accounts (a Cinna account can still carry a local session-lock password)

### Delete Account (Settings)
1. User clicks the trash icon on an expanded account card
2. Red confirmation panel appears with warning: all user data (chats, providers, agents, settings) will be permanently deleted
3. If the account has a password set, the user must enter it to confirm deletion
4. Cinna accounts note: cloud data is not affected, only local data is removed
5. On deletion: all user-scoped data cascade-deleted, session falls back to default user if deleting the active account

## Business Rules

- The `__default__` user always exists and cannot be deleted or edited
- Usernames must be unique (case-sensitive)
- Passwords are optional for all account types — used only to lock the local session
- Changing or removing an existing password requires confirming the **current** password (verified in `authService.updateUser` via `verifyPassword`); first-time set has no current-password gate
- Password is required to delete a password-protected account (security confirmation)
- Cinna account profile fields (username, display name) come from OAuth and cannot be edited locally — only local password can be set/changed
- Data is split into two scopes — see [Settings Scope](../../core/settings_scope/settings_scope.md): **Default scope** (LLM providers, MCP providers, chat modes, local agents) is shared across all profiles; **Profile scope** (the profile's own chats, remote agents, agent overrides, Cinna tokens) is per-account and changes on user switch
- Chats owned by the guest profile — made while signed out, or new chats whose runtime is entirely local — are listed and usable in every profile while the installation-wide **Show local agents and chats in all profiles** switch is on (the default). With it off, every profile sees exactly its own chats. The guest profile never sees a signed-in profile's chats either way
- Messages and chat-MCP links inherit profile scope through their chat foreign key
- On user switch: LLM adapters are cleared and re-initialized, MCP connections are disconnected and reconnected for the new user's providers (see [Resource Activation](../../core/resource_activation/resource_activation.md))
- On account deletion: deactivate session → clear Cinna tokens → cascade-delete all profile-scope data (chats the profile owns, remote agents, `agent_overrides`, `agent_shortcuts`, `agent_colors`, `agent_status_mutes`) → delete user row → re-activate as default user. Default-scope settings remain untouched.
- Password verification uses PBKDF2 (100k iterations, SHA-512) — no plaintext storage
- Session persistence stores only the last user ID, not credentials
- Per-session unlock tracking resets on app restart or sign-out (password required again). A keep-data Sign Out drops the unlocks too, so a password profile asks again on the next switch
- Deleting an account is not a promise that no trace of it remains: the retention above is the one deliberate exception, and holds names and references only
- **Switch** is one hook (`useSwitchProfile`) shared by the profile menu and the composer's account rows: try without a password, prompt when main asks; the composer's passes a callback that carries its draft once the profile is current

## Architecture Overview

```
App Startup:
  Main Process                          Renderer
  ───────────                          ─────────
  initSession() [stays as __default__]
                                       AuthGate calls auth:get-startup
  Check last user from session.json ──→ { needsLogin, user/pendingUser }
  If needsLogin: stay __default__       Show LoginScreen
  If no password: activate user         Show main app
                                       
User Switch:
  UserMenu click ──→ auth:login ──→ setCurrentUser(id)
                                   reloadUserProviders()
                 ←── { success, user }
                     queryClient.resetQueries()
                     All data refetches for new user

Sign Out (from UserMenu):
  "Delete data from this device" ON (default; always for local accounts)
  UserMenu "Sign Out" ──→ confirmation modal ──→ auth:delete-user
                          (password if set)       verify password → cascade delete → activate __default__
  Cinna account, switch OFF
  UserMenu "Sign Out" ──→ confirmation modal ──→ auth:logout { userId }
                          (no password)           final sync flush → credentials signed out → clear Cinna tokens
                                                  → activate __default__ (row, data, sync enrollment stay)

Account Management (Settings):
  UserAccountsSection ──→ auth:update-user ──→ update display name / password
                      ──→ auth:delete-user ──→ verify password → cascade delete → activate __default__
```

## Integration Points

- **All IPC handlers** filter queries by `getCurrentUserId()` — see [Messaging](../../chat/messaging/messaging.md), [Adapters](../../llm/adapters/adapters.md), [Connections](../../mcp/connections/connections.md), [Agents](../../agents/agents/agents.md), [Chat Modes](../../chat/chat_modes/chat_modes.md)
- **LLM Registry** — `clearAllAdapters()` + re-init on user switch (see [Adapters](../../llm/adapters/adapters.md))
- **MCP Manager** — `disconnectAll()` + reconnect on user switch (see [Connections](../../mcp/connections/connections.md))
- **GitHub Repos** — each profile (the guest included) has its own GitHub sign-in, stored encrypted outside the `users` row and removed by the account's cascade delete; a profile that is locked or not activated reads as signed out (see [GitHub Repos](../../agents/github_repos/github_repos.md))
- **Settings** — providers, modes, MCP servers, agents are all user-scoped via `userId` column; "User Accounts" is a settings section (see [Settings](../../ui/settings/settings.md))
- **Theme** — stored in `localStorage` (browser-level), not user-scoped (shared across all users on the same machine)
