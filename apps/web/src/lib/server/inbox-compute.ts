import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { Effect, Exit } from 'effect'
import {
  readDecisionLinks,
  readProposalSource,
} from './brain-publish/decision-source'
import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import {
  and,
  count,
  desc,
  DrizzleQueryError,
  eq,
  inArray,
  isNull,
  like,
  ne,
  notInArray,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm'
import {
  isWorkspaceManagerRole,
  teamIssueVisibilityCondition,
} from '@garden/db/team-issue-visibility'
import { getDb, schema, type Db } from '@/lib/server/db'
import { LIVE_RUN_STATUSES } from '@garden/core/issues/run-sync'
import { appEnv } from '@/lib/server/env'
import { reviewableMeetingApprovals } from '@/lib/server/queries/meetings/approval'
import type {
  InboxItem,
  InboxItemType,
  InboxSeverity,
  IssueStatus,
} from '@garden/core/types'
import {
  describeRunFailure,
  parseRunFailure,
  runFailure,
} from '@garden/core/runs/failure'

type IssueRow = typeof schema.issue.$inferSelect
type CommentRow = typeof schema.issueComment.$inferSelect
type RunRow = typeof schema.issueRun.$inferSelect
type WorkProductRow = typeof schema.issueWorkProduct.$inferSelect
type ApprovalRow = {
  id: string
  agentId: string
  issueId: string | null
  requestedAt: Date
  status: string
  body: string | null
  kind: 'agent_proposal' | 'connector_write'
}
type InboxItemRow = typeof schema.inboxItem.$inferSelect

type RunEventLite = {
  runId: string
  eventType: string
  message: string | null
  payload: unknown
}

type FailedRunEventInfo = {
  latestEvent?: RunEventLite
  failedEvent?: RunEventLite
  latestToolStarted?: RunEventLite
}

type SourceItem = {
  key: string
  type: InboxItemType
  severity: InboxSeverity
  issueId: string | null
  title: string
  body: string | null
  issueStatus: IssueStatus | null
  actorType: 'member' | 'agent' | null
  actorId: string | null
  activityAt: Date
  details: Record<string, string>
}

const TRUNCATE_BODY = 200

function truncate(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed.length <= TRUNCATE_BODY) return trimmed
  return `${trimmed.slice(0, TRUNCATE_BODY - 1)}…`
}

function agentProposalBody(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const payload = value as { name?: unknown; role?: unknown }
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  const role = typeof payload.role === 'string' ? payload.role.trim() : ''
  if (name && role) return `${name} — ${role}`
  return name || role || null
}

function pickIssueStatus(value: string | null): IssueStatus | null {
  if (!value) return null
  return value as IssueStatus
}

function isTerminalIssue(issue: IssueRow): boolean {
  return issue.status === 'done' || issue.status === 'cancelled'
}

function preferDate(...values: Array<Date | null | undefined>): Date {
  for (const value of values) {
    if (value) return value
  }
  return new Date()
}

function indexById<T extends { id: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [row.id, row]))
}

function commentMentionsUser(mentions: unknown, userId: string): boolean {
  if (!mentions || typeof mentions !== 'object') return false
  const users = (mentions as { users?: unknown }).users
  return Array.isArray(users) && users.includes(userId)
}

function commentMentionsUserSql(userId: string) {
  return sql`${schema.issueComment.mentions} @> ${JSON.stringify({ users: [userId] })}::jsonb`
}

function actorFromComment(row: CommentRow): {
  actorType: 'member' | 'agent' | null
  actorId: string | null
} {
  const type =
    row.authorType === 'user'
      ? 'member'
      : row.authorType === 'agent'
        ? 'agent'
        : null
  return { actorType: type, actorId: type ? row.authorId : null }
}

function actorFromAgentId(agentId: string | null): {
  actorType: 'member' | 'agent' | null
  actorId: string | null
} {
  if (!agentId) return { actorType: null, actorId: null }
  return { actorType: 'agent', actorId: agentId }
}

function buildAssignedSource(
  issue: IssueRow,
  userId: string,
): SourceItem | null {
  if (issue.assigneeType !== 'user' || issue.assigneeId !== userId) return null
  const activityAt = preferDate(issue.updatedAt, issue.createdAt)
  return {
    key: `assigned:${issue.id}`,
    type: 'issue_assigned',
    severity: 'action_required',
    issueId: issue.id,
    title: `You were assigned to ${issue.title}`,
    body: truncate(issue.description),
    issueStatus: pickIssueStatus(issue.status),
    actorType: null,
    actorId: null,
    activityAt,
    details: {
      issue_number: String(issue.number),
      priority: issue.priority ?? 'medium',
      status: issue.status ?? 'todo',
    },
  }
}

function buildBlockedSource(issue: IssueRow): SourceItem | null {
  if (issue.status !== 'blocked') return null
  const activityAt = preferDate(issue.updatedAt, issue.createdAt)
  const actor =
    issue.assigneeType === 'agent'
      ? actorFromAgentId(issue.assigneeId)
      : { actorType: null, actorId: null }
  return {
    key: `blocked:${issue.id}`,
    type: 'agent_blocked',
    severity: 'action_required',
    issueId: issue.id,
    title: `${issue.title} is blocked`,
    body: truncate(issue.description),
    issueStatus: pickIssueStatus(issue.status),
    ...actor,
    activityAt,
    details: {
      issue_number: String(issue.number),
      status: issue.status ?? 'blocked',
    },
  }
}

