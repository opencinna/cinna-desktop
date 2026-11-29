import { useEffect, useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useChatList } from '../hooks/useChat'
import { useOpenTask } from '../hooks/useTasks'
import { taskListKey } from '../hooks/useTaskList'
import { useChatStore } from '../stores/chat.store'
import { useUIStore } from '../stores/ui.store'
import type { TaskListSnapshot } from '../../../shared/tasks'
import { sessionItems, taskItems, type QuickNavColumns } from './quickNavModel'
import { createPublisher, derive, type PublisherInput } from './publisher'
import { startControllerRouter, type ControllerRouter, type RouterState } from './router'
import {
  onPrimaryControllerChange,
  onPrimaryControllerEvent,
  onPrimaryControllerMic,
  sendToPrimaryController,
  setControllerFreshSessionState,
  subscribePrimaryControllerPcm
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
  const { data: chats } = useChatList()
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
      openSession: (chatId) => {
        useChatStore.getState().setActiveChatId(chatId)
        ui().setActiveView('chat')
      },
      openTask: (taskId) => openTaskRef.current(taskId),
      // The default dashboard: whatever the dashboard view opens on.
      goDashboard: () => ui().setActiveView('dashboard'),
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

  const input: PublisherInput = {
    quickNav: { open: quickNavOpen, column: quickNavColumn, index: quickNavIndex },
    columns,
    voice: { phase: voice.phase, secs: voice.secs, level: voice.level, notice: voice.notice },
    session
  }
  const inputRef = useRef(input)
  inputRef.current = input
  const state = derive(input)
  const stateKey = JSON.stringify(state)

  const publisher = useRef<ReturnType<typeof createPublisher> | null>(null)
  useEffect(() => {
    const instance = createPublisher(sendToPrimaryController)
    publisher.current = instance
    // A fresh session sends the state itself; when it is the link that just
    // became primary (the same call), it already has everything.
    let freshNow = false
    setControllerFreshSessionState(() => {
      const fresh = derive(inputRef.current)
      instance.markSent(fresh)
      freshNow = true
      queueMicrotask(() => {
        freshNow = false
      })
      return fresh
    })
    const offPrimary = onPrimaryControllerChange((meta) => {
      if (!freshNow) instance.reset()
      if (meta) instance.publish(derive(inputRef.current))
    })
    return () => {
      offPrimary()
      setControllerFreshSessionState(null)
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
