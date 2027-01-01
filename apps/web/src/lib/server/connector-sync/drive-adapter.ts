import { Result } from 'better-result'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { runExecutorForEnv } from '@/lib/server/executor-runtime'
import {
  listGoogleDriveSyncItems,
  readGoogleDriveSyncItem,
  retainsGoogleDriveSyncItem,
} from '@/lib/server/google-drive-sync-reader'
import { ConnectorSyncError } from './errors'
import type {
  ConnectorItemRead,
  ConnectorItemRetention,
  ConnectorSyncAdapter,
} from './types'

export const GOOGLE_DRIVE_CONNECTOR = 'google_drive'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'connector-sync-drive',
})

const unavailable = () =>
  new ConnectorSyncError({
    message: 'Google Drive needs a personal connection.',
    code: 'needs_reconnect',
  })

/** Drive adapter for the shared C6 core. */
export function googleDriveSyncAdapter(
  env: Pick<AppEnv, 'EXECUTOR_DB' | 'EXECUTOR_BLOBS' | 'EXECUTOR_SECRET_KEY'>,
): ConnectorSyncAdapter {
  return {
    connector: GOOGLE_DRIVE_CONNECTOR,
    listItems: async ({ owner, sources }) => {
      const listed = await Result.tryPromise({
        try: () =>
          runExecutorForEnv(
            env,
            { tenant: owner.workspaceId, subject: owner.userId },
            (executor) =>
              listGoogleDriveSyncItems(
                executor,
                sources.map((source) => source.sourceId),
              ),
          ),
        catch: (cause) => {
          logger.error('connector_sync.drive_list_failed', {
            ...errorFields(cause),
          })
          return new ConnectorSyncError({
            message: 'Google Drive list failed.',
            code: 'unavailable',
          })
        },
      })
      return listed.andThen((result) => {
        if (result.kind === 'unavailable') return Result.err(unavailable())
        if (result.kind !== 'items') {
          return Result.err(
            new ConnectorSyncError({
              message: 'Google Drive list failed.',
              code: 'unavailable',
            }),
          )
        }
        return Result.ok(result.items)
      })
    },
    readItem: async ({ owner, itemId, previousVersion }) => {
      const read = await Result.tryPromise({
        try: () =>
          runExecutorForEnv(
            env,
            { tenant: owner.workspaceId, subject: owner.userId },
            (executor) =>
              readGoogleDriveSyncItem(executor, {
                fileId: itemId,
                previousVersion,
              }),
          ),
        catch: (cause) => {
          logger.error('connector_sync.drive_read_failed', {
            ...errorFields(cause),
          })
          return cause
        },
      })
      return read.match({
        ok: (result): Result<ConnectorItemRead, ConnectorSyncError> => {
          if (result.kind === 'unavailable') {
            return Result.ok({ kind: 'unavailable' })
          }
          if (
            result.kind === 'skip' ||
            result.kind === 'document' ||
            result.kind === 'changed' ||
            result.kind === 'failed'
          ) {
            return Result.ok(result)
          }
          return Result.ok({ kind: 'failed' })
        },
        err: (cause) => {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (message.includes('quota exceeded')) {
            return Result.err(
              new ConnectorSyncError({
                message: 'Google Drive quota exceeded.',
                code: 'unavailable',
              }),
            )
          }
          return Result.ok({ kind: 'failed' })
        },
      })
    },
    retainsItem: async ({ owner, itemId, sources }) => {
      const retained = await Result.tryPromise({
        try: () =>
          runExecutorForEnv(
            env,
            { tenant: owner.workspaceId, subject: owner.userId },
            (executor) =>
              retainsGoogleDriveSyncItem(executor, {
                fileId: itemId,
                sourceIds: sources.map((source) => source.sourceId),
              }),
          ),
        catch: (cause) => {
          logger.error('connector_sync.drive_retain_failed', {
            ...errorFields(cause),
          })
          return new ConnectorSyncError({
            message: 'Google Drive retain check failed.',
            code: 'unavailable',
          })
        },
      })
      return retained.match({
        ok: (result): Result<ConnectorItemRetention, ConnectorSyncError> => {
          if (result.kind === 'retention') return Result.ok(result.retention)
          return Result.ok('unknown')
        },
        err: () => Result.ok('unknown'),
      })
    },
  }
}
