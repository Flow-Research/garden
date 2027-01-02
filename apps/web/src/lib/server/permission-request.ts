import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from 'drizzle-orm'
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

type ToolCallState = 'approved' | 'denied' | 'expired' | 'pending'

/**
 * A call runs only when every request for it is approved and still valid. One
 * denial or one expiry settles the call against running, whatever its siblings
 * say. Capability sync revokes an approval by expiring it, so an expired
 * approval counts the same as an expired pending request.
 */
function toolCallState(
  requests: Array<{ status: string; isExpired: boolean }>,
): ToolCallState {
  if (requests.some((request) => request.status === 'denied')) return 'denied'
  // No rows means the requests were deleted under this decision; never run it.
  if (requests.length === 0 || requests.some((request) => request.isExpired)) {
    return 'expired'
  }
  return requests.some((request) => request.status === 'pending')
    ? 'pending'
    : 'approved'
}

/**
 * The latest request per capability for one tool call. The runtime files a new
 * request when a retried call finds its approval expired, and that new request
 * replaces the expired one.
 */
function loadCallRequests(
  db: Pick<ServerDb, 'selectDistinctOn'>,
  call: { agentId: string; toolCallId: string },
) {
  return db
    .selectDistinctOn([schema.permissionRequest.capabilityId], {
      status: schema.permissionRequest.status,
      isExpired: sql<boolean>`coalesce(${schema.permissionRequest.expiresAt} <= clock_timestamp(), false)`,
    })
    .from(schema.permissionRequest)
    .where(
      and(
        eq(schema.permissionRequest.agentId, call.agentId),
        eq(schema.permissionRequest.toolCallId, call.toolCallId),
        eq(schema.permissionRequest.kind, 'connector_write'),
      ),
    )
    .orderBy(
      schema.permissionRequest.capabilityId,
      desc(schema.permissionRequest.requestedAt),
    )
}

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
  /** Decides this one request, as the Inbox card shows it. */
  permissionRequestId?: string
  /** Decides every request for the call that the actor may decide. */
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
  /** Set when this approval cleared the call's last open request. */
  toolCallIds: string[]
  deniedToolCallIds: string[]
  pendingToolCallIds: string[]
  /**
   * The call was settled by a decision other than this caller's, such as a
   * concurrent approver's. The client sends the SDK the stored decision.
   */
  settledToolCalls: Array<{ approved: boolean; toolCallId: string }>
  /**
   * A request for the call expired undecided, so the call can never be
   * approved. The client rejects it so the SDK turn does not wait on it.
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

  // An Inbox card names one capability, so it must not approve the siblings it
  // does not show. The chat card shows the whole call.
  const matchingRequestsResult = input.permissionRequestId
    ? Result.ok([referenceRequestResult.value])
    : await loadMatchingPendingRequests({
        db: input.db,
        referenceRequest: referenceRequestResult.value,
        teamId: input.teamId,
      })
  if (matchingRequestsResult.isErr())
    return Result.err(matchingRequestsResult.error)

  const reference = referenceRequestResult.value
  const requestIds = matchingRequestsResult.value.map((request) => request.id)
  const resolvedAt = new Date()
  const updateResult = await Result.tryPromise({
    try: async () =>
      input.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${reference.agentId}), hashtext(${reference.toolCallId}))`,
        )
        // Recheck status and expiry in the UPDATE: another approver may have
        // decided, or the request may have expired since the lookup. Only the
        // rows this statement actually updates are audited and returned.
        const updated = await tx
          .update(schema.permissionRequest)
          .set({
            status: input.approved ? 'approved' : 'denied',
            resolvedBy: input.actorUserId,
            resolvedAt,
          })
          .where(
            and(
              inArray(schema.permissionRequest.id, requestIds),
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
          await tx
            .update(schema.permissionRequest)
            .set({ expiresAt: resolvedAt })
            .where(
              and(
                eq(schema.permissionRequest.agentId, reference.agentId),
                eq(schema.permissionRequest.toolCallId, reference.toolCallId),
                eq(schema.permissionRequest.status, 'pending'),
              ),
            )
        }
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
        // The SDK answers a whole tool call, which can hold one request per
        // capability and Team. Read every request back under the advisory lock
        // so the answer follows the stored decisions, not only this caller's.
        const callRequests = await loadCallRequests(tx, reference)
        return { updated, callState: toolCallState(callRequests) }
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

  const { updated, callState } = updateResult.value
  const { toolCallId } = reference
  // This caller's decision settled the call only when it wrote a row and the
  // call ended in the state it asked for. Otherwise the stored decision wins.
  const isDecidedHere =
    updated.length > 0 && callState === (input.approved ? 'approved' : 'denied')
  const isSettledElsewhere =
    !isDecidedHere && (callState === 'approved' || callState === 'denied')

  return Result.ok({
    permissionRequestIds: updated.map((request) => request.id),
    toolCallIds: isDecidedHere && input.approved ? [toolCallId] : [],
    deniedToolCallIds: isDecidedHere && !input.approved ? [toolCallId] : [],
    pendingToolCallIds: callState === 'pending' ? [toolCallId] : [],
    settledToolCalls: isSettledElsewhere
      ? [{ approved: callState === 'approved', toolCallId }]
      : [],
    expiredToolCallIds: callState === 'expired' ? [toolCallId] : [],
  })
}

/**
 * Reads how a call was settled without deciding anything, so the chat can
 * resume after another approver settled it from the Inbox. Returns null while a
 * request is still open or when the call has none. The caller must authorize
 * access to the chat thread that made the call.
 */
export async function loadSettledToolCall(input: {
  db: ServerDb
  agentId: string
  toolCallId: string
}): Promise<
  ResultValue<
    Exclude<ToolCallState, 'pending'> | null,
    PermissionRequestServiceError
  >
> {
  return Result.tryPromise({
    try: async () => {
      const requests = await loadCallRequests(input.db, input)
      if (requests.length === 0) return null
      const state = toolCallState(requests)
      return state === 'pending' ? null : state
    },
    catch: (cause) =>
      new PermissionRequestServiceError({
        code: 'database_failed',
        status: 500,
        message: 'Failed to load the stored approval decision',
        cause,
      }),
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
