/**
 * Commands in an agent's reply that the user may run from the message menu.
 *
 * Pure, with no filesystem: the renderer decides the menu's items from it
 * synchronously when the menu opens, and main reuses the same parser for the
 * authoritative rule (`services/localAgents/ownCommandPolicy.ts`), which is
 * also the rule Antigravity's and Codex's auto-approval use. `looksAutoRunnable` is the
 * disk-free half of that rule; main checks the rest against the agent's real
 * folder at run time and answers `needs_review` when it fails.
 */

/**
 * A POSIX-ish word splitter for one simple command: whitespace, single
 * quotes, double quotes and backslash escapes. Null for anything a shell
 * would treat as more than literal words — operators, redirections,
 * substitutions, globs, tilde, comments, zsh's `=cmd` and `^` — or that does
 * not parse.
 */
export function splitCommandLine(line: string): string[] | null {
  const spans = splitCommandSpans(line)
  return spans ? spans.map((span) => span.word) : null
}

/** A word of a command line and where it is in the text: `start` inclusive, `end` exclusive. */
export interface CommandWordSpan {
  word: string
  start: number
  end: number
}

/**
 * {@link splitCommandLine} with each word's place in `line`, so a caller can
 * keep the text up to a word verbatim (the Run Script form rebuilds only what
 * follows the script). Null exactly where `splitCommandLine` is.
 */
export function splitCommandSpans(line: string): CommandWordSpan[] | null {
  const split = splitSpans(line, false)
  return split ? split.spans : null
}

/** The one output redirect {@link splitCommandRedirect} accepts: `> path` or `>> path` (`append`). */
export interface CommandRedirect {
  path: string
  append: boolean
}

/** A simple command's words and its one trailing output redirect, if it has one. */
export interface CommandWithRedirect {
  words: string[]
  redirect: CommandRedirect | null
}

/**
 * {@link splitCommandLine} that also accepts **one** trailing output redirect,
 * `> path` or `>> path` (the target may be glued: `>path`), and hands its
 * target to the caller, which must judge where it writes. The `>` must follow
 * whitespace — `2>`, `1>` or `word>` (a file-descriptor redirect, or one glued
 * to the word before) are refused — and nothing but the target may follow it.
 * Everything else stays refused: `<`, `&>`, `>&`, `>|`, a second redirect, a
 * redirect before the last word, a target starting with `!`, and whatever
 * `splitCommandLine` refuses. A caller that cannot judge the target uses
 * `splitCommandLine`, which refuses every redirect.
 */
export function splitCommandRedirect(line: string): CommandWithRedirect | null {
  const split = splitSpans(line, true)
  if (!split) return null
  const words = split.spans.map((span) => span.word)
  if (split.redirectAt === null) return { words, redirect: null }
  // Exactly one word, the target, after the `>`.
  if (words.length !== split.redirectAt + 1) return null
  const path = words[split.redirectAt]
  if (path === '' || path.startsWith('!')) return null
  return { words: words.slice(0, split.redirectAt), redirect: { path, append: split.append } }
}

function splitSpans(line: string, allowRedirect: boolean): { spans: CommandWordSpan[]; redirectAt: number | null; append: boolean } | null {
  if (/[\0-\x08\x0a-\x1f\x7f`]/.test(line)) return null
  const words: CommandWordSpan[] = []
  let word = ''
  let start = 0
  let inWord = false
  let quote: "'" | '"' | null = null
  /** How many words precede the redirect's `>`, once one is seen. */
  let redirectAt: number | null = null
  let append = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else word += ch
      continue
    }
    if (ch === '$') return null
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < line.length && '\\"'.includes(line[i + 1])) word += line[++i]
      else word += ch
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (inWord) { words.push({ word, start, end: i }); word = ''; inWord = false }
      continue
    }
    if (ch === '>' && allowRedirect && !inWord && redirectAt === null) {
      redirectAt = words.length
      if (line[i + 1] === '>') { append = true; i++ }
      continue
    }
    if (';&|<>()*?[{~^'.includes(ch)) return null
    // `#` starts a comment at the start of a word, and anywhere in one is a glob
    // operator under zsh's `extendedglob` (`credentials#/t` writes `credentials/t`);
    // `=` expands a command path in zsh at the start of a word.
    if (ch === '#') return null
    if (!inWord && ch === '=') return null
    if (!inWord) start = i
    inWord = true
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '\\') {
      if (i + 1 >= line.length) return null
      word += line[++i]
      continue
    }
    word += ch
  }
  if (quote !== null) return null
  if (inWord) words.push({ word, start, end: line.length })
  return { spans: words, redirectAt, append }
}

