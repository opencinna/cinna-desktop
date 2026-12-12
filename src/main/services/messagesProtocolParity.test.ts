import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MESSAGES_SCHEMA_REPO_PATH, MESSAGES_PROTOCOL_VERSION } from '../kit/messagesProtocol'
import type { MessageSendStatus } from '../../shared/messages'
import { MessageToolProvider, MESSAGES_REPLY_TO_SCHEMA, MESSAGES_TOOL_SCHEMAS } from './messages/messageToolProvider'

/**
 * The parity ratchet of the messages protocol: the tool this desktop registers
 * on its `cinna` MCP server is exactly what `messages.schema.json` states —
 * name, description and input schema — and, in a chat where a message was
 * opened, that input schema plus the one conditional property the schema
 * names (`x-conditional-properties.reply_to`), nothing else. Without the
 * bundled schema the test is skipped rather than failed.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const schemaPath = join(repoRoot, MESSAGES_SCHEMA_REPO_PATH)
const available = existsSync(schemaPath)

type Schema = {
  protocol_version: number
  server: string
  tools: Record<string, { description: string; inputSchema: { properties: Record<string, unknown> } & Record<string, unknown> }>
  'x-conditional-properties': Record<string, { tool: string; schema: unknown }>
  'x-hosts'?: Record<string, { blocking: boolean; results: string[] }>
}

/** The results this desktop's blocking tool returns (`MessageSendStatus`). */
const DESKTOP_RESULTS: MessageSendStatus[] = ['sent', 'declined', 'failed']

function provider(opened: string | null) {
  const session = { scope: { profileUserId: 'p', settingsUserId: 's' }, chatId: 'c', agentId: 'a' }
  return new MessageToolProvider(session, { openedMessageId: () => opened } as never)
}

describe.skipIf(!available)('the cinna MCP message tool matches messages.schema.json', () => {
  const schema = available ? (JSON.parse(readFileSync(schemaPath, 'utf8')) as Schema) : null

  it('is the protocol version this desktop implements, on the server named cinna', () => {
    expect(schema!.protocol_version).toBe(MESSAGES_PROTOCOL_VERSION)
    expect(schema!.server).toBe('cinna')
  })

  it('registers exactly the schema’s tools, each with its description and input schema', () => {
    const tools = provider(null).getTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(schema!.tools).sort())
    for (const tool of tools) {
      expect({ [tool.name]: tool.inputSchema }).toEqual({ [tool.name]: schema!.tools[tool.name].inputSchema })
      expect(tool.description).toBe(schema!.tools[tool.name].description)
    }
    expect(Object.keys(MESSAGES_TOOL_SCHEMAS).sort()).toEqual(Object.keys(schema!.tools).sort())
  })

  it('adds exactly the conditional reply_to, from the schema, in a chat where a message was opened', () => {
    const conditional = schema!['x-conditional-properties']
    expect(Object.keys(conditional)).toEqual(['reply_to'])
    expect(MESSAGES_REPLY_TO_SCHEMA).toEqual(conditional.reply_to.schema)
    const [tool] = provider('m-1').getTools()
    expect(tool.name).toBe(conditional.reply_to.tool)
    const base = schema!.tools[tool.name].inputSchema
    expect(tool.inputSchema).toEqual({ ...base, properties: { ...base.properties, reply_to: conditional.reply_to.schema } })
    // Never required, and nowhere without an opened message.
    expect((tool.inputSchema as { required: string[] }).required).not.toContain('reply_to')
    expect(Object.keys((provider(null).getTools()[0].inputSchema as { properties: object }).properties)).not.toContain('reply_to')
  })

  it('returns only the desktop host’s results, each in the schema’s status enum (pending and draft_id are other hosts’)', () => {
    const hosts = schema!['x-hosts']
    if (hosts) {
      expect(hosts.desktop).toEqual({ blocking: true, results: DESKTOP_RESULTS })
    }
    const result = (schema!.tools.messages_send as unknown as {
      result: { properties: { status: { enum: string[] }; draft_id?: unknown }; required?: string[] }
    }).result
    for (const status of DESKTOP_RESULTS) expect(result.properties.status.enum).toContain(status)
    expect(result.required ?? []).not.toContain('draft_id')
  })
})
