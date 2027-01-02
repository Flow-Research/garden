import { describe, expect, it } from 'vitest'
import { verificationErrorMessage } from './verification-error'

describe('verificationErrorMessage', () => {
  it.each([
    ['TOKEN_EXPIRED', /expired/i],
    ['INVALID_TOKEN', /no longer valid/i],
    ['USER_NOT_FOUND', /no longer matches an account/i],
    ['INVALID_USER', /sign out/i],
  ])('explains %s with actionable copy', (code, pattern) => {
    expect(verificationErrorMessage(code)).toMatch(pattern)
  })

  it('falls back to retry copy for unknown codes', () => {
    expect(verificationErrorMessage('SOMETHING_NEW')).toBe(
      'We could not verify that link. Sign in again to get a fresh one.',
    )
  })

  it('returns undefined when the route has no error', () => {
    expect(verificationErrorMessage(undefined)).toBeUndefined()
  })
})
