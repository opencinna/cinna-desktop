# Cinna Desktop — task runner. `make help` lists targets.
#
# The E2E suite drives the *built* Electron app with Playwright. Every test
# runs in a throwaway HOME + userData; nothing here touches your real profile
# except live-ctl, which exists to (docs/development/live_backend/live_backend.md).
# Details: docs/development/e2e/e2e.md — writing tests: docs/development/e2e/e2e_llm.md

PW := npx playwright test -c e2e/playwright.config.ts
# LIVE_ENGINE=opencode|claude|codex|antigravity picks the engine the live task specs run on
# (CINNA_E2E_LIVE_ENGINE, e2e/fixtures/liveEngine.ts); claude/codex/antigravity use your own login.
LIVE_ENV = $(if $(LIVE_ENGINE),CINNA_E2E_LIVE_ENGINE=$(LIVE_ENGINE) )

.PHONY: help test test-hub typecheck build speech-helper vault-image vault-helper vault-release vault-clean vault-helper-smoke vault-upgrade-smoke vault-dev vault-dev-restart vault-move-smoke vault-live vault-switch-live vault-send-now-live vault-provider-error-smoke kit-sync contract contract-next contract-snapshot antigravity-models pin-assets demo-localdev demo-clean dashboard-gallery e2e e2e-only e2e-one e2e-notes-matrix e2e-live e2e-integration e2e-integration-notes e2e-integration-messages e2e-integration-oauth2-app e2e-integration-plugin-credentials e2e-integration-plugin-credentials-live e2e-plugin-requirements-live e2e-integration-capabilities e2e-capability-discovery-live e2e-offline e2e-engine e2e-ui e2e-trace e2e-clean e2e-clean-engine bare-mac-image bare-mac bare-mac-clean live-ctl live-help live-flow live-login-verify

help: ## List targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

test: ## Unit suite (vitest, all against fakes)
	npm test

test-hub: ## Hub import boundary and plain-Node offline fixture turn
	npm run test:hub

typecheck: ## Type-check main, preload, renderer and e2e
	npm run typecheck

build: ## Production build into out/ (what the E2E suite launches)
	npx electron-vite build

speech-helper: ## Build the macOS voice-input helper into resources/speech/ (no-op elsewhere)
	sh scripts/build-speech-helper.sh

vault-image: ## Agent Vault guest (kernel, initrd, erofs+verity rootfs) into build/vault-guest/ via a NAT build VM; Apple silicon: make vault-image [RELEASE=1] [VERSION=<x.y.z-n>]
	sh scripts/vault/build-guest.sh

vault-helper: ## Agent Vault helper into resources/vault/VaultHelper.app: make vault-helper [FLAVOR=test|dev|release] (test: no prompts, ad-hoc; dev/release: Developer ID export)
	FLAVOR=$(or $(FLAVOR),test) sh scripts/vault/build-helper.sh

vault-release: ## Release-flavor Agent Vault helper built strictly from RUNTIME_PINS.vaultGuest (refuses an unpublished pin): build/vault-guest/ if its lock is the pin, else the pinned assets downloaded into build/vault-release-guest/<version>/ and sha256-checked. DRY_RUN=1 picks and checks the guest without building
	node scripts/vault/release-helper.cjs $(if $(DRY_RUN),--dry-run,)

vault-clean: ## Remove local Agent Vault build leftovers: build/vault-guest, build/vault-release-guest, build/vault-guest-release, build/vault-dev-electron, resources/vault/VaultHelper.app (never SecureAgents/)
	@for d in build/vault-guest build/vault-release-guest build/vault-guest-release build/vault-dev-electron resources/vault/VaultHelper.app; do \
	  if [ -e "$$d" ]; then echo "vault-clean: removing $$d"; rm -rf "$$d"; else echo "vault-clean: no $$d"; fi; \
	done
	@echo "vault-clean: rebuild the helper with make vault-helper [FLAVOR=test|dev|release] (or make vault-release); the guest with make vault-image"

vault-dev: ## Run the dev app under a copy of Electron signed as Cinna, so a dev-flavor helper (make vault-helper FLAVOR=dev) accepts it: real Touch ID in the app
	sh scripts/vault/dev-electron.sh

