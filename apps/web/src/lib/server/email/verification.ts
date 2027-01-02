import { Resend } from 'resend'
import { createLogger } from '@garden/observability/console'
import type { AppEnv } from '@/lib/server/env'
import { renderVerificationEmailHtml } from '@/lib/server/email/verification-email'

type VerificationEmailEnv = Pick<AppEnv, 'RESEND_API_KEY'>

const VERIFICATION_FROM_EMAIL = 'Garden <hello@garden.flowresearch.tech>'
const logger = createLogger('verification-email')

type VerificationEmailInput = {
  env: VerificationEmailEnv
  verificationUrl: string
  user: {
    id: string
    email: string
    name: string
  }
}

/**
 * Delivers Better Auth's one-time email-verification URL. New password
 * accounts cannot sign in until they confirm their address, so a Resend failure
 * is surfaced back to Better Auth instead of being swallowed. Mirrors
 * `sendPasswordResetEmail`; see `docs/concepts/features/account-verification.md`.
 */
export async function sendAccountVerificationEmail({
  env,
  verificationUrl,
  user,
}: VerificationEmailInput) {
  const apiKey = readRequiredEnv(env.RESEND_API_KEY, 'RESEND_API_KEY')
  const html = renderVerificationEmailHtml({
    recipientName: user.name.trim() || 'there',
    verificationUrl,
  })
  const resend = new Resend(apiKey)
  const response = await resend.emails.send({
    from: VERIFICATION_FROM_EMAIL,
    to: user.email,
    subject: 'Confirm your Garden email',
    html,
    text: [
      `Hi ${user.name.trim() || 'there'},`,
      '',
      'Confirm this address to finish setting up your Garden account:',
      verificationUrl,
      '',
      'This link expires in one hour and can only be used once.',
      'If you did not create a Garden account, you can ignore this email.',
    ].join('\n'),
    tags: [{ name: 'kind', value: 'email_verification' }],
  })

  if (response.error) {
    logger.error('send_failed', {
      errorMessage: response.error.message,
      errorName: response.error.name,
      provider: 'resend',
      statusCode: response.error.statusCode ?? null,
      toDomain: user.email.split('@')[1]?.toLowerCase() ?? 'unknown',
      userId: user.id,
    })
    throw new Error(
      `Resend verification email failed: ${response.error.name} ${response.error.statusCode ?? 'unknown'} ${response.error.message}`,
    )
  }
}

function readRequiredEnv(value: string | undefined, name: string) {
  const trimmed = value?.trim()
  if (!trimmed)
    throw new Error(`${name} is required to send email verification`)
  return trimmed
}
