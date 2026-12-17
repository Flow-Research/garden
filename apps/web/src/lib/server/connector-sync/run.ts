import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
import { ConnectorSyncError } from './errors'
import {
  claimConnectorRun,
  deleteConnectorItem,
  finishConnectorRun,
  listConnectorChoices,
  listConnectorItems,
  upsertConnectorItem,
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

const persistence = (message: string) =>
  new ConnectorSyncError({ message, code: 'persistence' })

/** Copies one member's chosen connector sources into private Brain Documents. */
export async function runConnectorSync(input: {
  db: Db
  owner: ConnectorSyncOwner
  runId: string
  adapter: ConnectorSyncAdapter
  brain: BrainWriter
}): Promise<ResultValue<ConnectorSyncOutcome, ConnectorSyncError>> {
  return await Result.gen(async function* () {
    const claimed = yield* Result.await(
      Result.tryPromise({
        try: () => claimConnectorRun(input.db, input.owner, input.runId),
        catch: () => persistence('Could not claim the connector sync run.'),
      }),
    )
    if (claimed === 'superseded') {
      return Result.ok({ kind: 'superseded' } as const)
    }

    const sources = yield* Result.await(
      Result.tryPromise({
        try: () => listConnectorChoices(input.db, input.owner),
        catch: () => persistence('Could not load the connector choice.'),
      }),
    )
    const ledger = yield* Result.await(
      Result.tryPromise({
        try: () => listConnectorItems(input.db, input.owner),
        catch: () => persistence('Could not load the connector ledger.'),
      }),
    )

    if (sources.length === 0) {
      for (const row of ledger) {
        yield* Result.await(input.brain.deleteDocument(row.brainKey))
        yield* Result.await(
          Result.tryPromise({
            try: () => deleteConnectorItem(input.db, input.owner, row.itemId),
            catch: () =>
              persistence('Could not delete a connector ledger row.'),
          }),
        )
      }
      yield* Result.await(
        Result.tryPromise({
          try: () =>
            finishConnectorRun(
              input.db,
              input.owner,
              input.runId,
              'idle',
              null,
            ),
          catch: () => persistence('Could not finish the connector sync run.'),
        }),
      )
      return Result.ok({ kind: 'empty' } as const)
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
      if (current?.version === item.version) {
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
              ),
            catch: () =>
              persistence('Could not finish the connector sync run.'),
          }),
        )
        return Result.ok({ kind: 'needs_reconnect' } as const)
      }
      if (read.kind === 'skip') {
        skipped += 1
        continue
      }
      if (read.kind === 'changed') {
        return Result.err(
          new ConnectorSyncError({
            message: 'The source changed during the read.',
            code: 'changed',
          }),
        )
      }

      const written = await input.brain.writeDocument({
        itemId: item.itemId,
        label: read.label,
        body: read.body,
      })
      if (written.isErr()) {
        failed += 1
        continue
      }
      yield* Result.await(
        Result.tryPromise({
          try: () =>
            upsertConnectorItem(input.db, input.owner, {
              itemId: item.itemId,
              version: read.version,
              brainKey: connectorSyncBrainKey(
                input.owner.connector,
                input.owner.userId,
                item.itemId,
              ),
            }),
          catch: () => persistence('Could not save the connector ledger row.'),
        }),
      )
      copied += 1
    }

    let deleted = 0
    for (const row of ledger) {
      if (seen.has(row.itemId)) continue
      yield* Result.await(input.brain.deleteDocument(row.brainKey))
      yield* Result.await(
        Result.tryPromise({
          try: () => deleteConnectorItem(input.db, input.owner, row.itemId),
          catch: () => persistence('Could not delete a connector ledger row.'),
        }),
      )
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
          ),
        catch: () => persistence('Could not finish the connector sync run.'),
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
