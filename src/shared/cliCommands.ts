/**
 * Parsing helpers for the A2A "CLI command" convention (docs:
 * `CINNA_DESKTOP_CLI_COMMANDS_INTEGRATION.md`). Shared between main (card fetch)
 * and renderer (display) — keep type-only / pure so it can be imported from
 * both Electron processes.
 */

export interface CliCommand {
  /** Slug portion after `cinna.run.` — e.g. `check` for `cinna.run.check`. */
  slug: string
  /** Human-readable label from `skill.name`; falls back to `run:<slug>`. */
  name: string
  /** One-line short description, truncated. */
  description: string
  /** Invocation text inserted into the chat input, e.g. `/run:check`. */
  command: string
  /**
   * Set for a command one of the agent's pinned plugins carries
   * (`/<plugin>:<command>`); absent for the agent's own (`/run:` catalog,
   * A2A card). The composer groups the `/` list by it.
   */
  plugin?: CliCommandPlugin
}

/** Where a plugin command comes from, and what its arguments look like. */
export interface CliCommandPlugin {
  /** The pin's name — the `<plugin>` of `/<plugin>:<command>`. */
  name: string
  /** What the plugin calls itself (`displayName`, else `name`), for the group heading. */
  title: string
  /** The command file's `argument-hint`, verbatim. */
  argumentHint: string | null
  /** Named arguments from the command file's `args:`. */
  args: string[]
}

/** One field of a plugin command's form: positional, in order. */
export interface CommandArgField {
  /** Label shown above the input. */
  label: string
  /** Placeholder, the hint text when there is one. */
  placeholder: string
  /** A free-text field for everything (`$ARGUMENTS`): a textarea, never quoted. */
  freeText: boolean
}

/**
 * The fields a plugin command's form draws:
 * - named `args:` → one field each, in order (`$1`, `$2`, …);
 * - an `argument-hint` made only of bracketed tokens (`[pr] [priority]`,
 *   `<file>`) → one field per token, Claude's documented positional form;
 * - any other hint (`query terms`, `Title of page [optional parent]`) → one
 *   free-text field with the hint as its placeholder;
 * - neither → no fields: the command takes no arguments, as far as it says.
 */
export function commandArgFields(plugin: CliCommandPlugin): CommandArgField[] {
  if (plugin.args.length > 0) {
    return plugin.args.map((name) => ({ label: humanizeArgName(name), placeholder: '', freeText: false }))
  }
  const hint = plugin.argumentHint?.trim()
  if (!hint) return []
  const tokens = hint.match(/\[[^\][]+\]|<[^<>]+>/g)
  if (tokens && tokens.join(' ') === hint.replace(/\s+/g, ' ') && tokens.length <= 9) {
    return tokens.map((token) => {
      const inner = token.slice(1, -1).trim()
      return { label: humanizeArgName(inner), placeholder: inner, freeText: false }
    })
  }
  return [{ label: 'Arguments', placeholder: hint, freeText: true }]
}

/** `task_url` → `Task url`; `pr-number` → `Pr number`. */
function humanizeArgName(name: string): string {
  const spaced = name.replace(/[_-]+/g, ' ').trim()
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : name
}

/**
 * The message a command's form sends: the command, then each field's value.
 * A positional value holding whitespace is double-quoted so it stays one
 * argument to an engine that splits `$1`…`$9` on quotes (Claude); empty
 * trailing positionals are dropped, empty ones between kept as `""`.
 */
