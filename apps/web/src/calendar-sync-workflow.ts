import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers'
import { Result } from 'better-result'
import { DateTime, Effect } from 'effect'
import { and, eq, gt, gte, inArray, or } from 'drizzle-orm'
import { Brain } from '@garden/brain/services/brain'
import { WorkspaceId } from '@garden/brain/domain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { createRuntimeDbClient, schema, type Db } from '@garden/db/runtime'
import { createGardenLogger } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { runExecutorForEnv } from '@/lib/server/executor-runtime'
import {
  findGoogleCalendar,
  makeGoogleCalendarReader,
  type GoogleCalendarEvent,
} from '@/lib/server/google-calendar-reader'
import { failureFields } from '@/lib/server/meeting-source/failure-fields'
import { publishPendingMeetingApprovals } from '@/lib/server/meeting-source/publish-approval'
import { planMeeting } from '@/lib/server/meeting-source/plan'
import { writeMeeting } from '@/lib/server/meeting-source/write-meeting'
import { readMeetingNotes } from '@/lib/server/meeting-source/read-notes'
import {
  meetingAudience,
  readNotesDocument,
  saveMeetingNotes,
  type NotesRow,
} from '@/lib/server/meeting-source/notes'
import {
  beginCalendarSync,
  bindCalendarSource,
  calendarCursorMatches,
  calendarWindowStart,
  compareAndSetCalendarSync,
  unfinishedCalendarRun,
  type CalendarCursor,
  type CalendarSourceCursor,
} from '@/lib/server/meeting-source/sync-state'
import type { CalendarSyncParams } from '@/lib/server/meeting-source/schedule'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'calendar-sync-workflow',
})

/** Marks messages that hold no Calendar data and are safe to log. */
class CalendarSyncError extends Error {
  override name = 'CalendarSyncError'
}

async function withDb<T>(
  env: AppEnv,
  owner: CalendarSyncParams,
  run: (db: Db) => Promise<T>,
  phase: 'calendar' | 'notes' = 'calendar',
) {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const result = await Result.tryPromise(() => run(client.db))
  await Result.tryPromise(() => client.close())
  if (result.isErr()) {
    // A step boundary can drop error types, so log each attempt here.
    logger.warn(
      phase === 'notes'
        ? 'meeting_notes.attempt_failed'
        : 'calendar_sync.attempt_failed',
      {
        ...owner,
        ...failureFields(result.error.cause),
      },
    )
    throw result.error.cause
  }
  return result.value
}

type Member = { id: string; email: string; name: string }
type CalendarSource = { id: string; connection: string }
type PageResult =
  | { kind: 'next'; pageToken: string; eventIds: string[] }
  | { kind: 'done'; syncToken: string; eventIds: string[] }
  | { kind: 'sync_token_expired' | 'needs_reconnect' | 'superseded' }

const syncFailed = 'Calendar sync failed after Workflow retries.'
const reconnectRequired = 'Google Calendar needs reconnecting.'
// Each missing event needs its own Google read, so a step handles fewer of
// them than the 250 events in a listed page.
const missingEventsPerStep = 50

type NotesMember = { id: string; name: string; email: string }
type NotesCursor = { meetingKey: string; fileId: string }

const workspaceMembers = (db: Db, workspaceId: string) =>
  db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
    })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
    .where(eq(schema.member.organizationId, workspaceId))

/** Reads the next page of a lead's notes rows inside the Calendar window. */
const readNotesPage = (
  db: Db,
  owner: CalendarSyncParams,
  from: NotesCursor | null,
) => {
  const notes = schema.meetingNotes
  return db
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.workspaceId, owner.workspaceId),
        eq(notes.leadUserId, owner.userId),
        eq(notes.detaching, false),
        gte(notes.occurredAt, calendarWindowStart(new Date())),
        from === null
          ? undefined
          : or(
              gt(notes.meetingKey, from.meetingKey),
              and(
                eq(notes.meetingKey, from.meetingKey),
                gt(notes.fileId, from.fileId),
              ),
            ),
      ),
    )
    .orderBy(notes.meetingKey, notes.fileId)
    .limit(missingEventsPerStep)
}

