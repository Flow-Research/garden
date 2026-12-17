import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { calendarEventLink, meetingApproval, member } from '@garden/db/schema'
import { and, eq, exists, inArray, isNotNull, or, sql } from 'drizzle-orm'
import type { Db } from '@/lib/server/db'
import {
  currentOrganizers,
  lockNotesFile,
} from '@/lib/server/meeting-source/notes-change'
import type { MeetingApprovalDecision } from '@/lib/server/validation/meeting-approval'

type Approver = {
  db: Db
  workspaceId: string
  userId: string
  id: string
}

/** Only a requested version can be disclosed to a reviewer outside the meeting. */
export const reviewableMeetingApproval = ({
  db,
  workspaceId,
  userId,
}: Omit<Approver, 'id'>) =>
  and(
    eq(meetingApproval.workspaceId, workspaceId),
    currentOrganizers(db, workspaceId),
    exists(
      db
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, workspaceId),
            eq(member.userId, userId),
            or(
              and(
                eq(meetingApproval.status, 'awaiting_organizer'),
                sql`${member.id} = any(${meetingApproval.organizerMemberIds})`,
                sql`${member.id} <> all(${meetingApproval.consentedMemberIds})`,
              ),
              and(
                isNotNull(meetingApproval.requestedAt),
                inArray(member.role, ['owner', 'admin']),
              ),
            ),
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
    const organizing =
      decision.action === 'request' || decision.action === 'keep_private'
    const stage = organizing ? 'awaiting_organizer' : 'pending'
    const seen = [...new Set(decision.meetingKeys)]
    const unseen =
      current?.meetingKeys.filter((key) => !seen.includes(key)) ?? []
    if (
      current?.status !== stage ||
      current.modifiedTime !== decision.modifiedTime ||
      seen.some((key) => !current.meetingKeys.includes(key)) ||
      (unseen.length > 0 && (await landedSince(tx, input.workspaceId, unseen)))
    )
      return { kind: 'conflict', status: current?.status } as const
    const consentedMemberIds = [...current.consentedMemberIds]
    let status: Exclude<
      typeof meetingApproval.$inferSelect.status,
      'superseded'
    >
    if (decision.action === 'request') {
      const [organizer] = await tx
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, input.workspaceId),
            eq(member.userId, input.userId),
            inArray(member.id, current.organizerMemberIds),
          ),
        )
        .for('key share')
      if (!organizer) return { kind: 'conflict', status: undefined } as const
      consentedMemberIds.push(organizer.id)
      status = current.organizerMemberIds.every((id) =>
        consentedMemberIds.includes(id),
      )
        ? 'pending'
        : 'awaiting_organizer'
    } else if (decision.action === 'keep_private') {
      status = 'kept_private'
    } else {
      status = decision.action === 'approve' ? 'approved' : 'rejected'
    }
    const [claimed] = await tx
      .update(meetingApproval)
      .set({
        status,
        consentedMemberIds,
        requestedAt: status === 'pending' ? new Date() : current.requestedAt,
        ...(decision.action !== 'request' && {
          decidedBy: input.userId,
          decidedAt: new Date(),
        }),
        meetingKeys: seen,
      })
      .where(and(reviewable(input), eq(meetingApproval.status, stage)))
      .returning({ id: meetingApproval.id })
    if (claimed === undefined) {
      const after = await findMeetingApproval({ ...input, db: tx })
      return { kind: 'conflict', status: after?.status } as const
    }
    if (status !== 'awaiting_organizer')
      await archiveInboxItemsByKey({
        db: tx,
        workspaceId: input.workspaceId,
        itemKeys: [
          `${organizing ? 'meeting_consent' : 'meeting_approval'}:${claimed.id}`,
        ],
      })
    return { kind: 'claimed', status } as const
  })
}
