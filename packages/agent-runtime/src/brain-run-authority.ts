import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { and, eq } from 'drizzle-orm'
import {
  AgentPermissionsSchema,
  derivePermissions,
  evaluateToolPermission,
  type AgentPermissions,
} from '@garden/core/agents/permissions'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { createGardenLogger } from '@garden/observability/logger'
import { createRuntimeDbClient, type Db } from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import type { BrainToolContext } from './agent-tools/brain'

const brainAuthorityLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'brain-run-authority',
})

export type BrainRunOrigin = {
  runKind: 'issue' | 'automation'
  runId: string
  workspaceId: string
  agentId: string
  ownerUserId: string | null
  runtimeName: string
  objectId: string
}

export class BrainRunAuthorityError extends TaggedError(
  'BrainRunAuthorityError',
)<{
  message: string
  /** Set when retained history cannot be verified, so a fresh context could run. */
  code?: 'history_unverified'
  cause?: unknown
}>() {}

/**
 * Fixed refusals for retained history that current Brain permissions cannot
 * verify. They carry no transcript or Brain content, so run failure records may
 * show them verbatim instead of the masked `brain_output_authority_denied`.
 */
export const HISTORY_UNVERIFIED_MESSAGES = {
  audience:
    'Issue transcript has an unverified Brain audience. Retained history cannot be resumed.',
  foreignProvenance:
    'Retained Brain provenance is invalid or belongs to another principal. A fresh context session with reviewed content is required.',
  noProvenance:
    'Retained Brain history has no verified provenance. A fresh context session with reviewed content is required.',
  grantUnavailable:
    'Retained history may contain Brain context whose grant is unavailable. A fresh context session with reviewed content is required.',
} as const

const historyUnverifiedMessages: ReadonlySet<string> = new Set(
  Object.values(HISTORY_UNVERIFIED_MESSAGES),
)

export function isHistoryUnverifiedMessage(reason: string) {
  return historyUnverifiedMessages.has(reason)
}

/**
 * Whether an authority check failed because its database query failed, as
 * opposed to a refusal. `queryBrainAuthority` sets `cause` only for a failed
 * query, so callers can retry the one and respect the other.
 */
export function isTransientBrainAuthorityFailure(error: unknown): boolean {
  if (BrainRunAuthorityError.is(error)) return error.cause !== undefined
  return (
    typeof error === 'object' &&
    error !== null &&
    'cause' in error &&
    BrainRunAuthorityError.is(error.cause) &&
    error.cause.cause !== undefined
  )
}

/** Each fresh authorization query owns and closes its invocation-local socket. */
async function queryBrainAuthority<T>(
  databaseUrl: string,
  message: string,
  query: (db: Db) => Promise<T>,
) {
  return Result.tryPromise({
    try: async () => {
      const client = await createRuntimeDbClient({
        connectionString: databaseUrl,
      })
      return await query(client.db).finally(() => client.close())
    },
    catch: (cause) => new BrainRunAuthorityError({ message, cause }),
  })
}

/** Uses the existing issue/automation empty-list semantics, never chat defaults. */
export function isBrainRunToolAllowed(
  permissions: AgentPermissions,
  toolName: string,
): boolean {
  return evaluateToolPermission(permissions, {
    toolName,
    runtimeToolName: toolName,
    connectorId: null,
  }).allowed
}

/** Resolves the trusted SDK parent name; UUID ids take precedence over aliases. */
export async function resolveBrainRuntimeAgentId(
  databaseUrl: string,
  runtimeName: string,
) {
  return (
    await queryBrainAuthority(
      databaseUrl,
      'Cannot resolve Brain runtime principal.',
      async (db) => {
        if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(runtimeName)) {
          const [direct] = await db
            .select({ id: schema.agent.id })
            .from(schema.agent)
            .where(eq(schema.agent.id, runtimeName))
            .limit(1)
          if (direct) return [direct]
        }
        return await db
          .select({ id: schema.agent.id })
          .from(schema.agent)
          .where(eq(schema.agent.hostName, runtimeName))
          .limit(2)
      },
    )
  ).andThen((rows) =>
    rows.length === 1
      ? Result.ok(rows[0]!.id)
      : Result.err(
          new BrainRunAuthorityError({
            message: 'Brain runtime principal is missing or ambiguous.',
          }),
        ),
  )
}

/**
 * Resolves exact originating ledger identity and fresh grants before a Brain
 * operation. Missing or malformed persisted policy must fail closed before
 * derivePermissions can apply permissive defaults.
 */
