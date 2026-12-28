/**
 * Maps Better Auth's email-verification failure codes to Garden copy. The
 * verify-email route appends `?error=<CODE>` to the emailed callback URL when
 * the token is expired, already used past its lifetime, or bound to a missing
 * account, so the sign-in screen can explain the failure instead of showing a
 * bare form. Source: better-auth 1.7.16 `email-verification.mjs`
 * `redirectOnError` and `BASE_ERROR_CODES`.
 */
export function verificationErrorMessage(error: unknown) {
  if (typeof error !== 'string') return undefined

  switch (error) {
    case 'TOKEN_EXPIRED':
      return 'That verification link expired. Sign in again to get a fresh one.'
    case 'INVALID_TOKEN':
      return 'That verification link is no longer valid. Sign in again to get a fresh one.'
    case 'USER_NOT_FOUND':
      return 'That verification link no longer matches an account. Create an account again or ask an admin for a new invite.'
    case 'INVALID_USER':
      return 'Sign out before opening a verification link for a different account.'
    default:
      return 'We could not verify that link. Sign in again to get a fresh one.'
  }
}