vault-dev-restart: ## Rebuild everything the dev vault runs on, then start it: app build (bundles vaultd) → guest image → dev helper (embeds the image's root hash) → make vault-dev. NO_IMAGE=1 keeps the current guest image (only app code changed)
	npx electron-vite build
	$(if $(NO_IMAGE),@echo "NO_IMAGE=1: keeping build/vault-guest/",sh scripts/vault/build-guest.sh)
	FLAVOR=dev sh scripts/vault/build-helper.sh
	sh scripts/vault/dev-electron.sh

vault-helper-smoke: ## Drive a test-flavor helper against the real guest image (no prompts, no billing): make vault-helper-smoke [NO_NET=1]
	FLAVOR=test sh scripts/vault/build-helper.sh
	node scripts/vault/helper-smoke.mjs $(if $(NO_NET),--no-net,)

vault-upgrade-smoke: ## A vault made by the last release opens in this checkout (test helpers, real guests, no prompts, no billing): make vault-upgrade-smoke [PREV=<tag>] (default the latest tag reachable from HEAD; worktree + its guest cached in build/vault-upgrade/; needs make vault-image)
	FLAVOR=test sh scripts/vault/build-helper.sh
	node scripts/vault/upgrade-smoke.mjs $(if $(PREV),--prev $(PREV),)

vault-move-smoke: ## Move to vault… on a real VM with the pinned Claude + adapter, no prompt sent (no billing); needs make vault-helper + vault-image
	npx vitest run --config scripts/vault/vitest.move-smoke.config.ts --silent=false

vault-live: ## BILLED: Agent Vault live lane — real VM, real Claude, one Haiku turn on the repo .env ANTHROPIC_API_KEY; sandboxed HOME/userData
	npx vitest run --config scripts/vault/vitest.vault-live.config.ts --silent=false

vault-switch-live: ## BILLED: Agent Vault engine switch live lane — real VM: move in on Claude (no key), switch to OpenCode (repo .env OPENAI_API_KEY) and Antigravity (GEMINI_API_KEY) and back, one short turn each; sandboxed HOME/userData
	npx vitest run --config scripts/vault/vitest.vault-switch-live.config.ts --silent=false

vault-send-now-live: ## BILLED: Agent Vault Send now live lane — real VM, hub core + real run queue: per engine a turn held on `sleep 90`, a queued follow-up, Send now, the drained answer (≈2 short turns each; VAULT_SEND_NOW_ENGINES=claude,opencode,antigravity,codex, repo .env keys; VAULT_SEND_NOW_DRY=1 bills nothing); sandboxed HOME/userData
	npx vitest run --config scripts/vault/vitest.vault-send-now-live.config.ts --silent=false

vault-provider-error-smoke: ## Agent Vault provider-error smoke (not billed) — real VM, hub core + real run queue: a vault Antigravity turn on a dummy key with Gemini's hosts off the allowlist, a SYSTEM 503 appended to the server's transcript as the agent user, the warning note from vaultd's engine.providerErrors, Stop; VAULT_PROVIDER_ERROR_GUEST_DIR=<dir> runs it against an older guest (expects the generic note instead); VAULT_PROVIDER_ERROR_DRY=1 wiring only
	npx vitest run --config scripts/vault/vitest.vault-provider-error-smoke.config.ts --silent=false

# The agent kit bundle (resources/cinna-agent-kit/) is a byte-exact render of
# cinna-core's docs/local_agent_kit/, the whole kit; never edit it by hand.
# CORE=<path> overrides $CINNA_CORE_PATH (default ../workflow-runner-core);
# REF=<rev> renders core at that git revision instead of its working tree.
kit-sync: ## Re-bundle the agent kit from cinna-core: make kit-sync [CORE=<path>] [REF=<rev>]
	$(STRIP) scripts/kit-sync/sync.mjs $(if $(CORE),--core "$(CORE)") $(if $(REF),--ref "$(REF)")

