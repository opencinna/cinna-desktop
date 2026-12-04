import { create } from 'zustand'
import type { CliCommand } from '../../../shared/cliCommands'

const NONE: readonly CliCommand[] = []

/**
 * Run again on a sent plugin command: the transcript asks, the chat's composer
 * answers. The composer publishes the commands its agent has now (`publish`:
 * plugin and the agent's own `/run:`), so a sent message from before its
 * command was stored still reads as a command card, and a user bubble offers
 * Run again only for a plugin command that would still run; a click files a
 * request (`open`) that the composer of that chat takes and turns into its
 * command form, pre-filled.
 */
interface PluginCommandRunState {
  /** The commands each open chat's composer offers (plugin and `/run:`), by chat id. */
  commandsByChat: Record<string, readonly CliCommand[]>
  /** A Run again waiting for its chat's composer; `seq` makes a repeat click a new request. */
  request: { chatId: string; text: string; seq: number } | null
  publish: (chatId: string, commands: readonly CliCommand[]) => void
  unpublish: (chatId: string) => void
  open: (chatId: string, text: string) => void
  /** The composer took the request. */
  take: (seq: number) => void
}

export const usePluginCommandRunStore = create<PluginCommandRunState>((set, get) => ({
  commandsByChat: {},
  request: null,
  publish: (chatId, commands) => {
    const current = get().commandsByChat[chatId]
    if ((current ?? NONE).length === 0 && commands.length === 0) return
    set((s) => ({ commandsByChat: { ...s.commandsByChat, [chatId]: commands } }))
  },
  unpublish: (chatId) => {
    if (!(chatId in get().commandsByChat)) return
    set((s) => {
      const next = { ...s.commandsByChat }
      delete next[chatId]
      return { commandsByChat: next }
    })
  },
  open: (chatId, text) => set((s) => ({ request: { chatId, text, seq: (s.request?.seq ?? 0) + 1 } })),
  take: (seq) => {
    if (get().request?.seq === seq) set({ request: null })
  }
}))

/** The commands a chat's composer offers now (plugin and `/run:`); empty when none or not mounted. */
export function usePublishedCommands(chatId: string | null): readonly CliCommand[] {
  return usePluginCommandRunStore((s) => (chatId ? s.commandsByChat[chatId] ?? NONE : NONE))
}
