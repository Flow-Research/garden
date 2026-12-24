import { createRuntimeDbPool } from '@garden/db/runtime'
import { createGardenLogger } from '@garden/observability/logger'
import { Result } from 'better-result'
import type { AppEnv } from '@/lib/server/env'
import type { WorkspaceEventConsumer } from './consumers'
import { workspaceEventConsumers } from './consumers'
import { drainWorkspaceEvents, type WorkspaceEventDrainSummary } from './drain'
import { WorkspaceEventDrainError } from './errors'

const logger = createGardenLogger({
  service: 'garden-web',
  component: 'workspace-events',
})

export function logWorkspaceEventDrainFailure(error: WorkspaceEventDrainError) {
  logger.error('workspace_event.drain_failed', {
    error_type: error.errorType,
    code: error.code,
    ...(error.status === undefined ? {} : { status: error.status }),
  })
}

type WorkspaceEventEnv = Pick<AppEnv, 'HYPERDRIVE'>

export async function runWorkspaceEventDrain(
  env: WorkspaceEventEnv,
  input: {
    readonly consumers?: readonly WorkspaceEventConsumer[]
    readonly budgetMs?: number
  } = {},
): Promise<Result<WorkspaceEventDrainSummary, WorkspaceEventDrainError>> {
  const consumers = input.consumers ?? workspaceEventConsumers
  const run = await Result.tryPromise({
    try: async () => {
      const pool = createRuntimeDbPool(
        env.HYPERDRIVE.connectionString,
        Math.max(2, Math.min(8, consumers.length + 2)),
      )
      try {
        return await drainWorkspaceEvents({
          db: pool.db,
          consumers,
          ...(input.budgetMs === undefined
            ? {}
            : { options: { budgetMs: input.budgetMs } }),
        })
      } finally {
        await pool.close()
      }
    },
    catch: (cause) => cause,
  })
  if (run.isErr()) {
    const cause = run.error
    return Result.err(
      new WorkspaceEventDrainError({
        errorType: cause instanceof Error ? cause.name : 'Unknown',
        code: 'database_error',
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    )
  }
  return Result.ok(run.value)
}