# The interface contract: every external CLI interface Cinna relies on, checked
# against the REAL pinned binary with a loopback fake provider. No login, no
# provider request. Not part of `make test`. Registry, tests and snapshots:
# src/main/agents/drivers/acp/contracts/ — generated docs:
# docs/agents/local_agents/contracts/{codex,claude,antigravity,opencode}_interface.md
STRIP := node --experimental-strip-types
SNAPSHOTS := src/main/agents/drivers/acp/contracts/snapshots
ENGINES := codex claude antigravity opencode
# `npm run test:contract` alone runs every engine; a make target runs the one it
# installed. The override variable is how a candidate binary is named.
CONTRACT_FILE = src/main/agents/drivers/acp/contracts/$(ENGINE).contract.test.ts
CONTRACT_OVERRIDE_codex := CINNA_CONTRACT_CODEX
CONTRACT_OVERRIDE_claude := CINNA_CONTRACT_CLAUDE
CONTRACT_OVERRIDE_antigravity := CINNA_CONTRACT_ANTIGRAVITY
CONTRACT_OVERRIDE_opencode := CINNA_CONTRACT_OPENCODE
check-engine = @case " $(ENGINES) " in *" $(ENGINE) "*) ;; *) echo "usage: make $@ ENGINE=<codex|claude|antigravity|opencode>$(1)"; exit 2;; esac

contract: ## Level 1 contract against the pinned CLI (installs it, checksum-verified, on first use): make contract ENGINE=codex|claude|antigravity|opencode
	$(call check-engine,)
	$(STRIP) scripts/install-runtime.mjs $(ENGINE)
	npm run test:contract -- $(CONTRACT_FILE)

contract-next: ## Same contract against a CANDIDATE version, pin untouched: make contract-next ENGINE=codex VERSION=0.156.0
	$(call check-engine, VERSION=<x.y.z>)
	@test -n "$(VERSION)" || (echo "usage: make contract-next ENGINE=<codex|claude|antigravity|opencode> VERSION=<x.y.z>"; exit 2)
	@DIR=$$(mktemp -d "$${TMPDIR:-/tmp}/cinna-contract-next.XXXXXX"); \
	BIN=$$($(STRIP) scripts/install-runtime.mjs $(ENGINE) --version $(VERSION) --dir "$$DIR/$(ENGINE)-$(VERSION)" | tail -1); \
	test -x "$$BIN" || { echo "could not install $(ENGINE) $(VERSION)"; rm -rf "$$DIR"; exit 1; }; \
	$(CONTRACT_OVERRIDE_$(ENGINE))="$$BIN" npm run test:contract -- $(CONTRACT_FILE); STATUS=$$?; \
	rm -rf "$$DIR"; exit $$STATUS
# The run itself prints the snapshot diff (pinned -> candidate); the candidate's
# snapshot and the diff go to $$TMPDIR/cinna-contract-snapshots/$(ENGINE)-<version>.{json,diff},
# never into $(SNAPSHOTS). The recipe's status is vitest's: non-zero only when a
# contract TEST failed — a snapshot diff alone is success — or when the
# candidate could not be installed at all, which prints "could not install".
# (make itself reports any failed recipe as 2.)

contract-snapshot: ## Rewrite the committed snapshot from the pinned CLI, once a change is understood: make contract-snapshot ENGINE=codex|claude|antigravity|opencode
	$(call check-engine,)
	$(STRIP) scripts/install-runtime.mjs $(ENGINE)
	CINNA_CONTRACT_WRITE_SNAPSHOT=1 npm run test:contract -- $(CONTRACT_FILE)

antigravity-models: ## List the models YOUR Antigravity login offers (promptless session/new, nothing billed) into snapshots/antigravity-login-models.json; antigravityLoginModels.test.ts checks Cinna's hard-coded ids against it; AUTH=api-key lists the repo .env GEMINI_API_KEY's models (the vault lanes) into antigravity-api-key-models.json
	$(STRIP) scripts/install-runtime.mjs antigravity
	node scripts/antigravity-login-models.mjs $(if $(filter api-key,$(AUTH)),--api-key)

pin-assets: ## url + sha256 (+ size) for EVERY platform of a version, ready to paste into runtimePins.ts: make pin-assets ENGINE=claude VERSION=2.1.277
	@case " $(ENGINES) " in *" $(ENGINE) "*) ;; *) echo "usage: make pin-assets ENGINE=<codex|claude|antigravity|opencode> VERSION=<x.y.z>"; exit 2;; esac
	@test -n "$(VERSION)" || (echo "usage: make pin-assets ENGINE=<codex|claude|antigravity|opencode> VERSION=<x.y.z>"; exit 2)
	$(STRIP) scripts/pin-assets.mjs $(ENGINE) $(VERSION)

