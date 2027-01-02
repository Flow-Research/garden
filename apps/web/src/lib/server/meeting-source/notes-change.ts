import { lockNotesFile } from '@garden/db/runtime'
export { lockNotesFile } from '@garden/db/runtime'
import {
  brainPublishJob,
  brainWriteProposal,
  meetingApproval as approval,
  meetingNotes,
  meetingExtraction,
  calendarMeeting,
  member,
} from '@garden/db/schema'
import {
  and,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import type { Db } from '../db'

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0]

/** The Drive timestamp orders saves. The hash identifies what can be shared. */
export type NotesVersion = Pick<
  typeof approval.$inferSelect,
  'modifiedTime' | 'contentHash'
>

/** A committed source change. Consumers reread content by canonical key. */
export type MeetingNotesChange = {
  workspaceId: string
  fileKey: `gdrive:${string}`
  meetingKeys: readonly string[]
} & (
  | ({
      change: 'saved'
      /** Brain revision written by this save. */
      revision: string
    } & NotesVersion)
  | { change: 'revised'; revision: string }
  | { change: 'detached' | 'deleted'; modifiedTime?: never }
)

type Handler = (tx: Transaction, event: MeetingNotesChange) => Promise<void>

/**
 * Locks several files in code-unit order. Two transactions that take the same
 * locks in different orders deadlock, and a SQL `ORDER BY` follows the
 * database collation, which can order mixed-case Drive IDs differently.
 */
export async function lockNotesFiles(
  tx: Transaction,
  workspaceId: string,
  fileIds: Iterable<string>,
) {
  for (const fileId of [...new Set(fileIds)].sort())
    await lockNotesFile(tx, workspaceId, fileId)
}

/** The attached parents of a file, in a stable order for comparing request audiences. */
export async function attachedMeetingKeys(
  db: Db,
  workspaceId: string,
  fileId: string,
) {
  const rows = await db
    .select({ key: meetingNotes.meetingKey })
    .from(meetingNotes)
    .where(
      and(
        eq(meetingNotes.workspaceId, workspaceId),
        eq(meetingNotes.fileId, fileId),
        eq(meetingNotes.detaching, false),
      ),
    )
    .orderBy(meetingNotes.meetingKey)
  return rows.map((row) => row.key)
}

const approvalFile = (workspaceId: string, fileId: string) =>
  and(eq(approval.workspaceId, workspaceId), eq(approval.fileId, fileId))

/**
 * Check every attachment, including reservations that have already narrowed
 * the live Document. A missing ledger row must never grant access.
 */
export const attendsAllMeetings = (
  workspaceId: string,
  userId: string | typeof member.userId,
) =>
  sql<boolean>`(select coalesce(bool_and((
    ${userId}::uuid = any(coalesce(${calendarMeeting.attendeeUserIds}, ${calendarMeeting.pendingUserIds}))
    and (${calendarMeeting.pendingUserIds} is null or ${userId}::uuid = any(${calendarMeeting.pendingUserIds}))
  ) is true), false)
  from ${meetingNotes}
  left join ${calendarMeeting} on ${calendarMeeting.workspaceId} = ${meetingNotes.workspaceId}
    and ${calendarMeeting.meetingKey} = ${meetingNotes.meetingKey}
  where ${meetingNotes.workspaceId} = ${workspaceId}
    and ${meetingNotes.fileId} = ${approval.fileId} and not ${meetingNotes.detaching})`

/** A non-attendee can review only while the submitting membership remains eligible. */
export const currentSubmission = (db: Db, workspaceId: string) =>
  exists(
    db
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, workspaceId),
          eq(member.id, approval.submittedByMemberId),
          attendsAllMeetings(workspaceId, member.userId),
        ),
      ),
  )

const publishedParents = (
  db: Db,
  workspaceId: string,
  key?: string,
  fileId?: string,
) =>
  db
    .select({ key: meetingNotes.meetingKey })
    .from(meetingNotes)
    .innerJoin(
      approval,
      and(
        eq(approval.workspaceId, meetingNotes.workspaceId),
        eq(approval.fileId, meetingNotes.fileId),
        sql`${meetingNotes.meetingKey} = any(${approval.meetingKeys})`,
      ),
    )
    .where(
      and(
        eq(approval.workspaceId, workspaceId),
        eq(approval.status, 'approved'),
        isNotNull(approval.publishedAt),
        eq(meetingNotes.detaching, false),
        key === undefined ? undefined : eq(meetingNotes.meetingKey, key),
        fileId === undefined ? undefined : eq(meetingNotes.fileId, fileId),
      ),
    )

