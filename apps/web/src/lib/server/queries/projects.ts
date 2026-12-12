import { and, desc, eq, sql } from 'drizzle-orm'
import { teamIssueVisibilityCondition } from '@garden/db/team-issue-visibility'
import type { Project } from '@garden/core/types/project'
import { schema, type Db } from '@/lib/server/db'

type ProjectReadInput = {
  workspaceId: string
  viewerId: string
  manager: boolean
  projectId?: string
  status?: Project['status']
}

/** Lists workspace projects with issue counts visible to the current viewer. */
export async function listProjectsForViewer(
  db: Db,
  input: ProjectReadInput,
): Promise<Project[]> {
  const conditions = [eq(schema.project.workspaceId, input.workspaceId)]
  if (input.projectId) conditions.push(eq(schema.project.id, input.projectId))
  if (input.status) conditions.push(eq(schema.project.status, input.status))

  const rows = await db
    .select({
      project: schema.project,
      issueCount: sql<number>`cast(count(${schema.issue.id}) as integer)`,
      doneCount: sql<number>`cast(count(${schema.issue.id}) filter (where ${schema.issue.status} = 'done') as integer)`,
    })
    .from(schema.project)
    .leftJoin(
      schema.issue,
      and(
        eq(schema.issue.projectId, schema.project.id),
        eq(schema.issue.workspaceId, schema.project.workspaceId),
        teamIssueVisibilityCondition({
          viewerId: input.viewerId,
          manager: input.manager,
        }),
      ),
    )
    .where(and(...conditions))
    .groupBy(schema.project.id)
    .orderBy(desc(schema.project.updatedAt), desc(schema.project.id))

  return rows.map(({ project, issueCount, doneCount }) => ({
    id: project.id,
    workspace_id: project.workspaceId,
    title: project.title,
    description: project.description,
    icon: project.icon,
    status: project.status as Project['status'],
    priority: project.priority as Project['priority'],
    lead_type: project.leadType as Project['lead_type'],
    lead_id: project.leadId,
    created_at: project.createdAt.toISOString(),
    updated_at: project.updatedAt.toISOString(),
    issue_count: issueCount,
    done_count: doneCount,
  }))
}
