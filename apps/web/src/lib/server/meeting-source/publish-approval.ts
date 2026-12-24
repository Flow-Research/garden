import { Kind, type WorkspaceId } from '@garden/brain/domain'
import { orgScope } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import { calendarMeeting, meetingApproval as approval } from '@garden/db/schema'
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import { Cause, DateTime, Effect, Exit } from 'effect'
import type { Db } from '../db'
import { notesQuery, readNotesVersion } from './notes'
import {
  attachedMeetingKeys,
  currentSubmission,
  lockNotesFile,
  retireDecisionProposals,
} from './notes-change'
import { updateMeeting } from './write-meeting'

type Store = { db: Db; brain: BrainShape; workspaceId: WorkspaceId }
const unpublished = (workspaceId: string) =>
  and(
    eq(approval.workspaceId, workspaceId),
    eq(approval.status, 'approved'),
    isNull(approval.publishedAt),
  )

/**
 * Hold the file lock across the canonical upsert: Helix has no unique source key.
 * The decision is already durable. Commit the publication marker only after every
 * scoped write succeeds, so an interrupted publish remains eligible for retry.
 */
export const publishMeetingApproval = Effect.fn('MeetingApproval.publish')(
  function* ({ db, brain, workspaceId }: Store, id: string) {
    return yield* notesQuery(() =>
      db.transaction(async (tx) => {
        const match = and(
          eq(approval.workspaceId, workspaceId),
          eq(approval.id, id),
        )
        const [request] = await tx.select().from(approval).where(match)
        if (request?.status !== 'approved') return 'stale' as const
        if (request.publishedAt) return 'published' as const
        const { fileId } = request
        // Match the Calendar guard's lock order before taking the file lock.
        await tx
          .select({ key: calendarMeeting.meetingKey })
          .from(calendarMeeting)
          .where(
            and(
              eq(calendarMeeting.workspaceId, workspaceId),
              inArray(calendarMeeting.meetingKey, request.meetingKeys),
            ),
          )
          .orderBy(calendarMeeting.meetingKey)
          .for('update')
        await lockNotesFile(tx, workspaceId, fileId)
        const [row] = await tx
          .select()
          .from(approval)
          .where(match)
          .for('update')
        if (row?.status !== 'approved' || !row.decidedBy || !row.decidedAt)
          return 'stale' as const
        if (row.publishedAt) return 'published' as const
        const [consent] = await tx
          .select({ id: approval.id })
          .from(approval)
          .where(and(match, currentSubmission(tx, workspaceId)))
        const live =
          consent && row.requestedAt
            ? await Effect.runPromise(readNotesVersion(brain, workspaceId, row))
            : null
        const attached = (
          await attachedMeetingKeys(tx, workspaceId, fileId)
        ).filter((key) => row.meetingKeys.includes(key))
        const keys: string[] = []
        const missing: string[] = []
        const meetings = []
        if (live !== null)
          for (const key of attached) {
            const meeting = await Effect.runPromise(
              brain.readNoteByCanonicalKey({
                tenantId: workspaceId,
                key,
                type: 'meeting',
              }),
            )
            if (meeting) {
              keys.push(key)
              meetings.push(meeting)
            } else missing.push(key)
          }
        // The Brain body never returns to an older version. A Meeting deleted
        // since the review, or a reattached one, needs a fresh review: the
        // Calendar save that writes it again asks for one once this decision
        // no longer lists it. Retire the rest so the Calendar retry stops.
        if (live === null || !keys.length) {
          await tx
            .update(approval)
            .set({ status: 'superseded' })
            .where(and(match, unpublished(workspaceId)))
          return 'stale' as const
        }

        const actor = { _tag: 'Human' as const, userId: row.decidedBy }
        const canonical = {
          type: 'gdrive_approved',
          value: `gdrive:${fileId}#approved`,
        }
        // An unconditional upsert encodes the body twice and can exceed the
        // Helix request limit even when the live revision fits.
        const previous = await Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: canonical.value,
            type: 'document',
            canonicalType: canonical.type,
          }),
        )
        const snapshot = await Effect.runPromise(
          brain.addItem(
            {
              kind: Kind.make('note'),
              type: 'document',
              tenantId: workspaceId,
              canonical,
              label: live.label,
              body: live.body,
              occurredAt: live.occurredAt,
              scope: orgScope(),
              origin: { actor, at: DateTime.makeUnsafe(row.decidedAt) },
            },
            {
              ifRevision: previous === null ? null : (previous.revision ?? ''),
            },
          ),
        )
        await retireDecisionProposals(
          tx,
          workspaceId,
          canonical.value,
          snapshot.revision,
        )
        for (const meeting of meetings) {
          await Effect.runPromise(
            brain.linkItems({
              tenantId: workspaceId,
              from: meeting.id,
              to: snapshot.id,
              edge: 'HAS_NOTES',
              actor,
            }),
          )
        }
        await tx
          .update(approval)
          .set({
            publishedAt: new Date(),
            // Detached keys stay until snapshot cleanup retires them.
            meetingKeys: row.meetingKeys.filter(
              (key) => !missing.includes(key),
            ),
          })
          .where(and(match, unpublished(workspaceId)))
        // A later review can cover another attachment of this same version.
        // An older retry must not replace the new approver and decision time.
        await tx
          .update(approval)
          .set({ status: 'superseded' })
          .where(
            and(
              unpublished(workspaceId),
              eq(approval.fileId, fileId),
              eq(approval.modifiedTime, row.modifiedTime),
              eq(approval.contentHash, row.contentHash),
              lt(approval.seq, row.seq),
            ),
          )
        // A sync can read the old decision before publication but the new Helix
        // revision afterwards. Its first Calendar guard must reject that mix.
        await tx
          .update(calendarMeeting)
          .set({ version: sql`${calendarMeeting.version} + 1` })
          .where(
            and(
              eq(calendarMeeting.workspaceId, workspaceId),
              inArray(calendarMeeting.meetingKey, keys),
            ),
          )
        for (const key of keys) {
          await Effect.runPromise(
            updateMeeting(
              { db: tx, brain, workspaceId },
              key,
              async () => [],
              () => Effect.succeed({ refreshVisibility: true }),
            ),
          )
        }
        return 'published' as const
      }),
    )
  },
)

/**
 * Retry durable decisions from any connected member's Calendar sync.
 * One decision that cannot publish must not block the others or fail the
 * Workflow step, so failures are returned for the caller to log.
 */
export const publishPendingMeetingApprovals = Effect.fn(
  'MeetingApproval.retry',
)(function* (store: Store) {
  const rows = yield* notesQuery(() =>
    store.db
      .select({ id: approval.id })
      .from(approval)
      .where(unpublished(store.workspaceId)),
  )
  const failures = yield* Effect.forEach(rows, ({ id }) =>
    Effect.exit(publishMeetingApproval(store, id)).pipe(
      Effect.map((exit) =>
        Exit.isFailure(exit) ? [{ id, cause: Cause.squash(exit.cause) }] : [],
      ),
    ),
  )
  return failures.flat()
})
