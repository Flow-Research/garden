import { describe, expect, it } from 'vitest'
import { formatRunTime } from './automation-list-format'

describe('formatRunTime', () => {
  it('says tomorrow across the spring-forward night', () => {
    // 23:30 on 7 Mar 2026 in New York; clocks jump forward that night.
    const now = new Date('2026-03-08T04:30:00Z')
    expect(formatRunTime('2026-03-08T13:00:00Z', 'America/New_York', now)).toBe(
      'tomorrow, 9:00',
    )
    expect(formatRunTime('2026-03-09T13:00:00Z', 'America/New_York', now)).toBe(
      'Mon 9 Mar, 9:00',
    )
  })

  it('says tomorrow across the fall-back night', () => {
    // 00:30 on 1 Nov 2026 in New York; that day has 25 hours.
    const now = new Date('2026-11-01T04:30:00Z')
    expect(formatRunTime('2026-11-02T14:00:00Z', 'America/New_York', now)).toBe(
      'tomorrow, 9:00',
    )
  })

  it('says today in the schedule time zone', () => {
    const now = new Date('2026-12-25T06:00:00Z')
    expect(formatRunTime('2026-12-25T08:00:00Z', 'Africa/Lagos', now)).toBe(
      'today, 9:00',
    )
  })
})
