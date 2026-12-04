import { describe, expect, it } from 'vitest'
import { commandArgFields, composeCommandMessage, sanitizeSentCommand, sentCommandFor, type CliCommand, type CliCommandPlugin } from './cliCommands'

const plugin = (over: Partial<CliCommandPlugin>): CliCommandPlugin => ({ name: 'p', title: 'P', argumentHint: null, args: [], ...over })

describe('commandArgFields', () => {
  it('draws a field per named arg, in order', () => {
    expect(commandArgFields(plugin({ args: ['task_url', 'pr-number'] }))).toEqual([
      { label: 'Task url', placeholder: '', freeText: false },
      { label: 'Pr number', placeholder: '', freeText: false }
    ])
  })

  it('reads an all-bracket hint as positional fields', () => {
    expect(commandArgFields(plugin({ argumentHint: '[pr-number] <priority>' })).map((f) => [f.label, f.placeholder, f.freeText])).toEqual([
      ['Pr number', 'pr-number', false],
      ['Priority', 'priority', false]
    ])
  })

  it('reads any other hint as one free-text field with the hint as placeholder', () => {
    expect(commandArgFields(plugin({ argumentHint: 'Title of page [optional parent name or ID]' }))).toEqual([
      { label: 'Arguments', placeholder: 'Title of page [optional parent name or ID]', freeText: true }
    ])
  })

  it('draws nothing for a command that declares no arguments', () => {
    expect(commandArgFields(plugin({}))).toEqual([])
    expect(commandArgFields(plugin({ argumentHint: '   ' }))).toEqual([])
  })
})

describe('composeCommandMessage', () => {
  const positional = commandArgFields(plugin({ argumentHint: '[a] [b] [c]' }))
  it('is the bare command with nothing filled', () => {
    expect(composeCommandMessage('/p:x', positional, ['', '', ''])).toBe('/p:x')
  })
  it('quotes a positional value with spaces, keeps an empty one between as "", drops empty trailing ones', () => {
    expect(composeCommandMessage('/p:x', positional, ['Q1 plan', '', 'z'])).toBe('/p:x "Q1 plan" "" z')
    expect(composeCommandMessage('/p:x', positional, ['one', '', ''])).toBe('/p:x one')
  })
  it('escapes a quote or backslash so the value splits back as typed', async () => {
    const { splitCommandArgs } = await import('./cliCommands')
    for (const value of ['"abc', 'say "hi" now', 'a\\b', 'plain']) {
      const message = composeCommandMessage('/p:x', positional, [value, 'next', ''])
      expect(splitCommandArgs(message.slice('/p:x '.length)), value).toEqual([value, 'next'])
    }
  })
  it('passes a free-text value through as typed', () => {
    const free = commandArgFields(plugin({ argumentHint: 'query terms' }))
    expect(composeCommandMessage('/p:x', free, ['  Q1 "road" map '])).toBe('/p:x Q1 "road" map')
  })
})

describe('parseCommandInvocation and runAgainForm', () => {
  const search = { slug: 'notion:search', name: 'search', description: '', command: '/notion:search', plugin: plugin({ argumentHint: 'query terms' }) }
  const own = { slug: 'check', name: 'check', description: '', command: '/run:check' }
  it('reads a plugin command and its arguments, and nothing else', async () => {
    const { parseCommandInvocation } = await import('./cliCommands')
    expect(parseCommandInvocation('  /notion:search Q1\nroadmap ', [own, search])).toMatchObject({ command: { slug: 'notion:search' }, args: 'Q1\nroadmap' })
    expect(parseCommandInvocation('/notion:search', [search])?.args).toBe('')
    expect(parseCommandInvocation('/notion:find x', [search])).toBeNull()
    expect(parseCommandInvocation('/check', [own])).toBeNull()
    expect(parseCommandInvocation('hi /notion:search', [search])).toBeNull()
  })
  it('Run again fills the command’s fields when the arguments fit, and repeats them exactly when they do not', async () => {
    const { runAgainForm } = await import('./cliCommands')
    expect(runAgainForm(plugin({ argumentHint: 'query terms' }), 'Q1 "road" map').values).toEqual(['Q1 "road" map'])
    expect(runAgainForm(plugin({ argumentHint: '[a] [b]' }), '"Q1 plan" x')).toMatchObject({ values: ['Q1 plan', 'x'] })
    expect(runAgainForm(plugin({ args: ['a', 'b'] }), 'one').values).toEqual(['one', ''])
    // More words than fields: one free-text field holding the arguments as sent, so Send gives `$1=a` again.
    const extra = runAgainForm(plugin({ args: ['only'] }), 'a b')
    expect(extra.fields).toEqual([{ label: 'Arguments', placeholder: '', freeText: true }])
    expect(composeCommandMessage('/x', extra.fields, extra.values)).toBe('/x a b')
    expect(runAgainForm(plugin({}), '').fields).toEqual([])
    expect(runAgainForm(plugin({}), 'stray').values).toEqual(['stray'])
  })
  it('Run again re-sends the very text that was sent, never a re-quoted one', async () => {
    const { runAgainForm } = await import('./cliCommands')
    for (const args of ['C:\\dir x', 'a"b c', '"Q1 plan"  x', 'one\ntwo']) {
      const form = runAgainForm(plugin({ args: ['a', 'b'] }), args)
      expect(composeCommandMessage('/x', form.fields, form.values), args).toBe(`/x ${args}`)
    }
  })
  it('leaves a value with a backslash and no space unquoted', () => {
    expect(composeCommandMessage('/p:x', commandArgFields(plugin({ args: ['path'] })), ['C:\\dir'])).toBe('/p:x C:\\dir')
  })
})

