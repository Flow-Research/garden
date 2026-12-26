import { useCallback, useSyncExternalStore } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useRouter, type AnyRouter } from '@tanstack/react-router'
import { Result } from 'better-result'
import { driver, type DriveStep, type Driver, type PopoverDOM } from 'driver.js'
import 'driver.js/dist/driver.css'
import { toast } from 'sonner'
import { useAuthStore } from '@garden/app-state/auth'
import { useWorkspaceStore } from '@garden/app-state/workspace'
import { updateMe } from '@/lib/api/auth'
import { tourSteps, type TourStep } from './steps'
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
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    () => startProductTour(router, queryClient, markProductTourCompleted),
    [router, queryClient],
  )
  useSyncExternalStore(subscribe, noSnapshot, noSnapshot)
  return null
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
          // Take only the stored time: the user may have edited their profile
          // while the request was in flight, and the response predates that.
          const latest = useAuthStore.getState()
          if (latest.user?.id !== updated.id) return
          latest.setUser({
            ...latest.user,
            product_tour_completed_at: updated.product_tour_completed_at,
          })
        },
        err: () => {
          toast.error('Could not save your tour progress')
        },
      }),
  )
}

/** Starts the tour and returns a teardown that ends it without recording it. */
function startProductTour(
  router: AnyRouter,
  queryClient: QueryClient,
  onEnded: () => void,
) {
  const pointAtSidebar = !window.matchMedia(SIDEBAR_DRAWER_QUERY).matches
  const steps = tourSteps()
  let moving = false
  // Next and Back wait on navigation and on the page's controls. If the tour
  // ends (Skip, close, Escape, or unmount) during a wait, moving afterwards
  // would reopen a tour the user has dismissed.
  let ended = false

  // Navigates to the step's page, then shows it. A page control that never
  // renders (such as the Connect your apps tray once every featured app is
  // connected, or Create a Team for members) is skipped in the direction
  // of travel.
  const openStep = async (tour: Driver, index: number, direction: 1 | -1) => {
    const step = steps[index]
    if (!step || ended) return
    if (step.route && router.state.location.pathname !== step.route) {
      await router.navigate({ to: step.route })
      if (ended) return
    }
    const selector = stepSelector(step, pointAtSidebar)
    if (selector) {
      const found = await waitForElement(selector, queryGate(queryClient, step))
      if (ended) return
      if (!found) {
        await openStep(tour, index + direction, direction)
        return
      }
    }
    tour.moveTo(index)
  }

  const move = (tour: Driver, direction: 1 | -1) => {
    if (moving) return
    moving = true
    void openStep(
      tour,
      (tour.getActiveIndex() ?? 0) + direction,
      direction,
    ).finally(() => {
      moving = false
    })
  }

  const tour = driver({
    steps: steps.map((step) => toDriveStep(step, pointAtSidebar)),
    popoverClass: 'garden-tour',
    showProgress: true,
    progressText: '{{current}} of {{total}}',
    nextBtnText: 'Next',
    prevBtnText: 'Back',
    doneBtnText: 'Done',
    stagePadding: 4,
    stageRadius: 6,
    // A stray click on the dimmed page should not end a tour the user
    // cannot get back.
    overlayClickBehavior: 'none',
    // Highlighted controls are live links and buttons; using one mid-tour
    // would put the page out of step with the popover.
    disableActiveInteraction: true,
    onNextClick: (_element, _step, { driver: active }) => {
      if (!active.hasNextStep()) {
        active.moveNext()
        return
      }
      move(active, 1)
    },
    onPrevClick: (_element, _step, { driver: active }) => {
      move(active, -1)
    },
    onPopoverRender: (popover, { driver: active }) => {
      // Progress sits above the title so the footer's left side is free for
      // Skip tour. driver.js updates the element by reference, so moving it
      // keeps the count current.
      popover.wrapper.insertBefore(popover.progress, popover.title)
      renderSkipButton(popover, !active.isLastStep())
    },
    onDestroyed: (_element, _step, { reason }) => {
      ended = true
      if (reason !== 'api' && reason !== 'replaced') onEnded()
    },
  })

  tour.drive()
  return () => {
    ended = true
    if (tour.isActive()) tour.destroy()
  }
}

