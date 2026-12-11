/**
 * The messages protocol's normative tool contract, `messages.schema.json`.
 *
 * Written in cinna-core and vendored into the kit bundle by `make kit-sync`,
 * beside `tasks.schema.json` and `artifacts.schema.json`. The desktop
 * registers `messages_send` on its `cinna` MCP server and asserts it equal to
 * this file (`messagesProtocolParity.test.ts`), with the one conditional
 * property the schema names (`x-conditional-properties.reply_to`). Nothing at
 * runtime reads it: the tool schema lives in `messageToolProvider.ts`.
 */

/** The schema's path inside the bundled kit (`resources/cinna-agent-kit/`). */
export const MESSAGES_SCHEMA_KIT_PATH = 'protocols/messages.schema.json'

/** The same file from the repository root, where tests read it. */
export const MESSAGES_SCHEMA_REPO_PATH = `resources/cinna-agent-kit/${MESSAGES_SCHEMA_KIT_PATH}`

/** The protocol version this desktop implements (`protocol_version` in the schema). */
export const MESSAGES_PROTOCOL_VERSION = 1
