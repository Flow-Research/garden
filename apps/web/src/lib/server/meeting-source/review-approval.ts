import type { WorkspaceId } from '@garden/brain/domain'
import { Brain } from '@garden/brain/services/brain'
import { DateTime, Effect } from 'effect'
import type { Db } from '../db'
import { findMeetingApproval } from '../queries/meetings/approval'
import type { MeetingApprovalReview } from '../validation/meeting-approval'
import { notesQuery, readNotesVersion } from './notes'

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

    const meetings: MeetingApprovalReview['meetings'] = []
    for (const key of row.meetingKeys) {
      const meeting = yield* brain.readNoteByCanonicalKey({
        tenantId: workspaceId,
        key,
        type: 'meeting',
        canonicalType: 'gcal',
      })
      // A checkpoint lists reserved attachments whose Meeting write may still
      // be in flight. Only a request that is no longer pending is stale.
      if (meeting === null) {
        const current = yield* notesQuery(() => findMeetingApproval(input))
        if (current === undefined) return { kind: 'forbidden' } as const
        return current.status === 'pending'
          ? ({ kind: 'unavailable' } as const)
          : ({ kind: 'stale' } as const)
      }
      meetings.push({
        title: meeting.label,
        occurredAt: meeting.occurredAt
          ? DateTime.formatIso(meeting.occurredAt)
          : null,
      })
    }
    const current = yield* notesQuery(() => findMeetingApproval(input))
    if (current === undefined) return { kind: 'forbidden' } as const
    if (current.status !== 'pending') return { kind: 'stale' } as const

    const review: MeetingApprovalReview = {
      meetings,
      body: document.body ?? '',
      modifiedTime: row.modifiedTime,
    }
    return { kind: 'review', review } as const
  },
)
