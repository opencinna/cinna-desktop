# AI Sources — detecting, connecting and the no-connection notice

## Purpose

A new user has to give Cinna something to run on: a Claude, ChatGPT or Antigravity subscription, a local Ollama, a Cinna server or an API key. This feature is the machinery behind the **cards** that list those choices on the Welcome step and in the *Connect Cinna to AI* dialog: a cheap check of which of them this machine already has (the **Detected** label), the one-click **engine connect** that installs the pinned CLI, signs in if needed and makes the engine what chats and agents run on, and the standing **notice** on the new-chat screen that says Cinna has no connection to AI while nothing works. The steps and screens around the cards belong to [Onboarding](../../auth/onboarding/onboarding.md).

## Core Concepts

- **AI source** — one card: Claude, ChatGPT (engine `codex`), Antigravity, Ollama (only when detected), Cinna Server, API key. The first three are **runtime cards**: they connect in one click, here. Ollama connects in one click too, but through the credential path ([Local Models](../../llm/local_models/local_models.md)). The last two open their own steps in onboarding
- **Detected** — a runtime is detected when any one holds: its vendor desktop app is installed (Claude Desktop for Claude, the ChatGPT app for ChatGPT; macOS, by the bundle's `Info.plist`); its pinned or Settings binary is already on disk; for Claude and ChatGPT, the CLI is on PATH. Antigravity has neither an app nor a PATH form, so only its binary counts. Ollama is detected when one answers on a **loopback** host with at least one model and no credential exists for it yet. Detection is a boolean per engine; no path, account or login crosses IPC
- **Connect** — the sequence a runtime card starts in main: **installing** (ensure the [pinned CLI](../../development/runtime_pins/runtime_pins_llm.md)), **checking** (drop the cached login answer and ask again; a login the engine says is saved is then **verified** with one real request), **signing-in** (only when not logged in or the verify was refused: the engine's own in-app login, the one the agent panel runs), then **adopt**
- **Adopt** — make the engine the **Default runtime** (`localAgentsDefaultEngine`) and, when the effective default chat mode names a *different* engine, star this engine's [runtime mode](../../chat/chat_modes/chat_modes.md#runtime-modes) as the default chat mode
- **Working runtime** — the machine already has something chats and agents can run on (rule below). The notice shows while it has none
- **No-connection notice** — one row at the top of the new-chat screen: *"Cinna has no connection to AI yet."* and **Connect**, which opens the same cards in a modal

## User Stories / Flows

### ChatGPT user
1. On Welcome the ChatGPT card carries **Detected** when the ChatGPT app is installed. They press it; the step reads *Installing…* while the pinned Codex downloads (with a progress bar under the hint), then *Checking…*
2. The ChatGPT app writes `~/.codex/auth.json`, which the `codex` Cinna runs reads (its environment keeps `HOME`), so the check usually finds a login and **no browser opens**. This was observed on a developer's Mac; it has not been verified on a clean one
3. Codex becomes the Default runtime and first run ends as *connected*

### Claude user
1. Same card. Claude Desktop's login is **not** shared with Claude Code (it keeps a Keychain item of its own), so the check usually finds no login and the step reads *Sign in in your browser…* with **Cancel**. The CLI opens the browser; nothing is pasted back
2. A finished sign-in makes Claude the Default runtime. Cancel returns to the card list with no error

### Antigravity user
Same sequence on its own login (a Google account; the card says free tiers are very limited). It is labelled Detected only when its server is already on disk

### A connect that fails
The step shows the reason in red, with **Back** and **Try again**. The card list never grows an error line

### Skipped, or a server that provisions nothing
The new-chat screen shows the notice. **Connect** opens the dialog; a finished path closes it and the notice stays hidden until the facts it reads have been re-read

## Business Rules

- **Detection reads cheap facts only.** The vendor bundle's own `Info.plist` (matched as bytes, which holds for XML and binary plists), the binary state's non-downloading look, and the tool list startup already collects. Never a login probe (`claude auth status` is a process that polls), nothing under `~/Library/Containers`, no Keychain, no `mdfind` or `plutil`: any of those can raise a macOS privacy dialog, and a dialog at first launch is exactly what the [bare-Mac check](../../development/bare_mac/bare_mac.md) fails on
- **Ollama is probed on loopback only.** An `OLLAMA_HOST` naming a LAN address is skipped here, because a request to it from a first launch can raise macOS's Local Network prompt; Settings' *Add Ollama* still reaches it. An Ollama with nothing pulled is not detected: it cannot answer a chat
- **macOS only for apps.** Other platforms detect no desktop app; the binary and PATH facts still apply
- **Primed early, asked late.** Main starts the runtime facts when a profile is ready, so the Welcome ask joins work already done. Ollama is a socket probe and is asked only when a screen asks, never on app start. Detection never rejects: a failed fact reads as not detected
- **Detection is held behind a bound, and a late answer brings only labels.** Welcome and the dialog wait at most 500 ms for the answer, then paint without it. An Ollama card appearing in a list already on screen is the jump [UX rule 1](../../development/ui_guidelines/ux_rules.md) forbids, so that card exists only if the answer was in time. The engines' "Detected" labels are taken from a late answer too, since each fills a slot its card already reserves; a cold first launch of a fresh install answered after the bound on the bare-Mac lane, and without this it showed no label
- **A working runtime is any one of:** the Default runtime is OpenCode and a credential is enabled and usable; Claude, ChatGPT or Antigravity is signed in, Default runtime or not; one of them is installed and its login probe answers *unknown*. A probe with no binary also answers *unknown*; that machine is not installed and is the one the notice exists for. The notice is not a nudge to move a working setup onto a subscription: which engine or key a user's chats spend is their choice, and a notice questioning it on every new chat is noise. All three login engines count alike
- **Nothing shows until every fact is known.** The notice waits for the Default runtime and the credentials and, unless OpenCode with a credential has settled it, all three login probes, all three binary states and the PATH tools, so it never appears and is then withdrawn. The signed-out probes are not polled once the answer is *working*
- **The notice cannot be dismissed.** It says one true thing, that Cinna cannot answer yet, and it goes when that stops being true. It is absolute at the top of the screen like the hint bar at the bottom, with no reserved space when hidden, so it never moves the composer. It is on the main new-chat screen only, not on agent pages
- **One copy of the question.** The notice and the [first-agent redirect](../../auth/onboarding/onboarding.md#business-rules) ask the same `useWorkingRuntime`, so they never disagree about one machine
- **The dialog is the Welcome step, not a second implementation.** Same cards, same connects, same Cinna Server and API-key steps. It will not close while a connect, a key save or a Cinna sign-in is in flight, because closing would hide work that keeps running; the step's own **Cancel** is the way out ([UX rule 5](../../development/ui_guidelines/ux_rules.md))
- **Main owns the connect.** A browser sign-in takes minutes and the screen that started it may be gone by then. The sequence runs to its end in main, and its renderer follow-up (re-reading the Default runtime, chat modes, agents, credential bindings) is on the mutation itself, not on a `mutate` call an unmounting caller would drop. A screen mounted mid-connect asks main what is running and shows that phase
- **One connect at a time.** A second press for the same engine joins the running connect; a press for another engine is refused with *"Another runtime is being set up. Try again when it finishes."* An unknown engine id is *"Unknown runtime."*
- **Outcomes are data.** `enabled`, `cancelled` or `failed` with a reason, never a thrown error — a thrown error's code does not survive IPC
- **A saved login is proven, not believed.** `claude auth status` and `codex login status` read only local credential files: both answered "logged in" with the network routed to a dead proxy and for a login whose tokens expired in January 2025 (measured 2026-12-02). A user's dead saved Claude login once passed this connect, showed green in Settings and failed on the first turn. So a `logged_in` answer is checked with one real request inside the **checking** phase (no new phase, no UI change): a `session/new` on the cheapest model and lowest effort, then the prompt *Reply with OK.*; Antigravity opens a session only, so its free quota is not spent. A refusal (ACP `-32000 Authentication required`) sends the connect to **signing-in**
- **Only a subscription login is verified.** Claude's `claude.ai` method and Codex's ChatGPT login; never an API key, a Claude API-token mode or an unreported method, because the prompt would bill that key. The whole check has a 45 s budget, and anything but a refusal (timeout, offline, rate limit, a failed start) is *inconclusive*, which never blocks a connect: a check that can refuse a working login on its own uncertainty is worse than none
- **A refused login stays refused.** A refused verify or turn marks the engine's login probe, which then reads *logged out* on every surface until an in-app login clears it; the connect's own **checking** keeps the mark, so an offline verify cannot turn a dead login green again. Changing the Claude/Codex path or Claude's auth mode starts a new question and clears it
- **Adopt writes the same setting the Settings picker writes**, through the same validated write, followed by the same agent re-index. It is the one writer of `localAgentsDefaultEngine` outside Settings → Agents, the first-launch settling pass and the API-key and Ollama paths of onboarding (which write OpenCode)
- **Adopt moves the default chat mode only when it has to.** A chat runs on its mode's engine before the Default runtime, so when the effective default names a different engine explicitly (onboarding's API-key "Default" mode is `opencode`), the engine's runtime mode (Claude Agent, Codex or Antigravity) is starred, and a runtime mode that was not coloured by the user takes the theme colour. A default that names no engine, or none at all, already follows the Default runtime and is left alone. A "Claude" or "Codex" mode an earlier version of the app created is the user's now and is left as it is
- **An account default that wins by precedence is left alone.** With Settings → Features → *Prioritize 'Account' defaults over default profile* on and a managed default chat mode naming another engine, adopt changes the Default runtime but not the mode — that is the account's decision

### Known limits
- **A `claude` / `codex` on PATH at another version counts as installed** even when signed out: the login probe asks only the pinned or Settings binary, so for a PATH copy it answers *unknown*, and *unknown* with an installed CLI counts as working
- **A refused login stays refused until something proves it changed.** The mark outlives a restart (it is kept in `engine-login-marks.json` beside the profile) and a changed credential, default credential, auth mode or binary path does not end it, nor does a cancelled or failed sign-in: the login follows HOME, so none of those made the refused login any better. It ends in three ways only: an in-app **Log in** that exits cleanly, a *verified* login verify, or a change of the engine's own credential — a `claude /login` or `codex login` in a terminal rewrites it, and the mark notices. Without the persisted mark a restart read a dead login as signed in again, and without the third way a user who fixed it in a terminal stayed refused. The notice looks at metadata only (a file's modification time and size, plus on macOS the modification date of Claude's Keychain item — never contents, never a secret, never a prompt) and keeps the mark whenever it cannot tell
- **The credential notice has gaps.** A credential rewritten with the same modification time and size is not noticed; the in-app **Log in** is always the way out. On a HOME with no login keychain (a test or lane sandbox) the Keychain part reads as *no item* and `security` is never run there
- **A refused API key is not a login.** Claude's API-token mode marks nothing: its refusal reads as the key's (`CLAUDE_API_TOKEN_REFUSED`). A Codex login that is an API key answers the same way (`CODEX_API_KEY_REFUSED`, *Codex refused the API key. Check the key Codex is signed in with.*): no mark, no Log in offered, because a ChatGPT sign-in would not fix a key
- **A refused turn is the whole engine's news.** The login is the engine's, not an agent's, so the readiness of every enabled agent running on that engine is re-checked and each shows its Log in at once, and Settings → Chat Modes re-reads its modes too. A vault agent signs in inside its vault: a vault turn never marks the host login and is never fanned out to
- **A refused `session/load` keeps the chat's session.** The turn fails with the login sentence, and after the Log in the next turn loads the remembered session again instead of starting over
- **Codex's dead ChatGPT login is not always refused as one.** The pinned Codex (0.167.0) fails `session/new` with a bare `Internal error` after dropping the login it could not refresh. After a session that could not be started, and only then (never after a prompt error, a remote agent or a vault), the launcher re-reads `codex login status`; if it now says logged out the turn fails with the Codex login sentence and the remembered session is kept. No mark is set, since the CLI's own answer already reads logged out
- **The login probes fall back to a superseded managed copy.** When the pinned binary is not downloaded yet (an app update moved the pin), the Claude and Codex probes ask the newest older managed copy still on disk, since the login follows HOME, not the binary. Without it a signed-in user saw the *no connection to AI* notice after every update. Never a download, never a PATH copy
- **A probe or binary query that errors hides the notice for the session**, since it waits for every answer. Both fail toward silence rather than nagging a setup that works; the same engines stay reachable from Settings → Agents
- **No cancel while installing.** Cancel exists only in the signing-in phase, where it stops the engine login; the CLI download runs to its end, and the bar under the hint only reports it
- **A failure reason is lost if the screen is replaced mid-connect.** The phase is recovered from main, but the result belongs to the mutation of the screen that pressed

## Architecture Overview

```
Welcome / ConnectAiModal (OnboardingSteps)
  -> useBoundedAiSources -> local-tools:ai-sources -> aiSourceDetectionService.detect()
                                                      (desktopAppsService, binary peek, PATH tools; Ollama loopback probe)
  -> useEngineConnect    -> local-tools:engine-connect -> engineConnectService.connect()
                                                          ensureBinary -> auth probe -> engineLogins -> adoptEngine
  -> useEngineConnectRunning -> local-tools:engine-connect-running (phase, polled while one runs)

ChatWorkspace (new-chat screen, not embedded)
  -> NoAiConnectionNotice -> useWorkingRuntime -> useDefaultRuntime, useProviders, useLocalTools,
                                                  the three auth probes and binary states -> hasWorkingRuntime()
                          -> ConnectAiModal
```

## Integration Points

- [Onboarding](../../auth/onboarding/onboarding.md) — owns the Welcome step, the other cards' steps and what a finished card does next (outcome, first-agent redirect)
- [The Local Engine](engine.md) — the Default runtime this writes, and the first-launch settling pass that usually sets it first
- [The Claude Engine](claude_engine.md) / [The Codex Engine](codex_engine.md) / [The Antigravity Engine](antigravity_engine.md) — the pinned binaries, login probes and in-app logins the connect reuses; Cancel is `local-tools:engine-login-cancel`
- [Chat Modes](../../chat/chat_modes/chat_modes.md) — adopt stars the matching runtime mode
- [Local Models](../../llm/local_models/local_models.md) — the Ollama card and its loopback-only first-run probe
- [Bare-Mac Tests](../../development/bare_mac/bare_mac.md) — detects both apps in a real `/Applications` with no system dialog
- Technical reference: [ai_sources_tech.md](ai_sources_tech.md)
