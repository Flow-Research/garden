import { sql } from 'drizzle-orm'
import type { Db } from '../db'

export type WorkspaceEventTransaction = Parameters<
  Parameters<Db['transaction']>[0]
>[0]

/**
 * Serializes consumer registration with event fan-out. Emitters hold this
 * transaction lock before reading the consumer set; registration holds it
 * before recording a new member at the head of the log.
 */
export async function lockWorkspaceEventConsumers(
  tx: WorkspaceEventTransaction,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['garden.workspace-events.consumers'])}, 0))`,
  )
}
