import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { canonicalJsonString } from '@garden/connectors/capabilities'
import { schema, type Db } from './db'

type ServerDb = Db

type PermissionRequestRow = {
  id: string
  agentId: string
  capabilityId: string | null
  argsJson: unknown
  issueId: string | null
  toolCallId: string
  expiresAt: Date | null
}

type ConnectorWritePermissionRequestRow = PermissionRequestRow & {
  capabilityId: string
}

/**
 * Capability sync expires pending requests when a tool disappears or its risk
 * rises. An expired request is no longer decidable.
 */
export const notExpired = () =>
  or(
    isNull(schema.permissionRequest.expiresAt),
    gt(schema.permissionRequest.expiresAt, new Date()),
  )

/**
 * The deciding UPDATE must compare against the database clock. A JavaScript
 * `new Date()` is fixed when the statement is built, so a capability-sync
 * expiry that commits while the UPDATE waits on a row lock would still satisfy
 * `expires_at > capturedAt` when PostgreSQL rechecks the predicate.
 */
const notExpiredInDatabase = () =>
  or(
    isNull(schema.permissionRequest.expiresAt),
    sql`${schema.permissionRequest.expiresAt} > clock_timestamp()`,
  )

const isExpiredAt = (expiresAt: Date | null, now: Date) =>
  expiresAt !== null && expiresAt.getTime() <= now.getTime()

export class PermissionRequestServiceError extends TaggedError(
  'PermissionRequestServiceError',
)<{
  code: 'database_failed' | 'hash_failed' | 'permission_request_not_found'
  status: number
  message: string
  cause?: unknown
}>() {}

export type ResolveConnectorWritePermissionInput = {
  approved: boolean
  actorUserId: string
  db: ServerDb
  issueId?: string
  permissionRequestId?: string
  toolCallId?: string
  /**
   * Set when the actor decides as a Team owner rather than as a workspace
   * approver. Scopes the resolution, batch included, to that Team's requests.
   */
  teamId?: string
  workspaceId: string
}

export type ResolveConnectorWritePermissionOutcome = {
  permissionRequestIds: string[]
  retryToolCalls: Array<{
    argsJson: unknown
    capabilityId: string
    toolCallId: string
  }>
  toolCallIds: string[]
  deniedToolCallIds: string[]
  pendingToolCallIds: string[]
  /**
   * Siblings another approver settled between the lookup and the UPDATE. The
   * stored decision wins, so the client sends the SDK the decision the database
   * recorded instead of the one this caller asked for.
   */
  settledToolCalls: Array<{ approved: boolean; toolCallId: string }>
  /**
   * Siblings that expired before the decision. They are never approved; the
   * client rejects them so the SDK turn does not wait on a call the server
   * can no longer resolve.
   */
  expiredToolCallIds: string[]
}

async function hashToolArgs(value: unknown) {
  return Result.tryPromise({
    try: async () => {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(canonicalJsonString(value)),
      )
      return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('')
    },
    catch: (cause) =>
      new PermissionRequestServiceError({
        code: 'hash_failed',
        status: 500,
        message: 'Failed to hash denied tool call arguments',
        cause,
      }),
  })
}

async function loadReferenceRequest(
  input: ResolveConnectorWritePermissionInput,
): Promise<
  ResultValue<ConnectorWritePermissionRequestRow, PermissionRequestServiceError>
> {
  if (!input.toolCallId && !input.permissionRequestId) {
    return Result.err(
      new PermissionRequestServiceError({
        code: 'permission_request_not_found',
        status: 400,
        message: 'Permission request identifier is required',
      }),
    )
  }

  const requestFilter = input.permissionRequestId
    ? eq(schema.permissionRequest.id, input.permissionRequestId)
    : eq(schema.permissionRequest.toolCallId, input.toolCallId ?? '')
  const issueFilter = input.issueId
    ? eq(schema.permissionRequest.issueId, input.issueId)
    : undefined
  const teamFilter = input.teamId
    ? eq(schema.permissionRequest.teamId, input.teamId)
    : undefined

  const requestResult = await Result.tryPromise({
    try: async () =>
      input.db
        .select({
          id: schema.permissionRequest.id,
          agentId: schema.permissionRequest.agentId,
          capabilityId: schema.permissionRequest.capabilityId,
          argsJson: schema.permissionRequest.argsJson,
          issueId: schema.permissionRequest.issueId,
          toolCallId: schema.permissionRequest.toolCallId,
          expiresAt: schema.permissionRequest.expiresAt,
        })
        .from(schema.permissionRequest)
        .innerJoin(
          schema.agent,
          eq(schema.agent.id, schema.permissionRequest.agentId),
        )
        .where(
          and(
            requestFilter,
            eq(schema.permissionRequest.kind, 'connector_write'),
            isNotNull(schema.permissionRequest.capabilityId),
            eq(schema.permissionRequest.status, 'pending'),
            eq(schema.agent.workspaceId, input.workspaceId),
            issueFilter,
            teamFilter,
          ),
        )
        .limit(1),
    catch: (cause) =>
      new PermissionRequestServiceError({
        code: 'database_failed',
        status: 500,
        message: 'Failed to load permission request',
        cause,
      }),
  })
  if (requestResult.isErr()) return Result.err(requestResult.error)

  const request = requestResult.value[0]
  if (request?.capabilityId) {
    return Result.ok({
      ...request,
      capabilityId: request.capabilityId,
    })
  }

  return Result.err(
    new PermissionRequestServiceError({
      code: 'permission_request_not_found',
      status: 404,
      message: 'Permission request not found',
    }),
  )
}

