import { randomUUID } from 'node:crypto'
import {
  account,
  calendarEventLink,
  calendarSyncState,
  meetingExtraction,
  meetingNotes,
  member,
  organization,
  user,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect, Layer } from 'effect'
import { Brain } from '@garden/brain/services/brain'
import { BrainItem, ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { GoogleDriveReadError } from '@/lib/server/google-drive-reader'
import type { readMeetingNotes as readMeetingNotesEffect } from '@/lib/server/meeting-source/read-notes'
import type * as Notes from '@/lib/server/meeting-source/notes'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { CalendarSyncWorkflow } from './calendar-sync-workflow'
import type { AppEnv } from '@/lib/server/env'
import type * as ExpireAccess from '@/lib/server/meeting-source/expire-access'
import type {
  CalendarReadOutcome,
  GoogleCalendarCursor,
  GoogleCalendarEvent,
  GoogleCalendarPage,
} from '@/lib/server/google-calendar-reader'
import {
  finishNotesRefresh,
  notesScopeFor,
  scheduleCalendarSyncs,
  scheduleMeetingAccessExpiry,
  startCalendarSync,
  type NotesScope,
} from '@/lib/server/meeting-source/schedule'
import type { writeMeeting as writeMeetingEffect } from '@/lib/server/meeting-source/write-meeting'
import {
  beginCalendarSync,
  calendarWindowStart,
  bindCalendarSource,
  compareAndSetCalendarSync,
} from '@/lib/server/meeting-source/sync-state'

const reader = vi.hoisted(() =>
  vi.fn<
    (
      calendarId: string,
      cursor: GoogleCalendarCursor,
    ) => Effect.Effect<CalendarReadOutcome<GoogleCalendarPage>>
  >(),
)
const writeMeeting = vi.hoisted(() =>
  vi.fn<
    (
      input: Parameters<typeof writeMeetingEffect>[0],
    ) => Effect.Effect<{ kind: 'processed' | 'superseded' }>
  >(() => Effect.succeed({ kind: 'processed' })),
)
const expireMeetingAccess = vi.hoisted(() => vi.fn(() => Effect.void))
const notesReader = vi.hoisted(() => vi.fn<typeof readMeetingNotesEffect>())
const notesWriter = vi.hoisted(() => vi.fn<typeof Notes.saveMeetingNotes>())
const readMeeting = vi.hoisted(() =>
  vi.fn<typeof Brain.Service.readNoteByCanonicalKey>(),
)
const readDocument = vi.hoisted(() =>
  vi.fn<typeof Brain.Service.readNoteByCanonicalKey>(),
)
const getEvent = vi.hoisted(() =>
  vi.fn<
    (
      calendarId: string,
      id: string,
    ) => Effect.Effect<CalendarReadOutcome<GoogleCalendarEvent>, Error>
  >(),
)
const getPrimaryCalendar = vi.hoisted(() =>
  vi.fn<
    () => Effect.Effect<
      CalendarReadOutcome<{ id: string; key: string; connection: string }>,
      Error
    >
  >(),
)
const processExtraction = vi.hoisted(() =>
  vi.fn<(input: { row: { fileId: string } }) => Promise<unknown>>(),
)

vi.mock('cloudflare:workers', () => ({ WorkflowEntrypoint: class {} }))
vi.mock('@/lib/server/executor-runtime', () => ({
  runExecutorForEnv: (
    _env: unknown,
    _identity: unknown,
    program: () => Effect.Effect<unknown>,
  ) => Effect.runPromise(program()),
}))
vi.mock('@/lib/server/google-calendar-reader', () => ({
  findGoogleCalendar: getPrimaryCalendar,
  makeGoogleCalendarReader: () => ({
    listEvents: reader,
    getEvent,
  }),
}))
vi.mock('@/lib/server/meeting-source/write-meeting', () => ({
  writeMeeting,
}))
vi.mock('@/lib/server/meeting-source/read-notes', () => ({
  readMeetingNotes: notesReader,
}))
vi.mock('@/lib/server/meeting-source/process-extraction', () => ({
  processMeetingExtraction: processExtraction,
}))
vi.mock('@/lib/server/meeting-source/notes', async (importOriginal) => ({
  ...(await importOriginal<typeof Notes>()),
  saveMeetingNotes: notesWriter,
}))
vi.mock(
  '@/lib/server/meeting-source/expire-access',
  async (importOriginal) => ({
    ...(await importOriginal<typeof ExpireAccess>()),
    expireMeetingAccess,
  }),
)
vi.mock('@garden/brain/services/web', () => ({
  makeWebBrainLive: () =>
    Layer.mock(Brain, {
      readNoteByCanonicalKey: (input) =>
        input.type === 'meeting' ? readMeeting(input) : readDocument(input),
    }),
}))

let database: TestDb
let workspaceId: string
let userId: string
const primary = {
  id: 'primary-owner@example.test',
  key: 'a'.repeat(64),
  connection: 'primary',
}
const getInstance = vi.fn()

beforeAll(async () => {
  database = await startTestDb()
})
afterAll(async () => {
  await database?.cleanup()
})
beforeEach(async () => {
  vi.clearAllMocks()
  // clearAllMocks keeps implementations a test installed.
  for (const mock of [
    reader,
    getInstance,
    getEvent,
    readMeeting,
    readDocument,
    notesReader,
    notesWriter,
    processExtraction,
  ])
    mock.mockReset()
  getPrimaryCalendar.mockReturnValue(
    Effect.succeed({ kind: 'ok', value: primary }),
  )
  workspaceId = randomUUID()
  userId = randomUUID()
  await database.db
    .insert(organization)
    .values({ id: workspaceId, name: 'Workspace', slug: workspaceId })
  await database.db
    .insert(user)
    .values({ id: userId, name: 'Member', email: `${userId}@example.test` })
  await database.db
    .insert(member)
    .values({ userId, organizationId: workspaceId })
})

const savedWindow = new Date('2026-01-01T00:00:00.000Z')

function state() {
  return database.db.query.calendarSyncState.findFirst({
    where: and(
      eq(calendarSyncState.workspaceId, workspaceId),
      eq(calendarSyncState.userId, userId),
    ),
  })
}

async function runWorkflow(
  observe?: (name: string, result: unknown) => void | Promise<void>,
  delivery: { notes?: NotesScope; scheduledTime?: number } = {},
  instanceId = 'calendar-run',
) {
  const workflow = Object.create(CalendarSyncWorkflow.prototype) as {
    env: Pick<AppEnv, 'HELIX_URL'> & {
      HYPERDRIVE: { connectionString: string }
      CALENDAR_SYNC_WORKFLOW: { get: typeof getInstance }
    }
    run: (
      event: {
        instanceId: string
        timestamp: Date
        payload: { workspaceId: string; userId: string; notes?: NotesScope }
      },
      step: {
        do: <T>(
          name: string,
          run: (ctx: {
            attempt: number
            config: { retries: { limit: number } }
          }) => Promise<T>,
        ) => Promise<T>
      },
    ) => Promise<{ status: string }>
  }
  workflow.env = {
    HELIX_URL: 'http://unused.test',
    HYPERDRIVE: { connectionString: database.databaseUrl },
    CALENDAR_SYNC_WORKFLOW: { get: getInstance },
  }
  return workflow.run(
    {
      instanceId,
      timestamp: new Date(),
      payload: { workspaceId, userId, ...delivery },
    },
    {
      do: async (name, run) => {
        const result = structuredClone(
          await run({ attempt: 1, config: { retries: { limit: 0 } } }),
        )
        await observe?.(name, result)
        return result
      },
    },
  )
}

const page = (value: GoogleCalendarPage) =>
  Effect.succeed({ kind: 'ok' as const, value })
const seedCursor = (
  syncToken: string,
  calendarKey: string | null = primary.key,
) =>
  database.db.insert(calendarSyncState).values({
    workspaceId,
    userId,
    calendarKey,
    syncToken,
    windowStart: savedWindow,
  })

const savedModifiedTime = '2026-12-01T10:00:00Z'

const notesRows = (fileIds: readonly string[], occurredAt = new Date()) =>
  fileIds.map((fileId) => ({
    workspaceId,
    meetingKey: `gcal:${fileId}`,
    fileId,
    leadUserId: userId,
    organizerUserId: userId,
    calendarKey: primary.key,
    googleEventId: fileId,
    occurredAt,
    modifiedTime: savedModifiedTime,
  }))

/** Serves each notes row a lead copy that attaches its file, and its Meeting. */
function mockNotesSources(audience = [userId]) {
  getEvent.mockImplementation((_calendar, id) =>
    Effect.succeed({
      kind: 'ok',
      value: {
        id,
        iCalUID: id,
        start: { date: '2026-12-10' },
        organizer: { email: `${userId}@example.test`, self: true },
        attachments: [
          {
            fileId: id,
            title: 'Test - Notes by Gemini',
            mimeType: 'application/vnd.google-apps.document',
          },
        ],
      },
    }),
  )
  readMeeting.mockImplementation(({ key }) =>
    Effect.succeed(
      new BrainItem({
        id: ItemId.make(key),
        tenantId: WorkspaceId.make(workspaceId),
        kind: Kind.make('note'),
        type: 'meeting',
        label: 'Test',
        indexed: false,
        scope: { kind: 'org' },
        attendeeUserIds: audience,
        origin: {
          actor: { _tag: 'Human', userId },
          at: DateTime.makeUnsafe('2026-12-10'),
        },
      }),
    ),
  )
}

/** An unfilled placeholder unless `values` fill it. */
const notesDocument = (
  values: Partial<ConstructorParameters<typeof BrainItem>[0]> = {},
) =>
  new BrainItem({
    id: ItemId.make('notes'),
    tenantId: WorkspaceId.make(workspaceId),
    kind: Kind.make('note'),
    type: 'document',
    label: 'Meeting notes',
    body: '',
    indexed: false,
    scope: { kind: 'members', userIds: [userId] },
    origin: {
      actor: { _tag: 'Human', userId },
      at: DateTime.makeUnsafe('2026-12-10'),
    },
    ...values,
  })

const exportedNotes = {
  kind: 'notes' as const,
  name: 'Private title',
  text: 'Private notes',
  modifiedTime: '2026-12-10T10:00:00Z',
}

async function claim(runId: string, now: Date, endedRunId?: string) {
  const cursor = await beginCalendarSync(
    database.db,
    { workspaceId, userId },
    runId,
    now,
    endedRunId ?? null,
  )
  if (cursor === null) throw new Error(`${runId} could not claim the calendar`)
  return cursor
}

describe('Calendar sync', () => {
  it('continues to the next extraction document when one document step fails', async () => {
    await seedCursor('previous')
    reader.mockReturnValueOnce(
      page({ items: [], nextSyncToken: 'saved-token' }),
    )
    const ids = ['extraction-bad', 'extraction-good']
    const rows = notesRows(ids).map((row) => ({
      ...row,
      occurredAt: null,
      modifiedTime: null,
    }))
    await database.db.insert(meetingNotes).values(rows)
    await database.db.insert(meetingExtraction).values(
      ids.map((fileId, index) => ({
        workspaceId,
        fileId,
        contentHash: fileId,
        createdAt: new Date(Date.UTC(2026, 0, index + 1)),
      })),
    )
    processExtraction.mockImplementation(async ({ row }) => {
      if (row.fileId === 'extraction-bad') throw new Error('Document failed')
      return { findings: 1, submitted: 1 }
    })
    const steps: string[] = []
    await expect(
      runWorkflow((name) => {
        if (name.startsWith('meeting-extraction-')) steps.push(name)
      }),
    ).resolves.toEqual({ status: 'idle' })
    expect(
      processExtraction.mock.calls.map(([input]) => input.row.fileId),
    ).toEqual(ids)
    expect(steps).toHaveLength(1)
    expect(await state()).toMatchObject({
      status: 'idle',
      syncToken: 'saved-token',
    })
  })

  it.each(['missing', 'placeholder'] as const)(
    'finishes Calendar before notes and keeps its token after failure with a %s Document',
    async (documentKind) => {
      await seedCursor('previous')
      reader.mockReturnValueOnce(
        page({ items: [], nextSyncToken: 'saved-token' }),
      )
      await database.db
        .insert(meetingNotes)
        .values([
          ...notesRows(['bad', 'good']),
          ...notesRows(
            ['old'],
            new Date(calendarWindowStart(new Date()).getTime() - 1),
          ),
        ])
      mockNotesSources()
      readDocument.mockReturnValue(
        Effect.succeed(documentKind === 'missing' ? null : notesDocument()),
      )
      notesReader.mockImplementation((_env, input) =>
        Effect.promise(async () => {
          expect(await state()).toMatchObject({
            status: 'idle',
            syncToken: 'saved-token',
          })
          expect(input.memberIds).toEqual([userId])
          expect(input.lastModifiedTime).toBeNull()
          return input.fileId
        }).pipe(
          Effect.flatMap((id) =>
            id === 'bad'
              ? Effect.fail(
                  new GoogleDriveReadError({ message: 'Temporary failure.' }),
                )
              : Effect.succeed({ ...exportedNotes, memberId: userId }),
          ),
        ),
      )
      notesWriter.mockReturnValue(Effect.succeed({ kind: 'saved' }))
      const persisted: unknown[] = []
      await expect(
        runWorkflow((name, result) => {
          if (name.startsWith('notes-')) persisted.push(result)
        }),
      ).resolves.toEqual({ status: 'idle' })
      expect(notesReader).toHaveBeenCalledTimes(2)
      expect(notesWriter).toHaveBeenCalledTimes(1)
      expect(await state()).toMatchObject({
        status: 'idle',
        syncToken: 'saved-token',
      })
      expect(JSON.stringify(persisted)).not.toMatch(/Private|@example/)
    },
  )

  it('continues after a failed notes page with rows that saves moved out of scope', async () => {
    await seedCursor('previous')
    reader.mockReturnValueOnce(
      page({ items: [], nextSyncToken: 'saved-token' }),
    )
    // `bad` sorts first, so it fails the first full page and one row is left.
    // Unsaved rows from ten hours ago leave the `fresh` scope once saved.
    const good = Array.from(
      { length: 50 },
      (_, index) => `good-${String(index).padStart(2, '0')}`,
    )
    await database.db
      .insert(meetingNotes)
      .values(
        notesRows(
          ['bad', ...good],
          new Date(Date.now() - 10 * 60 * 60 * 1000),
        ).map((row) => ({ ...row, modifiedTime: null })),
      )
    mockNotesSources()
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockImplementation((_env, input) =>
      input.fileId === 'bad'
        ? Effect.fail(
            new GoogleDriveReadError({ message: 'Temporary failure.' }),
          )
        : Effect.succeed({ ...exportedNotes, memberId: userId }),
    )
    notesWriter.mockImplementation((_env, input) =>
      Effect.promise(() =>
        database.db
          .update(meetingNotes)
          .set({ modifiedTime: savedModifiedTime })
          .where(eq(meetingNotes.fileId, input.row.fileId)),
      ).pipe(Effect.as({ kind: 'saved' as const })),
    )
    const steps = new Map<string, unknown>()

    await expect(
      runWorkflow(
        (name, result) => {
          if (name.startsWith('notes-') || name === 'publish-meeting-approvals')
            steps.set(name, result)
        },
        { notes: 'fresh' },
      ),
    ).resolves.toEqual({ status: 'idle' })
    expect(notesWriter).toHaveBeenCalledTimes(50)
    expect(notesWriter).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        row: expect.objectContaining({ fileId: 'good-49' }),
      }),
    )
    expect(steps.get('notes-page-0-keys')).toHaveLength(50)
    expect(steps.get('notes-page-1-keys')).toEqual([
      { meetingKey: 'gcal:good-49', fileId: 'good-49' },
    ])
    expect(steps.has('publish-meeting-approvals')).toBe(true)
    expect(JSON.stringify([...steps])).not.toMatch(/Private|@example/)
  })

  it('keeps every selected key when an earlier row enters scope between reads', async () => {
    await seedCursor('previous')
    reader.mockReturnValueOnce(page({ items: [], nextSyncToken: 'next' }))
    const keys = Array.from(
      { length: 51 },
      (_, i) => `note-${String(i).padStart(2, '0')}`,
    )
    await database.db.insert(meetingNotes).values(notesRows(keys))
    mockNotesSources()
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockReturnValue(Effect.succeed({ kind: 'unchanged' }))
    await runWorkflow(
      async (name) => {
        if (name === 'notes-page-0-keys') {
          await database.db.insert(meetingNotes).values(notesRows(['earlier']))
        }
      },
      { notes: 'fresh' },
    )
    expect(getEvent.mock.calls.map(([, id]) => id)).toEqual(keys)
  })

  it.each([
    ['fresh', ['live', 'unsaved-today']],
    [
      'week',
      ['live', 'saved-today', 'unsaved-today', 'unsaved-yesterday', 'upcoming'],
    ],
    [
      'all',
      [
        'live',
        'saved-old',
        'saved-today',
        'unsaved-today',
        'unsaved-yesterday',
        'upcoming',
      ],
    ],
  ] as const)('checks %s notes rows', async (scope, checked) => {
    await seedCursor('previous')
    reader.mockReturnValueOnce(
      page({ items: [], nextSyncToken: 'saved-token' }),
    )
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 60 * 60 * 1000)
    const rows = (
      [
        ['live', hoursAgo(2), savedModifiedTime],
        ['saved-today', hoursAgo(10), savedModifiedTime],
        ['unsaved-today', hoursAgo(10), null],
        ['unsaved-yesterday', hoursAgo(30), null],
        ['saved-old', hoursAgo(10 * 24), savedModifiedTime],
        ['upcoming', hoursAgo(-2), null],
      ] as const
    ).flatMap(([fileId, occurredAt, modifiedTime]) =>
      notesRows([fileId], occurredAt).map((row) => ({ ...row, modifiedTime })),
    )
    await database.db.insert(meetingNotes).values(rows)
    mockNotesSources()
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockReturnValue(Effect.succeed({ kind: 'unchanged' }))

    await expect(runWorkflow(undefined, { notes: scope })).resolves.toEqual({
      status: 'idle',
    })
    expect(getEvent.mock.calls.map(([, id]) => id).sort()).toEqual(checked)
    expect(await state()).toMatchObject({
      status: 'idle',
      syncToken: 'saved-token',
    })
  })

  it.each([
    ['names', '2026-12-01T10:00:00.000Z', savedModifiedTime],
    ['does not name', '2026-12-05T10:00:00Z', null],
  ] as const)(
    'skips export only when the checkpoint %s the saved body version',
    async (_case, bodyVersion, lastModifiedTime) => {
      await seedCursor('previous')
      reader.mockReturnValueOnce(
        page({ items: [], nextSyncToken: 'saved-token' }),
      )
      await database.db.insert(meetingNotes).values(notesRows(['notes']))
      mockNotesSources()
      readDocument.mockReturnValue(
        Effect.succeed(
          notesDocument({
            label: 'Planning - Notes by Gemini',
            body: 'Saved notes',
            occurredAt: DateTime.makeUnsafe(bodyVersion),
          }),
        ),
      )
      notesReader.mockReturnValue(Effect.succeed({ kind: 'unchanged' }))

      await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
      expect(notesReader).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ lastModifiedTime }),
      )
    },
  )

  it.each([
    {
      reason: 'drive_unavailable',
      level: 'warn',
      arrange: () =>
        notesReader.mockReturnValue(Effect.succeed({ kind: 'unavailable' })),
    },
    {
      reason: 'unchanged',
      level: 'info',
      arrange: () =>
        notesReader.mockReturnValue(Effect.succeed({ kind: 'unchanged' })),
    },
    {
      reason: 'reader_ineligible',
      level: 'info',
      arrange: () => {
        notesReader.mockReturnValue(
          Effect.succeed({ ...exportedNotes, memberId: userId }),
        )
        notesWriter.mockReturnValue(
          Effect.succeed({ kind: 'skipped', reason: 'reader_ineligible' }),
        )
      },
    },
    {
      reason: 'organizer_changed',
      level: 'info',
      arrange: () =>
        getEvent.mockImplementation((_calendar, id) =>
          Effect.succeed({
            kind: 'ok',
            value: {
              id,
              iCalUID: id,
              start: { date: '2026-12-10' },
              organizer: { email: 'another@example.test' },
              attendees: [{ email: `${userId}@example.test`, self: true }],
              attachments: [
                {
                  fileId: id,
                  title: 'Test - Notes by Gemini',
                  mimeType: 'application/vnd.google-apps.document',
                },
              ],
            },
          }),
        ),
    },
    {
      reason: 'attachment_removed',
      level: 'info',
      arrange: () =>
        getEvent.mockImplementation((_calendar, id) =>
          Effect.succeed({
            kind: 'ok',
            value: {
              id,
              iCalUID: id,
              start: { date: '2026-12-10' },
              organizer: { email: `${userId}@example.test`, self: true },
            },
          }),
        ),
    },
    {
      reason: 'calendar_read_failed',
      level: 'warn',
      arrange: () =>
        getEvent.mockReturnValue(Effect.succeed({ kind: 'not_found' })),
    },
  ] as const)(
    'logs a $reason notes skip at $level',
    async ({ reason, level, arrange }) => {
      await seedCursor('previous')
      reader.mockReturnValueOnce(
        page({ items: [], nextSyncToken: 'saved-token' }),
      )
      await database.db.insert(meetingNotes).values(notesRows(['notes']))
      mockNotesSources()
      readDocument.mockReturnValue(Effect.succeed(null))
      arrange()
      const log = vi.spyOn(console, level).mockImplementation(() => undefined)

      await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'meeting_notes.skipped',
          workspaceId,
          userId,
          reason,
        }),
      )
      expect(JSON.stringify(log.mock.calls)).not.toContain('@example.test')
      log.mockRestore()
    },
  )

  it.each(['queued', 'running', 'waiting', 'paused'])(
    'leaves a %s sync in control of its cursor',
    async (status) => {
      await seedCursor('existing')
      await beginCalendarSync(
        database.db,
        { workspaceId, userId },
        'long-run',
        new Date(),
        null,
      )
      getInstance.mockResolvedValueOnce({ status: async () => ({ status }) })
      await expect(runWorkflow()).resolves.toEqual({
        status: 'already_running',
      })
      expect(getInstance).toHaveBeenCalledExactlyOnceWith('long-run')
      expect(await state()).toMatchObject({
        runId: 'long-run',
        status: 'syncing',
      })
      expect(reader).not.toHaveBeenCalled()
    },
  )

  it('syncs events while another run owns notes and leaves its claim intact', async () => {
    await seedCursor('existing')
    await claim('notes-run', new Date())
    await database.db
      .update(calendarSyncState)
      .set({ status: 'idle', notesRunId: 'notes-run' })
      .where(eq(calendarSyncState.runId, 'notes-run'))
    getInstance.mockResolvedValueOnce({
      status: async () => ({ status: 'running' }),
    })
    reader.mockReturnValueOnce(page({ items: [], nextSyncToken: 'newer' }))
    await database.db.insert(meetingNotes).values(notesRows(['notes']))
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(getInstance).toHaveBeenCalledExactlyOnceWith('notes-run')
    expect(await state()).toMatchObject({
      runId: 'calendar-run',
      status: 'idle',
      syncToken: 'newer',
      notesRunId: 'notes-run',
    })
    expect(getEvent).not.toHaveBeenCalled()
    const through = new Date()
    await finishNotesRefresh(
      database.db,
      { workspaceId, userId },
      'notes-run',
      'all',
      through,
    )
    expect(await state()).toMatchObject({
      notesRunId: null,
      runId: 'calendar-run',
      syncToken: 'newer',
      fullNotesThrough: through,
    })
  })

  it('defers a notes export when the complete lead invite no longer includes a stored reader', async () => {
    await seedCursor('existing')
    reader.mockReturnValueOnce(page({ items: [], nextSyncToken: 'newer' }))
    await database.db.insert(meetingNotes).values(notesRows(['notes']))
    mockNotesSources([userId, randomUUID()])
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockReturnValue(
      Effect.succeed({ ...exportedNotes, memberId: userId }),
    )
    await runWorkflow()
    expect(readMeeting).toHaveBeenCalledOnce()
    expect(notesReader).not.toHaveBeenCalled()
    expect(notesWriter).not.toHaveBeenCalled()
  })

  it('keeps a reconnect due across a live notes run and reclaims a stopped owner', async () => {
    await seedCursor('existing')
    const scheduledTime = Date.UTC(2026, 11, 8, 14, 6)
    const before = new Date(scheduledTime - 60_000)
    await database.db
      .update(calendarSyncState)
      .set({
        notesRunId: 'prior',
        fullNotesThrough: before,
        weekNotesThrough: before,
      })
      .where(eq(calendarSyncState.userId, userId))
    await database.db.insert(account).values({
      workspaceId,
      userId,
      accountId: 'calendar',
      providerId: 'executor:google_calendar:primary',
      status: 'connected',
      updatedAt: new Date(scheduledTime - 1000),
    })
    reader.mockReturnValue(page({ items: [], nextSyncToken: 'saved' }))
    getInstance
      .mockResolvedValueOnce({ status: async () => ({ status: 'waiting' }) })
      .mockResolvedValueOnce({ status: async () => ({ status: 'errored' }) })
    const scopes: unknown[] = []
    const observe = (name: string, value: unknown) => {
      if (name === 'notes-claim') scopes.push(value)
    }
    await runWorkflow(observe, { notes: 'all' }, 'connect')
    expect(await state()).toMatchObject({
      notesRunId: 'prior',
      fullNotesThrough: before,
    })
    await runWorkflow(observe, { scheduledTime }, 'catch-up')
    expect(await state()).toMatchObject({
      notesRunId: null,
      fullNotesThrough: new Date(scheduledTime),
      weekNotesThrough: new Date(scheduledTime),
    })
    await runWorkflow(observe, { scheduledTime }, 'after')
    expect(scopes).toEqual([null, 'all', 'fresh'])
    await database.db.delete(account).where(eq(account.userId, userId))
  })

  it('keeps a full scan due after interruption or total failure, then advances on mixed results', async () => {
    const scheduledTime = Date.UTC(2026, 11, 8, 14, 5)
    reader.mockReturnValue(page({ items: [], nextSyncToken: 'saved' }))
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await database.db
      .insert(meetingNotes)
      .values(notesRows(['first'], tenDaysAgo))
    mockNotesSources()
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockReturnValue(
      Effect.fail(new GoogleDriveReadError({ message: 'Doc failed' })),
    )
    await runWorkflow(
      (name) => {
        if (name === 'notes-page-0-keys')
          throw new Error('Interrupted page selection')
      },
      { scheduledTime },
      'interrupted',
    )
    expect(await state()).toMatchObject({
      status: 'idle',
      fullNotesThrough: new Date(0),
    })
    getInstance.mockResolvedValueOnce({
      status: async () => ({ status: 'complete' }),
    })
    await runWorkflow(undefined, { scheduledTime }, 'retry')
    expect(notesReader).toHaveBeenCalledOnce()
    expect(await state()).toMatchObject({
      notesRunId: null,
      fullNotesThrough: new Date(0),
    })

    await database.db
      .insert(meetingNotes)
      .values(notesRows(['second'], tenDaysAgo))
    notesReader.mockReturnValueOnce(Effect.succeed({ kind: 'unchanged' }))
    const next = scheduledTime + 5 * 60_000
    await runWorkflow(undefined, { scheduledTime: next }, 'mixed')
    expect(notesReader).toHaveBeenCalledTimes(3)
    expect(await state()).toMatchObject({
      notesRunId: null,
      fullNotesThrough: new Date(next),
    })
  })

  it('continues after a wholly failed page without completing the full scan', async () => {
    reader.mockReturnValueOnce(page({ items: [], nextSyncToken: 'saved' }))
    const failed = Array.from({ length: 50 }, (_, index) => `bad-${index}`)
    await database.db
      .insert(meetingNotes)
      .values(notesRows([...failed, 'good']))
    mockNotesSources()
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockImplementation((_env, input) =>
      input.fileId === 'good'
        ? Effect.succeed({ kind: 'unchanged' })
        : Effect.fail(new GoogleDriveReadError({ message: 'Doc failed' })),
    )
    await runWorkflow(undefined, { notes: 'all' })
    expect(notesReader).toHaveBeenCalledTimes(51)
    expect(notesReader.mock.calls.at(-1)?.[1].fileId).toBe('good')
    expect(await state()).toMatchObject({
      status: 'idle',
      syncToken: 'saved',
      notesRunId: null,
      fullNotesThrough: new Date(0),
    })
  })

  it('rejects a stale claim even if the newer owner already finished events', async () => {
    const owner = { workspaceId, userId }
    await claim('newer', new Date())
    await database.db
      .update(calendarSyncState)
      .set({ status: 'idle', notesRunId: 'newer' })
      .where(eq(calendarSyncState.userId, userId))
    await expect(
      beginCalendarSync(database.db, owner, 'stale', new Date(), null),
    ).resolves.toBeNull()
    await finishNotesRefresh(database.db, owner, 'stale', 'all', new Date())
    expect(await state()).toMatchObject({
      runId: 'newer',
      notesRunId: 'newer',
      fullNotesThrough: new Date(0),
    })
  })

  it.each(['errored', 'terminated', 'complete', 'missing'])(
    'takes over from a %s sync',
    async (status) => {
      await seedCursor('existing')
      await beginCalendarSync(
        database.db,
        { workspaceId, userId },
        'dead-run',
        new Date(),
        null,
      )
      if (status === 'missing')
        getInstance.mockRejectedValueOnce(
          new Error('(instance.not_found) Instance not found'),
        )
      else
        getInstance.mockResolvedValueOnce({ status: async () => ({ status }) })
      reader.mockReturnValueOnce(page({ items: [], nextSyncToken: 'next' }))
      await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
      expect(await state()).toMatchObject({
        runId: 'calendar-run',
        syncToken: 'next',
      })
    },
  )

  it('yields when another run replaces the ended run first', async () => {
    await seedCursor('existing')
    await claim('dead-run', new Date())
    getInstance.mockResolvedValueOnce({
      status: async () => {
        await claim('other-run', new Date(), 'dead-run')
        return { status: 'errored' }
      },
    })
    await expect(runWorkflow()).resolves.toEqual({ status: 'already_running' })
    expect(await state()).toMatchObject({
      runId: 'other-run',
      status: 'syncing',
    })
    expect(reader).not.toHaveBeenCalled()
  })

  it('gives a first claim to exactly one run and lets that run retry', async () => {
    const runs = ['first-run', 'second-run']
    const claims = await Promise.all(
      runs.map((runId) =>
        beginCalendarSync(
          database.db,
          { workspaceId, userId },
          runId,
          savedWindow,
          null,
        ),
      ),
    )
    const [winner, ...others] = claims.filter((claimed) => claimed !== null)
    expect(others).toEqual([])
    if (winner === undefined) throw new Error('No run claimed the calendar')
    await expect(claim(winner.runId, new Date())).resolves.toEqual(winner)
  })

  it('rechecks linked events that a full sync no longer lists', async () => {
    await seedCursor('expired')
    const link = { workspaceId, userId, calendarKey: primary.key }
    await database.db.insert(calendarEventLink).values(
      ['listed', 'removed', 'purged', 'old'].map((googleEventId) => ({
        ...link,
        googleEventId,
        meetingKey: `gcal:${googleEventId}`,
      })),
    )
    await database.db.insert(calendarEventLink).values([
      {
        ...link,
        googleEventId: 'done',
        meetingKey: 'gcal:done',
        cancelled: true,
      },
      {
        ...link,
        calendarKey: 'b'.repeat(64),
        googleEventId: 'other-calendar',
        meetingKey: 'gcal:other',
      },
    ])
    reader
      .mockReturnValueOnce(Effect.succeed({ kind: 'sync_token_expired' }))
      .mockReturnValueOnce(page({ items: [], nextPageToken: 'second' }))
      .mockReturnValueOnce(
        page({
          items: [{ id: 'listed', status: 'confirmed' }],
          nextSyncToken: 'fresh',
        }),
      )
    getEvent.mockImplementation((_calendarId, id) =>
      Effect.succeed(
        id === 'purged'
          ? { kind: 'not_found' }
          : {
              kind: 'ok',
              value: {
                id,
                status: id === 'removed' ? 'cancelled' : 'confirmed',
                start: { date: '2020-01-01' },
              },
            },
      ),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(getEvent.mock.calls.map(([, id]) => id)).toEqual([
      'done',
      'old',
      'purged',
      'removed',
    ])
    expect(
      writeMeeting.mock.calls
        .filter(([{ plan }]) => plan.kind === 'cancel')
        .map(([{ googleEventId }]) => googleEventId),
    ).toEqual(['purged', 'removed'])
    expect(
      writeMeeting.mock.calls.map(([{ googleEventId }]) => googleEventId),
    ).toEqual(expect.arrayContaining(['done', 'old']))
    expect(await state()).toMatchObject({ syncToken: 'fresh' })
  })

  it('applies changes before the window only to linked events', async () => {
    await seedCursor('existing')
    await database.db.insert(calendarEventLink).values([
      {
        workspaceId,
        userId,
        calendarKey: primary.key,
        googleEventId: 'linked',
        meetingKey: 'gcal:linked',
      },
      {
        workspaceId,
        userId,
        calendarKey: 'b'.repeat(64),
        googleEventId: 'other-calendar',
        meetingKey: 'gcal:other',
      },
    ])
    reader.mockReturnValueOnce(
      page({
        items: ['linked', 'unlinked', 'other-calendar'].map((id) => ({
          id,
          status: 'confirmed',
          start: { date: '2020-01-01' },
        })),
        nextSyncToken: 'next',
      }),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(
      writeMeeting.mock.calls.map(([{ googleEventId }]) => googleEventId),
    ).toEqual(['linked'])
  })

  it('writes no event more than 30 days ahead in a full sync except a linked cancellation', async () => {
    const day = 86_400_000
    const at = (offset: number) => ({
      dateTime: new Date(Date.now() + offset).toISOString(),
    })
    await database.db.insert(calendarEventLink).values(
      ['linked-2040', 'linked-cancelled'].map((googleEventId) => ({
        workspaceId,
        userId,
        calendarKey: primary.key,
        googleEventId,
        meetingKey: `gcal:${googleEventId}`,
      })),
    )
    reader.mockReturnValueOnce(
      page({
        items: [
          { id: 'recent', status: 'confirmed', start: at(-2 * day) },
          { id: 'soon', status: 'confirmed', start: at(29 * day) },
          { id: 'far', status: 'confirmed', start: at(40 * day) },
          {
            id: 'linked-2040',
            status: 'confirmed',
            start: { dateTime: '2040-07-16T16:00:00Z' },
          },
          { id: 'linked-cancelled', status: 'cancelled', start: at(60 * day) },
          {
            id: 'unlinked-cancelled',
            status: 'cancelled',
            start: at(60 * day),
          },
        ],
        nextSyncToken: 'next',
      }),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(
      writeMeeting.mock.calls.map(([{ googleEventId }]) => googleEventId),
    ).toEqual(['recent', 'soon', 'linked-cancelled'])
  })

  it('applies an incremental change to a linked far-future Meeting', async () => {
    await seedCursor('existing')
    const start = {
      dateTime: new Date(Date.now() + 60 * 86_400_000).toISOString(),
    }
    await database.db.insert(calendarEventLink).values({
      workspaceId,
      userId,
      calendarKey: primary.key,
      googleEventId: 'moved-out',
      meetingKey: 'gcal:moved-out',
    })
    reader.mockReturnValueOnce(
      page({
        items: [
          { id: 'moved-out', status: 'confirmed', start },
          { id: 'new-far', status: 'confirmed', start },
        ],
        nextSyncToken: 'next',
      }),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(
      writeMeeting.mock.calls.map(([{ googleEventId }]) => googleEventId),
    ).toEqual(['moved-out'])
  })

  it('writes a skipped repeat once Google resends it with notes attached', async () => {
    await seedCursor('existing')
    const day = 86_400_000
    reader.mockReturnValueOnce(
      page({
        items: [
          {
            id: 'weekly_1',
            status: 'confirmed',
            start: { dateTime: new Date(Date.now() + 40 * day).toISOString() },
          },
        ],
        nextSyncToken: 'after-skip',
      }),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(writeMeeting).not.toHaveBeenCalled()
    getInstance.mockResolvedValueOnce({
      status: async () => ({ status: 'complete' }),
    })
    // The occurrence has happened; Gemini attaching notes changes the event.
    reader.mockReturnValueOnce(
      page({
        items: [
          {
            id: 'weekly_1',
            status: 'confirmed',
            start: { dateTime: new Date(Date.now() - 2 * day).toISOString() },
            attachments: [
              {
                fileId: 'notes-file',
                title: 'Weekly - Notes by Gemini',
                mimeType: 'application/vnd.google-apps.document',
              },
            ],
          },
        ],
        nextSyncToken: 'after-notes',
      }),
    )
    await expect(runWorkflow(undefined, {}, 'second-run')).resolves.toEqual({
      status: 'idle',
    })
    expect(reader).toHaveBeenLastCalledWith(primary.id, {
      syncToken: 'after-skip',
    })
    expect(writeMeeting).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ googleEventId: 'weekly_1' }),
    )
  })

  it('finishes a full sync over thousands of far-future repeats and reaches notes for a recent Meeting', async () => {
    const day = 86_400_000
    const pages = 60
    for (let index = 0; index < pages; index += 1) {
      const items = Array.from({ length: 50 }, (_, offset) => ({
        id: `repeat_${index}_${offset}`,
        status: 'confirmed',
        start: {
          dateTime: new Date(
            Date.now() + (31 + index * 50 + offset) * day,
          ).toISOString(),
        },
      }))
      const last = index === pages - 1
      reader.mockReturnValueOnce(
        page({
          items: last
            ? [
                ...items,
                {
                  id: 'recent',
                  status: 'confirmed',
                  start: {
                    dateTime: new Date(Date.now() - 2 * day).toISOString(),
                  },
                },
              ]
            : items,
          ...(last
            ? { nextSyncToken: 'complete' }
            : { nextPageToken: `page-${index + 2}` }),
        }),
      )
    }
    // The real writer records the attached notes; the notes sync reads them next.
    writeMeeting.mockImplementation((input) =>
      Effect.promise(async () => {
        await database.db
          .insert(meetingNotes)
          .values(
            notesRows([input.googleEventId], new Date(Date.now() - 2 * day)),
          )
        return { kind: 'processed' as const }
      }),
    )
    mockNotesSources()
    readDocument.mockReturnValue(Effect.succeed(null))
    notesReader.mockReturnValue(Effect.succeed({ kind: 'unchanged' }))
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(await state()).toMatchObject({
      status: 'idle',
      syncToken: 'complete',
    })
    expect(reader).toHaveBeenCalledTimes(pages)
    expect(
      writeMeeting.mock.calls.map(([{ googleEventId }]) => googleEventId),
    ).toEqual(['recent'])
    expect(notesReader).toHaveBeenCalled()
  })

  it('keeps the full sync pending when a missing event cannot be read', async () => {
    await seedCursor('expired')
    await database.db.insert(calendarEventLink).values({
      workspaceId,
      userId,
      calendarKey: primary.key,
      googleEventId: 'missing',
      meetingKey: 'gcal:missing',
    })
    reader
      .mockReturnValueOnce(Effect.succeed({ kind: 'sync_token_expired' }))
      .mockReturnValueOnce(page({ items: [], nextSyncToken: 'fresh' }))
    getEvent.mockReturnValueOnce(Effect.fail(new Error('Temporary')))
    await expect(runWorkflow()).resolves.toEqual({ status: 'failed' })
    expect(await state()).toMatchObject({ status: 'failed', syncToken: null })
    expect(writeMeeting).not.toHaveBeenCalled()
  })

  it('reads a current copy only from the calendar that the link recorded', async () => {
    const invite = {
      id: 'event',
      iCalUID: 'meeting',
      start: { dateTime: new Date().toISOString() },
      organizer: { email: `${userId}@example.test`, self: true },
      attendees: [{ email: 'guest@example.test' }],
    }
    reader.mockReturnValueOnce(page({ items: [invite], nextSyncToken: 'next' }))
    getEvent.mockReturnValue(Effect.succeed({ kind: 'ok', value: invite }))
    writeMeeting.mockImplementationOnce(({ organizerUserId, readCopy }) =>
      Effect.promise(async () => {
        expect(organizerUserId).toBe(userId)
        await expect(
          readCopy(userId, primary.key, 'organizer-copy'),
        ).resolves.toMatchObject({
          kind: 'meeting',
          key: 'gcal:meeting',
          isOrganizer: true,
          memberUserIds: [userId],
        })
        await expect(
          readCopy(userId, 'b'.repeat(64), 'organizer-copy'),
        ).resolves.toBeNull()
        for (const kind of [
          'needs_reconnect',
          'not_found',
          'access_denied',
        ] as const) {
          getEvent.mockReturnValueOnce(Effect.succeed({ kind }))
          await expect(
            readCopy(userId, primary.key, 'organizer-copy'),
          ).resolves.toBeNull()
        }
        return { kind: 'processed' }
      }),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    expect(getEvent).toHaveBeenCalledTimes(4)
    expect(getEvent).toHaveBeenCalledWith(primary.id, 'organizer-copy')
  })

  it.each(['calendar metadata', 'invite'])(
    'retains the sync token after organizer %s reads exhaust retries',
    async (read) => {
      await seedCursor('existing')
      reader.mockReturnValueOnce(
        page({
          items: [
            {
              id: 'event',
              start: { dateTime: new Date().toISOString() },
              organizer: { self: true },
            },
          ],
          nextSyncToken: 'next',
        }),
      )
      const failure = Effect.fail(new Error('Transient organizer read error'))
      if (read === 'calendar metadata') {
        getPrimaryCalendar
          .mockReturnValueOnce(Effect.succeed({ kind: 'ok', value: primary }))
          .mockReturnValueOnce(failure)
      } else {
        getEvent.mockReturnValueOnce(failure)
      }
      writeMeeting.mockImplementationOnce(({ readCopy }) =>
        Effect.promise(async () => {
          await readCopy(userId, primary.key, 'organizer-copy')
          return { kind: 'processed' }
        }),
      )

      await expect(runWorkflow()).resolves.toEqual({ status: 'failed' })
      await expect(state()).resolves.toMatchObject({
        status: 'failed',
        syncToken: 'existing',
        lastError: 'Calendar sync failed after Workflow retries.',
      })
    },
  )

  it('paginates a full sync with one window and saves the last token only after writing', async () => {
    const earliestWindowStart = Date.now() - 90 * 86_400_000
    reader
      .mockReturnValueOnce(
        page({
          items: [],
          nextPageToken: 'page-2',
          nextSyncToken: 'premature',
        }),
      )
      .mockImplementationOnce(() =>
        Effect.promise(async () => {
          expect(await state()).toMatchObject({
            status: 'syncing',
            syncToken: null,
          })
          return {
            kind: 'ok',
            value: {
              items: [
                { id: 'older', start: { date: '2026-01-01' } },
                { id: 'cancelled', status: 'cancelled' },
              ],
              nextSyncToken: 'saved',
            },
          }
        }),
      )

    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    const latestWindowStart = Date.now() - 90 * 86_400_000
    const row = await state()
    expect(row).toMatchObject({
      status: 'idle',
      syncToken: 'saved',
      lastSyncedAt: expect.any(Date),
    })
    const timeMin = row?.windowStart.toISOString()
    expect(row?.windowStart.getTime()).toBeGreaterThanOrEqual(
      earliestWindowStart,
    )
    expect(row?.windowStart.getTime()).toBeLessThanOrEqual(latestWindowStart)
    expect(reader).toHaveBeenNthCalledWith(1, primary.id, { timeMin })
    expect(reader).toHaveBeenNthCalledWith(2, primary.id, {
      timeMin,
      pageToken: 'page-2',
    })
    expect(writeMeeting).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        googleEventId: 'cancelled',
        plan: { kind: 'cancel', googleEventId: 'cancelled' },
      }),
    )
  })

  it('clears a 410 token and starts a new 90-day full sync in the same run', async () => {
    await seedCursor('expired')
    reader
      .mockReturnValueOnce(Effect.succeed({ kind: 'sync_token_expired' }))
      .mockImplementationOnce(() =>
        Effect.promise(async () => {
          expect(await state()).toMatchObject({
            status: 'syncing',
            syncToken: null,
          })
          return { kind: 'ok', value: { items: [], nextSyncToken: 'fresh' } }
        }),
      )

    await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
    const row = await state()
    expect(row).toMatchObject({ status: 'idle', syncToken: 'fresh' })
    expect(row?.windowStart).not.toEqual(savedWindow)
    expect(reader).toHaveBeenNthCalledWith(1, primary.id, {
      syncToken: 'expired',
    })
    expect(reader).toHaveBeenNthCalledWith(2, primary.id, {
      timeMin: row?.windowStart.toISOString(),
    })
  })

  it.each([null, 'b'.repeat(64)])(
    'starts a full sync when the previous calendar key is %s',
    async (calendarKey) => {
      await seedCursor('previous-calendar-token', calendarKey)
      reader.mockReturnValueOnce(
        page({
          items: [{ id: 'event', status: 'cancelled' }],
          nextSyncToken: 'fresh',
        }),
      )

      await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
      const row = await state()
      expect(row).toMatchObject({
        calendarKey: primary.key,
        syncToken: 'fresh',
      })
      expect(row?.windowStart).not.toEqual(savedWindow)
      expect(reader).toHaveBeenCalledExactlyOnceWith(primary.id, {
        timeMin: row?.windowStart.toISOString(),
      })
      expect(writeMeeting).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cursor: expect.objectContaining({
            calendarKey: primary.key,
            syncToken: null,
          }),
        }),
      )
    },
  )

  it.each([
    { hoursAgo: 23, full: false },
    { hoursAgo: 24, full: true },
  ])(
    'runs a full sync only after a day without one: $hoursAgo hours',
    async ({ hoursAgo, full }) => {
      await seedCursor('existing')
      await database.db
        .update(calendarSyncState)
        .set({ lastSyncedAt: new Date(Date.now() - hoursAgo * 60 * 60 * 1000) })
        .where(eq(calendarSyncState.userId, userId))
      reader.mockReturnValueOnce(page({ items: [], nextSyncToken: 'next' }))

      await expect(runWorkflow()).resolves.toEqual({ status: 'idle' })
      const row = await state()
      expect(reader).toHaveBeenCalledExactlyOnceWith(
        primary.id,
        full
          ? { timeMin: row?.windowStart.toISOString() }
          : { syncToken: 'existing' },
      )
      expect(row?.windowStart.getTime() === savedWindow.getTime()).toBe(!full)
      expect(row).toMatchObject({
        syncToken: 'next',
        lastSyncedAt: expect.any(Date),
      })
    },
  )

  it('keeps the full sync when a stale binding step retries', async () => {
    const { db } = database
    const owner = { workspaceId, userId }
    await seedCursor('existing')
    await db
      .update(calendarSyncState)
      .set({ lastSyncedAt: new Date('2026-12-01T00:00:00.000Z') })
      .where(eq(calendarSyncState.userId, userId))
    const initial = await claim('calendar-run', savedWindow)
    const bound = await bindCalendarSource(
      db,
      owner,
      initial,
      primary.key,
      new Date('2026-12-07T14:00:00.000Z'),
    )
    expect(bound).toMatchObject({ syncToken: null })
    await expect(
      bindCalendarSource(
        db,
        owner,
        initial,
        primary.key,
        new Date('2026-12-07T14:01:00.000Z'),
      ),
    ).resolves.toEqual(bound)
  })

  it('reuses the committed calendar binding only for the run that owns it', async () => {
    const { db } = database
    const owner = { workspaceId, userId }
    const initial = await claim('calendar-run', savedWindow)
    const boundAt = new Date('2026-12-07T14:00:00.000Z')
    const retriedAt = new Date('2026-12-07T14:01:00.000Z')
    const bound = await bindCalendarSource(
      db,
      owner,
      initial,
      primary.key,
      boundAt,
    )
    expect(bound).toMatchObject({
      runId: initial.runId,
      calendarKey: primary.key,
      syncToken: null,
    })

    await expect(
      bindCalendarSource(db, owner, initial, primary.key, retriedAt),
    ).resolves.toEqual(bound)
    await expect(state()).resolves.toMatchObject({
      windowStart: bound?.windowStart,
    })

    await claim('newer-run', retriedAt, 'calendar-run')
    await expect(
      bindCalendarSource(db, owner, initial, primary.key, retriedAt),
    ).resolves.toBeNull()
    await expect(state()).resolves.toMatchObject({ runId: 'newer-run' })
  })

  it('marks reconnect without advancing the sync token', async () => {
    await seedCursor('existing')
    getPrimaryCalendar.mockReturnValueOnce(
      Effect.succeed({ kind: 'needs_reconnect' }),
    )
    await expect(runWorkflow()).resolves.toEqual({ status: 'needs_reconnect' })
    expect(await state()).toMatchObject({
      status: 'needs_reconnect',
      syncToken: 'existing',
    })
    expect(writeMeeting).not.toHaveBeenCalled()
    expect(reader).not.toHaveBeenCalled()
  })

  it('stops a page when the Meeting writer reports a superseded cursor', async () => {
    await seedCursor('existing')
    reader.mockReturnValueOnce(
      page({
        items: [
          { id: 'first', status: 'cancelled' },
          { id: 'second', status: 'cancelled' },
        ],
        nextSyncToken: 'stale',
      }),
    )
    writeMeeting.mockReturnValueOnce(
      Effect.promise(async () => {
        await compareAndSetCalendarSync(
          database.db,
          { workspaceId, userId },
          {
            runId: 'calendar-run',
            calendarKey: primary.key,
            syncToken: 'existing',
            windowStart: savedWindow,
          },
          { syncToken: 'newer', status: 'idle' },
        )
        return { kind: 'superseded' }
      }),
    )

    await expect(runWorkflow()).resolves.toEqual({ status: 'superseded' })
    expect(writeMeeting).toHaveBeenCalledOnce()
    expect(await state()).toMatchObject({ status: 'idle', syncToken: 'newer' })
  })

  it('discards a fetched page when another run claims the same cursor', async () => {
    await seedCursor('existing')
    reader.mockImplementationOnce(() =>
      Effect.promise(async () => {
        await claim('newer-run', new Date(), 'calendar-run')
        return {
          kind: 'ok' as const,
          value: {
            items: [{ id: 'stale', status: 'cancelled' }],
            nextSyncToken: 'stale',
          },
        }
      }),
    )

    await expect(runWorkflow()).resolves.toEqual({ status: 'superseded' })
    expect(writeMeeting).not.toHaveBeenCalled()
    expect(await state()).toMatchObject({
      runId: 'newer-run',
      syncToken: 'existing',
      status: 'syncing',
    })
  })

  it('retains the cursor on failure, with a sanitized last error', async () => {
    await seedCursor('existing')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    reader.mockImplementationOnce(() => {
      throw Object.assign(new Error('provider payload guest@example.test'), {
        code: '42P01',
      })
    })
    await expect(runWorkflow()).resolves.toEqual({ status: 'failed' })
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: 'calendar_sync.attempt_failed',
        workspaceId,
        userId,
        errors: ['Error: 42P01'],
      }),
    )
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: 'calendar_sync.failed',
        workspaceId,
        userId,
        errors: ['Error: 42P01'],
      }),
    )
    expect(JSON.stringify(error.mock.calls)).not.toContain('guest@example.test')
    warn.mockRestore()
    error.mockRestore()
    expect(await state()).toMatchObject({
      status: 'failed',
      syncToken: 'existing',
      lastError: 'Calendar sync failed after Workflow retries.',
    })
  })

  it('logs the reason when Google refuses a read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    reader.mockReturnValueOnce(Effect.succeed({ kind: 'access_denied' }))
    await expect(runWorkflow()).resolves.toEqual({ status: 'failed' })
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        errors: ['CalendarSyncError: Google Calendar refused to list events.'],
      }),
    )
    warn.mockRestore()
  })

  it('compares and sets even a null token, with exactly one winner under concurrency', async () => {
    const owner = { workspaceId, userId }
    const cursor = await claim('calendar-run', new Date())
    const outcomes = await Promise.all(
      ['first', 'second'].map((syncToken) =>
        compareAndSetCalendarSync(database.db, owner, cursor, { syncToken }),
      ),
    )
    expect(outcomes.filter(Boolean)).toHaveLength(1)
    const winner = outcomes[0] ? 'first' : 'second'
    await expect(
      compareAndSetCalendarSync(database.db, owner, cursor, {
        syncToken: 'stale',
      }),
    ).resolves.toBe(false)
    expect(await state()).toMatchObject({ syncToken: winner })
  })
})

