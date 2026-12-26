import { describe, expect, it } from 'vitest'
import type { GoogleCalendarEvent } from '../google-calendar-reader'
import {
  calendarNotesAttachmentNearMissMetrics,
  planMeeting,
  removeEmails,
  meetingPeople,
} from './plan'

const ada = { id: 'ada', name: 'Ada' }
const tunde = { id: 'tunde', name: 'Tunde' }
const members = new Map([
  ['ada@example.test', ada],
  ['tunde@example.test', tunde],
])
const start = '2026-12-01T14:30:00+01:00'
const baseEvent: GoogleCalendarEvent = {
  id: 'ada-calendar-event',
  iCalUID: 'calendar-uid@google.com',
  summary: 'Roadmap',
  start: { dateTime: start },
  organizer: { email: 'ada@example.test', self: true },
  attendees: [
    { email: 'ada@example.test', self: true, responseStatus: 'accepted' },
    { email: 'TUNDE@EXAMPLE.TEST', responseStatus: 'needsAction' },
  ],
}
const documentMimeType = 'application/vnd.google-apps.document'

describe('planMeeting', () => {
  it('accepts an ID-only cancellation', () => {
    expect(
      planMeeting({ id: 'deleted', status: 'cancelled' }, ada.id, members),
    ).toEqual({
      kind: 'cancel',
      googleEventId: 'deleted',
    })
  })

  it.each([
    'focusTime',
    'outOfOffice',
    'workingLocation',
    'birthday',
    'fromGmail',
  ])('skips %s even with eligible attendees', (eventType) => {
    expect(planMeeting({ ...baseEvent, eventType }, ada.id, members)).toEqual({
      kind: 'skip',
      reason: 'unsupported_event_type',
    })
  })

  it('uses the same one-off identity and member set on two personal calendars', () => {
    const organizerCopy = planMeeting(baseEvent, ada.id, members)
    const guestCopy = planMeeting(
      {
        ...baseEvent,
        id: 'tunde-calendar-event',
        eventType: 'default',
        organizer: { email: 'ada@example.test', self: false },
        attendees: [
          {
            email: 'tunde@example.test',
            self: true,
            responseStatus: 'needsAction',
          },
          { email: 'ada@example.test', responseStatus: 'accepted' },
        ],
      },
      tunde.id,
      members,
    )
    expect(organizerCopy).toMatchObject({
      kind: 'meeting',
      key: 'gcal:calendar-uid@google.com',
      memberUserIds: [ada.id, tunde.id],
    })
    expect(organizerCopy).toMatchObject({
      isOrganizer: true,
      organizerUserId: ada.id,
    })
    expect(guestCopy).toMatchObject({ organizerUserId: ada.id })
    expect(guestCopy).toEqual({ ...organizerCopy, isOrganizer: false })
  })

  it('uses the all-day date without shifting it', () => {
    expect(
      planMeeting(
        { ...baseEvent, start: { date: '2026-12-01' } },
        ada.id,
        members,
      ),
    ).toMatchObject({ kind: 'meeting', occurredAt: '2026-12-01' })
  })

  it('keeps the key of a moved recurring occurrence and distinguishes other occurrences', () => {
    const occurrence = {
      ...baseEvent,
      recurringEventId: 'series',
      originalStartTime: { dateTime: start },
    }
    expect(planMeeting(occurrence, ada.id, members)).toMatchObject({
      kind: 'meeting',
      key: 'gcal:calendar-uid@google.com:2026-12-01T13:30:00.000Z',
      occurredAt: start,
    })
    expect(
      planMeeting(
        {
          ...occurrence,
          id: 'moved',
          start: { dateTime: '2026-12-01T16:00:00+01:00' },
        },
        ada.id,
        members,
      ),
    ).toMatchObject({
      kind: 'meeting',
      key: 'gcal:calendar-uid@google.com:2026-12-01T13:30:00.000Z',
      occurredAt: '2026-12-01T16:00:00+01:00',
    })
    expect(
      planMeeting(
        {
          ...occurrence,
          start: { date: '2026-12-08' },
          originalStartTime: { date: '2026-12-08' },
        },
        ada.id,
        members,
      ),
    ).toMatchObject({
      kind: 'meeting',
      key: 'gcal:calendar-uid@google.com:2026-12-08',
    })
  })

  it('uses the same recurring key for the same instant in different offsets', () => {
    const occurrence = { ...baseEvent, recurringEventId: 'series' }
    for (const dateTime of [start, '2026-12-01T08:30:00-05:00']) {
      expect(
        planMeeting(
          { ...occurrence, originalStartTime: { dateTime } },
          ada.id,
          members,
        ),
      ).toMatchObject({
        kind: 'meeting',
        key: 'gcal:calendar-uid@google.com:2026-12-01T13:30:00.000Z',
      })
    }
  })

  it('requires source identity and a start time for active events', () => {
    expect(
      planMeeting({ ...baseEvent, iCalUID: undefined }, ada.id, members),
    ).toEqual({
      kind: 'skip',
      reason: 'missing_identity',
    })
    expect(
      planMeeting(
        { ...baseEvent, recurringEventId: 'series' },
        ada.id,
        members,
      ),
    ).toEqual({
      kind: 'skip',
      reason: 'missing_identity',
    })
    expect(
      planMeeting({ ...baseEvent, start: undefined }, ada.id, members),
    ).toEqual({
      kind: 'skip',
      reason: 'missing_start',
    })
  })

  it('includes an organizer alongside the guest, even if the organizer is absent from attendees', () => {
    expect(
      planMeeting(
        {
          ...baseEvent,
          attendees: [
            { email: 'tunde@example.test', responseStatus: 'tentative' },
          ],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({ kind: 'meeting', memberUserIds: [ada.id, tunde.id] })
    expect(
      planMeeting(
        {
          ...baseEvent,
          organizer: { email: 'ada@example.test' },
          attendees: [
            {
              email: 'tunde@example.test',
              self: true,
              responseStatus: 'accepted',
            },
          ],
        },
        tunde.id,
        members,
      ),
    ).toMatchObject({ kind: 'meeting', memberUserIds: [ada.id, tunde.id] })
  })

  it('excludes declined members from names and visibility', () => {
    const event = {
      ...baseEvent,
      attendees: [
        { email: 'ada@example.test', self: true, responseStatus: 'accepted' },
        { email: 'tunde@example.test', responseStatus: 'declined' },
        { email: 'jane@example.test', displayName: 'Jane Doe' },
      ],
    }
    expect(planMeeting(event, ada.id, members)).toMatchObject({
      kind: 'meeting',
      memberUserIds: [ada.id],
      body: `Roadmap\nTime: ${start}\nAttendees: Ada, Jane Doe (external)`,
    })
  })

  it('skips a declined syncing member and gives existing items the remaining invitees', () => {
    expect(
      planMeeting(
        {
          ...baseEvent,
          attendees: [
            {
              email: 'ada-different@example.test',
              self: true,
              responseStatus: 'declined',
            },
            { email: 'tunde@example.test', responseStatus: 'accepted' },
          ],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({
      kind: 'skip',
      reason: 'syncing_member_declined',
      reconcile: {
        key: 'gcal:calendar-uid@google.com',
        memberUserIds: [tunde.id],
      },
    })
  })

  it('handles a previously synced invite with no eligible member left', () => {
    expect(
      planMeeting(
        {
          ...baseEvent,
          attendees: [
            {
              email: 'ada@example.test',
              self: true,
              responseStatus: 'declined',
            },
            { email: 'tunde@example.test', responseStatus: 'declined' },
          ],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({
      kind: 'skip',
      reason: 'syncing_member_declined',
      reconcile: { memberUserIds: [] },
    })
  })

  it('does not match a syncing member whose Calendar email differs from their Garden email', () => {
    const event = {
      ...baseEvent,
      organizer: { email: 'ada-other@example.test', self: true },
      attendees: [{ email: 'tunde@example.test' }],
    }
    expect(planMeeting(event, ada.id, members)).toMatchObject({
      kind: 'meeting',
      memberUserIds: [tunde.id],
      organizerUserId: null,
      externalCount: 1,
    })
    expect(
      planMeeting({ ...event, attendees: [] }, ada.id, members),
    ).toMatchObject({
      kind: 'skip',
      reason: 'no_matched_members',
      reconcile: { memberUserIds: [] },
    })
  })

  it('keeps an exact organizer match when the attendee marked self uses another address', () => {
    const event = {
      ...baseEvent,
      attendees: [
        { email: 'other-calendar@example.test', self: true },
        { email: 'tunde@example.test' },
      ],
    }
    expect(planMeeting(event, ada.id, members)).toMatchObject({
      kind: 'meeting',
      memberUserIds: [ada.id, tunde.id],
    })
  })

  it('matches ignoring case and treats dot and plus aliases as external', () => {
    const aliasMembers = new Map(members).set('janedoe@gmail.com', {
      id: 'jane',
      name: 'Jane Doe',
    })
    const plan = planMeeting(
      {
        ...baseEvent,
        attendees: [
          { email: 'TUNDE@EXAMPLE.TEST', displayName: 'Calendar nickname' },
          { email: 'jane.doe@gmail.com', displayName: 'Dot alias' },
          { email: 'janedoe+work@gmail.com', displayName: 'Plus alias' },
        ],
      },
      ada.id,
      aliasMembers,
    )
    expect(plan).toMatchObject({
      kind: 'meeting',
      memberUserIds: [ada.id, tunde.id],
      externalNames: ['Dot alias', 'Plus alias'],
      body: `Roadmap\nTime: ${start}\nAttendees: Ada, Tunde, Dot alias (external), Plus alias (external)`,
    })
  })

  it('skips a solo invite even with a resource or other names in the title', () => {
    expect(
      planMeeting(
        {
          ...baseEvent,
          summary: 'Roadmap with Tunde',
          attendees: [{ email: 'tunde@example.test', resource: true }],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({
      kind: 'skip',
      reason: 'solo_without_notes',
      reconcile: { memberUserIds: [ada.id] },
    })
  })

  it('accepts Calendar attachment forms and Google Docs MIME type for a solo event', () => {
    const event = { ...baseEvent, attendees: undefined }
    const withAttachment = (title: string, mimeType = documentMimeType) =>
      planMeeting(
        {
          ...event,
          attachments: [{ fileId: 'note-document', title, mimeType }],
        },
        ada.id,
        members,
      )

    expect(withAttachment('Notes by Gemini')).toMatchObject({
      kind: 'meeting',
      hasGeminiNotes: true,
      notesFileIds: ['note-document'],
    })

    for (const title of [
      'Weekly Garden Onboarding Session - 2026/12/07 10:58 WAT - Notes by Gemini',
      'Product & Engineering Sync (Garden, Workstream, Research Platform) - 2026/12/03 17:00 WAT - Notes by Gemini',
      'Meeting started 2026/07/12 17:38 WAT - Notes by Gemini',
    ]) {
      expect(withAttachment(title)).toMatchObject({
        kind: 'meeting',
        memberUserIds: [ada.id],
        hasGeminiNotes: true,
        notesFileIds: ['note-document'],
      })
    }

    for (const title of [
      'Notes by Gemini - Planning',
      'Project Notes by Gemini Archive',
      'Agenda',
    ]) {
      expect(withAttachment(title)).toMatchObject({
        kind: 'skip',
        reason: 'solo_without_notes',
      })
    }
    expect(withAttachment('Notes by Gemini', 'text/plain')).toMatchObject({
      kind: 'skip',
      reason: 'solo_without_notes',
    })
  })

  it('returns only count and boolean fields for attachment near misses', () => {
    const metrics = calendarNotesAttachmentNearMissMetrics({
      ...baseEvent,
      attachments: [
        {
          title: 'Draft Gemini notes',
          mimeType: documentMimeType,
          fileUrl: 'https://calendar.example/event?x=1&usp=meet_tnfm_calendar',
        },
        {
          title: 'Project Gemini Archive',
          mimeType: documentMimeType,
          fileUrl: 'https://calendar.example/event?x=1',
        },
        {
          title: 'Agenda Gemini',
          mimeType: 'application/pdf',
          fileUrl: 'https://calendar.example/event?usp=meet_tnfm_calendar',
        },
      ],
    })

    expect(metrics).toEqual({
      nearMissCount: 2,
      withMeetTnfmCalendarParamCount: 1,
      anyWithMeetTnfmCalendarParam: true,
    })
    expect(
      Object.values(metrics).every(
        (value) => typeof value === 'number' || typeof value === 'boolean',
      ),
    ).toBe(true)
  })

  it('returns only matching attachment IDs, skipping missing IDs without changing qualification', () => {
    expect(
      planMeeting(
        {
          ...baseEvent,
          attendees: undefined,
          attachments: [
            { title: 'Planning - Notes by Gemini', mimeType: documentMimeType },
          ],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({ kind: 'meeting', hasGeminiNotes: true, notesFileIds: [] })

    expect(
      planMeeting(
        {
          ...baseEvent,
          attachments: [
            {
              fileId: 'first',
              title: 'Planning - Notes by Gemini',
              mimeType: documentMimeType,
            },
            {
              fileId: 'first',
              title: 'Planning - Notes by Gemini',
              mimeType: documentMimeType,
            },
            {
              fileId: 'second',
              title: 'Followup - Notes by Gemini',
              mimeType: documentMimeType,
            },
            {
              fileId: 'prefix',
              title: 'Notes by Gemini - Planning',
              mimeType: documentMimeType,
            },
            { fileId: 'agenda', title: 'Agenda', mimeType: documentMimeType },
            {
              fileId: 'pdf',
              title: 'Planning - Notes by Gemini',
              mimeType: 'application/pdf',
            },
            {
              fileId: '',
              title: 'Planning - Notes by Gemini',
              mimeType: documentMimeType,
            },
          ],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({ kind: 'meeting', notesFileIds: ['first', 'second'] })
  })

  it('keeps an invite with external guests visible to the member only', () => {
    expect(
      planMeeting(
        {
          ...baseEvent,
          attendees: [
            { email: 'one@example.test' },
            { email: 'two@example.test' },
          ],
        },
        ada.id,
        members,
      ),
    ).toMatchObject({
      kind: 'meeting',
      memberUserIds: [ada.id],
      externalCount: 2,
      body: `Roadmap\nTime: ${start}\nAttendees: Ada, + 2 external guests`,
    })
  })

  it('omits email addresses even when they appear in the visible text fields', () => {
    const result = planMeeting(
      {
        ...baseEvent,
        summary: 'Roadmap contact@example.test',
        attendees: [
          ...(baseEvent.attendees ?? []),
          { email: 'jane@example.test', displayName: 'Jane Doe' },
          {
            email: 'private@example.test',
            displayName: 'PRIVATE@example.test',
          },
        ],
      },
      ada.id,
      members,
    )
    expect(result.kind).toBe('meeting')
    if (result.kind !== 'meeting') return
    expect(result.title).toBe('Roadmap')
    expect(result.body).not.toContain('@')
    expect(result.body).toMatchInlineSnapshot(`
      "Roadmap
      Time: 2026-12-01T14:30:00+01:00
      Attendees: Ada, Tunde, Jane Doe (external), + 1 external guest"
    `)
  })

  it('caps the deduplicated member set at 50 and reports only the count', () => {
    const everyone = new Map([['ada@example.test', ada]])
    const attendees = Array.from({ length: 50 }, (_, index) => {
      const email = `member-${index}@example.test`
      everyone.set(email, { id: `member-${index}`, name: `Member ${index}` })
      return { email }
    })
    expect(
      planMeeting(
        {
          ...baseEvent,
          attendees: [...attendees.slice(0, 1), ...attendees.slice(0, 49)],
        },
        ada.id,
        everyone,
      ),
    ).toMatchObject({ kind: 'meeting' })
    expect(planMeeting({ ...baseEvent, attendees }, ada.id, everyone)).toEqual({
      kind: 'skip',
      reason: 'too_many_members',
      memberCount: 51,
      key: 'gcal:calendar-uid@google.com',
      isOrganizer: true,
    })
    expect(
      planMeeting(
        {
          ...baseEvent,
          organizer: { email: 'external@example.test' },
          attendees: [
            ...attendees,
            { email: 'member-50@example.test' },
            {
              email: 'ada@example.test',
              self: true,
              responseStatus: 'declined',
            },
          ],
        },
        ada.id,
        everyone.set('member-50@example.test', { id: 'm50', name: 'M50' }),
      ),
    ).toMatchObject({ kind: 'skip', reason: 'syncing_member_declined' })
  })

  it.each([
    { restriction: { guestsCanSeeOtherGuests: false }, incomplete: false },
    { restriction: { attendeesOmitted: true }, incomplete: true },
  ])(
    'omits attendee names when Calendar restricts the guest list with $restriction',
    ({ restriction, incomplete }) => {
      expect(
        planMeeting({ ...baseEvent, ...restriction }, ada.id, members),
      ).toMatchObject({
        kind: 'meeting',
        attendeesIncomplete: incomplete,
        memberUserIds: [ada.id, tunde.id],
        body: `Roadmap\nTime: ${start}`,
      })
    },
  )
})

describe('removeEmails', () => {
  it('removes plain and quoted addresses and keeps line breaks', () => {
    expect(
      removeEmails(
        'Ada <ada@example.test>\n"Tunde Bello"@example.test said hi\nx.y+z@a-b.c.d.',
      ),
    ).toBe('Ada <>\n said hi\n.')
  })

  it('removes an address inside a quoted phrase that is not an address', () => {
    expect(removeEmails('"write to ada@example.test" today')).toBe(
      '"write to " today',
    )
  })

  it('removes addresses with IPv4 and IPv6 literal domains', () => {
    expect(
      removeEmails(
        'Ada <ada@[192.0.2.1]>\n"Tunde Bello"@[IPv6:2001:db8::1] said hi\n',
      ),
    ).toBe('Ada <>\n said hi\n')
  })

  it.each([
    String.raw`"a\"b"@example.com`,
    String.raw`"a\\b"@example.com`,
    String.raw`"a\"b"@[192.0.2.1]`,
    String.raw`"a\\b\"c"@[IPv6:2001:db8::1]`,
  ])(
    'removes the whole address with escaped quoted local part %s',
    (address) => {
      expect(removeEmails(address)).toBe('')
      expect(removeEmails(`x ${address} y\nnext ${address}\r\nend`)).toBe(
        'x  y\nnext \r\nend',
      )
    },
  )

  it('keeps a long token without an address in linear time', () => {
    const token = 'a'.repeat(1_000_000)
    expect(removeEmails(`${token}\n${token}@`)).toBe(`${token}\n${token}@`)
    const open = 'a@[a'.repeat(250_000)
    expect(removeEmails(open)).toBe(open)
    const escaped = String.raw`"a\"`.repeat(250_000)
    expect(removeEmails(escaped)).toBe(escaped)
  })
})

describe('meetingPeople', () => {
  it('counts members, named guests and unnamed guests', () => {
    expect(
      meetingPeople(
        'Roadmap\nTime: x\nAttendees: Ada, Tunde, Jane Doe (external), + 2 external guests',
      ),
    ).toEqual({ count: 5, names: ['Ada', 'Tunde', 'Jane Doe'] })
  })

  it('counts a one-to-one meeting', () => {
    expect(meetingPeople('Check-in\nTime: x\nAttendees: Ada, Tobi')).toEqual({
      count: 2,
      names: ['Ada', 'Tobi'],
    })
  })

  it('gives no number when the guest list is incomplete', () => {
    expect(meetingPeople('Partner call\nTime: x')).toBeNull()
    expect(meetingPeople(undefined)).toBeNull()
  })
})