function buildMentionSource(comment: CommentRow, issue: IssueRow): SourceItem {
  const activityAt = preferDate(comment.createdAt)
  const { actorType, actorId } = actorFromComment(comment)
  return {
    key: `mention:${comment.id}`,
    type: 'mentioned',
    severity: 'action_required',
    issueId: issue.id,
    title: `Mentioned on ${issue.title}`,
    body: truncate(comment.body),
    issueStatus: pickIssueStatus(issue.status),
    actorType,
    actorId,
    activityAt,
    details: {
      issue_number: String(issue.number),
      comment_id: comment.id,
    },
  }
}

function buildCommentSource(comment: CommentRow, issue: IssueRow): SourceItem {
  const activityAt = preferDate(comment.createdAt)
  const { actorType, actorId } = actorFromComment(comment)
  return {
    key: `comment:${comment.id}`,
    type: 'new_comment',
    severity: 'attention',
    issueId: issue.id,
    title: `New comment on ${issue.title}`,
    body: truncate(comment.body),
    issueStatus: pickIssueStatus(issue.status),
    actorType,
    actorId,
    activityAt,
    details: {
      issue_number: String(issue.number),
      comment_id: comment.id,
    },
  }
}

function buildApprovalSource(
  request: ApprovalRow,
  issue: IssueRow | undefined,
): SourceItem | null {
  if (request.status !== 'pending') return null
  const activityAt = preferDate(request.requestedAt)
  const titleSuffix = issue ? ` on ${issue.title}` : ''
  return {
    key: `approval:${request.id}`,
    type: 'review_requested',
    severity: 'action_required',
    issueId: issue?.id ?? null,
    title: `Approval needed${titleSuffix}`,
    body: truncate(request.body),
    issueStatus: issue ? pickIssueStatus(issue.status) : null,
    ...actorFromAgentId(request.agentId),
    activityAt,
    details: {
      kind: request.kind,
      request_id: request.id,
      ...(issue ? { issue_number: String(issue.number) } : {}),
    },
  }
}

function buildWaitingForInputSource(run: RunRow, issue: IssueRow): SourceItem {
  const activityAt = preferDate(run.updatedAt, run.startedAt, run.createdAt)
  return {
    key: `waiting_for_input:${run.id}`,
    type: 'waiting_for_input',
    severity: 'action_required',
    issueId: issue.id,
    title: `Garden is waiting on you on ${issue.title}`,
    body: truncate(run.error ?? null),
    issueStatus: pickIssueStatus(issue.status),
    ...actorFromAgentId(run.agentId),
    activityAt,
    details: {
      kind: 'waiting_for_input',
      run_id: run.id,
      issue_number: String(issue.number),
    },
  }
}

function buildWorkProductReviewSource(
  wp: WorkProductRow,
  issue: IssueRow,
): SourceItem {
  const activityAt = preferDate(wp.updatedAt, wp.createdAt)
  const title = wp.title?.trim() || `${wp.type} ready`
  return {
    key: `wp_review:${wp.id}`,
    type: 'wp_review',
    severity: 'action_required',
    issueId: issue.id,
    title: `${title} on ${issue.title}`,
    body: truncate(wp.body),
    issueStatus: pickIssueStatus(issue.status),
    ...actorFromAgentId(wp.agentId),
    activityAt,
    details: {
      kind: 'wp_review',
      work_product_id: wp.id,
      work_product_type: wp.type,
      issue_number: String(issue.number),
    },
  }
}

function payloadValue(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== 'object') return null
  const value = (payload as Record<string, unknown>)[key]
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return null
}

function failedRunBody(run: RunRow, info: FailedRunEventInfo | undefined) {
  const failure = parseRunFailure(
    info?.failedEvent?.payload ?? run.error,
  ).match({
    ok: (value) => value,
    err: () => runFailure('unknown'),
  })
  return truncate(describeRunFailure(failure).title)
}

function buildFailedRunSource(
  run: RunRow,
  issue: IssueRow,
  info?: FailedRunEventInfo,
): SourceItem {
  const activityAt = preferDate(run.finishedAt, run.updatedAt, run.createdAt)
  const latestEvent = info?.latestEvent
  const latestTool = info?.latestToolStarted
    ? payloadValue(info.latestToolStarted.payload, 'tool')
    : null
  const failure = parseRunFailure(
    info?.failedEvent?.payload ?? run.error,
  ).match({
    ok: (value) => value,
    err: () => runFailure('unknown'),
  })
  const failureDescription = describeRunFailure(failure)
  return {
    key: `failed_run:${run.id}`,
    type: 'task_failed',
    severity: 'attention',
    issueId: issue.id,
    title: `A run failed on ${issue.title}`,
    body: failedRunBody(run, info),
    issueStatus: pickIssueStatus(issue.status),
    ...actorFromAgentId(run.agentId),
    activityAt,
    details: {
      run_id: run.id,
      issue_number: String(issue.number),
      failure_cause: failure.cause,
      failure_title: failureDescription.title,
      ...(latestEvent ? { latest_event: latestEvent.eventType } : {}),
      ...(latestTool ? { latest_tool: latestTool } : {}),
    },
  }
}

function userIsResponsible(issue: IssueRow, userId: string): boolean {
  return (
    issue.createdBy === userId ||
    (issue.assigneeType === 'user' && issue.assigneeId === userId)
  )
}

type BrainWriteBackRunRef = {
  kind: 'issue' | 'automation'
  id: string
}

const BRAIN_WRITE_BACK_RUN_PREFIX = 'brain-write-back:'

function parseBrainWriteBackRunId(runId: string): BrainWriteBackRunRef | null {
  if (!runId.startsWith(BRAIN_WRITE_BACK_RUN_PREFIX)) return null
  const rest = runId.slice(BRAIN_WRITE_BACK_RUN_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator === -1) return null
  const kind = rest.slice(0, separator)
  const id = rest.slice(separator + 1)
  if ((kind !== 'issue' && kind !== 'automation') || id === '') return null
  return { kind, id }
}

