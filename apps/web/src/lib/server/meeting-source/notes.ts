import { createHash } from 'node:crypto'
import { Kind, type BrainItem, type WorkspaceId } from '@garden/brain/domain'
import { membersScope, scopeKey } from '@garden/brain/domain/scope'
import {
  HelixError,
  MeetingNotesTooLarge,
  WriteConflict,
} from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { calendarMeeting, meetingNotes, member } from '@garden/db/schema'
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { DateTime, Effect, Schedule, Schema } from 'effect'
import type { Db } from '../db'
import {
  attachedMeetingKeys,
  hasPublishedParent,
  lockNotesFile,
  notifyNotesChange,
  type NotesVersion,
  retireApprovalKey,
} from './notes-change'
import { removeEmails } from './plan'

/** A persistence failure without provider content in its message. */
export class MeetingNotesDatabaseError extends Schema.TaggedError<MeetingNotesDatabaseError>()(
  'MeetingNotesDatabaseError',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** Reports a ledger operation failure without exposing provider content. */
export const notesQuery = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: async () => run(),
    catch: (cause) =>
      new MeetingNotesDatabaseError({
        message: 'Meeting notes persistence failed.',
        cause,
      }),
  })

export type NotesRow = typeof meetingNotes.$inferSelect
type Store = { db: Db; brain: BrainShape; workspaceId: WorkspaceId }

/** Reads the Brain Document that holds one Drive file's Gemini notes. */
export const readNotesDocument = (
  brain: BrainShape,
  workspaceId: WorkspaceId,
  fileId: string,
) =>
  brain.readNoteByCanonicalKey({
    tenantId: workspaceId,
    key: `gdrive:${fileId}`,
    type: 'document',
    canonicalType: 'gdrive',
  })

// The quoted label is self-delimiting. Feed the body separately so large
// notes need no second, JSON-escaped copy. Scope and links can change freely.
const contentHash = (document: Pick<BrainItem, 'label' | 'body'>) =>
  createHash('sha256')
    .update(JSON.stringify(document.label))
    .update(document.body ?? '')
    .digest('hex')

/** The live Document only while it still holds the reviewed Drive version. */
export const readNotesVersion = (
  brain: BrainShape,
  workspaceId: WorkspaceId,
  row: { fileId: string } & NotesVersion,
) =>
  readNotesDocument(brain, workspaceId, row.fileId).pipe(
    Effect.map((document) =>
      document?.occurredAt &&
      DateTime.formatIso(document.occurredAt) === row.modifiedTime &&
      contentHash(document) === row.contentHash
        ? { ...document, occurredAt: document.occurredAt }
        : null,
    ),
  )

type NotesText = {
  row: NotesRow
  memberId: string
  name: string
  text: string
  modifiedTime: string
}
type Reconcile = {
  restricts: boolean
  /** A Meeting still linked to the Document after its row was deleted. */
  unlinkedMeeting?: string | undefined
  text?: NotesText | undefined
  /** Keeps only members who can already read the Document. */
  narrowOnly?: boolean | undefined
}

/** Labels a Document that no export has filled yet. */
const MEETING_NOTES_PLACEHOLDER_LABEL = 'Meeting notes'

const isPlaceholder = (document: BrainItem) =>
  document.label === MEETING_NOTES_PLACEHOLDER_LABEL && document.body === ''

/** Selects the persisted attachments of a Meeting, including deletion repair work. */
export const notesMeetingFilter = (workspaceId: string, key: string) =>
  and(
    eq(meetingNotes.workspaceId, workspaceId),
    eq(meetingNotes.meetingKey, key),
  )

const fileFilter = (workspaceId: string, fileId: string) =>
  and(
    eq(meetingNotes.workspaceId, workspaceId),
    eq(meetingNotes.fileId, fileId),
  )

const documentAudience = (item: BrainItem | null): readonly string[] =>
  item?.scope?.kind === 'members' ? item.scope.userIds : []

/**
 * A Meeting's attendees. A Meeting saved before `attendeeUserIds` existed has
 * its attendance only in `members` scope, and every such Meeting was private.
 * Reading that scope keeps a sync that runs before
 * `scripts/backfill-meeting-attendees.mjs --apply`, such as one started by a
 * Calendar connection, from treating the Meeting as unattended. Remove the
 * scope read once every retained database has been backfilled.
 */