/**
 * A word as the shell reads it back: bare when it holds only characters no
 * shell treats specially, else in single quotes (a `'` inside as `'\''`).
 * {@link splitCommandLine} reads every result back as the one word given.
 */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+:,./-]+$/.test(word)) return word
  return `'${word.replace(/'/g, `'\\''`)}'`
}

export const INTERPRETERS: ReadonlySet<string> = new Set(['python', 'python3', 'node', 'bash', 'sh'])
export const UV_RUN_FLAGS: ReadonlySet<string> = new Set(['--quiet', '-q', '--no-project'])
/**
 * The uv **global** options that may come before `run`, a closed set: any
 * other option there fails the form. `--cache-dir` takes a value (`--cache-dir
 * <dir>` or `--cache-dir=<dir>`), which {@link uvCacheDirs} hands to the rule
 * to judge, since uv writes there.
 */
export const UV_GLOBAL_FLAGS: ReadonlySet<string> = new Set(['--quiet', '-q', '--no-progress', '--offline'])
/** The read-only basics the own-command rule knows; their option tables live with the fs-aware rule. */
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set(['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'file', 'stat', 'find'])

/** A leading `NAME=value` word: an environment assignment, which the rule never runs. */
export const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** The script word of `[interpreter] script args…`, or null when the line is not that form. */
export function scriptWord(words: string[]): string | null {
  const at = scriptWordIndex(words)
  return at === null ? null : words[at]
}

/** Where {@link scriptWord} is in `words`, or null when the line is not that form. */
export function scriptWordIndex(words: string[]): number | null {
  const [first] = words
  if (first === undefined) return null
  const named = (at: number): number | null => {
    const script = words[at]
    return script !== undefined && !script.startsWith('-') && script !== '' ? at : null
  }
  if (INTERPRETERS.has(first)) return named(1)
  if (first === 'uv') {
    const globals = uvGlobals(words)
    if (globals === null) return null
    let i = globals.runAt + 1
    while (i < words.length && UV_RUN_FLAGS.has(words[i])) i++
    const next = words[i]
    if (next === 'python' || next === 'python3') return named(i + 1)
    return next !== undefined && !next.startsWith('-') && next.endsWith('.py') ? i : null
  }
  return first.includes('/') ? 0 : null
}

/**
 * Where `run` is in a `uv [global options] run …` line, and the `--cache-dir`
 * values given before it; null when the line is not that form or a word
 * before `run` is outside {@link UV_GLOBAL_FLAGS} and `--cache-dir`.
 */
function uvGlobals(words: string[]): { runAt: number; cacheDirs: string[] } | null {
  if (words[0] !== 'uv') return null
  const cacheDirs: string[] = []
  let i = 1
  for (; i < words.length && words[i] !== 'run'; i++) {
    const word = words[i]
    if (UV_GLOBAL_FLAGS.has(word)) continue
    let value: string | undefined
    if (word === '--cache-dir') value = words[++i]
    else if (word.startsWith('--cache-dir=')) value = word.slice('--cache-dir='.length)
    else return null
    if (value === undefined || value === '' || value.startsWith('-')) return null
    cacheDirs.push(value)
  }
  return i < words.length ? { runAt: i, cacheDirs } : null
}

/**
 * The `--cache-dir` values of a `uv … run` line (empty when it names none, or
 * is not that form). uv writes its cache there, so the rule requires each to
 * be inside the agent's folder.
 */
export function uvCacheDirs(words: string[]): string[] {
  return uvGlobals(words)?.cacheDirs ?? []
}

/* ------------------------------------------------- read-only option tables */

/**
 * The options a read-only command may take, by arity and by **exact** name:
 * an option outside its table is refused, so a GNU long-option abbreviation
 * (`--files=` for `--files-from`) or a misread value that could hide a path
 * never passes. Shared by the menu's disk-free check and main's rule, so the
 * two refuse the same options.
 */
export interface OptionTable {
  /** Short letters that take no value. */
  shortFlags: string
  /** Short letters that take a value (the rest of the word, or the next word). */
  shortValues: string
  longFlags: ReadonlySet<string>
  longValues: ReadonlySet<string>
}

const table = (shortFlags: string, shortValues = '', longFlags: string[] = [], longValues: string[] = []): OptionTable =>
  ({ shortFlags, shortValues, longFlags: new Set(longFlags), longValues: new Set(longValues) })

export const GREP_OPTIONS = table('iyvwxcLloqsbHhnTZzaIrEFGPUu', 'ABCemdD',
  ['ignore-case', 'no-ignore-case', 'invert-match', 'word-regexp', 'line-regexp', 'count',
    'files-with-matches', 'files-without-match', 'only-matching', 'quiet', 'silent', 'no-messages', 'byte-offset',
    'with-filename', 'no-filename', 'line-number', 'initial-tab', 'null', 'null-data', 'text', 'recursive',
    'extended-regexp', 'fixed-strings', 'basic-regexp', 'perl-regexp', 'color', 'colour', 'line-buffered'],
  ['regexp', 'max-count', 'after-context', 'before-context', 'context', 'include', 'exclude',
    'exclude-dir', 'directories', 'devices', 'label', 'binary-files', 'color', 'colour'])

export const RG_OPTIONS = table('isSvwxclnNHIoquUaFP0b', 'ABCegmtTMjEd',
  ['ignore-case', 'case-sensitive', 'smart-case', 'invert-match', 'word-regexp', 'line-regexp',
    'count', 'count-matches', 'files-with-matches', 'files-without-match', 'line-number', 'no-line-number',
    'with-filename', 'no-filename', 'only-matching', 'quiet', 'hidden', 'no-ignore', 'no-ignore-vcs',
    'fixed-strings', 'pcre2', 'text', 'null', 'vimgrep', 'json', 'no-heading', 'heading', 'column', 'files',
    'stats', 'trim', 'multiline', 'unrestricted', 'no-messages', 'byte-offset', 'sort-files', 'crlf', 'passthru',
    'one-file-system', 'no-config'],
  ['regexp', 'glob', 'iglob', 'type', 'type-not', 'max-count', 'max-depth', 'after-context',
    'before-context', 'context', 'max-filesize', 'max-columns', 'sort', 'sortr', 'encoding', 'threads', 'color',
    'colors', 'engine', 'context-separator', 'field-match-separator', 'path-separator'])

/**
 * The plain readers. None follows (`tail -f`), reads a list of names or a
 * magic file from another path (`file -f/-m`, `wc --files0-from`) or writes
 * (`file -C`): only what is listed here passes. `-5` (head/tail's old count
 * form) is digits as flags.
 */
export const PLAIN_OPTIONS: Readonly<Record<string, OptionTable>> = {
  ls: table('1aAlhRtrSFdiG'),
  pwd: table('LP'),
  cat: table('nbsvetA'),
  head: table('qv0123456789', 'nc'),
  tail: table('qv0123456789', 'nc'),
  wc: table('lwcmL'),
  file: table('biI', '', ['brief', 'mime-type']),
  stat: table('xstLl')
}

/** Readers that read standard input when given no path, and would wait on it. */
export const NEEDS_PATH: ReadonlySet<string> = new Set(['cat', 'head', 'tail', 'wc', 'file', 'stat'])

// No `-L` and no `-follow`: following links would list names outside the folder.
export const FIND_GLOBAL: ReadonlySet<string> = new Set(['-H', '-P', '-E', '-s', '-x', '-X', '-d'])
export const FIND_ACTIONS: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls', '-files0-from', '-follow'])

export interface ParsedOptions {
  positionals: string[]
  /** Every short letter given, in order (values excluded). */
  letters: string
  /** Every long option name given. */
  longs: string[]
}

/** Parse words by an {@link OptionTable}; `{ bad }` names the first word it does not know, exactly. */
export function parseOptions(options: OptionTable, words: string[]): ParsedOptions | { bad: string } {
  const parsed: ParsedOptions = { positionals: [], letters: '', longs: [] }
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word === '--') { parsed.positionals.push(...words.slice(i + 1)); break }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      const name = word.slice(2, eq === -1 ? undefined : eq)
      if (eq !== -1) {
        if (!options.longValues.has(name)) return { bad: word.slice(0, eq) }
      } else if (options.longFlags.has(name)) {
        // a flag
      } else if (options.longValues.has(name)) {
        if (i + 1 >= words.length) return { bad: word }
        i++
      } else {
        return { bad: word }
      }
      parsed.longs.push(name)
      continue
    }
    if (word.startsWith('-') && word.length > 1) {
      for (let j = 1; j < word.length; j++) {
        const letter = word[j]
        if (options.shortFlags.includes(letter)) { parsed.letters += letter; continue }
        if (!options.shortValues.includes(letter)) return { bad: `-${letter}` }
        parsed.letters += letter
        if (j === word.length - 1) {
          if (i + 1 >= words.length) return { bad: `-${letter}` }
          i++
        }
        break
      }
      continue
    }
    if (word === '-') return { bad: word }
    parsed.positionals.push(word)
  }
  return parsed
}

/** What a `grep` / `rg` reads: its paths, whether it recurses, and whether it reads hidden entries. */
export interface SearchShape {
  paths: string[]
  recursive: boolean
  hidden: boolean
}

export function searchShape(command: 'grep' | 'rg', parsed: ParsedOptions): SearchShape {
  // `rg --files` takes no pattern: every positional is a root. `-e` anywhere
  // in a short group is read as a pattern option, so nothing is skipped.
  const patternByOption = parsed.letters.includes('e') || parsed.longs.includes('regexp') ||
    (command === 'rg' && parsed.longs.includes('files'))
  const paths = patternByOption ? parsed.positionals : parsed.positionals.slice(1)
  const recursive = command === 'rg' || /[rd]/.test(parsed.letters) ||
    parsed.longs.includes('recursive') || parsed.longs.includes('directories')
  // grep reads dotfiles; rg only with --hidden or a second -u.
  const hidden = command === 'grep' || parsed.longs.includes('hidden') ||
    (parsed.letters.match(/u/g)?.length ?? 0) + parsed.longs.filter((name) => name === 'unrestricted').length >= 2
  return { paths, recursive, hidden }
}

/** The start paths and the actions of a `find`, or `{ bad }` for an option outside its tables. */
export function findShape(args: string[]): { starts: string[] } | { bad: string } {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    if (!FIND_GLOBAL.has(args[i])) return { bad: args[i] }
    i++
  }
  const starts: string[] = []
  while (i < args.length && !args[i].startsWith('-') && args[i] !== '(' && args[i] !== '!') starts.push(args[i++])
  const action = args.slice(i).find((word) => FIND_ACTIONS.has(word))
  if (action !== undefined) return { bad: action }
  return { starts: starts.length > 0 ? starts : ['.'] }
}

/** A path word that names the working folder itself, judged without the disk (`.`, `./`, `''`). */
export function namesCwd(path: string): boolean {
  return path.split(/[/\\]/).every((segment) => segment === '' || segment === '.')
}

/**
 * The disk-free half of the read-only basics: false where main would refuse
 * whatever the disk holds — an option outside the tables, a reader with no
 * path, a search with no root or rooted at the folder itself.
 */
function readOnlyLooksAllowed(command: string, args: string[]): boolean {
  if (command === 'grep' || command === 'rg') {
    const parsed = parseOptions(command === 'rg' ? RG_OPTIONS : GREP_OPTIONS, args)
    if ('bad' in parsed) return false
    const { paths, recursive } = searchShape(command, parsed)
    if (!recursive) return paths.length > 0
    return paths.length > 0 && !paths.some(namesCwd)
  }
  if (command === 'find') return !('bad' in findShape(args))
  const options = PLAIN_OPTIONS[command]
  if (!options) return false
  const parsed = parseOptions(options, args)
  if ('bad' in parsed) return false
  return !(NEEDS_PATH.has(command) && parsed.positionals.length === 0)
}

/**
 * Whether the command could pass the own-command rule, judged without the
 * disk: one simple command that is the agent's own script on a relative path
 * with no `..` (its `uv --cache-dir` and its one trailing `>`/`>>` target, if
 * any, relative with no `..` too), or one of the read-only basics with options from their tables
 * (and, for a recursive search, a root that is not the folder itself). The
 * menu offers Run and Run in background only for these; main decides for real
 * at run time.
 */
export function looksAutoRunnable(command: string): boolean {
  const split = splitCommandRedirect(command.trim())
  if (!split || split.words.length === 0) return false
  const { words, redirect } = split
  const [first] = words
  if (ENV_ASSIGNMENT.test(first)) return false
  // A redirect only after the agent's own script, never after a read-only basic.
  if (READ_ONLY_COMMANDS.has(first)) return redirect === null && readOnlyLooksAllowed(first, words.slice(1))
  const script = scriptWord(words)
  if (script === null) return false
  return [script, ...uvCacheDirs(words), ...(redirect ? [redirect.path] : [])].every(relativeInside)
}

/** A relative path with no `..`: what the disk-free check can say about "inside the folder". */
function relativeInside(path: string): boolean {
  if (path.startsWith('/') || path.startsWith('\\')) return false
  return !path.split(/[/\\]/).includes('..')
}

/** Why a command does not look auto-runnable: several commands, or one the rule does not know to be safe. */
export type AutoRunRefusal = 'several_commands' | 'not_read_only'

/** A here-document's delimiter word after `<<` / `<<-` at `at`, unquoted, and where it ends; null for none (`$((1<<2))`). */
function heredocDelimiter(text: string, at: number): { delim: string; strip: boolean; end: number } | null {
  let i = at
  const strip = text[i] === '-'
  if (strip) i++
  while (text[i] === ' ' || text[i] === '\t') i++
  const match = /^(?:'([A-Za-z_][\w-]*)'|"([A-Za-z_][\w-]*)"|\\?([A-Za-z_][\w-]*))(?=$|[\s;&|<>()])/.exec(text.slice(i, i + 80))
  if (!match) return null
  return { delim: match[1] ?? match[2] ?? match[3], strip, end: i + match[0].length }
}

/**
 * Whether a command line holds more than one command: a second line, or `;`,
 * `|`, `&&` or a background `&` outside quotes (a redirection's `>&` / `&>`
 * is not one). A `#` comment and a here-document's body are not commands:
 * their `;` and line breaks separate nothing, and a line holding only a
 * comment is no second command. Copy only (the guard line's reason);
 * {@link looksAutoRunnable} does not use it.
 */
export function chainsCommands(command: string): boolean {
  const text = command.trim()
  let quote: "'" | '"' | null = null
  /** A line break was passed: the next command word starts a second command. */
  let broken = false
  let wordStart = true
  const heredocs: { delim: string; strip: boolean }[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") { if (ch === "'") quote = null; continue }
    if (ch === '\\') { i++; wordStart = false; if (broken) return true; continue }
    if (quote === '"') { if (ch === '"') quote = null; continue }
    if (ch === '\n') {
      broken = true
      wordStart = true
      // A here-document's body runs to its delimiter line; an unterminated one to the end.
      for (const doc of heredocs) {
        for (;;) {
          const found = text.indexOf('\n', i + 1)
          const end = found === -1 ? text.length : found
          // A `\r\n` line ending still ends the delimiter line.
          const line = text.slice(i + 1, end).replace(/\r$/, '')
          i = end
          if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delim || end >= text.length) break
        }
      }
      heredocs.length = 0
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') { wordStart = true; continue }
    if (ch === '#' && wordStart) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
      continue
    }
    if (broken) return true
    wordStart = false
    if (ch === "'" || ch === '"') { quote = ch; continue }
    // Arithmetic, `$((…))` or `((…))`: its `<<` is a shift and its `|` / `&` are operators on numbers. Skipped to its close.
    if (ch === '(' && text[i + 1] === '(') {
      let depth = 0
      for (; i < text.length; i++) {
        if (text[i] === '(') depth++
        else if (text[i] === ')' && --depth === 0) break
      }
      continue
    }
    // `<<<` is a here-string: one word, no body.
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') { i += 2; continue }
    if (ch === '<' && text[i + 1] === '<') {
      const doc = heredocDelimiter(text, i + 2)
      if (doc) {
        heredocs.push({ delim: doc.delim, strip: doc.strip })
        i = doc.end - 1
        continue
      }
    }
    if (ch === ';' || ch === '|') return true
    if (ch === '&') {
      if (text[i + 1] === '&') return true
      if (text[i - 1] === '>' || text[i + 1] === '>') continue
      // A trailing `&` backgrounds the one command; a comment after it is no second one (a line after it still is, below).
      const rest = text.slice(i + 1).trim()
      if (rest !== '' && !rest.startsWith('#')) return true
    }
  }
  return false
}

