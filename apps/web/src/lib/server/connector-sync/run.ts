import { Result, type Result as ResultValue } from 'better-result'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { Db } from '@/lib/server/db'
import { ConnectorSyncError } from './errors'
import {
  CONNECTOR_SYNC_PENDING_VERSION,
  claimConnectorRun,
  connectorRunIsCurrent,
  deleteConnectorItem,
  finishConnectorRun,
  listConnectorChoices,
  listConnectorItems,
  upsertConnectorItem,
  withConnectorOwnerLock,
} from './queries'
import { connectorSyncBrainKey } from './keys'
import type {
  ConnectorSyncAdapter,
  ConnectorSyncOutcome,
  ConnectorSyncOwner,
} from './types'

type BrainWriter = {
  writeDocument: (item: {
    itemId: string
    label: string
    body: string
  }) => Promise<ResultValue<string, ConnectorSyncError>>
  deleteDocument: (
    brainKey: string,
  ) => Promise<ResultValue<void, ConnectorSyncError>>
}

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'connector-sync-run',
})

const persistence = (message: string) =>
  new ConnectorSyncError({ message, code: 'persistence' })

const persistFailed =
  (connector: string, event: string, message: string) => (cause: unknown) => {
    logger.error(event, { connector, ...errorFields(cause) })
    return persistence(message)
  }

