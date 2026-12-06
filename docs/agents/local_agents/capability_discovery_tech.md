# Capability Discovery — Technical Details

Behaviour and rules are in [Capability Discovery](capability_discovery.md).

## File Locations

**Shared** (read by both processes)
- `src/shared/capabilityDiscovery.ts`: tool and provider names, kinds, limits (`CAPABILITY_OPEN_PROPOSALS_MAX` 5, `CAPABILITY_AUTO_INSTALLS_MAX` 3, reason 300, query 200, search limit default 10 and clamp 50, `agentProposalsOf`), refusal codes, `AgentProposalsPolicy` and its default, the row, item, proposal and trusted-source DTOs, the states, steps and sign-ins, `capabilityRef` / `parseCapabilityRef`, `continuationText` and `BUILDING_MODE_CONTINUATION` (the `[Cinna] ` wording), `cinnaNoticeOf`, and the IPC channel table `CAPABILITIES_IPC`.
- `src/shared/messageParts.ts`: the `cinna_notice` content kind and `MessagePart.notice`. `src/shared/turnOrigin.ts`: the `cinna` origin. `src/shared/addons/directory.ts`: `AddonPolicy.agentProposals`.

**Main**
- `src/main/services/capabilityDiscovery/service.ts`: `createCapabilityService(deps)`, pure over `CapabilityDeps` (no Electron): `search`, `propose`, `list`, `install`, `dismiss` (from `proposed` or `failed`), `retry`, `skipSignin`, `signin`, `undo`, `switchToBuilding`, `buildingMode`, `trustedSources` and `revokeTrustedSource` (async, over core), `recoverInterrupted`, `postPendingContinuations`, `credentialsChanged`, `mcpChanged`. Inside: `runInstall`, `continueAfter`, `post`, `refreshSignins`, `resolve` (directory entry first, `core-marketplace:<id>` retried as `core-marketplace-plugin`, then the item's `source` replaced by core's `/api/v1/capabilities/resolve` answer when it echoes the same ref; a failure logs and keeps the directory's), `missingSignins`, `fresh` (the stale-install guard, `STALE_INSTALL_MS` 15 minutes), `CAPABILITY_REFUSAL_TEXT`.
- `src/main/services/capabilityDiscovery/mapping.ts`: directory entry to row and item (`rowOfEntry`, `itemOfEntry`), `trustOfSource`, `installedStateOf`, `actionsOf`, `notRunnable`, `notAllowed`, `canRememberSource`, `autoInstallGuard` (returns the name of the first guard that failed: `policy`, `unattended`, `trust`, `kind`, `hooks`, `stdio`, `not_trusted`, `auto_limit`), `matchScore` for the fallback search.
- `src/main/services/capabilityDiscovery/toolProvider.ts`: `CapabilitiesToolProvider`, the two tool definitions and their input checks (`parseSearchInput`, `parseProposeInput`); budget-exempt; results are the JSON object as text and as `structuredContent`.
- `src/main/services/capabilityDiscovery/index.ts`: the wiring (`capabilityService`, `capabilitiesToolProviderFor`, `installCapabilityDiscovery`), including `prepareNextTurn` and `startContinuation`.
- `src/main/services/conductorBridge.ts`, `providers`: offers the provider on the folder agent's own session, the same gate as the artifact tool (`entry.binding?.artifacts` and the chat's agent being this one), loaded lazily.
- `src/main/ipc/capabilityDiscovery.ipc.ts`: thin handlers behind the activation gate, ids truncated; registered from `src/main/ipc/index.ts`.
- `src/main/db/capabilityProposals.ts`: `capabilityProposalRepo` (guarded `update(..., from)` so a transition applies only from the state the caller read) and `capabilitySourceTrustRepo`. `src/main/db/chats.ts`: `setBuildingMode`. `src/main/db/conductorSessions.ts`: `clearAgent`. `src/main/db/messages.ts`: `saveSystem` takes `parts`.
- `src/main/db/migrations/capability-discovery.ts`, `schema.ts`: see below.
- `src/main/services/runExecutionService.ts`, `messageRoutingService.ts`: `systemParts` carries a desktop-authored origin's parts into the system row.
- `src/main/services/addonDirectory/` (`directory.ts` `AddonAddOptions.onProgress`, `index.ts`, `cinnaCore.ts` `fromCorePolicy` / `agentProposalsOf`, `policy.ts` `storedPolicy`) and `src/main/services/marketplacePluginService.ts` (`addToAgent` options, `PluginAddProgress`): progress for a plugin add and the policy key.
- `src/main/host/events.ts`: `onPublishedEvent`, in-process subscription to a published channel (core services follow `service-credentials:changed`).
- `src/main/services/localAgents/promptAssembly.ts`: `capabilitiesBullets`, the prompt rule.
- `src/main/hub/core.ts`: calls `installCapabilityDiscovery` once.

