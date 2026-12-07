import { Bell, BellOff, MessageCircle, RefreshCw } from 'lucide-react'
import { CONTEXT_MENU_ITEM as ITEM, ContextMenu, useContextMenuAction } from '../ui/ContextMenu'

interface AgentStatusCardMenuProps {
  x: number
  y: number
  anchor: HTMLElement | null
  name: string
  refreshDescription: string
  /** As it was when the menu opened, so the label does not flip while it closes. */
  muted: boolean
  refreshing: boolean
  onStartChat: () => void
  onRefresh: () => void
  onSetMuted: (muted: boolean) => Promise<unknown>
  onClose: () => void
}

/** A status card's right-click menu. */
export function AgentStatusCardMenu({
  x, y, anchor, name, refreshDescription, muted, refreshing, onStartChat, onRefresh, onSetMuted, onClose
}: AgentStatusCardMenuProps): React.JSX.Element {
  const { error, run } = useContextMenuAction(onClose)
  const pick = (action: () => void): void => {
    onClose()
    action()
  }
  return (
    <ContextMenu x={x} y={y} anchor={anchor} label={`Status of ${name}`} error={error} onClose={onClose}>
      <button type="button" role="menuitem" className={ITEM} onClick={() => pick(onStartChat)}>
        <MessageCircle size={12} aria-hidden="true" />Start chat
      </button>
      <button type="button" role="menuitem" className={ITEM} disabled={refreshing} title={refreshDescription}
        onClick={() => pick(onRefresh)}>
        <RefreshCw size={12} aria-hidden="true" />Refresh
      </button>
      <div role="separator" className="my-1 border-t border-[var(--color-border)]" />
      <button type="button" role="menuitem" className={ITEM}
        onClick={() => void run(() => onSetMuted(!muted), 'Could not change mute.')}>
        {muted ? <Bell size={12} aria-hidden="true" /> : <BellOff size={12} aria-hidden="true" />}
        {muted ? 'Unmute' : 'Mute'}
      </button>
    </ContextMenu>
  )
}
