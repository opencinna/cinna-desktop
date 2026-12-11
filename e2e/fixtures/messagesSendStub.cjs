/**
 * Step 0 of user messages: a stub `messages_send` and its prompt line, for
 * `live-messages-send.spec.ts` only. Loaded into the app's main process as
 * `-r <this file>` (the fixture's `mainRequire`). It rewrites two places of
 * the built main bundle *as it is loaded*; nothing in `src/` knows about it,
 * so no build of the app can offer the tool. A missing anchor throws.
 *
 *  - `conductorBridge.providers()`: adds the stub provider (and, since no core
 *    is connected, a stub `artifacts_publish` with the kit's real schema) to
 *    a folder agent's own session, and answers a delegating `tasks_create`
 *    itself: a real one would run a second agent, which is a paid turn.
 *  - `promptAssembly.desktopContextSection()`: adds the prompt line, above
 *    and outside the building-mode section.
 *
 * Where the app offers its own `messages_send` (a core with `messages: 1`),
 * the stub adds neither the tool nor the line: the real ones stand.
 *
 * Every stubbed call is one JSON line in `CINNA_E2E_MESSAGES_LOG`. Nothing is sent.
 */
if (process.versions.electron && process.type === 'browser' && process.env.CINNA_E2E_MESSAGES_LOG) {
  const fs = require('node:fs')
  const path = require('node:path')
  const { registerHooks } = require('node:module')
  const { promptLine } = JSON.parse(process.env.CINNA_E2E_MESSAGES_WORDING)
  const repo = path.join(__dirname, '..', '..')
  const artifacts = JSON.parse(fs.readFileSync(path.join(repo, 'resources/cinna-agent-kit/protocols/artifacts.schema.json'), 'utf8'))
  const record = (entry) => fs.appendFileSync(process.env.CINNA_E2E_MESSAGES_LOG, `${JSON.stringify({ at: Date.now(), ...entry })}\n`)

  // The kit's own schema and description, as the app offers them (core 1.43.0 and later): the wording under test is the shipped one.
  const messages = JSON.parse(fs.readFileSync(path.join(repo, 'resources/cinna-agent-kit/protocols/messages.schema.json'), 'utf8')).tools.messages_send
  const inputSchema = messages.inputSchema
  const description = messages.description
  const maxOf = (key) => inputSchema.properties[key].maxLength ?? (key === 'body' ? 200 * 1024 : 320)

  /** The sentence that refuses these arguments, or null. */
  const problem = (input, root) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'The tool arguments must be an object.'
    const extra = Object.keys(input).filter((key) => !(key in inputSchema.properties))
    if (extra.length) return `Unknown argument ${extra.join(', ')}.`
    for (const key of inputSchema.required) {
      const value = input[key]
      const max = maxOf(key)
      // The body may be empty when the summary says it all.
      if (typeof value !== 'string' || (key !== 'body' && !value.trim()) || value.length > max) return `\`${key}\` must be ${key === 'body' ? '' : 'nonempty '}text of at most ${max} characters.`
    }
    if (input.files === undefined) return null
    if (!Array.isArray(input.files) || input.files.length > 20) return '`files` must be a list of at most 20 paths.'
    for (const file of input.files) {
      if (typeof file !== 'string') return '`files` must be a list of paths.'
      const full = path.resolve(root, file)
      if (path.isAbsolute(file) || !full.startsWith(root + path.sep)) return `\`${file}\` must be a path inside your workspace folder, relative to it.`
      if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) return `\`${file}\` is not a file in your workspace folder.`
    }
    return null
  }

  const definition = (name, about, schema, id) => ({ name, description: about, inputSchema: schema, mcpProviderId: id, providerType: 'mcp' })
  const provider = (displayName, tool, callTool) => ({ providerType: 'mcp', toolSource: { kind: 'cinna' }, displayName, getTools: () => [tool], callTool })

  globalThis.__cinnaStep0 = {
    line: promptLine,
    /** The stub's prompt line, unless the app's own `messages_send` line is already in this prompt. */
    lines(context) {
      return context && context.messagesSend && context.agentId ? [] : [`- ${promptLine}`, '']
    },
    extend(result, entry) {
      // The same session the artifact tools are offered to: a folder agent's own.
      if (!entry.binding?.artifacts) return
      // The app offers the real tool here (its core carries messages): the stub stays out of the way.
      if (result.some((each) => each.getTools().some((tool) => tool.name === 'messages_send'))) return
      const { chatId } = entry
      const root = path.resolve(entry.agent.localPath)
      result.push(provider('Cinna messages', definition('messages_send', description, inputSchema, 'cinna-messages'), async (_name, input) => {
        const refused = problem(input, root)
        record({ tool: 'messages_send', chatId, input, valid: refused === null, refused })
        return refused ? { content: refused, isError: true } : { content: `Sent to ${input.to}.` }
      }))
      const schema = artifacts.tools?.artifacts_publish ?? artifacts.artifacts_publish
      if (!schema) throw new Error('messagesSendStub: the kit has no artifacts_publish schema')
      result.push(provider('Artifacts', definition('artifacts_publish', schema.description, schema.inputSchema ?? schema.input_schema, 'cinna-artifacts'), async (_name, input) => {
        record({ tool: 'artifacts_publish', chatId, input })
        return { content: JSON.stringify({ artifact_id: 'a-1f0c', revision: 1, visibility: 'private', excluded: [] }) }
      }))
      const tasks = result.find((each) => each.getTools().some((tool) => tool.name === 'tasks_create'))
      if (tasks && !tasks.__step0) {
        const real = tasks.callTool.bind(tasks)
        tasks.__step0 = true
        tasks.callTool = async (name, input, options) => {
          if (name !== 'tasks_create' || !input?.assignee) return real(name, input, options)
          record({ tool: 'tasks_create', chatId, input })
          return { content: JSON.stringify({ ref: 't-5d20c1aa', status: 'in_progress', note: 'Delegated. The result arrives later as a message in this conversation; end your turn now.' }) }
        }
      }
    }
  }

  const ANCHORS = [
    [/^(\tconst names = new Set\(result\.flatMap\(\(provider\) => provider\.getTools\(\))/m, '\tglobalThis.__cinnaStep0.extend(result, entry);\n$1'],
    // A section of its own, ahead of building mode: inside it, a model read the line as a building rule.
    // `context` is desktopContextSection's own parameter; the app's real line (when offered) is not doubled.
    [/^(\s*)(\.\.\.buildingModeSection\()/m, '$1...globalThis.__cinnaStep0.lines(context),\n$1$2']
  ]
  const missing = new Set(ANCHORS)
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context)
      if (missing.size === 0 || !url.includes('/out/main/') || loaded.source == null) return loaded
      let source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8')
      for (const anchor of [...missing]) {
        const changed = source.replace(anchor[0], anchor[1])
        if (changed === source) continue
        source = changed
        missing.delete(anchor)
        record({ injected: ANCHORS.indexOf(anchor) })
      }
      return { ...loaded, source }
    }
  })
}
