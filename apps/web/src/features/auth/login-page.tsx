import { useState } from 'react'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import { toast } from 'sonner'
import {
  LoginForm,
  type AuthMode,
  type AuthStep,
} from '@/components/login-form'
import { AuthLayout } from './auth-layout'
import { EmailCodeScreen } from './email-code-screen'
import { authClient } from '@/lib/auth/client'
import { authClientOperation } from '@/lib/auth/client-result'
import {
  capturePostHogBrowserEvent,
  postHogBrowserClient,
} from '@/lib/posthog-browser'

/**
 * Owns Garden's public authentication surface: account mode (sign in or sign
 * up), the email, credentials and email-code steps, and the Better Auth calls.
 * A password account only gets a session once its email code is entered. Layout and
 * copy follow the Penpot "Onboarding" page; privacy and terms stay linked in
 * the legal line because `/login` is the landing page for signed-out visitors.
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
}) {
  const [mode, setMode] = useState<AuthMode>(initialMode)
  // An invitation already knows the email, so it starts on the credentials.
  const [step, setStep] = useState<AuthStep>(
    lockedEmail ? 'credentials' : 'email',
  )
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [email, setEmail] = useState(initialEmail ?? '')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState(initialError ?? '')
  const [loading, setLoading] = useState(false)
  const [googleLoading, setGoogleLoading] = useState(false)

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

  /** Identifies the person in analytics and leaves the auth screens. */
  const finishSignedIn = (signedInUser: {
    id: string
    email: string
    name: string
  }) => {
    postHogBrowserClient.identify(signedInUser.id, {
      email: signedInUser.email,
      name: signedInUser.name,
    })
    capturePostHogBrowserEvent(
      mode === 'signin'
        ? GARDEN_ANALYTICS_EVENTS.userSignedIn
        : GARDEN_ANALYTICS_EVENTS.userSignedUp,
      { email: signedInUser.email, name: signedInUser.name },
    )
    toast.success(mode === 'signin' ? 'Signed in' : 'Account created')
    onSuccess()
  }

  const failWith = (message: string) => {
    setError(message)
    toast.error(message)
  }

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    setError('')
    if (step === 'email') {
      setStep('credentials')
      return
    }
    if (mode === 'signup' && password !== confirmPassword) {
      setError('Passwords do not match')
      return
    }
    setLoading(true)

    const name = `${firstName.trim()} ${lastName.trim()}`.trim()
    const request =
      mode === 'signin'
        ? authClient.signIn.email({ email, password })
        : authClient.signUp.email({ name, email, password })

    void request
      .then((result) => {
        if (result?.error) {
          // The server sent a fresh code: an unverified account signs in by
          // entering it.
          if (result.error.code === 'EMAIL_NOT_VERIFIED') {
            setStep('verify')
            return
          }
          failWith(result.error.message || 'Authentication failed')
          return
        }
        // Sign-up never returns a session: the account stays unusable until
        // the emailed code proves the address.
        if (mode === 'signup') {
          setStep('verify')
          return
        }
        if (result.data?.user) finishSignedIn(result.data.user)
        else onSuccess()
      })
      .catch((err: unknown) => {
        failWith(err instanceof Error ? err.message : 'Authentication failed')
      })
      .finally(() => setLoading(false))
  }

  /** Checks the emailed code; a correct code verifies and signs in. */
  const handleVerifyCode = async (code: string) => {
    setError('')
    setLoading(true)
    const result = await authClientOperation({
      fallbackMessage: 'Could not verify the code',
      operation: 'verify-email-code',
      request: () => authClient.emailOtp.verifyEmail({ email, otp: code }),
    })
    setLoading(false)
    result.match({
      ok: (response) => {
        if (response.data?.user) finishSignedIn(response.data.user)
        else failWith('Could not verify the code')
      },
      err: (requestError) => failWith(requestError.message),
    })
  }

  const handleResendCode = async () => {
    setError('')
    const result = await authClientOperation({
      fallbackMessage: 'Could not send a new code',
      operation: 'resend-email-code',
      request: () =>
        authClient.emailOtp.sendVerificationOtp({
          email,
          type: 'email-verification',
        }),
    })
    result.match({
      ok: () => {
        toast.success(`New code sent to ${email}`)
      },
      err: (requestError) => failWith(requestError.message),
    })
  }

  const toggleMode = () => {
    setMode((current) => (current === 'signin' ? 'signup' : 'signin'))
    setStep('email')
    setError('')
  }

  // Invitation flows pick the mode server-side (existing users sign in, new
  // users sign up); letting the user flip it strands them with a locked email.
  const modeSwitch = lockedEmail ? null : (
    <p className="flex items-center gap-(--space-1) body-small text-text-secondary">
      {mode === 'signup'
        ? 'Already have an account?'
        : "Don't have an account?"}
      <button
        type="button"
        onClick={toggleMode}
        className="cursor-pointer text-text-brand-secondary underline-offset-4 hover:underline"
      >
        {mode === 'signup' ? 'Log in' : 'Sign up'}
      </button>
    </p>
  )

  if (step === 'verify') {
    return (
      <EmailCodeScreen
        email={email}
        error={error}
        loading={loading}
        onBack={() => {
          setStep('credentials')
          setError('')
        }}
        onSubmitCode={(code) => void handleVerifyCode(code)}
        onResend={() => void handleResendCode()}
      />
    )
  }

  return (
    <AuthLayout
      topRight={
        <div className="flex flex-wrap items-center justify-end gap-x-(--space-6) gap-y-(--space-1)">
          <a
            href="/pricing"
            className="whitespace-nowrap body-small text-text-secondary underline-offset-4 hover:text-text-default hover:underline"
          >
            Plans &amp; pricing
          </a>
          {modeSwitch}
        </div>
      }
    >
      <LoginForm
        mode={mode}
        step={step}
        firstName={firstName}
        lastName={lastName}
        email={email}
        password={password}
        confirmPassword={confirmPassword}
        error={error}
        loading={loading}
        googleAuthEnabled={googleAuthEnabled}
        googleLoading={googleLoading}
        onGoogleSignIn={() => void handleGoogleSignIn()}
        onSubmit={handleSubmit}
        onBack={
          lockedEmail
            ? undefined
            : () => {
                setStep('email')
                setError('')
              }
        }
        onFirstNameChange={setFirstName}
        onLastNameChange={setLastName}
        emailReadonly={lockedEmail}
        invitationStatusMessage={invitationStatusMessage}
        invitationWorkspaceName={invitationWorkspaceName}
        redirectTarget={redirectTarget}
        onEmailChange={lockedEmail ? () => undefined : setEmail}
        onPasswordChange={setPassword}
        onConfirmPasswordChange={setConfirmPassword}
      />
    </AuthLayout>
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
