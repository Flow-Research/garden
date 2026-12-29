import { useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@garden/ui/components/ui/button'
import { Checkbox } from '@garden/ui/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@garden/ui/components/ui/dialog'
import { ArrowRightIcon, EnvelopeSimpleIcon } from './onboarding-intro-icons'
import { useOnboardingIntroStore } from './onboarding-intro-store'
import {
  onboardingIntroSteps,
  type OnboardingIntroStep,
} from './onboarding-intro-steps'
import './onboarding-intro.css'

/*
 * Layout follows the Penpot "Onboarding_Intro" component (Onboarding page),
 * using the design tokens it applies. Light mode must match Penpot exactly, and
 * some light token values in tokens.css differ from Penpot's, so those surfaces
 * use the fixed palette value in light mode and the theme token in dark mode. Type
 * utilities sit on inner spans because DialogTitle/DialogDescription set
 * their own font size, weight and line height.
 */

/** Feature screens plus the closing email opt-in screen. */
const TOTAL_SCREENS = onboardingIntroSteps.length + 1

/** Penpot ButtonPrimary / ButtonSubtle: size-32 tall, space-3 padding, radius-md. */
const INTRO_BUTTON =
  'h-(--size-32) gap-(--space-2) rounded-md px-(--space-3) body-small font-normal tracking-[0.02px]'

/**
 * Onboarding intro shown right after a workspace is created: one screen per
 * feature (copy on the left, GIF on the right), then an email opt-in screen.
 * Opened through `useOnboardingIntroStore.start`; renders nothing while closed.
 */
export function OnboardingIntro() {
  const open = useOnboardingIntroStore((state) => state.open)
  const close = useOnboardingIntroStore((state) => state.close)
  if (!open) return null
  return <OnboardingIntroDialog onClose={close} />
}

function OnboardingIntroDialog({ onClose }: { onClose: () => void }) {
  const [index, setIndex] = useState(0)
  const step = onboardingIntroSteps[index]
  const finalIndex = onboardingIntroSteps.length

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        overlayClassName="bg-[rgb(12_12_13/0.7)] supports-backdrop-filter:backdrop-blur-none dark:bg-background-utilities-scrim"
        className="flex h-[614px] w-[1014px] max-w-[calc(100%-2rem)] items-center justify-between gap-(--space-7) overflow-hidden rounded-[15.63px] bg-(--white-1000) p-(--space-6) dark:bg-background-main-default text-text-default ring-0 sm:max-w-[1014px]"
      >
        {step ? (
          <FeatureScreen
            step={step}
            index={index}
            isLastFeature={index === finalIndex - 1}
            onNext={() => setIndex(index + 1)}
            onSkip={() => setIndex(finalIndex)}
          />
        ) : (
          <UpdatesScreen index={index} onComplete={onClose} />
        )}
      </DialogContent>
      {index === 0 ? <Confetti /> : null}
    </Dialog>
  )
}

function StepCounter({ index }: { index: number }) {
  return (
    <p className="flex items-center gap-(--space-1) text-[10.42px] leading-[1.6]">
      <span className="text-text-brand-secondary">{index + 1}</span>
      <span className="text-text-secondary">of {TOTAL_SCREENS}</span>
    </p>
  )
}

/** Two blurred ellipses (green and pink); sizes differ between screens. */
function Glow({
  size,
  green,
  pink,
}: {
  size: number
  green: { left: number; top: number; size: number; blur: number }
  pink: { left: number; top: number; size: number; blur: number }
}) {
  const place = (e: typeof green): CSSProperties => ({
    left: e.left,
    top: e.top,
    width: e.size,
    height: e.size,
    filter: `blur(${e.blur}px)`,
  })
  return (
    <div
      aria-hidden
      className="pointer-events-none relative shrink-0"
      style={{ width: size, height: size }}
    >
      <div
        className="onboarding-intro-ellipse onboarding-intro-ellipse-green"
        style={place(green)}
      />
      <div
        className="onboarding-intro-ellipse onboarding-intro-ellipse-pink"
        style={place(pink)}
      />
    </div>
  )
}