/**
 * Why {@link looksAutoRunnable} says no, judged by the same checks; null when
 * it says yes. The Run Script window's guard line says it.
 */
export function autoRunRefusal(command: string): AutoRunRefusal | null {
  if (looksAutoRunnable(command)) return null
  return chainsCommands(command) ? 'several_commands' : 'not_read_only'
}

/**
 * Command names an inline code span may start with to count as a command
 * (with at least one more word). Recognising is not running: anything outside
 * {@link looksAutoRunnable} is offered as Edit and Run… only.
 */
export const KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  'uv', 'uvx', 'python', 'python3', 'pip', 'pip3', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'make',
  'git', 'gh', 'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'wc', 'jq', 'tree', 'du', 'df', 'curl', 'wget',
  'docker', 'cargo', 'go', 'pytest', 'ruff', 'bash', 'sh', 'zsh', 'rm', 'rmdir', 'mv', 'cp', 'mkdir', 'touch',
  'chmod', 'chown', 'kill', 'sed', 'awk', 'open', 'echo', 'printf', 'env', 'export', 'which', 'file', 'stat', 'pwd',
  'cd', 'tar', 'unzip', 'zip', 'ssh', 'scp', 'rsync', 'brew', 'sudo', 'diff', 'sort', 'uniq', 'xargs', 'ps', 'lsof',
  'ping', 'kubectl', 'terraform', 'swift', 'xcodebuild', 'java', 'mvn', 'gradle', 'ruby', 'gem', 'bundle', 'php',
  'composer', 'poetry', 'pipx', 'conda', 'tsc', 'vitest', 'jest', 'eslint', 'prettier', 'black', 'mypy', 'cinna'
])

