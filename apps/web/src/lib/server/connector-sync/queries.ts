import { and, eq, sql } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'
import type {
  ConnectorChoice,
  ConnectorSyncCounts,
  ConnectorSyncOwner,
} from './types'

export type ConnectorSyncRunSnapshot = {
  readonly runId: string | null
  readonly status: (typeof schema.connectorSyncRun.$inferSelect)['status']
  readonly lastError: string | null
  readonly lastSyncedAt: Date | null
  readonly lastCopied: number
  readonly lastSkipped: number
  readonly lastDeleted: number
  readonly lastFailed: number
  readonly updatedAt: Date
}

const emptyCounts: ConnectorSyncCounts = {
  copied: 0,
  skipped: 0,
  deleted: 0,
  failed: 0,
}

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

export async function readConnectorSyncRun(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
): Promise<ConnectorSyncRunSnapshot | undefined> {
  const [row] = await db
    .select({
      runId: schema.connectorSyncRun.runId,
      status: schema.connectorSyncRun.status,
      lastError: schema.connectorSyncRun.lastError,
      lastSyncedAt: schema.connectorSyncRun.lastSyncedAt,
      lastCopied: schema.connectorSyncRun.lastCopied,
      lastSkipped: schema.connectorSyncRun.lastSkipped,
      lastDeleted: schema.connectorSyncRun.lastDeleted,
      lastFailed: schema.connectorSyncRun.lastFailed,
      updatedAt: schema.connectorSyncRun.updatedAt,
    })
    .from(schema.connectorSyncRun)
    .where(ownerFilter(schema.connectorSyncRun, owner))
  return row
}

/** True when this user still belongs to the workspace. */
export async function connectorSyncOwnerIsMember(
  db: ConnectorSyncStore,
  owner: Pick<ConnectorSyncOwner, 'workspaceId' | 'userId'>,
): Promise<boolean> {
  const [row] = await db
    .select({ userId: schema.member.userId })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, owner.workspaceId),
        eq(schema.member.userId, owner.userId),
      ),
    )
  return row !== undefined
}

/**
 * Whether this start may own the member's sync row. A retry of the current
 * run may continue. An older start cannot take over a newer run or a
 * disconnect tombstone.
 */
export function connectorClaimDecision(input: {
  readonly currentRunId: string | null | undefined
  readonly currentUpdatedAt: Date | undefined
  readonly runId: string
  readonly startedAt: number
}): 'claimed' | 'superseded' {
  if (input.currentRunId === input.runId) return 'claimed'
  if (
    input.currentUpdatedAt !== undefined &&
    !input.runId.startsWith('disconnect:') &&
    input.startedAt < input.currentUpdatedAt.getTime()
  ) {
    return 'superseded'
  }
  return 'claimed'
}

/**
 * Claims the member's sync row. A retry of the current run may continue.
 * An older start cannot take over a newer run or a disconnect tombstone.
 */
export async function claimConnectorRun(
  db: ConnectorSyncStore,
  owner: ConnectorSyncOwner,
  runId: string,
  startedAt: number,
): Promise<'claimed' | 'superseded'> {
  const current = await readConnectorSyncRun(db, owner)
  if (current?.runId === runId) {
    await db
      .update(schema.connectorSyncRun)
      .set({
        status: 'syncing',
        lastError: null,
        updatedAt: new Date(),
      })
      .where(ownerFilter(schema.connectorSyncRun, owner))
    return 'claimed'
  }
  if (
    connectorClaimDecision({
      currentRunId: current?.runId,
      currentUpdatedAt: current?.updatedAt,
      runId,
      startedAt,
    }) === 'superseded'
  ) {
    return 'superseded'
  }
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
  counts: ConnectorSyncCounts = emptyCounts,
) {
  await db
    .update(schema.connectorSyncRun)
    .set({
      status,
      lastError,
      lastCopied: counts.copied,
      lastSkipped: counts.skipped,
      lastDeleted: counts.deleted,
      lastFailed: counts.failed,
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

export type ConnectorSyncScheduleOwner = ConnectorSyncOwner & {
  readonly runId: string | null
  readonly status: ConnectorSyncRunSnapshot['status'] | null
}

/** Owners who still have a choice, a saved copy, or both. */
export async function listConnectorSyncOwners(
  db: Db,
  connector: string,
): Promise<ConnectorSyncScheduleOwner[]> {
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
  const scheduled: ConnectorSyncScheduleOwner[] = []
  for (const owner of owners.values()) {
    const run = await readConnectorSyncRun(db, owner)
    scheduled.push({
      ...owner,
      runId: run?.runId ?? null,
      status: run?.status ?? null,
    })
  }
  return scheduled
}