export async function loadBrainRunAuthority(
  databaseUrl: string,
  origin: BrainRunOrigin,
): Promise<
  ResultValue<
    { permissions: AgentPermissions; context: BrainToolContext },
    BrainRunAuthorityError
  >
> {
  if (!origin.runtimeName || !origin.objectId)
    return Result.err(
      new BrainRunAuthorityError({
        message: 'Brain runtime principal is unavailable.',
      }),
    )
  const principalResult = await resolveBrainRuntimeAgentId(
    databaseUrl,
    origin.runtimeName,
  )
  if (principalResult.isErr()) return Result.err(principalResult.error)
  if (principalResult.value !== origin.agentId)
    return Result.err(
      new BrainRunAuthorityError({
        message: 'Brain run does not belong to this runtime principal.',
      }),
    )
  const principal = eq(schema.agent.id, principalResult.value)
  const loaded = await queryBrainAuthority(
    databaseUrl,
    'Brain run authority could not be loaded.',
    async (db) => {
      const columns = {
        permissions: schema.agent.permissions,
        ownerUserId: schema.agent.ownerUserId,
      }
      if (origin.runKind === 'issue') {
        const [row] = await db
          .select({
            ...columns,
            permissionsOverride: schema.issue.permissionsOverride,
          })
          .from(schema.issueRun)
          .innerJoin(schema.agent, eq(schema.agent.id, schema.issueRun.agentId))
          .innerJoin(schema.issue, eq(schema.issue.id, schema.issueRun.issueId))
          .where(
            and(
              principal,
              eq(schema.issue.id, origin.objectId),
              eq(schema.issueRun.id, origin.runId),
              eq(schema.issueRun.agentId, origin.agentId),
              eq(schema.issueRun.workspaceId, origin.workspaceId),
              eq(schema.agent.workspaceId, origin.workspaceId),
              eq(schema.issue.workspaceId, origin.workspaceId),
            ),
          )
          .limit(1)
        return row
      }
      const [row] = await db
        .select(columns)
        .from(schema.automationRun)
        .innerJoin(
          schema.agent,
          eq(schema.agent.id, schema.automationRun.agentId),
        )
        .innerJoin(
          schema.automation,
          eq(schema.automation.id, schema.automationRun.automationId),
        )
        .where(
          and(
            principal,
            eq(schema.automationRun.id, origin.objectId),
            eq(schema.automationRun.id, origin.runId),
            eq(schema.automationRun.agentId, origin.agentId),
            eq(schema.automationRun.workspaceId, origin.workspaceId),
            eq(schema.agent.workspaceId, origin.workspaceId),
            eq(schema.automation.workspaceId, origin.workspaceId),
          ),
        )
        .limit(1)
      return row ? { ...row, permissionsOverride: null } : undefined
    },
  )
  return loaded.andThen((row) => {
    if (
      !row ||
      row.ownerUserId !== origin.ownerUserId ||
      row.permissions == null ||
      !AgentPermissionsSchema.safeParse(row.permissions).success ||
      (row.permissionsOverride != null &&
        !AgentPermissionsSchema.safeParse(row.permissionsOverride).success)
    ) {
      return Result.err(
        new BrainRunAuthorityError({
          message: 'Brain run authority is unavailable.',
        }),
      )
    }
    return Result.ok({
      permissions: derivePermissions({
        agent: row,
        issue: origin.runKind === 'issue' ? row : null,
      }),
      context: {
        workspaceId: origin.workspaceId,
        agentId: origin.agentId,
        runId: origin.runId,
        userId: row.ownerUserId,
        ...(origin.runKind === 'issue' ? { readAudience: 'org' as const } : {}),
      } satisfies BrainToolContext,
    })
  })
}

/** Fresh denial stops the operation before retrieval, including internal dedupe. */
export async function authorizeBrainRunTool(
  databaseUrl: string,
  origin: BrainRunOrigin,
  toolName: string,
) {
  const allowed = (await loadBrainRunAuthority(databaseUrl, origin)).andThen(
    (authority) =>
      isBrainRunToolAllowed(authority.permissions, toolName)
        ? Result.ok(authority.context)
        : Result.err(
            new BrainRunAuthorityError({
              message: `Brain operation ${toolName} is not permitted.`,
            }),
          ),
  )
  return allowed.andThenAsync((context) =>
    withViewerTeams(databaseUrl, context),
  )
}

/**
 * Adds the run owner's Teams to a Brain tool context. Kept out of
 * `loadBrainRunAuthority` so a failed Team lookup withholds only Brain
 * access, never run entry or cancellation. Org-audience runs need no Teams.
 */
