/**
 * `messages_send` on the `cinna` MCP server (user messages D2, D11, D12): a
 * folder agent sends a message with files from its own folder to another
 * person on the same Cinna, held on an approval card every time.
 *
 * * **Offered** only to a folder agent's own session, and only while the
 *   session's profile is signed in to a core that advertises `messages >= 1`
 *   (the support main last read). Otherwise the agent never sees the tool.
 * * **`reply_to`** is in the schema only in a chat where a message was opened
 *   (`chats.opened_message_id`); there it must be that message's id, and the
 *   message's sender is the recipient.
 * * **Refused before any card** (V10) — `failed`, nothing uploaded: unknown
 *   arguments, text over core's limits, and files that are absolute, outside
 *   the folder, symlinked, folders, missing, secret or too large.
 * * **Always asks** (D2), whatever the engine's permission mode: `cinna` tools
 *   are allowed silently by every engine, so the gate lives here. Send, Edit
 *   and Cancel are the card's; the call waits in {@link MessageApprovals}.
 * * **One `client_ref` per call**, reused on every Send retry, so a retry of an
 *   upload core already took is answered with the first message.
 * * **The result** is always `isError: false`: `{status, message}`, a sentence
 *   the agent can act on.
 *
 * Core: no Electron. The token stays in `cinna-http`.
 */

import { randomUUID } from 'node:crypto'
import type { ToolDefinition } from '../../llm/types'
import type { ToolCallOptions, ToolExecutionResult, ToolProvider } from '../../llm/toolProvider'
import type { RunEvent } from '../../../shared/runEvents'
import type { RunScope } from '../runExecutionService'
import { CinnaApiError } from '../../errors'
import {
  MESSAGE_APPROVAL_PREFIX,
  accountLabel,
  MESSAGE_LIMITS,
  MESSAGES_PROVIDER_NAME,
  MESSAGES_SEND_TOOL,
  recipientLabel,
  utf8Length,
  type MessageApprovalSummary,
  type MessageRecipient,
  type MessageSearchOutcome,
  type MessageSendToolResult,
  type MessagesSupport
} from '../../../shared/messages'
import type { MessageApprovals, MessageContent, SendAttempt } from './messageApprovals'
import { checkMessageFiles, readMessageFiles } from './messageFiles'
import {
  messageMultipart,
  messageSendError,
  namesPerson,
  resolveRecipient,
  SEND_REAUTH,
  SEND_UNREACHABLE,
  type MessagePayload,
  type RecipientResolution,
  type SendAnswer
} from './messageSend'

const MESSAGES_SEND_DESCRIPTION =
  'Send a message with files to another person, by name or email, when the user explicitly asks. The user approves each send. Covers send, share, forward, message or email to a colleague or teammate.'

/** The tool exactly as `messages.schema.json` states it (`messagesProtocolParity.test.ts`). */
export const MESSAGES_TOOL_SCHEMAS = {
  [MESSAGES_SEND_TOOL]: {
    description: MESSAGES_SEND_DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['to', 'title', 'summary', 'body'],
      properties: {
        to: {
          type: 'string',
          minLength: 1,
          description: "One person's name or email. If the name is ambiguous or unknown, the user picks the person when approving."
        },
        title: { type: 'string', minLength: 1, maxLength: 200, description: 'What the message is about, in one line.' },
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'For the person who receives it: what this is and what is asked of them.'
        },
        body: {
          type: 'string',
          description:
            "For that person's agent: a brief in Markdown, not a transcript. Goal, current state, decisions and why, what failed, next steps. At most 200 KB; empty when the summary says it all."
        },
        files: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', minLength: 1, maxLength: 1024 },
          description:
            'Files to attach, as paths relative to your workspace root. They must be inside your own folder; files under `app-data/storage/` are allowed, the rest of `app-data/` is not. Symlinks, folders and secrets (`.env`, keys, `credentials/`, `.git/`) are refused. At most 25 MiB each, 50 MiB in total.'
        }
      }
    }
  }
} as const

/** `x-conditional-properties.reply_to.schema`: added to `properties` only in a chat where a message was opened. */
export const MESSAGES_REPLY_TO_SCHEMA = {
  type: 'string',
  minLength: 1,
  description: 'The id of the message opened in this chat, when you answer its sender. `to` is then that sender. Omit it for a new message.'
} as const

