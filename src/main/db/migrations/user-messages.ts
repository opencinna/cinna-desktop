import type Database from 'better-sqlite3'
import { hasColumn } from './helpers'

/**
 * User messages (part A):
 *
 * * `chats.opened_message_id` — the core message opened in this chat, or
 *   null. Every existing chat opened none.
 * * `message_support` — the last *supported* answer to "can this profile send
 *   messages?" per (profile, server), so a relaunch offers `messages_send`
 *   before core answers again; a definite "no messages" deletes the row.
 * * `user_message_origins` — the chat each sent message came from, local
 *   only, keyed by (user, message id); a reply finds its way back by message
 *   or thread id.
 *
 * A nullable column and creation only, no DML. After `users` and `chats`.
 */
export function migrateUserMessages(sqlite: Database.Database): void {
  if (!hasColumn(sqlite, 'chats', 'opened_message_id')) {
    sqlite.exec('ALTER TABLE chats ADD COLUMN opened_message_id TEXT')
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS message_support (
      profile_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      server_url TEXT NOT NULL,
      instance_name TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (profile_user_id, server_url)
    );
    CREATE TABLE IF NOT EXISTS user_message_origins (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      thread_id TEXT,
      chat_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS user_message_origins_thread ON user_message_origins (user_id, thread_id);
  `)
}
