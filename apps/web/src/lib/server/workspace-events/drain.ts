import { randomUUID } from 'node:crypto'
import {
  parseWorkspaceEvent,
  type WorkspaceEventScope,
} from '@garden/core/events'
import { organization } from '@garden/db/schema'
import { createGardenLogger } from '@garden/observability/logger'
import { Result } from 'better-result'
import { inArray, sql } from 'drizzle-orm'
import type { Db } from '../db'
import type { WorkspaceEventConsumer, WorkspaceEventRecord } from './consumers'
import { WorkspaceEventPermanentError } from './errors'
import { lockWorkspaceEventConsumers } from './locks'

const logger = createGardenLogger({
  service: 'garden-web',
  component: 'workspace-events',
})

export const WORKSPACE_EVENT_DEFAULTS: WorkspaceEventDrainOptions = {
  batchSize: 50,
  leaseSeconds: 600,
  concurrency: 4,
  budgetMs: 60_000,
  retentionDays: 14,
}

export type WorkspaceEventDrainOptions = {
  readonly batchSize: number
  readonly leaseSeconds: number
  readonly concurrency: number
  readonly budgetMs: number
  readonly retentionDays: number
}

export const WORKSPACE_EVENT_STUCK_ATTEMPTS = 10

export type WorkspaceEventDrainSummary = {
  readonly batches: number
  readonly claimed: number
  readonly done: number
  readonly retried: number
  readonly parked: number
  readonly lost: number
  readonly pruned: number
}

type ClaimedRow = {
  consumer_id: string
  event_id: string
  event_seq: string
  attempts: number
  workspace_id: string
  event_type: string
  payload: unknown
  scope_kind: string
  scope_id: string | null
  created_at: Date | string
}

type ClaimedDelivery = {
  consumerId: string
  eventId: string
  eventSeq: number
  attempts: number
  workspaceId: string
  eventType: string
  payload: unknown
  scopeKind: string
  scopeId: string | null
  createdAt: Date | string
}

type ConsumerStat = {
  claimed: number
  done: number
  retried: number
  parked: number
  lost: number
}

function scopeFromRow(
  kind: string,
  scopeId: string | null,
): WorkspaceEventScope | null {
  if (kind === 'workspace') return { kind: 'workspace' }
  if (scopeId === null) return null
  if (kind === 'team') return { kind: 'team', teamId: scopeId }
  if (kind === 'owner') return { kind: 'owner', userId: scopeId }
  if (kind === 'private') return { kind: 'private', userId: scopeId }
  return null
}

function describeHandlerError(error: unknown) {
  if (error instanceof WorkspaceEventPermanentError) {
    return {
      permanent: true,
      errorType: error._tag,
      code: error.code,
      message: error.message,
    }
  }
  if (error instanceof Error) {
    return {
      permanent: false,
      errorType: error.name,
      code: 'handler_error',
      message: error.message,
    }
  }
  return {
    permanent: false,
    errorType: 'Unknown',
    code: 'handler_error',
    message: String(error),
  }
}

export async function ensureWorkspaceEventConsumers(
  db: Db,
  consumers: readonly WorkspaceEventConsumer[],
) {
  if (consumers.length === 0) return
  await db.transaction(async (tx) => {
    await lockWorkspaceEventConsumers(tx)
    for (const consumer of consumers) {
      await tx.execute(sql`
        insert into public.workspace_event_consumer (consumer_id, position)
        values (${consumer.id}, (select coalesce(max(seq), 0)::bigint from public.workspace_event))
        on conflict (consumer_id) do nothing
      `)
    }
  })
}