const FIELDS = Object.keys(MESSAGES_TOOL_SCHEMAS[MESSAGES_SEND_TOOL].inputSchema.properties)

/** The agent's sentences for each way a call ends without a send. */
export const MESSAGE_SENTENCES = {
  declined: 'The user declined to send this message. Don’t send it again unless they ask.',
  timeout: 'Nobody approved the message in time; nothing was sent.',
  cancelled: 'The turn was stopped before the message was sent; nothing was sent.',
  unsupported: 'Sending messages isn’t available: the user’s Cinna account doesn’t carry messages here, or they are signed out. Nothing was sent.',
  replyToWrong: 'reply_to must be the id of the message opened in this chat; omit it for a new message.',
  replyMismatch: 'A reply goes back to the person who sent the message.'
} as const

/** Whose session this is. The same shape as the task tools' `DelegationSession`. */
export interface MessageToolSession {
  scope: RunScope
  chatId: string
  agentId: string
}

export interface MessageToolDeps {
  /** `validateSession`: throws a sentence when this session may not act. */
  validate(session: MessageToolSession): { agentName: string; agentDir: string }
  supportedNow(profileUserId: string): MessagesSupport
  /** The user message opened in the session's chat, or null. */
  openedMessageId(session: MessageToolSession): string | null
  /** Core's user search for the profile (≥ 2 characters). */
  search(profileUserId: string, query: string): Promise<MessageSearchOutcome>
  /** Who sent message `messageId`: null for a deleted account. */
  messageSender(profileUserId: string, messageId: string): Promise<{ ok: true; sender: { id: string; name: string; email: string } | null } | { ok: false; message: string }>
  /** `POST /api/v1/messages/` with this multipart body; 4xx as data, 401 thrown. */
  post(profileUserId: string, body: { data: Buffer; contentType: string }): Promise<SendAnswer>
  /** Remember the chat a sent message came from. */
  recordOrigin(profileUserId: string, input: { messageId: string; threadId: string | null; chatId: string }): void
  approvals: MessageApprovals
  /** Tests: a fixed `client_ref`. */
  newClientRef?: () => string
}

/** Thrown inside the call for a `failed` result before any card. */
class Refusal extends Error {}

const chars = (text: string): number => [...text].length

function textField(input: Record<string, unknown>, key: string, max: number, required: boolean): string {
  const value = input[key]
  if (typeof value !== 'string' || (required && !value.trim()) || chars(value) > max || value.includes('\u0000')) {
    throw new Refusal(`\`${key}\` must be ${required ? 'nonempty ' : ''}text of at most ${max} characters. Nothing was sent.`)
  }
  return value
}

export class MessageToolProvider implements ToolProvider {
  readonly providerType = 'mcp' as const
  readonly toolSource = { kind: 'cinna' } as const
  readonly displayName = MESSAGES_PROVIDER_NAME

  constructor(private readonly session: MessageToolSession, private readonly deps: MessageToolDeps) {}

  /** The approval's `needs_input` belongs to the root turn, where the Inbox records it. */
  eventSink(_toolCallId: string, publish: (event: RunEvent) => void): (event: RunEvent) => void {
    return publish
  }

  private opened(): string | null {
    try {
      return this.deps.openedMessageId(this.session)
    } catch {
      return null
    }
  }

  getTools(): ToolDefinition[] {
    const schema = MESSAGES_TOOL_SCHEMAS[MESSAGES_SEND_TOOL]
    const inputSchema = this.opened()
      ? { ...schema.inputSchema, properties: { ...schema.inputSchema.properties, reply_to: MESSAGES_REPLY_TO_SCHEMA } }
      : schema.inputSchema
    return [{
      name: MESSAGES_SEND_TOOL,
      description: schema.description,
      inputSchema: inputSchema as unknown as Record<string, unknown>,
      mcpProviderId: 'cinna-messages',
      providerType: 'mcp'
    }]
  }

  async callTool(name: string, input: Record<string, unknown>, options: ToolCallOptions = {}): Promise<ToolExecutionResult> {
    try {
      return await this.sendCall(name, input, options)
    } catch (error) {
      if (error instanceof Refusal) return result('failed', error.message)
      throw error
    }
  }