const SHELL_LANGS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'shell', 'console'])

/** Strip one leading prompt: `$ `, `% `, or `!` (with or without a space after it). */
function stripPrompt(line: string): string {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('$ ') || trimmed.startsWith('% ')) return trimmed.slice(2).trim()
  if (trimmed.startsWith('!')) return trimmed.slice(1).trim()
  return trimmed.trim()
}

/** The inline rule, on a prompt-stripped line: a known command with an argument, or `./something`. */
function inlineCommand(line: string): boolean {
  if (line.startsWith('./') && line.length > 2) return true
  const words = line.split(/\s+/).filter((word) => word !== '')
  return words.length >= 2 && KNOWN_COMMANDS.has(words[0])
}

const commentOrBlank = (line: string): boolean => line === '' || line.startsWith('#')

export interface DetectCommandOptions {
  /** A fenced code block, rather than an inline code span. */
  fenced: boolean
  /** The block's language, lowercased or not; null or empty when it has none. */
  lang?: string | null
}

/**
 * The command a code span or block in a reply holds, or null when it does
 * not look like one. Prompts (`$ `, `% `, a leading `!`) are stripped, so the
 * result is exactly what runs, what the edit dialog shows and what the rule
 * checks. A shell block keeps its non-comment lines; a `console` block only
 * its prompt lines; a block with no language counts only when every line
 * passes the inline rule.
 */
