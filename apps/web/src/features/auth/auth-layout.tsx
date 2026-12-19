import { useState, type ReactNode } from 'react'
import { cn } from '@garden/ui/lib/utils'
import { CaretRightButtonIcon } from '@/features/onboarding/onboarding-icons'
import {
  LegalNotice,
  OnboardingPage,
} from '@/features/onboarding/onboarding-ui'

/**
 * Photo for the left panel, served from `public/`. Until the file is added the
 * panel shows its dark fallback fill (it is a CSS background, so a missing
 * file never shows a broken image).
 */
const AUTH_PHOTO_SRC = '/onboarding/auth-photo.webp'

const SLIDES = [
  { title: "Let's make work, Work.", subtitle: 'Garden sets the tone' },
] as const

/**
 * Two-column auth screen from the Penpot "Onboarding" page (sign up and log
 * in): a photo panel with a caption carousel on the left, and on the right the
 * mode switch link at the top, the form centred, and the legal line at the
 * foot. The photo panel is hidden on narrow windows.
 */
export function AuthLayout({
  topRight,
  children,
}: {
  topRight?: ReactNode
  children: ReactNode
}) {
  return (
    <OnboardingPage className="flex">
      <AuthPhotoPanel />
      <div className="relative flex min-h-dvh min-w-0 flex-1 flex-col px-6 pt-10 pb-14 lg:px-10">
        <div className="flex min-h-[23px] justify-end">{topRight}</div>
        <main className="flex flex-1 items-center justify-center py-10">
          <div className="w-full max-w-[450px]">{children}</div>
        </main>
        <LegalNotice />
      </div>
    </OnboardingPage>
  )
}

function AuthPhotoPanel() {
  const [index, setIndex] = useState(0)
  const slide = SLIDES[index] ?? SLIDES[0]
  const canCycle = SLIDES.length > 1
  const step = (direction: -1 | 1) =>
    setIndex((current) => (current + direction + SLIDES.length) % SLIDES.length)

  return (
    <aside className="sticky top-0 hidden h-dvh w-[629px] shrink-0 py-6 pl-6 lg:block">
      <div
        className="relative flex h-full flex-col justify-end overflow-hidden rounded-2xl bg-(--gray-1000) bg-cover bg-center px-10 pb-[81px]"
        style={{ backgroundImage: `url(${AUTH_PHOTO_SRC})` }}
      >
        {/* Penpot darkens the photo with a 20% scrim. */}
        <div aria-hidden className="absolute inset-0 bg-[rgb(12_12_13/0.2)]" />
        <div className="relative flex items-end justify-between gap-[50px]">
          <div className="flex flex-col gap-(--space-7)">
            <div className="flex flex-col gap-(--space-0)">
              <p className="body-large text-(--brand-100)">{slide.title}</p>
              <p className="body-main text-(--gray-400)">{slide.subtitle}</p>
            </div>
            <SlideProgress index={index} count={SLIDES.length} />
          </div>
          <div className="mb-[26px] flex gap-(--space-4)">
            <CarouselButton
              label="Previous slide"
              disabled={!canCycle}
              onClick={() => step(-1)}
              flipped
            />
            <CarouselButton
              label="Next slide"
              disabled={!canCycle}
              onClick={() => step(1)}
            />
          </div>
        </div>
      </div>
    </aside>
  )
}

/** 120px track: a 20px brand segment marks the current slide. */
function SlideProgress({ index, count }: { index: number; count: number }) {
  const offset = count > 1 ? (index / (count - 1)) * 100 : 0
  return (
    <div aria-hidden className="relative h-0.5 w-[120px] bg-border-default">
      <span
        className="absolute inset-y-0 w-5 bg-(--brand-600) transition-[left]"
        style={{ left: offset }}
      />
    </div>
  )
}

function CarouselButton({
  label,
  disabled,
  flipped = false,
  onClick,
}: {
  label: string
  disabled: boolean
  flipped?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="cursor-pointer rounded-pill border-[0.5px] border-(--gray-300) bg-background-utilities-overlay text-(--brand-100) outline-none transition-colors hover:bg-[rgb(12_12_13/0.6)] focus-visible:ring-3 focus-visible:ring-white/40 disabled:cursor-default disabled:hover:bg-background-utilities-overlay"
    >
      <CaretRightButtonIcon
        className={cn('size-10', flipped && 'rotate-180')}
      />
    </button>
  )
}