type InboxCandidate = {
  key: string
  read: boolean
  issueStatus: IssueStatus | null
}

type InboxPredicate = (item: InboxCandidate) => boolean

function detailsRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry
  }
  return out
}

function rowToInboxItem(row: InboxItemRow): InboxItem {
  return {
    id: row.itemKey,
    workspace_id: row.workspaceId,
    recipient_type: row.recipientType as 'member' | 'agent',
    recipient_id: row.recipientId,
    actor_type: row.actorType as 'member' | 'agent' | null,
    actor_id: row.actorId,
    type: row.type as InboxItemType,
    severity: row.severity as InboxSeverity,
    issue_id: row.issueId,
    title: row.title,
    body: row.body,
    issue_status: pickIssueStatus(row.issueStatus),
    read: row.read,
    archived: row.archived,
    created_at: row.activityAt.toISOString(),
    details: detailsRecord(row.details),
  }
}

const meetingCardKey = (id: SQLWrapper) =>
  sql<string>`'meeting_approval:' || ${id}`

function pendingMeetingApprovals(
  db: Db,
  args: { workspaceId: string; userId: string },
) {
  const requests = reviewableMeetingApprovals({ ...args, db })
  return db
    .select({
      id: requests.id,
      key: meetingCardKey(requests.id).as('card_key'),
      createdAt: requests.createdAt,
      requestedAt: requests.requestedAt,
      reviewer: requests.reviewer,
    })
    .from(requests)
    .where(eq(requests.status, 'pending'))
}

export const activeProposals = (workspaceId: string, userId: string) =>
  and(
    eq(schema.brainWriteProposal.workspaceId, workspaceId),
    eq(schema.brainWriteProposal.assignedReviewerId, userId),
    or(
      eq(schema.brainWriteProposal.status, 'pending'),
      and(
        ne(schema.brainWriteProposal.proposalType, 'knowledge'),
        eq(schema.brainWriteProposal.status, 'approved'),
        or(
          eq(schema.brainWriteProposal.publishStatus, 'pending'),
          eq(schema.brainWriteProposal.publishStatus, 'failed'),
        ),
      ),
    ),
  )

export const activeMeetingProposals = (workspaceId: string, userId: string) =>
  and(
    activeProposals(workspaceId, userId),
    ne(schema.brainWriteProposal.proposalType, 'knowledge'),
  )

export const proposalKey = sql<string>`'brain_proposal:' || ${schema.brainWriteProposal.id}`

// Stored meeting cards contain no source text. Only hydrate supported types
// after rechecking live access, even if reconciliation left a stale card.
async function meetingProposalDetails(
  db: Db,
  { workspaceId, userId }: { workspaceId: string; userId: string },
  keys: string[],
) {
  const visible = new Map<
    string,
    Pick<InboxItem, 'title' | 'body' | 'details'>
  >()
  if (!keys.length || !appEnv.HELIX_URL) return visible
  const proposals = await db
    .select({
      proposal: schema.brainWriteProposal,
      reviewerName: schema.user.name,
    })
    .from(schema.brainWriteProposal)
    .leftJoin(
      schema.user,
      eq(schema.user.id, schema.brainWriteProposal.decidedBy),
    )
    .where(
      and(
        activeProposals(workspaceId, userId),
        eq(schema.brainWriteProposal.proposalType, 'decision'),
        inArray(proposalKey, keys),
      ),
    )
  if (!proposals.length) return visible
  const viewer = {
    userId,
    teamIds: new Set(await loadBrainViewerTeamIds(db, { workspaceId, userId })),
  }
  const layer = makeWebBrainLive({
    baseUrl: appEnv.HELIX_URL,
    apiKey: appEnv.HELIX_API_KEY,
    ai: appEnv.AI,
    files: appEnv.BRAIN_FILES,
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const brain = yield* Brain
      yield* Effect.forEach(
        proposals,
        ({ proposal, reviewerName }) =>
          Effect.gen(function* () {
            const checked = yield* Effect.exit(
              readProposalSource(db, brain, proposal, viewer),
            )
            if (Exit.isFailure(checked)) return
            const { meeting, scope } = checked.value
            const targets = proposal.links
              ? yield* Effect.exit(readDecisionLinks(brain, proposal, viewer))
              : undefined
            const labels =
              targets && Exit.isSuccess(targets) ? targets.value : undefined
            const audience =
              scope.kind === 'org'
                ? 'Everyone in the workspace'
                : scope.kind === 'members'
                  ? `${scope.userIds.length} ${scope.userIds.length === 1 ? 'person' : 'people'} with access to the meeting and notes`
                  : scope.kind === 'user'
                    ? 'Only you'
                    : 'Members of the source team'
            visible.set(`brain_proposal:${proposal.id}`, {
              title: `Review decision: ${proposal.claim.slice(0, 60)}`,
              body: proposal.claim,
              details: {
                proposal_id: proposal.id,
                proposal_type: proposal.proposalType,
                review_version: String(proposal.reviewVersion),
                publish_status: proposal.publishStatus,
                ...(proposal.status === 'approved' &&
                proposal.decidedAt &&
                proposal.decidedBy === userId
                  ? {
                      approved_by: reviewerName?.trim() || 'you',
                      approved_at: proposal.decidedAt.toISOString(),
                    }
                  : {}),
                source_meeting_item_id: meeting.id,
                source_meeting_title: meeting.label,
                visibility: audience,
                supporting_passage: proposal.supportingPassage ?? '',
                decided_by_label: labels?.person?.label ?? '',
                about_project_label: labels?.project?.label ?? '',
                decided_by_item_id: proposal.links?.decidedByItemId ?? '',
                about_project_item_id: proposal.links?.aboutProjectItemId ?? '',
              },
            })
          }),
        { concurrency: 4, discard: true },
      )
    }).pipe(Effect.provide(layer)),
  )
  return visible
}

