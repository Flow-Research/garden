import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { meetingApproval, member } from '@garden/db/schema'
import { and, eq, exists, inArray } from 'drizzle-orm'
import type { Db } from '@/lib/server/db'
import type { MeetingApprovalDecision } from '@/lib/server/validation/meeting-approval'

type Approver = {
  db: Db
  workspaceId: string
  userId: string
  id: string
}

/** Authorize both the computed Inbox card and the trusted review by current role. */
export const reviewableMeetingApproval = ({
  db,
  workspaceId,
  userId,
}: Omit<Approver, 'id'>) =>
  and(
    eq(meetingApproval.workspaceId, workspaceId),
    exists(
      db
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, workspaceId),
            eq(member.userId, userId),
            inArray(member.role, ['owner', 'admin']),
          ),
        ),
    ),
  )

const reviewable = (input: Approver) =>
  and(reviewableMeetingApproval(input), eq(meetingApproval.id, input.id))

/** Limits the trusted Brain read to a request in an authorized workspace. */
export async function findMeetingApproval(input: Approver) {
  const [row] = await input.db
    .select()
    .from(meetingApproval)
    .where(reviewable(input))
  return row
}

/** Claim and archive together so a failed publish never invites a second decision. */
export async function claimMeetingApproval(
  input: Approver,
  decision: MeetingApprovalDecision,
) {
  return input.db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(meetingApproval)
      .set({
        status: decision.action === 'approve' ? 'approved' : 'rejected',
        decidedBy: input.userId,
        decidedAt: new Date(),
      })
      .where(
        and(
          reviewable(input),
          eq(meetingApproval.status, 'pending'),
          eq(meetingApproval.modifiedTime, decision.modifiedTime),
        ),
      )
      .returning({ id: meetingApproval.id })
    if (claimed === undefined) {
      const current = await findMeetingApproval({ ...input, db: tx })
      return { kind: 'conflict', status: current?.status } as const
    }
    await archiveInboxItemsByKey({
      db: tx,
      workspaceId: input.workspaceId,
      itemKeys: [`meeting_approval:${claimed.id}`],
    })
    return { kind: 'claimed' } as const
  })
}
