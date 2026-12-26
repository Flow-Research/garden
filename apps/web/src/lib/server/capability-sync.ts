import { Effect, Schema } from 'effect'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { getConnectorById } from '@garden/connectors'
import { getConnectorByExecutorSlug } from '@garden/connectors/registry'
import { isMcpConnector, isNativeConnector } from '@garden/connectors/sdk'
import {
  RISK_CLASSES,
  canonicalJsonString,
  defaultTrustLevelForRisk,
  type PermissionTrustLevel,
  type RiskClass,
} from '@garden/connectors/capabilities'
import { getDb, schema, type Db } from './db'
import { appEnv } from './env'
import { loadExecutorCatalog } from './executor-runtime'
import { createGardenLogger } from '@garden/observability/logger'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'capability-sync',
})

export class CapabilitySyncError extends Schema.Error<CapabilitySyncError>(
  'CapabilitySyncError',
)({
  code: Schema.Literals([
    'connector_not_found',
    'sync_agent_not_found',
    'tool_list_failed',
    'unclassified_tool',
    'database_failed',
    'schema_hash_failed',
  ]),
  message: Schema.String,
}) {}

const errorMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : fallback

const sha256Hex = Effect.fn('CapabilitySync.sha256')(function* (value: string) {
  const digest = yield* Effect.tryPromise({
    try: async () =>
      crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'schema_hash_failed',
        message: errorMessage(cause, 'Failed to hash the capability schema'),
      }),
  })

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
})

const seedDefaultPermissionGrants = Effect.fn(
  'CapabilitySync.seedDefaultPermissionGrants',
)(function* (args: {
  capabilityIds: string[]
  userId: string
  workspaceId: string
}) {
  const { capabilityIds } = args
  if (capabilityIds.length === 0) return

  const db = yield* Effect.tryPromise({
    try: async () => getDb(appEnv),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(cause, 'Failed to open the capability database'),
      }),
  })
  const agents = yield* Effect.tryPromise({
    try: async () =>
      db
        .select({ id: schema.agent.id })
        .from(schema.agent)
        .where(eq(schema.agent.workspaceId, args.workspaceId)),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(
          cause,
          'Failed to load workspace agents for permission defaults',
        ),
      }),
  })

  const agentIds = agents.map((agent) => agent.id)
  if (agentIds.length === 0) return

  const existingGrants = yield* Effect.tryPromise({
    try: async () =>
      db
        .select({
          agentId: schema.permissionGrant.agentId,
          capabilityId: schema.permissionGrant.capabilityId,
        })
        .from(schema.permissionGrant)
        .where(
          and(
            inArray(schema.permissionGrant.agentId, agentIds),
            inArray(schema.permissionGrant.capabilityId, capabilityIds),
          ),
        ),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(
          cause,
          'Failed to load existing permission grants',
        ),
      }),
  })

  const existingGrantKeys = new Set(
    existingGrants.map((grant) => `${grant.agentId}:${grant.capabilityId}`),
  )
  const missingGrants = agentIds.flatMap((agentId) =>
    capabilityIds.flatMap((capabilityId) =>
      existingGrantKeys.has(`${agentId}:${capabilityId}`)
        ? []
        : [{ agentId, capabilityId }],
    ),
  )

  if (missingGrants.length === 0) return

  yield* Effect.tryPromise({
    try: async () =>
      db.transaction(async (tx) => {
        // Read the risk under FOR SHARE, as bindings.ts does. Another sync that
        // raises it either waits and resets these grants, or commits first and
        // this read sees the new risk.
        const capabilities = await tx
          .select({
            id: schema.capability.id,
            riskClass: schema.capability.riskClass,
          })
          .from(schema.capability)
          .where(inArray(schema.capability.id, capabilityIds))
          .orderBy(schema.capability.id)
          .for('share')
        const riskById = new Map(
          capabilities.map((capability) => [
            capability.id,
            capability.riskClass,
          ]),
        )
        await tx
          .insert(schema.permissionGrant)
          .values(
            missingGrants.map((grant) => ({
              id: crypto.randomUUID(),
              ...grant,
              trustLevel: defaultTrustLevelForRisk(
                riskById.get(grant.capabilityId),
              ),
              grantedBy: args.userId,
              grantedAt: new Date(),
              expiresAt: null,
            })),
          )
          .onConflictDoNothing()
      }),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(
          cause,
          'Failed to seed default permission grants',
        ),
      }),
  })
})

const TRUST_STRICTNESS: Record<PermissionTrustLevel, number> = {
  auto: 0,
  allow: 1,
  ask: 2,
}