export const meetingAudience = (
  item: Pick<BrainItem, 'attendeeUserIds' | 'scope'> | null,
): readonly string[] =>
  item?.attendeeUserIds ??
  (item?.scope?.kind === 'members' ? item.scope.userIds : [])

/**
 * Reads a file's rows with each Meeting's pending audience in one snapshot. A
 * narrowing save commits that audience before it touches Brain, so a
 * reconciliation that reads it cannot restore a member being removed.
 */
const ledgerQuery = (db: Db, workspaceId: string, fileId: string) =>
  db
    .select({ row: meetingNotes, pending: calendarMeeting.pendingUserIds })
    .from(meetingNotes)
    .leftJoin(
      calendarMeeting,
      and(
        eq(calendarMeeting.workspaceId, meetingNotes.workspaceId),
        eq(calendarMeeting.meetingKey, meetingNotes.meetingKey),
      ),
    )
    .where(fileFilter(workspaceId, fileId))
    .orderBy(meetingNotes.meetingKey)

const readLedger = (db: Db, workspaceId: string, fileId: string) =>
  notesQuery(() => ledgerQuery(db, workspaceId, fileId))

const conflict = () =>
  new WriteConflict({ message: 'Meeting notes changed during reconciliation.' })

const repairPendingKey = (meetingKey: string, fileId: string) =>
  `repair-pending:${meetingKey}:${fileId}`

const deletePendingKey = (fileId: string) => `delete-pending:${fileId}`

/** A non-placeholder Brain deletion is recorded until its event commits. */
async function markDeletePending(db: Db, workspaceId: string, fileId: string) {
  await db.execute(sql`
    insert into public.workspace_event_occurrence (workspace_id, key, value)
    values (${workspaceId}, ${deletePendingKey(fileId)}, 1)
    on conflict (workspace_id, key) do nothing
  `)
}

/** A link repair that hit a conflict stays queued until a later attempt confirms it. */
async function readPendingRepairs(
  db: Db,
  workspaceId: string,
  fileId: string,
): Promise<Set<string>> {
  const prefix = 'repair-pending:'
  const suffix = `:${fileId}`
  const result = await db.execute<{ key: string }>(sql`
    select key
    from public.workspace_event_occurrence
    where workspace_id = ${workspaceId}
      and key like ${`repair-pending:%:${fileId}`}
  `)
  return new Set(
    result.rows
      .map((row) => row.key)
      .filter((key) => key.startsWith(prefix) && key.endsWith(suffix))
      .map((key) => key.slice(prefix.length, -suffix.length)),
  )
}

async function markRepairPending(
  db: Db,
  workspaceId: string,
  fileId: string,
  meetingKey: string,
) {
  await db.execute(sql`
    insert into public.workspace_event_occurrence (workspace_id, key, value)
    values (${workspaceId}, ${repairPendingKey(meetingKey, fileId)}, 1)
    on conflict (workspace_id, key) do nothing
  `)
}

/** Reuses the Meeting conflict policy for independently retried notes writes. */
const retryNotesConflicts = <A, E extends { readonly _tag: string }>(
  effect: Effect.Effect<A, E>,
) =>
  Effect.retry(effect, {
    while: (error) => error._tag === 'WriteConflict',
    times: 6,
    schedule: Schedule.jittered(Schedule.exponential('100 millis')),
  })

/**
 * Makes one file match every attached Meeting. Document revision is read
 * before the ledger and Meetings so a concurrent restriction fences this save.
 * A Meeting's pending audience limits it while a narrowing save is in flight,
 * and stands in for a Meeting that save has not published yet. A detaching row no longer limits the audience or keeps its link. Only the
 * Calendar writer that committed the detach deletes the row.
 */
