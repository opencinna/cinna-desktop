/**
 * **Which AI sources this machine already has**, for the "Detected" labels on
 * the Welcome step's cards and the Ollama card that shows only when one runs.
 *
 * ## Cheap facts only
 *
 * A runtime is *detected* when any one of these holds:
 *
 * - its vendor desktop app is installed (`desktopAppsService`: Claude Desktop
 *   for `claude`, ChatGPT for `codex`; macOS only, the bundle's own
 *   `Info.plist`);
 * - its pinned or Settings binary is on disk (the binary service's `peek`,
 *   which never downloads);
 * - for `claude` and `codex`, the CLI is on PATH (the tool detection pass
 *   startup already runs).
 *
 * Never a login probe (`claude auth status` is a process that polls), nothing
 * under `~/Library`, no Keychain, no `mdfind`: a macOS privacy dialog at first
 * launch is exactly what the bare-Mac check fails on. Antigravity has neither a
 * desktop app here nor a PATH form, so only its binary counts.
 *
 * Ollama is detected when `ollamaService.detect(host)` finds one answering with
 * at least one model and no credential exists for its host yet — the same offer
 * Settings makes, plus the model check, since an Ollama with nothing pulled
 * cannot answer a chat. Only **loopback** hosts are probed: an `OLLAMA_HOST`
 * naming a LAN address is skipped, because a request to it from a first launch
 * can raise the macOS Local Network prompt. Settings' Add Ollama still reaches it.
 *
 * ## Primed early, asked late
 *
 * The Welcome step holds a blank placeholder for a few hundred milliseconds at
 * most while it waits for this answer, and drops a late one. So the runtime
 * facts are {@link aiSourceDetectionService.prime primed} as soon as a profile
 * is ready, well before the renderer asks; every source they read memoizes its
 * own answer, so the ask joins work already done. Ollama is a loopback HTTP
 * probe and is asked only when the screen asks — never on app start.
 *
 * Never rejects: a failed fact reads as not detected.
 */

import type { AiSourceDetection } from '../../../shared/aiSources'
import type { DetectedDesktopApp } from '../../../shared/desktopApps'
import type { EngineBinaryState, EngineLoginId } from '../../../shared/engine'
import type { DetectedTool } from '../../../shared/localTools'
import { createLogger } from '../../logger/logger'
import { desktopAppsService } from './desktopAppsService'
import { toolDetectionService } from './toolDetectionService'
import { antigravityBinaryService, claudeBinaryService, codexBinaryService } from '../../engine/engineBinaryService'
import { ollamaService, type OllamaDetection } from '../ollamaService'
import { OLLAMA_DEFAULT_HOST, normaliseOllamaHost } from '../../../shared/credentials'

const logger = createLogger('ai-sources')

export interface AiSourceDetectionDeps {
  desktopApps(): Promise<DetectedDesktopApp[]>
  tools(): Promise<DetectedTool[]>
  /** The binary's state after a look that never downloads. */
  peek(engine: EngineLoginId): Promise<EngineBinaryState>
  /** The Ollama hosts worth trying, best first (`OLLAMA_HOST`, then the default). */
  ollamaHosts(): string[]
  /** Probe exactly this host. */
  ollama(host: string): Promise<OllamaDetection>
}

export interface AiSourceDetector {
  /** Start the runtime facts without waiting for them. */
  prime(): void
  detect(): Promise<AiSourceDetection>
}

/** Which PATH tool stands for an engine; Antigravity has none. */
const PATH_TOOL: Record<EngineLoginId, string | null> = { claude: 'claude', codex: 'codex', antigravity: null }

/**
 * A host on this machine: `localhost`, `127.0.0.0/8` or `::1`. Anything else
 * is a network request macOS may gate behind its Local Network prompt.
 */
export function isLoopbackHost(host: string): boolean {
  let hostname: string
  try {
    hostname = new URL(host).hostname.toLowerCase()
  } catch {
    return false
  }
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  )
}

function quiet<T>(what: string, promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch((err: unknown) => {
    logger.warn(`could not read ${what}`, { error: err instanceof Error ? err.message : String(err) })
    return fallback
  })
}

export function createAiSourceDetection(deps: AiSourceDetectionDeps): AiSourceDetector {
  const engines = async (): Promise<AiSourceDetection['engines']> => {
    const peek = (engine: EngineLoginId): Promise<EngineBinaryState> =>
      quiet(`the ${engine} binary`, Promise.resolve().then(() => deps.peek(engine)), { state: 'unresolved' } as EngineBinaryState)
    const [apps, tools, claude, codex, antigravity] = await Promise.all([
      quiet('desktop apps', Promise.resolve().then(() => deps.desktopApps()), [] as DetectedDesktopApp[]),
      quiet('local tools', Promise.resolve().then(() => deps.tools()), [] as DetectedTool[]),
      peek('claude'),
      peek('codex'),
      peek('antigravity')
    ])
    const binary: Record<EngineLoginId, EngineBinaryState> = { claude, codex, antigravity }
    const detected = (engine: EngineLoginId): boolean => {
      const tool = PATH_TOOL[engine]
      return (
        apps.some((app) => app.engine === engine) ||
        binary[engine].state === 'ready' ||
        (tool !== null && tools.some((candidate) => candidate.id === tool && candidate.available))
      )
    }
    return {
      claude: { detected: detected('claude') },
      codex: { detected: detected('codex') },
      antigravity: { detected: detected('antigravity') }
    }
  }

  const ollama = async (): Promise<AiSourceDetection['ollama']> => {
    const hosts = await quiet('Ollama hosts', Promise.resolve().then(() => deps.ollamaHosts()), [] as string[])
    let found: OllamaDetection | null = null
    for (const host of hosts.filter(isLoopbackHost)) {
      found = await quiet('Ollama', Promise.resolve().then(() => deps.ollama(host)), null)
      if (found?.running) break
    }
    const detected = !!found && found.running && found.models.length > 0 && !found.alreadyConfigured
    if (!detected || !found) return { detected: false, host: null, model: null }
    return { detected: true, host: found.host, model: found.models[0]?.id ?? null }
  }

  return {
    prime() {
      void engines()
    },
    async detect() {
      const [engineFacts, ollamaFacts] = await Promise.all([engines(), ollama()])
      return { engines: engineFacts, ollama: ollamaFacts }
    }
  }
}

const BINARY: Record<EngineLoginId, { peek(): Promise<EngineBinaryState> }> = {
  claude: claudeBinaryService,
  codex: codexBinaryService,
  antigravity: antigravityBinaryService
}

export const aiSourceDetectionService: AiSourceDetector = createAiSourceDetection({
  desktopApps: () => desktopAppsService.list(),
  tools: () => toolDetectionService.list(),
  peek: (engine) => BINARY[engine].peek(),
  ollamaHosts: () => {
    const fromEnv = normaliseOllamaHost(process.env.OLLAMA_HOST)
    return fromEnv && fromEnv !== OLLAMA_DEFAULT_HOST ? [fromEnv, OLLAMA_DEFAULT_HOST] : [OLLAMA_DEFAULT_HOST]
  },
  ollama: (host) => ollamaService.detect(host)
})
