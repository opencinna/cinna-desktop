import { useEffect, useState } from 'react'
import { hasWorkingRuntime, settledByCredential } from '../../../shared/desktopApps'
import { isCredentialActive } from '../../../shared/credentials'
import { useAntigravityBinary, useClaudeBinary, useCodexBinary, useDefaultRuntime } from './useEngine'
import { useAntigravityAuth, useClaudeAuth, useCodexAuth, useLocalTools } from './useLocalTools'
import { useProviders } from './useProviders'

export interface WorkingRuntimeFacts {
  /** Every fact the answer needs has an answer. Until then `working` means nothing. */
  known: boolean
  /** Something chats and agents can run on works on this machine (`hasWorkingRuntime`). */
  working: boolean
  /**
   * One of those facts is being re-read right now — after a connect, a
   * sign-in or a key save invalidated it. The answer may be about to change.
   */
  refreshing: boolean
}

/**
 * **Whether this machine has something that runs**, from the same facts in
 * every surface that asks: the no-connection notice on the new-chat screen and
 * the first-agent redirect at the end of first run. One copy, so the two never
 * disagree about the same machine.
 *
 * The facts are the Default runtime, the credentials, and — unless OpenCode
 * with a credential has settled it — all three login probes, all three binary
 * states and the PATH tools. OpenCode with a credential settles it without
 * asking a CLI anything; only otherwise are the logins probed, since
 * `claude auth status` is a process and it polls while signed out. And once
 * the answer is known and `working` — one engine signed in is enough — the
 * signed-out engines' probes stop polling (focus still re-reads them); they
 * resume the moment the answer stops being `working`.
 */
export function useWorkingRuntime(): WorkingRuntimeFacts {
  const defaultRuntime = useDefaultRuntime()
  const providers = useProviders()
  const hasActiveCredential = providers.data?.some(isCredentialActive) ?? false
  const runtime = defaultRuntime.data
  const needsCli = !!runtime && providers.isSuccess && !settledByCredential(runtime.engine, hasActiveCredential)
  // From the last answer: an effect below sets it, so a change takes one render.
  const [settledWorking, setSettledWorking] = useState(false)
  const poll = !settledWorking
  const claudeAuth = useClaudeAuth({ enabled: needsCli, poll })
  const codexAuth = useCodexAuth({ enabled: needsCli, poll })
  const antigravityAuth = useAntigravityAuth({ enabled: needsCli, poll })
  const claudeBinary = useClaudeBinary({ enabled: needsCli })
  const codexBinary = useCodexBinary({ enabled: needsCli })
  const antigravityBinary = useAntigravityBinary({ enabled: needsCli })
  // A user's own `claude`/`codex` on PATH at another version than the pin is
  // not the binary the probe asks, yet its login is the one the pin would use.
  const tools = useLocalTools()

  const cliQueries = [claudeAuth, codexAuth, antigravityAuth, claudeBinary, codexBinary, antigravityBinary, tools]
  // Only the facts the answer reads count: a probe that is not asked is not news.
  const refreshing =
    defaultRuntime.isFetching || providers.isFetching || (needsCli && cliQueries.some((query) => query.isFetching))

  const facts = ((): { known: boolean; working: boolean } => {
    if (!runtime || !providers.isSuccess) return { known: false, working: false }
    if (!needsCli) return { known: true, working: true }
    if (
      !claudeAuth.data || !codexAuth.data || !antigravityAuth.data ||
      !claudeBinary.data || !codexBinary.data || !antigravityBinary.data || !tools.data
    ) return { known: false, working: false }
    const onPath = (id: 'claude' | 'codex'): boolean => tools.data?.some((tool) => tool.id === id && tool.available) ?? false
    const working = hasWorkingRuntime({
      defaultEngine: runtime.engine,
      hasActiveCredential,
      cli: {
        claude: { auth: claudeAuth.data.state, installed: claudeBinary.data.state === 'ready' || onPath('claude') },
        codex: { auth: codexAuth.data.state, installed: codexBinary.data.state === 'ready' || onPath('codex') },
        // No PATH form: the server Cinna downloads is the only copy there is.
        antigravity: { auth: antigravityAuth.data.state, installed: antigravityBinary.data.state === 'ready' }
      }
    })
    return { known: true, working }
  })()
  const quiet = facts.known && facts.working
  useEffect(() => {
    setSettledWorking(quiet)
  }, [quiet])
  return { ...facts, refreshing }
}
