import { useEffect } from 'react'
import { useChatStore } from '../stores/chat.store'
import { useUIStore, navigate } from '../stores/ui.store'
import type { NotificationOpenChat } from '../../../shared/desktopNotifications'

/**
 * Answers a click on an OS desktop notification: main has raised the window
 * and names the chat whose turn stopped; open it, as the sidebar does. A
 * task's chat is hidden from the list and opens by id all the same.
 *
 * Mount once, in the main window only.
 */
export function useNotificationOpenChat(): void {
  const setActiveChatId = useChatStore((s) => s.setActiveChatId)
  const setActiveView = useUIStore((s) => s.setActiveView)
  const setLogsOpen = useUIStore((s) => s.setLogsOpen)
  const setAgentStatusOpen = useUIStore((s) => s.setAgentStatusOpen)
  const setAgentStatusDetailId = useUIStore((s) => s.setAgentStatusDetailId)

  useEffect(() => {
    const open = (chatId: string): void => {
      // Clear any open overlay so the chat is not left hidden underneath. One
      // navigation, so a page's leave guard holds the chat with the view.
      navigate(() => {
        setLogsOpen(false)
        setAgentStatusOpen(false)
        setAgentStatusDetailId(null)
        setActiveChatId(chatId)
        setActiveView('chat')
      })
    }
    // Main keeps a clicked chat until a renderer takes it: a click that
    // recreated the window, or landed before this shell mounted, was pushed to
    // nobody. Taken on mount, and on every push so a delivered click does not
    // reopen at the next mount. Opened even if this effect was torn down
    // meanwhile (a StrictMode remount): taking it cleared it, so nobody else will.
    // A message's notification opens the Inbox, where it waits.
    const openTarget = (target: NotificationOpenChat): void => {
      if (target.view === 'inbox') {
        navigate(() => {
          setLogsOpen(false)
          setAgentStatusOpen(false)
          setAgentStatusDetailId(null)
          setActiveView('inbox')
        })
      } else if (target.chatId) open(target.chatId)
    }
    const takePending = (): void => {
      void window.api.notifications.takePendingOpenChat().then((pending) => {
        if (pending) openTarget(pending)
      }).catch(() => { /* nothing to open */ })
    }
    const unsubscribe = window.api.notifications.onOpenChat((target) => {
      openTarget(target)
      takePending()
    })
    takePending()
    return unsubscribe
  }, [setActiveChatId, setActiveView, setLogsOpen, setAgentStatusOpen, setAgentStatusDetailId])
}
