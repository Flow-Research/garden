import type { WorkspaceId } from '@garden/brain/domain'
import { Brain } from '@garden/brain/services/brain'
import { DateTime, Effect } from 'effect'
import type { Db } from '../db'
import { findMeetingApproval } from '../queries/meetings/approval'
import type { MeetingApprovalReview } from '../validation/meeting-approval'
import { meetingAudience, notesQuery, readNotesVersion } from './notes'

/** Read the reviewed version with trusted Brain access, then recheck permission before disclosure. */
export const readMeetingApproval = Effect.fn('MeetingApproval.review')(
  function* (input: {
    db: Db
    workspaceId: WorkspaceId
    userId: string
    id: string
    row: NonNullable<Awaited<ReturnType<typeof findMeetingApproval>>>
  }) {
    const { workspaceId, row } = input
    const brain = yield* Brain
    const document = yield* readNotesVersion(brain, workspaceId, row)
    if (document === null) return { kind: 'stale' } as const

    const organizing = row.status === 'awaiting_organizer'
    if (
      organizing &&
      (document.scope?.kind !== 'members' ||
        !document.scope.userIds.includes(input.userId))
    )
      return { kind: 'forbidden' } as const

    const meetings: MeetingApprovalReview['meetings'] = []
    for (const key of row.meetingKeys) {
      const meeting = yield* brain.readNoteByCanonicalKey({
        tenantId: workspaceId,
        key,
        type: 'meeting',
        canonicalType: 'gcal',
      })
      // A checkpoint lists reserved attachments whose Meeting write may never
      // land. The reviewer decides on the Meetings that exist; Calendar asks
      // again for each other one once it writes that Meeting.
      if (meeting !== null) {
        if (organizing && !meetingAudience(meeting).includes(input.userId))
          return { kind: 'forbidden' } as const
        meetings.push({
          key,
          title: meeting.label,
          occurredAt: meeting.occurredAt
            ? DateTime.formatIso(meeting.occurredAt)
            : null,
        })
      }
    }
    const current = yield* notesQuery(() => findMeetingApproval(input))
    if (current === undefined) return { kind: 'forbidden' } as const
    if (
      current.status !== row.status ||
      current.meetingKeys.length !== row.meetingKeys.length
    )
      return { kind: 'stale', status: current.status } as const
    if (!meetings.length) return { kind: 'unavailable' } as const

    const review: MeetingApprovalReview = {
      stage: organizing ? 'organizer' : 'admin',
      organizerCount: row.organizerMemberIds.length,
      meetings,
      syncing: row.meetingKeys.length - meetings.length,
      label: document.label,
      body: document.body ?? '',
      modifiedTime: row.modifiedTime,
    }
    return { kind: 'review', review } as const
  },
)