async function loadInboxScope(args: {
  db?: Db
  workspaceId: string
  userId: string
}) {
  const db = args.db ?? (await getDb(appEnv))
  const { workspaceId, userId } = args
  const [membership] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, workspaceId),
        eq(schema.member.userId, userId),
      ),
    )
    .limit(1)
  const manager = isWorkspaceManagerRole(membership?.role)
  const issueFilter = and(
    eq(schema.issue.workspaceId, workspaceId),
    teamIssueVisibilityCondition({ viewerId: userId, manager }),
  )
  const visibleIssueIds = db
    .select({ id: schema.issue.id })
    .from(schema.issue)
    .where(issueFilter)
  const recipientScope = and(
    eq(schema.inboxItem.workspaceId, workspaceId),
    eq(schema.inboxItem.recipientType, 'member'),
    eq(schema.inboxItem.recipientId, userId),
  )
  const recipientFilter = and(
    recipientScope,
    eq(schema.inboxItem.archived, false),
  )
  const pending = pendingMeetingApprovals(db, args).as('pending_meetings')
  // A saved notification can outlive Team access or eligibility to review a meeting.
  const itemFilter = and(
    recipientFilter,
    or(
      isNull(schema.inboxItem.issueId),
      inArray(schema.inboxItem.issueId, visibleIssueIds),
    ),
    or(
      ne(schema.inboxItem.type, 'brain_proposal'),
      inArray(
        schema.inboxItem.itemKey,
        db
          .select({ key: proposalKey })
          .from(schema.brainWriteProposal)
          .where(activeProposals(workspaceId, userId)),
      ),
    ),
    or(
      ne(schema.inboxItem.type, 'meeting_approval'),
      inArray(
        schema.inboxItem.itemKey,
        db.select({ key: pending.key }).from(pending),
      ),
    ),
  )
  return {
    db,
    workspaceId,
    userId,
    manager,
    issueFilter,
    visibleIssueIds,
    recipientScope,
    recipientFilter,
    itemFilter,
  }
}

type InboxScope = Awaited<ReturnType<typeof loadInboxScope>>