demo-localdev: ## Drive one-click onboarding by hand in a throwaway profile: make demo-localdev SERVER=http://localhost:8000
	npx electron-vite build
	sh scripts/demo-localdev.sh

dashboard-gallery: ## Dashboard design pack gallery (every tile, palette, type) in out/dashboard-gallery/<style>/: make dashboard-gallery [STYLE=<dir with ui.css + charts.js>] [SHOTS=1: dark.png + light.png]
	node scripts/dashboard-gallery/build.mjs $(if $(STYLE),--style "$(STYLE)") $(if $(SHOTS),--shots)

demo-clean: ## Delete the demo profile, so the next demo-localdev is a cold run
	@S="$${SANDBOX:-$${TMPDIR:-/tmp}cinna-demo-profile}"; rm -rf "$$S"; echo "removed: $$S"

e2e: ## Build, then run every E2E spec (billed live specs skip; run them with e2e-live)
	npm run test:e2e

e2e-only: ## Run every E2E spec against the existing out/ build
	$(PW)

e2e-one: ## One spec file, optionally one test: make e2e-one SPEC=blocked-job GREP="C5" [LIVE_ENGINE=claude|codex|antigravity]
	@test -n "$(SPEC)" || (echo "usage: make e2e-one SPEC=<spec name> [GREP=<test title fragment>] [LIVE_ENGINE=opencode|claude|codex|antigravity]"; exit 2)
	$(if $(findstring live,$(SPEC)),CINNA_E2E_LIVE=1 )$(LIVE_ENV)$(PW) $(SPEC) $(if $(GREP),-g "$(GREP)")

e2e-notes-matrix: ## Build, then run the timed note-chip matrix (3 time zones x en-US/en-GB/de-DE, plus 12/24-hour overrides)
	npx electron-vite build
	$(PW) e2e/specs/notes-timed-matrix.spec.ts

e2e-live: ## Specs whose file name contains "live": the billed live-* specs plus task-live-attach (needs OPENAI_API_KEY in .env, unless LIVE_ENGINE=claude|codex)
	@case "$(LIVE_ENGINE)" in ""|opencode) grep -qE '^OPENAI_API_KEY=.+' .env 2>/dev/null || (echo "OPENAI_API_KEY is empty in .env (copy .env.example)"; exit 2);; esac
	CINNA_E2E_LIVE=1 $(LIVE_ENV)$(PW) live

e2e-integration: ## Cross-repo: desktop + a running cinna-core + cinna-cli (needs CINNA_E2E_* in .env)
	@grep -qE '^CINNA_E2E_SERVER_URL=.+' .env 2>/dev/null || (echo "CINNA_E2E_SERVER_URL is empty in .env (copy .env.example)"; exit 2)
	@grep -qE '^CINNA_E2E_EMAIL=.+' .env 2>/dev/null || (echo "CINNA_E2E_EMAIL is empty in .env"; exit 2)
	@grep -qE '^CINNA_E2E_PASSWORD=.+' .env 2>/dev/null || (echo "CINNA_E2E_PASSWORD is empty in .env"; exit 2)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 $(PW) e2e/specs/cinna-integration.spec.ts

e2e-integration-notes: ## Cross-repo: Phase 2d timed dues across two synced desktops on a local cinna-core (CINNA_E2E_SERVER_URL/_EMAIL/_PASSWORD of a superuser, from env or .env)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 $(PW) e2e/specs/cinna-integration-notes-timed.spec.ts

e2e-integration-messages: ## Cross-repo: user messages between two users on a local cinna-core (CINNA_E2E_SERVER_URL/_EMAIL/_PASSWORD for the app's user A, CINNA_E2E_USER_EMAIL/_PASSWORD for B, from env or .env; nothing billed)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 $(PW) e2e/specs/user-messages-integration.spec.ts

e2e-integration-oauth2-app: ## Cross-repo: oauth2_app Authorize through a real local Odoo (:9066, demo/demo) on a local cinna-core with the "Local Odoo (demo)" OAuth app (CINNA_E2E_* superuser in .env)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 $(PW) e2e/specs/cinna-integration-oauth2-app.spec.ts

