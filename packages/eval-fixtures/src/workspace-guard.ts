import { Result } from 'better-result'
import { schema, type GardenDatabase } from '@garden/db'
import { notLike, sql } from 'drizzle-orm'
import { EvalTargetRefused } from './database-identity.ts'

/** Every workspace in the eval database has a slug with this prefix. */
export const EVAL_WORKSPACE_SLUG_PREFIX = 'garden-eval'

/**
 * Refuses a database that holds any workspace whose slug lacks the eval
 * prefix. Dev and staging hold real workspaces, so this fails there even if
 * a URL check were wrong. A database without the `organization` table has
 * no workspaces yet, so a fresh eval branch passes before its first
 * migration.
 */
export async function checkOnlyEvalWorkspaces(
  db: GardenDatabase,
): Promise<Result<void, EvalTargetRefused>> {
  const table = await db.execute<{ name: string | null }>(
    sql`select to_regclass('public.organization')::text as name`,
  )
  if (table.rows[0]?.name == null) return Result.ok(undefined)

  const others = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.organization)
    .where(notLike(schema.organization.slug, `${EVAL_WORKSPACE_SLUG_PREFIX}%`))
  const count = others[0]?.count ?? 0
  if (count > 0) {
    return Result.err(
      new EvalTargetRefused({
        check: 'only_eval_workspaces',
        message: `The database holds ${count} workspace(s) whose slug does not start with ${EVAL_WORKSPACE_SLUG_PREFIX}.`,
      }),
    )
  }
  return Result.ok(undefined)
}
