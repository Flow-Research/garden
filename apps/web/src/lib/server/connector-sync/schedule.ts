import { Result, TaggedError } from 'better-result'
import { createRuntimeDbClient } from '@garden/db/runtime'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { disconnectConnectorSync } from './disconnect'
import { GOOGLE_DRIVE_CONNECTOR } from './drive-adapter'
import { connectorSyncOwnerIsMember, listConnectorSyncOwners } from './queries'
import type { ConnectorSyncOwner } from './types'

export const CONNECTOR_SYNC_CRON = '0 * * * *'

export type ConnectorSyncParams = ConnectorSyncOwner & {
  readonly startedAt: number
}

type ConnectorSyncWorkflowBinding = {
  create: (options: {
    id: string
    params: ConnectorSyncParams
  }) => Promise<unknown>
  get: (id: string) => Promise<
    | {
        status: () => Promise<{ status?: string } | undefined>
      }
    | undefined
  >
}

type ConnectorSyncWorkflowEnv = {
  CONNECTOR_SYNC_WORKFLOW?: ConnectorSyncWorkflowBinding
}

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
  env: ConnectorSyncWorkflowEnv,
  params: ConnectorSyncOwner,
  trigger: ConnectorSyncTrigger,
): Promise<Result<void, ConnectorSyncStartError>> {
  const workflow = env.CONNECTOR_SYNC_WORKFLOW
  if (workflow === undefined) return Result.ok()
  const { workspaceId, userId, connector } = params
  const startedAt =
    trigger.kind === 'save'
      ? trigger.savedAt
      : trigger.kind === 'connect'
        ? trigger.mirroredAt
        : trigger.scheduledTime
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
      await workflow.create({ id, params: { ...params, startedAt } })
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

/** Whether a connector sync Workflow instance has not finished yet. */
export async function isConnectorSyncRunning(
  env: ConnectorSyncWorkflowEnv,
  instanceId: string,
) {
  const status = await Result.tryPromise({
    try: async () => {
      const instance = await env.CONNECTOR_SYNC_WORKFLOW?.get(instanceId)
      return (await instance?.status())?.status
    },
    catch: (cause) => cause,
  })
  return status.match({
    ok: (value) =>
      value === 'queued' ||
      value === 'running' ||
      value === 'paused' ||
      value === 'waiting' ||
      value === 'waitingForPause',
    err: (cause) => {
      if (
        cause instanceof Error &&
        cause.message.includes('instance.not_found')
      )
        return false
      throw cause
    },
  })
}

/**
 * Starts one Drive sync per current member whose last sync is not still
 * running. People who left keep leftover choice or copies until this job
 * deletes them.
 */
export async function scheduleConnectorSyncs(
  env: ConnectorSyncWorkflowEnv &
    Pick<
      AppEnv,
      'HYPERDRIVE' | 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'
    >,
  scheduledTime: number,
) {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const work = await Result.tryPromise({
    try: async () => {
      const owners = await listConnectorSyncOwners(
        client.db,
        GOOGLE_DRIVE_CONNECTOR,
      )
      for (const owner of owners) {
        const syncOwner = {
          workspaceId: owner.workspaceId,
          userId: owner.userId,
          connector: owner.connector,
        }
        if (!(await connectorSyncOwnerIsMember(client.db, owner))) {
          const cleared = await disconnectConnectorSync(
            env,
            client.db,
            syncOwner,
          )
          if (cleared.isErr()) {
            logger.error('connector_sync.leave_cleanup_failed', {
              connector: owner.connector,
              ...errorFields(cleared.error),
            })
          }
          continue
        }
        if (
          owner.status === 'syncing' &&
          owner.runId !== null &&
          !owner.runId.startsWith('disconnect:') &&
          (await isConnectorSyncRunning(env, owner.runId))
        ) {
          continue
        }
        await startConnectorSync(env, syncOwner, {
          kind: 'cron',
          scheduledTime,
        })
      }
    },
    catch: (cause) => cause,
  })
  await Result.tryPromise(() => client.close())
  if (work.isErr()) throw work.error
}
