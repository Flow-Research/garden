import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { calendarEventLink, meetingApproval, member } from '@garden/db/schema'
import {
  and,
  eq,
  getTableColumns,
  sql,
  inArray,
  isNotNull,
  not,
  or,
} from 'drizzle-orm'
import type { Db } from '@/lib/server/db'
import {
  attendsAllMeetings,
  currentSubmission,
  lockNotesFile,
} from '@/lib/server/meeting-source/notes-change'
import type { MeetingApprovalDecision } from '@/lib/server/validation/meeting-approval'

type Approver = {
  db: Db
  workspaceId: string
  userId: string
  id: string
}

const reviewer = inArray(member.role, ['owner', 'admin']).mapWith(Boolean)

/** Inbox and direct review share the same membership and per-file authorization. */
export function reviewableMeetingApprovals({
  db,
  workspaceId,
  userId,
}: Omit<Approver, 'id'>) {
  const submitted = currentSubmission(db, workspaceId).mapWith(Boolean)
  return db
    .select({
      ...getTableColumns(meetingApproval),
      memberId: sql<string>`${member.id}`.as('reviewer_member_id'),
      reviewer: reviewer.as('reviewer'),
      submitted: submitted.as('submitted'),
    })
    .from(meetingApproval)
    .innerJoin(
      member,
      and(
        eq(member.organizationId, meetingApproval.workspaceId),
        eq(member.userId, userId),
      ),
    )
    .where(
      and(
        eq(meetingApproval.workspaceId, workspaceId),
        or(
          and(reviewer, submitted),
          and(not(submitted), attendsAllMeetings(workspaceId, userId)),
        ),
      ),
    )
    .as('reviewable')
}

/** Limits the trusted Brain read to a request in an authorized workspace. */
export async function findMeetingApproval(input: Approver) {
  const requests = reviewableMeetingApprovals(input)
  const [row] = await input.db
    .select()
    .from(requests)
    .where(eq(requests.id, input.id))
  return row
}

/**
 * The Calendar save that first links a Meeting also reviews its attachment,
 * under the file lock the claim holds. A Meeting that landed after the review
 * found the request already listing it, so the reviewer must see it first.
 */
async function landedSince(
  tx: Pick<Db, 'select'>,
  workspaceId: string,
  meetingKeys: readonly string[],
) {
  const [linked] = await tx
    .select({ key: calendarEventLink.meetingKey })
    .from(calendarEventLink)
    .where(
      and(
        eq(calendarEventLink.workspaceId, workspaceId),
        inArray(calendarEventLink.meetingKey, [...meetingKeys]),
        isNotNull(calendarEventLink.meetingItemId),
      ),
    )
    .limit(1)
  return linked !== undefined
}

/**
 * Claim and archive together so a failed publish never invites a second
 * decision. The decision covers only the Meetings the reviewer saw.
 */
export async function claimMeetingApproval(
  input: Approver & { fileId: string },
  decision: MeetingApprovalDecision,
) {
  return input.db.transaction(async (tx) => {
    await lockNotesFile(tx, input.workspaceId, input.fileId)
    const current = await findMeetingApproval({ ...input, db: tx })
    const submitting =
      decision.action === 'request' || decision.action === 'keep_private'
    const seen = [...new Set(decision.meetingKeys)]
    const unseen =
      current?.meetingKeys.filter((key) => !seen.includes(key)) ?? []
    if (
      current?.status !== 'pending' ||
      current.reviewer === submitting ||
      current.modifiedTime !== decision.modifiedTime ||
      seen.some((key) => !current.meetingKeys.includes(key)) ||
      (unseen.length > 0 && (await landedSince(tx, input.workspaceId, unseen)))
    )
      return { kind: 'conflict', status: current?.status } as const
    const status = {
      request: 'pending',
      keep_private: 'kept_private',
      approve: 'approved',
      reject: 'rejected',
    } as const
    const requests = reviewableMeetingApprovals({ ...input, db: tx })
    const [claimed] = await tx
      .update(meetingApproval)
      .set({
        status: status[decision.action],
        ...(!current.submitted &&
          (decision.action === 'request' || decision.action === 'approve') && {
            submittedByMemberId: current.memberId,
            requestedAt: new Date(),
          }),
        ...(decision.action !== 'request' && {
          decidedBy: input.userId,
          decidedAt: new Date(),
        }),
        meetingKeys: seen,
      })
      .where(
        and(
          eq(meetingApproval.id, input.id),
          eq(meetingApproval.status, 'pending'),
          inArray(
            meetingApproval.id,
            tx
              .select({ id: requests.id })
              .from(requests)
              .where(
                and(
                  eq(requests.id, input.id),
                  eq(requests.memberId, current.memberId),
                  eq(requests.reviewer, current.reviewer),
                  eq(requests.submitted, current.submitted),
                ),
              ),
          ),
        ),
      )
      .returning({ id: meetingApproval.id })
    if (claimed === undefined) {
      const after = await findMeetingApproval({ ...input, db: tx })
      return { kind: 'conflict', status: after?.status } as const
    }
    if (decision.action !== 'request')
      await archiveInboxItemsByKey({
        db: tx,
        workspaceId: input.workspaceId,
        itemKeys: [`meeting_approval:${claimed.id}`],
      })
    return { kind: 'claimed', status: status[decision.action] } as const
  })
}
