/**
 * The command a user message was sent with, between the IPC boundary that
 * validated it and the moment the message becomes a row.
 *
 * A user row is saved on several paths (a started turn, a queued message sent
 * later, a mid-turn message saved with the turn, a late one saved on its own),
 * so the command is not threaded through each: `run:start` / `run:send`
 * remember it here and `messageRepo.saveUser` takes it when it saves a row of
 * the same chat with the same (trimmed) text. In memory only: a message that
 * outlives the app (it does not — the queue is in memory too) would simply
 * render without its card metadata.
 *
 * Pure module state, no Electron: part of the Hub core.
 */
import { sanitizeSentCommand, type CliCommand } from '../../shared/cliCommands'
import type { RunSendPayload } from '../../shared/ipcPayloads'

/** Commands remembered per chat; the oldest is dropped past this. */
export const SENT_COMMANDS_PER_CHAT = 16
/** Chats remembered; the least recently touched is dropped past this. */
export const SENT_COMMAND_CHATS = 64

interface Entry {
  content: string
  command: CliCommand
}

// A Map iterates in insertion order: re-inserting a chat makes it the most recent.
const byChat = new Map<string, Entry[]>()

/** Remember the command `content` was sent with in `chatId`, until a row of that text takes it. */
export function rememberSentCommand(chatId: string, content: string, command: CliCommand): void {
  const entries = byChat.get(chatId) ?? []
  byChat.delete(chatId)
  entries.push({ content: content.trim(), command })
  if (entries.length > SENT_COMMANDS_PER_CHAT) entries.splice(0, entries.length - SENT_COMMANDS_PER_CHAT)
  byChat.set(chatId, entries)
  while (byChat.size > SENT_COMMAND_CHATS) {
    const oldest = byChat.keys().next().value
    if (oldest === undefined) break
    byChat.delete(oldest)
  }
}

/** The oldest command remembered for this chat and text, removed; null when none. */
export function takeSentCommand(chatId: string, content: string): CliCommand | null {
  const entries = byChat.get(chatId)
  if (!entries) return null
  const text = content.trim()
  const index = entries.findIndex((entry) => entry.content === text)
  if (index < 0) return null
  const [entry] = entries.splice(index, 1)
  if (!entries.length) byChat.delete(chatId)
  return entry.command
}

/**
 * Drop the oldest command remembered for this chat and text: the send ended
 * without a user row (refused, taken back, removed, edited), so a later
 * identical message must not inherit it.
 */
export function forgetSentCommand(chatId: string, content: string): void {
  takeSentCommand(chatId, content)
}

/**
 * The renderer's `command` (the `/` entry the composer sent this text with),
 * validated and remembered for the user row the message becomes
 * (`messageRepo.saveUser` takes it); dropped when it does not hold up. The
 * payload comes back without it: nothing past this point reads it.
 */
export function rememberCommandOf(payload: RunSendPayload): RunSendPayload {
  if (!payload || typeof payload !== 'object' || !('command' in payload)) return payload
  const { command, ...rest } = payload
  if (typeof rest.chatId === 'string' && typeof rest.content === 'string') {
    const sent = sanitizeSentCommand(command, rest.content)
    if (sent) rememberSentCommand(rest.chatId, rest.content, sent)
  }
  return rest
}

/** Tests only: forget everything. */
export function clearSentCommands(): void {
  byChat.clear()
}