async function computeInboxSourceItems(
  scope: InboxScope,
): Promise<SourceItem[]> {
  const { db, workspaceId, userId, manager, issueFilter, visibleIssueIds } =
    scope

  // The transaction uses one Postgres connection, which runs one query at a time.
  const workspaceIssues = await db
    .select()
    .from(schema.issue)
    .where(issueFilter)
  const workspaceComments = await db
    .select({
      id: schema.issueComment.id,
      issueId: schema.issueComment.issueId,
      authorType: schema.issueComment.authorType,
      authorId: schema.issueComment.authorId,
      body: schema.issueComment.body,
      mentions: schema.issueComment.mentions,
      createdAt: schema.issueComment.createdAt,
    })
    .from(schema.issueComment)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.issueComment.issueId))
    .where(
      and(
        issueFilter,
        or(
          eq(schema.issueComment.authorType, 'agent'),
          and(
            eq(schema.issueComment.authorType, 'user'),
            ne(schema.issueComment.authorId, userId),
          ),
        ),
        or(
          commentMentionsUserSql(userId),
          eq(schema.issue.createdBy, userId),
          and(
            eq(schema.issue.assigneeType, 'user'),
            eq(schema.issue.assigneeId, userId),
          ),
        ),
      ),
    )
    .orderBy(desc(schema.issueComment.createdAt))
    .limit(300)
  const connectorApprovalRows = await db
    .select({
      id: schema.permissionRequest.id,
      agentId: schema.permissionRequest.agentId,
      issueId: schema.permissionRequest.issueId,
      context: schema.permissionRequest.context,
      requestedAt: schema.permissionRequest.requestedAt,
      status: schema.permissionRequest.status,
    })
    .from(schema.permissionRequest)
    .innerJoin(
      schema.agent,
      eq(schema.agent.id, schema.permissionRequest.agentId),
    )
    .where(
      and(
        eq(schema.permissionRequest.kind, 'connector_write'),
        eq(schema.permissionRequest.status, 'pending'),
        or(
          isNull(schema.permissionRequest.issueId),
          inArray(schema.permissionRequest.issueId, visibleIssueIds),
        ),
        eq(schema.agent.workspaceId, workspaceId),
      ),
    )
    .orderBy(desc(schema.permissionRequest.requestedAt))
    .limit(50)
  const agentProposalRows = await db
    .select({
      id: schema.agentProposalRequest.id,
      agentId: schema.agentProposalRequest.agentId,
      issueId: schema.agentProposalRequest.issueId,
      argsJson: schema.agentProposalRequest.argsJson,
      requestedAt: schema.agentProposalRequest.requestedAt,
      status: schema.agentProposalRequest.status,
    })
    .from(schema.agentProposalRequest)
    .innerJoin(
      schema.agent,
      eq(schema.agent.id, schema.agentProposalRequest.agentId),
    )
    .where(
      and(
        eq(schema.agentProposalRequest.status, 'pending'),
        or(
          isNull(schema.agentProposalRequest.issueId),
          inArray(schema.agentProposalRequest.issueId, visibleIssueIds),
        ),
        eq(schema.agent.workspaceId, workspaceId),
      ),
    )
    .orderBy(desc(schema.agentProposalRequest.requestedAt))
    .limit(50)
  const pendingWorkProducts = await db
    .select()
    .from(schema.issueWorkProduct)
    .where(
      and(
        eq(schema.issueWorkProduct.workspaceId, workspaceId),
        inArray(schema.issueWorkProduct.issueId, visibleIssueIds),
        eq(schema.issueWorkProduct.status, 'review'),
        eq(schema.issueWorkProduct.reviewState, 'pending'),
      ),
    )
    .orderBy(desc(schema.issueWorkProduct.updatedAt))
    .limit(100)
  // Apply the visible limit after reconciliation. Older proposals may never
  // have had a card, and newer decisions may be hidden by live source checks.
  const proposals = schema.brainWriteProposal
  const pendingBrainProposals = await db
    .select({
      id: proposals.id,
      runId: proposals.runId,
      proposalType: proposals.proposalType,
      claim: proposals.claim,
      createdAt: proposals.createdAt,
      kind: proposals.kind,
      confidence: proposals.confidence,
      publishStatus: proposals.publishStatus,
      reviewVersion: proposals.reviewVersion,
    })
    .from(proposals)
    .where(activeProposals(workspaceId, userId))
  const meetingApprovals = await pendingMeetingApprovals(db, scope)
  const pausedRuns = await db
    .select()
    .from(schema.issueRun)
    .where(
      and(
        eq(schema.issueRun.workspaceId, workspaceId),
        inArray(schema.issueRun.issueId, visibleIssueIds),
        eq(schema.issueRun.status, 'waiting_for_input'),
      ),
    )
    .orderBy(desc(schema.issueRun.updatedAt))
    .limit(100)
  const failedRuns = await db
    .select()
    .from(schema.issueRun)
    .where(
      and(
        eq(schema.issueRun.workspaceId, workspaceId),
        inArray(schema.issueRun.issueId, visibleIssueIds),
        eq(schema.issueRun.status, 'failed'),
      ),
    )
    .orderBy(desc(schema.issueRun.finishedAt))
    .limit(100)
  const succeededRuns = await db
    .select()
    .from(schema.issueRun)
    .where(
      and(
        eq(schema.issueRun.workspaceId, workspaceId),
        inArray(schema.issueRun.issueId, visibleIssueIds),
        eq(schema.issueRun.status, 'succeeded'),
      ),
    )
    .orderBy(desc(schema.issueRun.finishedAt))
    .limit(100)

  const approvalRows: ApprovalRow[] = [
    ...connectorApprovalRows.map((row) => ({
      id: row.id,
      agentId: row.agentId,
      issueId: row.issueId,
      requestedAt: row.requestedAt,
      status: row.status,
      body: row.context,
      kind: 'connector_write' as const,
    })),
    ...agentProposalRows.map((row) => ({
      id: row.id,
      agentId: row.agentId,
      issueId: row.issueId,
      requestedAt: row.requestedAt,
      status: row.status,
      body: agentProposalBody(row.argsJson),
      kind: 'agent_proposal' as const,
    })),
  ]

  const issuesById = indexById(workspaceIssues)

  const sources: SourceItem[] = []
  const latestSuccessfulRunByIssueId = new Map<string, RunRow>()
  for (const run of succeededRuns) {
    if (!run.issueId) continue
    const existing = latestSuccessfulRunByIssueId.get(run.issueId)
    const runAt = preferDate(run.finishedAt, run.updatedAt, run.createdAt)
    const existingAt = existing
      ? preferDate(existing.finishedAt, existing.updatedAt, existing.createdAt)
      : null
    if (!existing || (existingAt && runAt.getTime() > existingAt.getTime())) {
      latestSuccessfulRunByIssueId.set(run.issueId, run)
    }
  }
  const latestPendingWorkProductByIssueId = new Map<string, WorkProductRow>()
  for (const wp of pendingWorkProducts) {
    const existing = latestPendingWorkProductByIssueId.get(wp.issueId)
    const wpAt = preferDate(wp.updatedAt, wp.createdAt)
    const existingAt = existing
      ? preferDate(existing.updatedAt, existing.createdAt)
      : null
    if (!existing || (existingAt && wpAt.getTime() > existingAt.getTime())) {
      latestPendingWorkProductByIssueId.set(wp.issueId, wp)
    }
  }
  const hasNewerResolutionForIssue = (
    issueId: string,
    activityAt: Date,
  ): boolean => {
    const latestSuccessfulRun = latestSuccessfulRunByIssueId.get(issueId)
    if (
      latestSuccessfulRun &&
      preferDate(
        latestSuccessfulRun.finishedAt,
        latestSuccessfulRun.updatedAt,
        latestSuccessfulRun.createdAt,
      ).getTime() >= activityAt.getTime()
    ) {
      return true
    }

    const latestPendingWorkProduct =
      latestPendingWorkProductByIssueId.get(issueId)
    return Boolean(
      latestPendingWorkProduct &&
      preferDate(
        latestPendingWorkProduct.updatedAt,
        latestPendingWorkProduct.createdAt,
      ).getTime() >= activityAt.getTime(),
    )
  }
  const failedRunIds = failedRuns.map((run) => run.id)
  const failedRunEvents =
    failedRunIds.length === 0
      ? []
      : await db
          .select({
            runId: schema.issueRunEvent.runId,
            eventType: schema.issueRunEvent.eventType,
            message: schema.issueRunEvent.message,
            payload: schema.issueRunEvent.payload,
          })
          .from(schema.issueRunEvent)
          .where(inArray(schema.issueRunEvent.runId, failedRunIds))
          .orderBy(
            desc(schema.issueRunEvent.createdAt),
            desc(schema.issueRunEvent.seq),
          )
          .limit(failedRunIds.length * 20)
  const failedRunEventInfoByRunId = new Map<string, FailedRunEventInfo>()
  for (const event of failedRunEvents) {
    const info = failedRunEventInfoByRunId.get(event.runId) ?? {}
    if (!info.latestEvent) info.latestEvent = event
    if (!info.failedEvent && event.eventType === 'issue_run:failed') {
      info.failedEvent = event
    }
    if (
      !info.latestToolStarted &&
      event.eventType === 'issue_run:tool_started'
    ) {
      info.latestToolStarted = event
    }
    failedRunEventInfoByRunId.set(event.runId, info)
  }

  for (const issue of workspaceIssues) {
    if (isTerminalIssue(issue)) continue
    const assigned = buildAssignedSource(issue, userId)
    if (assigned) sources.push(assigned)
    if (issue.status === 'blocked' && userIsResponsible(issue, userId)) {
      const blocked = buildBlockedSource(issue)
      if (blocked) sources.push(blocked)
    }
  }

  for (const comment of workspaceComments) {
    const issue = issuesById.get(comment.issueId)
    if (!issue) continue
    if (isTerminalIssue(issue)) continue
    const row = comment as CommentRow
    const commentAt = preferDate(row.createdAt)
    if (
      row.authorType === 'agent' &&
      hasNewerResolutionForIssue(issue.id, commentAt)
    ) {
      continue
    }
    if (commentMentionsUser(row.mentions, userId)) {
      sources.push(buildMentionSource(row, issue))
      continue
    }
    if (userIsResponsible(issue, userId)) {
      sources.push(buildCommentSource(row, issue))
    }
  }

  for (const request of approvalRows) {
    if (!manager) continue
    const issue = request.issueId ? issuesById.get(request.issueId) : undefined
    if (request.issueId && !issue) continue
    if (issue && isTerminalIssue(issue)) continue
    const item = buildApprovalSource(request, issue)
    if (item) sources.push(item)
  }

  for (const wp of pendingWorkProducts) {
    const issue = issuesById.get(wp.issueId)
    if (!issue) continue
    if (isTerminalIssue(issue)) continue
    if (!userIsResponsible(issue, userId)) continue
    sources.push(buildWorkProductReviewSource(wp, issue))
  }

  const runRefs = pendingBrainProposals
    .map((proposal) => parseBrainWriteBackRunId(proposal.runId))
    .filter((ref): ref is BrainWriteBackRunRef => ref !== null)
  const issueRunIds = runRefs
    .filter((ref) => ref.kind === 'issue')
    .map((ref) => ref.id)
  const automationRunIds = runRefs
    .filter((ref) => ref.kind === 'automation')
    .map((ref) => ref.id)
  const issueOwners =
    issueRunIds.length === 0
      ? []
      : await db
          .select({
            id: schema.issueRun.id,
            agentId: schema.issueRun.agentId,
            ownerUserId: schema.agent.ownerUserId,
          })
          .from(schema.issueRun)
          .innerJoin(schema.agent, eq(schema.agent.id, schema.issueRun.agentId))
          .where(inArray(schema.issueRun.id, issueRunIds))
  const automationOwners =
    automationRunIds.length === 0
      ? []
      : await db
          .select({
            id: schema.automationRun.id,
            agentId: schema.automationRun.agentId,
            ownerUserId: schema.agent.ownerUserId,
          })
          .from(schema.automationRun)
          .innerJoin(
            schema.agent,
            eq(schema.agent.id, schema.automationRun.agentId),
          )
          .where(inArray(schema.automationRun.id, automationRunIds))
  const runOwnerById = new Map(
    [...issueOwners, ...automationOwners].map((run) => [run.id, run]),
  )

  for (const proposal of pendingBrainProposals) {
    const ref = parseBrainWriteBackRunId(proposal.runId)
    const run = ref === null ? undefined : runOwnerById.get(ref.id)
    const knowledge = proposal.proposalType === 'knowledge'
    sources.push({
      key: `brain_proposal:${proposal.id}`,
      type: 'brain_proposal',
      severity: 'action_required',
      issueId: null,
      title: knowledge
        ? `Review knowledge: ${proposal.claim.slice(0, 60)}`
        : `Review ${proposal.proposalType}`,
      body: knowledge ? proposal.claim : null,
      issueStatus: null,
      ...actorFromAgentId(run?.agentId ?? null),
      activityAt: proposal.createdAt ?? new Date(),
      details: {
        proposal_id: proposal.id,
        run_id: proposal.runId,
        kind: proposal.kind,
        confidence: String(proposal.confidence),
        proposal_type: proposal.proposalType,
        publish_status: proposal.publishStatus,
        review_version: String(proposal.reviewVersion),
      },
    })
  }

  for (const approval of meetingApprovals) {
    sources.push({
      key: approval.key,
      type: 'meeting_approval',
      severity: 'action_required',
      issueId: null,
      title: approval.reviewer
        ? 'Meeting notes ready to share'
        : 'Request workspace sharing for meeting notes?',
      body: null,
      issueStatus: null,
      actorType: null,
      actorId: null,
      activityAt: approval.requestedAt ?? approval.createdAt,
      details: { approval_id: approval.id },
    })
  }

  for (const run of pausedRuns) {
    if (!run.issueId) continue
    const issue = issuesById.get(run.issueId)
    if (!issue || !userIsResponsible(issue, userId)) continue
    if (isTerminalIssue(issue)) continue
    sources.push(buildWaitingForInputSource(run, issue))
  }

  for (const run of failedRuns) {
    if (!run.issueId) continue
    const issueId = run.issueId
    const issue = issuesById.get(issueId)
    if (!issue || !userIsResponsible(issue, userId)) continue
    if (isTerminalIssue(issue)) continue
    const failedAt = preferDate(run.finishedAt, run.updatedAt, run.createdAt)
    const newerSuccess = latestSuccessfulRunByIssueId.get(issueId)
    const newerWorkProduct = latestPendingWorkProductByIssueId.get(issueId)
    if (
      newerSuccess &&
      preferDate(
        newerSuccess.finishedAt,
        newerSuccess.updatedAt,
        newerSuccess.createdAt,
      ).getTime() >= failedAt.getTime()
    ) {
      continue
    }
    if (
      newerWorkProduct &&
      preferDate(
        newerWorkProduct.updatedAt,
        newerWorkProduct.createdAt,
      ).getTime() >= failedAt.getTime()
    ) {
      continue
    }
    sources.push(
      buildFailedRunSource(run, issue, failedRunEventInfoByRunId.get(run.id)),
    )
  }

  return sources.sort(
    (left, right) => right.activityAt.getTime() - left.activityAt.getTime(),
  )
}