/** Calendar may have committed a restriction before Helix reflects it. */
export async function currentDecisionAudience(
  db: Db,
  workspaceId: string,
  fileId: string,
  meetingKey: string,
  audience: readonly string[] | 'snapshot',
) {
  if (audience === 'snapshot') {
    const [parent] = await publishedParents(
      db,
      workspaceId,
      meetingKey,
      fileId,
    ).limit(1)
    return parent !== undefined
  }
  const parents = await db
    .select({
      key: meetingNotes.meetingKey,
      attendees: calendarMeeting.attendeeUserIds,
      pending: calendarMeeting.pendingUserIds,
    })
    .from(meetingNotes)
    .leftJoin(
      calendarMeeting,
      and(
        eq(calendarMeeting.workspaceId, meetingNotes.workspaceId),
        eq(calendarMeeting.meetingKey, meetingNotes.meetingKey),
      ),
    )
    .where(
      and(
        eq(meetingNotes.workspaceId, workspaceId),
        eq(meetingNotes.fileId, fileId),
        eq(meetingNotes.detaching, false),
      ),
    )
  return (
    parents.some((parent) => parent.key === meetingKey) &&
    parents.every(({ attendees, pending }) =>
      audience.every(
        (id) =>
          (attendees ?? pending)?.includes(id) &&
          (pending === null || pending.includes(id)),
      ),
    )
  )
}

/** Only a published decision on a current attachment widens a Meeting. */
export const publishedAttachment = (db: Db, workspaceId: string, key: string) =>
  exists(publishedParents(db, workspaceId, key)).mapWith(Boolean)

/**
 * A decision that may have written a snapshot: approved, or approved and then
 * superseded before publication committed. A partial publication can leave an
 * org snapshot behind, so cleanup must still find it after supersession.
 */
const decided = () =>
  or(
    eq(approval.status, 'approved'),
    and(eq(approval.status, 'superseded'), isNotNull(approval.decidedAt)),
  )

/**
 * A committed detach keeps its approval keys until Helix cleanup succeeds. An
 * attachment still marked `detaching` counts as detached, so restoring it
 * cannot revive the earlier decision.
 */
export const detachedApprovalFiles = (
  db: Db,
  workspaceId: string,
  key: string,
) =>
  sql<string[]>`array(${db
    .selectDistinct({ fileId: approval.fileId })
    .from(approval)
    .where(
      and(
        eq(approval.workspaceId, workspaceId),
        decided(),
        sql`${key} = any(${approval.meetingKeys})`,
        notExists(
          db
            .select({ key: meetingNotes.meetingKey })
            .from(meetingNotes)
            .where(
              and(
                eq(meetingNotes.workspaceId, workspaceId),
                eq(meetingNotes.meetingKey, key),
                eq(meetingNotes.fileId, approval.fileId),
                eq(meetingNotes.detaching, false),
              ),
            ),
        ),
      ),
    )})`

/** A later reattachment must not inherit an earlier decision. */
export async function retireApprovalKey(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  key: string,
) {
  await tx
    .update(approval)
    .set({
      meetingKeys: sql`array_remove(${approval.meetingKeys}, ${key})`,
      status: sql`case when ${approval.publishedAt} is null and cardinality(${approval.meetingKeys})=1
      then 'superseded' else ${approval.status} end`,
    })
    .where(
      and(
        approvalFile(workspaceId, fileId),
        decided(),
        sql`${key} = any(${approval.meetingKeys})`,
      ),
    )
}

const latestReview = (tx: Transaction, workspaceId: string, fileId: string) =>
  tx
    .select()
    .from(approval)
    .where(approvalFile(workspaceId, fileId))
    .orderBy(desc(approval.modifiedTime), desc(approval.seq))
    .limit(1)

