import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@garden/ui/lib/utils'
import { ArrowLeftButtonIcon, ArrowLeftIcon } from './onboarding-icons'
import './onboarding-intro.css'
import './onboarding-theme.css'

/*
 * Building blocks for the auth and workspace setup screens (Penpot
 * "Onboarding" page). Sizes, spacing, radii, shadows and type use the design
 * tokens Penpot applies; the `--ob-*` colours come from onboarding-theme.css,
 * which pins Penpot's light values and uses theme tokens in dark mode. Every
 * screen must sit inside an element with the `onboarding-theme` class.
 */

/** Full-window page: surface fill, the green/pink glow, then the content. */
export function OnboardingPage({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'onboarding-theme relative isolate min-h-dvh overflow-hidden bg-(--ob-surface) text-text-default',
        className,
      )}
    >
      <PageGlow />
      {children}
    </div>
  )
}

function PageGlow() {
  return (
    <div aria-hidden className="onboarding-page-glow -z-10">
      <div className="onboarding-intro-ellipse onboarding-intro-ellipse-green" />
      <div className="onboarding-intro-ellipse onboarding-intro-ellipse-pink" />
    </div>
  )
}

/** Penpot "Input" fill: 40px tall, space-4 padding, radius-md, body-main. */
export const FIELD_INPUT =
  'h-10 w-full min-w-0 rounded-md border border-border-default bg-(--ob-field) px-(--space-4) body-main text-text-default outline-none transition-colors placeholder:text-text-secondary focus-visible:border-border-brand-secondary aria-invalid:border-text-danger-default read-only:cursor-default read-only:focus-visible:border-border-default'

/**
 * Label row plus control. The required asterisk sits outside the `<label>`
 * so the field's accessible name is just its label.
 */
export function OnboardingField({
  label,
  htmlFor,
  required = false,
  className,
  children,
}: {
  label: string
  htmlFor: string
  required?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <div className={cn('flex w-full flex-col gap-(--space-0)', className)}>
      <div className="flex items-center gap-(--space-0) body-small">
        <label htmlFor={htmlFor} className="text-text-default">
          {label}
        </label>
        {required ? (
          <span aria-hidden className="text-text-danger-default">
            *
          </span>
        ) : null}
      </div>
      {children}
    </div>
  )
}

/** Penpot ButtonPrimary at full width: 40px, radius-md, shadow-1, body-small. */
export function PrimaryButton({
  className,
  type = 'button',
  ...props
}: ComponentProps<'button'>) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex h-10 w-full cursor-pointer items-center justify-center gap-(--space-2) rounded-md bg-(--ob-brand) px-(--space-3) body-small text-(--ob-on-brand) shadow-1 outline-none transition-colors hover:bg-(--ob-brand-hover) focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30 disabled:cursor-not-allowed disabled:bg-background-disabled-default disabled:text-text-disabled-default disabled:shadow-none',
        className,
      )}
      {...props}
    />
  )
}

/** White bordered button: social sign-in and "Upload company logo". */
export function OutlineButton({
  className,
  type = 'button',
  ...props
}: ComponentProps<'button'>) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex h-10 cursor-pointer items-center justify-center gap-(--space-2) rounded-md border border-border-default bg-(--ob-surface) px-(--space-2) body-small text-text-default outline-none transition-colors hover:bg-(--ob-field) focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30 disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
      {...props}
    />
  )
}

/** Penpot ButtonSubtle: text-only button, 40px tall, radius-md. */
export function SubtleButton({
  className,
  type = 'button',
  ...props
}: ComponentProps<'button'>) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex h-10 cursor-pointer items-center justify-center gap-(--space-2) rounded-md px-(--space-3) body-small text-text-neutral-default outline-none transition-colors hover:bg-(--ob-field) focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30 disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
      {...props}
    />
  )
}

/** Setup screens' top-left control: icon box plus "Go back". */
export function GoBackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group inline-flex cursor-pointer items-center gap-0.5 rounded-md outline-none focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30"
    >
      <ArrowLeftButtonIcon className="size-10 rounded-sm bg-(--ob-surface) text-icon-default" />
      <span className="inline-flex h-10 items-center rounded-md px-(--space-3) body-small text-text-neutral-default transition-colors group-hover:bg-(--ob-field)">
        Go back
      </span>
    </button>
  )
}

/** Sign-up details step's "Go back" pill. */
export function GoBackPill({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex cursor-pointer items-center gap-(--space-3) self-start rounded-pill px-(--space-2) py-(--space-1) body-small text-text-brand-secondary outline-none transition-colors hover:bg-(--ob-field) focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30"
    >
      <ArrowLeftIcon className="size-[18px]" />
      Go back
    </button>
  )
}

/** "Or" with a rule on each side. */
export function OrDivider() {
  return (
    <div
      aria-hidden
      className="flex w-full items-center gap-(--space-3) body-small text-text-secondary"
    >
      <span className="h-px flex-1 bg-border-default" />
      Or
      <span className="h-px flex-1 bg-border-default" />
    </div>
  )
}

/** Setup screens' white card: radius-xl, 0.5px border, shadow-5, space-8. */
export function SetupCard({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex w-full flex-col gap-(--space-8) rounded-xl border-[0.5px] border-border-default bg-(--ob-surface) p-(--space-8) shadow-5',
        className,
      )}
    >
      {children}
    </div>
  )
}

/** "1 of 3" above a setup card's fields. */
export function SetupStepCount({
  step,
  total,
}: {
  step: number
  total: number
}) {
  return (
    <p className="flex items-center gap-(--space-1) body-main">
      <span className="text-text-brand-secondary">{step}</span>
      <span className="text-text-secondary">of {total}</span>
    </p>
  )
}

/** Legal line at the foot of every onboarding screen. */
export function LegalNotice({ className }: { className?: string }) {
  return (
    <p
      className={cn(
        'mx-auto max-w-[596px] text-center body-small text-text-secondary',
        className,
      )}
    >
      By proceeding, you affirm your understanding and acceptance of our{' '}
      <a
        href="/privacy"
        className="text-text-brand-secondary underline-offset-4 hover:underline"
      >
        Privacy Policy
      </a>{' '}
      and{' '}
      <a
        href="/terms"
        className="text-text-brand-secondary underline-offset-4 hover:underline"
      >
        Terms
      </a>{' '}
      which delineate the rules and expectations governing your engagement with
      our services.
    </p>
  )
}