const reconcileFile = Effect.fn('MeetingNotes.reconcileFile')(function* (
  { db, brain, workspaceId }: Store,
  fileId: string,
  { restricts, unlinkedMeeting, text, narrowOnly = false }: Reconcile,
) {
  const key = `gdrive:${fileId}` as const
  const document = yield* readNotesDocument(brain, workspaceId, fileId)
  const ledger = yield* readLedger(db, workspaceId, fileId)
  const rows = ledger.map(({ row }) => row)
  const attachedLedger = ledger.filter(({ row }) => !row.detaching)
  const attached = attachedLedger.map(({ row }) => row)
  const meetings = yield* Effect.forEach(attached, (row) =>
    brain.readNoteByCanonicalKey({
      tenantId: workspaceId,
      key: row.meetingKey,
      type: 'meeting',
    }),
  )
  const audiences = meetings.map((item, index) => {
    const pending = attachedLedger[index]?.pending ?? null
    if (item === null) return pending ?? []
    const attendees = meetingAudience(item)
    return pending === null
      ? attendees
      : attendees.filter((id) => pending.includes(id))
  })
  const [first = [], ...rest] = audiences
  // Until text fills it, a placeholder reveals that notes exist, so only its
  // exporter's save may share it.
  const sharing =
    text !== undefined || document === null || !isPlaceholder(document)
  // Brain reports an edge endpoint deleted since our reads as a plain
  // HelixError; a concurrent delete is a conflict to retry from fresh reads.
  const linking = <A, E>(
    effect: Effect.Effect<A, E | HelixError>,
    meeting: BrainItem,
    documentId: BrainItem['id'],
  ) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is HelixError => error instanceof HelixError,
        (error) =>
          Effect.gen(function* () {
            const [current, notes] = yield* Effect.all([
              brain.readNoteByCanonicalKey({
                tenantId: workspaceId,
                key: meeting.canonical?.value ?? '',
                type: 'meeting',
              }),
              readNotesDocument(brain, workspaceId, fileId),
            ])
            return yield* Effect.fail(
              current?.id === meeting.id && notes?.id === documentId
                ? error
                : conflict(),
            )
          }),
      ),
    )
  const userIds = first.filter(
    (id) =>
      rest.every((ids) => ids.includes(id)) &&
      ((!narrowOnly && sharing) || documentAudience(document).includes(id)),
  )

  if (document !== null) {
    const detached = rows
      .filter((row) => row.detaching)
      .map((row) => row.meetingKey)
    if (unlinkedMeeting !== undefined) detached.push(unlinkedMeeting)
    for (const meetingKey of detached) {
      const meeting = yield* brain.readNoteByCanonicalKey({
        tenantId: workspaceId,
        key: meetingKey,
        type: 'meeting',
      })
      if (meeting !== null)
        yield* linking(
          brain.unlinkItems({
            tenantId: workspaceId,
            from: meeting.id,
            to: document.id,
            edge: 'HAS_NOTES',
          }),
          meeting,
          document.id,
        )
    }
    // A reattach committed after the ledger read may have linked before this
    // unlink landed. Restart from fresh reads so it is linked again, including
    // when this attempt would end skipped.
    if (
      detached.length > 0 &&
      JSON.stringify(yield* readLedger(db, workspaceId, fileId)) !==
        JSON.stringify(ledger)
    )
      return yield* Effect.fail(conflict())
  }
  // A failed reset can leave a checkpoint for a deleted Document. Clear it
  // before recreating the body, or a save at the same Drive time (including
  // a retry after a failed checkpoint) would never ask for a new review.
  const recreating =
    text !== undefined &&
    document !== null &&
    isPlaceholder(document) &&
    attached.some((row) => row.modifiedTime !== null)
  if (userIds.length === 0 || recreating) {
    let deletedDocument = false
    if (userIds.length === 0 && document !== null) {
      if (!isPlaceholder(document))
        yield* notesQuery(() => markDeletePending(db, workspaceId, fileId))
      yield* brain.deleteMeetingNotes({
        tenantId: workspaceId,
        itemId: document.id,
        ifRevision: document.revision ?? '',
      })
      deletedDocument = true
    }
    // Also repair a crash after deletion but before the ledger reset.
    if (attached.length > 0) {
      const reset = yield* notesQuery(() =>
        db.transaction(async (tx) => {
          await lockNotesFile(tx, workspaceId, fileId)
          // A save that committed since the reads above recreated the Document
          // and owns its checkpoint and review. Restart from fresh reads.
          if (
            JSON.stringify(await ledgerQuery(tx, workspaceId, fileId)) !==
            JSON.stringify(ledger)
          )
            return 'conflict' as const
          const cleared = await tx
            .update(meetingNotes)
            .set({ modifiedTime: null })
            .where(
              and(
                fileFilter(workspaceId, fileId),
                eq(meetingNotes.detaching, false),
                isNotNull(meetingNotes.modifiedTime),
              ),
            )
            .returning({ key: meetingNotes.meetingKey })
          // A request can outlive every checkpoint: a partial detach moves it
          // to a Meeting whose reservation never saved text. Review cleanup
          // still runs, but a placeholder had no saved version, so deleting
          // it does not append a deleted workspace event.
          const pendingDelete = await tx.execute<{ present: boolean }>(sql`
            select exists (
              select 1
              from public.workspace_event_occurrence
              where workspace_id = ${workspaceId}
                and key = ${deletePendingKey(fileId)}
            ) as present
          `)
          const hasWorkspaceDeletion =
            (deletedDocument &&
              document !== null &&
              !isPlaceholder(document)) ||
            (document === null && pendingDelete.rows[0]?.present === true) ||
            cleared.length > 0
          await notifyNotesChange(tx, {
            workspaceId,
            fileKey: key,
            change: 'deleted',
            meetingKeys: await attachedMeetingKeys(tx, workspaceId, fileId),
            notifyWorkspaceEvent: hasWorkspaceDeletion,
          })
          return 'reset' as const
        }),
      )
      if (reset === 'conflict') return yield* Effect.fail(conflict())
    }
    // Filling the placeholder must start from the reset ledger.
    if (recreating && userIds.length > 0) return yield* Effect.fail(conflict())
    return { kind: 'skipped', reason: 'audience_empty' } as const
  }

  if (text !== undefined) {
    const sourceIndex = attached.findIndex(
      (row) => row.meetingKey === text.row.meetingKey,
    )
    const sourceAudience = audiences[sourceIndex] ?? []
    const [membership] = yield* notesQuery(() =>
      db
        .select({ userId: member.userId })
        .from(member)
        .where(
          and(
            eq(member.organizationId, workspaceId),
            eq(member.userId, text.memberId),
          ),
        )
        .limit(1),
    )
    if (
      attached[sourceIndex]?.organizerUserId !== text.row.organizerUserId ||
      !membership ||
      !sourceAudience.includes(text.memberId)
    ) {
      // Only a save with text can share a placeholder, so one this reader's
      // earlier attempt inserted would otherwise stay readable to them. Another
      // reader's placeholder is theirs to fill.
      if (
        document !== null &&
        isPlaceholder(document) &&
        document.origin.actor._tag === 'Human' &&
        document.origin.actor.userId === text.memberId
      )
        yield* brain.deleteMeetingNotes({
          tenantId: workspaceId,
          itemId: document.id,
          ifRevision: document.revision ?? '',
        })
      return { kind: 'skipped', reason: 'reader_ineligible' } as const
    }
  }

  if (document === null) {
    if (text === undefined)
      return { kind: 'skipped', reason: 'document_missing' } as const
    yield* brain.addItem(
      {
        tenantId: workspaceId,
        kind: Kind.make('note'),
        type: 'document',
        label: MEETING_NOTES_PLACEHOLDER_LABEL,
        body: '',
        canonical: { type: 'gdrive', value: key },
        scope: membersScope([text.memberId]),
        origin: {
          actor: { _tag: 'Human', userId: text.memberId },
          at: yield* DateTime.now,
        },
      },
      { ifRevision: null },
    )
    // Restart from the placeholder's revision and current audiences before filling it.
    return yield* Effect.fail(conflict())
  }

  // Leads of different Meetings export the same file independently, so the
  // Document keeps the Drive version of its body and refuses an older export.
  const newer =
    text !== undefined &&
    (document.occurredAt === undefined ||
      DateTime.isLessThan(
        document.occurredAt,
        DateTime.makeUnsafe(text.modifiedTime),
      ))
      ? text
      : undefined
  const scope = membersScope(userIds)
  let saved = document
  if (
    newer !== undefined ||
    restricts ||
    document.scope === undefined ||
    scopeKey(document.scope) !== scopeKey(scope)
  ) {
    saved = yield* brain.addItem(
      {
        ...document,
        scope,
        ...(newer === undefined
          ? {}
          : {
              label: removeEmails(newer.name),
              body: removeEmails(newer.text),
              occurredAt: DateTime.makeUnsafe(newer.modifiedTime),
              origin: {
                actor: { _tag: 'Human' as const, userId: newer.memberId },
                at: yield* DateTime.now,
              },
            }),
      },
      { ifRevision: document.revision ?? '' },
    )
  }
  const pendingRepairs =
    text === undefined
      ? yield* notesQuery(() => readPendingRepairs(db, workspaceId, fileId))
      : new Set<string>()
  const restored: { meetingKey: string; meetingItemId: string }[] = []
  for (const meeting of sharing ? meetings : []) {
    if (meeting !== null) {
      const link = yield* linking(
        brain.linkItems({
          tenantId: workspaceId,
          from: meeting.id,
          to: saved.id,
          edge: 'HAS_NOTES',
          actor: saved.origin.actor,
        }),
        meeting,
        saved.id,
      )
      const meetingKey = meeting.canonical?.value
      if (
        text === undefined &&
        meetingKey !== undefined &&
        link.created &&
        saved.occurredAt !== undefined
      )
        yield* notesQuery(() =>
          markRepairPending(db, workspaceId, fileId, meetingKey),
        )
      if (
        text === undefined &&
        meetingKey !== undefined &&
        (link.created || pendingRepairs.has(meetingKey))
      ) {
        restored.push({
          meetingKey,
          meetingItemId: meeting.id,
        })
      }
    }
  }
  const latestLedger = yield* readLedger(db, workspaceId, fileId)
  const latestRows = latestLedger.map(({ row }) => row)
  for (const meeting of meetings) {
    if (
      meeting !== null &&
      !latestRows.some(
        (row) => !row.detaching && row.meetingKey === meeting.canonical?.value,
      )
    ) {
      yield* linking(
        brain.unlinkItems({
          tenantId: workspaceId,
          from: meeting.id,
          to: saved.id,
          edge: 'HAS_NOTES',
        }),
        meeting,
        saved.id,
      )
    }
  }
  const latestDocument = yield* readNotesDocument(brain, workspaceId, fileId)
  const latestMeetings = yield* Effect.forEach(attached, (row) =>
    brain.readNoteByCanonicalKey({
      tenantId: workspaceId,
      key: row.meetingKey,
      type: 'meeting',
    }),
  )
  if (
    JSON.stringify(latestLedger) !== JSON.stringify(ledger) ||
    latestDocument?.revision !== saved.revision ||
    latestMeetings.some(
      (item, index) => item?.revision !== meetings[index]?.revision,
    )
  ) {
    return yield* Effect.fail(conflict())
  }
  if (text === undefined && restored.length > 0 && saved.occurredAt) {
    const modifiedTime = DateTime.formatIso(saved.occurredAt)
    const hash = contentHash(saved)
    yield* notesQuery(() =>
      db.transaction(async (tx) => {
        await lockNotesFile(tx, workspaceId, fileId)
        // A detach can commit between the fence above and this lock. Only
        // active attachments at the locked ledger may receive a repair event.
        const lockedLedger = await ledgerQuery(tx, workspaceId, fileId)
        const attachedByKey = new Map(
          lockedLedger
            .filter(({ row }) => !row.detaching)
            .map(({ row }) => [row.meetingKey, row]),
        )
        const pendingRepairRows = await tx.execute<{ key: string }>(sql`
          select key
          from public.workspace_event_occurrence
          where workspace_id = ${workspaceId}
            and key in (${sql.join(
              restored.map(
                (meeting) =>
                  sql`${repairPendingKey(meeting.meetingKey, fileId)}`,
              ),
              sql`, `,
            )})
        `)
        const pendingRepairKeys = new Set(
          pendingRepairRows.rows.map((row) => row.key),
        )
        for (const meeting of restored) {
          const pendingKey = repairPendingKey(meeting.meetingKey, fileId)
          if (!pendingRepairKeys.has(pendingKey)) continue
          const current = attachedByKey.get(meeting.meetingKey)
          if (!current) {
            await tx.execute(sql`
              delete from public.workspace_event_occurrence
              where workspace_id = ${workspaceId}
                and key = ${repairPendingKey(meeting.meetingKey, fileId)}
            `)
            continue
          }
          await notifyNotesChange(tx, {
            workspaceId,
            fileKey: key,
            meetingKeys: [meeting.meetingKey],
            readyMeetingKeys: [meeting.meetingKey],
            change: 'saved',
            source: 'reconcile',
            modifiedTime,
            contentHash: hash,
            notesItemId: saved.id,
            meetingItemIds: {
              [meeting.meetingKey]: meeting.meetingItemId,
            },
            leadUserIds: {
              [meeting.meetingKey]: current.leadUserId,
            },
          })
        }
      }),
    )
  }
  if (text !== undefined) {
    const occurredAt = saved.occurredAt
    const version =
      occurredAt &&
      DateTime.toEpochMillis(occurredAt) === Date.parse(text.modifiedTime)
        ? {
            modifiedTime: DateTime.formatIso(occurredAt),
            contentHash: contentHash(saved),
          }
        : undefined
    const outcome = yield* notesQuery(() =>
      db.transaction(async (tx) => {
        await lockNotesFile(tx, workspaceId, fileId)
        // A concurrent reset or another lead's checkpoint can land while
        // we wait for the file lock. Never advance from that stale ledger.
        if (
          JSON.stringify(await ledgerQuery(tx, workspaceId, fileId)) !==
          JSON.stringify(ledger)
        )
          return 'conflict' as const
        const [checkpoint] = await tx
          .update(meetingNotes)
          .set({ modifiedTime: text.modifiedTime })
          .where(
            and(
              notesMeetingFilter(workspaceId, text.row.meetingKey),
              eq(meetingNotes.fileId, fileId),
              eq(meetingNotes.detaching, false),
              eq(meetingNotes.leadUserId, text.row.leadUserId),
              eq(meetingNotes.calendarKey, text.row.calendarKey),
              eq(meetingNotes.googleEventId, text.row.googleEventId),
              // The body never moves to an older version, so neither may a
              // checkpoint written late by a slower save.
              or(
                isNull(meetingNotes.modifiedTime),
                sql`${meetingNotes.modifiedTime}::timestamptz < ${text.modifiedTime}::timestamptz`,
              ),
            ),
          )
          .returning({ key: meetingNotes.meetingKey })
        const meetingItemIds: Record<string, string> = {}
        const leadUserIds: Record<string, string> = {}
        attached.forEach((row, index) => {
          const item = meetings[index]
          if (item !== null && item !== undefined) {
            meetingItemIds[row.meetingKey] = item.id
            leadUserIds[row.meetingKey] = row.leadUserId
          }
        })
        if (checkpoint && version)
          await notifyNotesChange(tx, {
            workspaceId,
            fileKey: key,
            change: 'saved',
            ...version,
            meetingKeys: await attachedMeetingKeys(tx, workspaceId, fileId),
            readyMeetingKeys: Object.keys(meetingItemIds),
            notesItemId: saved.id,
            meetingItemIds,
            leadUserIds,
          })
        return 'saved' as const
      }),
    )
    if (outcome === 'conflict') return yield* Effect.fail(conflict())
  }
  return {
    kind: 'saved',
    ...(text === undefined &&
      saved.occurredAt && {
        version: {
          modifiedTime: DateTime.formatIso(saved.occurredAt),
          contentHash: contentHash(saved),
        },
      }),
  } as const
})

