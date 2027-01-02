import type { createBetterAuth } from '@/lib/auth/instance'

type Auth = ReturnType<typeof createBetterAuth>

/**
 * Signs a password user up the way a person does now that email verification
 * is required: sign-up (no session), then the emailed code, which signs them
 * in. The code comes from Better Auth's server-only OTP creator instead of an
 * inbox. Returns the session cookie exactly as a browser would send it back.
 */
export async function signUpVerified(
  auth: Auth,
  body: { email: string; name: string; password: string },
) {
  await auth.api.signUpEmail({ body })
  const otp = await auth.api.createVerificationOTP({
    body: { email: body.email, type: 'email-verification' },
  })
  const response = await auth.api.verifyEmailOTP({
    body: { email: body.email, otp },
    asResponse: true,
  })
  if (response.status !== 200) {
    throw new Error(`email verification failed with ${response.status}`)
  }
  const { user } = (await response.json()) as { user: { id: string } }
  const cookie = response.headers
    .getSetCookie()
    .map((value: string) => value.split(';')[0])
    .join('; ')
  return { cookie, headers: new Headers({ cookie }), userId: user.id }
}