const supersededProposals = (
  workspaceId: string,
  fileKey: string,
  revision: string | undefined,
) =>
  and(
    eq(brainWriteProposal.workspaceId, workspaceId),
    eq(brainWriteProposal.sourceDocumentKey, fileKey),
    or(
      eq(brainWriteProposal.status, 'pending'),
      and(
        eq(brainWriteProposal.status, 'approved'),
        inArray(brainWriteProposal.publishStatus, ['pending', 'failed']),
      ),
    ),
    revision !== undefined
      ? or(
          isNull(brainWriteProposal.sourceDocumentRevision),
          ne(brainWriteProposal.sourceDocumentRevision, revision),
        )
      : undefined,
  )

/** Lists the source revisions that a checkpoint would retire, in stable order. */
export const conflictingProposalRevisions = (
  db: Db,
  workspaceId: string,
  fileKey: string,
  revision: string,
) =>
  db
    .selectDistinct({ revision: brainWriteProposal.sourceDocumentRevision })
    .from(brainWriteProposal)
    .where(supersededProposals(workspaceId, fileKey, revision))
    .orderBy(brainWriteProposal.sourceDocumentRevision)

/** Retires reviews and unfinished publications under the source file lock. */
export async function retireDecisionProposals(
  tx: Transaction,
  workspaceId: string,
  fileKey: string,
  revision: string | undefined,
  meetingId?: string,
) {
  const retired = await tx
    .update(brainWriteProposal)
    .set({
      status: 'superseded',
      publishStatus: sql`case when ${brainWriteProposal.status} = 'approved'
        then 'failed' else ${brainWriteProposal.publishStatus} end`,
    })
    .where(
      and(
        supersededProposals(workspaceId, fileKey, revision),
        meetingId
          ? eq(brainWriteProposal.sourceMeetingItemId, meetingId)
          : undefined,
      ),
    )
    .returning({ id: brainWriteProposal.id })
  if (retired.length > 0)
    await tx
      .update(brainPublishJob)
      .set({
        // An attempted job can still need read-only confirmation from Brain.
        status: sql`case when ${brainPublishJob.attempts} > 0 then 'pending' else 'failed' end`,
        nextAttemptAt: sql`now()`,
        lastError: 'Decision or source unavailable',
        leaseToken: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(brainPublishJob.workspaceId, workspaceId),
          inArray(
            brainPublishJob.proposalId,
            retired.map((row) => row.id),
          ),
          eq(brainPublishJob.status, 'pending'),
        ),
      )
}

const reviewChange: Handler = async (tx, event) => {
  const { workspaceId, meetingKeys } = event
  const fileId = event.fileKey.slice('gdrive:'.length)
  // The initial detach already retired this parent under the file lock.
  // Other parents can have new approvals for the reconciled revision.
  if (event.change === 'detached') return
  await retireDecisionProposals(
    tx,
    workspaceId,
    event.fileKey,
    'revision' in event ? event.revision : undefined,
  )
  // Retiring pending cards reschedules saved findings for the same text:
  // an audience-only revision, a new Drive version with identical text, or
  // an edit back to earlier text. A new hash gets its own row below.
  const contentHash =
    event.change === 'saved'
      ? event.contentHash
      : event.change === 'revised'
        ? (await latestReview(tx, workspaceId, fileId))[0]?.contentHash
        : undefined
  if (contentHash)
    await tx
      .update(meetingExtraction)
      .set({
        state: sql`case when ${meetingExtraction.state} = 'queued' then 'queued' else 'resubmit' end`,
        failureReason: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(meetingExtraction.workspaceId, workspaceId),
          eq(meetingExtraction.fileId, fileId),
          eq(meetingExtraction.contentHash, contentHash),
          inArray(meetingExtraction.state, ['queued', 'resubmit', 'submitted']),
        ),
      )
  // An access rewrite changes the Brain revision without introducing a
  // Drive version for the meeting-sharing review.
  if (event.change === 'revised') return
  if (event.change !== 'saved') {
    // `leavePendingReview` already moved the request off a detached Meeting.
    // A later import can recreate the Document with other text at the same
    // Drive time, because Drive lets an editor set `modifiedTime`. So no
    // unpublished decision outlives the Document it reviewed.
    if (event.change === 'deleted')
      await tx
        .update(approval)
        .set({ status: 'superseded' })
        .where(
          and(
            approvalFile(workspaceId, fileId),
            or(
              eq(approval.status, 'pending'),
              and(
                eq(approval.status, 'approved'),
                isNull(approval.publishedAt),
              ),
            ),
          ),
        )
    return
  }
  await requestReview(tx, workspaceId, fileId, event, meetingKeys)
}

