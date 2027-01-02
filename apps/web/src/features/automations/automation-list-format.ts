import type { AutomationRunStatus } from '@/lib/api'

/** Plain words for each saved run status. */
export const RUN_STATUS_LABEL: Record<AutomationRunStatus, string> = {
  pending: 'Starting',
  queued: 'Queued',
  running: 'Running',
  completed: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
}

function dayKey(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

/** The calendar day after a `YYYY-MM-DD` key; DST cannot skip or repeat it. */
function nextDayKey(key: string) {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(Date.UTC(year!, month! - 1, day! + 1))
    .toISOString()
    .slice(0, 10)
}

/**
 * "today, 9:00", "tomorrow, 9:00" or "Mon 28 Dec, 9:00", in the schedule's
 * own time zone so the hour matches what the user set.
 */
export function formatRunTime(iso: string, timeZone: string, now: Date) {
  const date = new Date(iso)
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
  const day = dayKey(date, timeZone)
  if (day === dayKey(now, timeZone)) return `today, ${time}`
  if (day === nextDayKey(dayKey(now, timeZone))) return `tomorrow, ${time}`
  const date_ = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(date)
  return `${date_}, ${time}`
}

/** "3 days", "1 month": how long ago, without the "ago". */
export function formatSince(iso: string, now: Date) {
  const minutes = Math.max(
    0,
    Math.round((now.getTime() - new Date(iso).getTime()) / 60_000),
  )
  const units: Array<[number, string]> = [
    [60 * 24 * 365, 'year'],
    [60 * 24 * 30, 'month'],
    [60 * 24, 'day'],
    [60, 'hour'],
    [1, 'minute'],
  ]
  for (const [size, name] of units) {
    if (minutes >= size) {
      const count = Math.floor(minutes / size)
      return `${count} ${name}${count === 1 ? '' : 's'}`
    }
  }
  return 'less than a minute'
}
