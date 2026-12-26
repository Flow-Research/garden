import { and, desc, eq } from 'drizzle-orm'
import {
  isWorkspaceManagerRole,
  teamIssueVisibilityCondition,
} from '@garden/db/team-issue-visibility'
import { schema } from '@/lib/server/db'
import { appEnv } from '@/lib/server/env'
import type { AppRequestContext } from '@/lib/server/context'
import {
  computeInboxItems,
  computeNeedsYouCounts,
} from '@/lib/server/inbox-compute'
import { deduplicateInboxItems } from '@/lib/inbox/threads'
import { sortIssuesByUpdatedAt } from '@/lib/server/inbox-surface'
import { listAvailableConnectorBindings } from '@garden/server/connectors/availability'
import { buildConnectionSurface } from '@/lib/server/connection-surface'
import type { IssuePriority, IssueStatus } from '@garden/core/types'
import { STATUS_CONFIG } from '@garden/core/issues/config'
import { summarizeIssueCounts } from './dashboard-summary'

export type DashboardIssue = {
  id: string
  title: string
  status: IssueStatus
  priority: IssuePriority
  updatedAt: string
  assigneeType: string | null
}

export type DashboardAgent = {
  id: string
  name: string
  status: string
  roleTitle: string | null
  activeIssueCount: number
}

export type DashboardInboxItem = {
  id: string
  title: string
  issue_id: string
  type: string
  severity: string
  created_at: string
}

export type DashboardConnection = {
  id: string
  label: string
  status: string
  toolCount: number
}

export type DashboardBucket = { name: string; value: number; color: string }

export type DashboardOverviewSnapshot = {
  summary: {
    totalIssues: number
    openIssues: number
    blockedIssues: number
    completedIssues: number
    agentCount: number
    skillCount: number
    connectedCount: number
    connectionCount: number
  }
}

export type DashboardDistributionSnapshot = {
  summary: {
    totalIssues: number
    openIssues: number
  }
  issueStatus: DashboardBucket[]
  issuePriority: DashboardBucket[]
}

export type DashboardActivitySnapshot = {
  /** Inbox items waiting for an answer, the number the sidebar badge shows. */
  needsYouCount: number
  recentIssues: DashboardIssue[]
  inbox: DashboardInboxItem[]
}

export type DashboardResourcesSnapshot = {
  agents: DashboardAgent[]
  connections: DashboardConnection[]
}

/**
 * Distribution colors reference token vars (not literals) so charts follow the
 * design system in both modes. Resolved client-side by CSS.
 */
const statusColors: Record<string, string> = Object.fromEntries(
  Object.entries(STATUS_CONFIG).map(([status, config]) => [
    status,
    config.pillFill,
  ]),
)

const priorityColors: Record<string, string> = {
  urgent: 'var(--red-600)',
  high: 'var(--util-color-10)',
  medium: 'var(--yellow-500)',
  low: 'var(--green-500)',
  none: 'var(--gray-400)',
}

const issueStatuses = new Set<IssueStatus>([
  'todo',
  'in_progress',
  'in_review',
  'done',
  'blocked',
  'cancelled',
])

const issuePriorities = new Set<IssuePriority>([
  'urgent',
  'high',
  'medium',
  'low',
  'none',
])

function toIssueStatus(value: string | null): IssueStatus {
  if (value && issueStatuses.has(value as IssueStatus)) {
    return value as IssueStatus
  }

  return 'todo'
}

function toIssuePriority(value: string | null): IssuePriority {
  if (value && issuePriorities.has(value as IssuePriority)) {
    return value as IssuePriority
  }

  return 'medium'
}

async function requireDashboardAccess(
  appContext: AppRequestContext,
  workspaceId: string,
) {
  const session = await appContext.auth.getSession()

  if (!session) {
    throw new Error('Unauthorized')
  }

  const db = await appContext.db()
  const [membership] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, workspaceId),
        eq(schema.member.userId, session.user.id),
      ),
    )

  if (!membership) {
    throw new Error('Workspace access denied')
  }

  return {
    db,
    workspaceId,
    userId: session.user.id,
    manager: isWorkspaceManagerRole(membership.role),
  }
}

type DashboardAccess = Awaited<ReturnType<typeof requireDashboardAccess>>

async function loadDashboardConnections({
  db,
  workspaceId,
  userId,
}: DashboardAccess) {
  const [connections, availableConnectors, capabilities, toolCallAudits] =
    await Promise.all([
      db
        .select()
        .from(schema.account)
        .where(eq(schema.account.workspaceId, workspaceId)),
      listAvailableConnectorBindings({
        db,
        getEnvVar: (name) => {
          const value = (appEnv as Record<string, unknown>)[name]
          return typeof value === 'string' ? value : undefined
        },
        userId,
        workspaceId,
      }),
      db.select().from(schema.capability),
      db
        .select()
        .from(schema.toolCallAudit)
        .where(eq(schema.toolCallAudit.workspaceId, workspaceId))
        .orderBy(desc(schema.toolCallAudit.ts))
        .limit(500),
    ])

  return buildConnectionSurface({
    agentIds: [],
    connections,
    availableConnectors,
    capabilities,
    permissionGrants: [],
    connectionGrants: [],
    toolCallAudits,
  })
}

