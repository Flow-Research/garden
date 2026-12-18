import type { AppEnv } from '@/lib/server/env'
import { googleDriveSyncAdapter, GOOGLE_DRIVE_CONNECTOR } from './drive-adapter'
import type { ConnectorSyncAdapter } from './types'

/** Loads the adapter for one C6 connector. Unknown connectors have none. */
export function connectorSyncAdapter(
  env: Pick<AppEnv, 'EXECUTOR_DB' | 'EXECUTOR_BLOBS' | 'EXECUTOR_SECRET_KEY'>,
  connector: string,
): ConnectorSyncAdapter | undefined {
  if (connector === GOOGLE_DRIVE_CONNECTOR) return googleDriveSyncAdapter(env)
  return undefined
}
