/**
 * The Claude Code interface contract — every external interface of the Claude
 * Code CLI and its ACP adapter that Cinna relies on, one named entry each.
 *
 * `codex.contract.ts`'s counterpart, on its types and its rules: an entry says
 * what the tool must do (`expectation`), which Cinna code breaks when it stops
 * (`owners`), and what the user loses (`feature`). Each has exactly one narrow
 * test in `claude.contract.test.ts`, run against the **real pinned binary** and
 * the real adapter with a loopback fake Anthropic endpoint
 * (`npm run test:contract`). An entry that cannot be exercised that way carries
 * `live` and the reason; its test is skipped, not faked.
 *
 * Data only: the ratchet and the doc generator read it under a type-stripping
 * Node. A type-only import and nothing else.
 */
import type { ContractArea, ContractEntry } from './codex.contract'

/** Area order for the generated doc. No `restricted chat policy`-only tooling: Claude's policy is one option. */
export const CLAUDE_CONTRACT_AREAS: readonly ContractArea[] = [
  'launch & env', 'auth', 'session lifecycle', 'tools & MCP', 'permissions & questions',
  'cancellation', 'restricted chat policy', 'provider traffic', 'limits'
]

const LAUNCHERS = 'src/main/agents/drivers/acp/acpLaunchers.ts'
const DRIVER = 'src/main/agents/drivers/acp/acpDriver.ts'
const AUTH = 'src/main/agents/drivers/acp/claudeAuth.ts'
const POLICY = 'src/main/agents/drivers/acp/conductorToolPolicy.ts'
const MCP_SERVER = 'src/main/services/conductorMcpServer.ts'

