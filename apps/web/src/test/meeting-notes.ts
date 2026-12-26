import { randomUUID } from 'node:crypto'
import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { LABELS, PROPS, SOURCE_KEY_PROP } from '@garden/brain/helix'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { EMBEDDING_DIM } from '@garden/brain/services/embeddings'
import { makeWorkerBrainLive } from '@garden/brain/services/worker'
import {
  calendarSyncState,
  meetingNotes,
  member,
  organization,
  user,
} from '@garden/db/schema'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { expect, vi } from 'vitest'
import { z } from 'zod'
import type { Db } from '@/lib/server/db'
import type { GoogleCalendarEvent } from '@/lib/server/google-calendar-reader'
import {
  readNotesDocument,
  saveMeetingNotes,
} from '@/lib/server/meeting-source/notes'
import { planMeeting } from '@/lib/server/meeting-source/plan'
import { writeMeeting } from '@/lib/server/meeting-source/write-meeting'

export const helixUrl = 'http://localhost:6968'
export const firstModifiedTime = '2026-12-01T15:00:00Z'
export const editedModifiedTime = '2026-12-02T15:00:00Z'
/**
 * Two hours ago on the hour: inside the window in which new notes ask for
 * workspace sharing (`RECENT_MEETING_HOURS`).
 */
export const meetingStart = new Date(
  Math.floor(Date.now() / 3_600_000) * 3_600_000 - 2 * 3_600_000,
).toISOString()

const equals = (property: string, value: string) => ({
  eq: { left: { property }, right: { constant: { string: value } } },
})