async function claimDeliveries(
  db: Db,
  runToken: string,
  options: WorkspaceEventDrainOptions,
  consumerIds: readonly string[],
): Promise<ClaimedDelivery[]> {
  if (consumerIds.length === 0) return []
  const consumerFilter = sql.join(
    consumerIds.map((consumerId) => sql`${consumerId}`),
    sql`, `,
  )
  const result = await db.execute<ClaimedRow>(sql`
    with due as (
      select d.consumer_id, d.event_id
      from public.workspace_event_delivery d
      where d.state in ('pending', 'leased')
        and d.consumer_id in (${consumerFilter})
        and d.next_attempt_at <= now()
        and (d.lease_until is null or d.lease_until < now())
      order by d.event_seq
      limit ${options.batchSize}
      for update of d skip locked
    )
    update public.workspace_event_delivery d
    set state = 'leased',
        lease_until = now() + make_interval(secs => ${options.leaseSeconds}),
        lease_token = ${runToken}
    from due, public.workspace_event e
    where d.consumer_id = due.consumer_id
      and d.event_id = due.event_id
      and e.id = d.event_id
    returning
      d.consumer_id,
      d.event_id,
      d.event_seq::text as event_seq,
      d.attempts,
      e.workspace_id,
      e.type as event_type,
      e.payload,
      e.scope_kind,
      e.scope_id,
      e.created_at
  `)
  return result.rows.map((row) => ({
    consumerId: row.consumer_id,
    eventId: row.event_id,
    eventSeq: Number(row.event_seq),
    attempts: Number(row.attempts),
    workspaceId: row.workspace_id,
    eventType: row.event_type,
    payload: row.payload,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    createdAt: row.created_at,
  }))
}

async function parkDelivery(
  db: Db,
  delivery: ClaimedDelivery,
  runToken: string,
  error: { errorType: string; code: string; message: string },
) {
  const result = await db.execute(sql`
    update public.workspace_event_delivery
    set state = 'parked',
        lease_until = null,
        lease_token = null,
        parked_at = now(),
        last_error = ${`${error.errorType} ${error.code}: ${error.message}`}
    where consumer_id = ${delivery.consumerId}
      and event_id = ${delivery.eventId}
      and lease_token = ${runToken}
  `)
  return (result.rowCount ?? 0) > 0
}

async function failDelivery(
  db: Db,
  delivery: ClaimedDelivery,
  runToken: string,
  error: { errorType: string; code: string; message: string },
) {
  const result = await db.execute<{ attempts: number }>(sql`
    update public.workspace_event_delivery
    set state = 'pending',
        attempts = attempts + 1,
        last_error = ${`${error.errorType} ${error.code}: ${error.message}`},
        next_attempt_at = now() + make_interval(mins => least(power(2, least(attempts + 1, 5)), 30)::int),
        lease_until = null,
        lease_token = null
    where consumer_id = ${delivery.consumerId}
      and event_id = ${delivery.eventId}
      and lease_token = ${runToken}
    returning attempts
  `)
  return result.rows[0]?.attempts
}

async function completeDelivery(
  db: Db,
  delivery: ClaimedDelivery,
  runToken: string,
) {
  return db.transaction(async (tx) => {
    const completed = await tx.execute(sql`
      update public.workspace_event_delivery
      set state = 'done',
          lease_until = null,
          lease_token = null,
          last_error = null,
          parked_at = null
      where consumer_id = ${delivery.consumerId}
        and event_id = ${delivery.eventId}
        and lease_token = ${runToken}
      returning event_id
    `)
    if ((completed.rowCount ?? 0) === 0) return false
    // Wait for the consumer row in its own statement. Progress is computed by
    // the next statement, so it gets a fresh snapshot after any lock wait and
    // sees deliveries or emitter clamps committed while this transaction waited.
    await tx.execute(sql`
      select consumer_id
      from public.workspace_event_consumer
      where consumer_id = ${delivery.consumerId}
      for update
    `)
    await tx.execute(sql`
      with visible as (
        select coalesce(max(seq), 0)::bigint as max_seq
        from public.workspace_event
      ),
      blocked as (
        select min(event_seq)::bigint as seq
        from public.workspace_event_delivery
        where consumer_id = ${delivery.consumerId} and state <> 'done'
      )
      update public.workspace_event_consumer
      set position = least(
            visible.max_seq,
            coalesce(blocked.seq - 1, visible.max_seq)
          ),
          updated_at = now()
      from visible, blocked
      where consumer_id = ${delivery.consumerId}
    `)
    return true
  })
}

export async function pruneWorkspaceEvents(
  db: Db,
  retentionDays: number,
): Promise<number> {
  const result = await db.execute(sql`
    delete from public.workspace_event e
    where e.created_at < now() - make_interval(days => ${retentionDays})
      and not exists (
        select 1
        from public.workspace_event_consumer c
        where c.position < e.seq
      )
      and not exists (
        select 1
        from public.workspace_event_delivery d
        where d.event_id = e.id and d.state <> 'done'
      )
  `)
  return result.rowCount ?? 0
}

