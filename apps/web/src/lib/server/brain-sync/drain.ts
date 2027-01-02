import { randomUUID } from 'node:crypto'
import { WorkspaceId } from '@garden/brain/domain'
import { HelixError, WriteConflict } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { organization, type BrainSyncKind } from '@garden/db/schema'
import { createGardenLogger } from '@garden/observability/logger'
import { inArray, sql } from 'drizzle-orm'
import { Cause, Effect, Exit } from 'effect'
import { BrainPersonDatabaseError } from '../brain-person'
import type { Db } from '../db'
import {
  BrainSyncDatabaseError,
  brainSyncWriters,
  type BrainSyncTimings,
} from './writers'

const logger = createGardenLogger({
  service: 'garden-web',
  component: 'brain-sync',
})

/**
 * Starting values. Tune batch size, lease and concurrency from the
 * `brain_sync.drain` `pg_hold_ms` numbers; the lease must stay longer than
 * `batchSize / writerConcurrency * max(pg_hold_ms)` so a batch finishes
 * before another run can claim its notes.
 */
export const BRAIN_SYNC_DEFAULTS: BrainSyncDrainOptions = {
  batchSize: 50,
  leaseSeconds: 600,
  writerConcurrency: 4,
  // Well inside the 600-second lease, so no claimed batch outlives its lease,
  // and short enough that a slow Helix holds a drain for one minute at most.
  // The next drain continues where this one stopped (issue #560).
  budgetMs: 60_000,
}

export type BrainSyncDrainOptions = {
  readonly batchSize: number
  readonly leaseSeconds: number
  readonly writerConcurrency: number
  /**
   * Time after which a drain claims no further batch. A drain always runs
   * one batch, so `0` drains exactly one batch.
   */
  readonly budgetMs: number
}

/** Attempts after which a note is logged as `brain_sync.stuck` each time it fails. */
export const BRAIN_SYNC_STUCK_ATTEMPTS = 10

type ClaimedNote = {
  workspaceId: string
  kind: BrainSyncKind
  entityId: string
  version: number
}

export type BrainSyncDrainSummary = {
  readonly batches: number
  readonly claimed: number
  readonly done: number
  readonly retried: number
  readonly skipped: number
}

/** Names a failure by type and code so logs never carry only free text. */
export function describeBrainSyncError(error: unknown): {
  readonly error_type: string
  readonly code: string
  readonly status?: number
  readonly message: string
} {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof HelixError) {
    return {
      error_type: error._tag,
      code:
        error.status === undefined
          ? 'helix_unreachable'
          : `helix_http_${error.status}`,
      ...(error.status === undefined ? {} : { status: error.status }),
      message,
    }
  }
  if (error instanceof WriteConflict) {
    return { error_type: error._tag, code: 'write_conflict', message }
  }
  if (
    error instanceof BrainSyncDatabaseError ||
    error instanceof BrainPersonDatabaseError
  ) {
    return {
      error_type: error._tag,
      code: postgresCode(error.cause) ?? 'database_error',
      message,
    }
  }
  return { error_type: 'Defect', code: 'defect', message }
}

/** The SQLSTATE of the first Postgres error in a cause chain, if any. */
function postgresCode(cause: unknown): string | undefined {
  for (let current = cause, depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined
    const code: unknown = Reflect.get(current, 'code')
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = Reflect.get(current, 'cause')
  }
  return undefined
}

const database = <A>(what: string, query: () => Promise<A>) =>
  Effect.tryPromise({
    try: query,
    catch: (cause) =>
      new BrainSyncDatabaseError({ message: `Failed to ${what}.`, cause }),
  })

const claim = (
  db: Db,
  runToken: string,
  options: BrainSyncDrainOptions & { workspaceId?: string },
) =>
  database('claim Brain sync notes', () =>
    db.execute<{
      workspace_id: string
      kind: BrainSyncKind
      entity_id: string
      version: string
    }>(sql`
      with due as (
        select workspace_id, kind, entity_id
        from public.brain_sync_outbox
        where next_attempt_at <= now()
          and (lease_until is null or lease_until < now())
          ${options.workspaceId === undefined ? sql`` : sql`and workspace_id = ${options.workspaceId}`}
        order by next_attempt_at
        limit ${options.batchSize}
        for update skip locked
      )
      update public.brain_sync_outbox o
      set lease_until = now() + make_interval(secs => ${options.leaseSeconds}),
          lease_token = ${runToken}
      from due
      where (o.workspace_id, o.kind, o.entity_id)
          = (due.workspace_id, due.kind, due.entity_id)
      returning o.workspace_id, o.kind, o.entity_id, o.version
    `),
  ).pipe(
    Effect.map((result) =>
      result.rows.map(
        (row): ClaimedNote => ({
          workspaceId: row.workspace_id,
          kind: row.kind,
          entityId: row.entity_id,
          version: Number(row.version),
        }),
      ),
    ),
  )

/** Deletes the note only if no edit arrived and this run still holds it. */
const complete = (db: Db, note: ClaimedNote, runToken: string) =>
  Effect.gen(function* () {
    const deleted = yield* database('complete a Brain sync note', () =>
      db.execute(sql`
        delete from public.brain_sync_outbox
        where workspace_id = ${note.workspaceId} and kind = ${note.kind}
          and entity_id = ${note.entityId}
          and version = ${note.version} and lease_token = ${runToken}
      `),
    )
    if ((deleted.rowCount ?? 0) > 0) return
    yield* database('release a Brain sync lease', () =>
      db.execute(sql`
        update public.brain_sync_outbox
        set lease_until = null, lease_token = null
        where workspace_id = ${note.workspaceId} and kind = ${note.kind}
          and entity_id = ${note.entityId} and lease_token = ${runToken}
      `),
    )
  })

