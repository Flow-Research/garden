import { json } from '@/lib/server/control-plane'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { DriveSyncError } from './errors'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'drive-sync-api',
})

/** Maps a Drive sync service error to a client response without Drive text. */
export function driveSyncErrorResponse(error: DriveSyncError) {
  if (error.status >= 500) {
    logger.error('drive_sync.request_failed', {
      status: error.status,
      ...errorFields(error),
    })
  }
  return json({ error: error.message }, error.status)
}