const trustStrictness = (trustLevel: string) =>
  TRUST_STRICTNESS[trustLevel as PermissionTrustLevel] ?? TRUST_STRICTNESS.ask

const riskRank = (riskClass: string | null) => {
  const index = RISK_CLASSES.indexOf((riskClass ?? 'destructive') as RiskClass)
  return index === -1 ? RISK_CLASSES.length - 1 : index
}

const openCapabilityDb = Effect.fn('CapabilitySync.openDb')(function* () {
  return yield* Effect.tryPromise({
    try: async () => getDb(appEnv),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(cause, 'Failed to open the capability database'),
      }),
  })
})

const loadWorkspaceAgentIds = Effect.fn('CapabilitySync.workspaceAgents')(
  function* (db: Db, workspaceId: string, ownerUserId?: string) {
    const agents = yield* Effect.tryPromise({
      try: async () =>
        db
          .select({ id: schema.agent.id })
          .from(schema.agent)
          .where(
            and(
              eq(schema.agent.workspaceId, workspaceId),
              ownerUserId
                ? eq(schema.agent.ownerUserId, ownerUserId)
                : undefined,
            ),
          ),
      catch: (cause) =>
        new CapabilitySyncError({
          code: 'database_failed',
          message: errorMessage(
            cause,
            'Failed to load workspace agents for capability cleanup',
          ),
        }),
    })
    return agents.map((agent) => agent.id)
  },
)

/**
 * Tool disappearance or integration removal revokes workspace-local grants
 * and expires unresolved requests, while capability rows, resolved requests,
 * and audit history stay intact for provenance (#600). An `ask` grant is a
 * restriction, not access, so it stays: without it the tool would return under
 * its risk default, which can be looser.
 */
const revokeStaleCapabilityAccess = Effect.fn(
  'CapabilitySync.revokeStaleAccess',
)(function* (
  staleCapabilityIds: string[],
  workspaceId: string,
  ownerUserId?: string,
) {
  if (staleCapabilityIds.length === 0) return

  const db = yield* openCapabilityDb()
  const workspaceAgentIds = yield* loadWorkspaceAgentIds(
    db,
    workspaceId,
    ownerUserId,
  )
  if (workspaceAgentIds.length === 0) return

  yield* Effect.tryPromise({
    try: async () => {
      await db
        .delete(schema.permissionGrant)
        .where(
          and(
            inArray(schema.permissionGrant.capabilityId, staleCapabilityIds),
            inArray(schema.permissionGrant.agentId, workspaceAgentIds),
            ne(schema.permissionGrant.trustLevel, 'ask'),
          ),
        )
      await db
        .update(schema.permissionRequest)
        .set({ expiresAt: new Date() })
        .where(
          and(
            inArray(schema.permissionRequest.capabilityId, staleCapabilityIds),
            inArray(schema.permissionRequest.agentId, workspaceAgentIds),
            eq(schema.permissionRequest.status, 'pending'),
          ),
        )
    },
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(
          cause,
          'Failed to revoke stale capability access',
        ),
      }),
  })
})

/**
 * Disconnecting or deleting a connection takes that connector's tools away, so
 * every workspace grant that lets its capabilities run is revoked and pending
 * requests expire. Capability rows stay: resolved requests and tool-call audit
 * rows keep pointing at them (#600).
 */
export const revokeConnectorCapabilityAccess = Effect.fn(
  'CapabilitySync.revokeConnectorAccess',
)(function* (args: {
  connectorId: string
  workspaceId: string
  ownerUserId?: string
}) {
  const db = yield* openCapabilityDb()
  // Callers may pass either a Garden connector id (`gmail`) or the Executor
  // integration slug (`google_gmail`) the client uses. Capability rows are
  // keyed by the Garden id, so resolve the slug at this choke point; an
  // unregistered slug falls back to itself.
  const connectorId =
    getConnectorByExecutorSlug(args.connectorId)?.id ?? args.connectorId
  const capabilities = yield* Effect.tryPromise({
    try: async () =>
      db
        .select({ id: schema.capability.id })
        .from(schema.capability)
        .where(eq(schema.capability.connectorType, connectorId)),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(
          cause,
          `Failed to load capabilities for ${connectorId}`,
        ),
      }),
  })
  yield* revokeStaleCapabilityAccess(
    capabilities.map((capability) => capability.id),
    args.workspaceId,
    args.ownerUserId,
  )
})

type CapabilityTransaction = Parameters<Parameters<Db['transaction']>[0]>[0]
type CapabilityDb = Db | CapabilityTransaction

