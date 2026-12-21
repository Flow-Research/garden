import { createHash } from 'node:crypto'
import { Effect, Option } from 'effect'
import {
  ConnectionName,
  ConnectionNotFoundError,
  CredentialResolutionError,
  IntegrationSlug,
  ToolAddress,
  ToolBlockedError,
  ToolInvocationError,
  ToolName,
  ToolResult,
  type ExecuteError,
  type Tool,
} from '@executor-js/sdk/core'
import { OpenApiInvocationError } from '@executor-js/plugin-openapi/core'
import { describe, expect, it, vi } from 'vitest'
import {
  callGoogleCalendarReadTool,
  findGoogleCalendar,
  makeGoogleCalendarReader,
} from './google-calendar-reader'

const integration = IntegrationSlug.make('google_calendar')
const connection = ConnectionName.make('calendar')
const calendarId = 'primary-owner@example.test'
const windowStart = '2026-09-07T12:00:00Z'
const tool = (
  name: string,
  owner: Tool['owner'] = 'user',
  toolIntegration = integration,
  toolConnection = connection,
): Tool => ({
  address: ToolAddress.make(
    `tools.${toolIntegration}.${owner}.${toolConnection}.${name}`,
  ),
  connection: toolConnection,
  description: '',
  integration: toolIntegration,
  name: ToolName.make(name),
  owner,
  pluginId: 'openapi',
})

const calendar = tool('calendar.calendars.get')
const list = tool('calendar.events.list')
const get = tool('calendar.events.get')
const insert = tool('calendar.events.insert')
const fakeExecutor = (
  execution: Effect.Effect<unknown, ExecuteError>,
  tools: readonly Tool[] = [calendar, list, get],
) => ({
  tools: { list: vi.fn(() => Effect.succeed(tools)) },
  execute: vi.fn(() => execution),
})

