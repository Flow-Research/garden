import { and, eq } from 'drizzle-orm'
import { canViewTeamIssue } from '@garden/db/team-issue-visibility'
import type { AppRequestContext } from '@/lib/server/context'
import { getDb, schema, type Db } from '@/lib/server/db'
import { appEnv } from '@/lib/server/env'
import {
  badRequest,
  forbidden,
  notFound,
  requireSession,
  unauthorized,
} from './control-plane'
import { isWorkspaceManager, teamError } from './team-access'
import { isWorkspaceIssue } from './workspace-refs'

type RequestBoundary = Request | AppRequestContext

async function dbFor(input: RequestBoundary): Promise<Db> {
  return input instanceof Request ? getDb(appEnv) : input.db()
}

export interface IssueAccess {
  session: NonNullable<Awaited<ReturnType<typeof requireSession>>>
  db: Db
  issue: typeof schema.issue.$inferSelect
  workspaceMembership: { organizationId: string; role: string }
  team: typeof schema.team.$inferSelect | null
  teamMembership: typeof schema.teamMember.$inferSelect | null
  isWorkspaceManager: boolean
  isTeamOwner: boolean
}

/**
 * The single authorization boundary for issue reads and writes.
 *
 * Workspace issues: any workspace member may read. Team issues follow
 * `canViewTeamIssue`: workspace owners/admins and every member of the Team.
 * Returns 401 without a session, 404 for a missing issue, 403 when the issue
 * exists but the caller cannot reach it.
 */
export async function requireIssueAccess(
  input: RequestBoundary,
  issueId: string,
): Promise<IssueAccess | Response> {
  const session = await requireSession(input)
  if (!session) return unauthorized()

  const db = await dbFor(input)
  const [issue] = await db
    .select()
    .from(schema.issue)
    .where(eq(schema.issue.id, issueId))
  if (!issue) return notFound('Issue not found')

  const [workspaceMembership] = await db
    .select({
      organizationId: schema.member.organizationId,
      role: schema.member.role,
    })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, issue.workspaceId),
        eq(schema.member.userId, session.user.id),
      ),
    )
  if (!workspaceMembership) {
    return forbidden('Workspace access denied')
  }

  const manager = isWorkspaceManager(workspaceMembership.role)
  if (!issue.teamId) {
    return {
      session,
      db,
      issue,
      workspaceMembership,
      team: null,
      teamMembership: null,
      isWorkspaceManager: manager,
      isTeamOwner: false,
    }
  }

  const [team] = await db
    .select()
    .from(schema.team)
    .where(eq(schema.team.id, issue.teamId))
  if (!team) return notFound('Issue not found')

  const [teamMembership] = await db
    .select()
    .from(schema.teamMember)
    .where(
      and(
        eq(schema.teamMember.teamId, team.id),
        eq(schema.teamMember.userId, session.user.id),
      ),
    )

  if (!canViewTeamIssue({ manager, teamMember: Boolean(teamMembership) })) {
    return teamError(403, 'ISSUE_TEAM_ACCESS_DENIED', 'Issue access denied')
  }

  return {
    session,
    db,
    issue,
    workspaceMembership,
    team,
    teamMembership: teamMembership ?? null,
    isWorkspaceManager: manager,
    isTeamOwner: team.ownerUserId === session.user.id,
  }
}

/**
 * Loads the parent a caller wants to give an issue in `workspaceId`. The
 * caller must be able to view it.
 */
export async function requireParentIssue(
  appContext: AppRequestContext,
  workspaceId: string,
  parentId: string,
): Promise<IssueAccess['issue'] | Response> {
  if (!(await isWorkspaceIssue(await appContext.db(), workspaceId, parentId))) {
    return badRequest('Parent issue is not in this workspace')
  }
  const access = await requireIssueAccess(appContext, parentId)
  return access instanceof Response ? access : access.issue
}

/**
 * A sub-task of a Team issue must be on the same Team, because an issue
 * elsewhere is visible to people outside it. A parent without a Team accepts
 * any sub-task: a Team only narrows who sees it.
 */
export function parentTeamMismatch(
  parentTeamId: string | null,
  teamId: string | null,
): Response | null {
  return parentTeamId && teamId !== parentTeamId
    ? badRequest("A sub-task must be on its parent issue's Team")
    : null
}
