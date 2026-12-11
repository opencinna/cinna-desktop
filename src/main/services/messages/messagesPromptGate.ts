/**
 * Whether the session's profile can send messages, for the prompt's one
 * `messages_send` line (user messages D11): an agent never reads about a tool
 * it is not offered. Installed by the message service
 * (`installMessagesPromptGate`), so prompt assembly stays free of the network
 * and the database; with no gate installed it is closed.
 */

let gate: () => boolean = () => false

export function installMessagesPromptGate(next: () => boolean): void {
  gate = next
}

/** The gate's answer now; closed when it throws. */
export function messagesSendOffered(): boolean {
  try {
    return gate()
  } catch {
    return false
  }
}
