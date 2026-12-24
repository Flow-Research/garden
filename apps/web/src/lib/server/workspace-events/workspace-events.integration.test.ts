import { randomUUID } from 'node:crypto'
import {
  organization,
  workspaceEvent,
  workspaceEventConsumer,
  workspaceEventDelivery,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq, sql } from 'drizzle-orm'
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'
import type { WorkspaceEventConsumer } from './consumers'
import {
  drainWorkspaceEvents,
  ensureWorkspaceEventConsumers,
  pruneWorkspaceEvents,
} from './drain'
import { emitWorkspaceEvent } from './emit'
import { WorkspaceEventPermanentError } from './errors'
import { emitMeetingNotesChange } from './meeting-notes-events'

let testDb: TestDb

const contentHash = 'a'.repeat(64)

async function workspace() {
  const id = randomUUID()
  await testDb.db.insert(organization).values({
    id,
    name: 'Workspace events test',
    slug: `workspace-events-${id}`,
  })
  return id
}

function consumerWith(handle: WorkspaceEventConsumer['handle']) {
  return { id: `consumer-${randomUUID()}`, handle }
}

function readyPayload(fileId: string, meetingKey: string) {
  return {
    meeting_key: meetingKey,
    meeting_item_id: 'meeting-item-1',
    file_id: fileId,
    notes_item_id: 'notes-item-1',
    modified_time: '2026-12-01T15:00:00.000Z',
    content_hash: contentHash,
    lead_user_id: '00000000-0000-4000-8000-000000000001',
  }
}

async function emitReady(
  workspaceId: string,
  dedupeKey: string,
  fileId = 'file-1',
  meetingKey = 'meeting-1',
) {
  return testDb.db.transaction((tx) =>
    emitWorkspaceEvent(tx, {
      workspaceId,
      type: 'meeting.notes.ready.v1',
      scope: { kind: 'workspace' },
      payload: readyPayload(fileId, meetingKey),
      dedupeKey,
    }),
  )
}

