import { Effect, Option, Result, Schema } from 'effect'
import {
  ConnectionNotFoundError,
  CredentialResolutionError,
  ElicitationDeclinedError,
  IntegrationSlug,
  isToolResult,
  ToolBlockedError,
  ToolInvocationError,
  ToolNotFoundError,
  type ToolError,
} from '@executor-js/sdk/core'
import { OpenApiInvocationError } from '@executor-js/plugin-openapi/core'
import { createGardenLogger } from '@garden/observability/logger'
import { z } from 'zod'
import type { GardenExecutor } from './executor-runtime'

const integration = IntegrationSlug.make('google_calendar')
const calendarTool = 'calendar.calendars.get'
const listTool = 'calendar.events.list'
const getTool = 'calendar.events.get'
const logger = createGardenLogger({
  service: 'garden-web',
  component: 'google-calendar-reader',
})
let loggedCalendarTools = false

const eventTimeSchema = z.object({
  dateTime: z.iso.datetime({ offset: true }).optional(),
  date: z.iso.date().optional(),
})

const eventSchema = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  iCalUID: z.string().min(1).optional(),
  eventType: z.string().optional(),
  summary: z.string().optional(),
  start: eventTimeSchema.optional(),
  end: eventTimeSchema.optional(),
  originalStartTime: eventTimeSchema.optional(),
  recurringEventId: z.string().optional(),
  guestsCanSeeOtherGuests: z.boolean().optional(),
  attendeesOmitted: z.boolean().optional(),
  organizer: z
    .object({
      email: z.string().optional(),
      displayName: z.string().optional(),
      self: z.boolean().optional(),
    })
    .optional(),
  attendees: z
    .array(
      z.object({
        email: z.string().optional(),
        displayName: z.string().optional(),
        responseStatus: z.string().optional(),
        self: z.boolean().optional(),
        resource: z.boolean().optional(),
      }),
    )
    .optional(),
  attachments: z
    .array(
      z.object({
        fileId: z.string().optional(),
        fileUrl: z.string().optional(),
        title: z.string().optional(),
        mimeType: z.string().optional(),
      }),
    )
    .optional(),
})

