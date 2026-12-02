# AI Sources — Technical Reference

Business rules: [ai_sources.md](ai_sources.md).

## File Locations

- **Shared**
  - `src/shared/aiSources.ts` — `AiSourceDetection`, `NO_AI_SOURCES`, `EngineConnectPhase` / `EngineConnectRunning` / `EngineConnectResult`, `ENGINE_CONNECT_PHASE_LABEL`, `AI_SOURCE_ENGINES` (fixed card order), `AI_SOURCE_ENGINE_CARD` (name and sub-line)
  - `src/shared/desktopApps.ts` — `DesktopAppId`, `DetectedDesktopApp`, `hasWorkingRuntime()` with its `RuntimeSetup` / `CliRuntimeSetup` inputs, `settledByCredential()`. Nothing else is left of the old offer: no phase or result types, no dismissal filter, no banner text
- **Main**
  - `src/main/services/localAgents/aiSourceDetectionService.ts` — `createAiSourceDetection(deps)`, `isLoopbackHost()`, the production `aiSourceDetectionService` (`prime()`, `detect()`)
  - `src/main/services/localAgents/desktopAppsService.ts` — `DESKTOP_APP_SPECS`, `desktopAppRoots()`, `detectDesktopApps()`, `desktopAppsService.list()` (memoized), `resetForTests()`; one of detection's inputs
  - `src/main/services/localAgents/engineConnectService.ts` — `adoptEngine()`, `createEngineConnect(deps)`, the production `engineConnectService`
  - `src/main/hub/core.ts` — primes detection on profile ready
  - `src/main/ipc/local_tools.ipc.ts` — the three handlers below
- **Preload** — `src/preload/index.ts`: `window.api.localTools.aiSources()`, `engineConnect(engine)`, `engineConnectRunning()`
- **Renderer**
  - `src/renderer/src/hooks/useAiSources.ts` — `useBoundedAiSources`, `useEngineConnect`, `useEngineConnectRunning`, `AI_SOURCES_WAIT_MS`
  - `src/renderer/src/hooks/useWorkingRuntime.ts` — the one "does something run" question
  - `src/renderer/src/components/chat/NoAiConnectionNotice.tsx` — the notice
  - `src/renderer/src/components/chat/ConnectAiModal.tsx` — the dialog around `OnboardingSteps` (variant `connect`)
  - `src/renderer/src/components/auth/OnboardingScreen.tsx` — the cards and the connect step, including the Installing phase's download bar (own subscription to the engine binary-state pushes; see Onboarding) ([Onboarding](../../auth/onboarding/onboarding_tech.md))
  - `src/renderer/src/components/layout/ChatWorkspace.tsx` — mounts the notice on the new-chat screen when not `embedded`
- **Tests** — `src/shared/desktopApps.test.ts`, `aiSourceDetectionService.test.ts`, `desktopAppsService.test.ts`, `engineConnectService.test.ts`, `useAiSources.test.tsx`, `useWorkingRuntime.test.tsx`, `NoAiConnectionNotice.test.tsx`, `ConnectAiModal.test.tsx`, `OnboardingScreen.cards.test.tsx`, `OnboardingScreen.runtime.test.tsx`. E2E: `e2e/specs/connect-ai-sources.spec.ts` (cards, Detected, connect step, notice, dialog, 800×600 fit) and `e2e/specs/first-agent-redirect.spec.ts`; bare Mac: `e2e/bare-mac/specs/connect-ai-sources.spec.ts`

## Database Schema

None of its own. Adopt writes `app_settings.localAgentsDefaultEngine` and may update a `chat_modes` row (the engine's runtime mode: its `isDefault` and, when it still wears the engine's own preset, `colorPreset`). Nothing is stored for the notice: it has no dismissal.

## IPC Channels

All three call `userActivation.requireActivated()`.

- `local-tools:ai-sources` → `AiSourceDetection` — `aiSourceDetectionService.detect()`; never rejects
- `local-tools:engine-connect` `(engine: unknown)` → `EngineConnectResult` — only the id crosses, checked by `isEngineLoginId()` in the service; an unknown id is `{ outcome: 'failed', reason: 'Unknown runtime.' }`
- `local-tools:engine-connect-running` → `EngineConnectRunning | null` — the engine and phase of the connect in flight
- Cancel reuses `local-tools:engine-login-cancel` with the engine; there is no connect-level cancel

## Services & Key Methods