**Preload**: `src/preload/index.ts`, `window.api.capabilities` (`list`, `install`, `dismiss`, `retry`, `skipSignin`, `signin`, `undo`, `switchToBuilding`, `buildingMode`, `trustedSources`, `revokeTrustedSource`, `onUpdated`, `onBuildingChanged`).

**Renderer**
- `src/renderer/src/hooks/useCapabilityProposals.ts`: `useCapabilityProposalsOwner`, `CapabilityProposalsSource`, `CapabilityProposalsContext`, `useTrustedSources`, query keys, `mergeProposal`.
- `src/renderer/src/components/chat/CapabilityCard.tsx`: the card and its blocks, the progress and sign-in lists, `ActionRow`, the Switch to building chip and the refused-search row (old rows only), the kind badge (`data-capability-kind`), `CapabilityToolErrorRow`, `parseCapabilitySearchRefusal`.
- `src/renderer/src/components/chat/CinnaNoticeLine.tsx`: the status line for a continuation.
- `src/renderer/src/components/chat/MessageStream.tsx`: swaps a `capabilities_propose` tool call for its card, a conversation-mode search refusal for the chip row, and a system row with a notice part for the line.
- `src/renderer/src/components/chat/ComposerNoticePanel.tsx`: `NoticeSplitButton` gained a `heading`.
- `src/renderer/src/components/settings/TrustedSourcesSection.tsx`, mounted by `AgentsSettingsSection.tsx`.

## Database Schema

