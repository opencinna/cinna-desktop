/**
 * Schema for the installation-global app settings store. Lives in `shared`
 * so the renderer (via preload) and the main process repo see the same
 * source of truth. Add a key here, then mirror it in the main-side
 * `appSettingsRepo` defaults.
 */
import type { AiSpendingLevel } from './aiSpendingLevel'
import type { ClaudeAuthMode } from './claudeAuthMode'
import type { CapabilityState } from './capabilities'
import type { VoiceCloudService, VoiceCloudTranscription } from './speech'

export interface AppSettingsSchema {
  /** Concurrent autonomous tasks and agent calls on this device. */
  taskRunnerConcurrency: number
  /**
   * When true, the chat-title autogeneration feature runs in the background
   * after the first user message in a chat.
   */
  autoChatTitles: boolean
  /** Applied only when a chat becomes multi-agent; existing routers are unchanged. */
  /** Independent one-shot AI Functions binding; empty uses Default runtime. */
  aiFunctionsCredentialId: string
  aiFunctionsModelId: string
  defaultMultiAgentRouting: 'human' | 'coordinator'
  /**
   * How much context a chat may use before Cinna nudges the user (the badge's
   * health line and a one-time toast). See `shared/aiSpendingLevel.ts`.
   */
  aiSpendingLevel: AiSpendingLevel
  /**
   * When true, the macOS menu-bar (status-bar) tray icon is created alongside
   * the main window. Toggling at runtime creates or destroys the tray live.
   */
  enableTrayIcon: boolean
  /**
   * Experimental external controller API (off by default; Development →
   * Testing). On: main grants known controller serial ports to the main window
   * and runs the loopback WebSocket; the renderer probes and drives links.
   * Toggling at runtime starts or stops both live.
   */
  experimentalControllerApi: boolean
  /**
   * When true (the default), the OS shows a notification when a chat the user
   * started, or a task they started, stops while no Cinna window is focused.
   * Read by main at the moment a turn settles; no restart, no main-side sync.
   */
  desktopNotifications: boolean
  /**
   * When true, the new-chat screen shows a rotating one-line hint bar teaching
   * composer shortcuts. Purely a renderer feature — no main-side reaction.
   * Per-hint retirement counters live in localStorage, not here.
   */
  showHints: boolean
  /**
   * When true (the default), a new chat with a blank local kit agent
   * (`LocalAgentDto.unbuilt`) starts guided: the agent interviews the person
   * and proposes a build brief instead of attempting the task. Read by main
   * when the chat is bound (`chatService.update`) and by the new-chat screen's
   * invitation; a chat keeps the flag it was created with.
   */
  guidedFirstBuild: boolean
  /** Show source/root section labels in the Agents sidebar. */
  showAgentSidebarSections: boolean
  /**
   * When true (the default), chats owned by the default (signed-out) profile —
   * chats made while signed out, and new chats with local agents or chat modes
   * — are listed and usable in every profile, and a new chat's owner follows
   * its first runtime binding. When false, every chat stays in the profile it
   * was started in. Local agents are visible in every profile either way.
   * Main resolves it in `auth/chatScope.ts`.
   */
  showLocalDataInAllProfiles: boolean
  /**
   * When true, an account-provisioned (Cinna) default chat mode takes precedence
   * over the local default-profile default. Off by default — the local default
   * wins, and the account default only applies when no local default is set.
   * See `shared/chatModeDefaults.ts` for the resolution.
   */
  prioritizeAccountDefaults: boolean
  /**
   * Absolute path of the agents home — the workshop folder local agents are
   * scaffolded into. Empty means "the built-in default", `~/CinnaAgents`,
   * which is what a fresh install uses (an install that used the older
   * `~/Documents/CinnaAgents` default has it written here by a migration); `agentsHomeService` resolves and
   * validates the value on every read, so a path that is not a plausible agents
   * home falls back to the default rather than being written to.
   */
  localAgentsHome: string
  /**
   * Absolute path of an `opencode` binary to run folder agents with. Empty
   * means "resolve one" — a user-installed `opencode` on the login-shell PATH
   * first, else the pinned version this app downloads and verifies. An explicit
   * path always wins, and is never version-checked: the point of setting it is
   * to run the one you named.
   *
   * Unlike `localAgentsHome` this is a *file*, not a directory the app writes
   * into, so `appSettingsService` only checks that it is absolute — whether it
   * is a runnable engine is answered by `binaryResolver`, which has to ask the
   * file itself and reports the answer as engine state rather than as a
   * rejected setting.
   */
  localAgentsEnginePath: string
  /**
   * Absolute path to a `codex` executable, or empty. Empty is the normal case:
   * every Cinna-spawned Codex session runs on the pinned CLI this app downloads
   * and verifies. A path here overrides that and is **not** version-checked, so
   * Settings labels it unverified — it is the escape hatch for a platform with
   * no pinned build, and for trying a candidate version before it becomes the
   * pin. The user's PATH copy is never used for a spawned session either way.
   *
   * Absolute-only, like the engine path, and for the same reason: whether it
   * runs is answered by the resolver and reported as state.
   */
  localAgentsCodexPath: string
  /**
   * Absolute path to a `claude` executable, or empty. The same rule as
   * {@link localAgentsCodexPath}: empty means every Cinna-spawned Claude
   * session runs on the pinned Claude Code this app verifies (its own download,
   * or the user's install when that reports exactly the pinned version); a path
   * here overrides that, is not version-checked, and is labelled unverified.
   */
  localAgentsClaudePath: string
  /**
   * Absolute path to an Antigravity `agy_acp_server.par`, or empty. The same
   * rule as {@link localAgentsCodexPath}: empty means every Cinna-spawned
   * Antigravity session runs on the pinned server this app downloads and
   * verifies; a path here overrides that and is labelled unverified. The
   * server's version is never probed, so a configured one reports no version.
   */
  localAgentsAntigravityPath: string
  /**
   * The developer tool a local agent folder opens in by default — a
   * {@link LocalToolId} of a `cli-assistant` or `editor`, or empty for "ask".
   * The agent page's Open-in button launches it in one click, and picking a
   * tool from that button's menu (or from the new-agent flow) rewrites it:
   * most people build every agent with the same assistant, so the last
   * choice is the right default and nobody should have to go to Settings to
   * say so. Settings → Local Agents can still set or clear it explicitly.
   *
   * Validated against the known ids, not against what is installed: a tool
   * can be uninstalled after being chosen, and the renderer resolves the id
   * against the detected list on every read, falling back to "ask".
   */
  localAgentsDefaultTool: string
  /**
   * Which credential folder agents run on by default — an LLM provider id, or
   * empty to follow the default chat mode.
   *
   * Machine-local, and deliberately separate from the default chat mode. The
   * chat mode is a *chat* preference and is synced with the profile; which
   * credential this machine's engine burns tokens on is a property of the
   * machine, and a user on a shared or metered key needs to be able to say so
   * without changing what their chats do.
   *
   * Empty is the default and means "follow the default chat mode", which is
   * the behaviour that existed before this setting. Validated only as a
   * non-empty string here: the provider it names can be deleted afterwards,
   * and `runtimeService.resolveDefault` falls back to the chat mode when the
   * id no longer resolves rather than leaving agents with no runtime.
   */
  localAgentsDefaultCredentialId: string
  /**
   * This machine's **Default Runtime** — what a folder agent that names no
   * engine of its own runs on. `'claude'`, `'codex'`, `'opencode'`, or empty for
   * *Automatic*.
   *
   * Empty is the default and is a real answer, not an unset one: it means "the
   * first runtime found on this machine", which resolves to the user's own
   * Claude Code when they have one and to the AI credentials path when they do
   * not. That is the whole point of the setting — a fresh install with no API
   * key configured can still run local agents, on the CLI the user already had.
   *
   * Machine-local for the same reason `localAgentsDefaultCredentialId` is:
   * which runtime exists here is a property of *this* computer, and syncing it
   * to a profile would pin agents to a `claude` a second machine does not have.
   *
   * Validated only as a string here; `resolveDefaultEngine` reads an
   * unrecognised value as Automatic, so a value written by a newer build cannot
   * strand this one's agents.
   */
  localAgentsDefaultEngine: string
  /**
   * How every Claude-engine session on this machine authenticates —
   * `'subscription'` (the user's own `claude` login, the default) or
   * `'api_key'` (an Anthropic AI credential this app holds, decrypted in main
   * and handed to the child as `ANTHROPIC_API_KEY`). Agents, chats, synthetic
   * runtimes and AI functions alike; never written into an agent folder.
   * Machine-local like {@link localAgentsDefaultCredentialId}. See
   * `shared/claudeAuthMode.ts`.
   */
  claudeAuthMode: ClaudeAuthMode
  /**
   * The Anthropic credential API mode spends, or empty for automatic: the
   * Default AI credential when it is Anthropic, else the first usable one. A
   * named credential that no longer qualifies fails the turn rather than
   * falling back to another key or to the subscription.
   */
  claudeApiCredentialId: string
  /** Building-only runtime override; empty inherits the local-agent default. */
  localDevelopmentEngine: string
  /** Optional OpenCode credential for building; empty inherits the default credential. */
  localDevelopmentCredentialId: string
  /** Building work complexity; complex means Opus / high effort by default. */
  localDevelopmentComplexity: string
  /**
   * When true, the agent page's "Runs with" panel offers the raw model list
   * instead of the Simple / Medium / Complex tier.
   *
   * A remembered preference, not a mode: it decides the view only for an agent
   * whose manifest expresses neither choice. An agent that names a model is
   * always shown the model picker and one that names a tier is always shown the
   * tier, because a panel that hid what the file says would misreport what the
   * agent runs on — the one thing this panel exists to get right.
   */
  localAgentsModelAdvanced: boolean
  /**
   * Agents-home paths the user has been told about, as a JSON object of
   * `{ "<path>": true }`.
   *
   * macOS only in effect. Creating `~/Documents/CinnaAgents` raises the
   * system's Documents-folder prompt, and a prompt nobody expected is a prompt
   * people refuse; the app explains the folder first and records the answer
   * here so it explains it once. Keyed by path because the explanation is about
   * a *place* — pointing the home at a different guarded folder later is a new
   * thing to say, and pointing it somewhere unguarded needs nothing said at all.
   *
   * Only `true` is ever written. A refusal is not recorded: macOS remembers it,
   * a retry after the user flips the switch in System Settings costs one failed
   * `mkdir`, and a remembered "denied" would keep reporting a problem the user
   * had already fixed.
   */
  localAgentsHomeAcknowledged: string
  /**
   * Which Cinna hosts the user has agreed to set up local development for, as
   * a JSON object of `{ "<host>": true | false }`.
   *
   * A string rather than a nested object because this store is one flat KV
   * table validated by `typeof`, and because consent is genuinely per host: one
   * desktop can hold accounts on several instances, and agreeing to install a
   * toolchain and create a folder for one says nothing about another. `false`
   * is a real answer — the user declined — and is what keeps the prompt from
   * reappearing on every launch; Settings can flip it back.
   *
   * Absent host = never asked.
   */
  localDevConsent: string
  /**
   * JSON `{ "<userId>": true }`, or `''`: the profiles whose default chat mode
   * has taken the Theme Default colour once, on first having a server brand.
   * Remembered so that unpublishing and republishing a brand does not run it
   * again over a colour the user picked since. Absent profile = not yet.
   */
  brandedDefaultModeProfiles: string
  /**
   * Branding in Settings → Features → Interface. True (the default, Account
   * Branded): a profile on a Cinna server that publishes a brand theme shows
   * it. False (Cinna Original): every window, password lock included, shows
   * stock Cinna whatever the server publishes. Installation-wide. Main's
   * `brandThemeService` is the only reader; the theme is still fetched and
   * cached while this is off, so turning it back on applies at once.
   */
  serverBranding: boolean
  /**
   * Whether Notes (the sidebar tab, the composer's `?` picker, Save to note)
   * is on. `'unset'` until decided: main decides it once from whether any
   * profile has a note, and every reader treats `'unset'` as off. See
   * `shared/capabilities.ts`.
   */
  notesCapability: CapabilityState
  /**
   * Whether Dashboards is on — the sidebar tab, Add to dashboard, and in main
   * the launch warm-up, interval timers and schedule-fed refreshes. Same
   * tri-state as {@link notesCapability}.
   */
  dashboardsCapability: CapabilityState
  /**
   * Voice input's cloud transcription (Settings › Features › Voice and
   * Audio › Cloud transcription): `'off'` (the default; on-device only), `'fallback'` (Gemini
   * Live when the on-device engine is unsupported) or `'always'`. Audio then
   * goes to Google under the user's own Gemini provider key. Read by main's
   * `speechService` when a dictation opens; a session never switches engine.
   */
  voiceCloudTranscription: VoiceCloudTranscription
  /**
   * The Gemini provider cloud transcription bills, or empty for the first
   * usable one. A value naming no usable provider also falls to the first.
   */
  voiceCloudProviderId: string
  /**
   * Where cloud transcription sends audio: `'core'` or `'gemini'`, that one
   * only, never swapped silently. `''` (the default) is not chosen yet: a
   * session then runs on the relay while it is available, never on Gemini.
   */
  voiceCloudService: VoiceCloudService
}

export type AppSettingKey = keyof AppSettingsSchema

export const CHAT_TITLE_UPDATED_CHANNEL = 'chats:title-updated'

/**
 * Main saved an app setting with a different value — through `settings:set`
 * or by main itself. Sent to the main window, which re-reads the whole store, so
 * a write it did not make itself (an E2E fixture, a capability main decided)
 * reaches its cache.
 */
export const APP_SETTINGS_CHANGED_CHANNEL = 'settings:changed'

export interface AppSettingsChangedPayload {
  key: AppSettingKey
}

export interface ChatTitleUpdatedPayload {
  chatId: string
  title: string
}
