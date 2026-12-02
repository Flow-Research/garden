import { describe, expect, it } from 'vitest'
import { NAV_ITEMS } from '@/features/navigation/nav-items'
import { TOUR_STOPS, tourSteps } from './steps'

describe('tourSteps', () => {
  const steps = tourSteps()

  it('opens every sidebar surface once, in sidebar order', () => {
    const surfaces = steps.flatMap((step) =>
      step.target && 'navId' in step.target ? [step.route] : [],
    )
    expect(surfaces).toEqual(NAV_ITEMS.map((item) => item.to))
  })

  it('keeps each page control on its surface route, after its sidebar step', () => {
    let surfaceRoute: string | null = null
    const mismatches: string[] = []
    for (const step of steps) {
      if (step.target && 'navId' in step.target) surfaceRoute = step.route
      const onOwnSurface = step.route !== null && step.route === surfaceRoute
      if (step.target && 'anchor' in step.target && !onOwnSurface) {
        mismatches.push(step.target.anchor)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('starts and ends with a centered step', () => {
    expect(steps.at(0)?.target).toBeNull()
    expect(steps.at(-1)?.target).toBeNull()
  })

  it('uses each page anchor once', () => {
    const anchors = TOUR_STOPS.flatMap(
      (stop) => stop.highlights?.map((highlight) => highlight.anchor) ?? [],
    )
    expect(new Set(anchors).size).toBe(anchors.length)
  })
})
