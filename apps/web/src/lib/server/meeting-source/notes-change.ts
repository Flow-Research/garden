import {
  meetingApproval as approval,
  meetingNotes,
  calendarMeeting,
  member,
} from '@garden/db/schema'
import {
  and,
  desc,
  eq,
  exists,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import type { Db } from '../db'
import { emitMeetingNotesChange } from '../workspace-events/meeting-notes-events'

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0]

/** The Drive timestamp orders saves. The hash identifies what can be shared. */
export type NotesVersion = Pick<
  typeof approval.$inferSelect,
  'modifiedTime' | 'contentHash'
>

export type MeetingNotesChangeSource = 'save' | 'attach' | 'reconcile'

/** A committed source change. Consumers reread content by canonical key. */
export type MeetingNotesChange = {
  workspaceId: string
  fileKey: `gdrive:${string}`
  meetingKeys: readonly string[]
  notesItemId?: string
  meetingItemIds?: Readonly<Record<string, string>>
  /** Links confirmed in Brain; only these meetings receive a ready event. */
  readyMeetingKeys?: readonly string[]
  leadUserId?: string
  /** Per-meeting leads for a shared file; falls back to leadUserId when absent. */
  leadUserIds?: Readonly<Record<string, string>>
  /** Set false when a no-op reset still needs review cleanup but no event. */
  notifyWorkspaceEvent?: boolean
} & (
  | ({
      change: 'saved'
      source?: MeetingNotesChangeSource
    } & NotesVersion)
  | {
      change: 'detached' | 'deleted'
      modifiedTime?: never
      contentHash?: never
    }
)

type Handler = (tx: Transaction, event: MeetingNotesChange) => Promise<void>

/** Serializes version decisions even before the first approval row exists. */
export async function lockNotesFile(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['garden.meeting-notes', workspaceId, fileId])}, 0))`,
  )
}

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

const reviewChange: Handler = async (tx, event) => {
  const { workspaceId, meetingKeys } = event
  // Attachment and repair notifications reuse the saved shape only so the
  // workspace event handler can emit an event. Review creation already ran
  // behind its checkpoint guard in reviewNewAttachment, or was not part of
  // reconciliation before this change.
  if (
    event.change === 'saved' &&
    event.source !== undefined &&
    event.source !== 'save'
  )
    return
  const fileId = event.fileKey.slice('gdrive:'.length)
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
    )
}

async function requestReview(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  { modifiedTime, contentHash }: NotesVersion,
  meetingKeys: readonly string[],
  attachment = false,
) {
  if (!meetingKeys.length) return false
  const file = approvalFile(workspaceId, fileId)
  const [latest] = await latestReview(tx, workspaceId, fileId)
  // Only a committed checkpoint can introduce a Drive version. The Calendar
  // writer can extend a review to a new parent without another text export.
  if (
    attachment &&
    (latest?.modifiedTime !== modifiedTime ||
      latest.contentHash !== contentHash)
  )
    return false
  if (latest && latest.modifiedTime > modifiedTime) return false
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
  if (covered) return false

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
  await tx.insert(approval).values({
    workspaceId,
    fileId,
    meetingKeys: [...meetingKeys],
    modifiedTime,
    contentHash,
  })
  return true
}

/** Register transaction-local consumers here. Handlers may write only their own ledger. */
export const meetingNotesChangeHandlers: readonly Handler[] = [
  reviewChange,
  emitMeetingNotesChange,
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
  meetingKey: string,
  ready?: { meetingItemId: string; leadUserId?: string },
) {
  const keys = await attachedMeetingKeys(tx, workspaceId, fileId)
  const created = await requestReview(
    tx,
    workspaceId,
    fileId,
    version,
    keys,
    true,
  )
  if (!created || !ready) return
  await notifyNotesChange(tx, {
    workspaceId,
    fileKey: `gdrive:${fileId}`,
    meetingKeys: [meetingKey],
    readyMeetingKeys: [meetingKey],
    meetingItemIds: { [meetingKey]: ready.meetingItemId },
    ...(ready.leadUserId === undefined
      ? {}
      : { leadUserIds: { [meetingKey]: ready.leadUserId } }),
    change: 'saved',
    source: 'attach',
    ...version,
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