/**
 * Renders a "Skip tour" text button in the popover footer, except on the last
 * step where Done already ends the tour. It clicks driver.js's own close
 * button, so skipping ends the tour with the `close` reason and is recorded
 * like any other dismissal. driver.js can reuse the popover between steps, so
 * any earlier button is removed first.
 */
function renderSkipButton(popover: PopoverDOM, show: boolean) {
  popover.footerButtons.querySelector('.garden-tour-skip')?.remove()
  if (!show) return
  const skip = document.createElement('button')
  skip.type = 'button'
  skip.className = 'garden-tour-skip'
  skip.textContent = 'Skip tour'
  skip.addEventListener('click', () => popover.closeButton.click())
  popover.footerButtons.insertBefore(skip, popover.footerButtons.firstChild)
}

function stepSelector(step: TourStep, pointAtSidebar: boolean) {
  if (!step.target) return null
  if ('anchor' in step.target) return `[data-tour="${step.target.anchor}"]`
  return pointAtSidebar ? `[data-nav-id="${step.target.navId}"]` : null
}

// How long Next waits for a page control after navigating. Page data comes
// from route loaders or one warm-cache request, so a control that has not
// rendered by then is conditional UI rather than slow; waiting longer would
// leave the user staring at a frozen popover. A control that renders from
// queries still in flight gets this bound again once they land.
const ELEMENT_WAIT_MS = 1500

/** Whether the queries a control renders from are still loading. */
type QueryGate = {
  isLoading: () => boolean
  subscribe: (onChange: () => void) => () => void
}

function queryGate(
  queryClient: QueryClient,
  step: TourStep,
): QueryGate | undefined {
  const workspaceId = useWorkspaceStore.getState().workspace?.id
  if (!step.awaitsQueries || !workspaceId) return undefined
  const keys = step.awaitsQueries(workspaceId)
  return {
    isLoading: () =>
      keys.some(
        (queryKey) => queryClient.isFetching({ queryKey, exact: true }) > 0,
      ),
    subscribe: (onChange) => queryClient.getQueryCache().subscribe(onChange),
  }
}

/**
 * Resolves true once `selector` is in the DOM. Resolves false when it is still
 * missing after the wait bound and `gate` reports nothing left loading.
 */
function waitForElement(selector: string, gate?: QueryGate): Promise<boolean> {
  if (document.querySelector(selector)) return Promise.resolve(true)
  return new Promise((resolve) => {
    let timer = 0
    let waitingOnData = false
    const arm = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(expire, ELEMENT_WAIT_MS)
    }
    const expire = () => {
      if (gate?.isLoading()) {
        waitingOnData = true
        return
      }
      finish(false)
    }
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return
      finish(true)
    })
    const unsubscribe = gate?.subscribe(() => {
      if (!waitingOnData || gate.isLoading()) return
      waitingOnData = false
      arm()
    })
    const finish = (found: boolean) => {
      observer.disconnect()
      unsubscribe?.()
      window.clearTimeout(timer)
      resolve(found)
    }
    arm()
    observer.observe(document.body, { childList: true, subtree: true })
  })
}

function toDriveStep(step: TourStep, pointAtSidebar: boolean): DriveStep {
  const selector = stepSelector(step, pointAtSidebar)
  const onSidebar = step.target !== null && 'navId' in step.target
  return {
    element: selector ?? undefined,
    popover: {
      title: step.title,
      description: step.description,
      // Sidebar rows sit on the left edge; page controls let driver.js pick
      // the side with room.
      ...(onSidebar
        ? { side: 'right' as const, align: 'center' as const }
        : {}),
    },
  }
}