Created by `migrateCapabilityDiscovery` (registered in `src/main/db/migrations/index.ts`; a defaulted column and creation only, no data changes):
- `chats.building_mode`: boolean, default off; set only through `chatRepo.setBuildingMode`, never at insert.
- `capability_proposals`: one row per propose call, cascading with its chat and profile. The record is the call's id (`tool_call_id`, which the card matches by), ref, kind, the resolved `item`, the agent's `reason`, `state`, `auto`, `can_remember`, and JSON for `refusal`, `progress`, `signin`, `outcome` and `error`, plus `continuation_posted` and timestamps. Indexed by chat and by state.
- `capability_source_trust`: **legacy, read by nothing** (trust lives in core; the table and migration stay so existing profiles keep their data). It held, per profile, a nullable agent (null means all the person's agents), the source id and its name. Two partial unique indexes keep one row per profile, agent and source, and one per profile and source for the all-agents row.
- `conductor_sessions.descriptor_hash` is blanked per agent by `clearAgent` (below).

## IPC Channels

All in `CAPABILITIES_IPC`; every answer is data, because a thrown error code does not survive IPC.
- `capabilities:list` `{chatId}` returns the chat's proposals oldest first. `capabilities:install` `{proposalId, rememberSource?}`, `:dismiss`, `:retry`, `:skip-signin`, `:signin` `{proposalId, slot}`, `:undo` return `{ok, proposal}` or `{ok:false, code, message}`. Codes seen: `invalid_transition` (the proposal moved on), `not_found`, `source_not_trustable`, `unknown_slot`, `signin_failed`.
- `chat:update` accepts a `buildingMode` request (preload and `useNewChatFlow` pass it for Start building's chat); `chatService.update` stores it only for an empty chat bound to a non-vault agent, like `guidedBuild`.
- `capabilities:switch-to-building` `{chatId}` (`not_found`, or `not_supported` for a chat without a folder agent) and `capabilities:building-mode` `{chatId}`.
- `capabilities:trusted-sources`, `capabilities:revoke-trusted-source` `{id}`.
- Push to every window: `capabilities:proposal-updated` (a proposal DTO) and `capabilities:building-changed` `{chatId, building}`.

## Services & Key Methods

- **State machine.** States: proposed, installing, needs_signin, ready, dismissed, failed, refused, undone. Every transition goes through `deps.proposals.update(profile, id, patch, from)`, which applies only when the row is still in `from`; a caller that lost a race gets `invalid_transition`. Each saved change is broadcast.
- **Propose order** (`service.propose`): policy off, `switchAutomatically` (a conversation-mode chat becomes building: `setBuilding`, a `buildingChanged` broadcast, and `deps.saveStatusLine` writing a system row with a `building_mode` notice and `BUILDING_MODE_STATUS`, no turn; search does the same), open count, resolve, runnable, allowed, open count again (after the awaits), then: an added item with sign-ins left becomes `needs_signin`, an added one with none is `already_installed`, a guard-free one becomes `installing` with `auto`, anything else is `proposed`. Every refusal is inserted as a `refused` row.
- **Search.** Cinna profile: `GET /api/v1/capabilities/search` with `q`, `kinds`, `runs_on=desktop` and `limit` through `cinnaSend`; each row is validated field by field (`coreRow`) and its `installed_state` and `actions` are filled from the agent's own directory state. `routeMissing` decides when to fall back. Otherwise the pool is the agent's directory entries plus an addon-directory search, minus connectors on this computer, scored by `matchScore`; guest and local profiles keep only `mcp-registry:*` MCP entries.
- **Unattended.** `runExecutionService.unattendedTurn` is true for `runnerTaskId`, `scheduledRunId`, `nested`, an explicit flag, or an `inputOrigin` other than `user`/`cinna`. It reaches the tools as `CapabilitySession.unattended` through the lifecycle and the conductor bridge, and the ACP driver carries it on `ArmedTurn` so follow-up turns inherit it. The service skips `switchAutomatically` and `autoInstallGuard` returns `unattended`.
- **Trusted sources.** `coreTrusts` does `GET /api/v1/capabilities/trusted-sources` (`userOnly` filters to agent-null rows when judging a propose); the "Always install" write is `POST` `{scope:'user', source_id}`, revoke is `DELETE <path>/<id>`, both through `deps.coreSend`. `trustUnsupported` remembers profiles whose route answered missing. Trust applies only when `resolve` returned `coreSource` (core's `marketplace:<uuid>` id) and the item is `admin` class; the directory's label-based marketplace id is never what trust keys on.
- **Trust classes** (`trustOfSource`): marketplace sources are `admin`, the catalog is `catalog`, core's MCP directory and the registries are `public`.
- **Install** (`runInstall`): one run per proposal (the `running` set), `wait_turn` while `runExecutionService.isRunning(chatId)`, then `addonDirectory.add` with an `onProgress` for a plugin (the extra wait for credential slots exists only when a progress listener is given; the picker passes none). A refusal marks the running step failed. Sign-ins come from the agent's credential setup (`missingSignins`) plus, for an MCP connector that needs it, its own OAuth (`mcp:<providerId>` slots). Exactly one `oauth2_app` sign-in with a matched application on a non-automatic install is started at once (`authorizeSlot`, then `startedAt` is recorded).
- **Sign-in follow.** `installCapabilityDiscovery` subscribes to `service-credentials:changed` (through `onPublishedEvent`) and to `onMcpToolsChanged`; `refreshSignins` recomputes each waiting proposal's rows, clears a `startedAt` whose flow no longer waits, and moves to `ready` when all are connected. The `signin` action reopens a flow already waiting for that slot instead of starting another.
- **Continuation** (`continueAfter`, `post`): claims `continuation_posted` before starting the turn, so a second path posts nothing; if the turn fails to start the claim is released; `post` waits out a turn that took the chat meanwhile, at most twice. `startContinuation` is `runExecutionService.start` with origin `cinna`, `systemParts` (one `cinna_notice` part with an empty `text`), `queueWhenBusy`, and the inbox observer. The row is `role: 'system'`; its `content` is addressed to the agent and never drawn. `postPendingContinuations` at start covers `ready`, `dismissed` and `undone` rows from the last 24 hours (not `failed`, which a quit may have produced).
- **Session rebuild** (`prepareNextTurn`, for `ready` and `undone` only): `acpProcessPool.retire(agentId)`; for any engine other than Claude, also `conductorSessionRepo.save(chatId, agentId, '')` and `clearAgent(agentId)`, so the conductor starts fresh sessions for every chat of the agent.
- **Prompt.** `capabilitiesBullets` adds one bullet to the building-mode section of the kit, bare and bare-native context blocks, only when the context knows the agent id (the folder agent's own session). It tells the agent to search first, propose and end its turn, and to say in one line that it is switching to building mode for a connect request; it is told never to ask the person to switch or to wait for a button.

## Renderer Components

- The transcript owns the chat's proposals (`useCapabilityProposalsOwner`, mounted by `CapabilityProposalsSource` only while the transcript holds a `capabilities_*` call): a card remounts when the transcript regroups or a live block becomes a saved row, and a mutation callback of an unmounted caller never runs. Actions run through the owner; only one runs per proposal.
- `CapabilityCard` finds its proposal by tool call id; a final state shows as one line with details behind a chevron (collapsed only if it was already final when first drawn, so one that settles on screen stays as it is); every card reserves the width of its pending labels so nothing moves when an action starts.
- An invalid propose call keeps a one-line row that shows none of the input.

## Configuration

No settings of its own beyond the admin's policy key (`agent_proposals`) and the trusted sources. Make target `e2e-capability-discovery-live` runs the billed spec.

## Security

- The agent's text is untrusted: the card draws the reason as plain text on its own line, never Markdown; titles come from the directory entry the main process resolved.
- Building mode can only be set by the IPC from a click, never by a tool.
- A trusted source is honoured only for items that pass the guards at propose time and again when the policy is re-read (`canRememberSource`, and the DTO recomputes `canRememberSource` from the current policy).
- Credential values never enter a proposal: sign-in rows carry slot keys and application names; the in-process event channel passes through the same credential redaction as every published event.

## Tests

`src/main/services/capabilityDiscovery/*.test.ts`, `src/main/ipc/capabilityDiscovery.ipc.test.ts`, `CapabilityCard.test.tsx`, `MessageStream.capabilities.test.tsx`, `TrustedSourcesSection.test.tsx`; E2E: `capability-discovery.spec.ts` (scripted) and `live-capability-discovery.spec.ts` (billed), see [E2E](../../development/e2e/e2e_llm.md).
