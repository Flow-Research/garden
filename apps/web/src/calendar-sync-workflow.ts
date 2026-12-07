import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers'
import { Result } from 'better-result'
import { Effect } from 'effect'
import { and, eq } from 'drizzle-orm'
import { Brain, WorkspaceId } from '@garden/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { createRuntimeDbClient, schema, type Db } from '@garden/db/runtime'
import { createGardenLogger } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { runExecutorForEnv } from '@/lib/server/executor-runtime'
import {
  makeGoogleCalendarReader,
  type GoogleCalendarEvent,
} from '@/lib/server/google-calendar-reader'
import { planMeeting } from '@/lib/server/meeting-source/plan'
import { writeMeeting } from '@/lib/server/meeting-source/write-meeting'
import {
  beginCalendarSync,
  bindCalendarSource,
  calendarCursorMatches,
  calendarWindowStart,
  compareAndSetCalendarSync,
  type CalendarCursor,
  type CalendarSourceCursor,
} from '@/lib/server/meeting-source/sync-state'
import type { CalendarSyncParams } from '@/lib/server/meeting-source/schedule'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'calendar-sync-workflow',
})

async function withDb<T>(env: AppEnv, run: (db: Db) => Promise<T>) {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const result = await Result.tryPromise(() => run(client.db))
  await Result.tryPromise(() => client.close())
  if (result.isErr()) throw result.error.cause
  return result.value
}

type Member = { id: string; email: string; name: string }
type PageResult =
  | { kind: 'next'; pageToken: string }
  | { kind: 'done'; syncToken: string }
  | { kind: 'sync_token_expired' | 'needs_reconnect' | 'superseded' }