/** Repairs notes on every Meeting attempt, including unchanged and deleted Meetings. */
export const reconcileMeetingNotes = Effect.fn('MeetingNotes.reconcileMeeting')(
  function* (
    store: Store,
    meetingKey: string,
    {
      restricts,
      narrowOnly = false,
    }: {
      restricts: boolean
      narrowOnly?: boolean
    },
  ) {
    const rows = yield* notesQuery(() =>
      store.db
        .select()
        .from(meetingNotes)
        .where(notesMeetingFilter(store.workspaceId, meetingKey)),
    )
    const files = new Set(rows.map((row) => row.fileId))
    const meeting = yield* store.brain.readNoteByCanonicalKey({
      tenantId: store.workspaceId,
      key: meetingKey,
      type: 'meeting',
    })
    if (meeting !== null) {
      const linked = yield* store.brain.neighborhood({
        tenantId: store.workspaceId,
        itemId: meeting.id,
        edge: 'HAS_NOTES',
        direction: 'outgoing',
        viewer: null,
      })
      for (const item of linked.items) {
        if (
          item.type === 'document' &&
          item.canonical?.type === 'gdrive' &&
          item.canonical.value.startsWith('gdrive:')
        )
          files.add(item.canonical.value.slice('gdrive:'.length))
      }
    }
    const versions = new Map<string, NotesVersion>()
    for (const fileId of files) {
      const reconcile = (narrow: boolean) =>
        reconcileFile(store, fileId, {
          restricts,
          unlinkedMeeting: rows.some((row) => row.fileId === fileId)
            ? undefined
            : meetingKey,
          narrowOnly: narrow,
        })
      // New members can push a saved body past Helix's request limit. Keep the
      // saved version for members who already read it instead of failing sync.
      const result = yield* reconcile(narrowOnly).pipe(
        Effect.catchIf(
          (error) => error instanceof MeetingNotesTooLarge,
          () => reconcile(true),
        ),
      )
      if (result.kind === 'saved' && result.version)
        versions.set(fileId, result.version)
    }
    return versions
  },
)

