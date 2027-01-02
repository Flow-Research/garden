import { and, eq } from 'drizzle-orm'
import type { GardenDatabase } from './client.js'
import * as schema from './schema/index.js'
import { isWorkspaceManagerRole } from './team-issue-visibility.js'

/**
 * Returns the Team ids whose Team-scoped Brain items this user may read.
 * Follows the same rule as `teamIssueVisibilityCondition`: owners and admins
 * read every Team in the workspace, other members read the Teams they belong
 * to, and anyone without a workspace `member` row reads none. The membership
 * check matters because removing a workspace member leaves their
 * `team_member` rows in place.
 */
export async function loadBrainViewerTeamIds(
  db: GardenDatabase,
  args: { workspaceId: string; userId: string },
): Promise<readonly string[]> {
  const [membership] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, args.workspaceId),
        eq(schema.member.userId, args.userId),
      ),
    )
    .limit(1)
  if (membership === undefined) return []

  if (isWorkspaceManagerRole(membership.role)) {
    const teams = await db
      .select({ id: schema.team.id })
      .from(schema.team)
      .where(eq(schema.team.workspaceId, args.workspaceId))
    return teams.map((team) => team.id)
  }

  const memberships = await db
    .select({ teamId: schema.teamMember.teamId })
    .from(schema.teamMember)
    .where(
      and(
        eq(schema.teamMember.workspaceId, args.workspaceId),
        eq(schema.teamMember.userId, args.userId),
      ),
    )
  return memberships.map((row) => row.teamId)
}