async function loadMatchingPendingRequests(args: {
  db: ServerDb
  referenceRequest: ConnectorWritePermissionRequestRow
  teamId?: string
}) {
  const issueScope = args.referenceRequest.issueId
    ? eq(schema.permissionRequest.issueId, args.referenceRequest.issueId)
    : isNull(schema.permissionRequest.issueId)

  const requestsResult = await Result.tryPromise({
    try: async () =>
      args.db
        .select({
          id: schema.permissionRequest.id,
          agentId: schema.permissionRequest.agentId,
          capabilityId: schema.permissionRequest.capabilityId,
          argsJson: schema.permissionRequest.argsJson,
          toolCallId: schema.permissionRequest.toolCallId,
          expiresAt: schema.permissionRequest.expiresAt,
        })
        .from(schema.permissionRequest)
        .where(
          and(
            eq(schema.permissionRequest.agentId, args.referenceRequest.agentId),
            eq(schema.permissionRequest.kind, 'connector_write'),
            isNotNull(schema.permissionRequest.capabilityId),
            eq(schema.permissionRequest.status, 'pending'),
            eq(
              schema.permissionRequest.toolCallId,
              args.referenceRequest.toolCallId,
            ),
            issueScope,
            args.teamId
              ? eq(schema.permissionRequest.teamId, args.teamId)
              : undefined,
          ),
        ),
    catch: (cause) =>
      new PermissionRequestServiceError({
        code: 'database_failed',
        status: 500,
        message: 'Failed to load matching permission requests',
        cause,
      }),
  })
  if (requestsResult.isErr()) return Result.err(requestsResult.error)

  const referenceArgsSignature = canonicalJsonString(
    args.referenceRequest.argsJson,
  )
  const matchingRequests = requestsResult.value.flatMap((candidate) =>
    candidate.capabilityId &&
    canonicalJsonString(candidate.argsJson) === referenceArgsSignature
      ? [
          {
            ...candidate,
            capabilityId: candidate.capabilityId,
          },
        ]
      : [],
  )

  return matchingRequests.length > 0
    ? Result.ok(matchingRequests)
    : Result.err(
        new PermissionRequestServiceError({
          code: 'permission_request_not_found',
          status: 404,
          message: 'Permission request not found',
        }),
      )
}

/**
 * Every connector-write resolution stores one audit row per tool call, so the
 * activity feed shows approvals alongside denials. Before this, only denials
 * wrote rows and approvals vanished from history entirely.
 */
async function buildResolutionAuditRows(args: {
  requests: Array<{
    agentId: string
    argsJson: unknown
    capabilityId: string
    toolCallId: string
  }>
  workspaceId: string
  approved: boolean
}) {
  const argsHashResults = await Promise.all(
    args.requests.map((request) => hashToolArgs(request.argsJson)),
  )
  const auditRows: Array<typeof schema.toolCallAudit.$inferInsert> = []
  for (const [index, request] of args.requests.entries()) {
    const argsHashResult = argsHashResults[index]!
    if (argsHashResult.isErr()) return Result.err(argsHashResult.error)

    auditRows.push({
      id: crypto.randomUUID(),
      workspaceId: args.workspaceId,
      agentId: request.agentId,
      capabilityId: request.capabilityId,
      toolCallId: request.toolCallId,
      argsHash: argsHashResult.value,
      resultStatus: args.approved ? 'approved' : 'denied',
      durationMs: 0,
      error: args.approved ? null : 'User denied approval',
    })
  }

  return Result.ok(auditRows)
}