/**
 * A risk increase invalidates looser grants and reusable approvals, so a tool
 * that became destructive cannot keep running under its old read/write trust
 * (#600). Pending requests expire too: they name the approver that the old risk
 * called for, and Team policy can require a different one for the new risk.
 * Capabilities are global, so every agent's grant is checked: another workspace
 * may have seeded its grant before this sync raised the risk.
 *
 * Runs on the caller's transaction after the connector's capability rows are
 * locked. Agents that trusted the tool only through a looser connection grant
 * have no tool-level row to reset, so the stricter default is recorded as a
 * tool grant for them.
 */
const resetGrantsForRiskIncrease = async (args: {
  db: CapabilityDb
  capabilityRisks: Array<{
    id: string
    connectorType: string
    riskClass: string
  }>
}): Promise<void> => {
  if (args.capabilityRisks.length === 0) return

  const { db } = args
  const capabilityIds = args.capabilityRisks.map((entry) => entry.id)
  const riskByCapability = new Map(
    args.capabilityRisks.map((entry) => [entry.id, entry.riskClass]),
  )
  const grants = await db
    .select({
      agentId: schema.permissionGrant.agentId,
      capabilityId: schema.permissionGrant.capabilityId,
      trustLevel: schema.permissionGrant.trustLevel,
    })
    .from(schema.permissionGrant)
    .where(inArray(schema.permissionGrant.capabilityId, capabilityIds))

  const updates = grants.flatMap((grant) => {
    const riskClass = riskByCapability.get(grant.capabilityId)
    if (!riskClass) return []
    const nextTrust = defaultTrustLevelForRisk(riskClass)
    if (trustStrictness(grant.trustLevel) >= trustStrictness(nextTrust)) {
      return []
    }
    return [
      {
        agentId: grant.agentId,
        capabilityId: grant.capabilityId,
        trustLevel: nextTrust,
      },
    ]
  })

  const toolGrantKeys = new Set(
    grants.map((grant) => `${grant.agentId}:${grant.capabilityId}`),
  )
  const connectorTypes = [
    ...new Set(args.capabilityRisks.map((entry) => entry.connectorType)),
  ]
  const connectionGrants = await db
    .select({
      agentId: schema.connectionGrant.agentId,
      connectorId: schema.connectionGrant.connectorId,
      trustLevel: schema.connectionGrant.trustLevel,
      grantedBy: schema.connectionGrant.grantedBy,
    })
    .from(schema.connectionGrant)
    .where(inArray(schema.connectionGrant.connectorId, connectorTypes))
  const insertedGrants = connectionGrants.flatMap((grant) =>
    args.capabilityRisks.flatMap((capability) => {
      if (capability.connectorType !== grant.connectorId) return []
      const nextTrust = defaultTrustLevelForRisk(capability.riskClass)
      if (trustStrictness(grant.trustLevel) >= trustStrictness(nextTrust)) {
        return []
      }
      if (toolGrantKeys.has(`${grant.agentId}:${capability.id}`)) return []
      return [
        {
          id: crypto.randomUUID(),
          agentId: grant.agentId,
          capabilityId: capability.id,
          trustLevel: nextTrust,
          grantedBy: grant.grantedBy,
          grantedAt: new Date(),
          expiresAt: null,
        },
      ]
    }),
  )

  for (const update of updates) {
    await db
      .update(schema.permissionGrant)
      .set({ trustLevel: update.trustLevel })
      .where(
        and(
          eq(schema.permissionGrant.agentId, update.agentId),
          eq(schema.permissionGrant.capabilityId, update.capabilityId),
        ),
      )
  }
  if (insertedGrants.length > 0) {
    await db
      .insert(schema.permissionGrant)
      .values(insertedGrants)
      .onConflictDoNothing()
  }
  await db
    .update(schema.permissionRequest)
    .set({ expiresAt: new Date() })
    .where(
      and(
        inArray(schema.permissionRequest.capabilityId, capabilityIds),
        inArray(schema.permissionRequest.status, ['approved', 'pending']),
      ),
    )
}

function dedupeCapabilityRows(
  rows: Array<typeof schema.capability.$inferInsert>,
) {
  return Array.from(
    rows
      .reduce(
        (capabilitiesByName, row) => capabilitiesByName.set(row.name, row),
        new Map<string, typeof schema.capability.$inferInsert>(),
      )
      .values(),
  ).sort((firstCapability, secondCapability) =>
    firstCapability.name.localeCompare(secondCapability.name),
  )
}

type CapabilityToolLike = {
  name: string
  description?: string | null
  inputSchema?: unknown
  outputSchema?: unknown
}