/**
 * Cuts every notes Document of a Meeting to the pending audience its save has
 * committed. It runs before that save writes the Meeting, so a later failure
 * cannot leave notes readable by members the Meeting is removing.
 */
export const narrowMeetingNotes = (store: Store, meetingKey: string) =>
  reconcileMeetingNotes(store, meetingKey, {
    restricts: true,
    narrowOnly: true,
  })

/** Saves fetched text only through a fresh Document revision and current audience. */
export const saveMeetingNotes = Effect.fn('MeetingNotes.save')(function* (
  store: Store,
  text: NotesText,
) {
  return yield* retryNotesConflicts(
    reconcileFile(store, text.row.fileId, { restricts: false, text }),
  ).pipe(
    Effect.catchIf(
      (error) => error instanceof MeetingNotesTooLarge,
      () =>
        discardPlaceholder(store, text.row.fileId).pipe(
          Effect.as({ kind: 'oversized' } as const),
        ),
    ),
  )
})

/**
 * An oversized first export leaves no empty Document behind. A concurrent save
 * that fills it wins; a restriction only moves the placeholder to a new
 * revision, so the delete retries from a fresh read.
 */
const discardPlaceholder = ({ brain, workspaceId }: Store, fileId: string) =>
  retryNotesConflicts(
    Effect.gen(function* () {
      const document = yield* readNotesDocument(brain, workspaceId, fileId)
      if (document === null || !isPlaceholder(document)) return
      yield* brain.deleteMeetingNotes({
        tenantId: workspaceId,
        itemId: document.id,
        ifRevision: document.revision ?? '',
      })
    }),
  ).pipe(Effect.withSpan('MeetingNotes.discardPlaceholder'))