export const CLAUDE_CONTRACT: readonly ContractEntry[] = [
  /* ------------------------------------------------------------ launch & env */
  {
    id: 'claude.launch.version-output', area: 'launch & env', surface: 'CLI', name: '--version',
    expectation: 'Prints exactly `<version> (Claude Code)` on stdout and exits 0.',
    owners: ['src/main/engine/binaryResolver.ts#CLAUDE_SPEC'],
    feature: 'The managed install is discarded as the wrong version, and an up-to-date install of the user’s own is never reused.',
    flow: { steps: ['A'], note: 'the live flow asserts the resolved binary reports the pinned version' }
  },
  {
    id: 'claude.launch.executable', area: 'launch & env', surface: 'env var', name: 'CLAUDE_CODE_EXECUTABLE',
    expectation: 'The adapter runs the executable this variable names, not the `claude` its own SDK dependency bundles.',
    owners: [`${LAUNCHERS}#CLAUDE_CODE_EXECUTABLE`],
    feature: 'Sessions run on an unpinned Claude Code — or none at all in the packaged app, which excludes the bundled copy.',
    flow: { steps: ['A'] }
  },
  {
    id: 'claude.launch.child-env', area: 'launch & env', surface: 'env var', name: 'PATH / HOME / USER',
    expectation: 'A session starts and completes a turn on the narrowed child environment alone: PATH, USER, LOGNAME, SHELL and HOME, plus what the launcher adds.',
    owners: ['src/main/agents/drivers/acp/claudeEnv.ts#buildClaudeEnv'],
    feature: 'Every Claude turn fails at start, or runs with variables the desktop meant to withhold.',
    flow: { steps: ['A'] }
  },
  {
    id: 'claude.launch.autoupdater-disabled', area: 'launch & env', surface: 'env var', name: 'DISABLE_AUTOUPDATER',
    expectation: 'With `DISABLE_AUTOUPDATER=1` the CLI’s background updater never runs: a Cinna-spawned process does not download a newer Claude Code or retarget `~/.local/bin/claude`.',
    owners: ['src/main/agents/drivers/acp/claudeEnv.ts#buildClaudeEnv', 'src/main/agents/drivers/acp/claudeEnv.ts#AUTOUPDATER_ENV'],
    feature: 'A desktop session silently moves the user’s own `claude` to another version, and a pooled adapter’s next spawn runs a version that never passed the pin gate.',
    flow: { steps: ['none'], note: 'every step runs with the variable set, but none observes the updater; walked by hand in a sandbox HOME with an older binary (runtime_pins_llm.md)' },
    live: 'Nothing differs in a contract run: it needs an installed version older than the latest release and real egress to `downloads.claude.ai`, which the trap refuses. Probed by hand 2026-09-18 with 2.1.274 (latest 2.1.276) in a sandbox HOME laid out as a native install (`~/.local/share/claude/versions/2.1.274`, `~/.local/bin/claude` linked to it), `buildClaudeEnv` env, a fake provider and a recording pass-through proxy, 120 s per run. An ACP session (adapter + one turn), **with or without** the variable: no download, link unchanged, `downloads.claude.ai` never contacted — the kind of process Cinna launches does not self-update. Interactive `claude` (positive control) without the variable: 2.1.276 installed and the link retargeted within ~15 s; with it: nothing installed, link unchanged (it still reached `downloads.claude.ai`, without installing). So the variable is proven to stop the background updater, and on sessions it is belt-and-braces. `claude update` ignores it (updated 2.1.274 → 2.1.276 in the sandbox).'
  },
  {
    id: 'claude.launch.subprocess-env-scrub', area: 'launch & env', surface: 'env var', name: 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
    expectation: 'On API mode’s `buildClaudeEnv` environment, a native Bash `printenv ANTHROPIC_API_KEY; env` runs and its tool result does not contain the key; the same run with the variable removed does (the control).',
    owners: ['src/main/agents/drivers/acp/claudeEnv.ts#SUBPROCESS_SCRUB_ENV', 'src/main/agents/drivers/acp/claudeEnv.ts#buildClaudeEnv'],
    feature: 'In API Token mode one `env` in a turn prints the picked Anthropic key into the transcript, and every MCP server the agent starts holds it.',
    flow: { steps: ['none'], note: 'the live flow runs on the subscription, where the variable is not set' }
  },
  {
    id: 'claude.launch.subprocess-env-scrub-mcp', area: 'launch & env', surface: 'env var', name: 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (stdio MCP server)',
    expectation: 'On API mode’s `buildClaudeEnv` environment, a stdio MCP server passed in `session/new` `mcpServers` (no `env` of its own) is spawned by the CLI, and its tool, reporting its own environment, does not contain the key; the same run with the variable removed does (the control).',
    owners: ['src/main/agents/drivers/acp/claudeEnv.ts#SUBPROCESS_SCRUB_ENV', 'src/main/agents/drivers/acp/claudeEnv.ts#buildClaudeEnv'],
    feature: 'In API Token mode every stdio MCP server the agent starts — a native folder’s `.mcp.json` ones included — holds the picked Anthropic key.',
    flow: { steps: ['none'], note: 'the live flow runs on the subscription, where the variable is not set' }
  },
  {
    id: 'claude.launch.subprocess-env-scrub-modes', area: 'launch & env', surface: 'ACP method', name: 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB + session/set_mode',
    expectation: 'Under the scrub — which forces the CLI’s startup permission mode to `default` — `session/set_mode` to `auto` and to `default` are both accepted, and in `default` a native Bash call still raises one ACP `session/request_permission`, as without it.',
    owners: [`${LAUNCHERS}#modeId`, `${DRIVER}#applySetup`],
    feature: 'API Token turns are refused at setup, or run without the desktop’s approval asks.',
    flow: { steps: ['none'], note: 'the live flow runs on the subscription, where the variable is not set' }
  },
  {
    id: 'claude.launch.subprocess-env-scrub-tools', area: 'launch & env', surface: 'env var', name: 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (subprocess sandbox)',
    expectation: 'Under the scrub a native Bash command writes and reads a file in the session cwd, and the Write tool writes one there.',
    owners: ['src/main/agents/drivers/acp/claudeEnv.ts#SUBPROCESS_SCRUB_ENV'],
    feature: 'In API Token mode the agent cannot run commands or edit files in its own folder.',
    flow: { steps: ['none'], note: 'the live flow runs on the subscription, where the variable is not set' }
  },
  {
    id: 'claude.launch.subprocess-env-scrub-gh', area: 'launch & env', surface: 'env var', name: 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (gh wrapper endpoint)',
    expectation: 'On a kit agent’s launch environment (API mode’s `buildClaudeEnv`, Cinna’s `gh` wrapper first on `PATH`, `engineCredentialEnv` with a GitHub endpoint), with the scrub and without it, a native Bash command’s `gh` is the wrapper, git’s github.com credential helper is the wrapper, and both reach the endpoint with its bearer: `gh auth status` and a `git credential fill` for a github.com repo each ask `/github/token`, and with no sign-in the wrapper prints the endpoint’s sentence and exits 4; the commit identity’s `GIT_CONFIG_GLOBAL` (a profile’s `github-identity/<profile>.gitconfig`) reaches Bash without the scrub and is removed under it (2.1.318: API Token mode gets no noreply identity from it, only G7’s after `gh repo clone`). The scrub removes every variable whose name has a secret-like word (2.1.318: TOKEN, KEY, AUTH, CREDENTIALS, PASS, … as `_`-separated words), so the bearer’s name must have none; `CINNA_GITHUB_AUTH` was stripped and the real `gh` answered “not logged in”. Found 25 Nov 2026 on 2.1.318.',
    owners: ['src/main/shell/ghShim.ts#GH_ENDPOINT_BEARER_ENV', 'src/main/services/skillRuntime.ts#engineCredentialEnv', 'src/main/shell/githubGitConfig.ts#withGithubGitConfig', 'src/main/agents/drivers/acp/claudeEnv.ts#SUBPROCESS_SCRUB_ENV'],
    feature: 'In API Token mode a Claude kit agent cannot use GitHub through Cinna: `gh` reports the user not logged in, `git clone`/`push` of a github.com repo fails on “could not read Username”, and the sign-in row never appears.',
    flow: { steps: ['none'], note: 'the live flow runs on the subscription, where the variable is not set, and runs no gh command' }
  },
  {
    id: 'claude.launch.subprocess-env-scrub-slots', area: 'launch & env', surface: 'env var', name: 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (credential slot variables)',
    expectation: 'Under the scrub a kit agent’s native Bash command still holds the credential variables under their neutral names (`CINNA_SLOTS_FILE`, `CINNA_SLOTS_REFRESH_URL`, `CINNA_SLOTS_BEARER`, `CINNA_SLOTS_BROKER_URL`, `CINNA_SLOTS_SCRATCH`), as `engineCredentialEnv` set them, so a skill finds its credential by slot; the `CINNA_CREDENTIALS_*` names carrying the same values are expected to be removed.',
    owners: ['src/main/services/skillRuntime.ts#CREDENTIAL_ENV', 'src/main/services/skillRuntime.ts#engineCredentialEnv', 'resources/skill-runtime/core/cinna_api/credentials.py#CINNA_SLOTS_FILE', 'src/main/agents/drivers/acp/claudeEnv.ts#SUBPROCESS_SCRUB_ENV'],
    feature: 'In API Token mode a Claude kit agent’s skills find no credential and report every slot `not_linked`.',
    live: 'No contract probe checks these names: the contract run does not set or read them. The only end-to-end proof is the billed spec `live-plugin-credentials-odoo` (`make e2e-integration-plugin-credentials-live`), which failed with only the `CINNA_CREDENTIALS_*` names and has not been recorded passing with the neutral ones. The unit suite checks only that no neutral name carries a word of the scrub’s name classifier.',
    flow: { steps: ['none'], note: 'the live flow runs on the subscription, where the variable is not set, and attaches no credential' }
  },
  {
    id: 'claude.permission.write-outside-cwd', area: 'permissions & questions', surface: 'ACP method', name: 'sibling write / session/request_permission',
    expectation: 'A sibling-directory Write in default mode raises an edit permission and allow_once writes the file. In isolated fake-provider auto mode, no ACP ask is raised and the unavailable classifier refuses the write; authenticated classifier decisions are not established.',
    owners: ['src/main/agents/drivers/acp/acpLaunchers.ts#modeId'],
    feature: 'The file-handover requester cannot assume it can write another adopted folder unattended; tasks_create with an assignee supplies the main-owned alternative.',
    flow: { steps: ['none'], note: 'the whole flow does not write another adopted folder' }
  },
  {
    id: 'claude.mcp.folder-session-load', area: 'tools & MCP', surface: 'ACP field', name: 'native folder session/new and session/load mcpServers',
    expectation: 'With native tools still enabled, two sessions on one adapter connect different cinna bearer descriptors and call their own provider; session/load with the first descriptor calls that provider again. Descriptor data stays in per-session RPC, outside process configuration.',
    owners: ['src/main/agents/drivers/acp/acpDriver.ts#session/load'],
    feature: 'Ordinary folder agents lose handover tools, or a pooled session delegates under another chat identity.',
    flow: { steps: ['none'], note: 'the whole flow exercises restricted conductor sessions, not ordinary folder MCP injection' }
  },
  /* -------------------------------------------------------------------- auth */
  {
    id: 'claude.auth.status-json', area: 'auth', surface: 'CLI', name: 'auth status',
    expectation: 'Prints a JSON object with a boolean `loggedIn` and a string `authMethod`; with no login it reports `loggedIn: false`, `authMethod: "none"`. `orgId`/`orgName`, when present, are extra keys.',
    owners: [`${AUTH}#parseClaudeAuthStatus`, `${AUTH}#probeClaudeAuth`],
    feature: 'Readiness cannot tell a logged-out install from a working one: the panel stops naming the login, and a logged-out agent fails at its first turn instead of being told to log in.',
    flow: { steps: ['A'], note: 'the login probe before the first turn' }
  },
  {
    id: 'claude.auth.login-follows-home', area: 'auth', surface: 'file', name: 'HOME (Keychain / ~/.claude)',
    expectation: 'A second Claude Code binary, run with the user’s real HOME and USER, reports the same subscription login as their own install, with no Keychain prompt.',
    owners: ['src/main/agents/drivers/index.ts#claudeAuthProbe', 'src/main/agents/drivers/acp/claudeEnv.ts#buildClaudeEnv'],
    feature: 'The managed CLI is logged out on a machine whose user is logged in: every Claude agent stops until they log in a second time.',
    flow: { steps: ['A'], note: 'live flow only: the first turn on the resolved binary answers on the user’s own login' },
    live: 'Needs the user’s real subscription login and Keychain entry; an isolated HOME has neither. Verified by hand 2026-09-18 (2.1.266 from node_modules reported the 2.1.276 install’s Max login).'
  },
  /* ------------------------------------------------------- session lifecycle */
  {
    id: 'claude.session.initialize', area: 'session lifecycle', surface: 'ACP method', name: 'initialize',
    expectation: 'Answers protocol version 1 as `@agentclientprotocol/claude-agent-acp` at the pinned version, with `loadSession: true` and HTTP MCP capability. With the adapter patch it answers as to a plain client: the steering extension, and no `_meta.jetbrains` — the advertisement the adapter keeps for the JetBrains AIR UI, which Cinna does not read.',
    owners: [`${LAUNCHERS}#createClaudeLauncher`, 'scripts/patch-claude-agent-acp.cjs#airClientOff'],
    feature: 'Sessions cannot be resumed or injected MCP servers are refused. A `jetbrains` key here means the adapter treats Cinna as the AIR UI again, and tool calls arrive reshaped for it.',
    flow: { steps: ['A'] }
  },
  {
    id: 'claude.session.options-system-prompt', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.systemPrompt',
    expectation: 'A string `systemPrompt` replaces the `claude_code` preset: it reaches the model as the system prompt, and the preset’s coding-assistant text does not.',
    owners: [`${LAUNCHERS}#systemPrompt`],
    feature: 'A folder agent answers as a generic coding assistant instead of as itself; an AI function loses its instructions.',
    flow: { steps: ['A'] }
  },
  {
    id: 'claude.session.options-setting-sources', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.settingSources',
    expectation: '`settingSources: []` keeps a project `CLAUDE.md` out of the session; `["user","project","local"]` brings it in.',
    owners: [`${LAUNCHERS}#settingSources`],
    feature: 'An isolated agent picks up a repository’s instructions, or a native folder loses its own.',
    flow: { steps: ['B', 'D'], note: 'the specialist is a native folder: the code word exists only in its CLAUDE.md' }
  },
  {
    id: 'claude.session.options-agents', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.agents',
    expectation: 'Subagent definitions passed as `agents` are offered to the model under their names, with `settingSources: []`.',
    owners: [`${LAUNCHERS}#agents`, 'src/main/agents/drivers/acp/claudeAgents.ts#readFolderAgents'],
    feature: 'A kit folder’s own subagents silently disappear from its sealed session.',
    flow: { steps: ['none'], note: 'no step uses a folder with subagents' }
  },
  {
    id: 'claude.session.options-plugins', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.plugins',
    expectation: 'A local plugin passed as `plugins: [{ type: "local", path }]` loads under `settingSources: []` as well as under the native sources: its skill is offered to the model as `cinna-tasks:cinna-tasks` (Claude Code namespaces plugin skills `<plugin>:<skill>`; the bare `cinna-tasks` is accepted too).',
    owners: [`${LAUNCHERS}#tasksSkillPlugin`, 'src/main/services/tasksSkillService.ts#ensureTasksSkillPlugin'],
    feature: 'Folder agents on Claude are told to open the `cinna-tasks` skill and have none, so the task verbs, delegation and the file protocol are never read.',
    flow: { steps: ['none'], note: 'no step asserts on the skill list' }
  },
  {
    id: 'claude.session.options-plugins-agent-skills', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.plugins',
    expectation: 'A second local plugin in the same `plugins` array, whose `skills/<name>` is a **symlink** to a folder inside the session cwd, loads beside the `cinna-tasks` plugin under `settingSources: []`: its skill is offered to the model as `<plugin>:<folder>`, named by the link’s folder.',
    owners: [`${LAUNCHERS}#agentSkillsPlugin`, 'src/main/services/agentSkillsPlugin.ts#ensureAgentSkillsPlugin'],
    feature: 'A kit agent’s own skills (`skills/<name>/SKILL.md`) silently disappear from its sealed Claude session, while its prompt says the skill tool has them.',
    flow: { steps: ['none'], note: 'no step uses a folder with its own skills' }
  },
  {
    id: 'claude.session.options-plugins-wrapper', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.plugins (marketplace wrapper)',
    expectation: 'A marketplace plugin’s **wrapper** as `ensureAgentPluginWrappers` builds it — Cinna’s own `.claude-plugin/plugin.json` beside a symlink per top-level entry of the cached plugin — loads under `settingSources: []`: a prompt `/<plugin>:<command> <args>` is expanded from the linked `commands/<command>.md`, and its `hooks/hooks.json` SessionStart command `bash "${CLAUDE_PLUGIN_ROOT}/hooks-handlers/…"` runs and its `additionalContext` reaches the model. Rebuilt with the pin’s `disabled.hooks`, the wrapper links no `hooks/` and the next session’s requests carry no hook context.',
    owners: [`${LAUNCHERS}#agentAddonPlugins`, 'src/main/services/agentPluginWrappers.ts#ensureAgentPluginWrappers', 'src/main/services/agentPluginWrappers.ts#wrapperLinks'],
    feature: 'A plugin added to a kit agent loses its slash commands and hooks on Claude, or its hooks keep running after the user switched them off.',
    flow: { steps: ['none'], note: 'no step pins a marketplace plugin; e2e live-plugin-commands-hooks runs it on the real CLI and model' }
  },
  {
    id: 'claude.session.slash-command-leads', area: 'session lifecycle', surface: 'ACP method', name: 'session/prompt (slash command)',
    expectation: 'A one-block prompt that **starts** with `/<plugin>:<command> <args>` and carries Cinna’s wire-only turn context after it (`placeTurnContext` for Claude) runs that command — the context lands in its `$ARGUMENTS` — and the context reaches the model. The same command behind the context is not a command: the model receives the raw text.',
    owners: ['src/main/agents/drivers/acp/acpDriver.ts#placeTurnContext', 'src/main/services/acpAttachments.ts#buildAcpPrompt'],
    feature: 'A plugin or engine slash command the user types reaches the model as plain text: nothing runs, or the model guesses at it.',
    flow: { steps: ['none'], note: 'no step types a slash command' }
  },
  {
    id: 'claude.session.set-mode', area: 'session lifecycle', surface: 'ACP method', name: 'session/set_mode',
    expectation: '`default` and `auto` are both accepted modes, and `session/new` reports the session’s `currentModeId`.',
    owners: [`${LAUNCHERS}#modeId`],
    feature: 'The desktop’s approval choice cannot be applied: an agent set to ask runs unasked, or the reverse.',
    flow: { steps: ['A'], note: 'applied at session setup; the mode is not asserted' }
  },
  {
    id: 'claude.session.permission-mode-meta-inert', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.permissionMode',
    expectation: '`permissionMode` in the session options is **ignored**: a session created with `bypassPermissions` there starts in the adapter’s own default instead — `auto` from adapter 0.101.0, `default` before it. `session/set_mode` is the only mechanism.',
    owners: [`${LAUNCHERS}#session/set_mode`],
    feature: 'Pinned in both directions. If a release starts honouring it, the `set_mode`-after-every-new-and-load rule can be simplified; until then "simplifying" it hands a folder its own permission mode.',
    flow: { steps: ['none'], note: 'not observable from a chat' }
  },
  {
    id: 'claude.session.prompt-suggestions-off', area: 'session lifecycle', surface: '_meta key', name: '_meta.claudeCode.options.promptSuggestions',
    expectation: 'The adapter turns prompt suggestions on for every session: after each turn but the first, the CLI sends one more Messages request, a `[SUGGESTION MODE: …]` fork of the conversation. A session created with `promptSuggestions: false` sends none; the same session without it sends one after its second turn (the control).',
    owners: [`${LAUNCHERS}#promptSuggestions`],
    feature: 'Every Claude turn would make one more model request that nobody sees — the adapter publishes the predicted prompt only to the JetBrains AIR UI, which the adapter patch says Cinna is not — paid for in tokens and rate limit.',
    flow: { steps: ['A'], note: 'every chat session passes the option; no step counts requests' }
  },
  {
    id: 'claude.session.model-over-user-settings', area: 'session lifecycle', surface: 'ACP method', name: 'session/set_config_option (model)',
    expectation: 'With `"model": "Sonnet"` in the user’s own `settings.json` and `settingSources: []`, a session created with `options.model: "haiku"` reports `sonnet` and its first turn runs on Sonnet — the adapter takes `ANTHROPIC_MODEL`, then the settings model, over the options and `setModel`s it unless the settings value was offered verbatim (`session-model.js` `getAvailableModels`). `session/set_config_option` on the `model` option with the offered value the alias resolves to (`haiku`) is accepted, and the next turn’s Messages requests name a Haiku model.',
    owners: [`${DRIVER}#assertModel`, 'src/main/agents/drivers/acp/acpMessages.ts#resolveOfferedModel'],
    feature: 'An agent runs on whatever model the user’s own Claude settings name — Opus for an agent set to Haiku — and is billed for it.',
    flow: { steps: ['none'], note: 'no step runs with a settings.json model that disagrees with the agent’s' }
  },
  {
    id: 'claude.session.load-replay', area: 'session lifecycle', surface: 'ACP method', name: 'session/load',
    expectation: 'Loading a session by id succeeds and replays its history as `user_message_chunk`, `agent_message_chunk` and `tool_call` updates; the next prompt continues the same conversation.',
    owners: [`${DRIVER}#session/load`],
    feature: 'A chat loses its context after the agent’s process is reaped or the app restarts.',
    flow: { steps: ['none'], note: 'no step restarts the app or reaps the process between turns, so nothing is loaded' }
  },
  {
    id: 'claude.session.costed-usage-ends-turn', area: 'session lifecycle', surface: 'ACP field', name: 'usage_update.cost',
    expectation: 'Every turn ends with a `usage_update` that carries `cost`.',
    owners: [`${LAUNCHERS}#endsTurnsWithCostedUsage`, 'src/main/agents/drivers/acp/acpFollowUp.ts#usage_update'],
    feature: 'A follow-up turn the engine starts on its own never ends until the ceiling, leaving the chat "working".',
    flow: { steps: ['none'], note: 'no step starts a background task' }
  },
  {
    id: 'claude.session.context-usage', area: 'session lifecycle', surface: 'adapter patch', name: '_cinna/contextUsage',
    expectation: 'With the patched adapter, after a session’s first answered prompt, `_cinna/contextUsage {sessionId}` answers the context by category (`categories`, `totalTokens`, `maxTokens`, `model`, memory files, MCP tools…) without the SDK’s `gridRows`, and refuses an unknown session as invalid params. Measuring makes the CLI call the provider’s `POST /v1/messages/count_tokens` — no Messages request.',
    owners: ['scripts/patch-claude-agent-acp.cjs#patchClaudeAgentAcp', `${DRIVER}#measureContext`, 'src/main/agents/drivers/acp/acpTelemetry.ts#readContextCategories'],
    feature: 'The session telemetry cannot split a Claude chat’s context by category; only the coarse baseline-and-conversation split remains.',
    flow: { steps: ['none'], note: 'asked on demand by the telemetry popover, which no step opens' }
  },
  {
    id: 'claude.session.plan-usage', area: 'session lifecycle', surface: 'adapter patch', name: '_cinna/planUsage',
    expectation: 'With the patched adapter, between turns, `_cinna/planUsage {sessionId}` answers `{ subscription_type, rate_limits_available, rate_limits }` with each window’s `utilization` (0–100) and `resets_at` (ISO), or null when the SDK’s experimental answer changed shape, and sends no Messages request.',
    owners: ['scripts/patch-claude-agent-acp.cjs#PLAN_METHOD', `${DRIVER}#planUsage`, 'src/shared/planUsage.ts#readPlanUsageResponse'],
    feature: 'The external controller’s plan usage limits are refreshed only by the rate-limit reports a running turn carries, so they go stale while idle.',
    flow: { steps: ['none'], note: 'asked only while an external controller is connected' },
    live: 'The plan usage limits exist only for a subscription login; a fake endpoint with an API key has none to report.'
  },
  {
    id: 'claude.session.air-activity', area: 'session lifecycle', surface: '_meta key', name: '_meta.jetbrains.air capabilities (asyncTasks, nativeSubagentSessions)',
    expectation: 'Declared at `initialize` as the desktop does, and with the adapter patch keeping the adapter off its AIR UI shapes, the two capabilities are still honoured: a `run_in_background` Bash reports `async_task_spawned` with an `asyncTaskId` and later `async_task_state_update`, and an `Agent` call reports `subagent_spawned` with a `subagentSessionId` and `subagent_state_update`.',
    owners: [`${LAUNCHERS}#airClientMeta`, 'src/main/agents/drivers/acp/acpActivity.ts#async_task_spawned', 'src/main/agents/drivers/acp/acpActivity.ts#subagent_spawned', 'scripts/patch-claude-agent-acp.cjs#airClientOff'],
    feature: 'Background work and subagents stop showing under the composer and cannot be stopped; a follow-up turn after a background task is not expected.',
    flow: { steps: ['none'], note: 'no step starts a background task or a subagent' }
  },
  /* -------------------------------------------------------------- tools & MCP */
  {
    id: 'claude.mcp.session-injection', area: 'tools & MCP', surface: 'ACP field', name: 'session/new.mcpServers (http)',
    expectation: 'An HTTP MCP server passed in `session/new.mcpServers`, with its Authorization header, is connected and its tools are offered to the model — under `strictMcpConfig: true` and `mcpServers: {}` in the options.',
    owners: [`${LAUNCHERS}#strictMcpConfig`, `${LAUNCHERS}#newSessionParams`],
    feature: 'A chat’s specialists and Cinna tools never reach the model: the conductor can talk but not act.',
    flow: { steps: ['B', 'D'] }
  },
  {
    id: 'claude.mcp.tool-naming', area: 'tools & MCP', surface: 'provider request', name: 'mcp__<server>__<tool>',
    expectation: 'A tool `probe` of the server named `cinna` is offered to the model as `mcp__cinna__probe`.',
    owners: [`${POLICY}#mcp__cinna__`, `${POLICY}#cinnaToolName`],
    feature: 'Cinna’s own tool calls are not recognised as such: no specialist card, no correlation, wrong permission scope.',
    flow: { steps: ['B', 'D'] }
  },
  {
    id: 'claude.mcp.tool-name-meta', area: 'tools & MCP', surface: '_meta key', name: '_meta.claudeCode.toolName',
    expectation: 'Every `tool_call` and `tool_call_update` for a tool carries the model-facing tool name in `_meta.claudeCode.toolName`.',
    owners: ['src/main/services/conductorToolCorrelation.ts#toolName'],
    feature: 'A tool call in the transcript cannot be tied to the Cinna call it caused; handover cards detach from their turn.',
    flow: { steps: ['B', 'D'] }
  },
  {
    id: 'claude.tools.read-result-text', area: 'tools & MCP', surface: 'ACP field', name: 'tool_call_update.content / rawOutput (Read)',
    expectation: 'A native `Read` of a file in the session folder completes with the file’s text in the `tool_call_update`’s `content` or `rawOutput`.',
    owners: ['src/main/agents/drivers/acp/acpMessages.ts#toolOutputText', 'scripts/patch-claude-agent-acp.cjs#airClientOff'],
    feature: 'A Read in the transcript shows an empty result: the user cannot see what the agent read, and a reloaded chat loses it.',
    flow: { steps: ['none'], note: 'no step has the agent read a file' }
  },
  {
    id: 'claude.tools.edit-raw-input', area: 'tools & MCP', surface: 'ACP field', name: 'tool_call.rawInput / request_permission.toolCall.rawInput (Edit)',
    expectation: 'A native `Edit` reports `rawInput` from its first `tool_call`, an update of it carries the full input with `old_string` and `new_string`, and in `default` mode its permission ask’s `toolCall.rawInput` carries both as well. `allow_once` applies the edit.',
    owners: ['src/main/agents/drivers/acp/acpMessages.ts#TOOL_INPUT_METADATA_KEY', 'src/main/agents/drivers/acp/acpPermissions.ts#toAcpPermissionRequest', 'scripts/patch-claude-agent-acp.cjs#airClientOff'],
    feature: 'An Edit card and its approval show a file name and no change: the user approves an edit they cannot see, and the transcript keeps no record of it.',
    flow: { steps: ['none'], note: 'no step has the agent edit a file' }
  },
  {
    id: 'claude.mcp.tool-use-id', area: 'tools & MCP', surface: 'MCP request', name: '_meta["claudecode/toolUseId"]',
    expectation: 'The MCP `tools/call` request carries the model’s `tool_use` id in `_meta["claudecode/toolUseId"]`, equal to the ACP `toolCallId` of the same call.',
    owners: [`${MCP_SERVER}#claudecode/toolUseId`],
    feature: 'The MCP side and the ACP side of one call get different ids, so a result lands on the wrong card or on none.',
    flow: { steps: ['B', 'D'] }
  },
  {
    id: 'claude.mcp.list-changed-adopted', area: 'tools & MCP', surface: 'MCP request', name: 'notifications/tools/list_changed',
    expectation: 'A tool added to a connected server mid-session, announced with `tools/list_changed`, is offered to the model on the **next** request of the same session.',
    owners: [`${MCP_SERVER}#refreshTools`, `${LAUNCHERS}#sessionToolsFixed`],
    feature: 'Pinned in both directions — the opposite of Codex. If a release stops adopting it, a specialist attached mid-chat is never callable, and the Claude launcher needs `sessionToolsFixed` too.',
    flow: { steps: ['B'], note: 'the specialist attached mid-chat is callable in the same session' }
  },
  /* ----------------------------------------------------- permissions & questions */
  {
    id: 'claude.permission.request-shape', area: 'permissions & questions', surface: 'ACP method', name: 'session/request_permission',
    expectation: 'In `default` mode an MCP tool call asks first: `toolCall.toolCallId`/`name`/`rawInput`, and options of kind `allow_once`, `allow_always` and `reject_once`. Answering `allow_once` runs the call once.',
    owners: ['src/main/agents/drivers/acp/acpPermissions.ts#allow_once', 'src/main/agents/drivers/acp/acpPermissions.ts#request_permission'],
    feature: 'Approvals stop appearing, or appear with no way to answer: the agent acts unasked or hangs on every tool.',
    flow: { steps: ['B', 'D'] }
  },
  {
    id: 'claude.permission.deny-continues', area: 'permissions & questions', surface: 'ACP method', name: 'reject_once → tool_result',
    expectation: 'Answering a native tool’s ask (`Bash`, default mode) with its `reject_once` option leaves the command unrun, sends the model a tool_result "User refused permission to run tool", and the same `session/prompt` continues with another model request and ends `end_turn`.',
    owners: ['src/main/agents/drivers/acp/acpDriver.ts#DENIAL_CONTINUE_PROMPT', 'src/main/agents/drivers/acp/acpPermissions.ts#pickPermissionOption'],
    feature: 'The model the user refused is told so and carries on; the driver’s continuation after a refusal (for engines that end the prompt `cancelled`) must never fire on Claude, where it would send a second refusal notice.',
    flow: { steps: ['none'], note: 'no step refuses an ask' }
  },
  {
    id: 'claude.question.elicitation-form', area: 'permissions & questions', surface: 'ACP method', name: 'elicitation/create (form)',
    expectation: 'With `elicitation.form` advertised, `AskUserQuestion` is offered to the model and a call to it arrives as `elicitation/create` in `form` mode, one `question_<n>` property per question with its options as `oneOf`, and its free-text `question_<n>_custom` companion (unmarked from adapter 0.89 for a client that is not AIR) read as no extra question; the accepted answer goes back to the model as the tool result.',
    owners: ['src/main/agents/drivers/acp/acpQuestions.ts#requestedSchema', 'src/main/agents/drivers/acp/acpQuestions.ts#isCustomAnswerField', `${LAUNCHERS}#elicitation`],
    feature: 'An agent can no longer ask the user anything: the tool is withdrawn, or its question never reaches the chat.',
    flow: { steps: ['none'], note: 'no step has the model ask a question' }
  },
  /* ------------------------------------------------------------ cancellation */
  {
    id: 'claude.cancel.reaches-mcp-call', area: 'cancellation', surface: 'ACP method', name: 'session/cancel → notifications/cancelled',
    expectation: '`session/cancel` during an MCP tool call ends the prompt with `stopReason: "cancelled"` within seconds **and** cancels the in-flight MCP request, so the server’s handler sees its signal abort.',
    owners: [`${DRIVER}#session/cancel`, `${MCP_SERVER}#signal`],
    feature: 'Stop ends the chat’s turn but the specialist it called keeps running — and keeps spending — with nothing attached to it.',
    flow: { steps: ['none'], note: 'no step stops a turn' }
  },
  /* -------------------------------------------------- restricted chat policy */
  {
    id: 'claude.policy.no-native-tools', area: 'restricted chat policy', surface: '_meta key', name: '_meta.claudeCode.options.tools: []',
    expectation: '`tools: []` yields a request with **no native tool at all** — no Bash, Read, Write, Agent or WebFetch — and only the injected MCP tools; without it the full native set is offered.',
    owners: [`${POLICY}#applyConductorToolPolicy`],
    feature: 'A plain chat or an AI function can read and write the user’s files and run commands, in a session the UI presents as unable to.',
    flow: { steps: ['A'] }
  },
  {
    id: 'claude.policy.workspace-native-tools', area: 'restricted chat policy', surface: '_meta key', name: 'workspace options (preset, settingSources: [\'user\'])',
    expectation: 'A `workspace` chat’s options — the `claude_code` preset with the instructions appended, `settingSources: [\'user\']`, `agents: {}`, no `tools`, `strictMcpConfig` or `mcpServers` — offer the native set (Bash, Read, Write, Edit, WebFetch) beside the injected `mcp__cinna__*` tools, carry the instructions in every request’s system prompt with no `CLAUDE.md` or `AGENTS.md` in the cwd, load the user’s own `~/.claude` (their skill is offered), and the re-asserted model wins over the user settings’ `model`.',
    owners: [`${POLICY}#applyConductorToolPolicy`, 'src/main/services/chatConductorService.ts#ensure'],
    feature: 'A workspace chat cannot touch its folder, its instructions are lost, or the user’s settings choose its model.',
    flow: { steps: ['none'], note: 'no flow step runs a workspace chat; the live runs do' }
  },
  {
    id: 'claude.policy.workspace-asks', area: 'restricted chat policy', surface: 'ACP method', name: 'workspace Write / Bash → session/request_permission',
    expectation: 'In `default` mode a workspace chat’s native Write and Bash each raise `session/request_permission`, and `allow_once` runs them.',
    owners: [`${POLICY}#applyConductorToolPolicy`, 'src/main/agents/drivers/index.ts#approval'],
    feature: 'A workspace chat changes the user’s files or runs commands without asking.',
    flow: { steps: ['none'], note: 'no flow step runs a workspace chat; the live runs do' }
  },
  {
    id: 'claude.policy.workspace-cwd', area: 'restricted chat policy', surface: 'ACP method', name: 'session/new cwd',
    expectation: 'A workspace chat’s Bash runs in the session cwd — the chat’s folder (`pwd -P` returns it).',
    owners: ['src/main/services/chatConductorService.ts#runtime'],
    feature: 'Commands run somewhere other than the chat’s folder, and the files the chat shows are not the ones it changed.',
    flow: { steps: ['none'], note: 'no flow step runs a workspace chat; the live runs do' }
  },
  /* -------------------------------------------------------- provider traffic */
  {
    id: 'claude.provider.base-url', area: 'provider traffic', surface: 'env var', name: 'ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY',
    expectation: 'Every Messages request goes to `POST <base>/v1/messages` with the given key as `x-api-key`. **This is what the whole contract stands on**: red here means no other entry was really checked.',
    owners: ['src/main/agents/drivers/acp/contracts/claudeHarness.ts#ANTHROPIC_BASE_URL'],
    feature: 'Nothing in the product — Cinna strips these variables from a real session. The contract run would silently stop being hermetic.',
    flow: { steps: ['none'], note: 'test infrastructure' }
  },
  {
    id: 'claude.provider.auxiliary-request', area: 'provider traffic', surface: 'provider request', name: 'session title',
    expectation: 'The CLI’s only request of its own is a **session title**: system prompt opening "You are naming a coding…", the session’s text inside `<session>…</session>`, no tools, on the conversation’s model. It is sent beside the first prompt — carrying the user’s first message — and again after turns. No compaction or other request appears in a short session.',
    owners: ['src/main/agents/drivers/acp/contracts/claudeHarness.ts#isClaudeTitleRequest'],
    feature: 'Characterised, not depended on: a user’s first message is sent a second time, on their subscription, for a title Cinna does not show. A new kind of request appearing here is a cost and privacy change worth a line in the release notes.',
    flow: { steps: ['A'], note: 'sent beside the first turn; the live flow cannot observe it' }
  },
  {
    id: 'claude.provider.no-real-egress', area: 'provider traffic', surface: 'network', name: 'api.anthropic.com',
    expectation: 'With `ANTHROPIC_BASE_URL` set the CLI **still tries `api.anthropic.com`** on its own. Every attempt the CLI routed through `HTTPS_PROXY` was to `api.anthropic.com:443` and was refused before TLS; the dummy key never left the loopback endpoint. The trap sees proxy-honouring traffic only — it is a record of what the CLI sends through its HTTP stack, not a firewall.',
    owners: ['src/main/agents/drivers/acp/contracts/claudeHarness.ts#startEgressTrap'],
    feature: 'A contract run would make real requests to the vendor. A new host appearing here is a new place the CLI sends something.',
    flow: { steps: ['none'], note: 'test infrastructure' }
  },
  /* ------------------------------------------------------------------ limits */
  {
    id: 'claude.limits.rate-limit-kind', area: 'limits', surface: 'ACP field', name: 'error.data.errorKind',
    expectation: 'A provider 429 (`rate_limit_error`) fails the prompt with a JSON-RPC error whose `data.errorKind` is `"rate_limit"`.',
    owners: [`${DRIVER}#errorKind`, `${DRIVER}#rate_limit`],
    feature: 'A rate-limited conductor is reported as a generic failure and retried at once, instead of pausing until the limit lifts.',
    flow: { steps: ['none'], note: 'no step produces a 429' }
  },
  {
    id: 'claude.limits.subscription-limit', area: 'limits', surface: 'ACP field', name: 'error.data.errorKind (subscription)',
    expectation: 'Reaching a **subscription** usage limit is reported with the same `errorKind: "rate_limit"` as an API 429.',
    owners: [`${DRIVER}#rate_limit`],
    feature: 'A Max or Pro user who runs out of quota sees a raw error and an immediate retry loop.',
    flow: { steps: ['none'], note: 'live, and not reproducible on demand' },
    live: 'A subscription limit is produced by the vendor’s servers for a logged-in account; a fake endpoint can only return an API-key 429, which `claude.limits.rate-limit-kind` covers.'
  }
]
