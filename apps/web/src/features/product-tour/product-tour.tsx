import { useCallback, useSyncExternalStore } from 'react'
import { useRouter, type AnyRouter } from '@tanstack/react-router'
import { Result } from 'better-result'
import { driver, type DriveStep, type Driver } from 'driver.js'
import 'driver.js/dist/driver.css'
import { toast } from 'sonner'
import { useAuthStore } from '@garden/app-state/auth'
import { updateMe } from '@/lib/api/auth'
import { TOUR_STOPS, tourStopRoute, type TourStop } from './steps'
import './product-tour.css'

// Matches `useIsMobile`: below this width the sidebar is a hidden drawer, so
// stops show centered instead of pointing at a sidebar item.
const SIDEBAR_DRAWER_QUERY = '(max-width: 767px)'

const noSnapshot = () => 0

/**
 * Runs the product tour once per user. It starts when the signed-in user has
 * no `product_tour_completed_at`, and finishing or dismissing it records the
 * time on the account so no device shows it again.
 */
export function ProductTour() {
  const userId = useAuthStore((state) =>
    state.user && state.user.product_tour_completed_at === null
      ? state.user.id
      : null,
  )
  return userId ? <ProductTourRun key={userId} /> : null
}

function ProductTourRun() {
  const router = useRouter()
  const subscribe = useCallback(
    () => startProductTour(router, markProductTourCompleted),
    [router],
  )
  useSyncExternalStore(subscribe, noSnapshot, noSnapshot)
  return null
}

/** Starts the tour and returns a teardown that ends it without recording it. */
function startProductTour(router: AnyRouter, onEnded: () => void) {
  const pointAtSidebar = !window.matchMedia(SIDEBAR_DRAWER_QUERY).matches

  const openStop = async (tour: Driver, index: number) => {
    const stop = TOUR_STOPS[index]
    const route = stop ? tourStopRoute(stop) : null
    if (route && router.state.location.pathname !== route) {
      await router.navigate({ to: route })
    }
    tour.moveTo(index)
  }

  const tour = driver({
    steps: TOUR_STOPS.map((stop) => toDriveStep(stop, pointAtSidebar)),
    popoverClass: 'garden-tour',
    showProgress: true,
    progressText: '{{current}} of {{total}}',
    nextBtnText: 'Next',
    prevBtnText: 'Back',
    doneBtnText: 'Done',
    stagePadding: 4,
    stageRadius: 4,
    // A stray click on the dimmed page should not end a tour the user
    // cannot get back.
    overlayClickBehavior: 'none',
    // The highlighted sidebar item is a link; following it mid-tour would
    // put the page out of step with the popover.
    disableActiveInteraction: true,
    onNextClick: (_element, _step, { driver: active }) => {
      if (!active.hasNextStep()) {
        active.moveNext()
        return
      }
      void openStop(active, (active.getActiveIndex() ?? 0) + 1)
    },
    onPrevClick: (_element, _step, { driver: active }) => {
      void openStop(active, (active.getActiveIndex() ?? 0) - 1)
    },
    onDestroyed: (_element, _step, { reason }) => {
      if (reason !== 'api' && reason !== 'replaced') onEnded()
    },
  })

  tour.drive()
  return () => {
    if (tour.isActive()) tour.destroy()
  }
}

function toDriveStep(stop: TourStop, pointAtSidebar: boolean): DriveStep {
  return {
    element:
      stop.navId && pointAtSidebar
        ? `[data-nav-id="${stop.navId}"]`
        : undefined,
    popover: {
      title: stop.title,
      description: stop.description,
      side: 'right',
      align: 'center',
    },
  }
}

/**
 * Hides the tour immediately, then stores completion on the account. A failed
 * write leaves the tour to show again on the next load.
 */
function markProductTourCompleted() {
  const auth = useAuthStore.getState()
  if (!auth.user) return
  auth.setUser({
    ...auth.user,
    product_tour_completed_at: new Date().toISOString(),
  })
  void Result.tryPromise(() => updateMe({ product_tour_completed: true })).then(
    (result) =>
      result.match({
        ok: (updated) => {
          if (useAuthStore.getState().user?.id === updated.id) {
            useAuthStore.getState().setUser(updated)
          }
        },
        err: () => {
          toast.error('Could not save your tour progress')
        },
      }),
  )
}
