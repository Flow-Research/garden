import { useState, type ReactNode } from 'react'
import { cn } from '@garden/ui/lib/utils'
import { Spinner } from '@garden/ui/components/ui/spinner'
import { EyeIcon, EyeOffIcon } from 'lucide-react'
import { toast } from 'sonner'
import { BrandGithubIcon } from '@/components/icons/brand-github-icon'
import { BrandGoogleIcon } from '@/components/icons/brand-google-icon'
import {
  FIELD_INPUT,
  GoBackPill,
  OnboardingField,
  OrDivider,
  OutlineButton,
  PrimaryButton,
} from '@/features/onboarding/onboarding-ui'

export type AuthMode = 'signin' | 'signup'
/**
 * Email first, then the rest of the credentials (Penpot "Onboarding" page).
 * After the credentials, an unverified email is checked with a code
 * (EmailCodeScreen): always after sign-up, and on sign-in when needed.
 */
export type AuthStep = 'email' | 'verify' | 'credentials'

/**
 * Sign-in / sign-up form from the Penpot "Onboarding" page.
 *
 * Both modes start with the work email alone. Sign-in then asks for the
 * password; sign-up asks for first and last name, the company email again,
 * and a password with confirmation. Invitation links skip the email step
 * because the invited address is already known and locked.
 *
 * The email step offers "Continue with email" and, under an "Or" divider,
 * Google and GitHub in both modes. Google runs the real flow when the server
 * has it configured. GitHub has no sign-in provider yet, so it (and Google
 * when unconfigured) only says the option is not available yet.
 */
