import { Result, type Result as ResultValue } from 'better-result'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { Effect } from 'effect'
import type { AppEnv } from '@/lib/server/env'
import type { Db } from '@/lib/server/db'
import { ConnectorSyncError } from './errors'
import {
  claimConnectorRun,
  clearConnectorSync,
  connectorRunIsCurrent,
  deleteConnectorItem,
  listConnectorItems,
  withConnectorOwnerLock,
} from './queries'
import type { ConnectorSyncOwner } from './types'
import { deleteConnectorDocument } from './write'

/** Deletes one member's C6 copies and sync rows after disconnect. */
export async function disconnectConnectorSync(
  env: Pick<AppEnv, 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'>,
  db: Db,
  owner: ConnectorSyncOwner,
): Promise<ResultValue<void, ConnectorSyncError>> {
  return await Result.tryPromise({
    try: async () => {
      const disconnectRunId = `disconnect:${crypto.randomUUID()}`
      const items = await withConnectorOwnerLock(db, owner, async (tx) => {
        await claimConnectorRun(tx, owner, disconnectRunId)
        const listed = await listConnectorItems(tx, owner)
        if (listed.length === 0) {
          await clearConnectorSync(tx, owner)
          return []
        }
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
                catch: () =>
                  new ConnectorSyncError({
                    message: 'Could not delete connector Brain copies.',
                    code: 'brain',
                  }),
              })
              if (deleted.isErr()) return 'error' as const
              await deleteConnectorItem(tx, owner, item.itemId)
              return 'deleted' as const
            }),
          catch: () =>
            new ConnectorSyncError({
              message: 'Could not delete connector Brain copies.',
              code: 'brain',
            }),
        })
        if (removed.isErr() || removed.value === 'error') {
          failed += 1
          continue
        }
        if (removed.value === 'superseded') {
          throw new ConnectorSyncError({
            message: 'Could not delete connector Brain copies.',
            code: 'brain',
          })
        }
      }

      if (failed > 0) {
        throw new ConnectorSyncError({
          message: 'Could not delete connector Brain copies.',
          code: 'brain',
        })
      }

      await withConnectorOwnerLock(db, owner, async (tx) => {
        if (!(await connectorRunIsCurrent(tx, owner, disconnectRunId))) return
        await clearConnectorSync(tx, owner)
      })
    },
    catch: (cause) =>
      cause instanceof ConnectorSyncError
        ? cause
        : new ConnectorSyncError({
            message: 'Could not delete connector Brain copies.',
            code: 'brain',
          }),
  })
}