/**
 * Notes for a meeting that started within this window ask for workspace
 * sharing and for decision extraction. Older meetings stay with the people
 * invited, so first connecting a calendar does not flood the Inbox.
 */
export const RECENT_MEETING_HOURS = 72

/** True when an attached Meeting committed this Drive version of the file. */
async function hasCheckpoint(
  tx: Pick<Db, 'select'>,
  workspaceId: string,
  fileId: string,
  modifiedTime: string,
) {
  const [row] = await tx
    .select({ meetingKey: meetingNotes.meetingKey })
    .from(meetingNotes)
    .where(
      and(
        eq(meetingNotes.workspaceId, workspaceId),
        eq(meetingNotes.fileId, fileId),
        eq(meetingNotes.detaching, false),
        sql`${meetingNotes.modifiedTime}::timestamptz = ${modifiedTime}::timestamptz`,
      ),
    )
    .limit(1)
  return row !== undefined
}

/** True when an attached meeting of this file started in the recent window. */
async function startedRecently(
  tx: Pick<Db, 'select'>,
  workspaceId: string,
  fileId: string,
) {
  const now = new Date()
  const cutoff = new Date(now.getTime() - RECENT_MEETING_HOURS * 60 * 60 * 1000)
  const [recent] = await tx
    .select({ meetingKey: meetingNotes.meetingKey })
    .from(meetingNotes)
    .where(
      and(
        eq(meetingNotes.workspaceId, workspaceId),
        eq(meetingNotes.fileId, fileId),
        eq(meetingNotes.detaching, false),
        gte(meetingNotes.occurredAt, cutoff),
        lte(meetingNotes.occurredAt, now),
      ),
    )
    .limit(1)
  return recent !== undefined
}

/**
 * Takes a departing Meeting off the pending request in the transaction that
 * marks its attachment `detaching`, under the file lock. Otherwise a request
 * still listing the Meeting could be approved before cleanup and then cover it
 * again if Calendar restores the attachment. The Meetings still attached keep
 * the same live version, and no later Drive save would ask for them, so they
 * get their own request.
 */
export async function leavePendingReview(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  key: string,
) {
  const [pending] = await tx
    .update(approval)
    .set({ status: 'superseded' })
    .where(
      and(
        approvalFile(workspaceId, fileId),
        eq(approval.status, 'pending'),
        sql`${key} = any(${approval.meetingKeys})`,
      ),
    )
    .returning({
      modifiedTime: approval.modifiedTime,
      contentHash: approval.contentHash,
    })
  if (pending)
    await requestReview(
      tx,
      workspaceId,
      fileId,
      pending,
      await attachedMeetingKeys(tx, workspaceId, fileId),
      { replacesPending: true },
    )
}

