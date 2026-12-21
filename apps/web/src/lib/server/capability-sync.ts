import { Effect, Schema } from 'effect'
import { and, eq, inArray, notInArray } from 'drizzle-orm'
import { getConnectorById } from '@garden/connectors'
import { isMcpConnector, isNativeConnector } from '@garden/connectors/sdk'
import {
  canonicalJsonString,
  defaultTrustLevelForRisk,
  type RiskClass,
} from '@garden/connectors/capabilities'
import { getDb, schema } from './db'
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
  capabilities: Array<{
    id: string
    riskClass: string | null
  }>
  userId: string
  workspaceId: string
}) {
  if (args.capabilities.length === 0) return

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

  const capabilityIds = args.capabilities.map((capability) => capability.id)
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
    args.capabilities.flatMap((capability) => {
      const key = `${agentId}:${capability.id}`
      if (existingGrantKeys.has(key)) return []

      return [
        {
          id: crypto.randomUUID(),
          agentId,
          capabilityId: capability.id,
          trustLevel: defaultTrustLevelForRisk(capability.riskClass),
          grantedBy: args.userId,
          grantedAt: new Date(),
          expiresAt: null,
        } satisfies typeof schema.permissionGrant.$inferInsert,
      ]
    }),
  )

  if (missingGrants.length === 0) return

  yield* Effect.tryPromise({
    try: async () => {
      await db
        .insert(schema.permissionGrant)
        .values(missingGrants)
        .onConflictDoNothing()
    },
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

const deleteStaleCapabilityDependencies = Effect.fn(
  'CapabilitySync.deleteStaleDependencies',
)(function* (staleCapabilityIds: string[], workspaceId: string) {
  if (staleCapabilityIds.length === 0) return

  const db = yield* Effect.tryPromise({
    try: async () => getDb(appEnv),
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(cause, 'Failed to open the capability database'),
      }),
  })
  yield* Effect.tryPromise({
    try: async () => {
      // Scope every delete to this workspace so we never reach into
      // another workspace's grants, requests, or audit history.
      const workspaceAgents = await db
        .select({ id: schema.agent.id })
        .from(schema.agent)
        .where(eq(schema.agent.workspaceId, workspaceId))
      const workspaceAgentIds = workspaceAgents.map((a) => a.id)
      if (workspaceAgentIds.length === 0) return

      await db
        .delete(schema.permissionGrant)
        .where(
          and(
            inArray(schema.permissionGrant.capabilityId, staleCapabilityIds),
            inArray(schema.permissionGrant.agentId, workspaceAgentIds),
          ),
        )
      await db
        .delete(schema.permissionRequest)
        .where(
          and(
            inArray(
              schema.permissionRequest.capabilityId,
              staleCapabilityIds,
            ),
            inArray(schema.permissionRequest.agentId, workspaceAgentIds),
          ),
        )
      await db
        .delete(schema.toolCallAudit)
        .where(
          and(
            inArray(schema.toolCallAudit.capabilityId, staleCapabilityIds),
            inArray(schema.toolCallAudit.agentId, workspaceAgentIds),
          ),
        )
      await db
        .delete(schema.invocationLog)
        .where(
          and(
            inArray(schema.invocationLog.capabilityId, staleCapabilityIds),
            inArray(schema.invocationLog.agentId, workspaceAgentIds),
          ),
        )
    },
    catch: (cause) =>
      new CapabilitySyncError({
        code: 'database_failed',
        message: errorMessage(
          cause,
          'Failed to prune stale capability dependencies',
        ),
      }),
  })
})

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
      // Pass no riskOverride so toCapabilityValue reads the curated registry
      // classification.  If the connector has no entry for this tool the
      // function returns an error (unclassified_tool) — the caller should
      // record a default and gate at execution time.
      liveRows.push(
        yield* toCapabilityValue({
          connectorId,
          tool: { name: tool.name, description: tool.description },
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
    const db = yield* Effect.tryPromise({
      try: async () => getDb(appEnv),
      catch: (cause) =>
        new CapabilitySyncError({
          code: 'database_failed',
          message: errorMessage(
            cause,
            'Failed to open the capability database',
          ),
        }),
    })
    yield* Effect.forEach(
      capabilityRows,
      (capability) =>
        Effect.tryPromise({
          try: async () =>
            db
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
              }),
          catch: (cause) =>
            new CapabilitySyncError({
              code: 'database_failed',
              message: errorMessage(
                cause,
                `Failed to upsert capabilities for ${connectorId}`,
              ),
            }),
        }),
      { concurrency: 8, discard: true },
    )

    const toolNames = capabilityRows.map((capability) => capability.name)
    const existingCapabilities = yield* Effect.tryPromise({
      try: async () =>
        db
          .select({
            id: schema.capability.id,
            name: schema.capability.name,
            riskClass: schema.capability.riskClass,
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

    if (capabilityRows.length === 0 && existingCapabilities.length > 0) {
      yield* Effect.sync(() =>
        logger.warn('capability_sync.empty_prune_refused', { connectorId }),
      )
      return
    }

    const staleCapabilityIds = existingCapabilities
      .filter((capability) => !toolNames.includes(capability.name))
      .map((capability) => capability.id)
    yield* deleteStaleCapabilityDependencies(staleCapabilityIds, workspaceId)

    if (staleCapabilityIds.length > 0) {
      yield* Effect.tryPromise({
        try: async () =>
          db
            .delete(schema.capability)
            .where(inArray(schema.capability.id, staleCapabilityIds)),
        catch: (cause) =>
          new CapabilitySyncError({
            code: 'database_failed',
            message: errorMessage(
              cause,
              `Failed to prune stale capabilities for ${connectorId}`,
            ),
          }),
      })
    }

    yield* seedDefaultPermissionGrants({
      capabilities: existingCapabilities
        .filter((capability) => !staleCapabilityIds.includes(capability.id))
        .map((capability) => ({
          id: capability.id,
          riskClass: capability.riskClass,
        })),
      userId,
      workspaceId,
    })
  },
)
