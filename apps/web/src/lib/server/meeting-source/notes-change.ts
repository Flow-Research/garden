import { meetingApproval as approval, meetingNotes } from '@garden/db/schema'
import { and, eq, exists, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { Db } from '../db'

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0]

/** A committed source change. Consumers reread content by canonical key. */
export type MeetingNotesChange = {
  workspaceId: string
  fileKey: `gdrive:${string}`
  meetingKeys: readonly string[]
} & (
  | { change: 'saved'; modifiedTime: string }
  | { change: 'detached' | 'deleted'; modifiedTime?: never }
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

const reviewChange: Handler = async (tx, event) => {
  const { workspaceId, meetingKeys } = event
  const fileId = event.fileKey.slice('gdrive:'.length)
  const file = approvalFile(workspaceId, fileId)
  if (event.change !== 'saved') {
    await tx
      .update(approval)
      .set({ status: 'superseded' })
      .where(and(file, eq(approval.status, 'pending')))
    // A later reattachment must not inherit a decision on a removed attachment.
    if (
      event.change === 'detached' ||
      !(await attachedMeetingKeys(tx, workspaceId, fileId)).length
    ) {
      for (const key of meetingKeys)
        await tx
          .update(approval)
          .set({
            meetingKeys: sql`array_remove(${approval.meetingKeys}, ${key})`,
          })
          .where(
            and(
              file,
              eq(approval.status, 'approved'),
              sql`${key} = any(${approval.meetingKeys})`,
            ),
          )
    }
    return
  }
  const { modifiedTime } = event
  if (meetingKeys.length === 0) return
  const [latest] = await tx
    .select()
    .from(approval)
    .where(file)
    .orderBy(
      sql`${approval.modifiedTime} desc`,
      sql`${approval.createdAt} desc`,
    )
    .limit(1)
  if (
    latest &&
    (latest.modifiedTime > modifiedTime ||
      (latest.modifiedTime === modifiedTime &&
        (latest.status === 'rejected' ||
          (latest.status !== 'superseded' &&
            meetingKeys.every((key) => latest.meetingKeys.includes(key))))))
  )
    return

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
            sql`${approval.modifiedTime} <> ${modifiedTime}`,
          ),
        ),
      ),
    )
  await tx.insert(approval).values({
    workspaceId,
    fileId,
    meetingKeys: [...meetingKeys],
    modifiedTime,
  })
}

/** Register transaction-local consumers here. Handlers may write only their own ledger. */
export const meetingNotesChangeHandlers: readonly Handler[] = [reviewChange]

/** Deliver before committing the source checkpoint, while holding the file lock. */
export async function notifyNotesChange(
  tx: Transaction,
  event: MeetingNotesChange,
) {
  for (const handler of meetingNotesChangeHandlers) await handler(tx, event)
}

/** New attachments of an existing file can require review without a Drive edit. */
export async function reviewNewAttachment(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  key: string,
) {
  const [current] = await tx
    .select()
    .from(approval)
    .where(approvalFile(workspaceId, fileId))
    .orderBy(
      sql`${approval.modifiedTime} desc`,
      sql`${approval.createdAt} desc`,
    )
    .limit(1)
  if (
    !current ||
    current.status === 'rejected' ||
    (current.meetingKeys.includes(key) && current.status !== 'superseded')
  )
    return
  const [saved] = await tx
    .select({ fileId: meetingNotes.fileId })
    .from(meetingNotes)
    .where(
      and(
        eq(meetingNotes.workspaceId, workspaceId),
        eq(meetingNotes.fileId, fileId),
        eq(meetingNotes.detaching, false),
        sql`${meetingNotes.modifiedTime}::timestamptz = ${current.modifiedTime}::timestamptz`,
      ),
    )
    .limit(1)
  if (saved)
    await reviewChange(tx, {
      workspaceId,
      fileKey: `gdrive:${fileId}`,
      change: 'saved',
      meetingKeys: await attachedMeetingKeys(tx, workspaceId, fileId),
      modifiedTime: current.modifiedTime,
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
