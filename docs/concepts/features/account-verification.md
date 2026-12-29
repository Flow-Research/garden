---
title: Account verification gates sign-in, invites, and password reset
description: How Garden confirms a password account's email before it can sign in or accept an invitation, what the sign-up and unverified sign-in screens do, and which tests prove the gate.
status: current
owner: '@Umoren'
last_reviewed: 2026-12-28
---

Related issue: security tracker G-05.

A password account starts unconfirmed. Better Auth's `emailAndPassword.requireEmailVerification` in `apps/web/src/lib/auth/instance.ts` keeps `emailVerified` false until the person opens the emailed link, and Garden refuses to trade an unconfirmed address for anything that grants access. Before this gate, signing up with an address you did not control and clicking an invitation sent to that address joined the workspace on an unverified account.

## What each flow does

| Flow                       | Unconfirmed account                                                                                                 | Confirmed account                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Password sign-up           | Creates the user and sends a confirmation link. Returns `{ token: null, user }` with no session cookie.            | Not applicable: every new password user is unconfirmed. |
| Password sign-in           | Rejects with `403 EMAIL_NOT_VERIFIED`, re-sends the link (`sendOnSignIn`), and sends no session cookie.             | Signs in and sets the session cookie.     |
| Google sign-in             | Sets `emailVerified` from Google's `email_verified` claim, so a Google-first account is confirmed.                  | Signs in.                                 |
| Invitation acceptance      | `acceptInvitationWithSession` returns `reason: 'email_unverified'` before any membership or status change.          | Accepts and activates the workspace.      |
| Password reset             | Updates the password and revokes sessions, but does not confirm the address; the account still cannot sign in.      | Updates the password and revokes sessions. |

The verification email comes from `sendAccountVerificationEmail` in `apps/web/src/lib/server/email/verification.ts`, which posts the one-time URL through Resend. `RESEND_API_KEY` is therefore required for registration; without it sign-up fails loudly instead of leaving a user who can never sign in.

## Existing accounts

Turning on `requireEmailVerification` would have locked out every password account created before it, because sign-up never set `emailVerified` and the column default is `false`. Migration `0089_backfill_verified_password_accounts` marks `email_verified = true` on any user that already has a `credential` account, on the basis that they have used the address. Accounts created after this change still start unconfirmed and must open the emailed link. The migration runs as part of the normal `db:migrate` deploy step and needs no manual action.

## What people see

`LoginPage` switches the auth panel to a check-email state when sign-up returns no session, and when sign-in is rejected with `EMAIL_NOT_VERIFIED`. That state names the address, offers **Resend confirmation email**, and offers **Back to sign in**. Sign-up, sign-in, and resend all carry the sanitized `redirect` (usually an invite link) as Better Auth's `callbackURL`, so the emailed link returns to the same flow.

The link lands on `/api/auth/verify-email`. On success Better Auth redirects to the callback with `?verified=1`; the login and signup routes turn that into an "Email confirmed" line. On failure the callback carries `?error=TOKEN_EXPIRED`, `INVALID_TOKEN`, or `USER_NOT_FOUND`, and `verificationErrorMessage` in `apps/web/src/lib/auth/verification-error.ts` explains it. Verification does not create a session (`autoSignInAfterVerification` is off), so the person signs in once the address is confirmed.

When an unconfirmed session opens an invite, the invitation page shows the `email_unverified` copy and a **Send confirmation link** button that calls `sendVerificationEmail` for the signed-in address with the invite as its callback.

## Where the gate lives

- `apps/web/src/lib/server/invitation-acceptance.ts` returns `email_unverified` after the address matches the invitation and before membership, status, or expiry checks. The same reason maps Better Auth's `EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION`.
- `apps/web/src/lib/invitation-flow.ts` owns the `email_unverified` reason and its message.
- `apps/web/src/lib/auth/instance.ts` configures `emailVerification` (`sendOnSignUp`, `sendOnSignIn`, one-hour `expiresIn`) next to `requireEmailVerification`.

## Proof

- `apps/web/src/lib/server/invitations.integration.test.ts` rejects an unconfirmed matching-email session and accepts a confirmed one.
- `apps/web/src/features/auth/login-page.test.tsx` covers the check-email state, resend, unverified sign-in handling, and redirect preservation.
- `apps/web/src/lib/auth/instance.test.ts` pins `requireEmailVerification` and the verification mailer.
- `apps/web/src/lib/server/email/verification-email.test.ts` and `apps/web/src/lib/auth/verification-error.test.ts` cover the email markup and callback error copy.

Integration fixtures that need a session confirm the seeded row and sign in (`apps/web/src/test/verified-user.ts`), because sign-up no longer issues a cookie.