e2e-integration-plugin-credentials: ## Cross-repo: the `odoo` marketplace plugin's oauth2_app slot authorized through a real local Odoo (:9066) on a local cinna-core (skips until the directory row names its OAuth application)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 $(PW) e2e/specs/cinna-integration-plugin-credentials.spec.ts

e2e-integration-plugin-credentials-live: ## BILLED: the odoo plugin Authorized through local Odoo, then three Claude turns (haiku, API Token mode on ANTHROPIC_API_KEY, never your Claude login; needs CINNA_E2E_* superuser)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 CINNA_E2E_LIVE=1 CINNA_E2E_LIVE_ENGINE=claude $(PW) e2e/specs/live-plugin-credentials-odoo.spec.ts

e2e-plugin-requirements-live: ## BILLED: product-feature-management plugin on a Claude haiku agent: set up in the composer (Jira record, GitHub device code by a human, product repo), then one turn files a Jira ticket in IHC and opens the spec PR in evgeny-l/opencinna-probe-repo (<= 6 turns, 0.025 USD cap, CINNA_E2E_COST_CAP_USD changes it up to 0.5; needs CONFIRM=1, or PREFLIGHT=1 for the setup alone, no turn; env: CINNA_E2E_* superuser on a LOCAL core, JIRA_SITE/JIRA_EMAIL/JIRA_API_TOKEN, a Claude setup-token, real gh; VARIANT=mcp runs product-feature-management-mcp instead, Jira through Atlassian's MCP server, whose sign-in a human finishes at the printed URL; FRESH=1 forgets the kept sign-ins; result JSON path is printed)
	@test "$(CONFIRM)" = "1" -o "$(PREFLIGHT)" = "1" || (echo "BILLED: run with CONFIRM=1 (or PREFLIGHT=1 for the setup only, no turn)"; exit 2)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 CINNA_E2E_LIVE=1 $(PW) --workers=1 --retries=0 e2e/specs/live-plugin-requirements.spec.ts
# CONFIRM, PREFLIGHT, FRESH and VARIANT reach the spec through make's exported command-line variables
# (or the shell's environment); the spec checks CONFIRM itself too. Header of the spec: gates, proof that
# PREFLIGHT sends no turn, the kept sandbox, the cost semantics. The lane never deletes Jira tickets,
# pull requests or branches: its result file lists them for the orchestrator.

e2e-integration-capabilities: ## Cross-repo: capabilities_search against a local cinna-core's /api/v1/capabilities routes (not the directory fallback), its marketplace source id kept (CINNA_E2E_* superuser from env or .env)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 $(PW) e2e/specs/cinna-integration-capabilities.spec.ts

e2e-capability-discovery-live: ## BILLED, 2 Claude turns: "connect to our company ERP" -> automatic building mode -> proposal card -> Install -> Sign in through the local ERP -> continuation (haiku, API Token mode on ANTHROPIC_API_KEY; needs CINNA_E2E_* superuser)
	npx electron-vite build
	CINNA_E2E_INTEGRATION=1 CINNA_E2E_LIVE=1 CINNA_E2E_LIVE_ENGINE=claude $(PW) e2e/specs/live-capability-discovery.spec.ts

e2e-offline: ## Everything that needs no network: no key, no engine download
	OPENAI_API_KEY= CINNA_E2E_SKIP_ENGINE=1 $(PW)

e2e-engine: ## Fill the per-machine engine cache once (the app downloads and verifies its pinned opencode build)
	$(PW) smoke -g "mock keychain"
	@ls -la "$${CINNA_E2E_ENGINE_CACHE:-$$HOME/.cache/cinna-e2e/engine}"

e2e-ui: ## Playwright's UI mode: pick specs, watch them run, inspect each step
	$(PW) --ui

e2e-trace: ## Open a failure's trace: make e2e-trace TRACE=e2e/test-results/<test>/trace.zip
	@test -n "$(TRACE)" || (echo "usage: make e2e-trace TRACE=e2e/test-results/<test dir>/trace.zip"; exit 2)
	npx playwright show-trace $(TRACE)

e2e-clean: ## Remove E2E artifacts (screenshots, traces, contexts)
	rm -rf e2e/test-results e2e/playwright-report

