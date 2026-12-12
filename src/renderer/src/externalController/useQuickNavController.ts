import { useEffect, useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useChatList } from '../hooks/useChat'
import { useOpenTask } from '../hooks/useTasks'
import { taskListKey } from '../hooks/useTaskList'
import { useChatStore } from '../stores/chat.store'
import { useUIStore, navigate } from '../stores/ui.store'
import type { TaskListSnapshot } from '../../../shared/tasks'
import { sessionItems, taskItems, type QuickNavColumns } from './quickNavModel'
import { createPublisher, derive, type PublisherInput } from './publisher'
import { liveTelemetryOf } from '../../../shared/liveSessions'
import { useSessionTelemetries } from '../hooks/useSessionTelemetry'
import { buildLiveView, rotationSessions, type RotationInput } from './liveEyes'
import { useLiveFeedStore } from './liveFeed'
import { useLiveRotation } from './useLiveRotation'
import { useAttentionCue } from './useAttentionCue'
import { inScrollContext, startControllerRouter, type ControllerRouter, type RouterState } from './router'
import { createScrollDriver, useControllerScrollStore, type ScrollDriver } from './scrollDriver'
import { getTranscriptScroller } from '../components/chat/transcriptScroller'
import {
  getPrimaryControllerLink,
  onPrimaryControllerChange,
  onPrimaryControllerEvent,
  onPrimaryControllerMic,
  onPrimaryControllerScroll,
  primaryControllerCanScroll,
  primaryControllerKinds,
  sendToPrimaryController,
  setControllerFreshSessionState,
  subscribePrimaryControllerPcm,
  useExternalControllerStore
} from './store'
import {
  currentControllerVoiceTarget,
  onControllerDictationEnded,
  onControllerVoiceTargetChange,
  startRecordingMeter,
  useControllerVoiceStore,
  waitForControllerVoiceTarget
} from './voiceBridge'

const ROOT_TASKS = { rootOnly: true } as const

/** The dev/test hook E2E drives Quick Navigation through without a device. */
export interface ExternalControllerTestHook {
  openQuickNav(): void
}

declare global {
  interface Window {
    __cinnaExternalController?: ExternalControllerTestHook
  }
}

/**
 * The external controller's side of the UI, while the experimental API is on:
 * Quick Navigation's columns, the router (controller events and the overlay's
 * keys), the screen publisher and the test hook. Returns what the overlay
 * draws and the router its keys go to.
 */
