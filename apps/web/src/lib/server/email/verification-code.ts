import { Resend } from 'resend'
import { createLogger } from '@garden/observability/console'
import type { AppEnv } from '@/lib/server/env'

type VerificationCodeEmailEnv = Pick<AppEnv, 'RESEND_API_KEY' | 'ENVIRONMENT'>

const VERIFICATION_FROM_EMAIL = 'Garden <hello@garden.flowresearch.tech>'
const logger = createLogger('verification-code-email')

/** Minutes a code stays valid; must match the emailOTP `expiresIn`. */
export const VERIFICATION_CODE_TTL_MINUTES = 10

/**
 * Emails the 6-digit code that proves the person owns their address. Sent by
 * Better Auth's emailOTP plugin on sign-up, and on sign-in while the address
 * is still unverified.
 *
 * Without RESEND_API_KEY in development or tests the code goes to the server
 * log instead, so local sign-up still works. Anywhere else a missing key is an
 * error: reporting a code as sent when it was not would lock people out.
 */
export async function sendVerificationCodeEmail({
  env,
  email,
  code,
}: {
  env: VerificationCodeEmailEnv
  email: string
  code: string
}) {
  const apiKey = env.RESEND_API_KEY?.trim()
  if (!apiKey) {
    if (isLocalEnvironment(env.ENVIRONMENT)) {
      logger.info('dev_verification_code', { email, code })
      return
    }
    throw new Error('RESEND_API_KEY is required to send verification codes')
  }

  const resend = new Resend(apiKey)
  const response = await resend.emails.send({
    from: VERIFICATION_FROM_EMAIL,
    to: email,
    subject: `${code} is your Garden verification code`,
    html: renderVerificationCodeHtml(code),
    text: [
      'Your Garden verification code is:',
      '',
      code,
      '',
      `It expires in ${VERIFICATION_CODE_TTL_MINUTES} minutes.`,
      'If you did not try to sign up for Garden, you can ignore this email.',
    ].join('\n'),
    tags: [{ name: 'kind', value: 'email_verification' }],
  })

  if (response.error) {
    logger.error('send_failed', {
      errorMessage: response.error.message,
      errorName: response.error.name,
      provider: 'resend',
      statusCode: response.error.statusCode ?? null,
      toDomain: email.split('@')[1]?.toLowerCase() ?? 'unknown',
    })
    throw new Error(
      `Resend verification email failed: ${response.error.name} ${response.error.statusCode ?? 'unknown'} ${response.error.message}`,
    )
  }
}

function isLocalEnvironment(environment: string | undefined) {
  return !environment || environment === 'development' || environment === 'test'
}

/** The code is digits only, so it needs no escaping. */
function renderVerificationCodeHtml(code: string) {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:32px 16px;background:#f6f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1c1f1c;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center">
        <table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border-radius:12px;padding:32px;">
          <tr><td>
            <h1 style="margin:0 0 12px;font-size:20px;">Verify your email</h1>
            <p style="margin:0 0 24px;font-size:14px;line-height:20px;color:#5a605a;">Enter this code in Garden to finish setting up your account.</p>
            <p style="margin:0 0 24px;font-size:32px;font-weight:600;letter-spacing:8px;">${code}</p>
            <p style="margin:0;font-size:12px;line-height:18px;color:#5a605a;">It expires in ${VERIFICATION_CODE_TTL_MINUTES} minutes. If you did not try to sign up for Garden, you can ignore this email.</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`
}
