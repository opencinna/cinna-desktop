import { desc, eq, inArray } from 'drizzle-orm'
import { getDb } from './client'
import { chats, sessionTelemetry } from './schema'
import type { SessionTelemetry } from '../../shared/sessionTelemetry'

/** One JSON document per chat: the last known telemetry of its agent session. */
export const sessionTelemetryRepo = {
  get(chatId: string): SessionTelemetry | null {
    const row = getDb().select({ json: sessionTelemetry.json }).from(sessionTelemetry)
      .where(eq(sessionTelemetry.chatId, chatId)).get()
    return row?.json ?? null
  },
  /** The most recently updated rows of chats these users own, newest first. */
  listRecent(owners: readonly string[], limit: number): SessionTelemetry[] {
    if (owners.length === 0) return []
    return getDb().select({ json: sessionTelemetry.json }).from(sessionTelemetry)
      .innerJoin(chats, eq(chats.id, sessionTelemetry.chatId))
      .where(inArray(chats.userId, [...owners]))
      .orderBy(desc(sessionTelemetry.updatedAt)).limit(limit).all().map((row) => row.json)
  },
  save(telemetry: SessionTelemetry): void {
    const updatedAt = new Date(telemetry.updatedAt)
    getDb().insert(sessionTelemetry).values({ chatId: telemetry.chatId, json: telemetry, updatedAt })
      .onConflictDoUpdate({ target: sessionTelemetry.chatId, set: { json: telemetry, updatedAt } }).run()
  },
  delete(chatId: string): void {
    getDb().delete(sessionTelemetry).where(eq(sessionTelemetry.chatId, chatId)).run()
  }
}