- `aiSourceDetectionService.ts:createAiSourceDetection(deps)` — `engines()` reads desktop apps, tool list and the three binaries' `peek()` in parallel, each through `quiet()` (a failure logs and reads as nothing). `detected(engine)` is app match, or binary `ready`, or the PATH tool `available` (`PATH_TOOL`: `claude`, `codex`, none for Antigravity). `ollama()` tries `ollamaHosts()` filtered by `isLoopbackHost()` (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) and stops at the first that is running; detected needs `running`, at least one model and not `alreadyConfigured`; `host` and the first model's id are what the Ollama card saves. `prime()` starts only `engines()`
- Production deps: `desktopAppsService.list()`, `toolDetectionService.list()`, the three binary services' `peek()`, `ollamaService.detect(host)`, hosts from `OLLAMA_HOST` (normalised) then `OLLAMA_DEFAULT_HOST`
- `desktopAppsService.ts:desktopAppRoots()` — `CINNA_DESKTOP_APP_ROOTS` (path-delimited) when set and non-blank, replacing both the roots and the platform check; otherwise `null` off `darwin`, else `/Applications` and `~/Applications`
- `desktopAppsService.ts:detectDesktopApps()` — for each spec in display order, the first candidate `<root>/<bundle>` that is a directory whose `Contents/Info.plist` contains one of the spec's bundle ids as bytes. Claude Desktop is `Claude.app` (engine `claude`); ChatGPT is `ChatGPT.app` or `Codex.app` (engine `codex`, `com.openai.codex`). `desktopAppsService.list()` memoizes the promise for the process's life
- `engineConnectService.ts:createEngineConnect(deps)` — one `ConnectEntry` at a time: same engine joins `entry.done`, another is refused. `run()` sets the phase `installing` → `checking` → `signing-in` (only if the probe did not answer `logged_in`; a probe that throws is logged and treated as not logged in) → adopt. After `refreshAuth`, a `logged_in` state with `deps.verifyLogin` is checked: `verifyEngineLogin(userId, engine)` (`drivers/index.ts`) → `acp/loginVerify.ts:runLoginVerify`; verdict `rejected` makes the state `logged_out` (→ signing-in), `verified` and `inconclusive` (also a throw) change nothing. Every step's failure becomes `{ outcome: 'failed', reason }`; a login's non-success reason is `loginFailureLead()`, falling back to *"Sign-in didn't finish."*
- Production deps: `ensureBinary` → the engine's binary service `.ensure()`, rethrowing a `ManagedAssetError`'s message or `CLAUDE_NOT_INSTALLED` / `CODEX_NOT_INSTALLED` / `ANTIGRAVITY_NOT_INSTALLED`; `refreshAuth` → the engine's auth probe `invalidate({ keepRejected: true })` (Claude and Codex) then `refresh()`; `verifyLogin` → `verifyEngineLogin`; `login` → `engineLogins[engine].start()`
- `acp/loginVerify.ts` — `runLoginVerify` (`session/new` 60 s; Claude/Codex then pick `verifyModelChoice` (haiku / mini or nano) and `verifyEffortChoice` (lowest) and send `VERIFY_PROMPT` for 45 s, permission asks cancelled), `mayVerifyLogin` (Claude `authMethod: claude.ai`, Codex `method: chatgpt`, Antigravity always). `rejected` only on `isAcpAuthRefusal` or the launcher's own not-logged-in sentence; the reason is a fixed class, never stderr or agent text. `verifyEngineLogin` owns the probe profile and folder (the model-catalogue probe's), a 45 s overall budget on the shared shutdown abort set, no verify in Claude API-token mode, and calls `markRejected()` on the Claude/Codex probe for `rejected`
- `acp/acpAuthRefusal.ts:isAcpAuthRefusal` — the one test (code `-32000`, message `Authentication required`, or `data.reason` `logged_out` / `onboarding_failed`), shared by the Antigravity, Claude and Codex launcher `authError`s and the verify
- `ClaudeAuthProbe` / `CodexAuthProbe` — `markRejected()` (reads `logged_out` from `status()` and `lastKnown()`, survives `refresh` and the TTL), `clearRejected()` (the `engineLogins[*].refresh`, i.e. an in-app login), `invalidate()` clears it unless `{ keepRejected: true }` (connect, runtime setup's Log in). A refused turn calls the launcher's `authLost`; the driver's `loginLost` dep then runs `agentReadinessService.refresh`, whose `agent:readiness-changed` push makes `useAgents` invalidate that engine's auth query. Optional `fallbackPath` dep: `binaryResolver.newestManagedBinary` over `runtimes/<tool>-<version>/`, asked only when the running binary is null
- `engineConnectService.ts:adoptEngine(engine)` — `appSettingsService.set('localAgentsDefaultEngine', engine)`, then `localAgentService.runtimeDefaultsChanged(userId)` (a failure is logged; the setting stands, as with `settings:set`; `driver_config.launcher` caches the engine per agent row, so a writer that skipped it would leave agents describing the old one). Then `chatModeService.resolveEffectiveDefault()`: return when there is none, it has no engine, or it is already this engine; return when it is `managed` and `prioritizeAccountDefaults` is on. Otherwise `ensureRuntimeModes` and the runtime mode whose `builtinEngine` is this engine — passed back **whole** to `chatModeService.upsert` with `isDefault: true`, because `update` resets any field it is not given. With no such row it logs and returns

## Renderer Components

- `desktopApps.ts:hasWorkingRuntime({ defaultEngine, hasActiveCredential, cli })` — `true` when `settledByCredential()` (a credential is active and the engine is not a login engine), or any of the three `cli` entries has `auth === 'logged_in'`, or `auth === 'unknown' && installed`
- `useAiSources.ts:useBoundedAiSources(enabled)` — asks `localTools.aiSources()` once (a ref guards StrictMode's double effect, so a cleanup cannot cancel the timer), `settled` on the answer or after `AI_SOURCES_WAIT_MS` (500) with `NO_AI_SOURCES`, whichever is first; from a later answer only `engines` is merged in (the labels), `ollama` stays as it settled. `OnboardingSteps` keeps `aiSources.ollama` from mount and reads `aiSources.engines` from the prop
- `useAiSources.ts:useEngineConnect()` — `mutationKey` `['engine-connect']`; invalidates the running query right after queuing the call so main answers with it in flight. `onSuccess` (only on `enabled`) invalidates the Default runtime, `chat-modes`, agent credential bindings, `app-settings`, local agents, `agents` and `local-development-context`; `onSettled` invalidates the three auth probes, the three binary states, the engine-login running state and the connect running state
- `useAiSources.ts:useEngineConnectRunning(pending)` — polls every `ENGINE_CONNECT_RUNNING_POLL_MS` (1 s) while the mutation is pending or main reports a connect
- `useWorkingRuntime.ts:useWorkingRuntime()` → `{ known, working, refreshing }`. `needsCli` is the Default runtime and providers answered and not settled by a credential; only then are the three login probes and binary states enabled. `installed` is binary `ready` or, for Claude and ChatGPT, the PATH tool `available` (a PATH copy at another version is not the binary the probe asks); Antigravity has no PATH form. Once `known && working`, the auth hooks are called with `poll: false` so signed-out probes stop their interval (they still re-read on focus); they resume when the answer stops being working. `refreshing` is any asked fact being re-fetched
- `NoAiConnectionNotice.tsx` — visible when `known && !working && !heldAfterConnect`. A `region` named *AI connection*, an info icon, `NO_AI_CONNECTION_TEXT`, a **Connect** button. The dialog's open state sits outside the visibility rule so a connect that makes the machine count as working before it finishes does not unmount the dialog showing it. `heldAfterConnect` is set when the dialog reports a connected path and released once every fact is known again and none is being re-read
- `ConnectAiModal.tsx` — a portal dialog labelled *Connect Cinna to AI*, bounded by the window (`max-h-[84vh]`), dismissable by Close, Escape and a press outside through `useDialogChrome` except while `pending`; renders nothing until its own `useBoundedAiSources(true)` settles. `OnboardingSteps` reports `pending` (connect, key save or Cinna sign-in in flight) and the outcome; `connected` is reported through `onConnected` before `onClose`
- `useLocalTools.ts` — `useClaudeAuth`, `useCodexAuth`, `useAntigravityAuth` take `{ enabled, poll }`; `poll: false` keeps one observer off the interval, and another observer that polls still polls

## Configuration

- `CINNA_DESKTOP_APP_ROOTS` — test override of the scanned folders (and of the macOS check). Plants `<dir>/Claude.app/Contents/Info.plist` / `<dir>/ChatGPT.app/…`; an empty directory is the only honest "no apps"
- `OLLAMA_HOST` — read for the Ollama probe, loopback hosts only
- Settings read: `prioritizeAccountDefaults` (by adopt); written: `localAgentsDefaultEngine`. Honoured indirectly through the binary services: `localAgentsClaudePath` / `localAgentsCodexPath` and the Antigravity path, and the download switch the E2E fixture turns off

## Security

- The renderer never learns bundle paths and can send only an engine id, validated in main against literals
- Detection opens one file per candidate bundle and nothing under `~/Library` or the Keychain, and probes only loopback sockets, so it raises no TCC prompt
- No credential is read or copied: the connect asks the CLI whether it is logged in, and signing in is the vendor's own login in the user's browser
