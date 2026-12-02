/**
 * **One click from "this runtime is on the list" to chats and agents running
 * on that subscription** — the Welcome step's and the "Connect Cinna to AI"
 * dialog's Claude, ChatGPT and Antigravity cards.
 *
 * `connect(engine)` is the whole sequence, owned here in main so it finishes
 * even when the screen that started it unmounts:
 *
 * 1. `installing` — ensure the engine's pinned CLI (downloads it when it is
 *    not here yet);
 * 2. `checking` — drop the login probe's cached answer and ask again (a
 *    login a turn saw refused stays refused, and goes to signing in). The
 *    ChatGPT app writes `~/.codex/auth.json`, which our `codex` reads, so a ChatGPT user is
 *    usually signed in already and sees no browser. A saved login is then
 *    **verified** with one real request (`verifyEngineLogin`): `claude auth
 *    status` and `codex login status` read local files only, and answer
 *    "logged in" for a login the server revoked long ago;
 * 3. `signing-in` — when not logged in, or when the verify was refused: the
 *    engine's own in-app login (the same one the agent panel runs;
 *    `local-tools:engine-login-cancel` stops it);
 * 4. adopt — {@link adoptEngine}.
 *
 * Every outcome is data, never a throw: a thrown error's code does not survive
 * IPC. One connect at a time: a second call for the same engine joins the one
 * running, a call for another engine is refused.
 */

import { appSettingsService } from '../appSettingsService'
import { chatModeService } from '../chatModeService'
import { appSettingsRepo } from '../../db/appSettings'
import { runtimeModeDefaults, THEME_COLOR_PRESET_ID } from '../../../shared/chatModeRuntime'
import { getSettingsScopeUserId } from '../../auth/scope'
import { createLogger } from '../../logger/logger'
import { localAgentService } from './localAgentService'
import { antigravityAuthProbe, claudeAuthProbe, codexAuthProbe, engineLogins, verifyEngineLogin } from '../../agents/drivers'
import { antigravityBinaryService, claudeBinaryService, codexBinaryService } from '../../engine/engineBinaryService'
import { ManagedAssetError } from '../../managed/managedAsset'
import { CLAUDE_NOT_INSTALLED } from '../../agents/drivers/acp/acpLaunchers'
import { CODEX_NOT_INSTALLED } from '../../agents/drivers/acp/codexLauncher'
import { ANTIGRAVITY_NOT_INSTALLED } from '../../agents/drivers/acp/antigravityEnv'
import type { EngineLoginVerdict } from '../../agents/drivers/acp/loginVerify'
import { isEngineLoginId, loginFailureLead, type EngineLoginId, type EngineLoginResult } from '../../../shared/engine'
import type { EngineConnectPhase, EngineConnectResult, EngineConnectRunning } from '../../../shared/aiSources'

const logger = createLogger('engine-connect')

/**
 * Make `engine` what chats and agents run on.
 *
 * **The Default runtime** is written through `appSettingsService.set` — the same
 * validated write the Settings picker's `settings:set` makes — followed by the
 * same re-index: `driver_config.launcher` caches the answer per agent row.
 *
 * **Chat modes**, because a chat runs on its mode's engine before the Default
 * runtime: when the effective default mode names a *different* engine
 * explicitly (onboarding's API-key "Default" mode is `opencode`), this engine's
 * runtime mode (Claude Agent / Codex / Antigravity) is starred. Modes an earlier
 * desktop-app offer created are the user's now and are left as they are. A default that names no engine
 * already inherits the Default runtime, and no default at all does too, so
 * both are left alone. An account default that wins because account defaults
 * are prioritized is the account's decision and is left alone as well.
 */
export function adoptEngine(engine: EngineLoginId): void {
  appSettingsService.set('localAgentsDefaultEngine', engine)
  const userId = getSettingsScopeUserId()
  try {
    localAgentService.runtimeDefaultsChanged(userId)
  } catch (err) {
    // As `settings:set`: the setting is stored either way; the next rescan picks the rows up.
    logger.warn('could not re-index agents after adopting an engine', {
      error: err instanceof Error ? err.message : String(err)
    })
  }

  const current = chatModeService.resolveEffectiveDefault()
  if (!current || current.engine == null || current.engine === engine) return
  if (current.managed && appSettingsRepo.get('prioritizeAccountDefaults')) {
    logger.info('an account default chat mode wins; leaving it', { modeId: current.id })
    return
  }

  chatModeService.ensureRuntimeModes(userId)
  const runtimeMode = chatModeService.list(userId).find((mode) => mode.builtinEngine === engine)
  if (!runtimeMode) {
    logger.warn('no runtime mode to make the default', { engine })
    return
  }
  // `update` resets any field it is not given, so the row is passed back whole.
  chatModeService.upsert(userId, {
    id: runtimeMode.id,
    name: runtimeMode.name,
    providerId: runtimeMode.providerId,
    modelId: runtimeMode.modelId,
    engine,
    systemPrompt: runtimeMode.systemPrompt,
    toolPolicy: runtimeMode.toolPolicy,
    complexity: runtimeMode.complexity ?? null,
    mcpProviderIds: runtimeMode.mcpProviderIds ?? [],
    // Becoming the default takes the theme's colour, unless the user picked their own.
    colorPreset: runtimeMode.colorPreset === runtimeModeDefaults(engine).colorPreset ? THEME_COLOR_PRESET_ID : runtimeMode.colorPreset,
    isDefault: true
  })
  logger.info('made the runtime mode the default', { modeId: runtimeMode.id, engine })
}