export async function resolveConnectorWritePermissionRequests(
  input: ResolveConnectorWritePermissionInput,
): Promise<
  ResultValue<
    ResolveConnectorWritePermissionOutcome,
    PermissionRequestServiceError
  >
> {
  const referenceRequestResult = await loadReferenceRequest(input)
  if (referenceRequestResult.isErr())
    return Result.err(referenceRequestResult.error)

  const matchingRequestsResult = await loadMatchingPendingRequests({
    db: input.db,
    referenceRequest: referenceRequestResult.value,
    teamId: input.teamId,
  })
  if (matchingRequestsResult.isErr())
    return Result.err(matchingRequestsResult.error)

  const matchingRequests = matchingRequestsResult.value
  const resolvedAt = new Date()
  const liveRequests = matchingRequests.filter(
    (request) => !isExpiredAt(request.expiresAt, resolvedAt),
  )
  const expiredToolCallIds = matchingRequests
    .filter((request) => isExpiredAt(request.expiresAt, resolvedAt))
    .map((request) => request.toolCallId)

  if (liveRequests.length === 0) {
    // Every sibling expired between the card rendering and this decision.
    // Resolve nothing, but hand the client the expired calls so it can reject
    // them instead of leaving the turn waiting.
    return Result.ok({
      permissionRequestIds: [],
      retryToolCalls: [],
      toolCallIds: [],
      deniedToolCallIds: [],
      pendingToolCallIds: [],
      settledToolCalls: [],
      expiredToolCallIds,
    })
  }

  const liveRequestIds = liveRequests.map((request) => request.id)
  const updateResult = await Result.tryPromise({
    try: async () =>
      input.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${referenceRequestResult.value.agentId}), hashtext(${referenceRequestResult.value.toolCallId}))`,
        )
        // Recheck status and expiry in the UPDATE: another approver may have
        // decided, or the request may have expired since the lookup. Only the
        // rows this statement actually updates are audited and returned.
        let updated = await tx
          .update(schema.permissionRequest)
          .set({
            status: input.approved ? 'approved' : 'denied',
            resolvedBy: input.actorUserId,
            resolvedAt,
          })
          .where(
            and(
              inArray(schema.permissionRequest.id, liveRequestIds),
              eq(schema.permissionRequest.status, 'pending'),
              notExpiredInDatabase(),
            ),
          )
          .returning({
            id: schema.permissionRequest.id,
            agentId: schema.permissionRequest.agentId,
            argsJson: schema.permissionRequest.argsJson,
            capabilityId: schema.permissionRequest.capabilityId,
            toolCallId: schema.permissionRequest.toolCallId,
          })
        if (!input.approved && updated.length > 0) {
          const deniedToolCallIds = [
            ...new Set(updated.map((request) => request.toolCallId)),
          ]
          await tx
            .update(schema.permissionRequest)
            .set({ expiresAt: resolvedAt })
            .where(
              and(
                eq(schema.permissionRequest.agentId, updated[0]!.agentId),
                inArray(schema.permissionRequest.toolCallId, deniedToolCallIds),
                eq(schema.permissionRequest.status, 'pending'),
              ),
            )
        }
        const updatedIds = new Set(updated.map((request) => request.id))
        const settledRequests = updated.flatMap((request) =>
          request.capabilityId
            ? [{ ...request, capabilityId: request.capabilityId }]
            : [],
        )
        const auditRowsResult = await buildResolutionAuditRows({
          requests: settledRequests,
          workspaceId: input.workspaceId,
          approved: input.approved,
        })
        if (auditRowsResult.isErr()) throw auditRowsResult.error
        if (auditRowsResult.value.length > 0) {
          await tx.insert(schema.toolCallAudit).values(auditRowsResult.value)
        }
        // Rows the UPDATE skipped either expired or were settled by someone
        // else. Read them back so the caller learns which one happened instead
        // of reporting a concurrent approval as an expiry.
        const omittedIds = liveRequests
          .filter((request) => !updatedIds.has(request.id))
          .map((request) => request.id)
        const omitted =
          omittedIds.length > 0
            ? await tx
                .select({
                  status: schema.permissionRequest.status,
                  toolCallId: schema.permissionRequest.toolCallId,
                })
                .from(schema.permissionRequest)
                .where(inArray(schema.permissionRequest.id, omittedIds))
            : []
        const updatedToolCallIds = [
          ...new Set(updated.map((request) => request.toolCallId)),
        ]
        const pendingSiblings =
          updatedToolCallIds.length > 0
            ? await tx
                .select({ toolCallId: schema.permissionRequest.toolCallId })
                .from(schema.permissionRequest)
                .where(
                  and(
                    eq(
                      schema.permissionRequest.agentId,
                      referenceRequestResult.value.agentId,
                    ),
                    inArray(
                      schema.permissionRequest.toolCallId,
                      updatedToolCallIds,
                    ),
                    eq(schema.permissionRequest.status, 'pending'),
                    notExpiredInDatabase(),
                  ),
                )
            : []
        const pendingToolCallIds = new Set(
          pendingSiblings.map((request) => request.toolCallId),
        )
        const completedApprovedToolCallIds = updated
          .filter(
            (request) =>
              input.approved && !pendingToolCallIds.has(request.toolCallId),
          )
          .map((request) => request.toolCallId)
        const deniedToolCallIds = [
          ...new Set(
            updated
              .filter((request) => !input.approved)
              .map((request) => request.toolCallId),
          ),
        ]
        return {
          updated,
          completedApprovedToolCallIds,
          deniedToolCallIds,
          pendingToolCallIds: [...pendingToolCallIds],
          settledToolCalls: omitted.flatMap((request) =>
            request.status === 'approved' || request.status === 'denied'
              ? [
                  {
                    approved: request.status === 'approved',
                    toolCallId: request.toolCallId,
                  },
                ]
              : [],
          ),
          // Still pending, so the database clock is what excluded it.
          lateExpiredToolCallIds: omitted
            .filter((request) => request.status === 'pending')
            .map((request) => request.toolCallId),
        }
      }),
    catch: (cause) =>
      cause instanceof PermissionRequestServiceError
        ? cause
        : new PermissionRequestServiceError({
            code: 'database_failed',
            status: 500,
            message: 'Failed to resolve permission request',
            cause,
          }),
  })
  if (updateResult.isErr()) return Result.err(updateResult.error)

  const updated = updateResult.value.updated
  const completedApprovedToolCallIds = new Set(
    updateResult.value.completedApprovedToolCallIds,
  )
  const retryToolCalls = updated.flatMap((request) =>
    request.capabilityId && completedApprovedToolCallIds.has(request.toolCallId)
      ? [
          {
            argsJson: request.argsJson,
            capabilityId: request.capabilityId,
            toolCallId: request.toolCallId,
          },
        ]
      : [],
  )

  return Result.ok({
    permissionRequestIds: updated.map((request) => request.id),
    retryToolCalls,
    toolCallIds: updateResult.value.completedApprovedToolCallIds,
    deniedToolCallIds: updateResult.value.deniedToolCallIds,
    pendingToolCallIds: updateResult.value.pendingToolCallIds,
    settledToolCalls: updateResult.value.settledToolCalls,
    expiredToolCallIds: [
      ...expiredToolCallIds,
      ...updateResult.value.lateExpiredToolCallIds,
    ],
  })
}

/**
 * Finds the Team whose owner may decide a pending connector approval. A Team
 * agent policy records `team_id` on the requests it holds; the Team's current
 * `owner_user_id` is read here, at decision time, so open requests follow an
 * ownership transfer. Returns null when the actor owns no matching request's
 * Team, which leaves the decision to `permissionManage` holders.
 *
 * Expiry is deliberately not filtered here. A group can name an expired
 * request as its reference while a live sibling still needs a decision, and
 * the deciding UPDATE is what refuses to approve an expired row.
 */
export async function teamOwnerApprovalScope(input: {
  db: ServerDb
  workspaceId: string
  actorUserId: string
  permissionRequestId?: string
  toolCallId?: string
}): Promise<ResultValue<string | null, PermissionRequestServiceError>> {
  const requestFilter = input.permissionRequestId
    ? eq(schema.permissionRequest.id, input.permissionRequestId)
    : eq(schema.permissionRequest.toolCallId, input.toolCallId ?? '')
  return Result.tryPromise({
    try: async () => {
      const rows = await input.db
        .select({ teamId: schema.team.id })
        .from(schema.permissionRequest)
        .innerJoin(
          schema.team,
          eq(schema.team.id, schema.permissionRequest.teamId),
        )
        .where(
          and(
            requestFilter,
            eq(schema.permissionRequest.kind, 'connector_write'),
            eq(schema.permissionRequest.status, 'pending'),
            eq(schema.team.workspaceId, input.workspaceId),
            eq(schema.team.ownerUserId, input.actorUserId),
          ),
        )
        .limit(1)
      return rows[0]?.teamId ?? null
    },
    catch: (cause) =>
      new PermissionRequestServiceError({
        code: 'database_failed',
        status: 500,
        message: 'Failed to load Team approval scope',
        cause,
      }),
  })
}
