import { useState } from 'react'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import { toast } from 'sonner'
import { LoginForm } from '@/components/login-form'
import { authClient } from '@/lib/auth/client'
import { authClientOperation } from '@/lib/auth/client-result'
import {
  capturePostHogBrowserEvent,
  postHogBrowserClient,
} from '@/lib/posthog-browser'

/**
 * Owns Garden's public authentication surface and its account-mode state.
 * Privacy and terms now remain visible below the panel because `/login` is the
 * current landing page after `/` redirects unauthenticated visitors here.
 *
 * Password sign-up and password sign-in for an unconfirmed address both leave
 * the person without a session (Better Auth `requireEmailVerification`), so
 * those paths switch the panel into `check-email` instead of calling
 * `onSuccess`. See `docs/concepts/features/account-verification.md`.
 */
export function LoginPage({
  onSuccess,
  initialEmail,
  initialMode = 'signin',
  invitationStatusMessage,
  invitationWorkspaceName,
  lockedEmail = false,
  redirectTarget,
  googleAuthEnabled = false,
  initialError,
  verifiedMessage,
}: {
  onSuccess: () => void
  googleAuthEnabled?: boolean
  initialEmail?: string
  initialError?: string
  initialMode?: 'signin' | 'signup'
  invitationStatusMessage?: string
  invitationWorkspaceName?: string
  lockedEmail?: boolean
  /**
   * Sanitized post-auth target (usually an invite link). Threaded into the
   * forgot-password link so the recovery detour returns to the same flow.
   */
  redirectTarget?: string
  /** Shown after the emailed verification link returns to the sign-in screen. */
  verifiedMessage?: string
}) {
  const [mode, setMode] = useState<'signin' | 'signup'>(initialMode)
  const [name, setName] = useState('')
  const [email, setEmail] = useState(initialEmail ?? '')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(initialError ?? '')
  const [loading, setLoading] = useState(false)
  const [googleLoading, setGoogleLoading] = useState(false)
  const [resending, setResending] = useState(false)
  const [checkEmailFor, setCheckEmailFor] = useState<string | null>(null)

  const postAuthTarget = redirectTarget ?? '/home'

  /**
   * Starts Google OAuth with the route's sanitized destination. Invitation
   * pages also send the locked invite email as a login hint. Google can suggest
   * that account, while server-side invitation acceptance remains the final
   * matching-email check. Better Auth can reject the request or resolve with an
   * error payload, so `authClientOperation` normalizes both failure paths.
   */
  const handleGoogleSignIn = async () => {
    setGoogleLoading(true)
    setError('')

    const result = await authClientOperation({
      fallbackMessage: 'Could not continue with Google',
      operation: 'google-sign-in',
      request: () =>
        authClient.signIn.social({
          provider: 'google',
          callbackURL: redirectTarget ?? '/workspace',
          errorCallbackURL: currentOAuthErrorCallbackURL(),
          loginHint: lockedEmail ? email : undefined,
        }),
    })

    result.match({
      ok: () => undefined,
      err: (requestError) => {
        setGoogleLoading(false)
        setError(requestError.message)
        toast.error(requestError.message)
      },
    })
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setLoading(true)
    setError('')

    const result = await authClientOperation({
      fallbackMessage: 'Authentication failed',
      operation: mode === 'signin' ? 'email-sign-in' : 'email-sign-up',
      request: () =>
        mode === 'signin'
          ? authClient.signIn.email({
              email,
              password,
              callbackURL: postAuthTarget,
            })
          : authClient.signUp.email({
              name,
              email,
              password,
              callbackURL: postAuthTarget,
            }),
    })
    setLoading(false)

    await result.match({
      ok: async (response) => {
        // Under `requireEmailVerification`, Better Auth's sign-up returns
        // `{ token: null, user }` for both a fresh and an existing address, and
        // unverified sign-in throws `EMAIL_NOT_VERIFIED`. Only a real session
        // token means the person is signed in; anything else belongs on the
        // check-email screen.
        const authenticatedUser = response.data?.user
        if (!response.data?.token || !authenticatedUser) {
          setCheckEmailFor(email)
          // Sign-up can't tell a fresh address from an existing one (Better
          // Auth returns the same generic payload), so this promise stays
          // conditional rather than claiming a link was just sent.
          toast.success(
            'If that address needs confirming, a link is on its way',
          )
          return
        }

        postHogBrowserClient.identify(authenticatedUser.id, {
          email: authenticatedUser.email,
          name: authenticatedUser.name,
        })
        capturePostHogBrowserEvent(
          mode === 'signin'
            ? GARDEN_ANALYTICS_EVENTS.userSignedIn
            : GARDEN_ANALYTICS_EVENTS.userSignedUp,
          {
            email: authenticatedUser.email,
            name: authenticatedUser.name,
          },
        )
        toast.success(mode === 'signin' ? 'Signed in' : 'Account created')
        onSuccess()
      },
      err: async (requestError) => {
        if (requestError.code === 'EMAIL_NOT_VERIFIED') {
          // Sign-in re-sends the link (`sendOnSignIn`), so the next step is
          // reading the inbox rather than retrying the password.
          setCheckEmailFor(email)
          toast.success('Check your email to confirm your address')
          return
        }

        setError(requestError.message)
        toast.error(requestError.message)
      },
    })
  }

  /** Re-requests a link for an unconfirmed account without leaking existence. */
  const handleResendVerification = async () => {
    if (!checkEmailFor) return
    setResending(true)

    const result = await authClientOperation({
      fallbackMessage: 'Could not send the confirmation email',
      operation: 'send-verification-email',
      request: () =>
        authClient.sendVerificationEmail({
          email: checkEmailFor,
          callbackURL: postAuthTarget,
        }),
    })
    setResending(false)

    result.match({
      ok: () => toast.success('Sent. Check your inbox again.'),
      err: (requestError) => toast.error(requestError.message),
    })
  }

  /** Returns from the check-email state to the form for the same address. */
  const handleBackToForm = () => {
    setCheckEmailFor(null)
    setError('')
  }

  return (
    <div className="relative flex min-h-dvh flex-col overflow-y-auto px-6 py-6">
      <main className="flex flex-1 items-center justify-center py-4">
        <LoginForm
          className="relative z-10 w-full max-w-sm"
          mode={mode}
          name={name}
          email={email}
          password={password}
          error={error}
          loading={loading}
          googleAuthEnabled={googleAuthEnabled}
          googleLoading={googleLoading}
          onGoogleSignIn={() => void handleGoogleSignIn()}
          onSubmit={handleSubmit}
          onNameChange={setName}
          emailReadonly={lockedEmail}
          modeLocked={lockedEmail}
          invitationStatusMessage={invitationStatusMessage}
          invitationWorkspaceName={invitationWorkspaceName}
          verifiedMessage={verifiedMessage}
          redirectTarget={redirectTarget}
          onEmailChange={lockedEmail ? () => undefined : setEmail}
          onPasswordChange={setPassword}
          onToggleMode={() =>
            setMode((current) => (current === 'signin' ? 'signup' : 'signin'))
          }
          checkEmail={{
            email: checkEmailFor ?? email,
            resending,
            onResend: () => void handleResendVerification(),
            onBack: handleBackToForm,
          }}
          checkingEmail={checkEmailFor !== null}
        />
      </main>
      <footer className="relative z-10 flex items-center justify-center gap-4 pt-3 text-xs text-muted-foreground">
        <a
          href="/privacy"
          className="transition-colors hover:text-foreground hover:underline hover:underline-offset-4"
        >
          Privacy
        </a>
        <a
          href="/terms"
          className="transition-colors hover:text-foreground hover:underline hover:underline-offset-4"
        >
          Terms
        </a>
      </footer>
    </div>
  )
}

/**
 * Returns OAuth failures to the current Garden auth route. Better Auth otherwise
 * uses its generic error page. Old OAuth error parameters are removed so a retry
 * produces one current error code while preserving the invitation redirect.
 */
function currentOAuthErrorCallbackURL() {
  const url = new URL(window.location.href)
  url.searchParams.delete('error')
  url.searchParams.delete('error_description')
  return url.toString()
}
