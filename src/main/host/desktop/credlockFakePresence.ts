/**
 * The Credentials Lock test hook (`CINNA_CREDLOCK_FAKE=1`, honoured only in an unpackaged
 * build, like `CINNA_VAULT_FAKE`): presence never raises a real prompt. Each prompt is
 * appended as `{"reason", "at"}` to `<userData>/credlock-fake-prompts.jsonl` and answered
 * from `<userData>/credlock-fake.json` — `{"answer": "approve" | "deny" | "hang"}`, read
 * again on every prompt; a missing or unreadable file is `deny`, and `hang` never answers
 * (as a sheet nobody looks at). `CINNA_CREDLOCK_FAKE_HOLD_MS` shortens the broker's hold.
 *
 * No Electron import: the caller passes the userData getter, so unit tests use it as is.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeHost } from '../runtimeHost'

export const CREDLOCK_FAKE_PROMPTS_FILE = 'credlock-fake-prompts.jsonl'
export const CREDLOCK_FAKE_ANSWER_FILE = 'credlock-fake.json'

export function createFakePresence(userData: () => string, env: Record<string, string | undefined> = process.env): NonNullable<RuntimeHost['presence']> {
  const hold = Number(env['CINNA_CREDLOCK_FAKE_HOLD_MS'])
  return {
    method: process.platform === 'darwin' ? 'system' : 'in-app',
    ...(Number.isFinite(hold) && hold > 0 ? { holdMs: Math.trunc(hold) } : {}),
    prompt(reason: string): Promise<boolean> {
      const dir = userData()
      try { appendFileSync(join(dir, CREDLOCK_FAKE_PROMPTS_FILE), `${JSON.stringify({ reason, at: Date.now() })}\n`) } catch { /* the answer still counts */ }
      let answer: unknown = 'deny'
      try { answer = (JSON.parse(readFileSync(join(dir, CREDLOCK_FAKE_ANSWER_FILE), 'utf8')) as { answer?: unknown }).answer } catch { answer = 'deny' }
      if (answer === 'hang') return new Promise<boolean>(() => {})
      return Promise.resolve(answer === 'approve')
    }
  }
}
