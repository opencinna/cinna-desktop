import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { NO_AI_SOURCES, type AiSourceDetection, type EngineConnectResult } from '../../../shared/aiSources'
import type { EngineLoginId } from '../../../shared/engine'
import {
  ANTIGRAVITY_AUTH_KEY,
  ANTIGRAVITY_BINARY_KEY,
  CLAUDE_AUTH_KEY,
  CLAUDE_BINARY_KEY,
  CODEX_AUTH_KEY,
  CODEX_BINARY_KEY,
  DEFAULT_RUNTIME_KEY
} from './engineQueryKeys'
import { AGENT_CREDENTIAL_BINDINGS_KEY, LOCAL_AGENTS_KEY } from './useLocalAgents'
import { ENGINE_LOGIN_RUNNING_KEY } from './useLocalTools'

export const ENGINE_CONNECT_RUNNING_KEY = ['engine-connect-running'] as const
export const ENGINE_CONNECT_KEY = ['engine-connect'] as const

/** How often a pending connect is re-asked for its phase. */
export const ENGINE_CONNECT_RUNNING_POLL_MS = 1_000

/**
 * The longest the card list waits for detection before it paints without it.
 *
 * Main primes the runtime facts when the profile is ready, so the ask normally
 * answers in a few milliseconds; the Ollama probe is a loopback request that is
 * refused at once when nothing listens. The cap only bounds a busy main or a
 * firewalled socket. It runs alongside the gate's 300 ms clipboard wait, so the
 * blank placeholder never lasts longer than this.
 */
export const AI_SOURCES_WAIT_MS = 500

/**
 * Which AI sources this machine has, asked **once** and bounded: `settled`
 * turns true when the answer arrives or {@link AI_SOURCES_WAIT_MS} passes,
 * whichever is first. From an answer after that only the engines' "Detected"
 * labels are taken: each fills a slot its card already reserves, so nothing
 * moves. The Ollama card is dropped — a card appearing in a list that is
 * already on screen, under the user's pointer, is the jump ux_rules.md rule 1
 * forbids. A failure reads as nothing detected.
 *
 * The late labels are not a nicety. On a cold first launch of a fresh install
 * (the bare-Mac lane, 2026-11) the facts behind them took longer than the cap,
 * and dropping them whole showed no label on exactly the launch they are for.
 *
 * Asked only while `enabled`; the first enabled render starts it.
 */
export function useBoundedAiSources(enabled: boolean): { settled: boolean; sources: AiSourceDetection } {
  const [state, setState] = useState<{ settled: boolean; sources: AiSourceDetection }>({
    settled: false,
    sources: NO_AI_SOURCES
  })
  // A ref, not the effect's cleanup, guards the single call: StrictMode runs
  // the effect twice, and a cleanup that cancelled the timer would leave the
  // second run nothing to start and the caller waiting for good.
  const asked = useRef(false)
  useEffect(() => {
    if (!enabled || asked.current) return
    asked.current = true
    let inTime = true
    const settle = (sources: AiSourceDetection): void => {
      if (!inTime) return
      inTime = false
      clearTimeout(timer)
      setState({ settled: true, sources })
    }
    const timer = setTimeout(() => settle(NO_AI_SOURCES), AI_SOURCES_WAIT_MS)
    window.api.localTools.aiSources().then(
      (sources) => {
        if (inTime) settle(sources)
        else setState((prev) => ({ settled: true, sources: { ...prev.sources, engines: sources.engines } }))
      },
      () => settle(NO_AI_SOURCES)
    )
  }, [enabled])
  return state
}

/**
 * The connect main is running, and its phase. Asked on mount — a connect
 * outlives the screen that started it — and polled only while one runs (or
 * while this renderer is waiting on one).
 */
export function useEngineConnectRunning(pending: boolean) {
  return useQuery({
    queryKey: ENGINE_CONNECT_RUNNING_KEY,
    queryFn: () => window.api.localTools.engineConnectRunning(),
    refetchInterval: (query) => (pending || query.state.data ? ENGINE_CONNECT_RUNNING_POLL_MS : false)
  })
}

/**
 * Install, sign in and adopt one engine.
 *
 * **What happens when it ends is in the `useMutation` options**, not a
 * `mutate` callback: a sign-in takes minutes in a browser, the screen may be
 * gone by then, and a mutate-level callback would be dropped with it. On
 * `enabled` everything derived from the default runtime is re-read.
 */
export function useEngineConnect() {
  const queryClient = useQueryClient()
  return useMutation<EngineConnectResult, Error, EngineLoginId>({
    mutationKey: ENGINE_CONNECT_KEY,
    mutationFn: (engine) => {
      const result = window.api.localTools.engineConnect(engine)
      // Asked after the connect is queued, so main answers with it running.
      void queryClient.invalidateQueries({ queryKey: ENGINE_CONNECT_RUNNING_KEY })
      return result
    },
    onSuccess: (result) => {
      if (result.outcome !== 'enabled') return
      void queryClient.invalidateQueries({ queryKey: DEFAULT_RUNTIME_KEY })
      void queryClient.invalidateQueries({ queryKey: ['chat-modes'] })
      // A new default mode moves the credential agents on the Default runtime bind to.
      void queryClient.invalidateQueries({ queryKey: AGENT_CREDENTIAL_BINDINGS_KEY })
      void queryClient.invalidateQueries({ queryKey: ['app-settings'] })
      void queryClient.invalidateQueries({ queryKey: LOCAL_AGENTS_KEY })
      void queryClient.invalidateQueries({ queryKey: ['agents'] })
      void queryClient.invalidateQueries({ queryKey: ['local-development-context'] })
    },
    onSettled: () => {
      // A sign-in, or a download, may have happened even when the connect did not finish.
      void queryClient.invalidateQueries({ queryKey: CLAUDE_AUTH_KEY })
      void queryClient.invalidateQueries({ queryKey: CODEX_AUTH_KEY })
      void queryClient.invalidateQueries({ queryKey: ANTIGRAVITY_AUTH_KEY })
      void queryClient.invalidateQueries({ queryKey: CLAUDE_BINARY_KEY })
      void queryClient.invalidateQueries({ queryKey: CODEX_BINARY_KEY })
      void queryClient.invalidateQueries({ queryKey: ANTIGRAVITY_BINARY_KEY })
      void queryClient.invalidateQueries({ queryKey: ENGINE_LOGIN_RUNNING_KEY })
      void queryClient.invalidateQueries({ queryKey: ENGINE_CONNECT_RUNNING_KEY })
    }
  })
}