export function useQuickNavController(): { columns: QuickNavColumns; router: React.RefObject<ControllerRouter | null> } {
  const quickNavOpen = useUIStore((s) => s.quickNavOpen)
  const quickNavColumn = useUIStore((s) => s.quickNavColumn)
  const quickNavIndex = useUIStore((s) => s.quickNavIndex)
  const activeView = useUIStore((s) => s.activeView)
  const activeChatId = useChatStore((s) => s.activeChatId)
  const voice = useControllerVoiceStore()
  const scrollPosition = useControllerScrollStore((s) => s.position)
  const scrollContext = inScrollContext({ activeView, activeChatId, quickNav: { open: quickNavOpen } })
  // With a controller the list is read behind a hidden window too: a run that
  // ends asking must still be heard.
  const controlled = useExternalControllerStore((s) => s.primaryId !== null)
  const { data: chats } = useChatList({ background: controlled })
  // Same cache entry as the Tasks view's roots; read only while the overlay is open.
  const { data: tasks } = useQuery({
    queryKey: taskListKey(ROOT_TASKS),
    queryFn: async (): Promise<TaskListSnapshot> => ({ tasks: await window.api.tasks.list(ROOT_TASKS), refreshed: true }),
    enabled: quickNavOpen,
    refetchInterval: quickNavOpen ? 5_000 : false,
    retry: 1
  })
  const columns = useMemo<QuickNavColumns>(
    () => ({ recent: sessionItems(chats), tasks: taskItems(tasks?.tasks) }),
    [chats, tasks]
  )
  const columnsRef = useRef(columns)
  columnsRef.current = columns
  const openTask = useOpenTask()
  const openTaskRef = useRef(openTask)
  openTaskRef.current = openTask

  // The open session as the screens show it: its title and whether a turn runs.
  const session = useMemo<PublisherInput['session']>(() => {
    if (activeView !== 'chat' || !activeChatId) return null
    const chat = (chats ?? []).find((c) => c.id === activeChatId)
    if (!chat) return null
    return sessionItems([{ ...chat, hiddenFromList: false }])[0] ?? null
  }, [activeView, activeChatId, chats])

  // The open session's transcript, scrolled by the controller: the streamed
  // speed of a scroll-capable one, the fixed up/down step of any other.
  const scrollDriver = useRef<ScrollDriver | null>(null)
  useEffect(() => {
    const scrollTarget = (): HTMLElement | null => {
      const { quickNavOpen: open, activeView: view } = useUIStore.getState()
      const chatId = useChatStore.getState().activeChatId
      if (!chatId || !inScrollContext({ activeView: view, activeChatId: chatId, quickNav: { open } })) return null
      return getTranscriptScroller(chatId)
    }
    const driver = createScrollDriver({
      getTarget: scrollTarget,
      onEdge: () => sendToPrimaryController({ t: 'snd', cue: 'edge' }),
      onPosition: (position) => useControllerScrollStore.setState({ position })
    })
    scrollDriver.current = driver
    const offScroll = onPrimaryControllerScroll((v) => {
      if (scrollTarget()) driver.setSpeed(v)
      else driver.halt()
    })
    const offPrimary = onPrimaryControllerChange(() => driver.halt())
    return () => {
      offScroll()
      offPrimary()
      driver.dispose()
      scrollDriver.current = null
      useControllerScrollStore.setState({ position: null })
    }
  }, [])
  // Leaving the context, or another session opening, stops the scroll and its gauge.
  useEffect(() => {
    scrollDriver.current?.halt()
  }, [scrollContext, activeChatId])

  const router = useRef<ControllerRouter | null>(null)
  useEffect(() => {
    const ui = useUIStore.getState
    const getState = (): RouterState => {
      const { quickNavOpen: open, quickNavColumn: column, quickNavIndex: index, activeView: view } = ui()
      return {
        quickNav: { open, column, index },
        columns: columnsRef.current,
        voice: useControllerVoiceStore.getState().phase,
        activeView: view,
        activeChatId: useChatStore.getState().activeChatId
      }
    }
    const instance = startControllerRouter({
      getState,
      setQuickNavOpen: (open) => ui().setQuickNavOpen(open),
      setQuickNavFocus: (column, index) => ui().setQuickNavFocus(column, index),
      openSession: (chatId) => navigate(() => {
        useChatStore.getState().setActiveChatId(chatId)
        ui().setActiveView('chat')
      }),
      openTask: (taskId) => openTaskRef.current(taskId),
      // The default dashboard: whatever the dashboard view opens on.
      goDashboard: () => ui().setActiveView('dashboard'),
      scrollStep: (direction) => scrollDriver.current?.step(direction),
      send: sendToPrimaryController,
      pcm: { subscribe: subscribePrimaryControllerPcm },
      setVoice: (patch) => useControllerVoiceStore.setState(patch),
      startMeter: () => startRecordingMeter(subscribePrimaryControllerPcm),
      currentTarget: currentControllerVoiceTarget,
      waitForTarget: waitForControllerVoiceTarget,
      onEvent: onPrimaryControllerEvent,
      onMic: onPrimaryControllerMic,
      onPrimaryChange: onPrimaryControllerChange,
      onDictationEnded: onControllerDictationEnded,
      onTargetChange: onControllerVoiceTargetChange
    })
    router.current = instance
    return () => {
      instance.stop()
      router.current = null
    }
  }, [])

  // The live sessions, for the controller's two screens. The feed fills them
  // while a controller is connected; a handshake before that sees none.
  const kinds = useExternalControllerStore(primaryControllerKinds)
  const feed = useLiveFeedStore((s) => s.feed)
  const openChatId = activeView === 'chat' ? activeChatId : null
  useAttentionCue(chats, openChatId)
  // With no link yet the kinds are a default: a first handshake must not be built from it.
  const activeOnly = controlled && !(kinds.includes('gauge') && kinds.includes('where'))
  const rotationInput = useMemo<RotationInput>(
    () => ({ live: feed?.live, chats, agents: feed?.agents, openChatId, limited: feed?.limited, activeOnly }),
    [feed, chats, openChatId, activeOnly]
  )
  const rotation = useMemo(() => rotationSessions(rotationInput), [rotationInput])
  // The active ones' too, so that it is there when one ends. Nothing is read without a controller.
  const telemetry = useSessionTelemetries(feed && !activeOnly ? rotation.map((s) => s.chatId) : [])
  const stored = useMemo(
    () => new Map(Object.entries(telemetry).map(([id, each]) => [id, liveTelemetryOf(each, !!chats?.find((c) => c.id === id)?.vaultId)])),
    [telemetry, chats]
  )
  // Without a controller nothing turns; a first handshake shows the open chat.
  const rotated = useLiveRotation(
    feed ? rotation.map((s) => s.chatId) : [],
    openChatId,
    scrollPosition !== null || quickNavOpen || voice.phase !== 'idle'
  )
  const shownChatId = rotated ?? openChatId
  const live = useMemo(
    () => buildLiveView({
      ...rotationInput,
      stored,
      statuses: feed?.statuses,
      statusesPartial: feed?.statusesPartial,
      shownChatId,
      now: feed?.now ?? Date.now()
    }),
    [feed, chats, rotationInput, stored, shownChatId]
  )

  const input: PublisherInput = {
    quickNav: { open: quickNavOpen, column: quickNavColumn, index: quickNavIndex },
    columns,
    voice: { phase: voice.phase, secs: voice.secs, level: voice.level, notice: voice.notice },
    session,
    scrollContext,
    scrollPosition,
    live,
    kinds
  }
  const inputRef = useRef(input)
  inputRef.current = input
  const state = derive(input)
  const stateKey = JSON.stringify(state)

  const publisher = useRef<ReturnType<typeof createPublisher> | null>(null)
  useEffect(() => {
    const instance = createPublisher(sendToPrimaryController, primaryControllerCanScroll)
    publisher.current = instance
    // A fresh session sends the state itself; when it is the link that just
    // became primary (the same call), it already has everything.
    let freshNow = false
    setControllerFreshSessionState((linkKinds) => {
      const fresh = derive({ ...inputRef.current, kinds: linkKinds })
      // Another link drives the UI: what that one was sent still stands.
      if (getPrimaryControllerLink()) return fresh
      instance.markSent(fresh)
      freshNow = true
      queueMicrotask(() => {
        freshNow = false
      })
      return fresh
    })
    const offPrimary = onPrimaryControllerChange((meta) => {
      if (!freshNow) instance.reset()
      if (meta) instance.publish(derive({ ...inputRef.current, kinds: meta.kinds }))
    })
    return () => {
      offPrimary()
      setControllerFreshSessionState(null)
      instance.dispose()
      publisher.current = null
    }
  }, [])
  useEffect(() => {
    publisher.current?.publish(JSON.parse(stateKey))
  }, [stateKey])

  useEffect(() => {
    window.__cinnaExternalController = { openQuickNav: () => useUIStore.getState().setQuickNavOpen(true) }
    return () => {
      delete window.__cinnaExternalController
    }
  }, [])

  return { columns, router }
}
