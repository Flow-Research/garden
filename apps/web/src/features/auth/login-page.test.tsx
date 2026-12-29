import { describe, expect, it, beforeEach, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { LoginPage } from './login-page'

const mockSignIn = vi.hoisted(() => vi.fn())
const mockSignInSocial = vi.hoisted(() => vi.fn())
const mockSignUp = vi.hoisted(() => vi.fn())
const mockVerifyEmail = vi.hoisted(() => vi.fn())
const mockSendOtp = vi.hoisted(() => vi.fn())
const mockToastSuccess = vi.hoisted(() => vi.fn())
const mockToastError = vi.hoisted(() => vi.fn())
const mockToastInfo = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth/client', () => ({
  authClient: {
    signIn: {
      email: mockSignIn,
      social: mockSignInSocial,
    },
    signUp: {
      email: mockSignUp,
    },
    emailOtp: {
      verifyEmail: mockVerifyEmail,
      sendVerificationOtp: mockSendOtp,
    },
  },
}))

vi.mock('@/lib/posthog-browser', () => ({
  postHogBrowserClient: { identify: vi.fn() },
  capturePostHogBrowserEvent: vi.fn(),
}))

const ADA = { id: 'user-1', email: 'ada@example.com', name: 'Ada Lovelace' }

vi.mock('sonner', () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
    info: mockToastInfo,
  },
}))

function renderLoginPage(props?: Partial<ComponentProps<typeof LoginPage>>) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })

  const onSuccess = vi.fn()

  render(
    <QueryClientProvider client={queryClient}>
      <LoginPage onSuccess={onSuccess} {...props} />
    </QueryClientProvider>,
  )

  return { onSuccess, queryClient }
}

type User = ReturnType<typeof userEvent.setup>

/** Fills the emailed code and submits it. */
async function enterCode(user: User, code = '123456') {
  await user.click(screen.getByLabelText('Digit 1'))
  await user.paste(code)
  await user.click(screen.getByRole('button', { name: /^continue$/i }))
}

/** Fills the sign-up details and submits them. */
async function fillSignUpDetails(user: User, confirm = 'password123') {
  await user.type(screen.getByLabelText(/^first name$/i), 'Ada')
  await user.type(screen.getByLabelText(/^last name$/i), 'Lovelace')
  await user.type(screen.getByLabelText(/^password$/i), 'password123')
  await user.type(screen.getByLabelText(/^confirm password$/i), confirm)
  await user.click(screen.getByRole('button', { name: /continue with email/i }))
}

