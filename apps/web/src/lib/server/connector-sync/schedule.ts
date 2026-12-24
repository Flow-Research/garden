import { Result, TaggedError } from 'better-result'
import { createRuntimeDbClient } from '@garden/db/runtime'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { GOOGLE_DRIVE_CONNECTOR } from './drive-adapter'
import { listConnectorSyncOwners } from './queries'
import type { ConnectorSyncOwner } from './types'

export const CONNECTOR_SYNC_CRON = '0 * * * *'

export type ConnectorSyncParams = ConnectorSyncOwner

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'connector-sync-schedule',
})

export class ConnectorSyncStartError extends TaggedError(
  'ConnectorSyncStartError',
)<{ message: string; cause: unknown }>() {}

function isDuplicateInstance({ cause }: ConnectorSyncStartError) {
  const message = (
    cause instanceof Error ? cause.message : String(cause)
  ).toLowerCase()
  return (
    message.includes('instance.already_exists') ||
    message.includes('already exists')
  )
}

type ConnectorSyncTrigger =
  | { kind: 'save'; savedAt: number }
  | { kind: 'connect'; mirroredAt: number }
  | { kind: 'cron'; scheduledTime: number }

/** Starts one Workflow for a save, connect, or cron delivery. */
export async function startConnectorSync(
  env: Pick<AppEnv, 'CONNECTOR_SYNC_WORKFLOW'>,
  params: ConnectorSyncParams,
  trigger: ConnectorSyncTrigger,
): Promise<Result<void, ConnectorSyncStartError>> {
  const workflow = env.CONNECTOR_SYNC_WORKFLOW
  if (workflow === undefined) return Result.ok()
  const { workspaceId, userId, connector } = params
  const delivery =
    trigger.kind === 'save'
      ? `save:${trigger.savedAt}`
      : trigger.kind === 'connect'
        ? `connect:${trigger.mirroredAt}`
        : trigger.scheduledTime
  const key = `c6:${connector}:${workspaceId}:${userId}:${delivery}`
  const started = await Result.tryPromise({
    try: async () => {
      const hash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(key),
      )
      const id = `c6-${Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('')}`
      await workflow.create({ id, params })
    },
    catch: (cause) =>
      new ConnectorSyncStartError({
        message: 'Could not start connector sync.',
        cause,
      }),
  })
  return started
    .tryRecover((error) =>
      isDuplicateInstance(error) ? Result.ok() : Result.err(error),
    )
    .tapError((error) =>
      logger.error('connector_sync.start_failed', {
        workspaceId,
        userId,
        connector,
        trigger: trigger.kind,
        ...errorFields(error),
      }),
    )
}

/** Starts one Drive sync per member who still has a choice or a saved copy. */
export async function scheduleConnectorSyncs(
  env: Pick<AppEnv, 'HYPERDRIVE' | 'CONNECTOR_SYNC_WORKFLOW'>,
  scheduledTime: number,
) {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const work = await Result.tryPromise(async () => {
    const owners = await listConnectorSyncOwners(
      client.db,
      GOOGLE_DRIVE_CONNECTOR,
    )
    for (const owner of owners) {
      await startConnectorSync(env, owner, { kind: 'cron', scheduledTime })
    }
  })
  await Result.tryPromise(() => client.close())
  if (work.isErr()) throw work.error.cause
}