const notesPageEnd = (rows: readonly NotesRow[]): NotesCursor | null => {
  const last = rows.at(-1)
  return rows.length < missingEventsPerStep || last === undefined
    ? null
    : { meetingKey: last.meetingKey, fileId: last.fileId }
}

async function isWorkflowRunning(env: AppEnv, instanceId: string) {
  const status = await Result.tryPromise({
    try: async () => {
      const instance = await env.CALENDAR_SYNC_WORKFLOW?.get(instanceId)
      return (await instance?.status())?.status
    },
    catch: (cause) => cause,
  })
  return status.match({
    ok: (value) =>
      value === 'queued' ||
      value === 'running' ||
      value === 'paused' ||
      value === 'waiting' ||
      value === 'waitingForPause',
    err: (cause) => {
      if (
        cause instanceof Error &&
        cause.message.includes('instance.not_found')
      )
        return false
      throw cause
    },
  })
}

function startsBeforeWindow(event: GoogleCalendarEvent, windowStart: Date) {
  const start = event.start?.dateTime ?? event.start?.date
  return start !== undefined && Date.parse(start) < windowStart.getTime()
}

/** Reconciles one member's Calendar into Brain using a durable step for each page. */
export class CalendarSyncWorkflow extends WorkflowEntrypoint<
  AppEnv,
  CalendarSyncParams