describe('workspace events', () => {
  beforeAll(async () => {
    testDb = await startTestDb()
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('creates deliveries in the event transaction, dedupes, and rolls back atomically', async () => {
    const workspaceId = await workspace()
    const consumer = consumerWith(async () => {})
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])

    const first = await emitReady(workspaceId, 'same-key')
    expect(first.inserted).toBe(true)
    const duplicate = await emitReady(workspaceId, 'same-key')
    expect(duplicate.inserted).toBe(false)

    const events = await testDb.db
      .select()
      .from(workspaceEvent)
      .where(eq(workspaceEvent.workspaceId, workspaceId))
    const deliveries = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(eq(workspaceEventDelivery.consumerId, consumer.id))
    expect(events).toHaveLength(1)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.state).toBe('pending')
    expect(events[0]?.scopeKind).toBe('workspace')

    await expect(
      testDb.db.transaction(async (tx) => {
        await emitWorkspaceEvent(tx, {
          workspaceId,
          type: 'meeting.notes.ready.v1',
          scope: { kind: 'workspace' },
          payload: readyPayload('file-rollback', 'meeting-rollback'),
          dedupeKey: 'rollback-key',
        })
        throw new Error('rollback event test')
      }),
    ).rejects.toThrow('rollback event test')
    expect(
      await testDb.db
        .select()
        .from(workspaceEvent)
        .where(eq(workspaceEvent.workspaceId, workspaceId)),
    ).toHaveLength(1)
    expect(
      await testDb.db
        .select()
        .from(workspaceEventDelivery)
        .where(eq(workspaceEventDelivery.consumerId, consumer.id)),
    ).toHaveLength(1)
  })

  it('delivers a leased event and advances the consumer position', async () => {
    const workspaceId = await workspace()
    const handled: string[] = []
    const consumer = consumerWith(async (event) => {
      handled.push(event.id)
    })
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    const emitted = await emitReady(workspaceId, 'deliver-key')
    if (!emitted.inserted) throw new Error('event was not inserted')

    const summary = await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })

    expect(summary.done).toBe(1)
    expect(handled).toEqual([emitted.eventId])
    const [delivery] = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, consumer.id),
          eq(workspaceEventDelivery.eventId, emitted.eventId),
        ),
      )
    expect(delivery?.state).toBe('done')
    const [position] = await testDb.db
      .select()
      .from(workspaceEventConsumer)
      .where(eq(workspaceEventConsumer.consumerId, consumer.id))
    expect(position?.position).toBe(emitted.seq)
  })

  it('keeps retrying temporary failures and logs stuck at ten attempts', async () => {
    const workspaceId = await workspace()
    const consumer = consumerWith(async () => {
      throw new Error('source is not ready')
    })
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    const emitted = await emitReady(workspaceId, 'retry-key')
    if (!emitted.inserted) throw new Error('event was not inserted')
    await testDb.db
      .update(workspaceEventDelivery)
      .set({ attempts: 9, nextAttemptAt: sql`now() - interval '1 minute'` })
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, consumer.id),
          eq(workspaceEventDelivery.eventId, emitted.eventId),
        ),
      )
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errors.mockRestore())

    const summary = await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })

    expect(summary.retried).toBe(1)
    const [delivery] = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, consumer.id),
          eq(workspaceEventDelivery.eventId, emitted.eventId),
        ),
      )
    expect(delivery?.state).toBe('pending')
    expect(delivery?.attempts).toBe(10)
    expect(delivery?.parkedAt).toBeNull()
    expect(delivery?.lastError).toContain('source is not ready')
    const logged = JSON.stringify(errors.mock.calls)
    expect(logged).toContain('workspace_event.stuck')
    expect(logged).toContain('"attempts":10')
  })

  it('caps retry backoff without overflowing on very large attempts', async () => {
    const workspaceId = await workspace()
    const consumer = consumerWith(async () => {
      throw new Error('still unavailable')
    })
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    const emitted = await emitReady(workspaceId, 'overflow-key')
    if (!emitted.inserted) throw new Error('event was not inserted')
    await testDb.db
      .update(workspaceEventDelivery)
      .set({ attempts: 1023, nextAttemptAt: sql`now() - interval '1 minute'` })
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, consumer.id),
          eq(workspaceEventDelivery.eventId, emitted.eventId),
        ),
      )
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errors.mockRestore())

    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })

    const [delivery] = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, consumer.id),
          eq(workspaceEventDelivery.eventId, emitted.eventId),
        ),
      )
    expect(delivery?.state).toBe('pending')
    expect(delivery?.attempts).toBe(1024)
  })

  it('parks permanent failures and deleted workspaces without blocking the position', async () => {
    const workspaceId = await workspace()
    const handled = vi.fn(async () => {})
    const permanent = consumerWith(async () => {
      throw new WorkspaceEventPermanentError({
        code: 'invalid_payload',
        message: 'payload cannot be extracted',
      })
    })
    const deletedWorkspace = consumerWith(handled)
    await ensureWorkspaceEventConsumers(testDb.db, [
      permanent,
      deletedWorkspace,
    ])
    const permanentEvent = await emitReady(workspaceId, 'permanent-key')
    const deletedEvent = await testDb.db.transaction((tx) =>
      emitWorkspaceEvent(tx, {
        workspaceId,
        type: 'meeting.notes.detached.v1',
        scope: { kind: 'workspace' },
        payload: { meeting_key: 'meeting-deleted', file_id: 'file-deleted' },
        dedupeKey: 'deleted-workspace-key',
      }),
    )
    if (!permanentEvent.inserted || !deletedEvent.inserted)
      throw new Error('events were not inserted')

    const permanentConsumer = permanent
    const missingConsumer = deletedWorkspace
    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [permanentConsumer],
      options: { budgetMs: 0 },
    })

    const [permanentDelivery] = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, permanentConsumer.id),
          eq(workspaceEventDelivery.eventId, permanentEvent.eventId),
        ),
      )
    expect(permanentDelivery?.state).toBe('parked')
    expect(permanentDelivery?.parkedAt).not.toBeNull()
    expect(permanentDelivery?.lastError).toContain('invalid_payload')

    // A second drain must not call a parked consumer again.
    const permanentCalls = vi.fn(async () => {})
    const parkedConsumer = { ...permanent, handle: permanentCalls }
    await testDb.db
      .update(workspaceEventConsumer)
      .set({ position: 0 })
      .where(eq(workspaceEventConsumer.consumerId, permanent.id))
    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [parkedConsumer],
      options: { budgetMs: 0 },
    })
    expect(permanentCalls).not.toHaveBeenCalled()

    await testDb.db.delete(organization).where(eq(organization.id, workspaceId))
    const eventMissingWorkspace = await emitReady(
      workspaceId,
      'missing-workspace',
    )
    if (!eventMissingWorkspace.inserted)
      throw new Error('missing workspace event was not inserted')
    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [missingConsumer],
      options: { budgetMs: 0 },
    })
    const [missingDelivery] = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(
        and(
          eq(workspaceEventDelivery.consumerId, missingConsumer.id),
          eq(workspaceEventDelivery.eventId, eventMissingWorkspace.eventId),
        ),
      )
    expect(missingDelivery?.state).toBe('parked')
    expect(missingDelivery?.lastError).toContain('workspace_missing')
    expect(handled).not.toHaveBeenCalled()
  })

  it('never advances a position past a parked event or prunes unfinished work', async () => {
    const workspaceId = await workspace()
    const handled: number[] = []
    let parkedSeq = 0
    const consumer = consumerWith(async (event) => {
      handled.push(event.seq)
      if (event.seq === parkedSeq) {
        throw new WorkspaceEventPermanentError({
          code: 'invalid_payload',
          message: 'cannot extract this one',
        })
      }
    })
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    const [initial] = await testDb.db
      .select()
      .from(workspaceEventConsumer)
      .where(eq(workspaceEventConsumer.consumerId, consumer.id))
    const positionBefore = initial?.position ?? 0
    const first = await emitReady(workspaceId, 'parked-position-1')
    if (!first.inserted) throw new Error('event was not inserted')
    parkedSeq = first.seq
    const second = await emitReady(workspaceId, 'parked-position-2')
    if (!second.inserted) throw new Error('event was not inserted')

    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })

    const [position] = await testDb.db
      .select()
      .from(workspaceEventConsumer)
      .where(eq(workspaceEventConsumer.consumerId, consumer.id))
    expect(position?.position).toBe(positionBefore)
    expect(position?.position ?? 0).toBeLessThan(first.seq)
    const deliveries = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(eq(workspaceEventDelivery.consumerId, consumer.id))
    expect(deliveries.find((row) => row.eventId === first.eventId)?.state).toBe(
      'parked',
    )
    expect(
      deliveries.find((row) => row.eventId === second.eventId)?.state,
    ).toBe('done')

    await testDb.db
      .update(workspaceEvent)
      .set({ createdAt: sql`now() - interval '15 days'` })
      .where(eq(workspaceEvent.workspaceId, workspaceId))
    expect(await pruneWorkspaceEvents(testDb.db, 14)).toBe(0)
    expect(handled).toContain(first.seq)
  })

  it('emits one ready event per shared meeting and allows the same version after detach', async () => {
    const workspaceId = await workspace()
    const fileId = `file-${randomUUID()}`
    const version = {
      modifiedTime: '2026-12-01T15:00:00.000Z',
      contentHash,
    }
    const ready = (meetingKeys: string[]) =>
      testDb.db.transaction((tx) =>
        emitMeetingNotesChange(tx, {
          workspaceId,
          fileKey: `gdrive:${fileId}`,
          meetingKeys,
          change: 'saved',
          source: 'save',
          ...version,
          notesItemId: 'notes-item',
          meetingItemIds: { 'meeting-a': 'item-a', 'meeting-b': 'item-b' },
          leadUserId: '00000000-0000-4000-8000-000000000001',
        }),
      )
    await ready(['meeting-a', 'meeting-b'])
    await ready(['meeting-a', 'meeting-b'])
    const afterShared = await testDb.db
      .select()
      .from(workspaceEvent)
      .where(eq(workspaceEvent.workspaceId, workspaceId))
    expect(afterShared).toHaveLength(2)
    expect(afterShared.map((event) => event.payload).filter(Boolean)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ meeting_key: 'meeting-a' }),
        expect.objectContaining({ meeting_key: 'meeting-b' }),
      ]),
    )

    await testDb.db.transaction((tx) =>
      emitMeetingNotesChange(tx, {
        workspaceId,
        fileKey: `gdrive:${fileId}`,
        meetingKeys: ['meeting-a'],
        change: 'detached',
      }),
    )
    await ready(['meeting-a'])
    const events = await testDb.db
      .select()
      .from(workspaceEvent)
      .where(eq(workspaceEvent.workspaceId, workspaceId))
      .orderBy(workspaceEvent.seq)
    expect(events.map((event) => event.type)).toEqual([
      'meeting.notes.ready.v1',
      'meeting.notes.ready.v1',
      'meeting.notes.detached.v1',
      'meeting.notes.ready.v1',
    ])

    await testDb.db.transaction((tx) =>
      emitMeetingNotesChange(tx, {
        workspaceId,
        fileKey: `gdrive:${fileId}`,
        meetingKeys: ['meeting-a'],
        change: 'deleted',
      }),
    )
    const deleted = await testDb.db
      .select()
      .from(workspaceEvent)
      .where(eq(workspaceEvent.type, 'meeting.notes.deleted.v1'))
    expect(
      deleted.some(
        (event) =>
          event.workspaceId === workspaceId &&
          JSON.stringify(event.payload).includes(fileId),
      ),
    ).toBe(true)

    // Occurrence counters survive pruning, so a later detach gets a new identity.
    await testDb.db
      .delete(workspaceEvent)
      .where(eq(workspaceEvent.workspaceId, workspaceId))
    await testDb.db.transaction((tx) =>
      emitMeetingNotesChange(tx, {
        workspaceId,
        fileKey: `gdrive:${fileId}`,
        meetingKeys: ['meeting-a'],
        change: 'detached',
      }),
    )
    const remaining = await testDb.db
      .select()
      .from(workspaceEvent)
      .where(eq(workspaceEvent.workspaceId, workspaceId))
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.type).toBe('meeting.notes.detached.v1')
  })

  it('delivers a late-committing lower seq after a higher seq was already recorded', async () => {
    const workspaceId = await workspace()
    const handled: number[] = []
    const consumer = consumerWith(async (event) => {
      handled.push(event.seq)
    })
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    const lateClient = await testDb.pool.connect()
    onTestFinished(async () => {
      await lateClient.query('rollback').catch(() => {})
      lateClient.release()
    })
    await lateClient.query('begin')
    const lateEvent = await lateClient.query(
      `insert into public.workspace_event (workspace_id, type, payload, scope_kind, dedupe_key)
       values ($1, 'meeting.notes.detached.v1', $2::jsonb, 'workspace', $3)
       returning id, seq::text as seq`,
      [
        workspaceId,
        JSON.stringify({ meeting_key: 'late-meeting', file_id: 'late-file' }),
        'late-event',
      ],
    )
    const late = lateEvent.rows[0]
    if (!late) throw new Error('late event was not inserted')
    const higher = await emitReady(workspaceId, 'higher-event')
    if (!higher.inserted) throw new Error('higher event was not inserted')
    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })
    const insertedLate = await lateClient.query(
      `insert into public.workspace_event_delivery (consumer_id, event_id, event_seq)
       values ($1, $2::uuid, $3::bigint)`,
      [consumer.id, late.id, late.seq],
    )
    expect(insertedLate.rowCount).toBe(1)
    await lateClient.query('commit')

    await testDb.db
      .update(workspaceEvent)
      .set({ createdAt: sql`now() - interval '15 days'` })
      .where(eq(workspaceEvent.id, late.id))
    expect(await pruneWorkspaceEvents(testDb.db, 14)).toBe(0)

    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })
    expect(handled).toContain(Number(late.seq))
    expect(handled).toContain(higher.seq)
    const [position] = await testDb.db
      .select()
      .from(workspaceEventConsumer)
      .where(eq(workspaceEventConsumer.consumerId, consumer.id))
    expect(position?.position).toBe(Math.max(Number(late.seq), higher.seq))
  })

  it('does not park deliveries for consumers this worker has no handler for', async () => {
    const workspaceId = await workspace()
    const handledA: string[] = []
    const handledB: string[] = []
    const a = consumerWith(async (event) => {
      handledA.push(event.id)
    })
    const b = consumerWith(async (event) => {
      handledB.push(event.id)
    })
    await ensureWorkspaceEventConsumers(testDb.db, [a, b])
    const emitted = await emitReady(workspaceId, 'worker-local-consumers')
    if (!emitted.inserted) throw new Error('event was not inserted')

    const firstPass = await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [a],
      options: { budgetMs: 0 },
    })
    expect(firstPass.parked).toBe(0)
    expect(handledA).toEqual([emitted.eventId])
    const deliveriesFor = () =>
      testDb.db
        .select()
        .from(workspaceEventDelivery)
        .where(
          and(
            eq(workspaceEventDelivery.consumerId, b.id),
            eq(workspaceEventDelivery.eventId, emitted.eventId),
          ),
        )
    expect((await deliveriesFor())[0]?.state).toBe('pending')

    await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [a, b],
      options: { budgetMs: 0 },
    })
    expect(handledB).toEqual([emitted.eventId])
    expect((await deliveriesFor())[0]?.state).toBe('done')
  })

  it('advances progress after concurrent acknowledgements commit', async () => {
    const workspaceId = await workspace()
    const handled: number[] = []
    let started = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const consumer = consumerWith(async (event) => {
      handled.push(event.seq)
      started += 1
      if (started === 2) release()
      await gate
    })
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    const first = await emitReady(workspaceId, 'concurrent-ack-1')
    const second = await emitReady(workspaceId, 'concurrent-ack-2')
    if (!first.inserted || !second.inserted)
      throw new Error('events were not inserted')

    const summary = await drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0, concurrency: 4 },
    })

    expect(summary.done).toBe(2)
    expect(handled.sort()).toEqual([first.seq, second.seq])
    const deliveries = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(eq(workspaceEventDelivery.consumerId, consumer.id))
    expect(deliveries.map((delivery) => delivery.state)).toEqual([
      'done',
      'done',
    ])
    const [position] = await testDb.db
      .select()
      .from(workspaceEventConsumer)
      .where(eq(workspaceEventConsumer.consumerId, consumer.id))
    expect(position?.position).toBe(Math.max(first.seq, second.seq))
  })

  it('does not advance progress past a lower sequence held open by its producer', async () => {
    const workspaceId = await workspace()
    const consumerId = `consumer-${randomUUID()}`
    const handled: number[] = []
    const lateClient = await testDb.pool.connect()
    onTestFinished(async () => {
      await lateClient.query('rollback').catch(() => {})
      lateClient.release()
    })
    let lockedResolve!: () => void
    const locked = new Promise<void>((resolve) => {
      lockedResolve = resolve
    })
    let releaseResolve!: () => void
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve
    })
    const consumer: WorkspaceEventConsumer = {
      id: consumerId,
      handle: async (event) => {
        handled.push(event.seq)
        await lateClient.query(
          `select consumer_id from public.workspace_event_consumer
           where consumer_id = $1 for update`,
          [consumerId],
        )
        lockedResolve()
        await release
      },
    }
    await ensureWorkspaceEventConsumers(testDb.db, [consumer])
    await lateClient.query('begin')
    const lowerEvent = await lateClient.query(
      `insert into public.workspace_event (workspace_id, type, payload, scope_kind, dedupe_key)
       values ($1, 'meeting.notes.detached.v1', $2::jsonb, 'workspace', $3)
       returning id, seq::text as seq`,
      [
        workspaceId,
        JSON.stringify({ meeting_key: 'late-meeting', file_id: 'late-file' }),
        'late-lower-event',
      ],
    )
    const lower = lowerEvent.rows[0]
    if (!lower) throw new Error('late event was not inserted')
    await lateClient.query(
      `insert into public.workspace_event_delivery (consumer_id, event_id, event_seq)
       values ($1, $2::uuid, $3::bigint)`,
      [consumerId, lower.id, lower.seq],
    )
    const highEvent = await testDb.pool.query(
      `insert into public.workspace_event (workspace_id, type, payload, scope_kind, dedupe_key)
       values ($1, 'meeting.notes.detached.v1', $2::jsonb, 'workspace', $3)
       returning id, seq::text as seq`,
      [
        workspaceId,
        JSON.stringify({
          meeting_key: 'higher-meeting',
          file_id: 'higher-file',
        }),
        'higher-event',
      ],
    )
    const higher = highEvent.rows[0]
    if (!higher) throw new Error('higher event was not inserted')
    await testDb.pool.query(
      `insert into public.workspace_event_delivery (consumer_id, event_id, event_seq)
       values ($1, $2::uuid, $3::bigint)`,
      [consumerId, higher.id, higher.seq],
    )

    const drain = drainWorkspaceEvents({
      db: testDb.db,
      consumers: [consumer],
      options: { budgetMs: 0 },
    })
    await locked
    releaseResolve()
    let observedLockWait = false
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const waiting = await testDb.pool.query(
        `select count(*)::int as count from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      )
      if ((waiting.rows[0]?.count ?? 0) > 0) {
        observedLockWait = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(observedLockWait).toBe(true)
    await lateClient.query('commit')
    await drain

    const deliveries = await testDb.db
      .select()
      .from(workspaceEventDelivery)
      .where(eq(workspaceEventDelivery.consumerId, consumerId))
      .orderBy(workspaceEventDelivery.eventSeq)
    expect(deliveries.map((delivery) => delivery.state)).toEqual([
      'pending',
      'done',
    ])
    const [position] = await testDb.db
      .select()
      .from(workspaceEventConsumer)
      .where(eq(workspaceEventConsumer.consumerId, consumerId))
    expect(position?.position).toBe(Number(lower.seq) - 1)
    expect(handled).toEqual([Number(higher.seq)])
  })
})