function stricterRisk(
  registryRisk: RiskClass,
  upstreamRisk: RiskClass,
): RiskClass {
  return riskRank(registryRisk) >= riskRank(upstreamRisk)
    ? registryRisk
    : upstreamRisk
}

const toCapabilityValue = Effect.fn('CapabilitySync.toCapabilityValue')(
  function* (args: {
    connectorId: string
    tool: CapabilityToolLike
    riskOverride?: RiskClass
  }) {
    const connector = getConnectorById(args.connectorId)
    const classification = connector?.tools[args.tool.name]

    if (!connector || (!classification && !args.riskOverride)) {
      // Unclassified tools default to destructive so every Executor tool
      // gets a risk class and cannot run silently.
      logger.warn('capability_sync.unclassified_tool', {
        connectorId: args.connectorId,
        toolName: args.tool.name,
      })
      const inputSchema = args.tool.inputSchema ?? null
      return {
        id: crypto.randomUUID(),
        connectorType: args.connectorId,
        name: args.tool.name,
        description: args.tool.description ?? null,
        inputSchema,
        outputSchema: args.tool.outputSchema ?? null,
        schemaHash: yield* sha256Hex(canonicalJsonString(inputSchema)),
        requiredScopes: [],
        riskClass: 'destructive',
      } satisfies typeof schema.capability.$inferInsert
    }

    const inputSchema = args.tool.inputSchema ?? null
    return {
      id: crypto.randomUUID(),
      connectorType: args.connectorId,
      name: args.tool.name,
      description:
        classification?.descriptionOverride ?? args.tool.description ?? null,
      inputSchema,
      outputSchema: args.tool.outputSchema ?? null,
      schemaHash: yield* sha256Hex(canonicalJsonString(inputSchema)),
      requiredScopes:
        classification?.requiredScopes ??
        (isMcpConnector(connector) && connector.oauth
          ? connector.oauth.scopes
          : []),
      riskClass: args.riskOverride ?? classification?.riskClass ?? 'ask',
    } satisfies typeof schema.capability.$inferInsert
  },
)

export const syncCapabilities = Effect.fn('CapabilitySync.sync')(function* (
  connectorId: string,
  userId: string,
  workspaceId: string,
) {
  const connector = getConnectorById(connectorId)
  if (!connector || connector.id !== connectorId) {
    return yield* new CapabilitySyncError({
      code: 'connector_not_found',
      message: `Unknown connector: ${connectorId}`,
    })
  }

  if (!isNativeConnector(connector)) {
    if (!connector.executorSlug) return
    const catalog = yield* loadExecutorCatalog({
      tenant: workspaceId,
      subject: userId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CapabilitySyncError({
            code: 'database_failed',
            message: errorMessage(
              cause,
              `Failed to load Executor tools for ${connectorId}`,
            ),
          }),
      ),
    )
    const liveRows: Array<typeof schema.capability.$inferInsert> = []
    for (const tool of catalog.tools) {
      if (tool.integration !== connector.executorSlug) {
        continue
      }
      const listed = connector.tools[tool.name]
      const upstream: RiskClass = tool.requiresApproval ? 'write' : 'read'
      liveRows.push(
        yield* toCapabilityValue({
          connectorId,
          tool: { name: tool.name, description: tool.description },
          // An unlisted tool gets no override: Executor's flag is not a
          // classification, so toCapabilityValue stores it as destructive.
          riskOverride: listed
            ? stricterRisk(listed.riskClass, upstream)
            : undefined,
        }),
      )
    }
    return yield* persistCapabilityRows({
      connectorId,
      capabilityRows: dedupeCapabilityRows(liveRows),
      userId,
      workspaceId,
    })
  }

  const discoveredCapabilityRows: Array<typeof schema.capability.$inferInsert> =
    []
  const nativeToolsByName = new Map(
    connector.native.tools.map((tool) => [tool.name, tool]),
  )
  for (const [toolName, classification] of Object.entries(connector.tools)) {
    const nativeTool = nativeToolsByName.get(toolName)
    discoveredCapabilityRows.push(
      yield* toCapabilityValue({
        connectorId,
        tool: nativeTool ?? {
          name: toolName,
          description:
            classification.descriptionOverride ??
            `${connector.label} hosted MCP tool.`,
        },
      }),
    )
  }
  return yield* persistCapabilityRows({
    connectorId,
    capabilityRows: dedupeCapabilityRows(discoveredCapabilityRows),
    userId,
    workspaceId,
  })
})