async function processDelivery(
  db: Db,
  delivery: ClaimedDelivery,
  consumer: WorkspaceEventConsumer | undefined,
  runToken: string,
  liveWorkspaces: ReadonlySet<string>,
) {
  if (!consumer) {
    const error = {
      errorType: 'WorkspaceEventPermanentError',
      code: 'consumer_missing',
      message: 'No handler is registered for this delivery.',
    }
    const parked = await parkDelivery(db, delivery, runToken, error)
    if (!parked) {
      logger.warn('workspace_event.lease_lost', {
        event_id: delivery.eventId,
        consumer: delivery.consumerId,
      })
      return 'lost' as const
    }
    logger.error('workspace_event.parked', {
      event_id: delivery.eventId,
      consumer: delivery.consumerId,
      error_type: error.errorType,
      code: error.code,
    })
    return 'parked' as const
  }
  if (!liveWorkspaces.has(delivery.workspaceId)) {
    const error = {
      errorType: 'WorkspaceEventPermanentError',
      code: 'workspace_missing',
      message: 'The workspace no longer exists.',
    }
    const parked = await parkDelivery(db, delivery, runToken, error)
    if (!parked) {
      logger.warn('workspace_event.lease_lost', {
        event_id: delivery.eventId,
        consumer: delivery.consumerId,
      })
      return 'lost' as const
    }
    logger.error('workspace_event.parked', {
      event_id: delivery.eventId,
      consumer: delivery.consumerId,
      error_type: error.errorType,
      code: error.code,
    })
    return 'parked' as const
  }
  const scope = scopeFromRow(delivery.scopeKind, delivery.scopeId)
  const parsed =
    scope === null
      ? { ok: false as const, message: 'Workspace event scope is invalid' }
      : parseWorkspaceEvent(delivery.eventType, scope, delivery.payload)
  if (!parsed.ok) {
    const error = {
      errorType: 'WorkspaceEventPermanentError',
      code: 'invalid_event',
      message: parsed.message,
    }
    const parked = await parkDelivery(db, delivery, runToken, error)
    if (!parked) {
      logger.warn('workspace_event.lease_lost', {
        event_id: delivery.eventId,
        consumer: delivery.consumerId,
      })
      return 'lost' as const
    }
    logger.error('workspace_event.parked', {
      event_id: delivery.eventId,
      consumer: delivery.consumerId,
      error_type: error.errorType,
      code: error.code,
    })
    return 'parked' as const
  }
  const record: WorkspaceEventRecord = {
    id: delivery.eventId,
    seq: delivery.eventSeq,
    workspaceId: delivery.workspaceId,
    type: parsed.type,
    payload: parsed.payload,
    scope: parsed.scope,
    createdAt:
      delivery.createdAt instanceof Date
        ? delivery.createdAt
        : new Date(delivery.createdAt),
  }
  const handled = await Result.tryPromise({
    try: () => consumer.handle(record),
    catch: (error) => error,
  })
  if (handled.isOk()) {
    const completed = await completeDelivery(db, delivery, runToken)
    if (!completed) {
      logger.warn('workspace_event.lease_lost', {
        event_id: delivery.eventId,
        consumer: delivery.consumerId,
      })
      return 'lost' as const
    }
    return 'done' as const
  }
  const error = describeHandlerError(handled.error)
  if (error.permanent) {
    const parked = await parkDelivery(db, delivery, runToken, error)
    if (!parked) {
      logger.warn('workspace_event.lease_lost', {
        event_id: delivery.eventId,
        consumer: delivery.consumerId,
      })
      return 'lost' as const
    }
    logger.error('workspace_event.parked', {
      event_id: delivery.eventId,
      consumer: delivery.consumerId,
      error_type: error.errorType,
      code: error.code,
    })
    return 'parked' as const
  }
  const attempts = await failDelivery(db, delivery, runToken, error)
  if (attempts === undefined) {
    logger.warn('workspace_event.lease_lost', {
      event_id: delivery.eventId,
      consumer: delivery.consumerId,
    })
    return 'lost' as const
  }
  logger.error('workspace_event.delivery_failed', {
    event_id: delivery.eventId,
    consumer: delivery.consumerId,
    attempts,
    error_type: error.errorType,
    code: error.code,
  })
  if (attempts >= WORKSPACE_EVENT_STUCK_ATTEMPTS) {
    logger.error('workspace_event.stuck', {
      event_id: delivery.eventId,
      consumer: delivery.consumerId,
      attempts,
      error_type: error.errorType,
      code: error.code,
    })
  }
  return 'retried' as const
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) continue
      results[index] = await worker(item)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => run()),
  )
  return results
}

