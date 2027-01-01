import { Result, type Result as ResultValue } from 'better-result'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { Effect } from 'effect'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import type { Db } from '@/lib/server/db'
import { ConnectorSyncError } from './errors'
import {
  claimConnectorRun,
  clearConnectorChoice,
  clearConnectorItems,
  connectorRunIsCurrent,
  deleteConnectorItem,
  listConnectorItems,
  withConnectorOwnerLock,
} from './queries'
import type { ConnectorSyncOwner } from './types'
import { deleteConnectorDocument } from './write'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'connector-sync-disconnect',
})

const cleanupFailed = (cause?: unknown) => {
  if (cause !== undefined) {
    logger.error('connector_sync.disconnect_failed', {
      ...errorFields(cause),
    })
  }
  return new ConnectorSyncError({
    message: 'Could not delete connector Brain copies.',
    code: 'brain',
  })
}

/** Deletes one member's C6 copies and sync rows after disconnect. */
export async function disconnectConnectorSync(
  env: Pick<AppEnv, 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'>,
  db: Db,
  owner: ConnectorSyncOwner,
): Promise<ResultValue<void, ConnectorSyncError>> {
  return await Result.tryPromise({
    try: async () => {
      const disconnectRunId = `disconnect:${crypto.randomUUID()}`
      // Claim the run and drop the choice before Brain deletes so a later
      // clear cannot wipe a folder save that landed during cleanup.
      const items = await withConnectorOwnerLock(db, owner, async (tx) => {
        await claimConnectorRun(tx, owner, disconnectRunId, Date.now())
        const listed = await listConnectorItems(tx, owner)
        await clearConnectorChoice(tx, owner)
        return listed
      })
      if (items.length === 0) return

      if (env.HELIX_URL === undefined) {
        throw new ConnectorSyncError({
          message: 'Brain is missing HELIX_URL.',
          code: 'brain',
        })
      }
      const brainLive = makeWebBrainLive({
        baseUrl: env.HELIX_URL,
        apiKey: env.HELIX_API_KEY,
        ai: env.AI,
        files: env.BRAIN_FILES,
      })

      let failed = 0
      for (const item of items) {
        const removed = await Result.tryPromise({
          try: () =>
            withConnectorOwnerLock(db, owner, async (tx) => {
              if (!(await connectorRunIsCurrent(tx, owner, disconnectRunId))) {
                return 'superseded' as const
              }
              const deleted = await Result.tryPromise({
                try: () =>
                  Effect.runPromise(
                    Effect.gen(function* () {
                      const brain = yield* Brain
                      yield* deleteConnectorDocument(
                        brain,
                        owner,
                        item.brainKey,
                      )
                    }).pipe(Effect.provide(brainLive)),
                  ),
                catch: (cause) => cleanupFailed(cause),
              })
              if (deleted.isErr()) return 'error' as const
              await deleteConnectorItem(tx, owner, item.itemId)
              return 'deleted' as const
            }),
          catch: (cause) => cleanupFailed(cause),
        })
        if (removed.isErr() || removed.value === 'error') {
          failed += 1
          continue
        }
        if (removed.value === 'superseded') {
          throw cleanupFailed()
        }
      }

      if (failed > 0) {
        throw cleanupFailed()
      }

      await withConnectorOwnerLock(db, owner, async (tx) => {
        if (!(await connectorRunIsCurrent(tx, owner, disconnectRunId))) {
          throw cleanupFailed()
        }
        // Items only — a fresh save may have written a new choice already.
        await clearConnectorItems(tx, owner)
      })
    },
    catch: (cause) =>
      cause instanceof ConnectorSyncError ? cause : cleanupFailed(cause),
  })
}