export function detectCommand(text: string, options: DetectCommandOptions): string | null {
  if (!options.fenced) {
    const line = stripPrompt(text.trim())
    if (line === '' || /[\r\n]/.test(line)) return null
    return inlineCommand(line) ? line : null
  }
  const lang = (options.lang ?? '').trim().toLowerCase()
  const raw = text.replace(/\r\n?/g, '\n').split('\n')
  let lines: string[]
  if (lang === 'console') {
    lines = raw.map((line) => line.trimStart())
      .filter((line) => line.startsWith('$ ') || line.startsWith('% '))
      .map((line) => line.slice(2).trim())
      .filter((line) => !commentOrBlank(line))
  } else if (SHELL_LANGS.has(lang)) {
    lines = raw.map(stripPrompt).filter((line) => !commentOrBlank(line))
  } else if (lang === '') {
    const kept = raw.map(stripPrompt).filter((line) => line !== '')
    if (kept.length === 0 || !kept.every(inlineCommand)) return null
    lines = kept
  } else {
    return null
  }
  if (lines.length === 0) return null
  return lines.join('\n')
}

/** The word an output attachment is named after: `output-<first word>.txt`. */
export function commandFirstWord(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? ''
  return safeNameWord(first.split('/').pop() ?? '')
}

/** The part of a word a file name may carry; empty when none of it may. */
function nameSafe(word: string): string {
  return word.replace(/[^A-Za-z0-9._-]/g, '').replace(/^\.+/, '').slice(0, 40)
}

function safeNameWord(word: string): string {
  return nameSafe(word) || 'command'
}

/**
 * The name of a run's output attachment: `output-<script>.txt` (the script's
 * base name, its extension dropped) for an own-script form
 * (`uv run scripts/check.py` → `output-check.txt`), else
 * `output-<first word>.txt`.
 */
export function commandOutputFilename(command: string): string {
  const words = splitCommandRedirect(command.trim())?.words
  const script = words ? scriptWord(words) : null
  if (script !== null) {
    const base = script.split(/[/\\]/).pop() ?? ''
    const dot = base.lastIndexOf('.')
    const stem = dot > 0 ? base.slice(0, dot) : base
    const safe = nameSafe(stem)
    if (safe !== '') return `output-${safe}.txt`
  }
  return `output-${commandFirstWord(command)}.txt`
}