/** Fills the first step's work email and moves on to the credentials. */
async function continueWithEmail(user: User, email: string) {
  await user.type(screen.getByLabelText(/email/i), email)
  await user.click(screen.getByRole('button', { name: /continue with email/i }))
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSignIn.mockResolvedValue({})
    mockSignInSocial.mockResolvedValue({})
    // Sign-up with required verification returns the user but no session.
    mockSignUp.mockResolvedValue({ data: { token: null, user: ADA } })
    mockVerifyEmail.mockResolvedValue({
      data: { status: true, token: 'session-token', user: ADA },
    })
    mockSendOtp.mockResolvedValue({ data: { success: true } })
  })

  it('pauses automatic slides on hover and when reduced motion is enabled', ({
    onTestFinished,
  }) => {
    vi.useFakeTimers()
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    let reduced = false
    const listener = vi.fn()
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      ...query,
      get matches() {
        return reduced
      },
      addEventListener: listener,
      removeEventListener: vi.fn(),
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
      vi.useRealTimers()
    })
    renderLoginPage()
    const panel = screen.getByLabelText('Garden highlights')
    const advance = () =>
      act(() => {
        vi.advanceTimersByTime(6000)
      })
    advance()
    expect(screen.getByRole('group', { name: '2 of 3' })).toBeVisible()
    fireEvent.pointerEnter(panel)
    advance()
    expect(screen.getByRole('group', { name: '2 of 3' })).toBeVisible()
    fireEvent.pointerLeave(panel)
    reduced = true
    act(() => {
      listener.mock.calls.forEach(([, notify]) => notify())
    })
    advance()
    expect(screen.getByRole('group', { name: '2 of 3' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(screen.getByRole('group', { name: '3 of 3' })).toBeVisible()
  })

  it('shows Google and GitHub without starting a sign-in the server lacks', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await user.click(
      screen.getByRole('button', { name: /sign up with google/i }),
    )
    await user.click(
      screen.getByRole('button', { name: /sign up with github/i }),
    )

    expect(mockSignInSocial).not.toHaveBeenCalled()
    expect(mockToastInfo).toHaveBeenCalledWith(
      'Google sign-in is not available yet.',
    )
    expect(mockToastInfo).toHaveBeenCalledWith(
      'GitHub sign-in is not available yet.',
    )
  })

  it('starts Google sign-in with the default workspace redirect', async () => {
    const user = userEvent.setup()
    renderLoginPage({ googleAuthEnabled: true })

    await user.click(
      screen.getByRole('button', { name: /log in with google/i }),
    )

    expect(mockSignInSocial).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: '/workspace',
      errorCallbackURL: 'http://localhost:3000/',
      loginHint: undefined,
    })
    expect(
      screen.getByRole('button', { name: /opening google/i }),
    ).toBeDisabled()
  })

  it('keeps the invite redirect and email hint during Google sign-in', async () => {
    const user = userEvent.setup()
    const redirectTarget = '/invitations/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'
    renderLoginPage({
      googleAuthEnabled: true,
      initialEmail: 'invitee@example.com',
      lockedEmail: true,
      redirectTarget,
    })

    await user.click(
      screen.getByRole('button', { name: /log in with google/i }),
    )

    expect(mockSignInSocial).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: redirectTarget,
      errorCallbackURL: 'http://localhost:3000/',
      loginHint: 'invitee@example.com',
    })
  })

  it('shows an OAuth callback error before another sign-in attempt', () => {
    renderLoginPage({
      initialError:
        'An account already exists for this email. Sign in with your password, then link Google in Settings.',
    })

    expect(
      screen.getByText(/an account already exists for this email/i),
    ).toBeInTheDocument()
  })

  it('shows a resolved Google auth error and restores the button', async () => {
    const user = userEvent.setup()
    mockSignInSocial.mockResolvedValueOnce({
      error: { message: 'Google sign-in is unavailable' },
    })
    renderLoginPage({ googleAuthEnabled: true })

    await user.click(
      screen.getByRole('button', { name: /log in with google/i }),
    )

    expect(
      await screen.findByText('Google sign-in is unavailable'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /log in with google/i }),
    ).toBeEnabled()
    expect(mockToastError).toHaveBeenCalledWith('Google sign-in is unavailable')
  })

  it('shows a rejected Google auth request and restores the button', async () => {
    const user = userEvent.setup()
    mockSignInSocial.mockRejectedValueOnce(new Error('Network unavailable'))
    renderLoginPage({ googleAuthEnabled: true })

    await user.click(
      screen.getByRole('button', { name: /log in with google/i }),
    )

    expect(await screen.findByText('Network unavailable')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /log in with google/i }),
    ).toBeEnabled()
    expect(mockToastError).toHaveBeenCalledWith('Network unavailable')
  })

  it('signs in with Better Auth and hands off to onSuccess', async () => {
    const user = userEvent.setup()
    const { onSuccess } = renderLoginPage()

    await continueWithEmail(user, 'ada@example.com')
    await user.type(screen.getByLabelText(/^password$/i), 'password123')
    await user.click(screen.getByRole('button', { name: /^continue$/i }))

    await waitFor(() => {
      expect(mockSignIn).toHaveBeenCalledWith({
        email: 'ada@example.com',
        password: 'password123',
      })
      expect(onSuccess).toHaveBeenCalledTimes(1)
    })
  })

  it('prefills and locks invite email during sign-up', async () => {
    const user = userEvent.setup()
    renderLoginPage({
      initialEmail: 'invitee@example.com',
      initialMode: 'signup',
      invitationWorkspaceName: 'Garden Dev',
      lockedEmail: true,
    })

    const emailInput = screen.getByLabelText(/email/i)
    expect(emailInput).toHaveValue('invitee@example.com')
    expect(emailInput).toHaveAttribute('readonly')
    expect(
      screen.getByText('Use this invite email to join Garden Dev.'),
    ).toBeInTheDocument()

    await user.type(emailInput, 'wrong@example.com')
    expect(emailInput).toHaveValue('invitee@example.com')
  })

  it('creates the account, then signs in only after the emailed code', async () => {
    const user = userEvent.setup()
    const { onSuccess } = renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    expect(screen.getByLabelText(/company email/i)).toHaveValue(
      'ada@example.com',
    )
    await fillSignUpDetails(user)

    await waitFor(() =>
      expect(mockSignUp).toHaveBeenCalledWith({
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        password: 'password123',
      }),
    )
    expect(
      await screen.findByRole('heading', { name: /check your email/i }),
    ).toBeInTheDocument()
    expect(onSuccess).not.toHaveBeenCalled()

    await enterCode(user, '482913')
    await waitFor(() => {
      expect(mockVerifyEmail).toHaveBeenCalledWith({
        email: 'ada@example.com',
        otp: '482913',
      })
      expect(onSuccess).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps the person on the code step when the code is wrong', async () => {
    const user = userEvent.setup()
    mockVerifyEmail.mockResolvedValueOnce({
      error: { message: 'Invalid OTP', code: 'INVALID_OTP' },
    })
    const { onSuccess } = renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    await fillSignUpDetails(user)
    await screen.findByRole('heading', { name: /check your email/i })
    await enterCode(user, '000000')

    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid OTP')
    expect(screen.getByLabelText('Digit 1')).toHaveValue('')
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('sends a new code on request', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    await fillSignUpDetails(user)
    await screen.findByRole('heading', { name: /check your email/i })
    await user.click(screen.getByRole('button', { name: /send a new code/i }))

    await waitFor(() =>
      expect(mockSendOtp).toHaveBeenCalledWith({
        email: 'ada@example.com',
        type: 'email-verification',
      }),
    )
  })

  it('asks an unverified account for its code on sign-in', async () => {
    const user = userEvent.setup()
    mockSignIn.mockResolvedValueOnce({
      error: { message: 'Email not verified', code: 'EMAIL_NOT_VERIFIED' },
    })
    const { onSuccess } = renderLoginPage()

    await continueWithEmail(user, 'ada@example.com')
    await user.type(screen.getByLabelText(/^password$/i), 'password123')
    await user.click(screen.getByRole('button', { name: /^continue$/i }))

    expect(
      await screen.findByRole('heading', { name: /check your email/i }),
    ).toBeInTheDocument()
    expect(mockToastError).not.toHaveBeenCalled()

    await enterCode(user)
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
  })

  it('blocks sign-up when the passwords do not match', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    await fillSignUpDetails(user, 'password124')

    expect(screen.getByText('Passwords do not match')).toBeInTheDocument()
    expect(mockSignUp).not.toHaveBeenCalled()
  })

  it('returns from the sign-up details to the email step', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    await user.click(screen.getByRole('button', { name: /go back/i }))

    expect(screen.getByLabelText(/work email/i)).toHaveValue('ada@example.com')
    expect(screen.queryByLabelText(/^first name$/i)).not.toBeInTheDocument()
  })

  it('goes from the email straight to the details, with no code yet', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')

    expect(screen.getByLabelText(/^first name$/i)).toBeInTheDocument()
    expect(screen.queryByText(/check your email/i)).not.toBeInTheDocument()
  })

  it('needs all six digits before the code can be sent', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    await fillSignUpDetails(user)
    await screen.findByRole('heading', { name: /check your email/i })
    const next = screen.getByRole('button', { name: /^continue$/i })
    expect(next).toBeDisabled()

    await user.click(screen.getByLabelText('Digit 1'))
    await user.keyboard('12345')
    expect(next).toBeDisabled()
    await user.keyboard('6')
    expect(next).toBeEnabled()
  })

  it('goes back from the code step to the details', async () => {
    const user = userEvent.setup()
    renderLoginPage({ initialMode: 'signup' })

    await continueWithEmail(user, 'ada@example.com')
    await fillSignUpDetails(user)
    await screen.findByRole('heading', { name: /check your email/i })
    await user.click(screen.getByRole('button', { name: /go back/i }))

    expect(screen.getByLabelText(/^first name$/i)).toBeInTheDocument()
  })

  it('skips the code step when signing in to a verified account', async () => {
    const user = userEvent.setup()
    renderLoginPage()

    await continueWithEmail(user, 'ada@example.com')

    expect(screen.getByLabelText(/^password$/i)).toBeInTheDocument()
    expect(screen.queryByText(/check your email/i)).not.toBeInTheDocument()
  })

  it('toggles password visibility', async () => {
    const user = userEvent.setup()
    renderLoginPage()
    await continueWithEmail(user, 'ada@example.com')

    const passwordInput = screen.getByLabelText(/^password$/i)
    expect(passwordInput).toHaveAttribute('type', 'password')

    await user.click(screen.getByRole('button', { name: /show password/i }))
    expect(passwordInput).toHaveAttribute('type', 'text')

    await user.click(screen.getByRole('button', { name: /hide password/i }))
    expect(passwordInput).toHaveAttribute('type', 'password')
  })

  it('links to password recovery with the entered email', async () => {
    const user = userEvent.setup()
    renderLoginPage()

    await continueWithEmail(user, 'ada+garden@example.com')

    expect(
      screen.getByRole('link', { name: /forgot password/i }),
    ).toHaveAttribute(
      'href',
      '/forgot-password?email=ada%2Bgarden%40example.com',
    )
  })

  it('preserves the invitation redirect in the forgot-password link', () => {
    renderLoginPage({
      initialEmail: 'invitee@example.com',
      lockedEmail: true,
      redirectTarget: '/invitations/9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
    })

    expect(
      screen.getByRole('link', { name: /forgot password/i }),
    ).toHaveAttribute(
      'href',
      '/forgot-password?email=invitee%40example.com&redirect=%2Finvitations%2F9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
    )
  })

  it.each([
    ['signin', /^sign up$/i],
    ['signup', /^log in$/i],
  ] as const)(
    'locks %s mode during a pending invite flow',
    (mode, toggleName) => {
      renderLoginPage({
        initialEmail: 'invitee@example.com',
        initialMode: mode,
        lockedEmail: true,
        invitationWorkspaceName: 'Garden Dev',
      })

      expect(
        screen.queryByRole('button', { name: toggleName }),
      ).not.toBeInTheDocument()
    },
  )

  it('keeps privacy and terms available from the public auth surface', () => {
    renderLoginPage()

    expect(
      screen.getByRole('link', { name: 'Privacy Policy' }),
    ).toHaveAttribute('href', '/privacy')
    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute(
      'href',
      '/terms',
    )
  })

  it('shows the auth error when Better Auth rejects the request', async () => {
    const user = userEvent.setup()
    const { onSuccess } = renderLoginPage()

    mockSignIn.mockResolvedValueOnce({
      error: { message: 'Invalid email or password' },
    })

    await continueWithEmail(user, 'ada@example.com')
    await user.type(screen.getByLabelText(/^password$/i), 'wrongpass')
    await user.click(screen.getByRole('button', { name: /^continue$/i }))

    await waitFor(() => {
      expect(screen.getByText('Invalid email or password')).toBeInTheDocument()
      expect(mockToastError).toHaveBeenCalledWith('Invalid email or password')
      expect(onSuccess).not.toHaveBeenCalled()
    })
  })
})