async function withViewerTeams(databaseUrl: string, context: BrainToolContext) {
  const userId = context.userId
  if (context.readAudience === 'org' || userId === undefined) {
    return Result.ok(context)
  }
  const teamIds = await queryBrainAuthority(
    databaseUrl,
    'Brain viewer Teams could not be loaded.',
    (db) =>
      loadBrainViewerTeamIds(db, { workspaceId: context.workspaceId, userId }),
  )
  return teamIds
    .tapError((error) => {
      brainAuthorityLogger.error('brain_authority.viewer_teams_failed', {
        workspaceId: context.workspaceId,
        userId,
        runId: context.runId,
        errorMessage: error.message,
      })
    })
    .map((ids): BrainToolContext => ({ ...context, teamIds: ids }))
}

const brainExposureTools = [
  'brain_search',
  'brain_read_file',
  'brain_neighborhood',
  'add_to_brain',
  'brain_observe_mention',
  'brain_link',
] as const

/**
 * Records required grants before Brain information may enter durable history.
 * Each resumed submission revalidates every recorded grant; unknown old history
 * requires a restart because current grants cannot prove its audience. Brain-free history remains
 * usable without them. This never edits retained messages or uses hydration.
 */
export async function ensureBrainRunHistory(input: {
  identity: string
  permissions: AgentPermissions
  exposeTool?: string
  marker: unknown
  readDurableHistory: () => Promise<readonly unknown[]>
  persist: (marker: { identity: string; tools: string[] }) => void
}) {
  const marker = input.marker
  const valid =
    marker !== null &&
    typeof marker === 'object' &&
    'identity' in marker &&
    marker.identity === input.identity &&
    'tools' in marker &&
    Array.isArray(marker.tools) &&
    marker.tools.every(
      (tool) =>
        typeof tool === 'string' &&
        brainExposureTools.includes(
          tool as (typeof brainExposureTools)[number],
        ),
    )
  if (marker !== undefined && !valid)
    return Result.err(
      new BrainRunAuthorityError({
        code: 'history_unverified',
        message: HISTORY_UNVERIFIED_MESSAGES.foreignProvenance,
      }),
    )
  let tools: string[]
  if (valid) {
    tools = [...(marker.tools as string[])]
  } else {
    const history = await Result.tryPromise({
      try: input.readDurableHistory,
      catch: (cause) =>
        new BrainRunAuthorityError({
          message: 'Cannot verify retained Brain access.',
          cause,
        }),
    })
    if (history.isErr()) return Result.err(history.error)
    if (history.value.length > 0)
      return Result.err(
        new BrainRunAuthorityError({
          code: 'history_unverified',
          message: HISTORY_UNVERIFIED_MESSAGES.noProvenance,
        }),
      )
    tools = []
  }
  if (tools.some((tool) => !isBrainRunToolAllowed(input.permissions, tool)))
    return Result.err(
      new BrainRunAuthorityError({
        code: 'history_unverified',
        message: HISTORY_UNVERIFIED_MESSAGES.grantUnavailable,
      }),
    )
  if (input.exposeTool !== undefined) {
    if (!isBrainRunToolAllowed(input.permissions, input.exposeTool))
      return Result.err(
        new BrainRunAuthorityError({
          message: `Brain operation ${input.exposeTool} is not permitted.`,
        }),
      )
    tools = [...new Set([...tools, input.exposeTool])]
  }
  return Result.try({
    try: () => input.persist({ identity: input.identity, tools }),
    catch: (cause) =>
      new BrainRunAuthorityError({
        message: 'Cannot persist Brain access provenance.',
        cause,
      }),
  })
}

/** Binds entry RPCs before cancellation/failure handlers can mutate a run ledger. */
export async function verifyBrainRunBinding(
  databaseUrl: string,
  input: Pick<BrainRunOrigin, 'runId' | 'runKind' | 'runtimeName' | 'objectId'>,
) {
  const table =
    input.runKind === 'issue' ? schema.issueRun : schema.automationRun
  const loaded = await queryBrainAuthority(
    databaseUrl,
    'Cannot verify Brain run binding.',
    async (db) => {
      const [row] = await db
        .select({
          workspaceId: table.workspaceId,
          agentId: table.agentId,
          ownerUserId: schema.agent.ownerUserId,
        })
        .from(table)
        .innerJoin(schema.agent, eq(schema.agent.id, table.agentId))
        .where(eq(table.id, input.runId))
        .limit(1)
      return row
    },
  )
  return await loaded.andThenAsync(async (row) =>
    row
      ? loadBrainRunAuthority(databaseUrl, { ...input, ...row })
      : Result.err(
          new BrainRunAuthorityError({
            message: 'Brain run binding is unavailable.',
          }),
        ),
  )
}
