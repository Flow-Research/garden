import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers'
import { Result } from 'better-result'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { createRuntimeDbClient, type Db } from '@garden/db/runtime'
import { createGardenLogger } from '@garden/observability/logger'
import { Effect } from 'effect'
import type { AppEnv } from '@/lib/server/env'
import { ConnectorSyncError } from '@/lib/server/connector-sync/errors'
import { connectorSyncAdapter } from '@/lib/server/connector-sync/registry'
import { finishConnectorRun } from '@/lib/server/connector-sync/queries'
import { runConnectorSync } from '@/lib/server/connector-sync/run'
import type { ConnectorSyncParams } from '@/lib/server/connector-sync/schedule'
import {
  deleteConnectorDocument,
  writeConnectorDocument,
} from '@/lib/server/connector-sync/write'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'connector-sync-workflow',
})

class ConnectorSyncWorkflowError extends Error {
  override name = 'ConnectorSyncWorkflowError'
}

async function withDb<T>(env: AppEnv, run: (db: Db) => Promise<T>): Promise<T> {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const result = await Result.tryPromise(() => run(client.db))
  await Result.tryPromise(() => client.close())
  if (result.isErr()) {
    throw new ConnectorSyncWorkflowError('Connector sync persistence failed.')
  }
  return result.value
}

/** Copies one member's chosen connector sources into the Brain. */
export class ConnectorSyncWorkflow extends WorkflowEntrypoint<
  AppEnv,
  ConnectorSyncParams
> {
  override async run(
    event: WorkflowEvent<ConnectorSyncParams>,
    step: WorkflowStep,
  ) {
    const owner = event.payload
    const adapter = connectorSyncAdapter(this.env, owner.connector)
    if (adapter === undefined) {
      throw new ConnectorSyncWorkflowError('Unknown connector sync adapter.')
    }

    const outcome = await step.do('sync', async () => {
      const baseUrl = this.env.HELIX_URL
      if (baseUrl === undefined) {
        throw new ConnectorSyncWorkflowError('Brain is missing HELIX_URL.')
      }
      const brainLive = makeWebBrainLive({
        baseUrl,
        apiKey: this.env.HELIX_API_KEY,
        ai: this.env.AI,
        files: this.env.BRAIN_FILES,
      })

      return await withDb(this.env, async (db) => {
        const result = await runConnectorSync({
          db,
          owner,
          runId: event.instanceId,
          adapter,
          brain: {
            writeDocument: async (item) => {
              const written = await Result.tryPromise({
                try: () =>
                  Effect.runPromise(
                    Effect.gen(function* () {
                      const brain = yield* Brain
                      return yield* writeConnectorDocument(brain, owner, item)
                    }).pipe(Effect.provide(brainLive)),
                  ),
                catch: () =>
                  new ConnectorSyncError({
                    message: 'Could not write a connector Document.',
                    code: 'brain',
                  }),
              })
              return written
            },
            deleteDocument: async (brainKey) => {
              const deleted = await Result.tryPromise({
                try: async () => {
                  await Effect.runPromise(
                    Effect.gen(function* () {
                      const brain = yield* Brain
                      yield* deleteConnectorDocument(brain, owner, brainKey)
                    }).pipe(Effect.provide(brainLive)),
                  )
                },
                catch: () =>
                  new ConnectorSyncError({
                    message: 'Could not delete a connector Document.',
                    code: 'brain',
                  }),
              })
              return deleted
            },
          },
        })

        if (result.isErr()) {
          await finishConnectorRun(
            db,
            owner,
            event.instanceId,
            result.error.code === 'needs_reconnect'
              ? 'needs_reconnect'
              : 'failed',
            result.error.code,
          )
          logger.warn('connector_sync.failed', {
            connector: owner.connector,
            code: result.error.code,
          })
          throw new ConnectorSyncWorkflowError(result.error.message)
        }
        return result.value
      })
    })

    logger.info('connector_sync.finished', {
      connector: owner.connector,
      kind: outcome.kind,
      ...('copied' in outcome
        ? {
            copied: outcome.copied,
            skipped: outcome.skipped,
            deleted: outcome.deleted,
            failed: outcome.failed,
          }
        : {}),
    })
  }
}