describe('Google Calendar reader', () => {
  it('resolves the primary alias to the provider calendar ID and a stored fingerprint', async () => {
    const executor = fakeExecutor(
      Effect.succeed(ToolResult.ok({ id: calendarId, summary: 'Ignored' })),
    )
    await expect(
      Effect.runPromise(
        makeGoogleCalendarReader(executor).getPrimaryCalendar(),
      ),
    ).resolves.toEqual({
      kind: 'ok',
      value: {
        id: calendarId,
        key: createHash('sha256').update(calendarId).digest('hex'),
      },
    })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(calendar.address, {
      calendarId: 'primary',
    })
  })

  it('refuses a write operation before looking up or executing any tool', async () => {
    const executor = fakeExecutor(Effect.succeed({}), [list, insert])
    await expect(
      Effect.runPromise(callGoogleCalendarReadTool(executor, insert.name, {})),
    ).rejects.toThrow('outside the read allow-list')
    expect(executor.tools.list).not.toHaveBeenCalled()
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('only uses personal Google Calendar tools and drops unused provider fields', async () => {
    const cancelled = { id: 'removed', status: 'cancelled' }
    const executor = fakeExecutor(
      Effect.succeed(
        ToolResult.ok({
          items: [{ ...cancelled, description: 'private description' }],
          nextPageToken: 'second',
        }),
      ),
      [
        tool(list.name, 'org'),
        tool(list.name, 'user', IntegrationSlug.make('different_integration')),
        list,
      ],
    )
    const outcome = await Effect.runPromise(
      makeGoogleCalendarReader(executor).listEvents(calendarId, {
        timeMin: windowStart,
      }),
    )
    expect(outcome).toEqual({
      kind: 'ok',
      value: { items: [cancelled], nextPageToken: 'second' },
    })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(list.address, {
      calendarId,
      singleEvents: true,
      maxResults: 250,
      timeMin: windowStart,
    })
  })

  it('preserves Calendar attachment file URLs for internal diagnostics', async () => {
    const attachment = {
      fileId: 'notes-file',
      fileUrl: 'https://calendar.example/event?usp=meet_tnfm_calendar',
      title: 'Calendar attachment',
      mimeType: 'application/vnd.google-apps.document',
    }
    const executor = fakeExecutor(
      Effect.succeed(
        ToolResult.ok({ items: [{ id: 'event', attachments: [attachment] }] }),
      ),
    )

    await expect(
      Effect.runPromise(
        makeGoogleCalendarReader(executor).listEvents(calendarId, {
          timeMin: windowStart,
        }),
      ),
    ).resolves.toMatchObject({
      value: { items: [{ attachments: [attachment] }] },
    })
  })

  it('uses the same base options for paged incremental reads', async () => {
    const executor = fakeExecutor(
      Effect.succeed(ToolResult.ok({ nextSyncToken: 'new' })),
    )
    const outcome = await Effect.runPromise(
      makeGoogleCalendarReader(executor).listEvents(calendarId, {
        pageToken: 'second',
        syncToken: 'old',
      }),
    )
    expect(outcome).toEqual({
      kind: 'ok',
      value: { items: [], nextSyncToken: 'new' },
    })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(list.address, {
      calendarId,
      singleEvents: true,
      maxResults: 250,
      pageToken: 'second',
      syncToken: 'old',
    })
  })

  it('reads guest list completeness and the organizer name from an event by ID', async () => {
    const event = {
      id: 'individual',
      start: { date: '2026-10-08' },
      organizer: {
        self: true,
        email: 'someone@example.test',
        displayName: 'Event organizer',
      },
      attendeesOmitted: true,
    }
    const executor = fakeExecutor(Effect.succeed(ToolResult.ok(event)))
    await expect(
      Effect.runPromise(
        makeGoogleCalendarReader(executor).getEvent(calendarId, event.id),
      ),
    ).resolves.toEqual({ kind: 'ok', value: event })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(get.address, {
      calendarId,
      eventId: event.id,
    })
  })

  it('reports a missing personal connection or a revoked grant', async () => {
    const disconnected = fakeExecutor(Effect.succeed({}), [
      tool(list.name, 'org'),
    ])
    const missing = fakeExecutor(
      Effect.fail(
        new ConnectionNotFoundError({
          owner: 'user',
          integration,
          name: connection,
        }),
      ),
    )
    const revoked = fakeExecutor(
      Effect.fail(
        new CredentialResolutionError({
          owner: 'user',
          integration,
          name: connection,
          message: 'Grant expired for private@example.test',
          reauthRequired: true,
        }),
      ),
    )
    const rejected = fakeExecutor(
      Effect.succeed(
        ToolResult.fail({
          code: 'connection_rejected',
          status: 401,
          message: 'Credential rejected',
        }),
      ),
    )
    for (const executor of [disconnected, missing, revoked, rejected]) {
      await expect(
        Effect.runPromise(
          makeGoogleCalendarReader(executor).listEvents(calendarId, {
            timeMin: windowStart,
          }),
        ),
      ).resolves.toEqual({ kind: 'needs_reconnect' })
    }
    expect(disconnected.execute).not.toHaveBeenCalled()
  })

  it('classifies HTTP 410 structurally for the full resync', async () => {
    const expired = fakeExecutor(
      Effect.succeed(
        ToolResult.fail({
          code: 'upstream_http_error',
          status: 410,
          message: 'Gone',
        }),
      ),
    )
    const unreadable = fakeExecutor(
      Effect.fail(
        new ToolInvocationError({
          address: list.address,
          message: 'OpenAPI request failed',
          cause: new OpenApiInvocationError({
            message: 'Failed to read response body',
            statusCode: Option.some(410),
          }),
        }),
      ),
    )
    for (const executor of [expired, unreadable]) {
      await expect(
        Effect.runPromise(
          makeGoogleCalendarReader(executor).listEvents(calendarId, {
            syncToken: 'old',
          }),
        ),
      ).resolves.toEqual({ kind: 'sync_token_expired' })
    }
  })

  it('fails recoverably without exposing provider response details', async () => {
    const executor = fakeExecutor(
      Effect.succeed(
        ToolResult.fail({
          code: 'upstream_http_error',
          status: 503,
          message: 'Request failed for private@example.test',
        }),
      ),
    )
    await expect(
      Effect.runPromise(
        makeGoogleCalendarReader(executor).listEvents(calendarId, {
          timeMin: windowStart,
        }),
      ),
    ).rejects.toMatchObject({
      name: 'GoogleCalendarReadError',
      message: 'Google Calendar request failed.',
    })
  })

  it('reports a blocked tool and rejects invalid provider payloads', async () => {
    const blocked = fakeExecutor(
      Effect.fail(
        new ToolBlockedError({ address: list.address, pattern: '**' }),
      ),
    )
    const malformed = fakeExecutor(
      Effect.succeed(ToolResult.ok({ items: [{ id: 3 }] })),
    )
    await expect(
      Effect.runPromise(
        makeGoogleCalendarReader(blocked).listEvents(calendarId, {
          timeMin: windowStart,
        }),
      ),
    ).resolves.toEqual({ kind: 'access_denied' })
    await expect(
      Effect.runPromise(
        makeGoogleCalendarReader(malformed).listEvents(calendarId, {
          timeMin: windowStart,
        }),
      ),
    ).rejects.toThrow('Google Calendar returned an unexpected response.')
  })

  it.each([
    [404, 'notFound', { kind: 'not_found' }],
    [403, 'forbidden', { kind: 'access_denied' }],
    [403, 'rateLimitExceeded', undefined],
    [403, 'quotaExceeded', undefined],
    [429, 'rateLimitExceeded', undefined],
  ])(
    'separates permanent from temporary errors: %s %s',
    async (status, reason, expected) => {
      const executor = fakeExecutor(
        Effect.succeed(
          ToolResult.fail({
            code:
              status === 403 ? 'connection_rejected' : 'upstream_http_error',
            status,
            message: 'Refused',
            details: {
              upstream: { details: { error: { errors: [{ reason }] } } },
            },
          }),
        ),
      )
      const outcome = Effect.runPromise(
        makeGoogleCalendarReader(executor).getEvent(calendarId, 'event'),
      )
      await (expected === undefined
        ? expect(outcome).rejects.toThrow('Google Calendar request failed.')
        : expect(outcome).resolves.toEqual(expected))
    },
  )

  describe('with several connections', () => {
    const hash = (id: string) => createHash('sha256').update(id).digest('hex')
    const tools = ['work', 'home'].flatMap((name) =>
      [calendar, list].map((base) =>
        tool(base.name, 'user', integration, ConnectionName.make(name)),
      ),
    )
    const executorFor = (broken?: string, status = 401) => ({
      tools: { list: vi.fn(() => Effect.succeed(tools)) },
      execute: vi.fn((address: ToolAddress, _args: unknown) => {
        const name = String(address).includes('.work.') ? 'work' : 'home'
        return Effect.succeed(
          name === broken
            ? ToolResult.fail({
                code: 'connection_rejected',
                status,
                message: 'Rejected',
              })
            : ToolResult.ok({ id: name, nextSyncToken: 'next' }),
        )
      }),
    })
    const find = (key: string | null, broken?: string, status?: number) =>
      Effect.runPromise(findGoogleCalendar(executorFor(broken, status), key))

    it('keeps the known calendar whatever the tool order', async () => {
      for (const connection of ['home', 'work']) {
        const value = { id: connection, key: hash(connection), connection }
        await expect(find(value.key)).resolves.toEqual({ kind: 'ok', value })
      }
      await expect(find(null)).resolves.toMatchObject({
        value: { connection: 'home' },
      })
      await expect(find(null, 'home')).resolves.toMatchObject({
        value: { connection: 'work' },
      })
      await expect(find(hash('replaced'))).resolves.toMatchObject({
        value: { connection: 'home' },
      })
    })

    it('asks to reconnect instead of switching calendars', async () => {
      await expect(find(hash('work'), 'work')).resolves.toEqual({
        kind: 'needs_reconnect',
      })
    })

    it('finds the known calendar past a connection that fails to read', async () => {
      await expect(find(hash('work'), 'home', 500)).resolves.toMatchObject({
        value: { connection: 'work' },
      })
    })

    it.each([hash('home'), hash('replaced'), null])(
      'fails instead of switching calendars when a read fails: %s',
      async (key) => {
        await expect(find(key, 'home', 500)).rejects.toThrow(
          'Google Calendar request failed.',
        )
      },
    )

    it('reads events through the chosen connection', async () => {
      const executor = executorFor()
      await Effect.runPromise(
        makeGoogleCalendarReader(executor, { connection: 'home' }).listEvents(
          'home',
          { timeMin: windowStart },
        ),
      )
      expect(executor.execute).toHaveBeenCalledExactlyOnceWith(
        tools[3]?.address,
        expect.anything(),
      )
    })
  })
})