export function composeCommandMessage(command: string, fields: CommandArgField[], values: string[]): string {
  const parts: string[] = []
  let lastFilled = -1
  fields.forEach((_, i) => {
    if ((values[i] ?? '').trim() !== '') lastFilled = i
  })
  for (let i = 0; i <= lastFilled; i++) {
    const value = (values[i] ?? '').trim()
    if (fields[i].freeText) parts.push(value)
    else if (value === '') parts.push('""')
    // Quoted only when it must be: whitespace, or a leading quote the split would read as one.
    else parts.push(/\s|^"/.test(value) ? `"${value.replace(/[\\"]/g, '\\$&')}"` : value)
  }
  return parts.length > 0 ? `${command} ${parts.join(' ')}` : command
}

const CLI_SKILL_PREFIX = 'cinna.run.'
const CLI_RUN_TAG = 'cinna-run'
const DESC_MAX = 140

function firstLine(s: string): string {
  const trimmed = s.trim()
  const idx = trimmed.indexOf('\n')
  const head = idx === -1 ? trimmed : trimmed.slice(0, idx).trimEnd()
  if (head.length <= DESC_MAX) return head
  return head.slice(0, DESC_MAX - 1).trimEnd() + '…'
}

export function extractCliCommands(skills: unknown): CliCommand[] {
  if (!Array.isArray(skills)) return []
  const out: CliCommand[] = []
  for (const raw of skills) {
    if (!raw || typeof raw !== 'object') continue
    const s = raw as {
      id?: unknown
      name?: unknown
      description?: unknown
      tags?: unknown
      examples?: unknown
    }
    const id = typeof s.id === 'string' ? s.id : null
    const tags = Array.isArray(s.tags)
      ? s.tags.filter((t): t is string => typeof t === 'string')
      : []
    const isCli = (id !== null && id.startsWith(CLI_SKILL_PREFIX)) || tags.includes(CLI_RUN_TAG)
    if (!isCli) continue

    const slug =
      id && id.startsWith(CLI_SKILL_PREFIX) ? id.slice(CLI_SKILL_PREFIX.length) : id ?? 'command'
    const name =
      typeof s.name === 'string' && s.name.trim() ? s.name.trim() : `run:${slug}`
    const description =
      typeof s.description === 'string' && s.description.trim()
        ? firstLine(s.description)
        : name
    const examples = Array.isArray(s.examples)
      ? s.examples.filter((e): e is string => typeof e === 'string')
      : []
    const command = examples[0]?.trim() || `/run:${slug}`

    out.push({ slug, name, description, command })
  }
  return out
}

/**
 * The words of an argument string for `$1`…`$9`: split on whitespace, with a
 * double-quoted run (`"Q1 plan"`, `\"` inside) kept as one word without its
 * quotes, as the composer's command form writes a value with spaces. An
 * unclosed quote runs to the end. Main's expansion and the form share it.
 */
export function splitCommandArgs(args: string): string[] {
  const words: string[] = []
  const token = /"((?:[^"\\]|\\.)*)(?:"|$)|(\S+)/g
  for (const match of args.matchAll(token)) {
    words.push(match[2] !== undefined ? match[2] : match[1].replace(/\\(.)/g, '$1'))
  }
  return words
}

/**
 * The plugin command a sent message starts with, and its argument string —
 * `/<plugin>:<command> <args>` naming one of `commands` — else null. What
 * Run again reads a user message with.
 */
export function parseCommandInvocation(
  text: string,
  commands: readonly CliCommand[]
): { command: CliCommand & { plugin: CliCommandPlugin }; args: string } | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return null
  const command = commands.find((candidate) => candidate.plugin && candidate.slug === match[1])
  if (!command?.plugin) return null
  return { command: { ...command, plugin: command.plugin }, args: (match[2] ?? '').trim() }
}

/**
 * The form Run again opens for a sent argument string: the command's own
 * fields, a word each ({@link splitCommandArgs}), when the arguments fit them;
 * otherwise one free-text field holding the arguments exactly as sent — so a
 * Send repeats what was sent, never a re-quoted or shortened version of it.
 */
export function runAgainForm(plugin: CliCommandPlugin, args: string): { fields: CommandArgField[]; values: string[] } {
  const fields = commandArgFields(plugin)
  const asSent = (): { fields: CommandArgField[]; values: string[] } => ({
    fields: [{ label: 'Arguments', placeholder: plugin.argumentHint?.trim() || '', freeText: true }],
    values: [args]
  })
  if (fields.length === 1 && fields[0].freeText) return { fields, values: [args] }
  if (fields.length === 0) return args === '' ? { fields, values: [] } : asSent()
  const words = splitCommandArgs(args)
  if (words.length > fields.length) return asSent()
  const values = fields.map((_, i) => words[i] ?? '')
  // Only if composing the values gives back the very text sent: `$ARGUMENTS` (and Claude's own
  // reading) sees the string, not its words, so a re-quoted value would send something else.
  return composeCommandMessage('', fields, values).trim() === args ? { fields, values } : asSent()
}

/** Whether `text` (trimmed) is `command` followed by whitespace or nothing. */
function invokes(text: string, command: string): boolean {
  return command !== '' && text.startsWith(command) && (text.length === command.length || /\s/.test(text[command.length]))
}

/**
 * The command a message the composer sends starts with: the one of `commands`
 * (plugin or the agent's own `/run:`) whose invocation the trimmed text opens
 * with, followed by whitespace or the end — else null. What a sent user
 * message carries for its command card.
 */
export function sentCommandFor(text: string, commands: readonly CliCommand[]): CliCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  return commands.find((candidate) => invokes(trimmed, candidate.command)) ?? null
}

const SENT_STRING_MAX = 300
const SENT_HINT_MAX = 500
const SENT_ARGS_MAX = 9
const SENT_ARG_MAX = 100

function capped(value: unknown, max: number, allowEmpty = false): value is string {
  return typeof value === 'string' && value.length <= max && (allowEmpty || value.trim() !== '')
}

/**
 * A sent command as main takes it from the renderer: the {@link CliCommand}
 * shape with every field of the right type and within its cap, and `content`
 * (trimmed) opening with its invocation. Anything else is null — dropped, never
 * an error: the message is sent either way, only without its card metadata.
 */
export function sanitizeSentCommand(raw: unknown, content: string): CliCommand | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const c = raw as Record<string, unknown>
  if (!capped(c.slug, SENT_STRING_MAX) || !capped(c.name, SENT_STRING_MAX) || !capped(c.command, SENT_STRING_MAX)) return null
  if (!capped(c.description, SENT_STRING_MAX, true)) return null
  if (!c.command.startsWith('/')) return null
  if (typeof content !== 'string' || !invokes(content.trim(), c.command)) return null
  const out: CliCommand = { slug: c.slug, name: c.name, description: c.description, command: c.command }
  if (c.plugin === undefined || c.plugin === null) return out
  if (typeof c.plugin !== 'object' || Array.isArray(c.plugin)) return null
  const p = c.plugin as Record<string, unknown>
  if (!capped(p.name, SENT_STRING_MAX) || !capped(p.title, SENT_STRING_MAX)) return null
  if (p.argumentHint !== null && !capped(p.argumentHint, SENT_HINT_MAX, true)) return null
  if (!Array.isArray(p.args) || p.args.length > SENT_ARGS_MAX || !p.args.every((arg) => capped(arg, SENT_ARG_MAX))) return null
  out.plugin = { name: p.name, title: p.title, argumentHint: p.argumentHint as string | null, args: [...(p.args as string[])] }
  return out
}