export interface EngineConnectDeps {
  /** Ensure the pinned CLI; throws with a user-facing message on failure. */
  ensureBinary(engine: EngineLoginId): Promise<void>
  /** Drop the cached login answer and ask again; a refused turn's mark stays (it reads `logged_out`). */
  refreshAuth(engine: EngineLoginId): Promise<{ state: string }>
  /**
   * Prove a saved login with one real request. `rejected` only on the
   * engine's own authentication refusal; a timeout, an offline machine or any
   * other failure is `inconclusive`, which never blocks a connect. Absent in a
   * test double: no verify. Asked only of a login found saved, never right
   * after an in-app sign-in.
   */
  verifyLogin?(engine: EngineLoginId): Promise<EngineLoginVerdict>
  /** The engine's in-app login; never rejects. */
  login(engine: EngineLoginId): Promise<EngineLoginResult>
  adopt(engine: EngineLoginId): void | Promise<void>
}

export interface EngineConnect {
  connect(engine: unknown): Promise<EngineConnectResult>
  running(): EngineConnectRunning | null
}

interface ConnectEntry {
  engine: EngineLoginId
  phase: EngineConnectPhase
  done: Promise<EngineConnectResult>
}

export function createEngineConnect(deps: EngineConnectDeps): EngineConnect {
  let current: ConnectEntry | null = null

  async function run(engine: EngineLoginId, setPhase: (phase: EngineConnectPhase) => void): Promise<EngineConnectResult> {
    setPhase('installing')
    try {
      await deps.ensureBinary(engine)
    } catch (err) {
      return { outcome: 'failed', reason: err instanceof Error ? err.message : String(err) }
    }

    setPhase('checking')
    let state = 'unknown'
    try {
      state = (await deps.refreshAuth(engine)).state
    } catch (err) {
      // An unanswered probe is not a login; the sign-in below settles it.
      logger.warn('login probe failed during connect', {
        engine,
        error: err instanceof Error ? err.message : String(err)
      })
    }

    // **A saved login is not a working one**: the local status commands read a
    // file. Still inside `checking` — the hint there already says what this is.
    if (state === 'logged_in' && deps.verifyLogin) {
      let verdict: EngineLoginVerdict = 'inconclusive'
      try {
        verdict = await deps.verifyLogin(engine)
      } catch (err) {
        logger.warn('login verify failed during connect', { engine, error: err instanceof Error ? err.name : 'unknown' })
      }
      if (verdict === 'rejected') {
        logger.info('a saved login was refused; signing in', { engine })
        state = 'logged_out'
      }
    }

    if (state !== 'logged_in') {
      setPhase('signing-in')
      const login = await deps.login(engine)
      if (login.outcome === 'cancelled') return { outcome: 'cancelled' }
      if (login.outcome !== 'logged_in') {
        return { outcome: 'failed', reason: loginFailureLead(login) ?? "Sign-in didn't finish." }
      }
    }

    try {
      await deps.adopt(engine)
    } catch (err) {
      return { outcome: 'failed', reason: err instanceof Error ? err.message : String(err) }
    }
    return { outcome: 'enabled' }
  }

  return {
    connect(engine) {
      if (!isEngineLoginId(engine)) return Promise.resolve({ outcome: 'failed', reason: 'Unknown runtime.' })
      if (current) {
        if (current.engine === engine) return current.done
        return Promise.resolve({ outcome: 'failed', reason: 'Another runtime is being set up. Try again when it finishes.' })
      }
      const entry: ConnectEntry = { engine, phase: 'installing', done: Promise.resolve({ outcome: 'failed' }) }
      current = entry
      entry.done = run(engine, (phase) => {
        entry.phase = phase
      })
        .catch((err: unknown): EngineConnectResult => ({
          outcome: 'failed',
          reason: err instanceof Error ? err.message : String(err)
        }))
        .then((result) => {
          logger.info('engine connect finished', { engine, outcome: result.outcome })
          return result
        })
        .finally(() => {
          if (current === entry) current = null
        })
      return entry.done
    },

    running() {
      return current ? { engine: current.engine, phase: current.phase } : null
    }
  }
}

const BINARY: Record<EngineLoginId, { service: typeof claudeBinaryService; notInstalled: string }> = {
  claude: { service: claudeBinaryService, notInstalled: CLAUDE_NOT_INSTALLED },
  codex: { service: codexBinaryService, notInstalled: CODEX_NOT_INSTALLED },
  antigravity: { service: antigravityBinaryService, notInstalled: ANTIGRAVITY_NOT_INSTALLED }
}

const AUTH_PROBE: Record<EngineLoginId, typeof claudeAuthProbe | typeof codexAuthProbe | typeof antigravityAuthProbe> = {
  claude: claudeAuthProbe,
  codex: codexAuthProbe,
  antigravity: antigravityAuthProbe
}

/** The production wiring: the pinned binaries, the shared probes and logins the agent panel uses. */
export const engineConnectService: EngineConnect = createEngineConnect({
  ensureBinary: async (engine) => {
    try {
      await BINARY[engine].service.ensure()
    } catch (err) {
      throw new Error(err instanceof ManagedAssetError ? err.message : BINARY[engine].notInstalled)
    }
  },
  refreshAuth: (engine) => {
    const probe = AUTH_PROBE[engine]
    // A login a turn saw refused stays refused: the connect then goes straight
    // to signing in. Cleared here, an offline verify (inconclusive) would adopt
    // the dead login and turn it green again. The sign-in clears the mark.
    if ('markRejected' in probe) probe.invalidate({ keepRejected: true })
    else probe.invalidate()
    return probe.refresh()
  },
  verifyLogin: (engine) => verifyEngineLogin(getSettingsScopeUserId(), engine),
  login: (engine) => engineLogins[engine].start(),
  adopt: adoptEngine
})
