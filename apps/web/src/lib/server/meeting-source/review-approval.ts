import type { WorkspaceId } from '@garden/brain/domain'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { DateTime, Effect } from 'effect'
import type { Db } from '../db'
import { findMeetingApproval } from '../queries/meetings/approval'
import type {
  MeetingApprovalReview,
  MeetingApprovalSummary,
} from '../validation/meeting-approval'
import { previewGeminiNotes } from './gemini-notes'
import { meetingAudience, notesQuery, readNotesVersion } from './notes'
import { meetingPeople } from './plan'

type ReviewRow = Pick<
  NonNullable<Awaited<ReturnType<typeof findMeetingApproval>>>,
  'meetingKeys' | 'submitted'
>
type ReviewMeeting = MeetingApprovalReview['meetings'][number]

/**
 * Reads the request's Meetings with trusted Brain access. An attendee who has
 * not submitted must be invited to every Meeting, the same rule Inbox uses to
 * list the request, so a Meeting they were removed from stays hidden.
 */
const readRequestMeetings = Effect.fn('MeetingApproval.meetings')(function* (
  brain: BrainShape,
  workspaceId: WorkspaceId,
  userId: string,
  row: ReviewRow,
) {
  const meetings: ReviewMeeting[] = []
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
    if (meeting === null) continue
    if (!row.submitted && !meetingAudience(meeting).includes(userId))
      return null
    meetings.push({
      key,
      title: meeting.label,
      occurredAt: meeting.occurredAt
        ? DateTime.formatIso(meeting.occurredAt)
        : null,
      people: meetingPeople(meeting.body),
    })
  }
  return meetings
})

const latestFirst = (meetings: readonly ReviewMeeting[]) =>
  [...meetings].sort((a, b) =>
    (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''),
  )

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

    if (
      !row.submitted &&
      (document.scope?.kind !== 'members' ||
        !document.scope.userIds.includes(input.userId))
    )
      return { kind: 'forbidden' } as const

    const meetings = yield* readRequestMeetings(
      brain,
      workspaceId,
      input.userId,
      row,
    )
    if (meetings === null) return { kind: 'forbidden' } as const
    const current = yield* notesQuery(() => findMeetingApproval(input))
    if (current === undefined) return { kind: 'forbidden' } as const
    if (
      current.status !== row.status ||
      current.reviewer !== row.reviewer ||
      current.submitted !== row.submitted ||
      current.meetingKeys.length !== row.meetingKeys.length
    )
      return { kind: 'stale', status: current.status } as const
    if (!meetings.length) return { kind: 'unavailable' } as const

    const body = document.body ?? ''
    const review: MeetingApprovalReview = {
      stage: row.reviewer ? 'admin' : 'attendee',
      meetings: latestFirst(meetings),
      syncing: row.meetingKeys.length - meetings.length,
      label: document.label,
      body,
      preview: previewGeminiNotes(
        body,
        meetings.map((meeting) => meeting.title),
      ),
      modifiedTime: row.modifiedTime,
    }
    return { kind: 'review', review } as const
  },
)

/**
 * Names each pending request for the Inbox list without storing titles in
 * Postgres. Each request gets the same Meeting check as its review. A request
 * whose Meetings cannot be read, or that this user may not see, is left out,
 * and its row keeps the generic title and the date from Postgres.
 */
export const readMeetingApprovalSummaries = Effect.fn(
  'MeetingApproval.summaries',
)(function* (input: {
  workspaceId: WorkspaceId
  userId: string
  rows: readonly (ReviewRow & { id: string })[]
}) {
  const brain = yield* Brain
  const summaries = yield* Effect.forEach(
    input.rows,
    (row) =>
      readRequestMeetings(brain, input.workspaceId, input.userId, row).pipe(
        Effect.map((meetings): MeetingApprovalSummary | null => {
          const [latest] = latestFirst(meetings ?? [])
          if (!latest) return null
          return {
            id: row.id,
            title: latest.title,
            occurredAt: latest.occurredAt,
            people: latest.people?.count ?? null,
            moreMeetings: (meetings?.length ?? 1) - 1,
          }
        }),
        Effect.catch(() => Effect.succeed(null)),
      ),
    // A Worker keeps at most six outgoing connections open at once:
    // https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections
    { concurrency: 6 },
  )
  return summaries.filter((summary) => summary !== null)
})
