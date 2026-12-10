import { describe, expect, it } from 'vitest'
import { describePermissionAction, describePermissionResource, parsePermissionRequest } from './localAgentRequests'

describe('describePermissionAction', () => {
  it("words OpenCode's skill ask as a verb phrase", () => {
    expect(describePermissionAction('skill')).toBe('load a skill')
  })

  it('words every Antigravity tool kind as a verb phrase, never as the raw action', () => {
    for (const kind of ['execute', 'edit', 'delete', 'move', 'read', 'search', 'fetch', 'other']) {
      const action = `antigravity:${kind}`
      expect(describePermissionAction(action)).not.toBe(action)
    }
    expect(describePermissionAction('antigravity:execute')).toBe('run a command')
    expect(describePermissionAction('antigravity:edit')).toBe('edit a file')
  })
})

describe('parsePermissionRequest', () => {
  it('keeps a chat runtime’s grant scope, so a block re-read from history still says "this chat"', () => {
    // Mutation: drop `rememberScope` from the parse and a reloaded block says "this agent".
    expect(parsePermissionRequest({ action: 'Bash', resources: ['ls'], rememberScope: 'chat' })).toMatchObject({ rememberScope: 'chat' })
    expect(parsePermissionRequest({ action: 'Bash', resources: ['ls'], rememberScope: 'agent' })).not.toHaveProperty('rememberScope')
    expect(parsePermissionRequest({ action: 'Bash', resources: ['ls'] })).not.toHaveProperty('rememberScope')
  })
})

describe('describePermissionResource', () => {
  it('reads a Codex command grant key back as the command and its folder', () => {
    const key = JSON.stringify({ rawInput: { command: 'uv run check.py', cwd: '/a' }, title: 'Run command' })
    expect(describePermissionResource('codex:execute', key)).toEqual({ text: 'uv run check.py', cwd: '/a' })
    expect(describePermissionResource('codex:execute', JSON.stringify({ rawInput: { command: ['git', 'status'], cwd: '/a' } })))
      .toEqual({ text: 'git status', cwd: '/a' })
  })

  it('keeps the part of the scope a command line does not show', () => {
    const socks = JSON.stringify({ rawInput: { command: 'connect', cwd: '/a' }, title: 'socks5Tcp network access to host' })
    expect(describePermissionResource('codex:execute', socks).note).toBe('network access to host (TCP)')
    const elevated = JSON.stringify({ rawInput: { command: 'build', cwd: '/a', additionalPermissions: { network: {} } }, title: 'Run command' })
    expect(describePermissionResource('codex:execute', elevated).note).toBe('with extra permissions: network')
  })

  it('reads an Antigravity command key', () => {
    expect(describePermissionResource('antigravity:execute', JSON.stringify({ command: 'ls', cwd: '/b' }))).toEqual({ text: 'ls', cwd: '/b' })
  })

  it('returns anything else verbatim', () => {
    expect(describePermissionResource('bash', '{"command":"ls"}')).toEqual({ text: '{"command":"ls"}' })
    expect(describePermissionResource('codex:execute', 'not json')).toEqual({ text: 'not json' })
    const noCommand = JSON.stringify({ command: null, cwd: null })
    expect(describePermissionResource('antigravity:execute', noCommand)).toEqual({ text: noCommand })
  })
})
