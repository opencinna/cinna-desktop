import { describe, it, expect } from 'vitest'
import { isAcpAuthRefusal } from './acpAuthRefusal'

/** The one "the login is gone" test every engine and the connect's verify share. */
describe('isAcpAuthRefusal', () => {
  it('is -32000 with Authentication required — Claude Code, Codex and Antigravity alike', () => {
    expect(isAcpAuthRefusal({ code: -32000, message: 'Authentication required' })).toBe(true)
    expect(isAcpAuthRefusal(Object.assign(new Error('authentication required'), { code: -32000 }))).toBe(true)
  })

  it('is -32000 with Antigravity’s logged_out or onboarding_failed reason', () => {
    expect(isAcpAuthRefusal({ code: -32000, message: 'Logged out. Sign in again', data: { reason: 'logged_out' } })).toBe(true)
    expect(isAcpAuthRefusal({ code: -32000, message: 'x', data: { reason: 'onboarding_failed' } })).toBe(true)
  })

  it('is nothing else: another code, another message, a rate limit, a timeout, a non-object', () => {
    expect(isAcpAuthRefusal({ code: -32603, message: 'Authentication required' })).toBe(false)
    expect(isAcpAuthRefusal({ code: -32000, message: 'Rate limit reached', data: { errorKind: 'rate_limit' } })).toBe(false)
    expect(isAcpAuthRefusal(new Error('prompt timed out'))).toBe(false)
    expect(isAcpAuthRefusal('Authentication required')).toBe(false)
    expect(isAcpAuthRefusal(null)).toBe(false)
  })
})
