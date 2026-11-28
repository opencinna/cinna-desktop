# Onboarding — Technical Reference

Implementation companion to [onboarding.md](onboarding.md). The onboarding logic itself is renderer-only — it adds no main-process IPC handlers of its own (the detection and engine-connect channels its cards call belong to [AI Sources](../../agents/local_agents/ai_sources_tech.md), and `agent:remote-synced-once` is listed below). One step *reads* main-process state owned by other features, and the gate asks main for a clipboard link once on first run (see [connect_link_tech.md](connect_link_tech.md)): `cinna-confirm` reads the buffered deep link (see [connect_link_tech.md](connect_link_tech.md)), and its local-development checkbox reads and records the per-host consent answer (see [local_dev_tech.md](../../agents/local_dev/local_dev_tech.md)). There is no local-development step.

## File Locations

### Renderer — components
- `src/renderer/src/components/auth/OnboardingGate.tsx` (+ `.test.tsx`) — `OnboardingGate` wrapper, mounted by `App.tsx` inside `AuthGate` and outside `Shell`; exports `CLIPBOARD_WAIT_MS` (300)
- `src/renderer/src/components/auth/OnboardingScreen.paste.test.tsx` — the Server URL and Welcome paste handlers; `OnboardingScreen.cards.test.tsx`, `OnboardingScreen.runtime.test.tsx` — the card list and the connect step
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — exports `OnboardingScreen` (the full-window frame), `OnboardingSteps` (the steps without a frame, also rendered by the Connect dialog with `variant="connect"`), `OnboardingOutcome`, `WELCOME_RETURN_CLICK_GUARD_MS`; steps cinna-confirm / welcome / source-connect / provider-type / provider-key / cinna-server / cinna-waiting
- `src/renderer/src/components/auth/FirstAgentRedirect.tsx` (+ `.test.tsx`) — the one-shot redirect into Add an agent; exports `FIRST_AGENT_REDIRECT_WAIT_MS` (2000) and `FIRST_AGENT_REDIRECT_CINNA_WAIT_MS` (5000)
- `src/renderer/src/components/chat/ConnectAiModal.tsx` — the same steps in a dialog past first run
- `src/renderer/src/components/auth/ConnectIntentPanel.tsx` — rendered by the `cinna-confirm` step (and by `ConnectIntentModal` past first run)
- `src/renderer/src/components/settings/DevelopmentSettingsSection.tsx` — Settings → Development → Testing toggle ("Enable onboarding on restart")

### Renderer — constants
- `src/renderer/src/constants/onboarding.ts` — localStorage key constants (module-private) plus `consumeForceOnboarding()`, `isForceOnboardingArmed()`, `setForceOnboarding()`, `isOnboardingDismissed()`, `markOnboardingDismissed()`
- `src/renderer/src/constants/selfHostedHistory.ts` — self-hosted URL history shared with `RegisterForm`: `readSelfHostedHistory()`, `writeSelfHostedHistory()`, `prependSelfHostedHistory()`, `SELFHOSTED_HISTORY_KEY`, `SELFHOSTED_HISTORY_LIMIT`

### Renderer — hooks (consumed, not added)
- `src/renderer/src/hooks/useProviders.ts` — `useProviders()`, `useUpsertProvider()`, `useTestProviderKey()`
- `src/renderer/src/hooks/useChatModes.ts` — `useUpsertChatMode()`
- `src/renderer/src/hooks/useAuth.ts` — `useRegister()`, `useLogin()`, `useCinnaOAuthAbort()`
- `src/renderer/src/hooks/useConnectIntent.ts` — `useConnectIntent()`, called by `OnboardingGate` so the gate (not the modal) decides which surface confirms a link
- `src/renderer/src/hooks/useAiSources.ts` — `useBoundedAiSources()` (the gate and the dialog), `useEngineConnect()`, `useEngineConnectRunning()` (the connect step)
- `src/renderer/src/hooks/useWorkingRuntime.ts` — the redirect's "something runs" fact, shared with the no-connection notice
- `src/renderer/src/components/agents/local/useAgentPresence.ts` — the redirect's (and the name prefill's, and the empty pane's) "no agent of any kind" fact, with `settled` for a Cinna account
- `src/renderer/src/hooks/useLocalAgents.ts` — `useAgentsHomeQuestion()`, `useAgentsHomeSettling()`, read by the redirect before it opens the dialog
- `src/renderer/src/hooks/useAppSettings.ts` — `useSetAppSetting()`, the Default runtime write of the API-key and Ollama paths

