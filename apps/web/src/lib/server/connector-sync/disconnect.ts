import { Result, type Result as ResultValue } from 'better-result'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { Effect } from 'effect'
import type { AppEnv } from '@/lib/server/env'
import type { Db } from '@/lib/server/db'
import { ConnectorSyncError } from './errors'
import { clearConnectorSync, listConnectorItems } from './queries'
import type { ConnectorSyncOwner } from './types'
import { deleteConnectorDocument } from './write'

/** Deletes one member's C6 copies and sync rows after disconnect. */
export async function disconnectConnectorSync(
  env: Pick<AppEnv, 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'>,
  db: Db,
  owner: ConnectorSyncOwner,
): Promise<ResultValue<void, ConnectorSyncError>> {
  const items = await Result.tryPromise({
    try: () => listConnectorItems(db, owner),
    catch: () =>
      new ConnectorSyncError({
        message: 'Could not load connector copies to delete.',
        code: 'persistence',
      }),
  })
  if (items.isErr()) return Result.err(items.error)

  if (items.value.length > 0) {
    if (env.HELIX_URL === undefined) {
      return Result.err(
        new ConnectorSyncError({
          message: 'Brain is missing HELIX_URL.',
          code: 'brain',
        }),
      )
    }
    const brainLive = makeWebBrainLive({
      baseUrl: env.HELIX_URL,
      apiKey: env.HELIX_API_KEY,
      ai: env.AI,
      files: env.BRAIN_FILES,
    })
    const deleted = await Result.tryPromise({
      try: () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const brain = yield* Brain
            for (const item of items.value) {
              yield* deleteConnectorDocument(brain, owner, item.brainKey)
            }
          }).pipe(Effect.provide(brainLive)),
        ),
      catch: () =>
        new ConnectorSyncError({
          message: 'Could not delete connector Brain copies.',
          code: 'brain',
        }),
    })
    if (deleted.isErr()) return deleted
  }

  return await Result.tryPromise({
    try: () => clearConnectorSync(db, owner),
    catch: () =>
      new ConnectorSyncError({
        message: 'Could not clear connector sync rows.',
        code: 'persistence',
      }),
  })
}
