import { MAX_MEMBERS_SCOPE_USER_IDS } from '@garden/brain/domain/scope'
import type { GoogleCalendarEvent } from '../google-calendar-reader'

type WorkspaceMember = { readonly id: string; readonly name: string }
type CalendarPerson = NonNullable<GoogleCalendarEvent['attendees']>[number]

type MeetingDetails = {
  readonly key: string
  readonly title: string
  readonly occurredAt: string
  readonly memberUserIds: readonly string[]
  readonly externalNames: readonly string[]
  readonly externalCount: number
  readonly hasGeminiNotes: boolean
  /** Only the organizer's copy may decide other members' access. */
  readonly isOrganizer: boolean
  /** The organizer does not let guests see who else is invited. */
  readonly guestsHidden: boolean
  readonly body: string
}

export type MeetingPlan =
  | ({ readonly kind: 'meeting' } & MeetingDetails)
  | { readonly kind: 'cancel'; readonly googleEventId: string }
  | {
      readonly kind: 'skip'
      readonly reason: 'syncing_member_declined' | 'solo_without_notes'
      readonly reconcile: MeetingDetails
    }
  | {
      readonly kind: 'skip'
      readonly reason:
        | 'unsupported_event_type'
        | 'missing_identity'
        | 'missing_start'
    }
  | {
      readonly kind: 'skip'
      readonly reason: 'too_many_members'
      readonly memberCount: number
      readonly key: string
      readonly isOrganizer: boolean
    }

const googleDocMimeType = 'application/vnd.google-apps.document'

// A body holds one line per field, so titles and names must not add lines.
const cleanText = (value: string | undefined) =>
  (value ?? '')
    .replace(
      /(?:"[^"\r\n]+"|[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+)@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*/gu,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim()

const eventTime = (value: GoogleCalendarEvent['start']) =>
  value?.dateTime ?? value?.date

const invitedPeople = (
  event: GoogleCalendarEvent,
): readonly CalendarPerson[] => {
  const attendees = event.attendees ?? []
  const organizer = event.organizer
  if (!organizer) return attendees

  const organizerEmail = organizer.email?.toLowerCase()
  const organizerAlreadyListed = attendees.some(
    (attendee) =>
      (organizerEmail !== undefined &&
        attendee.email?.toLowerCase() === organizerEmail) ||
      (organizer.self === true && attendee.self === true),
  )
  return organizerAlreadyListed ? attendees : [organizer, ...attendees]
}

/** Formats the lines of a Meeting body that show its title and time. */
export const meetingHeading = (title: string, start: string) =>
  `${title || '(No title)'}\nTime: ${start}`

/** Plans one Meeting from invite metadata, including visibility and link changes. */
export function planMeeting(
  event: GoogleCalendarEvent,
  syncingUserId: string,
  membersByEmail: ReadonlyMap<string, WorkspaceMember>,
): MeetingPlan {
  if (event.status === 'cancelled')
    return { kind: 'cancel', googleEventId: event.id }
  if (event.eventType !== undefined && event.eventType !== 'default') {
    return { kind: 'skip', reason: 'unsupported_event_type' }
  }

  const originalStartTime = event.originalStartTime
  const originalStart =
    originalStartTime?.dateTime === undefined
      ? originalStartTime?.date
      : new Date(originalStartTime.dateTime).toISOString()
  if (!event.iCalUID || (event.recurringEventId && !originalStart)) {
    return { kind: 'skip', reason: 'missing_identity' }
  }
  const occurredAt = eventTime(event.start)
  if (!occurredAt) return { kind: 'skip', reason: 'missing_start' }
  const key = event.recurringEventId
    ? `gcal:${event.iCalUID}:${originalStart}`
    : `gcal:${event.iCalUID}`

  const memberNames = new Map<string, string>()
  const declinedMemberIds = new Set<string>()
  const externalNamesByEmail = new Map<string, string>()
  const externalNamesWithoutEmail: string[] = []
  let hasOtherInvitee = false

  for (const person of invitedPeople(event)) {
    if (person.resource) continue

    const email = person.email?.toLowerCase()
    const matchedMember =
      email === undefined ? undefined : membersByEmail.get(email)
    const isSelf =
      person.self === true ||
      (event.organizer?.self === true &&
        email !== undefined &&
        email === event.organizer.email?.toLowerCase())
    const memberId = isSelf ? syncingUserId : matchedMember?.id
    if (memberId !== syncingUserId) hasOtherInvitee = true
    if (memberId !== undefined) {
      memberNames.set(
        memberId,
        matchedMember?.id === memberId ? matchedMember.name : '',
      )
      if (person.responseStatus === 'declined') declinedMemberIds.add(memberId)
      continue
    }

    const name = cleanText(person.displayName)
    if (email === undefined) {
      externalNamesWithoutEmail.push(name)
    } else if (name || !externalNamesByEmail.has(email)) {
      externalNamesByEmail.set(email, name)
    }
  }

  if (!memberNames.get(syncingUserId)) {
    const syncingMember = [...membersByEmail.values()].find(
      (member) => member.id === syncingUserId,
    )
    memberNames.set(syncingUserId, syncingMember?.name ?? '')
  }
  for (const id of declinedMemberIds) memberNames.delete(id)
  const isOrganizer = event.organizer?.self === true
  const declined = declinedMemberIds.has(syncingUserId)
  // A guest's own decline must revoke access even when the invite is oversized.
  if (
    memberNames.size > MAX_MEMBERS_SCOPE_USER_IDS &&
    (isOrganizer || !declined)
  ) {
    return {
      kind: 'skip',
      reason: 'too_many_members',
      memberCount: memberNames.size,
      key,
      isOrganizer,
    }
  }

  const externalGuests = [
    ...externalNamesByEmail.values(),
    ...externalNamesWithoutEmail,
  ]
  const externalNames = externalGuests.filter(Boolean).sort()
  const externalCount = externalGuests.length - externalNames.length
  const hasGeminiNotes =
    event.attachments?.some(
      (attachment) =>
        attachment.title?.startsWith('Notes by Gemini') &&
        attachment.mimeType === googleDocMimeType,
    ) ?? false
  const title = cleanText(event.summary)
  const attendees = [
    ...[...memberNames.values()].map(cleanText).filter(Boolean).sort(),
    ...externalNames.map((name) => `${name} (external)`),
    ...(externalCount > 0
      ? [`+ ${externalCount} external guest${externalCount === 1 ? '' : 's'}`]
      : []),
  ]
  const guestsHidden = event.guestsCanSeeOtherGuests === false
  const heading = meetingHeading(title, occurredAt)
  const meeting: MeetingDetails = {
    key,
    title,
    occurredAt,
    memberUserIds: [...memberNames.keys()].sort(),
    externalNames,
    externalCount,
    hasGeminiNotes,
    isOrganizer,
    guestsHidden,
    body: guestsHidden
      ? heading
      : `${heading}\nAttendees: ${attendees.join(', ')}`,
  }

  if (declined) {
    return {
      kind: 'skip',
      reason: 'syncing_member_declined',
      reconcile: meeting,
    }
  }
  if (!hasOtherInvitee && !hasGeminiNotes) {
    return { kind: 'skip', reason: 'solo_without_notes', reconcile: meeting }
  }
  return { kind: 'meeting', ...meeting }
}
