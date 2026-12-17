import { randomUUID } from 'node:crypto'
import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { membersScope } from '@garden/brain/domain/scope'
import { HelixError } from '@garden/brain/errors'
import { LABELS, PROPS, SOURCE_KEY_PROP } from '@garden/brain/helix'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { EMBEDDING_DIM } from '@garden/brain/services/embeddings'
import { personSourceKey } from '@garden/brain/services/person'
import { makeWorkerBrainLive } from '@garden/brain/services/worker'
import {
  account,
  calendarEventLink,
  calendarMeeting,
  calendarSyncState,
  member,
  organization,
  user,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq, sql } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Db } from '../db'
import type { GoogleCalendarEvent } from '../google-calendar-reader'
import { expireMeetingAccess } from './expire-access'
import { planMeeting } from './plan'
import {
  beginCalendarSync,
  calendarWindowStart,
  compareAndSetCalendarSync,
} from './sync-state'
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

async function setup(
  db: Db,
  extraMembers = 0,
  connected: 'all' | 'ada' = 'all',
) {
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
  const connect = (...userIds: string[]) =>
    db.insert(calendarSyncState).values(
      userIds.map((id) => ({
        workspaceId,
        userId: id,
        lastSyncedAt: new Date(),
        ...cursorFor(id),
      })),
    )
  await connect(
    ...(connected === 'ada' ? [ada.id] : members.map(({ id }) => id)),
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
    id:
      userId === ada.id
        ? 'ada-copy'
        : userId === tunde.id
          ? 'tunde-copy'
          : 'third-copy',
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
  const externalEvent = (userId: string) => ({
    ...event(userId),
    organizer: {
      email: 'organizer@example.test',
      displayName: 'External organizer',
    },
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
        organizerUserId: membersByEmail.get(
          copy.organizer?.email?.toLowerCase() ?? '',
        )?.id,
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
    externalEvent,
    connect,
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

    it('rejects a superseded run with the same token', async () => {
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
        cursor.runId,
      )
      expect(claimedCursor).toMatchObject({ ...cursor, runId: 'new-run' })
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

      // The run can also lose its cursor while it decides what to save.
      const addItem = vi.fn(brain.addItem)
      await expect(
        write(
          ada.id,
          { ...copy, summary: 'Stale update' },
          {
            ...brain,
            addItem,
            readNoteByCanonicalKey: (...args) =>
              Effect.promise(() =>
                beginCalendarSync(
                  db,
                  owner,
                  'newest-run',
                  new Date(),
                  'new-run',
                ),
              ).pipe(
                Effect.andThen(() => brain.readNoteByCanonicalKey(...args)),
              ),
          },
          { ...cursor, runId: 'new-run' },
        ),
      ).resolves.toEqual({ kind: 'superseded' })
      expect(
        addItem.mock.calls.filter(([item]) => item.type === 'meeting'),
      ).toEqual([])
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

    it.each(['external', 'unconnected workspace member'] as const)(
      'shares an %s organizer’s Meeting when only one invited member connects',
      async (organizer) => {
        const {
          workspaceId,
          ada,
          tunde,
          third,
          members,
          uid,
          event,
          externalEvent,
          write,
          links,
          read,
          search,
          attendeeKeys,
        } = await setup(testDb.db, 1, 'ada')
        const organizerMember = members[3]
        if (organizerMember === undefined) throw new Error('Missing organizer')
        const copy =
          organizer === 'external'
            ? externalEvent(ada.id)
            : { ...event(ada.id), organizer: { email: organizerMember.email } }
        const audience =
          organizer === 'external'
            ? [ada, tunde]
            : [ada, tunde, organizerMember]
        await write(ada.id, copy)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const meetingId = link.meetingItemId

        expect(
          (await workspaceNotes(workspaceId)).filter(
            (note) => note[SOURCE_KEY_PROP] === `gcal:${uid}`,
          ),
        ).toHaveLength(1)
        await expect(links()).resolves.toHaveLength(1)
        for (const member of audience) {
          await expect(read(meetingId, member.id)).resolves.toMatchObject({
            attendeeUserIds: audience.map(({ id }) => id).sort(),
            scope: membersScope(audience.map(({ id }) => id)),
            origin: { actor: { _tag: 'Human', userId: ada.id } },
          })
          await expect(
            search('Calendar sync planning', member.id),
          ).resolves.toContainEqual(
            expect.objectContaining({
              item: expect.objectContaining({ id: meetingId }),
            }),
          )
        }
        await expect(read(meetingId, third.id)).resolves.toBeNull()
        await expect(
          search('Calendar sync planning', third.id),
        ).resolves.toEqual([])
        await expect(attendeeKeys(meetingId)).resolves.toEqual(
          audience.map(({ id }) => personSourceKey(id)).sort(),
        )
        if (organizer === 'external')
          expect((await read(meetingId))?.body).toContain(
            'External organizer (external)',
          )
      },
    )

    it.each(['declines', 'is removed'] as const)(
      'revokes access and the link when Tunde %s on the external organizer’s invite',
      async (change) => {
        const {
          ada,
          tunde,
          write,
          links,
          externalEvent,
          connect,
          read,
          search,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(testDb.db, 0, 'ada')
        const copy = externalEvent(ada.id)
        await write(ada.id, copy)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')

        const changed = {
          ...copy,
          attendees: copy.attendees?.flatMap((attendee) =>
            attendee.email !== tunde.email
              ? [attendee]
              : change === 'declines'
                ? [{ ...attendee, responseStatus: 'declined' }]
                : [],
          ),
        }
        const staleGuest = externalEvent(tunde.id)
        readCopy.mockImplementation(async (id) =>
          planCopy(id === ada.id ? changed : staleGuest, id),
        )
        await write(ada.id, changed)

        await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
          attendeeUserIds: [ada.id],
          scope: membersScope([ada.id]),
        })
        await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
        await expect(
          search('Calendar sync planning', tunde.id),
        ).resolves.toEqual([])
        await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])

        await connect(tunde.id)
        await write(tunde.id, staleGuest)
        await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
        await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])
      },
    )

    it('uses the fresh lead audience when an outdated page would restore access', async () => {
      const {
        ada,
        tunde,
        third,
        write,
        externalEvent,
        links,
        read,
        planCopy,
        readCopy,
        attendeeKeys,
      } = await setup(testDb.db, 0, 'ada')
      const original = externalEvent(ada.id)
      await write(ada.id, original)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId
      const removed = {
        ...original,
        attendees: original.attendees?.filter(
          ({ email }) => email !== tunde.email,
        ),
      }
      await write(ada.id, removed)
      await expect(read(itemId, tunde.id)).resolves.toBeNull()

      const current = {
        ...removed,
        attendees: [...(removed.attendees ?? []), { email: third.email }],
      }
      readCopy.mockResolvedValue(planCopy(current, ada.id))
      await write(ada.id, original)
      await expect(read(itemId, tunde.id)).resolves.toBeNull()
      await expect(read(itemId, third.id)).resolves.toMatchObject({
        attendeeUserIds: [ada.id, third.id].sort(),
        scope: membersScope([ada.id, third.id]),
      })
      await expect(attendeeKeys(itemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(third.id)].sort(),
      )
    })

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
        attendeeUserIds: [ada.id],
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
      expect(readCopy).toHaveBeenCalledWith(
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
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )
    })

    it('keeps a guest declined when the lead still lists them but their page is stale', async () => {
      const {
        ada,
        tunde,
        write,
        event,
        links,
        read,
        readCopy,
        planCopy,
        attendeeKeys,
      } = await setup(testDb.db)
      await write(ada.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')

      const guestCopy = event(tunde.id)
      const declinedCopy = {
        ...guestCopy,
        attendees: guestCopy.attendees?.map((guest) =>
          guest.self ? { ...guest, responseStatus: 'declined' } : guest,
        ),
      }
      await write(tunde.id, declinedCopy)
      readCopy.mockImplementation(async (id) =>
        planCopy(id === tunde.id ? declinedCopy : event(id), id),
      )

      await write(tunde.id, guestCopy)
      await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])

      readCopy.mockImplementation(async (id) => planCopy(event(id), id))
      await write(tunde.id, guestCopy)
      await expect(read(link.meetingItemId, tunde.id)).resolves.toMatchObject({
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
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
          brain.readNoteByCanonicalKey({
            tenantId: WorkspaceId.make(randomUUID()),
            key: link.meetingKey,
            type: 'meeting',
          }),
        ),
      ).resolves.toBeNull()
      await expect(
        Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: personSourceKey(ada.id),
            type: 'meeting',
          }),
        ),
      ).resolves.toBeNull()
      await write(tunde.id, declinedCopy)

      await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
      await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
        attendeeUserIds: [ada.id],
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
        attendeeUserIds: [ada.id],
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
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: link.meetingKey,
            type: 'meeting',
          }),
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
        planCopy,
        readCopy,
      } = await setup(db)
      const transaction = db.transaction.bind(db)
      let interleaved = false
      let currentAdaCopy = event(ada.id)
      const spy = vi
        .spyOn(db, 'transaction')
        .mockImplementation(async (run, config) => {
          const result = await transaction(run, config)
          if (!interleaved && (await links()).length > 0) {
            interleaved = true
            await write(ada.id)
            await expect(
              Effect.runPromise(
                brain.readNoteByCanonicalKey({
                  tenantId: workspaceId,
                  key: `gcal:${uid}`,
                  type: 'meeting',
                }),
              ),
            ).resolves.not.toBeNull()
            currentAdaCopy = {
              ...currentAdaCopy,
              attendees: currentAdaCopy.attendees?.map((guest) => ({
                ...guest,
                responseStatus: 'declined',
              })),
            }
            await write(ada.id, currentAdaCopy)
          }
          return result
        })
      readCopy.mockImplementation(async (id) =>
        id === ada.id ? planCopy(currentAdaCopy, id) : null,
      )
      await write(tunde.id)
      spy.mockRestore()
      expect(interleaved).toBe(true)
      await expect(links()).resolves.toHaveLength(2)
      await expect(
        Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: `gcal:${uid}`,
            type: 'meeting',
          }),
        ),
      ).resolves.toBeNull()
    })

    describe('overlapping saves', () => {
      /** Runs `run` once, right before the first Meeting call to `method`. */
      const beforeFirst = (
        brain: BrainShape,
        method: 'addItem' | 'linkItems' | 'unlinkItems',
        run: () => Promise<unknown>,
      ): { writer: BrainShape; ran: () => boolean } => {
        let ran = false
        const interleave = Effect.promise(async () => {
          if (ran) return
          ran = true
          await run()
        })
        return {
          ran: () => ran,
          writer: {
            ...brain,
            addItem: (...args) =>
              method === 'addItem' && args[0].type === 'meeting'
                ? Effect.andThen(interleave, () => brain.addItem(...args))
                : brain.addItem(...args),
            linkItems: (...args) =>
              method === 'linkItems'
                ? Effect.andThen(interleave, () => brain.linkItems(...args))
                : brain.linkItems(...args),
            unlinkItems: (...args) =>
              method === 'unlinkItems'
                ? Effect.andThen(interleave, () => brain.unlinkItems(...args))
                : brain.unlinkItems(...args),
          },
        }
      }
      const withResponse = (
        copy: GoogleCalendarEvent,
        email: string,
        responseStatus: string,
      ): GoogleCalendarEvent => ({
        ...copy,
        attendees: copy.attendees?.map((guest) =>
          guest.email === email ? { ...guest, responseStatus } : guest,
        ),
      })

      it('holds no transaction open during Helix and Google calls', async () => {
        const { db } = testDb
        const { workspaceId, ada, tunde, brain, uid, event, write, ...rest } =
          await setup(db)
        const open: Record<string, number> = {}
        const record = async (call: string) => {
          const { rows } = await db.execute<{ count: number }>(sql`
            select count(*)::int as count from pg_stat_activity
            where datname = current_database()
              and state like 'idle in transaction%'
          `)
          open[call] = Math.max(open[call] ?? 0, rows[0]?.count ?? 0)
        }
        const recorded = <A, E>(call: string, run: () => Effect.Effect<A, E>) =>
          Effect.andThen(
            Effect.promise(() => record(call)),
            run,
          )
        const watched: BrainShape = {
          ...brain,
          addItem: (...args) =>
            args[0].type === 'meeting'
              ? recorded('addItem', () => brain.addItem(...args))
              : brain.addItem(...args),
          readNoteByCanonicalKey: (...args) =>
            recorded('read', () => brain.readNoteByCanonicalKey(...args)),
          deleteMeeting: (...args) =>
            recorded('delete', () => brain.deleteMeeting(...args)),
          neighborhood: (...args) =>
            recorded('neighborhood', () => brain.neighborhood(...args)),
          linkItems: (...args) =>
            recorded('link', () => brain.linkItems(...args)),
          unlinkItems: (...args) =>
            recorded('unlink', () => brain.unlinkItems(...args)),
        }
        rest.readCopy.mockImplementation(async (id) => {
          await record('google')
          return rest.planCopy(event(id), id)
        })
        await write(ada.id, undefined, watched)
        await write(tunde.id, undefined, watched)
        const cancel = (id: string) =>
          write(id, { id: event(id).id, status: 'cancelled' }, watched)
        await cancel(tunde.id)
        const alone = withResponse(event(ada.id), ada.email, 'declined')
        await write(
          ada.id,
          withResponse(alone, tunde.email, 'declined'),
          watched,
        )
        await expect(
          Effect.runPromise(
            brain.readNoteByCanonicalKey({
              tenantId: workspaceId,
              key: `gcal:${uid}`,
              type: 'meeting',
            }),
          ),
        ).resolves.toBeNull()
        expect(open).toEqual({
          addItem: 0,
          delete: 0,
          google: 0,
          link: 0,
          neighborhood: 0,
          read: 0,
          unlink: 0,
        })
      })

      it.each([
        ['saves the Meeting', 'addItem'],
        ['links its attendees', 'linkItems'],
      ] as const)(
        'keeps out a guest who declines just before the lead %s',
        async (_, method) => {
          const {
            ada,
            tunde,
            brain,
            event,
            write,
            links,
            read,
            attendeeKeys,
            planCopy,
            readCopy,
          } = await setup(testDb.db)
          const invited = event(ada.id)
          await write(ada.id, {
            ...invited,
            attendees: invited.attendees?.filter(
              ({ email }) => email !== tunde.email,
            ),
          })
          const itemId = (await links())[0]?.meetingItemId
          if (itemId == null) throw new Error('Missing calendar link')

          let response = 'accepted'
          const current = (id: string) =>
            withResponse(event(id), tunde.email, response)
          readCopy.mockImplementation(async (id) => planCopy(current(id), id))
          const { writer, ran } = beforeFirst(brain, method, async () => {
            response = 'declined'
            await write(tunde.id, current(tunde.id))
          })
          await write(ada.id, invited, writer)
          expect(ran()).toBe(true)
          await expect(read(itemId)).resolves.toMatchObject({
            attendeeUserIds: [ada.id],
            scope: membersScope([ada.id]),
          })
          await expect(attendeeKeys(itemId)).resolves.toEqual([
            personSourceKey(ada.id),
          ])
        },
      )

      it('rereads Google when the Meeting it creates was already created and deleted', async () => {
        const {
          workspaceId,
          ada,
          tunde,
          brain,
          uid,
          event,
          write,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(testDb.db)
        let response = 'accepted'
        const current = (id: string) => ({
          ...withResponse(event(id), tunde.email, response),
          guestsCanSeeOtherGuests: id === ada.id,
        })
        readCopy.mockImplementation(async (id) => planCopy(current(id), id))
        const meeting = () =>
          Effect.runPromise(
            brain.readNoteByCanonicalKey({
              tenantId: workspaceId,
              key: `gcal:${uid}`,
              type: 'meeting',
            }),
          )
        const { writer, ran } = beforeFirst(brain, 'addItem', async () => {
          await write(tunde.id, current(tunde.id))
          await expect(meeting()).resolves.toMatchObject({
            attendeeUserIds: [tunde.id],
            scope: membersScope([tunde.id]),
          })
          response = 'declined'
          await write(tunde.id, current(tunde.id))
          await expect(meeting()).resolves.toBeNull()
        })
        await write(ada.id, undefined, writer)
        expect(ran()).toBe(true)
        const saved = await meeting()
        expect(saved).toMatchObject({ scope: membersScope([ada.id]) })
        await expect(attendeeKeys(saved?.id ?? '')).resolves.toEqual([
          personSourceKey(ada.id),
        ])
      })

      it('keeps a guest whose copy syncs just before the lead hides the guest list', async () => {
        const { db } = testDb
        const { ada, tunde, brain, event, write, links, read, ...rest } =
          await setup(db)
        await write(ada.id)
        const itemId = (await links())[0]?.meetingItemId
        if (itemId == null) throw new Error('Missing calendar link')
        const hidden = (id: string) => ({
          ...event(id),
          organizer: { email: 'organizer@example.test' },
          guestsCanSeeOtherGuests: false,
        })
        rest.readCopy.mockImplementation(async (id) =>
          rest.planCopy(hidden(id), id),
        )
        const transaction = db.transaction.bind(db)
        let decided = false
        const spy = vi
          .spyOn(db, 'transaction')
          .mockImplementation(async (run, config) => {
            if (decided) {
              spy.mockRestore()
              await write(tunde.id, hidden(tunde.id))
            }
            return transaction(run, config)
          })
        await write(ada.id, hidden(ada.id), {
          ...brain,
          readNoteByCanonicalKey: (...args) =>
            Effect.tap(brain.readNoteByCanonicalKey(...args), () =>
              Effect.sync(() => {
                decided = true
              }),
            ),
        })
        await expect(read(itemId)).resolves.toMatchObject({
          attendeeUserIds: [ada.id, tunde.id].sort(),
          scope: membersScope([ada.id, tunde.id]),
        })
        expect((await links()).map((row) => row.meetingItemId)).toEqual([
          itemId,
          itemId,
        ])
      })

      it('lets every guest of a hidden guest list join at once', async () => {
        const {
          workspaceId,
          members,
          uid,
          write,
          links,
          externalEvent,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(testDb.db, 5)
        const copy = (id: string) => ({
          ...externalEvent(id),
          guestsCanSeeOtherGuests: false,
          attendees: members
            .filter((guest) => guest.id === id)
            .map(({ email }) => ({ email, self: true })),
        })
        readCopy.mockImplementation(async (id) => planCopy(copy(id), id))
        await Promise.all(members.map(({ id }) => write(id, copy(id))))
        const saved = (await workspaceNotes(workspaceId)).filter(
          (note) => note[SOURCE_KEY_PROP] === `gcal:${uid}`,
        )
        expect(saved).toHaveLength(1)
        const itemId = String(saved[0]?.$id)
        expect(saved[0]?.[PROPS.scopeUserIds]).toHaveLength(members.length)
        await expect(attendeeKeys(itemId)).resolves.toEqual(
          members.map(({ id }) => personSourceKey(id)).sort(),
        )
        expect((await links()).map((row) => row.meetingItemId)).toEqual(
          members.map(() => itemId),
        )
      })

      it('restores the link of a guest who syncs while their access expires', async () => {
        const { db } = testDb
        const {
          workspaceId,
          ada,
          tunde,
          brain,
          write,
          links,
          read,
          externalEvent,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(db)
        const copy = (id: string) => ({
          ...externalEvent(id),
          guestsCanSeeOtherGuests: false,
        })
        readCopy.mockImplementation(async (id) => planCopy(copy(id), id))
        await write(ada.id, copy(ada.id))
        await write(tunde.id, copy(tunde.id))
        const itemId = (await links())[0]?.meetingItemId
        if (itemId == null) throw new Error('Missing calendar link')
        const setTundeSync = (lastSyncedAt: Date) =>
          db
            .update(calendarSyncState)
            .set({ lastSyncedAt })
            .where(
              and(
                eq(calendarSyncState.workspaceId, workspaceId),
                eq(calendarSyncState.userId, tunde.id),
              ),
            )
        await setTundeSync(new Date(Date.now() - 24 * 60 * 60 * 1000))
        const { writer, ran } = beforeFirst(brain, 'unlinkItems', async () => {
          await expect(read(itemId, tunde.id)).resolves.toBeNull()
          await setTundeSync(new Date())
          await write(tunde.id, copy(tunde.id))
        })
        await Effect.runPromise(
          expireMeetingAccess(db).pipe(Effect.provideService(Brain, writer)),
        )
        expect(ran()).toBe(true)
        await expect(read(itemId, tunde.id)).resolves.toMatchObject({
          attendeeUserIds: [ada.id, tunde.id].sort(),
          scope: membersScope([ada.id, tunde.id]),
        })
        await expect(attendeeKeys(itemId)).resolves.toEqual(
          [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
        )
        expect((await links()).map((row) => row.meetingItemId)).toEqual([
          itemId,
          itemId,
        ])
      })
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
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    it.each(['hidden', 'omitted'] as const)(
      'keeps attendees whose own copies confirm them when the lead guest list is %s',
      async (guestList) => {
        const {
          ada,
          tunde,
          third,
          write,
          links,
          externalEvent,
          read,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(testDb.db)
        const incomplete =
          guestList === 'hidden'
            ? { guestsCanSeeOtherGuests: false }
            : { attendeesOmitted: true }
        const adaCopy = { ...externalEvent(ada.id), ...incomplete }
        const tundeCopy = { ...externalEvent(tunde.id), ...incomplete }
        readCopy.mockImplementation(async (id) =>
          planCopy(id === ada.id ? adaCopy : tundeCopy, id),
        )
        await write(ada.id, adaCopy)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const itemId = link.meetingItemId

        await expect(read(itemId, tunde.id)).resolves.toBeNull()
        await expect(attendeeKeys(itemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])
        await write(tunde.id, tundeCopy)
        await expect(read(itemId, tunde.id)).resolves.toMatchObject({
          attendeeUserIds: [ada.id, tunde.id].sort(),
          scope: membersScope([ada.id, tunde.id]),
        })

        const incompleteChange = {
          ...adaCopy,
          attendees: [{ email: ada.email, self: true }, { email: third.email }],
        }
        readCopy.mockResolvedValue(planCopy(incompleteChange, ada.id))
        await write(ada.id, incompleteChange)
        expect((await read(itemId))?.body).not.toContain('Attendees')
        await expect(read(itemId, tunde.id)).resolves.toMatchObject({
          attendeeUserIds: [ada.id, tunde.id].sort(),
          scope: membersScope([ada.id, tunde.id]),
        })
        await expect(read(itemId, third.id)).resolves.toBeNull()
        await expect(attendeeKeys(itemId)).resolves.toEqual(
          [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
        )

        await write(tunde.id, {
          ...tundeCopy,
          attendees: [
            { email: tunde.email, self: true, responseStatus: 'declined' },
          ],
        })
        await expect(read(itemId, tunde.id)).resolves.toBeNull()
        await expect(attendeeKeys(itemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])
      },
    )

    it.each([
      { change: 'never connected Calendar', leadResponse: 'accepted' },
      { change: 'stopped syncing a day ago', leadResponse: 'accepted' },
      { change: 'left the workspace', leadResponse: 'accepted' },
      { change: 'stopped syncing a day ago', leadResponse: 'declined' },
    ] as const)(
      'revokes a guest who $change when the $leadResponse lead copy hides its guest list',
      async ({ change, leadResponse }) => {
        const { db } = testDb
        const {
          workspaceId,
          ada,
          tunde,
          third,
          connect,
          write,
          links,
          externalEvent,
          read,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(db, 0, 'ada')
        const withThird = (userId: string) => {
          const copy = externalEvent(userId)
          return {
            ...copy,
            attendees: [
              ...(copy.attendees ?? []),
              { email: third.email, self: userId === third.id },
            ],
          }
        }
        const copies = new Map<string, GoogleCalendarEvent>(
          [ada, tunde, third].map(({ id }) => [id, withThird(id)]),
        )
        readCopy.mockImplementation(async (id) => {
          const copy = copies.get(id)
          return copy === undefined ? null : planCopy(copy, id)
        })
        await write(ada.id, copies.get(ada.id))
        await connect(third.id)
        await write(third.id, copies.get(third.id))
        if (change !== 'never connected Calendar') {
          await connect(tunde.id)
          await write(tunde.id, copies.get(tunde.id))
        }
        const itemId = (await links())[0]?.meetingItemId
        if (itemId == null) throw new Error('Missing calendar link')
        await expect(read(itemId)).resolves.toMatchObject({
          attendeeUserIds: [ada.id, tunde.id, third.id].sort(),
          scope: membersScope([ada.id, tunde.id, third.id]),
        })

        if (change === 'stopped syncing a day ago') {
          await db
            .update(calendarSyncState)
            .set({ lastSyncedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
            .where(
              and(
                eq(calendarSyncState.workspaceId, workspaceId),
                eq(calendarSyncState.userId, tunde.id),
              ),
            )
        }
        if (change === 'left the workspace') {
          await db
            .delete(member)
            .where(
              and(
                eq(member.organizationId, workspaceId),
                eq(member.userId, tunde.id),
              ),
            )
        }
        copies.set(ada.id, {
          ...withThird(ada.id),
          guestsCanSeeOtherGuests: false,
          attendees: [
            { email: ada.email, self: true, responseStatus: leadResponse },
          ],
        })
        await write(ada.id, copies.get(ada.id))

        const audience =
          leadResponse === 'declined' ? [third.id] : [ada.id, third.id]
        await expect(read(itemId)).resolves.toMatchObject({
          attendeeUserIds: [...audience].sort(),
          scope: membersScope(audience),
        })
        await expect(read(itemId, tunde.id)).resolves.toBeNull()
        await expect(attendeeKeys(itemId)).resolves.toEqual(
          audience.map(personSourceKey).sort(),
        )
      },
    )

    it('keeps a guest whose first Calendar sync is still running when the lead hides the guest list', async () => {
      const { db } = testDb
      const {
        workspaceId,
        ada,
        tunde,
        write,
        links,
        externalEvent,
        read,
        planCopy,
        readCopy,
      } = await setup(db)
      const hidden = (id: string) => ({
        ...externalEvent(id),
        guestsCanSeeOtherGuests: false,
      })
      readCopy.mockImplementation(async (id) => planCopy(hidden(id), id))
      const windowStart = calendarWindowStart(new Date())
      await db
        .update(calendarSyncState)
        .set({ lastSyncedAt: null, windowStart })
        .where(
          and(
            eq(calendarSyncState.workspaceId, workspaceId),
            eq(calendarSyncState.userId, tunde.id),
          ),
        )
      await write(ada.id, hidden(ada.id))
      await write(tunde.id, hidden(tunde.id), undefined, {
        ...cursor,
        calendarKey: tunde.id,
        windowStart,
      })
      await write(ada.id, { ...hidden(ada.id), summary: 'Renamed' })
      const itemId = (await links())[0]?.meetingItemId
      if (itemId == null) throw new Error('Missing calendar link')
      await expect(read(itemId)).resolves.toMatchObject({
        label: 'Renamed',
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    it('restores a revoked guest once their own copy confirms the invite again', async () => {
      const { db } = testDb
      const {
        workspaceId,
        ada,
        tunde,
        write,
        links,
        externalEvent,
        read,
        planCopy,
        readCopy,
      } = await setup(db)
      const hidden = (id: string) => ({
        ...externalEvent(id),
        guestsCanSeeOtherGuests: false,
      })
      readCopy.mockImplementation(async (id) => planCopy(hidden(id), id))
      await write(ada.id, hidden(ada.id))
      await write(tunde.id, hidden(tunde.id))
      const itemId = (await links())[0]?.meetingItemId
      if (itemId == null) throw new Error('Missing calendar link')
      const setTundeSync = (lastSyncedAt: Date) =>
        db
          .update(calendarSyncState)
          .set({ lastSyncedAt })
          .where(
            and(
              eq(calendarSyncState.workspaceId, workspaceId),
              eq(calendarSyncState.userId, tunde.id),
            ),
          )
      await setTundeSync(new Date(Date.now() - 24 * 60 * 60 * 1000))
      await write(ada.id, hidden(ada.id))
      await expect(read(itemId, tunde.id)).resolves.toBeNull()

      await setTundeSync(new Date())
      await write(tunde.id, hidden(tunde.id))
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    describe('access expiry', () => {
      const hoursAgo = (hours: number) =>
        new Date(Date.now() - hours * 60 * 60 * 1000)
      const dayAgo = () => hoursAgo(24)

      async function setupExpiry(guestList: 'hidden' | 'visible' = 'hidden') {
        const context = await setup(testDb.db)
        const { workspaceId, ada, tunde, brain, externalEvent } = context
        const copy = (id: string) => ({
          ...externalEvent(id),
          guestsCanSeeOtherGuests: guestList === 'visible',
        })
        context.readCopy.mockImplementation(async (id) =>
          context.planCopy(copy(id), id),
        )
        await context.write(ada.id, copy(ada.id))
        await context.write(tunde.id, copy(tunde.id))
        const itemId = (await context.links())[0]?.meetingItemId
        if (itemId == null) throw new Error('Missing calendar link')
        const audience = membersScope([ada.id, tunde.id])
        await expect(context.read(itemId)).resolves.toMatchObject({
          scope: audience,
        })
        const setSync = (
          userId: string,
          values: Partial<typeof calendarSyncState.$inferInsert>,
        ) =>
          testDb.db
            .update(calendarSyncState)
            .set(values)
            .where(
              and(
                eq(calendarSyncState.workspaceId, workspaceId),
                eq(calendarSyncState.userId, userId),
              ),
            )
        const connectAccount = (userId: string) =>
          testDb.db.insert(account).values({
            workspaceId,
            userId,
            accountId: userId,
            providerId: 'executor:google_calendar:primary',
            status: 'connected',
          })
        const expire = (writer = brain) =>
          Effect.runPromise(
            expireMeetingAccess(testDb.db).pipe(
              Effect.provideService(Brain, writer),
            ),
          )
        return {
          ...context,
          copy,
          itemId,
          audience,
          setSync,
          connectAccount,
          expire,
        }
      }

      it.each(['disconnected', 'needs_reconnect', 'failed'] as const)(
        'revokes a %s guest after 24 hours when the event never changes',
        async (reason) => {
          const {
            ada,
            tunde,
            itemId,
            audience,
            setSync,
            connectAccount,
            expire,
            read,
            links,
            attendeeKeys,
          } = await setupExpiry()
          if (reason !== 'disconnected') {
            await connectAccount(tunde.id)
            await setSync(tunde.id, { status: reason })
          }
          await setSync(tunde.id, {
            lastSyncedAt: new Date(dayAgo().getTime() + 60_000),
          })
          await expire()
          await expect(read(itemId)).resolves.toMatchObject({
            scope: audience,
          })

          await setSync(tunde.id, { lastSyncedAt: dayAgo() })
          await expire()
          const expected = { scope: membersScope([ada.id]) }
          await expect(read(itemId)).resolves.toMatchObject(expected)
          await expect(read(itemId, tunde.id)).resolves.toBeNull()
          await expect(attendeeKeys(itemId)).resolves.toEqual([
            personSourceKey(ada.id),
          ])
          expect(
            (await links()).find(({ userId }) => userId === tunde.id),
          ).toMatchObject({ meetingItemId: null })

          await expire()
          await expect(read(itemId)).resolves.toMatchObject(expected)
        },
      )

      it.each(['idle', 'syncing'] as const)(
        'lets a connected %s calendar catch up for 48 hours before expiring its access',
        async (status) => {
          const {
            ada,
            tunde,
            itemId,
            audience,
            setSync,
            connectAccount,
            expire,
            read,
            links,
            attendeeKeys,
          } = await setupExpiry()
          await connectAccount(tunde.id)
          await setSync(tunde.id, {
            status,
            lastSyncedAt: new Date(hoursAgo(48).getTime() + 60_000),
          })
          await expire()
          await expect(read(itemId)).resolves.toMatchObject({
            scope: audience,
          })

          await setSync(tunde.id, { lastSyncedAt: hoursAgo(48) })
          await expire()
          await expect(read(itemId)).resolves.toMatchObject({
            attendeeUserIds: [ada.id],
            scope: membersScope([ada.id]),
          })
          await expect(read(itemId, tunde.id)).resolves.toBeNull()
          await expect(attendeeKeys(itemId)).resolves.toEqual([
            personSourceKey(ada.id),
          ])
          expect(
            (await links()).find(({ userId }) => userId === tunde.id),
          ).toMatchObject({ meetingItemId: null })
        },
      )

      it('revokes a connected guest whose full sync has run for 24 hours', async () => {
        const {
          ada,
          tunde,
          itemId,
          audience,
          setSync,
          connectAccount,
          expire,
          read,
        } = await setupExpiry()
        await connectAccount(tunde.id)
        const fullSyncSince = (startedAt: Date) => ({
          status: 'syncing' as const,
          lastSyncedAt: null,
          windowStart: calendarWindowStart(startedAt),
        })
        await setSync(
          tunde.id,
          fullSyncSince(new Date(dayAgo().getTime() + 60_000)),
        )
        await expire()
        await expect(read(itemId)).resolves.toMatchObject({ scope: audience })

        await setSync(tunde.id, fullSyncSince(dayAgo()))
        await expire()
        await expect(read(itemId)).resolves.toMatchObject({
          attendeeUserIds: [ada.id],
          scope: membersScope([ada.id]),
        })
      })

      it('revokes a connected guest who left the workspace', async () => {
        const {
          workspaceId,
          ada,
          tunde,
          itemId,
          setSync,
          connectAccount,
          expire,
          read,
        } = await setupExpiry()
        await connectAccount(tunde.id)
        await setSync(tunde.id, { lastSyncedAt: dayAgo() })
        const membership = and(
          eq(member.organizationId, workspaceId),
          eq(member.userId, tunde.id),
        )
        await testDb.db.delete(member).where(membership)
        await expire()
        await testDb.db
          .insert(member)
          .values({ organizationId: workspaceId, userId: tunde.id })
        await expect(read(itemId, tunde.id)).resolves.toBeNull()
        await expect(read(itemId, ada.id)).resolves.not.toBeNull()
      })

      it('keeps everyone the lead lists when the guest list is complete', async () => {
        const { ada, tunde, itemId, audience, setSync, expire, read } =
          await setupExpiry('visible')
        await setSync(ada.id, { lastSyncedAt: dayAgo() })
        await setSync(tunde.id, { lastSyncedAt: dayAgo() })
        await expire()
        await expect(read(itemId)).resolves.toMatchObject({ scope: audience })
      })

      it('stops expiring access once the lead shows the guest list again', async () => {
        const {
          workspaceId,
          ada,
          tunde,
          itemId,
          audience,
          setSync,
          expire,
          read,
          write,
          externalEvent,
        } = await setupExpiry()
        await write(ada.id, externalEvent(ada.id))
        await expect(
          testDb.db
            .select()
            .from(calendarMeeting)
            .where(eq(calendarMeeting.workspaceId, workspaceId)),
        ).resolves.toMatchObject([{ attendeesIncomplete: false }])
        await setSync(tunde.id, { lastSyncedAt: dayAgo() })
        await expire()
        await expect(read(itemId)).resolves.toMatchObject({ scope: audience })
      })

      it('deletes a Meeting nobody can confirm and reimports it on the next sync', async () => {
        const {
          ada,
          tunde,
          copy,
          itemId,
          setSync,
          expire,
          read,
          write,
          links,
        } = await setupExpiry()
        await setSync(ada.id, { lastSyncedAt: dayAgo() })
        await setSync(tunde.id, { lastSyncedAt: dayAgo() })
        await expire()
        await expect(read(itemId)).resolves.toBeNull()
        expect((await links()).map((row) => row.meetingItemId)).toEqual([
          null,
          null,
        ])

        await setSync(tunde.id, { lastSyncedAt: new Date() })
        await write(tunde.id, copy(tunde.id))
        const restored = (await links()).find(
          ({ userId }) => userId === tunde.id,
        )?.meetingItemId
        if (restored == null) throw new Error('Missing restored Meeting')
        await expect(read(restored)).resolves.toMatchObject({
          attendeeUserIds: [tunde.id],
          scope: membersScope([tunde.id]),
        })
      })

      it('retries a Meeting whose links could not be removed', async () => {
        const {
          workspaceId,
          ada,
          tunde,
          brain,
          itemId,
          setSync,
          expire,
          read,
          attendeeKeys,
        } = await setupExpiry()
        await setSync(tunde.id, { lastSyncedAt: dayAgo() })
        const error = vi
          .spyOn(console, 'error')
          .mockImplementation(() => undefined)
        await expire({
          ...brain,
          unlinkItems: () =>
            Effect.fail(
              new HelixError({
                message: 'unavailable guest@example.test',
                status: 503,
              }),
            ),
        })
        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'calendar_access.expire_failed',
            workspaceId,
            errors: ['HelixError: 503'],
          }),
        )
        expect(JSON.stringify(error.mock.calls)).not.toContain(
          'guest@example.test',
        )
        error.mockRestore()
        await expect(read(itemId, tunde.id)).resolves.toBeNull()
        await expire()
        await expect(attendeeKeys(itemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])
      })

      it('keeps synced members on a cancelled Meeting and revokes the rest', async () => {
        const { ada, tunde, copy, itemId, setSync, expire, read, write } =
          await setupExpiry()
        await write(ada.id, { id: copy(ada.id).id, status: 'cancelled' })
        // Tunde's live copy is still active, so only Ada left.
        await expect(read(itemId)).resolves.toMatchObject({
          attendeeUserIds: [tunde.id],
          scope: membersScope([tunde.id]),
        })
        await write(tunde.id, { id: copy(tunde.id).id, status: 'cancelled' })
        await expect(read(itemId)).resolves.toMatchObject({
          summary: 'Cancelled',
          attendeeUserIds: [tunde.id],
          scope: membersScope([tunde.id]),
        })
        await expire()
        await expect(read(itemId, tunde.id)).resolves.not.toBeNull()
        await setSync(tunde.id, { lastSyncedAt: dayAgo() })
        await expire()
        await expect(read(itemId)).resolves.toBeNull()
      })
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

    it('updates time from the lead guest without accepting the later guest’s private edit', async () => {
      const {
        workspaceId,
        ada,
        tunde,
        uid,
        write,
        links,
        externalEvent,
        connect,
        read,
        planCopy,
        readCopy,
      } = await setup(testDb.db, 0, 'ada')
      const first = { ...externalEvent(ada.id), summary: 'Weekly sync' }
      await write(ada.id, first)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId
      const original = await read(itemId)
      if (original === null) throw new Error('Missing Meeting')

      const moved = { ...first, start: { dateTime: '2026-11-28T09:00:00Z' } }
      readCopy.mockResolvedValue(planCopy(moved, ada.id))
      await write(ada.id, moved)
      const rescheduled = await read(itemId, tunde.id)
      expect(rescheduled).toMatchObject({
        label: first.summary,
        body: expect.stringContaining(moved.start.dateTime),
        occurredAt: DateTime.makeUnsafe(moved.start.dateTime),
        origin: original.origin,
      })
      expect(rescheduled?.occurredAt).not.toEqual(original.occurredAt)

      await connect(tunde.id)
      await write(tunde.id, {
        ...externalEvent(tunde.id),
        summary: 'Tunde nickname',
      })
      await expect(read(itemId, tunde.id)).resolves.toEqual(rescheduled)
      expect(
        (await workspaceNotes(workspaceId)).filter(
          (row) => row[SOURCE_KEY_PROP] === `gcal:${uid}`,
        ),
      ).toHaveLength(1)
      expect((await links()).map(({ meetingItemId }) => meetingItemId)).toEqual(
        [itemId, itemId],
      )
    })

    it('lets the organizer take over the existing Meeting when they connect later', async () => {
      const {
        ada,
        tunde,
        third,
        write,
        links,
        event,
        connect,
        read,
        planCopy,
        readCopy,
        attendeeKeys,
      } = await setup(testDb.db, 0, 'ada')
      const guestCopy = { ...event(ada.id), organizer: { email: third.email } }
      await write(ada.id, guestCopy)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      await expect(read(link.meetingItemId)).resolves.toMatchObject({
        origin: { actor: { _tag: 'Human', userId: ada.id } },
      })

      await connect(third.id)
      const organizerCopy = {
        ...event(third.id),
        organizer: { email: third.email, self: true },
        attendees: [{ email: tunde.email }],
        summary: 'Organizer’s title',
        start: { dateTime: '2026-11-29T09:00:00Z' },
      }
      readCopy.mockResolvedValue(planCopy(organizerCopy, third.id))
      await write(third.id, organizerCopy)
      await expect(read(link.meetingItemId, ada.id)).resolves.toBeNull()
      await expect(read(link.meetingItemId, tunde.id)).resolves.toMatchObject({
        label: organizerCopy.summary,
        body: expect.stringContaining(organizerCopy.start.dateTime),
        origin: { actor: { _tag: 'Human', userId: third.id } },
        attendeeUserIds: [tunde.id, third.id].sort(),
        scope: membersScope([tunde.id, third.id]),
      })
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        [personSourceKey(tunde.id), personSourceKey(third.id)].sort(),
      )
      expect((await links()).map(({ meetingItemId }) => meetingItemId)).toEqual(
        [link.meetingItemId, link.meetingItemId],
      )
    })

    it.each([
      'declines',
      'cancels',
      'disconnects',
      'leaves the workspace',
    ] as const)(
      'transfers the lead on Tunde’s next sync after Ada %s',
      async (change) => {
        const {
          workspaceId,
          ada,
          tunde,
          write,
          links,
          externalEvent,
          read,
          planCopy,
          readCopy,
          attendeeKeys,
        } = await setup(testDb.db)
        const adaCopy = externalEvent(ada.id)
        await write(ada.id, adaCopy)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const itemId = link.meetingItemId
        const tundeCopy = externalEvent(tunde.id)
        readCopy.mockResolvedValue(planCopy(adaCopy, ada.id))
        await write(tunde.id, tundeCopy)

        const decline = (copy: GoogleCalendarEvent) => ({
          ...copy,
          attendees: copy.attendees?.map((attendee) =>
            attendee.email === ada.email
              ? { ...attendee, responseStatus: 'declined' }
              : attendee,
          ),
        })
        if (change === 'declines') {
          await write(ada.id, decline(adaCopy))
          await expect(read(itemId, ada.id)).resolves.toBeNull()
        } else if (change === 'cancels') {
          await write(ada.id, { id: adaCopy.id, status: 'cancelled' })
          await expect(read(itemId, ada.id)).resolves.toBeNull()
        } else if (change === 'leaves the workspace') {
          await testDb.db
            .delete(member)
            .where(
              and(
                eq(member.organizationId, workspaceId),
                eq(member.userId, ada.id),
              ),
            )
        }
        await expect(read(itemId, tunde.id)).resolves.toMatchObject({
          origin: { actor: { _tag: 'Human', userId: ada.id } },
        })

        const newLead = {
          ...(change === 'declines' ? decline(tundeCopy) : tundeCopy),
          summary: 'Tunde’s lead title',
        }
        readCopy.mockImplementation(async (id) => {
          if (id === tunde.id) return planCopy(newLead, id)
          if (change === 'declines') return planCopy(decline(adaCopy), id)
          if (change === 'disconnects') return null
          return planCopy(adaCopy, id)
        })
        await write(tunde.id, newLead)
        const audience =
          change === 'disconnects' ? [ada.id, tunde.id] : [tunde.id]
        await expect(read(itemId, tunde.id)).resolves.toMatchObject({
          label: newLead.summary,
          origin: { actor: { _tag: 'Human', userId: tunde.id } },
          attendeeUserIds: [...audience].sort(),
          scope: membersScope(audience),
        })
        if (change !== 'disconnects')
          await expect(read(itemId, ada.id)).resolves.toBeNull()
        await expect(attendeeKeys(itemId)).resolves.toEqual(
          audience.map(personSourceKey).sort(),
        )
      },
    )

    it('reconciles an existing Meeting without treating mismatched self as an email match', async () => {
      const {
        ada,
        tunde,
        write,
        links,
        externalEvent,
        read,
        attendeeKeys,
        planCopy,
        readCopy,
      } = await setup(testDb.db, 0, 'ada')
      const original = externalEvent(ada.id)
      await write(ada.id, original)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId
      const mismatch = {
        ...original,
        attendees: original.attendees?.map((guest) =>
          guest.self
            ? { ...guest, email: 'other-calendar@example.test' }
            : guest,
        ),
      }
      readCopy.mockResolvedValue(planCopy(mismatch, ada.id))
      await write(ada.id, mismatch)
      await expect(read(itemId, ada.id)).resolves.toBeNull()
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        attendeeUserIds: [tunde.id],
        scope: membersScope([tunde.id]),
      })
      await expect(attendeeKeys(itemId)).resolves.toEqual([
        personSourceKey(tunde.id),
      ])

      const noMatch = {
        ...mismatch,
        attendees: mismatch.attendees?.filter(
          ({ email }) => email !== tunde.email,
        ),
      }
      readCopy.mockResolvedValue(planCopy(noMatch, ada.id))
      await write(ada.id, noMatch)
      await expect(read(itemId)).resolves.toBeNull()
    })

    it.each(['organizer', 'guest'] as const)(
      'reconciles links after a lead %s write fails after saving the Meeting',
      async (role) => {
        const {
          ada,
          tunde,
          brain,
          write,
          links,
          event,
          externalEvent,
          read,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(testDb.db)
        const copy =
          role === 'organizer' ? event(ada.id) : externalEvent(ada.id)
        const interrupted = {
          ...brain,
          neighborhood: () =>
            Effect.fail(new HelixError({ message: 'links unavailable' })),
        }
        await expect(
          write(ada.id, { ...copy, summary: 'Saved title' }, interrupted),
        ).rejects.toThrow('links unavailable')
        await expect(links()).resolves.toMatchObject([{ meetingItemId: null }])

        const edit = { ...copy, summary: 'Later edit' }
        readCopy.mockResolvedValue(planCopy(edit, ada.id))
        await write(ada.id, edit)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        await expect(read(link.meetingItemId)).resolves.toMatchObject({
          label: 'Later edit',
          origin: { actor: { _tag: 'Human', userId: ada.id } },
        })
        await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
          [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
        )
      },
    )

    it('uses the complete organizer copy for access when guests cannot see the invite list', async () => {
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
      } = await setup(testDb.db, 0, 'ada')
      const organizerCopy = {
        ...event(ada.id),
        guestsCanSeeOtherGuests: false,
      }
      readCopy.mockResolvedValue(planCopy(organizerCopy, ada.id))
      await write(ada.id, organizerCopy)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const meeting = await read(link.meetingItemId, tunde.id)
      expect(meeting).toMatchObject({
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
      expect(meeting?.body).not.toContain('Attendees')
      await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )
    })

    it('keeps the lead’s public guest list when a non-lead copy says the list is hidden', async () => {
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
      expect((await read(link.meetingItemId))?.body).toContain(
        'Pat Lee (external)',
      )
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

    describe.each([
      { lead: 'guest', includeUnconnectedInvitee: true },
      { lead: 'guest', includeUnconnectedInvitee: false },
      { lead: 'organizer', includeUnconnectedInvitee: false },
    ] as const)(
      'whole-event cancellation with $lead lead and unconnected invitee $includeUnconnectedInvitee',
      ({ lead, includeUnconnectedInvitee }) => {
        it.each(['Ada', 'Tunde'] as const)(
          'preserves the audience when %s syncs the cancellation first',
          async (first) => {
            const {
              workspaceId,
              ada,
              tunde,
              third,
              uid,
              write,
              links,
              event,
              externalEvent,
              read,
              attendeeKeys,
              planCopy,
              readCopy,
              connect,
            } = await setup(testDb.db, 0, 'ada')
            await connect(tunde.id)
            const copy = (userId: string) => {
              const eventCopy =
                lead === 'guest' ? externalEvent(userId) : event(userId)
              return includeUnconnectedInvitee
                ? {
                    ...eventCopy,
                    attendees: [
                      ...(eventCopy.attendees ?? []),
                      { email: third.email },
                    ],
                  }
                : eventCopy
            }
            readCopy.mockImplementation(async (id) => planCopy(copy(id), id))
            await write(ada.id, copy(ada.id))
            await write(tunde.id, copy(tunde.id))
            const [link] = await links()
            if (link?.meetingItemId == null)
              throw new Error('Missing calendar link')
            const itemId = link.meetingItemId
            const original = await read(itemId)
            const audience = includeUnconnectedInvitee
              ? [ada, tunde, third]
              : [ada, tunde]
            const cancellation = (id: string) => ({
              id: copy(id).id,
              status: 'cancelled',
            })
            readCopy.mockClear()
            readCopy.mockImplementation(async (id) =>
              planCopy(cancellation(id), id),
            )

            const order = first === 'Ada' ? [ada, tunde] : [tunde, ada]
            for (const [index, syncing] of order.entries()) {
              const cancelled = cancellation(syncing.id)
              await write(syncing.id, cancelled)
              await write(syncing.id, cancelled)
              for (const invitee of audience) {
                await expect(read(itemId, invitee.id)).resolves.toMatchObject({
                  id: itemId,
                  attendeeUserIds: audience.map(({ id }) => id).sort(),
                  scope: membersScope(audience.map(({ id }) => id)),
                  summary: 'Cancelled',
                  body: `Status: cancelled\n${original?.body}`,
                })
              }
              await expect(attendeeKeys(itemId)).resolves.toEqual(
                audience.map(({ id }) => personSourceKey(id)).sort(),
              )
              expect(
                (await links()).filter((row) => row.cancelled),
              ).toHaveLength(index + 1)
            }

            const other = first === 'Ada' ? tunde : ada
            expect(readCopy).toHaveBeenCalledWith(
              other.id,
              expect.any(String),
              copy(other.id).id,
            )
            expect(readCopy.mock.calls.some(([id]) => id === third.id)).toBe(
              false,
            )
            expect(
              (await workspaceNotes(workspaceId)).filter(
                (note) => note[SOURCE_KEY_PROP] === `gcal:${uid}`,
              ),
            ).toHaveLength(1)
          },
        )
      },
    )

    it('revokes only a cancelled guest when a fresh read finds the lead active', async () => {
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

      readCopy.mockClear()
      await write(tunde.id, cancellation)
      expect(readCopy).toHaveBeenCalledWith(
        ada.id,
        cursor.calendarKey,
        event(ada.id).id,
      )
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
        attendeeUserIds: [ada.id, tunde.id].sort(),
        scope: membersScope([ada.id, tunde.id]),
      })
      await expect(attendeeKeys(meetingId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )

      await write(tunde.id, cancellation)
      await write(ada.id, { id: event(ada.id).id, status: 'cancelled' })
      await expect(read(meetingId, ada.id)).resolves.toMatchObject({
        summary: 'Cancelled',
        attendeeUserIds: [ada.id],
        scope: membersScope([ada.id]),
      })
      await expect(read(meetingId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(meetingId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])
    })

    it.each(['unreadable', 'declined'] as const)(
      'revokes only a cancelled guest when the lead’s copy is %s',
      async (leadStatus) => {
        const {
          ada,
          tunde,
          write,
          event,
          links,
          read,
          attendeeKeys,
          planCopy,
          readCopy,
        } = await setup(testDb.db)
        await write(ada.id)
        await write(tunde.id)
        const [link] = await links()
        if (link?.meetingItemId == null)
          throw new Error('Missing calendar link')
        const leadCopy = event(ada.id)
        readCopy.mockClear()
        readCopy.mockResolvedValue(
          leadStatus === 'unreadable'
            ? null
            : planCopy(
                {
                  ...leadCopy,
                  attendees: leadCopy.attendees?.map((attendee) =>
                    attendee.self
                      ? { ...attendee, responseStatus: 'declined' }
                      : attendee,
                  ),
                },
                ada.id,
              ),
        )
        await write(tunde.id, { id: event(tunde.id).id, status: 'cancelled' })

        expect(readCopy).toHaveBeenCalledWith(
          ada.id,
          cursor.calendarKey,
          leadCopy.id,
        )
        await expect(read(link.meetingItemId, ada.id)).resolves.toMatchObject({
          summary: '',
          attendeeUserIds: [ada.id],
          scope: membersScope([ada.id]),
        })
        await expect(read(link.meetingItemId, tunde.id)).resolves.toBeNull()
        await expect(attendeeKeys(link.meetingItemId)).resolves.toEqual([
          personSourceKey(ada.id),
        ])
      },
    )

    it('retries a cancellation after a temporary read failure without changing the Meeting', async () => {
      const { ada, tunde, write, event, links, read, attendeeKeys, readCopy } =
        await setup(testDb.db)
      await write(ada.id)
      await write(tunde.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId
      const before = await read(itemId)
      const cancellation = { id: event(tunde.id).id, status: 'cancelled' }
      readCopy.mockRejectedValueOnce(
        new Error('Temporary Google Calendar read failure'),
      )
      await expect(write(tunde.id, cancellation)).rejects.toThrow(
        'Failed to persist the calendar Meeting.',
      )
      await expect(read(itemId)).resolves.toEqual(before)
      expect((await links()).filter((row) => row.cancelled)).toEqual([])
      await expect(attendeeKeys(itemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )

      await write(tunde.id, cancellation)
      await expect(read(itemId, ada.id)).resolves.toMatchObject({
        summary: '',
        attendeeUserIds: [ada.id],
        scope: membersScope([ada.id]),
      })
      await expect(read(itemId, tunde.id)).resolves.toBeNull()
      await expect(attendeeKeys(itemId)).resolves.toEqual([
        personSourceKey(ada.id),
      ])
    })

    it('keeps the remaining audience when the only other linked copy was already cancelled', async () => {
      const { ada, tunde, write, event, links, read, attendeeKeys, readCopy } =
        await setup(testDb.db)
      await write(ada.id)
      await write(tunde.id)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId

      await write(ada.id, { id: event(ada.id).id, status: 'cancelled' })
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        summary: '',
        attendeeUserIds: [tunde.id],
        scope: membersScope([tunde.id]),
        origin: { actor: { _tag: 'Human', userId: ada.id } },
      })
      readCopy.mockClear()
      await write(tunde.id, { id: event(tunde.id).id, status: 'cancelled' })
      expect(readCopy).not.toHaveBeenCalled()
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        summary: 'Cancelled',
        attendeeUserIds: [tunde.id],
        scope: membersScope([tunde.id]),
      })
      await expect(read(itemId, ada.id)).resolves.toBeNull()
      await expect(attendeeKeys(itemId)).resolves.toEqual([
        personSourceKey(tunde.id),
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
        Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: key,
            type: 'meeting',
          }),
        ),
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
        revision: expect.any(String),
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

    it('restores from a fresh guest copy without replacing the active lead', async () => {
      const {
        ada,
        tunde,
        write,
        event,
        links,
        read,
        attendeeKeys,
        planCopy,
        readCopy,
      } = await setup(testDb.db)
      const adaCopy = event(ada.id)
      const tundeCopy = event(tunde.id)
      await write(ada.id, adaCopy)
      await write(tunde.id, tundeCopy)
      const [link] = await links()
      if (link?.meetingItemId == null) throw new Error('Missing calendar link')
      const itemId = link.meetingItemId
      const original = await read(itemId)
      const cancellation = { id: tundeCopy.id, status: 'cancelled' }
      readCopy.mockResolvedValueOnce(
        planCopy({ ...cancellation, id: adaCopy.id }, ada.id),
      )
      await write(tunde.id, cancellation)
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        summary: 'Cancelled',
      })

      const restoredGuest = { ...tundeCopy, summary: 'Private guest title' }
      readCopy.mockImplementation(async (id) =>
        id === ada.id ? planCopy(adaCopy, id) : null,
      )
      await write(tunde.id, restoredGuest)
      await expect(read(itemId, tunde.id)).resolves.toMatchObject({
        summary: 'Cancelled',
      })

      readCopy.mockImplementation(async (id) =>
        planCopy(id === ada.id ? adaCopy : restoredGuest, id),
      )
      await write(tunde.id, restoredGuest)
      await expect(read(itemId, tunde.id)).resolves.toEqual({
        ...original,
        revision: expect.any(String),
      })
      await expect(attendeeKeys(itemId)).resolves.toEqual(
        [personSourceKey(ada.id), personSourceKey(tunde.id)].sort(),
      )
      expect((await links()).filter((row) => row.cancelled)).toEqual([])
    })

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