> {
  override async run(
    event: WorkflowEvent<CalendarSyncParams>,
    step: WorkflowStep,
  ) {
    const owner = event.payload
    let cursor: CalendarCursor | undefined
    const execution = await Result.tryPromise(async () => {
      const begun = await step.do('begin', () =>
        withDb(this.env, owner, async (db) => {
          const [membership] = await db
            .select({ userId: schema.member.userId })
            .from(schema.member)
            .where(
              and(
                eq(schema.member.organizationId, owner.workspaceId),
                eq(schema.member.userId, owner.userId),
              ),
            )
            .limit(1)
          if (membership === undefined) return 'not_member' as const
          // Taking over a live run would restart a long sync at every cron tick.
          const runId = await unfinishedCalendarRun(db, owner)
          if (
            runId !== null &&
            runId !== event.instanceId &&
            (await isWorkflowRunning(this.env, runId))
          )
            return 'already_running' as const
          const claimed = await beginCalendarSync(
            db,
            owner,
            event.instanceId,
            new Date(),
            runId,
          )
          return claimed ?? ('already_running' as const)
        }),
      )
      if (typeof begun === 'string') return { status: begun }
      cursor = begun
      const source = await step.do('identify-calendar', () =>
        withDb(this.env, owner, async (db) => {
          const result = await runExecutorForEnv(
            this.env,
            { tenant: owner.workspaceId, subject: owner.userId },
            (executor) => findGoogleCalendar(executor, begun.calendarKey),
          )
          if (result.kind === 'needs_reconnect') return result
          if (result.kind !== 'ok')
            throw new CalendarSyncError(
              'Google Calendar refused to identify the primary calendar.',
            )
          const { id, key, connection } = result.value
          const bound = await bindCalendarSource(
            db,
            owner,
            begun,
            key,
            new Date(),
          )
          return bound === null
            ? { kind: 'superseded' as const }
            : {
                kind: 'ok' as const,
                calendar: { id, connection },
                cursor: bound,
              }
        }),
      )
      if (source.kind === 'superseded') return { status: 'superseded' as const }
      if (source.kind === 'ok') cursor = source.cursor
      const members = await step.do('load-members', () =>
        withDb(this.env, owner, (db) =>
          db
            .select({
              id: schema.user.id,
              email: schema.user.email,
              name: schema.user.name,
            })
            .from(schema.member)
            .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
            .where(eq(schema.member.organizationId, owner.workspaceId)),
        ),
      )

      let result =
        source.kind === 'needs_reconnect'
          ? source
          : await this.syncPages(
              owner,
              source.calendar,
              source.cursor,
              members,
              step,
              'sync',
            )
      if (
        source.kind === 'ok' &&
        result.kind === 'sync_token_expired' &&
        source.cursor.syncToken !== null
      ) {
        const cursorForReset = source.cursor
        const reset = await step.do('reset-expired-token', () =>
          withDb(this.env, owner, async (db) => {
            const windowStart = calendarWindowStart(new Date())
            const applied = await compareAndSetCalendarSync(
              db,
              owner,
              cursorForReset,
              {
                syncToken: null,
                windowStart,
                status: 'syncing',
              },
            )
            return applied
              ? { ...cursorForReset, syncToken: null, windowStart }
              : null
          }),
        )
        if (reset === null) return { status: 'superseded' as const }
        cursor = reset
        result = await this.syncPages(
          owner,
          source.calendar,
          reset,
          members,
          step,
          'full-resync',
        )
      }
      if (result.kind === 'superseded') return { status: 'superseded' as const }
      if (result.kind === 'sync_token_expired') {
        throw new CalendarSyncError(
          'Google Calendar refused a full synchronization.',
        )
      }

      const completedCursor = cursor
      const status = result.kind === 'done' ? 'idle' : 'needs_reconnect'
      const terminal = result
      const applied = await step.do('finish', () =>
        withDb(this.env, owner, (db) =>
          compareAndSetCalendarSync(
            db,
            owner,
            completedCursor,
            terminal.kind === 'done'
              ? {
                  status: 'idle',
                  syncToken: terminal.syncToken,
                  lastSyncedAt: new Date(),
                  lastError: null,
                }
              : { status: 'needs_reconnect', lastError: reconnectRequired },
          ),
        ),
      )
      return { status: applied ? status : ('superseded' as const) }
    })
    if (execution.isOk()) {
      if (execution.value.status === 'idle') {
        await this.syncNotes(owner, step)
        const result = await Result.tryPromise(() =>
          step.do('publish-meeting-approvals', () =>
            withDb(
              this.env,
              owner,
              async (db) => {
                const failures = await Effect.runPromise(
                  Effect.flatMap(Brain, (brain) =>
                    publishPendingMeetingApprovals({
                      db,
                      brain,
                      workspaceId: WorkspaceId.make(owner.workspaceId),
                    }),
                  ).pipe(Effect.provide(this.brainLayer())),
                )
                for (const failure of failures)
                  logger.error('meeting_approval.publish_failed', {
                    ...owner,
                    approvalId: failure.id,
                    ...failureFields(failure.cause),
                  })
              },
              'notes',
            ),
          ),
        )
        result.tapError((error) =>
          logger.error('meeting_approval.publish_failed', {
            ...owner,
            ...failureFields(error.cause),
          }),
        )
      }
      return execution.value
    }

    const failedCursor = cursor
    logger.error('calendar_sync.failed', {
      ...owner,
      ...failureFields(execution.error.cause),
    })
    if (failedCursor !== undefined) {
      await step.do('mark-failed', () =>
        withDb(this.env, owner, (db) =>
          compareAndSetCalendarSync(db, owner, failedCursor, {
            status: 'failed',
            lastError: syncFailed,
          }),
        ),
      )
    }
    return { status: 'failed' as const }
  }

  /**
   * Notes steps run after the durable Calendar token has been committed. Each
   * step reads its own page of rows, so a step result stays small and a retry
   * starts from the stored export times. Only Meetings inside the Calendar
   * sync window are refreshed.
   */
  private async syncNotes(owner: CalendarSyncParams, step: WorkflowStep) {
    let after: NotesCursor | null = null
    for (let page = 0; ; page += 1) {
      const from: NotesCursor | null = after
      const result = await Result.tryPromise(() =>
        step.do(`notes-page-${page}`, () =>
          withDb(
            this.env,
            owner,
            async (db): Promise<NotesCursor | null> => {
              const rows = await readNotesPage(db, owner, from)
              const members = await workspaceMembers(db, owner.workspaceId)
              const results = []
              for (const row of rows)
                results.push(
                  await Result.tryPromise(() =>
                    this.syncNote(db, owner, members, row),
                  ),
                )
              // Process every document before retrying a page containing failures.
              const [, errors] = Result.partition(results)
              if (errors[0] !== undefined) throw errors[0].cause
              return notesPageEnd(rows)
            },
            'notes',
          ),
        ),
      )
      after = await result.match({
        ok: async (next) => next,
        err: async (error): Promise<NotesCursor | null> => {
          logger.error('meeting_notes.failed', {
            ...owner,
            ...failureFields(error.cause),
          })
          // A page whose rows keep failing must not hide the pages after it.
          const end = await Result.tryPromise(() =>
            step.do(`notes-page-${page}-end`, () =>
              withDb(
                this.env,
                owner,
                async (db): Promise<NotesCursor | null> =>
                  notesPageEnd(await readNotesPage(db, owner, from)),
                'notes',
              ),
            ),
          )
          return end
            .tapError((cause) =>
              logger.error('meeting_notes.failed', {
                ...owner,
                ...failureFields(cause.cause),
              }),
            )
            .unwrapOr(null)
        },
      })
      if (after === null) return
    }
  }

  private brainLayer() {
    const baseUrl = this.env.HELIX_URL
    if (baseUrl === undefined)
      throw new CalendarSyncError('Brain is missing HELIX_URL.')
    return makeWebBrainLive({
      baseUrl,
      apiKey: this.env.HELIX_API_KEY,
      ai: this.env.AI,
      files: this.env.BRAIN_FILES,
    })
  }

  private async syncNote(
    db: Db,
    owner: CalendarSyncParams,
    members: readonly NotesMember[],
    row: NotesRow,
  ) {
    if (!members.some(({ id }) => id === row.leadUserId)) {
      logger.info('meeting_notes.skipped', { ...owner, reason: 'lead_missing' })
      return
    }
    const copy = await runExecutorForEnv(
      this.env,
      { tenant: owner.workspaceId, subject: row.leadUserId },
      (executor) =>
        Effect.gen(function* () {
          const source = yield* findGoogleCalendar(executor, row.calendarKey)
          if (source.kind !== 'ok' || source.value.key !== row.calendarKey)
            return null
          return yield* makeGoogleCalendarReader(executor, {
            connection: source.value.connection,
          }).getEvent(source.value.id, row.googleEventId)
        }),
    )
    if (copy?.kind !== 'ok') {
      logger.warn('meeting_notes.skipped', {
        ...owner,
        reason: 'calendar_read_failed',
        code: copy?.kind ?? 'calendar_missing',
      })
      return
    }
    const membersByEmail = new Map(
      members.map((member) => [member.email.toLowerCase(), member]),
    )
    const plan = planMeeting(copy.value, row.leadUserId, membersByEmail)
    if (
      plan.kind !== 'meeting' ||
      plan.key !== row.meetingKey ||
      !plan.notesFileIds.includes(row.fileId)
    ) {
      logger.info('meeting_notes.skipped', {
        ...owner,
        reason: 'attachment_removed',
      })
      return
    }
    // Only a guarded Calendar save can transfer the attachment. A refresh
    // must not send the new organizer's notes to the previous organizer.
    if (
      row.organizerUserId !== null &&
      row.organizerUserId !== plan.organizerUserId
    ) {
      logger.info('meeting_notes.skipped', {
        ...owner,
        reason: 'organizer_changed',
      })
      return
    }
    const live = this.brainLayer()
    const env = this.env
    await Effect.runPromise(
      Effect.gen(function* () {
        const brain = yield* Brain
        const workspaceId = WorkspaceId.make(owner.workspaceId)
        const meeting = yield* brain.readNoteByCanonicalKey({
          tenantId: workspaceId,
          key: row.meetingKey,
          type: 'meeting',
        })
        const attendees = meetingAudience(meeting)
        if (!attendees.length) {
          logger.info('meeting_notes.skipped', {
            ...owner,
            reason: 'meeting_missing',
          })
          return
        }
        const document = yield* readNotesDocument(
          brain,
          workspaceId,
          row.fileId,
        )
        const eligible = new Set(members.map(({ id }) => id))
        const memberIds = [...new Set([row.leadUserId, ...attendees])].filter(
          (id) => eligible.has(id) && attendees.includes(id),
        )
        const outcome = yield* readMeetingNotes(env, {
          workspaceId,
          memberIds,
          fileId: row.fileId,
          // A checkpoint can outlive the Document it was saved to, so it skips
          // export only when it names the Drive version of the current body.
          // An unfilled placeholder has no body version.
          lastModifiedTime:
            row.modifiedTime !== null &&
            document?.occurredAt !== undefined &&
            DateTime.toEpochMillis(document.occurredAt) ===
              Date.parse(row.modifiedTime)
              ? row.modifiedTime
              : null,
          organizerEmail: copy.value.organizer?.email ?? '',
        })
        if (outcome.kind === 'unchanged') {
          logger.info('meeting_notes.skipped', {
            ...owner,
            reason: 'unchanged',
          })
          return
        }
        if (outcome.kind === 'unavailable') {
          logger.warn('meeting_notes.skipped', {
            ...owner,
            reason: 'drive_unavailable',
          })
          return
        }
        const result = yield* saveMeetingNotes(
          { db, brain, workspaceId },
          { ...outcome, row },
        )
        if (result.kind === 'skipped') {
          logger.info('meeting_notes.skipped', {
            ...owner,
            reason: result.reason,
          })
          return
        }
        if (result.kind === 'oversized')
          logger.warn('meeting_notes.oversized', { ...owner })
      }).pipe(Effect.provide(live)),
    )
  }

  private async syncPages(
    owner: CalendarSyncParams,
    calendar: CalendarSource,
    cursor: CalendarSourceCursor,
    members: readonly Member[],
    step: WorkflowStep,
    phase: 'sync' | 'full-resync',
  ): Promise<Exclude<PageResult, { kind: 'next' }>> {
    const seen = new Set<string>()
    let pageToken: string | undefined
    for (let page = 1; ; page += 1) {
      const requestedPageToken = pageToken
      const result: PageResult = await step.do(`${phase}-page-${page}`, () =>
        withDb(this.env, owner, async (db): Promise<PageResult> => {
          if (!(await calendarCursorMatches(db, owner, cursor)))
            return { kind: 'superseded' }
          const search =
            cursor.syncToken === null
              ? { timeMin: cursor.windowStart.toISOString() }
              : { syncToken: cursor.syncToken }
          const result = await runExecutorForEnv(
            this.env,
            { tenant: owner.workspaceId, subject: owner.userId },
            (executor) =>
              makeGoogleCalendarReader(executor, {
                connection: calendar.connection,
                development: this.env.ENVIRONMENT === 'development',
              }).listEvents(calendar.id, {
                ...search,
                pageToken: requestedPageToken,
              }),
          )
          if (result.kind === 'not_found' || result.kind === 'access_denied')
            throw new CalendarSyncError(
              'Google Calendar refused to list events.',
            )
          if (result.kind !== 'ok') return result
          const { items, nextPageToken, nextSyncToken } = result.value
          const status = await this.writeEvents(
            db,
            owner,
            cursor,
            members,
            items,
          )
          if (status === 'superseded') return { kind: status }
          // Only a full listing is compared with the stored links.
          const eventIds =
            cursor.syncToken === null ? items.map(({ id }) => id) : []
          if (nextPageToken !== undefined)
            return { kind: 'next', pageToken: nextPageToken, eventIds }
          if (nextSyncToken === undefined)
            throw new CalendarSyncError(
              'Calendar returned no final sync token.',
            )
          return { kind: 'done', syncToken: nextSyncToken, eventIds }
        }),
      )
      if (result.kind === 'next' || result.kind === 'done')
        for (const id of result.eventIds) seen.add(id)
      if (result.kind === 'next') {
        pageToken = result.pageToken
        continue
      }
      if (result.kind !== 'done' || cursor.syncToken !== null) return result
      const missing = await this.syncMissingEvents(
        owner,
        calendar,
        cursor,
        members,
        seen,
        step,
        phase,
      )
      return missing === 'processed' ? result : { kind: missing }
    }
  }

  /**
   * Rechecks linked events that a full listing left out. Google omits deleted
   * events there, and also events before the window, so each needs a read.
   */
  private async syncMissingEvents(
    owner: CalendarSyncParams,
    calendar: CalendarSource,
    cursor: CalendarSourceCursor,
    members: readonly Member[],
    seen: ReadonlySet<string>,
    step: WorkflowStep,
    phase: 'sync' | 'full-resync',
  ): Promise<'processed' | 'superseded' | 'needs_reconnect'> {
    const linked = await step.do(`${phase}-load-links`, () =>
      withDb(this.env, owner, async (db) => {
        const link = schema.calendarEventLink
        const rows = await db
          .select({ id: link.googleEventId })
          .from(link)
          .where(
            and(
              eq(link.workspaceId, owner.workspaceId),
              eq(link.userId, owner.userId),
              eq(link.calendarKey, cursor.calendarKey),
            ),
          )
          .orderBy(link.googleEventId)
        return rows.map(({ id }) => id).filter((id) => !seen.has(id))
      }),
    )
    for (let start = 0; start < linked.length; start += missingEventsPerStep) {
      const eventIds = linked.slice(start, start + missingEventsPerStep)
      const result = await step.do(`${phase}-missing-${start}`, () =>
        withDb(this.env, owner, async (db) => {
          const items: GoogleCalendarEvent[] = []
          for (const eventId of eventIds) {
            const copy = await runExecutorForEnv(
              this.env,
              { tenant: owner.workspaceId, subject: owner.userId },
              (executor) =>
                makeGoogleCalendarReader(executor, {
                  connection: calendar.connection,
                }).getEvent(calendar.id, eventId),
            )
            if (copy.kind === 'needs_reconnect') return copy.kind
            if (copy.kind === 'access_denied')
              throw new CalendarSyncError(
                'Google Calendar refused to read an event.',
              )
            items.push(
              copy.kind === 'ok'
                ? copy.value
                : { id: eventId, status: 'cancelled' },
            )
          }
          return this.writeEvents(db, owner, cursor, members, items)
        }),
      )
      if (result !== 'processed') return result
    }
    return 'processed'
  }

  private async writeEvents(
    db: Db,
    owner: CalendarSyncParams,
    cursor: CalendarSourceCursor,
    members: readonly Member[],
    events: readonly GoogleCalendarEvent[],
  ): Promise<'processed' | 'superseded'> {
    if (!(await calendarCursorMatches(db, owner, cursor))) return 'superseded'
    const early = events.filter((event) =>
      startsBeforeWindow(event, cursor.windowStart),
    )
    const link = schema.calendarEventLink
    const linked =
      early.length === 0
        ? []
        : await db
            .select({ id: link.googleEventId })
            .from(link)
            .where(
              and(
                eq(link.workspaceId, owner.workspaceId),
                eq(link.userId, owner.userId),
                eq(link.calendarKey, cursor.calendarKey),
                inArray(
                  link.googleEventId,
                  early.map(({ id }) => id),
                ),
              ),
            )
    // The window limits imports. Known Meetings still need their changes applied.
    const skipped = new Set(early.map(({ id }) => id))
    for (const { id } of linked) skipped.delete(id)
    const membersByEmail = new Map(
      members.map((member) => [member.email.toLowerCase(), member]),
    )
    const brainLive = this.brainLayer()
    const workspaceId = WorkspaceId.make(owner.workspaceId)
    const env = this.env
    return Effect.runPromise(
      Effect.gen(function* () {
        const brain = yield* Brain
        for (const event of events) {
          if (event.status !== 'cancelled' && skipped.has(event.id)) continue
          const plan = planMeeting(event, owner.userId, membersByEmail)
          const organizerEmail = event.organizer?.email?.toLowerCase()
          const organizerId =
            organizerEmail === undefined
              ? undefined
              : membersByEmail.get(organizerEmail)?.id
          if (plan.kind === 'skip' && plan.reason === 'too_many_members') {
            logger.warn('calendar_sync.too_many_members', {
              count: plan.memberCount,
            })
          }
          const outcome = yield* writeMeeting({
            db,
            brain,
            workspaceId,
            userId: owner.userId,
            googleEventId: event.id,
            cursor,
            plan,
            organizerUserId: organizerId,
            readCopy: async (copyUserId, calendarKey, eventId) => {
              const copy = await runExecutorForEnv(
                env,
                { tenant: owner.workspaceId, subject: copyUserId },
                (executor) =>
                  Effect.gen(function* () {
                    const source = yield* findGoogleCalendar(
                      executor,
                      calendarKey,
                    )
                    if (
                      source.kind !== 'ok' ||
                      source.value.key !== calendarKey
                    )
                      return null
                    return yield* makeGoogleCalendarReader(executor, {
                      connection: source.value.connection,
                    }).getEvent(source.value.id, eventId)
                  }),
              )
              return copy?.kind === 'ok'
                ? planMeeting(copy.value, copyUserId, membersByEmail)
                : null
            },
          })
          if (outcome.kind === 'superseded') return outcome.kind
        }
        return 'processed' as const
      }).pipe(Effect.provide(brainLive)),
    )
  }
}
