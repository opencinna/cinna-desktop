import { describe, expect, it } from 'vitest'
import { hasWorkingRuntime, type RuntimeSetup } from './desktopApps'

describe('hasWorkingRuntime', () => {
  const none: RuntimeSetup['cli'] = {
    claude: { auth: 'unknown', installed: false },
    codex: { auth: 'unknown', installed: false },
    antigravity: { auth: 'unknown', installed: false }
  }
  const setup = (patch: Partial<RuntimeSetup> = {}): RuntimeSetup => ({
    defaultEngine: 'opencode',
    hasActiveCredential: false,
    cli: none,
    ...patch
  })

  it('is false on a Mac with nothing: no credential, no CLI', () => {
    expect(hasWorkingRuntime(setup())).toBe(false)
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude' }))).toBe(false)
  })

  it('is true for OpenCode with a credential, and only when OpenCode is the Default runtime', () => {
    expect(hasWorkingRuntime(setup({ hasActiveCredential: true }))).toBe(true)
    // Claude is the default but not signed in: the key does not make that work.
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude', hasActiveCredential: true }))).toBe(false)
  })

  it('is true for a signed-in CLI, whichever engine is the default', () => {
    const claudeIn = { ...none, claude: { auth: 'logged_in' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude', cli: claudeIn }))).toBe(true)
    expect(hasWorkingRuntime(setup({ defaultEngine: 'opencode', cli: claudeIn }))).toBe(true)
    const codexIn = { ...none, codex: { auth: 'logged_in' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude', cli: codexIn }))).toBe(true)
  })

  it('counts Antigravity exactly like the other two', () => {
    const antigravityIn = { ...none, antigravity: { auth: 'logged_in' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'opencode', cli: antigravityIn }))).toBe(true)
    const unsure = { ...none, antigravity: { auth: 'unknown' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'antigravity', cli: unsure }))).toBe(true)
    const out = { ...none, antigravity: { auth: 'logged_out' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'antigravity', cli: out }))).toBe(false)
  })

  it('treats an unknown login as working only when the CLI is installed', () => {
    const unsure = { ...none, claude: { auth: 'unknown' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude', cli: unsure }))).toBe(true)
    // No binary answers unknown too: that is the Mac the offer is for.
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude', cli: none }))).toBe(false)
  })

  it('is false for an installed CLI that is signed out', () => {
    const out = { ...none, claude: { auth: 'logged_out' as const, installed: true } }
    expect(hasWorkingRuntime(setup({ defaultEngine: 'claude', cli: out }))).toBe(false)
  })
})
