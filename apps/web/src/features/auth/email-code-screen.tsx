import { useRef, useState } from 'react'
import { MailIcon } from 'lucide-react'
import { cn } from '@garden/ui/lib/utils'
import { Spinner } from '@garden/ui/components/ui/spinner'
import { BrandGmailIcon } from '@/components/icons/brand-gmail-icon'
import {
  GoBackButton,
  LegalNotice,
  OnboardingPage,
  OutlineButton,
  PrimaryButton,
  SetupCard,
} from '@/features/onboarding/onboarding-ui'

const CODE_LENGTH = 6

/**
 * "Check your email" step (Penpot Onboarding page): the 6-digit code that
 * proves the person owns the address. Shown after sign-up, and on sign-in
 * while the address is unverified. The server checks the code; a wrong one
 * clears the boxes and shows the server's message.
 *
 * The design's second shortcut reads "Open GitHub"; an inbox shortcut makes
 * more sense there, so it opens Outlook.
 */
export function EmailCodeScreen({
  email,
  error,
  loading = false,
  onBack,
  onSubmitCode,
  onResend,
}: {
  email: string
  error?: string
  loading?: boolean
  onBack: () => void
  onSubmitCode: (code: string) => void
  onResend: () => void
}) {
  const [digits, setDigits] = useState<string[]>(() =>
    Array.from({ length: CODE_LENGTH }, () => ''),
  )
  const complete = digits.every((digit) => digit !== '')
  const [lastError, setLastError] = useState(error)
  // A new error from the server means the code was refused: start over.
  if (error !== lastError) {
    setLastError(error)
    if (error) setDigits(Array.from({ length: CODE_LENGTH }, () => ''))
  }

  return (
    <OnboardingPage className="flex flex-col px-6 pt-10 pb-14 lg:px-10">
      <div className="flex min-h-10 items-start">
        <GoBackButton onClick={onBack} />
      </div>
      <main className="flex flex-1 items-center justify-center py-10">
        <div className="flex w-full max-w-[530px] flex-col gap-(--space-9)">
          <div className="flex flex-col gap-(--space-2)">
            <h1 className="heading-medium text-text-default">
              Check your email
            </h1>
            <p className="body-main text-text-secondary">
              We sent a 6-digit code to{' '}
              <span className="text-text-default">{email}</span>. Enter it to
              finish setting up your account.
            </p>
          </div>
          <SetupCard>
            <form
              className="flex flex-col gap-(--space-7)"
              onSubmit={(event) => {
                event.preventDefault()
                if (complete && !loading) onSubmitCode(digits.join(''))
              }}
            >
              <div className="flex flex-col items-center gap-(--space-4)">
                <p
                  id="email-code-hint"
                  className="text-center body-small text-text-secondary"
                >
                  Enter the 6-digit authentication code sent to your email
                </p>
                <CodeInput digits={digits} onChange={setDigits} />
                {error ? (
                  <p
                    role="alert"
                    className="text-center body-small text-text-danger-default"
                  >
                    {error}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-col gap-(--space-6)">
                <PrimaryButton type="submit" disabled={!complete || loading}>
                  {loading ? <Spinner aria-hidden="true" /> : null}
                  Continue
                </PrimaryButton>
                <div className="grid grid-cols-2 gap-(--space-2)">
                  <InboxLink href="https://mail.google.com/">
                    <BrandGmailIcon className="h-4 w-5" aria-hidden="true" />
                    Open Gmail
                  </InboxLink>
                  <InboxLink href="https://outlook.live.com/mail/">
                    <MailIcon
                      className="size-[18px] text-icon-default"
                      aria-hidden="true"
                    />
                    Open Outlook
                  </InboxLink>
                </div>
                <p className="text-center body-small text-text-secondary">
                  Didn&apos;t get it?{' '}
                  <button
                    type="button"
                    onClick={onResend}
                    className="cursor-pointer text-text-brand-secondary underline-offset-4 hover:underline"
                  >
                    Send a new code
                  </button>
                </p>
              </div>
            </form>
          </SetupCard>
        </div>
      </main>
      <LegalNotice />
    </OnboardingPage>
  )
}

/** Outline-button-styled link that opens a mail provider in a new tab. */
function InboxLink({
  href,
  children,
}: {
  href: string
  children: React.ReactNode
}) {
  return (
    <OutlineButton
      className="h-[39px] w-full min-w-0"
      onClick={() => window.open(href, '_blank', 'noopener,noreferrer')}
    >
      {children}
    </OutlineButton>
  )
}

/**
 * Six one-digit boxes (42x48, radius 4). Typing moves forward, Backspace on an
 * empty box moves back, arrows move between boxes, and pasting a code fills
 * them all.
 */
function CodeInput({
  digits,
  onChange,
}: {
  digits: string[]
  onChange: (digits: string[]) => void
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([])
  const focus = (index: number) =>
    refs.current[Math.max(0, Math.min(CODE_LENGTH - 1, index))]?.focus()

  const fill = (from: number, text: string) => {
    const incoming = text.replace(/\D/g, '').slice(0, CODE_LENGTH - from)
    if (!incoming) return
    const next = [...digits]
    for (const [offset, digit] of [...incoming].entries()) {
      next[from + offset] = digit
    }
    onChange(next)
    focus(from + incoming.length)
  }

  return (
    <div
      role="group"
      aria-label="Verification code"
      aria-describedby="email-code-hint"
      className="flex gap-(--space-3)"
    >
      {digits.map((digit, index) => (
        <input
          // Fixed-length row; position is the identity.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          ref={(node) => {
            refs.current[index] = node
          }}
          aria-label={`Digit ${index + 1}`}
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          maxLength={1}
          value={digit}
          placeholder="-"
          onFocus={(event) => event.target.select()}
          onChange={(event) => {
            const value = event.target.value
            if (value.length > 1) {
              fill(index, value)
              return
            }
            if (value && !/\d/.test(value)) return
            const next = [...digits]
            next[index] = value
            onChange(next)
            if (value) focus(index + 1)
          }}
          onPaste={(event) => {
            event.preventDefault()
            fill(index, event.clipboardData.getData('text'))
          }}
          onKeyDown={(event) => {
            if (event.key === 'Backspace' && !digit && index > 0) {
              event.preventDefault()
              const next = [...digits]
              next[index - 1] = ''
              onChange(next)
              focus(index - 1)
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault()
              focus(index - 1)
            } else if (event.key === 'ArrowRight') {
              event.preventDefault()
              focus(index + 1)
            }
          }}
          className={cn(
            'h-12 w-[42px] rounded-sm border-[0.5px] border-border-default bg-(--ob-surface) text-center body-large text-text-default outline-none transition-colors placeholder:text-text-default',
            'focus:border focus:border-border-brand-secondary',
          )}
        />
      ))}
    </div>
  )
}
