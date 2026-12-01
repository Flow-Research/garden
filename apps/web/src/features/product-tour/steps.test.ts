import { describe, expect, it } from 'vitest'
import { NAV_ITEMS } from '@/features/navigation/nav-items'
import { TOUR_STOPS, tourStopRoute } from './steps'

describe('TOUR_STOPS', () => {
  it('opens every sidebar surface once, in sidebar order', () => {
    const routes = TOUR_STOPS.map(tourStopRoute).filter(
      (route) => route !== null,
    )
    expect(routes).toEqual(NAV_ITEMS.map((item) => item.to))
  })

  it('starts and ends with a centered stop', () => {
    expect(TOUR_STOPS.at(0)?.navId).toBeUndefined()
    expect(TOUR_STOPS.at(-1)?.navId).toBeUndefined()
  })
})