function loadDashboardIssues({
  db,
  workspaceId,
  userId,
  manager,
}: DashboardAccess) {
  return db
    .select()
    .from(schema.issue)
    .where(
      and(
        eq(schema.issue.workspaceId, workspaceId),
        teamIssueVisibilityCondition({ viewerId: userId, manager }),
      ),
    )
}

export async function getDashboardOverviewSnapshot(
  appContext: AppRequestContext,
  workspaceId: string,
) {
  const access = await requireDashboardAccess(appContext, workspaceId)
  const { db } = access
  const [issues, agents, skills, connectionSurface] = await Promise.all([
    loadDashboardIssues(access),
    db
      .select()
      .from(schema.agent)
      .where(eq(schema.agent.workspaceId, workspaceId)),
    db
      .select()
      .from(schema.skill)
      .where(eq(schema.skill.workspaceId, workspaceId)),
    loadDashboardConnections(access),
  ])

  return {
    summary: {
      ...summarizeIssueCounts(issues),
      // Archived agents no longer work, so they are not counted.
      agentCount: agents.filter((agent) => agent.status !== 'archived').length,
      skillCount: skills.length,
      connectedCount: connectionSurface.filter(
        (connector) => connector.status === 'connected',
      ).length,
      connectionCount: connectionSurface.length,
    },
  } satisfies DashboardOverviewSnapshot
}

export async function getDashboardDistributionSnapshot(
  appContext: AppRequestContext,
  workspaceId: string,
) {
  const access = await requireDashboardAccess(appContext, workspaceId)
  const issues = await loadDashboardIssues(access)
  const issueCounts = summarizeIssueCounts(issues)

  const issueStatus = Array.from(
    issues.reduce((map, issue) => {
      const status = issue.status ?? 'todo'
      map.set(status, (map.get(status) ?? 0) + 1)
      return map
    }, new Map<string, number>()),
  ).map(([name, value]) => ({
    name: name.replaceAll('_', ' '),
    value,
    color: statusColors[name] ?? '#94a3b8',
  }))

  const issuePriority = Array.from(
    issues.reduce((map, issue) => {
      const priority = issue.priority ?? 'medium'
      map.set(priority, (map.get(priority) ?? 0) + 1)
      return map
    }, new Map<string, number>()),
  ).map(([name, value]) => ({
    name,
    value,
    color: priorityColors[name] ?? '#94a3b8',
  }))

  return {
    summary: {
      totalIssues: issueCounts.totalIssues,
      openIssues: issueCounts.openIssues,
    },
    issueStatus,
    issuePriority,
  } satisfies DashboardDistributionSnapshot
}

export async function getDashboardActivitySnapshot(
  appContext: AppRequestContext,
  workspaceId: string,
) {
  const access = await requireDashboardAccess(appContext, workspaceId)
  const [issues, inbox, needsYou] = await Promise.all([
    loadDashboardIssues(access),
    computeInboxItems(access),
    computeNeedsYouCounts(access),
  ])

  const recentIssues = sortIssuesByUpdatedAt(issues)
    .slice(0, 8)
    .map((issue) => ({
      id: issue.id,
      title: issue.title,
      status: toIssueStatus(issue.status),
      priority: toIssuePriority(issue.priority),
      updatedAt: (
        issue.updatedAt ??
        issue.createdAt ??
        new Date()
      ).toISOString(),
      assigneeType:
        issue.assigneeType === 'user' ? 'member' : issue.assigneeType,
    }))

  // One row per issue thread, as the Inbox lists them.
  const threads = deduplicateInboxItems(inbox)

  return {
    needsYouCount: needsYou.total,
    recentIssues,
    inbox: threads.slice(0, 6).map((item) => ({
      id: item.id,
      title: item.title,
      issue_id: item.issue_id ?? '',
      type: item.type,
      severity: item.severity,
      created_at: item.created_at,
    })),
  } satisfies DashboardActivitySnapshot
}

export async function getDashboardResourcesSnapshot(
  appContext: AppRequestContext,
  workspaceId: string,
) {
  const access = await requireDashboardAccess(appContext, workspaceId)
  const { db } = access
  const [issues, agents, connectionSurface] = await Promise.all([
    loadDashboardIssues(access),
    db
      .select()
      .from(schema.agent)
      .where(eq(schema.agent.workspaceId, workspaceId)),
    loadDashboardConnections(access),
  ])

  const activeIssueCountByAgentId = issues.reduce((map, issue) => {
    if (issue.assigneeType !== 'agent' || !issue.assigneeId) return map
    if (issue.status === 'done' || issue.status === 'cancelled') return map
    map.set(issue.assigneeId, (map.get(issue.assigneeId) ?? 0) + 1)
    return map
  }, new Map<string, number>())

  return {
    agents: agents
      .filter((agent) => agent.status !== 'archived')
      .slice(0, 5)
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        status: agent.status ?? 'idle',
        roleTitle: agent.roleTitle ?? null,
        activeIssueCount: activeIssueCountByAgentId.get(agent.id) ?? 0,
      })),
    connections: connectionSurface.map((connector) => ({
      id: connector.id,
      label: connector.label,
      status: connector.status,
      toolCount: connector.toolCount,
    })),
  } satisfies DashboardResourcesSnapshot
}