e2e-clean-engine: ## Drop the per-machine engine cache (next run downloads again)
	rm -rf "$${CINNA_E2E_ENGINE_CACHE:-$$HOME/.cache/cinna-e2e/engine}"

# The bare-Mac suite: the packaged app in a fresh macOS VM (Tart) with no
# Command Line Tools, no Homebrew, no uv — failing on any system dialog the app
# raises. Apple silicon only; manual, like e2e. docs/development/bare_mac/bare_mac.md
PW_BARE := npx playwright test -c e2e/bare-mac/playwright.config.ts

bare-mac-image: ## Build the bare-Mac base VM from Cirrus Labs' vanilla macOS (~55 GB): make bare-mac-image [FORCE=1]
	scripts/bare-mac/build-image.sh $(if $(FORCE),--force)

bare-mac: ## Install the app in a bare macOS VM and fail on any system dialog: make bare-mac [APP=<.dmg|.zip|.app>] [SPEC=<file>] [LIVE=1: also the billed OpenCode turn]
	@command -v tart >/dev/null || { echo "tart not found: docs/development/bare_mac/bare_mac.md"; exit 1; }
	@tart get $${CINNA_BARE_IMAGE:-cinna-bare-sequoia} >/dev/null 2>&1 || { echo "no base image: run make bare-mac-image"; exit 1; }
	@APP_PATH="$(APP)"; \
	if [ -z "$$APP_PATH" ]; then APP_PATH=$$(scripts/bare-mac/package-app.sh) || exit 1; fi; \
	CINNA_BARE_APP="$$APP_PATH" $(if $(LIVE),CINNA_E2E_LIVE=1) $(PW_BARE) $(SPEC)

bare-mac-clean: ## Delete run VMs a killed bare-mac run left behind (keeps the base image)
	@for vm in $$(tart list --quiet 2>/dev/null | grep '^cinna-bare-run-'); do tart stop "$$vm" --timeout 5 >/dev/null 2>&1; tart delete "$$vm" && echo "deleted $$vm"; done

live-ctl: ## Build, then hold the app for live-backend testing on your REAL profile (quit other Cinna apps; back up first)
	npx electron-vite build
	node scripts/live-backend/ctl.mjs

live-flow: ## BILLED, manual: the whole flow on your REAL Claude/Codex login, throwaway userData: make live-flow ENGINE=claude|codex [ONLY=a|d|e|s] [DROP_PATH=<dir>] [KEEP=1] CONFIRM=1
	$(call check-engine, [ONLY=a|d|e|s] [DROP_PATH=<dir>] [KEEP=1] CONFIRM=1)
	@test -f out/main/index.js || (echo "no build — run: npx electron-vite build"; exit 2)
	$(STRIP) scripts/live/runtime-flow.mjs $(ENGINE)
# ONLY, DROP_PATH, KEEP and CONFIRM reach the script through make's exported
# command-line variables. Without CONFIRM=1 it asks on a terminal and refuses
# anywhere else; it is never run by CI. Results: scripts/live/results/.

live-login-verify: ## BILLED, manual: login verify lanes B1–B5 (B1 real Claude login; B3/B4 a copy of ~/.codex/auth.json; B5 .env keys), throwaway userData: make live-login-verify LANE=b1|b2|b3|b4|b5[,…] [B5=claude|codex] [B2_FROM=turn] [KEEP=1] [PREFLIGHT=1] CONFIRM=1
	@test -n "$(LANE)" || (echo "usage: make live-login-verify LANE=b1|b2|b3|b4|b5[,…] [B5=claude|codex] [B2_FROM=turn] [KEEP=1] [PREFLIGHT=1] CONFIRM=1"; exit 2)
	@test -f out/main/index.js || (echo "no build — run: npx electron-vite build"; exit 2)
	$(STRIP) scripts/live/login-verify.mjs
# LANE, B5, B2_FROM, KEEP, PREFLIGHT and CONFIRM reach the script through make's
# exported command-line variables. PREFLIGHT=1 sends no prompt and needs no
# CONFIRM; otherwise it asks on a terminal and refuses anywhere else. Prompt
# budgets per lane are in the script's header. Results: scripts/live/results/.

live-help: ## How to drive live-backend tests from a shell
	@echo "source scripts/live-backend/live.sh && live_preflight && live_help"
	@echo "docs: docs/development/live_backend/live_backend.md"
