import { randomUUID } from 'node:crypto'
import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { membersScope } from '@garden/brain/domain/scope'
import { HelixError } from '@garden/brain/errors'
import { LABELS, PROPS, SOURCE_KEY_PROP } from '@garden/brain/helix'
import { Brain } from '@garden/brain/services/brain'
import { EMBEDDING_DIM } from '@garden/brain/services/embeddings'
import { personSourceKey } from '@garden/brain/services/person'
import { makeWorkerBrainLive } from '@garden/brain/services/worker'
import {
  calendarEventLink,
  calendarSyncState,
  member,
  organization,
  user,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Db } from '../db'
import type { GoogleCalendarEvent } from '../google-calendar-reader'
import { planMeeting } from './plan'
import { beginCalendarSync, compareAndSetCalendarSync } from './sync-state'
import { writeMeeting } from './write-meeting'

const helixUrl = 'http://localhost:6968'
const cursor = {
  runId: 'initial-run',
  calendarKey: 'a'.repeat(64),
  syncToken: 'initial',
  windowStart: new Date('2026-01-01'),
}

// Inspect every matching Note row, since a canonical lookup can hide duplicates.
async function workspaceNotes(workspaceId: WorkspaceId) {
  const equals = (property: string, value: string) => ({
    eq: { left: { property }, right: { constant: { string: value } } },
  })
  const predicate = {
    and: {
      predicates: [
        equals('$label', LABELS.Note),
        equals(PROPS.tenantId, workspaceId),
      ],
    },
  }
  const response = await fetch(`${helixUrl}/v2/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      request_type: 'read',
      query_name: 'brain.test_calendar_meetings',
      query: {
        read: {
          entries: [
            {
              query: {
                name: 'notes',
                root: {
                  value_map: {
                    input: { nodes_where: { predicate } },
                    properties: [
                      ...Object.values(PROPS),
                      SOURCE_KEY_PROP,
                      '$id',
                    ],
                  },
                },
              },
            },
          ],
          returns: ['notes'],
        },
      },
    }),
  })
  if (!response.ok) {
    throw new Error(
      `Helix query failed (${response.status}): ${await response.text()}`,
    )
  }
  return z
    .object({ notes: z.array(z.record(z.string(), z.unknown())) })
    .parse(await response.json()).notes
}

async function setup(db: Db, extraMembers = 0) {
  const workspaceId = WorkspaceId.make(randomUUID())
  const members = [
    { id: randomUUID(), name: 'Ada', email: `ada-${workspaceId}@example.test` },
    {
      id: randomUUID(),
      name: 'Tunde',
      email: `tunde-${workspaceId}@example.test`,
    },
    {
      id: randomUUID(),
      name: 'Third member',
      email: `third-${workspaceId}@example.test`,
    },
    ...Array.from({ length: extraMembers }, (_, index) => ({
      id: randomUUID(),
      name: `Member ${index + 4}`,
      email: `member-${index + 4}-${workspaceId}@example.test`,
    })),
  ] as const
  const [ada, tunde, third] = members
  const cursorFor = (userId: string) => ({
    ...cursor,
    calendarKey: userId === ada.id ? cursor.calendarKey : userId,
  })
  await db
    .insert(organization)
    .values({ id: workspaceId, name: 'Workspace', slug: workspaceId })
  await db.insert(user).values([...members])
  await db
    .insert(member)
    .values(
      members.map(({ id }) => ({ organizationId: workspaceId, userId: id })),
    )
  await db
    .insert(calendarSyncState)
    .values(
      members.map(({ id }) => ({ workspaceId, userId: id, ...cursorFor(id) })),
    )

  const embedQuery = vi.fn(async () => ({
    data: [Array.from({ length: EMBEDDING_DIM }, () => 1)],
  }))
  const brain = await Effect.runPromise(
    Brain.pipe(
      Effect.provide(
        makeWorkerBrainLive({
          baseUrl: helixUrl,
          ai: { run: embedQuery },
          files: { get: () => Promise.reject(new Error('unused files')) },
        }),
      ),
    ),
  )
  await Effect.runPromise(brain.ensureIndexes())

  const membersByEmail = new Map(
    members.map(({ email, ...value }) => [email, value]),
  )
  const uid = randomUUID()
  const event = (userId: string): GoogleCalendarEvent => ({
    id: userId === ada.id ? 'ada-copy' : 'tunde-copy',
    iCalUID: uid,
    summary: `Calendar sync planning for ${ada.email}`,
    status: 'confirmed',
    eventType: 'default',
    start: { dateTime: '2026-11-27T14:00:00Z' },
    organizer: { email: ada.email, self: userId === ada.id },
    attendees: [
      { email: ada.email, self: userId === ada.id, responseStatus: 'accepted' },
      {
        email: tunde.email,
        self: userId === tunde.id,
        responseStatus: 'accepted',
      },
      { email: 'jane@example.test', displayName: 'Jane Doe' },
      { email: 'unnamed@example.test', displayName: 'unnamed@example.test' },
    ],
  })
  const planCopy = (copy: GoogleCalendarEvent, userId: string) =>
    planMeeting(copy, userId, membersByEmail)
  const readCopy = vi.fn<Parameters<typeof writeMeeting>[0]['readCopy']>(
    async (userId) => planCopy(event(userId), userId),
  )
  const write = (
    userId: string,
    copy = event(userId),
    writer = brain,
    source = cursorFor(userId),
  ) => {
    const plan = planCopy(copy, userId)
    return Effect.runPromise(
      writeMeeting({
        db,
        brain: writer,
        workspaceId,
        userId,
        googleEventId: copy.id,
        cursor: source,
        plan,
        organizerUserId:
          copy.organizer?.email === ada.email ? ada.id : undefined,
        readCopy,
      }),
    )
  }
  const links = () =>
    db
      .select()
      .from(calendarEventLink)
      .where(eq(calendarEventLink.workspaceId, workspaceId))
  const attendeeKeys = async (meetingItemId: string) => {
    const { items, edges } = await Effect.runPromise(
      brain.neighborhood({
        tenantId: workspaceId,
        itemId: ItemId.make(meetingItemId),
        edge: 'ATTENDED_BY',
        direction: 'outgoing',
        viewer: null,
      }),
    )
    return edges
      .map(
        (edge) => items.find((item) => item.id === edge.to)?.canonical?.value,
      )
      .sort()
  }
  const read = (itemId: string, viewer?: string) =>
    Effect.runPromise(
      brain.read(
        ItemId.make(itemId),
        workspaceId,
        viewer === undefined ? null : { userId: viewer, teamIds: new Set() },
      ),
    )
  const search = (query: string, userId: string) =>
    Effect.runPromise(
      brain.search({
        tenantId: workspaceId,
        query,
        k: 10,
        viewer: { userId, teamIds: new Set() },
      }),
    )
  return {
    workspaceId,
    brain,
    ada,
    tunde,
    third,
    members,
    uid,
    write,
    event,
    links,
    read,
    search,
    embedQuery,
    attendeeKeys,
    planCopy,
    readCopy,
  }
}

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'calendar Meeting writes',
  () => {
    let testDb: TestDb
    beforeAll(async () => {
      testDb = await startTestDb()
    })
    afterAll(async () => {
      await testDb?.cleanup()
    })

    it('locks the cursor row during Meeting writes and rejects a superseded run with the same token', async () => {
      const { db } = testDb
      const { workspaceId, ada, brain, event, write, links, read } =
        await setup(db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const owner = { workspaceId, userId: ada.id }
      const claimedCursor = await beginCalendarSync(
        db,
        owner,
        'new-run',
        new Date(),
      )
      expect(claimedCursor).toEqual({ ...cursor, runId: 'new-run' })
      await expect(
        compareAndSetCalendarSync(db, owner, cursor, { syncToken: 'stale' }),
      ).resolves.toBe(false)

      const copy = event(ada.id)
      await expect(
        write(ada.id, { ...copy, summary: 'Stale update' }),
      ).resolves.toEqual({ kind: 'superseded' })
      const cancellation = { id: copy.id, status: 'cancelled' }
      await expect(write(ada.id, cancellation)).resolves.toEqual({
        kind: 'superseded',
      })
      await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
        label: 'Calendar sync planning for',
        body: expect.not.stringContaining('Status: cancelled'),
      })

      const addItem = vi.fn<typeof brain.addItem>((item, conflictMode) =>
        Effect.promise(async () => {
          // A different transaction cannot lock this owner's row during the write.
          const unlocked = await db
            .select({ userId: calendarSyncState.userId })
            .from(calendarSyncState)
            .where(
              and(
                eq(calendarSyncState.workspaceId, workspaceId),
                eq(calendarSyncState.userId, ada.id),
              ),
            )
            .for('update', { skipLocked: true })
          expect(unlocked).toEqual([])
        }).pipe(Effect.andThen(() => brain.addItem(item, conflictMode))),
      )
      await expect(
        Effect.runPromise(
          writeMeeting({
            ...owner,
            db,
            brain: { ...brain, addItem },
            googleEventId: copy.id,
            cursor: { ...cursor, runId: 'new-run' },
            plan: { kind: 'cancel', googleEventId: copy.id },
            readCopy: () => Promise.resolve(null),
          }),
        ),
      ).resolves.toEqual({ kind: 'processed' })
      expect(addItem).toHaveBeenCalledOnce()
      await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
        summary: 'Cancelled',
      })
    })

    it.each(['sequential', 'concurrent'] as const)(
      'writes one Meeting from %s copies and limits reads to attendees',
      async (mode) => {
        const { db } = testDb
        const {
          workspaceId,
          brain,
          ada,
          tunde,
          third,
          uid,
          write,
          links,
          read,
          search,
          embedQuery,
          attendeeKeys,
        } = await setup(db)
        if (mode === 'sequential') {
          await write(ada.id)
          await write(tunde.id)
        } else {
          await Promise.all(
            [ada, tunde, ada, tunde, ada].map(({ id }) => write(id)),
          )
        }

        const notes = await workspaceNotes(workspaceId)
        expect(
          notes.filter((note) => note[SOURCE_KEY_PROP] === `gcal:${uid}`),
        ).toHaveLength(1)
        const eventLinks = await links()
        expect(eventLinks).toHaveLength(2)
        const meetingIds = [
          ...new Set(eventLinks.map(({ meetingItemId }) => meetingItemId)),
        ]
        expect(meetingIds).toHaveLength(1)
        const [meetingItemId] = meetingIds
        if (meetingItemId == null) throw new Error('Missing calendar link')

        const expectedScope = membersScope([ada.id, tunde.id])
        await expect(read(meetingItemId, ada.id)).resolves.toMatchObject({
          type: 'meeting',
          scope: expectedScope,
        })
        await expect(read(meetingItemId, tunde.id)).resolves.toMatchObject({
          type: 'meeting',
          scope: expectedScope,
        })
        await expect(read(meetingItemId, third.id)).resolves.toBeNull()
        await expect(
          Effect.runPromise(
            brain.read(ItemId.make(meetingItemId), workspaceId),
          ),
        ).resolves.toBeNull()
        await expect(
          Effect.runPromise(
            brain.neighborhood({
              tenantId: workspaceId,
              itemId: ItemId.make(meetingItemId),
              edge: 'ATTENDED_BY',
              direction: 'outgoing',
            }),
          ),
        ).rejects.toThrow('item not found')
        await expect(attendeeKeys(meetingItemId)).resolves.toEqual(
          [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
        )
        expect(embedQuery).not.toHaveBeenCalled()
        const keywordHit = expect.objectContaining({
          item: expect.objectContaining({ id: meetingItemId }),
          bm25Score: expect.any(Number),
        })
        await expect(
          search('Calendar sync planning', ada.id),
        ).resolves.toContainEqual(keywordHit)
        await expect(search('Jane Doe', tunde.id)).resolves.toContainEqual(
          keywordHit,
        )
        await expect(
          search('Calendar sync planning', third.id),
        ).resolves.toEqual([])
        expect(JSON.stringify(notes)).not.toContain('@')
      },
    )

    it('revokes the ATTENDED_BY link and scope for a declined attendee', async () => {
      const { db } = testDb
      const {
        ada,
        tunde,
        write,
        links,
        event,
        read,
        search,
        attendeeKeys,
        planCopy,
        readCopy,
      } = await setup(db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')

      const before = event(ada.id)
      const declined = {
        ...before,
        attendees: before.attendees?.map((attendee) =>
          attendee.email === tunde.email
            ? { ...attendee, responseStatus: 'declined' }
            : attendee,
        ),
      }
      await write(ada.id, declined)

      await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
      await expect(search('Calendar sync planning', tunde.id)).resolves.toEqual(
        [],
      )
      await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
        scope: membersScope([ada.id]),
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])

      const refusal = planCopy(declined, ada.id)
      readCopy.mockResolvedValueOnce(refusal).mockResolvedValueOnce(refusal)
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await write(tunde.id)
        await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
        await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])
      }
      expect(readCopy).toHaveBeenCalledTimes(2)
      expect(readCopy).toHaveBeenLastCalledWith(
        ada.id,
        cursor.calendarKey,
        before.id,
      )

      // A copy naming another organizer cannot bypass the synced organizer.
      readCopy.mockResolvedValueOnce(refusal)
      await write(tunde.id, {
        ...event(tunde.id),
        organizer: { email: 'external@example.test' },
      })
      await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()

      await write(ada.id, before)
      await expect(read(link.meetingItemId, tunde.id)).resolves.toMatchObject({
        scope: membersScope([ada.id, tunde.id]),
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )
    })

    it('reconciles declines by canonical key when Calendar links are missing', async () => {
      const { db } = testDb
      const {
        workspaceId,
        brain,
        ada,
        tunde,
        write,
        links,
        event,
        read,
        attendeeKeys,
      } = await setup(db)

      const declined = event(tunde.id)
      const declinedCopy = {
        ...declined,
        attendees: declined.attendees?.map((attendee) =>
          attendee.self
            ? { ...attendee, responseStatus: 'declined' }
            : attendee,
        ),
      }
      await write(tunde.id, declinedCopy)
      expect(
        (await workspaceNotes(workspaceId)).some(
          (note) => note[PROPS.type] === 'meeting',
        ),
      ).toBe(false)

      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      await db
        .delete(calendarEventLink)
        .where(eq(calendarEventLink.workspaceId, workspaceId))

      await expect(
        Effect.runPromise(
          brain.readMeetingByCanonicalKey(
            WorkspaceId.make(randomUUID()),
            link.meetingKey,
          ),
        ),
      ).resolves.toBeNull()
      await expect(
        Effect.runPromise(
          brain.readMeetingByCanonicalKey(workspaceId, personSourceKey(ada.id)),
        ),
      ).resolves.toBeNull()
      await write(tunde.id, declinedCopy)

      await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
      await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
        scope: membersScope([ada.id]),
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])
    })

    it('reconciles an existing Meeting when the organizer removes the last guest', async () => {
      const { db } = testDb
      const { ada, tunde, write, links, event, read, attendeeKeys } =
        await setup(db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')

      const copy = event(ada.id)
      await write(ada.id, {
        ...copy,
        attendees: copy.attendees?.filter((attendee) => attendee.self),
      })

      await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
      await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
        scope: membersScope([ada.id]),
        body: expect.stringContaining('Attendees: Ada'),
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])
      const item = await read(link.meetingItemId)
      expect(item?.body).not.toContain('Tunde')
    })

    it('keeps a deleted Meeting revoked until a current copy confirms access', async () => {
      const { db } = testDb
      const {
        workspaceId,
        ada,
        brain,
        write,
        links,
        event,
        read,
        planCopy,
        readCopy,
      } = await setup(db)
      const copy = event(ada.id)
      const organizer = { email: 'external@example.test' }
      const accepted = {
        ...copy,
        organizer,
        attendees: [{ email: ada.email, self: true }],
      }
      await write(ada.id, accepted)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')

      const declined = {
        ...copy,
        organizer,
        attendees: [
          { email: ada.email, self: true, responseStatus: 'declined' },
        ],
      }
      await write(ada.id, declined)

      await expect(read(link.meetingItemId)).resolves.toBeNull()
      await expect(links()).resolves.toMatchObject([{ meetingItemId: null }])

      readCopy.mockResolvedValueOnce(planCopy(declined, ada.id))
      await write(ada.id, accepted)
      expect(
        (await workspaceNotes(workspaceId)).map((row) => row[SOURCE_KEY_PROP]),
      ).toEqual([personSourceKey(ada.id)])

      readCopy.mockResolvedValueOnce(planCopy(accepted, ada.id))
      await write(ada.id, accepted)
      await expect(
        Effect.runPromise(
          brain.readMeetingByCanonicalKey(workspaceId, link.meetingKey),
        ),
      ).resolves.toMatchObject({ scope: membersScope([ada.id]) })
    })

    it('does not recreate a Meeting deleted after a guest reserved its first link', async () => {
      const { db } = testDb
      const {
        workspaceId,
        ada,
        tunde,
        brain,
        uid,
        write,
        event,
        links,
        readCopy,
      } = await setup(db)
      const transaction = db.transaction.bind(db)
      let interleaved = false
      const spy = vi
        .spyOn(db, 'transaction')
        .mockImplementation(async (run, config) => {
          const result = await transaction(run, config)
          if (!interleaved && (await links()).length > 0) {
            interleaved = true
            await write(ada.id)
            const copy = event(ada.id)
            await write(ada.id, {
              ...copy,
              attendees: copy.attendees?.map((guest) => ({
                ...guest,
                responseStatus: 'declined',
              })),
            })
          }
          return result
        })
      readCopy.mockResolvedValue(null)
      await write(tunde.id)
      spy.mockRestore()
      expect(interleaved).toBe(true)
      await expect(links()).resolves.toHaveLength(2)
      await expect(
        Effect.runPromise(
          brain.readMeetingByCanonicalKey(workspaceId, `gcal:${uid}`),
        ),
      ).resolves.toBeNull()
    })

    it('ignores what a guest copy says about other members', async () => {
      const { db } = testDb
      const { ada, tunde, third, write, links, event, read } = await setup(db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')

      await write(third.id, {
        ...event(third.id),
        attendees: [
          { email: ada.email, responseStatus: 'declined' },
          { email: third.email, self: true },
        ],
      })

      await expect(read(link.meetingItemId)).resolves.toMatchObject({
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    it('lets external-organizer guests join, leave and rejoin by their own copies', async () => {
      const { db } = testDb
      const {
        ada,
        tunde,
        write,
        links,
        event,
        read,
        attendeeKeys,
        planCopy,
        readCopy,
      } = await setup(db)
      // Each guest sees only themselves and the organizer.
      const copyFor = (
        { id, email }: { id: string; email: string },
        responseStatus = 'accepted',
      ) => ({
        ...event(id),
        organizer: { email: 'external@example.test' },
        attendees: [{ email, self: true, responseStatus }],
      })
      readCopy.mockImplementation(async (id) =>
        planCopy(copyFor(id === ada.id ? ada : tunde), id),
      )
      await write(ada.id, copyFor(ada))
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const audience = async (...users: { id: string }[]) => {
        await expect(read(link.meetingItemId ?? '')).resolves.toMatchObject({
          scope: membersScope(users.map(({ id }) => id)),
        })
        await expect(attendeeKeys(link.meetingItemId ?? '')).resolves.toEqual(
          users.map(({ id }) => personSourceKey(id)).sort(),
        )
      }
      await audience(ada)
      await write(tunde.id, copyFor(tunde))
      await audience(ada, tunde)
      await write(tunde.id, copyFor(tunde, 'declined'))
      await audience(ada)
      await write(tunde.id, copyFor(tunde))
      await audience(ada, tunde)
    })

    it('keeps a guest’s private title and time edits out of the shared Meeting', async () => {
      const { db } = testDb
      const { ada, tunde, write, links, event, read } = await setup(db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const original = await read(link.meetingItemId)
      await write(tunde.id, {
        ...event(tunde.id),
        summary: 'Private nickname',
        start: { dateTime: '2026-11-28T09:00:00Z' },
      })
      await expect(read(link.meetingItemId)).resolves.toEqual(original)

      await write(ada.id, { ...event(ada.id), summary: 'Organizer rename' })
      await expect(read(link.meetingItemId)).resolves.toMatchObject({
        label: 'Organizer rename',
      })
    })

    it('shares the first guest’s title and time when another guest joins', async () => {
      const { db } = testDb
      const { ada, tunde, write, links, event, read, planCopy, readCopy } =
        await setup(db)
      const guestCopy = ({ id, email }: { id: string; email: string }) => ({
        ...event(id),
        organizer: { email: 'external@example.test' },
        attendees: [{ email, self: true, responseStatus: 'accepted' }],
      })
      readCopy.mockImplementation(async (id) =>
        planCopy(guestCopy(id === ada.id ? ada : tunde), id),
      )
      const first = { ...guestCopy(ada), summary: 'Weekly sync' }
      await write(ada.id, first)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId
      const original = await read(itemId)
      if (original === null) throw new Error('Missing Meeting')

      for (const summary of ['Private nickname', 'Another nickname']) {
        const start = { dateTime: '2026-11-28T09:00:00Z' }
        await write(ada.id, { ...first, summary, start })
        await expect(read(itemId, ada.id)).resolves.toMatchObject({
          label: summary,
          body: expect.stringContaining(start.dateTime),
        })
      }

      await write(tunde.id, { ...guestCopy(tunde), summary: 'Tunde nickname' })
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        label: 'Weekly sync',
        body: original.body,
        occurredAt: original.occurredAt,
        scope: membersScope([ada.id, tunde.id]),
      })

      await write(ada.id, { ...event(ada.id), summary: 'Organizer rename' })
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        label: 'Organizer rename',
      })
    })

    it.each(['organizer', 'guest'] as const)(
      'saves the shared details when a %s write fails after saving the Meeting',
      async (role) => {
        const { ada, brain, write, links, event, read } = await setup(testDb.db)
        const copy = {
          ...event(ada.id),
          organizer:
            role === 'organizer'
              ? { email: ada.email, self: true }
              : { email: 'external@example.test' },
          attendees: [
            { email: ada.email, self: true },
            { email: 'external@example.test' },
          ],
        }
        if (role === 'organizer') await write(ada.id, copy)
        const interrupted = {
          ...brain,
          neighborhood: () =>
            Effect.fail(new HelixError({ message: 'links unavailable' })),
        }
        await expect(
          write(ada.id, { ...copy, summary: 'Saved title' }, interrupted),
        ).rejects.toThrow('links unavailable')
        await expect(links()).resolves.toMatchObject([
          { sharedTitle: 'Saved title' },
        ])

        await write(ada.id, { ...copy, summary: 'Later edit' })
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        await expect(read(link.meetingItemId)).resolves.toMatchObject({
          label: 'Later edit',
        })
        expect(link.sharedTitle).toBe(
          role === 'organizer' ? 'Later edit' : 'Saved title',
        )
      },
    )

    it('keeps the cancelled status when it restores shared details', async () => {
      const { db } = testDb
      const { tunde, third, write, links, event, read, planCopy, readCopy } =
        await setup(db)
      const guestCopy = ({ id, email }: { id: string; email: string }) => ({
        ...event(id),
        organizer: { email: 'external@example.test' },
        attendees: [{ email, self: true, responseStatus: 'accepted' }],
      })
      await write(tunde.id, guestCopy(tunde))
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const original = await read(link.meetingItemId)
      await write(tunde.id, {
        ...guestCopy(tunde),
        summary: 'Private nickname',
      })
      await write(tunde.id, { id: 'tunde-copy', status: 'cancelled' })

      // The copy confirms access, then becomes unreadable.
      const joining = guestCopy(third)
      readCopy
        .mockResolvedValueOnce(planCopy(joining, third.id))
        .mockResolvedValueOnce(null)
      await write(third.id, joining)
      await expect(read(link.meetingItemId)).resolves.toMatchObject({
        label: original?.label,
        summary: 'Cancelled',
        body: `Status: cancelled\n${original?.body}`,
        scope: membersScope([tunde.id, third.id]),
      })
    })

    it.each(['organizer', 'guest'] as const)(
      'removes guest names and links when a %s copy hides the guest list',
      async (source) => {
        const { db } = testDb
        const { ada, tunde, write, links, event, read, attendeeKeys } =
          await setup(db)
        await write(ada.id)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const id = source === 'organizer' ? ada.id : tunde.id
        await write(id, { ...event(id), guestsCanSeeOtherGuests: false })
        const meeting = await read(link.meetingItemId, tunde.id)
        expect(meeting).toMatchObject({
          scope: membersScope([ada.id, tunde.id]),
        })
        expect(meeting?.body).not.toMatch(/Attendees|Ada|Tunde|Jane/)
        await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([])
      },
    )

    it.each(['accepted', 'declined'])(
      'keeps the guest list hidden from an outdated guest page after the organizer %s',
      async (responseStatus) => {
        const { ada, tunde, write, links, event, read, attendeeKeys } =
          await setup(testDb.db)
        await write(ada.id)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const itemId = link.meetingItemId
        const copy = event(ada.id)
        await write(ada.id, {
          ...copy,
          guestsCanSeeOtherGuests: false,
          attendees: copy.attendees?.map((guest) =>
            guest.self ? { ...guest, responseStatus } : guest,
          ),
        })

        await write(tunde.id)
        expect((await read(itemId, tunde.id))?.body).not.toContain('Attendees')
        await expect(attendeeKeys(itemId)).resolves.toEqual([])

        await write(ada.id)
        expect((await read(itemId, tunde.id))?.body).toContain('Attendees')
        await expect(attendeeKeys(itemId)).resolves.toEqual(
          [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
        )
      },
    )

    it('keeps a public guest list whose names contain line breaks', async () => {
      const { ada, tunde, write, links, event, read, attendeeKeys } =
        await setup(testDb.db)
      const copy = {
        ...event(ada.id),
        summary: 'Weekly\nsync',
        attendees: [
          ...(event(ada.id).attendees ?? []),
          { email: 'pat@example.test', displayName: 'Pat\r\nLee' },
        ],
      }
      await write(ada.id, copy)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      await write(tunde.id)
      const meeting = await read(link.meetingItemId, tunde.id)
      expect(meeting?.label).toBe('Weekly sync')
      expect(meeting?.body).toMatch(/\nAttendees: [^\n]*Pat Lee \(external\)/)
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )

      await write(tunde.id, {
        ...event(tunde.id),
        guestsCanSeeOtherGuests: false,
      })
      expect((await read(link.meetingItemId))?.body).not.toContain('Lee')
    })

    it('removes a previously synced Meeting when its invite grows past the member cap', async () => {
      const { db } = testDb
      const { workspaceId, ada, tunde, members, write, links, event, read } =
        await setup(db, 49)
      await write(ada.id)
      await write(tunde.id)
      const eventLinks = await links()
      expect(eventLinks).toHaveLength(2)
      const [link] = eventLinks
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      await expect(read(link.meetingItemId, tunde.id)).resolves.not.toBeNull()

      const oversized = {
        ...event(ada.id),
        attendees: members.map(({ id, email }) => ({
          email,
          self: id === ada.id,
          responseStatus: id === tunde.id ? 'declined' : 'accepted',
        })),
      }
      await write(ada.id, oversized)
      await expect(read(link.meetingItemId)).resolves.toBeNull()
      expect((await links()).map(({ meetingItemId }) => meetingItemId)).toEqual(
        [null, null],
      )

      await write(ada.id, oversized)
      expect(
        (await workspaceNotes(workspaceId))
          .map((row) => row[SOURCE_KEY_PROP])
          .sort(),
      ).toEqual([personSourceKey(ada.id), personSourceKey(tunde.id)].sort())
    })

    it('reconciles every ATTENDED_BY link at the 50-member limit', async () => {
      const { db } = testDb
      const { ada, write, links, members, event, attendeeKeys } = await setup(
        db,
        47,
      )
      const copy = {
        ...event(ada.id),
        attendees: members.map(({ email, id }) => ({
          email,
          self: id === ada.id,
        })),
      }
      await write(ada.id, copy)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        members.map(({ id }) => personSourceKey(id)).sort(),
      )

      await write(ada.id, { ...copy, attendees: copy.attendees.slice(0, -1) })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        members
          .slice(0, -1)
          .map(({ id }) => personSourceKey(id))
          .sort(),
      )
    })

    it('revokes a cancelled copy while another copy is active and preserves the last audience', async () => {
      const { db } = testDb
      const {
        ada,
        tunde,
        write,
        links,
        event,
        read,
        attendeeKeys,
        planCopy,
        readCopy,
      } = await setup(db)
      await write(ada.id)
      await write(tunde.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const meetingId = link.meetingItemId
      const cancellation = { id: event(tunde.id).id, status: 'cancelled' }

      await write(tunde.id, cancellation)
      const meeting = await read(meetingId, ada.id)
      expect(meeting).toMatchObject({ scope: membersScope([ada.id]) })
      expect(meeting).not.toMatchObject({ summary: 'Cancelled' })
      await expect(read(meetingId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(meetingId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])

      await write(ada.id)
      await expect(read(meetingId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(meetingId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])

      const organizerCopy = event(ada.id)
      readCopy.mockResolvedValueOnce(
        planCopy(
          {
            ...organizerCopy,
            attendees: organizerCopy.attendees?.filter(
              ({ email }) => email !== tunde.email,
            ),
          },
          ada.id,
        ),
      )
      await write(tunde.id)
      expect(
        (await links()).find(({ userId }) => userId === tunde.id),
      ).toMatchObject({
        cancelled: false,
        meetingItemId: meetingId,
      })
      await expect(read(meetingId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(meetingId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])

      await write(ada.id)
      await expect(read(meetingId, tunde.id)).resolves.toMatchObject({
        scope: membersScope([ada.id, tunde.id]),
      })
      expect(readCopy).toHaveBeenCalledTimes(2)
      await expect(attendeeKeys(meetingId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )

      await write(tunde.id, cancellation)
      await write(ada.id, { id: event(ada.id).id, status: 'cancelled' })
      await expect(read(meetingId, ada.id)).resolves.toMatchObject({
        summary: 'Cancelled',
        scope: membersScope([ada.id]),
      })
      await expect(read(meetingId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(meetingId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])
    })

    it('isolates identical event IDs when a member switches primary calendars', async () => {
      const { db } = testDb
      const { ada, brain, workspaceId, event, write, links, read } =
        await setup(db)
      const copy = event(ada.id)
      await write(ada.id, copy)
      const [original] = await links()
      if (original?.meetingItemId == null)
        throw new Error('Missing calendar link')

      const next = { ...cursor, calendarKey: 'b'.repeat(64) }
      await expect(
        compareAndSetCalendarSync(db, { workspaceId, userId: ada.id }, cursor, {
          calendarKey: next.calendarKey,
        }),
      ).resolves.toBe(true)
      const cancellation = { id: copy.id, status: 'cancelled' }
      await write(ada.id, cancellation, brain, next)
      await expect(links()).resolves.toMatchObject([
        { calendarKey: cursor.calendarKey, cancelled: false },
      ])

      await write(ada.id, { ...copy, iCalUID: randomUUID() }, brain, next)
      const switched = (await links()).find(
        (link) => link.calendarKey === next.calendarKey,
      )
      if (switched?.meetingItemId == null)
        throw new Error('Missing second calendar link')
      expect(switched.meetingItemId).not.toBe(original.meetingItemId)
      expect(switched.googleEventId).toBe(original.googleEventId)
      await write(ada.id, cancellation, brain, next)
      await expect(read(switched.meetingItemId)).resolves.toMatchObject({
        summary: 'Cancelled',
      })
      await expect(read(original.meetingItemId)).resolves.toMatchObject({
        summary: '',
      })
    })

    it('recovers an ID-only cancellation after the initial Helix write partially completes', async () => {
      const { db } = testDb
      const { ada, brain, workspaceId, uid, event, write, links } =
        await setup(db)
      const copy = event(ada.id)
      const key = `gcal:${uid}`
      const interrupted = {
        ...brain,
        addItem: (...args: Parameters<typeof brain.addItem>) =>
          args[0].type !== 'meeting'
            ? brain.addItem(...args)
            : Effect.gen(function* () {
                const pending = yield* Effect.promise(() => links())
                expect(pending).toMatchObject([
                  {
                    googleEventId: copy.id,
                    meetingKey: key,
                    meetingItemId: null,
                  },
                ])
                yield* brain.addItem(...args)
                return yield* Effect.fail(
                  new HelixError({
                    message: 'interrupted after durable write',
                  }),
                )
              }),
      }
      await expect(write(ada.id, copy, interrupted)).rejects.toThrow(
        'interrupted after durable write',
      )
      await expect(links()).resolves.toMatchObject([
        { meetingKey: key, meetingItemId: null, cancelled: false },
      ])
      await write(ada.id, { id: copy.id, status: 'cancelled' })
      await expect(
        Effect.runPromise(brain.readMeetingByCanonicalKey(workspaceId, key)),
      ).resolves.toMatchObject({ summary: 'Cancelled' })
      await expect(links()).resolves.toMatchObject([{ cancelled: true }])
    })

    it('keeps a cancelled Meeting and marks its body once when Google only sends the id', async () => {
      const { db } = testDb
      const { ada, tunde, write, links, event, read, attendeeKeys } =
        await setup(db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const original = await read(link.meetingItemId)
      const cancellation = { id: event(ada.id).id, status: 'cancelled' }
      await write(ada.id, cancellation)
      await write(ada.id, cancellation)
      await expect(read(link.meetingItemId)).resolves.toMatchObject({
        ...original,
        summary: 'Cancelled',
        body: `Status: cancelled\n${original?.body}`,
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )
    })

    it.each(['organizer', 'guest'] as const)(
      'clears a cancellation from the %s page only when the copy is still active',
      async (role) => {
        const { ada, tunde, write, event, links, read, readCopy } = await setup(
          testDb.db,
        )
        await write(ada.id)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const copy = event(ada.id)
        await write(ada.id, { id: copy.id, status: 'cancelled' })
        const syncing = role === 'organizer' ? ada : tunde
        const meeting = () => read(link.meetingItemId ?? '', tunde.id)

        for (const stale of [
          { kind: 'cancel' as const, googleEventId: event(syncing.id).id },
          null,
        ]) {
          readCopy.mockResolvedValueOnce(stale)
          await write(syncing.id)
          await expect(meeting()).resolves.toMatchObject({
            summary: 'Cancelled',
            body: expect.stringMatching(
              /^Status: cancelled\n(?!Status: cancelled)/,
            ),
          })
          expect(
            (await links()).filter(
              (row) => row.meetingItemId !== null && !row.cancelled,
            ),
          ).toEqual([])
        }

        await write(syncing.id)
        await expect(meeting()).resolves.toMatchObject({
          summary: '',
          body: expect.not.stringContaining('Status: cancelled'),
        })
      },
    )

    it('writes separate Meetings for separate occurrences', async () => {
      const { db } = testDb
      const { workspaceId, ada, uid, write, event } = await setup(db)
      const dates = ['2026-11-20T14:00:00Z', '2026-11-27T14:00:00Z']
      for (const dateTime of dates) {
        await write(ada.id, {
          ...event(ada.id),
          id: `occurrence-${dateTime}`,
          recurringEventId: 'recurring-master',
          start: { dateTime },
          originalStartTime: { dateTime },
        })
      }

      const notes = await workspaceNotes(workspaceId)
      expect(
        notes
          .filter((note) => note[PROPS.type] === 'meeting')
          .map((note) => note[SOURCE_KEY_PROP])
          .sort(),
      ).toEqual([
        `gcal:${uid}:2026-11-20T14:00:00.000Z`,
        `gcal:${uid}:2026-11-27T14:00:00.000Z`,
      ])
    })
  },
)