const syncFailed = 'Calendar sync failed after Workflow retries.'
const reconnectRequired = 'Google Calendar needs reconnecting.'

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
        withDb(this.env, async (db) => {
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
          return membership === undefined
            ? null
            : beginCalendarSync(db, owner, event.instanceId, new Date())
        }),
      )
      if (begun === null) return { status: 'not_member' as const }
      cursor = begun
      const source = await step.do('identify-calendar', () =>
        withDb(this.env, async (db) => {
          const result = await runExecutorForEnv(
            this.env,
            { tenant: owner.workspaceId, subject: owner.userId },
            (executor) =>
              makeGoogleCalendarReader(executor).getPrimaryCalendar(),
          )
          if (result.kind === 'sync_token_expired')
            throw new Error(
              'Google Calendar refused to identify the primary calendar.',
            )
          if (result.kind === 'needs_reconnect') return result
          const { id, key } = result.value
          const bound = await bindCalendarSource(
            db,
            owner,
            begun,
            key,
            new Date(),
          )
          return bound === null
            ? { kind: 'superseded' as const }
            : { kind: 'ok' as const, calendarId: id, cursor: bound }
        }),
      )
      if (source.kind === 'superseded') return { status: 'superseded' as const }
      if (source.kind === 'ok') cursor = source.cursor
      const members = await step.do('load-members', () =>
        withDb(this.env, (db) =>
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
              source.calendarId,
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
          withDb(this.env, async (db) => {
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
          source.calendarId,
          reset,
          members,
          step,
          'full-resync',
        )
      }
      if (result.kind === 'superseded') return { status: 'superseded' as const }
      if (result.kind === 'sync_token_expired') {
        throw new Error('Google Calendar refused a full synchronization.')
      }

      const completedCursor = cursor
      const status = result.kind === 'done' ? 'idle' : 'needs_reconnect'
      const terminal = result
      const applied = await step.do('finish', () =>
        withDb(this.env, (db) =>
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
    if (execution.isOk()) return execution.value

    const failedCursor = cursor
    logger.error('calendar_sync.failed', owner)
    if (failedCursor !== undefined) {
      await step.do('mark-failed', () =>
        withDb(this.env, (db) =>
          compareAndSetCalendarSync(db, owner, failedCursor, {
            status: 'failed',
            lastError: syncFailed,
          }),
        ),
      )
    }
    return { status: 'failed' as const }
  }

  private async syncPages(
    owner: CalendarSyncParams,
    calendarId: string,
    cursor: CalendarSourceCursor,
    members: readonly Member[],
    step: WorkflowStep,
    phase: 'sync' | 'full-resync',
  ): Promise<Exclude<PageResult, { kind: 'next' }>> {
    const membersByEmail = new Map(
      members.map((member) => [member.email.toLowerCase(), member]),
    )
    let pageToken: string | undefined
    for (let page = 1; ; page += 1) {
      const requestedPageToken = pageToken
      const result: PageResult = await step.do(`${phase}-page-${page}`, () =>
        withDb(this.env, async (db): Promise<PageResult> => {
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
                development: this.env.ENVIRONMENT === 'development',
              }).listEvents(calendarId, {
                ...search,
                pageToken: requestedPageToken,
              }),
          )
          if (result.kind !== 'ok') return result
          if (!(await calendarCursorMatches(db, owner, cursor)))
            return { kind: 'superseded' }

          const baseUrl = this.env.HELIX_URL
          if (baseUrl === undefined)
            throw new Error('Brain is missing HELIX_URL.')
          const brainLive = makeWebBrainLive({
            baseUrl,
            apiKey: this.env.HELIX_API_KEY,
            ai: this.env.AI,
            files: this.env.BRAIN_FILES,
          })
          const workspaceId = WorkspaceId.make(owner.workspaceId)
          const env = this.env
          const pageStatus = await Effect.runPromise(
            Effect.gen(function* () {
              const brain = yield* Brain
              for (const event of result.value.items) {
                if (
                  event.status !== 'cancelled' &&
                  startsBeforeWindow(event, cursor.windowStart)
                )
                  continue
                const plan = planMeeting(event, owner.userId, membersByEmail)
                const organizerEmail = event.organizer?.email?.toLowerCase()
                const organizerId =
                  event.organizer?.self === true
                    ? owner.userId
                    : organizerEmail === undefined
                      ? undefined
                      : membersByEmail.get(organizerEmail)?.id
                if (
                  plan.kind === 'skip' &&
                  plan.reason === 'too_many_members'
                ) {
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
                  organizer:
                    organizerId === undefined
                      ? undefined
                      : {
                          userId: organizerId,
                          confirmAttendees: async (
                            expectedCalendarKey,
                            eventId,
                            key,
                          ) => {
                            const checked = await Result.tryPromise(() =>
                              runExecutorForEnv(
                                env,
                                {
                                  tenant: owner.workspaceId,
                                  subject: organizerId,
                                },
                                (executor) =>
                                  Effect.gen(function* () {
                                    const reader =
                                      makeGoogleCalendarReader(executor)
                                    const organizerSource =
                                      yield* reader.getPrimaryCalendar()
                                    if (
                                      organizerSource.kind !== 'ok' ||
                                      organizerSource.value.key !==
                                        expectedCalendarKey
                                    )
                                      return null
                                    return yield* reader.getEvent(
                                      organizerSource.value.id,
                                      eventId,
                                    )
                                  }),
                              ),
                            )
                            if (checked.isErr()) return []
                            const invite = checked.value
                            if (
                              invite?.kind !== 'ok' ||
                              invite.value.organizer?.self !== true
                            )
                              return []
                            const confirmed = planMeeting(
                              invite.value,
                              organizerId,
                              membersByEmail,
                            )
                            return confirmed.kind === 'meeting' &&
                              confirmed.key === key
                              ? confirmed.memberUserIds
                              : []
                          },
                        },
                })
                if (outcome.kind === 'superseded') return outcome.kind
              }
              return 'processed'
            }).pipe(Effect.provide(brainLive)),
          )
          if (pageStatus === 'superseded') return { kind: pageStatus }
          const { nextPageToken, nextSyncToken } = result.value
          if (nextPageToken !== undefined)
            return { kind: 'next', pageToken: nextPageToken }
          if (nextSyncToken === undefined)
            throw new Error('Calendar returned no final sync token.')
          return { kind: 'done', syncToken: nextSyncToken }
        }),
      )
      if (result.kind !== 'next') return result
      pageToken = result.pageToken
    }
  }
}
