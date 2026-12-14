import { randomUUID } from 'node:crypto'
import { membersScope, orgScope } from '@garden/brain/domain/scope'
import { HelixError } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { meetingApproval } from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { documentCount, editedModifiedTime, setup } from '@/test/meeting-notes'
import {
  publishMeetingApproval,
  publishPendingMeetingApprovals,
} from './publish-approval'

async function ready(db: TestDb['db']) {
  const fixture = await setup(db)
  const { ada, third, write, save, brain, workspaceId, fileId } = fixture
  await write(ada.id)
  const workspace = eq(meetingApproval.workspaceId, workspaceId)
  const requests = () =>
    db
      .select()
      .from(meetingApproval)
      .where(workspace)
      .orderBy(meetingApproval.createdAt)
  expect(await requests()).toEqual([])
  await save()
  const snapshot = () =>
    Effect.runPromise(
      brain.readNoteByCanonicalKey({
        tenantId: workspaceId,
        type: 'document',
        key: `gdrive:${fileId}#approved`,
        canonicalType: 'gdrive_approved',
      }),
    )
  const claim = async () => {
    const [row] = await db
      .update(meetingApproval)
      .set({ status: 'approved', decidedBy: third.id, decidedAt: new Date() })
      .where(and(workspace, eq(meetingApproval.status, 'pending')))
      .returning()
    if (!row) throw new Error('No pending request')
    return row
  }
  const publish = (id: string, writer = brain) =>
    Effect.runPromise(publishMeetingApproval({ ...fixture, brain: writer }, id))
  return { ...fixture, requests, snapshot, claim, publish }
}

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Meeting publication',
  () => {
    let database: TestDb
    beforeAll(async () => {
      database = await startTestDb()
    })
    afterAll(async () => {
      await database?.cleanup()
    })

    it('preserves the last approved text and visibility across sync, edits, decline and cancellation', async () => {
      const f = await ready(database.db)
      const { ada, third, tunde } = f
      const live = await f.document()
      if (!live) throw new Error('Missing live notes')
      expect(await f.read(live.id, third.id)).toBeNull()
      await f.save()
      expect(await f.requests()).toHaveLength(1)
      const row = await f.claim()
      expect(await f.publish(row.id)).toBe('published')
      const snapshot = await f.snapshot()
      if (!snapshot || !row.decidedAt) throw new Error('Missing snapshot')
      expect(snapshot).toMatchObject({
        label: live.label,
        body: live.body,
        occurredAt: live.occurredAt,
        scope: orgScope(),
        origin: {
          actor: { _tag: 'Human', userId: third.id },
          at: DateTime.makeUnsafe(row.decidedAt),
        },
      })
      expect(await f.read(snapshot.id, third.id)).toMatchObject({
        body: live.body,
      })
      expect((await f.noteLinks()).sort()).toEqual(
        [live.id, snapshot.id].sort(),
      )
      await f.write(ada.id)
      expect(await f.meeting()).toMatchObject({
        scope: orgScope(),
        attendeeUserIds: [ada.id, tunde.id].sort(),
      })
      await f.save({ text: 'New version', modifiedTime: editedModifiedTime })
      expect(await f.read(live.id, ada.id)).toMatchObject({
        body: 'New version',
      })
      expect(await f.read(live.id, third.id)).toBeNull()
      expect(await f.snapshot()).toMatchObject({
        id: snapshot.id,
        body: live.body,
      })
      await f.write(ada.id, f.decline(ada.id))
      const meeting = await f.meeting()
      if (!meeting) throw new Error('Missing Meeting')
      expect(meeting).toMatchObject({
        scope: orgScope(),
        attendeeUserIds: [ada.id],
      })
      expect(await f.read(live.id, tunde.id)).toBeNull()
      const graph = await Effect.runPromise(
        f.brain.neighborhood({
          tenantId: f.workspaceId,
          itemId: meeting.id,
          viewer: null,
          edge: 'ATTENDED_BY',
          direction: 'outgoing',
        }),
      )
      expect(graph.edges).toHaveLength(1)
      expect(graph.items.map((item) => item.canonical?.value)).not.toContain(
        `user:${tunde.id}`,
      )
      await f.write(ada.id, { id: f.event(ada.id).id, status: 'cancelled' })
      expect(await f.meeting()).toMatchObject({
        scope: orgScope(),
        summary: 'Cancelled',
      })
      expect(await f.snapshot()).toMatchObject({
        id: snapshot.id,
        body: live.body,
      })
      expect((await f.noteLinks()).sort()).toEqual(
        [live.id, snapshot.id].sort(),
      )
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'approved',
        'pending',
      ])
    })

    it.each(['snapshot', 'meeting'] as const)(
      'retries a failed %s write once across concurrent calendar runs',
      async (stage) => {
        const f = await ready(database.db)
        const row = await f.claim()
        const broken: BrainShape = {
          ...f.brain,
          addItem: (item, condition) =>
            (
              stage === 'meeting'
                ? item.type === 'meeting'
                : item.canonical?.type === 'gdrive_approved'
            )
              ? Effect.fail(
                  new HelixError({ message: 'Injected failure', status: 503 }),
                )
              : f.brain.addItem(item, condition),
        }
        await expect(f.publish(row.id, broken)).rejects.toThrow()
        expect(await f.requests()).toMatchObject([
          { status: 'approved', publishedAt: null },
        ])
        await Promise.all(
          [1, 2].map(() =>
            Effect.runPromise(publishPendingMeetingApprovals(f)),
          ),
        )
        expect(await f.requests()).toMatchObject([
          { id: row.id, publishedAt: expect.any(Date) },
        ])
        expect(await documentCount(f.workspaceId, `${f.fileId}#approved`)).toBe(
          1,
        )
        expect(await f.noteLinks()).toHaveLength(2)
        expect(await f.meeting()).toMatchObject({ scope: orgScope() })
      },
    )

    it.each(['before-read', 'before-write'] as const)(
      'retries stale Calendar decisions %s',
      async (stage) => {
        const f = await ready(database.db)
        const row = await f.claim()
        let published = false
        const publish = Effect.promise(async () => {
          if (published) return
          published = true
          await f.publish(row.id)
        })
        const writer: BrainShape = {
          ...f.brain,
          readNoteByCanonicalKey: (input) =>
            input.type === 'meeting' && stage === 'before-read'
              ? Effect.andThen(publish, () =>
                  f.brain.readNoteByCanonicalKey(input),
                )
              : f.brain.readNoteByCanonicalKey(input),
          addItem: (item, condition) =>
            item.type === 'meeting' && stage === 'before-write'
              ? Effect.andThen(publish, () => f.brain.addItem(item, condition))
              : f.brain.addItem(item, condition),
        }
        await f.write(
          f.ada.id,
          f.event(f.ada.id, { summary: 'Rescheduled' }),
          writer,
        )
        expect(published).toBe(true)
        expect(await f.meeting()).toMatchObject({
          scope: orgScope(),
          label: 'Rescheduled',
        })
      },
    )

    it('supersedes pending and unpublished decisions at the next checkpoint', async () => {
      const f = await ready(database.db)
      await f.save({ modifiedTime: editedModifiedTime, text: 'Updated' })
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'superseded',
        'pending',
      ])
      const row = await f.claim()
      await f.save({
        modifiedTime: '2026-12-05T16:00:00Z',
        text: 'Edited again',
      })
      expect(await f.publish(row.id)).toBe('stale')
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'superseded',
        'superseded',
        'pending',
      ])
      expect(await f.snapshot()).toBeNull()
    })

    it('requires separate review for a later attachment and retires only detached links', async () => {
      const f = await ready(database.db)
      const { ada } = f
      await f.publish((await f.claim()).id)
      const uid = randomUUID()
      const second = `gcal:${uid}`
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid }))
      expect((await f.meeting(second))?.scope?.kind).toBe('members')
      const row = await f.claim()
      expect(row.meetingKeys.sort()).toEqual([second, f.key].sort())
      await f.publish(row.id)
      expect((await f.meeting(second))?.scope).toEqual(orgScope())
      expect(await f.noteLinks(second)).toHaveLength(2)
      await f.write(ada.id, f.event(ada.id, { attachments: [] }))
      expect(await f.noteLinks()).toEqual([])
      expect((await f.meeting())?.scope).toEqual(
        membersScope([ada.id, f.tunde.id]),
      )
      expect(await f.snapshot()).not.toBeNull()
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid, attachments: [] }))
      expect(await f.snapshot()).toBeNull()
      expect((await f.meeting(second))?.scope?.kind).toBe('members')
    })

    it('removes the snapshot on Meeting deletion and retires the pending edit', async () => {
      const f = await ready(database.db)
      await f.publish((await f.claim()).id)
      await f.save({ modifiedTime: editedModifiedTime, text: 'Edit' })
      await f.write(
        f.ada.id,
        f.event(f.ada.id, {
          attendees: [f.ada, f.tunde].map(({ email }) => ({
            email,
            self: email === f.ada.email,
            responseStatus: 'declined',
          })),
        }),
      )
      expect(await f.meeting()).toBeNull()
      expect(await f.snapshot()).toBeNull()
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'approved',
        'superseded',
      ])
    })
  },
)
