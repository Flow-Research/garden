import { describe, expect, it } from 'vitest'
import { renderVerificationEmailHtml } from './verification-email'

describe('renderVerificationEmailHtml', () => {
  it('renders the verification URL and escapes user content', () => {
    const html = renderVerificationEmailHtml({
      recipientName: '<Ada>',
      verificationUrl:
        'https://garden.example/api/auth/verify-email?token=a&callbackURL=%2Finvitations%2F9b1deb4d',
    })

    expect(html).toContain('Confirm email')
    expect(html).toContain('&lt;Ada&gt;')
    expect(html).toContain(
      'https://garden.example/api/auth/verify-email?token=a&amp;callbackURL=%2Finvitations%2F9b1deb4d',
    )
    expect(html).not.toContain('<Ada>')
  })

  it('strips control characters from the href while keeping the readable URL', () => {
    const html = renderVerificationEmailHtml({
      recipientName: 'Ada',
      verificationUrl:
        'https://garden.example/api/auth/verify-email?token=a\nb',
    })

    expect(html).toContain(
      'href="https://garden.example/api/auth/verify-email?token=ab"',
    )
    expect(html).toContain('?token=a\nb')
  })
})
