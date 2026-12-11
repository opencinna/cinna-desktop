# Menu-Bar Tray

## Purpose

A macOS menu-bar (status-bar) icon with a small popover window that surfaces agent health at a glance — even when the main window is unfocused. The icon carries a severity-colored dot; clicking it opens a compact list of agent statuses, and acting on an item redirects the main window.

## Core Concepts

- **Tray Icon** — The menu-bar icon (Electron `Tray`). The monochrome Cinna mark plus a severity dot reflecting the **worst** status across the user's unmuted agents (see Mute in [Agent Status](../../agents/agent_status/agent_status.md)). Mirrors the top-bar `AgentStatusButton`. Without a dot the mark is a macOS template image, so the system draws it light or dark to match the menu bar like its own icons. With a dot it is not a template, and its colour follows the system appearance rather than the menu bar, so dark mode over a light wallpaper draws a light mark on a light bar. A fix that puts the dot beside the icon is kept for future UI evaluation (see the tech doc).
- **Tray Popup** — A frameless, always-on-top popover window anchored under the icon. On macOS it uses native vibrancy (frosted-glass material) with rounded corners and a native shadow; it fades in and out.
- **Severity Dot** — Colored badge on the icon: error→red, warning→amber, info→sky, ok→emerald, unknown→muted. Absent when no agent has published a status.
- **Renderer-push icon** — The main window computes the worst severity and pushes a rendered icon image to the main process. There is **no** main-process polling.
- **Second renderer entry** — The popup is its own window and React root (`trayPanel.html`), separate from the main app window, with its own store and query caches.

## User Stories / Flows

### Glancing at health from the menu bar
1. While the main window is open, a Cinna icon appears in the macOS menu bar.
2. If any agent has published a status, the icon shows a colored dot of the worst severity; the tooltip summarizes count + worst severity.
3. The dot updates as the main window's background poll refreshes statuses.

### Opening the popup
1. The user clicks (or right-clicks) the menu-bar icon; the popup fades in centered under the icon.
2. It shows a compact "Agents [count]" list sorted by urgency (most severe first, then freshest).
3. A refresh-all control re-fetches; clicking outside the popup (losing focus) fades it out.

### Viewing a status detail (redirect to main window)
1. The user clicks anywhere on a card except its chat button.
2. The popup closes, the main window is raised, and the in-app Agent Status overlay opens directly at that agent's detail view.

### Starting a chat from a card
1. The user clicks a card's chat button.
2. The popup closes, the main window is raised, any open overlay (status or console) is closed so the chat page isn't hidden underneath, and the chat view opens with that agent preselected.

### Refresh feedback
1. The user clicks the refresh-all button. It fans out one call per known agent (via `useForceRefreshAllAgentStatuses`), asking each kind the question that fits it: a **remote** agent gets `force_refresh=true`, waking a suspended env to re-read STATUS.md rather than just re-reading the cache-only batch route; a **folder** agent gets a plain re-read of its `STATUS.md` off local disk. Running a folder agent's `status_refresh_command` from here would start every local agent's status script at once and hold the spinner until the slowest finished — that stays on the overlay's per-card Refresh. See [Agent Status](../../agents/agent_status/agent_status.md).
2. The icon spins for at least a minimum period (so an instant refresh still reads as a deliberate action), then briefly flashes green on success or red on error before fading back to the default color.

## Business Rules

- **Tray lifetime = main-window lifetime ∧ Enable Tray Icon setting.** The tray is created when the main window opens *and* the `enableTrayIcon` app setting (Settings → Features → OS Integration) is on, and destroyed when either condition flips. On macOS the app stays alive with no window, in which case there is no tray icon; reactivating the app rebuilds both. Toggling the setting at runtime creates or destroys the tray live without restart; after a fresh create the main process pings the renderer with `tray:request-icon` so the canvas-rendered glyph replaces the placeholder image immediately.
- **No main-process polling.** Severity is pushed from the main window's existing agent-status poll. With no main window there is no tray, so this is sufficient.
- **Not Cinna-gated.** Since Phase 7b of Local Agents a **folder agent** reports a status from its own `app-data/storage/STATUS.md`, with no Cinna server involved. Folder agents are default-scope shared resources — available regardless of which profile is currently active — so the popup and the dot have something to show whether or not the active profile is Cinna-linked; the gate is scope, never the account's type. (This rule previously said the opposite, and the renderer matched it: `useAgentStatus` ran only for `cinna_user`, which kept the whole tray empty for exactly the local-only user folder agents exist for.) A user with no reporting agents still sees the base icon with no dot and an empty popup.
- **A failed poll no longer blanks the popup.** When the Cinna leg fails but folder rows survive, the popup shows the rows with a red strip above them instead of an error in place of the list; with nothing left to show, the error is still the whole panel. `reauth_required` gets its own wording here, since the popup cannot run OAuth — the user is told to open the app.
- **Muted agents are not listed.** The popup shows only unmuted agents, says "All agents are muted." when that is why it is empty, and its Refresh all covers the same set. Muting happens in the overlay only; the main process broadcasts the new list so an open popup follows at once.
- **Own store/query instances.** The popup is a separate renderer; it re-hydrates the active user on window focus and relies on focus-refetch to refresh statuses each time it is shown.
- **Card click opens detail in the main window**, not in the popup — the popup is a launcher, not a detail surface.
- **Theme mismatch.** The vibrancy follows the OS appearance, the panel follows the app's theme. When they differ (light app on a dark macOS, or the reverse) the panel turns nearly solid, so it does not read as grey.
- **Platform fallback.** macOS gets vibrancy + native rounded corners/shadow; other platforms fall back to a translucent CSS-rounded panel without blur, positioned near the cursor.
- **Theme.** The popup surface resolves the shared System/Dark/Light preference from `cinna-theme` on startup, cross-window preference changes and OS appearance changes. System follows the OS live; fixed choices remain fixed; a missing/invalid preference means System. The menu-bar **glyph** color follows the OS appearance (light/dark menu bar), not the app theme.

## Architecture Overview

```
Settings → Features → OS Integration → Enable Tray Icon
   [settings:set] → Main writes setting → syncTrayFromSettings()
       enabled  → trayService.create() → [tray:request-icon] → Renderer re-pushes icon
       disabled → trayService.destroy()

Main window renderer (useTrayIcon)
   worst severity → canvas image → [tray:set-image] → Main (Tray.setImage)

Menu-bar Tray click → trayService.toggle() → Tray Popup window (trayPanel.html)
   Tray Popup (useAgentStatus) → [agent-status:list]  (existing IPC, reused)
   card        → [tray:open-status] → Main raises window + [tray:focus-status] → overlay opens at agent
   chat button → [tray:start-chat]  → Main raises window + [tray:focus-chat]   → chat opens (overlays closed)
```

## Integration Points

- [Agent Status](../../agents/agent_status/agent_status.md) — Data source and the in-app overlay the popup redirects into; the card/detail views are shared components.
- [App Shell](../app_shell/app_shell.md) — The top-bar status button is the in-app sibling surface; the main-window lifecycle owns tray creation/destruction.
- [Appearance](../appearance/appearance.md) — Shared theme preference/resolution; the popup keeps its own renderer root.
- [Settings](../settings/settings.md) — The Features tab's "OS Integration" section hosts the `enableTrayIcon` toggle; the settings IPC handler calls `syncTrayFromSettings` to create or destroy the tray live on write.
- [Logger](../../development/logger/logger.md) — The `tray` scoped logger traces tray create/destroy and icon-set failures.