async function requestReview(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  { modifiedTime, contentHash }: NotesVersion,
  meetingKeys: readonly string[],
  { attachment = false, replacesPending = false } = {},
) {
  if (!meetingKeys.length) return
  const file = approvalFile(workspaceId, fileId)
  const [latest] = await latestReview(tx, workspaceId, fileId)
  // Only a committed checkpoint can introduce a Drive version. The Calendar
  // writer can extend a review to a new parent without another text export.
  // Notes first saved for an older Meeting have no review row, so their Drive
  // checkpoint on an attached Meeting proves the version instead.
  if (
    attachment &&
    (latest
      ? latest.modifiedTime !== modifiedTime ||
        latest.contentHash !== contentHash
      : !(await hasCheckpoint(tx, workspaceId, fileId, modifiedTime)))
  )
    return
  if (latest && latest.modifiedTime > modifiedTime) return
  // A request or decision on this version covers only the Meetings it listed.
  // It need not be the latest row: a detach supersedes the request that added
  // a Meeting, which leaves an earlier decision for the rest in effect.
  const [covered] = await tx
    .select({ id: approval.id })
    .from(approval)
    .where(
      and(
        file,
        eq(approval.modifiedTime, modifiedTime),
        eq(approval.contentHash, contentHash),
        ne(approval.status, 'superseded'),
        sql`${approval.meetingKeys} @> array[${sql.join(
          meetingKeys.map((key) => sql`${key}`),
          sql`, `,
        )}]::text[]`,
      ),
    )
    .limit(1)
  if (covered) return

  // A request that replaces a waiting one keeps its place in the Inbox,
  // whatever the Meeting's age.
  const [waiting] = replacesPending
    ? [true]
    : await tx
        .select({ id: approval.id })
        .from(approval)
        .where(and(file, eq(approval.status, 'pending')))
        .limit(1)
  await tx
    .update(approval)
    .set({ status: 'superseded' })
    .where(
      and(
        file,
        or(
          eq(approval.status, 'pending'),
          and(
            eq(approval.status, 'approved'),
            isNull(approval.publishedAt),
            or(
              ne(approval.modifiedTime, modifiedTime),
              ne(approval.contentHash, contentHash),
            ),
          ),
        ),
      ),
    )
  if (
    !waiting &&
    !(await startedRecently(tx, workspaceId, fileId)) &&
    !(await hasPublishedParent(tx, workspaceId, fileId))
  )
    return
  await tx.insert(approval).values({
    workspaceId,
    fileId,
    meetingKeys: [...meetingKeys],
    modifiedTime,
    contentHash,
  })
}

const recordExtraction = async (tx: Transaction, event: MeetingNotesChange) => {
  const fileId = event.fileKey.slice('gdrive:'.length)
  // Findings quote the notes, so they go when the Document goes.
  if (event.change === 'deleted') {
    await tx
      .update(meetingExtraction)
      .set({ findings: null, updatedAt: new Date() })
      .where(
        and(
          eq(meetingExtraction.workspaceId, event.workspaceId),
          eq(meetingExtraction.fileId, fileId),
        ),
      )
    return
  }
  if (event.change !== 'saved') return
  const [earlier] = await tx
    .select({ id: meetingExtraction.id })
    .from(meetingExtraction)
    .where(
      and(
        eq(meetingExtraction.workspaceId, event.workspaceId),
        eq(meetingExtraction.fileId, fileId),
      ),
    )
    .limit(1)
  if (!earlier) {
    if (!(await startedRecently(tx, event.workspaceId, fileId))) return
  }
  await tx
    .insert(meetingExtraction)
    .values({
      workspaceId: event.workspaceId,
      fileId,
      contentHash: event.contentHash,
    })
    .onConflictDoNothing()
}

/** Register transaction-local consumers here. Handlers may write only their own ledger. */
export const meetingNotesChangeHandlers: readonly Handler[] = [
  reviewChange,
  recordExtraction,
]

/** Deliver before committing the source checkpoint, while holding the file lock. */
export async function notifyNotesChange(
  tx: Transaction,
  event: MeetingNotesChange,
) {
  for (const handler of meetingNotesChangeHandlers) await handler(tx, event)
}

/** Omit placeholders, including those that never reached a Drive checkpoint. */
export async function notifyRemovedAttachment(
  tx: Transaction,
  workspaceId: string,
  key: string,
  row: Pick<typeof meetingNotes.$inferSelect, 'modifiedTime' | 'fileId'>,
) {
  const { fileId } = row
  if (
    !row.modifiedTime &&
    !(await latestReview(tx, workspaceId, fileId)).length
  )
    return
  const remaining = await attachedMeetingKeys(tx, workspaceId, fileId)
  await notifyNotesChange(tx, {
    workspaceId,
    fileKey: `gdrive:${fileId}`,
    meetingKeys: [key],
    change: remaining.length ? 'detached' : 'deleted',
  })
}

/** An existing live version can acquire a new parent without another Drive edit. */
export async function reviewNewAttachment(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  version: NotesVersion,
) {
  const keys = await attachedMeetingKeys(tx, workspaceId, fileId)
  await requestReview(tx, workspaceId, fileId, version, keys, {
    attachment: true,
  })
}

/** Restrict cleanup to snapshots that have lost every approved parent. */
export async function hasPublishedParent(
  db: Db,
  workspaceId: string,
  fileId: string,
) {
  const [parent] = await publishedParents(
    db,
    workspaceId,
    undefined,
    fileId,
  ).limit(1)
  return parent !== undefined
}
