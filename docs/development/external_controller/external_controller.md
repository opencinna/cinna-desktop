# External Controller API (experimental)

## Purpose

Lets a small physical controller (directional input and a button, optionally a microphone and screens) drive Cinna: open Quick Navigation, jump to a session or task, and dictate into the open session, without touching the keyboard. Cinna speaks one protocol; any external controller that implements it works. Nothing here names or depends on a specific product.

## Core Concepts

- **External controller** — any device that speaks protocol v1 over USB serial or the loopback WebSocket. It owns gesture recognition and every timing; Cinna only answers finished events.
- **Experimental external controller API** — the whole feature, behind one switch: Settings → Development → Testing → Enable experimental API. Off by default.
- **Link** — one connected controller: a transport plus a protocol session. Several links can exist at once.
- **Primary link** — the link that drives the UI. The first link whose session went live; it stays primary until it goes, then the first live link in connect order takes over. A second controller finishing its handshake never takes over mid-gesture.
- **Controller Active** — the sidebar footer icon, shown only while a link has said hello, and the modal it opens ("External controllers").
- **Quick Navigation** — a full-screen overlay with two columns, Recent sessions (centre, default focus) and Tasks (to its right).
- **Event** — a finished input: `up`, `down`, `left`, `right`, `click`, `double-click`, `long-click`. Unknown events are ignored.
- **Scroll** — an optional analog stream: a controller that announces the `scroll` capability streams a signed speed, and Cinna scrolls the open session's transcript with it. A controller without it scrolls in fixed steps with up and down.
- **Live sessions** — the chats that work right now (a turn, a subagent, or an ask waiting for the user) and the few seconds an ended one stays listed. The controller's two screens show them: eye 1 (the viewer's right) is *what* — rings for the plan usage limits and the session's context, and an icon for what the session is doing; eye 2 (the viewer's left) is *where* — the session's name and one dot per session they rotate through: the working ones, the finished ones not opened yet, and the open one.
- **Plan usage limits** — how much of the login's 5-hour and weekly windows is used. Known only for a Claude subscription login.
- **Main dashboard** — the dashboard view (what the dashboard view opens on by default), not a specific dashboard.

## User Stories / Flows

