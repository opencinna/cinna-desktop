import { and, desc, eq, or } from 'drizzle-orm'
import { getDb } from './client'
import { messageSupport, userMessageOrigins } from './schema'

/** What is kept of a supported messages answer: the instance's name. */
export interface RememberedMessageSupport {
  instanceName?: string
}

/**
 * The last supported messages answer per (profile, server), so a relaunch
 * offers `messages_send` before core has answered again. A definite "no
 * messages" forgets it. See `migrations/user-messages.ts`.
 */
export const messageSupportRepo = {
  get(profileUserId: string, serverUrl: string): RememberedMessageSupport | null {
    const row = getDb()
      .select()
      .from(messageSupport)
      .where(and(eq(messageSupport.profileUserId, profileUserId), eq(messageSupport.serverUrl, serverUrl)))
      .get()
    if (!row) return null
    return row.instanceName ? { instanceName: row.instanceName } : {}
  },

  set(profileUserId: string, serverUrl: string, support: RememberedMessageSupport): void {
    const values = { instanceName: support.instanceName ?? null, updatedAt: new Date() }
    getDb()
      .insert(messageSupport)
      .values({ profileUserId, serverUrl, ...values })
      .onConflictDoUpdate({ target: [messageSupport.profileUserId, messageSupport.serverUrl], set: values })
      .run()
  },

  forget(profileUserId: string, serverUrl: string): void {
    getDb()
      .delete(messageSupport)
      .where(and(eq(messageSupport.profileUserId, profileUserId), eq(messageSupport.serverUrl, serverUrl)))
      .run()
  }
}

/**
 * The chat each sent message came from, local only: a reply in the Inbox
 * (part B) links back to it. Written on every successful send from a chat.
 */
export const userMessageOriginRepo = {
  record(userId: string, input: { messageId: string; threadId: string | null; chatId: string }): void {
    getDb()
      .insert(userMessageOrigins)
      .values({ userId, messageId: input.messageId, threadId: input.threadId, chatId: input.chatId, createdAt: Date.now() })
      .onConflictDoNothing()
      .run()
  },

  /**
   * The chat a message — or the newest message of a thread — was sent from,
   * by this user from this computer; null when none was.
   */
  originChatFor(userId: string, threadOrMessageId: string): string | null {
    const row = getDb()
      .select({ chatId: userMessageOrigins.chatId })
      .from(userMessageOrigins)
      .where(and(eq(userMessageOrigins.userId, userId), or(eq(userMessageOrigins.messageId, threadOrMessageId), eq(userMessageOrigins.threadId, threadOrMessageId))))
      .orderBy(desc(userMessageOrigins.createdAt))
      .get()
    return row?.chatId ?? null
  }
}