export function LoginForm({
  className,
  mode,
  step,
  firstName,
  lastName,
  email,
  emailReadonly = false,
  invitationStatusMessage,
  invitationWorkspaceName,
  password,
  confirmPassword,
  error,
  loading = false,
  googleAuthEnabled = false,
  googleLoading = false,
  redirectTarget,
  onGoogleSignIn,
  onGitHubSignIn,
  onSubmit,
  onBack,
  onFirstNameChange,
  onLastNameChange,
  onEmailChange,
  onPasswordChange,
  onConfirmPasswordChange,
}: {
  className?: string
  mode: AuthMode
  step: AuthStep
  firstName: string
  lastName: string
  email: string
  emailReadonly?: boolean
  invitationStatusMessage?: string
  invitationWorkspaceName?: string
  password: string
  confirmPassword: string
  error?: string
  loading?: boolean
  googleAuthEnabled?: boolean
  googleLoading?: boolean
  redirectTarget?: string
  onGoogleSignIn?: () => void
  /** GitHub sign-in; without it the button says it is not available yet. */
  onGitHubSignIn?: () => void
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void
  /** Back to the email step; omitted when there is no email step to return to. */
  onBack?: () => void
  onFirstNameChange: (value: string) => void
  onLastNameChange: (value: string) => void
  onEmailChange: (value: string) => void
  onPasswordChange: (value: string) => void
  onConfirmPasswordChange: (value: string) => void
}) {
  const isSignup = mode === 'signup'
  const busy = loading || googleLoading
  const invitationLine = invitationWorkspaceName
    ? isSignup
      ? `Use this invite email to join ${invitationWorkspaceName}.`
      : `Use the invited account to join ${invitationWorkspaceName}.`
    : undefined
  // Keeps the invitation redirect alive through the recovery detour so a reset
  // returns the user to the invite instead of a bare workspace.
  const forgotPasswordHref = (() => {
    const params = new URLSearchParams()
    const trimmedEmail = email.trim()
    if (trimmedEmail) params.set('email', trimmedEmail)
    if (redirectTarget) params.set('redirect', redirectTarget)
    const query = params.toString()
    return query ? `/forgot-password?${query}` : '/forgot-password'
  })()

  // The sign-up details step opens with "Go back" in place of the heading.
  const showBackInsteadOfHeading = isSignup && step === 'credentials' && onBack

  const emailField = (
    <OnboardingField
      label={
        isSignup && step === 'credentials' ? 'Company Email' : 'Work Email'
      }
      htmlFor="email"
      required
    >
      <input
        id="email"
        type="email"
        className={FIELD_INPUT}
        value={email}
        onChange={(event) => onEmailChange(event.target.value)}
        placeholder="you@company.com"
        autoComplete="email"
        autoFocus={step === 'email' && !emailReadonly}
        readOnly={emailReadonly}
        required
      />
      {emailReadonly ? (
        <p className="mt-1 body-tiny text-text-secondary">
          This email comes from your workspace invitation.
        </p>
      ) : null}
    </OnboardingField>
  )

  const submitLabel = loading
    ? isSignup
      ? 'Creating account...'
      : 'Signing in...'
    : step === 'email' || isSignup
      ? 'Continue with email'
      : 'Continue'

  const verb = isSignup ? 'Sign up' : 'Log in'
  const unavailable = (provider: string) => () =>
    toast.info(`${provider} sign-in is not available yet.`)
  // Social sign-in belongs to the first step: past it, the person has already
  // chosen email. Invitations have no email step, so they keep it here.
  // Penpot: "Or" row, then the two providers side by side (221x39 each, 8 apart).
  const socialButton = 'h-[39px] min-w-0 w-full'
  const social =
    step === 'email' || emailReadonly ? (
      <>
        <OrDivider />
        <div className="grid grid-cols-2 gap-(--space-2)">
          <OutlineButton
            className={socialButton}
            disabled={busy}
            onClick={
              googleAuthEnabled && onGoogleSignIn
                ? onGoogleSignIn
                : unavailable('Google')
            }
          >
            {googleLoading ? (
              <Spinner aria-hidden="true" />
            ) : (
              <BrandGoogleIcon className="size-4" aria-hidden="true" />
            )}
            {googleLoading ? 'Opening Google...' : `${verb} with Google`}
          </OutlineButton>
          <OutlineButton
            className={socialButton}
            disabled={busy}
            onClick={onGitHubSignIn ?? unavailable('GitHub')}
          >
            <BrandGithubIcon className="size-[18px]" aria-hidden="true" />
            {`${verb} with GitHub`}
          </OutlineButton>
        </div>
      </>
    ) : null

  return (
    <div className={cn('flex flex-col gap-(--space-8)', className)}>
      {showBackInsteadOfHeading ? (
        <GoBackPill onClick={onBack} />
      ) : (
        <div className="flex flex-col gap-(--space-2)">
          <h1 className="heading-small text-text-default">
            {isSignup ? 'Sign up' : 'Welcome to Garden'}
          </h1>
          <p className="body-main text-text-secondary">
            {isSignup
              ? 'Join Garden for easy work setup'
              : 'Sign in to start work'}
          </p>
        </div>
      )}

      {invitationLine || invitationStatusMessage ? (
        <div className="-mt-(--space-4) flex flex-col gap-(--space-1)">
          {invitationLine ? (
            <p className="body-small text-text-secondary">{invitationLine}</p>
          ) : null}
          {invitationStatusMessage ? (
            <p
              aria-atomic="true"
              aria-live="polite"
              role="status"
              className="body-small text-text-danger-default"
            >
              {invitationStatusMessage}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-(--space-4)">
        <form
          className={cn(
            'flex flex-col',
            // Email step and sign-up details: 24 to the button. The sign-in
            // password step sits 32 above it.
            step === 'email' || isSignup
              ? 'gap-(--space-6)'
              : 'gap-(--space-7)',
          )}
          onSubmit={onSubmit}
        >
          {step === 'email' ? (
            emailField
          ) : isSignup ? (
            <div className="flex flex-col gap-(--space-4)">
              <OnboardingField label="First name" htmlFor="first-name" required>
                <input
                  id="first-name"
                  className={FIELD_INPUT}
                  value={firstName}
                  onChange={(event) => onFirstNameChange(event.target.value)}
                  placeholder="Enter your first name"
                  autoFocus
                  required
                />
              </OnboardingField>
              <OnboardingField label="Last name" htmlFor="last-name" required>
                <input
                  id="last-name"
                  className={FIELD_INPUT}
                  value={lastName}
                  onChange={(event) => onLastNameChange(event.target.value)}
                  placeholder="Enter your last name"
                  required
                />
              </OnboardingField>
              {emailField}
              <PasswordField
                id="password"
                label="Password"
                value={password}
                onChange={onPasswordChange}
                placeholder="Enter your password"
                autoComplete="new-password"
              />
              <PasswordField
                id="confirm-password"
                label="Confirm Password"
                value={confirmPassword}
                onChange={onConfirmPasswordChange}
                placeholder="Confirm your password"
                autoComplete="new-password"
              />
            </div>
          ) : (
            <div className="flex flex-col gap-(--space-3)">
              <div className="flex flex-col gap-(--space-4)">
                {emailField}
                <PasswordField
                  id="password"
                  label="Password"
                  value={password}
                  onChange={onPasswordChange}
                  placeholder="Enter your password"
                  autoComplete="current-password"
                  autoFocus
                />
              </div>
              <a
                href={forgotPasswordHref}
                className="self-end body-small text-text-brand-secondary underline-offset-4 hover:underline"
              >
                Forgot password?
              </a>
            </div>
          )}

          <div className="flex flex-col gap-(--space-3)">
            {error ? (
              <p role="alert" className="body-small text-text-danger-default">
                {error}
              </p>
            ) : null}
            <PrimaryButton type="submit" disabled={busy}>
              {loading ? <Spinner aria-hidden="true" /> : null}
              {submitLabel}
            </PrimaryButton>
          </div>
        </form>
        {social}
      </div>
    </div>
  )
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  placeholder,
  autoComplete,
  autoFocus,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  autoComplete: string
  autoFocus?: boolean
}): ReactNode {
  const [visible, setVisible] = useState(false)
  return (
    <OnboardingField label={label} htmlFor={id} required>
      <div className="relative">
        <input
          id={id}
          type={visible ? 'text' : 'password'}
          className={cn(FIELD_INPUT, 'pr-11')}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          minLength={8}
          required
        />
        <button
          type="button"
          aria-label={
            visible
              ? `Hide ${label.toLowerCase()}`
              : `Show ${label.toLowerCase()}`
          }
          aria-pressed={visible}
          onClick={() => setVisible((current) => !current)}
          className="absolute top-1/2 right-2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-icon-secondary transition-colors hover:text-icon-default focus-visible:ring-2 focus-visible:ring-border-brand-secondary focus-visible:outline-none"
        >
          {visible ? (
            <EyeOffIcon className="size-4" />
          ) : (
            <EyeIcon className="size-4" />
          )}
        </button>
      </div>
    </OnboardingField>
  )
}