/** Copies one member's chosen connector sources into private Brain Documents. */
export async function runConnectorSync(input: {
  db: Db
  owner: ConnectorSyncOwner
  runId: string
  startedAt: number
  adapter: ConnectorSyncAdapter
  brain: BrainWriter
}): Promise<ResultValue<ConnectorSyncOutcome, ConnectorSyncError>> {
  return await Result.gen(async function* () {
    const claimed = yield* Result.await(
      Result.tryPromise({
        try: () =>
          withConnectorOwnerLock(input.db, input.owner, (tx) =>
            claimConnectorRun(tx, input.owner, input.runId, input.startedAt),
          ),
        catch: (cause) => {
          logger.error('connector_sync.claim_failed', {
            connector: input.owner.connector,
            ...errorFields(cause),
          })
          return persistence('Could not claim the connector sync run.')
        },
      }),
    )
    if (claimed === 'superseded') {
      return Result.ok({ kind: 'superseded' } as const)
    }

    const sources = yield* Result.await(
      Result.tryPromise({
        try: () => listConnectorChoices(input.db, input.owner),
        catch: persistFailed(
          input.owner.connector,
          'connector_sync.choice_load_failed',
          'Could not load the connector choice.',
        ),
      }),
    )
    const ledger = yield* Result.await(
      Result.tryPromise({
        try: () => listConnectorItems(input.db, input.owner),
        catch: persistFailed(
          input.owner.connector,
          'connector_sync.ledger_load_failed',
          'Could not load the connector ledger.',
        ),
      }),
    )

    const deleteCopy = (row: { itemId: string; brainKey: string }) =>
      Result.tryPromise({
        try: () =>
          withConnectorOwnerLock(input.db, input.owner, async (tx) => {
            if (!(await connectorRunIsCurrent(tx, input.owner, input.runId))) {
              return { status: 'superseded' as const }
            }
            const deleted = await input.brain.deleteDocument(row.brainKey)
            if (deleted.isErr()) {
              logger.error('connector_sync.delete_failed', {
                connector: input.owner.connector,
                code: deleted.error.code,
                ...errorFields(deleted.error),
              })
              return { status: 'error' as const }
            }
            await deleteConnectorItem(tx, input.owner, row.itemId)
            return { status: 'deleted' as const }
          }),
        catch: persistFailed(
          input.owner.connector,
          'connector_sync.ledger_delete_failed',
          'Could not delete a connector ledger row.',
        ),
      })

    if (sources.length === 0) {
      let deleted = 0
      let failedDeletes = 0
      for (const row of ledger) {
        const removed = yield* Result.await(deleteCopy(row))
        if (removed.status === 'superseded') {
          return Result.ok({ kind: 'superseded' } as const)
        }
        if (removed.status === 'error') {
          failedDeletes += 1
          continue
        }
        deleted += 1
      }
      yield* Result.await(
        Result.tryPromise({
          try: () =>
            finishConnectorRun(
              input.db,
              input.owner,
              input.runId,
              failedDeletes > 0 ? 'failed' : 'idle',
              failedDeletes > 0 ? 'item_failed' : null,
              {
                copied: 0,
                skipped: 0,
                deleted,
                failed: failedDeletes,
              },
            ),
          catch: persistFailed(
            input.owner.connector,
            'connector_sync.finish_failed',
            'Could not finish the connector sync run.',
          ),
        }),
      )
      return Result.ok(
        failedDeletes > 0
          ? ({
              kind: 'synced',
              copied: 0,
              skipped: 0,
              deleted,
              failed: failedDeletes,
            } as const)
          : ({ kind: 'empty' } as const),
      )
    }

    const listed = yield* Result.await(
      input.adapter.listItems({ owner: input.owner, sources }),
    )
    if (listed.some((item) => item.itemId.length === 0)) {
      return Result.err(
        new ConnectorSyncError({
          message: 'The adapter returned an empty item id.',
          code: 'unavailable',
        }),
      )
    }

    const versions = new Map(ledger.map((row) => [row.itemId, row]))
    const seen = new Set<string>()
    let copied = 0
    let skipped = 0
    let failed = 0

    for (const item of listed) {
      seen.add(item.itemId)
      const current = versions.get(item.itemId)
      if (
        current?.version === item.version &&
        current.version !== CONNECTOR_SYNC_PENDING_VERSION
      ) {
        skipped += 1
        continue
      }

      const read = yield* Result.await(
        input.adapter.readItem({
          owner: input.owner,
          itemId: item.itemId,
          previousVersion: current?.version,
        }),
      )
      if (read.kind === 'unavailable') {
        yield* Result.await(
          Result.tryPromise({
            try: () =>
              finishConnectorRun(
                input.db,
                input.owner,
                input.runId,
                'needs_reconnect',
                'needs_reconnect',
                { copied, skipped, deleted: 0, failed },
              ),
            catch: persistFailed(
              input.owner.connector,
              'connector_sync.finish_failed',
              'Could not finish the connector sync run.',
            ),
          }),
        )
        return Result.ok({ kind: 'needs_reconnect' } as const)
      }
      if (read.kind === 'skip') {
        skipped += 1
        continue
      }
      if (read.kind === 'failed') {
        failed += 1
        continue
      }
      if (read.kind === 'changed') {
        failed += 1
        continue
      }

      const brainKey = connectorSyncBrainKey(
        input.owner.connector,
        input.owner.userId,
        item.itemId,
      )
      const prepared = yield* Result.await(
        Result.tryPromise({
          try: () =>
            withConnectorOwnerLock(input.db, input.owner, async (tx) => {
              if (
                !(await connectorRunIsCurrent(tx, input.owner, input.runId))
              ) {
                return 'superseded' as const
              }
              await upsertConnectorItem(tx, input.owner, {
                itemId: item.itemId,
                version: CONNECTOR_SYNC_PENDING_VERSION,
                brainKey,
              })
              return 'ready' as const
            }),
          catch: persistFailed(
            input.owner.connector,
            'connector_sync.ledger_save_failed',
            'Could not save the connector ledger row.',
          ),
        }),
      )
      if (prepared === 'superseded') {
        return Result.ok({ kind: 'superseded' } as const)
      }

      const written = yield* Result.await(
        Result.tryPromise({
          try: () =>
            withConnectorOwnerLock(input.db, input.owner, async (tx) => {
              if (
                !(await connectorRunIsCurrent(tx, input.owner, input.runId))
              ) {
                return 'superseded' as const
              }
              const saved = await input.brain.writeDocument({
                itemId: item.itemId,
                label: read.label,
                body: read.body,
              })
              if (saved.isErr()) {
                logger.error('connector_sync.write_failed', {
                  connector: input.owner.connector,
                  code: saved.error.code,
                  ...errorFields(saved.error),
                })
                return 'failed' as const
              }
              await upsertConnectorItem(tx, input.owner, {
                itemId: item.itemId,
                version: read.version,
                brainKey,
              })
              return 'copied' as const
            }),
          catch: persistFailed(
            input.owner.connector,
            'connector_sync.ledger_save_failed',
            'Could not save the connector ledger row.',
          ),
        }),
      )
      if (written === 'superseded') {
        return Result.ok({ kind: 'superseded' } as const)
      }
      if (written === 'failed') {
        failed += 1
        continue
      }
      copied += 1
    }

    let deleted = 0
    for (const row of ledger) {
      if (seen.has(row.itemId)) continue
      const retained = yield* Result.await(
        input.adapter.retainsItem({
          owner: input.owner,
          itemId: row.itemId,
          sources,
        }),
      )
      if (retained === 'keep') continue
      if (retained === 'unknown') {
        failed += 1
        continue
      }
      const removed = yield* Result.await(deleteCopy(row))
      if (removed.status === 'superseded') {
        return Result.ok({ kind: 'superseded' } as const)
      }
      if (removed.status === 'error') {
        failed += 1
        continue
      }
      deleted += 1
    }

    yield* Result.await(
      Result.tryPromise({
        try: () =>
          finishConnectorRun(
            input.db,
            input.owner,
            input.runId,
            failed > 0 ? 'failed' : 'idle',
            failed > 0 ? 'item_failed' : null,
            { copied, skipped, deleted, failed },
          ),
        catch: persistFailed(
          input.owner.connector,
          'connector_sync.finish_failed',
          'Could not finish the connector sync run.',
        ),
      }),
    )

    return Result.ok({
      kind: 'synced',
      copied,
      skipped,
      deleted,
      failed,
    } as const)
  })
}