/** Removes only the shared copy or the detached parent's link, after ledger commit. */
export const detachSnapshot = Effect.fn('MeetingNotes.detachSnapshot')(
  function* (
    { db, brain, workspaceId }: Store,
    fileId: string,
    meetingKey: string,
  ) {
    const canonicalValue = `gdrive:${fileId}#approved`
    yield* notesQuery(() =>
      db.transaction(async (tx) => {
        await lockNotesFile(tx, workspaceId, fileId)
        if (
          (await attachedMeetingKeys(tx, workspaceId, fileId)).includes(
            meetingKey,
          )
        )
          return
        // Roll back the key removal if Helix fails, so the same Workflow step
        // can still find the snapshot after the attachment row is gone.
        await retireApprovalKey(tx, workspaceId, fileId, meetingKey)
        if (!(await hasPublishedParent(tx, workspaceId, fileId))) {
          await Effect.runPromise(
            brain.deleteItemByKey({ tenantId: workspaceId, canonicalValue }),
          )
          return
        }
        const snapshot = await Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: canonicalValue,
            type: 'document',
            canonicalType: 'gdrive_approved',
          }),
        )
        if (!snapshot) return
        const meeting = await Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: meetingKey,
            type: 'meeting',
          }),
        )
        if (meeting)
          await Effect.runPromise(
            brain.unlinkItems({
              tenantId: workspaceId,
              from: meeting.id,
              to: snapshot.id,
              edge: 'HAS_NOTES',
            }),
          )
      }),
    )
  },
)
