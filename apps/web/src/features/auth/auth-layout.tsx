import {
  useCallback,
  useSyncExternalStore,
  useState,
  type ReactNode,
} from 'react'
import { cn } from '@garden/ui/lib/utils'
import { CaretRightButtonIcon } from '@/features/onboarding/onboarding-icons'
import {
  LegalNotice,
  OnboardingPage,
} from '@/features/onboarding/onboarding-ui'

/** Photo served from `public/`; the panel's dark fill shows until it loads. */
const AUTH_PHOTO_SRC = '/onboarding/auth-photo.webp'

/**
 * Slides of the photo panel. All three use the same photo and caption for now;
 * swap in each slide's own image and copy here.
 */
const SLIDES = [
  {
    image: AUTH_PHOTO_SRC,
    title: "Let's make work, Work.",
    subtitle: 'Garden sets the tone',
  },
  {
    image: AUTH_PHOTO_SRC,
    title: "Let's make work, Work.",
    subtitle: 'Garden sets the tone',
  },
  {
    image: AUTH_PHOTO_SRC,
    title: "Let's make work, Work.",
    subtitle: 'Garden sets the tone',
  },
] as const

/** How long each slide stays before the next one fades in. */
const SLIDE_INTERVAL_MS = 6000

/**
 * Two-column auth screen from the Penpot "Onboarding" page (sign up and log
 * in): a photo slideshow on the left, and on the right the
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

/**
 * Photo slideshow: slides crossfade (photo and caption together) every few
 * seconds, and the arrows step through them by hand. Auto-advance pauses while
 * the pointer or keyboard focus is on the panel, restarts its timer after a
 * manual step, and is off for people who prefer reduced motion.
 */
function AuthPhotoPanel() {
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(false)
  const reducedMotion = usePrefersReducedMotion()
  const step = (direction: -1 | 1) =>
    setIndex((current) => (current + direction + SLIDES.length) % SLIDES.length)

  // A new slide gets a full interval even when the user advances manually.
  const carouselRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node || paused || reducedMotion) return
      const timer = window.setTimeout(
        () => setIndex((index + 1) % SLIDES.length),
        SLIDE_INTERVAL_MS,
      )
      return () => window.clearTimeout(timer)
    },
    [index, paused, reducedMotion],
  )

  return (
    <aside
      ref={carouselRef}
      aria-roledescription="carousel"
      aria-label="Garden highlights"
      className="sticky top-0 hidden h-dvh w-[629px] shrink-0 py-6 pl-6 lg:block"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false)
      }}
    >
      <div className="relative flex h-full flex-col justify-end overflow-hidden rounded-2xl bg-(--gray-1000) px-10 pb-[81px]">
        {SLIDES.map((slide, slideIndex) => (
          <div
            // Fixed list; position is the identity.
            // oxlint-disable-next-line react/no-array-index-key
            key={slideIndex}
            aria-hidden
            className={cn(
              'absolute inset-0 bg-cover bg-center transition-opacity duration-700 ease-out motion-reduce:transition-none',
              slideIndex === index ? 'opacity-100' : 'opacity-0',
            )}
            style={{ backgroundImage: `url(${slide.image})` }}
          />
        ))}
        {/* Penpot darkens the photo with a 20% scrim. */}
        <div aria-hidden className="absolute inset-0 bg-[rgb(12_12_13/0.2)]" />
        <div className="relative flex items-end justify-between gap-[50px]">
          <div className="flex flex-col gap-(--space-7)">
            <div className="grid">
              {SLIDES.map((slide, slideIndex) => (
                <div
                  // oxlint-disable-next-line react/no-array-index-key
                  key={slideIndex}
                  role="group"
                  aria-roledescription="slide"
                  aria-label={`${slideIndex + 1} of ${SLIDES.length}`}
                  aria-hidden={slideIndex !== index}
                  className={cn(
                    'col-start-1 row-start-1 flex flex-col gap-(--space-0) transition-opacity duration-700 ease-out motion-reduce:transition-none',
                    slideIndex === index ? 'opacity-100' : 'opacity-0',
                  )}
                >
                  <p className="body-large text-(--brand-100)">{slide.title}</p>
                  <p className="body-main text-(--gray-400)">
                    {slide.subtitle}
                  </p>
                </div>
              ))}
            </div>
            <SlideProgress index={index} count={SLIDES.length} />
          </div>
          <div className="mb-[26px] flex gap-(--space-4)">
            <CarouselButton
              label="Previous slide"
              onClick={() => step(-1)}
              flipped
            />
            <CarouselButton label="Next slide" onClick={() => step(1)} />
          </div>
        </div>
      </div>
    </aside>
  )
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

function subscribeToMotionPreference(onChange: () => void) {
  const query = window.matchMedia(REDUCED_MOTION)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeToMotionPreference,
    () => window.matchMedia(REDUCED_MOTION).matches,
    () => true,
  )
}

/** 120px track: a 20px brand segment marks the current slide. */
function SlideProgress({ index, count }: { index: number; count: number }) {
  const offset = count > 1 ? (index / (count - 1)) * 100 : 0
  return (
    <div aria-hidden className="relative h-0.5 w-[120px] bg-border-default">
      <span
        className="absolute inset-y-0 w-5 bg-(--brand-600) transition-[left] duration-700 ease-out motion-reduce:transition-none"
        style={{ left: offset }}
      />
    </div>
  )
}

function CarouselButton({
  label,
  flipped = false,
  onClick,
}: {
  label: string
  flipped?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="cursor-pointer rounded-pill border-[0.5px] border-(--gray-300) bg-background-utilities-overlay text-(--brand-100) outline-none transition-colors hover:bg-[rgb(12_12_13/0.6)] focus-visible:ring-3 focus-visible:ring-white/40"
    >
      <CaretRightButtonIcon
        className={cn('size-10', flipped && 'rotate-180')}
      />
    </button>
  )
}
