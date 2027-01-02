import { and, eq, inArray } from 'drizzle-orm'
import {
  currentIssueSourceFirst,
  issueSourceColumns,
  type IssueSource,
} from '@garden/server/issues/source-binding'
import { schema, type Db } from '@/lib/server/db'

/**
 * Loads what `toIssue` needs besides the issue rows: the workspace's issue
 * prefix and each issue's current source. Returns a lookup by issue ID.
 *
 * One query covers both, so callers that map an issue after its write commits
 * have a single read that can fail.
 */
export async function loadIssueMappingOptions(
  db: Db,
  input: { workspaceId: string; issueIds: string[] },
): Promise<
  (issueId: string) => { issuePrefix: string; source: IssueSource | null }
> {
  const rows = await db
    .select({
      issuePrefix: schema.organization.issuePrefix,
      issueId: schema.issueSourceBinding.issueId,
      source: issueSourceColumns,
    })
    .from(schema.organization)
    .leftJoin(
      schema.issueSourceBinding,
      and(
        eq(schema.issueSourceBinding.workspaceId, schema.organization.id),
        inArray(schema.issueSourceBinding.issueId, input.issueIds),
      ),
    )
    .where(eq(schema.organization.id, input.workspaceId))
    .orderBy(...currentIssueSourceFirst)

  const issuePrefix = rows[0]?.issuePrefix || 'ISS'
  const sources = new Map<string, IssueSource>()
  for (const { issueId, source } of rows) {
    if (issueId && source && !sources.has(issueId)) sources.set(issueId, source)
  }
  return (issueId) => ({ issuePrefix, source: sources.get(issueId) ?? null })
}
