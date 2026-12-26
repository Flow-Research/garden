import { describe, expect, it } from 'vitest'
import { scheduleHealth, summaryLine } from './automation-list'

const DAILY_9_LAGOS = {
  cronExpression: '0 9 * * *',
  timezone: 'Africa/Lagos',
  enabled: true,
  updatedAt: new Date('2026-12-01T00:00:00Z'),
}
// 25 Dec 2026, 12:00 in Lagos (UTC+1); today's 9:00 run was due at 08:00Z.
const NOW = new Date('2026-12-25T11:00:00Z')
const DUE = new Date('2026-12-25T08:00:00Z')

function health(overrides: Partial<Parameters<typeof scheduleHealth>[0]>) {
  return scheduleHealth({
    status: 'active',
    triggers: [DAILY_9_LAGOS],
    lastScheduledRunAt: DUE,
    now: NOW,
    ...overrides,
  })
}

describe('summaryLine', () => {
  it('takes the first non-empty line', () => {
    expect(summaryLine('\n  Write the status doc.\nThen stop.')).toBe(
      'Write the status doc.',
    )
  })

  it('cuts a long line short', () => {
    const line = summaryLine('a'.repeat(300))
    expect(line).toHaveLength(140)
    expect(line?.endsWith('…')).toBe(true)
  })

  it('returns null for empty text', () => {
    expect(summaryLine(null)).toBeNull()
    expect(summaryLine('  \n ')).toBeNull()
  })
})

describe('scheduleHealth', () => {
  it('gives the next run in the schedule time zone', () => {
    expect(health({})).toEqual({
      nextRunAt: new Date('2026-12-26T08:00:00Z'),
      nextRunTimezone: 'Africa/Lagos',
      missedRunAt: null,
    })
  })

  it('marks the due run missed when no scheduled run happened at or after it', () => {
    expect(
      health({ lastScheduledRunAt: new Date('2026-12-24T08:00:00Z') })
        .missedRunAt,
    ).toEqual(DUE)
  })

  it('marks a workflow that never ran as missed once a run was due', () => {
    expect(health({ lastScheduledRunAt: null }).missedRunAt).toEqual(DUE)
  })

  it('does not expect a run from before the schedule last changed', () => {
    expect(
      health({
        lastScheduledRunAt: null,
        triggers: [
          { ...DAILY_9_LAGOS, updatedAt: new Date('2026-12-25T10:00:00Z') },
        ],
      }).missedRunAt,
    ).toBeNull()
  })

  it('does not expect a run from before the workflow was turned back on', () => {
    // Turning a workflow on re-installs its schedule and touches the trigger.
    expect(
      health({
        lastScheduledRunAt: null,
        triggers: [
          { ...DAILY_9_LAGOS, updatedAt: new Date('2026-12-25T10:00:00Z') },
        ],
      }).missedRunAt,
    ).toBeNull()
  })

  it('a manual run after a missed scheduled run does not hide it', () => {
    // Only scheduled runs count; Run now at 10:00 leaves the 9:00 run missed.
    expect(
      health({ lastScheduledRunAt: new Date('2026-12-24T08:00:00Z') })
        .missedRunAt,
    ).toEqual(DUE)
  })

  it('a fire after the run was missed clears it', () => {
    expect(
      health({
        lastScheduledRunAt: DUE,
        now: new Date('2026-12-25T08:30:00Z'),
      }).missedRunAt,
    ).toBeNull()
  })

  it('works from the schedule, not a fixed number of days', () => {
    const weekly = { ...DAILY_9_LAGOS, cronExpression: '0 9 * * 1' }
    // Monday 21 Dec ran; the next Monday is not due yet on Friday 25 Dec.
    expect(
      health({
        triggers: [weekly],
        lastScheduledRunAt: new Date('2026-12-21T08:00:00Z'),
      }).missedRunAt,
    ).toBeNull()
  })

  it('reports nothing for a paused workflow', () => {
    expect(health({ status: 'paused', lastScheduledRunAt: null })).toEqual({
      nextRunAt: null,
      nextRunTimezone: null,
      missedRunAt: null,
    })
  })

  it('ignores disabled and unreadable schedules', () => {
    expect(
      health({
        lastScheduledRunAt: null,
        triggers: [
          { ...DAILY_9_LAGOS, enabled: false },
          { ...DAILY_9_LAGOS, cronExpression: 'not a cron' },
        ],
      }),
    ).toEqual({ nextRunAt: null, nextRunTimezone: null, missedRunAt: null })
  })
})