const persistCapabilityRows = Effect.fn('CapabilitySync.persist')(
  function* (args: {
    connectorId: string
    capabilityRows: Array<typeof schema.capability.$inferInsert>
    userId: string
    workspaceId: string
  }) {
    const { connectorId, capabilityRows, userId, workspaceId } = args
    const db = yield* openCapabilityDb()
    const loadCapabilities = () =>
      Effect.tryPromise({
        try: async () =>
          db
            .select({
              id: schema.capability.id,
              name: schema.capability.name,
            })
            .from(schema.capability)
            .where(eq(schema.capability.connectorType, connectorId)),
        catch: (cause) =>
          new CapabilitySyncError({
            code: 'database_failed',
            message: errorMessage(
              cause,
              `Failed to load existing capabilities for ${connectorId}`,
            ),
          }),
      })
    // Reset and upsert run in one transaction under row locks. Bind holds
    // FOR SHARE on capability rows (bindings.ts), so a concurrently created
    // agent either is visible to the reset (its loose grant is tightened) or
    // waits and binds to the new risk. Without the lock a bind could read the
    // old risk and then the sync could miss the agent's grant row.
    const previousCapabilities = yield* Effect.tryPromise({
      try: async () =>
        db.transaction(async (tx) => {
          // Two first-time syncs for one connector have no existing rows to
          // lock; the advisory lock serializes them so they cannot
          // deadlock on the unique index inserting the same new rows.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`garden.capability-sync:${connectorId}`}, 0))`,
          )
          const lockedCapabilities = await tx
            .select({
              id: schema.capability.id,
              connectorType: schema.capability.connectorType,
              name: schema.capability.name,
              riskClass: schema.capability.riskClass,
            })
            .from(schema.capability)
            .where(eq(schema.capability.connectorType, connectorId))
            .orderBy(schema.capability.id)
            // Still blocks FOR SHARE. Plain FOR UPDATE would also block the
            // foreign-key check of an approval's audit row, and deadlock with
            // the approval over the request that the reset below expires.
            .for('no key update')
          const newRiskByName = new Map(
            capabilityRows.map((capability) => [
              capability.name,
              capability.riskClass,
            ]),
          )
          const riskIncreaseCapabilities = lockedCapabilities.flatMap(
            (capability) => {
              const nextRisk = newRiskByName.get(capability.name)
              if (
                nextRisk === undefined ||
                riskRank(nextRisk) <= riskRank(capability.riskClass)
              ) {
                return []
              }
              return [
                {
                  id: capability.id,
                  connectorType: capability.connectorType,
                  riskClass: nextRisk,
                },
              ]
            },
          )
          // Reset before the capability rows take the new risk. If this
          // fails, the transaction rolls back and the stored risk is
          // unchanged, so the next sync sees the increase again and retries.
          await resetGrantsForRiskIncrease({
            db: tx,
            capabilityRisks: riskIncreaseCapabilities,
          })
          // Sequential on the transaction: one connection cannot overlap
          // statements, and the sorted order keeps lock acquisition stable.
          for (const capability of capabilityRows) {
            await tx
              .insert(schema.capability)
              .values(capability)
              .onConflictDoUpdate({
                target: [
                  schema.capability.connectorType,
                  schema.capability.name,
                ],
                set: {
                  description: capability.description,
                  inputSchema: capability.inputSchema,
                  outputSchema: capability.outputSchema,
                  schemaHash: capability.schemaHash,
                  requiredScopes: capability.requiredScopes,
                  riskClass: capability.riskClass,
                },
              })
          }
          return lockedCapabilities
        }),
      catch: (cause) =>
        new CapabilitySyncError({
          code: 'database_failed',
          message: errorMessage(
            cause,
            `Failed to persist capabilities for ${connectorId}`,
          ),
        }),
    })

    const toolNames = capabilityRows.map((capability) => capability.name)
    const liveCapabilities = yield* loadCapabilities()

    if (capabilityRows.length === 0 && previousCapabilities.length > 0) {
      yield* Effect.sync(() =>
        logger.warn('capability_sync.empty_prune_refused', { connectorId }),
      )
      return
    }

    // Keep capability rows when a tool disappears: they carry audit history
    // and stay the key for resolved permission requests (#600).
    const staleCapabilityIds = previousCapabilities
      .filter((capability) => !toolNames.includes(capability.name))
      .map((capability) => capability.id)
    yield* revokeStaleCapabilityAccess(staleCapabilityIds, workspaceId)

    yield* seedDefaultPermissionGrants({
      capabilityIds: liveCapabilities
        .map((capability) => capability.id)
        .filter((id) => !staleCapabilityIds.includes(id)),
      userId,
      workspaceId,
    })
  },
)
