import { MAX_MEMBERS_SCOPE_USER_IDS } from '@garden/brain/domain/scope'
import type { GoogleCalendarEvent } from '../google-calendar-reader'
import { isGeminiDriveNotesTitle } from '../google-drive-reader'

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
  readonly notesFileIds: readonly string[]
  readonly isOrganizer: boolean
  readonly organizerUserId: string | null
  readonly guestsHidden: boolean
  readonly attendeesIncomplete: boolean
  readonly body: string
}

export type MeetingPlan =
  | ({ readonly kind: 'meeting' } & MeetingDetails)
  | { readonly kind: 'cancel'; readonly googleEventId: string }
  | {
      readonly kind: 'skip'
      readonly reason:
        | 'syncing_member_declined'
        | 'solo_without_notes'
        | 'no_matched_members'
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

const isGeminiCalendarAttachmentTitle = (title: string) =>
  title === 'Notes by Gemini' || isGeminiDriveNotesTitle(title)

const hasMeetTnfmCalendarParam = (fileUrl: string | undefined) => {
  const query = fileUrl?.split('?')[1]?.split('#', 1)[0] ?? ''
  return new URLSearchParams(query).get('usp') === 'meet_tnfm_calendar'
}

export const calendarNotesAttachmentNearMissMetrics = (
  event: GoogleCalendarEvent,
) => {
  const nearMisses = (event.attachments ?? []).filter((attachment) => {
    const title = attachment.title ?? ''
    return (
      attachment.mimeType === googleDocMimeType &&
      title.toLowerCase().includes('gemini') &&
      !isGeminiCalendarAttachmentTitle(title)
    )
  })
  const withMeetTnfmCalendarParam = nearMisses.filter(({ fileUrl }) =>
    hasMeetTnfmCalendarParam(fileUrl),
  ).length
  return {
    nearMissCount: nearMisses.length,
    withMeetTnfmCalendarParamCount: withMeetTnfmCalendarParam,
    anyWithMeetTnfmCalendarParam: withMeetTnfmCalendarParam > 0,
  }
}

// Matches a whole local-part run, with or without a domain, so a long token is
// scanned once instead of once per suffix; runs without a domain are kept. A
// domain is a host name or an IPv4 or IPv6 address literal, and a quoted local
// part may hold backslash-escaped characters (RFC 5321 4.1.2, 4.1.3).
const emailOrLocalRun =
  /"(?:[^"\\\r\n]|\\.)+"@(?:\[(?:IPv6:)?[\dA-Fa-f.:]+\]|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*)|[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+(@(?:\[(?:IPv6:)?[\dA-Fa-f.:]+\]|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*))?/gu

/** Removes invite email syntax without changing whitespace in notes. */
export const removeEmails = (value: string) =>
  value.replace(emailOrLocalRun, (match, domain?: string) =>
    match.startsWith('"') || domain !== undefined ? '' : match,
  )

// A Meeting body holds one line per field, so titles and names must not add lines.
const cleanText = (value: string | undefined) =>
  removeEmails(value ?? '')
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
  const organizerAlreadyListed = attendees.some((attendee) =>
    organizerEmail === undefined
      ? organizer.self === true && attendee.self === true
      : attendee.email?.toLowerCase() === organizerEmail,
  )
  return organizerAlreadyListed ? attendees : [organizer, ...attendees]
}

const meetingHeading = (title: string, start: string) =>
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
  let selfDeclined = false
  const organizerEmail = event.organizer?.email?.toLowerCase()
  const ownsOrganizerCopy = event.organizer?.self === true
  const organizerUserId =
    organizerEmail === undefined
      ? null
      : (membersByEmail.get(organizerEmail)?.id ?? null)
  const isOrganizer = ownsOrganizerCopy && organizerUserId === syncingUserId
  const guestsHidden = event.guestsCanSeeOtherGuests === false
  const attendeesIncomplete =
    event.attendeesOmitted === true || (guestsHidden && !ownsOrganizerCopy)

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
    const declined = person.responseStatus === 'declined'
    if (isSelf && declined) selfDeclined = true
    if (!isSelf && matchedMember?.id !== syncingUserId) hasOtherInvitee = true
    if (matchedMember !== undefined) {
      memberNames.set(matchedMember.id, matchedMember.name)
      if (declined) declinedMemberIds.add(matchedMember.id)
      continue
    }

    const name = cleanText(person.displayName)
    if (email === undefined) {
      externalNamesWithoutEmail.push(name)
    } else if (name || !externalNamesByEmail.has(email)) {
      externalNamesByEmail.set(email, name)
    }
  }

  if (selfDeclined) declinedMemberIds.add(syncingUserId)
  for (const id of declinedMemberIds) memberNames.delete(id)
  const declined = declinedMemberIds.has(syncingUserId)
  if (
    !attendeesIncomplete &&
    memberNames.size > MAX_MEMBERS_SCOPE_USER_IDS &&
    !declined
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
  const notesAttachments =
    event.attachments?.filter(
      (attachment) =>
        attachment.mimeType === googleDocMimeType &&
        isGeminiCalendarAttachmentTitle(attachment.title ?? ''),
    ) ?? []
  const hasGeminiNotes = notesAttachments.length > 0
  const notesFileIds = [
    ...new Set(
      notesAttachments.flatMap(({ fileId }) => (fileId ? [fileId] : [])),
    ),
  ]
  const title = cleanText(event.summary)
  const attendees = [
    ...[...memberNames.values()].map(cleanText).filter(Boolean).sort(),
    ...externalNames.map((name) => `${name} (external)`),
    ...(externalCount > 0
      ? [`+ ${externalCount} external guest${externalCount === 1 ? '' : 's'}`]
      : []),
  ]
  const heading = meetingHeading(title, occurredAt)
  const meeting: MeetingDetails = {
    key,
    title,
    occurredAt,
    memberUserIds: [...memberNames.keys()].sort(),
    externalNames,
    externalCount,
    hasGeminiNotes,
    notesFileIds,
    isOrganizer,
    organizerUserId,
    guestsHidden,
    attendeesIncomplete,
    body:
      guestsHidden || attendeesIncomplete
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
  if (memberNames.size === 0) {
    return { kind: 'skip', reason: 'no_matched_members', reconcile: meeting }
  }
  if (!hasOtherInvitee && !hasGeminiNotes) {
    return { kind: 'skip', reason: 'solo_without_notes', reconcile: meeting }
  }
  return { kind: 'meeting', ...meeting }
}

const ATTENDEES_PREFIX = 'Attendees: '
const EXTERNAL_COUNT = /^\+ (\d+) external guests?$/

/**
 * Reads back the attendee line `planMeeting` writes into a Meeting body.
 * Returns null when the body has none, which `planMeeting` does when the guest
 * list is incomplete or hidden, so callers never guess a number.
 */
export function meetingPeople(
  body: string | undefined,
): { count: number; names: string[] } | null {
  const line = body
    ?.split('\n')
    .find((value) => value.startsWith(ATTENDEES_PREFIX))
  if (line === undefined) return null
  const names: string[] = []
  let count = 0
  for (const entry of line.slice(ATTENDEES_PREFIX.length).split(', ')) {
    const external = EXTERNAL_COUNT.exec(entry)
    if (external) count += Number(external[1])
    else if (entry) {
      names.push(entry.replace(/ \(external\)$/, ''))
      count += 1
    }
  }
  return { count, names }
}
