import type { ReactNode } from 'react'
import { act, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Result } from 'better-result'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config, DestroyReason } from 'driver.js'
import type { User } from '@garden/core/types'
import { useAuthStore } from '@garden/app-state/auth'
import { useWorkspaceStore } from '@garden/app-state/workspace'
import { executorRegistryKeys } from '@/features/connections/queries'
import { skillListOptions } from '@/lib/workspace/queries'
import { ProductTour } from './product-tour'
import { tourSteps } from './steps'

const tour = vi.hoisted(() => ({
  config: null as Config | null,
  drive: vi.fn(),
  moveTo: vi.fn(),
  navigate: vi.fn(),
}))

const updateMe = vi.hoisted(() => vi.fn())

vi.mock('driver.js', () => ({
  driver: (config: Config) => {
    tour.config = config
    return { drive: tour.drive, isActive: () => false, destroy: vi.fn() }
  },
}))

vi.mock('@/lib/api/auth', () => ({ updateMe }))

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    state: { location: { pathname: '/home' } },
    navigate: tour.navigate,
  }),
}))

let queryClient = new QueryClient()

function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

function renderTour() {
  return render(<ProductTour />, { wrapper: Providers })
}

function signIn(completedAt: string | null = null) {
  useAuthStore.setState({
    user: { id: 'user-1', product_tour_completed_at: completedAt } as User,
  })
}

function endTour(reason: DestroyReason) {
  const step = { popover: {} }
  act(() => {
    tour.config?.onDestroyed?.(undefined, step, {
      config: tour.config,
      state: {},
      driver: {} as never,
      index: 0,
      reason,
    })
  })
}