async function persistInboxSourceItems(
  scope: InboxScope,
  sources: SourceItem[],
) {
  const { db, workspaceId, userId, itemFilter } = scope
  const now = new Date()
  const sourceKeys = sources.map((source) => source.key)

  // A Calendar backfill can exceed Postgres's 65,535 bind parameters in one
  // INSERT. Keep the full set of source keys for the archive pass.
  const batchSize = 1000
  for (let start = 0; start < sources.length; start += batchSize) {
    const batch = sources.slice(start, start + batchSize)
    await db
      .insert(schema.inboxItem)
      .values(
        batch.map((source) => ({
          id: randomUUID(),
          workspaceId,
          recipientType: 'member',
          recipientId: userId,
          itemKey: source.key,
          actorType: source.actorType,
          actorId: source.actorId,
          type: source.type,
          severity: source.severity,
          issueId: source.issueId,
          issueStatus: source.issueStatus,
          title: source.title,
          body: source.body,
          details: source.details,
          activityAt: source.activityAt,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [
          schema.inboxItem.workspaceId,
          schema.inboxItem.recipientType,
          schema.inboxItem.recipientId,
          schema.inboxItem.itemKey,
        ],
        set: {
          actorType: sql`excluded.actor_type`,
          actorId: sql`excluded.actor_id`,
          type: sql`excluded.type`,
          severity: sql`excluded.severity`,
          issueId: sql`excluded.issue_id`,
          issueStatus: sql`excluded.issue_status`,
          title: sql`excluded.title`,
          body: sql`excluded.body`,
          details: sql`excluded.details`,
          read: sql`case when excluded.activity_at > ${schema.inboxItem.activityAt} then false else ${schema.inboxItem.read} end`,
          archived: sql`case when excluded.type = 'meeting_approval' or excluded.activity_at > ${schema.inboxItem.activityAt} then false else ${schema.inboxItem.archived} end`,
          activityAt: sql`greatest(${schema.inboxItem.activityAt}, excluded.activity_at)`,
          updatedAt: now,
        },
        // Every reconcile resends each pending approval, so an unchanged
        // card must not cost a row write.
        setWhere: sql`excluded.activity_at > ${schema.inboxItem.activityAt}
          or (excluded.type = 'meeting_approval' and ${schema.inboxItem.archived})
          or (${schema.inboxItem.actorType}, ${schema.inboxItem.actorId}, ${schema.inboxItem.type}, ${schema.inboxItem.severity}, ${schema.inboxItem.issueId}, ${schema.inboxItem.issueStatus}, ${schema.inboxItem.title}, ${schema.inboxItem.body}, ${schema.inboxItem.details})
            is distinct from (excluded.actor_type, excluded.actor_id, excluded.type, excluded.severity, excluded.issue_id, excluded.issue_status, excluded.title, excluded.body, excluded.details)`,
      })
  }

  const existingWaiting = await db
    .select({ itemKey: schema.inboxItem.itemKey })
    .from(schema.inboxItem)
    .where(
      and(
        itemFilter,
        sql`${schema.inboxItem.itemKey} like ${'waiting_for_input:%'}`,
      ),
    )
  const waitingRunIds = existingWaiting
    .map((row) => row.itemKey.slice('waiting_for_input:'.length))
    .filter((id) => id.length > 0)
  const openWaitingKeys =
    waitingRunIds.length === 0
      ? []
      : (
          await db
            .select({ id: schema.issueRun.id })
            .from(schema.issueRun)
            .where(
              and(
                inArray(schema.issueRun.id, waitingRunIds),
                inArray(schema.issueRun.status, [...LIVE_RUN_STATUSES]),
              ),
            )
        ).map((row) => `waiting_for_input:${row.id}`)

  const keepKeys = [...sourceKeys, ...openWaitingKeys]
  const managedPrefixes = [
    'assigned:',
    'blocked:',
    'mention:',
    'comment:',
    'approval:',
    'waiting_for_input:',
    'wp_review:',
    'failed_run:',
    'brain_proposal:',
  ]
  const staleFilter = and(
    itemFilter,
    or(
      ...managedPrefixes.map((prefix) =>
        like(schema.inboxItem.itemKey, `${prefix}%`),
      ),
    ),
    sql`${schema.inboxItem.itemKey} <> all(${sql.param(keepKeys)}::text[])`,
  )

  await db
    .update(schema.inboxItem)
    .set({ archived: true, read: true, updatedAt: now })
    .where(staleFilter)
  // Active decisions stay visible until publication succeeds. A stale client
  // or reconciliation pass must not leave a decision card archived.
  await db
    .update(schema.inboxItem)
    .set({ archived: false, updatedAt: now })
    .where(
      and(
        scope.recipientScope,
        eq(schema.inboxItem.type, 'brain_proposal'),
        eq(schema.inboxItem.archived, true),
        inArray(
          schema.inboxItem.itemKey,
          db
            .select({ key: proposalKey })
            .from(schema.brainWriteProposal)
            .where(activeMeetingProposals(workspaceId, userId)),
        ),
      ),
    )
  // Losing the reviewer role only hides a card, so promotion restores it. A
  // request that is no longer pending retires this recipient's card; claiming
  // a decision archives every recipient's card at once.
  await db
    .update(schema.inboxItem)
    .set({ archived: true, read: true, updatedAt: now })
    .where(
      and(
        scope.recipientFilter,
        eq(schema.inboxItem.type, 'meeting_approval'),
        notInArray(
          schema.inboxItem.itemKey,
          db
            .select({
              key: meetingCardKey(schema.meetingApproval.id),
            })
            .from(schema.meetingApproval)
            .where(
              and(
                eq(schema.meetingApproval.workspaceId, workspaceId),
                eq(schema.meetingApproval.status, 'pending'),
              ),
            ),
        ),
      ),
    )
}

function isMeetingProposalCard(item: InboxItem): boolean {
  return (
    item.type === 'brain_proposal' &&
    typeof item.details?.proposal_type === 'string' &&
    item.details.proposal_type !== 'knowledge'
  )
}

async function readNewestInboxItems(
  scope: InboxScope,
  approvals: boolean,
  limit: number,
): Promise<InboxItem[]> {
  const { db, itemFilter } = scope
  if (approvals) {
    const rows = await db
      .select()
      .from(schema.inboxItem)
      .where(and(itemFilter, eq(schema.inboxItem.type, 'meeting_approval')))
      .orderBy(desc(schema.inboxItem.activityAt), desc(schema.inboxItem.id))
      .limit(limit)
    return rows.map(rowToInboxItem)
  }
  // Hidden decision cards still have stored rows. Page past them so they do
  // not consume the visible list budget.
  const pageSize = Math.max(100, limit)
  const visible: InboxItem[] = []
  for (let offset = 0; visible.length < limit; offset += pageSize) {
    const rows = await db
      .select()
      .from(schema.inboxItem)
      .where(and(itemFilter, ne(schema.inboxItem.type, 'meeting_approval')))
      .orderBy(desc(schema.inboxItem.activityAt), desc(schema.inboxItem.id))
      .offset(offset)
      .limit(pageSize)
    if (rows.length === 0) break
    const items = rows.map(rowToInboxItem)
    const details = await meetingProposalDetails(
      db,
      scope,
      items.filter(isMeetingProposalCard).map((item) => item.id),
    )
    for (const item of items) {
      if (isMeetingProposalCard(item)) {
        const live = details.get(item.id)
        if (live)
          visible.push({
            ...item,
            ...live,
            details: { ...item.details, ...live.details },
          })
      } else {
        visible.push(item)
      }
      if (visible.length >= limit) break
    }
    if (rows.length < pageSize || visible.length >= limit) break
  }
  return visible
}

async function readInboxItems(
  scope: InboxScope,
  limit = 100,
): Promise<InboxItem[]> {
  // Meeting approvals get their own budget, so a Calendar backfill cannot
  // push every other notification out of the list.
  const [approvals, others] = await Promise.all([
    readNewestInboxItems(scope, true, limit),
    readNewestInboxItems(scope, false, limit),
  ])
  return [...approvals, ...others].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  )
}

/** Reads saved notifications with the recipient's current Team access. */
export async function computeInboxItems(args: {
  db?: Db
  workspaceId: string
  userId: string
  limit?: number
}): Promise<InboxItem[]> {
  return readInboxItems(await loadInboxScope(args), args.limit)
}

/** Refreshes issue-backed notifications and returns the visible inbox. */
export async function reconcileInboxItems(args: {
  workspaceId: string
  userId: string
  limit?: number
}): Promise<InboxItem[]> {
  const db = await getDb(appEnv)
  // Archival must see the same Team access as discovery, or a restored
  // membership can make a hidden, unread card look stale.
  const refresh = await Result.tryPromise(
    () =>
      db.transaction(
        async (tx) => {
          const scope = await loadInboxScope({ ...args, db: tx })
          const sources = await computeInboxSourceItems(scope)
          await persistInboxSourceItems(scope, sources)
        },
        { isolationLevel: 'repeatable read' },
      ),
    {
      retry: {
        times: 1,
        delayMs: 0,
        backoff: 'constant',
        shouldRetry: ({ cause }) => {
          const error = cause instanceof DrizzleQueryError ? cause.cause : cause
          return (
            error instanceof Error && 'code' in error && error.code === '40001'
          )
        },
      },
    },
  )
  return refresh.match({
    ok: () => computeInboxItems({ ...args, db }),
    err: ({ cause }) => Promise.reject(cause),
  })
}

export async function computeVisibleInboxItemKeys(args: {
  workspaceId: string
  userId: string
  predicate?: InboxPredicate
}): Promise<string[]> {
  const items = await computeInboxItems(args)
  return items
    .map((item) => ({
      key: item.id,
      read: item.read,
      issueStatus: item.issue_status,
    }))
    .filter((item) => (args.predicate ? args.predicate(item) : true))
    .map((item) => item.key)
}

export async function computeInboxUnreadCount(args: {
  workspaceId: string
  userId: string
}): Promise<number> {
  const { db, itemFilter } = await loadInboxScope(args)
  const [row] = await db
    .select({
      count: count(),
      meetingProposals: sql<
        string[] | null
      >`array_agg(${schema.inboxItem.itemKey}) filter (where ${schema.inboxItem.type} = 'brain_proposal' and ${schema.inboxItem.details}->>'proposal_type' <> 'knowledge')`,
    })
    .from(schema.inboxItem)
    .where(and(itemFilter, eq(schema.inboxItem.read, false)))
  if (!row?.meetingProposals) return row?.count ?? 0
  const visible = await meetingProposalDetails(db, args, row.meetingProposals)
  return row.count - row.meetingProposals.length + visible.size
}