const pageSchema = z.object({
  items: z.array(eventSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
  nextSyncToken: z.string().min(1).optional(),
})

const calendarSchema = z.object({ id: z.string().min(1) })

/**
 * One page is written inside one Workflow step, which Cloudflare stops after
 * 10 minutes. garden-dev measured about 2.2 seconds per written event (250
 * events took 8 to 10 minutes on 24 Dec 2026), so 50 events keep a step near
 * 2 minutes.
 */
export const calendarPageSize = 50

export type GoogleCalendarEvent = z.output<typeof eventSchema>
export type GoogleCalendarPage = z.output<typeof pageSchema>
export type GoogleCalendarCursor = { readonly pageToken?: string } & (
  | { readonly syncToken: string; readonly timeMin?: never }
  | { readonly timeMin: string; readonly syncToken?: never }
)

export class GoogleCalendarReadError extends Schema.Error<GoogleCalendarReadError>(
  'GoogleCalendarReadError',
)({ message: Schema.String }) {}

export type CalendarReadOutcome<A> =
  | { readonly kind: 'ok'; readonly value: A }
  | { readonly kind: 'needs_reconnect' }
  | { readonly kind: 'sync_token_expired' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'access_denied' }

type CalendarExecutor = Pick<GardenExecutor, 'execute'> & {
  readonly tools: Pick<GardenExecutor['tools'], 'list'>
}

const needsReconnect = { kind: 'needs_reconnect' } as const
const notFound = { kind: 'not_found' } as const
const accessDenied = { kind: 'access_denied' } as const
const syncTokenExpired = { kind: 'sync_token_expired' } as const
const failed = (message: string) =>
  Effect.fail(new GoogleCalendarReadError({ message }))

const mapExecuteError = (
  error: unknown,
): Effect.Effect<CalendarReadOutcome<never>, GoogleCalendarReadError> => {
  if (
    error instanceof ConnectionNotFoundError ||
    error instanceof ElicitationDeclinedError ||
    (error instanceof CredentialResolutionError && error.reauthRequired)
  ) {
    return Effect.succeed(needsReconnect)
  }
  if (error instanceof ToolBlockedError || error instanceof ToolNotFoundError) {
    return Effect.succeed(accessDenied)
  }
  if (
    error instanceof ToolInvocationError &&
    error.cause instanceof OpenApiInvocationError &&
    Option.getOrUndefined(error.cause.statusCode) === 410
  ) {
    return Effect.succeed(syncTokenExpired)
  }
  return failed('Google Calendar request failed.')
}

const mapProviderError = (
  error: ToolError,
): Effect.Effect<CalendarReadOutcome<never>, GoogleCalendarReadError> => {
  if (error.status === 410) return Effect.succeed(syncTokenExpired)
  if (
    error.code === 'oauth_connection_missing' ||
    error.code === 'oauth_scope_insufficient' ||
    (error.code === 'connection_rejected' && error.status === 401)
  ) {
    return Effect.succeed(needsReconnect)
  }
  if (error.status === 404) return Effect.succeed(notFound)
  // Google also reports exhausted quotas as 403, and those clear by themselves.
  // https://developers.google.com/workspace/calendar/api/guides/errors
  if (
    error.status === 403 &&
    !/LimitExceeded|quotaExceeded/.test(JSON.stringify(error.details) ?? '')
  ) {
    return Effect.succeed(accessDenied)
  }
  return failed('Google Calendar request failed.')
}

const unwrapEnvelope = (
  value: unknown,
): Effect.Effect<CalendarReadOutcome<unknown>, GoogleCalendarReadError> => {
  if (isToolResult(value)) {
    return value.ok
      ? Effect.succeed({ kind: 'ok', value: value.data })
      : mapProviderError(value.error)
  }
  if (value && typeof value === 'object' && 'ok' in value) {
    return failed('Google Calendar returned an invalid tool result.')
  }
  return Effect.succeed({ kind: 'ok', value })
}

const listCalendarTools = (executor: CalendarExecutor) =>
  executor.tools
    .list({ integration, owner: 'user', includeBlocked: true })
    .pipe(
      Effect.map((tools) =>
        tools.filter(
          (tool) => tool.integration === integration && tool.owner === 'user',
        ),
      ),
      Effect.mapError(
        () =>
          new GoogleCalendarReadError({
            message: 'Google Calendar tools could not be listed.',
          }),
      ),
    )

type ReaderOptions = {
  /** Limits reads to one of the member's Calendar connections. */
  readonly connection?: string
  readonly development?: boolean
}

/** Runs only the approved read operations on a member's Calendar connection. */
export const callGoogleCalendarReadTool = Effect.fn('GoogleCalendar.read')(
  function* (
    executor: CalendarExecutor,
    toolName: string,
    args: unknown,
    { connection, development = false }: ReaderOptions = {},
  ) {
    if (
      toolName !== calendarTool &&
      toolName !== listTool &&
      toolName !== getTool
    ) {
      return yield* failed(
        'Google Calendar operation is outside the read allow-list.',
      )
    }
    const calendarTools = (yield* listCalendarTools(executor)).filter(
      (tool) =>
        connection === undefined || String(tool.connection) === connection,
    )
    if (development && !loggedCalendarTools && calendarTools.length > 0) {
      loggedCalendarTools = true
      logger.info('calendar_sync.executor_tools', {
        toolNames: [
          ...new Set(calendarTools.map((tool) => String(tool.name))),
        ].sort(),
      })
    }
    if (calendarTools.length === 0) return needsReconnect
    const tool = calendarTools.find((tool) => String(tool.name) === toolName)
    if (!tool) return accessDenied
    return yield* executor.execute(tool.address, args).pipe(
      Effect.matchEffect({
        onFailure: mapExecuteError,
        onSuccess: unwrapEnvelope,
      }),
    )
  },
)

/** Resolves the primary Calendar and reads its events via a member-scoped Executor session. */
export function makeGoogleCalendarReader(
  executor: CalendarExecutor,
  options: ReaderOptions = {},
) {
  const read = <T extends z.ZodType>(name: string, args: unknown, schema: T) =>
    Effect.gen(function* () {
      const outcome = yield* callGoogleCalendarReadTool(
        executor,
        name,
        args,
        options,
      )
      if (outcome.kind !== 'ok') return outcome
      const parsed = schema.safeParse(outcome.value)
      if (!parsed.success) {
        return yield* failed('Google Calendar returned an unexpected response.')
      }
      return { kind: 'ok', value: parsed.data } as const
    })

  return {
    getPrimaryCalendar: () =>
      Effect.gen(function* () {
        const outcome = yield* read(
          calendarTool,
          { calendarId: 'primary' },
          calendarSchema,
        )
        if (outcome.kind !== 'ok') return outcome
        const { id } = outcome.value
        const digest = yield* Effect.tryPromise({
          try: () =>
            crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)),
          catch: () =>
            new GoogleCalendarReadError({
              message: 'Google Calendar ID could not be hashed.',
            }),
        })
        const key = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('')
        return { kind: 'ok', value: { id, key } } as const
      }),
    listEvents: (calendarId: string, cursor: GoogleCalendarCursor) =>
      read(
        listTool,
        {
          calendarId,
          singleEvents: true,
          maxResults: calendarPageSize,
          ...(cursor.pageToken === undefined
            ? {}
            : { pageToken: cursor.pageToken }),
          ...(cursor.syncToken === undefined
            ? { timeMin: cursor.timeMin }
            : { syncToken: cursor.syncToken }),
        },
        pageSchema,
      ),
    getEvent: (calendarId: string, eventId: string) =>
      read(getTool, { calendarId, eventId }, eventSchema),
  }
}

/**
 * Finds the member's connection to a known calendar. An unknown or replaced
 * calendar resolves to the first connection by name. When a connection cannot
 * be read, it may be the known one, so the search checks the rest and then
 * reports that instead of moving to another calendar.
 */
export const findGoogleCalendar = Effect.fn('GoogleCalendar.find')(function* (
  executor: CalendarExecutor,
  calendarKey: string | null,
) {
  const tools = yield* listCalendarTools(executor)
  const connections = [
    ...new Set(tools.map((tool) => String(tool.connection))),
  ].sort()
  const readable: { id: string; key: string; connection: string }[] = []
  const unreadable: CalendarReadOutcome<never>[] = []
  const failures: GoogleCalendarReadError[] = []
  for (const connection of connections) {
    const read = yield* Effect.result(
      makeGoogleCalendarReader(executor, { connection }).getPrimaryCalendar(),
    )
    if (Result.isFailure(read)) {
      failures.push(read.failure)
      continue
    }
    const outcome = read.success
    if (outcome.kind !== 'ok') {
      unreadable.push(outcome)
      continue
    }
    const calendar = { ...outcome.value, connection }
    if (calendar.key === calendarKey)
      return { kind: 'ok', value: calendar } as const
    readable.push(calendar)
  }
  const [failure] = failures
  if (failure !== undefined) return yield* failure
  const [first] = readable
  if (first !== undefined && (calendarKey === null || unreadable.length === 0))
    return { kind: 'ok', value: first } as const
  return unreadable[0] ?? needsReconnect
})