/** Counts matching Notes directly, since a canonical read returns only the first match. */
export async function documentCount(workspaceId: WorkspaceId, fileId: string) {
  const response = await fetch(`${helixUrl}/v2/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      request_type: 'read',
      query_name: 'brain.test_meeting_notes_count',
      query: {
        read: {
          entries: [
            {
              query: {
                name: 'notes',
                root: {
                  value_map: {
                    input: {
                      nodes_where: {
                        predicate: {
                          and: {
                            predicates: [
                              equals('$label', LABELS.Note),
                              equals(PROPS.tenantId, workspaceId),
                              equals(SOURCE_KEY_PROP, `gdrive:${fileId}`),
                            ],
                          },
                        },
                      },
                    },
                    properties: ['$id'],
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
  expect(response.ok).toBe(true)
  return z
    .object({ notes: z.array(z.record(z.string(), z.unknown())) })
    .parse(await response.json()).notes.length
}

/** Leaves a Meeting as one saved before `attendee_user_ids` existed. */
export async function forgetAttendees(
  workspaceId: WorkspaceId,
  meetingKey: string,
) {
  const response = await fetch(`${helixUrl}/v2/query`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-helix-await-durable': 'true',
    },
    body: JSON.stringify({
      request_type: 'write',
      query_name: 'brain.test_forget_attendees',
      query: {
        write: {
          entries: [
            {
              query: {
                name: 'updated',
                root: {
                  remove_property: {
                    input: {
                      nodes_where: {
                        predicate: {
                          and: {
                            predicates: [
                              equals('$label', LABELS.Note),
                              equals(PROPS.tenantId, workspaceId),
                              equals(SOURCE_KEY_PROP, meetingKey),
                            ],
                          },
                        },
                      },
                    },
                    name: PROPS.attendeeUserIds,
                  },
                },
              },
            },
          ],
          returns: ['updated'],
        },
      },
    }),
  })
  expect(response.ok).toBe(true)
}

/** Creates an isolated workspace with real Calendar and Drive writers backed by Postgres and Helix. */
export async function setup(db: Db, actors?: { ada: string; tunde: string }) {
  const workspaceId = WorkspaceId.make(randomUUID())
  const ada = {
    id: actors?.ada ?? randomUUID(),
    name: 'Ada',
    email: `ada-${workspaceId}@example.test`,
  }
  const tunde = {
    id: actors?.tunde ?? randomUUID(),
    name: 'Tunde',
    email: `tunde-${workspaceId}@example.test`,
  }
  const third = {
    id: randomUUID(),
    name: 'Third',
    email: `third-${workspaceId}@example.test`,
  }
  const members = [ada, tunde, third]
  const uid = randomUUID()
  const fileId = randomUUID()
  const key = `gcal:${uid}`
  await db
    .insert(organization)
    .values({ id: workspaceId, name: 'Workspace', slug: workspaceId })
  await db.insert(user).values(actors ? [third] : members)
  await db
    .insert(member)
    .values(
      members.map(({ id }) => ({ organizationId: workspaceId, userId: id })),
    )
  const cursor = (userId: string) => ({
    runId: `notes-run-${userId}`,
    calendarKey: userId,
    syncToken: 'initial',
    windowStart: new Date('2026-01-01'),
  })
  await db.insert(calendarSyncState).values(
    members.map(({ id }) => ({
      workspaceId,
      userId: id,
      ...cursor(id),
      lastSyncedAt: new Date(),
    })),
  )
  const brain = await Effect.runPromise(
    Brain.pipe(
      Effect.provide(
        makeWorkerBrainLive({
          baseUrl: helixUrl,
          ai: {
            run: async () => ({
              data: [Array.from({ length: EMBEDDING_DIM }, () => 1)],
            }),
          },
          files: { get: () => Promise.reject(new Error('unused files')) },
        }),
      ),
    ),
  )
  await Effect.runPromise(brain.ensureIndexes())
  const membersByEmail = new Map(
    members.map(({ email, ...value }) => [email, value]),
  )
  const event = (
    userId: string,
    changes: Partial<GoogleCalendarEvent> = {},
  ): GoogleCalendarEvent => ({
    id: `${userId}-${changes.iCalUID ?? uid}`,
    iCalUID: uid,
    summary: 'Notes integration meeting',
    status: 'confirmed',
    start: { dateTime: meetingStart },
    organizer: { email: ada.email, self: userId === ada.id },
    attendees: [ada, tunde].map(({ id, email }) => ({
      email,
      self: id === userId,
      responseStatus: 'accepted',
    })),
    attachments: [
      {
        fileId,
        title: 'Planning - Notes by Gemini',
        mimeType: 'application/vnd.google-apps.document',
      },
    ],
    ...changes,
  })
  const live = new Map<string, GoogleCalendarEvent>()
  const readCopy = vi.fn<Parameters<typeof writeMeeting>[0]['readCopy']>(
    async (userId, _calendarKey, googleEventId) => {
      const copy = live.get(`${userId}:${googleEventId}`)
      return copy === undefined
        ? null
        : planMeeting(copy, userId, membersByEmail)
    },
  )
  const write = (userId: string, copy = event(userId), writer = brain) => {
    live.set(`${userId}:${copy.id}`, copy)
    return Effect.runPromise(
      writeMeeting({
        db,
        brain: writer,
        workspaceId,
        userId,
        googleEventId: copy.id,
        cursor: cursor(userId),
        plan: planMeeting(copy, userId, membersByEmail),
        organizerUserId: membersByEmail.get(
          copy.organizer?.email?.toLowerCase() ?? '',
        )?.id,
        readCopy,
      }),
    )
  }
  const rows = () =>
    db
      .select()
      .from(meetingNotes)
      .where(eq(meetingNotes.workspaceId, workspaceId))
  const row = async (meetingKey = key) => {
    const found = (await rows()).find(
      (value) => value.meetingKey === meetingKey,
    )
    if (found === undefined) throw new Error('Missing notes row')
    return found
  }
  const document = () =>
    Effect.runPromise(readNotesDocument(brain, workspaceId, fileId))
  const meeting = (meetingKey = key) =>
    Effect.runPromise(
      brain.readNoteByCanonicalKey({
        tenantId: workspaceId,
        key: meetingKey,
        type: 'meeting',
      }),
    )
  const save = async (
    values: {
      memberId?: string
      name?: string
      text?: string
      modifiedTime?: string
      writer?: BrainShape
      meetingKey?: string
    } = {},
  ) =>
    Effect.runPromise(
      saveMeetingNotes(
        { db, brain: values.writer ?? brain, workspaceId },
        {
          row: await row(values.meetingKey),
          memberId: values.memberId ?? ada.id,
          name: values.name ?? 'Planning - Notes by Gemini',
          text: values.text ?? 'Decisions\nNext steps\n',
          modifiedTime: values.modifiedTime ?? firstModifiedTime,
        },
      ),
    )
  const read = (itemId: string, userId: string) =>
    Effect.runPromise(
      brain.read(ItemId.make(itemId), workspaceId, {
        userId,
        teamIds: new Set(),
      }),
    )
  const noteLinks = async (meetingKey = key) => {
    const item = await meeting(meetingKey)
    if (item === null) return []
    const graph = await Effect.runPromise(
      brain.neighborhood({
        tenantId: workspaceId,
        itemId: item.id,
        viewer: null,
        edge: 'HAS_NOTES',
        direction: 'outgoing',
      }),
    )
    return graph.edges.map((edge) => edge.to)
  }
  const decline = (userId: string) =>
    event(userId, {
      attendees: event(userId).attendees?.map((attendee) =>
        attendee.email === tunde.email
          ? { ...attendee, responseStatus: 'declined' }
          : attendee,
      ),
    })
  return {
    db,
    workspaceId,
    brain,
    ada,
    tunde,
    third,
    uid,
    key,
    fileId,
    event,
    live,
    readCopy,
    write,
    rows,
    row,
    document,
    meeting,
    save,
    read,
    noteLinks,
    decline,
  }
}