  private async sendCall(name: string, input: Record<string, unknown>, options: ToolCallOptions): Promise<ToolExecutionResult> {
    const signal = options.signal
    signal?.throwIfAborted()
    if (name !== MESSAGES_SEND_TOOL) throw new Refusal('This tool is not offered to this session.')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Refusal('The tool arguments must be an object. Nothing was sent.')
    const opened = this.opened()
    const fields = opened ? [...FIELDS, 'reply_to'] : FIELDS
    const unknown = Object.keys(input).filter((key) => !fields.includes(key))
    if (unknown.length > 0) {
      if (unknown.includes('reply_to')) throw new Refusal(`${MESSAGE_SENTENCES.replyToWrong} Nothing was sent.`)
      throw new Refusal(`Unknown argument ${unknown.map((key) => `\`${key}\``).join(', ')}: messages_send takes ${fields.join(', ')}. Nothing was sent.`)
    }
    const to = textField(input, 'to', 1024, true).trim()
    const title = textField(input, 'title', MESSAGE_LIMITS.titleChars, true).trim()
    const summary = textField(input, 'summary', MESSAGE_LIMITS.summaryChars, true).trim()
    const body = input.body
    if (typeof body !== 'string' || body.includes('\u0000')) throw new Refusal('`body` must be text (it may be empty). Nothing was sent.')
    if (utf8Length(body) > MESSAGE_LIMITS.bodyBytes) {
      throw new Refusal('`body` is over 200 KB. Nothing was sent; shorten the brief and attach the long parts as files.')
    }
    let replyTo: string | null = null
    if (input.reply_to !== undefined) {
      if (typeof input.reply_to !== 'string' || input.reply_to !== opened) throw new Refusal(`${MESSAGE_SENTENCES.replyToWrong} Nothing was sent.`)
      replyTo = input.reply_to
    }

    let checked: { agentName: string; agentDir: string }
    try {
      checked = this.deps.validate(this.session)
    } catch (error) {
      throw new Refusal(`${error instanceof Error ? error.message : 'This session cannot send messages.'} Nothing was sent.`)
    }
    const profile = this.session.scope.profileUserId
    const support = this.deps.supportedNow(profile)
    if (!support.supported) throw new Refusal(MESSAGE_SENTENCES.unsupported)

    const files = checkMessageFiles(checked.agentDir, input.files)
    if (!files.ok) throw new Refusal(files.message)
    signal?.throwIfAborted()

    let resolution: RecipientResolution
    if (replyTo) {
      const read = await this.deps.messageSender(profile, replyTo).catch((error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }))
      if (read.ok && !read.sender) throw new Refusal('The person who sent the opened message no longer has an account here. Nothing was sent.')
      if (read.ok && read.sender) {
        if (!namesPerson(to, read.sender)) throw new Refusal(`${MESSAGE_SENTENCES.replyMismatch} That message came from ${accountLabel(read.sender.name, read.sender.email)}; omit reply_to to message someone else. Nothing was sent.`)
        resolution = { recipient: { id: read.sender.id, email: read.sender.email, fullName: read.sender.name || null }, candidates: [], note: null }
      } else {
        resolution = { recipient: null, candidates: [], note: `Couldn’t read who sent the opened message: ${read.ok ? 'no answer' : read.message}` }
      }
    } else {
      resolution = await resolveRecipient(to, (query) => this.deps.search(profile, query), support.instanceName)
    }
    signal?.throwIfAborted()

    if (!options.toolCallId) throw new Refusal('This call has no identity to wait on; try again.')
    const requestId = `${MESSAGE_APPROVAL_PREFIX}${options.toolCallId}`
    const approval: MessageApprovalSummary = {
      requestId,
      chatId: this.session.chatId,
      toolCallId: options.toolCallId,
      agentId: this.session.agentId,
      agentName: checked.agentName,
      to,
      recipient: resolution.recipient,
      candidates: resolution.candidates,
      recipientNote: resolution.note,
      title,
      summary,
      body,
      files: files.files.map(({ path, size, abs }) => ({ path, size, absPath: abs })),
      replyTo,
      busy: false,
      error: null,
      ...(support.instanceName ? { instanceName: support.instanceName } : {})
    }
    // One per tool call, created once: every Send retry of this call carries it.
    const clientRef = (this.deps.newClientRef ?? randomUUID)()
    const send = (content: MessageContent): Promise<SendAttempt> => this.upload(profile, checked.agentDir, clientRef, replyTo, content)

    const who = resolution.recipient ? recipientLabel(resolution.recipient) : to
    options.onEvent?.({
      type: 'needs_input',
      requestId,
      resume: 'reply',
      request: {
        kind: 'question',
        questions: [{
          header: 'Send message',
          question: `${checked.agentName} wants to send “${title}” to ${who}${approval.files.length ? ` with ${approval.files.length === 1 ? '1 file' : `${approval.files.length} files`}` : ''}.`,
          multiSelect: false,
          options: [{ label: 'Send', description: `Send it to ${who}` }, { label: 'Cancel', description: 'Do not send it' }]
        }]
      }
    })
    const outcome = await this.deps.approvals.open({ summary: approval, profileUserId: profile, send }, signal)
    options.onEvent?.({
      type: 'input_resolved',
      requestId,
      resolution: outcome.kind === 'sent' ? { kind: 'question', answers: [['Send']] }
        : outcome.kind === 'declined' ? { kind: 'question', answers: [['Cancel']] }
          : { kind: 'rejected' }
    })
    switch (outcome.kind) {
      case 'sent':
        return result('sent', outcome.sentence)
      case 'declined':
        return result('declined', MESSAGE_SENTENCES.declined)
      case 'failed':
        return result('failed', outcome.sentence)
      case 'timeout':
        return result('failed', MESSAGE_SENTENCES.timeout)
      default:
        return result('failed', MESSAGE_SENTENCES.cancelled)
    }
  }

  /** One Send: the files read again, the multipart upload, core's answer as an attempt. */
  private async upload(profile: string, agentDir: string, clientRef: string, replyTo: string | null, content: MessageContent): Promise<SendAttempt> {
    if (!this.deps.supportedNow(profile).supported) return { kind: 'retry', sentence: SEND_REAUTH }
    const read = readMessageFiles(agentDir, content.files)
    if (!read.ok) return { kind: 'retry', sentence: `${read.message.replace(/ Nothing was sent;.*$/, '')} Remove it and send again.` }
    const payload: MessagePayload = {
      client_ref: clientRef,
      recipient_id: content.recipient.id,
      title: content.title,
      summary: content.summary,
      body: content.body,
      ...(replyTo ? { reply_to: replyTo } : {})
    }
    let answer: SendAnswer
    try {
      answer = await this.deps.post(profile, messageMultipart(payload, read.files))
    } catch (error) {
      const signedOut = error instanceof CinnaApiError && ['reauth_required', 'not_cinna_user', 'missing_server_url'].includes(error.code)
      if (signedOut || (error instanceof Error && error.name === 'CinnaSessionChanged')) return { kind: 'retry', sentence: SEND_REAUTH }
      return { kind: 'retry', sentence: SEND_UNREACHABLE }
    }
    if (answer.status === 200 || answer.status === 201) {
      const sent = sentMessageOf(answer.body)
      if (sent) {
        try {
          this.deps.recordOrigin(profile, { messageId: sent.id, threadId: sent.threadId, chatId: this.session.chatId })
        } catch {
          // The link back to this chat is a convenience; the message went.
        }
      }
      const person = sent?.recipient ?? { email: content.recipient.email, fullName: content.recipient.fullName }
      return { kind: 'sent', sentence: `Sent to ${recipientLabel(person)}.` }
    }
    const refused = messageSendError(answer, content.recipient.fullName ?? content.recipient.email)
    return refused.terminal ? { kind: 'terminal', sentence: refused.sentence } : { kind: 'retry', sentence: refused.sentence }
  }
}

/** Exactly the schema's result object, never an error. */
function result(status: MessageSendToolResult['status'], message: string): ToolExecutionResult {
  const content: MessageSendToolResult = { status, message }
  return { content, isError: false }
}

/** The id, thread and recipient of core's answer to a send. */
function sentMessageOf(body: unknown): { id: string; threadId: string | null; recipient: Pick<MessageRecipient, 'email' | 'fullName'> | null } | null {
  if (!body || typeof body !== 'object') return null
  const raw = body as Record<string, unknown>
  if (typeof raw.id !== 'string') return null
  const recipient = raw.recipient as { name?: unknown; email?: unknown } | null | undefined
  const person = recipient && typeof recipient.email === 'string'
    ? { email: recipient.email, fullName: typeof recipient.name === 'string' && recipient.name !== recipient.email ? recipient.name : null }
    : null
  return { id: raw.id, threadId: typeof raw.thread_id === 'string' ? raw.thread_id : null, recipient: person }
}
