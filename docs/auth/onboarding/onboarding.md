# Onboarding

## Purpose

Greet a fresh install with a single list of ways to give Cinna an AI — a **Claude**, **ChatGPT** or **Antigravity** subscription, a local **Ollama**, a **Cinna Server** or an **API key** — so the user reaches a working chat in one screen instead of hunting through Settings. A machine that already has one of them says so with a *Detected* label.

A `cinna://connect` deep link opens the same screen on a **confirm** step instead of the welcome card; see [The `cinna://connect` Link](connect_link.md). That link can also arrive without a click: on Linux the first run reads the clipboard once for a link the download page copied, and on every platform a link pasted into the Server URL field opens the same step. Onboarding does **not** ask about [local development](../../agents/local_dev/local_dev.md) (building a server's agents through cinna-cli): both Cinna paths finish as soon as the account is connected, and the question lives behind the sidebar's Local development icon for whoever goes looking. The confirm step's pre-ticked opt-in checkbox is the one exception, because it rides along with the Connect button rather than adding a screen.

## Core Concepts

| Term | Definition |
|------|-----------|
| **Onboarding Gate** | Renderer-side wrapper inside `AuthGate` that shows the onboarding screen while the active user has zero LLM providers and the dismissed flag is unset |
| **First-Run Session** | The gate's answer to "is this a first run", decided **once** from the force flag, the dismissed flag and the provider count, then held until the screen's own `onComplete` ends it. Not a value re-derived each render — see *First run is a session* |
| **Dismissed Flag** | `localStorage` key (`cinna-onboarding-completed`) set once any onboarding path finishes — success or skip. Prevents re-prompting on later launches. Module-private; accessed via `isOnboardingDismissed()` / `markOnboardingDismissed()` |
| **Force Flag** | `localStorage` key (`cinna-onboarding-force-next-launch`) — armed via the Development settings toggle; consumed on next app launch to re-show onboarding regardless of provider count or dismissed flag (QA/testing) |
| **AI Source Card** | One row of the Welcome list. Three are **runtime cards** (Claude, ChatGPT, Antigravity) that connect in one click on a step of their own; Ollama (shown only when one runs) does the same through a credential; Cinna Server and API key open the steps below. Detection, the connect and what *Detected* means are in [AI Sources](../../agents/local_agents/ai_sources.md) |
| **Outcome** | What `onComplete` reports: `connected` when the user gave Cinna an AI source (a runtime, a key, Ollama or a Cinna account), `skipped` otherwise — Skip for now, the dialog's Close, or a deep link handed to its own dialog. It decides whether the first-agent redirect runs |
| **First-Agent Redirect** | After a `connected` first run, a brand-new user with no agents of any kind is taken to Add an agent at its name step. Held in memory only |
| **API Key Path** | User picks a provider type, validates the key via `provider:test-key`, then the app creates the provider plus a default chat mode bound to it, and makes OpenCode the Default runtime. Card label in the UI: "API key" |
| **Cinna Server Path** | Reuses the self-hosted OAuth flow from `RegisterForm` (URL input + history + bootstrap/authorize) — no LLM provider is created |
| **Self-Hosted History** | Shared URL history between onboarding and the in-app "Add Account" flow. Single source of truth in `constants/selfHostedHistory.ts` |
| **Confirm Step** (`cinna-confirm`) | The step a `cinna://connect` link opens the screen on. **Never reached by navigating — only by arriving.** Renders `ConnectIntentPanel`, the same component the past-first-run modal uses. Also carries the local-development opt-in, a pre-ticked checkbox beside **Connect** — the only place first run records a local-development answer |

## User Stories / Flows

### First Launch (zero providers, never onboarded)
1. App boots as the default user; `AuthGate` finishes activation
2. `OnboardingGate` sees `providers.length === 0` and no dismissed flag — renders the onboarding screen
3. Before anything paints, the gate waits briefly for which AI sources this machine has (see *Detection is bounded*), alongside the clipboard check
4. User sees the welcome card: title "Welcome to Cinna", subtitle "Pick how you want to start working", and the list of cards in a fixed order — Claude (*Requires a paid Claude subscription.*), ChatGPT (*Requires a paid ChatGPT subscription.*), Antigravity (*Google account; free tiers are very limited.*), Ollama only when detected (*Runs AI models on this computer.*), Cinna Server (*Connect to your organisation's Cinna server.*), API key (*Use a key from Anthropic, OpenAI or Google.*) — and a "Skip for now" link. A card for something already on the machine carries *Detected*. When the window is too short for the list, only the list scrolls, so the header and Skip stay in view

### Runtime Card (Claude / ChatGPT / Antigravity)
1. User clicks the card. The screen moves to a step of its own that names the phase — *Installing…* (the pinned CLI downloads), *Checking…*, *Sign in in your browser…* — with a hint line under it and a **Cancel** that is live only while signing in. While *Installing…* a thin progress bar (named `<card name> download`) sits under the hint, filled from the download's own byte counts; before the first byte, or when the size is unknown, it only pulses. Its slot is there in every state of the step, so the bar coming and going changes no height
2. Main runs the whole connect ([AI Sources](../../agents/local_agents/ai_sources.md)). *Checking…* also covers proving a saved login with one real request, so a login the server no longer accepts goes to *Sign in in your browser…* instead of reading connected; on success the engine is the Default runtime and first run ends `connected`
3. Cancel returns to the card list. A failure stays on the step with the reason, **Back** and **Try again**; the card list never grows an error line

### Ollama Card
1. Shown only when an Ollama on this computer answered with at least one model and has no credential yet
2. One click creates the same credential Settings' *Add Ollama* creates (the detected host, enabled), a "Default" chat mode on its first model, and makes OpenCode the Default runtime; first run ends `connected`. A failure to create the credential stays on the connect step with Back and Try again; a failed chat mode is only logged

### API Key Path
1. User clicks the "API key" card
2. Picks a provider type (Anthropic / OpenAI / Google Gemini) from a list
3. Provider-key step opens with the provider's name as the title, plus two muted help links: "Where to create an API key?" and "See current model prices at …" — each pointing at the provider's documented URL
4. User pastes an API key. Clicking **Test** calls `provider:test-key`:
   - On success: green check + model count + a "Default model" dropdown (defaults to first available, uses real model names returned by the SDK)
   - On failure: red error message inline; **Save & start** stays disabled until a successful test
5. Editing the API key clears any stale test result so a previous ✓ can't slip through
6. User clicks **Save & start**:
   - App creates the provider (enabled, with chosen default model) — blocking step
   - App creates a chat mode named "Default" bound to that provider, marked `isDefault: true`, with the Theme Default color (it follows the accent, a server brand's when there is one) — non-blocking step
7. OpenCode becomes the Default runtime (the same validated write as Settings' picker; a failure is logged and the user goes on)
8. Dismissed flag is set; onboarding screen unmounts; the new-chat screen renders with the default mode pre-applied (existing mode auto-apply behavior — see [Chat Modes](../../chat/chat_modes/chat_modes.md)), then the first-agent redirect may run

### Cinna Server Path
1. User clicks the "Cinna Server" card
2. "Connect to Cinna" opens straight on the server URL input — there is no Cloud/Self-Hosted choice; every connection is self-hosted (same as [Cinna Accounts](../cinna_accounts/cinna_accounts.md))
3. User enters a URL in the labelled "Server URL" field or clicks a "Recent servers" entry (history shared with `RegisterForm` via the same `selfHostedHistory` module)
4. Connect (or Enter in the field; both inert while the field is blank) → "Waiting for browser authorization…" spinner with a single Cancel button (calls `auth:cinna-oauth-abort`)
5. Browser-based bootstrap + authorize completes; the new Cinna user is created and activated (existing flow)
6. Dismissed flag is set; onboarding screen unmounts; user lands in the app as the Cinna user, and first run ends `connected`. A Cinna account waits for its first remote agent sync before the first-agent redirect decides. Nothing about local development is asked on the way: when the server offers it, the sidebar footer shows a quiet Local development icon that opens the question on click

### Deep-Link Path (`cinna://connect`)
1. A landing page fires `cinna://connect?server=<origin>`; the main process validates and buffers it (see [The `cinna://connect` Link](connect_link.md)). Two other deliveries land in the same place: on Linux the gate asks main once for a link left on the clipboard (below), and a `cinna://` link pasted into Server URL is parsed in main and redirects to the confirm step instead of entering the field
2. `OnboardingGate` passes the intent down, and the screen **opens on `cinna-confirm`** rather than the welcome card — the user clicked a button that named a server, so asking them to choose from the card list first would be asking a question they have already answered
3. **Connect** runs the same self-hosted OAuth as the typed-URL path, against the link's origin. **Switch to it** appears instead when a profile for that exact origin already exists on this machine
4. The panel also carries **Enable local development** with a (?) explaining what that installs — ticked unless this machine already holds an answer for that host, so **Switch to it** cannot reverse a deliberate decline. The answer, either way, is recorded for that host as soon as the account exists; a tick installs in the background, with progress on the sidebar icon and no modal
5. Either outcome finishes onboarding — connecting (or switching into) a Cinna account *is* a finished first run, because the account's managed credentials and chat modes are what the rest of onboarding would otherwise be asking for
6. **Not now** falls back to the `welcome` step rather than closing the screen: a decline leaves the user needing the ordinary choices

### Clipboard Handoff (Linux, genuine first run)
1. The gate decides first run as above. If it is true and not forced, and no link is already held, it asks main once whether the clipboard holds a `cinna://connect` link
2. It paints the blank placeholder until the answer arrives or 300 ms pass. A link in time opens the screen on `cinna-confirm`; none, a failure, or a late answer gives the welcome card. A late answer is dropped, never swapped in, because nothing may move under a user who is already reading Welcome
3. Never on macOS (Apple's "Allow Paste?" modal froze the app at first launch), never on forced onboarding, never past first run

### Pasting a Link Into Server URL, or on Welcome
1. On the Cinna Server step, a pasted text starting `cinna://` is cancelled before it reaches the field and sent to main. On the Welcome card the same paste works with nothing focused (a document `paste` listener, only while Welcome shows, never over an editable element), since that is the first screen a user who followed the download page's "paste it" note sees
2. An accepted link opens the confirm step. A refused one (from either place) moves to the Server URL step and shows "That link has no server Cinna can use." in the footer row beside **Connect**; the error shares that row with the button so a failure never moves it
7. A *new* link arriving while the user is already on the screen redirects them back to `cinna-confirm`. It is matched on `receivedAt`, so a declined intent cannot bounce them straight back in

### Skip
1. User clicks "Skip for now" on the welcome card
2. Dismissed flag is set; onboarding screen unmounts; user lands on the empty new-chat screen. The outcome is `skipped`, so the first-agent redirect does not run
3. The screen's standing notice says *"Cinna has no connection to AI yet."* with a **Connect** button that opens the same cards in a *Connect Cinna to AI* dialog ([AI Sources](../../agents/local_agents/ai_sources.md)). It is not part of onboarding: it lives in the shell, which `OnboardingGate` does not mount during first run, so it appears only once first run has ended — by any exit, not only Skip — and only while nothing works yet (an API key entered here hides it when the Default runtime is OpenCode, and so does any signed-in or installed engine)
4. They can also configure providers later in Settings → LLM Providers; the empty new-chat send raises the existing "can't determine destination" banner until they do

### First Agent After First Run
1. First run ended `connected`. The gate renders the shell with the redirect beside it
2. Once the redirect knows whether something runs and whether the user has any agent of any kind, it decides **once**: when something runs and there is no agent, it switches to the Agents tab and opens **Add an agent** at its name step, worded as a greeting (**Welcome to Cinna!** and a line asking what to name the first agent), prefilled **My Personal Assistant** and selected, so Enter takes it and typing replaces it
3. It does nothing for a user who has an agent, for a Cinna account that brought agents, for one whose server provisioned nothing that runs (the notice covers it), or after any bound below
4. The dialog is the one the Agents tab's empty-pane card opens, so the first agent is made exactly as every later one is; only its wording differs, and only when the redirect opened it (the empty-pane card still reads "New agent") ([Agents Tab](../../agents/local_agents/agents_tab.md))

### Invalid API Key
1. `provider:test-key` returns `{ success: false, error }` — error shown inline. For Gemini, the REST listing error is routed through `parseError()` so the user sees the same friendly copy as the chat-stream path ("Invalid API key" / "Rate limit exceeded — retry in Xs" / etc.)
2. **Save & start** stays disabled; user can edit the key and re-test
3. The provider row is never created on an invalid key (no rollback needed)

### Partial Save Failure
1. Provider creation succeeds but chat-mode creation fails (e.g., transient IPC error)
2. The user is **not** stranded on the onboarding screen — `onComplete()` still fires, the dismissed flag is set, and the user lands in the app with the provider configured
3. They can create or pick a chat mode from Settings; the failure is logged via `console.warn`

### Returning User
1. Once the dismissed flag is present, onboarding never shows again — even if the user deletes all providers later
2. If the user wants to see it again they can flip the **Enable onboarding on restart** toggle in Settings → Development → Testing (see below), or clear the localStorage key from devtools

### Re-triggering Onboarding for Testing
1. User goes to Settings → Development → Testing
2. Flips the **Enable onboarding on restart** toggle — sets the force flag in localStorage
3. User restarts the app
4. On startup, `OnboardingGate` consumes the force flag: removes both the force key and the completed key, then renders the onboarding screen regardless of how many providers exist
5. Completing or skipping sets the completed flag again — next launch is normal
6. The force flag is "one-time" — it is consumed exactly once on the first render of `OnboardingGate` per app launch (memoized in the constants module so React StrictMode's double-invocation of `useState` initializers doesn't double-clear)

## Business Rules

- **First run is a session, not a derived boolean.** The gate takes the decision once and holds it; only the screen's own `onComplete` ends it. Re-deriving it each render was wrong on exactly the path that matters most: signing in calls `queryClient.resetQueries()`, so the providers query returns to loading, the gate renders its blank div and the onboarding screen **unmounts**. A Cinna account's managed providers arrive asynchronously, so a moment later it mounts again — freshly, with the deep link already consumed — and lands back on the welcome card. The user, who had just finished authorizing in their browser, got half a second of "API key or Cinna Server?"
- **Every terminal step must call `onComplete`.** That is the contract the session created: the gate no longer ends first run on its own — it used to end the moment a provider appeared — so a terminal step that does not report finishing strands the user on this screen. Every existing exit satisfies it, checked rather than assumed: Save & start, Skip for now, a finished runtime or Ollama card, a connected self-hosted account, and a connected or switched account on the confirm step. Each reports its outcome
- The gate is **purely renderer-side** for the API-key and Cinna paths: it composes the existing `provider:list`, `provider:test-key`, `provider:upsert`, `chatmode:upsert`, and `auth:register` IPCs. The runtime and Ollama cards add `local-tools:ai-sources` and `local-tools:engine-connect` ([AI Sources](../../agents/local_agents/ai_sources.md)). The confirm step does read main-process state — `connect:get-pending` for the link — and the gate asks `connect:check-clipboard` once on a genuine first run, but neither changes the first-run decision itself.
- **The clipboard wait is bounded and never reorders the screen.** The gate holds the placeholder at most 300 ms; an answer after that is discarded, because showing it would replace a welcome card the user is already reading
- **Detection is bounded the same way, and a late answer brings only labels.** Which cards exist must be decided before Welcome paints, so the gate holds the same placeholder for the detection too — forced first run included — for at most 500 ms, running alongside the clipboard wait rather than after it, so the placeholder never lasts longer than the longer of the two. From a slower answer only the engines' *Detected* labels are taken: each fills a slot its card already reserves, so nothing moves. The Ollama card is not added, because a card appearing in a list already on screen is a jump under the user's pointer ([UX rule 1](../../development/ui_guidelines/ux_rules.md)). Main primes the runtime facts when the profile is ready, so on a warm machine the answer is in within milliseconds; on a cold first launch of a fresh install it was not (the bare-Mac lane showed Welcome with no label at all while the whole answer was still dropped), which is why the labels are kept. The set of cards is fixed at mount and never changes afterwards
- **The card you pick becomes what Cinna runs on.** A runtime card makes that engine the Default runtime. The API-key and Ollama paths make **OpenCode** the Default runtime, because the first-launch settling pass may already have set an installed but signed-out CLI, and a key saved on a machine whose chats then run on a login that is not there would be a connection that does not work. A failure of that write is logged and does not strand the user
- **Cards connect in one click and give nothing away before it.** Nothing signs in, downloads or reads an account until the user presses a card; detection reads only cheap facts. After a step that returns to the list (Back, Cancel), a pointer click is ignored for 600 ms unless the pointer moves first, because the step's button sits where a card lands and a second click meant for it would start that card's connect; a key press is never held
- **The first-agent redirect is a one-shot, bounded and yields to the user.** It runs only for a `connected` outcome held in the gate's memory, so a later launch, *Skip for now* and the Connect dialog past first run never redirect. It decides only on facts that have all answered and are not being re-read (an answer about to change is not decided on), within 2 s of the end of first run — 5 s for a Cinna account, whose agents are unknown until its first remote sync of the launch has finished and the list was re-read after it (activation fires that sync without waiting; deciding on the local rows first would offer a first agent to someone whose agents are on their way). Past the bound it gives up: the user has been looking at the new-chat screen long enough that switching it away would be a jump. The first pointer or key press in the shell before the dialog opens drops it, since a dialog landing over something the user has started is the same jump. One dialog at a time: an agents home that needs consent or set-up lands the user on the Agents tab and leaves that question to the sidebar; a home still being created is waited for, so the dialog's folder preview paints its real path
- **Two questions are never asked at once.** `ConnectIntentModal` is mounted *inside* `OnboardingGate`, so it renders only once first run is over — which is exactly when a modal, rather than the confirm step, is the right surface for a link. Outside the gate, the modal and the step would show the same intent simultaneously. `LocalDevConsentModal` sits beside it for a simpler reason: the only thing that opens it is the sidebar button, which lives in the shell.
- The `cinna-confirm` step is unreachable by navigation. There is no button anywhere that leads to it; it exists only for an intent that arrived.
- Detection uses **provider count, not user type** — Cinna users start with zero providers too (providers are default-scoped, see [Settings Scope](../../core/settings_scope/settings_scope.md)), so a freshly created Cinna user would re-trigger the gate. The dismissed flag prevents that re-prompt because it's set when the Cinna path completes.
- A successful API-key path **attempts** to create a default chat mode but doesn't block on it. The provider is the load-bearing step; the chat mode is convenience and a failure is non-fatal.
- The chat mode's `colorPreset` is `theme` whatever the provider: the composer then wears the accent instead of a per-provider colour that would clash with a brand. The name is hard-coded as "Default" and the MCP list is empty.
- The API key must pass `provider:test-key` before **Save & start** enables — no "save anyway" escape hatch. Editing the key clears the previous test result.
- Model names in the "Default model" dropdown are the **canonical names** returned by each provider's SDK (Anthropic `display_name`, Gemini `displayName`, OpenAI humanized from the id). No version-stripping transforms are applied to real model data; only static marketing copy on the provider-pick cards uses version-less labels.
- The Cinna-server step's URL history is shared with `RegisterForm` via the same constants module so onboarding and the in-app "Add Account" flow stay in sync.
- The dismissed flag is **global** to the install, not per-user — once any user dismisses, the screen never reappears for any user.
- Skipping is non-destructive: no provider, no chat mode, no user changes — the user is still the default guest.
- **The Connect dialog is the same steps, and its Close is a skip.** `OnboardingSteps` renders both the first-run screen and *Connect Cinna to AI*; the dialog's Close (and a deep link it hands to the link's own dialog) report `skipped`. It never takes first run's frame, flags or redirect
- All external help links (key creation, pricing) open in the system browser via Electron's `setWindowOpenHandler` — none open inside the app window.

## Architecture Overview

```
AuthGate (App.tsx)
  └─ user activated
      └─ OnboardingGate
          ├─ useProviders()        ──► provider:list (default scope)
          ├─ consumeForceOnboarding() / isOnboardingDismissed()
          ├─ useConnectIntent()    ──► connect:get-pending / 'connect:intent'
          ├─ clipboard check (first run, not forced, once, ≤ 300 ms) ──► connect:check-clipboard
          ├─ useBoundedAiSources (first run, ≤ 500 ms)             ──► local-tools:ai-sources
          │
          ├─ session ← forced || !(dismissed || providers.length > 0)   decided ONCE
          │            (blank div only while it is still undecided)
          │
          ├─ if (finished || !session) → <Shell /> + <ConnectIntentModal />
          │                                        + <LocalDevConsentModal />
          │                              + <FirstAgentRedirect /> when outcome === 'connected'
          └─ else → <OnboardingScreen onComplete(outcome)=… connectIntent=… aiSources=… >
                     ├─ cinna-confirm   ──  ConnectIntentPanel   (only if an intent arrived)
                     │   useRegister    →  auth:register {accountType:'cinna'}
                     │   useLogin       →  auth:login            ("Switch to it")
                     ├─ welcome         (the cards)
                     ├─ source-connect  ──  useEngineConnect → local-tools:engine-connect  (runtime cards)
                     │                      Ollama: useUpsertProvider + useUpsertChatMode
                     ├─ provider-type   ┐
                     ├─ provider-key    │  API key path
                     │   useTestProviderKey →  provider:test-key
                     │   useUpsertProvider  →  provider:upsert
                     │   useUpsertChatMode  →  chatmode:upsert  (isDefault, non-blocking)
                     ├─ cinna-server    ┐
                     ├─ cinna-waiting   │  Cinna Server path
                     │   useRegister    →  auth:register {accountType:'cinna'}
                     │                      (switches activated user)
```

Step reachability, since the union is no longer a single line:

```
(intent) ──► cinna-confirm ──┬─ connected / switched ─► (app)
                             └─ declined ─► welcome
welcome ──┬─ source-connect ─┬─ enabled ─► (app, connected)
          │   (Claude / ChatGPT / Antigravity / Ollama)
          │                  ├─ cancelled ─► welcome
          │                  └─ failed ─► stays (Back ─► welcome, Try again)
          ├─ provider-type ─► provider-key ─► (app, connected)
          ├─ cinna-server ─► cinna-waiting ─► (app, connected)
          └─ Skip for now ─► (app, skipped)
```

## Integration Points

- [User Accounts](../user_accounts/user_accounts.md) — onboarding starts as the default user; the Cinna Server path switches to a new Cinna user via the standard `auth:register` flow
- [Cinna Accounts](../cinna_accounts/cinna_accounts.md) — Cinna Server path is the same OAuth flow used by "Add Account" in the title bar menu; shares the same self-hosted URL history
- [LLM Adapters](../../llm/adapters/adapters.md) — API key path calls `provider:test-key` (validates by `listModels()`) before saving, then `provider:upsert` to persist
- [Chat Modes](../../chat/chat_modes/chat_modes.md) — API key path creates a default chat mode that the new-chat screen auto-applies
- [App Shell](../../ui/app_shell/app_shell.md) — `OnboardingGate` (in `components/auth/OnboardingGate.tsx`) sits inside `AuthGate` and short-circuits `Shell` rendering when active
- [The `cinna://connect` Link](connect_link.md) — supplies the `cinna-confirm` step's intent, and owns everything about how the link reaches the app
- [Local Development](../../agents/local_dev/local_dev.md) — not asked during onboarding; its consent opens from the sidebar icon once the user is in the app. Only the confirm step's opt-in checkbox records an answer during first run
- [Settings](../../ui/settings/settings.md) — the Development section hosts the "Enable onboarding on restart" toggle
- [AI Sources](../../agents/local_agents/ai_sources.md) — detection behind the *Detected* labels, the one-click engine connect, and the no-connection notice shown after a skipped first run; onboarding's API-key "Default" mode (on `opencode`) is why connecting moves the default chat mode, and a working setup from onboarding hides the notice
- [Agents Tab](../../agents/local_agents/agents_tab.md) — the Add an agent dialog the first-agent redirect opens, and its name prefill
- [Local Models](../../llm/local_models/local_models.md) — the Ollama card
