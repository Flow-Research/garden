import { Result } from 'better-result'
import { schema, type GardenDatabase } from '@garden/db'
import { sql } from 'drizzle-orm'
import { isEvalWorkspaceSlug } from '../../../deploy-targets.mjs'
import { EvalTargetRefused } from './database-identity.ts'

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

  const workspaces = await db
    .select({ slug: schema.organization.slug })
    .from(schema.organization)
  const count = workspaces.filter(
    ({ slug }) => !isEvalWorkspaceSlug(slug),
  ).length
  if (count > 0) {
    return Result.err(
      new EvalTargetRefused({
        check: 'only_eval_workspaces',
        message: `The database holds ${count} workspace(s) outside the reserved eval slug namespace.`,
      }),
    )
  }
  return Result.ok(undefined)
}
