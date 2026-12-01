import { act, render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config, DestroyReason } from 'driver.js'
import type { User } from '@garden/core/types'
import { useAuthStore } from '@garden/app-state/auth'
import { ProductTour } from './product-tour'

const tour = vi.hoisted(() => ({
  config: null as Config | null,
  drive: vi.fn(),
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
  useRouter: () => ({ state: { location: { pathname: '/home' } } }),
}))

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
  updateMe.mockReset()
  updateMe.mockImplementation(() => new Promise(() => {}))
  tour.config = null
  tour.drive.mockClear()
  useAuthStore.setState({ user: null })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

describe('ProductTour', () => {
  it('starts for a signed-in user who has not completed it', () => {
    signIn()
    render(<ProductTour />)
    expect(tour.drive).toHaveBeenCalledTimes(1)
  })

  it('does not start once the account has completed it', () => {
    signIn('2026-12-01T00:00:00.000Z')
    render(<ProductTour />)
    expect(tour.drive).not.toHaveBeenCalled()
  })

  it.each<DestroyReason>(['done', 'close', 'escape'])(
    'records completion when the user ends it with %s',
    (reason) => {
      signIn()
      render(<ProductTour />)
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
    render(<ProductTour />)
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

  it('does not record completion when the app tears it down', () => {
    signIn()
    render(<ProductTour />)
    endTour('api')
    expect(updateMe).not.toHaveBeenCalled()
  })

  it('shows Skip tour, which dismisses through the close button', () => {
    signIn()
    render(<ProductTour />)
    const popover = renderPopover({ lastStep: false })
    const skip =
      popover.footerButtons.querySelector<HTMLButtonElement>(
        '.garden-tour-skip',
      )
    expect(skip?.textContent).toBe('Skip tour')
    skip?.click()
    expect(popover.closeButton.click).toHaveBeenCalledTimes(1)
  })

  it('hides Skip tour on the last step', () => {
    signIn()
    render(<ProductTour />)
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
  const popover = { footerButtons: document.createElement('div'), closeButton }
  act(() => {
    tour.config?.onPopoverRender?.(popover as never, hookOpts({ lastStep }))
  })
  return popover
}
