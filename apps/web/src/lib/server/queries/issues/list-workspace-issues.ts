import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { teamIssueVisibilityCondition } from '@garden/db/team-issue-visibility'
import type { Issue } from '@garden/core/types/issue'
import {
  currentIssueSourceFirst,
  issueSourceColumns,
  type IssueSource,
} from '@garden/server/issues/source-binding'
import { schema, type Db } from '@/lib/server/db'
import { openIssuesCondition } from '@/lib/server/issue-list-filters'
import { getWorkspaceIssuePrefix } from './issue-prefix'

/**
 * Filters for the workspace issue board/list API. Auth and Zod already ran in
 * the route; this query only builds SQL.
 */
export type ListWorkspaceIssuesQuery = {
  workspaceId: string
  viewerId: string
  manager: boolean
  teamId?: string
  hasTeam?: boolean
  status?: Issue['status']
  priority?: Issue['priority']
  assigneeId?: string
  assigneeIds?: string[]
  creatorId?: string
  openOnly?: boolean
  limit?: number
  offset?: number
}

export type ListWorkspaceIssuesResult = {
  rows: Array<{
    issue: typeof schema.issue.$inferSelect
    source: IssueSource | null
  }>
  total: number
  issuePrefix: string
}

/**
 * Lists workspace issues the viewer may see, with count and issue prefix.
 *
 * Before: `GET /api/issues` built this Drizzle query inline in the route.
 * After: routes call this (via the list service) so handlers stay free of
 * `drizzle-orm` / `@garden/db` imports — see
 * `docs/decisions/2026-11-09-api-layering.md`.
 */
export async function listWorkspaceIssuesQuery(
  db: Db,
  input: ListWorkspaceIssuesQuery,
): Promise<ListWorkspaceIssuesResult> {
  const conditions = [
    eq(schema.issue.workspaceId, input.workspaceId),
    teamIssueVisibilityCondition({
      viewerId: input.viewerId,
      manager: input.manager,
    }),
  ]
  if (input.teamId) conditions.push(eq(schema.issue.teamId, input.teamId))
  // hasTeam filters team-assigned vs workspace-only issues in SQL so
  // cross-team lists never scan/return the full workspace issue set.
  if (input.hasTeam === true) conditions.push(isNotNull(schema.issue.teamId))
  if (input.hasTeam === false) conditions.push(isNull(schema.issue.teamId))
  if (input.status) conditions.push(eq(schema.issue.status, input.status))
  if (input.priority) conditions.push(eq(schema.issue.priority, input.priority))
  if (input.assigneeId) {
    conditions.push(eq(schema.issue.assigneeId, input.assigneeId))
  }
  if (input.assigneeIds && input.assigneeIds.length > 0) {
    conditions.push(inArray(schema.issue.assigneeId, input.assigneeIds))
  }
  if (input.creatorId) {
    conditions.push(eq(schema.issue.createdBy, input.creatorId))
  }
  // Match Issues "open" filter to shared OPEN_STATUSES (excludes cancelled),
  // same as Home dashboard counts — see `openIssuesCondition` (#364).
  if (input.openOnly) {
    conditions.push(openIssuesCondition())
  }

  const whereClause = and(...conditions)
  const [countRow] = await db
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(schema.issue)
    .where(whereClause)
  const total = countRow?.count ?? 0

  // A lateral join, because a list without a limit can hold more issues than
  // one statement can take as bound IDs.
  const currentSource = db
    .select(issueSourceColumns)
    .from(schema.issueSourceBinding)
    .where(eq(schema.issueSourceBinding.issueId, schema.issue.id))
    .orderBy(...currentIssueSourceFirst)
    .limit(1)
    .as('current_source')
  const query = db
    .select({
      issue: schema.issue,
      source: {
        connectorId: currentSource.connectorId,
        sourceKind: currentSource.sourceKind,
        externalId: currentSource.externalId,
        externalUrl: currentSource.externalUrl,
        displayRef: currentSource.displayRef,
      },
    })
    .from(schema.issue)
    .leftJoinLateral(currentSource, sql`true`)
    .where(whereClause)
    .orderBy(
      desc(schema.issue.updatedAt),
      desc(schema.issue.createdAt),
      desc(schema.issue.number),
    )

  const limitValue = typeof input.limit === 'number' ? input.limit : null
  const offsetValue = typeof input.offset === 'number' ? input.offset : 0
  const safeLimit =
    limitValue !== null && Number.isFinite(limitValue) && limitValue > 0
      ? limitValue
      : null
  const safeOffset =
    Number.isFinite(offsetValue) && offsetValue > 0 ? offsetValue : 0
  const rows = await (safeLimit !== null
    ? query.limit(safeLimit).offset(safeOffset)
    : query.offset(safeOffset))

  const issuePrefix = await getWorkspaceIssuePrefix(db, input.workspaceId)

  return { rows, total, issuePrefix }
}