### Main process (no new files)
The onboarding feature does not add any main-process files. It depends on the existing handlers:
- `src/main/ipc/provider.ipc.ts` — `provider:list`, `provider:test-key`, `provider:upsert`
- `src/main/ipc/chat.ipc.ts` — `chatmode:upsert`
- `src/main/ipc/auth.ipc.ts` — `auth:register`, `auth:login`, `auth:cinna-oauth-abort`
- `src/main/ipc/connect.ipc.ts` — `connect:get-pending`, `connect:consume`, `connect:check-clipboard`, `connect:deliver-pasted` (the deep-link feature's; see [connect_link_tech.md](connect_link_tech.md))
- `src/main/ipc/local_tools.ipc.ts` — `local-tools:ai-sources`, `local-tools:engine-connect`, `local-tools:engine-connect-running`, `local-tools:engine-login-cancel` (see [AI Sources](../../agents/local_agents/ai_sources_tech.md))
- `src/main/ipc/agent.ipc.ts` — `agent:remote-synced-once`, backed by `src/main/agents/remote-sync.ts:hasCompletedRemoteSync()`
- `src/main/ipc/localdev.ipc.ts` — `localdev:get-consent`, `localdev:consent` (the local-development feature's; see [local_dev_tech.md](../../agents/local_dev/local_dev_tech.md))

## Database Schema

No schema changes. The feature only writes to existing tables via existing services:
- `llm_providers` — via `provider:upsert`
- `chat_modes` — via `chatmode:upsert` (relies on the single-default invariant enforced in `src/main/db/chatModes.ts`)
- `users`, `cinna_tokens` — via `auth:register` for the Cinna Server path

## IPC Channels (consumed)

| Channel | Purpose in onboarding |
|---------|----------------------|
| `provider:list` | Gate detection — read **once**, to decide the first-run session; a later refetch (sign-in calls `resetQueries()`) never re-opens or closes the gate |
| `provider:test-key` | Validate the user's API key by calling `adapter.listModels()` before persisting |
| `provider:upsert` | Persist the new LLM provider with encrypted API key |
| `chatmode:upsert` | Create the default chat mode bound to the new provider (API key and Ollama paths) |
| `settings:set` (`localAgentsDefaultEngine` = `opencode`) | The API-key and Ollama paths, after the mode: OpenCode becomes the Default runtime |
| `local-tools:ai-sources` | The gate and the Connect dialog, once each, bounded to 500 ms: which cards are *Detected* and whether Ollama shows |
| `local-tools:engine-connect` / `-running` / `engine-login-cancel` | A runtime card's connect, the phase the step shows, and its Cancel while signing in |
| `agent:remote-synced-once` + `agents:remote-sync-complete` | The redirect and the name prefill, for a Cinna account: whether the first remote agent sync of the launch has finished (`completedFor` in `remote-sync.ts`, set on success **and** on a failed pass — nothing more is coming from it) |
| `auth:register` | Cinna Server path — `accountType: 'cinna'`, triggers OAuth flow |
| `auth:cinna-oauth-abort` | Cancel button in the `cinna-waiting` step, and in `ConnectIntentPanel`'s waiting view |
| `auth:login` | `cinna-confirm`'s **Switch to it**, when a profile for the link's origin already exists |
| `connect:get-pending` / `connect:consume` / `connect:intent` | The buffered deep link that opens the screen on `cinna-confirm` |
| `connect:check-clipboard` | The gate, once, on a genuine first run (not forced). Linux only in practice: main has no clipboard source elsewhere, so it answers null |
| `connect:deliver-pasted` | The Server URL field's `onPaste`, and a paste anywhere on Welcome, for text starting `cinna://` |
| `localdev:get-consent` / `localdev:consent` | The confirm step's **Enable local development** checkbox: seeded from a stored answer, recorded once the account exists (not awaited — a yes installs in the background) |
| `local-agent:home-state` | The confirm step's (?) reads the Agents Home purely to name the folder in the local-development copy. **This channel creates nothing** and is the one local-agent channel with no activation gate, both for the same reason: it is called from a first-run screen, and it used to be `local-agent:roots-list`, which runs `ensureHome` — so naming the folder created it and raised the macOS Documents-folder prompt in the middle of signing in ([The Agents Folder Question](../../agents/local_agents/home_access.md)) |

Onboarding introduces no IPC channels of its own; the last three rows belong to the deep-link, local-development and local-agents features.

## Services & Key Methods

The renderer-only feature delegates all server-side work through existing services:
- `src/main/services/providerService.ts` — `testKey()`, `upsert()`
- `src/main/services/authService.ts` — `registerCinna()`
- `src/main/db/chatModes.ts` — `upsert()` (via `chatmode:upsert` handler)

## Renderer Components

- `src/renderer/src/components/auth/OnboardingScreen.tsx` — state machine over the `Step` union (`welcome | provider-type | provider-key | cinna-server | cinna-waiting | cinna-confirm | source-connect`); owns `selectedProvider`, `apiKey`, `selectedModelId`, `cinnaServerUrl`, `selfHostedHistory`; renders all step contents inline via `renderStep()`. The initial step is `connectIntent ? 'cinna-confirm' : 'welcome'`, and a `lastIntentAt` ref re-enters `cinna-confirm` only for an intent with a **new** `receivedAt` — so the intent the step just consumed cannot bounce a user who declined straight back into it
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — the `cinna-confirm` step's `onDone(outcome)`: `declined` → `welcome`, `connected` / `switched` → `onComplete()`, since the panel's checkbox has already recorded the local-development answer. `onConnectIntentDone?.()` fires first, in every case
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — `connectSelfHosted()` ends on `onComplete()`: local development is not asked on this path at all
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — `handleSaveAndFinish()` orchestrates the API-key save: blocking `upsertProvider`, then non-blocking `upsertChatMode`, then `runOnCredential()` (sets `localAgentsDefaultEngine` to `opencode`; a failure is a `console.warn`), then `onComplete('connected')`
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — `connectEngine(engine)` sets `source-connect`, awaits `useEngineConnect().mutateAsync`, and maps `enabled` → `onComplete('connected')`, `cancelled` → `backToWelcome()`, `failed` (or a rejection, through `unwrapIpcError`) → `sourceError` on the same step. The phase shown is main's, from `useEngineConnectRunning`, `installing` until it answers; `ENGINE_PHASE_HINT` is the line under it. `connectOllama()` creates the provider (`type: 'ollama'`, the detected host), then the Default mode on the detected model, then `runOnCredential()`; `retrySource()` repeats whichever card was pressed. `pending` (connect step without an error, `cinna-waiting`, a provider or mode save) is reported through `onPendingChange` so the dialog can refuse to close
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — the `source-connect` step's download bar: a `progressbar` named `<name> download` in an always-present `h-1` slot, shown only in the `installing` phase for a runtime card. The step subscribes itself to `window.api.engine.onClaudeState` / `onCodexState` / `onAntigravityState` while it shows, because `useEngineWatch` is mounted in the shell, which first run does not mount; percent is `received` over `total ?? assetBytes` from a `resolving` state, and `null` (a pulse) before the first byte or with no size
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — `SourceCard` renders a card with its *Detected* slot (the same width on every card so labels do not shift names). `cardAction()` wraps each card's click with the return guard (`clickHeld`, released by a real pointer move or `WELCOME_RETURN_CLICK_GUARD_MS`; `detail` 0 — a key — is never held). The sources are copied into state at mount, so the list is fixed
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — `connectSelfHosted()` mirrors `RegisterForm.tsx:connectSelfHosted()`; on success it calls `prependSelfHostedHistory()` and persists via `writeSelfHostedHistory()`
- `src/renderer/src/components/auth/OnboardingGate.tsx` — `OnboardingGate` uses `useProviders()` + `useState` initializers seeded from `consumeForceOnboarding()` and `isOnboardingDismissed()`, plus `useConnectIntent()` for the `connectIntent` / `onConnectIntentDone` props. The first-run answer is latched in a `useRef<boolean | null>` **assigned during render**, not in an effect — an effect runs a frame late and that frame is a flash of the wrong screen — and the blank div is shown only while it is still `null`. `onComplete(outcome)` stores the outcome in state (`finished` is `outcome !== null`; a state, not the ref: ending first run has to re-render) after `markOnboardingDismissed()`, instead of writing back to `dismissed`/`forced`, so a `resetQueries()` on sign-in cannot unmount the screen mid-flow. The clipboard check is an effect gated on `session.current === true && !forced`, guarded by its own ref so StrictMode's double run neither asks twice nor leaves the placeholder up for good; a 300 ms timer and the IPC answer race, and `clipboardSettled` lets the screen paint on whichever comes first
- `src/renderer/src/components/auth/OnboardingScreen.tsx` — the `Step` union carries the matching invariant: **every terminal step must call `onComplete`**. It is the contract the session change created, and the one thing a future step-adder has to know — nothing above the screen will end first run for them
- `src/renderer/src/components/auth/OnboardingGate.tsx` — `useBoundedAiSources(session.current === true)` starts as soon as first run is decided, forced or not, and the placeholder is held until both it and the clipboard check have settled. When `finished`, the gate returns the children plus `FirstAgentRedirect` only for `connected`
- `src/renderer/src/components/auth/FirstAgentRedirect.tsx` — phases `deciding` → `opening` → `done` (a ref guards StrictMode's double effect). While live it holds a timer (`waitMs` read once, by user type) and capture-phase `pointerdown` / `mousedown` / `keydown` listeners, any of which drops it. `factsIn` needs `useWorkingRuntime().known` and not `refreshing`, and `useAgentPresence().settled` and not `refreshing`; `presence.failed` drops it. `deciding` with `working && presence.none` runs `showAgentsTab()` (the state `SidebarTabs` gives the tab: no run, no task, tab `agents`, no local agent, view `local-agent`); `opening` ends without a dialog when the agents home needs a question (`useAgentsHomeQuestion()` not `ready`), waits while `useAgentsHomeSettling()`, then `useUIStore.openFirstAgentWelcome()` (`addAgentDialog: 'name'` plus `addAgentWelcome: true`, which `setAddAgentDialog(null)` clears; `NewLocalAgentModal` reads it once, with the prefill, and draws `FIRST_AGENT_WELCOME_TITLE` / `FIRST_AGENT_WELCOME_TEXT`)
- `src/renderer/src/components/agents/local/NewLocalAgentModal.tsx` — `FIRST_AGENT_NAME` (`My Personal Assistant`) is the initial name only when opened at the name step, `useAgentPresence()` is `settled` and `none`, and no skill-link title is queued; read once at mount, and selected on focus only while the field still holds it ([Agents Tab](../../agents/local_agents/agents_tab.md))
- `src/renderer/src/App.tsx` — `<ConnectIntentModal />` and `<LocalDevConsentModal />` are mounted **inside** `OnboardingGate`, i.e. among the children it renders only once first run is over. During first run the link is confirmed by the screen's own step, and two surfaces confirming it at once would be two answers racing to be recorded; the consent modal is there because the sidebar button that alone opens it lives in the shell
- `src/renderer/src/components/settings/DevelopmentSettingsSection.tsx` — the "Testing" section: one `SettingsToggleRow` (`id="dev-force-onboarding"`, a `role="switch"` the label names), with the description behind its (?) and a `title` saying whether onboarding will show on the next restart

## State & Persistence

| Storage | Key | Purpose | Accessed via |
|---------|-----|---------|--------------|
| `localStorage` | `cinna-onboarding-completed` | Dismissed flag (install-global) | `isOnboardingDismissed()` / `markOnboardingDismissed()` |
| `localStorage` | `cinna-onboarding-force-next-launch` | Force flag for re-triggering on next launch | `setForceOnboarding()` / `consumeForceOnboarding()` / `isForceOnboardingArmed()` |
| `localStorage` | `cinna-selfhosted-history` | Recent self-hosted Cinna server URLs (shared) | `readSelfHostedHistory()` / `writeSelfHostedHistory()` / `prependSelfHostedHistory()` |
| Module memo | `_forceConsumed` in `constants/onboarding.ts` | StrictMode-safe consume of the force flag | internal to `consumeForceOnboarding()` |

## Configuration

- `PROVIDER_OPTIONS` (`OnboardingScreen.tsx`) carries no colour any more; the Default mode is created with `THEME_COLOR_PRESET_ID` (`'theme'`, `src/shared/chatModeRuntime.ts`).
- Help link URLs (`pricingUrl`, `apiKeyUrl`) per provider option. Optional fields — leave undefined to hide.

## Security

- API key never persisted in renderer state beyond the input flow; passed to `provider:upsert` once and the local React state is dropped on unmount.
- `provider:upsert` encrypts the key via `src/main/security/keystore.ts` (`encryptApiKey()`) before persisting to SQLite.
- Cinna OAuth tokens follow the existing `safeStorage` path — see [Cinna Accounts](../cinna_accounts/cinna_accounts.md).
- External help links open via `target="_blank"` and Electron's `setWindowOpenHandler` (`src/main/index.ts`) routes them to `shell.openExternal()` so they open in the system browser, not the Electron window.
- localStorage flags hold no credentials — only booleans and URL strings.
