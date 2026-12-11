import { ARTIFACT_APPROVAL_PREFIX } from '../../shared/artifacts'
import { MESSAGE_APPROVAL_PREFIX } from '../../shared/messages'
import type { RunEvent } from '../../shared/runEvents'

/** Whether a running turn waits for the user to answer its agent's question, read from its own events. */
export interface OpenQuestions {
  track(event: RunEvent): void
  readonly any: boolean
}

/**
 * Only questions the turn itself is parked on (`reply`). A nested agent's
 * question is a `next_message` ask (`nestedAgentTurn`), which parks nothing.
 * A permission ask is a decision typed text does not make, and so is the
 * artifact Publish card and the message Send card, though their events are
 * questions.
 */
export function createOpenQuestions(): OpenQuestions {
  const open = new Set<string>()
  return {
    track(event) {
      if (event.type === 'input_resolved') open.delete(event.requestId)
      else if (event.type === 'needs_input' && event.resume === 'reply' && event.request.kind === 'question' &&
        !event.requestId.startsWith(ARTIFACT_APPROVAL_PREFIX) && !event.requestId.startsWith(MESSAGE_APPROVAL_PREFIX)) open.add(event.requestId)
    },
    get any() { return open.size > 0 }
  }
}
