import type { MeetingApprovalSummary } from '@/lib/server/validation/meeting-approval'

/** Meetings this small get a "Small meeting" label, since sharing them may surprise people. */
export const SMALL_MEETING_PEOPLE = 2

/** "Tue 22 Dec, 5:00 PM" in the reader's locale and time zone. */
export function formatMeetingTime(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })
}

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? '' : 's'}`
const peopleCount = (count: number) =>
  count === 1 ? '1 person' : `${count} people`

/**
 * The Inbox row for one meeting sharing request. Without a readable title it
 * falls back to "Share meeting notes" and the date Postgres holds.
 */
export function meetingCardRow(
  summary: MeetingApprovalSummary | undefined,
  meetingAt: string | undefined,
) {
  const when = summary?.occurredAt ?? meetingAt
  const meta = [
    when ? formatMeetingTime(when) : null,
    summary?.people == null ? null : peopleCount(summary.people),
    summary?.moreMeetings
      ? `and ${plural(summary.moreMeetings, 'more meeting')}`
      : null,
  ].filter((part) => part !== null)
  return {
    title: summary ? `Share notes: ${summary.title}` : 'Share meeting notes',
    meta: meta.join(' · '),
    small: summary?.people != null && summary.people <= SMALL_MEETING_PEOPLE,
  }
}

/** Who can read the notes now, before any sharing decision. */
export function audienceNow(people: number | null) {
  return people === null
    ? 'the people invited who use Garden'
    : `the ${peopleCount(people)} invited`
}

/** "Ada, Tobi, Zainab and 3 others", or the incomplete-list wording. */
export function peopleLine(people: { count: number; names: string[] } | null) {
  if (people === null) return 'Guest list incomplete'
  const shown = people.names.slice(0, 3)
  const others = people.count - shown.length
  if (others <= 0)
    return shown.length <= 1
      ? (shown[0] ?? '')
      : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
  return `${shown.join(', ')} and ${plural(others, 'other')}`
}