const fail = (
  db: Db,
  note: ClaimedNote,
  runToken: string,
  error: ReturnType<typeof describeBrainSyncError>,
) =>
  database('record a Brain sync failure', () =>
    db.execute<{ attempts: number }>(sql`
      update public.brain_sync_outbox
      set attempts = attempts + 1,
          -- Backoff is min(2^attempts, 30) minutes, counting this failure.
          last_error = ${`${error.error_type} ${error.code}: ${error.message}`},
          next_attempt_at = now() + make_interval(mins => least(power(2, attempts + 1), 30)::int),
          lease_until = null, lease_token = null
      where workspace_id = ${note.workspaceId} and kind = ${note.kind}
        and entity_id = ${note.entityId} and lease_token = ${runToken}
      returning attempts
    `),
  ).pipe(Effect.map((result) => result.rows[0]?.attempts))

type NoteResult = 'done' | 'retried' | 'skipped'

const percentile = (values: readonly number[], p: number) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0
}

type DrainInput = {
  db: Db
  brain: BrainShape
  workspaceId?: string
  options?: Partial<BrainSyncDrainOptions>
}

/** Claims one batch of due notes and writes each; records held times in `holds`. */
const drainBatch = (
  input: DrainInput,
  options: BrainSyncDrainOptions,
  holds: number[],
) =>
  Effect.gen(function* () {
    const { db, brain } = input
    const runToken = randomUUID()
    const notes = yield* claim(db, runToken, {
      ...options,
      ...(input.workspaceId === undefined
        ? {}
        : { workspaceId: input.workspaceId }),
    })

    const workspaceIds = [...new Set(notes.map((note) => note.workspaceId))]
    const liveWorkspaces = new Set(
      workspaceIds.length === 0
        ? []
        : (yield* database('read workspaces', () =>
            db
              .select({ id: organization.id })
              .from(organization)
              .where(inArray(organization.id, workspaceIds)),
          )).map((row) => row.id),
    )

    return yield* Effect.forEach(
      notes,
      (note) =>
        Effect.gen(function* () {
          const fields = {
            workspace_id: note.workspaceId,
            kind: note.kind,
            entity_id: note.entityId,
          }
          // A deleted workspace leaves notes behind (no foreign key). Its Brain
          // items stay: bulk delete by workspace is separate work.
          if (!liveWorkspaces.has(note.workspaceId)) {
            yield* complete(db, note, runToken)
            logger.info('brain_sync.workspace_gone', fields)
            return 'skipped' satisfies NoteResult
          }

          const timings: BrainSyncTimings = { pgHoldMs: 0, helixMs: 0 }
          const exit = yield* Effect.exit(
            brainSyncWriters[note.kind]({
              db,
              brain,
              workspaceId: WorkspaceId.make(note.workspaceId),
              entityId: note.entityId,
              timings,
            }),
          )
          holds.push(timings.pgHoldMs)
          const timing = {
            pg_hold_ms: Math.round(timings.pgHoldMs),
            helix_ms: Math.round(timings.helixMs),
          }

          if (Exit.isSuccess(exit)) {
            const outcome = exit.value
            for (const link of outcome.kind === 'written'
              ? outcome.skippedLinks
              : []) {
              logger.warn('brain_sync.link_skipped', {
                ...fields,
                error_type: 'MissingLinkTarget',
                code: link.reason,
                edge: link.edge,
                target: link.target,
              })
            }
            yield* complete(db, note, runToken)
            logger.info('brain_sync.write', {
              ...fields,
              outcome: outcome.kind,
              ...timing,
            })
            return 'done' satisfies NoteResult
          }

          const error = describeBrainSyncError(Cause.squash(exit.cause))
          const attempts = yield* fail(db, note, runToken, error)
          logger.error('brain_sync.write', {
            ...fields,
            outcome: 'failed',
            attempts,
            ...error,
            ...timing,
          })
          if (attempts !== undefined && attempts >= BRAIN_SYNC_STUCK_ATTEMPTS) {
            logger.error('brain_sync.stuck', {
              ...fields,
              attempts,
              last_error: `${error.error_type} ${error.code}: ${error.message}`,
              ...error,
            })
          }
          return 'retried' satisfies NoteResult
        }),
      { concurrency: options.writerConcurrency },
    )
  })

/**
 * Claims due Brain sync notes batch after batch until none is due or the
 * time budget runs out. Runs the writer for each note with bounded
 * concurrency, and removes a note only after its Brain write succeeds.
 * `workspaceId` limits the run to one workspace (the eval drain route).
 */
export const drainBrainSync = Effect.fn('BrainSync.drain')(function* (
  input: DrainInput,
) {
  const options = { ...BRAIN_SYNC_DEFAULTS, ...input.options }
  const startedAt = performance.now()
  const holds: number[] = []
  const results: NoteResult[] = []
  let batches = 0
  do {
    const claimed = yield* drainBatch(input, options, holds)
    if (claimed.length === 0) break
    batches += 1
    results.push(...claimed)
  } while (performance.now() - startedAt < options.budgetMs)

  const summary: BrainSyncDrainSummary = {
    batches,
    claimed: results.length,
    done: results.filter((result) => result === 'done').length,
    retried: results.filter((result) => result === 'retried').length,
    skipped: results.filter((result) => result === 'skipped').length,
  }
  logger.info('brain_sync.drain', {
    ...summary,
    pg_hold_ms_p50: Math.round(percentile(holds, 0.5)),
    pg_hold_ms_max: Math.round(Math.max(0, ...holds)),
  })
  return summary
})
