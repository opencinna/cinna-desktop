import { describe, expect, it } from 'vitest'
import { personLabel, recipientLabel } from './messages'

describe('personLabel', () => {
  it('names a person with the email, in the account form', () => {
    expect(personLabel({ id: 'a', name: 'Ann Lee', email: 'ann@x.com' })).toBe('Ann Lee <ann@x.com>')
  })
  it('is the email alone without a name, or when the name is the email', () => {
    expect(personLabel({ id: 'a', name: '', email: 'ann@x.com' })).toBe('ann@x.com')
    expect(personLabel({ id: 'a', name: '  ', email: 'ann@x.com' })).toBe('ann@x.com')
    expect(personLabel({ id: 'a', name: 'ann@x.com', email: 'ann@x.com' })).toBe('ann@x.com')
  })
  it('says Deleted user for an account that is gone', () => {
    expect(personLabel(null)).toBe('Deleted user')
  })
  it('recipientLabel is the same form, no brackets around the email', () => {
    expect(recipientLabel({ email: 'bob@x.com', fullName: 'Bob Ray' })).toBe('Bob Ray <bob@x.com>')
    expect(recipientLabel({ email: 'bob@x.com', fullName: null })).toBe('bob@x.com')
  })
})