describe('sentCommandFor', () => {
  const search: CliCommand = { slug: 'notion:search', name: 'search', description: 'Find', command: '/notion:search', plugin: plugin({ name: 'notion', title: 'Notion' }) }
  const tasks: CliCommand = { slug: 'notion:tasks', name: 'tasks', description: '', command: '/notion:tasks', plugin: plugin({ name: 'notion', title: 'Notion' }) }
  const build: CliCommand = { slug: 'notion:tasks:build', name: 'build', description: '', command: '/notion:tasks:build', plugin: plugin({ name: 'notion', title: 'Notion' }) }
  const check: CliCommand = { slug: 'check', name: 'Check', description: 'Run checks', command: '/run:check' }
  const all = [search, tasks, build, check]
  it('finds the command the text opens with, followed by whitespace or the end', () => {
    expect(sentCommandFor('/notion:search Q1 plan', all)).toBe(search)
    expect(sentCommandFor('  /notion:search\n', all)).toBe(search)
    expect(sentCommandFor('/notion:tasks:build x', all)).toBe(build)
    expect(sentCommandFor('/notion:tasks', all)).toBe(tasks)
    expect(sentCommandFor('/run:check', all)).toBe(check)
  })
  it('is null for a longer token, text before it, or an unknown command', () => {
    expect(sentCommandFor('/notion:searching', all)).toBeNull()
    expect(sentCommandFor('please /notion:search', all)).toBeNull()
    expect(sentCommandFor('/notion:find x', all)).toBeNull()
    expect(sentCommandFor('/notion:search', [])).toBeNull()
  })
})

describe('sanitizeSentCommand', () => {
  const good = {
    slug: 'notion:search', name: 'search', description: 'Find pages', command: '/notion:search',
    plugin: { name: 'notion', title: 'Notion', argumentHint: '[query]', args: ['query'] }
  }
  it('keeps a well-formed command the content opens with, and only its known fields', () => {
    expect(sanitizeSentCommand({ ...good, extra: 'x', plugin: { ...good.plugin, extra: 1 } }, ' /notion:search Q1 ')).toEqual(good)
    expect(sanitizeSentCommand({ slug: 'check', name: 'Check', description: '', command: '/run:check' }, '/run:check')).toEqual({ slug: 'check', name: 'Check', description: '', command: '/run:check' })
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, argumentHint: null, args: [] } }, '/notion:search')?.plugin?.argumentHint).toBeNull()
  })
  it('drops wrong types', () => {
    expect(sanitizeSentCommand(null, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand('x', '/notion:search')).toBeNull()
    expect(sanitizeSentCommand([good], '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, slug: 1 }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, description: undefined }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, command: 'notion:search' }, 'notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: 'notion' }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, args: 'query' } }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, args: [1] } }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, argumentHint: 3 } }, '/notion:search')).toBeNull()
  })
  it('drops a command the content does not open with', () => {
    expect(sanitizeSentCommand(good, 'please /notion:search')).toBeNull()
    expect(sanitizeSentCommand(good, '/notion:searching')).toBeNull()
    expect(sanitizeSentCommand(good, '/notion:find x')).toBeNull()
  })
  it('drops an oversized field', () => {
    const long = 'x'.repeat(301)
    expect(sanitizeSentCommand({ ...good, name: long }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, description: long }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, argumentHint: 'h'.repeat(501) } }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, args: Array(10).fill('a') } }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, args: ['a'.repeat(101)] } }, '/notion:search')).toBeNull()
    expect(sanitizeSentCommand({ ...good, plugin: { ...good.plugin, args: Array(9).fill('a') } }, '/notion:search')).not.toBeNull()
  })
})