export async function drainWorkspaceEvents(input: {
  db: Db
  consumers: readonly WorkspaceEventConsumer[]
  options?: Partial<WorkspaceEventDrainOptions>
}): Promise<WorkspaceEventDrainSummary> {
  const options = { ...WORKSPACE_EVENT_DEFAULTS, ...input.options }
  await ensureWorkspaceEventConsumers(input.db, input.consumers)
  await input.db.execute(sql`
    update public.workspace_event_consumer c
    set position = least(
          c.position,
          coalesce(
            (
              select min(d.event_seq) - 1
              from public.workspace_event_delivery d
              where d.consumer_id = c.consumer_id and d.state <> 'done'
            ),
            c.position
          )
        ),
        updated_at = now()
  `)
  const startedAt = performance.now()
  const consumers = new Map(
    input.consumers.map((consumer) => [consumer.id, consumer]),
  )
  const consumerIds = [...consumers.keys()]
  const stats = new Map<string, ConsumerStat>()
  let batches = 0
  let claimed = 0
  let done = 0
  let retried = 0
  let parked = 0
  let lost = 0
  let processedInBatch = 0

  do {
    const runToken = randomUUID()
    const deliveries = await claimDeliveries(
      input.db,
      runToken,
      options,
      consumerIds,
    )
    processedInBatch = deliveries.length
    if (deliveries.length === 0) break
    batches += 1
    claimed += deliveries.length
    const workspaceIds = [...new Set(deliveries.map((row) => row.workspaceId))]
    const liveWorkspaces = new Set(
      workspaceIds.length === 0
        ? []
        : (
            await input.db
              .select({ id: organization.id })
              .from(organization)
              .where(inArray(organization.id, workspaceIds))
          ).map((row) => row.id),
    )
    const outcomes = await mapWithConcurrency(
      deliveries,
      options.concurrency,
      (delivery) =>
        processDelivery(
          input.db,
          delivery,
          consumers.get(delivery.consumerId),
          runToken,
          liveWorkspaces,
        ),
    )
    deliveries.forEach((delivery, index) => {
      const outcome = outcomes[index]
      if (outcome === undefined) return
      const current = stats.get(delivery.consumerId) ?? {
        claimed: 0,
        done: 0,
        retried: 0,
        parked: 0,
        lost: 0,
      }
      current.claimed += 1
      current[outcome] += 1
      stats.set(delivery.consumerId, current)
    })
    done += outcomes.filter((outcome) => outcome === 'done').length
    retried += outcomes.filter((outcome) => outcome === 'retried').length
    parked += outcomes.filter((outcome) => outcome === 'parked').length
    lost += outcomes.filter((outcome) => outcome === 'lost').length
  } while (
    processedInBatch > 0 &&
    performance.now() - startedAt < options.budgetMs
  )

  const pruned = await pruneWorkspaceEvents(input.db, options.retentionDays)
  const lagRows = await input.db.execute<{
    consumer_id: string
    lag_seconds: string
  }>(sql`
    select d.consumer_id, greatest(extract(epoch from now() - min(e.created_at)), 0)::text as lag_seconds
    from public.workspace_event_delivery d
    join public.workspace_event e on e.id = d.event_id
    where d.state <> 'done'
    group by d.consumer_id
  `)
  const lagByConsumer = new Map(
    lagRows.rows.map((row) => [row.consumer_id, Number(row.lag_seconds)]),
  )
  for (const consumer of input.consumers) {
    const current = stats.get(consumer.id) ?? {
      claimed: 0,
      done: 0,
      retried: 0,
      parked: 0,
      lost: 0,
    }
    logger.info('workspace_event.drain', {
      consumer: consumer.id,
      claimed: current.claimed,
      done: current.done,
      retried: current.retried,
      parked: current.parked,
      lost: current.lost,
      lag_seconds: lagByConsumer.get(consumer.id) ?? 0,
    })
  }
  return { batches, claimed, done, retried, parked, lost, pruned }
}
