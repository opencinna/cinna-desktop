/**
 * Splits a chat's messages into the agent turns a live spec counts.
 *
 * A turn starts with the person's message or with a `[Cinna]` continuation (a
 * `cinna_notice` part of kind `capability_proposal`). The `building_mode` status
 * line the app saves mid-turn also carries a `cinna_notice` part, but it is not a
 * turn: counting it as one made a finished first turn read as "running" for the
 * four minutes the spec waited (B1 run 2).
 */
export interface TurnMessage {
  role: string
  content: string
  toolName?: string | null
  parts?: unknown
}

export interface ChatTurns {
  turns: number
  answers: string[]
  errors: string[]
  tools: string[]
}

/** A notice part that starts a turn: any notice but the building-mode status line. */
export function startsTurnNotice(parts: unknown): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false
  const first = parts[0] as { kind?: string; notice?: { kind?: string } }
  return first.kind === 'cinna_notice' && first.notice?.kind !== 'building_mode'
}

export function chatTurns(messages: TurnMessage[]): ChatTurns {
  let turn = -1
  const answers: string[] = []
  const errors: string[] = []
  const tools: string[] = []
  for (const m of messages) {
    if (m.role === 'user' || startsTurnNotice(m.parts)) {
      turn += 1
      answers.push('')
      continue
    }
    if (turn < 0) continue
    if (m.role === 'assistant') answers[turn] = `${answers[turn]}\n${m.content}`.trim()
    if (m.role === 'tool_call' && m.toolName) tools.push(`${turn + 1}:${m.toolName}`)
    if (m.role === 'error') errors.push(`${turn + 1}: ${m.content.slice(0, 400)}`)
  }
  return { turns: answers.length, answers, errors, tools }
}