1. Off (the default): no serial permission is granted, no port is opened, no socket listens, no icon, no overlay, no discovery file. Nothing in the app shows the feature exists except the switch.
2. The user turns the switch on and plugs the controller in. There is no pairing: Cinna recognises a known USB-serial bridge, opens it at a fixed 2 000 000 baud, hears the controller's hello and connects. The "Controller Active" icon appears within a few seconds. Unplugging removes it; plugging back in restores it.
3. Clicking the icon opens a modal listing every link: device name, Connected or Unsupported protocol, firmware, id, protocol, port label, and a "Drives Cinna" tag on the primary.
4. A **long click** opens Quick Navigation. Up/down move within a column, left/right move between columns (a sound cue marks an edge). **Click** opens the focused session or task and closes the overlay; **double click** opens the focused session and starts dictation in it (a task opens without dictation); **long click** closes it. The keyboard does the same: arrows, Enter, Esc. A test hook, `window.__cinnaExternalController.openQuickNav()`, opens it without a device.
5. With nothing open, a **double click** in an open session starts dictating into its composer; with no open session it goes to the main dashboard and records nothing. Moves and a single click do nothing when nothing is open (up and down scroll an open session).
6. While recording, **click** stops and sends the message once; **long click** cancels and sends nothing: only this dictation's words leave the draft, and text typed before it stays.
7. The controller's screens follow along: the recent list or task list in Quick Navigation, the open session's title and state when idle, a recording timer and level while recording, and a short word ("Sent", "Not sent", "Voice unavailable") after an answer. The word stays until the next controller event.
8. With a session open and Quick Navigation closed, the controller scrolls the transcript. A scroll-capable controller pushes for speed (further is faster, towards older messages or the latest); any other controller steps with up and down. Reaching the top or bottom plays the edge cue once per push. Scrolling up stops following the latest message, as a wheel does; reaching the bottom follows again. While it scrolls, the second screen shows where the transcript is, as a percentage (100 % is the latest message).
9. With nothing in the way, the screens show sessions: those working, those finished that the user has not opened yet, and the one open in Cinna, even if it never ran. One is shown at a time, and with several the screens move on every 5 s, both eyes together; opening Quick Navigation, scrolling or recording holds the rotation. A session stays on the screens when its turn ends while it is open. Eye 1 draws three rings (weekly and 5-hour plan usage, green to amber to red; the session's context with its eco and mid budget marks; each plan ring also says how much of its 5 hours or week has gone by), at full brightness whether or not it runs, around an icon: what a running session does (thinking, typing, command, reading, editing, searching, browsing, subagent, compacting, needs input), how an unopened one ended (done, limit, error), or the agent status for the open, finished one. Eye 2 names the session and its agent and draws one dot per session in the rotation, the shown one highlighted, with distinct dots for working, waiting for the user, finished unopened, and open but idle.
10. With nothing open, working or unopened, eye 1 shows the agent status (the agent with an error, then a warning, named) inside the two plan rings dimmed, and eye 2 no dots.
11. A controller that keeps its own time gets the computer's local time when it connects and every hour after, so it can show a clock when Cinna is not connected.
12. Turning the switch off closes every link (the controller is told), removes the icon, closes the overlay and removes the discovery file.

## Business Rules

- **Off means absent.** The setting is read live: main stops granting serial ports and closes the loopback server at once; the renderer closes its links with `bye off`. Reason: a feature that opens ports or listens while "off" is a surprise nobody asked for.
- **The device decides which event fired.** Cinna has no timing logic and no configuration message. Reason: other controllers will map different hardware to the same vocabulary, and a host that second-guesses timings breaks them.
- **Context decides what an event does** (the interaction map):
  - Session open, Quick Navigation closed (any voice phase, window focused or not): up and down scroll the transcript; left, right and click are as listed for the phase. This comes before the rules below.
  - Idle, nothing open: up, down, left, right and click do nothing; double click starts voice in the open session, or goes to the main dashboard; long click opens Quick Navigation.
  - Quick Navigation open: moves move the focus; click opens; double click opens and starts voice (sessions only); long click closes.
  - Recording: click stops and sends; long click cancels (removing only this dictation's words and keeping the text typed before it); everything else is ignored except up and down in a session, which scroll.
  - Starting or sending voice: every event is ignored (up and down in a session still scroll), so a second gesture cannot race the first.
- **Scroll is on only where it can act.** Cinna tells a scroll-capable controller `scroll on` when a session is open and Quick Navigation is closed, and `scroll off` otherwise, so a device never streams into nothing. It stops at once when the context is left, the session changes or the primary changes. Reason: a push that outlives its context would scroll a transcript the user is no longer looking at.
- **A lost `v: 0` cannot run away.** A speed not renewed within 250 ms stops the scroll. Reason: a dropped line must not leave a transcript scrolling.
- **Scrolling does not fight following.** A slow push inside the bottom band only holds off sticking to new text, so the jump-to-latest pill does not flicker and the view does not snap back; past the band it leaves follow-latest like a wheel.
- **Screens by precedence.** A notice ("Sent", "Voice unavailable") beats the scroll gauge on eye 2, which beats the live sessions; Quick Navigation and recording own both eyes. Reason: what answers the user's last gesture must not be overwritten by a background session.
- **A controller is sent only screens it draws.** Its `hello` lists the screen kinds it draws; one that lists none draws the original four. The new `gauge` and `where` screens go only to one that names them; any other gets the same facts on a plain `status` screen (the activity as a word, the highest known ring as a percentage; the session's name and "N active"), rotating the working sessions only, and with none keeps what it has. Reason: an older controller must not be sent a screen it cannot draw.
- **Live screens are paced.** The live screens change at most 5 times a second, both eyes together, and the latest state goes when the gate opens; every other screen goes at once. The rotation is display pacing, not input timing, so the device still owns every gesture timing. Reason: a session that flips between tools must not make the screens flicker.
- **Plan usage is shown only where it is known.** A ring is drawn only for a Claude subscription login; an API key, a gateway, another engine or a login not yet known draws "unknown". Agent Vault chats neither feed nor show it. Reason: another login's limits are not these; a vault runs on its own sign-in.
- **A stale or stopped limit reads honestly.** A report older than 30 minutes is dimmed; a window whose reset time has passed reads 0 without asking; a rejected window reads full and red until it resets. Reason: a ring that still reads "full" after the window restarted would send the user away from working agents.
- **A plan ring is paced against its period.** Beside the share used, a controller is told how much of the window's time has gone by, so it can show whether usage runs ahead of the clock; it moves with time alone. Nothing is said when the share or the reset time is unknown, or the reset has passed. Reason: a pace against a guessed period would mislead.
- **No report is not "unknown".** For the open session's agent, having reported nothing (or a report with no state) shows ok: agents are listed only once they report. Unknown is kept for what cannot be read (the status list, a server agent's status, or a state the agent worded so that nothing recognises it). Muting an agent's status reports hides them in Cinna only: the controller still shows that agent's status. Reason: after a restart a healthy agent must not look like a problem.
- **Only the primary link is heard.** Events, microphone state and audio from a non-primary link are dropped; screens and sounds go only to the primary.
- **First run first.** The router is mounted inside the first-run gate: until onboarding is over the controller does nothing (no overlay, no dashboard jump, no voice).
- **Voice goes into the main chat view's composer only** — not an agent page, not a dashboard panel, not the new-chat screen — and only where live dictation is available. When it is not (no speech engine, permission blocked, a cloud-offer dialog open, another dictation running) the answer is the error cue and "Voice unavailable". No microphone permission or device picker is involved: the audio comes from the controller.
- **A lost link never sends.** Unplug, ping timeout, a controller microphone error, a switch to another primary, or the dictation ending on its own (Esc, the composer's own stop, a chat switch) discards the dictation. Reason: a half-heard message must not leave the machine because a cable slipped.
- **Unsupported protocol is told, not hidden.** A hello with a different protocol number gets `bye proto`; the link stays listed in the modal as Unsupported protocol with a hint to update Cinna or the controller.
- **Unknown input never breaks a link.** Unknown message types, fields and events, invalid JSON lines and noise bytes on serial are ignored.
- **A controller is never named in the app.** Copy says "controller" and "external controller".

## What it does not do

- No pairing, no per-device settings, no remote screen of the whole app.
- No scrolling of anything but the open session's transcript: not Quick Navigation lists, not other views.
- No plan rings for Codex or any non-Claude login yet, and none for a vault chat.
- Cinna never asks Anthropic's usage endpoint itself: the limits come from the Claude runtime already running, see [Session Telemetry](../../agents/session_telemetry/session_telemetry.md).
- No quick-function grid in Quick Navigation yet, and no action for moves or clicks when nothing is open.
- It does not open a port it does not recognise: only the known USB ids are ever opened.
- Recognition of speech is the voice-input feature's job; the controller only supplies audio. See [Voice Input](../../chat/voice_input/voice_input.md#from-an-external-controller).

## Architecture Overview

```
controller --USB serial--> Chromium Web Serial (renderer) --\
                                                              > link -> session -> store (primary)
controller --WebSocket--> loopback server (main) --port--> preload --/        |
                                                                   router -> UI store / chat store / voice target
                                                                   publisher -> mode + screens + cues -> primary link
```

## Integration Points

- [Voice Input](../../chat/voice_input/voice_input.md) — the controller's PCM is a dictation source; cancel is the controller's `discard`.
- [Session Telemetry](../../agents/session_telemetry/session_telemetry.md) — the context size and the plan usage limits the rings draw.
- [Settings](../../ui/settings/settings.md) — the Development → Testing switch.
- [End-to-End Tests](../e2e/e2e.md) — a fake controller on the loopback socket drives the real app.
- [Logger](../logger/logger.md) — scope `external-controller`, main and renderer.
- Technical details: [external_controller_tech.md](external_controller_tech.md). LLM reference with the wire contract: [external_controller_llm.md](external_controller_llm.md).