describe('Calendar sync delivery', () => {
  const hour = Date.UTC(2026, 11, 6, 21)
  const fiveMinutes = 5 * 60 * 1000

  function deliveryEnv(
    workflow: Partial<NonNullable<AppEnv['CALENDAR_SYNC_WORKFLOW']>> = {},
  ) {
    return {
      HYPERDRIVE: {
        connectionString: database.databaseUrl,
      } as AppEnv['HYPERDRIVE'],
      CALENDAR_SYNC_WORKFLOW: {
        create: vi.fn().mockResolvedValue({}),
        get: vi.fn(),
        createBatch: vi.fn(),
        deleteBatch: vi.fn(),
        ...workflow,
      },
      HELIX_URL: 'http://unused.test',
      AI: {} as AppEnv['AI'],
      BRAIN_FILES: {} as AppEnv['BRAIN_FILES'],
    }
  }

  const connectCalendar = () =>
    database.db.insert(account).values({
      workspaceId,
      userId,
      accountId: 'calendar',
      providerId: 'executor:google_calendar:primary',
      status: 'connected',
    })

  const setStatus = (
    status: 'failed' | 'idle' | 'needs_reconnect' | 'syncing',
  ) =>
    database.db
      .update(calendarSyncState)
      .set({ status })
      .where(
        and(
          eq(calendarSyncState.workspaceId, workspaceId),
          eq(calendarSyncState.userId, userId),
        ),
      )

  it('starts nothing where Calendar sync is off', async () => {
    await expect(
      startCalendarSync(
        {},
        { workspaceId, userId },
        { kind: 'connect', mirroredAt: 1 },
      ),
    ).resolves.toMatchObject({ status: 'ok' })
  })

  it('returns and logs the reason when a sync cannot start', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const cause = Object.assign(new Error('workflow.not_found'), {
      name: 'WorkflowError',
      code: 10200,
    })
    const started = await startCalendarSync(
      {
        CALENDAR_SYNC_WORKFLOW: {
          create: vi.fn().mockRejectedValue(cause),
          get: vi.fn(),
          createBatch: vi.fn(),
          deleteBatch: vi.fn(),
        },
      },
      { workspaceId, userId },
      { kind: 'connect', mirroredAt: 1 },
    )
    expect(started.isErr() && started.error).toMatchObject({
      _tag: 'CalendarSyncStartError',
      cause,
    })
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: 'calendar_sync.start_failed',
        workspaceId,
        userId,
        trigger: 'connect',
        errorCause: expect.objectContaining({
          errorName: 'WorkflowError',
          errorMessage: 'workflow.not_found',
          errorCode: 10200,
        }),
      }),
    )
    error.mockRestore()
  })

  it('catches up every missed hourly and daily slot when only alternate ticks run', () => {
    const start = Date.UTC(2026, 11, 7)
    const memberId = '00000000-0000-4000-8000-000000000001'
    const progress = {
      weekNotesThrough: new Date(start - fiveMinutes),
      fullNotesThrough: new Date(start - fiveMinutes),
      reconnected: false,
    }
    const slots = Array.from(
      { length: 12 },
      (_, tick) => start + tick * fiveMinutes,
    )
    const slot = slots.findIndex(
      (time) => notesScopeFor(time, memberId, progress) !== 'fresh',
    )
    expect(slot).toBeGreaterThanOrEqual(0)
    const scans: NotesScope[] = []
    for (let tick = slot + 1; tick <= slot + 24 * 12; tick += 2) {
      const time = start + tick * fiveMinutes
      const scope = notesScopeFor(time, memberId, progress)
      if (scope === 'fresh') continue
      scans.push(scope)
      progress.weekNotesThrough = new Date(time)
      if (scope === 'all') progress.fullNotesThrough = new Date(time)
    }
    expect(scans).toHaveLength(24)
    expect(scans.filter((scope) => scope === 'all')).toHaveLength(1)
  })

  it('spreads members’ week and full notes checks across the hour and the day', () => {
    const scopeAt = (member: string, scheduledTime: number) =>
      notesScopeFor(scheduledTime, member, {
        weekNotesThrough: new Date(scheduledTime - fiveMinutes),
        fullNotesThrough: new Date(scheduledTime - fiveMinutes),
        reconnected: false,
      })
    const slots: number[] = []
    const fullHours: number[] = []
    for (let member = 0; member < 120; member++) {
      const memberId = `00000000-0000-4000-8000-${String(member).padStart(12, '0')}`
      const hourly: NotesScope[] = []
      for (let tick = 0; tick < 12; tick++)
        hourly.push(scopeAt(memberId, hour + tick * fiveMinutes))
      expect(hourly.filter((notes) => notes !== 'fresh')).toHaveLength(1)
      const slot = hourly.findIndex((notes) => notes !== 'fresh')
      const daily: NotesScope[] = []
      for (let hourOfDay = 0; hourOfDay < 24; hourOfDay++)
        daily.push(
          scopeAt(
            memberId,
            Date.UTC(2026, 11, 7, hourOfDay) + slot * fiveMinutes,
          ),
        )
      expect(daily.filter((notes) => notes === 'all')).toHaveLength(1)
      expect(daily.filter((notes) => notes === 'week')).toHaveLength(23)
      slots.push(slot)
      fullHours.push(daily.indexOf('all'))
    }
    expect(new Set(slots).size).toBe(12)
    // Members who share a daily hour do not all share a slot.
    const sharedHours = new Map<number, Set<number>>()
    fullHours.forEach((fullHour, member) =>
      sharedHours.set(
        fullHour,
        (sharedHours.get(fullHour) ?? new Set()).add(slots[member] ?? -1),
      ),
    )
    expect(
      [...sharedHours.values()].some((memberSlots) => memberSlots.size > 1),
    ).toBe(true)
  })

  it('syncs connected members every five minutes without running expiry', async () => {
    const formerMemberId = randomUUID()
    await database.db.insert(user).values({
      id: formerMemberId,
      name: 'Former member',
      email: `${formerMemberId}@example.test`,
    })
    await database.db.insert(account).values([
      {
        workspaceId,
        userId,
        accountId: 'calendar',
        providerId: 'executor:google_calendar:primary',
        status: 'connected',
      },
      {
        workspaceId,
        userId,
        accountId: 'calendar',
        providerId: 'executor:google_calendar:secondary',
        status: 'connected',
      },
      {
        workspaceId,
        userId: formerMemberId,
        accountId: 'former',
        providerId: 'executor:google_calendar:primary',
        status: 'connected',
      },
    ])

    const create = vi.fn().mockResolvedValue({})
    const env = deliveryEnv({ create })
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await scheduleCalendarSyncs(env, hour)
    expect(expireMeetingAccess).not.toHaveBeenCalled()
    for (let tick = 1; tick < 12; tick++) {
      await scheduleCalendarSyncs(env, hour + tick * fiveMinutes)
    }
    expect(expireMeetingAccess).not.toHaveBeenCalled()

    const id = expect.stringMatching(/^calendar-sync-[a-f0-9]{64}$/)
    expect(create).toHaveBeenCalledTimes(12)
    create.mock.calls.forEach(([delivery], tick) => {
      expect(delivery).toEqual({
        id,
        params: {
          workspaceId,
          userId,
          scheduledTime: hour + tick * fiveMinutes,
        },
      })
    })
    expect(
      new Set(create.mock.calls.map(([delivery]) => delivery.id)).size,
    ).toBe(12)

    create.mockRejectedValueOnce(new Error('instance.already_exists'))
    await scheduleCalendarSyncs(env, hour + fiveMinutes)
    expect(create.mock.calls.at(-1)).toEqual(create.mock.calls[1])
    expect(expireMeetingAccess).not.toHaveBeenCalled()

    await startCalendarSync(
      env,
      { workspaceId, userId },
      { kind: 'connect', mirroredAt: 1 },
    )
    expect(create.mock.calls.at(-1)?.[0]).toEqual({
      id,
      params: { workspaceId, userId, notes: 'all' },
    })
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('skips a sync whose Workflow still runs and retries failed calendars only on the hour', async () => {
    await connectCalendar()
    const create = vi.fn().mockResolvedValue({})
    const status = vi.fn().mockResolvedValue({ status: 'running' })
    const get = vi.fn().mockResolvedValue({ status })
    const env = deliveryEnv({ create, get })
    // Other tests' workspaces stay connected, so count only this member.
    const starts = () =>
      create.mock.calls.filter(
        ([delivery]) => delivery.params.userId === userId,
      ).length

    await claim('live-run', new Date(hour))
    await scheduleCalendarSyncs(env, hour)
    expect(get).toHaveBeenCalledWith('live-run')
    expect(starts()).toBe(0)
    // A run marks the row idle before its notes steps.
    await setStatus('idle')
    await scheduleCalendarSyncs(env, hour + fiveMinutes)
    expect(starts()).toBe(1)
    expect(get).toHaveBeenCalledTimes(1)
    create.mockClear()

    status.mockResolvedValue({ status: 'complete' })
    for (const stopped of ['failed', 'needs_reconnect'] as const) {
      await setStatus(stopped)
      await scheduleCalendarSyncs(env, hour + fiveMinutes)
      expect(starts()).toBe(0)
      await scheduleCalendarSyncs(env, hour)
      expect(starts()).toBe(1)
      create.mockClear()
    }

    await setStatus('syncing')
    await scheduleCalendarSyncs(env, hour + fiveMinutes)
    expect(starts()).toBe(1)

    // An unreadable status leaves the decision to the Workflow.
    get.mockRejectedValueOnce(new Error('rpc failed'))
    await scheduleCalendarSyncs(env, hour + 2 * fiveMinutes)
    expect(starts()).toBe(2)
  })

  it('runs expiry independently and reports scan failures to the hourly handler', async () => {
    const create = vi.fn()
    const env = deliveryEnv({ create })
    await scheduleMeetingAccessExpiry(env)
    expect(expireMeetingAccess).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
    expireMeetingAccess.mockReturnValueOnce(
      Effect.die(new Error('Expiry scan failed.')),
    )
    await expect(scheduleMeetingAccessExpiry(env)).rejects.toThrow(
      'Expiry scan failed.',
    )
  })
})
