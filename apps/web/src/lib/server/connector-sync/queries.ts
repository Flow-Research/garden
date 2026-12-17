import { and, eq, sql } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'
import type { ConnectorChoice, ConnectorSyncOwner } from './types'

type ConnectorSyncStore = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

/** Ledger version written before Brain so cleanup can find an interrupted copy. */
export const CONNECTOR_SYNC_PENDING_VERSION = 'pending'

/** Same key fences sync mutations, disconnect cleanup, and Drive choice saves. */
export const connectorOwnerLockKey = (owner: ConnectorSyncOwner) =>
  JSON.stringify([
    'garden.connector-sync',
    owner.workspaceId,
    owner.userId,
    owner.connector,
  ])

/**
 * Holds one member/connector lock for the mutation that follows. Pending
 * ledger writes must commit in their own call so a later Brain write cannot
 * roll them back.
 */
export async function withConnectorOwnerLock<T>(
  db: Db,
  owner: ConnectorSyncOwner,
  run: (tx: ConnectorSyncStore) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${connectorOwnerLockKey(owner)}, 0))`,
    )
    return await run(tx)
  })
}

/** True when this run still owns the member's connector sync row. */
export async function connectorRunIsCurrent(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
  runId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ runId: schema.connectorSyncRun.runId })
    .from(schema.connectorSyncRun)
    .where(ownerFilter(schema.connectorSyncRun, owner))
  return row?.runId === runId
}

const ownerFilter = (
  table:
    | typeof schema.connectorSyncChoice
    | typeof schema.connectorSyncRun
    | typeof schema.connectorSyncItem,
  owner: ConnectorSyncOwner,
) =>
  and(
    eq(table.workspaceId, owner.workspaceId),
    eq(table.userId, owner.userId),
    eq(table.connector, owner.connector),
  )

export async function listConnectorChoices(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
): Promise<ConnectorChoice[]> {
  return await db
    .select({
      sourceId: schema.connectorSyncChoice.sourceId,
      name: schema.connectorSyncChoice.name,
    })
    .from(schema.connectorSyncChoice)
    .where(ownerFilter(schema.connectorSyncChoice, owner))
}

export async function listConnectorItems(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
) {
  return await db
    .select({
      itemId: schema.connectorSyncItem.itemId,
      version: schema.connectorSyncItem.version,
      brainKey: schema.connectorSyncItem.brainKey,
    })
    .from(schema.connectorSyncItem)
    .where(ownerFilter(schema.connectorSyncItem, owner))
}

export async function upsertConnectorItem(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
  item: { itemId: string; version: string; brainKey: string },
) {
  await db
    .insert(schema.connectorSyncItem)
    .values({
      ...owner,
      itemId: item.itemId,
      version: item.version,
      brainKey: item.brainKey,
    })
    .onConflictDoUpdate({
      target: [
        schema.connectorSyncItem.workspaceId,
        schema.connectorSyncItem.userId,
        schema.connectorSyncItem.connector,
        schema.connectorSyncItem.itemId,
      ],
      set: {
        version: item.version,
        brainKey: item.brainKey,
        updatedAt: new Date(),
      },
    })
}

export async function deleteConnectorItem(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
  itemId: string,
) {
  await db
    .delete(schema.connectorSyncItem)
    .where(
      and(
        ownerFilter(schema.connectorSyncItem, owner),
        eq(schema.connectorSyncItem.itemId, itemId),
      ),
    )
}

export async function claimConnectorRun(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
  runId: string,
): Promise<'claimed' | 'superseded'> {
  await db
    .insert(schema.connectorSyncRun)
    .values({
      ...owner,
      runId,
      status: 'syncing',
      lastError: null,
    })
    .onConflictDoUpdate({
      target: [
        schema.connectorSyncRun.workspaceId,
        schema.connectorSyncRun.userId,
        schema.connectorSyncRun.connector,
      ],
      set: {
        runId,
        status: 'syncing',
        lastError: null,
        updatedAt: new Date(),
      },
    })
  return 'claimed'
}

export async function finishConnectorRun(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
  runId: string,
  status: 'idle' | 'failed' | 'needs_reconnect',
  lastError: string | null,
) {
  await db
    .update(schema.connectorSyncRun)
    .set({
      status,
      lastError,
      lastSyncedAt: status === 'idle' ? new Date() : undefined,
      updatedAt: new Date(),
    })
    .where(
      and(
        ownerFilter(schema.connectorSyncRun, owner),
        eq(schema.connectorSyncRun.runId, runId),
      ),
    )
}

/** Clears the folder choice. Keeps the run tombstone and item ledger. */
export async function clearConnectorChoice(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
) {
  await db
    .delete(schema.connectorSyncChoice)
    .where(ownerFilter(schema.connectorSyncChoice, owner))
}

/** Clears remaining item ledger rows. Keeps the run tombstone and choice. */
export async function clearConnectorItems(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
) {
  await db
    .delete(schema.connectorSyncItem)
    .where(ownerFilter(schema.connectorSyncItem, owner))
}

/**
 * Clears choice and item ledger. Keeps the run row so a disconnect
 * tombstone (`disconnect:…`) still fences a stale folder save.
 */
export async function clearConnectorSync(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
) {
  await clearConnectorItems(db, owner)
  await clearConnectorChoice(db, owner)
}

export async function listConnectorSyncOwners(
  db: Db,
  connector: string,
): Promise<ConnectorSyncOwner[]> {
  const ownerColumns = {
    workspaceId: schema.connectorSyncChoice.workspaceId,
    userId: schema.connectorSyncChoice.userId,
    connector: schema.connectorSyncChoice.connector,
  }
  const [choices, items] = await Promise.all([
    db
      .selectDistinct(ownerColumns)
      .from(schema.connectorSyncChoice)
      .where(eq(schema.connectorSyncChoice.connector, connector)),
    db
      .selectDistinct({
        workspaceId: schema.connectorSyncItem.workspaceId,
        userId: schema.connectorSyncItem.userId,
        connector: schema.connectorSyncItem.connector,
      })
      .from(schema.connectorSyncItem)
      .where(eq(schema.connectorSyncItem.connector, connector)),
  ])
  const owners = new Map<string, ConnectorSyncOwner>()
  for (const row of [...choices, ...items]) {
    owners.set(`${row.workspaceId}:${row.userId}:${row.connector}`, row)
  }
  return [...owners.values()]
}