beforeEach(() => {
  queryClient = new QueryClient()
  updateMe.mockReset()
  updateMe.mockImplementation(() => new Promise(() => {}))
  tour.config = null
  tour.drive.mockClear()
  tour.moveTo.mockReset()
  tour.navigate.mockReset()
  useAuthStore.setState({ user: null })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

describe('ProductTour', () => {
  it('starts for a signed-in user who has not completed it', () => {
    signIn()
    renderTour()
    expect(tour.drive).toHaveBeenCalledTimes(1)
  })

  it('does not start once the account has completed it', () => {
    signIn('2026-12-01T00:00:00.000Z')
    renderTour()
    expect(tour.drive).not.toHaveBeenCalled()
  })

  it.each<DestroyReason>(['done', 'close', 'escape'])(
    'records completion when the user ends it with %s',
    (reason) => {
      signIn()
      renderTour()
      endTour(reason)
      expect(updateMe).toHaveBeenCalledWith({ product_tour_completed: true })
      expect(useAuthStore.getState().user?.product_tour_completed_at).toEqual(
        expect.any(String),
      )
    },
  )

  it('keeps profile edits made while the save was in flight', async () => {
    let respond: (user: User) => void = () => {}
    updateMe.mockImplementation(
      () => new Promise<User>((resolve) => (respond = resolve)),
    )
    signIn()
    renderTour()
    endTour('done')
    act(() => {
      useAuthStore.setState((state) => ({
        user: state.user && { ...state.user, name: 'Renamed' },
      }))
    })
    await act(async () => {
      respond({
        id: 'user-1',
        name: 'Stale',
        product_tour_completed_at: '2026-12-01T00:00:00.000Z',
      } as User)
    })
    expect(useAuthStore.getState().user).toMatchObject({
      name: 'Renamed',
      product_tour_completed_at: '2026-12-01T00:00:00.000Z',
    })
  })

  describe('moving between pages', () => {
    // Next on the Home step opens Chats, whose sidebar item must exist.
    let sidebarItem: HTMLElement
    beforeEach(() => {
      sidebarItem = document.createElement('div')
      sidebarItem.dataset.navId = 'chats'
      document.body.appendChild(sidebarItem)
    })
    afterEach(() => sidebarItem.remove())

    let arrive: () => void = () => {}
    function pressNext(activeIndex = 1) {
      tour.navigate.mockImplementation(
        () => new Promise<void>((resolve) => (arrive = resolve)),
      )
      act(() => {
        tour.config?.onNextClick?.(
          undefined,
          { popover: {} },
          {
            config: tour.config ?? {},
            state: {},
            driver: {
              hasNextStep: () => true,
              getActiveIndex: () => activeIndex,
              moveTo: tour.moveTo,
            } as never,
            index: activeIndex,
          },
        )
      })
    }

    it('shows the next step once its page has opened', async () => {
      signIn()
      renderTour()
      pressNext()
      await act(async () => arrive())
      expect(tour.moveTo).toHaveBeenCalledWith(2)
    })

    it('does not move after the user dismissed the tour mid-navigation', async () => {
      signIn()
      renderTour()
      pressNext()
      endTour('close')
      await act(async () => arrive())
      expect(tour.moveTo).not.toHaveBeenCalled()
    })

    it('does not move after the app unmounted the tour mid-navigation', async () => {
      signIn()
      const { unmount } = renderTour()
      pressNext()
      unmount()
      await act(async () => arrive())
      expect(tour.moveTo).not.toHaveBeenCalled()
    })
  })

  describe('the Connect your apps step', () => {
    // Next from the composer step (index 3) opens the tray step (4). A
    // skipped tray lands on the Tasks sidebar step (5).
    let tasksItem: HTMLElement
    beforeEach(() => {
      vi.useFakeTimers()
      tasksItem = document.createElement('div')
      tasksItem.dataset.navId = 'tasks'
      document.body.appendChild(tasksItem)
      useWorkspaceStore.setState({ workspace: { id: 'ws-1' } as never })
      tour.navigate.mockResolvedValue(undefined)
    })
    afterEach(() => {
      vi.useRealTimers()
      tasksItem.remove()
      document.querySelector('[data-tour="chat-connect-apps"]')?.remove()
      useWorkspaceStore.setState({ workspace: null })
      queryClient.clear()
    })

    function pressNextFromComposer() {
      act(() => {
        tour.config?.onNextClick?.(
          undefined,
          { popover: {} },
          {
            config: tour.config ?? {},
            state: {},
            driver: {
              hasNextStep: () => true,
              getActiveIndex: () => 3,
              moveTo: tour.moveTo,
            } as never,
            index: 3,
          },
        )
      })
    }

    // Holds the featured-apps query in flight, as on a slow connection.
    function startFeaturedLoad() {
      let finish: () => void = () => {}
      // Cleanup cancels a load that never finished; keep that rejection quiet.
      void Result.tryPromise(() =>
        queryClient.fetchQuery({
          queryKey: executorRegistryKeys.featured(),
          queryFn: () =>
            new Promise((resolve) => {
              finish = () => resolve({ entries: [] })
            }),
        }),
      )
      return () => finish()
    }

    it('skips the tray once the wait passes with nothing loading', async () => {
      signIn()
      renderTour()
      pressNextFromComposer()
      await vi.advanceTimersByTimeAsync(1500)
      expect(tour.moveTo).toHaveBeenCalledWith(5)
    })

    it('keeps waiting while its queries load, then shows the tray', async () => {
      signIn()
      renderTour()
      startFeaturedLoad()
      pressNextFromComposer()
      await vi.advanceTimersByTimeAsync(5000)
      expect(tour.moveTo).not.toHaveBeenCalled()

      const tray = document.createElement('div')
      tray.dataset.tour = 'chat-connect-apps'
      document.body.appendChild(tray)
      await vi.advanceTimersByTimeAsync(0)
      expect(tour.moveTo).toHaveBeenCalledWith(4)
    })

    it('skips the tray once its queries settle without one', async () => {
      signIn()
      renderTour()
      const finishLoad = startFeaturedLoad()
      pressNextFromComposer()
      await vi.advanceTimersByTimeAsync(5000)
      expect(tour.moveTo).not.toHaveBeenCalled()

      finishLoad()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(1500)
      expect(tour.moveTo).toHaveBeenCalledWith(5)
    })
  })

  describe('the Add a skill step', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      useWorkspaceStore.setState({ workspace: { id: 'ws-1' } as never })
      tour.navigate.mockResolvedValue(undefined)
    })
    afterEach(() => {
      vi.useRealTimers()
      document.querySelector('[data-tour="skills-add"]')?.remove()
      useWorkspaceStore.setState({ workspace: null })
      queryClient.clear()
    })

    it('waits for the skills library before skipping it', async () => {
      let finish: () => void = () => {}
      // Cleanup cancels a load that never finished; keep that rejection quiet.
      void Result.tryPromise(() =>
        queryClient.fetchQuery({
          queryKey: skillListOptions('ws-1').queryKey,
          queryFn: () =>
            new Promise<never[]>((resolve) => {
              finish = () => resolve([])
            }),
        }),
      )
      signIn()
      renderTour()
      const addSkill = tourSteps().findIndex(
        (step) =>
          step.target !== null &&
          'anchor' in step.target &&
          step.target.anchor === 'skills-add',
      )
      act(() => {
        tour.config?.onNextClick?.(
          undefined,
          { popover: {} },
          {
            config: tour.config ?? {},
            state: {},
            driver: {
              hasNextStep: () => true,
              getActiveIndex: () => addSkill - 1,
              moveTo: tour.moveTo,
            } as never,
            index: addSkill - 1,
          },
        )
      })
      await vi.advanceTimersByTimeAsync(5000)
      expect(tour.moveTo).not.toHaveBeenCalled()

      finish()
      const anchor = document.createElement('div')
      anchor.dataset.tour = 'skills-add'
      document.body.appendChild(anchor)
      await vi.advanceTimersByTimeAsync(0)
      expect(tour.moveTo).toHaveBeenCalledWith(addSkill)
    })
  })

  it('does not record completion when the app tears it down', () => {
    signIn()
    renderTour()
    endTour('api')
    expect(updateMe).not.toHaveBeenCalled()
  })

  it('shows Skip tour, which dismisses through the close button', () => {
    signIn()
    renderTour()
    const popover = renderPopover({ lastStep: false })
    const skip =
      popover.footerButtons.querySelector<HTMLButtonElement>(
        '.garden-tour-skip',
      )
    expect(skip?.textContent).toBe('Skip tour')
    skip?.click()
    expect(popover.closeButton.click).toHaveBeenCalledTimes(1)
  })

  it('moves progress above the title so Skip tour has the footer to itself', () => {
    signIn()
    renderTour()
    const popover = renderPopover({ lastStep: false })
    expect(popover.progress.nextElementSibling).toBe(popover.title)
    expect(popover.footerButtons.firstElementChild?.className).toBe(
      'garden-tour-skip',
    )
  })

  it('hides Skip tour on the last step', () => {
    signIn()
    renderTour()
    const popover = renderPopover({ lastStep: false })
    tour.config?.onPopoverRender?.(
      popover as never,
      hookOpts({ lastStep: true }),
    )
    expect(popover.footerButtons.querySelector('.garden-tour-skip')).toBeNull()
  })
})

function hookOpts({ lastStep }: { lastStep: boolean }) {
  return {
    config: tour.config ?? {},
    state: {},
    driver: { isLastStep: () => lastStep } as never,
    index: 0,
  }
}

function renderPopover({ lastStep }: { lastStep: boolean }) {
  const closeButton = document.createElement('button')
  closeButton.click = vi.fn()
  const wrapper = document.createElement('div')
  const title = document.createElement('header')
  const footer = document.createElement('footer')
  const progress = document.createElement('span')
  const footerButtons = document.createElement('div')
  // `append` collides with Cloudflare's HTMLRewriter `Element` types.
  footer.appendChild(progress)
  footer.appendChild(footerButtons)
  wrapper.appendChild(closeButton)
  wrapper.appendChild(title)
  wrapper.appendChild(footer)
  const popover = { wrapper, title, progress, footerButtons, closeButton }
  act(() => {
    tour.config?.onPopoverRender?.(popover as never, hookOpts({ lastStep }))
  })
  return popover
}