function FeatureScreen({
  step,
  index,
  isLastFeature,
  onNext,
  onSkip,
}: {
  step: OnboardingIntroStep
  index: number
  isLastFeature: boolean
  onNext: () => void
  onSkip: () => void
}) {
  const Icon = step.icon
  return (
    <>
      {/* Left column: counter, glow, copy and buttons. */}
      <div className="flex h-[574px] shrink-0 flex-col items-start justify-between">
        <StepCounter index={index} />
        <Glow
          size={360}
          green={{ left: 48, top: 48, size: 264.01, blur: 48.95 }}
          pink={{ left: 166.09, top: 135.66, size: 153.03, blur: 60.81 }}
        />
        <div className="flex w-[361.86px] flex-col items-start gap-(--space-9)">
          <div className="flex w-full flex-col gap-(--space-3)">
            <div className="flex w-full items-center gap-(--space-3)">
              <Icon className="size-(--size-24) shrink-0 text-icon-default" />
              <DialogTitle className="text-text-default">
                <span className="block heading-small tracking-[-0.04px]">
                  {step.title}
                </span>
              </DialogTitle>
            </div>
            <DialogDescription className="w-full text-text-secondary">
              <span className="block body-main">{step.description}</span>
            </DialogDescription>
          </div>
          <div className="flex items-start gap-(--space-4)">
            <Button
              className={`${INTRO_BUTTON} bg-(--brand-800) text-(--brand-100) shadow-1 hover:bg-(--brand-700) dark:bg-background-brand-default dark:text-text-brand-on-brand dark:hover:bg-background-brand-default-hover`}
              onClick={onNext}
            >
              {isLastFeature ? 'Complete' : 'Next'}
              {isLastFeature ? null : (
                <ArrowRightIcon className="size-(--size-16) text-(--brand-100) dark:text-icon-brand-on-brand" />
              )}
            </Button>
            {isLastFeature ? null : (
              <Button
                variant="ghost"
                className={`${INTRO_BUTTON} text-text-neutral-default`}
                onClick={onSkip}
              >
                Skip
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Right panel: GIF frame inset from the top-left, flush with the right edge. */}
      <div className="relative h-full w-[532.38px] shrink-0 rounded-[10.42px] bg-(--gray-100) dark:bg-background-main-secondary">
        <div className="absolute top-[70.06px] left-[94.37px] h-[411.54px] w-[438.01px] overflow-hidden rounded-tl-[10.42px] rounded-br-[10.42px] bg-background-main-tertiary">
          {step.media.src ? (
            <img
              key={step.id}
              src={step.media.src}
              alt={step.media.alt}
              className="size-full object-cover object-left-top"
            />
          ) : null}
        </div>
      </div>
    </>
  )
}

function UpdatesScreen({
  index,
  onComplete,
}: {
  index: number
  onComplete: () => void
}) {
  // Not stored anywhere yet: there is no email preference on the account.
  const [emailOptIn, setEmailOptIn] = useState(false)
  return (
    <div className="flex h-full flex-1 flex-col items-center justify-between">
      <div className="flex w-full">
        <StepCounter index={index} />
      </div>
      <Glow
        size={215}
        green={{ left: 28.66, top: 28.66, size: 157.67, blur: 32.7 }}
        pink={{ left: 99.19, top: 81.02, size: 91.4, blur: 40.62 }}
      />
      <div className="flex h-[342px] w-full flex-col items-center justify-center gap-(--space-6)">
        <div className="flex w-full flex-col items-center gap-(--space-6)">
          <div className="flex w-full flex-col items-center gap-(--space-3)">
            <span className="flex rounded-pill bg-(--gray-100) p-(--space-4) dark:bg-background-main-secondary">
              <EnvelopeSimpleIcon className="size-(--size-24) text-icon-default" />
            </span>
            <DialogTitle className="text-text-default">
              <span className="block heading-small tracking-[-0.04px]">
                Never miss an update
              </span>
            </DialogTitle>
          </div>
          <DialogDescription className="w-[482px] text-center text-text-secondary">
            <span className="block body-main">
              Stay updated with occasional tips, product news, and productivity
              hacks. No spam, just value.
            </span>
          </DialogDescription>
          <div className="flex w-[333px] items-center justify-center gap-(--space-2) rounded-sm bg-(--gray-100) dark:bg-background-main-secondary">
            <Checkbox
              id="onboarding-email-opt-in"
              checked={emailOptIn}
              onCheckedChange={(checked) => setEmailOptIn(checked)}
              className="size-(--size-14) rounded-sm border-border-default bg-(--gray-100) dark:bg-background-main-secondary"
            />
            <label
              htmlFor="onboarding-email-opt-in"
              className="cursor-pointer body-tiny tracking-[-0.02px] text-(--brand-800) dark:text-text-brand-default"
            >
              Send me helpful tips and product updates via email.
            </label>
          </div>
        </div>
        <Button
          className={`${INTRO_BUTTON} bg-(--brand-800) text-(--brand-100) shadow-1 hover:bg-(--brand-700) dark:bg-background-brand-default dark:text-text-brand-on-brand dark:hover:bg-background-brand-default-hover`}
          onClick={onComplete}
        >
          Complete
          <ArrowRightIcon className="size-(--size-16) text-(--brand-100) dark:text-icon-brand-on-brand" />
        </Button>
      </div>
    </div>
  )
}

const CONFETTI_COLORS = [
  '#f43f5e',
  '#f97316',
  '#facc15',
  '#22c55e',
  '#06b6d4',
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
]

type ConfettiPiece = { id: number; style: CSSProperties }

function makeConfetti(count: number): ConfettiPiece[] {
  return Array.from({ length: count }, (_, id) => {
    const size = 5 + Math.random() * 5
    return {
      id,
      style: {
        left: `${Math.random() * 100}%`,
        width: size,
        height: size * (0.5 + Math.random() * 0.6),
        backgroundColor:
          CONFETTI_COLORS[id % CONFETTI_COLORS.length] ?? CONFETTI_COLORS[0],
        '--delay': `${Math.random() * 0.8}s`,
        '--duration': `${2.6 + Math.random() * 2}s`,
        '--drift': `${(Math.random() - 0.5) * 160}px`,
        '--spin': `${(Math.random() - 0.5) * 1440}deg`,
      } as CSSProperties,
    }
  })
}

/** One burst of falling confetti over the overlay when the intro opens. */
function Confetti() {
  const [pieces] = useState(() => makeConfetti(140))
  if (typeof document === 'undefined') return null
  return createPortal(
    <div aria-hidden className="onboarding-confetti">
      {pieces.map((piece) => (
        <span
          key={piece.id}
          className="onboarding-confetti-piece"
          style={piece.style}
        />
      ))}
    </div>,
    document.body,
  )
}
